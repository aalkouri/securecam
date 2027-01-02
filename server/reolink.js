// Client for the HTTP API built into Reolink cameras: recordings on the SD
// card, snapshots, zoom, storage and recording schedule. Live video does not
// come through here; that is RTSP, in streams.js.
//
// The camera's password and session token must never reach a log, an error
// message or the browser. Every error thrown here is a ReolinkError whose text
// is written by us, never the camera's reply or the request URL (the token is
// part of that URL).
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const REQUEST_TIMEOUT_MS = 15_000;
// A busy home connection can stall for a while in the middle of a large clip.
const DOWNLOAD_STALL_MS = 45_000;
const DOWNLOAD_TRIES = 3;
const MAX_REPLY_BYTES = 4 * 1024 * 1024;
const MAX_CLIP_BYTES = 1024 * 1024 * 1024;
// Cameras lock the account after repeated wrong passwords, so after one
// refusal wait before trying the same password again.
const LOGIN_BACKOFF_MS = 60_000;
const RSP_LOGIN_REQUIRED = -6;
const CHANNEL = 0;

export class ReolinkError extends Error {
  constructor(message, code = null, { broken = false } = {}) {
    super(message);
    this.name = 'ReolinkError';
    this.code = code;
    this.broken = broken; // the connection failed, so trying again may work
  }
}

export function hasCardAccess(cam) {
  return cam?.type === 'reolink' && Boolean(cam.apiPort);
}

// ---------- requests ----------

function open(cam, query, { method = 'GET', body = null, timeout = REQUEST_TIMEOUT_MS } = {}) {
  const secure = cam.apiSecure !== false;
  return new Promise((resolve, reject) => {
    const req = (secure ? https : http).request({
      host: cam.host,
      port: cam.apiPort,
      path: `/cgi-bin/api.cgi?${new URLSearchParams(query)}`,
      method,
      headers: body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {},
      // Reolink cameras ship a self-signed certificate. The connection is
      // still encrypted, which is what keeps the password off the wire.
      rejectUnauthorized: false,
      timeout, // silence on the socket, not total time
    }, resolve);
    req.on('timeout', () => req.destroy(new ReolinkError('The camera did not answer in time.', null, { broken: true })));
    req.on('error', (err) => reject(connectionError(err)));
    req.end(body);
  });
}

function connectionError(err) {
  if (err instanceof ReolinkError) return err;
  if (err.code === 'ECONNREFUSED') {
    return new ReolinkError('The camera refused card access. Turn on HTTPS (or HTTP) in the Reolink app under Server Settings and check the card access port.');
  }
  if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') return new ReolinkError('Could not find the camera\'s address.');
  if (err.code === 'EPROTO' || /SSL/i.test(err.code || '')) {
    return new ReolinkError('The card access port did not answer with HTTPS. Check the port, or whether it is the camera\'s HTTP port.');
  }
  return new ReolinkError('Could not reach the camera for card access.', null, { broken: true });
}

async function readBody(res) {
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of res) {
      size += chunk.length;
      if (size > MAX_REPLY_BYTES) throw new ReolinkError('The camera sent an unexpected reply.');
      chunks.push(chunk);
    }
  } catch (err) {
    throw connectionError(err);
  }
  return Buffer.concat(chunks);
}

async function post(cam, query, commands) {
  const res = await open(cam, query, { method: 'POST', body: JSON.stringify(commands) });
  const body = await readBody(res);
  try {
    const reply = JSON.parse(body.toString('utf8'))[0];
    if (reply && typeof reply === 'object') return reply;
  } catch { /* handled below */ }
  throw new ReolinkError('That port did not answer like a Reolink camera.');
}

// ---------- sign-in ----------

const sessions = new Map(); // camera id -> { who, token, expires, pending, blockedUntil }

function sessionFor(cam) {
  const who = JSON.stringify([cam.host, cam.apiPort, cam.apiSecure !== false, cam.username, cam.password]);
  let session = sessions.get(cam.id);
  if (!session || session.who !== who) {
    session = { who, token: null, expires: 0, pending: null, blockedUntil: 0 };
    sessions.set(cam.id, session);
  }
  return session;
}

async function login(cam, session) {
  if (Date.now() < session.blockedUntil) {
    throw new ReolinkError('The camera rejected the username or password. Wait a minute before trying again.');
  }
  const reply = await post(cam, { cmd: 'Login' }, [{
    cmd: 'Login',
    action: 0,
    param: { User: { Version: '0', userName: cam.username, password: cam.password } },
  }]);
  const token = reply.value?.Token;
  if (reply.code !== 0 || !token?.name) {
    session.blockedUntil = Date.now() + LOGIN_BACKOFF_MS;
    throw new ReolinkError('The camera rejected the username or password.');
  }
  session.token = String(token.name);
  // Renew a minute early so a token does not run out halfway through.
  session.expires = Date.now() + Math.max(30, Number(token.leaseTime || 3600) - 60) * 1000;
  return session.token;
}

