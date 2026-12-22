// The top bar every signed-in page shares, and small helpers every page uses.
//
// The bar's markup is written out in each page's HTML (not built here), so no
// item moves after the page loads: this script only fills in the account name,
// the badges, the camera health dot and (on pages that don't own it) the
// building list. Loaded before the page's own script.
window.ui = (() => {
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);

  // One time format everywhere: "8:41 AM", "Today, 8:41 AM", "Dec 19, 8:41 AM".
  const toDate = (value) => (value instanceof Date ? value : new Date(value));
  function time(value) {
    const d = toDate(value);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  function day(value) {
    const d = toDate(value);
    if (Number.isNaN(d.getTime())) return '';
    const today = new Date();
    const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
    if (d.toDateString() === today.toDateString()) return 'Today';
    if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
    return d.toLocaleDateString([], {
      month: 'short', day: 'numeric', ...(d.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }),
    });
  }
  function when(value) {
    if (!value) return '—';
    const d = toDate(value);
    return Number.isNaN(d.getTime()) ? '—' : `${day(d)}, ${time(d)}`;
  }
  // "just now", "5 min ago", "2 h ago"; older than a day is the plain date.
  function ago(value) {
    const ms = Date.now() - toDate(value).getTime();
    if (!Number.isFinite(ms)) return '';
    if (ms < 60_000) return 'just now';
    if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} min ago`;
    if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)} h ago`;
    return when(value);
  }
  // A camera's own clock, "2026-12-19T08:15:00" with no zone, read as local time.
  const cameraTime = (stamp) => new Date(String(stamp).replace(/Z$/, ''));

  // How sure, in words instead of a bare percentage.
  function match(score) {
    const n = Number(score) || 0;
    if (n >= 0.8) return 'Strong match';
    if (n >= 0.6) return 'Likely match';
    if (n >= 0.4) return 'Possible match';
    return 'Weak match';
  }
  function sure(score) {
    const n = Number(score) || 0;
    if (n >= 0.75) return 'Clear view';
    if (n >= 0.5) return 'Fairly clear';
    return 'Hard to see';
  }

  // What a detected thing is called when it has no name of its own.
  const KIND_WORDS = {
    person: 'A person', car: 'A car', truck: 'A truck', bus: 'A bus', motorcycle: 'A motorcycle',
    bicycle: 'A bicycle', cat: 'A cat', dog: 'A dog',
  };
  const isIdentifier = (name) => /^[A-Z]+-\d+$/.test(String(name || ''));
  // Alert text without internal IDs: "Dad at Front door", "A car at Driveway".
  function alertText(a) {
    const named = a.objectName && !isIdentifier(a.objectName) && a.objectName !== a.identifier;
    const who = /face not visible/i.test(a.objectName || '') ? 'Someone (face not visible)'
      : named ? a.objectName : (KIND_WORDS[a.kind] || 'Something');
    return `${who} at ${a.cameraName || 'a camera'}`;
  }

  // A short message at the bottom of the screen, optionally with one action.
  function toast(text, { action = null, onAction = null, ms = 8000 } = {}) {
    let box = document.getElementById('ui-toasts') || document.querySelector('.toasts');
    if (!box) {
      box = document.createElement('div');
      box.id = 'ui-toasts';
      box.className = 'toasts';
      box.setAttribute('role', 'status');
      box.setAttribute('aria-live', 'polite');
      document.body.appendChild(box);
    }
    const item = document.createElement('div');
    item.className = 'toast';
    const span = document.createElement('span');
    span.textContent = text;
    item.append(span);
    if (action) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = action;
      button.addEventListener('click', () => { item.remove(); onAction?.(); });
      item.append(button);
    }
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'icon';
    close.textContent = '✕';
    close.setAttribute('aria-label', 'Dismiss');
    close.addEventListener('click', () => item.remove());
    item.append(close);
    box.appendChild(item);
    setTimeout(() => item.remove(), ms);
    return item;
  }

  return { esc, time, day, when, ago, cameraTime, match, sure, alertText, isIdentifier, toast };
})();

