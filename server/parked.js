// Remembers where vehicles are standing in each camera's picture, so a parked
// car stays one quiet record instead of "arriving" again and again.
//
// The place decides. How a parked car looks changes with every headlight, with
// dusk and with the camera's switch to infrared: between two pictures of one
// parked car the re-ID score is typically 0.54, about as high as between two
// different cars (0.35). Its box hardly moves though. So a vehicle in a place
// where one is parked is that vehicle, and only a steady run of pictures that
// look like something else makes it a new one.

import { conflictingPaint, describeView, matchingPaint, vacancyEvidence } from './parking-view.js';

const VEHICLES = new Set(['car', 'truck', 'bus', 'motorcycle', 'bicycle']);
const SAME_PLACE = 0.6; // overlap of the boxes; neighbours measured 0.31 at most
// A lamp post can cut a car in two, and then only its larger half is found.
const PART_INSIDE = 0.85;
const PART_SIZE = 0.45;
const SAME_LOOK = 0.64; // re-ID embedding: 1% of different vehicles reach it
const SAME_OUTLINE = 0.32; // outlines: 1% of different vehicles reach it
// Moments after it was last seen in this place, less will do.
const JUST_SEEN_MS = 30 * 1000;
const LIKE_LOOK = 0.5;
const LIKE_OUTLINE = 0.25;
// The detector draws one car's box in a few different ways (with or without the
// part behind a lamp post). All are kept: following only the newest one let a
// single odd box carry the place away from the car.
const MAX_BOXES = 6;
const NEW_BOX = 0.8;
const MAX_LOOKS = 8; // by day, at night, in infrared, in headlights...
// Seen this many times in one place, a vehicle counts as parked.
export const PARKED_HITS = 3;
// Nothing but pictures of something else for this long, and another one took its
// place. A car waiting with its headlights on can change the look for 40 seconds.
const STRANGERS = 5;
const STRANGER_MS = 60 * 1000;
// Scans further apart than this (camera offline) say nothing about what stayed.
export const CONTINUOUS_MS = 2 * 60 * 1000;
// Only forget a confirmed place after we actually saw the vehicle leave.
export const REMEMBER_MS = 72 * 60 * 60 * 1000;
// Until we have a parked vehicle, the street is not a parking spot. Allow
// for a slow scan interval, but never carry a passing box for minutes.
export const passingWindow = (intervalMs = 4000) => Math.max(JUST_SEEN_MS, intervalMs * 1.25);
// A car pulling into its space stops in a slightly different place each time.
// One seen moments ago, close by and as large, is the same car that moved on:
// on the owner's camera an SUV moved forward behind a pole (overlap 0.52) and
// was taken for a second car.
const MOVED_MS = 3 * 60 * 1000;
const MOVED_OVERLAP = 0.3; // with a similar look
const MOVED_CLOSE = 0.45; // looks need not agree (a pole may cut across it)
const MOVED_SIZE = 0.6;

export const isVehicle = (kind) => VEHICLES.has(kind);

// Boxes are [left, top, width, height] in pixels of the same stream. Zero when
// they are not the same place, otherwise how well they agree.
function samePlace(a, b) {
  const { score, part } = overlap(a, b);
  return score >= SAME_PLACE || part ? score : 0;
}

function overlap(a, b) {
  const w = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
  if (w <= 0 || h <= 0) return { score: 0, part: false };
  const [small, large] = [a[2] * a[3], b[2] * b[3]].sort((x, y) => x - y);
  const score = (w * h) / (small + large - w * h);
  const part = (w * h) / small >= PART_INSIDE && small / large >= PART_SIZE;
  return { score, part };
}

const agrees = (spot, bbox) => Math.max(...spot.boxes.map((box) => samePlace(box, bbox)));

export const unchangedBox = (a, b) => overlap(a, b).score >= NEW_BOX;

// Older databases have only the pictures, not the tracker's state. Three
// visits spread over an evening do not prove anything stood here.
export function parkedFromHistory(pictures, latest, intervalMs) {
  return pictures.length >= PARKED_HITS && pictures.every(({ bbox, seenAt }, i) =>
    samePlace(latest, bbox) && (!i || seenAt - pictures[i - 1].seenAt < passingWindow(intervalMs)));
}

// Both descriptions are stored normalised. Null when they cannot be compared.
function similar(a, b, threshold) {
  if (!a || !b || a.length !== b.length) return null;
  let score = 0;
  for (let i = 0; i < a.length; i += 1) score += a[i] * b[i];
  return score >= threshold;
}

