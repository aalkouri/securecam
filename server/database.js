// SQLite storage for detected objects, sightings and alerts.
// Uses the built-in node:sqlite driver — no native module to install.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './store.js';
import { conflictingPaint, describeView } from './parking-view.js';
import {
  PARKED_HITS, REMEMBER_MS, isVehicle, parkedFromHistory, passingWindow, unchangedBox,
} from './parked.js';

export const SNAPSHOT_DIR = path.join(DATA_DIR, 'snapshots');
// Nothing is shown in the UI (and no alert is raised) until an object has been
// seen more than twice. Records are still kept from the first sighting so
// re-identification can build up a history.
export const MIN_SIGHTINGS = 3;
// Require the same direct face similarity for live matches and naming.
export const FACE_THRESHOLD = 0.60;
const REVIEW_MIN_SCORE = 0.05;
const REID_THRESHOLD = 0.80;
// Applied only to records awaiting review when the owner saves a name.
const NAME_MATCH_THRESHOLD = 0.60;
const db = new DatabaseSync(path.join(DATA_DIR, 'securecam.db'));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS objects (
    id            TEXT PRIMARY KEY,
    identifier    TEXT NOT NULL UNIQUE,
    kind          TEXT NOT NULL,
    name          TEXT NOT NULL,
    created_at    TEXT NOT NULL,
    last_seen_at  TEXT,
    sightings     INTEGER NOT NULL DEFAULT 0,
    embedding     TEXT,
    fingerprint   TEXT
  );

  -- Retain the other views for live recognition after their records merge.
  -- These are private, like objects.embedding, and follow the surviving row.
  CREATE TABLE IF NOT EXISTS object_examples (
    source_id TEXT PRIMARY KEY,
    object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    identifier TEXT NOT NULL UNIQUE,
    confirmed INTEGER NOT NULL,
    embedding TEXT,
    fingerprint TEXT
  );
  CREATE INDEX IF NOT EXISTS examples_object ON object_examples(object_id);

  CREATE TABLE IF NOT EXISTS sightings (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    object_id    TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    camera_id    TEXT NOT NULL,
    camera_name  TEXT NOT NULL,
    seen_at      TEXT NOT NULL,
    confidence   REAL NOT NULL,
    bbox         TEXT NOT NULL,
    snapshot     TEXT NOT NULL,
    fingerprint  TEXT
  );

  -- A correction belongs to the identity that rejected the sighting. The
  -- sighting itself moves to a new person and retains its recognition data.
  CREATE TABLE IF NOT EXISTS face_exclusions (
    object_id TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    sighting_id INTEGER NOT NULL REFERENCES sightings(id) ON DELETE CASCADE,
    PRIMARY KEY(object_id, sighting_id)
  );

  CREATE TABLE IF NOT EXISTS alerts (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    object_id    TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    sighting_id  INTEGER NOT NULL REFERENCES sightings(id) ON DELETE CASCADE,
    camera_id    TEXT NOT NULL,
    camera_name  TEXT NOT NULL,
    message      TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    ack          INTEGER NOT NULL DEFAULT 0
  );

  -- Every edit to an object's tracked details is kept here so color, make,
  -- model, plate, action and archive state have a history, not just a current
  -- value. Sightings stay in their own table with confidence and location.
  CREATE TABLE IF NOT EXISTS object_events (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    object_id    TEXT NOT NULL REFERENCES objects(id) ON DELETE CASCADE,
    kind         TEXT NOT NULL,
    value        TEXT,
    seen_at      TEXT NOT NULL,
    camera_id    TEXT,
    camera_name  TEXT
  );

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- Camera placement hierarchy. Rooms can only belong to one building, and a
  -- camera placement can only reference a room of its own building.
  -- A building belongs to one account; names only have to be unique within it.
  CREATE TABLE IF NOT EXISTS buildings (
    id         TEXT PRIMARY KEY,
    owner_id   INTEGER NOT NULL DEFAULT 1,
    name       TEXT NOT NULL COLLATE NOCASE,
    created_at TEXT NOT NULL,
    UNIQUE (owner_id, name)
  );

  CREATE TABLE IF NOT EXISTS rooms (
    id          TEXT PRIMARY KEY,
    building_id TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    UNIQUE (building_id, name COLLATE NOCASE),
    UNIQUE (building_id, id)
  );

  CREATE TABLE IF NOT EXISTS camera_placements (
    camera_id   TEXT PRIMARY KEY,
    building_id TEXT NOT NULL REFERENCES buildings(id) ON DELETE RESTRICT,
    room_id     TEXT,
    outside     INTEGER NOT NULL DEFAULT 0,
    camera_x    REAL NOT NULL DEFAULT 50,
    camera_y    REAL NOT NULL DEFAULT 50,
    rotation    INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL,
    FOREIGN KEY (building_id, room_id) REFERENCES rooms(building_id, id) ON DELETE RESTRICT
  );

  -- One ZIP per local day. Clip metadata is copied here so an archive remains
  -- browsable after its alert row has passed the seven-day retention window.
  CREATE TABLE IF NOT EXISTS alert_archives (
    date       TEXT PRIMARY KEY,
    zip_name   TEXT NOT NULL,
    clip_count INTEGER NOT NULL DEFAULT 0,
    byte_size  INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS alert_archive_clips (
    archive_date TEXT NOT NULL REFERENCES alert_archives(date) ON DELETE CASCADE,
    alert_id     INTEGER NOT NULL,
    clip_name    TEXT NOT NULL,
    object_name  TEXT,
    identifier   TEXT,
    kind         TEXT,
    camera_name  TEXT,
    message      TEXT,
    seen_at      TEXT,
    snapshot     TEXT,
    PRIMARY KEY (archive_date, clip_name)
  );

  CREATE INDEX IF NOT EXISTS sightings_seen_at ON sightings(seen_at DESC);
  CREATE INDEX IF NOT EXISTS sightings_object ON sightings(object_id, seen_at DESC);
  CREATE INDEX IF NOT EXISTS alerts_created_at ON alerts(created_at DESC);
  CREATE INDEX IF NOT EXISTS object_events_object ON object_events(object_id, seen_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS objects_kind ON objects(kind);
  CREATE INDEX IF NOT EXISTS rooms_building ON rooms(building_id);
  CREATE INDEX IF NOT EXISTS camera_placements_room ON camera_placements(building_id, room_id);
  CREATE INDEX IF NOT EXISTS archive_clips_name ON alert_archive_clips(clip_name);
  CREATE INDEX IF NOT EXISTS archive_clips_alert ON alert_archive_clips(alert_id);

  CREATE TABLE IF NOT EXISTS zones (
    id         TEXT PRIMARY KEY,
    camera_id  TEXT NOT NULL,
    owner_id   INTEGER NOT NULL,
    name       TEXT NOT NULL,
    color      TEXT NOT NULL,
    polygon    TEXT NOT NULL,
    trigger    TEXT NOT NULL DEFAULT 'any',
    object_id  TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS zones_camera ON zones(camera_id);
`);

// Older databases predate these columns. Add them in place so existing IDs,
// sightings and alerts are preserved.
function ensureColumn(table, name, definition) {
  const names = db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
  if (!names.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
}
ensureColumn('objects', 'named', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('objects', 'candidate_of', 'TEXT');
ensureColumn('objects', 'candidate_score', 'REAL');
ensureColumn('alerts', 'clip', 'TEXT');
// Preserve earlier alerts and their clips until normal retention expires.
ensureColumn('alerts', 'merged_from', 'TEXT');
ensureColumn('alerts', 'repeats', 'INTEGER NOT NULL DEFAULT 1');
ensureColumn('alerts', 'last_seen_at', 'TEXT');
ensureColumn('alerts', 'zone_name', 'TEXT');
ensureColumn('alerts', 'zone_color', 'TEXT');
// Which account an object belongs to. Sightings and alerts belong to their
// object's owner. Everything from before accounts belongs to the admin (id 1).
ensureColumn('objects', 'owner_id', 'INTEGER NOT NULL DEFAULT 1');
// Archived objects keep their sightings, alerts and details but disappear from
// the Detections page until restored. Tracked description fields are editable
// there and stored for every object, not only vehicles.
ensureColumn('objects', 'archived', 'INTEGER NOT NULL DEFAULT 0');
// Marks the one record per account that collects everybody whose face could not
// be seen. Nobody in particular, so it has no look to match and no name to give.
ensureColumn('objects', 'faceless', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('objects', 'color', 'TEXT');
ensureColumn('objects', 'vehicle_type', 'TEXT');
// Last camera, box and parking decision, even when a repeat photo is suppressed.
ensureColumn('objects', 'vehicle_place', 'TEXT');
// 1 for a verified return, 0 for the same stay, NULL for older or uncertain visits.
ensureColumn('sightings', 'visit_start', 'INTEGER');
ensureColumn('sightings', 'face_embedding', 'TEXT');
ensureColumn('objects', 'corrected', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('objects', 'make', 'TEXT');
ensureColumn('objects', 'model', 'TEXT');
ensureColumn('objects', 'license_plate', 'TEXT');
ensureColumn('objects', 'action', 'TEXT');
ensureColumn('objects', 'notes', 'TEXT');
ensureColumn('objects', 'details_updated_at', 'TEXT');
// Floor-plan coordinates for each room. Values are percentages of the
// building outline so the plan scales with the browser window.
ensureColumn('rooms', 'x', 'REAL');
ensureColumn('rooms', 'y', 'REAL');
ensureColumn('rooms', 'w', 'REAL');
ensureColumn('rooms', 'h', 'REAL');
ensureColumn('buildings', 'plan_right', 'REAL NOT NULL DEFAULT 3');
ensureColumn('buildings', 'plan_bottom', 'REAL NOT NULL DEFAULT 3');
// Buildings can be moved as well as resized. Keep the old right/bottom insets
// for compatibility, but store the outline as x/y/w/h like rooms.
const addedBuildingPosition = !db.prepare('PRAGMA table_info(buildings)').all()
  .some((column) => column.name === 'plan_x');
ensureColumn('buildings', 'plan_x', 'REAL NOT NULL DEFAULT 12');
ensureColumn('buildings', 'plan_y', 'REAL NOT NULL DEFAULT 14');
ensureColumn('buildings', 'plan_w', 'REAL NOT NULL DEFAULT 76');
ensureColumn('buildings', 'plan_h', 'REAL NOT NULL DEFAULT 72');
// What the area around the building is in the 3D layout: lawn or a parking lot.
ensureColumn('buildings', 'ground', "TEXT NOT NULL DEFAULT 'grass'");
if (addedBuildingPosition) {
  // Leave a margin around older outlines so they can actually be dragged.
  db.exec(`UPDATE buildings SET
    plan_w = MIN(80, MAX(25, 100 - plan_x - plan_right)),
    plan_h = MIN(75, MAX(25, 100 - plan_y - plan_bottom))`);
}

// Camera markers are new. Older installs had a required room and no marker
// position, so rebuild that table once while keeping every camera id.
let markersNeedLayout = false;
{
  const columns = db.prepare('PRAGMA table_info(camera_placements)').all();
  const names = new Set(columns.map((column) => column.name));
  const roomColumn = columns.find((column) => column.name === 'room_id');
  const needsRebuild = roomColumn?.notnull === 1
    || !['outside', 'camera_x', 'camera_y', 'rotation'].every((name) => names.has(name));
  if (needsRebuild) {
    markersNeedLayout = true;
    db.exec(`
      PRAGMA foreign_keys = OFF;
      BEGIN;
      CREATE TABLE camera_placements_new (
        camera_id   TEXT PRIMARY KEY,
        building_id TEXT NOT NULL REFERENCES buildings(id) ON DELETE RESTRICT,
        room_id     TEXT,
        outside     INTEGER NOT NULL DEFAULT 0,
        camera_x    REAL NOT NULL DEFAULT 50,
        camera_y    REAL NOT NULL DEFAULT 50,
        rotation    INTEGER NOT NULL DEFAULT 0,
        created_at  TEXT NOT NULL,
        FOREIGN KEY (building_id, room_id) REFERENCES rooms(building_id, id) ON DELETE RESTRICT
      );
      INSERT INTO camera_placements_new
        (camera_id, building_id, room_id, outside, camera_x, camera_y, rotation, created_at)
        SELECT camera_id, building_id, room_id, 0, 50, 50, 0, created_at FROM camera_placements;
      DROP TABLE camera_placements;
      ALTER TABLE camera_placements_new RENAME TO camera_placements;
      COMMIT;
      PRAGMA foreign_keys = ON;
    `);
  }
  // Spread existing markers so cameras in the same room do not stack up.
  if (markersNeedLayout) {
    const rows = db.prepare(`SELECT camera_id, building_id, room_id, outside, camera_x, camera_y
      FROM camera_placements ORDER BY created_at, camera_id`).all();
    const used = new Map();
    const update = db.prepare('UPDATE camera_placements SET camera_x = ?, camera_y = ? WHERE camera_id = ?');
    for (const row of rows) {
      const key = row.outside ? `outside:${row.building_id}` : `room:${row.room_id || row.building_id}`;
      const index = used.get(key) || 0;
      used.set(key, index + 1);
      const x = row.outside ? 7 + (index % 2) * 7 : 25 + (index % 3) * 25;
      const y = row.outside ? 38 + Math.floor(index / 2) * 18 : 32 + Math.floor(index / 3) * 20;
      update.run(Math.min(90, x), Math.min(84, y), row.camera_id);
    }
  }
}

// Buildings were first created with names unique across the whole server.
// SQLite cannot drop that constraint in place, so rebuild the table once:
// existing buildings go to the admin (id 1) and keep their ids, so rooms and
// camera placements still point at them.
if (!db.prepare('PRAGMA table_info(buildings)').all().some((col) => col.name === 'owner_id')) {
  db.exec(`
    PRAGMA foreign_keys = OFF;
    BEGIN;
    CREATE TABLE buildings_new (
      id         TEXT PRIMARY KEY,
      owner_id   INTEGER NOT NULL DEFAULT 1,
      name       TEXT NOT NULL COLLATE NOCASE,
      created_at TEXT NOT NULL,
      UNIQUE (owner_id, name)
    );
    INSERT INTO buildings_new (id, owner_id, name, created_at)
      SELECT id, 1, name, created_at FROM buildings;
    DROP TABLE buildings;
    ALTER TABLE buildings_new RENAME TO buildings;
    COMMIT;
    PRAGMA foreign_keys = ON;
  `);
}
db.exec('UPDATE alerts SET last_seen_at = created_at WHERE last_seen_at IS NULL');

// Rooms never get too small to hold their cameras. The browser enforces its own
// minimum as well (public/plan-rules.js); these are the database's hard limits.
// A room may sit against any wall: the 3D layout shows the building's name
// above the wall, so no strip is kept free for it any more (minY was 10).
const ROOM_LIMITS = { minY: 0, minW: 14, minH: 18 };
// The building outline can move and resize inside the grass board. These are
// hard server limits; the browser applies stricter pixel limits based on the
// actual board and its controls.
const BUILDING_LIMITS = {
  minX: 2, minY: 8, minW: 25, maxW: 85, minH: 25, maxH: 80, edge: 2,
};

// Default floor-plan slots. Rooms are percentages of the building square, so
// a plan looks the same on a laptop and a phone. A few rooms sit in a loose
// grid; larger buildings get more columns and shorter rooms.
function roomLayouts(count) {
  if (count <= 0) return [];
  const cols = Math.min(4, Math.ceil(Math.sqrt(count)));
  const rows = Math.ceil(count / cols);
  const gap = 4;
  const w = (92 - (cols - 1) * gap) / cols;
  const rawH = (78 - (rows - 1) * gap) / rows;
  const h = Math.min(30, Math.max(ROOM_LIMITS.minH, rawH));
  const totalH = rows * h + (rows - 1) * gap;
  const top = Math.max(ROOM_LIMITS.minY, 12 + (78 - totalH) / 2);
  const round = (n) => Number(n.toFixed(2));
  return Array.from({ length: count }, (_, i) => ({
    x: round(4 + (i % cols) * (w + gap)),
    y: round(top + Math.floor(i / cols) * (h + gap)),
    w: round(w),
    h: round(h),
  }));
}

// Older rooms have no coordinates yet. Give each building's rooms a neat
// starting layout without touching rooms the user has already arranged.
db.exec('BEGIN IMMEDIATE');
try {
  const update = db.prepare('UPDATE rooms SET x = ?, y = ?, w = ?, h = ? WHERE id = ?');
  for (const building of db.prepare('SELECT id FROM buildings').all()) {
    const rooms = db.prepare(`SELECT id, x, y, w, h FROM rooms WHERE building_id = ?
      ORDER BY created_at, name COLLATE NOCASE`).all(building.id);
    const layouts = roomLayouts(rooms.length);
    rooms.forEach((room, index) => {
      if (room.x === null || room.y === null || room.w === null || room.h === null) {
        const slot = layouts[index] || { x: 6, y: 20, w: 28, h: 24 };
        update.run(slot.x, slot.y, slot.w, slot.h, room.id);
      }
    });
  }
  db.exec('COMMIT');
} catch (err) {
  db.exec('ROLLBACK');
  throw err;
}

const clamp = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

function normalizeRoomLayout(layout = {}) {
  const x = clamp(layout.x, 0, 100 - ROOM_LIMITS.minW, Number(layout.x) || 6);
  const y = clamp(layout.y, ROOM_LIMITS.minY, 100 - ROOM_LIMITS.minH, Number(layout.y) || 12);
  const w = clamp(layout.w, ROOM_LIMITS.minW, 100 - x, Number(layout.w) || 28);
  const h = clamp(layout.h, ROOM_LIMITS.minH, 100 - y, Number(layout.h) || 24);
  return { x, y, w, h };
}

// Bring older layouts into the minimum-size rules too.
db.exec('BEGIN IMMEDIATE');
try {
  const update = db.prepare('UPDATE rooms SET x = ?, y = ?, w = ?, h = ? WHERE id = ?');
  const rows = db.prepare(`SELECT id, x, y, w, h FROM rooms
    WHERE x IS NOT NULL AND y IS NOT NULL AND w IS NOT NULL AND h IS NOT NULL`).all();
  for (const room of rows) {
    const next = normalizeRoomLayout(room);
    if (next.x !== room.x || next.y !== room.y || next.w !== room.w || next.h !== room.h) {
      update.run(next.x, next.y, next.w, next.h, room.id);
    }
  }
  db.exec('COMMIT');
} catch (err) {
  db.exec('ROLLBACK');
  throw err;
}

const PREFIX = { car: 'CAR', truck: 'TRK', bus: 'BUS', person: 'PER', bicycle: 'BIK', motorcycle: 'MOT', cat: 'CAT', dog: 'DOG' };
const LABEL = { car: 'Car', truck: 'Truck', bus: 'Bus', person: 'Person', bicycle: 'Bicycle', motorcycle: 'Motorcycle', cat: 'Cat', dog: 'Dog' };

// Anything not using the automatic "Person 1" style name was named by the user,
// so hide it from the naming list on upgrade too.
for (const row of db.prepare('SELECT id, kind, identifier, name FROM objects WHERE named = 0').all()) {
  const n = Number(String(row.identifier).split('-')[1]);
  if (row.name !== `${LABEL[row.kind] || row.kind} ${n}`) {
    db.prepare('UPDATE objects SET named = 1 WHERE id = ?').run(row.id);
  }
}

const json = (value, fallback) => {
  try { return JSON.parse(value); } catch { return fallback; }
};

export function getSetting(key, fallback) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? json(row.value, fallback) : fallback;
}

export function setSetting(key, value) {
  db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value));
}

// ----- building / room placement -----

const SAFE_PLACEMENT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9 -]*$/;

function placementName(value, label, required = true) {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (!name) {
    if (required) throw new Error(`${label} name is required`);
    return '';
  }
  if (name.length > 100) throw new Error(`${label} name must be 100 characters or fewer`);
  if (!SAFE_PLACEMENT_NAME.test(name)) {
    throw new Error(`${label} name may only use letters, numbers, spaces and hyphens`);
  }
  return name;
}

function ownsBuilding(buildingId, ownerId) {
  return Boolean(db.prepare('SELECT 1 FROM buildings WHERE id = ? AND owner_id = ?').get(buildingId, ownerId));
}

export function listBuildings(ownerId) {
  const buildings = db.prepare(`SELECT id, name, created_at AS createdAt,
    plan_x AS planX, plan_y AS planY, plan_w AS planW, plan_h AS planH,
    plan_right AS planRight, plan_bottom AS planBottom, ground
    FROM buildings WHERE owner_id = ? ORDER BY name COLLATE NOCASE`).all(ownerId);
  const rooms = db.prepare(`SELECT id, building_id AS buildingId, name, created_at AS createdAt,
    x, y, w, h FROM rooms WHERE building_id IN (SELECT id FROM buildings WHERE owner_id = ?)
    ORDER BY name COLLATE NOCASE`).all(ownerId);
  return buildings.map((building) => ({
    id: building.id,
    name: building.name,
    createdAt: building.createdAt,
    planX: building.planX,
    planY: building.planY,
    planW: building.planW,
    planH: building.planH,
    planRight: building.planRight,
    planBottom: building.planBottom,
    ground: building.ground === 'parking' ? 'parking' : 'grass',
    rooms: rooms.filter((room) => room.buildingId === building.id)
      .map(({ buildingId, ...room }) => room),
  }));
}

export function createBuilding(value, ownerId) {
  const name = placementName(value, 'Building');
  if (db.prepare('SELECT 1 FROM buildings WHERE owner_id = ? AND name COLLATE NOCASE = ?').get(ownerId, name)) {
    throw new Error('A building with that name already exists');
  }
  const building = { id: crypto.randomUUID(), name, ...normalizeBuildingLayout({}), ground: 'grass' };
  db.prepare('INSERT INTO buildings (id, owner_id, name, created_at) VALUES (?, ?, ?, ?)')
    .run(building.id, ownerId, building.name, new Date().toISOString());
  return { ...building, rooms: [] };
}

// Where a new room goes: the first spot, scanning left to right and top to
// bottom, where it touches no room that is already there. Smaller sizes are
// tried when the building is getting full. (The old rule placed room N in the
// N-th cell of an ideal grid, which landed on top of rooms created earlier.)
function freeRoomSlot(existing) {
  const gap = 2;
  const clear = (slot) => existing.every((room) => slot.x + slot.w + gap <= room.x
    || room.x + room.w + gap <= slot.x
    || slot.y + slot.h + gap <= room.y
    || room.y + room.h + gap <= slot.y);
  const top = 6;
  for (const [w, h] of [[44, 30], [28, 24], [20, 20], [ROOM_LIMITS.minW, ROOM_LIMITS.minH]]) {
    for (let y = top; y + h <= 96; y += 2) {
      for (let x = 4; x + w <= 96; x += 2) {
        const slot = { x, y, w, h };
        if (clear(slot)) return slot;
      }
    }
  }
  // Completely full: the owner will have to make space by hand.
  return { x: 6, y: 20, w: 28, h: 24 };
}

export function createRoom(buildingId, value, ownerId) {
  if (!ownsBuilding(buildingId, ownerId)) throw new Error('Building not found');
  const name = placementName(value, 'Room');
  if (db.prepare(`SELECT 1 FROM rooms WHERE building_id = ? AND name COLLATE NOCASE = ?`)
    .get(buildingId, name)) {
    throw new Error('A room with that name already exists in this building');
  }
  const existing = db.prepare(`SELECT x, y, w, h FROM rooms WHERE building_id = ?
    AND x IS NOT NULL AND y IS NOT NULL AND w IS NOT NULL AND h IS NOT NULL`).all(buildingId);
  const slot = freeRoomSlot(existing);
  const room = { id: crypto.randomUUID(), buildingId, name, ...slot };
  db.prepare(`INSERT INTO rooms (id, building_id, name, created_at, x, y, w, h)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(room.id, room.buildingId, room.name, new Date().toISOString(), room.x, room.y, room.w, room.h);
  return room;
}

// Save a room's position or size on the floor plan. Coordinates stay inside
// the building outline, and ownership is checked through the parent building.
export function updateRoomLayout(roomId, ownerId, layout = {}) {
  const current = db.prepare(`SELECT x, y, w, h FROM rooms WHERE id = ?
    AND building_id IN (SELECT id FROM buildings WHERE owner_id = ?)`).get(roomId, ownerId);
  if (!current) return null;
  const { x, y, w, h } = normalizeRoomLayout({
    x: layout.x ?? current.x,
    y: layout.y ?? current.y,
    w: layout.w ?? current.w,
    h: layout.h ?? current.h,
  });
  const result = db.prepare(`UPDATE rooms SET x = ?, y = ?, w = ?, h = ? WHERE id = ?`)
    .run(x, y, w, h, roomId);
  return result.changes ? { x, y, w, h } : null;
}

function normalizeBuildingLayout(layout = {}) {
  const edge = BUILDING_LIMITS.edge;
  const x = clamp(layout.planX ?? layout.x, BUILDING_LIMITS.minX, 100 - BUILDING_LIMITS.minW - edge, 12);
  const y = clamp(layout.planY ?? layout.y, BUILDING_LIMITS.minY, 100 - BUILDING_LIMITS.minH - edge, 14);
  const w = clamp(layout.planW ?? layout.w, BUILDING_LIMITS.minW,
    Math.min(BUILDING_LIMITS.maxW, 100 - x - edge), 76);
  const h = clamp(layout.planH ?? layout.h, BUILDING_LIMITS.minH,
    Math.min(BUILDING_LIMITS.maxH, 100 - y - edge), 72);
  return {
    planX: x, planY: y, planW: w, planH: h,
    planRight: Number((100 - x - w).toFixed(2)),
    planBottom: Number((100 - y - h).toFixed(2)),
  };
}

// The black outline can move and resize; the grass board stays where it is.
// Ownership is checked before anything is written.
export function updateBuildingLayout(buildingId, ownerId, layout = {}) {
  if (!ownsBuilding(buildingId, ownerId)) return null;
  const next = normalizeBuildingLayout(layout);
  const result = db.prepare(`UPDATE buildings SET
    plan_x = ?, plan_y = ?, plan_w = ?, plan_h = ?, plan_right = ?, plan_bottom = ?
    WHERE id = ?`).run(next.planX, next.planY, next.planW, next.planH,
    next.planRight, next.planBottom, buildingId);
  return result.changes ? next : null;
}

// Grass or a parking lot around the building. Anything else is refused.
export function setBuildingGround(buildingId, ownerId, ground) {
  if (ground !== 'grass' && ground !== 'parking') throw new Error('Choose grass or parking');
  if (!ownsBuilding(buildingId, ownerId)) return null;
  db.prepare('UPDATE buildings SET ground = ? WHERE id = ?').run(ground, buildingId);
  return { id: buildingId, ground };
}

export function renameBuilding(buildingId, ownerId, value) {
  if (!ownsBuilding(buildingId, ownerId)) return null;
  const name = placementName(value, 'Building');
  if (db.prepare(`SELECT 1 FROM buildings WHERE owner_id = ? AND name COLLATE NOCASE = ? AND id <> ?`)
    .get(ownerId, name, buildingId)) {
    throw new Error('A building with that name already exists');
  }
  db.prepare('UPDATE buildings SET name = ? WHERE id = ?').run(name, buildingId);
  return { id: buildingId, name };
}

function ownedRoom(roomId, ownerId) {
  return db.prepare(`SELECT r.id, r.building_id AS buildingId FROM rooms r
    WHERE r.id = ? AND r.building_id IN (SELECT id FROM buildings WHERE owner_id = ?)`)
    .get(roomId, ownerId) || null;
}

export function renameRoom(roomId, ownerId, value) {
  const room = ownedRoom(roomId, ownerId);
  if (!room) return null;
  const name = placementName(value, 'Room');
  if (db.prepare(`SELECT 1 FROM rooms WHERE building_id = ? AND name COLLATE NOCASE = ? AND id <> ?`)
    .get(room.buildingId, name, roomId)) {
    throw new Error('A room with that name already exists in this building');
  }
  db.prepare('UPDATE rooms SET name = ? WHERE id = ?').run(name, roomId);
  return { id: roomId, buildingId: room.buildingId, name };
}

export function deleteRoom(roomId, ownerId) {
  const room = ownedRoom(roomId, ownerId);
  if (!room) return null;
  const cameras = db.prepare('SELECT COUNT(*) AS total FROM camera_placements WHERE room_id = ?')
    .get(roomId).total;
  if (cameras) {
    throw new Error(`Delete the ${cameras} camera${cameras === 1 ? '' : 's'} in this room first`);
  }
  db.prepare('DELETE FROM rooms WHERE id = ?').run(roomId);
  return { id: roomId };
}

// Resolve the camera form's placement. Inline "new building" and "new room"
// names are created here; otherwise an existing room must match its building.
// Cameras placed with the outdoor button have no room at all.
export function resolveCameraPlacement(body = {}, existing = null, ownerId) {
  const newBuilding = placementName(body.newBuilding, 'Building', false);
  const newRoom = placementName(body.newRoom, 'Room', false);
  const outside = body.outside === true || body.outside === 'true';
  let buildingId = typeof body.buildingId === 'string' ? body.buildingId.trim() : '';
  let roomId = typeof body.roomId === 'string' ? body.roomId.trim() : '';

  if (newBuilding) {
    const building = createBuilding(newBuilding, ownerId);
    buildingId = building.id;
    if (outside) return { buildingId, roomId: null, outside: true };
    if (!newRoom) throw new Error('Enter a room name for the new building');
    const room = createRoom(building.id, newRoom, ownerId);
    return { buildingId, roomId: room.id, outside: false };
  }

  if (!buildingId) {
    if (existing?.buildingId && (existing.outside || existing.roomId)) return existing;
    throw new Error('Building is required');
  }
  if (!ownsBuilding(buildingId, ownerId)) throw new Error('Building not found');

  if (outside) return { buildingId, roomId: null, outside: true };

  if (newRoom) {
    const room = createRoom(buildingId, newRoom, ownerId);
    return { buildingId, roomId: room.id, outside: false };
  }

  if (!roomId) {
    if (existing?.buildingId === buildingId && (existing.outside || existing.roomId)) return existing;
    throw new Error('Room is required');
  }
  if (!db.prepare('SELECT 1 FROM rooms WHERE id = ? AND building_id = ?').get(roomId, buildingId)) {
    throw new Error('Room does not belong to this building');
  }
  return { buildingId, roomId, outside: false };
}

function normalizeMarker(marker = {}, fallback = {}) {
  const x = clamp(marker.x ?? marker.cameraX, 0, 100, fallback.x ?? 50);
  const y = clamp(marker.y ?? marker.cameraY, 0, 100, fallback.y ?? 50);
  let rotation = Number(marker.rotation);
  if (!Number.isFinite(rotation)) rotation = fallback.rotation ?? 0;
  rotation = ((Math.round(rotation / 45) * 45) % 360 + 360) % 360;
  return { x, y, rotation };
}

// Give each new camera a separate starting spot so markers never stack up.
function defaultMarker(placement) {
  if (placement.outside) {
    const building = db.prepare('SELECT plan_x, plan_y, plan_w, plan_h FROM buildings WHERE id = ?')
      .get(placement.buildingId) || {};
    const bx = Number.isFinite(building.plan_x) ? building.plan_x : 12;
    const by = Number.isFinite(building.plan_y) ? building.plan_y : 14;
    const bw = Number.isFinite(building.plan_w) ? building.plan_w : 76;
    const bh = Number.isFinite(building.plan_h) ? building.plan_h : 72;
    const left = bx, right = bx + bw, top = by, bottom = by + bh;
    const padX = 4, padY = 4;
    const topY = Math.max(padY, top - padY * 2);
    const bottomY = Math.min(100 - padY, bottom + padY * 2);
    const leftX = Math.max(padX, left - padX * 2);
    const rightX = Math.min(100 - padX, right + padX * 2);
    const mix = (a, b, f) => a + (b - a) * f;
    const alongX = [0.25, 0.5, 0.75].map((f) => mix(left, right, f));
    const alongY = [0.25, 0.5, 0.75].map((f) => mix(top, bottom, f));
    // Each one looks away from the building (0 is up the plan, 90 to the right).
    const spots = [
      { x: alongX[1], y: topY, rotation: 0 }, { x: alongX[2], y: topY, rotation: 0 },
      { x: rightX, y: alongY[0], rotation: 90 }, { x: rightX, y: alongY[1], rotation: 90 }, { x: rightX, y: alongY[2], rotation: 90 },
      { x: alongX[2], y: bottomY, rotation: 180 }, { x: alongX[1], y: bottomY, rotation: 180 }, { x: alongX[0], y: bottomY, rotation: 180 },
      { x: leftX, y: alongY[2], rotation: 270 }, { x: leftX, y: alongY[1], rotation: 270 }, { x: leftX, y: alongY[0], rotation: 270 },
      { x: alongX[0], y: topY, rotation: 0 },
    ];
    const existing = db.prepare('SELECT camera_x AS x, camera_y AS y FROM camera_placements WHERE building_id = ? AND outside = 1')
      .all(placement.buildingId);
    const isFree = (spot) => existing.every((m) => Math.hypot(m.x - spot.x, m.y - spot.y) > 6);
    let candidates = spots.filter(isFree);
    if (!candidates.length) candidates = spots.slice();
    if (existing.length) {
      let best = candidates[0], bestScore = -1;
      for (const spot of candidates) {
        const nearest = Math.min(...existing.map((m) => Math.hypot(m.x - spot.x, m.y - spot.y)));
        if (nearest > bestScore) { bestScore = nearest; best = spot; }
      }
      return best;
    }
    return candidates[0];
  }
  const siblings = db.prepare('SELECT room_id AS roomId, outside FROM camera_placements WHERE building_id = ?')
    .all(placement.buildingId)
    .filter((r) => !r.outside && ((r.roomId ?? null) === (placement.roomId ?? null))).length;
  // Start against a wall, looking into the room, as a real camera would hang:
  // along the top wall first, then the sides, then the bottom wall. (0 and 100
  // are the walls themselves; the layout keeps the camera just inside them.)
  const walls = [
    { x: 50, y: 0, rotation: 180 }, { x: 25, y: 0, rotation: 180 }, { x: 75, y: 0, rotation: 180 },
    { x: 100, y: 50, rotation: 270 }, { x: 0, y: 50, rotation: 90 },
    { x: 50, y: 100, rotation: 0 }, { x: 25, y: 100, rotation: 0 }, { x: 75, y: 100, rotation: 0 },
  ];
  return walls[siblings % walls.length];
}

export function setCameraPlacement(cameraId, placement) {
  const current = db.prepare(`SELECT room_id AS roomId, outside, camera_x AS x, camera_y AS y,
    rotation FROM camera_placements WHERE camera_id = ?`).get(cameraId);
  const outside = placement.outside ? 1 : 0;
  const roomId = outside ? null : placement.roomId;
  const marker = normalizeMarker(placement, current || defaultMarker({ ...placement, outside }));
  db.prepare(`INSERT INTO camera_placements
      (camera_id, building_id, room_id, outside, camera_x, camera_y, rotation, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(camera_id) DO UPDATE SET building_id = excluded.building_id,
      room_id = excluded.room_id, outside = excluded.outside, camera_x = excluded.camera_x,
      camera_y = excluded.camera_y, rotation = excluded.rotation`)
    .run(cameraId, placement.buildingId, roomId, outside, marker.x, marker.y, marker.rotation,
      new Date().toISOString());
  return marker;
}

export function updateCameraMarker(cameraId, ownerId, marker = {}) {
  const current = db.prepare(`SELECT p.camera_x AS x, p.camera_y AS y, p.rotation
    FROM camera_placements p
    JOIN buildings b ON b.id = p.building_id
    WHERE p.camera_id = ? AND b.owner_id = ?`).get(cameraId, ownerId);
  if (!current) return null;
  const next = normalizeMarker(marker, current);
  db.prepare('UPDATE camera_placements SET camera_x = ?, camera_y = ?, rotation = ? WHERE camera_id = ?')
    .run(next.x, next.y, next.rotation, cameraId);
  return next;
}

export function deleteCameraPlacement(cameraId) {
  db.prepare('DELETE FROM camera_placements WHERE camera_id = ?').run(cameraId);
}

export function getCameraPlacements() {
  const rows = db.prepare(`SELECT p.camera_id AS cameraId, p.building_id AS buildingId,
      p.room_id AS roomId, p.outside, p.camera_x AS cameraX, p.camera_y AS cameraY,
      p.rotation, b.name AS buildingName,
      CASE WHEN p.outside = 1 THEN NULL ELSE r.name END AS roomName
    FROM camera_placements p
    JOIN buildings b ON b.id = p.building_id
    LEFT JOIN rooms r ON r.id = p.room_id AND r.building_id = p.building_id`).all();
  return new Map(rows.map((row) => [row.cameraId, {
    ...row,
    outside: Boolean(row.outside),
  }]));
}

// Old installs had no placement data. Give their cameras one fabricated
// building/room so every camera satisfies the new required hierarchy.
// Takes the saved cameras ({ id, ownerId }); each camera is placed in a
// building of its own account, never in someone else's.
export function ensureCameraPlacements(cameras = []) {
  const placed = new Set(db.prepare('SELECT camera_id FROM camera_placements').all().map((row) => row.camera_id));
  const missing = cameras.filter((cam) => typeof cam?.id === 'string' && cam.id && !placed.has(cam.id));
  const result = { fabricated: false, added: 0, building: null };
  if (!missing.length) return result;

  for (const ownerId of new Set(missing.map((cam) => cam.ownerId ?? 1))) {
    let building = listBuildings(ownerId)[0];
    if (!building) {
      building = createBuilding('Main Building', ownerId);
      result.fabricated = true;
    }
    let rooms = db.prepare('SELECT id FROM rooms WHERE building_id = ? ORDER BY created_at, name COLLATE NOCASE')
      .all(building.id);
    if (!rooms.length) rooms = [{ id: createRoom(building.id, 'Default Room', ownerId).id }];
    for (const cam of missing.filter((c) => (c.ownerId ?? 1) === ownerId)) {
      setCameraPlacement(cam.id, { buildingId: building.id, roomId: rooms[0].id, outside: false });
      result.added += 1;
    }
    result.building = result.building || { id: building.id, name: building.name };
  }
  return result;
}

// A deliberate correction is reviewable immediately, including a single
// picture. The usual threshold for generating new alerts stays unchanged.
const VISIBLE = `(o.sightings >= ${MIN_SIGHTINGS} OR (o.corrected = 1 AND o.sightings > 0))`;
const SHOWN = `(${VISIBLE} OR (o.faceless = 1 AND o.sightings > 0))`;
// Detected objects and sightings are for naming, so they leave out the record of
// people whose face was not visible: nobody can be named from that.
// Vehicles made before the 0.5 rule in detection.js from nothing surer (bins,
// blurs) are left out too, unless someone named them.
const LISTED = `(${VISIBLE} AND o.faceless = 0
  AND (o.named = 1 OR o.kind NOT IN ('car', 'truck', 'bus', 'motorcycle', 'bicycle')
    OR EXISTS (SELECT 1 FROM sightings x WHERE x.object_id = o.id AND x.confidence >= 0.5)))`;

// Vehicles remain in Vehicles and in sightings, but never enter Needs review.
const NEEDS_REVIEW = `(o.kind IN ('person', 'cat', 'dog') AND o.named = 0 AND o.archived = 0
  AND o.faceless = 0 AND ${VISIBLE})`;

function objectRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    identifier: row.identifier,
    kind: row.kind,
    name: row.name,
    named: Boolean(row.named),
    needsReview: Boolean(row.needs_review),
    archived: Boolean(row.archived),
    faceless: Boolean(row.faceless),
    candidateOf: row.candidate_of || null,
    candidateScore: row.candidate_score ?? null,
    candidateName: row.candidate_name || null,
    firstSeen: row.corrected && !row.sightings ? null : row.created_at,
    lastSeen: row.last_seen_at,
    sightings: row.sightings,
    latestSnapshot: row.latest_snapshot || null,
    latestCamera: row.latest_camera || null,
    latestConfidence: row.latest_confidence ?? null,
    color: row.color || '',
    vehicleType: row.vehicle_type || '',
    make: row.make || '',
    model: row.model || '',
    licensePlate: row.license_plate || '',
    action: row.action || '',
    notes: row.notes || '',
    detailsUpdatedAt: row.details_updated_at || null,
  };
}

