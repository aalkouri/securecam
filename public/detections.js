const $ = (id) => document.getElementById(id);

async function api(path, options = {}) {
  return nav.getJson(path, options);
}

const esc = ui.esc;
const when = (iso) => ui.when(iso);
const snapshot = (name) => (name ? `/api/snapshots/${encodeURIComponent(name)}` : '');

const GROUPS = {
  person: ['person'],
  vehicles: ['car', 'truck', 'bus', 'motorcycle', 'bicycle'],
  animals: ['cat', 'dog'],
};
const GROUP_WORDS = { person: 'people', vehicles: 'vehicles', animals: 'animals' };
const KIND_WORDS = { person: 'person', car: 'car', truck: 'truck', bus: 'bus', motorcycle: 'motorcycle', bicycle: 'bicycle', cat: 'cat', dog: 'dog' };
const PAGE = 24; // cards drawn at a time; "Show more" adds the next ones

const params = new URLSearchParams(location.search);
let reviewId = params.get('review');
let buildings = [];
let cameras = [];
let selectedBuildingId = '';
let allObjects = [];
let archivedObjects = [];
let filterObjects = [];
let eventsByObject = new Map();
let currentGroup = params.get('view') === 'archived' ? 'archived' : '';
let shownCount = PAGE;
let lastStatus = null;
let loadedCounts = null; // objects/sightings when the lists were last loaded
let settingsLoaded = false;
let isAdmin = false;

function selectValue(id, value) {
  const el = $(id);
  const str = String(value);
  if (![...el.options].some((option) => option.value === str)) {
    const option = document.createElement('option');
    option.value = str;
    option.textContent = `${(value / 60_000).toFixed(1)} minutes (current)`;
    el.appendChild(option);
  }
  el.value = str;
}

// ---------- status and settings ----------
function renderStatus(s, { settings = true } = {}) {
  lastStatus = s;
  $('detection-status').textContent = [
    s.enabled ? 'Looking for people, vehicles and animals' : 'Detection is off',
    `${s.unreadAlerts || 0} unread alert${s.unreadAlerts === 1 ? '' : 's'}`,
    `${s.objects || 0} to review`,
  ].join(' · ');
  const tech = [
    s.models?.detect ? 'detection model ready' : 'detection model missing',
    s.models?.reid ? 'ReID model ready' : 'fingerprint fallback',
    s.models?.face && s.models?.faceEmbed ? 'face models ready' : 'face models missing',
    `${s.sightings || 0} sightings`,
    `shown after ${s.minSightings || 3} sightings`,
  ];
  if (s.lastError) tech.push(`Last error: ${s.lastError}`);
  $('detection-tech').textContent = tech.join(' · ');
  nav.setCounts(s);
  if (!settings) return;
  $('detection-enabled').checked = Boolean(s.enabled);
  $('detection-interval').value = String(s.intervalMs || 4000);
  selectValue('detection-gap', s.sightingGapMs || 60_000);
  selectValue('detection-cooldown', s.alertCooldownMs || 300_000);
  settingsLoaded = true;
  setSettingsEnabled();
}

const SETTING_IDS = ['detection-enabled', 'detection-interval', 'detection-gap', 'detection-cooldown'];

// Nothing can be saved until the saved values are on screen; only the admin
// changes these server-wide settings.
function setSettingsEnabled() {
  for (const id of SETTING_IDS) $(id).disabled = !settingsLoaded || !isAdmin;
  $('detection-save').disabled = !settingsLoaded || !isAdmin;
  if (settingsLoaded && !isAdmin) {
    $('detection-saved').textContent = 'Only the server\'s administrator can change these.';
  }
}

async function loadStatus(options) {
  renderStatus(await api('/api/detection/status'), options);
}

for (const id of SETTING_IDS) {
  $(id).addEventListener('change', () => { $('detection-saved').textContent = ''; });
}

$('detection-save').addEventListener('click', async () => {
  if (!settingsLoaded) return;
  const button = $('detection-save');
  button.disabled = true;
  $('detection-saved').textContent = 'Saving…';
  try {
    renderStatus(await api('/api/detection/settings', {
      method: 'POST',
      body: JSON.stringify({
        enabled: $('detection-enabled').checked,
        intervalMs: Number($('detection-interval').value),
        sightingGapMs: Number($('detection-gap').value),
        alertCooldownMs: Number($('detection-cooldown').value),
      }),
    }));
    $('detection-saved').textContent = 'Saved ✓';
  } catch (err) {
    $('detection-saved').textContent = `Not saved: ${err.message}`;
  } finally {
    button.disabled = !isAdmin;
  }
});

