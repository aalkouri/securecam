// Local object detection, vehicle re-identification and face recognition.
// Models are downloaded once into data/models so nothing runs in the cloud.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as ort from 'onnxruntime-node';
import sharp from 'sharp';
import { DATA_DIR } from './store.js';
import { isVehicle } from './parked.js';
import { parkingView } from './parking-view.js';

const MODEL_DIR = path.join(DATA_DIR, 'models');
const MODELS = {
  detect: {
    file: 'yolov8n.onnx',
    url: 'https://github.com/ultralytics/assets/releases/download/v8.4.0/yolov8n.onnx',
    sha256: 'b2bc52f40e8e1c532427d5bde3575a5d5b571b739fab2c6df443733ed1589cbd',
  },
  reid: {
    file: 'yolo26n-reid.onnx',
    url: 'https://github.com/ultralytics/assets/releases/download/v8.4.0/yolo26n-reid.onnx',
    sha256: '8529c383197ae4c468eda535d1b165f8b4162cf17bf5fbcff49c7cb6455bc0bb',
  },
  // YOLOv10n-Face: output is [1,300,6] with x1,y1,x2,y2,confidence,class.
  face: {
    file: 'yolov10n-face.onnx',
    url: 'https://github.com/akanametov/yolo-face/releases/download/1.0.0/yolov10n-face.onnx',
    sha256: '759ca70ef7654a47177e3f124416f27d21dabba632269f80b19b49966353a2a3',
  },
  // InsightFace ArcFace MobileFaceNet: 512-d embeddings from a 112x112 face.
  faceEmbed: {
    file: 'w600k_mbf.onnx',
    url: 'https://github.com/yakhyo/face-reidentification/releases/download/v0.0.1/w600k_mbf.onnx',
    sha256: '9cc6e4a75f0e2bf0b1aed94578f144d15175f357bdc05e815e5c4a02b319eb4f',
  },
};

// COCO class ids we care about. Everything else is ignored.
const KINDS = {
  0: 'person', 1: 'bicycle', 2: 'car', 3: 'motorcycle',
  5: 'bus', 7: 'truck', 15: 'cat', 16: 'dog',
};
const INPUT = 640;
const CONFIDENCE = 0.35;
// Too weak to record, but enough to tell that a parked vehicle is still there.
const WEAK_CONFIDENCE = 0.15;
// Someone whose face is not visible has only the body to go by, so be surer.
const BODY_CONFIDENCE = 0.45;
// A confident body is enough for a visitor alert. Identity needs a usable
// face on both the small stream and the full-size still.
const FACE_CONFIDENCE = 0.70;
const FACE_MIN = 28;
const NMS_IOU = 0.45;
const FACE_PADDING = 0.15; // a little context around the face, but still a face shot

const downloads = new Map();
let sessions = null;
let loading = null;

export const modelStatus = () => Object.fromEntries(
  Object.entries(MODELS).map(([key, spec]) => [key, fs.existsSync(path.join(MODEL_DIR, spec.file))]),
);

async function ensureModel(key) {
  const spec = MODELS[key];
  const target = path.join(MODEL_DIR, spec.file);
  const valid = () => {
    if (!fs.existsSync(target)) return false;
    const hash = crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
    return hash === spec.sha256;
  };
  if (valid()) return target;
  if (!downloads.has(key)) {
    downloads.set(key, (async () => {
      fs.mkdirSync(MODEL_DIR, { recursive: true });
      const response = await fetch(spec.url);
      if (!response.ok) throw new Error(`Could not download ${spec.file} (HTTP ${response.status})`);
      const buffer = Buffer.from(await response.arrayBuffer());
      const hash = crypto.createHash('sha256').update(buffer).digest('hex');
      if (hash !== spec.sha256) throw new Error(`${spec.file} failed its checksum`);
      const tmp = `${target}.tmp`;
      fs.writeFileSync(tmp, buffer);
      fs.renameSync(tmp, target);
      return target;
    })().finally(() => downloads.delete(key)));
  }
  return downloads.get(key);
}

async function optionalSession(key) {
  try {
    const file = await ensureModel(key);
    return await ort.InferenceSession.create(file, {
      executionProviders: ['cpu'],
      graphOptimizationLevel: 'all',
      intraOpNumThreads: 2,
      interOpNumThreads: 1,
    });
  } catch (err) {
    console.warn(`${key} model unavailable (${err.message}); related detections will be skipped`);
    return null;
  }
}

