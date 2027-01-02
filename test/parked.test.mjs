// Parked vehicles, run through the real save path and a scratch database with
// made-up detections that vary as much as the measured ones do.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';
import { parkingView } from '../server/parking-view.js';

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
  db.deleteOwnerData(1); // keep appearance matches within this test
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

test('a gap of hours does not establish that a vehicle left', async () => {
  const car = look();
  for (let i = 0; i < 10; i += 1) await scan(seen(at(200), view(car)));
  minutes(180);
  for (let i = 0; i < 10; i += 1) await scan(seen(at(200), view(car)));
  assert.deepEqual(records(), { sightings: 3, vehicles: 1 });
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

// Synthetic unit vectors with controlled similarity to the first one.
const direction = (score, axis = 1) => {
  const v = Array(32).fill(0);
  v[0] = score;
  v[axis] = Math.sqrt(1 - score ** 2);
  return v;
};

test('passing cars cannot build a parked record from overlapping trips', async () => {
  await scan({ ...seen([130, 50, 135, 49], direction(1)), outline: direction(1) });
  minutes(56);
  await scan({ ...seen([120, 55, 112, 46], direction(0.73)), outline: direction(0.34) });
  minutes(0.85);
  await scan(seen([163, 52, 128, 53], direction(0.52, 2)));
  assert.deepEqual(records(), { sightings: 0, vehicles: 0 });
  assert.equal(db.listAlerts({ ownerId: 1 }).some(a => a.cameraId === camera.id), false);
});

test('a single passing box cannot pull a different nearby car into its record', async () => {
  await scan(seen([100, 60, 120, 50], direction(1)));
  await scan(seen([137, 60, 120, 50], direction(0)));
  await scan(seen([137, 60, 120, 50], direction(0)));
  assert.equal(records().sightings, 0);
});

test('three separate visits are not evidence of parking, even after restart', async () => {
  const box = [410, 30, 80, 40];
  for (let i = 0; i < 3; i++) {
    minutes(5);
    await scan(seen(box, direction(1)));
  }
  assert.equal(records().sightings, 3);
  assert.deepEqual(loop.parked.standing(camera.id, now), []);
  loop = new DetectionLoop();
  await scan(seen(box, direction(0)));
  assert.deepEqual(loop.parked.standing(camera.id, now), []);
});

test('old records need a run of pictures in the same spot to restore parking', () => {
  const saved = (x, seconds) => {
    const object = db.createObject(1, 'car', view(look()), null);
    for (const offset of seconds) {
      db.recordSighting({ object, camera, confidence: 0.7, bbox: at(x), snapshot: 'old.jpg',
        seenAt: new Date(now + offset * 1000).toISOString(), sightingGapMs: 0,
        alertCooldownMs: 3600000, wasPresent: false });
    }
    return object.id;
  };
  const parked = saved(30, [0, 19, 31, 1050]);
  saved(300, [0, 995, 1050]);
  loop.parked.beginScan(camera.id, now + 1100000);
  assert.deepEqual(loop.parked.standing(camera.id, now + 1100000), [parked]);
});

test('a parked car missed for 17 minutes does not alert again or duplicate its card', async () => {
  const car = look();
  const parked = () => seen(at(150), view(car, 0.4));
  for (let i = 0; i < 3; i++) await scan(parked());
  const [{ objectId }] = db.listSightings({ ownerId: 1, cameraId: camera.id });
  db.renameObject(objectId, 'Parked car');
  minutes(17);
  await scan(parked());
  assert.equal(records().sightings, 3);
  const alerts = db.listAlerts({ ownerId: 1 }).filter(a => a.cameraId === camera.id);
  assert.deepEqual(alerts.map(a => a.repeats), [1]);

  // An older installation already saved the extra picture. Keep it in detail.
  db.recordSighting({ object: db.getObject(objectId), camera, confidence: 0.4,
    bbox: at(150), snapshot: 'extra.jpg', seenAt: new Date(now).toISOString(),
    sightingGapMs: 0, alertCooldownMs: 3600000, wasPresent: false });
  assert.equal(db.listSightings({ ownerId: 1, cameraId: camera.id }).length, 1);
  assert.equal(db.listSightings({ ownerId: 1, objectId }).length, 4);
  assert.equal(db.listSightings({ ownerId: 1, since: new Date(now - 3600000) }).length, 2);
  minutes(180);
  await scan(parked());
  assert.equal(db.listSightings({ ownerId: 1, cameraId: camera.id }).length, 1);
});

test('a shifted detection after 17 minutes does not establish a departure', async () => {
  const car = look();
  for (let i = 0; i < 3; i++) await scan(seen([150, 100, 120, 70], view(car, 0.3)));
  minutes(17);
  await scan(seen([175, 100, 120, 70], view(car, 0.3)));
  assert.deepEqual(records(), { sightings: 3, vehicles: 1 });
  assert.equal(db.listSightings({ ownerId: 1, cameraId: camera.id }).length, 1);
});

// A contrasting horizontal band for the car, vertical paving stripes behind it.
const bay = [0, 0, 120, 80];
function picture(mode) {
  const rgb = Buffer.alloc(120 * 80 * 3);
  for (let y = 0; y < 80; y++) {
    for (let x = 0; x < 120; x++) {
      const at = (y * 120 + x) * 3;
      const band = y >= 30 && y < 70;
      const v = mode === 'empty' ? (x < 60 ? 110 : 70) : (band ? 160 : 40);
      const pixel = mode === 'dark' ? [3, 3, 3]
        : mode === 'red' && band ? [185, 15, 25] : [v, v, v];
      rgb.set(pixel, at);
    }
  }
  return parkingView(rgb, 120, 1, bay);
}
const full = picture('car');
const empty = picture('empty');
const red = picture('red');
const dark = picture('dark');
async function frames(n, view, ...items) {
  for (let i = 0; i < n; i++) {
    now += 4000;
    await loop.saveAll(camera, items, now, () => view);
  }
}
async function parkAndName() {
  await frames(3, full, seen(bay, direction(1)));
  const [{ objectId }] = db.listSightings({ ownerId: 1 });
  db.renameObject(objectId, 'Known vehicle');
}

test('no return after days offline, restart, darkness, weak detections or occlusion', async () => {
  await parkAndName();
  minutes(5 * 24 * 60);
  loop = new DetectionLoop();
  await frames(20, full);
  await frames(20, dark);
  await frames(20, empty, { kind: 'car', bbox: bay, weak: true });
  await frames(20, empty, { ...seen(bay, direction(0), 'person'), faceless: true });
  await frames(7, empty);
  minutes(60);
  await frames(7, empty);
  await frames(3, full, seen(bay, direction(1)));
  assert.equal(records().sightings, 3);
  assert.deepEqual(db.listAlerts({ ownerId: 1 }).map(a => a.repeats), [1]);
});

test('seeing the bay clear and the car return registers one new visit across restarts', async () => {
  await parkAndName();
  minutes(8);
  loop = new DetectionLoop();
  await frames(15, empty);
  loop = new DetectionLoop();
  await frames(4, full, seen(bay, direction(1)));
  assert.deepEqual(records(), { sightings: 4, vehicles: 1 });
  assert.equal(db.listSightings({ ownerId: 1 }).length, 2);
  assert.deepEqual(db.listAlerts({ ownerId: 1 }).map(a => a.repeats), [2]);
});

test('a different occupant of a cleared bay gets a separate record', async () => {
  await parkAndName();
  await frames(15, empty);
  await frames(3, red, seen(bay, direction(0)));
  assert.deepEqual(records(), { sightings: 6, vehicles: 2 });
});

test('neither a similar outline nor moderate re-ID can reclaim an empty bay', async () => {
  await frames(3, full, { ...seen(bay, direction(1)), outline: direction(1) });
  await frames(15, empty);
  const second = direction(0.28);
  await frames(3, full, { ...seen(bay, second), outline: direction(0.35) });
  await frames(15, empty);
  loop = new DetectionLoop();
  const third = second.map(n => n * 0.7);
  third[2] = Math.sqrt(1 - 0.7 ** 2);
  await frames(3, full, seen(bay, third));
  assert.deepEqual(records(), { sightings: 9, vehicles: 3 });
});

test('a strong match with conflicting body paint cannot overwrite an older vehicle', async () => {
  await parkAndName();
  await frames(50, red, seen(bay, direction(0.92)));
  assert.deepEqual(records(), { sightings: 3, vehicles: 1 });
  await frames(15, empty);
  loop = new DetectionLoop();
  await frames(3, red, seen(bay, direction(0.92)));
  assert.deepEqual(records(), { sightings: 6, vehicles: 2 });
  assert.equal(db.listObjects(1, 'car', true).find(o => o.named).sightings, 3);
});

test('a returning vehicle passing through does not inherit a previous parking decision', async () => {
  await parkAndName();
  await frames(15, empty);
  await frames(1, full, seen(bay, direction(1)));
  assert.deepEqual(records(), { sightings: 4, vehicles: 1 });
  assert.deepEqual(loop.parked.standing(camera.id, now), []);
  minutes(4);
  loop = new DetectionLoop();
  await frames(3, full, seen(bay, direction(0.45)));
  assert.deepEqual(records(), { sightings: 7, vehicles: 2 });
});

test('a distinctive vehicle edging forward stays one record despite a changed view', async () => {
  await frames(3, red, seen([200, 44, 100, 47], direction(1)));
  minutes(0.25);
  await frames(3, red, seen([256, 37, 90, 40], direction(0.38)));
  assert.deepEqual(records(), { sightings: 3, vehicles: 1 });
  assert.equal(db.listAlerts({ ownerId: 1 }).length, 1);
});

test('matching paint cannot absorb a neighbouring car visible at the same time', async () => {
  const a = seen([200, 44, 100, 47], direction(1));
  const b = seen([256, 37, 90, 40], direction(0.38));
  await frames(3, red, a);
  await frames(3, red, b, a);
  assert.deepEqual(records(), { sightings: 6, vehicles: 2 });
});
