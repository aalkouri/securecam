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
const when = (iso) => (iso ? new Date(iso).toLocaleString() : '—');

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
// Plays `src` in `video`; returns a function that tears the player down.
function play(video, src) {
  let hls = null;
  let retry = null;
  let destroyed = false;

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
          retry = setTimeout(start, 3000);
        }
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = src; // Safari / iOS play HLS natively
    }
  };
  start();

  return () => {
    destroyed = true;
    clearTimeout(retry);
    hls?.destroy();
    video.removeAttribute('src');
    video.load();
  };
}

// ---------- tiles ----------
function renderStatus(tile) {
  const { camera } = tile;
  const badge = tile.el.querySelector('.badge');
  const overlay = tile.el.querySelector('.overlay');
  const state = camera.enabled ? camera.status.state : 'disabled';
  badge.className = `badge ${state}`;
  badge.textContent = { live: 'Live', starting: 'Connecting', error: 'Offline', disabled: 'Disabled', stopped: 'Stopped' }[state] || state;

  const wasLive = tile.el.dataset.state === 'live';
  tile.el.dataset.state = state;

  if (state === 'live') {
    overlay.classList.add('hidden');
    if (!wasLive) {
      tile.player?.();
      tile.player = play(tile.el.querySelector('video'), gridSrc(camera.id));
    }
  } else {
    tile.player?.();
    tile.player = null;
    overlay.classList.remove('hidden');
    overlay.textContent = state === 'error'
      ? `Can't reach camera — retrying.\n${camera.status.lastError || ''}`
      : state === 'disabled' ? 'Camera disabled' : 'Connecting…';
  }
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
  tile.player?.();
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
  const date = new Date(at); // a card time has no zone and is shown as it is
  const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const today = date.toDateString() === new Date().toDateString();
  const label = today ? time : `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
  return source === 'card' ? `SD card clip · ${label}` : label;
}

async function loadStill(id, side) {
  if (side.loading || document.hidden || Date.now() - side.loadedAt < STILL_REFRESH_MS) return;
  side.loading = true;
  try {
    const still = await api(`/api/cameras/${id}/still`);
    const img = side.el.querySelector('img');
    img.classList.toggle('hidden', !still.url);
    if (still.url && img.getAttribute('src') !== still.url) img.src = still.url;
    side.el.querySelector('.side-time').textContent = still.url ? stillTime(still) : '';
    side.el.querySelector('.side-empty').classList.toggle('hidden', Boolean(still.url));
    // Without a picture yet, look again at the next refresh.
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
  el.innerHTML = `<span class="side-picture"><span class="side-empty">No picture yet</span><img class="hidden" alt=""></span>
    <span class="side-label"><span class="badge"></span><span class="side-name"></span></span>
    <span class="side-time"></span>`;
  el.addEventListener('click', () => {
    selectCamera(camera.id);
    // This box is gone now, so keep the keyboard's place on the main feed.
    tiles.get(camera.id)?.el.querySelector('[data-action="open"]')?.focus({ preventScroll: true });
  });
  return { el, loadedAt: 0, loading: false, key: '' };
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
    side.el.querySelector('.side-name').textContent = camera.name;
    side.el.querySelector('.badge').className = `badge ${camera.enabled ? camera.status.state : 'disabled'}`;
    side.el.title = `Show ${camera.name} in the main feed`;
    side.el.setAttribute('aria-label', side.el.title);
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
  return JSON.stringify([c.type, c.url, c.subUrl, c.host, c.port, c.username]);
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
  focus.player?.();
  focus.hasAudio = audio;
  focus.video.muted = !(audio && focus.wantSound);
  focus.player = play(focus.video, src);
  focus.quality.textContent = label;
  renderSound();
  // Browsers may refuse to start playback with sound; fall back to muted.
  focus.video.play()?.catch((err) => {
    if (err.name !== 'NotAllowedError' || focus.video.muted) return;
    focus.video.muted = true;
    renderSound();
    focus.video.play()?.catch(() => {});
  });
}

async function loadFocusStream() {
  const { camera } = focus;
  const token = ++focus.token;
  // Start with the low-res stream right away so there's never a blank screen.
  focusPlay(gridSrc(camera.id), 'SD');
  setNote('');
  focus.hdBtn.classList.toggle('hidden', !camera.hasHd);
  focus.hdBtn.textContent = focus.wantHd ? 'Switch to SD' : 'Switch to HD';
  if (!camera.hasHd || !focus.wantHd) return;

  focus.quality.textContent = 'SD · loading HD…';
  try {
    const { src, variant, audio } = await api(`/api/cameras/${camera.id}/hd`, {
      method: 'POST',
      body: JSON.stringify({ hevc: PLAYS_HEVC }),
    });
    if (token !== focus.token) return;
    focusPlay(src, variant === 'hd-avc' ? 'HD (converted)' : 'HD', audio);
  } catch (err) {
    if (token !== focus.token) return;
    focus.quality.textContent = 'SD';
    setNote(`HD unavailable: ${err.message}`);
  }
}

function openFocus(camera) {
  if (!camera.enabled) return;
  focus.camera = camera;
  focus.name.textContent = camera.name;
  focus.el.classList.remove('hidden');
  document.body.classList.add('no-scroll');
  cardCameraChanged(camera);
  loadFocusStream();
}

function closeFocus() {
  focus.token += 1;
  focus.player?.();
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
  focus.wantHd = !focus.wantHd;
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
  if (focus.camera && !document.fullscreenElement && !dialog.open) closeFocus();
});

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
}
field('cam-type').addEventListener('change', showTypeFields);

const advancedToggle = document.getElementById('cam-advanced-toggle');
if (advancedToggle) {
  advancedToggle.addEventListener('click', () => {
    const adv = document.getElementById('cam-advanced');
    const open = adv.classList.toggle('hidden') === false;
    advancedToggle.textContent = open ? 'Advanced options ▾' : 'Advanced options ▸';
  });
}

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
  showTypeFields();
  const adv = document.getElementById('cam-advanced');
  const toggle = document.getElementById('cam-advanced-toggle');
  if (adv && toggle) {
    const showAdv = Boolean(camera && (camera.apiPort || camera.port && camera.port !== 554 || camera.username && camera.username !== 'admin'));
    adv.classList.toggle('hidden', !showAdv);
    toggle.textContent = showAdv ? 'Advanced options ▾' : 'Advanced options ▸';
  }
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
  return {
    id: editingId || undefined,
    name,
    type: field('cam-type').value,
    outside,
    buildingId: fixed ? dialogPlacement.buildingId : (creatingBuilding ? '' : buildingId),
    roomId: fixed ? dialogPlacement.roomId : (outside || creatingRoom ? '' : roomId),
    newBuilding: !fixed && creatingBuilding ? field('cam-new-building').value.trim() : '',
    newRoom: !fixed && creatingRoom ? field('cam-new-room').value.trim() : '',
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
    const { grid: g, hd } = await api('/api/cameras/test', { method: 'POST', body: JSON.stringify(payload) });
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
  }
});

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
  if (!editingId || !confirm('Delete this camera?')) return;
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
const alertsWrap = document.getElementById('alerts-wrap');
const alertsBtn = document.getElementById('alerts-btn');
const alertsDropdown = document.getElementById('alerts-dropdown');
const alertsList = document.getElementById('alerts-list');
const alertCount = document.getElementById('alert-count');
const ackAllAlerts = document.getElementById('ack-all-alerts');
const clipModal = document.getElementById('clip-modal');
const clipVideo = document.getElementById('clip-video');
const clipStill = document.getElementById('clip-still');
const clipTitle = document.getElementById('clip-title');
const clipNote = document.getElementById('clip-note');
const clipClose = document.getElementById('clip-close');
let lastAlertId = null;
let latestAlerts = [];
let activeClipAlert = null;
// Pop-ups are global, not one per alert. The dropdown and badge still update
// immediately; only the on-screen toast is spaced out.
let lastToastAt = 0;
let toastCooldownMs = 300_000;
// Alert clips are ten seconds long, centered on the moment the alert fired.
const CLIP_CENTER_SECONDS = 5;

const snapshotUrl = (name) => `/api/snapshots/${encodeURIComponent(name)}`;

function renderAlertList() {
  alertsList.innerHTML = latestAlerts.length
    ? latestAlerts.map((a) => {
      const repeats = Number(a.repeats) > 1 ? ` · ${a.repeats} sightings` : '';
      const last = a.lastSeen && a.lastSeen !== a.createdAt ? ` · last ${when(a.lastSeen)}` : '';
      return `
        <button type="button" class="alert-item ${a.ack ? 'acked' : ''}" data-alert="${a.id}">
          ${a.snapshot ? `<img src="${snapshotUrl(a.snapshot)}" alt="" class="alert-thumb">` : ''}
          <span class="alert-text">
            <strong data-alert-color="${esc(a.zoneColor || '')}">${esc(a.message)}</strong>
            <span class="hint">${esc(a.cameraName)} · ${esc(when(a.createdAt))}${esc(repeats)}${esc(last)}</span>
          </span>
          <span class="alert-play">${a.hasClip ? '▶ clip' : 'view'}</span>
        </button>`;
    }).join('')
    : '<p class="hint">No alerts yet.</p>';
  for (const el of alertsList.querySelectorAll('strong[data-alert-color]')) {
    const color = el.getAttribute('data-alert-color');
    if (color) el.style.color = color;
  }
}


function setAlertsOpen(open) {
  alertsDropdown.classList.toggle('hidden', !open);
  alertsBtn.setAttribute('aria-expanded', String(open));
  if (open) {
    renderAlertList();
    // Keep the dropdown inside the viewport: align its right edge with the
    // button's right edge, but shift it left/right if that would overflow.
    if (window.innerWidth <= 700) return;
    requestAnimationFrame(() => {
      const btnRect = alertsBtn.getBoundingClientRect();
      const parentRect = alertsWrap.getBoundingClientRect();
      const width = alertsDropdown.offsetWidth;
      let left = btnRect.right - parentRect.left - width;
      if (left < 8) left = 8;
      const maxLeft = window.innerWidth - parentRect.left - width - 8;
      if (left > maxLeft) left = Math.max(8, maxLeft);
      alertsDropdown.style.left = `${left}px`;
      alertsDropdown.style.right = 'auto';
    });
  } else {
    alertsDropdown.style.left = '';
    alertsDropdown.style.right = '';
  }
}

function showToast(alert) {
  const item = document.createElement('div');
  item.className = 'toast';
  const text = document.createElement('span');
  text.textContent = alert.message;
  const close = document.createElement('button');
  close.className = 'icon';
  close.textContent = '✕';
  close.title = 'Dismiss';
  close.addEventListener('click', async () => {
    item.remove();
    try {
      await api('/api/alerts/ack', { method: 'POST', body: JSON.stringify({ ids: [alert.id] }) });
      pollAlerts();
    } catch { /* the next poll will retry */ }
  });
  item.append(text, close);
  alertsBox.appendChild(item);
  setTimeout(() => item.remove(), 12_000);
}

function openClip(alert) {
  activeClipAlert = alert;
  clipTitle.textContent = alert.message;
  const hasStill = Boolean(alert.snapshot);
  const playable = Boolean(alert.clipUrl || alert.hasClip);
  clipVideo.classList.toggle('hidden', !playable);
  clipStill.classList.toggle('hidden', playable || !hasStill);
  clipStill.src = hasStill ? snapshotUrl(alert.snapshot) : '';
  clipNote.textContent = alert.note
    || (playable ? '10-second clip: five seconds before and after the alert.'
      : hasStill ? 'No clip was saved for this alert.' : 'No media was saved for this alert.');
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
  cardClipClosed();
  activeClipAlert = null;
}

alertsBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  setAlertsOpen(alertsDropdown.classList.contains('hidden'));
});
document.addEventListener('click', (e) => {
  if (!alertsWrap.contains(e.target)) setAlertsOpen(false);
});
ackAllAlerts.addEventListener('click', async (e) => {
  e.stopPropagation();
  await api('/api/alerts/ack', { method: 'POST', body: JSON.stringify({ all: true }) });
  pollAlerts();
});
alertsList.addEventListener('click', async (e) => {
  const button = e.target.closest('[data-alert]');
  if (!button) return;
  e.stopPropagation();
  const alert = latestAlerts.find((a) => a.id === Number(button.dataset.alert));
  setAlertsOpen(false);
  if (!alert) return;
  try {
    await api('/api/alerts/ack', { method: 'POST', body: JSON.stringify({ ids: [alert.id] }) });
  } catch { /* still let the user view the media */ }
  pollAlerts();
  openClip(alert);
});
clipClose.addEventListener('click', closeClip);
clipModal.addEventListener('click', (e) => { if (e.target === clipModal) closeClip(); });
clipVideo.addEventListener('error', () => {
  if (!activeClipAlert) return;
  clipVideo.classList.add('hidden');
  const hasStill = Boolean(activeClipAlert.snapshot);
  clipStill.classList.toggle('hidden', !hasStill);
  if (hasStill) clipStill.src = snapshotUrl(activeClipAlert.snapshot);
  clipNote.textContent = 'This clip is not available. The alert snapshot is shown instead.';
});

// ---------- archived alert clips ----------
const archiveModal = document.getElementById('archive-modal');
const archiveDays = document.getElementById('archive-days');
const archiveClips = document.getElementById('archive-clips');
const archiveClose = document.getElementById('archive-close');
let activeArchiveDate = null;
let activeArchiveClips = [];

function closeArchives() {
  archiveModal.classList.add('hidden');
}

async function openArchives() {
  archiveModal.classList.remove('hidden');
  activeArchiveDate = null;
  activeArchiveClips = [];
  archiveDays.innerHTML = '<p class="hint">Loading…</p>';
  archiveClips.innerHTML = '<p class="hint">Choose a day to browse its alert clips.</p>';
  try {
    const archives = await api('/api/alert-archives');
    archiveDays.innerHTML = archives.length
      ? archives.map((a) => `
          <button type="button" class="archive-day" data-date="${esc(a.date)}">
            <strong>${esc(a.date)}</strong>
            <span class="hint">${a.clipCount} clip${a.clipCount === 1 ? '' : 's'} · ${(a.byteSize / 1048576).toFixed(1)} MB</span>
          </button>`).join('')
      : '<p class="hint">No archived days yet.</p>';
  } catch (err) {
    archiveDays.innerHTML = `<p class="hint">${esc(err.message)}</p>`;
  }
}

async function selectArchiveDay(date) {
  activeArchiveDate = date;
  for (const button of archiveDays.querySelectorAll('[data-date]')) {
    button.classList.toggle('active', button.dataset.date === date);
  }
  archiveClips.innerHTML = '<p class="hint">Unpacking this day…</p>';
  try {
    const data = await api(`/api/alert-archives/${encodeURIComponent(date)}/extract`, { method: 'POST' });
    activeArchiveClips = data.clips;
    archiveClips.innerHTML = data.clips.length
      ? data.clips.map((clip, index) => `
          <button type="button" class="alert-item" data-clip="${index}">
            ${clip.snapshot ? `<img src="${snapshotUrl(clip.snapshot)}" alt="" class="alert-thumb">` : ''}
            <span class="alert-text">
              <strong>${esc(clip.message || `${clip.objectName || 'Alert'} showed up`)}</strong>
              <span class="hint">${esc(clip.cameraName || 'Camera')} · ${esc(when(clip.seenAt))}</span>
            </span>
            <span class="alert-play">▶ clip</span>
          </button>`).join('')
      : '<p class="hint">No alert clips were archived for this day.</p>';
  } catch (err) {
    activeArchiveClips = [];
    archiveClips.innerHTML = `<p class="hint">${esc(err.message)}</p>`;
  }
}

archiveClose.addEventListener('click', closeArchives);
archiveModal.addEventListener('click', (e) => { if (e.target === archiveModal) closeArchives(); });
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
    message: clip.message || `${clip.objectName || 'Alert'} showed up in camera ${clip.cameraName || 'camera'}`,
    snapshot: clip.snapshot,
    hasClip: true,
    clipUrl: clip.clipUrl,
    note: `Archived 10-second alert clip from ${activeArchiveDate}, centered on the alert.`,
  });
});

async function pollAlerts() {
  try {
    const [alerts, status] = await Promise.all([
      api('/api/alerts?limit=40'),
      api('/api/detection/status'),
    ]);
    latestAlerts = alerts;
    renderAlertList();
    toastCooldownMs = Number(status.alertCooldownMs) || 300_000;
    const unread = status.unreadAlerts || 0;
    alertCount.textContent = unread;
    alertCount.classList.toggle('hidden', !unread);
    const badge = document.getElementById('detection-count');
    badge.textContent = status.objects || 0;
    badge.classList.toggle('hidden', !status.objects);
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

// The account menu (the email address in the top bar): the alert archives
// and signing out.
function setupUserMenu(name) {
  const select = document.getElementById('user-menu');
  if (!select) return;
  select.innerHTML = `<option value="" selected>${esc(name || '')}</option>`
    + '<option value="archives">Archives</option><option value="signout">Sign out</option>';
  select.value = '';
  select.addEventListener('change', async () => {
    const choice = select.value;
    select.value = '';
    if (choice === 'archives') {
      openArchives();
    } else if (choice === 'signout') {
      try { await api('/api/logout', { method: 'POST' }); } catch { /* ignore */ }
      location.replace('/login.html');
    }
  });
}

async function boot() {
  let me;
  try {
    me = await api('/api/me');
  } catch {
    return;
  }
  setupUserMenu(me.user);
  if (!applyAccountState(me)) return;
  selectedCameraId = localStorage.getItem(feedKey()) || '';
  try {
    await loadPlacements();
    startOnboarding();
  } catch { /* openDialog retries when needed */ }
  refresh();
  pollAlerts();
  // "Archives" in the account menu of another page links here.
  if (location.hash === '#archives') {
    history.replaceState(null, '', location.pathname + location.search);
    openArchives();
  }
}

setInterval(() => { if (dashboardActive()) pollAlerts(); }, 5000);
setInterval(() => { if (dashboardActive()) refresh(); }, 3000);
boot();
