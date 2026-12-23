// The server's side of a Bambu printer camera: print status for the page, the
// Test connection button, and the conversation with a relay.
//
// Where the access code lives (one place, never two):
//   - no relay: this server pulls from the printer itself, so the code is in
//     the camera's record in data/cameras.json, like any camera's password;
//   - with a relay: the code is handed to the relay when the camera is saved
//     and is not kept here. The relay (scripts/bambu-relay.mjs, on a computer
//     in the printer's network) keeps it and does the pulling.
// The relay is spoken to over plain HTTP, so guard.js only lets it be at a
// Tailscale or home-network address, where the network itself is private.
import { PrinterWatch, summarize, testPrinter } from './bambu.js';

const RELAY_TIMEOUT_MS = 6000;
const RELAY_TEST_TIMEOUT_MS = 25_000;
const STATUS_MAX_AGE_MS = 5000;
const IDLE_MS = 120_000;
const LINKS = ['connecting', 'online', 'offline', 'auth', 'serial', 'none'];

// ---------- relay ----------

async function relay(cam, method, path, body, timeoutMs = RELAY_TIMEOUT_MS) {
  let res;
  try {
    res = await fetch(`http://${cam.relay}${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
  } catch {
    throw new RelayError('offline', 'The relay is not answering. Check that it is running on your home computer and that Tailscale is connected.');
  }
  const answer = await res.json().catch(() => ({}));
  if (res.ok) return answer;
  if (answer.code === 'no-code') throw new RelayError('no-code', 'Type the access code again: this relay does not have it.');
  if (res.status === 403) throw new RelayError('refused', 'The relay refused this server. Start it with this server\'s Tailscale address allowed.');
  // Only texts the relay script wrote for people are passed on.
  throw new RelayError('refused', typeof answer.error === 'string' ? answer.error.slice(0, 200) : 'The relay could not do that.');
}

export class RelayError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Hands the printer's details to the relay. Without a code the relay keeps
// the one it has. Throws a RelayError with a text for the user.
export function relayConfigure(cam, accessCode) {
  return relay(cam, 'PUT', '/printer', { host: cam.host, serial: cam.serial || '', ...(accessCode ? { accessCode } : {}) });
}

// The camera is gone or no longer uses this relay: have it forget the code.
export async function relayForget(cam) {
  try { await relay(cam, 'DELETE', '/printer'); } catch { /* it is off; nothing can be done from here */ }
}

// ---------- Test connection ----------

// Tries the camera and, with a serial number, the status service; from the
// relay when there is one. `cam` is a validated camera whose accessCode may be
// missing (blank on edit). Resolves { video, status } as in bambu.js, with
// video.code 'relay' when the relay itself cannot be reached.
export async function testPrinterCamera(cam) {
  if (!cam.relay) return testPrinter(cam);
  try {
    const result = await relay(cam, 'POST', '/test', {
      host: cam.host, serial: cam.serial || '', ...(cam.accessCode ? { accessCode: cam.accessCode } : {}),
    }, RELAY_TEST_TIMEOUT_MS);
    return { video: checked(result.video, false), status: result.status ? checked(result.status, true) : null };
  } catch (err) {
    return { video: { ok: false, code: err.code === 'no-code' ? 'no-code' : 'relay', text: err.message }, status: null };
  }
}

// What a relay says is taken apart and rebuilt, never passed on as it came.
function checked(part, isStatus) {
  if (!part || typeof part !== 'object') return { ok: false, code: 'relay' };
  if (!part.ok) return { ok: false, code: String(part.code || 'relay').replace(/[^a-z-]/g, '').slice(0, 20) };
  if (isStatus) return { ok: true, ...summarize(part, part.updated_at ? Date.parse(part.updated_at) : null) };
  const out = { ok: true };
  for (const key of ['width', 'height', 'fps']) if (Number.isFinite(part[key])) out[key] = part[key];
  if (typeof part.codec === 'string') out.codec = part.codec.replace(/[^a-z0-9]/gi, '').slice(0, 12);
  return out;
}

// One test at a time per account and a handful a minute: a wrong access code
// tried over and over can make a printer stop answering.
const testing = new Map(); // account id -> { busy, times }
export function claimTest(accountId) {
  const now = Date.now();
  const mine = testing.get(accountId) || { busy: false, times: [] };
  mine.times = mine.times.filter((t) => now - t < 60_000);
  if (mine.busy) throw new Error('A test is already running. Give it a moment.');
  if (mine.times.length >= 6) throw new Error('Too many tests in a row. Wait a minute, then try again.');
  mine.busy = true;
  mine.times.push(now);
  testing.set(accountId, mine);
  return () => { mine.busy = false; };
}

// ---------- print status for the page ----------

// Nothing here talks to a printer unless someone is looking: the page asks
// every few seconds, the first ask opens the connection, and it is closed
// again two minutes after the last one.
const watched = new Map(); // camera id -> { key, askedAt, watch?, status?, at?, busy? }

// The latest known status, at once: { link, gcode_state, mc_percent, ... }.
// link 'none' means no serial number was given; 'relay' that the relay is not
// answering. null for a camera that is off.
export function printStatus(cam) {
  if (cam.type !== 'bambu' || !cam.enabled) return null;
  if (!cam.serial) return { link: 'none' };
  const key = [cam.relay, cam.host, cam.serial, cam.accessCode].join('|');
  let entry = watched.get(cam.id);
  if (entry && entry.key !== key) {
    entry.watch?.stop();
    entry = null;
  }
  if (!entry) {
    entry = { key, askedAt: 0 };
    watched.set(cam.id, entry);
  }
  entry.askedAt = Date.now();
  if (!cam.relay) {
    entry.watch ||= new PrinterWatch(cam);
    return entry.watch.status();
  }
  if (!entry.busy && Date.now() - (entry.at || 0) > STATUS_MAX_AGE_MS) {
    entry.busy = true;
    relay(cam, 'GET', '/status.json')
      .then((answer) => {
        const link = LINKS.includes(answer.link) ? answer.link : 'offline';
        entry.status = { link, ...summarize(answer, answer.updated_at ? Date.parse(answer.updated_at) : null) };
      }, () => { entry.status = { link: 'relay' }; })
      .finally(() => { entry.busy = false; entry.at = Date.now(); });
  }
  return entry.status || { link: 'connecting' };
}

export function forgetPrinter(id) {
  watched.get(id)?.watch?.stop();
  watched.delete(id);
}

export function stopPrinters() {
  for (const id of [...watched.keys()]) forgetPrinter(id);
}

setInterval(() => {
  for (const [id, entry] of watched) if (Date.now() - entry.askedAt > IDLE_MS) forgetPrinter(id);
}, 30_000).unref();
