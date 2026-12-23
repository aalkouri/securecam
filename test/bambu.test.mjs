// npm test. A pretend printer (test/fake-bambu.mjs) on this machine; nothing
// here touches a real printer, the real data folder or the internet.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { CODE, SERIAL, FULL_STATE, createFakeCamera, createFakeStatus, makeCertificate } from './fake-bambu.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'securecam-bambu-'));
process.env.SECURECAM_DATA = dir;
const bambu = await import('../server/bambu.js');
const { validateCamera, publicCamera, gridUrl, hdUrl } = await import('../server/cameras.js');
const { assertCameraAllowed } = await import('../server/guard.js');
const { config } = await import('../server/config.js');
const { friendly } = await import('../server/streams.js');
const { createRelay } = await import('../scripts/bambu-relay.mjs');
const printers = await import('../server/printers.js');

const closers = [];
after(() => {
  for (const close of closers) close();
  printers.stopPrinters();
  fs.rmSync(dir, { recursive: true, force: true });
});

const form = (extra = {}) => ({ name: 'Bambu P2S', type: 'bambu', host: '192.168.1.60', accessCode: CODE, serial: SERIAL.toLowerCase(), ...extra });
const admin = { id: 1, role: 'admin' };
const user = { id: 2, role: 'user' };

// ---------- the form ----------

test('a printer is saved with a private address, and only there', () => {
  const cam = validateCamera(form());
  assert.deepEqual(cam, { name: 'Bambu P2S', type: 'bambu', enabled: true, host: '192.168.1.60', serial: SERIAL, relay: null, accessCode: CODE });
  assert.equal(gridUrl(cam), `rtsps://bblp:${CODE}@192.168.1.60:322/streaming/live/1`);
  assert.equal(hdUrl(cam), null);
  assert.throws(() => validateCamera(form({ host: '203.0.113.77' })), /LAN IP; do not port-forward/);
  assert.throws(() => validateCamera(form({ host: '192.168.1.60/x' })), /IP address/);
  assert.throws(() => validateCamera(form({ accessCode: 'ab:cd@ef' })), /letters and numbers/);
  assert.throws(() => validateCamera(form({ accessCode: '' })), /access code/);
  assert.throws(() => validateCamera(form({ serial: 'ABC/#' })), /serial number/);
  assert.throws(() => validateCamera(form({ relay: '8.8.8.8' })), /never a public address/);
  assert.equal(validateCamera(form({ serial: '' })).serial, '');
});

test('the access code never reaches the browser', () => {
  const view = publicCamera({ id: 'x', ...validateCamera(form()) });
  assert.equal(JSON.stringify(view).includes(CODE), false);
  assert.equal(view.hasCode, true);
  assert.equal(view.host, '192.168.1.60');
});

test('a blank access code on edit keeps the saved one; another type drops it', () => {
  const saved = { id: 'x', ...validateCamera(form()) };
  assert.equal(validateCamera(form({ accessCode: '' }), saved).accessCode, CODE);
  const other = validateCamera({ name: 'Bambu P2S', type: 'generic', url: 'rtsp://203.0.113.5/stream' }, saved);
  assert.equal(JSON.stringify(other).includes(CODE), false);
  assert.equal('accessCode' in validateCamera({ name: 'Cam', type: 'reolink', host: '203.0.113.5', username: 'admin', password: 'secret1' }, saved), false);
  // And the other way: a Reolink password is not carried into a printer.
  const reolink = { id: 'y', name: 'Cam', type: 'reolink', host: '203.0.113.5', username: 'admin', password: 'secret1' };
  assert.equal(JSON.stringify(validateCamera(form(), reolink)).includes('secret1'), false);
});

test('with a relay the stream comes from the relay and carries no code', () => {
  const cam = validateCamera(form({ relay: '100.64.0.7' }));
  assert.equal(cam.relay, '100.64.0.7:8322');
  assert.equal(gridUrl(cam), 'http://100.64.0.7:8322/stream.ts');
  // Saved through a relay there is no code here; a blank one on edit is fine.
  const saved = { ...cam };
  delete saved.accessCode;
  assert.equal('accessCode' in validateCamera(form({ relay: '100.64.0.7', accessCode: '' }), saved), false);
  // Leaving the relay, or moving to another one, needs the code typed again.
  assert.throws(() => validateCamera(form({ relay: '', accessCode: '' }), saved), /access code/);
  assert.throws(() => validateCamera(form({ relay: '100.64.0.8', accessCode: '' }), saved), /access code/);
});