// ---------- objects ----------
const inGroup = (o, group) => GROUPS[group]?.includes(o.kind);

// Only people and pets enter Needs review. The other tabs include named records.
function objectsFor(group) {
  if (group === 'archived') return archivedObjects;
  if (!group) {
    const review = allObjects.filter((o) => o.needsReview);
    if (reviewId) review.sort((a, b) => (b.id === reviewId) - (a.id === reviewId));
    return review;
  }
  return allObjects.filter((o) => inGroup(o, group))
    .sort((a, b) => (b.named - a.named) || String(b.lastSeen).localeCompare(String(a.lastSeen)));
}

function renderTabs() {
  for (const tab of $('object-tabs').querySelectorAll('[data-group]')) {
    const active = tab.dataset.group === currentGroup;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
    tab.querySelector('.tab-count').textContent = `(${objectsFor(tab.dataset.group).length})`;
  }
}

function emptyMessage(query) {
  if (query) {
    return `<div class="empty-state"><p>No matches for “${esc(query)}”.</p>
      <button type="button" data-clear-search>Clear search</button></div>`;
  }
  const on = lastStatus?.enabled;
  if (currentGroup === 'archived') return '<div class="empty-state"><p>Nothing archived. Anything you ignore goes here and can be brought back.</p></div>';
  if (!currentGroup) return '<div class="empty-state"><p>No people or pets need review.</p></div>';
  const what = GROUP_WORDS[currentGroup];
  return `<div class="empty-state"><p>No ${what} detected yet. ${on
    ? 'Detection is on — we\'ll alert you here.'
    : 'Detection is off, so nothing new will appear.'}</p>
    <button type="button" data-go-settings>Alert settings</button></div>`;
}

function objectCard(o, archivedView) {
  const img = snapshot(o.latestSnapshot);
  const kind = KIND_WORDS[o.kind] || o.kind;
  const nameValue = o.named ? o.name : '';
  return `
    <article class="object-card ${archivedView ? 'archived' : ''}" data-card="${esc(o.id)}">
      <div class="object-media" data-open="${esc(o.id)}" title="View all details">
        ${img ? `<img src="${img}" alt="Latest picture of ${esc(o.named ? o.name : `this ${kind}`)}" loading="lazy">` : '<div class="no-image">No picture</div>'}
      </div>
      <div class="object-body">
        <form class="object-title" data-name-form="${esc(o.id)}">
          ${o.faceless ? `<strong>${esc(o.name)}</strong>` : `<input type="text" class="object-name" value="${esc(nameValue)}"
            placeholder="Name this ${esc(kind)}" maxlength="64" aria-label="Name of this ${esc(kind)}" data-saved="${esc(nameValue)}">`}
          <span class="identifier" title="Reference number">${esc(o.identifier)}</span>
        </form>
        <div class="card-tags">
          <span class="detail-chip">${esc(kind)}</span>
          ${o.faceless ? '<span class="detail-chip">Every visit alerts</span>' : o.named ? '<span class="detail-chip">Named</span>' : o.needsReview ? '<span class="detail-chip pending">Needs review</span>' : ''}
          ${archivedView ? '<span class="detail-chip archived">Archived</span>' : ''}
        </div>
        <div class="object-dates"><strong>Last seen</strong> ${esc(when(o.lastSeen || o.firstSeen))}<br><span class="hint">First seen ${esc(when(o.firstSeen))}</span></div>
        ${o.candidateName ? `<div class="hint">${esc(ui.match(o.candidateScore))}: could be ${esc(o.candidateName)}</div>` : ''}
        <div class="card-actions">
          ${o.faceless || archivedView ? '' : `<button type="button" class="card-btn primary-btn" data-save-name="${esc(o.id)}" ${nameValue ? '' : 'disabled'}>Save name</button>`}
          ${archivedView ? `<button type="button" class="card-btn primary-btn" data-restore="${esc(o.id)}">Bring back</button>`
    : `<button type="button" class="card-btn" data-ignore="${esc(o.id)}" title="Stop tracking this; you can undo">Ignore</button>`}
          <button type="button" class="card-btn" data-open="${esc(o.id)}">Details</button>
          <button type="button" class="card-btn" data-view="${esc(o.id)}">Sightings</button>
        </div>
        ${cardHistory(o)}
      </div>
    </article>`;
}

