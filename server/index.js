import express from 'express';
import session from 'express-session';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSettings, getCameras, saveCameras } from './store.js';
import { isSetupComplete, requireAuth, requireAdmin } from './auth.js';
import { createSessionStore } from './sessionStore.js';
import { registerAccountRoutes } from './accounts.js';
import {
  adminId, listUsers, getUser, closeUsers,
  needsNonAdminCleanup, markNonAdminCleanupDone, listNonAdminIds, deleteUsers,
} from './users.js';
import { assertCameraAllowed } from './guard.js';
import { config } from './config.js';
import {
  printStatus, forgetPrinter, stopPrinters, testPrinterCamera, claimTest, relayConfigure, relayForget,
} from './printers.js';
import { streams, STREAM_DIR, probe } from './streams.js';
import { validateCamera, publicCamera, gridUrl, hdUrl, migrateTestCameraUrls } from './cameras.js';
import { detection } from './detection.js';
import { savedFaceEmbedding } from './detector.js';
import { ALERT_CLIP_DIR, removeAlertClip, cleanOrphanClips } from './clips.js';
import { registerCardRoutes } from './card.js';
import { registerStillRoutes, forgetStill } from './stills.js';
import { startArchiveJob, listArchives, extractArchive, archiveClipPath } from './archives.js';
import {
  SNAPSHOT_DIR, setSetting, listObjects, getObject, renameObject, deleteObject,
  setObjectArchived, listObjectEvents, getObjectDetails, updateObjectDetails, separateFace,
  listSightings, listAlerts, getAlert, ackAlerts, cleanupSnapshots,
  consolidateAlerts, pruneOldAlerts, closeDatabase, ownsSnapshot,
  listBuildings, createBuilding, createRoom, updateRoomLayout, updateBuildingLayout, setBuildingGround,
  renameBuilding, renameRoom, deleteRoom, resolveCameraPlacement, setCameraPlacement,
  deleteCameraPlacement, getCameraPlacements, updateCameraMarker,
  ensureCameraPlacements, deleteOwnerData,
  listZones, createZone, updateZone, deleteZone, getZone,
} from './database.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8080);
// Localhost only by default. Set HOST=0.0.0.0 to view from other devices on your LAN.
const HOST = process.env.HOST || '127.0.0.1';

// Set TRUST_PROXY=1 when an HTTPS reverse proxy on this machine (e.g. Caddy)
// sits in front. The login lockout then sees each visitor's real address
// instead of the proxy's, and the session cookie is marked Secure.
const BEHIND_PROXY = process.env.TRUST_PROXY === '1';

const app = express();
app.disable('x-powered-by');
if (BEHIND_PROXY) app.set('trust proxy', 'loopback');
app.use(express.json({ limit: '32kb' }));
app.use(express.urlencoded({ extended: false, limit: '32kb' }));

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; media-src 'self' blob:; worker-src 'self' blob:; img-src 'self' data:; style-src 'self'; script-src 'self'",
  });
  next();
});

app.use(session({
  name: 'securecam.sid',
  secret: getSettings().sessionSecret,
  resave: false,
  saveUninitialized: false,
  store: createSessionStore(),
  // "lax" rather than "strict": the session has to survive coming back from
  // Google's sign-in page and arriving from a link in an email.
  cookie: { httpOnly: true, sameSite: 'lax', secure: BEHIND_PROXY, maxAge: 12 * 60 * 60 * 1000 },
}));

// ---------- public routes ----------
const publicDir = path.join(ROOT, 'public');
registerAccountRoutes(app, publicDir);

// Send first-time visitors to setup before anything else.
app.use((req, res, next) => {
  if (!isSetupComplete() && !req.path.startsWith('/api/')) return res.redirect('/setup.html');
  next();
});

// ---------- authenticated routes ----------
app.use(requireAuth);

