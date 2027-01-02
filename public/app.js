/* global Hls */
const grid = document.getElementById('grid');
const empty = document.getElementById('empty');
const tpl = document.getElementById('tile-template');
const dialog = document.getElementById('cam-dialog');
const camForm = document.getElementById('cam-form');
const camError = document.getElementById('cam-error');
const testResult = document.getElementById('cam-test-result');

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);
const when = (iso) => ui.when(iso);

function validPlainName(value) {
  return /^[A-Za-z0-9][A-Za-z0-9 -]*$/.test(String(value).trim());
}

function validStreamUrl(value) {
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  if (!/^(rtsp|rtsps|http|https|test|clip):\/\//i.test(value)) return false;
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

function validateCameraInput(payload) {
  if (!validPlainName(payload.name)) {
    throw new Error('Camera name may only use letters, numbers, spaces and hyphens');
  }
  if (payload.newBuilding && !validPlainName(payload.newBuilding)) {
    throw new Error('Building name may only use letters, numbers, spaces and hyphens');
  }
  if (payload.newRoom && !validPlainName(payload.newRoom)) {
    throw new Error('Room name may only use letters, numbers, spaces and hyphens');
  }
  if (payload.type === 'reolink') {
    if (!/^[A-Za-z0-9.-]+$/.test(payload.host.trim())) {
      throw new Error('IP address may only use letters, numbers, dots and hyphens');
    }
    if (!/^[A-Za-z0-9]+$/.test(payload.username.trim())) {
      throw new Error('Username may only use letters and numbers');
    }
  } else if (payload.type === 'bambu') {
    if (!/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(payload.host)) {
      throw new Error('Enter the printer\'s IP address, e.g. 192.168.1.60');
    }
    if (payload.accessCode && !/^[A-Za-z0-9]{4,32}$/.test(payload.accessCode)) {
      throw new Error('The access code is letters and numbers only, as shown on the printer\'s LAN Only screen');
    }
    if (payload.serial && !/^[A-Za-z0-9]{6,32}$/.test(payload.serial)) {
      throw new Error('The serial number is letters and numbers only');
    }
  } else if (payload.url && !validStreamUrl(payload.url.trim())) {
    throw new Error('Enter a complete stream URL, e.g. rtsp://user:password@192.168.1.50:554/stream1');
  }
}

function cameraNameExists(name, exceptId = null) {
  const wanted = name.trim().toLowerCase();
  return cameras.some((cam) => cam.id !== exceptId && cam.name.toLowerCase() === wanted);
}

function suggestedCameraName(roomName) {
  const base = `${roomName} - CAMERA`;
  if (!cameraNameExists(base)) return base;
  let n = 2;
  while (cameraNameExists(`${base} ${n}`)) n += 1;
  return `${base} ${n}`;
}

const tiles = new Map(); // id -> { el, player, camera }
let editingId = null;
let dialogPlacement = null;
let buildings = [];
let cameras = [];
let selectedCameraId = '';
// The feed is remembered per viewed account so an admin switching between
// customers does not inherit someone else's last-viewed camera.
const feedKey = () => `securecam.feed.${accountState?.viewingId ?? 'current'}`;

// Admin account switching.
const adminPicker = document.getElementById('admin-picker');
const adminPickerSelect = document.getElementById('admin-picker-select');
let accountState = null;

// Building-layout state. The 3D model itself is drawn by plan3d.js.
const planSelect = document.getElementById('floorplan-building');
const planOutsideAdd = document.getElementById('floorplan-add-outside');
const roomDialog = document.getElementById('room-dialog');
const roomForm = document.getElementById('room-form');
const roomError = document.getElementById('room-error');
const roomNameInput = document.getElementById('room-name');
const renameDialog = document.getElementById('rename-dialog');
const renameForm = document.getElementById('rename-form');
const renameInput = document.getElementById('rename-input');
const renameError = document.getElementById('rename-error');
const noticeDialog = document.getElementById('notice-dialog');
const noticeText = document.getElementById('notice-text');
const noticeCancel = document.getElementById('notice-cancel');
const noticeOk = document.getElementById('notice-ok');
let cameraCounts = new Map();
let renameTarget = null;
let noticeResolver = null;

// Can this browser decode H.265 (what Reolink 4K main streams use)?
const HEVC_CODEC = 'video/mp4; codecs="hvc1.1.6.L153.B0"';
const PLAYS_HEVC = Boolean(
  (window.MediaSource && MediaSource.isTypeSupported(HEVC_CODEC))
  || document.createElement('video').canPlayType(HEVC_CODEC),
);

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  if (res.status === 401) {
    location.replace('/login.html');
    throw new Error('Not authenticated');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

const gridSrc = (id) => `/streams/${id}_grid/index.m3u8`;

// ---------- HLS player ----------
// Plays `src` in `video`. Returns { stop, state }: `state.phase` is
// 'connecting' until frames really play, then 'playing'; `state.latency` is
// how far behind the camera the picture is, in seconds. `onChange` is called
// whenever the phase changes.
function play(video, src, onChange = () => {}) {
  let hls = null;
  let retry = null;
  let destroyed = false;
  const state = { phase: 'connecting', since: Date.now(), latency: null };
  let lastTime = -1;
  let frozenSince = 0;

  const set = (phase) => {
    if (state.phase === phase) return;
    state.phase = phase;
    if (phase === 'connecting') state.since = Date.now();
    onChange(state);
  };

  const start = () => {
    if (destroyed) return;
    if (window.Hls && Hls.isSupported()) {
      hls = new Hls({ liveSyncDurationCount: 2, manifestLoadingMaxRetry: 6, manifestLoadingRetryDelay: 1000 });
      hls.loadSource(src);
      hls.attachMedia(video);
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          hls.recoverMediaError();
        } else {
          hls.destroy();
          hls = null;
          set('connecting');
          retry = setTimeout(start, 3000);
        }
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = src; // Safari / iOS play HLS natively
    }
  };
  const onPlaying = () => set('playing');
  const onWaiting = () => set('connecting');
  video.addEventListener('playing', onPlaying);
  video.addEventListener('waiting', onWaiting);
  // A picture that stops moving is not live, whatever the player thinks.
  const watch = setInterval(() => {
    if (video.paused && state.phase !== 'playing') return;
    if (video.currentTime !== lastTime) {
      lastTime = video.currentTime;
      frozenSince = Date.now();
      if (state.phase !== 'playing' && video.readyState >= 3 && !video.paused) set('playing');
    } else if (state.phase === 'playing' && Date.now() - frozenSince > 8000) {
      set('connecting');
    }
    if (hls && Number.isFinite(hls.latency)) state.latency = hls.latency;
    else if (video.seekable?.length) state.latency = video.seekable.end(video.seekable.length - 1) - video.currentTime;
  }, 1000);
  start();

  const stop = () => {
    destroyed = true;
    clearTimeout(retry);
    clearInterval(watch);
    video.removeEventListener('playing', onPlaying);
    video.removeEventListener('waiting', onWaiting);
    hls?.destroy();
    video.removeAttribute('src');
    video.load();
  };
  return { stop, state };
}

// ---------- live state ----------
// One source for what the main feed and the full view say about a camera: the
// server tells whether the camera's stream is up, the player whether frames
// really play. "Live" is only said over a moving picture.
const connectingSince = new Map(); // camera id -> when it was last seen not live

function liveState(camera, player) {
  if (!camera.enabled) {
    connectingSince.delete(camera.id);
    return { kind: 'off', label: 'Camera off', text: 'This camera is turned off. Edit it to turn it back on.' };
  }
  const server = camera.status || {};
  if (server.state === 'error' || server.state === 'stopped') {
    connectingSince.delete(camera.id);
    const since = server.since ? ` since ${ui.time(server.since)}` : '';
    return {
      kind: 'offline',
      label: `Offline${since}`,
      text: server.since
        ? `This camera stopped answering at ${ui.time(server.since)}. SecureCam keeps trying on its own.`
        : 'This camera is not answering. SecureCam keeps trying on its own.',
      detail: server.lastError || '',
      retry: true,
    };
  }
  if (server.state === 'live' && player?.phase === 'playing') {
    connectingSince.delete(camera.id);
    const delay = Number.isFinite(player.latency) && player.latency > 0 ? Math.max(1, Math.round(player.latency)) : null;
    return { kind: 'live', label: delay ? `Live • ~${delay}s delay` : 'Live' };
  }
  if (!connectingSince.has(camera.id)) connectingSince.set(camera.id, player?.since || Date.now());
  const seconds = Math.max(0, Math.round((Date.now() - connectingSince.get(camera.id)) / 1000));
  return {
    kind: 'connecting',
    label: `Connecting… ${seconds}s`,
    text: seconds > 30 ? `Still connecting (${seconds}s). The camera may be slow to answer.` : `Connecting… ${seconds}s`,
  };
}

// Draw a state into a status pill and the overlay over the picture.
function drawLive(pill, overlay, camera, live) {
  pill.className = `live-pill ${live.kind}`;
  if (pill.textContent !== live.label) pill.textContent = live.label;
  const key = `${live.kind}|${live.text || ''}|${live.detail || ''}`;
  overlay.classList.toggle('hidden', live.kind === 'live');
  if (live.kind === 'live' || overlay.dataset.key === key) return;
  overlay.dataset.key = key;
  overlay.replaceChildren();
  if (live.kind === 'connecting') {
    const spinner = document.createElement('span');
    spinner.className = 'spinner';
    spinner.setAttribute('aria-hidden', 'true');
    overlay.append(spinner);
  }
  const text = document.createElement('p');
  text.textContent = live.text;
  overlay.append(text);
  if (live.detail) {
    const detail = document.createElement('p');
    detail.className = 'hint';
    detail.textContent = live.detail;
    overlay.append(detail);
  }
  if (live.retry) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Retry now';
    button.addEventListener('click', async (e) => {
      e.stopPropagation();
      button.disabled = true;
      button.textContent = 'Retrying…';
      try {
        await api(`/api/cameras/${encodeURIComponent(camera.id)}/restart`, { method: 'POST' });
      } catch { /* the overlay keeps saying offline */ }
      connectingSince.set(camera.id, Date.now());
      refresh();
    });
    overlay.append(button);
  }
}

const latestCamera = (camera) => cameras.find((c) => c.id === camera.id) || camera;

// ---------- print status (a Bambu printer's camera) ----------
function duration(minutes) {
  const m = Math.max(0, Math.round(minutes));
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
}

// One line about what the printer is doing, or why that is not known.
// { text, kind }: kind is '', 'warn' or 'bad' for the colour.
function printText(camera) {
  const p = camera.type === 'bambu' && camera.enabled ? camera.print : null;
  if (!p) return null;
  if (p.link === 'none') return { text: 'Add the printer\'s serial number for print status', kind: '' };
  if (p.link === 'auth') return { text: 'Print status: the access code was refused. Update it in Edit camera.', kind: 'bad' };
  if (p.link === 'serial') return { text: 'Print status: the printer sends nothing for this serial number. Check it in Edit camera.', kind: 'bad' };
  if (p.link === 'relay') return { text: 'Print status: the relay is not answering', kind: 'bad' };
  if (p.link === 'connecting' || !p.gcode_state) {
    return p.link === 'offline' ? { text: 'Print status: the printer is not answering', kind: 'bad' } : { text: 'Print status: connecting…', kind: '' };
  }
  const percent = Number.isFinite(p.mc_percent) ? ` ${p.mc_percent}%` : '';
  const parts = [];
  let kind = '';
  if (p.gcode_state === 'RUNNING') {
    parts.push(`Printing${percent}`);
    if (Number.isFinite(p.mc_remaining_time)) parts.push(`${duration(p.mc_remaining_time)} left`);
    if (p.total_layer_num > 0) parts.push(`layer ${p.layer_num ?? 0}/${p.total_layer_num}`);
  } else if (p.gcode_state === 'PREPARE' || p.gcode_state === 'SLICING' || p.gcode_state === 'INIT') {
    parts.push('Preparing to print');
  } else if (p.gcode_state === 'PAUSE') {
    parts.push(`Paused${percent ? ` at${percent}` : ''}`);
    kind = 'warn';
  } else if (p.gcode_state === 'FINISH') {
    parts.push('Print finished');
  } else if (p.gcode_state === 'FAILED') {
    parts.push('Print failed');
    kind = 'bad';
  } else if (p.gcode_state === 'IDLE') {
    parts.push('Printer idle');
  } else {
    parts.push('Printer state unknown');
  }
  if (p.print_error && kind !== 'bad') { parts.push('printer reports an error'); kind = 'warn'; }
  if (p.subtask_name && !['IDLE', 'UNKNOWN', 'OFFLINE'].includes(p.gcode_state)) parts.push(p.subtask_name);
  // The numbers are the last the printer sent; say so when it has gone quiet.
  if (p.link === 'offline') { parts.push('printer not answering now'); kind = kind || 'warn'; }
  return { text: parts.join(' · '), kind };
}

function drawPrint(el, camera) {
  const line = printText(camera);
  el.classList.toggle('hidden', !line);
  if (!line) return;
  el.className = `print-status ${line.kind}`.trim();
  if (el.textContent !== line.text) el.textContent = line.text;
  el.title = line.text;
}

// ---------- tiles ----------
function renderStatus(tile) {
  const { camera } = tile;
  const state = camera.enabled ? camera.status.state : 'disabled';
  const wasLive = tile.el.dataset.state === 'live';
  tile.el.dataset.state = state;

  if (state === 'live') {
    if (!wasLive) {
      tile.player?.stop();
      tile.player = play(tile.el.querySelector('video'), gridSrc(camera.id), () => drawTile(tile));
    }
  } else {
    tile.player?.stop();
    tile.player = null;
  }
  drawTile(tile);
}

function drawTile(tile) {
  const live = liveState(tile.camera, tile.player?.state);
  drawLive(tile.el.querySelector('.live-pill'), tile.el.querySelector('.live-overlay'), tile.camera, live);
  drawPrint(tile.el.querySelector('.print-status'), tile.camera);
  if (focus.camera?.id === tile.camera.id) drawFocusLive();
}

function cameraLocation(camera) {
  const room = camera.outside ? 'Outside' : (camera.roomName || 'Unassigned');
  return `${camera.buildingName || 'Unassigned'} / ${room}`;
}

function createTile(camera) {
  const el = tpl.content.firstElementChild.cloneNode(true);
  const tile = { el, camera, player: null };
  el.querySelector('.name').textContent = camera.name;
  el.querySelector('.location').textContent = cameraLocation(camera);
  el.querySelector('.video-box').addEventListener('click', () => openFocus(tile.camera));
  el.querySelector('.tools').addEventListener('click', async (e) => {
    const action = e.target.closest('button')?.dataset.action;
    if (action === 'edit') openDialog(tile.camera);
    if (action === 'open') openFocus(tile.camera);
  });
  grid.prepend(el);
  tiles.set(camera.id, tile);
  return tile;
}

function removeTile(id) {
  const tile = tiles.get(id);
  if (!tile) return;
  clearTimeout(tile.selectTimer);
  tile.player?.stop();
  tile.el.remove();
  tiles.delete(id);
}

// ---------- side cameras ----------
// Every camera except the one in the main feed, as a small still picture: the
// newest frame, or one from the last SD card clip if the camera is not live.
// The "Add camera" box is always the last one in the column.
const sideWrap = document.getElementById('side-cams');
const sideList = document.getElementById('side-cams-list');
const sideAdd = document.getElementById('add-btn');
const sideCams = new Map(); // id -> { el, loadedAt, loading, key }
const STILL_REFRESH_MS = 15_000;

function stillTime({ at, source }) {
  // A card time has no zone and is shown as it is.
  const label = ui.day(at) === 'Today' ? ui.time(at) : ui.when(at);
  return source === 'card' ? `SD card clip · ${label}` : label;
}

// The box's name for screen readers says what the picture is, so nothing
// inside it needs announcing on its own.
function labelSide(side, camera) {
  const picture = side.pictureLabel ? `picture from ${side.pictureLabel}` : 'no picture yet';
  side.el.setAttribute('aria-label', `Show ${camera.name} in the main feed (${picture})`);
}

async function loadStill(id, side) {
  if (side.loading || document.hidden || Date.now() - side.loadedAt < STILL_REFRESH_MS) return;
  side.loading = true;
  try {
    const still = await api(`/api/cameras/${id}/still`);
    const img = side.el.querySelector('img');
    if (still.url && img.getAttribute('src') !== still.url) {
      side.pendingLabel = stillTime(still);
      img.src = still.url; // shown by the load handler, once the picture is there
    } else if (still.url) {
      side.el.querySelector('.side-time').textContent = stillTime(still);
    }
    // Without a picture yet, look again at the next refresh (every 3s).
    side.loadedAt = still.url ? Date.now() : 0;
  } catch {
    side.loadedAt = Date.now();
  } finally {
    side.loading = false;
  }
}

function createSideCam(camera) {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = 'side-cam';
  el.innerHTML = `<span class="side-picture" aria-hidden="true"><span class="side-empty">No picture yet</span><img class="hidden" alt=""></span>
    <span class="side-label" aria-hidden="true"><span class="badge"></span><span class="side-name"></span></span>
    <span class="side-time" aria-hidden="true"></span>`;
  const side = { el, loadedAt: 0, loading: false, key: '', pictureLabel: '', camera };
  const img = el.querySelector('img');
  // The moment a picture arrives, "No picture yet" goes.
  img.addEventListener('load', () => {
    img.classList.remove('hidden');
    el.querySelector('.side-empty').classList.add('hidden');
    side.pictureLabel = side.pendingLabel || side.pictureLabel;
    el.querySelector('.side-time').textContent = side.pictureLabel;
    labelSide(side, side.camera);
  });
  img.addEventListener('error', () => { side.loadedAt = 0; });
  el.addEventListener('click', () => {
    selectCamera(camera.id);
    // This box is gone now, so keep the keyboard's place on the main feed.
    tiles.get(camera.id)?.el.querySelector('[data-action="open"]')?.focus({ preventScroll: true });
  });
  return side;
}

function renderSideCams() {
  const others = cameras.filter((c) => c.id !== selectedCameraId);
  for (const [id, side] of sideCams) {
    if (others.some((c) => c.id === id)) continue;
    side.el.remove();
    sideCams.delete(id);
  }
  others.forEach((camera, i) => {
    let side = sideCams.get(camera.id);
    if (!side) {
      side = createSideCam(camera);
      sideCams.set(camera.id, side);
    }
    if (sideList.children[i] !== side.el) sideList.insertBefore(side.el, sideList.children[i] || sideAdd);
    const key = configKey(camera);
    if (side.key !== key) { side.key = key; side.loadedAt = 0; }
    side.camera = camera;
    side.el.querySelector('.side-name').textContent = camera.name;
    side.el.querySelector('.badge').className = `badge ${camera.enabled ? camera.status.state : 'disabled'}`;
    side.el.querySelector('.side-empty').textContent = camera.enabled ? 'No picture yet' : 'Camera off';
    side.el.title = `Show ${camera.name} in the main feed`;
    labelSide(side, camera);
    loadStill(camera.id, side);
  });
  // With no camera at all, the "No cameras yet" box has its own button.
  sideWrap.classList.toggle('hidden', !cameras.length);
}

// Only one live tile is mounted at a time. Clicking a small picture or a
// floor-plan marker replaces the feed with that camera and remembers the choice for the next visit.
function selectCamera(id) {
  const camera = cameras.find((c) => c.id === id);
  if (!camera) return;
  selectedCameraId = id;
  localStorage.setItem(feedKey(), id);
  for (const otherId of [...tiles.keys()]) {
    if (otherId !== id) removeTile(otherId);
  }
  const tile = tiles.get(id) || createTile(camera);
  tile.camera = camera;
  tile.el.querySelector('.name').textContent = camera.name;
  tile.el.querySelector('.location').textContent = cameraLocation(camera);
  renderStatus(tile);
  grid.prepend(tile.el);
  tile.el.classList.remove('selected');
  void tile.el.offsetWidth; // restart the flash animation on repeated clicks
  tile.el.classList.add('selected');
  clearTimeout(tile.selectTimer);
  tile.selectTimer = setTimeout(() => tile.el.classList.remove('selected'), 1600);
  renderSideCams();
  renderFloorplanCameras();
  window.scrollTo(0, 0);
}

// A camera's stream config changed; the tile must reconnect.
function configKey(c) {
  return JSON.stringify([c.type, c.url, c.subUrl, c.host, c.port, c.username, c.relay]);
}

async function refresh() {
  try {
    cameras = await api('/api/cameras');
  } catch {
    return;
  }
  empty.classList.toggle('hidden', cameras.length > 0);
  cameraCounts = new Map();
  for (const camera of cameras) {
    if (!camera.buildingId || !camera.roomId) continue;
    cameraCounts.set(camera.roomId, (cameraCounts.get(camera.roomId) || 0) + 1);
  }
  updateFloorplanCounts();
  if (!cameras.some((camera) => camera.id === selectedCameraId)) {
    selectedCameraId = cameras[0]?.id || '';
    if (selectedCameraId) localStorage.setItem(feedKey(), selectedCameraId);
  }
  for (const [id] of tiles) {
    if (id !== selectedCameraId) removeTile(id);
  }
  for (const camera of cameras) {
    if (camera.id !== selectedCameraId) continue;
    const tile = tiles.get(camera.id) || createTile(camera);
    if (configKey(tile.camera) !== configKey(camera)) tile.el.dataset.state = '';
    tile.camera = camera;
    tile.el.querySelector('.name').textContent = camera.name;
    tile.el.querySelector('.location').textContent = cameraLocation(camera);
    renderStatus(tile);
  }
  renderSideCams();
  renderFloorplanCameras();
  nav.setHealth(cameras);
  if (focus.camera) drawFocusLive();
}

// ---------- focus (single camera) view ----------
const focus = {
  el: document.getElementById('focus'),
  video: document.querySelector('#focus video'),
  name: document.getElementById('focus-name'),
  quality: document.getElementById('focus-quality'),
  note: document.getElementById('focus-note'),
  hdBtn: document.getElementById('focus-hd'),
  camera: null,
  player: null,
  token: 0, // bumps on every switch so stale HD responses are ignored
  wantHd: localStorage.getItem('securecam.hd') !== '0',
  soundBtn: document.getElementById('focus-sound'),
  hasAudio: false, // does the stream now playing carry sound?
  wantSound: localStorage.getItem('securecam.sound') !== '0',
};

function setNote(text) {
  focus.note.textContent = text || '';
  focus.note.classList.toggle('hidden', !text);
}

function renderSound() {
  focus.soundBtn.classList.toggle('hidden', !focus.hasAudio);
  focus.soundBtn.textContent = focus.video.muted ? '🔇 Sound off' : '🔊 Sound on';
}

function focusPlay(src, label, audio = false) {
  focus.player?.stop();
  focus.hasAudio = audio;
  focus.video.muted = !(audio && focus.wantSound);
  focus.player = play(focus.video, src, drawFocusLive);
  focus.quality.textContent = label;
  renderSound();
  drawFocusLive();
  // Browsers may refuse to start playback with sound; fall back to muted.
  focus.video.play()?.catch((err) => {
    if (err.name !== 'NotAllowedError' || focus.video.muted) return;
    focus.video.muted = true;
    renderSound();
    focus.video.play()?.catch(() => {});
  });
}

// The full view's pill and overlay come from liveState, like the main feed's.
function drawFocusLive() {
  if (!focus.camera) return;
  const camera = latestCamera(focus.camera);
  drawLive(document.getElementById('focus-live'), document.getElementById('focus-overlay'),
    camera, liveState(camera, focus.player?.state));
  drawPrint(document.getElementById('focus-print'), camera);
}

// The quality button only offers what can be switched to right now: while HD
// is loading it is hidden, and the label says which picture is showing.
function setHdButton(mode) {
  const btn = focus.hdBtn;
  btn.classList.toggle('hidden', mode === 'none' || mode === 'loading');
  btn.textContent = { sd: 'Switch to HD', hd: 'Switch to SD', failed: 'Try HD again' }[mode] || '';
}

async function loadFocusStream() {
  const { camera } = focus;
  const token = ++focus.token;
  // Start with the low-res stream right away so there's never a blank screen.
  focusPlay(gridSrc(camera.id), 'Standard quality');
  setNote('');
  if (!camera.hasHd) return setHdButton('none');
  if (!focus.wantHd) return setHdButton('sd');

  setHdButton('loading');
  focus.quality.textContent = 'Standard quality · loading HD…';
  try {
    const { src, variant, audio } = await api(`/api/cameras/${camera.id}/hd`, {
      method: 'POST',
      body: JSON.stringify({ hevc: PLAYS_HEVC }),
    });
    if (token !== focus.token) return;
    focusPlay(src, variant === 'hd-avc' ? 'HD (converted)' : 'HD', audio);
    setHdButton('hd');
  } catch (err) {
    if (token !== focus.token) return;
    focus.quality.textContent = 'Standard quality';
    setNote(`HD unavailable: ${err.message}`);
    setHdButton('failed');
  }
}

function openFocus(camera) {
  if (!camera.enabled) return;
  focus.camera = camera;
  focus.name.textContent = camera.name;
  focus.el.classList.remove('hidden');
  document.body.classList.add('no-scroll');
  // A printer's camera is not searched for people or vehicles.
  document.getElementById('focus-zone').classList.toggle('hidden', camera.type === 'bambu');
  cardCameraChanged(camera);
  loadFocusStream();
}

function closeFocus() {
  focus.token += 1;
  focus.player?.stop();
  focus.player = null;
  focus.camera = null;
  cardCameraChanged(null);
  focus.el.classList.add('hidden');
  document.body.classList.remove('no-scroll');
  if (document.fullscreenElement) document.exitFullscreen();
}

focus.soundBtn.addEventListener('click', () => {
  focus.video.muted = !focus.video.muted;
  focus.wantSound = !focus.video.muted;
  localStorage.setItem('securecam.sound', focus.wantSound ? '1' : '0');
  renderSound();
});
focus.hdBtn.addEventListener('click', () => {
  // "Try HD again" keeps wanting HD; the others flip it.
  if (focus.hdBtn.textContent !== 'Try HD again') focus.wantHd = !focus.wantHd;
  localStorage.setItem('securecam.hd', focus.wantHd ? '1' : '0');
  loadFocusStream();
});
document.getElementById('focus-close').addEventListener('click', closeFocus);
document.getElementById('focus-zone').addEventListener('click', () => {
  if (focus.camera) location.href = `/zones.html?camera=${encodeURIComponent(focus.camera.id)}`;
});
document.getElementById('focus-fullscreen').addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else focus.el.requestFullscreen?.();
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!clipModal.classList.contains('hidden')) return closeClip();
  if (!archiveModal.classList.contains('hidden')) return closeArchives();
  if (!alertsPanel.classList.contains('hidden')) {
    setAlertsOpen(false);
    alertsBtn.focus();
    return;
  }
  if (focus.camera && !document.fullscreenElement && !dialog.open) closeFocus();
});
// Elapsed time on "Connecting… 12s" and the delay on "Live • ~2s".
setInterval(() => {
  for (const tile of tiles.values()) drawTile(tile);
  drawFocusLive();
}, 1000);

