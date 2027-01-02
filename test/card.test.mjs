// npm test. Uses a scratch data folder and a simulated camera; nothing here
// touches the real data folder, a camera or the internet.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { createFakeCamera, fakeClip, PASSWORD, smallCopy } from './fake-reolink.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'securecam-test-'));
process.env.SECURECAM_DATA = dir;
const reolink = await import('../server/reolink.js');
const { moveOffsite } = await import('../server/offsite.js');
const { validateCamera, publicCamera } = await import('../server/cameras.js');

const servers = [];
after(() => {
  for (const s of servers) { s.closeAllConnections(); s.close(); }
  fs.rmSync(dir, { recursive: true, force: true });
});

async function camera(options, overrides = {}) {
  const { server, state } = createFakeCamera(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const cam = {
    id: crypto.randomUUID(), type: 'reolink', host: '127.0.0.1', username: 'admin', password: PASSWORD,
    apiPort: server.address().port, apiSecure: false, ...overrides,
  };
  return { cam, state };
}

test('lists a whole day even when the camera cuts the answer short', async () => {
  const clips = Array.from({ length: 23 }, (_, h) => fakeClip('2026-12-19', h, 10));
  const { cam } = await camera({ clips: [...clips, fakeClip('2026-12-18', 5, 0)], pageSize: 5 });
  const found = await reolink.listRecordings(cam, '2026-12-19');
  assert.equal(found.length, 23);
  assert.equal(found[0].start, '2026-12-19T22:10:00');
  assert.deepEqual(await reolink.recordingDays(cam, '2026-12'), ['2026-12-18', '2026-12-19']);
});

test('the card clock maps UTC alerts to the camera day, including minutes east or west', async () => {
  const { cam, state } = await camera();
  for (const offset of [-480, 330]) {
    const date = new Date(Date.now() + offset * 60_000);
    state.clock = {
      year: date.getUTCFullYear(), mon: date.getUTCMonth() + 1, day: date.getUTCDate(),
      hour: date.getUTCHours(), min: date.getUTCMinutes(), sec: date.getUTCSeconds(),
    };
    assert.equal(await reolink.clockOffsetMinutes(cam), offset);
  }
});

test('parallel requests share one sign-in, and an expired token is renewed', async () => {
  const { cam, state } = await camera();
  await Promise.all([reolink.storage(cam), reolink.zoom(cam), reolink.motion(cam)]);
  assert.equal(state.logins, 1);
  state.token = 'expired';
  assert.equal((await reolink.storage(cam))[0].ready, true);
  assert.equal(state.logins, 2);
});

test('a wrong password is not retried, and never appears in the error', async () => {
  const { cam, state } = await camera({}, { password: 'secret-wrong' });
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(reolink.storage(cam), (err) => !/secret-wrong|token/.test(err.message));
  }
  assert.equal(state.logins, 1);
});

test('downloads a clip, renewing the token, and leaves nothing behind on failure', async () => {
  const clip = fakeClip('2026-12-19', 8, 0);
  const { cam, state } = await camera({ clips: [clip] });
  await reolink.storage(cam);
  state.token = 'expired';
  const target = path.join(dir, 'clip.mp4');
  await reolink.downloadRecording(cam, clip.name, target);
  assert.deepEqual(fs.readFileSync(target), state.mp4);
  const missing = path.join(dir, 'missing.mp4');
  await assert.rejects(reolink.downloadRecording(cam, fakeClip('2026-12-19', 9, 0).name, missing));
  assert.equal(fs.existsSync(missing) || fs.existsSync(`${missing}.part`), false);
});

test('a copy that breaks off is started again, but not forever', async () => {
  const clip = fakeClip('2026-12-19', 8, 0);
  const { cam, state } = await camera({ clips: [clip], breaks: 2 });
  const target = path.join(dir, 'broken.mp4');
  await reolink.downloadRecording(cam, clip.name, target);
  assert.deepEqual(fs.readFileSync(target), state.mp4);
  fs.rmSync(target);
  state.breaks = 99;
  await assert.rejects(reolink.downloadRecording(cam, clip.name, target), /connection broke/);
  assert.equal(state.breaks, 96);
  assert.equal(fs.existsSync(target) || fs.existsSync(`${target}.part`), false);
});