// Like any of the ways it has looked before? With nothing to compare (right
// after a restart there are no outlines yet) trust only confirmed parking.
function looksKnown(spot, item, now) {
  const just = now - spot.seenAt <= JUST_SEEN_MS && spot.hits < PARKED_HITS;
  let compared = false;
  for (const look of spot.looks) {
    const outline = similar(look.outline, item.outline, just ? LIKE_OUTLINE : SAME_OUTLINE);
    const whole = similar(look.embedding, item.embedding, just ? LIKE_LOOK : SAME_LOOK);
    if (outline || whole) return true;
    if (outline !== null || (whole !== null && !item.outline)) compared = true;
  }
  return !compared && spot.hits >= PARKED_HITS;
}

// At least a little like one of the ways it looked; nothing to compare is no.
function looksAlike(spot, item) {
  return spot.looks.some((look) => similar(look.outline, item.outline, LIKE_OUTLINE)
    || similar(look.embedding, item.embedding, LIKE_LOOK));
}

export class ParkedVehicles {
  // `recall(cameraId, now)` gives the vehicles last seen before a restart, newest
  // first, as { objectId, bbox, embedding, seenAt, parked }.
  constructor(recall = () => []) {
    this.recall = recall;
    this.cameras = new Map(); // camera id -> { scan, spots }
  }

  remapMerged(id, merged) {
    for (const camera of this.cameras.values()) {
      let newest = null;
      for (const spot of camera.spots) {
        if (merged.has(spot.objectId)) spot.objectId = id;
        if (spot.objectId === id && (!newest || spot.seenAt > newest.seenAt)) newest = spot;
      }
      camera.spots = camera.spots.filter(spot => spot.objectId !== id || spot === newest);
    }
  }

  beginScan(cameraId, now, intervalMs, found = []) {
    let camera = this.cameras.get(cameraId);
    if (!camera) {
      camera = { scan: 0, spots: [] };
      for (const { parked, embedding, bbox, grid, ...spot } of this.recall(cameraId, now, intervalMs)) {
        // An older vehicle in the same place has since made room for this one.
        if (camera.spots.some((other) => agrees(other, bbox))) continue;
        const view = grid && describeView(Buffer.from(grid, 'base64'));
        camera.spots.push({ ...spot, boxes: [bbox], looks: [{ embedding, view }], view, bbox,
          hits: parked ? PARKED_HITS : 1, scan: -Infinity, strangers: 0 });
      }
      this.cameras.set(cameraId, camera);
    }
    camera.scan += 1;
    camera.visible = found.filter(item => !item.weak && isVehicle(item.kind)).map(item => item.bbox);
    camera.spots = camera.spots.filter(spot => spot.hits < PARKED_HITS
      ? now - spot.seenAt < passingWindow(intervalMs)
      : !spot.departedAt || now - spot.departedAt < REMEMBER_MS);
  }

  // Run only on successfully decoded camera pictures. Check the middle of
  // the space for obstructions, including people and weak vehicle detections.
  checkVacancies(cameraId, found, now, interval, viewAt, persist) {
    const camera = this.cameras.get(cameraId);
    for (const spot of camera.spots) {
      if (spot.hits < PARKED_HITS || spot.departedAt || !spot.view) continue;
      const [x, y, w, h] = spot.bbox;
      const centre = [x + w / 4, y + h / 4, w / 2, h / 2];
      if (!viewAt || spot.scan === camera.scan || found.some(item => overlap(centre, item.bbox).score > 0)) {
        spot.empty = null;
        continue;
      }
      spot.empty = vacancyEvidence(spot.view, viewAt(spot.bbox), spot.empty, now, Math.max(12000, interval * 2));
      if (spot.empty?.count >= 5 && now - spot.empty.first >= 45000) {
        persist(spot.objectId, { cameraId, bbox: spot.bbox, parked: true, departedAt: now,
          grid: spot.view.grid.toString('base64') });
        spot.departedAt = now;
        spot.empty = null;
      }
    }
  }

  nearest(cameraId, bbox) {
    let best = null;
    for (const spot of this.cameras.get(cameraId).spots) {
      const score = agrees(spot, bbox);
      if (score && (!best || score > best.score)) best = { spot, score };
    }
    return best && best.spot;
  }

  // A vehicle too unsure to record still shows that the parked one is there.
  stillThere(cameraId, item, now) {
    const spot = this.nearest(cameraId, item.bbox);
    if (spot && spot.hits >= PARKED_HITS && !spot.departedAt) spot.seenAt = now;
  }

  // Vehicles parked in view of this camera right now.
  standing(cameraId, now) {
    return this.cameras.get(cameraId).spots
      .filter((spot) => spot.hits >= PARKED_HITS && !spot.departedAt && now - spot.seenAt < CONTINUOUS_MS)
      .map((spot) => spot.objectId);
  }

  departed(cameraId, objectId) {
    return this.cameras.get(cameraId).spots.some(s => s.objectId === objectId && s.departedAt);
  }

