// SecureCam relay for a Bambu Lab printer.
//
// Run this on a computer that is on the same network as the printer, when
// SecureCam itself runs somewhere else (the hosted site). The two talk over
// Tailscale, so nothing on the router is opened and the printer is never
// reachable from the internet:
//
//   printer  <-- home network -->  this relay  <-- Tailscale -->  SecureCam
//
//   node scripts/bambu-relay.mjs            (finds this computer's Tailscale address)
//   node scripts/bambu-relay.mjs --listen 100.64.0.7 --allow 100.64.0.9
//
// Then type this computer's Tailscale address into "Relay address" in
// SecureCam's Add camera form. The printer's address, access code and serial
// number typed there are sent here once and kept in data/bambu-relay.json
// (in this folder, readable only by you). SecureCam does not keep the code.
//
// What it offers, to Tailscale and home-network addresses only:
//   GET    /stream.ts     the camera, as it comes from the printer (H.264)
//   GET    /status.json   the latest print status
//   POST   /test          try the camera and the status service once
//   PUT    /printer       remember the printer's address, code and serial
//   DELETE /printer       forget them
// It only ever reads from the printer: no pause, stop or other command exists here.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  PrinterWatch, RELAY_PORT, addressKind, assertPrivateHost, checkAccessCode, checkPrinterHost, checkSerial,
  redact, testPrinter, videoFailure, videoInputArgs,
} from '../server/bambu.js';

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const MAX_VIEWERS = 3;
const FIRST_PICTURE_MS = 15_000;

