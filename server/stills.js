// One small still picture per camera, for the boxes beside the main feed.
//
// The picture is the newest frame of the always-on grid stream, read from the
// segments already on disk, so the camera is not asked for anything. When there
// is no live stream, a frame of the newest recording on the camera's SD card is
// used instead. The last picture is kept in data/stills/, so a camera that goes
// offline (or a restarted server) still has something to show, with its time.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './store.js';
import { assertCameraAllowed } from './guard.js';
import { CARD_CACHE_DIR, prepare } from './card.js';
import { streams, STREAM_DIR } from './streams.js';
import * as reolink from './reolink.js';

const STILL_DIR = path.join(DATA_DIR, 'stills');
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FRESH_MS = 10_000;
const CARD_RETRY_MS = 5 * 60 * 1000;
const FRAME_TIMEOUT_MS = 15_000;
const MAX_UTC_OFFSET_MS = 14 * 60 * 60 * 1000;

// camera id -> { at, source, jpeg }. `at` is an ISO time for a live picture. For
// a card picture it is the camera's own clock, which has no time zone.
const stills = new Map();
const state = new Map(); // camera id -> { checkedAt, cardAt, pending }

const imageFile = (id) => path.join(STILL_DIR, `${id}.jpg`);
const infoFile = (id) => path.join(STILL_DIR, `${id}.json`);

function stateOf(id) {
  if (!state.has(id)) state.set(id, { checkedAt: 0, cardAt: 0, pending: null });
  return state.get(id);
}

function stored(id) {
  if (!stills.has(id)) {
    try {
      const { at, source } = JSON.parse(fs.readFileSync(infoFile(id), 'utf8'));
      stills.set(id, { at, source, jpeg: fs.readFileSync(imageFile(id)) });
    } catch { return null; }
  }
  return stills.get(id);
}

// `mine` is the state the job started with: after forgetStill() it is no longer
// the current one, and a late picture of the old address is thrown away.
function keep(id, mine, still) {
  if (state.get(id) !== mine) return;
  stills.set(id, still);
  try {
    fs.writeFileSync(imageFile(id), still.jpeg);
    fs.writeFileSync(infoFile(id), JSON.stringify({ at: still.at, source: still.source }));
  } catch (err) {
    console.warn(`Could not save a still picture: ${err.code || err.message}`);
  }
}

// Forget a camera's picture (it was removed, or may now be another camera).
export function forgetStill(id) {
  stills.delete(id);
  state.delete(id);
  for (const file of [imageFile(id), infoFile(id)]) {
    try { fs.rmSync(file, { force: true }); } catch { /* cleaned up at next boot */ }
  }
}

