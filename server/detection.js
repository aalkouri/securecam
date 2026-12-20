// Periodically grabs one frame from each enabled camera, runs local object
// detection, and writes sightings/alerts to SQLite.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { getCameras } from './store.js';
import { gridUrl, isTest, mediaClipPath } from './cameras.js';
import { detect, loadModels, modelStatus } from './detector.js';
import {
  MIN_SIGHTINGS, getSetting, setSetting, findMatch, findReviewCandidate,
  getObject, listLastSeen, createObject, updateObjectSignature, recordSighting, saveSnapshot,
  removeSnapshotIfUnreferenced, setAlertClip, counts, listZones,
} from './database.js';
import { ParkedVehicles, isVehicle, CONTINUOUS_MS } from './parked.js';
import { ALERT_CLIP_DIR, recordAlertClip, removeAlertClip } from './clips.js';

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';

function pointInPolygon(x, y, polygon) {
  if (!Array.isArray(polygon) || polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].x, yi = polygon[i].y;
    const xj = polygon[j].x, yj = polygon[j].y;
    const intersect = ((yi > y) !== (yj > y))
      && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}
const CAPTURE_TIMEOUT_MS = 15_000;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

function redact(text) {
  return String(text).replace(/(\w+:\/\/)[^@\s/]+@/g, '$1***@');
}

function inputArgs(url) {
  const clipFile = mediaClipPath(url);
  if (clipFile) {
    // test:// aliases for the sample videos are backed by real clip files.
    return ['-stream_loop', '-1', '-re', '-readrate_initial_burst', '2', '-i', clipFile];
  }
  if (isTest(url)) {
    return ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=15'];
  }
  const args = [];
  if (url.startsWith('rtsp')) args.push('-rtsp_transport', 'tcp', '-timeout', '10000000');
  args.push('-i', url);
  return args;
}

// One JPEG frame from the camera, without shelling out or echoing credentials.
function captureFrame(camera) {
  const url = gridUrl(camera);
  const args = [
    '-hide_banner', '-loglevel', 'error',
    ...inputArgs(url),
    '-frames:v', '1',
    '-f', 'image2pipe', '-vcodec', 'mjpeg',
    'pipe:1',
  ];
  return new Promise((resolve, reject) => {
    const proc = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const chunks = [];
    let size = 0;
    let stderr = '';
    let done = false;
    const finish = (err, buffer) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve(buffer);
    };
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      finish(new Error('Frame capture timed out'));
    }, CAPTURE_TIMEOUT_MS);
    proc.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_FRAME_BYTES) {
        proc.kill('SIGKILL');
        finish(new Error('Captured frame is too large'));
      } else chunks.push(chunk);
    });
    proc.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-2000); });
    proc.on('error', (err) => finish(new Error(`Failed to launch ffmpeg: ${err.message}`)));
    proc.on('close', () => {
      if (size && !done) finish(null, Buffer.concat(chunks));
      else if (!done) finish(new Error(redact(stderr.trim().split('\n').pop() || 'No frame captured')));
    });
  });
}

export class DetectionLoop {
  constructor() {
    this.timer = null;
    this.busy = false;
    this.lastRun = null;
    this.lastError = null;
    this.processed = 0;
    this.detections = 0;
    // Objects seen on each camera's previous scan, used to tell a still-visible
    // object from a genuine re-arrival.
    this.present = new Map();
    this.parked = new ParkedVehicles(listLastSeen);
  }

  get enabled() {
    return getSetting('detection.enabled', true);
  }

  set enabled(value) {
    setSetting('detection.enabled', Boolean(value));
    if (value) this.start(); else this.stop();
  }

  get intervalMs() {
    return getSetting('detection.intervalMs', 4000);
  }

  status(ownerId) {
    return {
      enabled: this.enabled,
      running: Boolean(this.timer),
      busy: this.busy,
      intervalMs: this.intervalMs,
      sightingGapMs: getSetting('detection.sightingGapMs', 60_000),
      alertCooldownMs: getSetting('detection.alertCooldownMs', 300_000),
      lastRun: this.lastRun,
      lastError: this.lastError,
      processed: this.processed,
      detections: this.detections,
      minSightings: MIN_SIGHTINGS,
      models: modelStatus(),
      ...counts(ownerId),
    };
  }

  start() {
    if (this.timer || !this.enabled) return;
    const run = () => { this.tick().catch(() => {}); };
    this.timer = setInterval(run, this.intervalMs);
    this.timer.unref();
    setTimeout(run, 1000).unref();
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
  }

