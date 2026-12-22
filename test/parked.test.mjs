// Parked vehicles, run through the real save path and a scratch database with
// made-up detections that vary as much as the measured ones do.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'securecam-parked-'));
process.env.SECURECAM_DATA = dir;
process.env.FFMPEG_PATH = path.join(dir, 'no-ffmpeg'); // alerts record no clips here
mock.method(console, 'warn', () => {});
const { DetectionLoop } = await import('../server/detection.js');
const db = await import('../server/database.js');

after(async () => {
  await new Promise((resolve) => setTimeout(resolve, 200)); // failed clip jobs
  db.closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

// Repeatable random numbers, so a failure can be reproduced.
let seed = 1;
function random() {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
}
const gauss = () => Math.sqrt(-2 * Math.log(random() || 1e-9)) * Math.cos(2 * Math.PI * random());
const look = () => Array.from({ length: 512 }, gauss);
// Two views of one look score about 1 / (1 + spread^2): 0.65 by default.
function view(base, spread = 0.73) {
  const values = base.map((v) => v + gauss() * spread);
  const norm = Math.hypot(...values);
  return values.map((v) => v / norm);
}
const at = (x, y = 100) => [x + Math.round(random() * 4), y + Math.round(random() * 3), 120, 70];
const seen = (bbox, embedding, kind = 'car') => ({
  kind, bbox, embedding, fingerprint: null, confidence: 0.6, snapshot: Buffer.from(`jpg${random()}`),
});

let camera;
let loop;
let now = Date.parse('2026-12-19T08:00:00Z');
beforeEach((t) => {
  camera = { id: `cam-${t.name}`, name: 'Street', ownerId: 1, type: 'generic', url: 'test://demo' };
  loop = new DetectionLoop();
});

async function scan(...items) {
  now += 4000;
  await loop.saveAll(camera, items, now);
}
const minutes = (n) => { now += n * 60_000; };
function records() {
  const rows = db.listSightings({ ownerId: 1, cameraId: camera.id, limit: 200, everyPicture: true });
  return { sightings: rows.length, vehicles: new Set(rows.map((r) => r.objectId)).size };
}

test('a car parked for an hour is one vehicle with three sightings, despite missed scans', async () => {
  const car = look();
  for (let i = 0; i < 900; i += 1) {
    if (random() < 0.25) await scan();
    else await scan(seen(at(200), view(car), random() < 0.1 ? 'truck' : 'car'));
  }
  assert.deepEqual(records(), { sightings: 3, vehicles: 1 });
});

test('neighbouring parked cars stay apart', async () => {
  const [a, b] = [look(), look()];
  for (let i = 0; i < 60; i += 1) await scan(seen(at(200), view(a)), seen(at(300), view(b)));
  assert.deepEqual(records(), { sightings: 6, vehicles: 2 });
});

test('switching to night vision does not make a parked car new', async () => {
  const [day, night] = [look(), look()];
  for (let i = 0; i < 10; i += 1) await scan(seen(at(200), view(day)));
  for (let i = 0; i < 10; i += 1) await scan(seen(at(200), view(night)));
  assert.deepEqual(records(), { sightings: 3, vehicles: 1 });
});

test('a different car taking the place is a new vehicle', async () => {
  const [a, b] = [look(), look()];
  for (let i = 0; i < 10; i += 1) await scan(seen(at(200), view(a)));
  minutes(3);
  for (let i = 0; i < 25; i += 1) await scan(seen(at(200), view(b)));
  assert.deepEqual(records(), { sightings: 6, vehicles: 2 });
});

test('a car that comes back hours later is recorded again, as the same vehicle', async () => {
  const car = look();
  for (let i = 0; i < 10; i += 1) await scan(seen(at(200), view(car)));
  minutes(180);
  for (let i = 0; i < 10; i += 1) await scan(seen(at(200), view(car)));
  assert.deepEqual(records(), { sightings: 4, vehicles: 1 });
});

test('a server restart does not make parked cars arrive again', async () => {
  const car = look();
  for (let i = 0; i < 10; i += 1) await scan(seen(at(200), view(car)));
  loop = new DetectionLoop();
  minutes(2);
  for (let i = 0; i < 10; i += 1) await scan(seen(at(200), view(car)));
  assert.deepEqual(records(), { sightings: 3, vehicles: 1 });
});

test('different cars driving through the same place are not merged', async () => {
  for (let i = 0; i < 5; i += 1) await scan(seen(at(200), view(look())));
  const objects = db.listObjects(1, 'car', true).length;
  const before = objects;
  await scan(seen(at(200), view(look())));
  assert.deepEqual(records(), { sightings: 0, vehicles: 0 }); // each seen once: not shown
  assert.equal(db.listObjects(1, 'car', true).length, before);
});

test('an archived parked car stays quiet', async () => {
  const car = look();
  for (let i = 0; i < 10; i += 1) await scan(seen(at(200), view(car)));
  const [{ objectId }] = db.listSightings({ ownerId: 1, cameraId: camera.id });
  db.setObjectArchived(objectId, 1, true);
  for (let i = 0; i < 10; i += 1) await scan(seen(at(200), view(car)));
  assert.deepEqual(records(), { sightings: 3, vehicles: 1 });
});

test('a car that pulls forward into its space stays one car, even behind a pole', async () => {
  const car = look();
  for (let i = 0; i < 3; i += 1) await scan(seen([114, 70, 168, 77], view(car)));
  minutes(2);
  // Moved left behind a pole: the place overlaps only half, the look is lost.
  const cut = look();
  for (let i = 0; i < 3; i += 1) await scan(seen([73, 71, 153, 74], view(cut)));
  assert.equal(records().vehicles, 1);
});

test('a different car in a space left an hour ago is not the old one', async () => {
  const first = look();
  const second = look();
  for (let i = 0; i < 3; i += 1) await scan(seen([300, 70, 168, 77], view(first)));
  minutes(60);
  for (let i = 0; i < 3; i += 1) await scan(seen([260, 71, 153, 74], view(second)));
  assert.equal(records().vehicles, 2);
});

test('an unsure blur never becomes a vehicle of its own', async () => {
  const blur = () => ({ ...seen([45, 70, 18, 19], look()), confidence: 0.4 });
  for (let i = 0; i < 20; i += 1) await scan(blur());
  assert.equal(records().vehicles, 0);
});