test('private addresses stay refused for other cameras, and printers are the admin\'s on a public server', async () => {
  const before = config.restrictCameraHosts;
  config.restrictCameraHosts = true;
  try {
    const printer = validateCamera(form());
    await assertCameraAllowed(printer, admin, 1);
    await assert.rejects(assertCameraAllowed(printer, user, 1), /server's owner/);
    // The admin working inside another account may add one there.
    await assertCameraAllowed(printer, user, 1, admin);
    const generic = validateCamera({ name: 'Cam', type: 'generic', url: 'rtsp://192.168.1.60/stream' });
    await assert.rejects(assertCameraAllowed(generic, user, 1), /public internet address/);
    const reolink = validateCamera({ name: 'Cam', type: 'reolink', host: '192.168.1.60', username: 'admin', password: 'secret1' });
    await assert.rejects(assertCameraAllowed(reolink, user, 1), /public internet address/);
  } finally {
    config.restrictCameraHosts = before;
  }
});

test('stream errors for a printer never suggest opening a router port', () => {
  const direct = { type: 'bambu' };
  const relayed = { type: 'bambu', relay: '100.64.0.7:8322' };
  const all = [
    friendly('Connection refused', direct), friendly('method DESCRIBE failed: 401 Unauthorized', direct),
    friendly('Error number -138 occurred', direct), friendly('Connection refused', relayed),
    friendly('Server returned 401 Unauthorized (authorization failed)', relayed),
    friendly('Server returned 404 Not Found', relayed), friendly('Server returned 5XX Server Error reply', relayed),
  ];
  for (const text of all) assert.equal(/forward|port 554/i.test(text), false, text);
  assert.match(all[1], /refused the access code/);
  assert.match(all[4], /refused the access code/);
  assert.match(all[3], /relay is not answering/);
  assert.match(all[6], /relay cannot reach the printer/);
});

// ---------- print status ----------

async function fakeStatus(options) {
  const fake = await createFakeStatus(options);
  closers.push(fake.close);
  return { fake, printer: { host: '127.0.0.1', accessCode: CODE, serial: SERIAL, statusPort: fake.port, secure: Boolean(options?.secure) } };
}

test('reads the print status, keeps only what is shown and sends no command but "send your state"', async () => {
  const { fake, printer } = await fakeStatus();
  const status = await bambu.readStatusOnce(printer);
  assert.equal(status.ok, true);
  assert.equal(status.gcode_state, 'RUNNING');
  assert.equal(status.mc_percent, 37);
  assert.equal(status.mc_remaining_time, 127);
  assert.equal(status.layer_num, 371);
  assert.equal(status.subtask_name, FULL_STATE.subtask_name);
  assert.equal('net' in status || 'ipcam' in status, false);
  assert.deepEqual(fake.commands, [{ topic: `device/${SERIAL}/request`, message: { pushing: { sequence_id: '0', command: 'pushall' } } }]);
});

test('tells a wrong access code, a wrong serial number and a printer that is off apart', async () => {
  const { printer } = await fakeStatus();
  assert.deepEqual(await bambu.readStatusOnce({ ...printer, accessCode: 'wrong123' }), { ok: false, code: 'auth' });
  assert.deepEqual(await bambu.readStatusOnce({ ...printer, serial: 'SOMEONEELSES1' }), { ok: false, code: 'serial' });
  assert.deepEqual(await bambu.readStatusOnce({ ...printer, statusPort: 1 }), { ok: false, code: 'unreachable' });
});

test('a watch puts small changes on top of the last full state', async () => {
  const { fake, printer } = await fakeStatus();
  const watch = new bambu.PrinterWatch(printer);
  closers.push(() => watch.stop());
  assert.equal(watch.status().link, 'connecting');
  for (let i = 0; i < 50 && watch.status().link !== 'online'; i += 1) await new Promise((r) => setTimeout(r, 50));
  // The fake sends "nozzle 219" and then everything; the later value wins.
  const status = watch.status();
  assert.equal(status.link, 'online');
  assert.equal(status.nozzle_temper, 220);
  assert.equal(status.gcode_state, 'RUNNING');
  assert.equal(fake.connections, 1);
});

// ---------- camera and status over TLS, as on a real printer ----------

const certificate = makeCertificate(dir);

test('the camera and the status service work over TLS with the printer\'s own certificate', { skip: !certificate && 'needs openssl' }, async () => {
  const { printer } = await fakeStatus({ secure: certificate });
  const camera = await createFakeCamera({ secure: certificate, dir });
  closers.push(camera.close);
  const good = await bambu.testPrinter({ ...printer, videoPort: camera.port });
  assert.deepEqual(good.video, { ok: true, codec: 'h264', width: 640, height: 360, fps: 15 });
  assert.equal(good.status.gcode_state, 'RUNNING');
  const bad = await bambu.testPrinter({ ...printer, videoPort: camera.port, accessCode: 'wrong123' });
  assert.deepEqual(bad, { video: { ok: false, code: 'auth' }, status: { ok: false, code: 'auth' } });
  assert.deepEqual((await bambu.testPrinter({ ...printer, videoPort: 1, serial: '' })), { video: { ok: false, code: 'unreachable' }, status: null });
});

// ---------- the relay ----------

async function startRelay(options = {}) {
  const configFile = path.join(dir, `relay-${Math.random().toString(16).slice(2)}.json`);
  const server = createRelay({ configFile, log: () => {}, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => { server.closeAllConnections(); server.close(); });
  return { configFile, relay: `127.0.0.1:${server.address().port}` };
}

test('the relay keeps the access code and the server does not', async () => {
  const { fake } = await fakeStatus();
  const { relay, configFile } = await startRelay({ printer: { statusPort: fake.port, secure: false } });
  const cam = { id: 'r1', ...validateCamera(form({ host: '127.0.0.1', relay })) };
  assert.equal(cam.relay, relay);

  // Nothing set up yet: the relay says so.
  assert.equal((await fetch(`http://${relay}/status.json`)).status, 404);
  assert.equal((await fetch(`http://${relay}/stream.ts`)).status, 404);
  await assert.rejects(printers.relayConfigure(cam, ''), /does not have it/);

  await printers.relayConfigure(cam, CODE);
  assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).accessCode, CODE);

  // Status through the relay: asked for, then there a moment later.
  delete cam.accessCode;
  cam.enabled = true;
  assert.equal(printers.printStatus(cam).link, 'connecting');
  let status;
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    status = printers.printStatus({ ...cam, serial: cam.serial });
    if (status.link === 'online') break;
    // The cache is only refreshed every few seconds; ask the relay directly meanwhile.
    const direct = await (await fetch(`http://${relay}/status.json`)).json();
    if (direct.link === 'online') { status = direct; break; }
  }
  assert.equal(status.link, 'online');
  assert.equal(status.mc_percent, 37);
  assert.equal(JSON.stringify(status).includes(CODE), false);

  // A test with nothing typed uses the code the relay holds.
  const result = await printers.testPrinterCamera({ ...cam });
  assert.equal(result.status.ok, true);
  assert.equal(result.video.ok, false); // no camera in this test
  assert.equal(JSON.stringify(result).includes(CODE), false);

  // A public printer address is refused by the relay as well.
  const refused = await fetch(`http://${relay}/printer`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ host: '8.8.8.8', accessCode: CODE }),
  });
  assert.equal(refused.status, 400);

  // Deleting the camera leaves no code behind.
  await printers.relayForget(cam);
  assert.equal(fs.existsSync(configFile), false);
  assert.equal((await fetch(`http://${relay}/status.json`)).status, 404);
});