export async function loadModels() {
  if (sessions) return sessions;
  if (!loading) {
    loading = (async () => {
      const detectPath = await ensureModel('detect');
      const detect = await ort.InferenceSession.create(detectPath, {
        executionProviders: ['cpu'],
        graphOptimizationLevel: 'all',
        intraOpNumThreads: 2,
        interOpNumThreads: 1,
      });
      const reid = await optionalSession('reid');
      const face = await optionalSession('face');
      const faceEmbed = await optionalSession('faceEmbed');
      if (!face || !faceEmbed) {
        console.warn('People are only recorded when a clear face is visible; face models are required.');
      }
      sessions = { detect, reid, face, faceEmbed };
      return sessions;
    })().catch((err) => { loading = null; throw err; });
  }
  return loading;
}

function nchw(raw, width, height) {
  const pixels = width * height;
  const data = new Float32Array(pixels * 3);
  for (let i = 0; i < pixels; i += 1) {
    data[i] = raw[i * 3] / 255;
    data[pixels + i] = raw[i * 3 + 1] / 255;
    data[pixels * 2 + i] = raw[i * 3 + 2] / 255;
  }
  return data;
}

// ArcFace expects RGB pixels scaled to [-1, 1].
function arcfaceInput(raw, size) {
  const pixels = size * size;
  const data = new Float32Array(pixels * 3);
  for (let i = 0; i < pixels; i += 1) {
    data[i] = (raw[i * 3] - 127.5) / 127.5;
    data[pixels + i] = (raw[i * 3 + 1] - 127.5) / 127.5;
    data[pixels * 2 + i] = (raw[i * 3 + 2] - 127.5) / 127.5;
  }
  return data;
}

function iou(a, b) {
  const ax = a[0] - a[2] / 2; const ay = a[1] - a[3] / 2;
  const bx = b[0] - b[2] / 2; const by = b[1] - b[3] / 2;
  const w = Math.min(ax + a[2], bx + b[2]) - Math.max(ax, bx);
  const h = Math.min(ay + a[3], by + b[3]) - Math.max(ay, by);
  if (w <= 0 || h <= 0) return 0;
  const area = w * h;
  return area / (a[2] * a[3] + b[2] * b[3] - area);
}

// The outlines in a picture of a vehicle, ignoring brightness and colour. For
// "is this the car that stood here before?" it is far better than the re-ID
// embedding: on real night footage it keeps 73% of the pairs of one parked car
// at 1% false matches, against 31%, and it survives a switch to infrared.
export async function outline(crop) {
  const W = 64;
  const H = 32;
  const { data, info } = await sharp(crop).greyscale().resize(W, H, { fit: 'fill' }).blur(0.6)
    .raw().toBuffer({ resolveWithObject: true });
  const light = (x, y) => Math.log(1 + data[(y * W + x) * info.channels]);
  const edges = [];
  for (let y = 1; y < H - 1; y += 1) {
    for (let x = 1; x < W - 1; x += 1) {
      edges.push(Math.hypot(light(x + 1, y) - light(x - 1, y), light(x, y + 1) - light(x, y - 1)));
    }
  }
  const mean = edges.reduce((sum, v) => sum + v, 0) / edges.length;
  const norm = Math.sqrt(edges.reduce((sum, v) => sum + (v - mean) ** 2, 0)) || 1;
  return edges.map((v) => (v - mean) / norm);
}

function nonMaxSuppression(candidates, limit = 12) {
  const kept = [];
  for (const item of candidates.sort((a, b) => b.confidence - a.confidence)) {
    if (kept.every((other) => iou(item.box, other.box) < NMS_IOU)) kept.push(item);
    if (kept.length >= limit) break;
  }
  return kept;
}

// 8x8 difference hash: stable enough to recognise the same vehicle from a
// fixed camera, and useful when the ReID model can't be loaded.
async function fingerprint(image) {
  const raw = await image.clone().resize(9, 8, { fit: 'fill', kernel: 'nearest' }).greyscale().raw().toBuffer();
  let bits = '';
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      bits += raw[y * 9 + x] < raw[y * 9 + x + 1] ? '1' : '0';
    }
  }
  let hex = '';
  for (let i = 0; i < bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
}