const LATEST = `o.*, ${NEEDS_REVIEW} AS needs_review,
  (SELECT name FROM objects p WHERE p.id = o.candidate_of) AS candidate_name,
  (SELECT s.snapshot FROM sightings s WHERE s.object_id = o.id ORDER BY s.seen_at DESC LIMIT 1) AS latest_snapshot,
  (SELECT s.camera_name FROM sightings s WHERE s.object_id = o.id ORDER BY s.seen_at DESC LIMIT 1) AS latest_camera,
  (SELECT s.confidence FROM sightings s WHERE s.object_id = o.id ORDER BY s.seen_at DESC LIMIT 1) AS latest_confidence`;

// The default view is Needs review. Explicit kind filters can still request
// unnamed vehicles. 'all' includes named records and all listed vehicle kinds.
export function listObjects(ownerId, kind, all = false, archived = false) {
  const where = ['o.owner_id = ?', LISTED, 'o.archived = ?'];
  const args = [ownerId, archived ? 1 : 0];
  if (!all) where.push(kind || archived ? 'o.named = 0' : NEEDS_REVIEW);
  if (kind) { where.push('o.kind = ?'); args.push(kind); }
  const rows = db.prepare(`SELECT ${LATEST} FROM objects o WHERE ${where.join(' AND ')}
    ORDER BY last_seen_at DESC, created_at DESC`).all(...args);
  return rows.map(objectRow);
}

