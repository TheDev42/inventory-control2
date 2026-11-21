import {
  api, html, mount, $, $$, cap, fmtDate, fmtDateTime, fmtWeight, fmtPower, toast, notifyChanged, plural, itemTitle, ends, patBadge, statusBadge, statusLabel,
} from '../util.js';
import { app } from '../state.js';
import { state as scanState, setMode } from '../scanner.js';
import { errorBox, caseOptions, newTempBox } from '../ui.js';
import { createPicker } from './rentalPicker.js';
import { createRequirementPicker } from './rentalRequirementPicker.js';

// What is this line of the rental right now?
const lineState = (it) => {
  if (it.outcome === 'returned') return 'returned';
  if (it.outcome === 'lost' || it.status === 'lost') return 'lost';
  return 'out';
};

const tempBadge = html`<span class="badge st-temp"><span class="ico">◷</span>Temporary</span>`;

const sumOf = (list, f) => list.reduce((s, it) => s + (it[f] || 0), 0);

// The lines in the order they are listed: a section per category, and in it each item with its pair partner
// straight after it and its accessories (children) indented underneath. Linked kit that has not been scanned onto
// the job yet is slotted in where it belongs as a "ghost" line. An accessory follows its parent into the parent's section.
function arrange(lines, links, missing) {
  const onSheet = new Map(lines.map((it) => [it.id, it]));
  const pairsOf = new Map();
  const kidsOf = new Map();
  const ghostsOf = new Map();
  const hasParent = new Set();
  const add = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };
  for (const l of links) {
    if (!onSheet.has(l.parent_id) || !onSheet.has(l.child_id)) continue;
    if (l.kind === 'pair') { add(pairsOf, l.parent_id, l.child_id); add(pairsOf, l.child_id, l.parent_id); } else { add(kidsOf, l.parent_id, l.child_id); hasParent.add(l.child_id); }
  }
  for (const m of missing) { const by = m.for.find((f) => onSheet.has(f.id)); if (by) add(ghostsOf, by.id, m); }

  const placed = new Set();
  const emit = (start, depth, rows) => {
    const unit = [start]; // the item and everything paired with it
    placed.add(start.id);
    for (let i = 0; i < unit.length; i++) {
      for (const pid of pairsOf.get(unit[i].id) || []) if (!placed.has(pid)) { placed.add(pid); unit.push(onSheet.get(pid)); }
    }
    unit.forEach((it, i) => rows.push({ it, depth, rel: i ? 'pair' : depth ? 'child' : '' }));
    for (const it of unit) for (const g of ghostsOf.get(it.id) || []) if (g.kind === 'pair') rows.push({ ghost: g, depth, rel: 'pair' });
    for (const it of unit) {
      for (const cid of kidsOf.get(it.id) || []) if (!placed.has(cid)) emit(onSheet.get(cid), depth + 1, rows);
      for (const g of ghostsOf.get(it.id) || []) if (g.kind !== 'pair') rows.push({ ghost: g, depth: depth + 1, rel: 'child' });
    }
  };
  const sections = new Map();
  const section = (cat) => { if (!sections.has(cat)) sections.set(cat, []); return sections.get(cat); };
  for (const it of lines) if (!placed.has(it.id) && !hasParent.has(it.id)) emit(it, 0, section(it.category));
  for (const it of lines) if (!placed.has(it.id)) emit(it, 0, section(it.category)); // accessories linked in a loop: nothing to hang them under
  const order = Object.keys(app.meta.catalog);
  const rank = (c) => { const i = order.indexOf(c); return i < 0 ? order.length : i; };
  return [...sections.entries()].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b)).map(([category, rows]) => ({ category, rows }));
}

// Where a piece of missing linked kit is right now
const whereIs = (m) => (m.status === 'on_rental' ? `out on “${m.rental_name}”` : m.status === 'in_stock' ? 'in stock' : statusLabel(m.status).toLowerCase());