function cardHistory(o) {
  const events = (eventsByObject.get(o.id) || []).slice(0, 3);
  if (!events.length) return '';
  return `<details class="card-history"><summary>Recent history</summary><ul>${events
    .map((e) => `<li><span class="hint">${esc(when(e.seenAt))}</span> ${esc(e.kind)}: ${esc(e.value || '—')}</li>`)
    .join('')}</ul></details>`;
}

// Refresh only the edited card's history, preserving unsaved names on the page.
document.addEventListener('object-details-saved', ({ detail: { object, events } }) => {
  eventsByObject.set(object.id, events);
  const body = $('objects').querySelector(`[data-card="${CSS.escape(object.id)}"] .object-body`);
  if (!body) return;
  const history = body.querySelector('.card-history');
  const expanded = history?.open;
  history?.remove();
  body.insertAdjacentHTML('beforeend', cardHistory(object));
  if (expanded) body.querySelector('.card-history').open = true;
});

function visibleObjects() {
  const query = $('object-search').value.trim().toLowerCase();
  return objectsFor(currentGroup).filter((o) => !query
    || `${o.named ? o.name : ''} ${o.identifier} ${KIND_WORDS[o.kind] || o.kind}`.toLowerCase().includes(query));
}

function renderObjects() {
  renderTabs();
  const archivedView = currentGroup === 'archived';
  const query = $('object-search').value.trim();
  const visible = visibleObjects();
  const group = objectsFor(currentGroup);
  // Say what this tab holds, so named and unnamed are never mixed silently.
  const note = $('objects-note');
  if (archivedView) note.textContent = 'Ignored objects. Their history is kept; “Bring back” tracks one again.';
  else if (!currentGroup) {
    note.textContent = group.length
      ? `${group.length} to review. Saving a name merges matches of 60% or higher within the same type. Reuse a name to group records.`
      : '';
  } else {
    const unnamed = group.filter((o) => !o.named).length;
    note.textContent = group.length
      ? `${group.length - unnamed} named · ${unnamed} ${currentGroup === 'vehicles' ? 'unnamed' : 'to review'}`
      : '';
  }
  const bulk = $('ignore-all');
  bulk.classList.toggle('hidden', archivedView || visible.length < 2);
  bulk.textContent = `Ignore all ${visible.length} shown`;

  const page = visible.slice(0, shownCount);
  $('objects').innerHTML = page.length ? page.map((o) => objectCard(o, archivedView)).join('') : emptyMessage(query);
  const more = $('show-more');
  more.classList.toggle('hidden', visible.length <= shownCount);
  more.textContent = `Show ${Math.min(PAGE, visible.length - shownCount)} more (${visible.length - shownCount} left)`;
}

function renderSightingFilter() {
  const select = $('sighting-filter');
  const selected = select.value;
  select.innerHTML = '<option value="">Everyone and everything</option>'
    + filterObjects.map((o) => `<option value="${esc(o.id)}">${esc(o.named ? o.name : KIND_WORDS[o.kind] || o.kind)} · ${esc(o.identifier)}${o.archived ? ' (archived)' : ''}</option>`).join('');
  select.value = selected && filterObjects.some((o) => o.id === selected) ? selected : '';
}

function activateGroup(group) {
  currentGroup = group;
  shownCount = PAGE;
  renderObjects();
}

async function loadObjects() {
  [allObjects, archivedObjects] = await Promise.all([
    api('/api/objects?all=1'),
    api('/api/objects?all=1&archived=1'),
  ]);
  filterObjects = [...allObjects, ...archivedObjects];
  renderObjects();
  renderSightingFilter();
}

async function loadEvents() {
  try {
    const rows = await api('/api/object-events?limit=400');
    eventsByObject = new Map();
    for (const event of rows) {
      if (!eventsByObject.has(event.objectId)) eventsByObject.set(event.objectId, []);
      eventsByObject.get(event.objectId).push(event);
    }
    renderObjects();
  } catch { /* the detail pop-up loads history directly when it is opened */ }
}

async function loadSightings() {
  const objectId = $('sighting-filter').value;
  const rows = await api(`/api/sightings?limit=60${objectId ? `&objectId=${encodeURIComponent(objectId)}` : ''}`);
  $('sightings').innerHTML = rows.length
    ? rows.map((s) => {
      const kind = KIND_WORDS[s.kind] || 'seen';
      const who = ui.isIdentifier(s.objectName) ? kind[0].toUpperCase() + kind.slice(1) : s.objectName;
      return `
        <article class="sighting-card">
          <div data-open="${esc(s.objectId)}" title="View all details">
            <img src="${snapshot(s.snapshot)}" alt="${esc(who)} at ${esc(s.cameraName)}" loading="lazy">
          </div>
          <div class="hint" data-open="${esc(s.objectId)}"><strong>${esc(who)}</strong>${s.archived ? ' · archived' : ''}</div>
          <div class="hint">${esc(s.cameraName)} · ${esc(when(s.seenAt))} · ${esc(ui.sure(s.confidence))}</div>
        </article>`;
    }).join('')
    : '<p class="hint">No sightings yet.</p>';
}

