// People whose face is not visible, and things that only look like an animal,
// run through the real save path and a scratch database.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'securecam-visitors-'));
process.env.SECURECAM_DATA = dir;
process.env.FFMPEG_PATH = path.join(dir, 'no-ffmpeg'); // alerts record no clips here
mock.method(console, 'warn', () => {});
const { DetectionLoop } = await import('../server/detection.js');
const db = await import('../server/database.js');
const { faceForPerson } = await import('../server/detector.js');

after(async () => {
  await new Promise((resolve) => setTimeout(resolve, 200)); // failed clip jobs
  db.closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

let owner = 100;
let camera;
let loop;
let now = Date.parse('2026-12-19T08:00:00Z');
let shot = 0;
beforeEach(() => {
  owner += 1;
  camera = { id: `cam-${owner}`, name: 'Yard', ownerId: owner, type: 'generic', url: 'test://demo' };
  loop = new DetectionLoop();
});

const found = (kind, bbox, confidence = 0.55, more = {}) => ({
  kind, bbox, confidence, embedding: null, fingerprint: null, snapshot: Buffer.from(`jpg${shot += 1}`), ...more,
});
const body = (x, confidence) => found('person', [x, 100, 24, 46], confidence, { faceless: true });
async function scan(...items) {
  now += 4000;
  await loop.saveAll(camera, items, now);
}
const alerts = () => db.listAlerts({ ownerId: owner });

test('a bag, a nearby face, and a small or uncertain crop cannot be used as a face', () => {
  const person = [100, 50, 140, 360];
  const head = { box: [144, 56, 46, 56], confidence: 0.8 };
  const rejected = [
    { box: [112, 260, 65, 74], confidence: 0.96 },
    { box: [255, 60, 42, 50], confidence: 0.91 },
    { box: [143, 66, 20, 25], confidence: 0.95 },
    { box: head.box, confidence: 0.66 },
    { box: [120, 80, 100, 35], confidence: 0.88 },
  ];
  assert.equal(faceForPerson(person, rejected), null);
  assert.equal(faceForPerson(person, [...rejected, head]), head);
});

const face = (embedding, x = 100) => found('person', [x, 90, 46, 56], 0.85, { embedding });

test('live face matches require 60% and cannot drift via the previous picture', async () => {
  await scan(face([1, 0]));
  await scan(face([0.6, 0.8]));
  assert.equal(db.counts(owner).tracked, 1);
  // The third picture resembles the second, but not the original.
  await scan(face([0, 1]));
  assert.equal(db.counts(owner).tracked, 2);
  assert.equal(db.listObjects(owner).length, 0);
});

test('weak similarities to a named person stay separate for review', async () => {
  for (let i = 0; i < 3; i++) await scan(face([1, 0]));
  const [person] = db.listObjects(owner);
  db.renameObject(person.id, 'Visitor', owner);
  for (let i = 0; i < 3; i++) await scan(face([0.5, Math.sqrt(0.75)]));
  const [pending] = db.listObjects(owner);
  assert.equal(pending.candidateOf, person.id);
  assert.equal(db.getObject(person.id).sightings, 3);
  assert.equal(pending.sightings, 3);
});

test('two faces in a single frame cannot claim the same identity', async () => {
  for (let i = 0; i < 3; i++) await scan(face([1, 0]), face([0.8, 0.6], 280));
  assert.deepEqual(db.listObjects(owner).map(o => o.sightings), [3, 3]);
});

test('someone walking up without a visible face alerts at once', async () => {
  await scan(body(270));
  await scan(body(200));
  await scan(body(150));
  assert.deepEqual(alerts().map((a) => a.message), ['A person showed up in camera Yard']);
  assert.equal(db.counts(owner).unreadAlerts, 1);
  // Nobody can be named from it, so it is not listed with the detected objects.
  assert.equal(db.listSightings({ ownerId: owner }).length, 0);
  assert.equal(db.listObjects(owner, 'person', true).length, 0);
});

test('someone clearly seen in a single picture is enough', async () => {
  await scan(body(200, 0.76));
  assert.equal(alerts().length, 1);
});

test('each later visit is an alert of its own, also after a restart', async () => {
  for (let visit = 0; visit < 3; visit += 1) {
    await scan(body(270));
    await scan(body(200));
    now += 20 * 60_000;
  }
  db.consolidateAlerts();
  assert.equal(alerts().length, 3);
});

test('a thing that looks like a person but never moves stays quiet', async () => {
  for (let i = 0; i < 200; i += 1) await scan(body(500 + (i % 3)));
  assert.equal(alerts().length, 0);
});

test('a patch of light on a door is not a cat, day after day', async () => {
  for (let day = 0; day < 3; day += 1) {
    for (let i = 0; i < 100; i += 1) await scan(found('cat', [0, 233 + (i % 3), 226 + (i % 8), 126], 0.6));
    now += 23 * 60 * 60_000;
  }
  assert.equal(db.listObjects(owner, 'cat', true).length, 0);
  assert.equal(db.counts(owner).tracked, 0);
});

test('a cat that walks by is recorded', async () => {
  const look = Array.from({ length: 512 }, (_, i) => Math.sin(i));
  for (let i = 0; i < 8; i += 1) await scan(found('cat', [100 + i * 40, 250, 60, 40], 0.6, { embedding: look }));
  assert.equal(db.counts(owner).tracked, 1);
});

test('archiving the record turns these alerts off', async () => {
  await scan(body(270));
  await scan(body(200));
  db.setObjectArchived(db.getFacelessObject(owner).id, owner, true);
  now += 20 * 60_000;
  await scan(body(270));
  await scan(body(200));
  assert.equal(alerts().length, 1);
});
