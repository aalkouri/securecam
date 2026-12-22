// The building layout as a 3D model (Three.js): a lawn, the building, its
// rooms and the cameras, with the names and buttons as ordinary page elements
// floating over it. app.js owns the data, the dialogs and the saving and hands
// them over as `window.planHost`; this file draws and handles the mouse/touch.
//
// Kept light for phones: simple shapes, small drawn-in-code textures, shadows
// that are only recalculated when the layout changes, and a frame is drawn
// only when something on screen actually changed.
import * as THREE from '/vendor/three/three.module.js';
import {
  PLOT, WALL, CAM_PAD, SNAP, buildingRect, interiorRect, roomRect, cameraPoint, markerAt, percent,
  roomLimits, constrainRoom, constrainBuilding, changeFits, snapToWall, wallSide,
} from '/plan-rules.js';

const host = window.planHost;
const board = document.getElementById('floorplan-board');
const canvas = document.getElementById('plan3d-canvas');
const labelLayer = document.getElementById('plan3d-labels');
const buildingNameEl = document.getElementById('floorplan-outline-name');
const buildingResizeEl = document.getElementById('floorplan-building-resize');
const emptyEl = document.getElementById('floorplan-empty');
const modeButton = document.getElementById('plan3d-mode');
const groundButton = document.getElementById('plan3d-ground');
const toolbar = document.getElementById('plan3d-bar');

const MARGIN = 12;        // lawn around the plan, where the trees stand
const H_OUT = 5.8;        // outer wall height (taller than the rooms' walls)
const H_ROOM = 3.2;       // room wall height
const ROOM_WALL = 0.5;
const SLAB = 0.4;         // the building's floor
const ROOM_FLOOR = SLAB + 0.04;
const POLE = 6.2;         // a free-standing camera is on a pole so it shows above the walls
const ARM = 1.4;          // a camera on a wall sits this far out from it
const ROOM_MOUNT = ROOM_FLOOR + H_ROOM - 0.9;  // how high a camera on a room wall is
const OUTSIDE_MOUNT = H_OUT - 1;               // and on the building's outside
const KERB = 0.14;        // a parking lot's pavement around the building: this high
const KERB_W = 3;         // and this wide
const CAM_R_OUT = 2.55;   // how far an outside camera on the wall is from it (plan-rules.js)
const CAM_SIZE = 2.1;     // cameras are drawn larger than life so they are easy to see and tap
const TILT = 0.95;        // default view: this far from straight down (radians)
const ACCENT = 0x3b82f6;
const COARSE = matchMedia('(pointer: coarse)').matches;
const CALM = matchMedia('(prefers-reduced-motion: reduce)').matches;
const rad = (deg) => deg * Math.PI / 180;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
// Keep a drag coming to el after the pointer leaves it. The browser throws if
// the pointer has already gone, which must not stop the gesture being handled.
function hold(el, pointerId, on = true) {
  try {
    if (on) el.setPointerCapture(pointerId);
    else el.releasePointerCapture(pointerId);
  } catch { /* nothing to hold */ }
}

let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
} catch {
  renderer = null;
}

if (!renderer || !host) {
  document.getElementById('plan3d-fallback')?.classList.remove('hidden');
  board.classList.add('no-3d');
  window.planView = { refresh() {} };
} else {
  start();
}