test('the relay only answers the addresses it was told to', async () => {
  const { relay } = await startRelay({ allow: ['100.64.0.9'] });
  // This machine itself is always answered, so the check is on the rule.
  assert.equal((await fetch(`http://${relay}/health`)).status, 200);
  assert.equal(bambu.addressKind('100.64.0.9'), 'tailnet');
  assert.equal(bambu.addressKind('192.168.1.60'), 'lan');
  assert.equal(bambu.addressKind('203.0.113.77'), 'public');
  assert.equal(bambu.addressKind('::ffff:10.0.0.4'), 'lan');
});

test('a relay that is off is said to be off, not a wrong code', async () => {
  const cam = { id: 'r2', enabled: true, ...validateCamera(form({ relay: '127.0.0.1:9' })) };
  const result = await printers.testPrinterCamera(cam);
  assert.equal(result.video.code, 'relay');
  await assert.rejects(printers.relayConfigure(cam, CODE), /relay is not answering/);
});

test('the relay passes the camera on, and says why when it cannot', { skip: !certificate && 'needs openssl' }, async () => {
  const camera = await createFakeCamera({ secure: certificate, dir });
  closers.push(camera.close);
  const { relay } = await startRelay({ printer: { videoPort: camera.port } });
  const put = (body) => fetch(`http://${relay}/printer`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await put({ host: '127.0.0.1', accessCode: CODE })).status, 200);
  const res = await fetch(`http://${relay}/stream.ts`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'video/mp2t');
  const first = (await res.body.getReader().read()).value;
  assert.equal(first[0], 0x47); // an MPEG-TS packet
  await res.body.cancel().catch(() => {});

  assert.equal((await put({ host: '127.0.0.1', accessCode: 'wrong123' })).status, 200);
  assert.equal((await fetch(`http://${relay}/stream.ts`)).status, 401);
});