// With an ownerId, only that account's object is returned.
export function getObject(id, ownerId = null) {
  const row = db.prepare(`SELECT ${LATEST} FROM objects o WHERE o.id = ?`).get(id);
  if (row && ownerId !== null && row.owner_id !== ownerId) return null;
  return objectRow(row);
}

// Whether a stored frame belongs to one of this account's sightings.
export function ownsSnapshot(ownerId, name) {
  return Boolean(db.prepare(`SELECT 1 FROM sightings s JOIN objects o ON o.id = s.object_id
    WHERE s.snapshot = ? AND o.owner_id = ? LIMIT 1`).get(name, ownerId));
}

// Store each distinct frame once, named by its SHA-256. Looping test videos
// produce the same frame many times; without this every repeat sighting would
// write another identical JPEG.
export function saveSnapshot(buffer) {
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
  const hash = crypto.createHash('sha256').update(buffer).digest('hex');
  const name = `${hash}.jpg`;
  if (!fs.existsSync(path.join(SNAPSHOT_DIR, name))) {
    fs.writeFileSync(path.join(SNAPSHOT_DIR, name), buffer);
  }
  return name;
}

// A discarded sighting must not delete a file that another sighting now shares.
export function removeSnapshotIfUnreferenced(name) {
  if (!/^[\w-]+\.jpg$/i.test(name)) return;
  if (db.prepare('SELECT 1 FROM sightings WHERE snapshot = ? LIMIT 1').get(name)) return;
  try { fs.unlinkSync(path.join(SNAPSHOT_DIR, name)); } catch { /* already gone */ }
}

