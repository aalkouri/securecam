// Camera definitions: validation, stream URL derivation, and the
// browser-safe view of a camera (never includes passwords).

import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './store.js';
import { checkPrinterHost, checkAccessCode, checkSerial, checkRelay, videoUrl } from './bambu.js';

export const CAMERA_TYPES = ['reolink', 'generic', 'bambu'];
const URL_SCHEMES = /^(rtsp|rtsps|http|https|test|clip):\/\//i;

// Recorded clips that can stand in for a camera live in data/clips/. They can
// be used as clip://<filename> or with one of these short test:// aliases,
// which behave like the test://demo source when adding a camera.
export const CLIP_DIR = path.join(DATA_DIR, 'clips');
const CLIP_NAME = /^\w[\w .()-]*\.(mp4|mkv|mov|webm)$/i;
export const TEST_CAMERAS = {
  'reolink-sample': 'reolink-rlc810a-sample.mp4',
  'reolink-night-day': 'reolink-rlc810a-night-day.mp4',
  'drive-thru': 'clip-7409123-uhd.mp4',
  'city-street': 'clip-5266802-uhd.mp4',
  'night-crossing': 'clip-13973346-uhd.mp4',
};

export function isClip(url) {
  return typeof url === 'string' && url.toLowerCase().startsWith('clip://');
}

export function isTest(url) {
  return typeof url === 'string' && url.toLowerCase().startsWith('test://');
}

// Absolute path of a clip:// URL, or null if the name is not allowed.
export function clipPath(url) {
  const name = url.slice('clip://'.length);
  return CLIP_NAME.test(name) ? path.join(CLIP_DIR, name) : null;
}

// Resolve test://<alias> to its clip file. Unknown test URLs stay synthetic
// (test://demo is the original test pattern).
export function testClipPath(url) {
  if (!isTest(url)) return null;
  const raw = url.slice('test://'.length).split(/[/?#]/)[0];
  let alias;
  try { alias = decodeURIComponent(raw); } catch { alias = raw; }
  const name = alias.trim().toLowerCase().replace(/\.(mp4|mkv|mov|webm)$/i, '');
  const file = TEST_CAMERAS[name];
  return file ? path.join(CLIP_DIR, file) : null;
}

// Any URL backed by a local video file, in either URL form.
export function mediaClipPath(url) {
  return isClip(url) ? clipPath(url) : testClipPath(url);
}

// Older loop cameras used clip:// URLs. Switch known files to friendly aliases.
export function migrateTestCameraUrls(cameras) {
  const byFile = new Map(Object.entries(TEST_CAMERAS)
    .map(([alias, file]) => [file.toLowerCase(), alias]));
  let changed = 0;
  const next = cameras.map((cam) => {
    if (!isClip(cam.url)) return cam;
    const alias = byFile.get(cam.url.slice('clip://'.length).toLowerCase());
    if (!alias) return cam;
    changed += 1;
    return { ...cam, url: `test://${alias}` };
  });
  return { cameras: next, changed };
}
const HOST_RE = /^[a-zA-Z0-9.-]{1,253}$/;
// Names accept the characters people actually use for rooms and cameras.
// Passwords are deliberately not filtered, and neither is the stream URL:
// it is handed to ffmpeg as a separate argument (never a shell string), so
// punctuation such as "!" in a password is safe. Only control characters,
// which cannot belong in a one-line URL, are refused.
const SAFE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9 -]*$/;
const SAFE_USERNAME_RE = /^[a-zA-Z0-9]{1,64}$/;
const UNSAFE_URL_CHARS = /[\u0000-\u001f\u007f]/;

// Check the scheme and that the URL really parses (so a password can never be
// mistaken for the host). The URL is stored exactly as typed, not rebuilt.
function checkStreamUrl(url, label = 'Stream URL') {
  if (UNSAFE_URL_CHARS.test(url)) {
    throw new Error(`${label} must be a single line without control characters`);
  }
  if (!URL_SCHEMES.test(url)) {
    throw new Error(`${label} must start with rtsp://, rtsps://, http(s)://, clip:// or test://`);
  }
  try {
    new URL(url);
  } catch {
    throw new Error(`${label} is not a valid URL, e.g. rtsp://user:password@192.168.1.50:554/stream1`);
  }
}

function safeName(value, label, max) {
  const name = str(value, max);
  if (!SAFE_NAME_RE.test(name)) {
    throw new Error(`${label} may only use letters, numbers, spaces and hyphens`);
  }
  return name;
}

// Main (full quality) and sub (low-res) stream URLs for a camera.
// `sub` is null when the camera has only one stream.
export function streamUrls(cam) {
  if (cam.type === 'reolink') {
    const auth = `${encodeURIComponent(cam.username)}:${encodeURIComponent(cam.password || '')}@`;
    const base = `rtsp://${auth}${cam.host}:${cam.port || 554}`;
    // Reolink uses these paths even when the stream is actually H.265.
    return { main: `${base}/h264Preview_01_main`, sub: `${base}/h264Preview_01_sub` };
  }
  if (cam.type === 'bambu') {
    // One 1080p H.264 stream. Through a relay it arrives as MPEG-TS over the
    // private network and this server never holds the access code.
    if (cam.relay) return { main: `http://${cam.relay}/stream.ts`, sub: null };
    return { main: videoUrl(cam), sub: null };
  }
  if (isTest(cam.url) || isClip(cam.url)) {
    // Synthetic or recorded camera: behaves like a two-stream camera
    // (low-res in the grid, full quality in the full view).
    return { main: cam.url, sub: cam.url };
  }
  return { main: cam.url, sub: cam.subUrl || null };
}

// The grid uses the sub stream when there is one; full-screen uses main.
export function gridUrl(cam) {
  const { main, sub } = streamUrls(cam);
  return sub || main;
}

export function hdUrl(cam) {
  const { main, sub } = streamUrls(cam);
  return sub ? main : null;
}

// Split a camera URL into its raw parts without normalising it. Passwords may
// contain punctuation that a URL parser would percent-encode, so masking and
// restoring work on the stored text itself. Returns null when the URL has no
// "scheme://" part; userinfo/password are null when there is no user part.
function splitUserinfo(url) {
  const match = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)(.*)$/i.exec(url);
  if (!match) return null;
  const authority = match[2];
  const at = authority.lastIndexOf('@');
  if (at === -1) return { scheme: match[1], userinfo: null, password: null, host: authority, rest: match[3] };
  const userinfo = authority.slice(0, at);
  const colon = userinfo.indexOf(':');
  return {
    scheme: match[1],
    userinfo,
    user: colon === -1 ? userinfo : userinfo.slice(0, colon),
    password: colon === -1 ? null : userinfo.slice(colon + 1),
    host: authority.slice(at),
    rest: match[3],
  };
}

