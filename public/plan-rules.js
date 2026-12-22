// The geometry rules of the building layout: where things are, how small they
// may get, and what counts as two things overlapping. No page and no 3D in
// here, so `npm test` can run it (test/plan-rules.test.mjs).
//
// Positions are stored as percentages, exactly as the server keeps them:
//   building  x, y, w, h   percent of the lawn
//   room      x, y, w, h   percent of the building's inside
//   camera    x, y         percent of its room, or of the lawn when outside
// Everything is measured in "plan units": the lawn is PLOT.w by PLOT.d of them.

export const PLOT = { w: 160, d: 100 };
export const WALL = 1;            // thickness of the building's outer wall
export const CAM_R = 2.5;         // a camera's footprint is a circle this big
export const CAM_PAD = CAM_R + 0.6; // how close a camera's centre gets to a wall

const ROOM_MIN = { w: 14, d: 11 };      // plan units
const BUILDING_MIN = { w: 40, d: 30 };  // plan units
// The server's own hard limits (server/database.js), in percent.
const SERVER = {
  roomMinW: 14, roomMinH: 18,
  buildingMinX: 2, buildingMinY: 8, buildingMaxW: 85, buildingMaxH: 80, edge: 2,
};

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function percent(value, min, max) {
  const n = Number(value);
  return Number(clamp(Number.isFinite(n) ? n : min, min, Math.max(min, max)).toFixed(2));
}

// ---------- where things are, in plan units ----------

export function buildingRect(building) {
  return {
    x: building.x / 100 * PLOT.w, z: building.y / 100 * PLOT.d,
    w: building.w / 100 * PLOT.w, d: building.h / 100 * PLOT.d,
  };
}

export function interiorRect(building) {
  const r = buildingRect(building);
  return { x: r.x + WALL, z: r.z + WALL, w: Math.max(1, r.w - 2 * WALL), d: Math.max(1, r.d - 2 * WALL) };
}

export function roomRect(building, room) {
  const inside = interiorRect(building);
  return {
    x: inside.x + room.x / 100 * inside.w, z: inside.z + room.y / 100 * inside.d,
    w: room.w / 100 * inside.w, d: room.h / 100 * inside.d,
  };
}

// The rectangle a camera's centre may be in: its room without the strip along
// the walls, or the lawn without its edge.
function cameraArea(model, camera) {
  let rect = { x: 0, z: 0, w: PLOT.w, d: PLOT.d };
  if (camera.roomId) {
    const room = model.rooms.find((r) => r.id === camera.roomId);
    if (!room) return null;
    rect = roomRect(model.building, room);
  }
  const padX = Math.min(CAM_PAD, rect.w / 2);
  const padZ = Math.min(CAM_PAD, rect.d / 2);
  return { rect, minX: rect.x + padX, maxX: rect.x + rect.w - padX, minZ: rect.z + padZ, maxZ: rect.z + rect.d - padZ };
}

// A camera always stands inside its room: when the room shrinks, the cameras
// along its walls move in with the wall instead of ending up outside it.
export function cameraPoint(model, camera) {
  const area = cameraArea(model, camera);
  if (!area) return null;
  return {
    x: clamp(area.rect.x + camera.x / 100 * area.rect.w, area.minX, area.maxX),
    z: clamp(area.rect.z + camera.y / 100 * area.rect.d, area.minZ, area.maxZ),
  };
}

// The stored percentages for a camera standing at `point`.
export function markerAt(model, camera, point) {
  const area = cameraArea(model, camera);
  if (!area) return null;
  const x = clamp(point.x, area.minX, area.maxX);
  const z = clamp(point.z, area.minZ, area.maxZ);
  return {
    x: percent((x - area.rect.x) / area.rect.w * 100, 0, 100),
    y: percent((z - area.rect.z) / area.rect.d * 100, 0, 100),
  };
}

// ---------- cameras on walls ----------

export const SNAP = 3;        // a camera dragged this close to a wall goes onto it
const ON_WALL = 0.15;         // and counts as on the wall while this close
const OUTSIDE_GAP = CAM_R + 0.05; // an outside camera's centre, off the building's wall

// Which way a camera on a wall looks by default: straight away from the wall
// (or out of the corner), in the plan's 45° steps (0 = north).
function facing(nx, nz) {
  const degrees = Math.round(Math.atan2(nx, -nz) * 180 / Math.PI / 45) * 45;
  return ((degrees % 360) + 360) % 360;
}