function start() {
  // ---------- scene ----------
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, COARSE ? 1.75 : 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false; // redone only when the layout changes

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(32, 1, 5, 2000);
  // Everything is placed in plan units with the lawn's corner at 0,0; this
  // group puts the lawn's middle at the middle of the scene.
  const world = new THREE.Group();
  world.position.set(-PLOT.w / 2, 0, -PLOT.d / 2);
  scene.add(world);

  function paint(size, draw) {
    const c = document.createElement('canvas');
    c.width = c.height = size;
    draw(c.getContext('2d'), size);
    const texture = new THREE.CanvasTexture(c);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
    texture.anisotropy = 4;
    return texture;
  }
  // A fixed sequence of "random" numbers, so the lawn and trees look the same
  // on every visit.
  let seed = 7;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };

  const backdrop = paint(256, (g, s) => {
    const fill = g.createRadialGradient(s / 2, s * 0.45, 0, s / 2, s / 2, s * 0.75);
    fill.addColorStop(0, '#2c3a4d');
    fill.addColorStop(1, '#0e1116');
    g.fillStyle = fill;
    g.fillRect(0, 0, s, s);
  });
  backdrop.wrapS = backdrop.wrapT = THREE.ClampToEdgeWrapping;
  scene.background = backdrop;

  const grass = paint(128, (g, s) => {
    // Two shades side by side: the stripes of a mown lawn.
    g.fillStyle = '#4f9447';
    g.fillRect(0, 0, s, s);
    g.fillStyle = '#58a04e';
    g.fillRect(0, 0, s / 2, s);
    for (let i = 0; i < 900; i += 1) {
      g.fillStyle = ['#488a40', '#5fa653', '#529748', '#66ad59'][Math.floor(rand() * 4)];
      g.fillRect(rand() * s, rand() * s, 1 + rand() * 2, 1 + rand() * 3);
    }
  });
  grass.repeat.set((PLOT.w + 2 * MARGIN) / 22, (PLOT.d + 2 * MARGIN) / 22);

  const wood = paint(128, (g, s) => {
    const plank = s / 4;
    for (let row = 0; row < 4; row += 1) {
      const shift = row % 2 ? s / 2 : 0;
      for (let col = -1; col < 2; col += 1) {
        const tone = 222 + Math.floor(rand() * 26);
        g.fillStyle = `rgb(${tone}, ${tone - 8}, ${tone - 20})`;
        g.fillRect(col * s + shift, row * plank, s, plank);
        g.fillStyle = 'rgba(90, 60, 30, .35)';
        g.fillRect(col * s + shift, row * plank, 1.5, plank);
      }
      g.fillStyle = 'rgba(90, 60, 30, .3)';
      g.fillRect(0, row * plank, s, 1.5);
    }
  });

  const tiles = paint(64, (g, s) => {
    g.fillStyle = '#d9dde3';
    g.fillRect(0, 0, s, s);
    g.fillStyle = '#c3c9d1';
    g.fillRect(0, 0, s, 2);
    g.fillRect(0, 0, 2, s);
  });

  const asphalt = paint(128, (g, s) => {
    g.fillStyle = '#454b54';
    g.fillRect(0, 0, s, s);
    for (let i = 0; i < 1400; i += 1) {
      g.fillStyle = ['#3d434b', '#4d535c', '#41464e', '#555b64'][Math.floor(rand() * 4)];
      g.fillRect(rand() * s, rand() * s, 1 + rand() * 1.5, 1 + rand() * 1.5);
    }
  });

  const concrete = paint(64, (g, s) => {
    g.fillStyle = '#c9ccd1';
    g.fillRect(0, 0, s, s);
    g.fillStyle = '#b3b7bd';
    g.fillRect(0, 0, s, 1.5);
    g.fillRect(0, 0, 1.5, s);
  });

  const glow = paint(128, (g, s) => {
    const fill = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
    fill.addColorStop(0, 'rgba(0, 0, 0, .55)');
    fill.addColorStop(1, 'rgba(0, 0, 0, 0)');
    g.fillStyle = fill;
    g.fillRect(0, 0, s, s);
  });

  const lambert = (color, extra = {}) => new THREE.MeshLambertMaterial({ color, ...extra });
  const mat = {
    soil: lambert(0x6b5440),
    grass: lambert(0xffffff, { map: grass }),
    slab: lambert(0xffffff, { map: tiles }),
    wall: lambert(0xf3f4f6),
    coping: lambert(0xcfd4db),
    asphalt: lambert(0xffffff, { map: asphalt }),
    pavement: lambert(0xffffff, { map: concrete }),
    kerb: lambert(0xd9dce0),
    paint: lambert(0xf8fafc),
    roomWall: lambert(0xfbfbfc),
    wallActive: lambert(0x93c5fd),
    pole: lambert(0x9aa3af),
    camBody: lambert(0xf8fafc),
    camDark: lambert(0x1f2937),
    hood: lambert(0xd1d5db),
    hoodActive: lambert(ACCENT),
    trunk: lambert(0x7a5a3c),
    leaf: lambert(0xffffff, { flatShading: true }),
    ring: new THREE.MeshBasicMaterial({ color: ACCENT, transparent: true, opacity: 0.9, depthWrite: false }),
    view: new THREE.MeshBasicMaterial({
      color: 0xdbeafe, vertexColors: true, transparent: true, opacity: 0.3, depthWrite: false, side: THREE.DoubleSide,
    }),
    viewActive: new THREE.MeshBasicMaterial({
      color: ACCENT, vertexColors: true, transparent: true, opacity: 0.6, depthWrite: false, side: THREE.DoubleSide,
    }),
  };
  const led = {
    live: new THREE.MeshBasicMaterial({ color: 0x22c55e }),
    starting: new THREE.MeshBasicMaterial({ color: 0xf59e0b }),
    error: new THREE.MeshBasicMaterial({ color: 0xef4444 }),
    other: new THREE.MeshBasicMaterial({ color: 0x6b7280 }),
  };
  // Soft floor colours, so neighbouring rooms are easy to tell apart.
  const FLOOR_TINTS = [0xf2d9b8, 0xe7dcc8, 0xd9e4d0, 0xd5e0ec, 0xecd8d3, 0xe3d9ec];

  const geo = {
    box: new THREE.BoxGeometry(1, 1, 1),
    tube: new THREE.CylinderGeometry(1, 1, 1, 10),
    ball: new THREE.SphereGeometry(1, 10, 8),
    cone: new THREE.ConeGeometry(1, 1, 7),
    bush: new THREE.IcosahedronGeometry(1, 0),
    ring: new THREE.RingGeometry(2.1, 2.8, 32).rotateX(-Math.PI / 2),
    flat: new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2),
  };

  scene.add(new THREE.HemisphereLight(0xffffff, 0x8fa37a, 1.55));
  const sun = new THREE.DirectionalLight(0xfff4e0, 2.1);
  sun.position.set(-75, 100, -45);
  sun.castShadow = true;
  sun.shadow.mapSize.set(COARSE ? 1024 : 2048, COARSE ? 1024 : 2048);
  Object.assign(sun.shadow.camera, { left: -125, right: 125, top: 125, bottom: -125, near: 20, far: 320 });
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.bias = -0.0006;
  sun.shadow.normalBias = 0.25;
  scene.add(sun);

  const solid = (geometry, material, { cast = true, receive = true } = {}) => {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.castShadow = cast;
    mesh.receiveShadow = receive;
    return mesh;
  };
  const place = (mesh, x, y, z, sx, sy, sz) => {
    mesh.position.set(x, y, z);
    mesh.scale.set(sx, sy, sz);
  };
  // Four walls standing on the inside of a rectangle.
  function layoutBox(walls, rect, height, thick, floorY) {
    const y = floorY + height / 2;
    place(walls[0], rect.x + rect.w / 2, y, rect.z + thick / 2, rect.w, height, thick);
    place(walls[1], rect.x + rect.w / 2, y, rect.z + rect.d - thick / 2, rect.w, height, thick);
    place(walls[2], rect.x + thick / 2, y, rect.z + rect.d / 2, thick, height, rect.d - 2 * thick);
    place(walls[3], rect.x + rect.w - thick / 2, y, rect.z + rect.d / 2, thick, height, rect.d - 2 * thick);
  }

  // The lawn: a slab of earth with grass on top, like an architect's model.
  const earth = solid(geo.box, mat.soil, { cast: false });
  place(earth, PLOT.w / 2, -2.5, PLOT.d / 2, PLOT.w + 2 * MARGIN, 5, PLOT.d + 2 * MARGIN);
  const lawn = solid(geo.flat, mat.grass, { cast: false });
  place(lawn, PLOT.w / 2, 0.01, PLOT.d / 2, PLOT.w + 2 * MARGIN, 1, PLOT.d + 2 * MARGIN);
  const under = new THREE.Mesh(geo.flat, new THREE.MeshBasicMaterial({ map: glow, transparent: true, depthWrite: false }));
  place(under, PLOT.w / 2, -5.05, PLOT.d / 2, (PLOT.w + 2 * MARGIN) * 1.5, 1, (PLOT.d + 2 * MARGIN) * 1.6);
  world.add(earth, lawn, under);

  // Trees along the two far edges, low bushes along the near ones (where
  // tall trees would hide the lawn). All of them stand outside the plan.
  // A parking lot has none of them, nor the grass.
  const greenery = new THREE.Group();
  world.add(greenery);
  {
    const trees = [];
    const bushes = [];
    for (let x = -6; x <= PLOT.w + 6; x += 13 + rand() * 9) trees.push([x, -4 - rand() * 5]);
    for (let z = 8; z <= PLOT.d + 4; z += 14 + rand() * 9) trees.push([PLOT.w + 4 + rand() * 5, z]);
    for (let x = 4; x <= PLOT.w - 8; x += 17 + rand() * 14) bushes.push([x, PLOT.d + 4 + rand() * 5]);
    for (let z = 10; z <= PLOT.d - 4; z += 16 + rand() * 12) bushes.push([-4 - rand() * 5, z]);
    const trunks = new THREE.InstancedMesh(geo.tube, mat.trunk, trees.length);
    const crowns = new THREE.InstancedMesh(geo.cone, mat.leaf, trees.length * 2);
    const shrubs = new THREE.InstancedMesh(geo.bush, mat.leaf, bushes.length);
    const dummy = new THREE.Object3D();
    const tint = new THREE.Color();
    const put = (mesh, i, x, y, z, sx, sy, sz, turn = 0) => {
      dummy.position.set(x, y, z);
      dummy.scale.set(sx, sy, sz);
      dummy.rotation.set(0, turn, 0);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    };
    trees.forEach(([x, z], i) => {
      const size = 0.8 + rand() * 0.5;
      put(trunks, i, x, 1.1 * size, z, 0.32 * size, 2.2 * size, 0.32 * size);
      put(crowns, i * 2, x, 3.6 * size, z, 2.5 * size, 4.2 * size, 2.5 * size, rand() * 3);
      put(crowns, i * 2 + 1, x, 5.4 * size, z, 1.8 * size, 3.4 * size, 1.8 * size, rand() * 3);
      tint.setHSL(0.31 + rand() * 0.06, 0.42, 0.3 + rand() * 0.08);
      crowns.setColorAt(i * 2, tint);
      crowns.setColorAt(i * 2 + 1, tint.offsetHSL(0, 0, 0.04));
    });
    bushes.forEach(([x, z], i) => {
      const size = 1.1 + rand() * 0.9;
      put(shrubs, i, x, size * 0.55, z, size * 1.3, size * 0.8, size * 1.1, rand() * 3);
      tint.setHSL(0.29 + rand() * 0.07, 0.45, 0.33 + rand() * 0.08);
      shrubs.setColorAt(i, tint);
    });
    for (const mesh of [trunks, crowns, shrubs]) {
      mesh.castShadow = true;
      greenery.add(mesh);
    }
  }

  // A parking lot instead of the lawn (the owner's choice per building). The
  // whole slab is tarmac inside a kerb, with a pavement round the building, a
  // ring of bays against it, a one-way lane round the building, more bays
  // along the outer kerb where there is room, islands with lamp posts in the
  // corners, an entrance in the front kerb and some parked cars. Everything
  // that repeats is one instanced mesh, so it is a dozen draw calls in all.
  const LOT = { x: -MARGIN, z: -MARGIN, w: PLOT.w + 2 * MARGIN, d: PLOT.d + 2 * MARGIN };
  asphalt.repeat.set(LOT.w / 16, LOT.d / 16);
  const parkingGroup = new THREE.Group();
  parkingGroup.visible = false;
  world.add(parkingGroup);
  const tarmac = solid(geo.flat, mat.asphalt, { cast: false });
  place(tarmac, LOT.x + LOT.w / 2, 0.03, LOT.z + LOT.d / 2, LOT.w, 1, LOT.d);
  const kerbs = [0, 1, 2, 3, 4].map(() => solid(geo.box, mat.kerb));
  const pavement = solid(geo.box, mat.pavement, { cast: false });
  parkingGroup.add(tarmac, ...kerbs, pavement);
  const arrowPicture = paint(64, (g, s) => {
    g.fillStyle = '#fff';
    g.fillRect(s * 0.4, s * 0.42, s * 0.2, s * 0.52);
    g.beginPath();
    g.moveTo(s / 2, s * 0.04);
    g.lineTo(s * 0.84, s * 0.46);
    g.lineTo(s * 0.16, s * 0.46);
    g.fill();
  });
  const accessiblePicture = paint(64, (g, s) => {
    g.fillStyle = '#2563eb';
    g.fillRect(0, 0, s, s);
    g.strokeStyle = '#fff';
    g.fillStyle = '#fff';
    g.lineWidth = s * 0.06;
    g.beginPath();
    g.arc(s * 0.46, s * 0.62, s * 0.17, 0.15 * Math.PI, 1.6 * Math.PI);
    g.stroke();
    g.beginPath();
    g.arc(s * 0.5, s * 0.22, s * 0.07, 0, 2 * Math.PI);
    g.fill();
    g.beginPath();
    g.moveTo(s * 0.5, s * 0.32);
    g.lineTo(s * 0.5, s * 0.55);
    g.lineTo(s * 0.68, s * 0.55);
    g.lineTo(s * 0.74, s * 0.76);
    g.stroke();
  });
  for (const texture of [arrowPicture, accessiblePicture]) texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
  const decal = (map, transparent) => new THREE.MeshLambertMaterial({
    map, transparent, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
  });
  const many = (geometry, material, count, cast) => {
    const mesh = new THREE.InstancedMesh(geometry, material, count);
    mesh.count = 0;
    mesh.castShadow = cast;
    mesh.receiveShadow = true;
    parkingGroup.add(mesh);
    return mesh;
  };
  const bayLines = many(geo.box, mat.paint, 420, false);
  const wheelStops = many(geo.box, mat.kerb, 210, false);
  const islands = many(geo.box, mat.kerb, 4, false);
  const lampPoles = many(geo.tube, mat.pole, 8, true);
  const lampHeads = many(geo.box, lambert(0xfef3c7), 8, true);
  const carBodies = many(geo.box, lambert(0xffffff), 120, true);
  const carGlass = many(geo.box, lambert(0x1e293b), 120, true);
  const carRoofs = many(geo.box, lambert(0xffffff), 120, false);
  const arrows = many(geo.flat, decal(arrowPicture, true), 8, false);
  const accessible = many(geo.flat, decal(accessiblePicture, false), 2, false);
  const CAR_COLOURS = [0xf1f5f9, 0xf1f5f9, 0x9ca3af, 0xc7ccd3, 0x1f2937, 0x111827, 0x1e3a8a, 0x991b1b, 0x6b7280, 0xd6cfc0];

  function layoutParking(rect) {
    const BAY = 5;        // width of one bay
    const LEN = 10;       // how deep
    const LANE = 6;       // the narrowest lane worth a row of bays
    const SIDE = 4.6;     // how deep a parallel bay is
    const EDGE = 1.5;     // the kerb round the lot
    const ENTRY = 15;     // the gap in the front kerb
    const lot = { x0: LOT.x + EDGE, x1: LOT.x + LOT.w - EDGE, z0: LOT.z + EDGE, z1: LOT.z + LOT.d - EDGE };
    const p = { x0: rect.x - KERB_W, x1: rect.x + rect.w + KERB_W, z0: rect.z - KERB_W, z1: rect.z + rect.d + KERB_W };
    place(pavement, (p.x0 + p.x1) / 2, KERB / 2, (p.z0 + p.z1) / 2, p.x1 - p.x0, KERB, p.z1 - p.z0);
    concrete.repeat.set((p.x1 - p.x0) / 3, (p.z1 - p.z0) / 3);

    // The kerb, with the entrance in the middle of the front.
    const entry = LOT.x + LOT.w / 2;
    const kerbY = 0.2;
    place(kerbs[0], LOT.x + LOT.w / 2, kerbY, LOT.z + 0.4, LOT.w, 0.4, 0.8);
    place(kerbs[1], LOT.x + 0.4, kerbY, LOT.z + LOT.d / 2, 0.8, 0.4, LOT.d);
    place(kerbs[2], LOT.x + LOT.w - 0.4, kerbY, LOT.z + LOT.d / 2, 0.8, 0.4, LOT.d);
    const frontPiece = (entry - ENTRY / 2) - LOT.x;
    place(kerbs[3], LOT.x + frontPiece / 2, kerbY, LOT.z + LOT.d - 0.4, frontPiece, 0.4, 0.8);
    place(kerbs[4], LOT.x + LOT.w - frontPiece / 2, kerbY, LOT.z + LOT.d - 0.4, frontPiece, 0.4, 0.8);

    const dummy = new THREE.Object3D();
    const put = (mesh, x, y, z, sx, sy, sz, angle = 0) => {
      if (mesh.count >= mesh.instanceMatrix.count) return -1;
      dummy.position.set(x, y, z);
      dummy.scale.set(sx, sy, sz);
      dummy.rotation.set(0, angle, 0);
      dummy.updateMatrix();
      mesh.setMatrixAt(mesh.count, dummy.matrix);
      mesh.count += 1;
      return mesh.count - 1;
    };
    const all = [bayLines, wheelStops, islands, lampPoles, lampHeads, carBodies, carGlass, carRoofs, arrows, accessible];
    for (const mesh of all) mesh.count = 0;

    // Nothing is painted or parked on the building's name, and no car hides
    // a camera.
    const keepOff = labelBox(buildingLabel, 0.8);
    const onName = (x0, x1, z0, z1) => keepOff && x1 > keepOff.x0 && x0 < keepOff.x1 && z1 > keepOff.z0 && z0 < keepOff.z1;
    const cams = model.cameras.map((cam) => cameraPoint(model, cam)).filter(Boolean);
    const nearCamera = (x, z) => cams.some((c) => Math.hypot(c.x - x, c.z - z) < 8);

    // A row of bays side by side along `axis`, noses at `nose`, opening
    // towards `out` (+1 or -1 on the other axis), between `from` and `to`.
    const bays = [];
    // A narrow strip gets a row of parallel bays instead (`wide`/`deep`).
    const row = (axis, nose, out, from, to, skip = null, wide = BAY, deep = LEN) => {
      const parallel = wide > deep;
      const count = Math.floor((to - from) / wide);
      if (count < 1) return;
      const first = from + (to - from - count * wide) / 2;
      const mid = nose + out * deep / 2;
      const at = (along, across) => (axis === 'x' ? [along, across] : [across, along]);
      const size = (along, across) => (axis === 'x' ? [along, across] : [across, along]);
      for (let i = 0; i < count; i += 1) {
        const c = first + (i + 0.5) * wide;
        if (skip && c > skip[0] && c < skip[1]) continue;
        const [x, z] = at(c, mid);
        const [w, d] = size(wide, deep);
        if (onName(x - w / 2, x + w / 2, z - d / 2, z + d / 2)) continue;
        for (const edge of [c - wide / 2, c + wide / 2]) {
          const [lx, lz] = at(edge, mid);
          const [lw, ld] = size(0.24, deep);
          put(bayLines, lx, 0.06, lz, lw, 0.03, ld);
        }
        if (parallel) {
          // The outer line of a parallel row, along the lane.
          const [lx, lz] = at(c, nose + out * deep);
          const [lw, ld] = size(wide, 0.24);
          put(bayLines, lx, 0.06, lz, lw, 0.03, ld);
        } else {
          const [sx, sz] = at(c, nose + out * 1.3);
          const [sw, sd] = size(3, 0.45);
          put(wheelStops, sx, 0.15, sz, sw, 0.25, sd);
        }
        bays.push({ x, z, axis, out, parallel });
      }
    };
    // Which way a picture's top (-z on the plan) is turned to point along d.
    const facing = (dx, dz) => Math.atan2(-dx, -dz);

    const sides = [
      { name: 'front', axis: 'x', pave: p.z1, edge: lot.z1, out: 1, from: p.x0, to: p.x1 },
      { name: 'back', axis: 'x', pave: p.z0, edge: lot.z0, out: -1, from: p.x0, to: p.x1 },
      { name: 'left', axis: 'z', pave: p.x0, edge: lot.x0, out: -1, from: p.z0, to: p.z1 },
      { name: 'right', axis: 'z', pave: p.x1, edge: lot.x1, out: 1, from: p.z0, to: p.z1 },
    ];
    for (const side of sides) {
      const room = (side.edge - side.pave) * side.out;
      side.inner = room >= LEN + LANE;
      side.outer = room >= 2 * LEN + LANE + 4;
      side.parallel = !side.inner && room >= SIDE + LANE;
      if (side.inner) row(side.axis, side.pave, side.out, side.from, side.to);
      if (side.parallel) row(side.axis, side.pave, side.out, side.from, side.to, null, 11, SIDE);
      if (side.outer) {
        const [lo, hi] = side.axis === 'x' ? [lot.x0 + LEN, lot.x1 - LEN] : [lot.z0 + LEN, lot.z1 - LEN];
        const skip = side.name === 'front' ? [entry - ENTRY / 2 - BAY / 2, entry + ENTRY / 2 + BAY / 2] : null;
        row(side.axis, side.edge, -side.out, lo, hi, skip);
      }
      // One arrow in the middle of the lane, all going round the same way.
      const near = side.pave + side.out * (side.inner ? LEN : side.parallel ? SIDE : 0);
      const far = side.edge - side.out * (side.outer ? LEN : 0);
      if ((far - near) * side.out >= 6) {
        const across = (near + far) / 2;
        const along = (side.from + side.to) / 2;
        const [x, z] = side.axis === 'x' ? [along, across] : [across, along];
        const way = { front: [1, 0], right: [0, -1], back: [-1, 0], left: [0, 1] }[side.name];
        if (!onName(x - 3, x + 3, z - 3, z + 3)) put(arrows, x, 0.05, z, 2.4, 1, 5, facing(...way));
      }
    }
    put(arrows, entry - ENTRY / 4, 0.05, lot.z1 - 4, 2.4, 1, 5, facing(0, -1));

    // The two bays nearest the front door are for disabled drivers.
    const door = (p.x0 + p.x1) / 2;
    const reserved = new Set(bays
      .filter((b) => b.axis === 'x' && b.out === 1 && !b.parallel && Math.abs(b.z - (p.z1 + LEN / 2)) < 0.1)
      .sort((a, b) => Math.abs(a.x - door) - Math.abs(b.x - door))
      .slice(0, 2));
    for (const b of reserved) put(accessible, b.x, 0.045, b.z, BAY - 0.3, 1, LEN - 0.3, facing(0, -1));

    // Parked cars in about a third of the bays, the same ones on every visit.
    const chance = (x, z) => {
      const v = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
      return v - Math.floor(v);
    };
    const tint = new THREE.Color();
    for (const b of bays) {
      const r = chance(b.x, b.z);
      if (r > 0.38 || reserved.has(b) || nearCamera(b.x, b.z)) continue;
      // A car points into its bay, or along a parallel one.
      const lengthwaysX = (b.axis === 'x') === b.parallel;
      const angle = lengthwaysX ? Math.PI / 2 : 0;
      const back = b.parallel ? 0.5 : 0.5 * b.out; // the cabin sits a little towards the boot
      const [cx, cz] = lengthwaysX ? [b.x + back, b.z] : [b.x, b.z + back];
      tint.setHex(CAR_COLOURS[Math.floor(chance(b.z, b.x) * CAR_COLOURS.length)]);
      const body = put(carBodies, b.x, 1.05, b.z, 3.4, 1.5, 7.8, angle);
      if (body >= 0) carBodies.setColorAt(body, tint);
      put(carGlass, cx, 2.25, cz, 3, 1, 4.4, angle);
      const roof = put(carRoofs, cx, 2.82, cz, 2.8, 0.18, 3, angle);
      if (roof >= 0) carRoofs.setColorAt(roof, tint);
    }

    // Islands with a lamp post in the corners, and lamps at the pavement's
    // corners.
    const lamp = (x, z) => {
      put(lampPoles, x, 4.5, z, 0.22, 9, 0.22);
      put(lampHeads, x, 9.1, z, 1.8, 0.4, 1.8);
    };
    const S = LEN - 1;
    for (const [x, z] of [[lot.x0, lot.z0], [lot.x1 - S, lot.z0], [lot.x0, lot.z1 - S], [lot.x1 - S, lot.z1 - S]]) {
      const clear = x + S < p.x0 - 1 || x > p.x1 + 1 || z + S < p.z0 - 1 || z > p.z1 + 1;
      if (!clear) continue;
      put(islands, x + S / 2, 0.2, z + S / 2, S, 0.4, S);
      lamp(x + S / 2, z + S / 2);
    }
    for (const [x, z] of [[p.x0 + 1, p.z0 + 1], [p.x1 - 1, p.z0 + 1], [p.x0 + 1, p.z1 - 1], [p.x1 - 1, p.z1 - 1]]) lamp(x, z);

    for (const mesh of all) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
  }

  // The building: a floor and four outer walls, resized by moving and scaling.
  const buildingGroup = new THREE.Group();
  world.add(buildingGroup);
  const slabTexture = tiles;
  const slab = solid(geo.box, mat.slab);
  slab.userData = { kind: 'building' };
  const outerWalls = [0, 1, 2, 3].map(() => {
    const wall = solid(geo.box, mat.wall);
    wall.userData = { kind: 'building' };
    return wall;
  });
  // A slightly wider, darker cap along the top of the outer walls.
  const coping = [0, 1, 2, 3].map(() => {
    const cap = solid(geo.box, mat.coping);
    cap.userData = { kind: 'building' };
    return cap;
  });
  const buildingLabel = makeLabel({ kind: 'building', name: true }, 0x1e293b, 0.72);
  buildingGroup.add(slab, ...outerWalls, ...coping, buildingLabel.mesh);


  // ---------- state ----------
  let model = { building: null, rooms: [], cameras: [] };
  let editing = false;
  let selectedId = '';
  let lastSignature = null;
  let gesture = null;        // what the pointer is doing right now
  let hotRoomId = '';        // the room under the pointer or being dragged
  const roomParts = new Map();   // room id -> { floor, walls, map }
  const cameraParts = new Map(); // camera id -> { group, head, hood, led, ring, wedge }
  const tags = new Map();        // key -> a floating name or button
  let pickables = [];

  function readModel() {
    const building = host.building();
    if (!building) return { building: null, rooms: [], cameras: [] };
    const rooms = (building.rooms || []).map((room) => ({
      id: room.id, name: room.name, x: Number(room.x), y: Number(room.y), w: Number(room.w), h: Number(room.h),
    }));
    const cameras = host.cameras()
      .filter((c) => c.buildingId === building.id && (c.outside || rooms.some((room) => room.id === c.roomId)))
      .map((c) => ({
        id: c.id,
        name: c.name,
        roomId: c.outside ? null : c.roomId,
        x: Number(c.marker?.x ?? 50),
        y: Number(c.marker?.y ?? 50),
        rotation: Number(c.marker?.rotation ?? 0),
        state: c.enabled ? (c.status?.state || 'other') : 'disabled',
      }));
    return {
      building: {
        id: building.id, name: building.name,
        x: Number(building.planX ?? 12), y: Number(building.planY ?? 14),
        w: Number(building.planW ?? 80), h: Number(building.planH ?? 75),
        ground: building.ground === 'parking' ? 'parking' : 'grass',
      },
      rooms,
      cameras,
    };
  }

  const cloneModel = () => ({
    building: { ...model.building },
    rooms: model.rooms.map((room) => ({ ...room })),
    cameras: model.cameras.map((c) => ({ ...c })),
  });

  // Try a move or resize. It is kept only if it creates no new overlap and
  // makes no existing one worse.
  function tryChange(change) {
    const next = cloneModel();
    change(next);
    if (!changeFits(model, next)) return false;
    model = next;
    layoutScene();
    return true;
  }

  // ---------- names painted on the floor ----------
  // Each building and room has its name painted on its floor in the corner
  // that is top left on screen, reading the right way up. Turning the view
  // past 45° moves the names to the new top-left corner.
  let turn = 0; // the view's quarter turn the names are laid out for

  function makeLabel(userData, color, opacity) {
    const material = new THREE.MeshLambertMaterial({
      color, transparent: true, opacity, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    const mesh = new THREE.Mesh(geo.flat, material);
    mesh.receiveShadow = true;
    mesh.userData = userData;
    return { mesh, text: null, aspect: 1, h: 0, len: 0, center: null, up: null, right: null };
  }

  // The name as a white picture (the material gives it its colour), in
  // spaced capitals like the lettering on an architect's model.
  function setLabelText(label, text) {
    if (label.text === text) return false;
    label.text = text;
    const chars = [...String(text || '').toUpperCase()].slice(0, 40);
    const size = 64;
    const font = `800 ${size}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
    const c = document.createElement('canvas');
    let g = c.getContext('2d');
    g.font = font;
    const gap = size * 0.12;
    const widths = chars.map((ch) => g.measureText(ch).width);
    const width = widths.reduce((sum, w) => sum + w, 0) + gap * Math.max(0, chars.length - 1);
    c.width = Math.max(8, Math.ceil(width + size * 0.3));
    c.height = Math.ceil(size * 1.25);
    g = c.getContext('2d');
    g.font = font;
    g.fillStyle = '#fff';
    g.textBaseline = 'middle';
    let x = size * 0.15;
    chars.forEach((ch, i) => {
      g.fillText(ch, x, c.height / 2 + size * 0.04);
      x += widths[i] + gap;
    });
    const texture = new THREE.CanvasTexture(c);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 4;
    label.mesh.material.map?.dispose();
    label.mesh.material.map = texture;
    label.mesh.material.needsUpdate = true;
    label.aspect = c.width / c.height;
    return true;
  }

  function dropLabel(label) {
    label.mesh.material.map?.dispose();
    label.mesh.material.dispose();
  }

  // Which way is up and right on screen, along the plan's axes.
  function screenAxes() {
    const phi = turn * Math.PI / 2;
    return { phi, up: { x: -Math.sin(phi), z: -Math.cos(phi) }, right: { x: Math.cos(phi), z: -Math.sin(phi) } };
  }

  // Lay a name flat with its top-left corner `pad` in from the top-left
  // corner of rect, at most maxH tall and never longer than rect.
  function layLabel(label, rect, y, maxH, pad, at = null) {
    const { phi, up, right } = screenAxes();
    const sideways = Math.abs(up.x) > 0.5;
    const along = sideways ? rect.d : rect.w;
    const across = sideways ? rect.w : rect.d;
    const h = Math.max(0.5, Math.min(maxH, across * 0.32, (along - 2 * pad) / label.aspect));
    const len = h * label.aspect;
    let center = at;
    if (!center) {
      const cx = up.x - right.x > 0 ? rect.x + rect.w : rect.x;
      const cz = up.z - right.z > 0 ? rect.z + rect.d : rect.z;
      center = {
        x: cx - up.x * (pad + h / 2) + right.x * (pad + len / 2),
        z: cz - up.z * (pad + h / 2) + right.z * (pad + len / 2),
      };
    }
    label.mesh.position.set(center.x, y, center.z);
    label.mesh.rotation.y = phi;
    label.mesh.scale.set(len, 1, h);
    Object.assign(label, { h, len, center, up, right });
    return label;
  }

  // The building's name is painted outside, on the grass or the parking lot,
  // in the lot's top-left corner on screen, as large as fits without
  // touching the building.
  function layBuildingLabel(label, parking) {
    const { up, right } = screenAxes();
    const sideways = Math.abs(up.x) > 0.5;
    const b = buildingRect(model.building);
    const keep = parking ? KERB_W + 1 : 1.5;
    const lot = { x: 0, z: 0, w: PLOT.w, d: PLOT.d };
    const pad = parking ? 1.6 : 1.2;
    const y = parking ? 0.08 : 0.03;
    label.mesh.material.color.set(0xffffff);
    label.mesh.material.opacity = parking ? 0.9 : 0.82;
    for (let h = 6; h >= 1.4; h -= 0.4) {
      layLabel(label, lot, y, h, pad);
      const half = sideways ? { x: label.h / 2, z: label.len / 2 } : { x: label.len / 2, z: label.h / 2 };
      const c = label.center;
      const clear = c.x + half.x <= b.x - keep || b.x + b.w + keep <= c.x - half.x
        || c.z + half.z <= b.z - keep || b.z + b.d + keep <= c.z - half.z;
      if (clear) return label;
    }
    return label;
  }

  // The painted name's outline on the plan, for keeping parking bays off it.
  function labelBox(label, pad = 0) {
    if (!label.center) return null;
    const sideways = Math.abs(label.up.x) > 0.5;
    const hx = (sideways ? label.h : label.len) / 2 + pad;
    const hz = (sideways ? label.len : label.h) / 2 + pad;
    return { x0: label.center.x - hx, x1: label.center.x + hx, z0: label.center.z - hz, z1: label.center.z + hz };
  }

  function layoutNames() {
    if (!model.building) return;
    const parking = model.building.ground === 'parking';
    layBuildingLabel(buildingLabel, parking);
    if (parking) layoutParking(buildingRect(model.building));
    for (const room of model.rooms) {
      const part = roomParts.get(room.id);
      if (part) layLabel(part.label, roomRect(model.building, room), ROOM_FLOOR + 0.01, 4.2, ROOM_WALL + 0.9);
    }
    for (const tag of tags.values()) tag.stale = true;
  }

  // ---------- rooms ----------
  function makeRoom(id) {
    const map = wood.clone();
    map.needsUpdate = true;
    let hash = 0;
    for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    const floor = solid(geo.flat, lambert(FLOOR_TINTS[hash % FLOOR_TINTS.length], { map }), { cast: false });
    const walls = [0, 1, 2, 3].map(() => solid(geo.box, mat.roomWall));
    for (const mesh of [floor, ...walls]) mesh.userData = { kind: 'room', id };
    const label = makeLabel({ kind: 'room', id, name: true }, 0x334155, 0.8);
    buildingGroup.add(floor, ...walls, label.mesh);
    return { floor, walls, map, label };
  }

  function dropRoom(part) {
    buildingGroup.remove(part.floor, ...part.walls, part.label.mesh);
    part.floor.material.dispose();
    part.map.dispose();
    dropLabel(part.label);
  }

  // ---------- cameras ----------
  function makeCamera() {
    const group = new THREE.Group();
    const foot = solid(geo.tube, mat.camDark);
    place(foot, 0, 0.09, 0, 1.4, 0.18, 1.4);
    const pole = solid(geo.tube, mat.pole);
    place(pole, 0, POLE / 2, 0, 0.28, POLE, 0.28);
    const head = new THREE.Group();
    head.position.y = POLE;
    head.scale.setScalar(CAM_SIZE);
    const joint = solid(geo.ball, mat.pole);
    joint.scale.setScalar(0.32);
    const nose = new THREE.Group(); // tipped down a little, like a real one
    nose.rotation.x = 0.32;
    const body = solid(geo.box, mat.camBody);
    place(body, 0, 0.1, 0.45, 1.15, 0.95, 2.3);
    const hood = solid(geo.box, mat.hood);
    place(hood, 0, 0.64, 0.6, 1.32, 0.12, 2.7);
    const lens = solid(geo.tube, mat.camDark, { cast: false });
    lens.rotation.x = Math.PI / 2;
    place(lens, 0, 0.1, 1.62, 0.36, 0.1, 0.36);
    const light = new THREE.Mesh(geo.ball, led.other);
    place(light, 0.38, -0.2, 1.62, 0.11, 0.11, 0.11);
    nose.add(body, hood, lens, light);
    head.add(joint, nose);
    const ring = new THREE.Mesh(geo.ring, mat.ring);
    ring.position.y = 0.06;
    ring.visible = false;
    // On a wall the pole goes and an arm holds the camera out from the wall.
    const arm = solid(geo.box, mat.pole);
    const plate = solid(geo.box, mat.camDark);
    group.add(foot, pole, head, ring, arm, plate);
    const wedge = new THREE.Mesh(new THREE.BufferGeometry(), mat.view);
    wedge.frustumCulled = false;
    world.add(group, wedge);
    return {
      group, head, hood, light, ring, wedge, foot, pole, arm, plate,
      point: null, floorY: 0, headAt: null, headY: 0,
    };
  }

  // A camera on a wall hangs on an arm just below the top of the wall; one
  // away from the walls stands on its pole.
  function mountCamera(part, cam, room) {
    const side = wallSide(model, cam);
    const onWall = Boolean(side);
    part.foot.visible = !onWall;
    part.pole.visible = !onWall;
    part.arm.visible = onWall;
    part.plate.visible = onWall;
    if (!onWall) {
      part.head.position.set(0, POLE, 0);
      part.headAt = part.point;
      part.headY = part.floorY + POLE;
      return;
    }
    // How far the camera's spot is from the face of its wall.
    const reach = room ? CAM_PAD - ROOM_WALL : CAM_R_OUT;
    const back = Math.max(0, reach - ARM);
    const mount = (room ? ROOM_MOUNT : OUTSIDE_MOUNT) - part.floorY;
    const turnTo = Math.atan2(side.x, side.z);
    part.head.position.set(-side.x * back, mount, -side.z * back);
    part.arm.position.set(-side.x * (back + ARM / 2), mount, -side.z * (back + ARM / 2));
    part.arm.scale.set(0.3, 0.3, ARM);
    part.arm.rotation.y = turnTo;
    part.plate.position.set(-side.x * (back + ARM), mount, -side.z * (back + ARM));
    part.plate.scale.set(1.3, 1.6, 0.2);
    part.plate.rotation.y = turnTo;
    part.headAt = { x: part.point.x - side.x * back, z: part.point.z - side.z * back };
    part.headY = part.floorY + mount;
  }

  function dropCamera(part) {
    world.remove(part.group, part.wedge);
    part.wedge.geometry.dispose();
  }

  // What a camera looks at, drawn on the floor: a fan from the camera that
  // stops at its room's walls.
  function fanShape(point, rotation, bounds) {
    const reach = 26;
    const half = rad(38);
    let shape = [[point.x, point.z]];
    for (let i = 0; i <= 10; i += 1) {
      const a = rad(rotation) - half + (2 * half * i) / 10;
      shape.push([point.x + Math.sin(a) * reach, point.z - Math.cos(a) * reach]);
    }
    const cut = (points, inside, cross) => {
      const out = [];
      points.forEach((p, i) => {
        const q = points[(i + 1) % points.length];
        if (inside(p)) out.push(p);
        if (inside(p) !== inside(q)) out.push(cross(p, q));
      });
      return out;
    };
    const atX = (x) => (p, q) => [x, p[1] + (q[1] - p[1]) * (x - p[0]) / (q[0] - p[0])];
    const atZ = (z) => (p, q) => [p[0] + (q[0] - p[0]) * (z - p[1]) / (q[1] - p[1]), z];
    shape = cut(shape, (p) => p[0] >= bounds.x, atX(bounds.x));
    shape = cut(shape, (p) => p[0] <= bounds.x + bounds.w, atX(bounds.x + bounds.w));
    shape = cut(shape, (p) => p[1] >= bounds.z, atZ(bounds.z));
    shape = cut(shape, (p) => p[1] <= bounds.z + bounds.d, atZ(bounds.z + bounds.d));
    return { shape, reach };
  }

  function layoutFan(part, cam, bounds) {
    const { shape, reach } = fanShape(part.point, cam.rotation, bounds);
    const positions = [];
    const colors = [];
    const index = [];
    shape.forEach(([x, z], i) => {
      positions.push(x, part.floorY + 0.05, z);
      const far = Math.hypot(x - part.point.x, z - part.point.z) / reach;
      colors.push(1, 1, 1, Math.max(0, 1 - far * far));
      if (i >= 2) index.push(0, i - 1, i);
    });
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 4));
    geometry.setIndex(index);
    part.wedge.geometry.dispose();
    part.wedge.geometry = geometry;
  }

  // ---------- floating names and buttons ----------
  const template = (id) => document.getElementById(id).content.firstElementChild.cloneNode(true);

  function addTag(key, el, options) {
    labelLayer.appendChild(el);
    const tag = { el, w: 0, h: 0, stale: true, align: 'center', fixed: false, order: 5, ...options };
    tags.set(key, tag);
    return tag;
  }

  function dropTag(key) {
    const tag = tags.get(key);
    tag?.el.remove();
    tag?.leader?.remove();
    tags.delete(key);
  }

  // A thin line from a camera's name to the camera, drawn when the name had to
  // move away from it to keep clear of other names.
  const SVG = 'http://www.w3.org/2000/svg';
  const leaderLayer = document.createElementNS(SVG, 'svg');
  leaderLayer.setAttribute('class', 'plan3d-leaders');
  leaderLayer.setAttribute('aria-hidden', 'true');
  labelLayer.before(leaderLayer);

  function drawLeader(tag, spot, x, y) {
    if (!tag.leader) {
      // Dark under light, so the line shows on the pale floor and on grass.
      tag.leader = document.createElementNS(SVG, 'g');
      tag.leader.append(document.createElementNS(SVG, 'line'), document.createElementNS(SVG, 'line'));
      leaderLayer.appendChild(tag.leader);
    }
    const nx = Math.min(Math.max(spot?.x ?? 0, x + 6), x + tag.w - 6);
    const ny = Math.min(Math.max(spot?.y ?? 0, y), y + tag.h);
    const far = spot ? Math.hypot(spot.x - nx, spot.y - ny) : 0;
    if (far < 9) {
      tag.leader.setAttribute('class', 'off');
      return;
    }
    tag.leader.setAttribute('class', tag.el.classList.contains('active') ? 'active' : '');
    for (const line of tag.leader.children) {
      line.setAttribute('x1', nx.toFixed(1));
      line.setAttribute('y1', ny.toFixed(1));
      line.setAttribute('x2', spot.x.toFixed(1));
      line.setAttribute('y2', spot.y.toFixed(1));
    }
  }

  const setText = (el, text) => {
    if (el.textContent === text) return false;
    el.textContent = text;
    return true;
  };

  // Arrow keys move things the way they look on screen, whichever side the
  // model is being viewed from.
  function keyStep(e) {
    const size = e.shiftKey ? 5 : 1;
    const across = { ArrowLeft: -1, ArrowRight: 1 }[e.key] || 0;
    const away = { ArrowUp: 1, ArrowDown: -1 }[e.key] || 0;
    if (!across && !away) return null;
    const x = across * Math.cos(view.az) - away * Math.sin(view.az);
    const z = -across * Math.sin(view.az) - away * Math.cos(view.az);
    return Math.abs(x) >= Math.abs(z) ? { dx: Math.sign(x) * size, dy: 0 } : { dx: 0, dy: Math.sign(z) * size };
  }

  const roomOf = (id) => model.rooms.find((room) => room.id === id);
  const hostRoom = (id) => host.building()?.rooms.find((room) => room.id === id);

  function makeRoomTag(id) {
    const el = template('room-template');
    el.dataset.roomId = id;
    const name = el.querySelector('.plan-room-name');
    name.addEventListener('click', () => {
      if (!editing) return;
      const room = hostRoom(id);
      if (room) host.rename('room', room);
    });
    name.addEventListener('keydown', (e) => {
      if (!editing) return;
      const step = keyStep(e);
      const room = roomOf(id);
      if (!step || !room) return;
      e.preventDefault();
      const limits = roomLimits(model.building);
      const layout = constrainRoom(room, limits);
      layout.x = percent(layout.x + step.dx, 0, 100 - layout.w);
      layout.y = percent(layout.y + step.dy, 0, 100 - layout.h);
      if (tryChange((next) => Object.assign(next.rooms.find((r) => r.id === id), layout))) host.saveRoom(id, layout);
    });
    el.querySelector('.plan-add-cam').addEventListener('click', () => {
      host.addCamera({ buildingId: model.building.id, roomId: id });
    });
    el.querySelector('.plan-room-close').addEventListener('click', () => {
      if (!editing) return;
      const room = hostRoom(id);
      if (room) host.deleteRoom(room);
    });
    // The room's buttons sit in its bottom-left corner on screen, clear of
    // the name painted in the top-left one. (The name button itself is only
    // seen when the keyboard reaches it, style.css.)
    addTag(`room:${id}`, el, {
      order: 2,
      align: 'above-left',
      anchor: () => {
        const room = roomOf(id);
        if (!room) return null;
        const rect = roomRect(model.building, room);
        const { up, right } = screenAxes();
        const pad = ROOM_WALL + 1;
        const x = (-up.x - right.x > 0 ? rect.x + rect.w : rect.x) + (up.x + right.x) * pad;
        const z = (-up.z - right.z > 0 ? rect.z + rect.d : rect.z) + (up.z + right.z) * pad;
        return [x, ROOM_FLOOR, z];
      },
    });

    const handle = template('room-resize-template');
    handle.addEventListener('pointerdown', (e) => startResize(e, id));
    handle.addEventListener('keydown', (e) => {
      if (!editing) return;
      const step = keyStep(e);
      const room = roomOf(id);
      if (!step || !room) return;
      e.preventDefault();
      const limits = roomLimits(model.building);
      const layout = constrainRoom(room, limits);
      layout.w = percent(layout.w + step.dx, limits.minW, 100 - layout.x);
      layout.h = percent(layout.h + step.dy, limits.minH, 100 - layout.y);
      if (tryChange((next) => Object.assign(next.rooms.find((r) => r.id === id), layout))) host.saveRoom(id, layout);
    });
    addTag(`room-resize:${id}`, handle, {
      order: 0,
      fixed: true,
      shift: -5,
      anchor: () => {
        const rect = roomRect(model.building, roomOf(id));
        return [rect.x + rect.w, ROOM_FLOOR, rect.z + rect.d];
      },
    });
  }

  const cameraOf = (id) => model.cameras.find((c) => c.id === id);

  function makeCameraTag(id) {
    const el = template('camera-marker-template');
    el.dataset.cameraId = id;
    el.addEventListener('click', (e) => {
      if (!e.target.closest('button')) host.selectCamera(id);
    });
    el.querySelector('.plan-camera-rotate').addEventListener('click', () => turnCamera(id));
    el.addEventListener('keydown', (e) => {
      if (e.target.closest('button')) return;
      if (e.key === 'Enter' || e.key === ' ') host.selectCamera(id);
      else if (e.key.toLowerCase() === 'r') turnCamera(id);
      else if (!nudgeCamera(id, e)) return;
      e.preventDefault();
    });
    addTag(`camera:${id}`, el, {
      order: 4,
      align: 'above',
      camera: id,
      anchor: () => {
        const part = cameraParts.get(id);
        return part?.headAt ? [part.headAt.x, part.headY + 1.3 * CAM_SIZE, part.headAt.z] : null;
      },
    });
  }

  async function turnCamera(id) {
    if (!editing) return;
    const cam = cameraOf(id);
    if (!cam) return;
    const rotation = (cam.rotation + 45) % 360;
    tryChange((next) => { next.cameras.find((c) => c.id === id).rotation = rotation; });
    await host.saveMarker(id, { x: cam.x, y: cam.y, rotation });
    refresh(true);
  }

  // Arrow keys on a camera (while editing) move it the way it looks on
  // screen; it goes onto a wall it comes close to, like a dragged one.
  function nudgeCamera(id, e) {
    if (!editing) return false;
    const step = keyStep(e);
    const cam = cameraOf(id);
    const part = cameraParts.get(id);
    if (!step || !cam || !part?.point) return false;
    // Off a wall it takes one long step, or the wall would pull it back.
    const side = wallSide(model, cam);
    const leaving = side && step.dx * side.x + step.dy * side.z > 0;
    const size = leaving ? (SNAP + 0.3) / Math.hypot(step.dx, step.dy) : 1;
    const point = { x: part.point.x + step.dx * size, z: part.point.z + step.dy * size };
    const marker = leaving ? markerAt(model, cam, point) : snapToWall(model, cam, point);
    if (marker && tryChange((next) => Object.assign(next.cameras.find((c) => c.id === id), marker))) {
      const now = cameraOf(id);
      host.saveMarker(id, { x: now.x, y: now.y, rotation: now.rotation });
    }
    return true;
  }

  // Building title, building corner handle and the "no rooms yet" note are
  // already in the page.
  // The building's name is painted; this button over it is for the keyboard
  // (Enter renames, arrow keys move the building) and is seen only when it has
  // the focus, so it does not push other names away.
  addTag('building-name', buildingNameEl, {
    order: 1,
    ghost: true,
    anchor: () => (buildingLabel.center ? [buildingLabel.center.x, SLAB, buildingLabel.center.z] : null),
  });
  // The corner handles are pushed apart a little (shift, in screen pixels) so
  // a room in the building's corner does not put its handle on the building's.
  addTag('building-resize', buildingResizeEl, {
    order: 0,
    fixed: true,
    shift: 9,
    anchor: () => {
      const rect = buildingRect(model.building);
      return [rect.x + rect.w, 0, rect.z + rect.d];
    },
  });
  addTag('empty', emptyEl, {
    order: 6,
    fixed: true,
    align: 'below',
    anchor: () => {
      const rect = buildingRect(model.building);
      return [rect.x + rect.w / 2, SLAB, rect.z + rect.d / 2];
    },
  });

  buildingNameEl.addEventListener('click', () => {
    if (!editing) return;
    const building = host.building();
    if (building) host.rename('building', building);
  });
  buildingNameEl.addEventListener('keydown', (e) => {
    if (!editing || !model.building) return;
    const step = keyStep(e);
    if (!step) return;
    e.preventDefault();
    const origin = constrainBuilding(model.building);
    const layout = constrainBuilding({ ...origin, x: origin.x + step.dx, y: origin.y + step.dy });
    if (tryChange((next) => Object.assign(next.building, layout))) host.saveBuilding(layout);
  });
  // The building's corner handle works even while the layout is locked.
  buildingResizeEl.addEventListener('pointerdown', (e) => startResize(e, null));
  buildingResizeEl.addEventListener('keydown', (e) => {
    if (!model.building) return;
    const step = keyStep(e);
    if (!step) return;
    e.preventDefault();
    const origin = constrainBuilding(model.building);
    const layout = constrainBuilding({ ...origin, w: origin.w + step.dx, h: origin.h + step.dy });
    if (tryChange((next) => Object.assign(next.building, layout))) host.saveBuilding(layout);
  });

  // ---------- bringing the scene in line with the data ----------
  function syncScene() {
    const has = Boolean(model.building);
    buildingGroup.visible = has;
    for (const [id, part] of roomParts) {
      if (has && roomOf(id)) continue;
      dropRoom(part);
      roomParts.delete(id);
      dropTag(`room:${id}`);
      dropTag(`room-resize:${id}`);
    }
    for (const [id, part] of cameraParts) {
      if (has && cameraOf(id)) continue;
      dropCamera(part);
      cameraParts.delete(id);
      dropTag(`camera:${id}`);
    }
    if (has) {
      for (const room of model.rooms) {
        if (!roomParts.has(room.id)) {
          roomParts.set(room.id, makeRoom(room.id));
          makeRoomTag(room.id);
        }
        const tag = tags.get(`room:${room.id}`);
        const name = tag.el.querySelector('.plan-room-name');
        setText(name, room.name);
        setLabelText(roomParts.get(room.id).label, room.name);
        name.title = editing ? `Rename ${room.name}` : room.name;
        name.tabIndex = editing ? 0 : -1;
        const add = tag.el.querySelector('.plan-add-cam');
        add.title = `Add a camera to ${room.name}`;
        add.setAttribute('aria-label', add.title);
        const close = tag.el.querySelector('.plan-room-close');
        close.title = `Delete ${room.name}`;
        close.setAttribute('aria-label', close.title);
        tags.get(`room-resize:${room.id}`).el.setAttribute('aria-label', `Resize ${room.name}`);
      }
      for (const cam of model.cameras) {
        if (!cameraParts.has(cam.id)) {
          cameraParts.set(cam.id, makeCamera());
          makeCameraTag(cam.id);
        }
        const tag = tags.get(`camera:${cam.id}`);
        if (setText(tag.el.querySelector('.plan-camera-text'), cam.name)) tag.stale = true;
        tag.el.setAttribute('aria-label', `${cam.name} camera. Click to view.`);
        tag.el.dataset.state = cam.state;
        tag.el.classList.toggle('active', cam.id === selectedId);
        tag.order = cam.id === selectedId ? 3 : 4;
      }
      setCrowded();
      if (setText(buildingNameEl, model.building.name)) tags.get('building-name').stale = true;
      setLabelText(buildingLabel, model.building.name);
      buildingNameEl.title = editing ? `Rename ${model.building.name}` : model.building.name;
    }
    buildingNameEl.tabIndex = editing ? 0 : -1;
    for (const key of ['building-name', 'building-resize']) tags.get(key).gone = !has;
    groundButton.disabled = !has;
    showGround();
    tags.get('empty').gone = !has || model.rooms.length > 0;
    pickables = [slab, ...outerWalls, ...coping, buildingLabel.mesh];
    for (const part of roomParts.values()) pickables.push(part.floor, ...part.walls, part.label.mesh);
    layoutScene();
  }

  // On a narrow board with many cameras only the camera being shown keeps its
  // name; the others are a coloured dot (style.css), and a tap shows theirs.
  function setCrowded() {
    const crowded = board.classList.contains('compact') && model.cameras.length > 3;
    if (!crowded && !board.classList.contains('crowded')) return;
    board.classList.toggle('crowded', crowded);
    for (const tag of tags.values()) if (tag.camera) tag.stale = true;
  }

  function layoutScene() {
    if (model.building) {
      const rect = buildingRect(model.building);
      place(slab, rect.x + rect.w / 2, SLAB / 2, rect.z + rect.d / 2, rect.w, SLAB, rect.d);
      slabTexture.repeat.set(rect.w / 9, rect.d / 9);
      layoutBox(outerWalls, rect, H_OUT, WALL, 0);
      layoutBox(coping, { x: rect.x - 0.15, z: rect.z - 0.15, w: rect.w + 0.3, d: rect.d + 0.3 }, 0.3, WALL + 0.3, H_OUT);
      const parking = model.building.ground === 'parking';
      parkingGroup.visible = parking; // its bays are laid out with the names
      lawn.visible = !parking;
      greenery.visible = !parking;
      for (const room of model.rooms) {
        const part = roomParts.get(room.id);
        if (!part) continue;
        const box = roomRect(model.building, room);
        place(part.floor, box.x + box.w / 2, ROOM_FLOOR, box.z + box.d / 2, box.w, 1, box.d);
        part.map.repeat.set(box.w / 13, box.d / 13);
        layoutBox(part.walls, box, H_ROOM, ROOM_WALL, SLAB);
        const material = room.id === hotRoomId ? mat.wallActive : mat.roomWall;
        for (const wall of part.walls) wall.material = material;
      }
      for (const cam of model.cameras) {
        const part = cameraParts.get(cam.id);
        const point = cameraPoint(model, cam);
        if (!part || !point) continue;
        const room = cam.roomId ? roomOf(cam.roomId) : null;
        part.point = point;
        part.floorY = room ? ROOM_FLOOR : (model.building.ground === 'parking' ? KERB + 0.02 : 0.01);
        part.group.position.set(point.x, part.floorY, point.z);
        mountCamera(part, cam, room);
        part.head.rotation.y = Math.PI - rad(cam.rotation);
        const chosen = cam.id === selectedId;
        part.ring.visible = chosen;
        part.hood.material = chosen ? mat.hoodActive : mat.hood;
        part.light.material = led[cam.state] || led.other;
        part.wedge.material = chosen ? mat.viewActive : mat.view;
        let bounds = { x: -MARGIN, z: -MARGIN, w: PLOT.w + 2 * MARGIN, d: PLOT.d + 2 * MARGIN };
        if (room) {
          const box = roomRect(model.building, room);
          bounds = { x: box.x + ROOM_WALL, z: box.z + ROOM_WALL, w: box.w - 2 * ROOM_WALL, d: box.d - 2 * ROOM_WALL };
        }
        layoutFan(part, cam, bounds);
      }
      layoutNames();
    }
    renderer.shadowMap.needsUpdate = true;
    invalidate();
  }

  // Called by app.js whenever its data may have changed (and every few seconds
  // by its camera poll), so it does nothing unless something really changed.
  function refresh(force = false) {
    if (gesture?.edits && !force) return;
    const next = readModel();
    const nowEditing = host.editing();
    const nowSelected = host.selectedCameraId();
    const signature = JSON.stringify([next, nowEditing, nowSelected]);
    if (signature === lastSignature) return;
    // Not on the first drawing: only when the camera being shown changes.
    const picked = lastSignature !== null && nowSelected !== selectedId;
    lastSignature = signature;
    if (nowEditing !== editing) {
      for (const tag of tags.values()) tag.stale = true;
      if (!nowEditing) hotRoomId = '';
    }
    model = next;
    editing = nowEditing;
    selectedId = nowSelected;
    syncScene();
    if (picked) pulse(selectedId);
  }

  // A short ripple around a camera when it becomes the one being shown.
  function pulse(id) {
    const part = cameraParts.get(id);
    if (!part || CALM) return;
    tween(700, (k) => {
      part.ring.scale.setScalar(1 + (1 - k) * 1.6);
      mat.ring.opacity = 0.35 + 0.55 * k;
    });
  }

  // ---------- the viewpoint ----------
  const view = { az: -0.3, polar: TILT, zoom: 1, target: new THREE.Vector3(), touched: false };
  let width = 1;
  let height = 1;
  // A board taller than it is wide (a phone held upright) is looked at along
  // the lawn's long side and from higher up, so the model fills it.
  const upright = () => height > width * 1.05;
  const homeAz = () => (upright() ? -Math.PI / 2 + 0.3 : -0.3);
  const homePolar = () => (upright() ? 0.62 : TILT);
  const probe = new THREE.Vector3();
  const fitPoints = [];
  for (const x of [-1, 1]) {
    for (const z of [-1, 1]) {
      fitPoints.push([x * (PLOT.w / 2 + MARGIN), 0, z * (PLOT.d / 2 + MARGIN)]);
      fitPoints.push([x * PLOT.w / 2, POLE + 3, z * PLOT.d / 2]);
    }
  }

  function aim(distance, target) {
    const flat = Math.sin(view.polar) * distance;
    camera.position.set(
      target.x + flat * Math.sin(view.az),
      target.y + Math.cos(view.polar) * distance,
      target.z + flat * Math.cos(view.az),
    );
    camera.lookAt(target);
    camera.updateMatrixWorld();
  }

  // The distance from which the whole lawn just fits the board.
  const origin = new THREE.Vector3();
  function fitDistance() {
    let near = 40;
    let far = 1600;
    for (let i = 0; i < 22; i += 1) {
      const middle = (near + far) / 2;
      aim(middle, origin);
      const fits = fitPoints.every(([x, y, z]) => {
        probe.set(x, y, z).project(camera);
        return Math.abs(probe.x) <= 0.95 && probe.y <= 0.8 && probe.y >= -0.9;
      });
      if (fits) far = middle; else near = middle;
    }
    return far;
  }

  function applyView() {
    view.polar = clamp(view.polar, 0.02, 1.25);
    view.zoom = clamp(view.zoom, 0.25, 1.3);
    view.target.x = clamp(view.target.x, -PLOT.w / 2, PLOT.w / 2);
    view.target.z = clamp(view.target.z, -PLOT.d / 2, PLOT.d / 2);
    const distance = fitDistance() * view.zoom;
    aim(distance, view.target);
    const quarter = Math.round(view.az / (Math.PI / 2));
    if (quarter !== turn) {
      turn = quarter;
      layoutNames();
    }
    const flatView = view.polar < 0.12;
    if (modeButton.dataset.mode !== String(flatView)) {
      modeButton.dataset.mode = String(flatView);
      modeButton.textContent = flatView ? '3D' : '2D';
      modeButton.title = flatView ? 'Look at the building from the side again' : 'Look straight down at the building';
    }
    invalidate();
  }

  // ---------- drawing ----------
  let queued = false;
  const tweens = [];

  function invalidate() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(frame);
  }

  function tween(ms, step, done) {
    if (CALM) {
      step(1);
      done?.();
      invalidate();
      return;
    }
    tweens.push({ start: performance.now(), ms, step, done });
    invalidate();
  }

  function frame(now) {
    queued = false;
    for (const item of [...tweens]) {
      const t = clamp((now - item.start) / item.ms, 0, 1);
      item.step(1 - (1 - t) ** 3);
      if (t >= 1) {
        tweens.splice(tweens.indexOf(item), 1);
        item.done?.();
      }
    }
    renderer.render(scene, camera);
    placeTags();
    if (tweens.length) invalidate();
  }

  function moveView(to, ms = 450) {
    const from = { az: view.az, polar: view.polar, zoom: view.zoom, x: view.target.x, z: view.target.z };
    const goal = { ...from, ...to };
    // Turn the short way round.
    goal.az = from.az + Math.atan2(Math.sin(goal.az - from.az), Math.cos(goal.az - from.az));
    tween(ms, (k) => {
      view.az = from.az + (goal.az - from.az) * k;
      view.polar = from.polar + (goal.polar - from.polar) * k;
      view.zoom = from.zoom + (goal.zoom - from.zoom) * k;
      view.target.set(from.x + (goal.x - from.x) * k, 0, from.z + (goal.z - from.z) * k);
      applyView();
    });
  }

  function toScreen(x, y, z) {
    probe.set(x + world.position.x, y, z + world.position.z).project(camera);
    return { x: (probe.x + 1) / 2 * width, y: (1 - probe.y) / 2 * height, shown: probe.z > -1 && probe.z < 1 };
  }

  // Put every name and button over its place in the model. Names never sit on
  // top of each other or of a handle: one that would is nudged up or down.
  let fixedRects = [];
  const NUDGES = [[0, 0], [0, -1], [0, 1], [0, -2], [0, 2], [1, 0], [-1, 0], [1, -1], [-1, -1], [1, 1], [-1, 1],
    [0, -3], [0, 3], [2, 0], [-2, 0], [2, -1], [-2, -1]];
  function placeTags() {
    const list = [...tags.values()].sort((a, b) => a.order - b.order);
    for (const tag of list) {
      if (!tag.stale) continue;
      tag.w = tag.el.offsetWidth;
      tag.h = tag.el.offsetHeight;
      tag.stale = false;
    }
    // Names keep clear of each other, of the handles and of the cameras
    // themselves (a name may sit right above its own camera).
    const taken = [...fixedRects];
    // The names painted on the floors stay readable: nothing floats over them.
    for (const label of [buildingLabel, ...[...roomParts.values()].map((part) => part.label)]) {
      if (!label.center || !model.building) continue;
      const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => toScreen(
        label.center.x + label.right.x * a * label.len / 2 + label.up.x * b * label.h / 2,
        label.mesh.position.y,
        label.center.z + label.right.z * a * label.len / 2 + label.up.z * b * label.h / 2,
      ));
      if (!corners.every((c) => c.shown)) continue;
      const xs = corners.map((c) => c.x);
      const ys = corners.map((c) => c.y);
      const left = Math.min(...xs);
      const high = Math.min(...ys);
      taken.push({ x: left, y: high, w: Math.max(...xs) - left, h: Math.max(...ys) - high });
    }
    for (const [id, part] of cameraParts) {
      if (!part.point) continue;
      const foot = toScreen(part.headAt.x, part.floorY, part.headAt.z);
      const top = toScreen(part.headAt.x, part.headY + CAM_SIZE, part.headAt.z);
      if (!foot.shown || !top.shown) continue;
      const reach = Math.max(8, Math.hypot(top.x - foot.x, top.y - foot.y) * 0.3);
      const left = Math.min(foot.x, top.x) - reach;
      const high = Math.min(foot.y, top.y);
      taken.push({
        x: left, y: high, w: Math.abs(top.x - foot.x) + 2 * reach, h: Math.abs(top.y - foot.y) + 4, camera: id,
      });
    }
    // How much of a tag at x, y would be on top of what is already there.
    // A camera's name starts right above that camera, so there the camera is
    // not in its way; once moved (own), the name keeps off its camera too.
    const covered = (x, y, tag, own) => taken.reduce((sum, r) => (!own && r.camera && r.camera === tag.camera ? sum
      : sum + Math.max(0, Math.min(x + tag.w, r.x + r.w) - Math.max(x, r.x) + 3)
      * Math.max(0, Math.min(y + tag.h, r.y + r.h) - Math.max(y, r.y) + 3)), 0);
    for (const tag of list) {
      const at = tag.gone || !tag.w || !model.building ? null : tag.anchor();
      const spot = at ? toScreen(at[0], at[1], at[2]) : null;
      // Zoomed in, a thing outside the picture takes its name with it.
      const seen = spot?.shown && spot.x > -12 && spot.x < width + 12 && spot.y > -12 && spot.y < height + 12;
      if (!seen) {
        tag.el.classList.add('off');
        if (tag.camera) drawLeader(tag, null, 0, 0);
        continue;
      }
      let x = (tag.align === 'above-left' ? spot.x : spot.x - tag.w / 2) + (tag.shift || 0);
      let y = ({ above: spot.y - tag.h - 4, below: spot.y + 6, 'above-left': spot.y - tag.h }[tag.align]
        ?? spot.y - tag.h / 2) + (tag.shift || 0);
      if (tag.ghost) {
        tag.el.classList.remove('off');
        tag.el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
        continue;
      }
      if (!tag.fixed) {
        // Names stay whole: never cut off by the edge of the board.
        const inX = (value) => clamp(value, 3, Math.max(3, width - tag.w - 3));
        const inY = (value) => clamp(value, 3, Math.max(3, height - tag.h - 3));
        const moved = inX(x) !== x || inY(y) !== y;
        const x0 = x;
        const y0 = y;
        x = inX(x0);
        y = inY(y0);
        if (covered(x, y, tag, moved)) {
          // Nearest first: straight up or down, then to one side.
          const up = tag.h + 4;
          const side = tag.w / 2 + 12;
          let best = null;
          for (const [nx, ny] of NUDGES) {
            const cx = inX(x0 + nx * side);
            const cy = inY(y0 + ny * up);
            const amount = covered(cx, cy, tag, moved || nx || ny);
            if (best && amount >= best.amount) continue;
            best = { amount, x: cx, y: cy };
            if (!amount) break;
          }
          ({ x, y } = best);
        }
      }
      taken.push({ x, y, w: tag.w, h: tag.h });
      tag.el.classList.remove('off');
      tag.el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
      if (tag.camera) drawLeader(tag, spot, x, y);
    }
  }

  // ---------- mouse and touch ----------
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const floor = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const hit = new THREE.Vector3();

  function setRay(clientX, clientY) {
    const box = canvas.getBoundingClientRect();
    ndc.set((clientX - box.left) / box.width * 2 - 1, -((clientY - box.top) / box.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    return box;
  }

  // The point of the plan under the pointer, at height y.
  function planPoint(clientX, clientY, y = 0) {
    setRay(clientX, clientY);
    floor.constant = -y;
    if (!raycaster.ray.intersectPlane(floor, hit)) return null;
    const x = hit.x - world.position.x;
    const z = hit.z - world.position.z;
    return Math.abs(x) > 2000 || Math.abs(z) > 2000 ? null : { x, z };
  }

  // What is under the pointer. A point of a room's floor near its painted
  // name counts as the name, so the name is easy to hit with a finger.
  function partUnder(clientX, clientY) {
    setRay(clientX, clientY);
    scene.updateMatrixWorld();
    const first = raycaster.intersectObjects(pickables, false)[0];
    if (!first) return null;
    const found = first.object.userData;
    if (found.kind === 'room' && !found.name) {
      const box = labelBox(roomParts.get(found.id)?.label || {}, 1.2);
      const x = first.point.x - world.position.x;
      const z = first.point.z - world.position.z;
      if (box && x >= box.x0 && x <= box.x1 && z >= box.z0 && z <= box.z1) return { ...found, name: true };
    }
    return found;
  }

  // Cameras are small, so they are found by how close the pointer is to the
  // pole and head on screen; a finger gets a wider margin than a mouse.
  function cameraUnder(clientX, clientY, pointerType) {
    const box = canvas.getBoundingClientRect();
    const px = clientX - box.left;
    const py = clientY - box.top;
    let best = null;
    let bestDistance = pointerType === 'mouse' ? 14 : 24;
    for (const [id, part] of cameraParts) {
      if (!part.headAt) continue;
      const foot = toScreen(part.headAt.x, part.floorY, part.headAt.z);
      const top = toScreen(part.headAt.x, part.headY + 0.3, part.headAt.z);
      if (!foot.shown || !top.shown) continue;
      const dx = top.x - foot.x;
      const dy = top.y - foot.y;
      const along = clamp(((px - foot.x) * dx + (py - foot.y) * dy) / (dx * dx + dy * dy || 1), 0, 1);
      const head = Math.hypot(px - top.x, py - top.y) - Math.hypot(dx, dy) * 0.3;
      const distance = Math.min(Math.hypot(px - foot.x - dx * along, py - foot.y - dy * along), head);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = id;
      }
    }
    return best;
  }

  const pointers = new Map();

  function setHotRoom(id) {
    if (hotRoomId === id) return;
    hotRoomId = id;
    layoutScene();
  }

  function finishGesture(commit = true) {
    const done = gesture;
    gesture = null;
    canvas.classList.remove('dragging');
    if (!done) return;
    if (done.type === 'room') setHotRoom('');
    if (!commit || !done.moved) {
      if (done.edits) refresh(true);
      return;
    }
    let saved = null;
    if (done.type === 'room') saved = host.saveRoom(done.id, { ...roomOf(done.id) });
    else if (done.type === 'building') saved = host.saveBuilding({ ...model.building });
    else if (done.type === 'camera') {
      const cam = cameraOf(done.id);
      saved = host.saveMarker(done.id, { x: cam.x, y: cam.y, rotation: cam.rotation });
    }
    if (saved) Promise.resolve(saved).finally(() => refresh(true));
  }

  function startPinch() {
    finishGesture();
    const [a, b] = [...pointers.values()];
    const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    gesture = {
      type: 'pinch',
      spread: Math.hypot(a.x - b.x, a.y - b.y) || 1,
      zoom: view.zoom,
      grab: planPoint(middle.x, middle.y),
    };
    view.touched = true;
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button > 2) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    hold(canvas, e.pointerId);
    if (pointers.size === 2) return startPinch();
    if (pointers.size > 2) return;
    tweens.length = 0;
    const start = { x: e.clientX, y: e.clientY, pointer: e.pointerId };
    const cam = e.button === 0 ? cameraUnder(e.clientX, e.clientY, e.pointerType) : null;
    if (cam) {
      const part = cameraParts.get(cam);
      const grab = planPoint(e.clientX, e.clientY, part.floorY);
      gesture = {
        type: 'camera', id: cam, ...start, edits: false, moved: false,
        offset: grab ? { x: part.point.x - grab.x, z: part.point.z - grab.z } : { x: 0, z: 0 },
        rotation: cameraOf(cam)?.rotation,
      };
      return;
    }
    const turning = e.button === 0 && !e.shiftKey;
    const under = editing && turning && model.building ? partUnder(e.clientX, e.clientY) : null;
    if (under?.kind === 'building' && under.name) {
      // The building's name is out on the lot: a click renames, a drag turns.
      gesture = { type: 'turn', ...start, az: view.az, polar: view.polar, onName: true, renames: 'building' };
      canvas.classList.add('dragging');
      return;
    }
    if (under) {
      const grab = planPoint(e.clientX, e.clientY);
      if (!grab) return;
      if (under.kind === 'room') {
        const limits = roomLimits(model.building);
        gesture = {
          type: 'room', id: under.id, ...start, grab, edits: true, moved: false, onName: under.name,
          from: constrainRoom(roomOf(under.id), limits),
        };
        setHotRoom(under.id);
      } else {
        gesture = {
          type: 'building', ...start, grab, edits: true, moved: false, onName: under.name,
          from: constrainBuilding(model.building),
        };
      }
      canvas.classList.add('dragging');
      return;
    }
    gesture = turning
      ? { type: 'turn', ...start, az: view.az, polar: view.polar }
      : { type: 'slide', ...start, grab: planPoint(e.clientX, e.clientY) };
    canvas.classList.add('dragging');
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) {
      if (e.pointerType === 'mouse') hover(e);
      return;
    }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!gesture) return;
    if (gesture.type === 'pinch') {
      if (pointers.size < 2) return;
      const [a, b] = [...pointers.values()];
      view.zoom = gesture.zoom * gesture.spread / (Math.hypot(a.x - b.x, a.y - b.y) || 1);
      applyView();
      const now = planPoint((a.x + b.x) / 2, (a.y + b.y) / 2);
      if (gesture.grab && now) {
        view.target.x += gesture.grab.x - now.x;
        view.target.z += gesture.grab.z - now.z;
        applyView();
      }
      return;
    }
    if (e.pointerId !== gesture.pointer) return;
    const dx = e.clientX - gesture.x;
    const dy = e.clientY - gesture.y;
    if (gesture.type === 'turn') {
      view.az = gesture.az - dx * 0.006;
      view.polar = gesture.polar - dy * 0.005;
      view.touched = true;
      applyView();
    } else if (gesture.type === 'slide') {
      const now = planPoint(e.clientX, e.clientY);
      if (!gesture.grab || !now) return;
      view.target.x += gesture.grab.x - now.x;
      view.target.z += gesture.grab.z - now.z;
      view.touched = true;
      applyView();
    } else if (gesture.type === 'camera') {
      if (!editing) return;
      if (!gesture.edits && Math.hypot(dx, dy) < 6) return;
      gesture.edits = true;
      canvas.classList.add('dragging');
      const part = cameraParts.get(gesture.id);
      const now = planPoint(e.clientX, e.clientY, part.floorY);
      const cam = cameraOf(gesture.id);
      if (!now || !cam) return;
      // Close to a wall it goes onto the wall, facing away from it; dragged
      // off again it gets back the way it was facing before.
      const marker = snapToWall(model, cam, { x: now.x + gesture.offset.x, z: now.z + gesture.offset.z });
      if (marker && marker.rotation === undefined) marker.rotation = gesture.rotation;
      // Only a position that was accepted is kept, so a refused one can never
      // be the one that gets saved when the pointer is released.
      if (marker && tryChange((next) => Object.assign(next.cameras.find((c) => c.id === gesture.id), marker))) {
        gesture.moved = true;
      }
    } else if (gesture.type === 'room') {
      const now = planPoint(e.clientX, e.clientY);
      if (!now) return;
      const inside = interiorRect(model.building);
      const wanted = {
        ...gesture.from,
        x: percent(gesture.from.x + (now.x - gesture.grab.x) / inside.w * 100, 0, 100 - gesture.from.w),
        y: percent(gesture.from.y + (now.z - gesture.grab.z) / inside.d * 100, 0, 100 - gesture.from.h),
      };
      if (tryChange((next) => Object.assign(next.rooms.find((r) => r.id === gesture.id), wanted))) gesture.moved = true;
    } else if (gesture.type === 'building') {
      const now = planPoint(e.clientX, e.clientY);
      if (!now) return;
      const wanted = constrainBuilding({
        ...gesture.from,
        x: gesture.from.x + (now.x - gesture.grab.x) / PLOT.w * 100,
        y: gesture.from.y + (now.z - gesture.grab.z) / PLOT.d * 100,
      });
      if (tryChange((next) => Object.assign(next.building, wanted))) gesture.moved = true;
    }
  });

  function release(e, commit) {
    if (!pointers.delete(e.pointerId)) return;
    hold(canvas, e.pointerId, false);
    if (!gesture) return;
    if (gesture.type === 'pinch') {
      gesture = null;
      return;
    }
    if (e.pointerId !== gesture.pointer) return;
    const tapped = commit && gesture.type === 'camera' && !gesture.edits;
    // A click on a painted name (while editing) renames that room or building.
    const travel = Math.hypot(e.clientX - gesture.x, e.clientY - gesture.y);
    const renaming = commit && gesture.onName && !gesture.resize && travel < 6 ? (gesture.renames || gesture.type) : null;
    const id = gesture.id;
    finishGesture(commit && !renaming);
    if (tapped) host.selectCamera(id);
    if (renaming === 'room') {
      const room = hostRoom(id);
      if (room) host.rename('room', room);
    } else if (renaming === 'building') {
      const building = host.building();
      if (building) host.rename('building', building);
    }
  }
  canvas.addEventListener('pointerup', (e) => release(e, true));
  canvas.addEventListener('pointercancel', (e) => release(e, false));
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  let hoverQueued = null;
  function hover(e) {
    const first = !hoverQueued;
    hoverQueued = { x: e.clientX, y: e.clientY };
    if (!first) return;
    requestAnimationFrame(() => {
      const at = hoverQueued;
      hoverQueued = null;
      if (gesture) return;
      const cam = cameraUnder(at.x, at.y, 'mouse');
      const under = !cam && editing && model.building ? partUnder(at.x, at.y) : null;
      canvas.dataset.over = cam ? 'camera' : (under?.name ? 'name' : (under ? 'part' : ''));
      for (const [id] of cameraParts) tags.get(`camera:${id}`)?.el.classList.toggle('hover', id === cam);
      setHotRoom(under?.kind === 'room' ? under.id : '');
    });
  }
  canvas.addEventListener('pointerleave', () => {
    if (gesture) return;
    canvas.dataset.over = '';
    setHotRoom('');
  });

  // Scrolling the page must keep working over the board, so the wheel only
  // zooms with Ctrl held (which is also what a trackpad pinch sends).
  board.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    view.zoom *= Math.exp(e.deltaY * 0.0022);
    view.touched = true;
    applyView();
  }, { passive: false });

  // The corner handles: a room's (only while editing) and the building's.
  function startResize(e, roomId) {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if ((roomId && !editing) || !model.building || gesture) return;
    e.preventDefault();
    const grab = planPoint(e.clientX, e.clientY);
    if (!grab) return;
    const handle = e.currentTarget;
    const limits = roomLimits(model.building);
    const from = roomId ? constrainRoom(roomOf(roomId), limits) : constrainBuilding(model.building);
    gesture = { type: roomId ? 'room' : 'building', id: roomId, edits: true, moved: false, resize: true };
    if (roomId) setHotRoom(roomId);
    hold(handle, e.pointerId);

    const onMove = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      const now = planPoint(ev.clientX, ev.clientY);
      if (!now) return;
      if (roomId) {
        const inside = interiorRect(model.building);
        const wanted = {
          ...from,
          w: percent(from.w + (now.x - grab.x) / inside.w * 100, limits.minW, 100 - from.x),
          h: percent(from.h + (now.z - grab.z) / inside.d * 100, limits.minH, 100 - from.y),
        };
        if (tryChange((next) => Object.assign(next.rooms.find((r) => r.id === roomId), wanted))) gesture.moved = true;
      } else {
        const wanted = constrainBuilding({
          ...from,
          w: from.w + (now.x - grab.x) / PLOT.w * 100,
          h: from.h + (now.z - grab.z) / PLOT.d * 100,
        });
        if (tryChange((next) => Object.assign(next.building, wanted))) gesture.moved = true;
      }
    };
    const onEnd = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onEnd);
      handle.removeEventListener('pointercancel', onEnd);
      hold(handle, ev.pointerId, false);
      finishGesture(ev.type === 'pointerup');
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onEnd);
    handle.addEventListener('pointercancel', onEnd);
  }

  // ---------- view buttons ----------
  modeButton.addEventListener('click', () => {
    view.touched = true;
    if (view.polar < 0.12) moveView({ polar: homePolar(), az: homeAz() });
    else moveView({ polar: 0.02, az: homeAz() > -1 ? 0 : -Math.PI / 2 });
  });
  document.getElementById('plan3d-zoom-in').addEventListener('click', () => {
    view.touched = true;
    moveView({ zoom: clamp(view.zoom * 0.75, 0.25, 1.3) }, 250);
  });
  document.getElementById('plan3d-zoom-out').addEventListener('click', () => {
    view.touched = true;
    moveView({ zoom: clamp(view.zoom / 0.75, 0.25, 1.3) }, 250);
  });
  // Grass or a parking lot around the building. It only changes how the
  // outside looks, so it works while the layout is locked too.
  groundButton.addEventListener('click', async () => {
    if (!model.building) return;
    const ground = model.building.ground === 'parking' ? 'grass' : 'parking';
    model.building.ground = ground;
    showGround();
    layoutScene();
    await host.saveGround(ground);
    refresh(true);
  });
  function showGround() {
    const ground = model.building?.ground || 'grass';
    if (groundButton.dataset.ground === ground) return;
    groundButton.dataset.ground = ground;
    const label = ground === 'parking' ? 'Make the outside grass again' : 'Make the outside a parking lot';
    groundButton.title = label;
    groundButton.setAttribute('aria-label', label);
  }
  document.getElementById('plan3d-reset').addEventListener('click', () => {
    view.touched = false;
    moveView({ az: homeAz(), polar: homePolar(), zoom: 1, x: 0, z: 0 });
  });

  // ---------- size ----------
  function resize() {
    const w = board.clientWidth;
    const h = board.clientHeight;
    if (!w || !h) return;
    width = w;
    height = h;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    if (!view.touched) {
      view.az = homeAz();
      view.polar = homePolar();
    }
    // Smaller names on a narrow board (style.css), and they keep clear of the
    // buttons in the board's corners.
    board.classList.toggle('compact', w < 520);
    setCrowded();
    const frame = board.getBoundingClientRect();
    fixedRects = [...board.querySelectorAll('.plan3d-bar, .plan3d-hud')].map((el) => {
      const box = el.getBoundingClientRect();
      return { x: box.left - frame.left, y: box.top - frame.top, w: box.width, h: box.height };
    }).filter((box) => box.w && box.h);
    for (const tag of tags.values()) tag.stale = true;
    applyView();
  }
  const watcher = new ResizeObserver(resize);
  watcher.observe(board);
  watcher.observe(toolbar);
  canvas.addEventListener('webglcontextlost', (e) => e.preventDefault());
  canvas.addEventListener('webglcontextrestored', () => {
    renderer.shadowMap.needsUpdate = true;
    invalidate();
  });

  window.planView = { refresh };
  resize();
  refresh();
}