async function vehicleEmbedding(session, crop) {
  if (!session) return null;
  const raw = await sharp(crop).resize(128, 256, { fit: 'cover' }).removeAlpha().raw().toBuffer();
  const tensor = new ort.Tensor('float32', nchw(raw, 128, 256), [1, 3, 256, 128]);
  const result = await session.run({ images: tensor });
  const values = Array.from(result.embeddings.data);
  const norm = Math.sqrt(values.reduce((sum, v) => sum + v * v, 0)) || 1;
  return values.map((v) => v / norm);
}

// Find faces in the full frame once per scan, then match each to a person box.
async function findFaces(session, tensor, meta) {
  if (!session) return [];
  const result = await session.run({ images: tensor });
  const output = result.output0.data;
  const sx = meta.scale;
  const sy = meta.scale;
  const found = [];
  for (let i = 0; i < 300; i += 1) {
    const confidence = output[i * 6 + 4];
    if (confidence < FACE_CONFIDENCE) continue;
    const x1 = Math.max(0, Math.round(output[i * 6] * sx));
    const y1 = Math.max(0, Math.round(output[i * 6 + 1] * sy));
    const x2 = Math.min(meta.width, Math.round(output[i * 6 + 2] * sx));
    const y2 = Math.min(meta.height, Math.round(output[i * 6 + 3] * sy));
    const width = x2 - x1;
    const height = y2 - y1;
    if (width < FACE_MIN || height < FACE_MIN) continue;
    found.push({ box: [x1, y1, width, height], confidence });
  }
  return nonMaxSuppression(found, 20);
}

export function faceForPerson(personBox, faces) {
  const [px, py, pw, ph] = personBox;
  let best = null;
  for (const face of faces) {
    const [fx, fy, fw, fh] = face.box;
    if (face.confidence < FACE_CONFIDENCE || fw < FACE_MIN || fh < FACE_MIN) continue;
    // A carried bag can look like a face. Require the head area of this
    // specific body, even when a higher scoring candidate is nearby.
    const cx = (fx + fw / 2 - px) / pw;
    const cy = (fy + fh / 2 - py) / ph;
    if (cx < 0.08 || cx > 0.92 || cy < 0 || cy > 0.40) continue;
    if (fw > pw || fh > ph * 0.55 || fw / fh < 0.45 || fw / fh > 1.35) continue;
    const insideWidth = Math.min(fx + fw, px + pw) - Math.max(fx, px);
    const insideHeight = Math.min(fy + fh, py + ph) - Math.max(fy, py);
    if (insideWidth * insideHeight < 0.75 * fw * fh) continue;
    if (!best || face.confidence > best.confidence) best = face;
    // Prefer the largest face when confidences are close.
    if (best && Math.abs(face.confidence - best.confidence) < 0.05
      && fw * fh > best.box[2] * best.box[3]) best = face;
  }
  return best;
}

function paddedFace(box, width, height, padding = FACE_PADDING) {
  const [x, y, w, h] = box;
  const padX = Math.round(w * padding);
  const padY = Math.round(h * padding);
  const left = Math.max(0, x - padX);
  const top = Math.max(0, y - padY);
  const right = Math.min(width, x + w + padX);
  const bottom = Math.min(height, y + h + padY);
  return { left, top, width: right - left, height: bottom - top };
}

// `image` is the picture as JPEG bytes or an already decoded sharp image.
async function faceEmbedding(session, image, box) {
  if (!session) return null;
  const [x, y, w, h] = box;
  const raw = await (Buffer.isBuffer(image) ? sharp(image) : image)
    .extract({ left: x, top: y, width: w, height: h })
    .resize(112, 112, { fit: 'fill' })
    .removeAlpha().raw().toBuffer();
  const tensor = new ort.Tensor('float32', arcfaceInput(raw, 112), [1, 3, 112, 112]);
  const result = await session.run({ 'input.1': tensor });
  const values = Array.from(result['516'].data);
  const norm = Math.sqrt(values.reduce((sum, v) => sum + v * v, 0)) || 1;
  return values.map((v) => v / norm);
}

// Older face sightings kept only the padded JPEG and the original face box.
// Reverse the padding (including the 192px enlargement on stills) so we
// describe the selected face rather than searching the picture for a new one.
export async function savedFaceEmbedding(buffer, [x, y, w, h]) {
  const { faceEmbed } = await loadModels();
  if (!faceEmbed || !(w > 0 && h > 0)) throw new Error('Face recognition unavailable');
  const { width, height } = await sharp(buffer).metadata();
  const still = width >= 192 && width > w + 2 * Math.round(w * FACE_PADDING);
  const padding = still ? 0.6 : FACE_PADDING;
  const left = Math.min(x, Math.round(w * padding));
  const top = Math.min(y, Math.round(h * padding));
  const scale = still ? Math.max(1, width / (left + w + Math.round(w * padding))) : 1;
  const sx = Math.round(left * scale);
  const sy = Math.round(top * scale);
  return faceEmbedding(faceEmbed, buffer, [sx, sy, Math.min(width - sx, Math.round(w * scale)),
    Math.min(height - sy, Math.round(h * scale))]);
}