app.use('/vendor/hls.js', express.static(path.join(ROOT, 'node_modules/hls.js/dist')));
// Three.js draws the 3D building layout (public/plan3d.js). It is two large
// files that only change when the package is updated, so browsers may keep them.
app.use('/vendor/three', express.static(path.join(ROOT, 'node_modules/three/build'), { maxAge: '7d' }));
// Each fetch marks the stream as watched so idle HD streams can be stopped.
// Stream folders are named <cameraId>_<variant>; only the camera's owner gets in.
app.use('/streams', (req, res, next) => {
  const key = req.path.split('/')[1] || '';
  if (!findCamera(key.replace(/_[a-z-]+$/, ''), req)) return res.status(404).end();
  streams.touch(key);
  next();
}, express.static(STREAM_DIR, {
  setHeaders: (res) => res.set('Cache-Control', 'no-store'),
}));
app.use(express.static(publicDir));

app.get('/api/me', (req, res) => {
  const isAdmin = req.actualUser.role === 'admin';
  res.json({
    user: req.user.name,
    role: req.user.role,
    isAdmin,
    viewingId: req.user.id,
    viewingName: req.user.name,
    viewingAsSelf: !req.viewingId,
    // A printer's camera sits at a private address, so on a public server
    // only the admin may add one (guard.js).
    canAddPrinter: isAdmin || !config.restrictCameraHosts,
    accounts: isAdmin ? listUsers() : null,
  });
});

// An admin picks a sub-account here. The choice lives in the session, so every
// later API and stream request sees that account's data, not the admin's.
app.put('/api/accounts/view', requireAdmin, (req, res) => {
  const raw = req.body?.userId;
  if (raw === null || raw === '' || raw === 0 || raw === 'self') {
    delete req.session.viewAs;
    return res.json({ viewingId: req.actualUser.id });
  }
  const target = getUser(Number(raw));
  if (!target) return res.status(404).json({ error: 'Account not found' });
  req.session.viewAs = target.id;
  res.json({ viewingId: target.id, viewingName: target.name });
});

// ----- building / room placement -----
// Buildings and rooms belong to the account that created them.
app.get('/api/placements', (req, res) => res.json({ buildings: listBuildings(req.user.id) }));