test('finds the small copy of a recording by its time', async () => {
  const clips = [fakeClip('2026-12-19', 8, 10), fakeClip('2026-12-19', 8, 11), fakeClip('2026-12-19', 9, 10)];
  const { cam } = await camera({ clips: [...clips, smallCopy(clips[0]), smallCopy(clips[1])] });
  const [none, second, first] = await reolink.listRecordings(cam, '2026-12-19');
  assert.match(first.name, /RecM01_20261219_081000/);
  assert.match(await reolink.findSmallCopy(cam, first.start, first.end), /RecS01_20261219_081000/);
  assert.match(await reolink.findSmallCopy(cam, second.start, second.end), /RecS01_20261219_081100/);
  assert.equal(await reolink.findSmallCopy(cam, none.start, none.end), null);
  await assert.rejects(reolink.findSmallCopy(cam, 'yesterday', first.end), /Unknown recording/);
});

test('alert playback falls back to the main recording if the small copy misses the alert', async () => {
  const clip = fakeClip('2026-12-19', 8, 10);
  const small = smallCopy(clip);
  small.EndTime = { ...clip.EndTime, sec: 18 };
  const { cam } = await camera({ clips: [clip, small] });
  const [main] = await reolink.listRecordings(cam, '2026-12-19');
  assert.equal(await reolink.findSmallCopy(cam, main.start, main.end, '2026-12-19T08:10:19'), null);
  assert.equal(await reolink.findSmallCopy(cam, main.start, main.end, '2026-12-19T08:10:17'), small.name);
  small.EndTime.sec = 12;
  assert.equal(await reolink.findSmallCopy(cam, main.start, main.end, '2026-12-19T08:10:10'), null);
});

test('refuses recording names that are not recordings', () => {
  for (const bad of ['../../etc/passwd', 'a/../b.mp4', 'x.mp4&cmd=Reboot', '', 'x.jpg']) {
    assert.throws(() => reolink.checkRecordingName(bad));
  }
});

test('zoom stays inside the lens range', async () => {
  const { cam, state } = await camera();
  await assert.rejects(reolink.setZoom(cam, 99));
  await assert.rejects(reolink.setZoom(cam, null));
  assert.equal((await reolink.setZoom(cam, 12)).pos, 12);
  assert.equal(state.zoom, 12);
});

test('recording hours change motion triggers only, never round-the-clock', async () => {
  const { cam, state } = await camera();
  const result = await reolink.setRecording(cam, { enabled: false, from: 20, to: 24 });
  assert.deepEqual(result, { enabled: false, from: 20, to: 24, continuous: false });
  const { table } = state.rec.schedule;
  assert.equal(table.AI_PEOPLE, table.MD);
  assert.equal(table.AI_VEHICLE, '0'.repeat(168));
  assert.equal(table.TIMING, '0'.repeat(168));
  assert.equal(state.rec.overwrite, 1);
  await assert.rejects(reolink.setRecording(cam, { from: 9, to: 9 }));
});

test('card access is off until a port is given, and edits keep it', () => {
  const body = { name: 'Yard', type: 'reolink', host: 'cam.example.com', username: 'admin', password: 'p' };
  const fresh = validateCamera(body);
  assert.equal(reolink.hasCardAccess(fresh), false);
  assert.equal(fresh.apiSecure, true);
  const saved = validateCamera({ ...body, apiPort: '8443' });
  assert.equal(validateCamera(body, saved).apiPort, 8443);
  assert.equal(validateCamera({ ...body, apiPort: '' }, saved).apiPort, null);
  assert.equal('password' in publicCamera(saved), false);
});

function fakeRemote({ corrupt = false } = {}) {
  const files = new Map();
  const calls = [];
  const run = async ([cmd, a, b]) => {
    calls.push(cmd);
    if (cmd === 'copyto') { files.set(b, corrupt ? Buffer.from('cut') : fs.readFileSync(a)); return ''; }
    if (!files.has(a)) throw new Error('not found');
    return `${crypto.createHash('md5').update(files.get(a)).digest('hex')}  file\n`;
  };
  return { files, calls, run };
}

test('moving an archive offsite is verified and safe to repeat', async () => {
  const zipPath = path.join(dir, '2026-11-01.zip');
  fs.writeFileSync(zipPath, 'zip bytes');
  const job = { zipPath, date: '2026-11-01', clips: [{ clipName: '1-2.mp4' }] };
  const good = fakeRemote();
  await moveOffsite(job, { remote: 'gdrive:SecureCam/', run: good.run });
  assert.deepEqual([...good.files.keys()], ['gdrive:SecureCam/2026/11/2026-11-01.zip', 'gdrive:SecureCam/2026/11/2026-11-01.json']);
  await moveOffsite(job, { remote: 'gdrive:SecureCam/', run: good.run });
  assert.equal(good.calls.filter((c) => c === 'copyto').length, 2); // nothing sent twice
  await assert.rejects(moveOffsite(job, { remote: 'gdrive:x', run: fakeRemote({ corrupt: true }).run }), /does not match/);
  assert.equal(fs.existsSync(zipPath), true);
});
