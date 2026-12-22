/* global Hls */
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  if (res.status === 401) { location.replace('/login.html'); throw new Error('Not authenticated'); }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

function play(video, src) {
  let hls = null; let retry = null; let destroyed = false;
  const start = () => {
    if (destroyed) return;
    if (window.Hls && Hls.isSupported()) {
      hls = new Hls({ liveSyncDurationCount: 2, manifestLoadingMaxRetry: 6, manifestLoadingRetryDelay: 1000 });
      hls.loadSource(src);
      hls.attachMedia(video);
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
        else { hls.destroy(); retry = setTimeout(start, 3000); }
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = src;
    }
  };
  start();
  return () => { destroyed = true; clearTimeout(retry); hls?.destroy(); video.removeAttribute('src'); video.load(); };
}

const params = new URLSearchParams(location.search);
const cameraId = params.get('camera');
const video = document.getElementById('zone-video');
const canvas = document.getElementById('zone-canvas');
const ctx = canvas.getContext('2d');
const errorEl = document.getElementById('zone-error');
const titleEl = document.getElementById('zone-title');
const cameraEl = document.getElementById('zone-camera');
const listEl = document.getElementById('zone-list');
const modeHint = document.getElementById('zone-mode-hint');

let camera = null;
let zones = [];
let namedObjects = [];
let playerDestroy = null;
let drawingMode = null; // 'rect' | 'poly'
let rectStart = null;
let rectCurrent = null;
let polyPoints = [];
let isDragging = false;

const PALETTE = ['#e74c3c','#3498db','#2ecc71','#f1c40f','#9b59b6','#e67e22','#1abc9c','#e84393','#00cec9','#fdcb6e'];

function autoColor() {
  const used = new Set(zones.map((z) => z.color));
  return PALETTE.find((c) => !used.has(c)) || PALETTE[zones.length % PALETTE.length];
}

function resizeCanvas() {
  const rect = video.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.style.width = rect.width + 'px';
  canvas.style.height = rect.height + 'px';
  canvas.width = Math.max(1, Math.round(rect.width * dpr));
  canvas.height = Math.max(1, Math.round(rect.height * dpr));
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  draw();
}

function normPoint(e) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
    y: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
  };
}