export default async function rentalView({ el, args, isActive }) {
  const id = Number(args[0]);
  let filter = 'all';
  let caseFilter = ''; // '' = every line, 'none' = lines not packed in a case, otherwise a case's container id
  let editing = false;
  let entered = false;
  let picking = false;
  let addingRequirement = false;
  const selected = new Set(); // ticked lines (item ids) waiting for "assign to case"
  let containers = []; // every case and box: both permanent and temporary ones can be chosen
  const picker = createPicker({ rentalId: id, onClose: () => { picking = false; load(); } });
  const reqPicker = createRequirementPicker({ rentalId: id, onClose: () => { addingRequirement = false; load(); } });

  // The bar that appears when lines are ticked. Re-drawn on its own so ticking never re-renders (and scrolls) the page.
  function renderBulk() {
    const host = $('#bulk-host', el);
    if (!host) return;
    const n = selected.size;
    mount(host, n ? html`<div class="bulk-bar">
      <span><strong>${n}</strong> selected</span>
      <select id="bulk-case" aria-label="Case to pack the selected lines into">
        <option value="">Choose a case…</option><option value="__none">Take out of any case</option>${caseOptions(containers)}<option value="__new">+ New temporary box…</option>
      </select>
      <button class="btn small" type="button" data-act="bulk-assign">Assign to case</button>
      <button class="btn ghost small" type="button" data-act="bulk-clear">Clear</button>
    </div>` : html``);
    const all = $('#ln-all', el);
    if (all) {
      const boxes = $$('.ln-check', el);
      const on = boxes.filter((b) => b.checked).length;
      all.checked = boxes.length > 0 && on === boxes.length;
      all.indeterminate = on > 0 && on < boxes.length;
    }
  }

  async function load() {
    let d;
    try { [d, containers] = await Promise.all([api.get(`/api/rentals/${id}`), api.get('/api/containers')]); } catch (err) { if (isActive()) mount(el, errorBox(err)); return; }
    if (!isActive()) return;
    const { rental: r, items, cases, requirements: reqs, links = [], missing = [] } = d;
    const active = r.status === 'active';
    const ended = active && !!r.ended_at; // still active, but kit can only come back
    const open = active && !ended; // kit can still go out on it

    // Opening an active rental puts the scanner into "scan OUT" for it (once), so scanning just works.
    // One that has ended only takes kit back, so it gets Return instead.
    if (open && !entered) { setMode('out', { rentalId: id }); }
    if (ended && !entered) { setMode('return'); }
    entered = true;

    const counts = { all: items.length, out: 0, returned: 0, lost: 0 };
    items.forEach((it) => { counts[lineState(it)]++; });
    // forget ticks for lines that are no longer out, and a case filter for a case that is no longer on the rental
    const outIds = new Set(items.filter((it) => lineState(it) === 'out').map((it) => it.id));
    for (const n of [...selected]) if (!outIds.has(n)) selected.delete(n);
    if (caseFilter !== '' && caseFilter !== 'none' && !cases.some((c) => String(c.container_id) === caseFilter)) caseFilter = '';

    const byState = filter === 'all' ? items : items.filter((it) => lineState(it) === filter);
    const shown = byState.filter((it) => caseFilter === '' || (caseFilter === 'none' ? !it.case_id : it.case_id === Number(caseFilter)));
    const noCase = items.filter((it) => !it.case_id).length;
    const overdue = active && r.end_date && r.end_date < app.meta.today;
    const scanningHere = scanState.rentalId === id;
    const spare = containers.filter((c) => !cases.some((x) => x.container_id === c.id)); // cases not yet on this rental
    // Job totals: everything on the sheet that hasn't come back yet (all of it, while packing)
    const onJob = items.filter((it) => lineState(it) === 'out');
    const weight = sumOf(onJob, 'weight_kg');
    const power = sumOf(onJob, 'power_w');
    const unweighed = onJob.filter((it) => it.weight_kg == null).length;
    const sections = arrange(shown, links, filter === 'all' || filter === 'out' ? missing : []);

    const lineRow = ({ it, depth, rel }) => {
      const st = lineState(it);
      return html`<tr class="${st === 'lost' ? 'is-lost' : ''} ${depth ? 'ln-nested' : ''}">
            <td class="ck">${open && st === 'out' ? html`<input type="checkbox" class="ln-check" data-item="${it.id}" ${selected.has(it.id) ? 'checked' : ''} aria-label="Tick ${it.barcode}">` : ''}</td>
            <td class="ln-bc" style="--depth:${depth}">${rel ? html`<span class="link-mark" title="${rel === 'pair' ? 'Paired with the item above: both are needed' : 'Accessory of the item above'}">${rel === 'pair' ? '⇄' : '↳'}</span>` : ''}<a class="barcode" href="#/items/${it.id}">${it.barcode}</a></td>
            <td><div class="cell-main"><a class="plain-link" href="#/products/${it.product_key}">${itemTitle(it)}</a></div>${it.name ? html`<div class="cell-sub">${it.name}</div>` : ''}</td>
            <td>${ends(it)}</td>
            <td>${patBadge(it.pat_status)}</td>
            <td>${st === 'returned' ? html`<span class="badge st-stock"><span class="ico">✓</span>Returned</span><div class="cell-sub">${fmtDateTime(it.returned_at)}</div>`
              : html`${st === 'lost' ? statusBadge('lost') : statusBadge('on_rental')}<div class="cell-sub">since ${fmtDateTime(it.added_at)}</div>`}</td>
            <td>${open && st === 'out'
              ? html`<select class="case-select" data-case-for="${it.id}" aria-label="Case for ${it.barcode}"><option value="">— none —</option>${caseOptions(containers, it.case_id)}<option value="__new">+ New temporary box…</option></select>`
              : it.case_name ? html`${it.case_name}${it.case_kind === 'temporary' ? html` <span class="muted small-text">(temp)</span>` : ''}` : ''}</td>
            <td class="nowrap right">${st === 'out' ? html`<button class="btn secondary small" data-return="${it.id}">Return</button> <button class="btn ghost small" data-remove="${it.id}" title="Take it off this rental (undo a mistaken scan)">Remove</button>`
              : st === 'lost' && it.outcome === null ? html`<button class="btn secondary small" data-return="${it.id}">Found</button>` : ''}</td>
          </tr>`;
    };
    // A child category the job still needs more of: "any 2 × IEC lead", with a button that adds that many from stock
    const addKindButton = (m) => (m.stock_ids.length
      ? html`<button class="btn secondary small" type="button" data-add-ids="${m.stock_ids.join(',')}" title="Adds ${plural(m.stock_ids.length, 'in-stock item')} of this kind">Add ${m.stock_ids.length} to job</button>` : '');
    const kindGhostRow = ({ ghost: m, depth }) => html`<tr class="ln-ghost ${depth ? 'ln-nested' : ''}">
            <td class="ck"></td>
            <td class="ln-bc" style="--depth:${depth}"><span class="link-mark" aria-hidden="true">↳</span><span class="muted">any ${m.short} ×</span></td>
            <td><div class="cell-main"><a class="plain-link" href="#/products/${m.kind_key}">${m.label}</a></div>${m.details ? html`<div class="cell-sub">${m.details}</div>` : ''}</td>
            <td><span class="badge pat-soon"><span class="ico">▲</span>Not scanned onto this job</span><div class="cell-sub">Child category · ${m.have} of ${m.needed} on the job · ${m.available} in stock</div></td>
            <td></td><td></td><td></td>
            <td class="nowrap right">${addKindButton(m)}</td>
          </tr>`;
    // Linked kit that should be on the job but isn't: a greyed line where it belongs, with a quick way to add it
    const ghostRow = (row) => (row.ghost.kind === 'kind' ? kindGhostRow(row) : html`<tr class="ln-ghost ${row.depth ? 'ln-nested' : ''}">
            <td class="ck"></td>
            <td class="ln-bc" style="--depth:${row.depth}"><span class="link-mark" aria-hidden="true">${row.rel === 'pair' ? '⇄' : '↳'}</span><a class="barcode" href="#/items/${row.ghost.id}">${row.ghost.barcode}</a></td>
            <td><div class="cell-main">${itemTitle(row.ghost)}</div>${row.ghost.name ? html`<div class="cell-sub">${row.ghost.name}</div>` : ''}</td>
            <td><span class="badge pat-soon"><span class="ico">▲</span>Not scanned onto this job</span><div class="cell-sub">${row.rel === 'pair' ? 'Its pair' : 'Accessory'} · ${whereIs(row.ghost)}</div></td>
            <td></td><td></td><td></td>
            <td class="nowrap right">${row.ghost.status === 'in_stock' ? html`<button class="btn secondary small" data-add-linked="${row.ghost.id}">Add to job</button>` : ''}</td>
          </tr>`);

    mount(el, html`
      <div class="crumbs"><a href="#/rentals">Rentals</a> / ${r.job_number ? html`${r.job_number} · ` : ''}${r.name}</div>
      <div class="page-head">
        <div>
          <h1>${r.job_number ? html`<span class="mono">${r.job_number}</span> · ` : ''}${r.name} ${active ? '' : html`<span class="badge pat-na" style="vertical-align:middle"><span class="ico">✓</span>Completed</span>`}${ended ? html`<span class="badge st-dis" style="vertical-align:middle"><span class="ico">■</span>Ended</span>` : ''}</h1>
          <div class="sub">${r.customer ? html`${r.customer} · ` : ''}${r.start_date ? fmtDate(r.start_date) : 'no start date'} → ${r.end_date ? fmtDate(r.end_date) : 'no end date'}
            ${overdue ? html` <span class="badge pat-bad"><span class="ico">✕</span>Past end date</span>` : ''}</div>
          <div class="job-totals" title="Everything on this job that has not come back yet">
            <span class="job-total"><span class="lbl">Total weight</span><strong>${fmtWeight(weight)}</strong>${unweighed ? html`<span class="muted small-text">${unweighed} with no weight recorded</span>` : ''}</span>
            <span class="job-total"><span class="lbl">Power consumption</span><strong>${fmtPower(power)}</strong>${power ? html`<span class="muted small-text">≈ ${(power / 230).toFixed(1)} A at 230 V</span>` : ''}</span>
          </div>
          ${r.notes ? html`<div class="muted" style="margin-top:6px;white-space:pre-wrap">${r.notes}</div>` : ''}
        </div>
        <div class="actions">
          ${open ? html`<button class="btn" data-act="pick" aria-pressed="${String(picking)}" title="Pick items from the in-stock list instead of scanning">${picking ? 'Hide item picker' : 'Add items'}</button>` : ''}
          <a class="btn secondary" data-pdf href="/api/rentals/${id}/pdf" target="_blank" rel="noopener" title="INTERNAL copy for staff: barcodes, PAT dates and return tick-boxes. Not for the client.">Internal PDF (staff)</a>
          <a class="btn secondary" data-pdf href="/api/rentals/${id}/client-pdf" target="_blank" rel="noopener" title="CLIENT copy to give the customer: no barcodes or PAT dates, identical items combined into quantities">Client PDF (customer)</a>
          <button class="btn secondary" data-act="edit">Edit details</button>
          ${open ? html`<button class="btn secondary" data-act="end" title="The job is over: nothing more can be scanned onto it, only returned. Its temporary boxes are closed. Nothing is marked lost.">Mark as ended</button>` : ''}
          ${ended ? html`<button class="btn secondary" data-act="resume" title="Lets items go out on this rental again. Boxes that were closed stay closed.">Undo ended</button>` : ''}
          ${active ? html`<button class="btn secondary" data-act="complete" title="Closes the rental. Anything not returned is marked LOST.">Complete rental</button>` : html`<button class="btn secondary" data-act="reopen">Reopen</button>`}
          <button class="btn danger" data-act="delete">Delete</button>
        </div>
      </div>

      ${missing.length ? html`<div class="notice warn linked-warn" role="alert">
        <strong>⚠ Linked kit missing from this job: ${plural(missing.reduce((n, m) => n + (m.kind === 'kind' ? m.short : 1), 0), 'item')}.</strong> These go with something already on it and have not been scanned out yet.
        <ul>${missing.map((m) => m.kind === 'kind' ? html`<li>any <strong>${m.short} ×</strong> <a href="#/products/${m.kind_key}">${m.label}</a>${m.details ? html` <span class="muted small-text">${m.details}</span>` : ''}
          <span class="muted">— child category of ${m.for.map((f, i) => html`${i ? ', ' : ''}<a class="barcode" href="#/items/${f.id}">${f.barcode}</a>`)} · ${m.have} of ${m.needed} on the job · ${m.available} in stock</span>
          ${addKindButton(m)}</li>` : html`<li><a class="barcode" href="#/items/${m.id}">${m.barcode}</a> ${m.name || itemTitle(m)}
          <span class="muted">— ${m.kind === 'pair' ? 'pair of' : 'accessory of'} ${m.for.map((f, i) => html`${i ? ', ' : ''}<a class="barcode" href="#/items/${f.id}">${f.barcode}</a>`)} · ${whereIs(m)}</span>
          ${m.status === 'in_stock' ? html` <button class="btn secondary small" type="button" data-add-linked="${m.id}">Add to job</button>` : ''}</li>`)}</ul>
      </div>` : ''}

      ${editing ? html`<form id="edit-form" class="card" style="margin-bottom:16px">
        <div class="form-grid">
          <div class="field"><label for="e-name">Name *</label><input id="e-name" name="name" type="text" required value="${r.name}"></div>
          <div class="field"><label for="e-customer">Customer</label><input id="e-customer" name="customer" type="text" value="${r.customer || ''}"></div>
          <div class="field"><label for="e-start">Start date</label><input id="e-start" name="start_date" type="date" value="${r.start_date || ''}"></div>
          <div class="field"><label for="e-end">End date</label><input id="e-end" name="end_date" type="date" value="${r.end_date || ''}"></div>
          <div class="field wide"><label for="e-notes">Notes</label><textarea id="e-notes" name="notes" rows="2">${r.notes || ''}</textarea></div>
        </div>
        <div id="edit-error"></div>
        <div class="form-actions"><button class="btn" type="submit">Save</button><button class="btn ghost" type="button" data-act="edit">Cancel</button></div>
      </form>` : ''}

      ${ended ? html`<div class="notice warn"><strong>This rental has ended</strong> (${fmtDateTime(r.ended_at)}). Nothing more can be scanned onto it — items can only come back. Scan each one in <strong>Return</strong> mode, or in <strong>Store</strong> mode to return it and put it straight into a container. ${counts.out ? html`${plural(counts.out, 'item')} still to come back.` : 'Everything is back.'}</div>` : ''}
      ${ended ? '' : active ? html`<div class="notice scan-notice">
        <div class="actions" style="justify-content:space-between">
          <span class="live-note"><span class="live-dot"></span>
            <span>Scanner is live on this page. ${scanningHere && scanState.mode === 'out' ? html`<strong>Scanning items OUT onto this rental.</strong> Scan a case OUT to put it on the rental with everything in it packed into it.`
              : scanningHere && scanState.mode === 'return' ? html`<strong>Scanning items back IN</strong> (returns each item to stock). A case scanned back only marks the <em>case</em> as back: scan every item in it individually.`
              : html`Scanner is currently in <strong>${scanState.mode}</strong> mode.`}</span></span>
          <span class="tabs" style="margin:0">
            <button class="tab" data-scan="out" aria-pressed="${String(scanningHere && scanState.mode === 'out')}">Scan OUT</button>
            <button class="tab" data-scan="return" aria-pressed="${String(scanState.mode === 'return')}">Scan IN (return)</button>
          </span>
        </div></div>` : html`<div class="notice warn">This rental is completed. Reopen it to add more items to it.</div>`}

      ${open && picking ? html`<div id="picker-host" style="margin-bottom:16px"></div>` : ''}

      <div class="kpis">
        <div class="kpi"><div class="label">Items on sheet</div><div class="value">${counts.all}</div></div>
        <div class="kpi"><div class="label"><span class="dot" style="--c:var(--s2)"></span>Still out</div><div class="value">${counts.out}</div></div>
        <div class="kpi"><div class="label"><span class="dot" style="--c:var(--s1)"></span>Returned</div><div class="value">${counts.returned}</div></div>
        <div class="kpi"><div class="label"><span class="dot" style="--c:var(--s5)"></span>Lost</div><div class="value">${counts.lost}</div></div>
      </div>

      ${active || cases.length ? html`<section class="card cases-panel">
        <div class="card-head"><h2>Cases</h2>
          <span class="muted small-text">Organise the shipment: pack lines into cases below. Your permanent cases and temporary boxes can both be used. Adding a case brings everything stored in it onto the rental, and anything scanned into it later follows.${items.length ? ` ${noCase} of ${items.length} not in a case yet.` : ''}</span>
          ${cases.length ? html`<a class="btn secondary small" data-pdf href="/api/rentals/${id}/labels.pdf" target="_blank" rel="noopener" title="Every case's 4 x 6 label in one PDF, one per page, ready to print in one go">Print all ${cases.length > 1 ? `${cases.length} ` : ''}case labels</a>` : ''}</div>
        ${cases.length ? html`<div class="case-list">${cases.map((c) => html`
          <div class="case-row ${caseFilter === String(c.container_id) ? 'on' : ''}">
            <div class="case-main"><a href="#/containers/${c.container_id}"><strong>${c.name}</strong></a> ${c.kind === 'temporary' ? tempBadge : ''} <span class="barcode small-text">${c.barcode}</span></div>
            <div class="case-meta">${plural(c.packed_count, 'item')} packed · ${c.closed_at ? 'box closed' : c.returned_at ? 'case back' : 'with this rental'}</div>
            ${c.ended_contents ? html`<details class="case-ended">
              <summary>In it when the job ended: ${plural(c.ended_contents.length, 'item')}</summary>
              ${c.ended_contents.length ? html`<ul class="case-history-items">${c.ended_contents.map((it) => html`<li><a class="barcode" href="#/items/${it.id}">${it.barcode}</a> ${it.description}</li>`)}</ul>` : html`<div class="muted small-text">It was empty.</div>`}
            </details>` : ''}
            <div class="actions">
              <button class="btn ghost small" type="button" data-case-filter="${c.container_id}">${caseFilter === String(c.container_id) ? 'Show all' : 'Show items'}</button>
              ${active && !c.closed_at ? html`<a class="btn ghost small" href="/api/containers/${c.container_id}/label.pdf" target="_blank" rel="noopener" title="Print this case's 4 x 6 label (contents, client, event and box number filled in from this rental)">Label</a>
              <button class="btn ghost small" type="button" data-case-remove="${c.container_id}" title="Take this case off the rental (its items stay on the rental, just no longer packed in it)">Remove</button>` : ''}
            </div>
          </div>`)}</div>` : html`<div class="muted">No cases on this rental yet. Add one below, or pack lines into a case from the list.</div>`}
        ${open ? html`<div class="inline-form" style="margin-top:12px">
          <select id="case-add" aria-label="Add a case to this rental"><option value="">Add a case…</option>${caseOptions(spare)}</select>
          <button class="btn secondary small" type="button" data-act="case-add">Add case</button>
          <button class="btn secondary small" type="button" data-act="case-new">+ New temporary box</button>
        </div>` : ''}
      </section>` : ''}

      <section class="card req-panel" style="margin-bottom:16px">
        <div class="card-head"><h2>Kit requirements</h2>
          <span class="muted small-text">"N of this kind of item" instead of specific barcodes — packing one just means scanning any N matching items.</span>
          ${open ? html`<button class="btn secondary small" type="button" data-act="add-req">${addingRequirement ? 'Hide' : 'Add by quantity'}</button>` : ''}
        </div>
        ${reqs.length ? html`<div class="req-list">${reqs.map((r) => html`
          <div class="req-row">
            <div class="req-main"><strong>${r.label}</strong>${r.details ? html` <span class="muted small-text">${r.details}</span>` : ''}</div>
            <div class="req-progress">
              <span class="track" role="img" aria-label="${r.fulfilled} of ${r.qty} packed">
                ${r.fulfilled > 0 ? html`<span class="seg-fill" style="--c:var(--s1);flex:${r.fulfilled}"></span>` : ''}
                ${r.qty > r.fulfilled ? html`<span class="seg-fill" style="--c:var(--line-strong);flex:${r.qty - r.fulfilled}"></span>` : ''}
              </span>
              <span class="nowrap small-text">${r.fulfilled} / ${r.qty} packed</span>
            </div>
            ${active ? html`<span class="actions">
              <input type="number" class="req-qty" data-req="${r.id}" min="1" max="999" value="${r.qty}" aria-label="Quantity for ${r.label}">
              <button class="btn ghost small danger" type="button" data-req-remove="${r.id}" title="Remove this kit requirement">Remove</button>
            </span>` : ''}
          </div>`)}</div>` : html`<div class="empty">No kit requirements on this rental.</div>`}
        ${open && addingRequirement ? html`<div id="req-picker-host" style="margin-top:12px"></div>` : ''}
      </section>

      <div class="toolbar">
        <div class="tabs" style="margin:0">${[['all', 'All'], ['out', 'Out'], ['returned', 'Returned'], ['lost', 'Lost']].map(([k, l]) =>
          html`<button class="tab" data-filter="${k}" aria-pressed="${String(filter === k)}">${l}<span class="count">${counts[k]}</span></button>`)}</div>
        <span class="grow"></span>
        ${cases.length ? html`<label class="ctx-field">Case
          <select id="case-filter" aria-label="Show lines in this case">
            <option value="" ${caseFilter === '' ? 'selected' : ''}>All lines</option>
            <option value="none" ${caseFilter === 'none' ? 'selected' : ''}>Not in a case</option>
            ${cases.map((c) => html`<option value="${c.container_id}" ${caseFilter === String(c.container_id) ? 'selected' : ''}>${c.name}</option>`)}
          </select></label>` : ''}
      </div>
      <div id="bulk-host"></div>

      ${shown.length ? html`<div class="table-wrap cards rental-lines"><table class="data">
        <thead><tr><th class="ck">${open && counts.out ? html`<input type="checkbox" id="ln-all" aria-label="Tick every line that is still out">` : ''}</th><th>Barcode</th><th>Item</th><th>Ends</th><th>PAT</th><th>Status</th><th>Case</th><th></th></tr></thead>
        <tbody>${sections.map(({ category, rows }) => {
          const real = rows.filter((row) => row.it).map((row) => row.it);
          const w = sumOf(real, 'weight_kg');
          const p = sumOf(real, 'power_w');
          return html`<tr class="group-row"><td colspan="8">${cap(category)} <span class="muted">· ${plural(real.length, 'item')}${w ? ` · ${fmtWeight(w)}` : ''}${p ? ` · ${fmtPower(p)}` : ''}</span></td></tr>
            ${rows.map((row) => (row.ghost ? ghostRow(row) : lineRow(row)))}`;
        })}</tbody></table></div>`
        : html`<div class="card"><div class="empty">${items.length ? 'Nothing in this view.' : active ? 'No items yet — scan a barcode, or use “Add items” to pick them from the list.' : 'No items were added to this rental.'}</div></div>`}`);

    renderBulk();
    if (open && picking) picker.mount($('#picker-host', el));
    if (open && addingRequirement) reqPicker.mount($('#req-picker-host', el));
  }

  async function run(fn, okMsg) {
    try { await fn(); if (okMsg) toast(okMsg, 'ok'); notifyChanged(); } catch (err) { toast(err.message, 'error', 5000); }
  }

  // Pack lines into a case. `value` is a container id, "__new" (make a temporary box first), or ""/"__none" (take out of any case)
  async function assign(itemIds, value) {
    try {
      let caseId = null;
      if (value === '__new') {
        const box = await newTempBox();
        if (!box) { load(); return; } // cancelled: put the drop-down back
        caseId = box.id;
      } else if (value !== '' && value !== '__none') caseId = Number(value);
      const res = await api.put(`/api/rentals/${id}/case`, { itemIds, caseId });
      itemIds.forEach((n) => selected.delete(n));
      const name = caseId ? containers.find((c) => c.id === caseId)?.name : null;
      if (res.skipped.length) toast(`${res.assigned} packed, ${res.skipped.length} skipped (not out on this rental)`, 'error', 5000);
      else toast(caseId ? `${plural(res.assigned, 'item')} packed into ${name || 'the new box'}` : `${plural(res.assigned, 'item')} taken out of their case`, 'ok');
      notifyChanged();
    } catch (err) { toast(err.message, 'error', 5000); load(); }
  }

  el.onclick = async (e) => {
    const t = e.target;
    // Each press asks for a brand-new PDF (the time in the link stops any older copy being shown instead)
    const pdf = t.closest('a[data-pdf]');
    if (pdf) { pdf.href = `${pdf.getAttribute('href').split('?')[0]}?t=${Date.now()}`; return; }
    const scan = t.closest('[data-scan]');
    if (scan) { setMode(scan.dataset.scan, scan.dataset.scan === 'out' ? { rentalId: id } : {}); load(); return; }
    const f = t.closest('[data-filter]');
    if (f) { filter = f.dataset.filter; load(); return; }
    const cf = t.closest('[data-case-filter]');
    if (cf) { caseFilter = caseFilter === cf.dataset.caseFilter ? '' : cf.dataset.caseFilter; load(); return; }
    const cr = t.closest('[data-case-remove]');
    if (cr) {
      if (confirm('Take this case off the rental? Its items stay on the rental, just no longer packed in it.')) {
        run(() => api.del(`/api/rentals/${id}/cases/${cr.dataset.caseRemove}`), 'Case taken off the rental');
      }
      return;
    }
    const ret = t.closest('[data-return]');
    if (ret) { run(() => api.post(`/api/items/${ret.dataset.return}/return`), 'Returned to stock'); return; }
    const addLinked = t.closest('[data-add-linked], [data-add-ids]');
    if (addLinked) {
      try {
        const ids = (addLinked.dataset.addIds || addLinked.dataset.addLinked).split(',').map(Number);
        const res = await api.post(`/api/rentals/${id}/items`, { itemIds: ids });
        if (ids.length > 1 && res.added) { toast(`${plural(res.added, 'item')} added to the job${res.skipped.length ? `, ${res.skipped.length} could not go out` : ''}`, res.skipped.length ? 'info' : 'ok'); notifyChanged(); return; }
        if (res.added) toast(`Added to the job${res.warned ? ' (PAT due or never tested)' : ''}`, res.warned ? 'info' : 'ok');
        else toast(`Not added: ${res.skipped[0]?.reason || 'it cannot go out'}`, 'error', 5000);
        notifyChanged();
      } catch (err) { toast(err.message, 'error', 5000); }
      return;
    }
    const rem = t.closest('[data-remove]');
    if (rem) { run(() => api.del(`/api/rentals/${id}/items/${rem.dataset.remove}`), 'Removed from rental'); return; }
    const reqRemove = t.closest('[data-req-remove]');
    if (reqRemove) {
      if (confirm('Remove this kit requirement?')) run(() => api.del(`/api/rentals/${id}/requirements/${reqRemove.dataset.reqRemove}`), 'Requirement removed');
      return;
    }

    const act = t.closest('[data-act]')?.dataset.act;
    if (act === 'edit') { editing = !editing; load(); }
    else if (act === 'pick') {
      picking = !picking;
      await load();
      if (picking) { $('#picker-host', el)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); picker.focus(); }
    } else if (act === 'add-req') {
      addingRequirement = !addingRequirement;
      await load();
      if (addingRequirement) { $('#req-picker-host', el)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); reqPicker.focus(); }
    } else if (act === 'case-add') {
      const v = $('#case-add', el).value;
      if (!v) { toast('Choose a case to add first', 'info'); return; }
      try {
        const res = await api.post(`/api/rentals/${id}/cases`, { caseId: Number(v) });
        const msg = `Case added to the rental${res.added ? `, with ${plural(res.added, 'item')} stored in it` : ''}`;
        if (res.problems.length) toast(`${msg}. ${res.problems.length} could not go out: ${res.problems.slice(0, 3).join('; ')}${res.problems.length > 3 ? '…' : ''}`, 'error', 8000);
        else toast(msg, 'ok');
        notifyChanged();
      } catch (err) { toast(err.message, 'error', 5000); }
    } else if (act === 'case-new') {
      run(async () => {
        const box = await newTempBox();
        if (box) await api.post(`/api/rentals/${id}/cases`, { caseId: box.id });
      }, 'Temporary box added to the rental');
    } else if (act === 'bulk-assign') {
      const v = $('#bulk-case', el).value;
      if (v === '') { toast('Choose a case first', 'info'); return; }
      assign([...selected], v);
    } else if (act === 'bulk-clear') {
      selected.clear();
      $$('.ln-check', el).forEach((b) => { b.checked = false; });
      renderBulk();
    } else if (act === 'end') {
      const d = await api.get(`/api/rentals/${id}`);
      const boxes = d.cases.filter((c) => c.kind === 'temporary' && !c.closed_at).length;
      if (!confirm(`Mark this rental as ended? Nothing more can be scanned onto it — items can only be returned.${d.cases.length ? ` Every case on it is emptied (what was in each one is kept on this page), so its kit can be scanned back in and repacked.` : ''}${boxes ? ` ${plural(boxes, 'temporary box', 'temporary boxes')} on it will be closed; what is in ${boxes === 1 ? 'it' : 'them'} still has to be scanned back.` : ''} Nothing is marked lost, and the rental stays open until you complete it.`)) return;
      try {
        const res = await api.post(`/api/rentals/${id}/end`);
        if (scanState.mode === 'out' && scanState.rentalId === id) setMode('return', { rentalId: null });
        picking = false; addingRequirement = false;
        toast(`Rental marked as ended${res.emptied ? `. ${plural(res.emptied, 'item')} taken out of ${plural(d.cases.length, 'case')}` : ''}${res.closed_boxes ? `. ${plural(res.closed_boxes, 'temporary box', 'temporary boxes')} closed` : ''}`, 'ok', 5000);
        notifyChanged();
      } catch (err) { toast(err.message, 'error', 5000); }
    } else if (act === 'resume') run(() => api.post(`/api/rentals/${id}/resume`), 'Rental no longer marked as ended');
    else if (act === 'reopen') run(() => api.post(`/api/rentals/${id}/reopen`), 'Rental reopened');
    else if (act === 'complete') {
      const { items } = await api.get(`/api/rentals/${id}`);
      const stillOut = items.filter((it) => lineState(it) === 'out').length;
      const msg = stillOut
        ? `${plural(stillOut, 'item')} ${stillOut === 1 ? 'has' : 'have'} not been returned. Completing this rental will mark ${stillOut === 1 ? 'it' : 'them'} as LOST. Complete the rental?`
        : 'Complete this rental?';
      if (!confirm(msg)) return;
      try {
        const res = await api.post(`/api/rentals/${id}/complete`, { markLost: true });
        if (scanState.mode === 'out' && scanState.rentalId === id) setMode('lookup', { rentalId: null });
        toast(res.marked_lost ? `Rental completed. ${plural(res.marked_lost, 'item')} not returned, marked lost` : 'Rental completed', res.marked_lost ? 'info' : 'ok', res.marked_lost ? 6000 : 3800);
        notifyChanged();
      } catch (err) { toast(err.message, 'error', 5000); }
    } else if (act === 'delete') {
      if (!confirm('Delete this rental? This cannot be undone.')) return;
      try {
        await api.del(`/api/rentals/${id}`);
        toast('Rental deleted', 'ok');
        if (scanState.rentalId === id) setMode('lookup', { rentalId: null });
        notifyChanged();
        location.hash = '#/rentals';
      } catch (err) { toast(err.message, 'error', 5000); }
    }
  };

  el.onchange = (e) => {
    const t = e.target;
    if (t.id === 'case-filter') { caseFilter = t.value; load(); return; }
    if (t.classList.contains('ln-check')) {
      const n = Number(t.dataset.item);
      if (t.checked) selected.add(n); else selected.delete(n);
      renderBulk();
    } else if (t.id === 'ln-all') {
      $$('.ln-check', el).forEach((b) => {
        b.checked = t.checked;
        const n = Number(b.dataset.item);
        if (t.checked) selected.add(n); else selected.delete(n);
      });
      renderBulk();
    } else if (t.dataset.caseFor) {
      assign([Number(t.dataset.caseFor)], t.value);
    } else if (t.classList.contains('req-qty')) {
      const qty = Math.max(1, Math.min(999, Math.floor(Number(t.value)) || 1));
      t.value = qty;
      api.put(`/api/rentals/${id}/requirements/${t.dataset.req}`, { qty })
        .then(() => notifyChanged())
        .catch((err) => { toast(err.message, 'error', 5000); load(); });
    }
  };

  el.onsubmit = async (e) => {
    e.preventDefault();
    if (e.target.id !== 'edit-form') return;
    try {
      await api.put(`/api/rentals/${id}`, Object.fromEntries(new FormData(e.target)));
      editing = false;
      toast('Saved', 'ok');
      notifyChanged();
    } catch (err) { mount($('#edit-error', el), html`<div class="error-box" style="margin-top:12px">${err.message}</div>`); }
  };

  await load();
  return { refresh: load, destroy() { el.onclick = null; el.onchange = null; el.onsubmit = null; } };
}
