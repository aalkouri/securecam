import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, beforeEach, test } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'securecam-naming-'));
process.env.SECURECAM_DATA = dir;
const db = await import('../server/database.js');
const { DetectionLoop } = await import('../server/detection.js');
const raw = new DatabaseSync(path.join(dir, 'securecam.db'));
const camera = { id: 'yard', name: 'Yard' };
let now = Date.now();
const face = [1, 0, 0];
const other = [0, 1, 0];

beforeEach(() => {
  db.deleteOwnerData(1);
  db.deleteOwnerData(2);
});
after(() => {
  raw.close();
  db.closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

function record(embedding, { owner = 1, kind = 'person', n = 3, confidence = 0.9,
  fingerprint = null, candidate = null } = {}) {
  const o = db.createObject(owner, kind, embedding, fingerprint, candidate);
  for (let i = 0; i < n; i++) {
    db.recordSighting({ object: o, camera, confidence, bbox: [10, 20, 80, 90],
      snapshot: `${o.id}-${i}.jpg`, seenAt: new Date(++now).toISOString(),
      sightingGapMs: 0, alertCooldownMs: 0, wasPresent: false });
  }
  return db.getObject(o.id, owner);
}

test('Needs review and its badge include only people and pets, keeping vehicles available separately', () => {
  const kinds = ['person', 'cat', 'dog', 'car', 'truck', 'bus', 'motorcycle', 'bicycle'];
  for (const kind of kinds) record(face, { kind });
  record(face, { owner: 2 });
  const review = db.listObjects(1);
  assert.deepEqual(review.map(o => o.kind).sort(), ['cat', 'dog', 'person']);
  assert.equal(db.counts(1).objects, review.length);
  const all = db.listObjects(1, null, true);
  assert.equal(all.length, kinds.length);
  assert.deepEqual(all.filter(o => o.needsReview), review);
  const [car] = db.listObjects(1, 'car');
  assert.equal(db.getObject(car.id).needsReview, false);
  assert.equal(db.counts(1).alerts, kinds.length);
});

test('saving a name checks the whole review list, including exactly 60%, without chaining', () => {
  const source = record(face);
  const exact = record([3, 4, 0]);
  const strong = record([0.9, 0, 0.1]);
  const below = record([0.5999, 0.8001, 0]);
  for (let i = 0; i < 26; i++) record(other);
  const saved = db.renameObject(source.id, '  Adam  ', 1);
  assert.equal(saved.name, 'Adam');
  assert.deepEqual(new Set(saved.mergedIds), new Set([exact.id, strong.id]));
  assert.equal(saved.sightings, 9);
  assert.equal(db.counts(1).objects, 27);
  assert.equal(db.listObjects(1).length, 27);
  assert.equal(db.getObject(below.id).named, false);
  assert.equal(db.getObject(exact.id), null);
  assert.equal(db.getObject(strong.id), null);
  assert.deepEqual(db.renameObject(source.id, 'Adam', 1).mergedIds, []);
  assert(!('embedding' in saved || 'fingerprint' in saved));
});

test('explicit mixed-case names keep the existing ID, spelling, details and history', () => {
  const existing = db.renameObject(record(face).id, 'Adam', 1);
  db.updateObjectDetails(existing.id, { notes: 'Keep this' });
  const source = record(other);
  const similarToSource = record([0, 0.7, 0.7]);
  const similarToExisting = record([0.8, 0, 0.6]);
  db.updateObjectDetails(source.id, { color: 'blue', notes: 'Earlier note' });
  const pending = record([0, 0, 1], { candidate: { objectId: source.id, score: 0.2 } });
  const zone = db.createZone(camera.id, 1, { name: 'Gate', polygon: [{}, {}, {}],
    trigger: 'object', objectId: source.id });
  const alerts = db.listAlerts({ ownerId: 1 }).filter(a => a.objectId !== pending.id);
  for (const a of alerts) db.setAlertClip(a.id, `${a.id}.mp4`);
  const saved = db.renameObject(source.id, '  AdAM ', 1);
  assert.equal(saved.id, existing.id);
  assert.equal(saved.name, 'Adam');
  assert.equal(saved.identifier, existing.identifier);
  assert.equal(saved.notes, 'Keep this');
  assert.equal(saved.color, 'blue');
  assert.equal(saved.lastSeen, similarToExisting.lastSeen);
  assert.deepEqual(new Set(saved.mergedIds), new Set([source.id, similarToSource.id, similarToExisting.id]));
  assert.equal(db.getZone(zone.id).objectId, existing.id);
  assert.equal(db.getObject(pending.id).candidateOf, existing.id);
  assert.equal(db.listSightings({ ownerId: 1, objectId: saved.id }).length, 12);
  assert(db.listObjectEvents({ ownerId: 1, objectId: saved.id }).some(e => e.value.includes('Earlier note')));
  assert.equal(db.consolidateAlerts().alerts, 0);
  for (const a of alerts) {
    const updated = db.getAlert(a.id, 1);
    assert.equal(updated.objectId, saved.id);
    assert.equal(updated.clip, `${a.id}.mp4`);
  }
  assert.equal(db.findMatch(1, 'person', other, null).object.id, saved.id);
  assert.equal(db.findMatch(2, 'person', other, null), null);
  assert.equal(db.renameObject(record(null).id, 'adam', 1).id, existing.id);
  assert.deepEqual(raw.prepare('PRAGMA foreign_key_check').all(), []);
});

test('excluded records, other accounts and differently named identities stay separate', () => {
  const named = db.renameObject(record(face).id, 'Alex', 1);
  const foreign = db.renameObject(record(face, { owner: 2 }).id, 'Adam', 2);
  const foreignReview = record(face, { owner: 2 });
  const hidden = record(face, { n: 2 });
  const ignored = db.setObjectArchived(record(face).id, 1, true);
  const pet = db.renameObject(record(face, { kind: 'dog' }).id, 'Adam', 1);
  const noFace = db.getFacelessObject(1);
  const source = record(face);
  const missing = record(null);
  assert.throws(() => db.renameObject(source.id, 'Adam', 2), /not found/);
  assert.throws(() => db.renameObject(ignored.id, 'Adam', 1), /Bring/);
  assert.throws(() => db.renameObject(noFace.id, 'Adam', 1), /face/);
  assert.throws(() => db.renameObject(source.id, '  ', 1), /required/);
  const saved = db.renameObject(source.id, 'Adam', 1);
  assert.deepEqual(saved.mergedIds, []);
  for (const { mergedIds, ...row } of [named, foreign, foreignReview, hidden, ignored, pet, noFace, missing]) {
    assert.deepEqual(db.getObject(row.id), row);
  }
});

test('vehicles and pets use the same cutoff within their own kind and keep active parking', () => {
  const loop = new DetectionLoop();
  for (const kind of ['car', 'truck', 'cat', 'dog']) {
    const source = record(face, { kind });
    const twin = record([3, 4, 0], { kind });
    const below = record(other, { kind });
    if (kind === 'car') {
      const blur = record(face, { kind, confidence: 0.4 });
      loop.parked.beginScan(camera.id, now);
      loop.present.set(camera.id, { at: now, ids: new Set([twin.id]) });
      assert.equal(db.listObjects(1, kind).some(o => o.id === blur.id), false);
    }
    const saved = db.renameObject(source.id, 'Scout', 1);
    assert.deepEqual(saved.mergedIds, [twin.id]);
    assert.equal(saved.id, source.id);
    assert.equal(db.listObjects(1, kind)[0].id, below.id);
    if (kind === 'car') {
      loop.remapMerged(saved.id, saved.mergedIds);
      assert.deepEqual([...loop.present.get(camera.id).ids], [source.id]);
      assert(!loop.parked.standing(camera.id, now).includes(twin.id));
    }
  }
});

test('a failed merge rolls back the name and every related row', () => {
  const a = record(face);
  const b = record(face);
  raw.exec("CREATE TRIGGER stop_merge BEFORE DELETE ON objects BEGIN SELECT RAISE(ABORT,'test rollback'); END;");
  try {
    assert.throws(() => db.renameObject(a.id, 'Adam', 1), /test rollback/);
    assert.deepEqual(db.getObject(a.id), a);
    assert.deepEqual(db.getObject(b.id), b);
    assert.equal(db.listSightings({ ownerId: 1, objectId: b.id }).length, 3);
    assert.equal(raw.prepare('SELECT COUNT(*) n FROM object_examples').get().n, 0);
  } finally {
    raw.exec('DROP TRIGGER stop_merge');
  }
});

test('repeated saves use confirmed examples and never expand through automatic matches', () => {
  const adam = db.renameObject(record(face).id, 'Adam', 1);
  const manual = record(other);
  const auto = record([0, 3, 4]);
  assert.equal(db.renameObject(manual.id, 'adam', 1).id, adam.id);
  assert.equal(db.getObject(auto.id), null);
  const nearManual = record([0, 4, -3]);
  const nearAutoOnly = record([0, 0, 1]);
  const saved = db.renameObject(adam.id, 'Adam', 1);
  assert.deepEqual(saved.mergedIds, [nearManual.id]);
  assert.equal(db.getObject(nearAutoOnly.id).named, false);
  const original = db.renameObject(record(null).id, 'Original', 1);
  const joined = db.renameObject(adam.id, 'ORIGINAL', 1);
  assert.equal(joined.id, original.id);
  assert.equal(db.findMatch(1, 'person', other, null).object.id, original.id);
  assert.equal(db.getObject(nearAutoOnly.id).named, false);
  assert.deepEqual(raw.prepare('PRAGMA foreign_key_check').all(), []);
});