// Fold older UUID-named duplicates into one hash-named file per image, repoint
// the sightings that used them, then remove files no sighting references.
export function cleanupSnapshots() {
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
  const groups = new Map();
  for (const name of fs.readdirSync(SNAPSHOT_DIR)) {
    if (!/^[\w-]+\.jpg$/i.test(name)) continue;
    const file = path.join(SNAPSHOT_DIR, name);
    let stat;
    try { stat = fs.statSync(file); } catch { continue; }
    if (!stat.isFile() || !stat.size) continue;
    const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (!groups.has(hash)) groups.set(hash, []);
    groups.get(hash).push(name);
  }

  const repoint = db.prepare('UPDATE sightings SET snapshot = ? WHERE snapshot = ?');
  let deduped = 0;
  for (const [hash, names] of groups) {
    const canonical = `${hash}.jpg`;
    let keep = canonical;
    if (!names.includes(canonical)) {
      keep = [...names].sort((a, b) => a.localeCompare(b))[0];
      try {
        fs.renameSync(path.join(SNAPSHOT_DIR, keep), path.join(SNAPSHOT_DIR, canonical));
      } catch { continue; }
    }
    for (const name of names) {
      // A canonical snapshot already points to itself. Updating it would
      // scan the entire sightings table once per file before login can start.
      if (name === canonical) continue;
      // Repoint every alias, including the file just renamed to `canonical`:
      // sightings still reference its old UUID name.
      repoint.run(canonical, name);
      if (name === keep) continue;
      fs.rmSync(path.join(SNAPSHOT_DIR, name), { force: true });
      deduped += 1;
    }
  }

  const referenced = new Set(db.prepare('SELECT DISTINCT snapshot FROM sightings').all()
    .map((row) => row.snapshot));
  let orphans = 0;
  for (const name of fs.readdirSync(SNAPSHOT_DIR)) {
    if (!/^[\w-]+\.jpg$/i.test(name) || referenced.has(name)) continue;
    fs.rmSync(path.join(SNAPSHOT_DIR, name), { force: true });
    orphans += 1;
  }
  return { deduped, orphans };
}

// Score a stored object against a new detection. ReID embeddings are primary;
// a perceptual hash is the fallback when an embedding isn't available.
function scoreRow(row, kind, embedding, fingerprint) {
  if (embedding && row.embedding) {
    const similarity = cosine(embedding, json(row.embedding, null));
    if (similarity !== null) return similarity;
  }
  if (kind !== 'person' && fingerprint && row.fingerprint) {
    const distance = hamming(fingerprint, row.fingerprint);
    if (distance <= 12) return 1 - distance / 64;
  }
  return null;
}

function matchesKind(kind, score) {
  return kind === 'person' ? score >= FACE_THRESHOLD : score > REID_THRESHOLD;
}

// Compare a proposed match with the faces the owner explicitly separated
// from this person. A near tie goes to the correction, including on a match
// through a secondary example. Never penalize another person's record.
function faceExclusions(ownerId, kind) {
  const byPerson = new Map();
  if (kind !== 'person') return byPerson;
  const rows = db.prepare(`SELECT x.object_id, s.object_id AS other_id, s.face_embedding
    FROM face_exclusions x JOIN sightings s ON s.id = x.sighting_id
    JOIN objects o ON o.id = x.object_id WHERE o.owner_id = ?`).all(ownerId);
  for (const row of rows) {
    if (!byPerson.has(row.object_id)) byPerson.set(row.object_id, []);
    byPerson.get(row.object_id).push({ other: row.other_id, face: json(row.face_embedding, null) });
  }
  return byPerson;
}