function populateHeaderBuilding() {
  const select = $('header-building');
  if (!select) return;
  select.innerHTML = buildings.map((b) => `<option value="${esc(b.id)}">${esc(b.name)}</option>`).join('')
    || '<option value="">No buildings</option>';
  if (selectedBuildingId) select.value = selectedBuildingId;
}

async function setupHeader() {
  const me = await nav.me();
  isAdmin = Boolean(me.isAdmin);
  accountBar.show(me);
  const placements = await api('/api/placements');
  buildings = placements.buildings || [];
  cameras = await api('/api/cameras');
  nav.setHealth(cameras);
  const remembered = localStorage.getItem('securecam.building');
  selectedBuildingId = buildings.some((b) => b.id === remembered) ? remembered : (buildings[0]?.id || '');
  populateHeaderBuilding();
  $('header-building')?.addEventListener('change', () => {
    const id = $('header-building').value;
    if (!id) return;
    selectedBuildingId = id;
    localStorage.setItem('securecam.building', id);
  });
}

async function refresh(saved = null) {
  try {
    const selected = $('sighting-filter').value;
    const merged = new Set(saved?.mergedIds);
    if (merged.has(params.get('object'))) {
      params.set('object', saved.id);
      history.replaceState(null, '', `?${params}${location.hash}`);
    }
    await Promise.all([loadStatus({ settings: !saved }), loadObjects(), loadEvents()]);
    if (merged.has(selected)) $('sighting-filter').value = saved.id;
    if (!saved && params.get('object')) $('sighting-filter').value = params.get('object');
    await loadSightings();
    loadedCounts = { objects: lastStatus?.objects, sightings: lastStatus?.sightings };
    $('new-detections').classList.add('hidden');
    if (!saved && params.get('object')) openObjectDetails(params.get('object'));
  } catch {
    // The save already committed. Never ask the owner to submit a second time.
    if (saved) location.reload();
  }
}

document.addEventListener('face-separated', ({ detail }) => {
  reviewId = detail.reviewId;
  refresh(detail.object);
});

// Cards are not redrawn under someone typing a name: new detections show a
// "Refresh" pill instead, and the counts in the tabs and top bar stay current.
async function checkForNew() {
  if (document.hidden || !loadedCounts) return;
  try {
    const s = await api('/api/detection/status');
    renderStatus(s, { settings: false });
    if (s.objects !== loadedCounts.objects || s.sightings !== loadedCounts.sightings) {
      $('new-detections').classList.remove('hidden');
    }
  } catch { /* try again later */ }
}
setInterval(checkForNew, 15_000);
$('new-detections').addEventListener('click', () => {
  $('new-detections').textContent = 'Refreshing…';
  refresh().finally(() => { $('new-detections').textContent = 'New detections — Refresh'; });
});

function updateCachedObject(updated) {
  allObjects = allObjects.filter((o) => o.id !== updated.id);
  archivedObjects = archivedObjects.filter((o) => o.id !== updated.id);
  (updated.archived ? archivedObjects : allObjects).push(updated);
  filterObjects = [...allObjects, ...archivedObjects];
}

function afterChange() {
  renderObjects();
  renderSightingFilter();
  loadSightings();
  loadEvents();
  loadStatus({ settings: false }).catch(() => {});
}