function drawPolygon(poly, color, fillAlpha) {
  if (!poly || poly.length < 2) return;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  ctx.strokeStyle = color;
  ctx.fillStyle = color + (fillAlpha || '44');
  ctx.lineWidth = 2;
  ctx.beginPath();
  poly.forEach((p, i) => {
    const x = p.x * w;
    const y = p.y * h;
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  if (poly.length >= 3) ctx.closePath();
  if (poly.length >= 3) ctx.fill();
  ctx.stroke();
  // label at centroid
  if (poly.length >= 3) {
    let cx = 0, cy = 0;
    for (const p of poly) { cx += p.x; cy += p.y; }
    cx = cx / poly.length * w;
    cy = cy / poly.length * h;
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 14px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('', cx, cy);
  }
}

function draw() {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  ctx.clearRect(0, 0, w, h);
  for (const z of zones) {
    drawPolygon(z.polygon, z.color, '44');
    // name
    if (z.polygon.length >= 3) {
      let cx = 0, cy = 0;
      for (const p of z.polygon) { cx += p.x; cy += p.y; }
      cx = cx / z.polygon.length * w;
      cy = cy / z.polygon.length * h;
      ctx.fillStyle = z.color;
      ctx.font = 'bold 13px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(z.name, cx, cy);
    }
  }
  if (drawingMode === 'rect' && rectStart && rectCurrent) {
    const x0 = Math.min(rectStart.x, rectCurrent.x);
    const y0 = Math.min(rectStart.y, rectCurrent.y);
    const x1 = Math.max(rectStart.x, rectCurrent.x);
    const y1 = Math.max(rectStart.y, rectCurrent.y);
    drawPolygon([{x:x0,y:y0},{x:x1,y:y0},{x:x1,y:y1},{x:x0,y:y1}], '#ffffff', '22');
  }
  if (drawingMode === 'poly' && polyPoints.length) {
    drawPolygon(polyPoints, '#ffffff', '22');
    // preview line to cursor? not tracked without mousemove; skip
  }
}

async function loadObjects() {
  try {
    const list = await api('/api/objects?all=1');
    namedObjects = (list || []).filter((o) => o.named);
  } catch { namedObjects = []; }
}

async function loadZones() {
  zones = await api(`/api/cameras/${cameraId}/zones`);
  renderList();
  draw();
}

function renderList() {
  if (!zones.length) {
    listEl.innerHTML = '<p class="hint">No zones yet.</p>';
    return;
  }
  listEl.innerHTML = zones.map((z) => `
    <div class="zone-row" data-zone="${esc(z.id)}">
      <span class="zone-swatch" data-swatch="${esc(z.id)}"></span>
      <strong data-name="${esc(z.id)}">${esc(z.name)}</strong>
      <label>Alert on:
        <select data-trigger="${esc(z.id)}">
          <option value="any" ${z.trigger === 'any' ? 'selected' : ''}>Any object</option>
          ${namedObjects.map((o) => `<option value="${esc(o.id)}" ${z.objectId === o.id ? 'selected' : ''}>${esc(o.name)}</option>`).join('')}
        </select>
      </label>
      <input type="color" value="${esc(z.color)}" data-color="${esc(z.id)}" title="Change color">
      <button data-del="${esc(z.id)}">Remove</button>
    </div>
  `).join('');
  for (const z of zones) {
    const swatch = listEl.querySelector(`[data-swatch="${z.id}"]`);
    if (swatch) swatch.style.background = z.color;
    const name = listEl.querySelector(`[data-name="${z.id}"]`);
    if (name) name.style.color = z.color;
  }
  listEl.querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/zones/${btn.dataset.del}`, { method: 'DELETE' });
        await loadZones();
      } catch (err) { errorEl.textContent = err.message; }
    });
  });
  listEl.querySelectorAll('[data-color]').forEach((input) => {
    input.addEventListener('change', async () => {
      try {
        await api(`/api/zones/${input.dataset.color}`, { method: 'PUT', body: JSON.stringify({ color: input.value }) });
        await loadZones();
      } catch (err) { errorEl.textContent = err.message; }
    });
  });
  listEl.querySelectorAll('[data-trigger]').forEach((select) => {
    select.addEventListener('change', async () => {
      try {
        const value = select.value;
        const body = value === 'any'
          ? { trigger: 'any' }
          : { trigger: 'object', objectId: value };
        await api(`/api/zones/${select.dataset.trigger}`, { method: 'PUT', body: JSON.stringify(body) });
        await loadZones();
      } catch (err) { errorEl.textContent = err.message; }
    });
  });
}

function setMode(mode) {
  drawingMode = mode;
  document.getElementById('add-square').classList.toggle('hidden', mode !== null);
  document.getElementById('add-draw').classList.toggle('hidden', mode !== null);
  document.getElementById('finish-draw').classList.toggle('hidden', mode !== 'poly');
  document.getElementById('cancel-draw').classList.toggle('hidden', mode === null);
  if (mode === 'rect') modeHint.textContent = 'Drag on the feed to draw a square zone.';
  else if (mode === 'poly') modeHint.textContent = 'Click to add points; double-click or Finish to complete.';
  else modeHint.textContent = '';
  rectStart = null; rectCurrent = null; polyPoints = [];
  draw();
}

async function saveZone(polygon) {
  const name = window.prompt('Zone name', `Zone ${zones.length + 1}`);
  if (!name) { setMode(null); return; }
  const color = autoColor();
  try {
    await api(`/api/cameras/${cameraId}/zones`, { method: 'POST', body: JSON.stringify({ name, color, polygon }) });
    await loadZones();
  } catch (err) { errorEl.textContent = err.message; }
  setMode(null);
}

// pointer handlers
canvas.addEventListener('pointerdown', (e) => {
  if (drawingMode === 'rect') {
    rectStart = normPoint(e);
    rectCurrent = rectStart;
    isDragging = true;
    canvas.setPointerCapture?.(e.pointerId);
  } else if (drawingMode === 'poly') {
    const pt = normPoint(e);
    polyPoints.push(pt);
    draw();
  }
});
canvas.addEventListener('pointermove', (e) => {
  if (drawingMode === 'rect' && isDragging) {
    rectCurrent = normPoint(e);
    draw();
  }
});
canvas.addEventListener('pointerup', async (e) => {
  if (drawingMode === 'rect' && isDragging) {
    isDragging = false;
    const x0 = Math.min(rectStart.x, rectCurrent.x);
    const y0 = Math.min(rectStart.y, rectCurrent.y);
    const x1 = Math.max(rectStart.x, rectCurrent.x);
    const y1 = Math.max(rectStart.y, rectCurrent.y);
    if (x1 - x0 > 0.02 && y1 - y0 > 0.02) {
      await saveZone([{x:x0,y:y0},{x:x1,y:y0},{x:x1,y:y1},{x:x0,y:y1}]);
    } else {
      setMode(null);
    }
  }
});
canvas.addEventListener('dblclick', async () => {
  if (drawingMode === 'poly' && polyPoints.length >= 3) {
    await saveZone([...polyPoints]);
  }
});

document.getElementById('add-square').addEventListener('click', () => setMode('rect'));
document.getElementById('add-draw').addEventListener('click', () => setMode('poly'));
document.getElementById('finish-draw').addEventListener('click', async () => {
  if (polyPoints.length >= 3) await saveZone([...polyPoints]);
});
document.getElementById('cancel-draw').addEventListener('click', () => setMode(null));

window.addEventListener('resize', resizeCanvas);

(async () => {
  if (!cameraId) { location.replace('/'); return; }
  try {
    // The camera belongs to the account being viewed, so switching leaves this page.
    accountBar.show(await api('/api/me'), { goTo: '/' });
    const cameras = await api('/api/cameras');
    camera = cameras.find((c) => c.id === cameraId);
    if (!camera) throw new Error('Camera not found');
    titleEl.textContent = `Detection area — ${camera.name}`;
    cameraEl.textContent = camera.name;
    playerDestroy = play(video, `/streams/${camera.id}_grid/index.m3u8`);
    await loadObjects();
    await loadZones();
    // wait for video dimensions
    video.addEventListener('loadedmetadata', resizeCanvas);
    resizeCanvas();
    new ResizeObserver(resizeCanvas).observe(video);
  } catch (err) {
    errorEl.textContent = err.message;
  }
})();