// Requests that arrive together share one sign-in: cameras allow few sessions.
function tokenFor(cam) {
  const session = sessionFor(cam);
  if (session.token && Date.now() < session.expires) return Promise.resolve(session.token);
  session.pending ||= login(cam, session).finally(() => { session.pending = null; });
  return session.pending;
}

function dropToken(cam, token) {
  const session = sessionFor(cam);
  if (session.token === token) session.token = null;
}

async function command(cam, cmd, param, action = 0) {
  for (let attempt = 0; ; attempt += 1) {
    const token = await tokenFor(cam);
    const reply = await post(cam, { cmd, token }, [{ cmd, action, param }]);
    if (reply.code === 0) return reply;
    const code = Number(reply.error?.rspCode);
    if (code === RSP_LOGIN_REQUIRED && attempt === 0) {
      dropToken(cam, token);
      continue;
    }
    throw new ReolinkError(`The camera could not do that (${cmd}).`, Number.isFinite(code) ? code : null);
  }
}

// ---------- recordings ----------

const pad = (n) => String(n).padStart(2, '0');

// Cameras report their own wall-clock time without a time zone. It is passed on
// as such, so a clip shows the time printed in its picture.
function stamp(t) {
  if (!t) return null;
  return `${t.year}-${pad(t.mon)}-${pad(t.day)}T${pad(t.hour)}:${pad(t.min)}:${pad(t.sec)}`;
}

// Search uses the camera's wall clock. Measure its UTC offset so an alert
// still opens the right day when viewed from a different time zone.
export async function clockOffsetMinutes(cam) {
  const reply = await command(cam, 'GetTime', {});
  const wall = parseStamp(stamp(reply.value?.Time));
  return Math.round((wall - Date.now()) / 60_000);
}

function parseDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!match) throw new ReolinkError('Choose a valid date.');
  const [year, mon, day] = match.slice(1).map(Number);
  const real = new Date(Date.UTC(year, mon - 1, day));
  if (real.getUTCMonth() !== mon - 1 || real.getUTCDate() !== day) throw new ReolinkError('Choose a valid date.');
  return { year, mon, day };
}

// The name comes back from the browser, so only accept what a recording on the
// card looks like, e.g. Mp4Record/2026-12-19/RecM01_20261219_081500_081530_0.mp4
export function checkRecordingName(value) {
  const name = String(value || '');
  if (name.length > 300 || !/^[\w./-]+\.mp4$/i.test(name) || name.split('/').includes('..')) {
    throw new ReolinkError('Unknown recording.');
  }
  return name;
}

function searchParam(start, end, onlyStatus, streamType = 'main') {
  return { Search: { channel: CHANNEL, onlyStatus, streamType, StartTime: start, EndTime: end } };
}

// Days of a month ("2026-12") that have recordings.
export async function recordingDays(cam, month) {
  const { year, mon } = parseDate(`${month}-01`);
  const last = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  const reply = await command(cam, 'Search', searchParam(
    { year, mon, day: 1, hour: 0, min: 0, sec: 0 },
    { year, mon, day: last, hour: 23, min: 59, sec: 59 },
    1,
  ));
  const found = (reply.value?.SearchResult?.Status || []).find((s) => s.year === year && s.mon === mon);
  return [...String(found?.table || '')]
    .map((flag, i) => (flag === '1' ? `${year}-${pad(mon)}-${pad(i + 1)}` : null))
    .filter(Boolean);
}

// Every recording of one day, newest first. In case the camera cuts a long day
// short, keep asking from the last clip on until nothing new turns up.
export async function listRecordings(cam, date) {
  const day = parseDate(date);
  const end = { ...day, hour: 23, min: 59, sec: 59 };
  let start = { ...day, hour: 0, min: 0, sec: 0 };
  const clips = new Map();
  for (let page = 0; page < 30; page += 1) {
    const reply = await command(cam, 'Search', searchParam(start, end, 0));
    const before = clips.size;
    let latest = null;
    for (const file of reply.value?.SearchResult?.File || []) {
      let name;
      try { name = checkRecordingName(file.name); } catch { continue; }
      clips.set(name, {
        name,
        start: stamp(file.StartTime),
        end: stamp(file.EndTime),
        bytes: Number(file.size) || 0,
      });
      if (file.StartTime && (!latest || stamp(file.StartTime) > stamp(latest))) latest = file.StartTime;
    }
    // A clip that began before midnight must not move the search back a day.
    if (clips.size === before || !latest || stamp(latest) <= stamp(start)) break;
    start = { ...latest };
  }
  return [...clips.values()].sort((a, b) => String(b.start).localeCompare(String(a.start)));
}