function excluded(exclusions, id, face, score, other = null) {
  return exclusions.get(id)?.some(x => x.other === other
    || cosine(x.face, face) >= Math.max(FACE_THRESHOLD, score - 0.03));
}

// Pick the closest known object that is confident enough to absorb this image.
// Objects are only ever matched against the same account's objects. `except` are
// the ids of objects known to be somewhere else.
export function findMatch(ownerId, kind, embedding, fingerprint, except = new Set(), view = null) {
  const exclusions = faceExclusions(ownerId, kind);
  function paintConflict(row) {
    if (!view || !row.vehicle_place) return false;
    const grid = json(row.vehicle_place, null)?.grid;
    return grid && conflictingPaint(describeView(Buffer.from(grid, 'base64')), view);
  }
  const candidates = db.prepare(`SELECT * FROM objects WHERE owner_id = ? AND kind = ? AND archived = 0
    AND (embedding IS NOT NULL OR fingerprint IS NOT NULL)`).all(ownerId, kind);
  let best = null;
  for (const row of candidates) {
    if (except.has(row.id)) continue;
    const score = scoreRow(row, kind, embedding, fingerprint);
    if (!matchesKind(kind, score) || paintConflict(row) || excluded(exclusions, row.id, embedding, score)) continue;
    if (!best || score > best.score) best = { object: objectRow(row), score };
  }
  const examples = db.prepare(`SELECT e.object_id, e.embedding, e.fingerprint, o.vehicle_place
    FROM object_examples e JOIN objects o ON o.id = e.object_id
    WHERE o.owner_id = ? AND o.kind = ? AND o.archived = 0`).all(ownerId, kind);
  for (const row of examples) {
    if (except.has(row.object_id)) continue;
    const score = scoreRow(row, kind, embedding, fingerprint);
    if (!matchesKind(kind, score) || (best && score <= best.score) || paintConflict(row)) continue;
    if (excluded(exclusions, row.object_id, embedding, score)) continue;
    best = { object: getObject(row.object_id, ownerId), score };
  }
  return best;
}

// If the closest known object is already named but only weakly similar, keep
// this image as a new, unconfirmed candidate linked to that name.
export function findReviewCandidate(ownerId, kind, embedding, fingerprint) {
  if (kind !== 'person') return null;
  const exclusions = faceExclusions(ownerId, kind);
  const candidates = db.prepare(`SELECT * FROM objects
    WHERE owner_id = ? AND kind = ? AND named = 1 AND archived = 0 AND embedding IS NOT NULL`).all(ownerId, kind);
  let best = null;
  for (const row of candidates) {
    const score = scoreRow(row, kind, embedding, fingerprint);
    if (score === null || score <= REVIEW_MIN_SCORE || score >= FACE_THRESHOLD) continue;
    if (excluded(exclusions, row.id, embedding, score)) continue;
    if (!best || score > best.score) best = { object: objectRow(row), score };
  }
  return best;
}

function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return null;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return null;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function hamming(a, b) {
  if (!a || !b || a.length !== b.length) return Number.MAX_SAFE_INTEGER;
  let distance = 0;
  for (let i = 0; i < a.length; i += 1) {
    let x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (x) { distance += x & 1; x >>= 1; }
  }
  return distance;
}

export function kindLabel(kind) {
  return LABEL[kind] || kind;
}

export function createObject(ownerId, kind, embedding, fingerprint, candidate = null) {
  const id = crypto.randomUUID();
  const prefix = PREFIX[kind] || 'OBJ';
  let n = db.prepare('SELECT COUNT(*) AS n FROM objects WHERE kind = ?').get(kind).n + 1;
  let identifier = `${prefix}-${String(n).padStart(4, '0')}`;
  const taken = db.prepare(`SELECT 1 FROM objects WHERE identifier = ?
    UNION ALL SELECT 1 FROM object_examples WHERE identifier = ?`);
  while (taken.get(identifier, identifier)) {
    n += 1;
    identifier = `${prefix}-${String(n).padStart(4, '0')}`;
  }
  const now = new Date().toISOString();
  const name = `${kindLabel(kind)} ${n}`;
  // Start at 0: recordSighting() increments this, so the count always matches
  // the number of sighting rows and the "seen more than twice" gate is exact.
  db.prepare(`INSERT INTO objects(id, identifier, kind, name, created_at, last_seen_at, sightings,
              embedding, fingerprint, candidate_of, candidate_score, owner_id)
              VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`)
    .run(id, identifier, kind, name, now, now,
      embedding ? JSON.stringify(embedding) : null, fingerprint || null,
      candidate?.objectId || null, candidate?.score ?? null, ownerId);
  return getObject(id);
}

// The account's record for people whose face could not be seen. It counts as
// named, so it alerts on every visit. Archiving it turns those alerts off.
export function getFacelessObject(ownerId) {
  const find = db.prepare('SELECT id FROM objects WHERE owner_id = ? AND faceless = 1');
  let id = find.get(ownerId)?.id;
  if (!id) {
    id = createObject(ownerId, 'person', null, null).id;
    db.prepare(`UPDATE objects SET faceless = 1, named = 1, name = 'Person, face not visible' WHERE id = ?`).run(id);
  }
  return getObject(id);
}

const nameKey = name => name.trim().normalize('NFC').toLowerCase();