// ---------- add / edit dialog ----------
const field = (id) => document.getElementById(id);

// ---------- first-run setup guide ----------
// Accounts can be created without any building. Until one exists, this guide
// owns the screen: name a building, then a room. Finishing reveals the main
// screen with that building and room already selected on the floor plan.
const onboardingState = { active: false, step: 1, building: null };
const onboardingEl = document.getElementById('onboarding');
const onboardingError = document.getElementById('onboarding-error');
const onboardingNext = document.getElementById('onboarding-next');
const onboardingBack = document.getElementById('onboarding-back');

function setBehindInert(inert) {
  // Make every screen element outside the guide unreachable by mouse or
  // keyboard. The overlay covers the page, but inert also hides background
  // controls from focus order and assistive technology.
  for (const el of document.body.children) {
    if (el !== onboardingEl && el.tagName !== 'SCRIPT') el.inert = inert;
  }
}

function renderOnboarding() {
  onboardingNext.textContent = onboardingState.step === 1 ? 'Next' : 'Finish';
  onboardingBack.classList.toggle('hidden', onboardingState.step === 1);
  onboardingError.textContent = '';
  field('onboarding-step-1').classList.toggle('hidden', onboardingState.step !== 1);
  field('onboarding-step-2').classList.toggle('hidden', onboardingState.step !== 2);
}