function parseStamp(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(String(value || ''));
  const ms = match ? Date.UTC(match[1], match[2] - 1, ...match.slice(3).map(Number)) : NaN;
  if (!Number.isFinite(ms)) throw new ReolinkError('Unknown recording.');
  return ms;
}

// The camera saves a small copy next to each recording, under another name and
// starting a few seconds off. Returns the name of the one that covers the same
// time as the recording from `start` to `end`, or null.
export async function findSmallCopy(cam, start, end, alertTime) {
  const from = parseStamp(start);
  const to = parseStamp(end);
  const at = alertTime ? parseStamp(alertTime) : null;
  const time = (ms) => {
    const d = new Date(ms);
    return {
      year: d.getUTCFullYear(), mon: d.getUTCMonth() + 1, day: d.getUTCDate(),
      hour: d.getUTCHours(), min: d.getUTCMinutes(), sec: d.getUTCSeconds(),
    };
  };
  const reply = await command(cam, 'Search', searchParam(time(from), time(to), 0, 'sub'));
  let best = null;
  let most = Math.max(1000, (to - from) / 2); // it has to cover at least half
  for (const file of reply.value?.SearchResult?.File || []) {
    if (file.type && file.type !== 'sub') continue;
    try {
      const smallFrom = parseStamp(stamp(file.StartTime));
      const smallTo = parseStamp(stamp(file.EndTime));
      // The full-clip action needs the entire recording. Allow the normal
      // few seconds of skew between the two streams, but reject partial copies.
      if (at !== null && (at < smallFrom || at > smallTo || smallFrom > from + 3000 || smallTo < to - 3000)) continue;
      const shared = Math.min(to, smallTo) - Math.max(from, smallFrom);
      if (shared >= most) { best = checkRecordingName(file.name); most = shared; }
    } catch { /* not a recording */ }
  }
  return best;
}

function isMp4(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(8);
    return fs.readSync(fd, head, 0, 8, 0) === 8 && head.toString('latin1', 4, 8) === 'ftyp';
  } finally {
    fs.closeSync(fd);
  }
}

// Copy one recording off the card into `target`. Throws, and leaves no file,
// unless a complete MP4 arrived. A copy that breaks off is started again.
export async function downloadRecording(cam, name, target) {
  for (let tries = 1; ; tries += 1) {
    try {
      return await copyRecording(cam, name, target);
    } catch (err) {
      if (!err.broken || tries >= DOWNLOAD_TRIES) throw err;
    }
  }
}

