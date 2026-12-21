// Tells a person or an animal from something in the scene that merely looks like
// one. Those never move: a patch of sunlight on a door frame was recorded as
// three different cats, always in exactly the same spot. So a person without a
// visible face, or an animal, only counts once it has been seen to move.

const SAME_SPOT = 0.6; // overlap of the boxes of something that stands still
const MOVED = 0.4; // overlap below which it is somewhere else
const VISIT_MS = 60 * 1000;
// Standing in one spot for this long in all: part of the scene. Just passing
// through it again and again does not add up.
const SCENE_MS = 30 * 1000;
const FORGET_MS = 48 * 60 * 60 * 1000;
// Sure enough to count without having seen it move (people only).
const CERTAIN = 0.7;
// Nobody covers more than this many of their own sizes between two pictures.
const REACH = 4;

function overlap(a, b) {
  const w = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
  if (w <= 0 || h <= 0) return 0;
  return (w * h) / (a[2] * a[3] + b[2] * b[3] - w * h);
}

function near(a, b) {
  const dx = a[0] + a[2] / 2 - b[0] - b[2] / 2;
  const dy = a[1] + a[3] / 2 - b[1] - b[3] / 2;
  return Math.hypot(dx, dy) <= REACH * Math.max(a[2], a[3], b[2], b[3]);
}

const inScene = (spot) => spot.stood >= SCENE_MS;

export class Visitors {
  constructor() {
    this.spots = new Map(); // camera id -> [{ group, bbox, last, stood }]
  }

  // Call once for every detection. True when it is a real visitor.
  seen(cameraId, group, item, now) {
    const spots = (this.spots.get(cameraId) || []).filter((s) => now - s.last < FORGET_MS);
    this.spots.set(cameraId, spots);
    const mine = spots.filter((s) => s.group === group);
    const here = mine.find((s) => overlap(s.bbox, item.bbox) >= SAME_SPOT);
    const scene = Boolean(here && inScene(here));
    const moved = mine.some((s) => s !== here && !inScene(s) && now - s.last > 0 && now - s.last <= VISIT_MS
      && overlap(s.bbox, item.bbox) < MOVED && near(s.bbox, item.bbox));
    if (here) {
      if (now - here.last <= VISIT_MS) here.stood += now - here.last;
      here.last = now;
    } else spots.push({ group, bbox: item.bbox, last: now, stood: 0 });
    return !scene && (moved || (group === 'person' && item.confidence >= CERTAIN));
  }
}
