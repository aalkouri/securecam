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
  PLOT, WALL, buildingRect, interiorRect, roomRect, cameraPoint, markerAt, percent,
  roomLimits, constrainRoom, constrainBuilding, spotsFor, nearestSpot, planProblems, changeFits,
} from '/plan-rules.js';

const host = window.planHost;
const board = document.getElementById('floorplan-board');
const canvas = document.getElementById('plan3d-canvas');
const labelLayer = document.getElementById('plan3d-labels');
const buildingNameEl = document.getElementById('floorplan-outline-name');
const buildingResizeEl = document.getElementById('floorplan-building-resize');
const emptyEl = document.getElementById('floorplan-empty');
const modeButton = document.getElementById('plan3d-mode');

const MARGIN = 12;        // lawn around the plan, where the trees stand
const H_OUT = 4.2;        // outer wall height
const H_ROOM = 3.2;       // room wall height
const ROOM_WALL = 0.5;
const SLAB = 0.4;         // the building's floor
const ROOM_FLOOR = SLAB + 0.04;
const POLE = 6.2;         // a camera stands on a pole so it shows above the walls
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
      world.add(mesh);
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
  buildingGroup.add(slab, ...outerWalls);

  function layoutBox(walls, rect, height, thick, floorY) {
    const y = floorY + height / 2;
    place(walls[0], rect.x + rect.w / 2, y, rect.z + thick / 2, rect.w, height, thick);
    place(walls[1], rect.x + rect.w / 2, y, rect.z + rect.d - thick / 2, rect.w, height, thick);
    place(walls[2], rect.x + thick / 2, y, rect.z + rect.d / 2, thick, height, rect.d - 2 * thick);
    place(walls[3], rect.x + rect.w - thick / 2, y, rect.z + rect.d / 2, thick, height, rect.d - 2 * thick);
  }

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
  let pickables = [slab, ...outerWalls];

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

  // ---------- rooms ----------
  function makeRoom(id) {
    const map = wood.clone();
    map.needsUpdate = true;
    let hash = 0;
    for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    const floor = solid(geo.flat, lambert(FLOOR_TINTS[hash % FLOOR_TINTS.length], { map }), { cast: false });
    const walls = [0, 1, 2, 3].map(() => solid(geo.box, mat.roomWall));
    for (const mesh of [floor, ...walls]) mesh.userData = { kind: 'room', id };
    buildingGroup.add(floor, ...walls);
    return { floor, walls, map };
  }

  function dropRoom(part) {
    buildingGroup.remove(part.floor, ...part.walls);
    part.floor.material.dispose();
    part.map.dispose();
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
    group.add(foot, pole, head, ring);
    const wedge = new THREE.Mesh(new THREE.BufferGeometry(), mat.view);
    wedge.frustumCulled = false;
    world.add(group, wedge);
    return { group, head, hood, light, ring, wedge, point: null, floorY: 0 };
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
    addTag(`room:${id}`, el, {
      order: 2,
      anchor: () => {
        const rect = roomRect(model.building, roomOf(id));
        return [rect.x + rect.w / 2, ROOM_FLOOR, rect.z + rect.d / 2];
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
    el.querySelector('.plan-camera-position').addEventListener('click', () => stepCamera(id));
    el.querySelector('.plan-camera-rotate').addEventListener('click', () => turnCamera(id));
    el.addEventListener('keydown', (e) => {
      if (e.target.closest('button')) return;
      const key = e.key.toLowerCase();
      if (e.key === 'Enter' || e.key === ' ') host.selectCamera(id);
      else if (key === 'r') turnCamera(id);
      else if (key === 'p') stepCamera(id);
      else return;
      e.preventDefault();
    });
    addTag(`camera:${id}`, el, {
      order: 4,
      align: 'above',
      camera: id,
      anchor: () => {
        const part = cameraParts.get(id);
        return part?.point ? [part.point.x, part.floorY + POLE + 1.3 * CAM_SIZE, part.point.z] : null;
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

  // The left button steps a camera through its twelve wall positions, skipping
  // any that another camera is standing on.
  async function stepCamera(id) {
    if (!editing) return;
    const cam = cameraOf(id);
    if (!cam) return;
    const spots = spotsFor(model, cam);
    const current = nearestSpot(spots, cam);
    for (let step = 1; step <= spots.length; step += 1) {
      const spot = spots[(current + step) % spots.length];
      const next = cloneModel();
      Object.assign(next.cameras.find((c) => c.id === id), spot);
      if ([...planProblems(next).keys()].some((problem) => problem.includes(id))) continue;
      model = next;
      layoutScene();
      await host.saveMarker(id, { ...spot, rotation: cam.rotation });
      refresh(true);
      return;
    }
  }

  // Building title, building corner handle and the "no rooms yet" note are
  // already in the page.
  addTag('building-name', buildingNameEl, {
    order: 1,
    align: 'above',
    anchor: () => {
      const rect = buildingRect(model.building);
      return [rect.x + rect.w / 2, H_OUT + 2.4, rect.z];
    },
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
        if (setText(name, room.name)) tag.stale = true;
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
      buildingNameEl.title = editing ? `Rename ${model.building.name}` : model.building.name;
    }
    buildingNameEl.tabIndex = editing ? 0 : -1;
    for (const key of ['building-name', 'building-resize']) tags.get(key).gone = !has;
    tags.get('empty').gone = !has || model.rooms.length > 0;
    pickables = [slab, ...outerWalls];
    for (const part of roomParts.values()) pickables.push(part.floor, ...part.walls);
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
        part.floorY = room ? ROOM_FLOOR : 0.01;
        part.group.position.set(point.x, part.floorY, point.z);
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
    const flatView = view.polar < 0.12;
    if (modeButton.dataset.mode !== String(flatView)) {
      modeButton.dataset.mode = String(flatView);
      modeButton.textContent = flatView ? '3D view' : 'Top view';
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
  const ARROWS = ['→', '↘', '↓', '↙', '←', '↖', '↑', '↗'];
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
    for (const [id, part] of cameraParts) {
      if (!part.point) continue;
      const foot = toScreen(part.point.x, part.floorY, part.point.z);
      const top = toScreen(part.point.x, part.floorY + POLE + CAM_SIZE, part.point.z);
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
      let x = spot.x - tag.w / 2 + (tag.shift || 0);
      let y = (tag.align === 'above' ? spot.y - tag.h - 4 : spot.y - tag.h / 2) + (tag.shift || 0);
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
      if (tag.camera && editing) pointArrow(tag);
    }
  }

  // The step button's arrow points where the camera will go next, as seen on
  // screen right now.
  function pointArrow(tag) {
    const cam = cameraOf(tag.camera);
    const part = cameraParts.get(tag.camera);
    if (!cam || !part?.point) return;
    const spots = spotsFor(model, cam);
    const next = spots[(nearestSpot(spots, cam) + 1) % spots.length];
    const there = next && cameraPoint(model, { ...cam, ...next });
    if (!there) return;
    const a = toScreen(part.point.x, part.floorY, part.point.z);
    const b = toScreen(there.x, part.floorY, there.z);
    const turn = Math.round(Math.atan2(b.y - a.y, b.x - a.x) / (Math.PI / 4));
    const button = tag.el.querySelector('.plan-camera-position');
    setText(button, ARROWS[(turn + 8) % 8]);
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

  function partUnder(clientX, clientY) {
    setRay(clientX, clientY);
    scene.updateMatrixWorld();
    return raycaster.intersectObjects(pickables, false)[0]?.object.userData || null;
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
      if (!part.point) continue;
      const foot = toScreen(part.point.x, part.floorY, part.point.z);
      const top = toScreen(part.point.x, part.floorY + POLE + 0.3, part.point.z);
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
      };
      return;
    }
    const turning = e.button === 0 && !e.shiftKey;
    const under = editing && turning && model.building ? partUnder(e.clientX, e.clientY) : null;
    if (under) {
      const grab = planPoint(e.clientX, e.clientY);
      if (!grab) return;
      if (under.kind === 'room') {
        const limits = roomLimits(model.building);
        gesture = {
          type: 'room', id: under.id, ...start, grab, edits: true, moved: false,
          from: constrainRoom(roomOf(under.id), limits),
        };
        setHotRoom(under.id);
      } else {
        gesture = { type: 'building', ...start, grab, edits: true, moved: false, from: constrainBuilding(model.building) };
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
      const marker = markerAt(model, cam, { x: now.x + gesture.offset.x, z: now.z + gesture.offset.z });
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
    const id = gesture.id;
    finishGesture(commit);
    if (tapped) host.selectCamera(id);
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
      canvas.dataset.over = cam ? 'camera' : (under ? 'part' : '');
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
    fixedRects = [...board.querySelectorAll('.plan3d-hud, .plan-outside-add')].map((el) => {
      const box = el.getBoundingClientRect();
      return { x: box.left - frame.left, y: box.top - frame.top, w: box.width, h: box.height };
    }).filter((box) => box.w && box.h);
    for (const tag of tags.values()) tag.stale = true;
    applyView();
  }
  new ResizeObserver(resize).observe(board);
  canvas.addEventListener('webglcontextlost', (e) => e.preventDefault());
  canvas.addEventListener('webglcontextrestored', () => {
    renderer.shadowMap.needsUpdate = true;
    invalidate();
  });

  window.planView = { refresh };
  resize();
  refresh();
}