// Where a dragged camera ends up: on the nearest wall when it is close enough
// to one (a room's wall from inside, the building's outer wall from outside),
// otherwise where it was put. `rotation` is set only when it went onto a wall.
// A camera dragged over the building from outside goes onto the nearest wall.
export function snapToWall(model, camera, point) {
  const area = cameraArea(model, camera);
  if (!area) return null;
  let x = clamp(point.x, area.minX, area.maxX);
  let z = clamp(point.z, area.minZ, area.maxZ);
  let nx = 0;
  let nz = 0;
  if (camera.roomId) {
    if (x - area.minX < SNAP) { x = area.minX; nx = 1; } else if (area.maxX - x < SNAP) { x = area.maxX; nx = -1; }
    if (z - area.minZ < SNAP) { z = area.minZ; nz = 1; } else if (area.maxZ - z < SNAP) { z = area.maxZ; nz = -1; }
  } else if (model.building) {
    const b = buildingRect(model.building);
    const dx = x < b.x ? x - b.x : (x > b.x + b.w ? x - (b.x + b.w) : 0);
    const dz = z < b.z ? z - b.z : (z > b.z + b.d ? z - (b.z + b.d) : 0);
    if (!dx && !dz) {
      // Over the building: out through the nearest wall.
      const sides = [[x - b.x, -1, 0], [b.x + b.w - x, 1, 0], [z - b.z, 0, -1], [b.z + b.d - z, 0, 1]];
      [, nx, nz] = sides.sort((p, q) => p[0] - q[0])[0];
    } else if (Math.hypot(dx, dz) < OUTSIDE_GAP + SNAP) {
      if (dx && dz && Math.min(Math.abs(dx), Math.abs(dz)) > OUTSIDE_GAP * 0.4) {
        // Off a corner: on the corner, looking out of it.
        nx = Math.sign(dx);
        nz = Math.sign(dz);
      } else if (Math.abs(dx) >= Math.abs(dz)) {
        nx = Math.sign(dx);
      } else {
        nz = Math.sign(dz);
      }
    }
    if (nx && nz) {
      const away = OUTSIDE_GAP / Math.SQRT2;
      x = (nx > 0 ? b.x + b.w : b.x) + nx * away;
      z = (nz > 0 ? b.z + b.d : b.z) + nz * away;
    } else if (nx) {
      x = (nx > 0 ? b.x + b.w : b.x) + nx * OUTSIDE_GAP;
      z = clamp(z, b.z, b.z + b.d);
    } else if (nz) {
      z = (nz > 0 ? b.z + b.d : b.z) + nz * OUTSIDE_GAP;
      x = clamp(x, b.x, b.x + b.w);
    }
  }
  const marker = markerAt(model, camera, { x, z });
  if (!nx && !nz) return marker;
  return { ...marker, rotation: facing(nx, nz) };
}

// The wall a camera is on, as the direction it points away from that wall
// ({ x, z }, length 1), or null for a camera standing free on a pole.
export function wallSide(model, camera) {
  const point = cameraPoint(model, camera);
  if (!point) return null;
  let nx = 0;
  let nz = 0;
  if (camera.roomId) {
    const area = cameraArea(model, camera);
    if (point.x - area.minX <= ON_WALL) nx += 1;
    if (area.maxX - point.x <= ON_WALL) nx -= 1;
    if (point.z - area.minZ <= ON_WALL) nz += 1;
    if (area.maxZ - point.z <= ON_WALL) nz -= 1;
  } else if (model.building) {
    const b = buildingRect(model.building);
    const dx = point.x < b.x ? point.x - b.x : (point.x > b.x + b.w ? point.x - (b.x + b.w) : 0);
    const dz = point.z < b.z ? point.z - b.z : (point.z > b.z + b.d ? point.z - (b.z + b.d) : 0);
    const far = Math.hypot(dx, dz);
    if (!far || far > OUTSIDE_GAP + ON_WALL) return null;
    nx = dx / far;
    nz = dz / far;
  }
  const length = Math.hypot(nx, nz);
  return length ? { x: nx / length, z: nz / length } : null;
}

// ---------- how small and how far ----------

export function roomLimits(building) {
  const inside = interiorRect(building);
  return {
    minW: percent(Math.max(SERVER.roomMinW, ROOM_MIN.w / inside.w * 100), SERVER.roomMinW, 92),
    minH: percent(Math.max(SERVER.roomMinH, ROOM_MIN.d / inside.d * 100), SERVER.roomMinH, 92),
  };
}

export function constrainRoom(layout, limits) {
  const x = percent(layout.x, 0, 100 - limits.minW);
  const w = percent(layout.w, limits.minW, 100 - x);
  const y = percent(layout.y, 0, 100 - limits.minH);
  const h = percent(layout.h, limits.minH, 100 - y);
  return { x, y, w, h };
}

export function constrainBuilding(layout) {
  const minW = BUILDING_MIN.w / PLOT.w * 100;
  const minH = BUILDING_MIN.d / PLOT.d * 100;
  const x = percent(layout.x, SERVER.buildingMinX, 100 - minW - SERVER.edge);
  const y = percent(layout.y, SERVER.buildingMinY, 100 - minH - SERVER.edge);
  return {
    x,
    y,
    w: percent(layout.w, minW, Math.min(SERVER.buildingMaxW, 100 - x - SERVER.edge)),
    h: percent(layout.h, minH, Math.min(SERVER.buildingMaxH, 100 - y - SERVER.edge)),
  };
}

// ---------- the twelve wall positions ----------