  // Only track the same stay here. Once the space was empty, use the normal
  // identity search across all vehicles, with no advantage for parking here.
  match(cameraId, item, now) {
    const spot = this.nearest(cameraId, item.bbox);
    if (!spot) return this.moved(cameraId, item, now);
    if (spot.departedAt) return null;
    const { scan } = this.cameras.get(cameraId);
    const conflict = conflictingPaint(spot.view, item.view);
    const known = !conflict && (looksKnown(spot, item, now) || spot.looks.some(l => matchingPaint(l.view, item.view)));
    const parked = spot.hits >= PARKED_HITS;
    if (!known && !parked) return null;
    const away = now - spot.seenAt;
    // A reflection or a passing car in front of an occupied bay must not
    // replace its reference or start a second visit.
    if (conflict && !spot.strangers && away < CONTINUOUS_MS) {
      spot.seenAt = now;
      return { obscured: true };
    }
    if (known) spot.strangers = 0;
    else if (away >= CONTINUOUS_MS) Object.assign(spot, { strangers: 1, strangerScan: scan, strangeSince: now });
    else if (spot.strangers && spot.strangerScan !== scan) {
      spot.strangers += 1;
      spot.strangerScan = scan;
    }
    if (spot.strangers >= STRANGERS && now - spot.strangeSince >= STRANGER_MS) return null;
    return { objectId: spot.objectId };
  }

  // A vehicle seen moments ago close to here, and not in this picture, that
  // has simply moved a little.
  moved(cameraId, item, now) {
    const camera = this.cameras.get(cameraId);
    let best = null;
    for (const spot of camera.spots) {
      if (spot.departedAt || spot.scan === camera.scan || now - spot.seenAt > MOVED_MS) continue;
      if (conflictingPaint(spot.view, item.view)) continue;
      if (camera.visible.some(box => box !== item.bbox && agrees(spot, box))) continue;
      for (const box of spot.boxes) {
        const { score } = overlap(box, item.bbox);
        const [small, large] = [box[2] * box[3], item.bbox[2] * item.bbox[3]].sort((x, y) => x - y);
        if (small / large < MOVED_SIZE) continue;
        const painted = score >= 0.15 && now - spot.seenAt <= JUST_SEEN_MS
          && Math.abs(box[2] / box[3] - item.bbox[2] / item.bbox[3]) < 0.4
          && spot.looks.some(l => matchingPaint(l.view, item.view));
        if (!painted && (spot.hits < PARKED_HITS || score < MOVED_OVERLAP ||
          (score < MOVED_CLOSE && !looksAlike(spot, item)))) continue;
        if (!best || score > best.score) best = { spot, score };
      }
    }
    return best ? { objectId: best.spot.objectId, moved: true } : null;
  }

  remember(cameraId, objectId, item, now, moved = false) {
    const camera = this.cameras.get(cameraId);
    const here = (spot) => agrees(spot, item.bbox) > 0;
    // Even a correctly identified return must earn its own parking history.
    const known = camera.spots.find((spot) => !spot.departedAt && spot.objectId === objectId && (moved || here(spot)));
    if (known && moved) {
      // Keep the vehicle's earlier views, but release the old position.
      known.boxes = [item.bbox];
      known.strangers = 0;
      if (known.hits < PARKED_HITS) known.hits = 0;
    }
    // Anything else remembered in this place has gone, and so has this vehicle
    // from any other place, unless it was seen there in this same scan.
    camera.spots = camera.spots.filter((spot) => spot === known
      || (!here(spot) && (spot.objectId !== objectId || spot.scan === camera.scan)));
    const recognised = !known || looksKnown(known, item, now);
    const spot = known || { objectId, boxes: [item.bbox], looks: [], hits: 0, scan: -Infinity, strangers: 0 };
    if (!known) camera.spots.push(spot);
    if (spot.scan !== camera.scan) spot.hits += 1;
    Object.assign(spot, { scan: camera.scan, seenAt: now, departedAt: null, empty: null });
    if (spot.strangers) return; // not sure yet that this is the same vehicle
    if (recognised && !spot.boxes.some((box) => unchangedBox(box, item.bbox))) {
      spot.boxes = [...spot.boxes, item.bbox];
      if (spot.boxes.length > MAX_BOXES) spot.boxes.splice(1, 1); // the first one stays
    }
    // Keep each distinct way it looks.
    const look = { embedding: item.embedding, outline: item.outline, view: item.view };
    const same = (l) => similar(l.outline, look.outline, SAME_OUTLINE)
      ?? (!look.outline && similar(l.embedding, look.embedding, SAME_LOOK));
    if (!spot.looks.some(same)) spot.looks = [look, ...spot.looks].slice(0, MAX_LOOKS);
    if (item.view?.clear || !spot.view) {
      spot.view = item.view;
      spot.bbox = item.bbox;
    }
    return { cameraId, bbox: spot.bbox, parked: spot.hits >= PARKED_HITS,
      grid: spot.view?.grid.toString('base64') };
  }
}