// Compare only against the record being named and explicit namesakes. An
// automatic match must never become a stepping stone to a weaker match.
function nameMatches(source, clean) {
  const { owner_id: owner, kind } = source;
  const key = nameKey(clean);
  const named = db.prepare(`SELECT * FROM objects WHERE owner_id = ? AND kind = ?
    AND named = 1 AND archived = 0 AND faceless = 0 ORDER BY rowid`).all(owner, kind)
    .filter(row => nameKey(row.name) === key);
  const target = named[0] || source;
  const confirmed = [source, ...named.filter(row => row.id !== source.id)];
  const manual = db.prepare(`SELECT embedding, fingerprint FROM object_examples
    WHERE confirmed = 1 AND object_id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(confirmed.map(row => row.id)));
  const anchors = [...confirmed, ...manual].map(row => ({
    embedding: json(row.embedding, null), fingerprint: kind === 'person' ? null : row.fingerprint,
  }));
  const review = db.prepare(`SELECT o.* FROM objects o WHERE o.owner_id = ? AND o.kind = ?
    AND o.id <> ? AND o.named = 0 AND o.archived = 0 AND ${LISTED}`).all(owner, kind, source.id);
  const exclusions = faceExclusions(owner, kind);
  const similar = review.filter(row => {
    const face = json(row.embedding, null);
    return anchors.some(anchor => {
      const score = scoreRow(row, kind, anchor.embedding, anchor.fingerprint);
      return score !== null && score >= NAME_MATCH_THRESHOLD && !confirmed.some(person =>
        excluded(exclusions, person.id, face, score, row.id)
        || excluded(exclusions, row.id, anchor.embedding, score, person.id));
    });
  });
  return { target, matches: [...confirmed.filter(row => row.id !== target.id), ...similar] };
}

function mergeObjects(target, matches, sourceId) {
  const ids = JSON.stringify(matches.map(row => row.id));
  const owner = target.owner_id;
  const id = target.id;
  const sources = 'IN (SELECT value FROM json_each(?))';
  // Live detection updates the current signature. Retain the original view
  // of the named record too so an alternate view cannot displace it.
  db.prepare(`INSERT INTO object_examples(source_id, object_id, identifier, confirmed, embedding, fingerprint)
    SELECT id, ?, identifier, named OR id = ?, embedding, fingerprint FROM objects
    WHERE owner_id = ? AND (id = ? OR id ${sources}) ON CONFLICT(source_id) DO NOTHING`)
    .run(id, sourceId, owner, id, ids);
  for (const table of ['sightings', 'object_events', 'object_examples']) {
    db.prepare(`UPDATE ${table} SET object_id = ? WHERE object_id ${sources}`).run(id, ids);
  }
  db.prepare(`INSERT OR IGNORE INTO face_exclusions(object_id, sighting_id)
    SELECT ?, sighting_id FROM face_exclusions WHERE object_id ${sources}`).run(id, ids);
  // Explicitly giving both records the same name rejoins them.
  db.prepare(`DELETE FROM face_exclusions WHERE object_id = ?
    AND sighting_id IN (SELECT id FROM sightings WHERE object_id = ?)`).run(id, id);
  db.prepare(`UPDATE alerts SET merged_from = COALESCE(merged_from, object_id), object_id = ?
    WHERE object_id ${sources}`).run(id, ids);
  db.prepare(`UPDATE zones SET object_id = ? WHERE owner_id = ? AND object_id ${sources}`).run(id, owner, ids);
  db.prepare(`UPDATE objects SET candidate_of = ? WHERE owner_id = ? AND candidate_of ${sources}`).run(id, owner, ids);

  const rows = [target, ...matches].sort((a, b) => (b.last_seen_at || '').localeCompare(a.last_seen_at || ''));
  const first = rows.reduce((earliest, row) => row.created_at < earliest ? row.created_at : earliest, target.created_at);
  const details = Object.values(DETAIL_COLUMNS);
  const values = details.map(key => target[key] || rows.find(row => row[key])?.[key] || null);
  const updated = rows.map(row => row.details_updated_at).filter(Boolean).sort().at(-1);
  const signature = target.embedding ? target : rows.find(row => row.embedding) || target;
  db.prepare(`UPDATE objects SET sightings = (SELECT COUNT(*) FROM sightings WHERE object_id = ?),
    created_at = ?, last_seen_at = ?, vehicle_place = ?, embedding = ?, fingerprint = ?,
    details_updated_at = ?, ${details.map(key => key + ' = ?').join(', ')} WHERE id = ? AND owner_id = ?`)
    .run(id, first, rows[0].last_seen_at, rows[0].vehicle_place, signature.embedding, signature.fingerprint,
      updated || null, ...values, id, owner);
  db.prepare(`DELETE FROM objects WHERE owner_id = ? AND id ${sources}`).run(owner, ids);
  for (const row of matches) recordEvent(id, 'merged', row.identifier);
}

export function renameObject(id, name, ownerId = null) {
  const clean = typeof name === 'string' ? name.trim().slice(0, 64) : '';
  if (!clean) throw new Error('Name is required');
  db.exec('BEGIN IMMEDIATE');
  try {
    const source = db.prepare('SELECT * FROM objects WHERE id = ?').get(id);
    if (!source || (ownerId !== null && source.owner_id !== ownerId)) throw new Error('Object not found');
    if (source.faceless) throw new Error('This record has no visible face to name');
    if (source.archived) throw new Error('Bring this record back before naming it');
    const { target, matches } = nameMatches(source, clean);
    const display = target.id === id ? clean : target.name;
    if (matches.length) mergeObjects(target, matches, source.id);
    db.prepare(`UPDATE objects SET name = ?, named = 1, candidate_of = NULL, candidate_score = NULL
      WHERE id = ? AND owner_id = ?`).run(display, target.id, source.owner_id);
    if (target.name !== display || !target.named) recordEvent(target.id, 'name', display);
    const result = getObject(target.id, source.owner_id);
    db.exec('COMMIT');
    return { ...result, mergedIds: matches.map(row => row.id) };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

const DETAIL_COLUMNS = {
  color: 'color',
  vehicleType: 'vehicle_type',
  make: 'make',
  model: 'model',
  licensePlate: 'license_plate',
  action: 'action',
  notes: 'notes',
};
const DETAIL_LABELS = {
  color: 'Color',
  vehicleType: 'Vehicle type',
  make: 'Make',
  model: 'Model',
  licensePlate: 'License plate',
  action: 'Action',
  notes: 'Notes',
};

function recordEvent(objectId, kind, value, seenAt = new Date().toISOString(), camera = null) {
  db.prepare(`INSERT INTO object_events(object_id, kind, value, seen_at, camera_id, camera_name)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run(objectId, kind, value || null, seenAt, camera?.id || null, camera?.name || null);
}

// Editable description of any object. Empty strings clear a value; unknown keys
// are ignored so a client cannot write arbitrary columns.
export function updateObjectDetails(id, details = {}, ownerId = null) {
  const row = getObject(id, ownerId);
  if (!row) throw new Error('Object not found');
  const sets = [];
  const args = [];
  const changed = [];
  for (const [key, column] of Object.entries(DETAIL_COLUMNS)) {
    if (!Object.prototype.hasOwnProperty.call(details, key)) continue;
    const raw = typeof details[key] === 'string' ? details[key].trim() : '';
    const value = raw.slice(0, key === 'notes' ? 240 : 64) || null;
    if (row[key] === (value || '')) continue;
    sets.push(`${column} = ?`);
    args.push(value);
    changed.push([key, value]);
  }
  if (!sets.length) return row;
  const now = new Date().toISOString();
  sets.push('details_updated_at = ?');
  args.push(now, id);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`UPDATE objects SET ${sets.join(', ')} WHERE id = ?`).run(...args);
    for (const [key, value] of changed) {
      recordEvent(id, 'detail', `${DETAIL_LABELS[key]}: ${value || '(cleared)'}`, now);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return getObject(id, ownerId);
}

// Archiving is reversible: sightings, alerts and tracked details stay intact.
export function setObjectArchived(id, ownerId, archived) {
  const object = getObject(id, ownerId);
  if (!object) throw new Error('Object not found');
  const value = archived ? 1 : 0;
  const now = new Date().toISOString();
  db.prepare('UPDATE objects SET archived = ?, details_updated_at = ? WHERE id = ?')
    .run(value, now, id);
  recordEvent(id, archived ? 'archived' : 'restored',
    archived ? 'Moved to archive' : 'Restored to detected objects', now);
  return getObject(id, ownerId);
}

export function listObjectEvents({ ownerId, objectId = null, limit = 100 } = {}) {
  const where = ['o.owner_id = ?'];
  const args = [ownerId];
  if (objectId) { where.push('e.object_id = ?'); args.push(objectId); }
  const rows = db.prepare(`SELECT e.*, o.name AS object_name, o.identifier
    FROM object_events e JOIN objects o ON o.id = e.object_id
    WHERE ${where.join(' AND ')} ORDER BY e.seen_at DESC, e.id DESC LIMIT ?`)
    .all(...args, Math.min(Number(limit) || 100, 400));
  return rows.map((row) => ({
    id: row.id,
    objectId: row.object_id,
    objectName: row.object_name,
    identifier: row.identifier,
    kind: row.kind,
    value: row.value || '',
    seenAt: row.seen_at,
    cameraId: row.camera_id || null,
    cameraName: row.camera_name || null,
  }));
}

// One payload for the detail pop-up: current record, its sightings and its
// edit/archive history. Ownership is enforced by getObject().
export function getObjectDetails(ownerId, id) {
  const object = getObject(id, ownerId);
  if (!object) return null;
  return {
    object,
    sightings: listSightings({ ownerId, objectId: id, limit: 24 }),
    events: listObjectEvents({ ownerId, objectId: id, limit: 24 }),
  };
}

// Keep the photo, its time and any alert clip intact. A correction is an
// explicit exception to both live identification and automatic name merging.
export async function separateFace(ownerId, id, sightingId, recover) {
  const select = db.prepare(`SELECT s.* FROM sightings s JOIN objects o ON o.id = s.object_id
    WHERE o.owner_id = ? AND o.kind = 'person' AND o.faceless = 0 AND o.id = ? AND s.id = ?`);
  const sighting = select.get(ownerId, id, sightingId);
  if (!sighting) return null;
  async function faceOf(row) {
    const saved = json(row.face_embedding, null);
    if (saved) return saved;
    if (!/^[\w-]+\.jpg$/i.test(row.snapshot)) throw new Error('Missing photo');
    return recover(await fs.promises.readFile(path.join(SNAPSHOT_DIR, row.snapshot)), json(row.bbox, []));
  }
  const face = await faceOf(sighting);
  if (!Array.isArray(face) || !face.length || !face.every(Number.isFinite) || !Math.hypot(...face)) {
    throw new Error('No face data');
  }
  const original = db.prepare('SELECT embedding FROM objects WHERE id = ?').get(id);
  if (!original) return null;
  // If the rejected photo supplied the original reference, replace it with
  // a retained view. JPEG recovery can differ slightly from the live vector.
  const rejected = embedding => cosine(face, json(embedding, null)) >= 0.90;
  const replace = !original.embedding || rejected(original.embedding);
  let replacement = null;
  if (replace) {
    const retained = db.prepare(`SELECT * FROM sightings WHERE object_id = ? AND id <> ?
      ORDER BY face_embedding IS NOT NULL DESC, confidence DESC LIMIT 8`).all(id, sightingId);
    for (const row of retained) {
      const candidate = await faceOf(row).catch(() => null);
      const score = cosine(face, candidate);
      if (score !== null && score < 0.90) {
        replacement = { id: row.id, face: candidate };
        break;
      }
    }
  }
  // No awaits in the transaction. Recheck ownership and membership after
  // inference in case another tab moved, deleted or merged the record.
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!select.get(ownerId, id, sightingId)) {
      db.exec('ROLLBACK');
      return null;
    }
    const separate = createObject(ownerId, 'person', face, null);
    db.prepare(`UPDATE sightings SET object_id = ?, face_embedding = ? WHERE id = ?`)
      .run(separate.id, JSON.stringify(face), sightingId);
    db.prepare(`UPDATE objects SET corrected = 1, sightings = 1, created_at = ?, last_seen_at = ?
      WHERE id = ?`).run(sighting.seen_at, sighting.seen_at, separate.id);
    db.prepare('INSERT INTO face_exclusions(object_id, sighting_id) VALUES (?, ?)').run(id, sightingId);
    const remaining = db.prepare(`SELECT COUNT(*) n, MIN(seen_at) first, MAX(seen_at) last
      FROM sightings WHERE object_id = ?`).get(id);
    const reference = replacement && select.get(ownerId, id, replacement.id) ? JSON.stringify(replacement.face) : null;
    db.prepare(`UPDATE objects SET corrected = 1, sightings = ?, created_at = COALESCE(?, created_at),
      last_seen_at = ?, embedding = CASE WHEN ? THEN ? ELSE embedding END WHERE id = ?`)
      .run(remaining.n, remaining.first, remaining.last, Number(replace || !remaining.n), reference, id);
    for (const example of db.prepare('SELECT source_id, embedding FROM object_examples WHERE object_id = ?').all(id)) {
      if (!remaining.n || rejected(example.embedding)) {
        db.prepare('UPDATE object_examples SET embedding = NULL WHERE source_id = ?').run(example.source_id);
      }
    }
    db.prepare(`UPDATE alerts SET object_id = ?, message = ? || ' showed up in camera ' || camera_name
      WHERE object_id = ? AND sighting_id = ?`).run(separate.id, separate.name, id, sightingId);
    recordEvent(id, 'correction', 'Moved a sighting to a separate person for review');
    const details = getObjectDetails(ownerId, id);
    db.exec('COMMIT');
    return { ...details, reviewId: separate.id };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ----- zones -----
export function getZone(id, ownerId = null) {
  const row = db.prepare('SELECT id, camera_id, owner_id, name, color, polygon, trigger, object_id, created_at FROM zones WHERE id = ?').get(id);
  if (!row) return null;
  if (ownerId !== null && row.owner_id !== ownerId) return null;
  return {
    id: row.id,
    cameraId: row.camera_id,
    ownerId: row.owner_id,
    name: row.name,
    color: row.color,
    polygon: json(row.polygon, []),
    trigger: row.trigger,
    objectId: row.object_id,
    createdAt: row.created_at,
  };
}

export function listZones(ownerId, cameraId) {
  return db.prepare('SELECT id, camera_id, owner_id, name, color, polygon, trigger, object_id, created_at FROM zones WHERE owner_id = ? AND camera_id = ? ORDER BY created_at')
    .all(ownerId, cameraId).map((row) => getZone(row.id));
}

export function createZone(cameraId, ownerId, body = {}) {
  const name = placementName(body.name || 'Zone', 'Zone');
  const color = typeof body.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.color) ? body.color : '#3498db';
  if (!Array.isArray(body.polygon) || body.polygon.length < 3) throw new Error('Zone needs at least 3 points');
  const polygon = body.polygon.map((p) => ({
    x: clamp(Number(p?.x), 0, 1, 0),
    y: clamp(Number(p?.y), 0, 1, 0),
  }));
  const trigger = body.trigger === 'object' ? 'object' : 'any';
  const objectId = trigger === 'object' && typeof body.objectId === 'string' ? body.objectId : null;
  const id = crypto.randomUUID();
  db.prepare('INSERT INTO zones (id, camera_id, owner_id, name, color, polygon, trigger, object_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, cameraId, ownerId, name, color, JSON.stringify(polygon), trigger, objectId, new Date().toISOString());
  return getZone(id);
}

export function updateZone(id, ownerId, body = {}) {
  const zone = getZone(id, ownerId);
  if (!zone) return null;
  const sets = [];
  const args = [];
  if (typeof body.name === 'string') { sets.push('name = ?'); args.push(placementName(body.name, 'Zone')); }
  if (typeof body.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.color)) { sets.push('color = ?'); args.push(body.color); }
  if (Array.isArray(body.polygon) && body.polygon.length >= 3) {
    const polygon = body.polygon.map((p) => ({ x: clamp(Number(p?.x), 0, 1, 0), y: clamp(Number(p?.y), 0, 1, 0) }));
    sets.push('polygon = ?'); args.push(JSON.stringify(polygon));
  }
  if (body.trigger === 'any' || body.trigger === 'object') {
    sets.push('trigger = ?'); args.push(body.trigger);
    if (body.trigger === 'object' && typeof body.objectId === 'string') { sets.push('object_id = ?'); args.push(body.objectId); }
    if (body.trigger === 'any') { sets.push('object_id = ?'); args.push(null); }
  }
  if (!sets.length) return zone;
  args.push(id);
  db.prepare(`UPDATE zones SET ${sets.join(', ')} WHERE id = ?`).run(...args);
  return getZone(id, ownerId);
}

export function deleteZone(id, ownerId) {
  const result = db.prepare('DELETE FROM zones WHERE id = ? AND owner_id = ?').run(id, ownerId);
  return result.changes > 0;
}

// Removing an object also removes its sightings, alerts and event history (FK cascade).
// Only return files no other sighting still references — snapshots are shared
// when two sightings captured the identical frame.
export function deleteObject(id) {
  const candidates = [...new Set(db.prepare('SELECT snapshot FROM sightings WHERE object_id = ?').all(id)
    .map((row) => row.snapshot))];
  const clips = db.prepare('SELECT clip FROM alerts WHERE object_id = ? AND clip IS NOT NULL').all(id)
    .map((row) => row.clip);
  const result = db.prepare('DELETE FROM objects WHERE id = ?').run(id);
  if (!result.changes) throw new Error('Object not found');
  const stillUsed = new Set(db.prepare('SELECT DISTINCT snapshot FROM sightings').all()
    .map((row) => row.snapshot));
  return { snapshots: candidates.filter((name) => !stillUsed.has(name)), clips };
}

export function markVehicleDeparted(ownerId, objectId, place) {
  db.prepare(`UPDATE objects SET vehicle_place = ? WHERE owner_id = ? AND id = ?
    AND json_extract(vehicle_place, '$.cameraId') = ?`)
    .run(JSON.stringify(place), ownerId, objectId, place.cameraId);
}