function startOnboarding() {
  if (onboardingState.active || buildings.length) return;
  onboardingState.active = true;
  onboardingState.step = 1;
  onboardingState.building = null;
  field('onboarding-building-name').value = '';
  field('onboarding-room-name').value = '';
  renderOnboarding();
  onboardingEl.classList.remove('hidden');
  document.body.classList.add('no-scroll');
  setBehindInert(true);
  field('onboarding-building-name').focus();
}

function finishOnboarding() {
  onboardingState.active = false;
  onboardingState.building = null;
  onboardingEl.classList.add('hidden');
  document.body.classList.remove('no-scroll');
  setBehindInert(false);
}

async function advanceOnboarding() {
  if (!onboardingState.active) return;
  onboardingError.textContent = '';
  onboardingNext.disabled = true;
  onboardingBack.disabled = true;
  try {
    if (onboardingState.step === 1) {
      const name = field('onboarding-building-name').value.trim();
      if (!name) throw new Error('Enter a building name to continue.');
      if (!validPlainName(name)) throw new Error('Use letters, numbers, spaces and hyphens only.');
      // The building is created as soon as this step is done, so coming back
      // from the room step renames it rather than creating a second one.
      const building = onboardingState.building
        ? await api(`/api/buildings/${encodeURIComponent(onboardingState.building.id)}`, {
          method: 'PUT', body: JSON.stringify({ name }),
        })
        : await api('/api/buildings', { method: 'POST', body: JSON.stringify({ name }) });
      onboardingState.building = building;
      onboardingState.step = 2;
      field('onboarding-room-name').value = '';
      renderOnboarding();
      field('onboarding-room-name').focus();
    } else {
      const name = field('onboarding-room-name').value.trim();
      if (!name) throw new Error('Enter a room name to continue.');
      if (!validPlainName(name)) throw new Error('Use letters, numbers, spaces and hyphens only.');
      await api(`/api/buildings/${onboardingState.building.id}/rooms`, {
        method: 'POST', body: JSON.stringify({ name }),
      });
      // Select the new building before refreshing so the main screen opens
      // on the building and room that were just created.
      localStorage.setItem('securecam.building', onboardingState.building.id);
      await loadPlacements();
      finishOnboarding();
      return;
    }
  } catch (err) {
    onboardingError.textContent = err.message;
  } finally {
    onboardingNext.disabled = false;
    onboardingBack.disabled = false;
  }
}

