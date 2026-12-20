// The "Card" panel in the full view: recordings on the camera's SD card, zoom,
// snapshot, storage and recording schedule. Loaded after app.js and uses its
// helpers (api, esc, focus, the clip player).
const cardEl = (id) => document.getElementById(`card-${id}`);
const card = {
  camera: null,
  token: 0, // bumps whenever the panel moves on, so late replies are ignored
  date: null,
  clips: [],
  disk: null,
};

function localDay(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function shiftDay(day, by) {
  const [y, m, d] = day.split('-').map(Number);
  return localDay(new Date(y, m - 1, d + by));
}

// Times arrive as the camera's own clock, "2026-12-19T08:15:00", no time zone.
const clockOf = (stamp) => String(stamp || '').slice(11);
function secondsOf(stamp) {
  const [h, m, s] = clockOf(stamp).split(':').map(Number);
  return h * 3600 + m * 60 + s;
}
// A clip may start the evening before or end after midnight; keep it in the day.
function clipSpan(clip) {
  const start = clip.start.slice(0, 10) < card.date ? 0 : secondsOf(clip.start);
  const end = clip.end.slice(0, 10) > card.date ? 86400 : secondsOf(clip.end);
  return { start, end: Math.max(end, start) };
}

function setCardNote(text) {
  cardEl('note').textContent = text || '';
}

function setCardOpen(open) {
  cardEl('panel').classList.toggle('hidden', !open);
  focus.el.classList.toggle('with-card', open);
  cardEl('btn').setAttribute('aria-expanded', String(open));
  card.token += 1;
  if (open) loadCard();
}

// Called by app.js when the full view opens and closes.
function cardCameraChanged(camera) {
  card.camera = camera;
  cardEl('btn').classList.toggle('hidden', !camera?.apiPort);
  setCardOpen(false);
}

async function cardApi(path, options) {
  return api(`/api/cameras/${card.camera.id}/card${path}`, options);
}

function renderRecording(rec) {
  cardEl('recording').classList.toggle('hidden', !rec);
  if (!rec) return;
  cardEl('rec-on').checked = rec.enabled;
  cardEl('rec-from').value = rec.from ?? '';
  cardEl('rec-to').value = rec.to ?? '';
  cardEl('rec-note').textContent = [
    rec.from === null ? 'The camera uses different hours on different days. Saving hours here replaces them.' : '',
    rec.continuous ? 'Round-the-clock recording is on. It wears out ordinary cards; turn it off in the Reolink app.' : '',
  ].filter(Boolean).join(' ');
}

async function loadCard() {
  const token = ++card.token;
  setCardNote('Connecting to the camera…');
  for (const id of ['zoom-box', 'recording', 'storage-box']) cardEl(id).classList.add('hidden');
  cardEl('list').textContent = '';
  cardEl('timeline').textContent = '';
  try {
    const info = await cardApi('');
    if (token !== card.token) return;
    const seen = info.motion?.seen?.length ? info.motion.seen.join(', ') : (info.motion?.motion ? 'motion' : '');
    setCardNote(seen ? `Right now: ${seen}` : '');
    if (info.zoom) {
      const slider = cardEl('zoom');
      slider.min = info.zoom.min;
      slider.max = info.zoom.max;
      slider.value = info.zoom.pos;
      cardEl('zoom-box').classList.remove('hidden');
    }
    renderRecording(info.recording);
    card.disk = info.storage[0] || null;
    const gb = (mb) => `${(mb / 1024).toFixed(1)} GB`;
    cardEl('storage').textContent = !card.disk ? 'No SD card found in the camera.'
      : !card.disk.ready ? 'The SD card is not ready. It may need formatting.'
        : `${gb(card.disk.freeMb)} free of ${gb(card.disk.totalMb)}. The camera replaces the oldest clips when it is full.`;
    cardEl('format').classList.toggle('hidden', !card.disk);
    cardEl('storage-box').classList.remove('hidden');
    await loadCardDay(localDay());
  } catch (err) {
    if (token === card.token) setCardNote(err.message);
  }
}

async function loadCardDay(day) {
  const token = ++card.token;
  card.date = day;
  card.clips = [];
  cardEl('date').value = day;
  cardEl('date').max = localDay();
  cardEl('next').disabled = day >= localDay();
  cardEl('timeline').textContent = '';
  cardEl('list').innerHTML = '<p class="hint">Reading the card…</p>';
  try {
    const clips = await cardApi(`/clips?date=${day}`);
    if (token !== card.token) return;
    card.clips = clips.filter((clip) => clip.start && clip.end);
    renderCardClips();
  } catch (err) {
    if (token === card.token) cardEl('list').innerHTML = `<p class="hint">${esc(err.message)}</p>`;
  }
}

function renderCardClips() {
  cardEl('list').innerHTML = card.clips.length
    ? card.clips.map((clip, i) => {
      const { start, end } = clipSpan(clip);
      return `<div class="card-clip">
        <button type="button" data-play="${i}">▶ ${esc(clockOf(clip.start))}</button>
        <span class="hint">${end - start}s · ${(clip.bytes / 1048576).toFixed(1)} MB</span>
        <button type="button" class="icon" data-save="${i}" title="Download original" aria-label="Download the ${esc(clockOf(clip.start))} clip">⤓</button>
      </div>`;
    }).join('')
    : '<p class="hint">No recordings on the card for this day.</p>';
  for (const [i, clip] of card.clips.entries()) {
    const { start, end } = clipSpan(clip);
    const mark = document.createElement('button');
    mark.type = 'button';
    mark.dataset.play = i;
    mark.title = clockOf(clip.start);
    mark.tabIndex = -1; // the list below offers the same clips to the keyboard
    mark.style.left = `${(start / 86400) * 100}%`;
    mark.style.width = `${((end - start) / 86400) * 100}%`;
    cardEl('timeline').appendChild(mark);
  }
}

// The clip is first copied from the camera. The small copy takes seconds; the
// full recording takes about as long as the clip lasts, so that is on request.
const prepareClip = (camera, clip, how) => api(`/api/cameras/${camera.id}/card/prepare`, {
  method: 'POST',
  body: JSON.stringify({ name: clip.name, start: clip.start, end: clip.end, hevc: PLAYS_HEVC, ...how }),
});

const CARD_CLIP_NOTE = 'Recording from the camera\'s SD card.';
const clipFull = document.getElementById('clip-full');
let cardClip = null; // the card recording in the player: { camera, clip }

// Called by app.js when the player closes.
function cardClipClosed() {
  cardClip = null;
  clipFull.classList.add('hidden');
}

async function fetchCardClip(clip, original) {
  const { camera } = card;
  const token = card.token;
  setCardNote(original
    ? `Copying ${clockOf(clip.start)} in full quality. This takes about as long as the clip lasts.`
    : `Opening ${clockOf(clip.start)}…`);
  try {
    const { url, variant } = await prepareClip(camera, clip, original ? { original } : { small: true });
    if (token !== card.token) return;
    setCardNote('');
    const label = `${camera.name} ${clip.start.replace('T', ' ')}`;
    if (original) {
      const link = document.createElement('a');
      link.href = `${url}?download=1&as=${encodeURIComponent(label.replace(/[^\w]+/g, '-'))}`;
      link.download = '';
      link.click();
      return;
    }
    if (document.fullscreenElement) await document.exitFullscreen();
    cardClip = { camera, clip };
    clipTitle.textContent = label;
    clipStill.classList.add('hidden');
    clipVideo.classList.remove('hidden');
    clipFull.classList.toggle('hidden', variant !== 'small');
    clipFull.disabled = false;
    clipNote.textContent = variant === 'small' ? `${CARD_CLIP_NOTE} Low resolution.` : CARD_CLIP_NOTE;
    clipModal.classList.remove('hidden');
    clipVideo.src = url;
    clipVideo.play()?.catch(() => {});
  } catch (err) {
    if (token === card.token) setCardNote(err.message);
  }
}

// Keeps playing the small copy until the full one is ready, then carries on
// from the same moment.
clipFull.addEventListener('click', async () => {
  const opened = cardClip;
  if (!opened) return;
  clipFull.disabled = true;
  clipNote.textContent = 'Loading full quality. This takes about as long as the clip lasts; you can keep watching.';
  try {
    const { url } = await prepareClip(opened.camera, opened.clip, {});
    if (cardClip !== opened) return;
    const { currentTime, paused, ended } = clipVideo;
    clipVideo.addEventListener('loadedmetadata', () => {
      if (cardClip === opened && !ended) clipVideo.currentTime = currentTime;
    }, { once: true });
    clipVideo.src = url;
    if (!paused) clipVideo.play()?.catch(() => {});
    clipFull.classList.add('hidden');
    clipNote.textContent = `${CARD_CLIP_NOTE} Full quality.`;
  } catch (err) {
    if (cardClip !== opened) return;
    clipFull.disabled = false;
    clipNote.textContent = err.message;
  }
});

function onCardClipClick(e) {
  const button = e.target.closest('[data-play], [data-save]');
  if (!button) return;
  const original = button.dataset.save !== undefined;
  const clip = card.clips[Number(original ? button.dataset.save : button.dataset.play)];
  if (clip) fetchCardClip(clip, original);
}

// Run one camera command with the control locked until the camera answers.
async function cardCommand(button, work) {
  const token = card.token;
  button.disabled = true;
  setCardNote('');
  try {
    await work(() => token === card.token);
  } catch (err) {
    if (token === card.token) setCardNote(err.message);
  } finally {
    button.disabled = false;
  }
}

cardEl('btn').addEventListener('click', () => setCardOpen(cardEl('panel').classList.contains('hidden')));
cardEl('list').addEventListener('click', onCardClipClick);
cardEl('timeline').addEventListener('click', onCardClipClick);
cardEl('prev').addEventListener('click', () => card.date && loadCardDay(shiftDay(card.date, -1)));
cardEl('next').addEventListener('click', () => card.date && loadCardDay(shiftDay(card.date, 1)));
cardEl('date').addEventListener('change', (e) => { if (e.target.value) loadCardDay(e.target.value); });

cardEl('zoom').addEventListener('change', (e) => cardCommand(e.target, () => cardApi('/zoom', {
  method: 'PUT', body: JSON.stringify({ pos: Number(e.target.value) }),
})));

cardEl('snap').addEventListener('click', (e) => cardCommand(e.currentTarget, async (current) => {
  const { camera } = card;
  const res = await fetch(`/api/cameras/${camera.id}/card/snapshot`);
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'No picture');
  const blob = await res.blob();
  if (!current()) return;
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `${camera.name.replace(/[^\w]+/g, '-')}-${localDay()}-${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}.jpg`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}));

cardEl('rec-save').addEventListener('click', (e) => cardCommand(e.currentTarget, async (current) => {
  const from = cardEl('rec-from').value;
  const to = cardEl('rec-to').value;
  const body = { enabled: cardEl('rec-on').checked };
  if (from !== '' || to !== '') Object.assign(body, { from: Number(from), to: Number(to) });
  const rec = await cardApi('/recording', { method: 'PUT', body: JSON.stringify(body) });
  if (!current()) return;
  renderRecording(rec);
  setCardNote('Recording schedule saved.');
}));

cardEl('format').addEventListener('click', (e) => {
  if (!card.disk) return;
  const typed = window.prompt(`This permanently erases every recording on the SD card in "${card.camera.name}". Type FORMAT to continue.`);
  if (typed !== 'FORMAT') return;
  cardCommand(e.currentTarget, async (current) => {
    await cardApi('/format', { method: 'POST', body: JSON.stringify({ confirm: typed, disk: card.disk.id }) });
    if (current()) await loadCard();
  });
});
