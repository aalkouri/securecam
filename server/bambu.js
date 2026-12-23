// Bambu Lab printers (P2S, X1, H2): the chamber camera and the print status.
//
// Both are local interfaces of the printer, opened with its "LAN access code":
//   video   rtsps://bblp:<code>@<printer>:322/streaming/live/1  (H.264, no sound)
//   status  MQTT over TLS on 8883, topic device/<serial>/report
//
// The access code is a password. It also opens the printer's control and file
// interfaces, so it is never logged, never sent to a browser, and the printer
// is never to be reached through a port forward. This file only ever reads:
// the one message it publishes asks the printer to send its state.
//
// No imports from the rest of the server: scripts/bambu-relay.mjs runs this
// file on a home computer, without a data folder.
import { spawn } from 'node:child_process';
import dns from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';

export const BAMBU_USER = 'bblp';
export const VIDEO_PORT = 322;
export const STATUS_PORT = 8883;
export const VIDEO_PATH = '/streaming/live/1';
export const RELAY_PORT = 8322;

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || FFMPEG.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');

const HOST_RE = /^[a-zA-Z0-9]([a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?$/;
const ACCESS_CODE_RE = /^[A-Za-z0-9]{4,32}$/;
// The serial becomes part of an MQTT topic, so nothing but letters and digits.
const SERIAL_RE = /^[A-Z0-9]{6,32}$/;

// ---------- addresses ----------

const lan = new net.BlockList();
for (const [addr, bits] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['169.254.0.0', 16], ['127.0.0.0', 8]]) {
  lan.addSubnet(addr, bits, 'ipv4');
}
lan.addAddress('::1', 'ipv6');
lan.addSubnet('fc00::', 7, 'ipv6');
lan.addSubnet('fe80::', 10, 'ipv6');
// Tailscale hands out addresses from the carrier-grade NAT range.
const tailnet = new net.BlockList();
tailnet.addSubnet('100.64.0.0', 10, 'ipv4');

// 'lan', 'tailnet' or 'public' for an IP address written out.
export function addressKind(address) {
  const ip = String(address).replace(/^::ffff:/i, '');
  const family = net.isIP(ip) === 6 ? 'ipv6' : 'ipv4';
  if (!net.isIP(ip)) return 'public';
  if (lan.check(ip, family)) return 'lan';
  if (family === 'ipv4' && tailnet.check(ip, 'ipv4')) return 'tailnet';
  return 'public';
}

// Every address a name stands for. Throws when it stands for none.
async function addressesOf(host) {
  if (net.isIP(host)) return [host];
  const found = await dns.lookup(host, { all: true });
  if (!found.length) throw new Error('not found');
  return found.map((a) => a.address);
}

// A printer or relay address must never be a public one: the printer is not to
// be exposed to the internet, and the relay is spoken to without encryption of
// its own (Tailscale or the home network provides it).
export async function assertPrivateHost(host, what) {
  let addresses;
  try {
    addresses = await addressesOf(host);
  } catch {
    throw new Error(`Could not find ${what} "${host}" from here`);
  }
  if (addresses.some((a) => addressKind(a) === 'public')) throw new Error(PUBLIC_HOST_ERROR[what] || PUBLIC_HOST_ERROR.printer);
}

const PUBLIC_HOST_ERROR = {
  printer: 'Use the printer\'s LAN IP; do not port-forward.',
  relay: 'The relay must be on your Tailscale network or home network, never a public address.',
};

// ---------- what the form sends ----------

export function checkPrinterHost(value) {
  const host = String(value || '').trim();
  if (!host || !HOST_RE.test(host)) throw new Error('Enter the printer\'s IP address, e.g. 192.168.1.60');
  if (net.isIPv4(host) && addressKind(host) === 'public') throw new Error(PUBLIC_HOST_ERROR.printer);
  return host;
}

export function checkAccessCode(value) {
  const code = String(value || '').trim();
  if (!ACCESS_CODE_RE.test(code)) {
    throw new Error('The access code is letters and numbers only, as shown on the printer\'s LAN Only screen');
  }
  return code;
}

// '' when left blank: the camera works without it, only print status needs it.
export function checkSerial(value) {
  const serial = String(value || '').trim().toUpperCase();
  if (serial && !SERIAL_RE.test(serial)) throw new Error('The serial number is letters and numbers only');
  return serial;
}

// "100.64.0.7" or "pc.tail1234.ts.net:8322" -> "host:port", or '' when blank.
export function checkRelay(value) {
  const text = String(value || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!text) return '';
  const match = /^([^:]+)(?::(\d{1,5}))?$/.exec(text);
  const port = match?.[2] ? Number(match[2]) : RELAY_PORT;
  if (!match || !HOST_RE.test(match[1]) || port < 1 || port > 65535) {
    throw new Error('Enter the relay\'s Tailscale address, e.g. 100.x.y.z');
  }
  if (net.isIPv4(match[1]) && addressKind(match[1]) === 'public') throw new Error(PUBLIC_HOST_ERROR.relay);
  return `${match[1]}:${port}`;
}

export const relayHost = (relay) => relay.slice(0, relay.lastIndexOf(':'));

// The one place the access code is put into an address. It goes to ffmpeg as
// a single argument and anything ffmpeg echoes back is redacted before use.
export function videoUrl({ host, accessCode, videoPort = VIDEO_PORT }) {
  return `rtsps://${BAMBU_USER}:${accessCode}@${host}:${videoPort}${VIDEO_PATH}`;
}

// The printer's certificate is signed by Bambu's own authority, so it cannot
// be checked against the usual ones. ffmpeg does not check by default; saying
// so here keeps that from changing under us.
export function videoInputArgs(printer) {
  return ['-tls_verify', '0', '-rtsp_transport', 'tcp', '-timeout', '10000000', '-i', videoUrl(printer)];
}

export function redact(text) {
  return String(text).replace(/(\w+:\/\/)[^@\s/]+@/g, '$1***@');
}

// ---------- video check ----------

function reachable(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

// Why ffmpeg or ffprobe could not show the printer's camera, as a short code.
export function videoFailure(stderr) {
  if (/401|Unauthorized|authorization failed/i.test(stderr)) return 'auth';
  if (/-138|timed out|refused|unreachable|No route/i.test(stderr)) return 'unreachable';
  return 'tls';
}

// Connects once and reads what the camera sends. Resolves
// { ok: true, codec, width, height, fps } or { ok: false, code } with code
// 'unreachable', 'auth' or 'tls' (the connection was cut or TLS failed).
export async function checkVideo(printer, timeoutMs = 10_000) {
  const port = printer.videoPort || VIDEO_PORT;
  if (!await reachable(printer.host, port, 4000)) return { ok: false, code: 'unreachable' };
  return new Promise((resolve) => {
    const args = [
      '-v', 'error', ...videoInputArgs(printer).slice(0, -2),
      '-show_entries', 'stream=codec_type,codec_name,width,height,avg_frame_rate', '-of', 'json',
      videoUrl(printer),
    ];
    const proc = spawn(FFPROBE, args, { windowsHide: true });
    let out = '';
    let err = '';
    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    const timer = setTimeout(() => proc.kill('SIGKILL'), timeoutMs);
    proc.on('error', () => { clearTimeout(timer); resolve({ ok: false, code: 'tls' }); });
    proc.on('close', () => {
      clearTimeout(timer);
      try {
        const video = (JSON.parse(out).streams || []).find((s) => s.codec_type === 'video');
        if (video?.codec_name) {
          const [n, d] = String(video.avg_frame_rate || '').split('/').map(Number);
          const fps = n > 0 && d > 0 ? Math.round(n / d) : null;
          return resolve({ ok: true, codec: video.codec_name, width: video.width, height: video.height, fps });
        }
      } catch { /* no answer: say why below */ }
      resolve({ ok: false, code: videoFailure(err) });
    });
  });
}

// ---------- print status (MQTT 3.1.1, the few packets needed) ----------

const MAX_PACKET = 1024 * 1024;

function lengthBytes(n) {
  const out = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return Buffer.from(out);
}

function text(value) {
  const bytes = Buffer.from(value, 'utf8');
  const head = Buffer.alloc(2);
  head.writeUInt16BE(bytes.length);
  return Buffer.concat([head, bytes]);
}

const packet = (first, body) => Buffer.concat([Buffer.from([first]), lengthBytes(body.length), body]);

// Splits what has arrived into whole packets; keeps the rest for next time.
// Returns null when the other side sends something that cannot be MQTT.
function takePackets(state, chunk) {
  state.buf = state.buf.length ? Buffer.concat([state.buf, chunk]) : chunk;
  const packets = [];
  for (;;) {
    if (state.buf.length < 2) break;
    let length = 0;
    let used = 0;
    let complete = false;
    for (let i = 1; i < state.buf.length && i <= 4; i += 1) {
      length += (state.buf[i] & 0x7f) * 128 ** (i - 1);
      used = i;
      if (!(state.buf[i] & 0x80)) { complete = true; break; }
    }
    if (!complete) {
      if (used >= 4) return null;
      break;
    }
    if (length > MAX_PACKET) return null;
    const total = 1 + used + length;
    if (state.buf.length < total) break;
    packets.push({ type: state.buf[0] >> 4, flags: state.buf[0] & 0x0f, body: state.buf.subarray(1 + used, total) });
    state.buf = state.buf.subarray(total);
  }
  return packets;
}

// One connection to the printer's status service. `onReport` gets each
// "print" object the printer sends; `onEnd` is called once, with why it ended:
// 'unreachable', 'tls', 'auth', 'serial' (connected, but the printer sent
// nothing for this serial number) or 'closed'.
export function openLink(printer, { onReport, onEnd }) {
  const { host, accessCode, serial, secure = true } = printer;
  const port = printer.statusPort || STATUS_PORT;
  let stage = 'connecting';
  let reachedHost = false;
  let ended = false;
  let ping = null;
  const state = { buf: Buffer.alloc(0) };
  const socket = secure
    ? tls.connect({ host, port, rejectUnauthorized: false })
    : net.connect({ host, port });

  const end = (reason) => {
    if (ended) return;
    ended = true;
    clearTimeout(connectTimer);
    clearInterval(ping);
    socket.destroy();
    onEnd(reason);
  };
  const connectTimer = setTimeout(() => end(reachedHost ? 'tls' : 'unreachable'), printer.connectTimeoutMs || 8000);
  const pushAll = () => {
    if (ended || stage === 'connecting' || stage === 'signing-in') return;
    socket.write(packet(0x30, Buffer.concat([
      text(`device/${serial}/request`),
      Buffer.from(JSON.stringify({ pushing: { sequence_id: '0', command: 'pushall' } })),
    ])));
  };

  socket.once('connect', () => { reachedHost = true; });
  socket.once(secure ? 'secureConnect' : 'connect', () => {
    clearTimeout(connectTimer);
    stage = 'signing-in';
    const id = `securecam-${Math.random().toString(16).slice(2, 10)}`;
    socket.write(packet(0x10, Buffer.concat([
      text('MQTT'), Buffer.from([4, 0xc2, 0, 60]), text(id), text(BAMBU_USER), text(accessCode),
    ])));
  });
  socket.on('data', (chunk) => {
    const packets = takePackets(state, chunk);
    if (!packets) return end('closed');
    for (const { type, flags, body } of packets) {
      if (type === 2) { // CONNACK
        if (body[1] !== 0) return end(body[1] === 4 || body[1] === 5 ? 'auth' : 'closed');
        stage = 'waiting';
        socket.write(packet(0x82, Buffer.concat([Buffer.from([0, 1]), text(`device/${serial}/report`), Buffer.from([0])])));
        pushAll();
        ping = setInterval(() => socket.write(Buffer.from([0xc0, 0])), 30_000);
      } else if (type === 9) { // SUBACK
        if (body[2] === 0x80) return end('serial');
      } else if (type === 3) { // PUBLISH
        const topicLength = body.readUInt16BE(0);
        const start = 2 + topicLength + ((flags >> 1) & 3 ? 2 : 0);
        let message;
        try { message = JSON.parse(body.subarray(start).toString('utf8')); } catch { continue; }
        if (message?.print && typeof message.print === 'object') {
          stage = 'reporting';
          onReport(message.print);
        }
      }
    }
  });
  socket.on('error', () => { /* 'close' follows and says why */ });
  socket.on('close', () => {
    // A printer hangs up, without a word, on a wrong code and on a serial
    // number that is not its own.
    if (stage === 'connecting') end(reachedHost ? 'tls' : 'unreachable');
    else if (stage === 'signing-in') end('auth');
    else if (stage === 'waiting') end('serial');
    else end('closed');
  });

  return { close: () => end('closed'), pushAll };
}

// The handful of values SecureCam shows. Everything else the printer reports
// (network details, file addresses) stays behind.
const NUMBERS = ['mc_percent', 'mc_remaining_time', 'layer_num', 'total_layer_num', 'print_error', 'nozzle_temper', 'bed_temper'];
const STATES = ['IDLE', 'PREPARE', 'RUNNING', 'PAUSE', 'FINISH', 'FAILED', 'SLICING', 'INIT', 'OFFLINE', 'UNKNOWN'];

export function summarize(print, updatedAt = null) {
  const out = {};
  const state = String(print?.gcode_state || '').toUpperCase();
  if (STATES.includes(state)) out.gcode_state = state;
  for (const key of NUMBERS) {
    const n = Number(print?.[key]);
    if (print?.[key] !== undefined && print?.[key] !== null && Number.isFinite(n)) out[key] = n;
  }
  if (typeof print?.subtask_name === 'string') out.subtask_name = print.subtask_name.slice(0, 120);
  out.updated_at = updatedAt ? new Date(updatedAt).toISOString() : null;
  return out;
}

// Asks once and hangs up. Resolves { ok: true, ...summary } or
// { ok: false, code } with a reason from openLink (or 'serial' when the
// printer let us in and then sent nothing).
export function readStatusOnce(printer, timeoutMs = 10_000) {
  return new Promise((resolve) => {
    const print = {};
    let settle = null;
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(settle);
      link.close();
      resolve(result);
    };
    const good = () => finish({ ok: true, ...summarize(print, Date.now()) });
    const link = openLink(printer, {
      onReport: (part) => {
        Object.assign(print, part);
        // Some models send small changes first and the whole state a moment later.
        if (print.gcode_state) good();
        else if (!settle) settle = setTimeout(good, 2000);
      },
      onEnd: (reason) => finish({ ok: false, code: reason === 'closed' ? 'serial' : reason }),
    });
    const timer = setTimeout(() => (Object.keys(print).length ? good() : link.close()), timeoutMs);
  });
}

// Camera and, when a serial number is given, status: what Test connection shows.
export async function testPrinter(printer) {
  const [video, status] = await Promise.all([
    checkVideo(printer),
    printer.serial ? readStatusOnce(printer) : null,
  ]);
  return { video, status };
}

// Stays connected and keeps the latest state, for as long as someone asks.
// link: 'connecting', 'online', 'offline' (keeps retrying), 'auth' (the code
// was refused; retried only every few minutes so the printer is not hammered)
// or 'serial'.
export class PrinterWatch {
  constructor(printer) {
    this.printer = printer;
    this.print = {};
    this.link = 'connecting';
    this.updatedAt = null;
    this.failures = 0;
    this.stopped = false;
    this.#open();
  }

  #open() {
    if (this.stopped) return;
    this.conn = openLink(this.printer, {
      onReport: (part) => {
        Object.assign(this.print, part);
        this.updatedAt = Date.now();
        this.link = 'online';
        this.failures = 0;
      },
      onEnd: (reason) => {
        clearInterval(this.refresh);
        if (this.stopped) return;
        this.link = reason === 'auth' || reason === 'serial' ? reason : 'offline';
        const wait = reason === 'auth' || reason === 'serial' ? 300_000 : Math.min(60_000, 5000 * 2 ** this.failures);
        this.failures += 1;
        this.timer = setTimeout(() => this.#open(), wait);
        this.timer.unref?.();
      },
    });
    // The printer reports changes by itself; the whole state only on request.
    this.refresh = setInterval(() => this.conn.pushAll(), 300_000);
    this.refresh.unref?.();
  }

  status() {
    return { link: this.link, ...summarize(this.print, this.updatedAt) };
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    clearInterval(this.refresh);
    this.conn?.close();
  }
}