function backOnboarding() {
  if (!onboardingState.active || onboardingState.step === 1) return;
  onboardingState.step = 1;
  onboardingError.textContent = '';
  renderOnboarding();
  // The building name was never cleared, so it is still there to edit.
  const input = field('onboarding-building-name');
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

onboardingNext.addEventListener('click', () => { advanceOnboarding(); });
onboardingBack.addEventListener('click', () => { backOnboarding(); });
for (const id of ['onboarding-building-name', 'onboarding-room-name']) {
  field(id).addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    advanceOnboarding();
  });
}
// Escape must never dismiss the guide or let someone slip past it.
document.addEventListener('keydown', (e) => {
  if (onboardingState.active && e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
  }
}, true);

function showTypeFields() {
  const type = field('cam-type').value;
  field('fields-reolink').classList.toggle('hidden', type !== 'reolink');
  field('fields-generic').classList.toggle('hidden', type !== 'generic');
  field('fields-bambu').classList.toggle('hidden', type !== 'bambu');
  // A secret typed for one kind of camera never stays behind in a hidden box.
  if (type !== 'bambu') field('cam-bambu-code').value = '';
  if (type !== 'reolink') field('cam-password').value = '';
  field('cam-enabled-text').textContent = type === 'bambu'
    ? 'Camera on (show its video and print status)'
    : 'Camera on (show its video and look for people and vehicles)';
  setCodeShown(false);
  updateTestButton();
}

// Choosing Bambu for a new camera suggests its name and a "Printer" room.
function suggestPrinterPlacement() {
  if (editingId || field('cam-type').value !== 'bambu') return;
  const nameBox = field('cam-name');
  if (!nameBox.value.trim() || / - CAMERA( \d+)?$/.test(nameBox.value.trim())) {
    let name = 'Bambu P2S';
    for (let n = 2; cameraNameExists(name); n += 1) name = `Bambu P2S ${n}`;
    nameBox.value = name;
  }
  if (dialogPlacement?.fixed) return;
  const building = buildings.find((b) => b.id === field('cam-building').value);
  const printerRoom = building?.rooms.find((r) => r.name.trim().toLowerCase() === 'printer');
  if (printerRoom) {
    field('cam-room').value = printerRoom.id;
  } else if (!field('cam-room').value || field('cam-building').value === '__new__') {
    if (building) field('cam-room').value = '__new__';
    if (!field('cam-new-room').value.trim()) field('cam-new-room').value = 'Printer';
  }
  updatePlacementFields();
}

// Test connection needs an address and an access code (a saved one will do).
function updateTestButton() {
  const btn = field('cam-test');
  if (field('cam-type').value !== 'bambu') { btn.disabled = false; btn.title = ''; return; }
  const saved = cameras.find((c) => c.id === editingId);
  const hasCode = Boolean(field('cam-bambu-code').value.trim() || (saved?.type === 'bambu' && saved.hasCode));
  btn.disabled = !(field('cam-bambu-host').value.trim() && hasCode);
  btn.title = btn.disabled ? 'Fill in the printer\'s address and access code first' : '';
  field('cam-bambu-serial-hint').classList.toggle('hidden', Boolean(field('cam-bambu-serial').value.trim()));
}

const codeShow = document.getElementById('cam-bambu-code-show');
function setCodeShown(shown) {
  field('cam-bambu-code').type = shown ? 'text' : 'password';
  codeShow.textContent = shown ? 'Hide' : 'Show';
  codeShow.setAttribute('aria-pressed', String(shown));
  codeShow.setAttribute('aria-label', shown ? 'Hide access code' : 'Show access code');
}
codeShow.addEventListener('click', () => setCodeShown(field('cam-bambu-code').type === 'password'));
for (const id of ['cam-bambu-host', 'cam-bambu-code', 'cam-bambu-serial', 'cam-bambu-relay']) {
  field(id).addEventListener('input', updateTestButton);
}
field('cam-bambu-serial').addEventListener('change', () => {
  field('cam-bambu-serial').value = field('cam-bambu-serial').value.trim().toUpperCase();
});
field('cam-type').addEventListener('change', () => {
  showTypeFields();
  suggestPrinterPlacement();
});

// The camera's address and password stay hidden until asked for.
function setConcealed(boxId, concealed) {
  const box = document.getElementById(boxId);
  box.classList.toggle('concealed', concealed);
}
for (const button of document.querySelectorAll('[data-reveal]')) {
  button.addEventListener('click', () => {
    setConcealed(button.dataset.reveal, false);
    document.getElementById(button.dataset.reveal).querySelector('input')?.focus();
  });
}
const passwordShow = document.getElementById('cam-password-show');
function setPasswordShown(shown) {
  field('cam-password').type = shown ? 'text' : 'password';
  passwordShow.textContent = shown ? 'Hide' : 'Show';
  passwordShow.setAttribute('aria-pressed', String(shown));
  passwordShow.setAttribute('aria-label', shown ? 'Hide password' : 'Show password');
}
passwordShow.addEventListener('click', () => setPasswordShown(field('cam-password').type === 'password'));

async function loadPlacements() {
  const data = await api('/api/placements');
  buildings = data.buildings || [];
  const select = field('cam-building');
  const previous = select.value;
  select.innerHTML = [
    ...buildings.map((b) => `<option value="${esc(b.id)}">${esc(b.name)}</option>`),
    '<option value="__new__">+ Create new building…</option>',
  ].join('');
  if (previous && [...select.options].some((option) => option.value === previous)) select.value = previous;
  else select.value = buildings[0]?.id || '__new__';
  setRoomOptions(select.value === '__new__' ? '' : select.value);
  renderFloorplan();
}

// "Outside" is always offered for an existing building: it places the camera
// in that building's outdoor area instead of a room.
const OUTSIDE_ROOM = '__outside__';

function setRoomOptions(buildingId, selectedId = '') {
  const select = field('cam-room');
  const building = buildings.find((b) => b.id === buildingId);
  const rooms = building?.rooms || [];
  select.innerHTML = [
    '<option value="">Choose a room…</option>',
    ...rooms.map((room) => `<option value="${esc(room.id)}">${esc(room.name)}</option>`),
    ...(building ? [`<option value="${OUTSIDE_ROOM}">Outside</option>`] : []),
    ...(building ? ['<option value="__new__">+ Create new room…</option>'] : []),
  ].join('');
  const inRoom = rooms.some((room) => room.id === selectedId);
  select.value = selectedId === OUTSIDE_ROOM ? OUTSIDE_ROOM : (inRoom ? selectedId : '');
  updatePlacementFields();
}

function updatePlacementFields() {
  const fixed = Boolean(dialogPlacement?.fixed);
  const creatingBuilding = !fixed && field('cam-building').value === '__new__';
  const outside = !fixed && field('cam-room').value === OUTSIDE_ROOM;
  const creatingRoom = !fixed && !outside && (creatingBuilding || field('cam-room').value === '__new__');
  field('cam-placement-fields').classList.toggle('hidden', fixed);
  field('cam-building').disabled = fixed;
  field('cam-building').required = !fixed;
  field('cam-new-building').classList.toggle('hidden', !creatingBuilding);
  field('cam-new-building').required = creatingBuilding;
  field('room-select-field').classList.toggle('placeholder', creatingBuilding);
  field('cam-room').disabled = fixed || creatingBuilding;
  field('cam-room').required = !fixed && !creatingBuilding;
  field('cam-new-room').classList.toggle('hidden', !creatingRoom);
  field('cam-new-room').required = creatingRoom;
}

field('cam-building').addEventListener('change', () => {
  const buildingId = field('cam-building').value;
  if (buildingId === '__new__') {
    field('cam-room').innerHTML = '<option value="">Choose a room…</option>';
    updatePlacementFields();
  } else {
    setRoomOptions(buildingId);
  }
});
field('cam-room').addEventListener('change', updatePlacementFields);

// ---------- building layout ----------
// The layout is a 3D model drawn by plan3d.js (Three.js). This file keeps the
// data, the dialogs and the saving, and hands them to the model as `planHost`
// (further down).
//
// The layout always opens locked. While locked nothing can be moved, renamed
// or deleted: viewing a camera, "+ camera", "+ Outside camera", the grass /
// parking lot switch and the building's corner handle work. The Edit button
// (top left of the board) unlocks the rest until it is pressed again or the
// page is reloaded.
const planSection = document.getElementById('floorplan');
const planBoard = document.getElementById('floorplan-board');
const planEditButton = document.getElementById('floorplan-edit');
let planEditing = false;

// Tell the 3D model that something it shows may have changed. It redraws only
// if something really did, so this is safe to call often.
const redrawPlan = () => window.planView?.refresh();

function setPlanEditing(on) {
  planEditing = Boolean(on);
  planSection.classList.toggle('editing', planEditing);
  planBoard.classList.toggle('editing', planEditing);
  planEditButton.querySelector('.plan3d-edit-text').textContent = planEditing ? 'Done' : 'Edit';
  planEditButton.setAttribute('aria-pressed', String(planEditing));
  planEditButton.title = planEditing ? 'Lock the layout again' : 'Move, resize, rename or delete rooms and cameras';
  document.getElementById('floorplan-hint-locked').classList.toggle('hidden', planEditing);
  document.getElementById('floorplan-hint-editing').classList.toggle('hidden', !planEditing);
  redrawPlan();
}
planEditButton.addEventListener('click', () => setPlanEditing(!planEditing));

function currentPlanBuilding() {
  return buildings.find((building) => building.id === planSelect.value) || null;
}

// The last entry of the Building list. Choosing it asks for a name and opens
// the new, empty building.
const PLAN_ADD_BUILDING = '__add__';
let planShowBuildingId = null; // a building to switch to on the next render

function renderFloorplan() {
  const remembered = localStorage.getItem('securecam.building');
  const selected = planSelect.value === PLAN_ADD_BUILDING ? '' : planSelect.value;
  const wanted = planShowBuildingId || selected || remembered || buildings[0]?.id || '';
  planShowBuildingId = null;
  planSelect.innerHTML = (buildings.length
    ? buildings.map((building) => `<option value="${esc(building.id)}">${esc(building.name)}</option>`).join('')
    : '<option value="">No buildings</option>')
    + `<option value="${PLAN_ADD_BUILDING}">+ Add New...</option>`;
  const chosen = buildings.some((building) => building.id === wanted) ? wanted : (buildings[0]?.id || '');
  planSelect.value = chosen;
  if (chosen) localStorage.setItem('securecam.building', chosen);
  updateFloorplanCounts();
  redrawPlan();
  syncHeaderBuilding();
}