app.post('/api/buildings', (req, res) => {
  try {
    res.status(201).json(createBuilding(req.body?.name, req.user.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/buildings/:id', (req, res) => {
  try {
    const building = renameBuilding(req.params.id, req.user.id, req.body?.name);
    if (!building) return res.status(404).json({ error: 'Building not found' });
    res.json(building);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Only the black building outline resizes; rooms and the grass stay put.
app.put('/api/buildings/:id/layout', (req, res) => {
  try {
    const layout = updateBuildingLayout(req.params.id, req.user.id, req.body || {});
    if (!layout) return res.status(404).json({ error: 'Building not found' });
    res.json(layout);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/buildings/:id/ground', (req, res) => {
  try {
    const building = setBuildingGround(req.params.id, req.user.id, req.body?.ground);
    if (!building) return res.status(404).json({ error: 'Building not found' });
    res.json(building);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/buildings/:id/rooms', (req, res) => {
  try {
    res.status(201).json(createRoom(req.params.id, req.body?.name, req.user.id));
  } catch (err) {
    res.status(err.message === 'Building not found' ? 404 : 400).json({ error: err.message });
  }
});

app.put('/api/rooms/:id', (req, res) => {
  try {
    const room = renameRoom(req.params.id, req.user.id, req.body?.name);
    if (!room) return res.status(404).json({ error: 'Room not found' });
    res.json(room);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/rooms/:id', (req, res) => {
  try {
    const room = deleteRoom(req.params.id, req.user.id);
    if (!room) return res.status(404).json({ error: 'Room not found' });
    res.json(room);
  } catch (err) {
    const status = /camera/i.test(err.message) ? 409 : 400;
    res.status(status).json({ error: err.message });
  }
});

// Drag positions and resized corners are persisted per room, never globally.
app.put('/api/rooms/:id/layout', (req, res) => {
  const values = [req.body?.x, req.body?.y, req.body?.w, req.body?.h].map(Number);
  if (!values.every(Number.isFinite)) {
    return res.status(400).json({ error: 'Room position must be numeric' });
  }
  const layout = updateRoomLayout(req.params.id, req.user.id, req.body);
  if (!layout) return res.status(404).json({ error: 'Room not found' });
  res.json(layout);
});

function viewCamera(cam, placements) {
  const map = placements || getCameraPlacements();
  const place = map.get(cam.id) || {};
  return publicCamera(cam, {
    status: streams.status(cam.id, 'grid'),
    ...(cam.type === 'bambu' ? { print: printStatus(cam) } : {}),
    buildingId: place.buildingId || null,
    buildingName: place.buildingName || null,
    roomId: place.roomId || null,
    roomName: place.outside ? 'Outside' : (place.roomName || null),
    outside: Boolean(place.outside),
    marker: {
      x: place.cameraX ?? 50,
      y: place.cameraY ?? 50,
      rotation: place.rotation ?? 0,
    },
  });
}

// Every account only ever sees and changes its own cameras.
function ownCameras(req) {
  return getCameras().filter((c) => c.ownerId === req.user.id);
}

function findCamera(id, req) {
  return ownCameras(req).find((c) => c.id === id);
}

// A printer behind a relay: the relay does the pulling, so the access code is
// handed to it and taken out of what is about to be saved here. If the relay
// cannot be told, nothing is saved (the error says what to do).
async function handCodeToRelay(validated, before = null) {
  if (validated.type !== 'bambu' || !validated.relay) return;
  // Renaming the camera or turning it off must work while the relay is off.
  const same = before?.type === 'bambu' && before.relay === validated.relay && before.host === validated.host
    && (before.serial || '') === (validated.serial || '') && !validated.accessCode;
  if (!same) await relayConfigure(validated, validated.accessCode);
  delete validated.accessCode;
}

function cameraNameTaken(name, req, exceptId = null) {
  const wanted = name.trim().toLowerCase();
  return ownCameras(req).some((cam) => cam.id !== exceptId && cam.name.toLowerCase() === wanted);
}

app.get('/api/cameras', (req, res) => {
  const placements = getCameraPlacements();
  res.json(ownCameras(req).map((cam) => viewCamera(cam, placements)));
});

// Check a camera's settings before saving: connects and reports what it sends.
app.post('/api/cameras/test', async (req, res) => {
  const body = req.body || {};
  let cam;
  try {
    cam = validateCamera(body, body.id ? findCamera(body.id, req) : undefined);
    await assertCameraAllowed(cam, req.user, 0, req.actualUser);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  if (cam.type === 'bambu') {
    let release;
    try { release = claimTest(req.actualUser.id); } catch (err) { return res.status(429).json({ error: err.message }); }
    try {
      const printer = await testPrinterCamera(cam);
      // Only how it went is logged: never the address or the access code.
      console.log(`Printer test: camera ${printer.video.ok ? 'ok' : printer.video.code}, status ${printer.status ? (printer.status.ok ? 'ok' : printer.status.code) : 'not asked'}`);
      return res.json({ printer });
    } finally {
      release();
    }
  }
  const check = (url) => (url ? probe(url).catch((err) => ({ error: err.message })) : null);
  const [grid, hd] = await Promise.all([check(gridUrl(cam)), check(hdUrl(cam))]);
  res.json({ grid, hd });
});

app.post('/api/cameras', async (req, res) => {
  try {
    const validated = validateCamera(req.body || {});
    if (cameraNameTaken(validated.name, req)) throw new Error('A camera with that name already exists');
    await assertCameraAllowed({ ...validated }, req.user, ownCameras(req).length + 1, req.actualUser);
    await handCodeToRelay(validated);
    const placement = resolveCameraPlacement(req.body || {}, null, req.user.id);
    const cam = { id: crypto.randomUUID(), ownerId: req.user.id, ...validated, ...placement };
    const cameras = getCameras();
    cameras.push(cam);
    saveCameras(cameras);
    setCameraPlacement(cam.id, placement);
    if (cam.enabled) streams.startCamera(cam);
    res.status(201).json(viewCamera(cam));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/cameras/:id', async (req, res) => {
  if (!findCamera(req.params.id, req)) return res.status(404).json({ error: 'Camera not found' });
  try {
    const before = findCamera(req.params.id, req);
    const validated = validateCamera(req.body || {}, before);
    if (cameraNameTaken(validated.name, req, before.id)) throw new Error('A camera with that name already exists');
    await assertCameraAllowed({ ...validated }, req.user, 0, req.actualUser);
    await handCodeToRelay(validated, before);
    const previousPlacement = getCameraPlacements().get(before.id) || {};
    const placement = resolveCameraPlacement(req.body || {}, previousPlacement, req.user.id);
    placement.cameraX = previousPlacement.cameraX;
    placement.cameraY = previousPlacement.cameraY;
    placement.rotation = previousPlacement.rotation;
    const cam = { id: before.id, ownerId: before.ownerId, ...validated, ...placement };
    // Re-read after the await: another request may have saved in between.
    const cameras = getCameras();
    const idx = cameras.findIndex((c) => c.id === cam.id);
    if (idx === -1) return res.status(404).json({ error: 'Camera not found' });
    cameras[idx] = cam;
    saveCameras(cameras);
    setCameraPlacement(cam.id, placement);
    forgetStill(cam.id); // it may now be pointed at another camera
    forgetPrinter(cam.id);
    // A relay that is no longer used must not be left holding the access code.
    if (before.type === 'bambu' && before.relay && before.relay !== cam.relay) relayForget(before);
    if (cam.enabled) streams.startCamera(cam); else streams.stopCamera(cam.id);
    res.json(viewCamera(cam));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Dragging or rotating a floor-plan marker is a tiny, frequent write.
app.put('/api/cameras/:id/marker', (req, res) => {
  if (!findCamera(req.params.id, req)) return res.status(404).json({ error: 'Camera not found' });
  try {
    const marker = updateCameraMarker(req.params.id, req.user.id, req.body || {});
    if (!marker) return res.status(404).json({ error: 'Camera placement not found' });
    res.json(marker);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/cameras/:id', (req, res) => {
  if (!findCamera(req.params.id, req)) return res.status(404).json({ error: 'Camera not found' });
  const gone = findCamera(req.params.id, req);
  const next = getCameras().filter((c) => c.id !== req.params.id);
  streams.stopCamera(req.params.id);
  saveCameras(next);
  deleteCameraPlacement(req.params.id);
  forgetStill(req.params.id);
  // The access code goes with the camera: from the file just saved, and from
  // the relay if one was holding it.
  forgetPrinter(gone.id);
  if (gone.type === 'bambu' && gone.relay) relayForget(gone);
  res.json({ ok: true });
});

app.post('/api/cameras/:id/restart', (req, res) => {
  const cam = findCamera(req.params.id, req);
  if (!cam) return res.status(404).json({ error: 'Camera not found' });
  streams.startCamera(cam);
  res.json(viewCamera(cam));
});

// Start (or join) the full-quality stream for a viewer and wait until it's playable.
app.post('/api/cameras/:id/hd', async (req, res) => {
  const cam = findCamera(req.params.id, req);
  if (!cam) return res.status(404).json({ error: 'Camera not found' });
  if (!cam.enabled) return res.status(409).json({ error: 'Camera is disabled' });
  const variant = await streams.hdVariantFor(cam, Boolean(req.body?.hevc));
  if (!variant) return res.status(404).json({ error: 'This camera has no separate HD stream' });
  const { key } = streams.ensure(cam, variant);
  if (await streams.waitLive(key, 20_000)) {
    return res.json({ src: `/streams/${key}/index.m3u8`, variant, audio: await streams.hasAudio(cam) });
  }
  const { lastError } = streams.status(cam.id, variant);
  res.status(504).json({ error: lastError || 'HD stream took too long to start' });
});

// ---------- SD card and camera controls ----------
registerCardRoutes(app, findCamera);

// ---------- small pictures beside the main feed ----------
registerStillRoutes(app, findCamera, getCameras().map((c) => c.id));

// ---------- zones ----------
app.get('/api/cameras/:id/zones', (req, res) => {
  if (!findCamera(req.params.id, req)) return res.status(404).json({ error: 'Camera not found' });
  res.json(listZones(req.user.id, req.params.id));
});

app.post('/api/cameras/:id/zones', (req, res) => {
  if (!findCamera(req.params.id, req)) return res.status(404).json({ error: 'Camera not found' });
  try {
    res.status(201).json(createZone(req.params.id, req.user.id, req.body || {}));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put('/api/zones/:id', (req, res) => {
  if (!getZone(req.params.id, req.user.id)) return res.status(404).json({ error: 'Zone not found' });
  try {
    const zone = updateZone(req.params.id, req.user.id, req.body || {});
    if (!zone) return res.status(404).json({ error: 'Zone not found' });
    res.json(zone);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/zones/:id', (req, res) => {
  if (!getZone(req.params.id, req.user.id)) return res.status(404).json({ error: 'Zone not found' });
  deleteZone(req.params.id, req.user.id);
  res.json({ ok: true });
});

// ---------- detection / database ----------
app.get('/api/detection/status', (req, res) => res.json(detection.status(req.user.id)));

// Detection settings apply to the whole server, so only the admin changes them.
app.post('/api/detection/settings', requireAdmin, (req, res) => {
  const body = req.body || {};
  if (typeof body.enabled === 'boolean') detection.enabled = body.enabled;
  if (body.intervalMs !== undefined) {
    const ms = Number(body.intervalMs);
    if (!Number.isFinite(ms) || ms < 1000 || ms > 60_000) {
      return res.status(400).json({ error: 'Interval must be between 1000 and 60000 ms' });
    }
    setSetting('detection.intervalMs', ms);
    detection.restart();
  }
  for (const [key, field, min, max] of [
    ['detection.sightingGapMs', 'sightingGapMs', 1000, 3_600_000],
    ['detection.alertCooldownMs', 'alertCooldownMs', 1000, 3_600_000],
  ]) {
    if (body[field] === undefined) continue;
    const ms = Number(body[field]);
    if (!Number.isFinite(ms) || ms < min || ms > max) {
      return res.status(400).json({ error: `${field} must be between ${min} and ${max} ms` });
    }
    setSetting(key, ms);
  }
  res.json(detection.status(req.user.id));
});

app.get('/api/objects', (req, res) => {
  const kind = typeof req.query.kind === 'string' ? req.query.kind : null;
  res.json(listObjects(req.user.id, kind, req.query.all === '1', req.query.archived === '1'));
});

// Objects, sightings, alerts, snapshots and clips belong to one account.
app.use('/api/objects/:id', (req, res, next) => {
  if (!getObject(req.params.id, req.user.id)) return res.status(404).json({ error: 'Object not found' });
  next();
});

app.patch('/api/objects/:id', (req, res) => {
  try {
    const body = req.body || {};
    // Notes have a separate endpoint so editing them never triggers a merge.
    if (typeof body.name === 'string' && !body.archived) {
      const saved = renameObject(req.params.id, body.name, req.user.id);
      detection.remapMerged(saved.id, saved.mergedIds);
      return res.json(saved);
    }
    res.json(getObject(req.params.id, req.user.id));
  } catch (err) {
    res.status(err.message === 'Object not found' ? 404 : 400).json({ error: err.message });
  }
});

app.post('/api/objects/:id/archive', (req, res) => {
  try {
    res.json(setObjectArchived(req.params.id, req.user.id, req.body?.archived !== false));
  } catch (err) {
    res.status(err.message === 'Object not found' ? 404 : 400).json({ error: err.message });
  }
});

app.get('/api/objects/:id/details', (req, res) => {
  const details = getObjectDetails(req.user.id, req.params.id);
  if (!details) return res.status(404).json({ error: 'Object not found' });
  res.json(details);
});

app.patch('/api/objects/:id/details', (req, res) => {
  const notes = req.body?.notes;
  if (typeof notes !== 'string' || notes.length > 240) {
    return res.status(400).json({ error: 'Notes must be text up to 240 characters.' });
  }
  // The account check above applies here too. Only notes can be edited.
  updateObjectDetails(req.params.id, { notes }, req.user.id);
  res.json(getObjectDetails(req.user.id, req.params.id));
});

app.post('/api/objects/:id/sightings/:sightingId/separate', async (req, res) => {
  const sightingId = Number(req.params.sightingId);
  if (!Number.isSafeInteger(sightingId) || sightingId < 1) return res.status(400).json({ error: 'Invalid sighting.' });
  try {
    const updated = await separateFace(req.user.id, req.params.id, sightingId, savedFaceEmbedding);
    if (!updated) return res.status(404).json({ error: 'This sighting is no longer on this person.' });
    res.json(updated);
  } catch {
    res.status(503).json({ error: 'Could not separate this face. No changes were made. Please try again.' });
  }
});

app.delete('/api/objects/:id', (req, res) => {
  try {
    const { snapshots, clips } = deleteObject(req.params.id);
    for (const name of snapshots) {
      if (!/^[\w-]+\.jpg$/i.test(name)) continue;
      try { fs.unlinkSync(path.join(SNAPSHOT_DIR, name)); } catch { /* already gone */ }
    }
    for (const name of clips) {
      if (!/^\d+(-\d+)?\.mp4$/i.test(name)) continue;
      try { fs.unlinkSync(path.join(ALERT_CLIP_DIR, name)); } catch { /* already gone */ }
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(err.message === 'Object not found' ? 404 : 400).json({ error: err.message });
  }
});

app.get('/api/objects/:id/sightings', (req, res) => {
  res.json(listSightings({ ownerId: req.user.id, objectId: req.params.id, limit: req.query.limit }));
});

app.get('/api/sightings', (req, res) => {
  res.json(listSightings({
    ownerId: req.user.id,
    objectId: typeof req.query.objectId === 'string' ? req.query.objectId : null,
    cameraId: typeof req.query.cameraId === 'string' ? req.query.cameraId : null,
    kind: typeof req.query.kind === 'string' ? req.query.kind : null,
    since: typeof req.query.since === 'string' ? req.query.since : null,
    until: typeof req.query.until === 'string' ? req.query.until : null,
    limit: req.query.limit,
  }));
});

app.get('/api/object-events', (req, res) => {
  res.json(listObjectEvents({
    ownerId: req.user.id,
    objectId: typeof req.query.objectId === 'string' ? req.query.objectId : null,
    limit: req.query.limit,
  }));
});

app.get('/api/alerts', (req, res) => {
  res.json(listAlerts({ ownerId: req.user.id, since: req.query.since, limit: req.query.limit }));
});

app.post('/api/alerts/ack', (req, res) => {
  const all = req.body?.all === true;
  res.json({ changed: ackAlerts(req.user.id, req.body?.ids, all) });
});

app.get('/api/alerts/:id/clip', (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid alert' });
  const alert = getAlert(req.params.id, req.user.id);
  if (!alert?.clip || !/^\d+(-\d+)?\.mp4$/i.test(alert.clip)) {
    return res.status(404).json({ error: 'Clip not available' });
  }
  res.set('Cache-Control', 'no-store');
  res.sendFile(alert.clip, { root: ALERT_CLIP_DIR }, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: 'Clip not available' });
  });
});

// Archives bundle every account's alert clips into one file per day, so until
// they are split per account only the admin can browse them. Other accounts
// simply have none.
app.get('/api/alert-archives', (req, res) => {
  res.json(req.user.role === 'admin' ? listArchives() : []);
});

app.post('/api/alert-archives/:date/extract', requireAdmin, (req, res) => {
  try {
    res.json(extractArchive(req.params.date));
  } catch (err) {
    res.status(err.message === 'Archive not found' ? 404 : 400).json({ error: err.message });
  }
});

app.get('/api/alert-archives/:date/clip/:name', requireAdmin, (req, res) => {
  let file;
  try {
    file = archiveClipPath(req.params.date, req.params.name);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  if (!file) return res.status(404).json({ error: 'Archived clip not found' });
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.basename(file), { root: path.dirname(file) }, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: 'Archived clip not found' });
  });
});

app.get('/api/snapshots/:file', (req, res) => {
  const name = req.params.file;
  if (!/^[\w-]+\.jpg$/i.test(name)) return res.status(400).json({ error: 'Invalid snapshot name' });
  if (!ownsSnapshot(req.user.id, name)) return res.status(404).json({ error: 'Snapshot not found' });
  res.set('Cache-Control', 'no-store');
  res.sendFile(name, { root: SNAPSHOT_DIR }, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: 'Snapshot not found' });
  });
});

// ---------- boot ----------
function cleanupAlerts() {
  const grouped = consolidateAlerts();
  const expired = pruneOldAlerts();
  const clips = new Set([...grouped.clips, ...expired.clips]);
  for (const name of clips) removeAlertClip(name);
  if (grouped.alerts || expired.alerts || clips.size) {
    console.log(`Alerts: folded ${grouped.alerts} repeats, expired ${expired.alerts}, removed ${clips.size} clips`);
  }
}

const snapshotCleanup = cleanupSnapshots();
if (snapshotCleanup.deduped || snapshotCleanup.orphans) {
  console.log(`Snapshots: removed ${snapshotCleanup.deduped} duplicates and ${snapshotCleanup.orphans} unused files`);
}
// One-time cleanup: delete the existing non-admin accounts and everything they
// own before cameras are loaded or streams are started. Later accounts are kept.
if (needsNonAdminCleanup()) {
  const removedUserIds = listNonAdminIds();
  if (removedUserIds.length) {
    const before = getCameras();
    for (const cam of before.filter((item) => removedUserIds.includes(item.ownerId))) {
      streams.stopCamera(cam.id);
      if (fs.existsSync(STREAM_DIR)) {
        for (const entry of fs.readdirSync(STREAM_DIR)) {
          if (entry.startsWith(`${cam.id}_`)) {
            fs.rmSync(path.join(STREAM_DIR, entry), { recursive: true, force: true });
          }
        }
      }
    }
    saveCameras(before.filter((item) => !removedUserIds.includes(item.ownerId)));
    const removedFiles = [];
    for (const id of removedUserIds) removedFiles.push(deleteOwnerData(id));
    deleteUsers(removedUserIds);
    for (const name of removedFiles.flatMap((files) => files.snapshots)) {
      fs.rmSync(path.join(SNAPSHOT_DIR, path.basename(name)), { force: true });
    }
    for (const name of removedFiles.flatMap((files) => files.clips)) {
      removeAlertClip(path.basename(name));
    }
    console.log(`Accounts: removed ${removedUserIds.length} non-admin account${removedUserIds.length === 1 ? '' : 's'} and their data`);
  }
  markNonAdminCleanupDone();
}

// Cameras saved before accounts existed belong to the admin. This has to
// happen before placements are filled in, which are created per owner.
let cameras = getCameras();
const admin = adminId();
if (admin !== null && cameras.some((c) => c.ownerId === undefined)) {
  cameras = cameras.map((c) => (c.ownerId === undefined ? { ...c, ownerId: admin } : c));
  saveCameras(cameras);
}
// Older loop cameras used clip:// filenames. Give them the same short test://
// URLs as the other sample feeds so they can be added again from the dialog.
const urlMigration = migrateTestCameraUrls(cameras);
if (urlMigration.changed) {
  cameras = urlMigration.cameras;
  saveCameras(cameras);
  console.log(`Cameras: changed ${urlMigration.changed} loop URL(s) to test:// aliases`);
}
const placementMigration = ensureCameraPlacements(cameras);
if (placementMigration.fabricated && placementMigration.added) {
  console.log(`Placement: created ${placementMigration.building.name} / Default Room for ${placementMigration.added} existing camera(s)`);
}
cleanupAlerts();
cleanOrphanClips();
setInterval(cleanupAlerts, 60 * 60 * 1000).unref();
startArchiveJob();
for (const cam of cameras) if (cam.enabled) streams.startCamera(cam);
detection.start();

const server = app.listen(PORT, HOST, () => {
  console.log(`SecureCam running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
});

// If the port is taken, another copy is already serving. Quit instead of
// lingering as a second set of ffmpeg processes writing into the same folders.
server.on('error', (err) => {
  console.error(`Could not listen on ${HOST}:${PORT}: ${err.code || err.message}`);
  detection.stop();
  streams.stopAll();
  process.exit(1);
});

function shutdown() {
  detection.stop();
  streams.stopAll();
  stopPrinters();
  server.close(() => {
    closeDatabase();
    closeUsers();
    process.exit(0);
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
