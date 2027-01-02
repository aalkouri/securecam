// The Recordings panel in the full view: recordings on the camera's SD card,
// grouped by hour with pictures of who was seen, plus zoom, snapshot and the
// recording schedule. Erasing the card is not here but in Settings → Storage,
// so nothing destructive sits beside playback. Loaded after app.js and uses
// its helpers (api, esc, focus, the clip player).
const cardEl = (id) => document.getElementById(`card-${id}`);
const card = {
  camera: null,
  token: 0, // bumps whenever the panel moves on, so late replies are ignored
  date: null,
  offset: null,
  clips: [],
  seen: [], // people and vehicles detected by this camera that day
};

function localDay(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function shiftDay(day, by) {
  const [y, m, d] = day.split('-').map(Number);
  return localDay(new Date(y, m - 1, d + by));
}

// The SD card indexes local wall-clock seconds. Older cameras that don't
// report their clock keep the original browser-local convention.
function cameraStamp(at = new Date()) {
  const minutes = card.offset ?? -at.getTimezoneOffset();
  return new Date(at.getTime() + minutes * 60_000).toISOString().slice(0, 19);
}

function cardMidnight(day) {
  const local = day + 'T00:00:00';
  return card.offset === null ? new Date(local).toISOString()
    : new Date(Date.parse(local + 'Z') - card.offset * 60_000).toISOString();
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

function setCardOpen(open, alertAt = null) {
  cardEl('panel').classList.toggle('hidden', !open);
  focus.el.classList.toggle('with-card', open);
  cardEl('btn').setAttribute('aria-expanded', String(open));
  card.token += 1;
  if (open) loadCard(alertAt);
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

async function loadCard(alertAt) {
  const token = ++card.token;
  card.offset = null;
  card.date = localDay(alertAt || new Date());
  cardEl('panel').scrollTop = 0;
  cardEl('date').value = card.date;
  cardEl('date').max = localDay();
  cardEl('next').disabled = true;
  setCardNote('Reading the SD card…');
  for (const id of ['zoom-box', 'recording']) cardEl(id).classList.add('hidden');
  cardEl('list').textContent = '';
  cardEl('timeline').textContent = '';
  try {
    const info = await cardApi('?clock=1');
    if (token !== card.token) return;
    card.offset = info.clockOffsetMinutes ?? null;
    setCardNote('');
    if (info.zoom) {
      const slider = cardEl('zoom');
      slider.min = info.zoom.min;
      slider.max = info.zoom.max;
      slider.value = info.zoom.pos;
      cardEl('zoom-box').classList.remove('hidden');
    }
    renderRecording(info.recording);
    if (!info.storage?.[0]) {
      setCardNote('No SD card found in this camera.');
      return;
    }
    await loadCardDay(cameraStamp(alertAt || new Date()).slice(0, 10), alertAt);
  } catch (err) {
    if (token === card.token) setCardNote(err.message);
  }
}

async function loadCardDay(day, alertAt = null) {
  const token = ++card.token;
  card.date = day;
  card.clips = [];
  card.seen = [];
  cardEl('date').value = day;
  cardEl('date').max = cameraStamp().slice(0, 10);
  cardEl('next').disabled = day >= cardEl('date').max;
  setCardNote('');
  cardEl('timeline').textContent = '';
  cardEl('list').innerHTML = '<p class="hint">Reading the card…</p>';
  const since = cardMidnight(day);
  const until = cardMidnight(shiftDay(day, 1));
  try {
    const [clips, seen] = await Promise.all([
      cardApi(`/clips?date=${day}`),
      api(`/api/sightings?cameraId=${encodeURIComponent(card.camera.id)}&since=${encodeURIComponent(since)}&until=${encodeURIComponent(until)}&limit=200`)
        .catch(() => []),
    ]);
    if (token !== card.token) return;
    card.clips = clips.filter((clip) => clip.start && clip.end);
    card.seen = seen;
    renderCardClips();
    if (alertAt) playAlertRecording(alertAt, token);
  } catch (err) {
    if (token === card.token) cardEl('list').innerHTML = `<p class="hint">${esc(err.message)}</p>`;
  }
}

function playAlertRecording(at, token) {
  // Never substitute a nearby recording for an alert. At a shared boundary
  // choose the newer recording, which starts at the alert.
  const stamp = cameraStamp(at);
  const index = card.clips.findIndex((clip) => clip.start <= stamp && stamp <= clip.end);
  if (index < 0) {
    const age = Date.now() - at.getTime();
    if (age >= 0 && age < 180_000) {
      setCardNote('The camera may still be saving this recording. Checking again in 15 seconds…');
      setTimeout(() => {
        if (token === card.token) loadCardDay(card.date, at);
      }, 15_000);
    } else {
      setCardNote(`No memory card recording covers this alert at ${ui.time(ui.cameraTime(stamp))}.`);
    }
    return;
  }
  fetchCardClip(card.clips[index], false, stamp);
}

// "2 min", "under a minute": no seconds in the list.
function clipLength(clip) {
  const { start, end } = clipSpan(clip);
  const minutes = Math.round((end - start) / 60);
  return minutes < 1 ? 'under a minute' : `${minutes} min`;
}

// "8:14 AM", plus "(25 min ago)" for the last few hours of today.
function clipTimeLabel(stamp) {
  const at = ui.cameraTime(stamp);
  const recent = card.date === localDay() && (card.offset ?? -at.getTimezoneOffset()) === -at.getTimezoneOffset()
    && Date.now() - at.getTime() < 6 * 3_600_000;
  return recent ? `${ui.time(at)} (${ui.ago(at)})` : ui.time(at);
}

const hourLabel = (hour) => new Date(2000, 0, 1, hour).toLocaleTimeString([], { hour: 'numeric' });

// The clip recording at `at`, or the closest one within two minutes of it.
function clipAt(at) {
  const t = Date.parse(cameraStamp(at) + 'Z');
  let best = -1;
  let bestGap = 120_000;
  card.clips.forEach((clip, i) => {
    const start = Date.parse(clip.start + 'Z');
    const end = Date.parse(clip.end + 'Z');
    const gap = t < start ? start - t : t > end ? t - end : 0;
    if (gap <= bestGap) { best = i; bestGap = gap; }
  });
  return best;
}

const KIND_NAMES = { person: 'Person', car: 'Car', truck: 'Truck', bus: 'Bus', motorcycle: 'Motorcycle', bicycle: 'Bicycle', cat: 'Cat', dog: 'Dog' };

function renderCardClips() {
  if (!card.clips.length) {
    cardEl('list').innerHTML = '<p class="hint">No recordings on the card for this day.</p>';
  } else {
    // Newest hour first; each hour shows who was seen then.
    const hours = new Map();
    card.clips.forEach((clip, i) => {
      const hour = ui.cameraTime(clip.start).getHours();
      if (!hours.has(hour)) hours.set(hour, []);
      hours.get(hour).push(i);
    });
    cardEl('list').innerHTML = [...hours.keys()].sort((a, b) => b - a).map((hour) => {
      const seen = card.seen.filter((s) => Number(cameraStamp(new Date(s.seenAt)).slice(11, 13)) === hour).slice(0, 6);
      const thumbs = seen.map((s) => {
        const at = new Date(s.seenAt);
        const who = ui.isIdentifier(s.objectName) ? (KIND_NAMES[s.kind] || 'Seen') : s.objectName;
        const label = `${who} · ${ui.time(ui.cameraTime(cameraStamp(at)))}`;
        const index = clipAt(at);
        return `<button type="button" class="card-thumb" ${index >= 0 ? `data-play="${index}"` : 'disabled'}
          title="${esc(label)}${index >= 0 ? '' : ' (no recording at that time)'}">
          <img src="/api/snapshots/${encodeURIComponent(s.snapshot)}" alt=""><span>${esc(label)}</span></button>`;
      }).join('');
      const rows = hours.get(hour).sort((a, b) => card.clips[b].start.localeCompare(card.clips[a].start)).map((i) => {
        const clip = card.clips[i];
        const time = clipTimeLabel(clip.start);
        return `<div class="card-clip">
          <button type="button" data-play="${i}">▶ ${esc(time)}</button>
          <span class="hint">${esc(clipLength(clip))}</span>
          <button type="button" class="icon" data-save="${i}" title="Download the original" aria-label="Download the ${esc(ui.time(ui.cameraTime(clip.start)))} recording">⤓</button>
        </div>`;
      }).join('');
      const count = hours.get(hour).length;
      return `<section class="card-hour">
        <h4>${esc(hourLabel(hour))} <span class="hint">${count} recording${count === 1 ? '' : 's'}</span></h4>
        ${thumbs ? `<div class="card-thumbs">${thumbs}</div>` : ''}
        ${rows}
      </section>`;
    }).join('');
  }
  for (const [i, clip] of card.clips.entries()) {
    const { start, end } = clipSpan(clip);
    const mark = document.createElement('button');
    mark.type = 'button';
    mark.dataset.play = i;
    mark.title = ui.time(ui.cameraTime(clip.start));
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
  if (cardClip) clipVideo.muted = cardClip.wasMuted;
  cardClip = null;
  clipFull.classList.add('hidden');
}

async function fetchCardClip(clip, original, alertTime) {
  const { camera } = card;
  const token = ++card.token;
  const at = ui.time(ui.cameraTime(clip.start));
  setCardNote(original
    ? `Copying the ${at} recording in full quality. This takes about as long as the clip lasts.`
    : `Opening the ${at} recording…`);
  try {
    const { url, variant } = await prepareClip(camera, clip, original ? { original } : { small: true, alertTime });
    if (token !== card.token) return;
    setCardNote('');
    const label = `${camera.name} · ${ui.when(ui.cameraTime(clip.start))}`;
    if (original) {
      const link = document.createElement('a');
      const fileName = `${camera.name}-${clip.start.replace('T', '-')}`;
      link.href = `${url}?download=1&as=${encodeURIComponent(fileName.replace(/[^\w]+/g, '-'))}`;
      link.download = '';
      link.click();
      return;
    }
    if (document.fullscreenElement) await document.exitFullscreen();
    if (token !== card.token || activeClipAlert) return;
    const opened = { camera, clip, wasMuted: clipVideo.muted };
    cardClip = opened;
    cardEl('list').querySelector('[aria-current]')?.removeAttribute('aria-current');
    const row = cardEl('list').querySelector(`.card-clip [data-play="${card.clips.indexOf(clip)}"]`);
    row?.setAttribute('aria-current', 'true');
    if (alertTime) row?.scrollIntoView({ block: 'center' });
    clipTitle.textContent = label;
    clipStill.classList.add('hidden');
    clipVideo.classList.remove('hidden');
    clipFull.classList.toggle('hidden', variant !== 'small');
    clipFull.disabled = false;
    clipNote.textContent = variant === 'small' ? `${CARD_CLIP_NOTE} Low resolution.` : CARD_CLIP_NOTE;
    clipModal.classList.remove('hidden');
    // Mobile browsers may block audible autoplay after the camera responds.
    if (alertTime) clipVideo.muted = true;
    clipVideo.src = url;
    clipVideo.play()?.catch(() => {
      if (cardClip === opened) clipNote.textContent = 'Tap Play to start the memory card recording.';
    });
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
