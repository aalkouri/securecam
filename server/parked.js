// Remembers where vehicles are standing in each camera's picture, so a parked
// car stays one quiet record instead of "arriving" again and again.
//
// Appearance alone cannot do this. Measured on sample footage, the re-ID score
// of one stationary vehicle drops to about 0.5 from one second to the next, and
// lower when a camera switches to infrared, while recognition needs 0.80. Its
// box hardly moves though. So: same place = same vehicle, and appearance is only
// used to notice that a different one has taken the place.

const VEHICLES = new Set(['car', 'truck', 'bus', 'motorcycle', 'bicycle']);
const SAME_PLACE = 0.6; // overlap of the boxes; neighbours measured 0.31 at most
const SAME_LOOK = 0.5; // different vehicles measured 0.52 at most, usually 0.2-0.3
// Seen this many times in one place, a vehicle counts as parked. It may then
// change its look at once (headlights, infrared) as long as it stays in view.
const PARKED_HITS = 3;
const IN_VIEW_SCANS = 3;
// Scans further apart than this (camera offline) say nothing about what stayed.
export const CONTINUOUS_MS = 2 * 60 * 1000;
// Missed for less than this, it never left: detection skips parked cars for a
// while at night or behind passing traffic.
const AWAY_MS = 10 * 60 * 1000;
// Back in its place after longer, it is the same vehicle returning.
const REMEMBER_MS = 12 * 60 * 60 * 1000;

export const isVehicle = (kind) => VEHICLES.has(kind);

// Boxes are [left, top, width, height] in pixels of the same stream.
function overlap(a, b) {
  const w = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
  if (w <= 0 || h <= 0) return 0;
  return (w * h) / (a[2] * a[3] + b[2] * b[3] - w * h);
}

// Embeddings are stored normalised. Without both there is nothing to compare,
// so only the place counts.
function looksSame(a, b) {
  if (!a || !b || a.length !== b.length) return true;
  let score = 0;
  for (let i = 0; i < a.length; i += 1) score += a[i] * b[i];
  return score >= SAME_LOOK;
}

export class ParkedVehicles {
  // `recall(cameraId, now)` gives the vehicles last seen before a restart, as
  // { objectId, bbox, embedding, seenAt }.
  constructor(recall = () => []) {
    this.recall = recall;
    this.cameras = new Map(); // camera id -> { scan, spots }
  }

  beginScan(cameraId, now) {
    let camera = this.cameras.get(cameraId);
    if (!camera) {
      camera = { scan: 0, spots: this.recall(cameraId, now).map((spot) => ({ ...spot, hits: 1, scan: -Infinity })) };
      this.cameras.set(cameraId, camera);
    }
    camera.scan += 1;
    // Passing traffic is forgotten soon, parked vehicles later.
    camera.spots = camera.spots.filter((spot) => now - spot.seenAt
      < (spot.hits >= PARKED_HITS ? REMEMBER_MS : AWAY_MS));
  }

  // Which known vehicle stands where this one was detected? `stayed` tells
  // whether it was there all along. Null when it is not a known parked vehicle.
  match(cameraId, item, now) {
    const { scan, spots } = this.cameras.get(cameraId);
    let best = null;
    for (const spot of spots) {
      const score = overlap(spot.bbox, item.bbox);
      if (score < SAME_PLACE || (best && score <= best.score)) continue;
      const inView = spot.hits >= PARKED_HITS && scan - spot.scan <= IN_VIEW_SCANS
        && now - spot.seenAt <= CONTINUOUS_MS;
      if (inView || looksSame(spot.embedding, item.embedding)) best = { spot, score };
    }
    return best && { objectId: best.spot.objectId, stayed: now - best.spot.seenAt < AWAY_MS };
  }

  remember(cameraId, objectId, item, now) {
    const camera = this.cameras.get(cameraId);
    const here = (spot) => overlap(spot.bbox, item.bbox) >= SAME_PLACE;
    const known = camera.spots.find((spot) => spot.objectId === objectId && here(spot));
    // Anything else remembered in this place has gone, and so has this vehicle
    // from any other place, unless it was seen there in this same scan.
    camera.spots = camera.spots.filter((spot) => spot === known
      || (!here(spot) && (spot.objectId !== objectId || spot.scan === camera.scan)));
    const spot = known || { objectId, hits: 0, scan: -Infinity };
    if (!known) camera.spots.push(spot);
    if (spot.scan !== camera.scan) spot.hits += 1;
    Object.assign(spot, { bbox: item.bbox, embedding: item.embedding, scan: camera.scan, seenAt: now });
  }
}
