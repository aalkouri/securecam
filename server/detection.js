// Periodically grabs one frame from each enabled camera, runs local object
// detection, and writes sightings/alerts to SQLite.
import { spawn } from 'node:child_process';
import sharp from 'sharp';
import path from 'node:path';
import { getCameras } from './store.js';
import { gridUrl, isTest, mediaClipPath } from './cameras.js';
import { detect, detectFrame, facesInStill, loadModels, modelStatus } from './detector.js';
import { hasCardAccess, snapshot as cameraStill } from './reolink.js';
import {
  MIN_SIGHTINGS, getSetting, setSetting, findMatch, findReviewCandidate,
  getObject, getFacelessObject, listLastSeen, createObject, updateObjectSignature, recordSighting, saveSnapshot,
  removeSnapshotIfUnreferenced, setAlertClip, counts, listZones, markVehicleDeparted,
} from './database.js';
import { ParkedVehicles, isVehicle, CONTINUOUS_MS } from './parked.js';
import { Visitors } from './visitors.js';
import { newestFrame } from './frames.js';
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
// After a face was recognised, the same person is not also reported as someone
// whose face could not be seen when they turn away.
const RECOGNISED_MS = 60_000;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
// While someone is in view, faces are looked for in the camera's 4K still: up
// to this many, one about every second, stopping early once enough faces were
// found or nobody has been seen for a while. People often look down or away: a
// man reading his phone in the parking lot showed his face in 2 of 23 seconds.
const STILLS_PER_VISIT = 40;
const STILL_GAP_MS = 1000;
const FACES_PER_VISIT = 4;
const PERSON_GONE_MS = 10_000;
// A vehicle only gets a record of its own from a picture this sure and this
// large. On the owner's cameras everything less sure was a bin, a blur or part
// of a fence (all at most 0.46), the real vehicles 0.48 and up. Less sure
// pictures still count for a vehicle that is already known.
const NEW_VEHICLE_CONFIDENCE = 0.5;
const NEW_VEHICLE_MIN = [24, 16];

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

// One JPEG frame straight from the camera, for when its live stream is not
// running. Slow: it opens a new connection. Credentials are never echoed.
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