async function copyRecording(cam, name, target) {
  const source = checkRecordingName(name);
  const temp = `${target}.part`;
  try {
    for (let attempt = 0; ; attempt += 1) {
      const token = await tokenFor(cam);
      const res = await open(cam, {
        cmd: 'Download', source, output: source.split('/').pop(), token,
      }, { timeout: DOWNLOAD_STALL_MS });
      if (res.statusCode !== 200) {
        res.resume();
        throw new ReolinkError('The camera would not send that recording.');
      }
      let size = 0;
      const limit = new Transform({
        transform(chunk, _enc, done) {
          size += chunk.length;
          if (size > MAX_CLIP_BYTES) done(new ReolinkError('That recording is too large to open here.'));
          else done(null, chunk);
        },
      });
      try {
        await pipeline(res, limit, fs.createWriteStream(temp));
      } catch (err) {
        throw err instanceof ReolinkError ? err : new ReolinkError('The connection broke while copying the recording.', null, { broken: true });
      }
      if (isMp4(temp)) break;
      // An expired token is answered with a small JSON error instead of video.
      dropToken(cam, token);
      if (attempt > 0) throw new ReolinkError('That recording is no longer on the card.');
    }
    fs.renameSync(temp, target);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

// ---------- snapshot, state, zoom ----------

export async function snapshot(cam) {
  for (let attempt = 0; ; attempt += 1) {
    const token = await tokenFor(cam);
    const res = await open(cam, { cmd: 'Snap', channel: CHANNEL, rs: Date.now().toString(36), token });
    const body = await readBody(res);
    if (body[0] === 0xff && body[1] === 0xd8) return body;
    dropToken(cam, token);
    if (attempt > 0) throw new ReolinkError('The camera did not send a picture.');
  }
}

export async function storage(cam) {
  const reply = await command(cam, 'GetHddInfo', {});
  return (reply.value?.HddInfo || []).map((disk) => ({
    id: Number(disk.id) || 0,
    totalMb: Number(disk.capacity) || 0,
    freeMb: Number(disk.size) || 0,
    ready: Number(disk.format) === 1 && Number(disk.mount) === 1,
  }));
}

export async function formatStorage(cam, id) {
  await command(cam, 'Format', { HddInfo: { id: [id] } });
}

export async function motion(cam) {
  const reply = await command(cam, 'GetMdState', { channel: CHANNEL });
  const state = { motion: reply.value?.state === 1, seen: [] };
  try {
    const ai = (await command(cam, 'GetAiState', { channel: CHANNEL })).value || {};
    for (const [kind, label] of [['people', 'person'], ['vehicle', 'vehicle'], ['dog_cat', 'pet']]) {
      if (ai[kind]?.alarm_state === 1) state.seen.push(label);
    }
  } catch { /* no smart detection on this model; plain motion still counts */ }
  return state;
}

export async function zoom(cam) {
  const reply = await command(cam, 'GetZoomFocus', { channel: CHANNEL }, 1);
  const range = reply.range?.ZoomFocus?.zoom?.pos || {};
  const pos = Number(reply.value?.ZoomFocus?.zoom?.pos);
  const min = Number(range.min ?? 0);
  const max = Number(range.max);
  if (![pos, min, max].every(Number.isFinite) || max <= min) return null; // fixed lens
  return { pos, min, max };
}

export async function setZoom(cam, value) {
  const limits = await zoom(cam);
  if (!limits) throw new ReolinkError('This camera has no optical zoom.');
  if (!Number.isInteger(value) || value < limits.min || value > limits.max) {
    throw new ReolinkError(`Zoom must be between ${limits.min} and ${limits.max}.`);
  }
  await command(cam, 'StartZoomFocus', { ZoomFocus: { channel: CHANNEL, op: 'ZoomPos', pos: value } });
  return { ...limits, pos: value };
}

// ---------- recording schedule ----------
// A schedule table is 7 days x 24 hours of "0"/"1", one table per trigger (MD is
// motion, AI_PEOPLE and friends are smart detection). TIMING is round-the-clock
// recording: never switched on here, because the card is not made for it.

const HOURS = 24;

function dayPattern(table) {
  if (typeof table !== 'string' || table.length !== 7 * HOURS) return null;
  const first = table.slice(0, HOURS);
  return first.repeat(7) === table ? first : null;
}

function hoursOf(pattern) {
  if (!pattern?.includes('1')) return null;
  const from = pattern.indexOf('1');
  const to = pattern.lastIndexOf('1') + 1;
  return pattern.slice(from, to).includes('0') ? null : { from, to };
}

async function readRecording(cam) {
  const rec = (await command(cam, 'GetRecV20', { channel: CHANNEL })).value?.Rec;
  if (!rec?.schedule?.table || typeof rec.schedule.table !== 'object') {
    throw new ReolinkError('This camera\'s recording schedule cannot be read.');
  }
  return rec;
}

export async function recording(cam) {
  const rec = await readRecording(cam);
  const { table } = rec.schedule;
  const hours = hoursOf(dayPattern(table.MD));
  return {
    enabled: Number(rec.enable ?? rec.schedule.enable) === 1,
    from: hours?.from ?? null, // null: different per day, or not one block
    to: hours?.to ?? null,
    continuous: String(table.TIMING || '').includes('1'),
  };
}

export async function setRecording(cam, { enabled, from, to }) {
  const setsHours = from !== undefined || to !== undefined;
  if (setsHours && (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to > HOURS || from >= to)) {
    throw new ReolinkError('Choose a start hour before the end hour.');
  }
  const rec = await readRecording(cam);
  const { schedule } = rec;
  if (typeof enabled === 'boolean') {
    // Depending on the firmware this switch is in one of two places.
    (rec.enable !== undefined ? rec : schedule).enable = enabled ? 1 : 0;
  }
  if (setsHours) {
    const week = ('0'.repeat(from) + '1'.repeat(to - from) + '0'.repeat(HOURS - to)).repeat(7);
    for (const [key, value] of Object.entries(schedule.table)) {
      // Smart triggers that are off stay off.
      if (key === 'MD' || (key.startsWith('AI_') && String(value).includes('1'))) schedule.table[key] = week;
    }
  }
  schedule.channel = CHANNEL;
  await command(cam, 'SetRecV20', { Rec: rec });
  return recording(cam);
}
