import { api, html, mount, $, cap, debounce, fmtDate, fmtDateTime, plural, toast, notifyChanged } from '../util.js';
import { errorBox, squareDataUrl } from '../ui.js';

/* Admin side of the public hire site (the one on port 90).
   Three jobs: set the look (logo), arrange and caption the catalogue, and look back over the bookings
   that have come in. The catalogue itself is the inventory, so there is nothing here to keep in step —
   a booking becomes a real active rental the instant it's submitted, so there's nothing left to
   accept or decline either; this is just its history. */

const PLACEHOLDER = html`<div class="ph"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7l9-4 9 4-9 4-9-4z"/><path d="M3 12l9 4 9-4"/><path d="M3 17l9 4 9-4"/></svg></div>`;

// A logo keeps its own proportions (scaled to fit) rather than being cropped square like a tile photo.
async function fitDataUrl(file, maxW = 640, maxH = 200) {
  if (!file.type.startsWith('image/')) throw new Error('That file is not a picture');
  if (file.size > 25 * 1024 * 1024) throw new Error('That picture is too big to work with (25 MB max)');
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, maxW / bmp.width, maxH / bmp.height);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close?.();
  let url = canvas.toDataURL('image/webp', 0.9);
  if (!url.startsWith('data:image/webp')) url = canvas.toDataURL('image/png');
  if (url.length > 2_600_000) throw new Error('That picture will not compress small enough — try a smaller one');
  return url;
}