function renderFloorplanCameras() {
  redrawPlan();
}

function updateFloorplanCounts() {
  const building = currentPlanBuilding();
  const outside = cameras.filter((c) => c.outside && c.buildingId === building?.id).length;
  planOutsideAdd.disabled = !building;
  planOutsideAdd.title = outside
    ? `${outside} camera${outside === 1 ? '' : 's'} outside the building`
    : 'Add a camera to the area outside the building';
}

// Saving a move or resize. The new place goes into the data straight away, so
// the model does not jump back while the server is answering; if the server
// refuses, everything is reloaded and goes back to where it was last saved.
async function saveBuildingLayout(layout) {
  const building = currentPlanBuilding();
  if (!building) return;
  Object.assign(building, { planX: layout.x, planY: layout.y, planW: layout.w, planH: layout.h });
  try {
    Object.assign(building, await api(`/api/buildings/${encodeURIComponent(building.id)}/layout`, {
      method: 'PUT', body: JSON.stringify({
        planX: layout.x, planY: layout.y, planW: layout.w, planH: layout.h,
      }),
    }));
  } catch {
    await loadPlacements().catch(() => {});
  }
}

async function saveRoomLayout(roomId, layout) {
  const room = currentPlanBuilding()?.rooms.find((r) => r.id === roomId);
  if (!room) return;
  const payload = { x: layout.x, y: layout.y, w: layout.w, h: layout.h };
  Object.assign(room, payload);
  try {
    Object.assign(room, await api(`/api/rooms/${encodeURIComponent(room.id)}/layout`, {
      method: 'PUT', body: JSON.stringify(payload),
    }));
  } catch {
    await loadPlacements().catch(() => {});
  }
}

async function saveCameraMarker(id, marker) {
  const camera = cameras.find((c) => c.id === id);
  const payload = { x: marker.x, y: marker.y, rotation: marker.rotation };
  if (camera) camera.marker = payload;
  try {
    const saved = await api(`/api/cameras/${encodeURIComponent(id)}/marker`, {
      method: 'PUT', body: JSON.stringify(payload),
    });
    if (camera) camera.marker = saved;
    return saved;
  } catch {
    await refresh();
    return null;
  }
}

// Grass or a parking lot around the building (only how it looks).
async function saveBuildingGround(ground) {
  const building = currentPlanBuilding();
  if (!building) return;
  building.ground = ground;
  try {
    await api(`/api/buildings/${encodeURIComponent(building.id)}/ground`, {
      method: 'PUT', body: JSON.stringify({ ground }),
    });
  } catch {
    await loadPlacements().catch(() => {});
  }
}

// Everything plan3d.js reads and calls. It never touches the server itself.
window.planHost = {
  building: currentPlanBuilding,
  cameras: () => cameras,
  selectedCameraId: () => selectedCameraId,
  editing: () => planEditing,
  selectCamera: (id) => selectCamera(id),
  addCamera: (placement) => openDialog(null, placement),
  rename: (type, item) => openRename(type, item),
  deleteRoom: (room) => deleteRoomFromPlan(room),
  saveBuilding: saveBuildingLayout,
  saveRoom: saveRoomLayout,
  saveMarker: saveCameraMarker,
  saveGround: saveBuildingGround,
};

// "+ Room" works while editing; the "+ Add a room" note on an empty building
// (force) works while the layout is locked too, since it is how one starts.
function openRoomDialog(force = false) {
  if (!planEditing && force !== true) return;
  const building = currentPlanBuilding();
  if (!building) return;
  roomError.textContent = '';
  roomNameInput.value = '';
  document.getElementById('room-dialog-building').textContent = `This room will be added to ${building.name}.`;
  roomDialog.showModal();
  roomNameInput.focus();
}

const buildingDialog = document.getElementById('building-dialog');
const buildingForm = document.getElementById('building-form');
const buildingNameInput = document.getElementById('building-name');
const buildingError = document.getElementById('building-error');

document.getElementById('building-cancel').addEventListener('click', () => buildingDialog.close());
buildingForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = buildingNameInput.value.trim();
  if (!name) {
    buildingError.textContent = 'Enter a building name.';
    return;
  }
  const button = buildingForm.querySelector('button[type="submit"]');
  button.disabled = true;
  buildingError.textContent = '';
  try {
    const created = await api('/api/buildings', { method: 'POST', body: JSON.stringify({ name }) });
    buildingDialog.close();
    // Go straight to the new building: empty, in the middle of the lawn.
    planShowBuildingId = created.id;
    await loadPlacements();
  } catch (err) {
    buildingError.textContent = err.message;
  } finally {
    button.disabled = false;
  }
});

function switchBuilding(id) {
  if (!id || !buildings.some((building) => building.id === id)) return;
  localStorage.setItem('securecam.building', id);
  planSelect.value = id;
  updateFloorplanCounts();
  redrawPlan();
  syncHeaderBuilding();
}

function syncHeaderBuilding() {
  const select = document.getElementById('header-building');
  if (!select) return;
  const chosen = planSelect.value && buildings.some((b) => b.id === planSelect.value)
    ? planSelect.value
    : (buildings[0]?.id || '');
  select.innerHTML = buildings.map((b) => `<option value="${esc(b.id)}">${esc(b.name)}</option>`).join('')
    || '<option value="">No buildings</option>';
  if (chosen) select.value = chosen;
}

planSelect.addEventListener('change', () => {
  if (planSelect.value === PLAN_ADD_BUILDING) {
    // Keep showing the building that was open while the name is asked for.
    const open = localStorage.getItem('securecam.building');
    planSelect.value = buildings.some((building) => building.id === open) ? open : (buildings[0]?.id || '');
    buildingError.textContent = '';
    buildingNameInput.value = '';
    buildingDialog.showModal();
    buildingNameInput.focus();
    return;
  }
  switchBuilding(planSelect.value);
});

const headerBuildingSelect = document.getElementById('header-building');
if (headerBuildingSelect) {
  headerBuildingSelect.addEventListener('change', () => {
    if (headerBuildingSelect.value) switchBuilding(headerBuildingSelect.value);
  });
}
document.getElementById('floorplan-add-room').addEventListener('click', () => openRoomDialog());
document.getElementById('floorplan-empty-add').addEventListener('click', () => openRoomDialog(true));
planOutsideAdd.addEventListener('click', () => {
  const building = currentPlanBuilding();
  if (!building) return;
  openDialog(null, { buildingId: building.id, outside: true });
});
document.getElementById('room-cancel').addEventListener('click', () => roomDialog.close());
roomForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const building = currentPlanBuilding();
  if (!building) return;
  const name = roomNameInput.value.trim();
  if (!name) {
    roomError.textContent = 'Enter a room name.';
    return;
  }
  const button = roomForm.querySelector('button[type="submit"]');
  button.disabled = true;
  roomError.textContent = '';
  try {
    await api(`/api/buildings/${encodeURIComponent(building.id)}/rooms`, {
      method: 'POST', body: JSON.stringify({ name }),
    });
    roomDialog.close();
    await loadPlacements();
  } catch (err) {
    roomError.textContent = err.message;
  } finally {
    button.disabled = false;
  }
});

// A single small dialog handles both "heads up" messages and delete confirms.
function showNotice(text, { confirm = false, okLabel = 'OK' } = {}) {
  noticeText.textContent = text;
  noticeCancel.classList.toggle('hidden', !confirm);
  noticeOk.textContent = okLabel;
  noticeDialog.showModal();
  return new Promise((resolve) => { noticeResolver = resolve; });
}

function finishNotice(value) {
  const resolve = noticeResolver;
  noticeResolver = null;
  noticeDialog.close();
  if (resolve) resolve(value);
}

noticeOk.addEventListener('click', () => finishNotice(true));
noticeCancel.addEventListener('click', () => finishNotice(false));
noticeDialog.addEventListener('close', () => {
  if (noticeResolver) {
    const resolve = noticeResolver;
    noticeResolver = null;
    resolve(false);
  }
});

function openRename(type, item) {
  renameTarget = { type, id: item.id, name: item.name };
  document.getElementById('rename-title').textContent = type === 'building' ? 'Rename building' : 'Rename room';
  document.getElementById('rename-label').textContent = type === 'building' ? 'Building name' : 'Room name';
  renameInput.value = item.name;
  renameError.textContent = '';
  renameDialog.showModal();
  renameInput.focus();
  renameInput.select();
}

document.getElementById('rename-cancel').addEventListener('click', () => renameDialog.close());
renameForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!renameTarget) return;
  const name = renameInput.value.trim();
  if (!name) {
    renameError.textContent = 'Enter a name.';
    return;
  }
  const target = renameTarget;
  const path = target.type === 'building'
    ? `/api/buildings/${encodeURIComponent(target.id)}`
    : `/api/rooms/${encodeURIComponent(target.id)}`;
  const button = renameForm.querySelector('button[type="submit"]');
  button.disabled = true;
  renameError.textContent = '';
  try {
    await api(path, { method: 'PUT', body: JSON.stringify({ name }) });
    renameDialog.close();
    renameTarget = null;
    await loadPlacements();
  } catch (err) {
    renameError.textContent = err.message;
  } finally {
    button.disabled = false;
  }
});

async function deleteRoomFromPlan(room) {
  const count = cameraCounts.get(room.id) || 0;
  if (count) {
    await showNotice(`“${room.name}” still has ${count} camera${count === 1 ? '' : 's'}. Delete ${count === 1 ? 'that camera' : 'all cameras'} in this room first.`);
    return;
  }
  const ok = await showNotice(`Delete room “${room.name}”? This cannot be undone.`, {
    confirm: true, okLabel: 'Delete',
  });
  if (!ok) return;
  try {
    await api(`/api/rooms/${encodeURIComponent(room.id)}`, { method: 'DELETE' });
    await loadPlacements();
  } catch (err) {
    await showNotice(err.message);
  }
}