export function updateObjectSignature(id, embedding, fingerprint, seenAt, place) {
  db.prepare(`UPDATE objects SET last_seen_at = ?,
              -- Keep a fixed reference for faces. Replacing it on each hit
              -- lets several marginal matches link two different people.
              embedding = CASE WHEN kind = 'person' AND embedding IS NOT NULL THEN embedding
                               ELSE COALESCE(?, embedding) END,
              fingerprint = COALESCE(?, fingerprint),
              vehicle_place = COALESCE(?, vehicle_place) WHERE id = ?`)
    .run(seenAt, embedding ? JSON.stringify(embedding) : null, fingerprint || null,
      place ? JSON.stringify(place) : null, id);
}

function sightingRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    objectId: row.object_id,
    objectName: row.name,
    identifier: row.identifier,
    kind: row.kind,
    cameraId: row.camera_id,
    cameraName: row.camera_name,
    seenAt: row.seen_at,
    confidence: row.confidence,
    bbox: json(row.bbox, []),
    snapshot: row.snapshot,
    archived: Boolean(row.archived),
  };
}

const SIGHTING_SELECT = `SELECT s.id, s.object_id, s.camera_id, s.camera_name, s.seen_at, s.confidence,
  s.bbox, s.snapshot, o.name, o.identifier, o.kind, o.archived FROM sightings s
                         JOIN objects o ON o.id = s.object_id`;

db.function('same_parked_box', { deterministic: true }, (kind, a, b) =>
  Number(isVehicle(kind) && unchangedBox(json(a, null) || [], json(b, null) || [])));

export function listSightings({ ownerId, objectId, cameraId, kind, since = null, until = null, limit = 60, everyPicture = false } = {}) {
  const where = ['o.owner_id = ?', LISTED];
  const args = [ownerId];
  if (objectId) { where.push('s.object_id = ?'); args.push(objectId); }
  // The list of everything shows one picture per visit: a new object's first
  // pictures are taken seconds apart and would otherwise fill it with copies.
  // Prefer explicit visit boundaries. Only the immediately following picture
  // can supersede this one. A later stay must never hide an earlier visit.
  else if (!everyPicture) {
    const sameVisit = `n.seen_at <= strftime('%Y-%m-%dT%H:%M:%fZ', s.seen_at, '+10 minutes')`;
    const collapse = since || until ? sameVisit : `COALESCE(n.visit_start = 0, ${sameVisit} OR (
      n.seen_at < strftime('%Y-%m-%dT%H:%M:%fZ', s.seen_at, '+30 minutes')
      AND same_parked_box(o.kind, s.bbox, n.bbox)))`;
    where.push(`NOT COALESCE((SELECT ${collapse} FROM sightings n WHERE n.object_id = s.object_id
      AND n.camera_id = s.camera_id AND n.seen_at > s.seen_at ORDER BY n.seen_at LIMIT 1), 0)`);
  }
  if (cameraId) { where.push('s.camera_id = ?'); args.push(cameraId); }
  if (kind) { where.push('o.kind = ?'); args.push(kind); }
  // A time window (ISO times), e.g. one day for the Recordings panel.
  if (since && !Number.isNaN(Date.parse(since))) { where.push('s.seen_at >= ?'); args.push(new Date(since).toISOString()); }
  if (until && !Number.isNaN(Date.parse(until))) { where.push('s.seen_at < ?'); args.push(new Date(until).toISOString()); }
  const sql = `${SIGHTING_SELECT} WHERE ${where.join(' AND ')}
               ORDER BY s.seen_at DESC LIMIT ?`;
  return db.prepare(sql).all(...args, Math.min(Number(limit) || 60, 200)).map(sightingRow);
}

// Where each vehicle was last recorded by a camera, newest first, so parked ones
// are still known after a restart. Server-side only: it includes embeddings.
export function listLastSeen(cameraId, now, intervalMs) {
  // Legacy rows: the first pictures are saved on consecutive detections.
  // Later ones may be hours apart even for vehicles that never moved.
  const history = db.prepare(`SELECT bbox, seen_at FROM sightings WHERE object_id = ? AND camera_id = ?
    ORDER BY seen_at LIMIT ${PARKED_HITS}`);
  return db.prepare(`SELECT s.object_id, s.bbox, o.embedding, o.last_seen_at, o.sightings, o.vehicle_place
    FROM sightings s JOIN objects o ON o.id = s.object_id
    WHERE s.id IN (SELECT MAX(id) FROM sightings WHERE camera_id = ? GROUP BY object_id)
      AND o.kind NOT IN ('person', 'cat', 'dog')
      AND (o.last_seen_at > CASE WHEN o.sightings >= ? THEN ? ELSE ? END
        OR json_extract(o.vehicle_place, '$.parked') = 1)
    ORDER BY o.last_seen_at DESC`)
    .all(cameraId, MIN_SIGHTINGS, new Date(now - REMEMBER_MS).toISOString(),
      new Date(now - passingWindow(intervalMs)).toISOString())
    .flatMap((row) => {
      const place = json(row.vehicle_place, null);
      if (place && place.cameraId !== cameraId) return [];
      if (place?.departedAt && now - place.departedAt >= REMEMBER_MS) return [];
      const bbox = place?.bbox ?? json(row.bbox, []);
      const parked = place?.parked ?? (row.sightings >= PARKED_HITS
        && parkedFromHistory(history.all(row.object_id, cameraId).map(s => ({
          bbox: json(s.bbox, []), seenAt: Date.parse(s.seen_at),
        })), bbox, intervalMs));
      const seenAt = Date.parse(row.last_seen_at);
      if (!parked && now - seenAt >= passingWindow(intervalMs)) return [];
      return [{ objectId: row.object_id, bbox, embedding: json(row.embedding, null), seenAt, parked,
        grid: place?.grid, departedAt: place?.departedAt }];
    });
}