// Two accounts may watch the same camera; they share one still a second.
const stills = new Map(); // camera address -> { at, picture }
function sharedStill(camera) {
  const key = `${camera.host}:${camera.apiPort}`;
  const cached = stills.get(key);
  if (cached && Date.now() - cached.at < 900) return cached.picture;
  const picture = cameraStill(camera);
  stills.set(key, { at: Date.now(), picture });
  picture.catch(() => stills.delete(key));
  return picture;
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
    this.visitors = new Visitors();
    this.recognisedAt = new Map(); // camera id -> when a face was last recognised
    this.working = new Set(); // cameras being checked right now
    this.frameAt = new Map(); // camera id -> time of the last picture checked
    this.line = Promise.resolve(); // detection runs on one picture at a time
    this.people = new Map(); // camera id -> last time a body needed a 4K face check
    this.hunting = new Set(); // cameras whose 4K stills are being searched for faces
    this.stillFailedAt = new Map(); // camera id -> when its still last failed
  }

  // A name can be saved while a vehicle is parked or a person still in view.
  // Keep presence and vacancy checks attached to the surviving identity.
  remapMerged(id, mergedIds) {
    if (!mergedIds.length) return;
    const merged = new Set(mergedIds);
    for (const { ids } of this.present.values()) {
      for (const old of ids) if (merged.has(old)) {
        ids.delete(old);
        ids.add(id);
      }
    }
    this.parked.remapMerged(id, merged);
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
    this.busy = false;
    // Each camera on its own, so one that is offline does not hold up the rest.
    // A printer's camera is only watched, never searched for people or vehicles.
    for (const camera of getCameras().filter((c) => c.enabled && c.type !== 'bambu')) {
      this.check(camera).catch((err) => console.warn(`Detection failed for ${camera.name}: ${err.message}`));
    }
  }

  async check(camera) {
    if (this.working.has(camera.id)) return;
    this.working.add(camera.id);
    try {
      const frame = await newestFrame(camera.id, this.frameAt.get(camera.id)).catch(() => null)
        || { jpeg: await captureFrame(camera), at: Date.now() };
      if (!frame.jpeg) return; // nothing new since the last check
      this.frameAt.set(camera.id, frame.at);
      const job = this.line.then(async () => {
        this.processed += 1;
        const { detections, viewAt } = await detectFrame(frame.jpeg);
        await this.saveAll(camera, detections, frame.at, viewAt);
      });
      this.line = job.catch(() => {});
      await job;
    } finally {
      this.working.delete(camera.id);
    }
  }

  // Store everything found in one frame of one camera.
  async saveAll(camera, found, now = Date.now(), viewAt = null) {
    const last = this.present.get(camera.id);
    const before = last && now - last.at <= CONTINUOUS_MS ? last.ids : new Set();
    const present = new Set();
    this.present.set(camera.id, { at: now, ids: present });
    const interval = this.intervalMs;
    this.parked.beginScan(camera.id, now, interval, found);
    let needsFaces = false;
    for (const item of found) {
      if (item.weak) {
        this.parked.stillThere(camera.id, item, now);
        continue;
      }
      if (item.kind === 'person' && !item.faceless) this.recognisedAt.set(camera.id, now);
      // Judged for every one of them, so that the scene is learned.
      const group = item.faceless ? 'person' : 'animal';
      if ((item.faceless || item.kind === 'cat' || item.kind === 'dog')
        && !this.visitors.seen(camera.id, group, item, now)) continue;
      if (item.faceless) needsFaces = true;
      if (item.faceless && now - (this.recognisedAt.get(camera.id) ?? -Infinity) < RECOGNISED_MS) continue;
      this.detections += 1;
      if (viewAt && isVehicle(item.kind)) item.view = viewAt(item.bbox);
      await this.save(camera, item, now, before, present);
    }
    this.parked.checkVacancies(camera.id, found, now, interval, viewAt, (objectId, place) =>
      markVehicleDeparted(camera.ownerId ?? 1, objectId, place));
    if (needsFaces) {
      this.people.set(camera.id, Date.now());
      this.findFaces(camera);
    }
  }

  // Someone is in view whose face the small picture cannot show: look for it in
  // the camera's 4K stills for as long as they stay.
  async findFaces(camera) {
    if (this.hunting.has(camera.id) || !hasCardAccess(camera)) return;
    if (Date.now() - (this.stillFailedAt.get(camera.id) ?? -Infinity) < 60_000) return;
    this.hunting.add(camera.id);
    try {
      let faces = 0;
      for (let i = 0; i < STILLS_PER_VISIT && faces < FACES_PER_VISIT; i += 1) {
        const seen = this.people.get(camera.id);
        if (!seen || Date.now() - seen > PERSON_GONE_MS) break;
        const started = Date.now();
        let still;
        try {
          still = await sharedStill(camera);
        } catch (err) {
          this.stillFailedAt.set(camera.id, Date.now());
          console.warn(`No 4K still from ${camera.name}: ${err.message}`);
          break;
        }
        const job = this.line.then(async () => {
          // The small picture is a few seconds behind, and someone walking has
          // moved on since: find them in the still itself, where they are now.
          const preview = await sharp(still).resize(640).jpeg({ quality: 85 }).toBuffer();
          const people = (await detect(preview)).filter(d => d.kind === 'person' && !d.weak)
            .map(d => {
              const [x, y, w, h] = d.personBox ?? d.bbox;
              return [x / d.frameWidth, y / d.frameHeight, w / d.frameWidth, h / d.frameHeight];
            });
          // Never search an old location when this still has no person there.
          if (!people.length) return 0;
          const found = await facesInStill(still, people);
          const at = Date.now();
          const present = new Set();
          for (const item of found) {
            this.recognisedAt.set(camera.id, at);
            this.detections += 1;
            await this.save(camera, item, at, new Set(), present);
          }
          return found.length;
        });
        this.line = job.catch(() => {});
        faces += await job;
        await new Promise((resolve) => { setTimeout(resolve, Math.max(0, STILL_GAP_MS - (Date.now() - started))); });
      }
    } catch (err) {
      console.warn(`Face search failed for ${camera.name}: ${err.message}`);
    } finally {
      this.hunting.delete(camera.id);
    }
  }

  async save(camera, item, now, before, present) {
    // Cameras from before accounts get an owner at boot (index.js); the
    // fallback only covers a camera file edited by hand.
    const owner = camera.ownerId ?? 1;
    const seenAt = new Date(now).toISOString();
    // A parked vehicle is known by its place; everything else by its looks.
    const spot = isVehicle(item.kind) ? this.parked.match(camera.id, item, now) : null;
    if (spot?.obscured) return;
    const standing = spot && getObject(spot.objectId, owner);
    // One vehicle cannot be in two places: not again in this picture, and not
    // one that is still parked somewhere else in it.
    if (standing && present.has(standing.id)) return;
    const elsewhere = isVehicle(item.kind)
      ? new Set([...present, ...this.parked.standing(camera.id, now)])
      : item.kind === 'person' ? present : new Set();
    const known = item.faceless ? getFacelessObject(owner) : standing;
    const match = known ? { object: known }
      : findMatch(owner, item.kind, item.embedding, item.fingerprint, elsewhere, item.view);
    // A weak face match to an already-named person becomes a fresh object so it
    // appears on the Detections page again instead of being silently absorbed.
    if (!match && isVehicle(item.kind) && (item.confidence < NEW_VEHICLE_CONFIDENCE
      || item.bbox[2] < NEW_VEHICLE_MIN[0] || item.bbox[3] < NEW_VEHICLE_MIN[1])) {
      this.parked.stillThere(camera.id, item, now);
      return;
    }
    const candidate = match ? null : findReviewCandidate(owner, item.kind, item.embedding, item.fingerprint);
    const object = match
      ? match.object
      : createObject(owner, item.kind, item.embedding, item.fingerprint, candidate
        ? { objectId: candidate.object.id, score: candidate.score }
        : null);
    const returned = isVehicle(item.kind) && this.parked.departed(camera.id, object.id);
    const wasPresent = !returned && (Boolean(standing) || before.has(object.id));
    present.add(object.id);
    const place = isVehicle(item.kind) && this.parked.remember(camera.id, object.id, item, now, spot?.moved);
    // Do not replace a parked car's signature while a possible replacement
    // is still being evaluated.
    if (place || (match && !isVehicle(item.kind))) {
      updateObjectSignature(object.id, item.embedding, item.fingerprint, seenAt, place);
    }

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
      faceEmbedding: item.kind === 'person' ? item.embedding : null,
      confidence: item.confidence,
      bbox: item.bbox,
      snapshot,
      seenAt,
      sightingGapMs: getSetting('detection.sightingGapMs', 60_000),
      alertCooldownMs: getSetting('detection.alertCooldownMs', 300_000),
      wasPresent,
      returned,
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
      recordAlertClip(camera, path.join(ALERT_CLIP_DIR, clip), now)
        .then(() => {
          const previous = setAlertClip(result.alert.id, clip);
          if (previous && previous !== clip) removeAlertClip(previous);
        })
        .catch((err) => console.warn(`Could not save clip for alert ${result.alert.id}: ${err.message}`));
    }
  }
}

export const detection = new DetectionLoop();