async function saveName(id, input) {
  const name = input.value.trim();
  if (!name || input.disabled) return;
  const button = input.closest('.object-card').querySelector('[data-save-name]');
  if (!button) return;
  input.disabled = button.disabled = true;
  try {
    const updated = await api(`/api/objects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    });
    await refresh(updated);
    const n = updated.mergedIds?.length || 0;
    ui.toast(n ? `Merged ${n} ${n === 1 ? 'record' : 'records'} into “${updated.name}”.`
      : `Saved the name “${updated.name}”.`);
  } catch (err) {
    input.disabled = button.disabled = false;
    ui.toast(`Not saved: ${err.message}`);
  }
}

async function setArchived(ids, archived) {
  const results = [];
  for (const id of ids) {
    try {
      results.push(await api(`/api/objects/${encodeURIComponent(id)}/archive`, {
        method: 'POST',
        body: JSON.stringify({ archived }),
      }));
    } catch { /* leave that one as it was */ }
  }
  for (const updated of results) updateCachedObject(updated);
  afterChange();
  return results;
}

function displayName(o) {
  return o.named ? o.name : `this ${KIND_WORDS[o.kind] || 'object'}`;
}

async function ignore(ids) {
  const objects = ids.map((id) => allObjects.find((o) => o.id === id)).filter(Boolean);
  const done = await setArchived(ids, true);
  if (!done.length) return;
  const text = done.length === 1 ? `Ignored ${displayName(objects[0])}.` : `Ignored ${done.length}.`;
  ui.toast(text, {
    action: 'Undo',
    ms: 12_000,
    onAction: () => setArchived(done.map((o) => o.id), false),
  });
}

$('objects').addEventListener('input', (e) => {
  const input = e.target.closest('.object-name');
  if (!input) return;
  const button = input.closest('.object-card').querySelector('[data-save-name]');
  if (button) button.disabled = !input.value.trim() || input.value.trim() === input.dataset.saved;
});

$('objects').addEventListener('submit', (e) => {
  const form = e.target.closest('[data-name-form]');
  if (!form) return;
  e.preventDefault();
  const input = form.querySelector('.object-name');
  if (input) saveName(form.dataset.nameForm, input);
});

$('objects').addEventListener('click', async (e) => {
  if (e.target.closest('[data-clear-search]')) {
    $('object-search').value = '';
    activateGroup(currentGroup);
    $('object-search').focus();
    return;
  }
  if (e.target.closest('[data-go-settings]')) {
    $('settings').scrollIntoView({ behavior: 'smooth' });
    $('detection-enabled').focus({ preventScroll: true });
    return;
  }
  const saveButton = e.target.closest('[data-save-name]');
  if (saveButton) {
    const input = saveButton.closest('.object-card').querySelector('.object-name');
    if (input) saveName(saveButton.dataset.saveName, input);
    return;
  }
  const ignoreButton = e.target.closest('[data-ignore]');
  if (ignoreButton) {
    ignore([ignoreButton.dataset.ignore]);
    return;
  }
  const restoreButton = e.target.closest('[data-restore]');
  if (restoreButton) {
    const [updated] = await setArchived([restoreButton.dataset.restore], false);
    if (updated) ui.toast(`${displayName(updated)} is tracked again.`.replace(/^this/, 'This'));
    return;
  }
  const viewButton = e.target.closest('[data-view]');
  if (viewButton) {
    $('sighting-filter').value = viewButton.dataset.view;
    loadSightings();
    $('sightings').scrollIntoView({ behavior: 'smooth' });
    return;
  }
  const openButton = e.target.closest('[data-open]');
  if (openButton) openObjectDetails(openButton.dataset.open);
});

$('show-more').addEventListener('click', () => {
  shownCount += PAGE;
  renderObjects();
});

$('ignore-all').addEventListener('click', () => {
  const count = visibleObjects().length;
  $('ignore-all-title').textContent = `Ignore all ${count} shown?`;
  $('ignore-all-text').textContent = `All ${count} in this list, including any not drawn yet, stop being tracked.`;
  $('ignore-all-dialog').showModal();
});
$('ignore-all-dialog').addEventListener('close', () => {
  if ($('ignore-all-dialog').returnValue !== 'ignore') return;
  ignore(visibleObjects().map((o) => o.id));
});

$('sightings').addEventListener('click', (e) => {
  const target = e.target.closest('[data-open]');
  if (target) openObjectDetails(target.dataset.open);
});

$('object-tabs').addEventListener('click', (e) => {
  const tab = e.target.closest('[data-group]');
  if (tab) activateGroup(tab.dataset.group);
});
$('object-search').addEventListener('input', () => { shownCount = PAGE; renderObjects(); });
$('sighting-filter').addEventListener('change', loadSightings);

(async () => {
  try { await setupHeader(); } catch { /* ignore */ }
  setSettingsEnabled();
  await refresh();
  if (reviewId) {
    const input = $('objects').querySelector(`[data-card="${CSS.escape(reviewId)}"] .object-name`);
    input?.scrollIntoView({ block: 'center' });
    input?.focus({ preventScroll: true });
  }
  if (location.hash === '#settings') $('settings').scrollIntoView();
})();