  restart() {
    this.stop();
    if (this.enabled) this.start();
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    this.lastRun = new Date().toISOString();
    try {
      await loadModels();
      this.lastError = null;
    } catch (err) {
      this.lastError = err.message;
      this.busy = false;
      return;
    }
    try {
      for (const camera of getCameras().filter((c) => c.enabled)) {
        try {
          const frame = await captureFrame(camera);
          this.processed += 1;
          await this.saveAll(camera, await detect(frame));
        } catch (err) {
          console.warn(`Detection failed for ${camera.name}: ${err.message}`);
        }
      }
    } finally {
      this.busy = false;
    }
  }

  // Store everything found in one frame of one camera.
  async saveAll(camera, found, now = Date.now()) {
    const last = this.present.get(camera.id);
    const before = last && now - last.at <= CONTINUOUS_MS ? last.ids : new Set();
    const present = new Set();
    this.present.set(camera.id, { at: now, ids: present });
    this.parked.beginScan(camera.id, now);
    for (const item of found) {
      this.detections += 1;
      await this.save(camera, item, now, before, present);
    }
  }

  async save(camera, item, now, before, present) {
    // Cameras from before accounts get an owner at boot (index.js); the
    // fallback only covers a camera file edited by hand.
    const owner = camera.ownerId ?? 1;
    const seenAt = new Date(now).toISOString();
    // A parked vehicle is known by its place; everything else by its looks.
    const spot = isVehicle(item.kind) ? this.parked.match(camera.id, item, now) : null;
    const standing = spot && getObject(spot.objectId, owner);
    const match = standing ? { object: standing } : findMatch(owner, item.kind, item.embedding, item.fingerprint);
    // A weak face match to an already-named person becomes a fresh object so it
    // appears on the Detections page again instead of being silently absorbed.
    const candidate = match ? null : findReviewCandidate(owner, item.kind, item.embedding, item.fingerprint);
    const object = match
      ? match.object
      : createObject(owner, item.kind, item.embedding, item.fingerprint, candidate
        ? { objectId: candidate.object.id, score: candidate.score }
        : null);
    if (match) updateObjectSignature(object.id, item.embedding, item.fingerprint, seenAt);
    const wasPresent = before.has(object.id) || Boolean(standing && spot.stayed);
    present.add(object.id);
    if (isVehicle(item.kind)) this.parked.remember(camera.id, object.id, item, now);

    const snapshot = saveSnapshot(item.snapshot);
    // Zone crossing: if this detection lands inside a zone whose trigger
    // matches (any object, or this named object), raise a zone-coloured alert.
    const zones = listZones(owner, camera.id);
    const [bx, by, bw, bh] = item.bbox;
    const fw = item.frameWidth || 1;
    const fh = item.frameHeight || 1;
    const cx = (bx + bw / 2) / fw;
    const cy = (by + bh / 2) / fh;
    let zone = null;
    for (const z of zones) {
      if (z.trigger === 'object' && z.objectId && z.objectId !== object.id) continue;
      if (pointInPolygon(cx, cy, z.polygon)) { zone = z; break; }
    }
    const result = recordSighting({
      object, camera: { id: camera.id, name: camera.name },
      confidence: item.confidence,
      bbox: item.bbox,
      snapshot,
      seenAt,
      sightingGapMs: getSetting('detection.sightingGapMs', 60_000),
      alertCooldownMs: getSetting('detection.alertCooldownMs', 300_000),
      wasPresent,
      zoneName: zone ? zone.name : null,
      zoneColor: zone ? zone.color : null,
    });
    if (!result.sighting) {
      // No sighting was kept. Drop the file only if no other sighting shares it.
      removeSnapshotIfUnreferenced(snapshot);
    }
    if (result.alert) {
      // A unique name keeps a still-playing old clip intact until the new one
      // is ready; the replaced file is then removed.
      const clip = `${result.alert.id}-${Date.now()}.mp4`;
      recordAlertClip(camera, path.join(ALERT_CLIP_DIR, clip))
        .then(() => {
          const previous = setAlertClip(result.alert.id, clip);
          if (previous && previous !== clip) removeAlertClip(previous);
        })
        .catch((err) => console.warn(`Could not save clip for alert ${result.alert.id}: ${err.message}`));
    }
  }
}

export const detection = new DetectionLoop();