field('cam-host').addEventListener('change', () => {
  const value = field('cam-host').value.trim();
  if (!/^(test|clip):\/\//i.test(value)) return;
  field('cam-type').value = 'generic';
  showTypeFields();
  field('cam-url').value = value;
  camError.textContent = '';
});

async function openDialog(camera, placement = {}) {
  editingId = camera?.id || null;
  dialogPlacement = null;
  camError.textContent = '';
  testResult.classList.add('hidden');
  field('dialog-title').textContent = camera ? 'Edit camera' : 'Add camera';
  field('cam-delete').classList.toggle('hidden', !camera);
  if (!buildings.length) {
    try {
      await loadPlacements();
    } catch (err) {
      camError.textContent = err.message;
    }
  }
  const buildingSelect = field('cam-building');
  if (!buildingSelect.options.length) {
    buildingSelect.innerHTML = '<option value="__new__">+ Create new building…</option>';
  }
  const preferredBuilding = placement.buildingId || camera?.buildingId;
  const preferredRoom = placement.roomId || camera?.roomId;
  const outside = Boolean(camera?.outside || placement.outside);
  // A camera started from a room tile or the outside button has its placement
  // chosen already, so those fields are hidden and its values come from here.
  const fixed = !camera && (Boolean(placement.roomId) || outside);
  const buildingId = preferredBuilding && buildings.some((b) => b.id === preferredBuilding)
    ? preferredBuilding
    : (buildings[0]?.id || '__new__');
  buildingSelect.value = buildingId;
  field('cam-new-building').value = '';
  field('cam-new-room').value = '';
  dialogPlacement = {
    fixed,
    outside,
    buildingId: buildingId === '__new__' ? '' : buildingId,
    roomId: !outside && preferredRoom && preferredRoom !== '__new__' ? preferredRoom : '',
  };
  if (buildingId === '__new__') {
    field('cam-room').innerHTML = '<option value="">Choose a room…</option>';
    updatePlacementFields();
  } else {
    setRoomOptions(buildingId, outside ? OUTSIDE_ROOM : (preferredRoom || ''));
  }
  const summary = field('cam-placement-summary');
  if (fixed) {
    const buildingName = buildings.find((b) => b.id === buildingId)?.name || 'Building';
    const roomName = buildings.find((b) => b.id === buildingId)?.rooms
      .find((r) => r.id === preferredRoom)?.name || 'Room';
    summary.innerHTML = outside
      ? `<span>🌳 ${esc(buildingName)} · Outside</span>`
      : `<span>🏢 ${esc(buildingName)}</span><span class="sep">›</span><span>🚪 ${esc(roomName)}</span>`;
    summary.classList.remove('hidden');
  } else {
    summary.textContent = '';
    summary.classList.add('hidden');
  }
  const room = buildings.find((b) => b.id === buildingId)?.rooms.find((r) => r.id === preferredRoom);
  const defaultBase = outside ? 'Outside' : room?.name;
  field('cam-name').value = camera?.name || (defaultBase ? suggestedCameraName(defaultBase) : '');
  field('cam-type').value = camera?.type || 'reolink';
  field('cam-host').value = camera?.host || '';
  field('cam-port').value = camera?.port || '';
  field('cam-username').value = camera?.username || 'admin';
  field('cam-password').value = '';
  field('cam-password').placeholder = camera?.type === 'reolink' ? 'Leave blank to keep current' : '';
  field('cam-url').value = camera?.url || '';
  field('cam-api-port').value = camera?.apiPort || '';
  field('cam-api-secure').checked = camera?.apiSecure !== false;
  field('cam-enabled').checked = camera ? camera.enabled : true;
  const printer = camera?.type === 'bambu' ? camera : null;
  field('cam-bambu-host').value = printer?.host || '';
  field('cam-bambu-serial').value = printer?.serial || '';
  field('cam-bambu-relay').value = printer?.relay || '';
  // The access code is never sent back here; the box only says one is saved.
  field('cam-bambu-code').value = '';
  field('cam-bambu-code').placeholder = printer?.hasCode ? '•••• saved, leave blank to keep' : '';
  setConcealed('cam-bambu-host-box', Boolean(printer?.host));
  showTypeFields();
  // Advanced options open by themselves only when something in them was changed.
  field('cam-advanced').open = Boolean(camera && (camera.apiPort || camera.port && camera.port !== 554 || camera.username && camera.username !== 'admin'));
  setPasswordShown(false);
  setConcealed('cam-host-box', Boolean(camera?.host));
  setConcealed('cam-url-box', Boolean(camera?.url));
  field('cam-help').open = false;
  dialog.showModal();
}

function formPayload() {
  const buildingId = field('cam-building').value;
  const roomId = field('cam-room').value;
  const creatingBuilding = buildingId === '__new__';
  const fixed = Boolean(dialogPlacement?.fixed);
  const outside = fixed ? dialogPlacement.outside : roomId === OUTSIDE_ROOM;
  const creatingRoom = !outside && (creatingBuilding || roomId === '__new__');
  let host = field('cam-host').value.trim();
  if (host.includes('://')) host = host.split('://').pop();
  host = host.split("/")[0].split(":")[0].trim();
  const rawName = field('cam-name').value.trim();
  const name = rawName || `Camera ${cameras.length + (editingId ? 0 : 1)}`;
  const placement = {
    outside,
    buildingId: fixed ? dialogPlacement.buildingId : (creatingBuilding ? '' : buildingId),
    roomId: fixed ? dialogPlacement.roomId : (outside || creatingRoom ? '' : roomId),
    newBuilding: !fixed && creatingBuilding ? field('cam-new-building').value.trim() : '',
    newRoom: !fixed && creatingRoom ? field('cam-new-room').value.trim() : '',
  };
  // A printer sends its own few fields and nothing typed for another kind.
  if (field('cam-type').value === 'bambu') {
    return {
      id: editingId || undefined,
      name,
      type: 'bambu',
      ...placement,
      host: field('cam-bambu-host').value.trim(),
      accessCode: field('cam-bambu-code').value.trim(),
      serial: field('cam-bambu-serial').value.trim().toUpperCase(),
      relay: field('cam-bambu-relay').value.trim(),
      enabled: field('cam-enabled').checked,
    };
  }
  return {
    id: editingId || undefined,
    name,
    type: field('cam-type').value,
    ...placement,
    host,
    port: field('cam-port').value || '554',
    username: field('cam-username').value.trim() || 'admin',
    password: field('cam-password').value,
    apiPort: field('cam-api-port').value.trim(),
    apiSecure: field('cam-api-secure').checked,
    url: field('cam-url').value,
    enabled: field('cam-enabled').checked,
  };
}

const CODEC_NAMES = { h264: 'H.264', hevc: 'H.265', test: 'test pattern' };

function describeStream(label, s) {
  if (!s) return null;
  if (s.error) return { ok: false, text: `${label}: ${s.error}` };
  const size = s.width ? ` ${s.width}×${s.height}` : '';
  return { ok: true, text: `${label}: ${CODEC_NAMES[s.codec] || s.codec}${size}`, codec: s.codec };
}

field('cam-test').addEventListener('click', async () => {
  camError.textContent = '';
  testResult.className = 'test-result';
  testResult.textContent = 'Connecting to camera…';
  const btn = field('cam-test');
  btn.disabled = true;
  try {
    const payload = formPayload();
    validateCameraInput(payload);
    const { grid: g, hd, printer } = await api('/api/cameras/test', { method: 'POST', body: JSON.stringify(payload) });
    if (printer) {
      const shown = describePrinterTest(printer, payload);
      testResult.className = `test-result ${shown.kind}`;
      testResult.textContent = shown.text;
      return;
    }
    const lines = [describeStream(hd ? 'Grid (low-res)' : 'Stream', g), describeStream('Full view (HD)', hd)].filter(Boolean);
    const ok = lines.length ? lines.some((l) => l.ok) : false;
    if (ok && lines.some((l) => l.codec === 'hevc') && !PLAYS_HEVC) {
      lines.push({ ok: true, text: 'This browser can\'t play H.265, so the server will convert HD to H.264 (uses more CPU).' });
    }
    testResult.className = `test-result ${ok ? 'ok' : 'bad'}`;
    testResult.textContent = `${ok ? '✓ Connected' : '✗ Problem found'}\n${lines.map((l) => l.text).join('\n')}`;
    if (!ok) {
      const help = document.getElementById('cam-help');
      if (help) help.open = true;
    }
  } catch (err) {
    testResult.className = 'test-result bad';
    testResult.textContent = `✗ ${err.message}`;
  } finally {
    btn.disabled = false;
    updateTestButton();
  }
});

// What Test connection found at a printer, in words. Nothing secret is in
// the answer, so nothing secret can be shown.
const PRINT_STATES = {
  IDLE: 'idle', PREPARE: 'preparing', RUNNING: 'printing', PAUSE: 'paused', FINISH: 'finished', FAILED: 'failed',
};

function describePrinterTest({ video, status }, payload) {
  const via = payload.relay ? 'relay' : 'direct';
  if (!video.ok) {
    const why = {
      relay: video.text || 'The relay is not answering.',
      'no-code': video.text || 'Type the access code again: this relay does not have it.',
      unreachable: via === 'relay'
        ? 'The relay cannot reach the printer. Check that the printer is on, LAN Only Liveview is ON, and the relay\'s computer is on the same network.'
        : 'Cannot reach the printer. Check that it is on, LAN Only Liveview is ON, and this server is on the same network. If it is not, it needs a relay.',
      auth: 'The printer refused the access code. It may be wrong or regenerated: check the printer\'s LAN Only screen.',
      tls: 'The printer cut the connection on its camera port (322). Check that LAN Only Liveview is ON; note the printer\'s firmware version if it keeps happening.',
    }[video.code] || 'The printer\'s camera could not be read.';
    return { kind: 'bad', text: `✗ ${why}` };
  }
  const picture = `Camera: ${video.width}×${video.height}${video.fps ? ` at ${video.fps} fps` : ''}`;
  if (!status) return { kind: 'ok', text: `✓ Connected\n${picture}\nAdd the serial number for print status.` };
  if (status.ok) {
    const state = PRINT_STATES[status.gcode_state] || 'connected';
    const percent = status.gcode_state === 'RUNNING' && Number.isFinite(status.mc_percent) ? `, ${status.mc_percent}%` : '';
    return { kind: 'ok', text: `✓ Connected\n${picture}\nPrinter: ${state}${percent}` };
  }
  const why = status.code === 'auth'
    ? 'the access code was refused there'
    : status.code === 'serial'
      ? 'the printer sent nothing for this serial number, so it is probably mistyped'
      : 'its status port (8883) did not answer';
  return {
    kind: 'ok',
    text: `⚠ Camera OK, print status failed\n${picture}\nPrint status: ${why}. You can still save: the camera will work without print status.`,
  };
}

camForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  camError.textContent = '';
  try {
    const payload = formPayload();
    validateCameraInput(payload);
    if (cameraNameExists(payload.name, editingId)) {
      throw new Error('A camera with that name already exists');
    }
    if (editingId) {
      await api(`/api/cameras/${editingId}`, { method: 'PUT', body: JSON.stringify(payload) });
      const tile = tiles.get(editingId);
      if (tile) tile.el.dataset.state = '';
    } else {
      await api('/api/cameras', { method: 'POST', body: JSON.stringify(payload) });
    }
    try { await loadPlacements(); } catch { /* the next dialog will retry */ }
    if (onboardingState.active) finishOnboarding();
    else dialog.close();
    refresh();
  } catch (err) {
    camError.textContent = err.message;
  }
});