// One frame at a time, so a page full of cameras is not a burst of ffmpegs.
let line = Promise.resolve();
function grabFrame(inputArgs, input = null) {
  const run = line.then(() => new Promise((resolve, reject) => {
    const proc = spawn(FFMPEG, [
      '-hide_banner', '-loglevel', 'error', ...inputArgs,
      '-frames:v', '1', '-an', '-vf', "scale='min(480,iw)':-2", '-q:v', '5',
      '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const chunks = [];
    const timer = setTimeout(() => proc.kill('SIGKILL'), FRAME_TIMEOUT_MS);
    proc.stdout.on('data', (chunk) => chunks.push(chunk));
    proc.stdin.on('error', () => { /* ffmpeg has its frame and stopped reading */ });
    proc.on('error', (err) => { clearTimeout(timer); reject(err); });
    proc.on('close', () => {
      clearTimeout(timer);
      const jpeg = Buffer.concat(chunks);
      if (jpeg[0] === 0xff && jpeg[1] === 0xd8) resolve(jpeg);
      else reject(new Error('No frame'));
    });
    proc.stdin.end(input);
  }));
  line = run.catch(() => {});
  return run;
}

// Returns false when there is no live stream to take a picture from.
async function fromLiveStream(cam, mine) {
  if (streams.status(cam.id).state !== 'live') return false;
  try {
    const dir = path.join(STREAM_DIR, streams.key(cam.id, 'grid'));
    const playlist = fs.readFileSync(path.join(dir, 'index.m3u8'), 'utf8');
    const segment = playlist.split(/\r?\n/).filter((l) => /^[\w-]+\.m4s$/.test(l)).pop();
    if (!segment) return false;
    const file = path.join(dir, segment);
    const at = fs.statSync(file).mtime.toISOString();
    if (stored(cam.id)?.at === at) return true; // nothing new was recorded
    const input = Buffer.concat([fs.readFileSync(path.join(dir, 'init.mp4')), fs.readFileSync(file)]);
    keep(cam.id, mine, { at, source: 'live', jpeg: await grabFrame(['-f', 'mp4', '-i', 'pipe:0'], input) });
    return true;
  } catch {
    return false; // the stream restarted underneath us
  }
}

async function newestClips(cam) {
  const now = new Date();
  for (const back of [0, 1]) {
    const month = new Date(Date.UTC(now.getFullYear(), now.getMonth() - back, 1)).toISOString().slice(0, 7);
    const day = (await reolink.recordingDays(cam, month)).pop();
    if (day) return (await reolink.listRecordings(cam, day)).slice(0, 3);
  }
  return [];
}

// Only the camera's small copy of a recording is used: a full 4K clip is far
// too much to fetch for a thumbnail. The newest clip may not have one yet.
async function fromCard(cam, user, mine) {
  await assertCameraAllowed(cam, user, 0);
  for (const clip of await newestClips(cam)) {
    const last = stored(cam.id);
    if (last?.source === 'card' && last.at === clip.start) return;
    // The camera's clock has no time zone, so a live picture only gives way to
    // a clip that is newer in every time zone.
    if (last?.source === 'live' && Date.parse(`${clip.start}Z`) < Date.parse(last.at) + MAX_UTC_OFFSET_MS) return;
    const small = await reolink.findSmallCopy(cam, clip.start, clip.end);
    if (!small) continue;
    const file = path.join(CARD_CACHE_DIR, await prepare(cam, small, 'small'));
    const jpeg = await grabFrame(['-ss', '2', '-i', file]).catch(() => grabFrame(['-i', file]));
    keep(cam.id, mine, { at: clip.start, source: 'card', jpeg });
    return;
  }
}

async function update(cam, user) {
  const mine = stateOf(cam.id);
  if (!cam.enabled || Date.now() - mine.checkedAt < FRESH_MS) return;
  mine.pending ||= fromLiveStream(cam, mine).then((live) => {
    mine.checkedAt = Date.now();
    if (live || !reolink.hasCardAccess(cam) || Date.now() - mine.cardAt < CARD_RETRY_MS) return;
    mine.cardAt = Date.now();
    // Takes a while, so it is not waited for: the page asks again soon.
    fromCard(cam, user, mine).catch(() => { /* card unreachable; tried again later */ });
  }).finally(() => { mine.pending = null; });
  await mine.pending;
}

// `findCamera(id, req)` only ever returns a camera owned by the account.
export function registerStillRoutes(app, findCamera, cameraIds) {
  fs.mkdirSync(STILL_DIR, { recursive: true });
  const known = new Set(cameraIds);
  for (const name of fs.readdirSync(STILL_DIR)) {
    if (!known.has(name.replace(/\.(jpg|json)$/, ''))) fs.rmSync(path.join(STILL_DIR, name), { force: true });
  }

  // When the picture is from and where to load it; `url` is null without one.
  app.get('/api/cameras/:id/still', async (req, res) => {
    const cam = findCamera(req.params.id, req);
    if (!cam) return res.status(404).json({ error: 'Camera not found' });
    await update(cam, req.user);
    const still = stored(cam.id);
    res.set('Cache-Control', 'no-store');
    if (!still) return res.json({ url: null });
    res.json({
      url: `/api/cameras/${cam.id}/still.jpg?at=${encodeURIComponent(still.at)}`,
      at: still.at,
      source: still.source,
    });
  });

  app.get('/api/cameras/:id/still.jpg', (req, res) => {
    const cam = findCamera(req.params.id, req);
    const still = cam && stored(cam.id);
    if (!still) return res.status(404).json({ error: 'No picture yet' });
    res.set({ 'Cache-Control': 'no-store', 'Content-Type': 'image/jpeg' });
    res.send(still.jpeg);
  });
}
