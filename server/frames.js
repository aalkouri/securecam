// Pictures and video taken from a camera's always-on grid stream.
//
// The last ten minutes are already on disk as HLS segments, so nothing here asks
// the camera for anything. Opening a new connection for each picture took 4-7
// seconds per camera, so each one was only checked about every 23 seconds and
// someone could walk past in between.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { streams, STREAM_DIR } from './streams.js';

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const TIMEOUT_MS = 15_000;

// Newest last, as { file, seconds, endsAt }; empty without a live stream.
export function liveSegments(cameraId) {
  if (streams.status(cameraId).state !== 'live') return [];
  const dir = path.join(STREAM_DIR, streams.key(cameraId, 'grid'));
  const found = [];
  try {
    let seconds = 0;
    for (const line of fs.readFileSync(path.join(dir, 'index.m3u8'), 'utf8').split(/\r?\n/)) {
      if (line.startsWith('#EXTINF:')) seconds = parseFloat(line.slice(8)) || 0;
      else if (/^[\w-]+\.m4s$/.test(line)) found.push({ file: path.join(dir, line), seconds });
    }
    for (const segment of found) segment.endsAt = fs.statSync(segment.file).mtimeMs;
  } catch { return []; } // the stream restarted underneath us
  return found;
}

// Playable video made of some of those segments.
export function segmentVideo(segments) {
  const init = path.join(path.dirname(segments[0].file), 'init.mp4');
  return Buffer.concat([init, ...segments.map((s) => s.file)].map((file) => fs.readFileSync(file)));
}

// The last picture in a piece of video, as a JPEG.
function lastPicture(video) {
  return new Promise((resolve, reject) => {
    const proc = spawn(FFMPEG, [
      '-hide_banner', '-loglevel', 'error', '-f', 'mp4', '-i', 'pipe:0',
      '-an', '-vf', 'fps=2', '-q:v', '2', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const chunks = [];
    const timer = setTimeout(() => proc.kill('SIGKILL'), TIMEOUT_MS);
    proc.stdout.on('data', (chunk) => chunks.push(chunk));
    proc.stdin.on('error', () => { /* ffmpeg stopped reading */ });
    proc.on('error', (err) => { clearTimeout(timer); reject(err); });
    proc.on('close', () => {
      clearTimeout(timer);
      const all = Buffer.concat(chunks);
      const start = all.lastIndexOf(Buffer.from([0xff, 0xd8, 0xff]));
      if (start < 0) reject(new Error('No frame in the live stream'));
      else resolve(all.subarray(start));
    });
    proc.stdin.end(video);
  });
}

// The newest picture of a camera as { jpeg, at }. Null without a live stream, and
// { jpeg: null } when nothing was recorded since `after` (an earlier `at`).
export async function newestFrame(cameraId, after = 0) {
  const segments = liveSegments(cameraId).slice(-2);
  if (!segments.length) return null;
  const { endsAt: at, seconds } = segments.at(-1);
  if (at <= after) return { jpeg: null, at };
  // Cameras now and then end a segment after a tenth of a second.
  return { jpeg: await lastPicture(segmentVideo(seconds < 1 ? segments : segments.slice(-1))), at };
}