// `options.printer` adds to every printer (tests use it for other ports);
// `options.videoArgs` replaces how ffmpeg is given the camera (tests again).
export function createRelay(options = {}) {
  const configFile = options.configFile;
  const allow = options.allow || [];
  const log = options.log || console.log;
  let printer = readConfig();
  let watch = null;
  let viewers = 0;

  function readConfig() {
    try {
      const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      return saved.host && saved.accessCode ? saved : null;
    } catch {
      return null;
    }
  }

  function saveConfig(next) {
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    const tmp = `${configFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, configFile);
  }

  const full = (p) => ({ ...p, ...(options.printer || {}) });

  function startWatch() {
    watch?.stop();
    watch = printer?.serial ? new PrinterWatch(full(printer)) : null;
  }
  startWatch();

  // Who may ask: the addresses named with --allow, or without that anyone on
  // Tailscale or the home network. Never a public address.
  function allowed(req) {
    const from = String(req.socket.remoteAddress || '').replace(/^::ffff:/i, '');
    if (allow.length) return allow.includes(from) || from === '127.0.0.1' || from === '::1';
    return addressKind(from) !== 'public';
  }

  function send(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > 4096) { reject(new Error('Too much was sent')); req.destroy(); } else chunks.push(chunk);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) || {}); } catch { reject(new Error('Not JSON')); }
      });
      req.on('error', reject);
    });
  }

  // What was sent, checked, on top of what is already remembered. A missing
  // access code means "the one you have".
  async function fromBody(body) {
    const host = checkPrinterHost(body.host ?? printer?.host);
    await assertPrivateHost(host, 'printer');
    const serial = checkSerial(body.serial ?? printer?.serial);
    const code = body.accessCode ? checkAccessCode(body.accessCode) : printer?.accessCode;
    if (!code) {
      const err = new Error('The relay does not have the access code yet');
      err.code = 'no-code';
      throw err;
    }
    return { host, serial, accessCode: code };
  }

  function stream(req, res) {
    if (!printer) return send(res, 404, { error: 'No printer has been set up on this relay', code: 'not-configured' });
    if (viewers >= MAX_VIEWERS) return send(res, 503, { error: 'Too many viewers', code: 'busy' });
    viewers += 1;
    const input = options.videoArgs ? options.videoArgs(full(printer)) : videoInputArgs(full(printer));
    const proc = spawn(FFMPEG, [
      '-hide_banner', '-loglevel', 'error', ...input,
      '-map', '0:v:0', '-c', 'copy', '-an', '-f', 'mpegts', 'pipe:1',
    ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let started = false;
    let over = false;
    let stderr = '';
    const finish = () => {
      if (over) return;
      over = true;
      viewers -= 1;
      clearTimeout(waiting);
      proc.kill('SIGKILL');
    };
    // Nothing is promised to the viewer until the printer really sends a
    // picture, so a wrong code or a printer that is off gets a clear answer.
    const refuse = () => {
      if (started || res.headersSent) return;
      const why = videoFailure(stderr);
      log(`Camera: ${why}`);
      send(res, why === 'auth' ? 401 : 503, { error: 'The printer\'s camera did not answer', code: why });
    };
    const waiting = setTimeout(() => { refuse(); finish(); }, FIRST_PICTURE_MS);
    proc.stderr.on('data', (d) => { stderr = redact((stderr + d).slice(-2000)); });
    proc.stdout.on('data', (chunk) => {
      if (!started) {
        started = true;
        clearTimeout(waiting);
        res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store' });
      }
      if (!res.write(chunk)) {
        proc.stdout.pause();
        res.once('drain', () => proc.stdout.resume());
      }
    });
    proc.on('error', () => { stderr = 'ffmpeg could not be started'; refuse(); finish(); });
    proc.on('close', () => { refuse(); finish(); res.end(); });
    res.on('close', finish);
  }

  async function handle(req, res) {
    if (!allowed(req)) return send(res, 403, { error: 'Not from this address', code: 'refused' });
    const route = `${req.method} ${new URL(req.url, 'http://relay').pathname}`;
    if (route === 'GET /health') return send(res, 200, { ok: true, relay: 'securecam-bambu', configured: Boolean(printer) });
    if (route === 'GET /stream.ts') return stream(req, res);
    if (route === 'GET /status.json') {
      if (!printer) return send(res, 404, { error: 'No printer has been set up on this relay', code: 'not-configured' });
      return send(res, 200, watch ? watch.status() : { link: 'none' });
    }
    if (route === 'PUT /printer') {
      const next = await fromBody(await readBody(req));
      saveConfig(next);
      printer = next;
      startWatch();
      log('Printer saved');
      return send(res, 200, { ok: true });
    }
    if (route === 'DELETE /printer') {
      watch?.stop();
      watch = null;
      printer = null;
      fs.rmSync(configFile, { force: true });
      log('Printer forgotten');
      return send(res, 200, { ok: true });
    }
    if (route === 'POST /test') {
      const result = await testPrinter(full(await fromBody(await readBody(req))));
      log(`Test: camera ${result.video.ok ? 'ok' : result.video.code}, status ${result.status ? (result.status.ok ? 'ok' : result.status.code) : 'not asked'}`);
      return send(res, 200, result);
    }
    send(res, 404, { error: 'Not found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      // Texts thrown here were written for the person at the form.
      if (!res.headersSent) send(res, 400, { error: err.message, code: err.code || 'invalid' });
    });
  });
  server.on('close', () => watch?.stop());
  return server;
}

// ---------- started from the command line ----------

function option(name) {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? '' : (process.argv[at + 1] || '');
}

function tailscaleAddress() {
  const found = Object.values(os.networkInterfaces()).flat()
    .filter((a) => a && a.family === 'IPv4' && addressKind(a.address) === 'tailnet');
  return found.length === 1 ? found[0].address : '';
}

function main() {
  const listen = option('listen') || tailscaleAddress();
  if (!listen) {
    console.error('Could not find this computer\'s Tailscale address. Is Tailscale running?\n'
      + 'Start it, or name the address to listen on: --listen 100.x.y.z');
    process.exit(1);
  }
  if (addressKind(listen) === 'public') {
    console.error(`Refusing to listen on ${listen}: the relay must only be reachable over Tailscale or the home network.`);
    process.exit(1);
  }
  const port = Number(option('port')) || RELAY_PORT;
  const allow = option('allow').split(',').map((s) => s.trim()).filter(Boolean);
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const configFile = option('config') || path.join(root, 'data', 'bambu-relay.json');
  const stamp = () => new Date().toLocaleTimeString();
  const server = createRelay({ configFile, allow, log: (line) => console.log(`${stamp()}  ${line}`) });
  server.on('error', (err) => {
    console.error(`Could not listen on ${listen}:${port}: ${err.code || err.message}`);
    process.exit(1);
  });
  server.listen(port, listen, () => {
    console.log(`SecureCam printer relay listening on ${listen}:${port}`);
    console.log(allow.length ? `Answering only ${allow.join(', ')}` : 'Answering Tailscale and home-network addresses');
    console.log(`In SecureCam, type ${listen}${port === RELAY_PORT ? '' : `:${port}`} into "Relay address". Keep this window open.`);
  });
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