field('cam-delete').addEventListener('click', async () => {
  if (!editingId) return;
  const name = cameras.find((c) => c.id === editingId)?.name || 'this camera';
  if (!await showNotice(`Delete ${name}? This cannot be undone.`, { confirm: true, okLabel: 'Delete camera' })) return;
  await api(`/api/cameras/${editingId}`, { method: 'DELETE' });
  dialog.close();
  refresh();
});

field('cam-cancel').addEventListener('click', () => dialog.close());
field('add-btn').addEventListener('click', () => openDialog());
field('empty-add-btn').addEventListener('click', () => openDialog());
// The header user menu replaces the old Sign out button.

// ---------- detection alerts ----------
const alertsBox = document.getElementById('alerts');
const alertsBtn = document.getElementById('alerts-btn');
const alertsPanel = document.getElementById('alerts-panel');
const alertsList = document.getElementById('alerts-list');
const alertsSearch = document.getElementById('alerts-search');
const ackAllAlerts = document.getElementById('ack-all-alerts');
const clipModal = document.getElementById('clip-modal');
const clipVideo = document.getElementById('clip-video');
const clipStill = document.getElementById('clip-still');
const clipTitle = document.getElementById('clip-title');
const clipNote = document.getElementById('clip-note');
const clipRecording = document.getElementById('clip-recording');
const clipClose = document.getElementById('clip-close');
let lastAlertId = null;
let latestAlerts = [];
let unreadAlerts = 0;
let alertFilter = '';
let activeClipAlert = null;
// Pop-ups are global, not one per alert. The panel and badge still update
// immediately; only the on-screen toast is spaced out.
let lastToastAt = 0;
let toastCooldownMs = 300_000;
// Alert clips are ten seconds long, centered on the moment the alert fired.
const CLIP_CENTER_SECONDS = 5;
const VEHICLE_KINDS = ['car', 'truck', 'bus', 'motorcycle', 'bicycle'];

const snapshotUrl = (name) => `/api/snapshots/${encodeURIComponent(name)}`;

// People first (unread before read), then everything else, newest first.
function visibleAlerts() {
  const query = alertsSearch.value.trim().toLowerCase();
  return latestAlerts
    .filter((a) => {
      if (alertFilter === 'people' && a.kind !== 'person') return false;
      if (alertFilter === 'vehicles' && !VEHICLE_KINDS.includes(a.kind)) return false;
      if (alertFilter === 'unread' && a.ack) return false;
      return !query || `${ui.alertText(a)} ${a.zoneName || ''}`.toLowerCase().includes(query);
    })
    .sort((a, b) => (b.kind === 'person') - (a.kind === 'person')
      || a.ack - b.ack
      || String(b.lastSeen || b.createdAt).localeCompare(String(a.lastSeen || a.createdAt)));
}

function alertCamera(alert) {
  if (!alert?.cameraId || !Number.isFinite(Date.parse(alert.lastSeen || alert.createdAt))) return null;
  return cameras.find((c) => c.id === alert.cameraId && c.enabled && c.apiPort);
}

function renderAlertList() {
  document.getElementById('alerts-unread').textContent = unreadAlerts ? `· ${unreadAlerts} unread` : '· all read';
  ackAllAlerts.disabled = !unreadAlerts;
  const shown = visibleAlerts();
  const query = alertsSearch.value.trim();
  alertsList.innerHTML = shown.length
    ? shown.map((a) => {
      const repeats = Number(a.repeats) > 1 ? ` · seen ${a.repeats} times` : '';
      const last = a.lastSeen && a.lastSeen !== a.createdAt ? `, last ${ui.time(a.lastSeen)}` : '';
      return `
        <div class="alert-row">
          <button type="button" class="alert-item ${a.ack ? 'acked' : 'unread'}" data-alert="${a.id}">
            <span class="alert-play">
              ${a.snapshot ? `<img src="${snapshotUrl(a.snapshot)}" alt="" class="alert-thumb">` : '<span class="alert-thumb"></span>'}
              ${a.hasClip ? '▶ Clip' : 'Picture'}
            </span>
            <span class="alert-text">
              <strong>${a.ack ? '' : '<span class="unread-dot" aria-label="Unread"></span>'}${esc(ui.alertText(a))}</strong>
              <span class="hint">${esc(ui.when(a.createdAt))}${esc(last)}${esc(repeats)}${a.zoneName ? ` · ${esc(a.zoneName)}` : ''}</span>
            </span>
          </button>
          ${alertCamera(a) ? `<button type="button" class="alert-recording" data-alert="${a.id}"
            aria-label="View full clip for ${esc(ui.alertText(a))}, ${esc(ui.when(a.lastSeen || a.createdAt))}">View full clip</button>` : ''}
        </div>`;
    }).join('')
    : latestAlerts.length
      ? `<div class="empty-state"><p>No alerts match${query ? ` “${esc(query)}”` : ' this filter'}.</p>
         <button type="button" data-alert-clear>Show all alerts</button></div>`
      : '<div class="empty-state"><p>No alerts yet. When someone or something shows up, it appears here.</p></div>';
}

function setAlertsOpen(open) {
  alertsPanel.classList.toggle('hidden', !open);
  alertsBtn.setAttribute('aria-expanded', String(open));
  if (open) {
    // Just under the top bar, however many lines it has wrapped onto.
    if (window.innerWidth > 700) {
      const top = Math.max(8, document.querySelector('header.topbar').getBoundingClientRect().bottom + 6);
      alertsPanel.style.setProperty('top', `${top}px`);
      alertsPanel.style.setProperty('max-height', `calc(100vh - ${top + 16}px)`);
    } else {
      alertsPanel.style.removeProperty('top');
      alertsPanel.style.removeProperty('max-height');
    }
    renderAlertList();
    alertsPanel.querySelector('#alerts-close').focus();
  }
}

function showToast(alert) {
  const item = document.createElement('div');
  item.className = 'toast';
  const text = document.createElement('button');
  text.type = 'button';
  text.className = 'toast-text';
  text.textContent = `${ui.alertText(alert)} · ${ui.time(alert.createdAt)}`;
  text.addEventListener('click', () => { item.remove(); viewAlert(alert); });
  const close = document.createElement('button');
  close.className = 'icon';
  close.textContent = '✕';
  close.title = 'Dismiss';
  close.setAttribute('aria-label', 'Dismiss');
  close.addEventListener('click', () => item.remove());
  item.append(text, close);
  alertsBox.appendChild(item);
  setTimeout(() => item.remove(), 12_000);
}

function openClip(alert) {
  if (!clipModal.classList.contains('hidden')) closeClip();
  activeClipAlert = alert;
  clipRecording.classList.toggle('hidden', !alertCamera(alert));
  clipTitle.textContent = alert.title || `${ui.alertText(alert)} · ${ui.when(alert.createdAt)}`;
  const hasStill = Boolean(alert.snapshot);
  const playable = Boolean(alert.clipUrl || alert.hasClip);
  clipVideo.classList.toggle('hidden', !playable);
  clipStill.classList.toggle('hidden', playable || !hasStill);
  clipStill.src = hasStill ? snapshotUrl(alert.snapshot) : '';
  clipNote.textContent = alert.note
    || (playable ? '10-second clip: five seconds before and after the alert.'
      : hasStill ? 'No clip was saved for this alert.' : 'No picture was saved for this alert.');
  clipModal.classList.remove('hidden');
  if (playable) {
    clipVideo.addEventListener('loadedmetadata', seekToAlertTime);
    clipVideo.src = alert.clipUrl || `/api/alerts/${alert.id}/clip`;
    clipVideo.play()?.catch(() => {});
  }
}

// Start playback at the alert itself; the player still allows scrubbing back to
// the five seconds that led up to it.
function seekToAlertTime() {
  if (!Number.isFinite(clipVideo.duration)) return;
  clipVideo.currentTime = Math.min(CLIP_CENTER_SECONDS, Math.max(0, clipVideo.duration - 0.1));
}

function closeClip() {
  clipVideo.removeEventListener('loadedmetadata', seekToAlertTime);
  clipVideo.pause();
  clipVideo.removeAttribute('src');
  clipVideo.load();
  clipModal.classList.add('hidden');
  clipRecording.classList.add('hidden');
  cardClipClosed();
  activeClipAlert = null;
}

async function acknowledgeAlert(alert) {
  try {
    await api('/api/alerts/ack', { method: 'POST', body: JSON.stringify({ ids: [alert.id] }) });
  } catch { /* still let the user view the media */ }
  pollAlerts();
}

function viewAlert(alert, full = false) {
  acknowledgeAlert(alert);
  if (full) openAlertRecording(alert);
  else openClip(alert);
}

function openAlertRecording(alert) {
  const camera = alertCamera(alert);
  if (!camera) return showNotice('Recordings are unavailable for this camera.');
  if (activeClipAlert) closeClip();
  if (focus.camera?.id !== camera.id) openFocus(camera);
  // A repeated alert's preview belongs to its latest sighting.
  setCardOpen(true, new Date(alert.lastSeen || alert.createdAt));
}

