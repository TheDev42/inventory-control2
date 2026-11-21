import { api, html, mount, $, cap, toast, notifyChanged, plural, normalizeBarcode, fmtDate, fmtDateTime, itemTitle } from '../util.js';
import { state as scanState, setMode } from '../scanner.js';
import { errorBox, itemsTable } from '../ui.js';
import { app } from '../state.js';

export default async function containerView({ el, args, isActive }) {
  const id = Number(args[0]);
  let editing = false;
  let entered = false;
  let label = null; // the "print label" form's values while it is open (kept here so a refresh never wipes what you typed)
  let addingContent = false; // editing a Case's list of expected contents
  let products = null; // every kind of item, for that list's picker (loaded when it is first opened)

  async function load() {
    let d;
    try { d = await api.get(`/api/containers/${id}`); } catch (err) { if (isActive()) mount(el, errorBox(err)); return; }
    if (!isActive()) return;
    const { container: c, items, onRental, history, closedContents, expected = [], unexpected = [], caseStatus } = d;
    const closed = !!c.closed_at;
    if (!entered) { if (!closed) setMode('store', { containerId: id }); entered = true; }
    const storing = scanState.mode === 'store' && scanState.containerId === id;
    const out = items.filter((i) => i.status === 'on_rental').length;

    mount(el, html`
      <div class="crumbs"><a href="#/containers">Containers</a> / ${c.name}</div>
      <div class="page-head">
        <div>
          <h1>${c.name} ${closed ? html`<span class="badge pat-na" style="vertical-align:middle"><span class="ico">✓</span>Closed</span>` : ''}${c.is_case ? html` <span class="badge st-rental" style="vertical-align:middle"><span class="ico">▣</span>Case</span>` : ''}${c.kind === 'temporary' ? html` <span class="badge st-temp" style="vertical-align:middle"><span class="ico">◷</span>Temporary box</span>` : ''}</h1>
          <div class="sub"><span class="barcode">${c.barcode}</span>${onRental ? html` · <span class="badge st-rental"><span class="ico">➜</span>Out</span> on <a href="#/rentals/${onRental.id}">${onRental.name}</a>` : ''}${c.location ? html` · ${c.location}` : ''}${c.weight_kg != null ? html` · ${c.weight_kg} kg empty` : ''} · ${plural(items.length, 'item')}${out ? ` (${out} out on rental)` : ''}</div>
          ${c.notes ? html`<div class="muted" style="margin-top:6px;white-space:pre-wrap">${c.notes}</div>` : ''}
        </div>
        <div class="actions">
          ${closed ? '' : html`<button class="btn" data-act="label" aria-pressed="${String(!!label)}" title="Print a 4 x 6 inch label for this case: FaderUp logo, barcode and contents">Print label</button>
          <button class="btn secondary" data-act="edit">Edit</button>
          ${items.length ? html`<button class="btn secondary" data-act="empty">Empty container</button>` : ''}
          ${c.kind === 'temporary' ? html`<button class="btn secondary" data-act="close" title="Finished with this box for good: it is kept with a record of what was in it, but can't be used again and its number is never reused">Close box</button>` : ''}`}
          <button class="btn danger" data-act="delete">Delete</button>
        </div>
      </div>

      ${editing ? html`<form id="edit-form" class="card" style="margin-bottom:16px">
        <div class="form-grid">
          <div class="field"><label for="e-barcode">Barcode *</label><input id="e-barcode" name="barcode" type="text" required value="${c.barcode}"></div>
          <div class="field"><label for="e-name">Name *</label><input id="e-name" name="name" type="text" required value="${c.name}"></div>
          <div class="field"><label for="e-kind">Type</label><select id="e-kind" name="kind">
            <option value="permanent" ${c.kind === 'permanent' ? 'selected' : ''}>Permanent case (one you always use)</option>
            <option value="temporary" ${c.kind === 'temporary' ? 'selected' : ''}>Temporary box (a one-off)</option></select></div>
          <div class="field"><label for="e-loc">Location</label><input id="e-loc" name="location" type="text" value="${c.location || ''}"></div>
          <div class="field"><label for="e-weight">Empty weight (kg)</label><input id="e-weight" name="weight_kg" type="number" step="0.01" min="0" value="${c.weight_kg ?? ''}" placeholder="e.g. 8.5">
            <span class="hint">What the case itself weighs. With this set, its label shows the GROSS weight (case + contents) instead of NET.</span></div>
          <div class="field"><span class="lbl">Case</span>
            <label class="check"><input type="checkbox" name="is_case" ${c.is_case ? 'checked' : ''}> This is a Case: it holds the same items every time</label>
            <span class="hint">Lets you list what belongs in it (e.g. 3 plugs, 2 chargers and a remote). Scanning it then shows what should be in it next to what actually is.</span></div>
          <div class="field wide"><label for="e-notes">Notes</label><textarea id="e-notes" name="notes" rows="2">${c.notes || ''}</textarea></div>
        </div>
        <div id="edit-error"></div>
        <div class="form-actions"><button class="btn" type="submit">Save</button><button class="btn ghost" type="button" data-act="edit">Cancel</button></div>
      </form>` : ''}

      ${label ? html`<form id="label-form" class="card" style="margin-bottom:16px" autocomplete="off">
        <div class="card-head"><h2>Print label</h2><span class="muted small-text">4″ × 6″ · FaderUp logo, this case's barcode (${c.barcode}) and its contents</span></div>
        <div class="form-grid">
          <div class="field"><label for="l-client">Client</label><input id="l-client" name="client" type="text" maxlength="60" value="${label.client}"></div>
          <div class="field"><label for="l-event">Event</label><input id="l-event" name="event" type="text" maxlength="60" value="${label.event}"></div>
          <div class="field"><label for="l-date">Date</label><input id="l-date" name="date" type="date" value="${label.date}"></div>
          <div class="field"><label for="l-box">Box no.</label><input id="l-box" name="box" type="text" maxlength="20" placeholder="e.g. 2 of 3" value="${label.box}"></div>
          <div class="field"><label for="l-weight">${label.gross ? 'GROSS' : 'NET'} weight</label><input id="l-weight" name="weight" type="text" maxlength="20" placeholder="e.g. 12.5 kg" value="${label.weight}">
            <span class="hint">Printed above the barcode. ${label.gross ? 'The case\'s own weight plus the weight of each item in it' : 'Added up from the weight of each item in the case (set the case\'s empty weight under Edit to print GROSS instead)'}${label.unweighed ? html` — <strong>${plural(label.unweighed, 'item')} in it ${label.unweighed === 1 ? 'has' : 'have'} no weight set</strong>, so ${label.weight ? 'the real figure is higher' : 'there is nothing to add up yet'}` : ''}. Leave it blank to print no weight.</span></div>
          <div class="field wide"><label for="l-contents">Contents <span class="muted">— one line per kind of item; edit it freely</span></label>
            <textarea id="l-contents" name="contents" rows="8" spellcheck="false">${label.contents}</textarea>
            <div><button class="btn ghost small" type="button" data-act="label-reset">Reset from what is in the case</button></div>
            <span class="hint">Client, event and date are filled in when everything from this case is out on one rental.</span></div>
        </div>
        <div class="form-actions">
          <button class="btn" type="button" data-act="label-open">Open to print</button>
          <button class="btn secondary" type="button" data-act="label-download">Download PDF</button>
          <button class="btn ghost" type="button" data-act="label">Close</button>
        </div>
      </form>` : ''}

      ${closed ? html`<div class="notice warn">Closed ${fmtDateTime(c.closed_at)}. This box can't be scanned, packed or used on a rental again, and its number (${c.barcode}) will never be given to a new box. What was in it is listed below.</div>` : html`<div class="notice">
        <div class="actions" style="justify-content:space-between">
          <span class="live-note"><span class="live-dot"></span>
            <span>${storing ? html`<strong>Scanning items into this container.</strong> Scan a lost or disassembled item to recover it automatically.` : html`Scanner is in <strong>${scanState.mode}</strong> mode.`}</span></span>
          <button class="tab" style="background:var(--surface)" data-scan="store" aria-pressed="${String(storing)}">Scan items into ${c.name}</button>
        </div>
      </div>`}

      ${c.is_case && !closed ? html`<section class="card case-check" style="margin-bottom:16px">
        <div class="card-head"><h2>Expected contents</h2>
          ${!expected.length ? html`<span class="muted small-text">Nothing listed yet — add what belongs in this case below.</span>`
            : caseStatus.complete && !caseStatus.extra ? html`<span class="badge pat-ok"><span class="ico" aria-hidden="true">✓</span>Complete</span>`
            : html`${caseStatus.short ? html`<span class="badge pat-bad"><span class="ico" aria-hidden="true">✕</span>${caseStatus.short} missing</span>` : html`<span class="badge pat-ok"><span class="ico" aria-hidden="true">✓</span>Nothing missing</span>`}
              ${caseStatus.extra ? html`<span class="badge pat-soon"><span class="ico" aria-hidden="true">▲</span>${caseStatus.extra} extra</span>` : ''}`}
          <button class="btn secondary small" type="button" data-act="case-add-toggle" aria-pressed="${String(addingContent)}">${addingContent ? 'Done' : 'Edit list'}</button></div>
        ${expected.length ? html`<div class="table-wrap"><table class="data case-table">
          <thead><tr><th>Item</th><th class="num">Expected</th><th class="num">In the case</th><th></th>${addingContent ? html`<th></th>` : ''}</tr></thead>
          <tbody>${expected.map((x) => html`<tr class="${x.actual < x.qty ? 'case-short' : x.actual > x.qty ? 'case-over' : 'case-ok'}">
            <td><div class="cell-main"><a class="plain-link" href="#/products/${x.kind_key}">${x.label}</a></div><div class="cell-sub">${x.details ? `${x.details} · ` : ''}${cap(x.category)} ${x.type}</div></td>
            <td class="num">${addingContent ? html`<input type="number" class="req-qty-sm" min="1" max="999" value="${x.qty}" data-content-qty="${x.id}" aria-label="How many ${x.label} belong in it">` : x.qty}</td>
            <td class="num"><strong>${x.actual}</strong></td>
            <td>${x.actual === x.qty ? html`<span class="badge pat-ok"><span class="ico" aria-hidden="true">✓</span>OK</span>`
              : x.actual < x.qty ? html`<span class="badge pat-bad"><span class="ico" aria-hidden="true">✕</span>${x.qty - x.actual} missing</span>`
              : html`<span class="badge pat-soon"><span class="ico" aria-hidden="true">▲</span>${x.actual - x.qty} too many</span>`}</td>
            ${addingContent ? html`<td class="right"><button class="btn ghost small" type="button" data-content-remove="${x.id}">Remove</button></td>` : ''}
          </tr>`)}
          ${unexpected.map((u) => html`<tr class="case-over">
            <td><div class="cell-main"><a class="plain-link" href="#/products/${u.kind_key}">${u.label}</a></div><div class="cell-sub">Not on the list · ${u.barcodes.map((b, i) => html`${i ? ', ' : ''}<a class="barcode" href="#/items/${b.id}">${b.barcode}</a>`)}</div></td>
            <td class="num">0</td><td class="num"><strong>${u.count}</strong></td>
            <td><span class="badge pat-soon"><span class="ico" aria-hidden="true">▲</span>Shouldn't be here</span></td>
            ${addingContent ? html`<td class="right"><button class="btn ghost small" type="button" data-content-adopt="${u.kind_key}" data-count="${u.count}" title="Add it to the list of what belongs in this case">Add to list</button></td>` : ''}
          </tr>`)}</tbody></table></div>` : ''}
        ${addingContent ? html`<form id="content-form" class="inline-form" style="margin-top:12px" autocomplete="off">
          <select name="kind_category" aria-label="Category"><option value="">Any category</option>${Object.keys(app.meta.catalog).map((k) => html`<option value="${k}">${cap(k)}</option>`)}</select>
          <select name="kind_type" aria-label="Sub-category"><option value="">Any sub-category</option></select>
          <select name="kind_key" aria-label="Kind of item"><option value="">Loading…</option></select>
          <input name="barcode" type="text" inputmode="numeric" placeholder="or scan one of them" aria-label="Barcode of any item of that kind" style="max-width:170px">
          <label class="ctx-field">Quantity <input name="qty" type="number" min="1" max="999" value="1" class="req-qty-sm" aria-label="How many"></label>
          <button class="btn secondary" type="submit">Add to list</button>
        </form>
        <span class="hint">Choose the kind of item (or scan any one of them into the barcode box) and how many belong in the case. Any item of that kind counts, not one particular barcode.</span>` : ''}
      </section>` : ''}

      ${closed ? html`<div class="card">
        <div class="card-head"><h2>In it when it was closed</h2><span class="muted small-text">${plural(closedContents.length, 'item')}</span></div>
        ${closedContents.length ? html`<div class="table-wrap"><table class="data">
          <thead><tr><th>Barcode</th><th>Item</th></tr></thead>
          <tbody>${closedContents.map((it) => html`<tr><td><a class="barcode" href="#/items/${it.id}">${it.barcode}</a></td><td>${it.description}</td></tr>`)}</tbody></table></div>`
          : html`<div class="empty">It was empty when it was closed.</div>`}
      </div>` : html`<div class="card">
        <div class="card-head"><h2>Contents</h2>
          <span class="muted small-text">Scanning this container's barcode in Scan OUT mode (or adding it to a rental) sends everything in it out on the rental${onRental ? html`. It's on <a href="#/rentals/${onRental.id}">${onRental.name}</a>, so anything you scan into it now goes onto that rental too` : ''}.</span></div>
        ${itemsTable(items, {
          empty: 'Empty — scan items to put them in this container.',
          extraHead: [''],
          extra: (it) => [html`<button class="btn ghost small" data-remove="${it.id}">Remove</button>`],
          rowClass: (it) => (it.status === 'on_rental' ? 'is-out' : ''),
        })}
      </div>`}

      ${history.length ? html`<div class="card" style="margin-top:16px">
        <div class="card-head"><h2>Rentals it has been on</h2><span class="muted small-text">What was packed in it on each job</span></div>
        ${history.map((r) => html`<div class="case-history">
          <div><a href="#/rentals/${r.id}"><strong>${r.job_number ? `${r.job_number} · ` : ''}${r.name}</strong></a>
            <span class="muted small-text">${r.customer ? `${r.customer} · ` : ''}${r.start_date ? fmtDate(r.start_date) : fmtDate(r.added_at)}${r.status === 'completed' ? ' · completed' : ''} · ${plural(r.items.length, 'item')}</span></div>
          ${r.items.length ? html`<ul class="case-history-items">${r.items.map((it) => html`<li><a class="barcode" href="#/items/${it.id}">${it.barcode}</a> ${itemTitle(it)}${it.name ? html` <span class="muted">${it.name}</span>` : ''}${it.outcome === 'lost' ? html` <span class="badge st-lost">Lost</span>` : ''}</li>`)}</ul>` : ''}
        </div>`)}
      </div>` : ''}`);
  }

  async function run(fn, okMsg) {
    try { await fn(); if (okMsg) toast(okMsg, 'ok'); notifyChanged(); } catch (err) { toast(err.message, 'error', 5000); }
  }

  // The Case list picker: category → sub-category → kind of item
  function fillKinds(selectKey) {
    const f = $('#content-form', el);
    if (!f || !products) return;
    const cat = f.kind_category.value;
    const typ = f.kind_type.value;
    const types = [...new Set(products.filter((p) => !cat || p.template.category === cat).map((p) => p.template.type))].sort();
    mount(f.kind_type, html`<option value="">Any sub-category</option>${types.map((t) => html`<option value="${t}" ${t === typ ? 'selected' : ''}>${cap(t)}</option>`)}`);
    const list = products.filter((p) => (!cat || p.template.category === cat) && (!f.kind_type.value || p.template.type === f.kind_type.value));
    mount(f.kind_key, html`<option value="">${list.length ? 'Choose the kind of item…' : 'No items here'}</option>${list.map((p) => html`<option value="${p.key}" ${p.key === selectKey ? 'selected' : ''}>${p.label}${p.details ? ` · ${p.details}` : ''}</option>`)}`);
  }
  async function showContentForm() {
    await load();
    if (!addingContent) return;
    if (!products) {
      try { products = (await api.get('/api/products')).filter((p) => p.counts.total > 0); } catch (err) { toast(err.message, 'error', 5000); return; }
    }
    fillKinds();
  }

  el.onclick = async (e) => {
    const t = e.target;
    if (t.closest('[data-scan]')) { setMode('store', { containerId: id }); load(); return; }
    const rem = t.closest('[data-remove]');
    if (rem) { run(() => api.post(`/api/items/${rem.dataset.remove}/unstore`), 'Removed from container'); return; }
    const contentRemove = t.closest('[data-content-remove]');
    if (contentRemove) { run(() => api.del(`/api/containers/${id}/contents/${contentRemove.dataset.contentRemove}`), 'Taken off the list'); return; }
    const adopt = t.closest('[data-content-adopt]');
    if (adopt) { run(() => api.post(`/api/containers/${id}/contents`, { kindKey: adopt.dataset.contentAdopt, qty: Number(adopt.dataset.count) }), 'Added to the list'); return; }
    const act = t.closest('[data-act]')?.dataset.act;
    if (act === 'case-add-toggle') { addingContent = !addingContent; showContentForm(); return; }
    if (act === 'edit') { editing = !editing; load(); }
    else if (act === 'label') {
      if (label) { label = null; load(); return; }
      try { label = await api.get(`/api/containers/${id}/label-defaults`); } catch (err) { toast(err.message, 'error', 5000); return; }
      await load();
      $('#l-box', el)?.focus();
    } else if (act === 'label-reset') {
      try {
        const fresh = await api.get(`/api/containers/${id}/label-defaults`);
        label.contents = fresh.contents;
        label.weight = fresh.weight;
        $('#l-contents', el).value = label.contents;
        $('#l-weight', el).value = label.weight;
      } catch (err) { toast(err.message, 'error', 5000); }
    } else if (act === 'label-open' || act === 'label-download') {
      const p = new URLSearchParams({ client: label.client, event: label.event, date: label.date, box: label.box, weight: label.weight, gross: label.gross ? '1' : '0', contents: label.contents });
      if (act === 'label-download') {
        p.set('download', '1');
        const a = document.createElement('a');
        a.href = `/api/containers/${id}/label.pdf?${p}`;
        document.body.appendChild(a);
        a.click();
        a.remove();
      } else window.open(`/api/containers/${id}/label.pdf?${p}`, '_blank');
    } else if (act === 'close') {
      if (!confirm('Close this temporary box for good? Anything still in it goes back to loose stock (it is written down here first). The box stays on the Closed tab with its history, but can never be used again and its number is not reused.')) return;
      try {
        await api.post(`/api/containers/${id}/close`);
        toast('Box closed', 'ok');
        if (scanState.containerId === id) setMode('lookup', { containerId: null });
        notifyChanged();
      } catch (err) { toast(err.message, 'error', 6000); }
    } else if (act === 'empty') {
      if (confirm('Take every item out of this container? (They stay in inventory.)')) run(() => api.post(`/api/containers/${id}/empty`), 'Container emptied');
    } else if (act === 'delete') {
      if (!confirm('Delete this container? Its items stay in inventory but will no longer be in a container.')) return;
      try {
        await api.del(`/api/containers/${id}`);
        toast('Container deleted', 'ok');
        if (scanState.containerId === id) setMode('lookup', { containerId: null });
        notifyChanged();
        location.hash = '#/containers';
      } catch (err) { toast(err.message, 'error', 5000); }
    }
  };
  // keep the label form's values in memory as you type
  el.oninput = (e) => { if (label && e.target.form?.id === 'label-form') label[e.target.name] = e.target.value; };
  // Typing the barcode by hand and tabbing/clicking away normalizes it (e.g. a 6-digit QR code becomes the
  // 5-digit barcode the system uses). focusout (not blur) so this delegated listener sees it.
  el.onfocusout = (e) => {
    if (e.target.id !== 'e-barcode') return;
    const code = normalizeBarcode(e.target.value.trim(), app.meta.barcodeDigits);
    if (code !== e.target.value) e.target.value = code;
  };
  el.onchange = (e) => {
    const t = e.target;
    if (t.form?.id === 'content-form' && t.name === 'kind_category') { t.form.kind_type.value = ''; fillKinds(); }
    else if (t.form?.id === 'content-form' && t.name === 'kind_type') fillKinds();
    else if (t.dataset.contentQty) {
      const qty = Math.max(1, Math.min(999, Math.floor(Number(t.value)) || 1));
      run(() => api.put(`/api/containers/${id}/contents/${t.dataset.contentQty}`, { qty }), 'Quantity changed');
    }
  };
  // A scanner presses Enter after the code: in the list's barcode box that adds its kind rather than submitting twice
  el.onkeydown = (e) => {
    if (e.key === 'Enter' && e.target.form?.id === 'content-form' && e.target.name === 'barcode') { e.preventDefault(); e.target.form.requestSubmit(); }
  };
  el.onsubmit = async (e) => {
    e.preventDefault();
    if (e.target.id === 'content-form') {
      const f = e.target;
      const kindKey = f.kind_key.value;
      const barcode = f.barcode.value.trim();
      if (!kindKey && !barcode) { toast('Choose a kind of item, or scan one of its barcodes', 'error'); return; }
      run(() => api.post(`/api/containers/${id}/contents`, { kindKey: kindKey || undefined, barcode: kindKey ? undefined : barcode, qty: f.qty.value }), 'Added to the list')
        .then(() => $('#content-form [name=barcode]', el)?.focus());
      return;
    }
    if (e.target.id !== 'edit-form') return;
    try {
      await api.put(`/api/containers/${id}`, { ...Object.fromEntries(new FormData(e.target)), is_case: e.target.is_case.checked ? 1 : 0 });
      editing = false;
      toast('Saved', 'ok');
      notifyChanged();
    } catch (err) { mount($('#edit-error', el), html`<div class="error-box" style="margin-top:12px">${err.message}</div>`); }
  };

  await load();
  // a refresh redraws the list picker, so its kinds are put back each time
  const refresh = async () => { await load(); if (addingContent && products) fillKinds(); };
  return { refresh, destroy() { el.onclick = null; el.onsubmit = null; el.oninput = null; el.onfocusout = null; el.onchange = null; el.onkeydown = null; } };
}