// Build the first MIN_SIGHTINGS sightings quickly (so a newly parked car is
// visible and nameable), then stop recording while it stays in view. A later
// arrival is a new sighting. The gap guards against brief detection flicker.
export function recordSighting({ object, camera, confidence, bbox, snapshot, faceEmbedding = null, seenAt, sightingGapMs, alertCooldownMs, wasPresent, returned = false, zoneName = null, zoneColor = null }) {
  const current = db.prepare('SELECT sightings, archived FROM objects WHERE id = ?').get(object.id);
  const count = current.sightings;
  const buildingUp = count < MIN_SIGHTINGS && !object.faceless;
  const last = db.prepare(`SELECT seen_at FROM sightings WHERE object_id = ? AND camera_id = ? ORDER BY seen_at DESC LIMIT 1`)
    .get(object.id, camera.id);
  const recent = last && (Date.parse(seenAt) - Date.parse(last.seen_at)) < sightingGapMs;
  if (!buildingUp && (wasPresent || (recent && !returned))) {
    db.prepare('UPDATE objects SET last_seen_at = ? WHERE id = ?').run(seenAt, object.id);
    return { sighting: null, alert: null };
  }

  const visitStart = returned ? 1 : wasPresent && isVehicle(object.kind) ? 0 : null;
  const result = db.prepare(`INSERT INTO sightings(object_id, camera_id, camera_name, seen_at, confidence, bbox, snapshot, visit_start, face_embedding)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(object.id, camera.id, camera.name, seenAt, confidence, JSON.stringify(bbox), snapshot, visitStart,
      object.kind === 'person' && !object.faceless && faceEmbedding ? JSON.stringify(faceEmbedding) : null);
  const sightingId = Number(result.lastInsertRowid);
  db.prepare('UPDATE objects SET sightings = sightings + 1, last_seen_at = ? WHERE id = ?').run(seenAt, object.id);

  let alert = null;
  // Stay quiet until we've seen this object more than twice.
  const seen = db.prepare('SELECT sightings FROM objects WHERE id = ?').get(object.id).sightings;
  const lastAlert = db.prepare(`SELECT COALESCE(last_seen_at, created_at) AS last_at FROM alerts
    WHERE object_id = ? AND camera_id = ? ORDER BY last_at DESC LIMIT 1`)
    .get(object.id, camera.id);
  const quiet = lastAlert && (Date.parse(seenAt) - Date.parse(lastAlert.last_at)) < alertCooldownMs;
  // An unnamed object gets one introduction alert. After that it stays silent
  // until someone names it; naming it opts it back into normal alerts.
  const firstAlert = !db.prepare('SELECT 1 FROM alerts WHERE object_id = ? LIMIT 1').get(object.id);
  // An archived object is no longer being tracked; keep its history but never
  // create or fold alerts for it until it is restored.
  const mayAlert = !current.archived && (Boolean(object.named) || firstAlert);
  if ((seen >= MIN_SIGHTINGS || object.faceless) && !quiet && mayAlert) {
    const who = object.faceless ? 'A person' : object.name;
    const message = zoneName
      ? `${who} entered zone ${zoneName} in camera ${camera.name}`
      : `${who} showed up in camera ${camera.name}`;
    // Repeat sightings fold into one unacknowledged alert so the dropdown and
    // the clip folder don't grow with every re-arrival.
    // Somebody whose face was not seen may be somebody else each time, so those
    // visits stay apart.
    const active = object.faceless ? null : db.prepare(`SELECT id FROM alerts
      WHERE object_id = ? AND camera_id = ? AND ack = 0 AND merged_from IS NULL ORDER BY id DESC LIMIT 1`)
      .get(object.id, camera.id);
    let alertId;
    let repeats = 1;
    let createdAt = seenAt;
    if (active) {
      alertId = active.id;
      db.prepare('UPDATE alerts SET sighting_id = ?, last_seen_at = ?, repeats = repeats + 1, zone_name = COALESCE(?, zone_name), zone_color = COALESCE(?, zone_color) WHERE id = ?')
        .run(sightingId, seenAt, zoneName, zoneColor, alertId);
      const updated = db.prepare('SELECT created_at, repeats FROM alerts WHERE id = ?').get(alertId);
      createdAt = updated.created_at;
      repeats = updated.repeats;
    } else {
      const inserted = db.prepare(`INSERT INTO alerts(object_id, sighting_id, camera_id, camera_name,
        message, created_at, last_seen_at, repeats, zone_name, zone_color) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`)
        .run(object.id, sightingId, camera.id, camera.name, message, seenAt, seenAt, zoneName, zoneColor);
      alertId = Number(inserted.lastInsertRowid);
    }
    alert = {
      id: alertId, message, cameraName: camera.name, createdAt, lastSeen: seenAt,
      repeats, objectId: object.id, zoneName, zoneColor,
    };
  }
  return { sighting: sightingRow(db.prepare(`${SIGHTING_SELECT} WHERE s.id = ?`).get(sightingId)), alert };
}

const ALERT_SELECT = `SELECT a.id, a.object_id, a.sighting_id, a.camera_id, a.camera_name,
  a.message, a.created_at, a.last_seen_at, a.repeats, a.ack, a.clip,
  a.zone_name, a.zone_color,
  (SELECT ac.archive_date FROM alert_archive_clips ac WHERE ac.alert_id = a.id
   ORDER BY ac.archive_date DESC LIMIT 1) AS archive_date,
  o.name, o.identifier, o.kind, o.owner_id, s.snapshot
  FROM alerts a JOIN objects o ON o.id = a.object_id
  LEFT JOIN sightings s ON s.id = a.sighting_id`;

function alertRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    objectId: row.object_id,
    objectName: row.name,
    identifier: row.identifier,
    kind: row.kind,
    cameraId: row.camera_id,
    cameraName: row.camera_name,
    message: row.message,
    createdAt: row.created_at,
    lastSeen: row.last_seen_at || row.created_at,
    repeats: row.repeats || 1,
    archiveDate: row.archive_date || null,
    ack: Boolean(row.ack),
    hasClip: Boolean(row.clip),
    clip: row.clip || null,
    snapshot: row.snapshot || null,
    zoneName: row.zone_name || null,
    zoneColor: row.zone_color || null,
  };
}

// With an ownerId, only that account's alert is returned.
export function getAlert(id, ownerId = null) {
  const row = db.prepare(`${ALERT_SELECT} WHERE a.id = ?`).get(id);
  if (row && ownerId !== null && row.owner_id !== ownerId) return null;
  return alertRow(row);
}

export function listAlerts({ ownerId, since = 0, limit = 50 } = {}) {
  return db.prepare(`${ALERT_SELECT}
    WHERE o.owner_id = ? AND a.id > ? AND ${SHOWN}
    ORDER BY COALESCE(a.last_seen_at, a.created_at) DESC, a.id DESC LIMIT ?`)
    .all(ownerId, Number(since) || 0, Math.min(Number(limit) || 50, 200))
    .map(alertRow);
}

// Returns the previous clip name so the caller can remove the replaced file.
export function setAlertClip(id, clip) {
  const previous = db.prepare('SELECT clip FROM alerts WHERE id = ?').get(id);
  db.prepare('UPDATE alerts SET clip = ? WHERE id = ?').run(clip, id);
  return previous?.clip || null;
}

// Older databases have one alert row per re-arrival. Fold them into one row per
// object and camera so the dropdown and clip folder shrink immediately on
// upgrade. New sightings use the same rolling row from then on.
export function consolidateAlerts() {
  const groups = db.prepare(`SELECT object_id, camera_id FROM alerts
    WHERE merged_from IS NULL AND object_id NOT IN (SELECT id FROM objects WHERE faceless = 1)
    GROUP BY object_id, camera_id HAVING COUNT(*) > 1`).all();
  // Archived clips no longer have a loose file, so never make a live alert
  // point back at one while folding older rows together.
  const archived = new Set(db.prepare('SELECT clip_name FROM alert_archive_clips').all()
    .map((row) => row.clip_name));
  const fold = db.prepare(`UPDATE alerts SET created_at = ?, last_seen_at = ?, repeats = ?,
    sighting_id = ?, clip = COALESCE(clip, ?) WHERE id = ?`);
  const remove = db.prepare('DELETE FROM alerts WHERE id = ?');
  let alerts = 0;
  const clips = new Set();
  for (const group of groups) {
    const rows = db.prepare(`SELECT id, sighting_id, clip, created_at,
      COALESCE(last_seen_at, created_at) AS last_at, COALESCE(repeats, 1) AS repeats
      FROM alerts WHERE object_id = ? AND camera_id = ? AND merged_from IS NULL ORDER BY id`)
      .all(group.object_id, group.camera_id);
    if (rows.length < 2) continue;
    const keep = rows[rows.length - 1];
    // Prefer the newest live clip; an older one is only used if the newest
    // alert never recorded video.
    const chosenClip = rows.reduce((found, row) => (!archived.has(row.clip) && row.clip ? row.clip : found), null);
    const repeats = rows.reduce((sum, row) => sum + row.repeats, 0);
    const lastSeen = rows.reduce((latest, row) => (row.last_at > latest ? row.last_at : latest), rows[0].last_at);
    fold.run(rows[0].created_at, lastSeen, repeats, keep.sighting_id, chosenClip, keep.id);
    for (const row of rows) {
      if (row.id === keep.id) continue;
      remove.run(row.id);
      alerts += 1;
      if (row.clip && row.clip !== chosenClip && !archived.has(row.clip)) clips.add(row.clip);
    }
  }
  return { alerts, clips: [...clips] };
}

// Keep seven days of alert history by default. An alert that is still getting
// repeat sightings stays because its last_seen_at keeps moving forward.
export function pruneOldAlerts(maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
  const cutoff = new Date(Date.now() - maxAgeMs).toISOString();
  const clips = db.prepare(`SELECT clip FROM alerts
    WHERE clip IS NOT NULL AND COALESCE(last_seen_at, created_at) < ?`)
    .all(cutoff).map((row) => row.clip);
  const alerts = db.prepare(`DELETE FROM alerts WHERE COALESCE(last_seen_at, created_at) < ?`)
    .run(cutoff).changes;
  return { alerts, clips };
}

// ----- daily alert-clip archives -----

// Clips are archived by the local date of the clip filename, not by when the
// archive job happens to run. This makes catch-up after a downtime exact.
export function getUnarchivedClips() {
  return db.prepare(`SELECT a.id AS alert_id, a.clip, a.created_at, a.last_seen_at,
      a.message, a.camera_name, o.name AS object_name, o.identifier, o.kind, s.snapshot
    FROM alerts a
    JOIN objects o ON o.id = a.object_id
    LEFT JOIN sightings s ON s.id = a.sighting_id
    WHERE a.clip IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM alert_archive_clips ac WHERE ac.clip_name = a.clip)
    ORDER BY a.clip`)
    .all()
    .map((row) => ({
      alertId: row.alert_id,
      clip: row.clip,
      createdAt: row.created_at,
      lastSeen: row.last_seen_at || row.created_at,
      objectName: row.object_name,
      identifier: row.identifier,
      kind: row.kind,
      cameraName: row.camera_name,
      message: row.message,
      snapshot: row.snapshot || null,
    }));
}

export function listArchives() {
  return db.prepare(`SELECT date, zip_name AS zipName, clip_count AS clipCount,
      byte_size AS byteSize, created_at AS createdAt
    FROM alert_archives ORDER BY date DESC`)
    .all()
    .map((row) => ({
      date: row.date,
      zipName: row.zipName,
      clipCount: row.clipCount,
      byteSize: row.byteSize,
      createdAt: row.createdAt,
    }));
}

export function getArchive(date) {
  const row = db.prepare(`SELECT date, zip_name AS zipName, clip_count AS clipCount,
      byte_size AS byteSize, created_at AS createdAt
    FROM alert_archives WHERE date = ?`).get(date);
  if (!row) return null;
  return {
    date: row.date, zipName: row.zipName, clipCount: row.clipCount,
    byteSize: row.byteSize, createdAt: row.createdAt,
  };
}

export function getArchiveClips(date) {
  return db.prepare(`SELECT alert_id AS alertId, clip_name AS clipName,
      object_name AS objectName, identifier, kind, camera_name AS cameraName,
      message, seen_at AS seenAt, snapshot
    FROM alert_archive_clips WHERE archive_date = ?
    ORDER BY seen_at DESC, alert_id DESC`)
    .all(date)
    .map((row) => ({
      alertId: row.alertId,
      clipName: row.clipName,
      objectName: row.objectName,
      identifier: row.identifier,
      kind: row.kind,
      cameraName: row.cameraName,
      message: row.message,
      seenAt: row.seenAt,
      snapshot: row.snapshot || null,
    }));
}

// Store the archive and its clip metadata in one transaction. Only after this
// succeeds does the caller delete the loose MP4 files.
export function saveArchive(date, zipName, byteSize, clips) {
  const insertArchive = db.prepare(`INSERT OR IGNORE INTO alert_archives
    (date, zip_name, clip_count, byte_size, created_at) VALUES (?, ?, 0, ?, ?)`);
  const updateArchive = db.prepare('UPDATE alert_archives SET zip_name = ?, byte_size = ?, clip_count = ? WHERE date = ?');
  const insertClip = db.prepare(`INSERT OR IGNORE INTO alert_archive_clips
    (archive_date, alert_id, clip_name, object_name, identifier, kind, camera_name, message, seen_at, snapshot)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const clearClip = db.prepare('UPDATE alerts SET clip = NULL WHERE id = ? AND clip = ?');

  db.exec('BEGIN');
  try {
    insertArchive.run(date, zipName, byteSize, new Date().toISOString());
    for (const clip of clips) {
      insertClip.run(date, clip.alertId, clip.clip, clip.objectName, clip.identifier,
        clip.kind, clip.cameraName, clip.message, clip.seenAt, clip.snapshot);
      clearClip.run(clip.alertId, clip.clip);
    }
    const count = db.prepare('SELECT COUNT(*) AS n FROM alert_archive_clips WHERE archive_date = ?').get(date).n;
    updateArchive.run(zipName, byteSize, count, date);
    db.exec('COMMIT');
    return count;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function deleteArchive(date) {
  return db.prepare('DELETE FROM alert_archives WHERE date = ?').run(date).changes;
}

const OWNED = 'object_id IN (SELECT id FROM objects WHERE owner_id = ?)';

export function ackAlerts(ownerId, ids, all = false) {
  if (all) return db.prepare(`UPDATE alerts SET ack = 1 WHERE ack = 0 AND ${OWNED}`).run(ownerId).changes;
  const list = Array.isArray(ids) ? ids.filter((id) => Number.isInteger(Number(id))).map(Number) : [];
  if (!list.length) return 0;
  const placeholders = list.map(() => '?').join(',');
  return db.prepare(`UPDATE alerts SET ack = 1 WHERE id IN (${placeholders}) AND ${OWNED}`).run(...list, ownerId).changes;
}

export function counts(ownerId) {
  return {
    objects: db.prepare(`SELECT COUNT(*) AS n FROM objects o WHERE o.owner_id = ? AND ${NEEDS_REVIEW}`).get(ownerId).n,
    tracked: db.prepare('SELECT COUNT(*) AS n FROM objects WHERE owner_id = ? AND archived = 0').get(ownerId).n,
    archived: db.prepare('SELECT COUNT(*) AS n FROM objects WHERE owner_id = ? AND archived = 1').get(ownerId).n,
    sightings: db.prepare(`SELECT COUNT(*) AS n FROM sightings s JOIN objects o ON o.id = s.object_id WHERE o.owner_id = ? AND ${LISTED}`).get(ownerId).n,
    alerts: db.prepare(`SELECT COUNT(*) AS n FROM alerts a JOIN objects o ON o.id = a.object_id WHERE o.owner_id = ? AND ${SHOWN}`).get(ownerId).n,
    unreadAlerts: db.prepare(`SELECT COUNT(*) AS n FROM alerts a JOIN objects o ON o.id = a.object_id WHERE o.owner_id = ? AND a.ack = 0 AND ${SHOWN}`).get(ownerId).n,
  };
}

// Remove every owned row when an account is deleted. Files are returned to
// the caller so it can delete them after the database transaction commits.
export function deleteOwnerData(ownerId) {
  const snapshots = new Set(db.prepare(`SELECT DISTINCT s.snapshot AS name
    FROM sightings s JOIN objects o ON o.id = s.object_id
    WHERE o.owner_id = ? AND s.snapshot IS NOT NULL`).all(ownerId).map((row) => row.name));
  const clips = new Set(db.prepare(`SELECT DISTINCT a.clip AS name
    FROM alerts a JOIN objects o ON o.id = a.object_id
    WHERE o.owner_id = ? AND a.clip IS NOT NULL`).all(ownerId).map((row) => row.name));

  db.exec('BEGIN');
  try {
    // Placements reference buildings with RESTRICT, so they must go first.
    db.prepare('DELETE FROM camera_placements WHERE building_id IN (SELECT id FROM buildings WHERE owner_id = ?)')
      .run(ownerId);
    db.prepare('DELETE FROM buildings WHERE owner_id = ?').run(ownerId); // rooms cascade
    db.prepare('DELETE FROM objects WHERE owner_id = ?').run(ownerId); // sightings + alerts cascade
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const stillUsedSnapshots = new Set(db.prepare('SELECT DISTINCT snapshot AS name FROM sightings').all()
    .map((row) => row.name));
  const stillUsedClips = new Set(db.prepare('SELECT DISTINCT clip AS name FROM alerts WHERE clip IS NOT NULL').all()
    .map((row) => row.name));
  return {
    snapshots: [...snapshots].filter((name) => !stillUsedSnapshots.has(name)),
    clips: [...clips].filter((name) => !stillUsedClips.has(name)),
  };
}

export function closeDatabase() {
  db.close();
}
