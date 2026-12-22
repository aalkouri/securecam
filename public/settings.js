// Settings: status, storage (erasing an SD card, behind a typed confirmation),
// retention & privacy and security. Uses nav.js's helpers.
const $ = (id) => document.getElementById(id);
const api = (path, options) => nav.getJson(path, options);
const esc = ui.esc;

const STATE_WORDS = { live: 'Working', starting: 'Connecting', error: 'Offline', stopped: 'Offline' };

function renderStates(cameras) {
  nav.setHealth(cameras);
  $('camera-states').innerHTML = cameras.length
    ? cameras.map((c) => {
      const state = c.enabled ? c.status?.state : 'off';
      const words = c.enabled ? (STATE_WORDS[state] || state) : 'Turned off';
      const since = (state === 'error' || state === 'stopped') && c.status?.since ? ` since ${ui.time(c.status.since)}` : '';
      return `<li><span class="badge ${esc(state)}"></span> <strong>${esc(c.name)}</strong> — ${esc(words + since)}</li>`;
    }).join('')
    : '<li>No cameras yet. <a href="/">Add one on the Live page.</a></li>';
}

const gb = (mb) => `${(mb / 1024).toFixed(1)} GB`;
let eraseTarget = null; // { camera, disk }

async function renderStorage(cameras) {
  const withCard = cameras.filter((c) => c.apiPort);
  const list = $('storage-list');
  if (!withCard.length) {
    list.innerHTML = '<p>No camera has recordings turned on. Edit a Reolink camera (✎ on the Live page), open Advanced options and fill in its recordings access port.</p>';
    return;
  }
  list.innerHTML = withCard.map((c) => `<div class="storage-row" data-camera="${esc(c.id)}">
      <div><strong>${esc(c.name)}</strong><p class="hint" data-storage>Reading the SD card…</p></div>
      <button type="button" class="danger hidden" data-erase>Erase card…</button>
    </div>`).join('');
  await Promise.all(withCard.map(async (camera) => {
    const row = list.querySelector(`[data-camera="${CSS.escape(camera.id)}"]`);
    const text = row.querySelector('[data-storage]');
    try {
      const info = await api(`/api/cameras/${encodeURIComponent(camera.id)}/card`);
      const disk = info.storage?.[0] || null;
      text.textContent = !disk ? 'No SD card found in the camera.'
        : !disk.ready ? 'The SD card is not ready. It may need erasing (formatting).'
          : `${gb(disk.freeMb)} free of ${gb(disk.totalMb)}.`;
      const button = row.querySelector('[data-erase]');
      button.classList.toggle('hidden', !disk);
      button.addEventListener('click', () => openErase(camera, disk));
    } catch (err) {
      text.textContent = err.message;
    }
  }));
}

function openErase(camera, disk) {
  eraseTarget = { camera, disk };
  $('erase-text').textContent = `This permanently erases every recording on the SD card in “${camera.name}”. It cannot be undone.`;
  $('erase-confirm').value = '';
  $('erase-error').textContent = '';
  $('erase-go').disabled = true;
  $('erase-dialog').showModal();
  $('erase-confirm').focus();
}

$('erase-confirm').addEventListener('input', () => {
  $('erase-go').disabled = $('erase-confirm').value.trim().toUpperCase() !== 'ERASE';
});
$('erase-cancel').addEventListener('click', () => $('erase-dialog').close());
$('erase-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!eraseTarget || $('erase-confirm').value.trim().toUpperCase() !== 'ERASE') return;
  const { camera, disk } = eraseTarget;
  $('erase-go').disabled = true;
  $('erase-error').textContent = '';
  try {
    await api(`/api/cameras/${encodeURIComponent(camera.id)}/card/format`, {
      method: 'POST', body: JSON.stringify({ confirm: 'FORMAT', disk: disk.id }),
    });
    $('erase-dialog').close();
    ui.toast(`The SD card in ${camera.name} was erased.`);
    load();
  } catch (err) {
    $('erase-error').textContent = err.message;
    $('erase-go').disabled = false;
  }
});

$('open-saved-clips').addEventListener('click', () => { location.href = '/#saved-clips'; });
$('security-signout').addEventListener('click', async () => {
  try { await api('/api/logout', { method: 'POST' }); } catch { /* signed out anyway */ }
  location.replace('/login.html');
});

async function load() {
  try {
    const cameras = await api('/api/cameras');
    renderStates(cameras);
    await renderStorage(cameras);
  } catch (err) {
    $('camera-states').innerHTML = `<li>${esc(err.message)}</li>`;
  }
}

nav.me().then((me) => {
  accountBar.show(me);
  $('security-user').textContent = me.user;
  load();
}).catch(() => {});