// On this page Alerts opens the panel; on the others it links to /#alerts.
alertsBtn.addEventListener('click', (e) => {
  e.preventDefault();
  e.stopPropagation();
  setAlertsOpen(alertsPanel.classList.contains('hidden'));
});
document.getElementById('alerts-close').addEventListener('click', () => {
  setAlertsOpen(false);
  alertsBtn.focus();
});
document.addEventListener('click', (e) => {
  if (!alertsPanel.classList.contains('hidden') && !alertsPanel.contains(e.target)) setAlertsOpen(false);
});
for (const chip of alertsPanel.querySelectorAll('[data-alert-filter]')) {
  chip.addEventListener('click', () => {
    alertFilter = chip.dataset.alertFilter;
    for (const other of alertsPanel.querySelectorAll('[data-alert-filter]')) {
      other.classList.toggle('active', other === chip);
      other.setAttribute('aria-pressed', String(other === chip));
    }
    renderAlertList();
  });
}
alertsSearch.addEventListener('input', renderAlertList);
ackAllAlerts.addEventListener('click', async () => {
  await api('/api/alerts/ack', { method: 'POST', body: JSON.stringify({ all: true }) });
  pollAlerts();
});
document.getElementById('alerts-saved').addEventListener('click', () => {
  setAlertsOpen(false);
  openArchives();
});
alertsList.addEventListener('click', async (e) => {
  if (e.target.closest('[data-alert-clear]')) {
    alertsSearch.value = '';
    alertsPanel.querySelector('[data-alert-filter=""]').click();
    return;
  }
  const button = e.target.closest('[data-alert]');
  if (!button) return;
  const alert = latestAlerts.find((a) => a.id === Number(button.dataset.alert));
  setAlertsOpen(false);
  if (alert) viewAlert(alert, button.classList.contains('alert-recording'));
});
clipRecording.addEventListener('click', () => openAlertRecording(activeClipAlert));
clipClose.addEventListener('click', closeClip);
clipModal.addEventListener('click', (e) => { if (e.target === clipModal) closeClip(); });
clipVideo.addEventListener('error', () => {
  if (!activeClipAlert) return;
  clipVideo.classList.add('hidden');
  const hasStill = Boolean(activeClipAlert.snapshot);
  clipStill.classList.toggle('hidden', !hasStill);
  if (hasStill) clipStill.src = snapshotUrl(activeClipAlert.snapshot);
  clipNote.textContent = 'This clip is not available. The alert picture is shown instead.';
});

// ---------- saved clips (each day's alert clips, archived) ----------
const archiveModal = document.getElementById('archive-modal');
const archiveDays = document.getElementById('archive-days');
const archiveClips = document.getElementById('archive-clips');
const archiveClose = document.getElementById('archive-close');
let activeArchiveDate = null;
let activeArchiveClips = [];

// "2026-12-19" → "Dec 19" (a day, so read as local).
const archiveDayLabel = (date) => {
  const [y, m, d] = String(date).split('-').map(Number);
  return ui.day(new Date(y, m - 1, d));
};

function closeArchives() {
  archiveModal.classList.add('hidden');
}

async function openArchives() {
  archiveModal.classList.remove('hidden');
  activeArchiveDate = null;
  activeArchiveClips = [];
  const empty = document.getElementById('archive-empty');
  const body = document.getElementById('archive-body');
  empty.classList.add('hidden');
  body.classList.remove('hidden');
  archiveDays.innerHTML = '<p class="hint">Loading…</p>';
  archiveClips.innerHTML = '';
  try {
    const archives = await api('/api/alert-archives');
    // Either the empty state or the list, never both.
    empty.classList.toggle('hidden', archives.length > 0);
    body.classList.toggle('hidden', !archives.length);
    archiveDays.innerHTML = archives.map((a) => `
        <button type="button" class="archive-day" data-date="${esc(a.date)}">
          <strong>${esc(archiveDayLabel(a.date))}</strong>
          <span class="hint">${a.clipCount} clip${a.clipCount === 1 ? '' : 's'}</span>
        </button>`).join('');
    if (archives.length) selectArchiveDay(archives[0].date);
  } catch (err) {
    archiveDays.innerHTML = `<p class="hint">${esc(err.message)}</p>`;
  }
}

async function selectArchiveDay(date) {
  activeArchiveDate = date;
  for (const button of archiveDays.querySelectorAll('[data-date]')) {
    button.classList.toggle('active', button.dataset.date === date);
  }
  archiveClips.innerHTML = '<p class="hint">Opening this day…</p>';
  try {
    const data = await api(`/api/alert-archives/${encodeURIComponent(date)}/extract`, { method: 'POST' });
    activeArchiveClips = data.clips;
    archiveClips.innerHTML = data.clips.length
      ? data.clips.map((clip, index) => `
          <button type="button" class="alert-item" data-clip="${index}">
            ${clip.snapshot ? `<img src="${snapshotUrl(clip.snapshot)}" alt="" class="alert-thumb">` : ''}
            <span class="alert-text">
              <strong>${esc(ui.alertText(clip))}</strong>
              <span class="hint">${esc(ui.when(clip.seenAt))}</span>
            </span>
            <span class="alert-play">▶ Clip</span>
          </button>`).join('')
      : '<p class="hint">No clips were saved for this day.</p>';
  } catch (err) {
    activeArchiveClips = [];
    archiveClips.innerHTML = `<p class="hint">${esc(err.message)}</p>`;
  }
}

archiveClose.addEventListener('click', closeArchives);
archiveModal.addEventListener('click', (e) => { if (e.target === archiveModal) closeArchives(); });
document.getElementById('archive-open-recordings').addEventListener('click', () => {
  closeArchives();
  openRecordings();
});
archiveDays.addEventListener('click', (e) => {
  const button = e.target.closest('[data-date]');
  if (button) selectArchiveDay(button.dataset.date);
});
archiveClips.addEventListener('click', (e) => {
  const button = e.target.closest('[data-clip]');
  if (!button) return;
  const clip = activeArchiveClips[Number(button.dataset.clip)];
  if (!clip) return;
  openClip({
    title: `${ui.alertText(clip)} · ${ui.when(clip.seenAt)}`,
    snapshot: clip.snapshot,
    hasClip: true,
    clipUrl: clip.clipUrl,
    note: 'Saved 10-second alert clip, centered on the alert.',
  });
});

// ---------- Recordings (the SD card panel of the full view) ----------
// "Recordings" in the top bar opens the main feed's camera, or the first one
// that can reach its SD card, with the Recordings panel open.
async function openRecordings() {
  const usable = cameras.filter((c) => c.enabled && c.apiPort);
  const camera = usable.find((c) => c.id === selectedCameraId) || usable[0];
  if (!camera) {
    await showNotice(cameras.length
      ? 'Recordings come from a Reolink camera\'s SD card. To turn them on, edit the camera (✎), open Advanced options and fill in the recordings access port.'
      : 'Add a camera first. Recordings come from the camera\'s own SD card.');
    return;
  }
  if (focus.camera?.id !== camera.id) openFocus(camera);
  setCardOpen(true);
}
document.getElementById('recordings-link').addEventListener('click', (e) => {
  e.preventDefault();
  openRecordings();
});
document.getElementById('card-saved').addEventListener('click', () => openArchives());

document.addEventListener('face-separated', () => pollAlerts());
async function pollAlerts() {
  try {
    const [alerts, status] = await Promise.all([
      api('/api/alerts?limit=60'),
      api('/api/detection/status'),
    ]);
    latestAlerts = alerts;
    unreadAlerts = status.unreadAlerts || 0;
    if (!alertsPanel.classList.contains('hidden')) renderAlertList();
    toastCooldownMs = Number(status.alertCooldownMs) || 300_000;
    nav.setCounts(status);
    // The list is sorted by last activity, so the newest alert can be anywhere.
    const newest = Math.max(0, ...alerts.map((a) => a.id));
    if (lastAlertId === null) lastAlertId = newest;
    else {
      const now = Date.now();
      for (const alert of alerts.filter((a) => a.id > lastAlertId).reverse()) {
        // A person always pops up, even right after some car did.
        if (alert.kind !== 'person' && now - lastToastAt < toastCooldownMs) continue;
        showToast(alert);
        lastToastAt = now;
      }
      lastAlertId = newest;
    }
  } catch { /* api() handles authentication failures */ }
}

// ---------- admin account switching ----------
// Returns false while an admin is at the account picker, so no customer data
// is fetched or shown until they choose who to view.
function applyAccountState(me) {
  accountState = me;
  // "Other" (generic RTSP/clip/test cameras) is an admin-only camera type.
  const otherOption = document.querySelector('#cam-type option[value="generic"]');
  if (otherOption) {
    otherOption.hidden = !me.isAdmin;
    otherOption.style.display = me.isAdmin ? '' : 'none';
  }
  // A printer's camera is at a private address: on a public server only the
  // admin may add one.
  const printerOption = document.querySelector('#cam-type option[value="bambu"]');
  if (printerOption) {
    printerOption.hidden = !me.canAddPrinter;
    printerOption.style.display = me.canAddPrinter ? '' : 'none';
  }
  if (!me.isAdmin) {
    document.body.classList.remove('admin-picking');
    adminPicker.classList.add('hidden');
    return true;
  }
  accountBar.show(me, { prompt: me.viewingAsSelf });
  accountBar.fill(adminPickerSelect, me.accounts, '', true);
  document.body.classList.toggle('admin-picking', me.viewingAsSelf);
  adminPicker.classList.toggle('hidden', !me.viewingAsSelf);
  return !me.viewingAsSelf;
}

document.getElementById('admin-picker-open').addEventListener('click', () => {
  if (!adminPickerSelect.value) {
    adminPickerSelect.focus();
    return;
  }
  accountBar.view(adminPickerSelect.value).catch((err) => showNotice(err.message));
});

const dashboardActive = () => !document.body.classList.contains('admin-picking');

async function boot() {
  let me;
  try {
    me = await nav.me();
  } catch {
    return;
  }
  if (!applyAccountState(me)) return;
  selectedCameraId = localStorage.getItem(feedKey()) || '';
  try {
    await loadPlacements();
    startOnboarding();
  } catch { /* openDialog retries when needed */ }
  await refresh();
  await pollAlerts();
  handleHash();
  window.addEventListener('hashchange', handleHash);
}

// The top bar's Alerts and Recordings on other pages link here.
function handleHash() {
  const hash = location.hash;
  if (!['#alerts', '#recordings', '#archives', '#saved-clips'].includes(hash)) return;
  history.replaceState(null, '', location.pathname + location.search);
  if (hash === '#alerts') setAlertsOpen(true);
  else if (hash === '#recordings') openRecordings();
  else openArchives();
}

setInterval(() => { if (dashboardActive()) pollAlerts(); }, 5000);
setInterval(() => { if (dashboardActive()) refresh(); }, 3000);
boot();
