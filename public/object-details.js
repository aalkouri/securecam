// Shared pop-up for detected objects and recent sightings. Loaded by both the
// camera page and the Detections page so an object can be inspected from either.
(function () {
  let dialog = null;
  let request = 0;

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[c]);
  }
  const when = (iso) => (window.ui ? ui.when(iso) : (iso ? new Date(iso).toLocaleString() : '—'));
  const sure = (n) => (window.ui ? ui.sure(n) : `${Math.round((Number(n) || 0) * 100)}%`);
  const snapshot = (name) => (name ? `/api/snapshots/${encodeURIComponent(name)}` : '');
  const field = (label, value) => `<div class="detail-field"><dt>${esc(label)}</dt><dd>${esc(value || '—')}</dd></div>`;

  const detailsPath = id => `/api/objects/${encodeURIComponent(id)}/details`;

  function ensureDialog() {
    if (dialog) return dialog;
    dialog = document.createElement('dialog');
    dialog.className = 'object-details-dialog';
    dialog.addEventListener('click', (e) => {
      if (e.target === dialog) dialog.close();
      if (e.target.closest('[data-details-close]')) dialog.close();
    });
    document.body.appendChild(dialog);
    return dialog;
  }

  function render(data) {
    const o = data.object;
    const vehicle = ['car', 'truck', 'bus', 'motorcycle', 'bicycle'].includes(o.kind);
    const sightings = data.sightings || [];
    const events = data.events || [];
    const sightingHtml = sightings.length
      ? sightings.map((s) => `
          <article class="detail-sighting">
            ${o.kind === 'person' && !o.faceless ? `<button type="button" class="separate-face"
              data-separate="${s.id}" title="Move to Needs review"
              aria-label="Remove sighting from ${esc(o.name)}, ${esc(s.cameraName)}, ${esc(when(s.seenAt))}">×</button>` : ''}
            ${s.snapshot ? `<img src="${snapshot(s.snapshot)}" alt="Sighting">` : '<div class="no-image">No snapshot</div>'}
            <div class="hint">${esc(s.cameraName)} · ${when(s.seenAt)}</div>
            <div class="hint">${sure(s.confidence)}${s.archived ? ' · archived' : ''}</div>
          </article>`).join('')
      : '<p class="hint">No sightings recorded yet.</p>';
    const eventHtml = events.length
      ? `<ul>${events.map((e) => `<li><span class="hint">${when(e.seenAt)}</span> ${esc(e.kind)}: ${esc(e.value || '—')}${e.cameraName ? ` <span class="hint">(${esc(e.cameraName)})</span>` : ''}</li>`).join('')}</ul>`
      : '<p class="hint">No detail changes have been recorded for this object.</p>';
    return `
      <div class="details-panel">
        <div class="details-bar">
          <div>
            <strong>${esc(o.name)}</strong>
            <span class="identifier">${esc(o.identifier)}</span>
            <span class="detail-chip">${esc(o.kind)}</span>
            ${o.named ? '<span class="detail-chip">Named</span>' : o.needsReview ? '<span class="detail-chip pending">Needs review</span>' : ''}
            ${o.archived ? '<span class="detail-chip archived">Archived</span>' : ''}
          </div>
          <button type="button" class="icon" data-details-close title="Close" aria-label="Close">✕</button>
        </div>
        <div class="correction-status" role="status">${data.reviewId
          ? `Moved to Needs review. <a href="/detections.html?review=${encodeURIComponent(data.reviewId)}">Name separately</a>` : ''}</div>
        <div class="details-body">
          <section>
            <h3>Tracked details</h3>
            <dl class="detail-list">
              ${o.kind !== 'person' ? field('Color', o.color) : ''}
              ${vehicle ? field('Vehicle type', o.vehicleType) + field('Make', o.make)
                + field('Model', o.model) + field('License plate', o.licensePlate) : ''}
              <div class="detail-field detail-notes">
                <dt id="notes-label">Notes</dt>
                <dd>
                  <div class="notes-output">
                    <span>${esc(o.notes || '—')}</span>
                    <button type="button" class="linkish" data-edit-notes aria-label="edit notes">edit</button>
                  </div>
                  <form class="notes-editor hidden">
                    <textarea aria-labelledby="notes-label" maxlength="240" rows="3"></textarea>
                    <p class="notes-error" role="alert"></p>
                    <div class="notes-actions">
                      <span class="hint"></span>
                      <button type="button" data-cancel-notes>Cancel</button>
                      <button type="submit" class="primary">Save</button>
                    </div>
                  </form>
                </dd>
              </div>
              ${field('First seen', when(o.firstSeen))}
              ${field('Last seen', when(o.lastSeen))}
              ${field('Sightings', String(o.sightings))}
              ${field('Latest camera', o.latestCamera)}
              ${field('Action', o.action)}
              ${field('Details updated', when(o.detailsUpdatedAt))}
            </dl>
          </section>
          <section>
            <h3>Recent sightings (${sightings.length})</h3>
            <div class="detail-sightings">${sightingHtml}</div>
          </section>
          <section>
            <h3>Detail & archive history (${events.length})</h3>
            ${eventHtml}
          </section>
        </div>
        <div class="details-bar details-footer">
          <a class="card-btn" href="/detections.html?object=${encodeURIComponent(o.id)}">Open on People &amp; vehicles</a>
          <button type="button" data-details-close>Close</button>
        </div>
      </div>`;
  }

  function showDetails(data) {
    const scroll = dialog.querySelector('.details-body')?.scrollTop || 0;
    dialog.innerHTML = render(data);
    dialog.querySelector('.details-body').scrollTop = scroll;
    const output = dialog.querySelector('.notes-output');
    const edit = output.querySelector('[data-edit-notes]');
    const form = dialog.querySelector('.notes-editor');
    const notes = form.querySelector('textarea');
    const removeButtons = dialog.querySelectorAll('[data-separate]');
    const status = dialog.querySelector('.correction-status');
    for (const button of removeButtons) {
      button.addEventListener('click', async () => {
        if (!window.confirm(`Remove this sighting from ${data.object.name}? It will move to Needs review so you can name the person separately. SecureCam will use this correction for future matches.`)) return;
        for (const other of removeButtons) other.disabled = true;
        edit.disabled = true;
        status.textContent = 'Moving sighting to Needs review…';
        try {
          const saved = await nav.getJson(`/api/objects/${encodeURIComponent(data.object.id)}/sightings/${button.dataset.separate}/separate`, { method: 'POST' });
          document.dispatchEvent(new CustomEvent('face-separated', { detail: saved }));
          if (dialog.open && button.isConnected) showDetails(saved);
        } catch (err) {
          for (const other of removeButtons) other.disabled = false;
          edit.disabled = false;
          status.textContent = err.message;
        }
      });
    }
    const error = form.querySelector('.notes-error');
    const count = () => { form.querySelector('.hint').textContent = `${notes.value.length} / ${notes.maxLength}`; };
    notes.addEventListener('input', count);
    function setEditing(editing) {
      for (const button of removeButtons) button.disabled = editing;
      output.classList.toggle('hidden', editing);
      form.classList.toggle('hidden', !editing);
      notes.value = data.object.notes || '';
      error.textContent = '';
      count();
      if (editing) notes.focus();
      else edit.focus();
    }
    edit.addEventListener('click', () => setEditing(true));
    form.querySelector('[data-cancel-notes]').addEventListener('click', () => setEditing(false));
    form.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setEditing(false);
    });
    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (notes.disabled) return;
      error.textContent = '';
      for (const control of form.elements) control.disabled = true;
      try {
        const saved = await nav.getJson(detailsPath(data.object.id), {
          method: 'PATCH', body: JSON.stringify({ notes: notes.value }),
        });
        document.dispatchEvent(new CustomEvent('object-details-saved', { detail: saved }));
        // The user may already have closed this popup or opened another.
        if (!dialog.open || !form.isConnected) return;
        showDetails({ ...saved, reviewId: data.reviewId });
        dialog.querySelector('[data-edit-notes]').focus({ preventScroll: true });
      } catch (err) {
        for (const control of form.elements) control.disabled = false;
        error.textContent = `Could not save notes. ${err.message}`;
      }
    });
  }

  async function openObjectDetails(objectId) {
    if (!objectId) return;
    const token = ++request;
    const box = ensureDialog();
    box.innerHTML = '<div class="details-panel"><p class="hint">Loading object details…</p></div>';
    if (!box.open) box.showModal();
    try {
      const data = await nav.getJson(detailsPath(objectId));
      if (token === request && box.open) showDetails(data);
    } catch (err) {
      if (token !== request || !box.open) return;
      box.innerHTML = `<div class="details-panel"><p class="hint">${esc(err.message)}</p><button type="button" data-details-close>Close</button></div>`;
    }
  }

  window.openObjectDetails = openObjectDetails;
}());
