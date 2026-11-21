import { api, html, mount, $, debounce, toast, notifyChanged, plural, normalizeBarcode, fmtDate } from '../util.js';
import { setInterceptor } from '../scanner.js';
import { play } from '../audio.js';
import { app } from '../state.js';

const TABS = [['permanent', 'Permanent cases'], ['temporary', 'Temporary boxes'], ['closed', 'Closed'], ['all', 'All']];

export default async function containersView({ el, query, isActive }) {
  let q = '';
  let tab = TABS.some(([k]) => k === query.get('kind')) ? query.get('kind') : 'permanent';
  mount(el, html`
    <div class="page-head">
      <div><h1>Containers</h1><div class="sub">Cases and boxes. <strong>Permanent cases</strong> are the ones you always use (kept in your inventory); <strong>temporary boxes</strong> are one-offs made for a job. Every one has its own barcode.</div></div>
      <div class="actions"><button class="btn" id="new-toggle" type="button">New container</button></div>
    </div>
    <form id="new-container" class="card" hidden style="margin-bottom:16px">
      <h2>New container</h2>
      <div class="form-grid">
        <div class="field wide"><span class="lbl">Type</span>
          <label class="check"><input type="radio" name="kind" value="permanent" checked> <span><strong>Permanent case</strong> — one you always use; stays in your inventory</span></label>
          <label class="check"><input type="radio" name="kind" value="temporary"> <span><strong>Temporary box</strong> — a one-off for a job; just name it and it gets its own barcode</span></label></div>
        <div class="field"><label for="c-barcode">Barcode <span id="c-bc-req">*</span></label><input id="c-barcode" name="barcode" type="text" inputmode="numeric" required placeholder="e.g. 90001 (scan or type)" autocomplete="off"><span class="hint" id="c-bc-hint">You can scan straight into this page.</span></div>
        <div class="field"><label for="c-name">Name <span id="c-name-req">*</span></label><input id="c-name" name="name" type="text" required placeholder="e.g. Flightcase 12 – 16A leads"></div>
        <div class="field"><label for="c-location">Location</label><input id="c-location" name="location" type="text" placeholder="e.g. Warehouse, bay 3"></div>
        <div class="field"><label for="c-weight">Empty weight (kg)</label><input id="c-weight" name="weight_kg" type="number" step="0.01" min="0" placeholder="optional, e.g. 8.5"></div>
        <div class="field"><span class="lbl">Case</span><label class="check"><input type="checkbox" name="is_case"> Holds the same items every time</label><span class="hint">You can then list what belongs in it on its page.</span></div>
        <div class="field wide"><label for="c-notes">Notes</label><textarea id="c-notes" name="notes" rows="2"></textarea></div>
      </div>
      <div id="container-error"></div>
      <div class="form-actions"><button class="btn" type="submit">Create container</button><button class="btn ghost" type="button" id="new-cancel">Cancel</button></div>
    </form>
    <div class="toolbar">
      <div class="tabs" id="container-tabs" style="margin:0"></div>
      <div class="grow"><input type="search" id="container-q" placeholder="Search containers…" aria-label="Search containers"></div>
      <button class="btn secondary small" id="clear-temp" type="button" hidden title="Close temporary boxes that were used on a rental, are now empty and are not on an active rental. They are kept on the Closed tab with what was in them.">Close finished temporary boxes</button>
    </div>
    <div id="container-list"></div>`);

  const form = $('#new-container', el);
  const barcode = $('#c-barcode', el);
  const nameInput = $('#c-name', el);
  const kindNow = () => form.querySelector('[name=kind]:checked').value;
  // A temporary box only needs a name (its barcode is made for it); a permanent case needs both
  const syncKind = () => {
    const temp = kindNow() === 'temporary';
    barcode.required = !temp;
    nameInput.required = !temp;
    $('#c-bc-req', el).textContent = temp ? '(optional)' : '*';
    $('#c-name-req', el).textContent = temp ? '(optional)' : '*';
    barcode.placeholder = temp ? 'leave blank to give it the next new T-number' : 'e.g. 90001 (scan or type)';
    $('#c-bc-hint', el).textContent = temp ? 'Leave it blank and the box gets a T-number that has never been used before.' : 'You can scan straight into this page.';
  };
  form.addEventListener('change', (e) => { if (e.target.name === 'kind') syncKind(); });

  $('#new-toggle', el).addEventListener('click', () => { form.hidden = !form.hidden; if (!form.hidden) barcode.focus(); });
  $('#new-cancel', el).addEventListener('click', () => { form.hidden = true; });

  // While the "new container" form is open, a scan fills the barcode field.
  setInterceptor(async (code) => {
    if (form.hidden) return false;
    barcode.value = normalizeBarcode(code, app.meta.barcodeDigits);
    play('lookup');
    nameInput.focus();
    return true;
  });

  // Typing the code by hand and tabbing/clicking away gets it normalized too (e.g. a 6-digit QR code becomes
  // the 5-digit barcode the system uses).
  barcode.addEventListener('blur', () => {
    const code = normalizeBarcode(barcode.value.trim(), app.meta.barcodeDigits);
    if (code !== barcode.value) barcode.value = code;
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const c = await api.post('/api/containers', Object.fromEntries(new FormData(form)));
      toast(`${c.kind === 'temporary' ? 'Temporary box' : 'Container'} "${c.name}" created (${c.barcode})`, 'ok');
      notifyChanged();
      location.hash = `#/containers/${c.id}`;
    } catch (err) {
      mount($('#container-error', el), html`<div class="error-box" style="margin-top:12px">${err.message}</div>`);
    }
  });

  async function load() {
    const all = await api.get('/api/containers?closed=1' + (q ? `&q=${encodeURIComponent(q)}` : ''));
    if (!isActive()) return;
    // closed boxes only show on their own tab (and under All)
    const tabOf = (c) => (c.closed_at ? 'closed' : c.kind);
    const counts = { all: all.length, permanent: 0, temporary: 0, closed: 0 };
    all.forEach((c) => { counts[tabOf(c)]++; });
    const list = tab === 'all' ? all : all.filter((c) => tabOf(c) === tab);
    mount($('#container-tabs', el), html`${TABS.map(([k, l]) => html`<button class="tab" type="button" data-tab="${k}" aria-pressed="${String(tab === k)}">${l}<span class="count">${counts[k]}</span></button>`)}`);
    $('#clear-temp', el).hidden = tab !== 'temporary' && tab !== 'all' || !counts.temporary;
    const emptyText = q ? 'No containers match.'
      : tab === 'temporary' ? 'No temporary boxes. Make one from “New container”, or from a rental’s Cases panel.'
      : tab === 'closed' ? 'No closed boxes. Close a temporary box from its page once its job is done; it stays here with what was in it.'
      : 'No containers yet. Click “New container” and scan its barcode.';
    mount($('#container-list', el), list.length ? html`<div class="table-wrap cards containers-table"><table class="data">
      <thead><tr><th>Name</th><th>Barcode</th><th>Location</th><th class="num">Items</th><th>Now</th></tr></thead>
      <tbody>${list.map((c) => html`<tr class="clickable" data-id="${c.id}">
        <td><a href="#/containers/${c.id}"><strong>${c.name}</strong></a>${c.is_case ? html` <span class="badge st-rental"><span class="ico">▣</span>Case</span>` : ''}${c.closed_at ? html` <span class="badge pat-na"><span class="ico">✓</span>Closed</span>` : c.kind === 'temporary' ? html` <span class="badge st-temp"><span class="ico">◷</span>Temporary</span>` : ''}</td>
        <td class="barcode">${c.barcode}</td><td>${c.location || ''}</td><td class="num">${c.item_count}</td>
        <td>${c.closed_at ? html`<span class="muted">Closed ${fmtDate(c.closed_at)}</span>` : c.out_rental_id ? html`<span class="badge st-rental"><span class="ico">➜</span>Out</span> <a href="#/rentals/${c.out_rental_id}">${c.out_rental_name}</a>` : html`<span class="muted">Here</span>`}</td></tr>`)}</tbody></table></div>`
      : html`<div class="card"><div class="empty">${emptyText}</div></div>`);
  }
  el.onclick = async (e) => {
    const t = e.target.closest('[data-tab]');
    if (t) { tab = t.dataset.tab; load(); return; }
    if (e.target.closest('#clear-temp')) {
      if (!confirm('Close every temporary box that was used on a rental, is now empty and is not on an active rental? They move to the Closed tab and their numbers are never used again.')) return;
      try {
        const { removed } = await api.post('/api/containers/clear-temporary');
        toast(removed ? `Closed ${plural(removed, 'temporary box', 'temporary boxes')}` : 'No finished temporary boxes to close', removed ? 'ok' : 'info');
        notifyChanged();
      } catch (err) { toast(err.message, 'error', 5000); }
      return;
    }
    const row = e.target.closest('tr[data-id]');
    if (row && !e.target.closest('a')) location.hash = `#/containers/${row.dataset.id}`;
  };
  $('#container-q', el).addEventListener('input', debounce((e) => { q = e.target.value.trim(); load(); }, 220));

  await load();
  return { refresh: load, destroy() { el.onclick = null; } };
}