// The cameras' small picture shows a person at the gate about 20x40 pixels, so
// their face is a few pixels and can never be recognised. Faces are looked for
// in the camera's full 4K still instead, around where the small picture saw
// someone. `places` are boxes as fractions of the picture. Returns one item per
// clear face, like detect() does for a face it finds.
export async function facesInStill(buffer, places) {
  const { face, faceEmbed } = await loadModels();
  if (!face || !faceEmbed || !places.length) return [];
  const { data, info } = await sharp(buffer).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const picture = () => sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } });
  const { width: frameWidth, height: frameHeight } = info;
  const found = [];
  for (const [fx, fy, fw, fh] of places) {
    // Give the detector context, but only accept a face on the body in this still.
    const x = fx * frameWidth; const y = fy * frameHeight;
    const w = fw * frameWidth; const h = fh * frameHeight;
    const left = Math.max(0, Math.round(x - w * 0.75));
    const top = Math.max(0, Math.round(y - h * 0.3));
    const right = Math.min(frameWidth, Math.round(x + w * 1.75));
    const bottom = Math.min(frameHeight, Math.round(y + h));
    if (right - left < 16 || bottom - top < 16) continue;
    const region = { left, top, width: right - left, height: bottom - top };
    const meta = { width: region.width, height: region.height, scale: Math.max(region.width, region.height) / INPUT };
    const fitWidth = Math.max(1, Math.min(INPUT, Math.round(region.width / meta.scale)));
    const fitHeight = Math.max(1, Math.min(INPUT, Math.round(region.height / meta.scale)));
    const raw = await picture().extract(region).resize(fitWidth, fitHeight, { fit: 'fill' })
      .extend({ right: INPUT - fitWidth, bottom: INPUT - fitHeight, background: '#727272' })
      .raw().toBuffer();
    const tensor = new ort.Tensor('float32', nchw(raw, INPUT, INPUT), [1, 3, INPUT, INPUT]);
    const faces = await findFaces(face, tensor, meta);
    const best = faceForPerson([x - left, y - top, w, h], faces);
    if (!best) continue;
    const box = [best.box[0] + left, best.box[1] + top, best.box[2], best.box[3]];
    if (found.some((other) => iou(centred(other.bbox), centred(box)) > 0.3)) continue; // same face twice
    const embedding = await faceEmbedding(faceEmbed, picture(), box);
    // Head and shoulders, large enough to see who it is on the Detections page.
    const view = paddedFace(box, frameWidth, frameHeight, 0.6);
    const snapshot = await picture().extract(view)
      .resize({ width: Math.max(view.width, 192), withoutEnlargement: false }).jpeg({ quality: 88 }).toBuffer();
    found.push({
      kind: 'person', confidence: best.confidence, bbox: box, snapshot,
      fingerprint: null, embedding, frameWidth, frameHeight, still: true,
    });
  }
  return found;
}

const centred = ([x, y, w, h]) => [x + w / 2, y + h / 2, w, h];

// Enough of the surroundings to see who it is and what they are doing.
function surroundings([x, y, w, h], width, height) {
  const left = Math.max(0, Math.round(x - w));
  const top = Math.max(0, Math.round(y - h * 0.3));
  return {
    left,
    top,
    width: Math.min(width, Math.round(x + w * 2)) - left,
    height: Math.min(height, Math.round(y + h * 1.3)) - top,
  };
}

// Everything found in one picture. Two kinds of item need care:
// `weak: true` is a vehicle too unsure to record (only kind and bbox are set),
// and `faceless: true` is a person whose face cannot be made out.
export async function detect(buffer) {
  return (await detectFrame(buffer)).detections;
}