window.nav = (() => {
  const $ = (id) => document.getElementById(id);
  let mePromise = null;

  async function getJson(path, options = {}) {
    const res = await fetch(path, { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
    if (res.status === 401) {
      location.replace('/login.html');
      throw new Error('Not authenticated');
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
    return body;
  }

  // /api/me, fetched once per page and shared with the page's own script.
  function me() {
    if (!mePromise) mePromise = getJson('/api/me');
    return mePromise;
  }

  // ---- account menu ----
  function initials(name) {
    const base = String(name || '?').split('@')[0].replace(/[^A-Za-z0-9 ._-]/g, '');
    const parts = base.split(/[ ._-]+/).filter(Boolean);
    return ((parts[0]?.[0] || '?') + (parts[1]?.[0] || '')).toUpperCase();
  }
  // "alex.smith@example.com" → "alex.smith"; a plain name stays as it is.
  const shortName = (name) => String(name || '').split('@')[0];

  function setMenuOpen(open) {
    $('account-dropdown')?.classList.toggle('hidden', !open);
    $('account-btn')?.setAttribute('aria-expanded', String(open));
    if (open) $('account-dropdown')?.querySelector('a, button')?.focus();
  }

  function initAccountMenu() {
    const button = $('account-btn');
    if (!button) return;
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      setMenuOpen($('account-dropdown').classList.contains('hidden'));
    });
    document.addEventListener('click', (e) => {
      if (!$('account-menu')?.contains(e.target)) setMenuOpen(false);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('account-dropdown').classList.contains('hidden')) {
        setMenuOpen(false);
        button.focus();
      }
    });
    $('account-signout')?.addEventListener('click', async () => {
      try { await getJson('/api/logout', { method: 'POST' }); } catch { /* signed out anyway */ }
      location.replace('/login.html');
    });
    me().then((user) => {
      $('account-avatar').textContent = initials(user.user);
      const name = $('account-name');
      name.textContent = shortName(user.user);
      name.classList.remove('skeleton');
      $('account-who').textContent = user.user;
      button.setAttribute('aria-label', `Account menu for ${user.user}`);
      button.title = user.user;
    }).catch(() => {});
  }

  // ---- badges and health ----
  function setCount(id, n, label) {
    const el = $(id);
    if (!el) return;
    el.textContent = n > 99 ? '99+' : String(n || 0);
    el.classList.toggle('hidden', !n);
    el.setAttribute('aria-label', `${n || 0} ${label}`);
  }

  // From /api/detection/status.
  function setCounts(status) {
    setCount('alert-count', status.unreadAlerts || 0, 'unread');
    setCount('detection-count', status.objects || 0, 'to review');
  }

  // One line for the whole system, from /api/cameras.
  function health(cameras) {
    const on = cameras.filter((c) => c.enabled);
    if (!cameras.length) return { level: 'none', text: 'No cameras yet' };
    if (!on.length) return { level: 'off', text: 'All cameras are turned off' };
    const offline = on.filter((c) => c.status?.state === 'error' || c.status?.state === 'stopped').length;
    const connecting = on.filter((c) => c.status?.state === 'starting').length;
    if (offline) return { level: 'bad', text: `${offline} camera${offline === 1 ? '' : 's'} offline` };
    if (connecting) return { level: 'wait', text: `Connecting to ${connecting} camera${connecting === 1 ? '' : 's'}` };
    return { level: 'ok', text: 'All cameras working' };
  }

  function setHealth(cameras) {
    const h = health(cameras);
    const dot = $('nav-status');
    if (dot) {
      dot.dataset.level = h.level;
      dot.title = h.text;
    }
    const text = $('nav-status-text');
    if (text) text.textContent = `, ${h.text}`;
    for (const el of document.querySelectorAll('[data-system-status]')) el.textContent = h.text;
    return h;
  }

  async function poll() {
    if (document.hidden) return;
    try {
      const [status, cameras] = await Promise.all([getJson('/api/detection/status'), getJson('/api/cameras')]);
      setCounts(status);
      setHealth(cameras);
    } catch { /* the next poll tries again */ }
  }

  // ---- building list (pages that don't manage it themselves) ----
  async function initBuildings() {
    const select = $('header-building');
    if (!select || document.body.dataset.ownBuilding !== undefined) return;
    try {
      const { buildings = [] } = await getJson('/api/placements');
      const remembered = localStorage.getItem('securecam.building');
      select.innerHTML = buildings.map((b) => `<option value="${ui.esc(b.id)}">${ui.esc(b.name)}</option>`).join('')
        || '<option value="">No buildings</option>';
      if (buildings.some((b) => b.id === remembered)) select.value = remembered;
      select.addEventListener('change', () => {
        if (select.value) localStorage.setItem('securecam.building', select.value);
        document.dispatchEvent(new CustomEvent('building-change', { detail: select.value }));
      });
    } catch { /* leave the placeholder */ }
  }

  function init() {
    initAccountMenu();
    initBuildings();
    me().then((user) => {
      // An admin still choosing an account has nothing to count yet.
      if (user.isAdmin && user.viewingAsSelf) return;
      poll();
      setInterval(poll, 15_000);
    }).catch(() => {});
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  return { me, setCounts, setHealth, health, getJson };
})();
