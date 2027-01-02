// Routes for what is on a Reolink camera's SD card, plus the camera controls
// that use the same HTTP API. Recordings are copied into data/card-cache first:
// the player can then seek, and the camera is read only once per clip.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './store.js';
import { assertCameraAllowed } from './guard.js';
import * as reolink from './reolink.js';

export const CARD_CACHE_DIR = path.join(DATA_DIR, 'card-cache');
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const CONVERT_TIMEOUT_MS = 10 * 60 * 1000;
const FILE_RE = /^[0-9a-f-]{36}_[0-9a-f]{32}_(original|hevc|avc|small)\.mp4$/;

// ---------- cache ----------

function cleanCardCache() {
  const files = [];
  for (const name of fs.readdirSync(CARD_CACHE_DIR)) {
    if (!FILE_RE.test(name)) continue; // a copy still being written
    const file = path.join(CARD_CACHE_DIR, name);
    try {
      const { size, mtimeMs } = fs.statSync(file);
      files.push({ file, size, mtimeMs });
    } catch { /* just removed */ }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let total = 0;
  for (const { file, size, mtimeMs } of files) {
    total += size;
    if (Date.now() - mtimeMs < CACHE_TTL_MS && total <= CACHE_MAX_BYTES) continue;
    try { fs.rmSync(file, { force: true }); } catch { /* being watched; next time */ }
  }
}

// One heavy job at a time, so several viewers cannot swamp a camera or the CPU.
// Small copies have their own line and never wait for a long 4K copy.
const queues = { full: Promise.resolve(), small: Promise.resolve() };
function inTurn(line, job) {
  const run = queues[line].then(job);
  queues[line] = run.catch(() => {});
  return run;
}

function convert(source, target, variant) {
  const temp = `${target}.part`;
  const video = variant === 'avc'
    ? ['-vf', "scale='min(1920,iw)':-2", '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p', '-threads', '2']
    : ['-c:v', 'copy'];
  // Safari only plays H.265 with this tag; it is wrong on an H.264 recording.
  const run = (tag) => new Promise((resolve) => {
    const proc = spawn(FFMPEG, [
      '-hide_banner', '-loglevel', 'error', '-y', '-i', source,
      '-map', '0:v:0', '-map', '0:a:0?', ...video, ...tag, '-c:a', 'aac',
      '-movflags', '+faststart', '-f', 'mp4', temp,
    ], { stdio: 'ignore', windowsHide: true });
    const timer = setTimeout(() => proc.kill('SIGKILL'), CONVERT_TIMEOUT_MS);
    const finish = (ok) => { clearTimeout(timer); resolve(ok); };
    proc.on('error', () => finish(false));
    proc.on('close', (code) => finish(code === 0));
  });
  return (async () => {
    const ok = variant !== 'hevc'
      ? await run([])
      : await run(['-tag:v', 'hvc1']) || await run([]);
    if (!ok) {
      fs.rmSync(temp, { force: true });
      throw new reolink.ReolinkError('That recording could not be prepared for playback.');
    }
    fs.renameSync(temp, target);
  })();
}

const pending = new Map(); // file name -> promise, so a double click shares one job

export async function prepare(cam, recordingName, variant) {
  const id = crypto.createHash('sha256').update(recordingName).digest('hex').slice(0, 32);
  const fileName = (v) => `${cam.id}_${id}_${v}.mp4`;
  const want = fileName(variant);
  if (!pending.has(want)) {
    pending.set(want, inTurn(variant === 'small' ? 'small' : 'full', async () => {
      cleanCardCache();
      const target = path.join(CARD_CACHE_DIR, want);
      if (fs.existsSync(target)) return;
      const original = path.join(CARD_CACHE_DIR, fileName('original'));
      if (!fs.existsSync(original)) await reolink.downloadRecording(cam, recordingName, original);
      if (variant !== 'original') await convert(original, target, variant);
    }).finally(() => pending.delete(want)));
  }
  await pending.get(want);
  return want;
}

// ---------- routes ----------

// `findCamera(id, req)` only ever returns a camera owned by the account.
export function registerCardRoutes(app, findCamera) {
  fs.mkdirSync(CARD_CACHE_DIR, { recursive: true });
  for (const name of fs.readdirSync(CARD_CACHE_DIR)) {
    if (!name.endsWith('.part')) continue;
    try { fs.rmSync(path.join(CARD_CACHE_DIR, name), { force: true }); } catch { /* locked */ }
  }
  cleanCardCache();
  setInterval(cleanCardCache, 60 * 60 * 1000).unref();

  const route = (method, suffix, handler) => {
    app[method](`/api/cameras/:id/card${suffix}`, async (req, res) => {
      const cam = findCamera(req.params.id, req);
      if (!cam) return res.status(404).json({ error: 'Camera not found' });
      if (!reolink.hasCardAccess(cam)) {
        return res.status(409).json({ error: 'Card access is not set up for this camera.' });
      }
      try {
        // Checked on use as well as on save: a hostname can change its address.
        await assertCameraAllowed(cam, req.user, 0);
        await handler(cam, req, res);
      } catch (err) {
        if (res.headersSent) return;
        // Never 401: the page would take that as being signed out of SecureCam.
        res.status(err instanceof reolink.ReolinkError ? 502 : 400).json({ error: err.message });
      }
    });
  };

  // A camera without one of these features leaves that part out. The camera is
  // asked one thing at a time rather than in parallel: it is a small device.
  route('get', '', async (cam, req, res) => {
    const info = { storage: await reolink.storage(cam) };
    if (req.query.clock === '1') {
      info.clockOffsetMinutes = await reolink.clockOffsetMinutes(cam).catch(() => null);
    }
    for (const key of ['motion', 'zoom', 'recording']) {
      try { info[key] = await reolink[key](cam); } catch { info[key] = null; }
    }
    res.json(info);
  });

  route('get', '/days', async (cam, req, res) => {
    res.json(await reolink.recordingDays(cam, String(req.query.month || '')));
  });

  route('get', '/clips', async (cam, req, res) => {
    res.json(await reolink.listRecordings(cam, String(req.query.date || '')));
  });

  route('post', '/prepare', async (cam, req, res) => {
    const name = reolink.checkRecordingName(req.body?.name);
    // A small copy opens within seconds. Without one, go straight to the full
    // recording; the reply's `variant` tells the page which it got.
    if (req.body?.small) {
      const small = await reolink.findSmallCopy(cam, req.body.start, req.body.end, req.body.alertTime);
      if (small) {
        const file = await prepare(cam, small, 'small');
        return res.json({ url: `/api/cameras/${cam.id}/card/file/${file}`, variant: 'small' });
      }
    }
    const variant = req.body?.original ? 'original' : (req.body?.hevc ? 'hevc' : 'avc');
    const file = await prepare(cam, name, variant);
    res.json({ url: `/api/cameras/${cam.id}/card/file/${file}`, variant });
  });

  route('get', '/file/:file', async (cam, req, res) => {
    const { file } = req.params;
    if (!FILE_RE.test(file) || !file.startsWith(`${cam.id}_`)) {
      return res.status(404).json({ error: 'Recording not found' });
    }
    res.set('Cache-Control', 'no-store');
    if (req.query.download === '1') {
      const label = String(req.query.as || '').replace(/[^\w-]/g, '').slice(0, 60) || 'recording';
      res.set('Content-Disposition', `attachment; filename="${label}.mp4"`);
    }
    res.sendFile(file, { root: CARD_CACHE_DIR }, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: 'Recording not found' });
    });
  });

  route('get', '/snapshot', async (cam, req, res) => {
    const jpeg = await reolink.snapshot(cam);
    res.set({ 'Cache-Control': 'no-store', 'Content-Type': 'image/jpeg' });
    res.send(jpeg);
  });

  route('put', '/zoom', async (cam, req, res) => {
    res.json(await reolink.setZoom(cam, req.body?.pos));
  });

  route('put', '/recording', async (cam, req, res) => {
    const { enabled, from, to } = req.body || {};
    res.json(await reolink.setRecording(cam, { enabled, from, to }));
  });

  // Erases every recording on the card, so the page asks the user to type this.
  route('post', '/format', async (cam, req, res) => {
    if (req.body?.confirm !== 'FORMAT') return res.status(400).json({ error: 'Type FORMAT to erase the card.' });
    const disk = (await reolink.storage(cam)).find((d) => d.id === req.body?.disk);
    if (!disk) return res.status(404).json({ error: 'No card found in the camera.' });
    await reolink.formatStorage(cam, disk.id);
    res.json({ ok: true });
  });
}
