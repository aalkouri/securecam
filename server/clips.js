// Save a short, browser-playable MP4 for each alert: five seconds before it and
// five seconds after it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './store.js';
import { liveSegments, segmentVideo } from './frames.js';
import { gridUrl, hdUrl, isTest, mediaClipPath } from './cameras.js';

export const ALERT_CLIP_DIR = path.join(DATA_DIR, 'alert-clips');
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const CLIP_VIDEO = [
  '-vf', "scale='min(1920,iw)':-2", '-r', '15', '-an',
  '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p',
];
const CLIP_SECONDS = 10;
const SEGMENT_WAIT_MS = 20_000; // for the seconds after the alert to be on disk
const CLIP_TIMEOUT_MS = 300_000;

function inputArgs(url) {
  const clipFile = mediaClipPath(url);
  if (clipFile) {
    // A test:// alias may point to a real video in data/clips, so capture it
    // the same way as an explicit clip:// URL.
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

function runFfmpeg(args, temp, input = null) {
  return new Promise((resolve, reject) => {
    const proc = spawn(FFMPEG, args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    proc.stdin.on('error', () => { /* ffmpeg stopped reading */ });
    proc.stdin.end(input);
    let stderr = '';
    let done = false;
    let timedOut = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill('SIGKILL'); } catch { /* already gone */ }
      // Wait for `close`: on Windows the temp file stays locked until ffmpeg exits.
    }, CLIP_TIMEOUT_MS);
    proc.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-2000); });
    proc.on('error', (err) => finish(new Error(`Failed to launch ffmpeg: ${err.message}`)));
    proc.on('close', (code) => {
      if (timedOut) return finish(new Error('Clip recording timed out'));
      if (code === 0 && fs.existsSync(temp) && fs.statSync(temp).size > 0) return finish(null);
      finish(new Error(stderr.trim().split('\n').pop() || `ffmpeg exited with code ${code}`));
    });
  });
}

// Cut from the always-on grid stream, which has the seconds before the alert as
// well. A full-quality stream has to be started first: by then whoever set off
// the alert was gone, and converting 4K video kept a small server busy.
async function recordBuffer(cameraId, at, temp) {
  const from = at - (CLIP_SECONDS / 2) * 1000;
  const to = at + (CLIP_SECONDS / 2) * 1000;
  const deadline = Date.now() + SEGMENT_WAIT_MS;
  let segments = liveSegments(cameraId);
  while (segments.length && segments.at(-1).endsAt < to && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    segments = liveSegments(cameraId);
  }
  const needed = segments.filter((s) => s.endsAt > from && s.endsAt - s.seconds * 1000 < to);
  if (!needed.length) return false;
  const skip = Math.max(0, (from - (needed[0].endsAt - needed[0].seconds * 1000)) / 1000);
  await runFfmpeg([
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'mp4', '-i', 'pipe:0',
    '-ss', skip.toFixed(2), '-t', String(CLIP_SECONDS),
    '-map', '0:v:0', ...CLIP_VIDEO, '-movflags', '+faststart',
    temp,
  ], temp, segmentVideo(needed));
  return true;
}

async function recordDirect(camera, temp) {
  const url = hdUrl(camera) || gridUrl(camera);
  await runFfmpeg([
    '-hide_banner', '-loglevel', 'error', '-y',
    ...inputArgs(url),
    '-t', String(CLIP_SECONDS),
    ...CLIP_VIDEO,
    '-movflags', '+faststart', temp,
  ], temp);
}

export function removeAlertClip(name) {
  if (!/^\d+(-\d+)?\.mp4$/i.test(name)) return;
  try { fs.unlinkSync(path.join(ALERT_CLIP_DIR, name)); } catch { /* already gone */ }
}

function safeRemove(file) {
  try { fs.rmSync(file, { force: true }); } catch { /* locked or already gone */ }
}

// Remove leftover partial clips from a crashed/interrupted recording.
export function cleanOrphanClips() {
  try {
    fs.mkdirSync(ALERT_CLIP_DIR, { recursive: true });
    for (const name of fs.readdirSync(ALERT_CLIP_DIR)) {
      if (name.endsWith('.tmp.mp4')) safeRemove(path.join(ALERT_CLIP_DIR, name));
    }
  } catch { /* directory missing or unreadable */ }
}

// `at` is when the picture that raised the alert was taken.
export async function recordAlertClip(camera, output, at = Date.now()) {
  fs.mkdirSync(ALERT_CLIP_DIR, { recursive: true });
  const temp = `${output}.tmp.mp4`;
  safeRemove(temp);
  try {
    if (!await recordBuffer(camera.id, at, temp)) await recordDirect(camera, temp);
    fs.renameSync(temp, output);
  } catch (err) {
    safeRemove(temp);
    throw err;
  }
}