function maskUrl(url) {
  if (!url) return '';
  const parts = splitUserinfo(url);
  if (!parts || !parts.userinfo || parts.password === null) return url;
  return `${parts.scheme}${parts.user}:****${parts.host}${parts.rest}`;
}

// Keep the stored password when the user left the masked placeholder in place.
function unmask(nextUrl, oldUrl) {
  if (!nextUrl || !oldUrl) return nextUrl;
  const next = splitUserinfo(nextUrl);
  if (!next || next.password !== '****') return nextUrl;
  const old = splitUserinfo(oldUrl);
  if (!old || old.password === null) return nextUrl;
  return `${next.scheme}${next.user}:${old.password}${next.host}${next.rest}`;
}

function str(v, max = 512) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

// Validate a create/update payload. `existing` is the stored camera on edit.
export function validateCamera(body, existing) {
  const name = safeName(body.name, 'Name', 100);
  if (!name || name.length > 64) throw new Error('Name is required (max 64 characters)');
  const type = CAMERA_TYPES.includes(body.type) ? body.type : 'generic';
  const enabled = body.enabled !== false;

  // The IP address field also accepts the short test://sample URLs. Treat
  // those as test cameras rather than trying to validate them as hostnames.
  const host = str(body.host, 300);
  const requestedUrl = str(body.url);
  if ((isTest(host) || isClip(host)) && (type === 'reolink' || !requestedUrl)) {
    return validateCamera({ ...body, type: 'generic', url: host }, existing);
  }

  if (type === 'bambu') return { name, type, enabled, ...validatePrinter(body, existing) };

  if (type === 'reolink') {
    const host = str(body.host, 300);
    if (!HOST_RE.test(host)) throw new Error('Enter the camera\'s IP address, e.g. 192.168.1.50');
    const port = body.port === undefined || body.port === '' ? 554 : Number(body.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be between 1 and 65535');
    const username = str(body.username, 64);
    if (!username) throw new Error('Username is required (Reolink default is "admin")');
    if (!SAFE_USERNAME_RE.test(username)) throw new Error('Username may only use letters and numbers');
    let password = typeof body.password === 'string' ? body.password : '';
    if (!password && existing?.type === 'reolink') password = existing.password;
    if (!password) throw new Error('Password is required');
    // Card access (SD recordings, zoom) uses the camera's web port. Blank
    // means off, so the password is never sent to a port nobody chose.
    const rawApiPort = body.apiPort === undefined ? existing?.apiPort : body.apiPort;
    const apiPort = rawApiPort ? Number(rawApiPort) : null;
    if (apiPort !== null && (!Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65535)) {
      throw new Error('Card access port must be between 1 and 65535');
    }
    const apiSecure = (body.apiSecure === undefined ? existing?.apiSecure : body.apiSecure) !== false;
    return { name, type, enabled, host, port, username, password, apiPort, apiSecure };
  }

  const url = unmask(str(body.url), existing?.url);
  checkStreamUrl(url);
  if (isTest(url)) {
    const file = testClipPath(url);
    if (file && !fs.existsSync(file)) {
      throw new Error(`No such test clip in data/clips: ${url.slice('test://'.length)}`);
    }
  } else if (isClip(url)) {
    const file = clipPath(url);
    if (!file) throw new Error('Clip name must be a plain video filename, e.g. clip://sample.mp4');
    if (!fs.existsSync(file)) throw new Error(`No such clip in data/clips: ${url.slice(7)}`);
  }
  // The form no longer exposes a low-res URL. Keep a stored one when an edit
  // omits it, while still letting older API clients clear it explicitly.
  const subUrlValue = body.subUrl === undefined ? existing?.subUrl || '' : str(body.subUrl);
  const subUrl = unmask(subUrlValue, existing?.subUrl) || null;
  if (subUrl) checkStreamUrl(subUrl, 'Low-res URL');
  return { name, type, enabled, url, subUrl };
}

// A Bambu Lab printer's chamber camera. The user name, port and path are the
// same on every printer, so only the address, the access code and (for print
// status) the serial number are asked for. A blank access code on edit keeps
// the one already held. With a relay, index.js hands the code to the relay and
// drops it before saving: `accessCode` here is then only in transit.
function validatePrinter(body, existing) {
  const was = existing?.type === 'bambu' ? existing : null;
  const host = checkPrinterHost(str(body.host, 300));
  const serial = checkSerial(body.serial === undefined ? was?.serial : body.serial);
  const relay = checkRelay(body.relay === undefined ? was?.relay : body.relay);
  const typed = typeof body.accessCode === 'string' ? body.accessCode.trim() : '';
  const accessCode = typed ? checkAccessCode(typed) : (was?.accessCode || '');
  // A relay that was already given the code keeps it; anything else needs it.
  const relayHasIt = Boolean(relay && was?.relay === relay);
  if (!accessCode && !relayHasIt) throw new Error('Enter the LAN access code from the printer\'s screen');
  return { host, serial, relay: relay || null, ...(accessCode ? { accessCode } : {}) };
}

export function publicCamera(cam, extra = {}) {
  const base = {
    id: cam.id,
    name: cam.name,
    type: cam.type || 'generic',
    enabled: cam.enabled,
    hasHd: Boolean(hdUrl(cam)),
    ...extra,
  };
  if (base.type === 'reolink') {
    return {
      ...base,
      host: cam.host,
      port: cam.port || 554,
      username: cam.username,
      apiPort: cam.apiPort || null,
      apiSecure: cam.apiSecure !== false,
    };
  }
  if (base.type === 'bambu') {
    // Never the access code: only whether one is held (here or on the relay).
    return {
      ...base,
      host: cam.host,
      serial: cam.serial || '',
      relay: cam.relay || '',
      hasCode: Boolean(cam.accessCode || cam.relay),
    };
  }
  return { ...base, url: maskUrl(cam.url), subUrl: maskUrl(cam.subUrl) };
}