// Clockwise from the middle of the top wall: three per side, never a corner.
function twelve(left, right, top, bottom, alongX, alongY) {
  return [
    { x: alongX[1], y: top }, { x: alongX[2], y: top },
    { x: right, y: alongY[0] }, { x: right, y: alongY[1] }, { x: right, y: alongY[2] },
    { x: alongX[2], y: bottom }, { x: alongX[1], y: bottom }, { x: alongX[0], y: bottom },
    { x: left, y: alongY[2] }, { x: left, y: alongY[1] }, { x: left, y: alongY[0] },
    { x: alongX[0], y: top },
  ];
}

// Positions along the inside of a room's walls, in percent of the room.
export function roomSpots(rect) {
  const padX = Math.min(45, CAM_PAD / rect.w * 100);
  const padY = Math.min(45, CAM_PAD / rect.d * 100);
  const alongX = [25, 50, 75].map((f) => percent(f, padX, 100 - padX));
  const alongY = [25, 50, 75].map((f) => percent(f, padY, 100 - padY));
  return twelve(percent(padX, 0, 100), percent(100 - padX, 0, 100),
    percent(padY, 0, 100), percent(100 - padY, 0, 100), alongX, alongY);
}

// Positions around the outside of the building's walls, in percent of the lawn.
export function outsideSpots(building) {
  const gap = CAM_PAD + 1.4;
  const padX = gap / PLOT.w * 100;
  const padY = gap / PLOT.d * 100;
  const left = building.x;
  const right = building.x + building.w;
  const top = building.y;
  const bottom = building.y + building.h;
  const mix = (a, b, f) => a + (b - a) * f;
  const alongX = [0.25, 0.5, 0.75].map((f) => percent(mix(left, right, f), padX, 100 - padX));
  const alongY = [0.25, 0.5, 0.75].map((f) => percent(mix(top, bottom, f), padY, 100 - padY));
  return twelve(percent(left - padX, padX, 100 - padX), percent(right + padX, padX, 100 - padX),
    percent(top - padY, padY, 100 - padY), percent(bottom + padY, padY, 100 - padY), alongX, alongY);
}

export function spotsFor(model, camera) {
  if (!camera.roomId) return outsideSpots(model.building);
  const room = model.rooms.find((r) => r.id === camera.roomId);
  return room ? roomSpots(roomRect(model.building, room)) : [];
}

// Which of the spots a camera is on, or the nearest one if it was dragged.
export function nearestSpot(spots, marker) {
  let index = spots.findIndex((spot) => Math.abs(spot.x - marker.x) < 0.6 && Math.abs(spot.y - marker.y) < 0.6);
  if (index >= 0) return index;
  let best = Infinity;
  spots.forEach((spot, i) => {
    const distance = (spot.x - marker.x) ** 2 + (spot.y - marker.y) ** 2;
    if (distance < best) { best = distance; index = i; }
  });
  return index;
}

// ---------- overlaps ----------

// Everything on the plan that is on top of something it should not be: a map
// from a label to how bad it is. Rooms on rooms, cameras on cameras, and an
// outside camera on (or under) the building.
export function planProblems(model) {
  const found = new Map();
  if (!model?.building) return found;
  const rooms = model.rooms.map((room) => ({ id: room.id, rect: roomRect(model.building, room) }));
  rooms.forEach((a, i) => {
    for (const b of rooms.slice(i + 1)) {
      const w = Math.min(a.rect.x + a.rect.w, b.rect.x + b.rect.w) - Math.max(a.rect.x, b.rect.x);
      const d = Math.min(a.rect.z + a.rect.d, b.rect.z + b.rect.d) - Math.max(a.rect.z, b.rect.z);
      if (w > 0.01 && d > 0.01) found.set(`rooms:${[a.id, b.id].sort().join('|')}`, w * d);
    }
  });

  const placed = model.cameras
    .map((camera) => ({ camera, point: cameraPoint(model, camera) }))
    .filter((entry) => entry.point);
  placed.forEach((a, i) => {
    for (const b of placed.slice(i + 1)) {
      if ((a.camera.roomId || '') !== (b.camera.roomId || '')) continue;
      const gap = 2 * CAM_R - Math.hypot(a.point.x - b.point.x, a.point.z - b.point.z);
      if (gap > 0.01) found.set(`cameras:${[a.camera.id, b.camera.id].sort().join('|')}`, gap);
    }
  });

  const walls = buildingRect(model.building);
  for (const { camera, point } of placed) {
    if (camera.roomId) continue;
    const dx = Math.max(walls.x - point.x, 0, point.x - (walls.x + walls.w));
    const dz = Math.max(walls.z - point.z, 0, point.z - (walls.z + walls.d));
    const distance = dx || dz
      ? Math.hypot(dx, dz)
      : -Math.min(point.x - walls.x, walls.x + walls.w - point.x, point.z - walls.z, walls.z + walls.d - point.z);
    if (CAM_R - distance > 0.01) found.set(`outside-camera-on-building:${camera.id}`, CAM_R - distance);
  }
  return found;
}

// A change is kept only if it creates no new overlap and makes no existing one
// worse. (An overlap that is already there never traps the user: moving things
// apart is always allowed.)
export function changeFits(before, after) {
  const was = planProblems(before);
  return [...planProblems(after)].every(([problem, amount]) => was.has(problem)
    && amount <= was.get(problem) + 0.05);
}