export async function detectFrame(buffer) {
  const { detect: detector, reid, face, faceEmbed } = await loadModels();
  const { width: frameWidth, height: frameHeight } = await sharp(buffer).metadata();
  if (!frameWidth || !frameHeight) throw new Error('Could not read captured frame');

  // Keep the picture's shape and fill the rest with grey, as in training.
  // Stretched to a square, people were found in less than half as many frames.
  const meta = { width: frameWidth, height: frameHeight, scale: Math.max(frameWidth, frameHeight) / INPUT };
  const fitWidth = Math.min(INPUT, Math.round(frameWidth / meta.scale));
  const fitHeight = Math.min(INPUT, Math.round(frameHeight / meta.scale));
  const resized = await sharp(buffer).resize(fitWidth, fitHeight, { fit: 'fill' })
    .extend({ right: INPUT - fitWidth, bottom: INPUT - fitHeight, background: '#727272' })
    .removeAlpha().raw().toBuffer();
  const tensor = new ort.Tensor('float32', nchw(resized, INPUT, INPUT), [1, 3, INPUT, INPUT]);
  const result = await detector.run({ images: tensor });
  const output = result.output0.data;
  const count = result.output0.dims[2];
  const classes = (result.output0.dims[1] - 4);

  const candidates = [];
  for (let anchor = 0; anchor < count; anchor += 1) {
    let bestClass = -1;
    let bestScore = 0;
    for (let c = 0; c < classes; c += 1) {
      const score = output[(4 + c) * count + anchor];
      if (score > bestScore) { bestScore = score; bestClass = c; }
    }
    if (!KINDS[bestClass] || bestScore < (isVehicle(KINDS[bestClass]) ? WEAK_CONFIDENCE : CONFIDENCE)) continue;
    candidates.push({
      kind: KINDS[bestClass],
      confidence: bestScore,
      box: [output[anchor], output[count + anchor], output[2 * count + anchor], output[3 * count + anchor]],
    });
  }

  const kept = nonMaxSuppression(candidates, 40);
  const needsFaces = kept.some((item) => item.kind === 'person');
  const faces = needsFaces && faceEmbed ? await findFaces(face, tensor, meta) : [];
  const detections = [];

  for (const item of kept) {
    const [cx, cy, w, h] = item.box;
    const sx = meta.scale;
    const sy = meta.scale;
    const left = Math.max(0, Math.round((cx - w / 2) * sx));
    const top = Math.max(0, Math.round((cy - h / 2) * sy));
    const width = Math.max(1, Math.min(Math.round(w * sx), meta.width - left));
    const height = Math.max(1, Math.min(Math.round(h * sy), meta.height - top));
    const personBox = [left, top, width, height];
    const frame = { frameWidth, frameHeight };
    if (left >= frameWidth || top >= frameHeight) continue; // in the grey part
    if (item.confidence < CONFIDENCE) {
      detections.push({ kind: item.kind, confidence: item.confidence, bbox: personBox, weak: true, ...frame });
      continue;
    }

    // People are told apart by their face only, never by their clothing. Without
    // a visible face it is still somebody, but nobody in particular.
    if (item.kind === 'person') {
      const matched = item.confidence >= BODY_CONFIDENCE && faceForPerson(personBox, faces);
      if (!matched) {
        if (item.confidence < BODY_CONFIDENCE) continue;
        detections.push({
          kind: 'person',
          faceless: true,
          confidence: item.confidence,
          bbox: personBox,
          snapshot: await sharp(buffer).extract(surroundings(personBox, frameWidth, frameHeight))
            .jpeg({ quality: 88 }).toBuffer(),
          fingerprint: null,
          embedding: null,
          ...frame,
        });
        continue;
      }
      faces.splice(faces.indexOf(matched), 1); // a face belongs to only one person in the frame
      const cropBox = paddedFace(matched.box, meta.width, meta.height);
      const snapshot = await sharp(buffer).extract(cropBox).jpeg({ quality: 88 }).toBuffer();
      detections.push({
        kind: 'person',
        confidence: matched.confidence,
        personBox,
        bbox: matched.box,
        snapshot,
        fingerprint: null,
        embedding: await faceEmbedding(faceEmbed, buffer, matched.box),
        ...frame,
      });
      continue;
    }

    const crop = await sharp(buffer).extract({ left, top, width, height }).jpeg({ quality: 82 }).toBuffer();
    detections.push({
      kind: item.kind,
      confidence: item.confidence,
      bbox: personBox,
      snapshot: crop,
      fingerprint: await fingerprint(sharp(crop)),
      embedding: await vehicleEmbedding(reid, crop),
      outline: isVehicle(item.kind) ? await outline(crop) : null,
      ...frame,
    });
  }
  return { detections, viewAt: bbox => parkingView(resized, INPUT, meta.scale, bbox) };
}