export default async function hireView({ el, query, isActive }) {
  let tab = query.get('tab') === 'bookings' ? 'bookings' : 'pictures';
  let catalogue = null;
  let hasLogo = false;
  let bookings = null;
  let viewing = null; // the booking being read, or null for the list
  let q = '';
  let reordering = false;
  let combining = false; // ticking items to show as one on the site
  let comboName = '';
  let bundling = false; // ticking items (with how many of each) to hire as one multi-part item
  let bundleName = '';
  const parts = new Map(); // key -> how many of it make up one multi-part item, while bundling
  const memberText = (m) => `${m.qty ? `${m.qty} × ` : ''}${m.label}`;
  const ticked = new Set(); // keys of the items ticked while combining
  const open = new Set(); // which tile editors are expanded

  mount(el, html`
    <div class="page-head">
      <div><h1>Hire site</h1><div class="sub">The customer-facing site on port 90: its logo, what's listed on it and how it's arranged, and the bookings it has sent in.</div></div>
    </div>
    <div class="tabs" id="hire-tabs"></div>
    <div id="hire-body"><div class="empty">Loading…</div></div>`);

  const newToday = (list) => (list || []).filter((r) => r.created_at?.slice(0, 10) === new Date().toISOString().slice(0, 10)).length;
  const paintTabs = () => mount($('#hire-tabs', el), html`
    <button class="tab" type="button" data-tab="pictures" aria-pressed="${tab === 'pictures'}">Pictures &amp; wording</button>
    <button class="tab" type="button" data-tab="bookings" aria-pressed="${tab === 'bookings'}">Bookings${newToday(bookings) ? html`<span class="count">${newToday(bookings)} today</span>` : ''}</button>`);

  /* ---------- look & feel: logo ---------- */
  function renderLook() {
    return html`<section class="card" style="margin-bottom:20px">
      <div class="card-head"><h2>Logo</h2></div>
      <div class="hire-logo-row">
        <div class="hire-logo-preview">${hasLogo ? html`<img src="/api/hire/img/site/logo?v=${Date.now()}" alt="Current logo">` : html`<span class="muted small-text">No logo set — the site shows its name as text instead.</span>`}</div>
        <div class="hire-logo-actions">
          <label class="btn secondary small" style="cursor:pointer">Upload logo<input id="logo-file" type="file" accept="image/png,image/jpeg,image/webp" hidden></label>
          ${hasLogo ? html`<button class="btn ghost small danger" type="button" data-act="remove-logo">Remove</button>` : ''}
        </div>
      </div>
      <p class="muted small-text">Any size works — it's scaled to fit and keeps its own proportions (not cropped square like the catalogue photos below). Best as a transparent PNG or WebP.</p>
    </section>`;
  }

  /* ---------- pictures and wording: browsing view ---------- */
  const alsoNames = (row) => row.also.map((a) => `${cap(a.category)} ${a.type}`).join(', ');
  const tile = (scope, key, row) => {
    const expanded = open.has(`${scope}:${key}`);
    const tickable = combining && scope === 'type' && !row.set && !row.bundled; // a linked set or multi-part item is already one item: it cannot be combined
    const partable = bundling && scope === 'type' && /^[a-f0-9]{16}$/.test(key); // only single kinds can be parts of a multi-part item
    return html`<div class="hire-tile ${(tickable && ticked.has(key)) || (partable && parts.has(key)) ? 'ticked' : ''} ${row.hidden ? 'is-hidden' : ''}" data-scope="${scope}" data-key="${key}">
      ${tickable ? html`<label class="hire-tick"><input type="checkbox" data-tick="${key}" ${ticked.has(key) ? 'checked' : ''} aria-label="Combine ${row.label}"></label>` : ''}
      ${partable ? html`<div class="hire-tick hire-part"><input type="checkbox" data-part="${key}" ${parts.has(key) ? 'checked' : ''} aria-label="Part of the multi-part item: ${row.label}">
        ${parts.has(key) ? html`<input type="number" class="req-qty-sm" min="1" max="99" value="${parts.get(key)}" data-part-qty="${key}" aria-label="How many ${row.label} in one">` : ''}</div>` : ''}
      <div class="hire-thumb">${row.image
        ? html`<img src="/api/hire/img/${scope}/${key}?v=${encodeURIComponent(row.updated_at || '')}" alt="">`
        : PLACEHOLDER}</div>
      <div class="hire-body">
        <div class="hire-name">${row.label}${row.section ? html` <span class="chip">${row.section}</span>` : ''}</div>
        ${row.combined ? html`<div class="small-text"><span class="badge st-rental"><span class="ico" aria-hidden="true">⧉</span>Combined</span> <span class="muted">${row.members.map((m) => m.details || m.label).join(' · ')}</span></div>` : ''}
        ${row.set ? html`<div class="small-text"><span class="badge st-rental"><span class="ico" aria-hidden="true">⇄</span>Linked set</span> <span class="muted">${row.members.map(memberText).join(' + ')}</span></div>` : ''}
        ${row.bundled ? html`<div class="small-text"><span class="badge st-rental"><span class="ico" aria-hidden="true">▣</span>Multi-part</span> <span class="muted">${row.members.map(memberText).join(' + ')}</span></div>` : ''}
        ${row.hidden ? html`<div class="small-text"><span class="badge st-dis"><span class="ico" aria-hidden="true">⊘</span>Not on the hire site</span></div>` : ''}
        ${row.also?.length ? html`<div class="muted small-text">${row.hide_secondary ? 'Not shown under' : 'Also shown under'} ${alsoNames(row)}</div>` : ''}
        <div class="muted small-text">${scope === 'subcategory'
          ? `${plural(row.kinds, 'kind')} · ${plural(row.total, 'item')}`
          : [row.details, `${row.available} of ${row.total} free`].filter(Boolean).join(' · ')}</div>
        <div class="hire-flags">
          ${row.image
            ? html`<span class="badge pat-ok"><span class="ico" aria-hidden="true">✓</span>Picture</span>`
            : html`<span class="badge pat-never"><span class="ico" aria-hidden="true">?</span>No picture</span>`}
          ${row.about ? html`<span class="badge pat-ok"><span class="ico" aria-hidden="true">✓</span>Wording</span>` : ''}
        </div>
        <button class="btn ghost small" type="button" data-act="toggle">${expanded ? 'Close' : 'Edit'}</button>
      </div>
      ${expanded ? html`<div class="hire-edit">
        ${scope === 'type' ? html`<div class="field"><span class="lbl">Hire site</span>
          <label class="check"><input data-f="shown" type="checkbox" ${row.hidden ? '' : 'checked'}> Show this on the hire site</label>
          <span class="hint">Untick to keep it off the site altogether (e.g. remote controls). It stays in your stock and can still go out on rentals you make yourself.${row.set ? '' : ' To leave out single barcodes instead, mark them not for hire in the inventory.'}</span></div>` : ''}
        ${row.bundled ? html`<div class="field"><label>Name shown on the site</label>
          <input data-f="label" type="text" maxlength="120" value="${row.label}" required>
          <span class="hint">Customers hire this as ONE item made of everything below; it is only free when there are enough of every part.</span></div>
        <div class="field"><span class="lbl">One of these is made of</span>
          <ul class="hire-members">${row.members.map((m) => html`<li><span><input type="number" class="req-qty-sm" min="1" max="99" value="${m.qty}" data-bundle-qty="${m.key}" aria-label="How many ${m.label} in one"> × ${m.label}${m.details ? html` <span class="muted small-text">${m.details}</span>` : ''} <span class="muted small-text">· ${m.available} of ${m.total} free</span></span>
            <button class="btn ghost small" type="button" data-remove-part="${m.key}" title="List this one on its own again">Take out</button></li>`)}</ul>
          <span class="hint">Quantities save as you change them. To add another part, split this one up and make it again with <strong>Make multi-part item</strong>.</span></div>`
        : row.combined ? html`<div class="field"><label>Name shown on the site</label>
          <input data-f="label" type="text" maxlength="120" value="${row.label}" required>
          <span class="hint">Customers book this as one item; any mix of the items below can be packed for it.</span></div>
        <div class="field"><span class="lbl">Made up of</span>
          <ul class="hire-members">${row.members.map((m) => html`<li><span>${m.label}${m.details ? html` <span class="muted small-text">${m.details}</span>` : ''} <span class="muted small-text">· ${m.available} of ${m.total} free</span></span>
            <button class="btn ghost small" type="button" data-remove-member="${m.key}" title="List this one on its own again">Take out</button></li>`)}</ul>
          <span class="hint">To add more, use <strong>Combine items</strong> and tick this along with them.</span></div>`
        : html`<div class="field"><label>Name shown on the site</label>
          <input data-f="label" type="text" maxlength="120" value="${row.custom_label || ''}" placeholder="${row.label}">
          <span class="hint">Leave blank to use “${row.label}”.</span></div>`}
        <div class="field"><label>About this ${scope === 'subcategory' ? 'category' : 'item'}</label>
          <textarea data-f="about" rows="5" maxlength="4000" placeholder="What it is, what it is for, anything a customer should know.">${row.about || ''}</textarea></div>
        ${row.also?.length ? html`<div class="field"><span class="lbl">Second category</span>
          <label class="check"><input data-f="also" type="checkbox" ${row.hide_secondary ? '' : 'checked'}> Also show under ${alsoNames(row)}</label>
          <span class="hint">It uses this same picture and wording there. Untick to list it under its main category only.</span></div>` : ''}
        <div class="field"><label>Square picture</label>
          <input data-f="file" type="file" accept="image/png,image/jpeg,image/webp">
          <span class="hint">Any shape works: it is cropped square from the middle and shrunk before saving.${scope === 'type' ? ' This is the one shown on the tiles.' : ''}</span></div>
        ${scope === 'type' ? html`<div class="field"><label>More pictures <span class="muted">— shown only on this item's own page, as a carousel after the main picture</span></label>
          ${row.extra_images.length ? html`<div class="hire-extras">${row.extra_images.map((id) => html`<div class="hire-extra" data-extra="${id}">
            <img src="/api/hire/extra-img/${id}" alt="">
            <button class="btn ghost small danger" type="button" data-remove-extra="${id}">Remove</button></div>`)}</div>` : ''}
          <input data-f="extras" type="file" accept="image/png,image/jpeg,image/webp" multiple>
          <span class="hint">Choose one or several, then Save. Up to 8, cropped square like the main picture.</span></div>` : ''}
        <div class="form-actions">
          <button class="btn small" type="button" data-act="save">Save</button>
          ${row.image ? html`<button class="btn ghost small danger" type="button" data-act="remove-image">Remove picture</button>` : ''}
          ${row.combined ? html`<button class="btn ghost small danger" type="button" data-act="split" title="List each of its items on its own again">Split up</button>` : ''}
          ${row.bundled ? html`<button class="btn ghost small danger" type="button" data-act="split-bundle" title="List each of its parts on its own again">Split up</button>` : ''}
        </div>
      </div>` : ''}
    </div>`;
  };

  /* ---------- pictures and wording: reorder view ---------- */
  // A plain ordered list with Move up/down, rather than drag-and-drop: works the same with a mouse,
  // a touchscreen or a keyboard, and there's no drag library anywhere else in this app to lean on.
  const reorderRow = (scope, key, label, extra) => html`<div class="reorder-row" data-scope="${scope}" data-key="${key}">
    <div class="reorder-main"><strong>${label}</strong>${extra || ''}</div>
    <div class="reorder-move">
      <button class="btn ghost small" type="button" data-move="up" aria-label="Move ${label} up">↑</button>
      <button class="btn ghost small" type="button" data-move="down" aria-label="Move ${label} down">↓</button>
    </div>
  </div>`;

  function renderSubReorder() {
    return html`<div class="reorder-list" id="sub-order">${catalogue.subcategories.map((s) =>
      reorderRow('subcategory', s.slug, s.label))}</div>`;
  }

  // A named divider line in a sub-category's list. Everything under it, down to the next divider, is shown
  // beneath that heading on the site. Dividers are not stored as rows of their own: each item just remembers
  // the name of the divider it sits under (its "section"), which saveOrder() works out from the row order.
  const dividerRow = (name = '') => html`<div class="reorder-row reorder-divider" data-divider>
    <div class="reorder-main"><span class="muted small-text">Divider</span>
      <input class="reorder-section" type="text" value="${name}" placeholder="Name shown on the line (e.g. 16A)" maxlength="60" aria-label="Divider name"></div>
    <div class="reorder-move">
      <button class="btn ghost small" type="button" data-move="up" aria-label="Move divider up">↑</button>
      <button class="btn ghost small" type="button" data-move="down" aria-label="Move divider down">↓</button>
      <button class="btn ghost small" type="button" data-remove-divider aria-label="Remove divider">✕</button>
    </div>
  </div>`;

  function renderTypeReorder(sub) {
    const types = catalogue.types.filter((t) => t.subcategory === sub.slug && !t.group && !t.bundle);
    const rows = [];
    let current = null;
    for (const t of types) {
      const section = t.section || null;
      if (section !== current && section) rows.push(dividerRow(section));
      // items with no section that come after a named one get an unnamed divider, so they stay out of it
      else if (section !== current) rows.push(dividerRow(''));
      current = section;
      rows.push(reorderRow('type', t.key, t.label));
    }
    return html`<div class="reorder-group">
      <div class="reorder-list" id="type-order-${sub.slug}" data-sub="${sub.slug}">${rows}</div>
      <div style="margin-top:8px"><button class="btn secondary small" type="button" data-add-divider="type-order-${sub.slug}">+ Add divider</button></div>
    </div>`;
  }

  // Resends the whole list's order (and, for item types, section) in one go — simplest way to turn
  // "move/relabel this one row" into consistent, gap-free sort_order values for everyone in the list.
  async function saveOrder(listEl, { withSections } = {}) {
    const entries = [];
    let section = ''; // the name on the nearest divider above the row being looked at
    for (const row of listEl.querySelectorAll('.reorder-row')) {
      if (row.hasAttribute('data-divider')) { section = row.querySelector('.reorder-section').value.trim(); continue; }
      const entry = { scope: row.dataset.scope, key: row.dataset.key, sortOrder: entries.length * 10 };
      if (withSections) entry.section = section;
      entries.push(entry);
    }
    if (!entries.length) return;
    try {
      catalogue = await api.post('/api/hire/order', entries);
      toast('Order saved', 'ok');
    } catch (err) { toast(err.message, 'error'); }
  }

  function renderPictures() {
    if (!catalogue) return;
    const term = q.toLowerCase();
    const matches = (r, extra = '') => !term || `${r.label} ${r.custom_label || ''} ${extra}`.toLowerCase().includes(term);
    const subs = catalogue.subcategories.filter((s) => matches(s));
    const listed = catalogue.types.filter((t) => !t.group && !t.bundle); // kinds inside a combined or multi-part item are shown in it
    const types = listed.filter((t) => matches(t, `${t.details || ''} ${t.category} ${t.type} ${t.section || ''} ${(t.members || []).map((m) => m.label).join(' ')}`));
    const noPicture = listed.filter((t) => !t.image).length + catalogue.subcategories.filter((s) => !s.image).length;
    for (const k of [...ticked]) if (!listed.some((t) => t.key === k)) ticked.delete(k);
    for (const k of [...parts.keys()]) if (!listed.some((t) => t.key === k)) parts.delete(k);
    const hiddenCount = listed.filter((t) => t.hidden).length;
    const pieces = [...parts.values()].reduce((a, b) => a + b, 0);

    mount($('#hire-body', el), html`
      ${renderLook()}
      <div class="kpis">
        <div class="kpi"><div class="label">Sub-categories</div><div class="value">${catalogue.subcategories.length}</div><div class="note">The tiles on the hire home page</div></div>
        <div class="kpi"><div class="label">Items listed</div><div class="value">${listed.length - hiddenCount}</div><div class="note">Grouped like the stock overview, plus any you have combined${hiddenCount ? ` · ${hiddenCount} more hidden from the site` : ''}</div></div>
        <div class="kpi"><div class="label">Still need a picture</div><div class="value">${noPicture}</div></div>
      </div>
      ${catalogue.types.length ? '' : html`<div class="notice">There is no stock to show, so the hire site is empty. Add some items first.</div>`}
      <div class="toolbar">
        <div class="grow">${reordering ? '' : html`<input type="search" id="hire-q" value="${q}" placeholder="Find a category or item…" aria-label="Search the hire catalogue">`}</div>
        ${reordering || bundling ? '' : html`<button class="btn ${combining ? '' : 'secondary'} small" type="button" id="combine-toggle" title="Show several items as one on the site, e.g. 0.5 m and 1 m leads as one lead">${combining ? 'Stop combining' : 'Combine items'}</button>`}
        ${reordering || combining ? '' : html`<button class="btn ${bundling ? '' : 'secondary'} small" type="button" id="bundle-toggle" title="Hire several things that only work together as ONE item, e.g. 1 transmitter + 1 receiver + 4 belt packs">${bundling ? 'Stop' : 'Make multi-part item'}</button>`}
        ${combining || bundling ? '' : html`<button class="btn ${reordering ? '' : 'secondary'} small" type="button" id="reorder-toggle">${reordering ? 'Done reordering' : 'Reorder'}</button>`}
      </div>

      ${reordering ? html`
        <h2 class="hire-head">Sub-categories</h2>
        <p class="muted small-text">The order of the tiles on the hire home page.</p>
        ${renderSubReorder()}
        <h2 class="hire-head">Kinds of item, by sub-category</h2>
        <p class="muted small-text">Order within each sub-category. <strong>+ Add divider</strong> puts a named line across that sub-category's page (e.g. "16A", "32A"): everything under a divider, down to the next one, is shown beneath it. Move dividers up and down like any other row. Changes save as soon as you move or retype something.</p>
        ${catalogue.subcategories.map((s) => html`<div class="reorder-sub-head">${s.label}</div>${renderTypeReorder(s)}`)}`
      : html`
        <h2 class="hire-head">Sub-categories</h2>
        <p class="muted small-text">The tiles on the front page, one per category and type of stock you own.</p>
        <div class="hire-grid">${subs.length ? subs.map((s) => tile('subcategory', s.slug, s)) : html`<div class="empty">Nothing matches.</div>`}</div>
        <h2 class="hire-head">Kinds of item</h2>
        <p class="muted small-text">One per group of identical items. Changing an item's description, connectors or length in the inventory moves it to a different group, which would need its own picture. <strong>Combine items</strong> lists several as one (e.g. 0.5 m and 1 m leads): customers book a quantity of it and any mix can be packed.</p>
        ${combining ? html`<div class="bulk-bar combine-bar">
          <span>${ticked.size ? html`<strong>${ticked.size}</strong> ticked` : 'Tick the items to show as one'}</span>
          <input type="text" id="combo-name" maxlength="120" value="${comboName}" placeholder="Name on the site, e.g. Short IEC leads" aria-label="Name of the combined item">
          <button class="btn small" type="button" data-act="combine" ${ticked.size < 2 ? 'disabled' : ''}>Combine</button>
          <button class="btn ghost small" type="button" data-act="combine-clear">Clear ticks</button>
        </div>` : ''}
        ${bundling ? html`<div class="bulk-bar combine-bar">
          <span>${parts.size ? html`<strong>${plural(parts.size, 'kind')}</strong>, ${plural(pieces, 'piece')} in one` : 'Tick each part and set how many of it are in one, e.g. 1 transmitter, 1 receiver, 4 belt packs'}</span>
          <input type="text" id="bundle-name" maxlength="120" value="${bundleName}" placeholder="Name on the site, e.g. Radio mic system" aria-label="Name of the multi-part item">
          <button class="btn small" type="button" data-act="bundle" ${pieces < 2 ? 'disabled' : ''}>Make multi-part item</button>
          <button class="btn ghost small" type="button" data-act="bundle-clear">Clear ticks</button>
        </div>` : ''}
        <div class="hire-grid">${types.length ? types.map((t) => tile('type', t.key, t)) : html`<div class="empty">Nothing matches.</div>`}</div>`}`);

    $('#hire-q', el)?.addEventListener('input', debounce((e) => { q = e.target.value.trim(); renderPictures(); }, 200));
    $('#reorder-toggle', el)?.addEventListener('click', () => { reordering = !reordering; renderPictures(); });
    $('#combine-toggle', el)?.addEventListener('click', () => { combining = !combining; ticked.clear(); comboName = ''; renderPictures(); });
    $('#bundle-toggle', el)?.addEventListener('click', () => { bundling = !bundling; parts.clear(); bundleName = ''; renderPictures(); });
    $('#logo-file', el)?.addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const image = await fitDataUrl(file);
        await api.put('/api/hire/meta/site/logo', { image });
        hasLogo = true;
        toast('Logo saved', 'ok');
        renderPictures();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  async function saveTile(tileEl) {
    const { scope, key } = tileEl.dataset;
    const body = { label: $('[data-f=label]', tileEl).value, about: $('[data-f=about]', tileEl).value };
    const also = $('[data-f=also]', tileEl);
    if (also) body.hideSecondary = !also.checked;
    const shown = $('[data-f=shown]', tileEl);
    if (shown) body.hidden = !shown.checked;
    const file = $('[data-f=file]', tileEl).files[0];
    if (file) body.image = await squareDataUrl(file);
    await api.put(`/api/hire/meta/${scope}/${key}`, body);
    // extra pictures go up one at a time, so one that is refused does not lose the ones before it
    let extraError = null;
    for (const extra of $('[data-f=extras]', tileEl)?.files || []) {
      try { await api.post(`/api/hire/images/${key}`, { image: await squareDataUrl(extra) }); } catch (err) { extraError = err; break; }
    }
    if (extraError) { toast(extraError.message, 'error', 6000); await loadCatalogue(); return; }
    open.delete(`${scope}:${key}`);
    toast('Saved', 'ok');
    await loadCatalogue();
  }

  /* ---------- bookings: read-only history ---------- */
  function renderBookings() {
    if (!bookings) return;
    mount($('#hire-body', el), bookings.length
      ? html`<div class="table-wrap cards"><table class="data">
          <thead><tr><th>Job</th><th>Client &amp; event</th><th>Dates</th><th>Who booked</th><th class="num">Items</th><th></th></tr></thead>
          <tbody>${bookings.map((r) => html`<tr data-id="${r.id}">
            <td><div class="cell-main mono">${r.job_number || '—'}</div><div class="cell-sub">${fmtDateTime(r.created_at)}</div></td>
            <td><div class="cell-main">${r.client}</div><div class="cell-sub">${r.event}</div></td>
            <td class="nowrap">${fmtDate(r.start_date)}<div class="cell-sub">to ${fmtDate(r.end_date)}</div></td>
            <td><div class="cell-main">${r.renter_name}</div><div class="cell-sub">${r.renter_email}</div></td>
            <td class="num">${r.item_count}<div class="cell-sub">${plural(r.line_count, 'kind')}</div></td>
            <td class="right"><button class="btn ghost small" type="button" data-act="view">Open</button></td>
          </tr>`)}</tbody></table></div>`
      : html`<div class="empty">No bookings yet. They land here — and on the Rentals list — the moment someone sends a flight case from the site on port 90.</div>`);
  }

  async function renderBooking(id) {
    const { request: r, lines } = await api.get(`/api/hire/requests/${id}`);
    if (!isActive()) return;
    viewing = id;
    const shortfalls = lines.filter((l) => l.available !== null && l.qty > l.available);
    mount($('#hire-body', el), html`
      <div class="crumbs"><button class="btn ghost small" type="button" data-act="back">← All bookings</button></div>
      <div class="page-head item-hero">
        <div><h1 class="mono">${r.job_number || r.reference}</h1><div class="sub">${r.client} · ${r.event} · booked ${fmtDateTime(r.created_at)}</div></div>
        <div class="actions">${r.rental_id ? html`<a class="btn" href="#/rentals/${r.rental_id}">Open the rental</a>` : ''}</div>
      </div>
      <div class="grid cols-2">
        <div class="card"><h2>Booking details</h2>
          <dl class="dl">
            <dt>Dates</dt><dd>${fmtDate(r.start_date)} to ${fmtDate(r.end_date)}</dd>
            <dt>Client</dt><dd>${r.client}</dd>
            <dt>Event</dt><dd>${r.event}</dd>
            <dt>Booked by</dt><dd>${r.renter_name}</dd>
            <dt>Email</dt><dd><a href="mailto:${r.renter_email}?subject=${encodeURIComponent(`${r.job_number || r.reference}: ${r.event}`)}">${r.renter_email}</a></dd>
          </dl>
          ${r.notes ? html`<h2 class="hire-head">Their notes</h2><p class="hire-about">${r.notes}</p>` : ''}
        </div>
        <div class="card"><h2>What was booked</h2>
          ${shortfalls.length ? html`<div class="notice warn">${plural(shortfalls.length, 'line')} now ${shortfalls.length === 1 ? 'asks' : 'ask'} for more than is free for those dates.</div>` : ''}
          <div class="table-wrap"><table class="data">
            <thead><tr><th>Item</th><th class="num">Booked</th><th class="num">Free now</th></tr></thead>
            <tbody>${lines.map((l) => html`<tr>
              <td><div class="cell-main">${l.label}</div>${l.details ? html`<div class="cell-sub">${l.details}</div>` : ''}</td>
              <td class="num">${l.qty}</td>
              <td class="num">${l.available === null ? '—' : l.available}</td>
            </tr>`)}</tbody></table></div>
          <p class="muted small-text">These became kit requirements on the rental automatically — packing it is just scanning any matching barcodes, not these specific ones.</p>
        </div>
      </div>`);
  }

  /* ---------- loading ---------- */
  async function loadCatalogue() {
    const [d, logoCheck] = await Promise.all([
      api.get('/api/hire/catalogue'),
      fetch('/api/hire/img/site/logo').then((r) => r.ok).catch(() => false),
    ]);
    if (!isActive()) return;
    catalogue = d;
    hasLogo = logoCheck;
    paintTabs();
    if (tab === 'pictures') renderPictures();
  }

  async function loadBookings() {
    const d = await api.get('/api/hire/requests');
    if (!isActive()) return;
    bookings = d;
    viewing = null;
    paintTabs();
    if (tab === 'bookings') renderBookings();
  }

  const show = (err) => mount($('#hire-body', el), errorBox(err));

  $('#hire-tabs', el).addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-tab]');
    if (!btn || btn.dataset.tab === tab) return;
    tab = btn.dataset.tab;
    viewing = null;
    paintTabs();
    if (tab === 'pictures') catalogue ? renderPictures() : loadCatalogue().catch(show);
    else bookings ? renderBookings() : loadBookings().catch(show);
  });

  // One delegated handler for both tabs, so nothing stacks up as the body is re-rendered
  $('#hire-body', el).addEventListener('click', async (e) => {
    const move = e.target.closest('button[data-move]');
    if (move) {
      const row = move.closest('.reorder-row');
      const list = move.closest('.reorder-list');
      if (move.dataset.move === 'up' && row.previousElementSibling) list.insertBefore(row, row.previousElementSibling);
      else if (move.dataset.move === 'down' && row.nextElementSibling) list.insertBefore(row.nextElementSibling, row);
      else return;
      saveOrder(list, { withSections: list.id.startsWith('type-order-') });
      return;
    }
    const addDivider = e.target.closest('button[data-add-divider]');
    if (addDivider) {
      // goes in at the top; name it, then move it down to where the new group starts
      const list = document.getElementById(addDivider.dataset.addDivider);
      list.insertAdjacentHTML('afterbegin', dividerRow().toString());
      list.firstElementChild.querySelector('.reorder-section').focus();
      return;
    }
    const removeDivider = e.target.closest('button[data-remove-divider]');
    if (removeDivider) {
      const list = removeDivider.closest('.reorder-list');
      removeDivider.closest('.reorder-row').remove();
      saveOrder(list, { withSections: true });
      return;
    }
    const removeMember = e.target.closest('button[data-remove-member]');
    if (removeMember) {
      const gid = removeMember.closest('.hire-tile').dataset.key.slice(2);
      try {
        catalogue = await api.del(`/api/hire/groups/${gid}/members/${removeMember.dataset.removeMember}`);
        toast('Taken out: it is listed on its own again', 'ok');
        renderPictures();
      } catch (err) { toast(err.message, 'error'); }
      return;
    }
    const removePart = e.target.closest('button[data-remove-part]');
    if (removePart) {
      const bid = removePart.closest('.hire-tile').dataset.key.slice(2);
      try {
        catalogue = await api.del(`/api/hire/bundles/${bid}/parts/${removePart.dataset.removePart}`);
        toast('Taken out: it is listed on its own again', 'ok');
        renderPictures();
      } catch (err) { toast(err.message, 'error'); }
      return;
    }
    const removeExtra = e.target.closest('button[data-remove-extra]');
    if (removeExtra) {
      // taken out of the page in place (no re-render), so anything typed in the editor but not saved yet is kept
      const id = Number(removeExtra.dataset.removeExtra);
      try {
        await api.del(`/api/hire/images/${id}`);
        const row = catalogue.types.find((t) => t.key === removeExtra.closest('.hire-tile').dataset.key);
        if (row) row.extra_images = row.extra_images.filter((n) => n !== id);
        removeExtra.closest('.hire-extra').remove();
        toast('Picture removed', 'ok');
      } catch (err) { toast(err.message, 'error'); }
      return;
    }
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    try {
      if (act === 'view') return await renderBooking(Number(btn.closest('tr[data-id]').dataset.id));
      if (act === 'combine') {
        const name = ($('#combo-name', el)?.value || '').trim();
        const hasGroup = [...ticked].some((k) => k.startsWith('g-'));
        if (!name && !hasGroup) { toast('Give the combined item a name first', 'info'); $('#combo-name', el)?.focus(); return; }
        btn.disabled = true;
        catalogue = await api.post('/api/hire/groups', { name, keys: [...ticked] });
        toast(`Combined ${plural(ticked.size, 'item')}${name ? ` as “${name}”` : ''}`, 'ok');
        ticked.clear();
        comboName = '';
        combining = false;
        renderPictures();
        return;
      }
      if (act === 'combine-clear') { ticked.clear(); renderPictures(); return; }
      if (act === 'bundle') {
        const name = ($('#bundle-name', el)?.value || '').trim();
        if (!name) { toast('Give the multi-part item a name first', 'info'); $('#bundle-name', el)?.focus(); return; }
        btn.disabled = true;
        catalogue = await api.post('/api/hire/bundles', { name, parts: [...parts].map(([key, qty]) => ({ key, qty })) });
        toast(`“${name}” is now hired as one item`, 'ok');
        parts.clear();
        bundleName = '';
        bundling = false;
        renderPictures();
        return;
      }
      if (act === 'bundle-clear') { parts.clear(); renderPictures(); return; }
      if (act === 'back') return await loadBookings();
      if (act === 'remove-logo') {
        await api.put('/api/hire/meta/site/logo', { image: null });
        hasLogo = false;
        toast('Logo removed', 'ok');
        renderPictures();
        return;
      }

      const tileEl = btn.closest('.hire-tile');
      if (!tileEl) return;
      const id = `${tileEl.dataset.scope}:${tileEl.dataset.key}`;
      if (act === 'toggle') {
        open.has(id) ? open.delete(id) : open.add(id);
        renderPictures();
      } else if (act === 'save') {
        btn.disabled = true;
        await saveTile(tileEl);
      } else if (act === 'split') {
        if (!confirm('Split this combined item up? Each of its items is listed on its own again. Its picture and wording are removed.')) return;
        catalogue = await api.del(`/api/hire/groups/${tileEl.dataset.key.slice(2)}`);
        open.delete(id);
        toast('Split up', 'ok');
        renderPictures();
      } else if (act === 'split-bundle') {
        if (!confirm('Split this multi-part item up? Each of its parts is listed on its own again. Its picture and wording are removed.')) return;
        catalogue = await api.del(`/api/hire/bundles/${tileEl.dataset.key.slice(2)}`);
        open.delete(id);
        toast('Split up', 'ok');
        renderPictures();
      } else if (act === 'remove-image') {
        await api.put(`/api/hire/meta/${tileEl.dataset.scope}/${tileEl.dataset.key}`, { image: null });
        toast('Picture removed', 'ok');
        await loadCatalogue();
      }
    } catch (err) {
      toast(err.message, 'error');
      btn.disabled = false;
    }
  });

  // Ticking items to combine, and keeping the typed name while the list re-renders
  $('#hire-body', el).addEventListener('change', async (e) => {
    // multi-part items: ticking a part, how many of it are in one, and changing an existing one's quantities
    const part = e.target.closest('input[data-part]');
    if (part) { if (part.checked) parts.set(part.dataset.part, 1); else parts.delete(part.dataset.part); renderPictures(); return; }
    const qtyOf = (input) => Math.max(1, Math.min(99, Math.floor(Number(input.value)) || 1));
    const partQty = e.target.closest('input[data-part-qty]');
    if (partQty) { parts.set(partQty.dataset.partQty, qtyOf(partQty)); renderPictures(); return; }
    const bundleQty = e.target.closest('input[data-bundle-qty]');
    if (bundleQty) {
      try {
        catalogue = await api.put(`/api/hire/bundles/${bundleQty.closest('.hire-tile').dataset.key.slice(2)}/parts/${bundleQty.dataset.bundleQty}`, { qty: qtyOf(bundleQty) });
        toast('Quantity saved', 'ok');
        renderPictures();
      } catch (err) { toast(err.message, 'error'); }
      return;
    }
    const tick = e.target.closest('input[data-tick]');
    if (!tick) return;
    if (tick.checked) ticked.add(tick.dataset.tick); else ticked.delete(tick.dataset.tick);
    renderPictures();
  });
  $('#hire-body', el).addEventListener('input', (e) => {
    if (e.target.id === 'combo-name') comboName = e.target.value;
    if (e.target.id === 'bundle-name') bundleName = e.target.value;
  });

  // Renaming a divider (no row movement) also needs saving
  $('#hire-body', el).addEventListener('change', (e) => {
    const input = e.target.closest('.reorder-section');
    if (!input) return;
    saveOrder(input.closest('.reorder-list'), { withSections: true });
  });

  paintTabs();
  if (tab === 'bookings') await loadBookings();
  else await loadCatalogue();

  return {
    refresh: () => (tab === 'pictures' ? loadCatalogue() : viewing ? renderBooking(viewing) : loadBookings()),
  };
}
