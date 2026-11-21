import {
  api, html, mount, $, cap, normalizeBarcode, fmtDate, fmtDateTime, timeAgo, toast, notifyChanged, itemTitle, ends, outputsOf, layoutOf, statusBadge, patBadge, statusLabel, ownerBadge,
} from '../util.js';
import { app } from '../state.js';
import { state as scanState } from '../scanner.js';
import { errorBox, typeFields } from '../ui.js';

export default async function itemView({ el, args, isActive }) {
  const id = Number(args[0]);
  let it_status_is_repair = false; // remembered from the last render, for the delete-PAT-test confirmation

  async function load() {
    let d;
    try { d = await api.get(`/api/items/${id}`); } catch (err) { if (isActive()) mount(el, errorBox(err)); return; }
    if (!isActive()) return;
    const it = d.item;
    const links = d.links || [];
    const kindLinks = d.kind_links || [];
    const set = d.set;
    it_status_is_repair = it.status === 'repair';
    const missing = ['lost', 'disassembled', 'repair'].includes(it.status);
    const onRental = it.status === 'on_rental';
    const sold = it.status === 'sold';
    const canSell = ['in_stock', 'repair', 'disassembled'].includes(it.status);

    mount(el, html`
      <div class="crumbs"><a href="#/inventory">Inventory</a> / <a href="#/products/${it.product_key}">${it.name || itemTitle(it)}</a> / ${it.barcode}</div>
      <div class="card item-hero">
        <div>
          <div class="code">${it.barcode}</div>
          <div style="font-size:1.1rem;font-weight:650;margin-top:2px">${itemTitle(it)}${it.name ? html` <span class="muted">— ${it.name}</span>` : ''}</div>
          <div style="margin-top:8px" class="actions">${statusBadge(it.status)} ${sold ? '' : patBadge(it.pat_status)} ${ownerBadge(it)} ${it.unrentable ? html`<span class="badge st-dis" title="Not counted on the public hire site"><span class="ico" aria-hidden="true">⊘</span>Not for hire</span>` : ''} ${ends(it)}</div>
          <div class="muted" style="margin-top:8px">
            ${it.rental_id ? html`${it.status === 'lost' ? 'Lost on' : 'Out on'} rental <a href="#/rentals/${it.rental_id}">${it.rental_name}</a>. ` : ''}
            ${it.container_id ? html`Stored in <a href="#/containers/${it.container_id}">${it.container_name}</a> (${it.container_barcode}). ` : ''}
            ${!it.rental_id && !it.container_id && it.status === 'in_stock' ? html`In stock, not in a container${it.location ? html` — 📍 ${it.location}` : ''}.` : ''}
            ${it.location && (it.rental_id || it.container_id) ? html` (Recorded location: ${it.location})` : ''}
          </div>
        </div>
        <div class="actions">
          <a class="btn secondary" href="#/products/${it.product_key}" title="Every item with the same details: how many, where they are, the picture">Product page</a>
          <a class="btn secondary" href="#/items/${it.id}/edit">Edit</a>
          <a class="btn secondary" href="#/items/new?copy=${it.id}" title="Add another one of these: a new item with the same details, under a new barcode">Duplicate</a>
          ${onRental ? html`<button class="btn" data-act="return">Return to stock</button>` : ''}
          ${it.container_id ? html`<button class="btn secondary" data-act="unstore">Remove from container</button>` : ''}
          ${sold ? html`<button class="btn" data-marker="in_stock">Undo sale</button>` : ''}
          ${missing ? html`<button class="btn" data-marker="in_stock">Restore to stock</button>` : ''}
          ${!sold && it.status !== 'lost' ? html`<button class="btn secondary" data-marker="lost">Mark lost</button>` : ''}
          ${!sold && !['disassembled', 'on_rental'].includes(it.status) ? html`<button class="btn secondary" data-marker="disassembled">Mark disassembled</button>` : ''}
          ${!sold && !['repair', 'on_rental'].includes(it.status) ? html`<button class="btn secondary" data-marker="repair">Mark repair</button>` : ''}
          ${canSell ? html`<button class="btn secondary" data-marker="sold" title="Keeps it on the register, but it can no longer be scanned in or out">Mark as sold</button>` : ''}
        </div>
      </div>
      ${sold ? html`<div class="notice warn" style="margin-top:16px"><strong>Sold.</strong> This item stays on the inventory register for your records, but it cannot be scanned in or out, added to a rental, stored in a container or PAT tested. Use <strong>Undo sale</strong> if that was a mistake.</div>` : ''}

      <div class="grid side" style="margin-top:16px">
        <div class="stack">
          <section class="card">
            <h2>Comments &amp; markers</h2>
            <form id="comment-form" class="stack" style="gap:8px;margin-bottom:12px">
              <textarea name="text" rows="2" placeholder="Leave a note — e.g. “Sheath damaged near the female end”, “Left at the Oakwood venue”…" aria-label="New comment" required></textarea>
              <div><button class="btn" type="submit">Add comment</button></div>
            </form>
            ${d.comments.length ? html`<ul class="thread">${d.comments.map((c) => html`
              <li class="${c.kind}">
                <div class="meta">${c.kind === 'marker' ? html`<span class="badge st-dis"><span class="ico">⚑</span>Marker</span>` : 'Comment'} · ${fmtDateTime(c.created_at)}
                  ${c.kind === 'comment' ? html`<button class="btn ghost small" data-del-comment="${c.id}" title="Delete comment">Delete</button>` : ''}</div>
                <div class="body">${c.text}</div>
              </li>`)}</ul>` : html`<div class="empty">No comments yet.</div>`}
          </section>

          <section class="card">
            <h2>Rental history</h2>
            ${d.rentals.length ? html`<div class="table-wrap"><table class="data">
              <thead><tr><th>Rental</th><th>Out</th><th>Back</th><th>Outcome</th></tr></thead>
              <tbody>${d.rentals.map((r) => html`<tr>
                <td><a href="#/rentals/${r.rental_id}">${r.rental_name}</a>${r.customer ? html` <span class="muted">· ${r.customer}</span>` : ''}</td>
                <td class="nowrap">${fmtDateTime(r.added_at)}</td><td class="nowrap">${fmtDateTime(r.returned_at)}</td>
                <td>${r.outcome === 'returned' ? 'Returned' : r.outcome === 'lost' ? 'Lost' : 'Still out'}</td></tr>`)}</tbody></table></div>`
              : html`<div class="empty">Never been out on a rental.</div>`}
          </section>

          <section class="card">
            <h2>Activity</h2>
            ${d.events.length ? html`<ul class="feed">${d.events.map((e) => html`<li><span class="what">${e.detail}</span><span class="when">${timeAgo(e.ts)}</span></li>`)}</ul>` : html`<div class="empty">No activity.</div>`}
          </section>
        </div>

        <div class="stack">
          <section class="card">
            <h2>Details</h2>
            <dl class="dl">
              <dt>Category</dt><dd>${cap(it.category)}</dd>
              <dt>Type</dt><dd>${cap(it.type)}</dd>
              ${it.category2 ? html`<dt>Second category</dt><dd>${cap(it.category2)}</dd>
              <dt>Second type</dt><dd>${cap(it.type2)}</dd>` : ''}
              <dt>Description</dt><dd>${it.name || '—'}</dd>
              <dt>Owner</dt><dd>${app.meta.ownerLabels[it.owner] || it.owner}</dd>
              <dt>Location</dt><dd>${it.location || '—'}</dd>
              ${typeFields(it.category, it.type) === 'ends' ? html`
                <dt>Male end</dt><dd>${it.male_connector || '—'}</dd>
                <dt>Female end</dt><dd>${it.female_connector || '—'}</dd>` : ''}
              ${typeFields(it.category, it.type) === 'outputs' ? html`
                <dt>Input (in)</dt><dd>${it.input_connector || '—'}</dd>
                <dt>Outputs (out)</dt><dd>${outputsOf(it).length ? html`<ul class="plain">${outputsOf(it).map((o) => html`<li><strong>${o.qty}×</strong> ${o.connector}</li>`)}</ul>` : '—'}</dd>` : ''}
              ${layoutOf(it).map((s) => html`<dt>${s.label}</dt><dd>${s.list.join(', ')}</dd>`)}
              <dt>Length</dt><dd>${it.length_m != null ? `${it.length_m} m` : '—'}</dd>
              <dt>Hire site</dt><dd>${it.unrentable ? html`<span class="badge st-dis"><span class="ico" aria-hidden="true">⊘</span>Not for hire</span>` : 'Offered for hire'}
                <button class="btn ghost small" type="button" data-act="hire-toggle" title="${it.unrentable ? 'Count this barcode on the public hire site again' : 'Never count this barcode on the public hire site (e.g. a spare kept back). It can still go out on rentals you make yourself.'}">${it.unrentable ? 'Offer for hire' : 'Mark not for hire'}</button></dd>
              <dt>Cost</dt><dd>${it.cost != null ? `£${it.cost.toFixed(2)}` : '—'}</dd>
              <dt>Replacement cost</dt><dd>${it.replacement_cost != null ? `£${it.replacement_cost.toFixed(2)}` : '—'}</dd>
              <dt>Weight</dt><dd>${it.weight_kg != null ? `${it.weight_kg} kg` : '—'}</dd>
              <dt>Power</dt><dd>${it.power_w != null ? `${it.power_w} W` : '—'}</dd>
              <dt>Added</dt><dd>${fmtDate(it.created_at)}</dd>
            </dl>
          </section>

          <section class="card">
            <h2>Linked kit</h2>
            <p class="muted small-text" style="margin-top:0">Kit that has to go out with this item. A <strong>pair</strong> only works together (a transmitter and its receiver); a <strong>child</strong> is an accessory, like its power adapter. A <strong>child category</strong> is an accessory that can be any one of a kind of item (any 2 m IEC lead, say), with how many. When this item goes on a job, anything linked that isn't scanned out too is flagged at the top of the rental. Linked items count as one set in the Stock overview.</p>
            ${links.length || kindLinks.length ? html`<ul class="link-list">${links.map((l) => html`<li>
              <span class="badge ${l.role === 'pair' ? 'st-rental' : 'st-dis'}"><span class="ico" aria-hidden="true">${l.role === 'pair' ? '⇄' : l.role === 'child' ? '↳' : '↰'}</span>${l.role === 'pair' ? 'Pair' : l.role === 'child' ? 'Child' : 'Parent'}</span>
              <span class="grow"><a class="barcode" href="#/items/${l.id}">${l.barcode}</a> ${l.name || itemTitle(l)}
                <span class="muted small-text">· ${l.role === 'child' ? 'accessory of this item' : l.role === 'parent' ? 'this item is its accessory' : 'needed with this item'} · ${l.status === 'on_rental' ? html`out on <a href="#/rentals/${l.rental_id}">${l.rental_name}</a>` : statusLabel(l.status).toLowerCase()}</span></span>
              <button class="btn ghost small" type="button" data-unlink="${l.link_id}" title="Remove this link (neither item is changed)">Unlink</button></li>`)}
              ${kindLinks.map((k) => html`<li class="kind-link">
              <span class="badge st-dis"><span class="ico" aria-hidden="true">↳</span>Child category</span>
              <span class="grow">Any <input type="number" class="req-qty-sm" min="1" max="99" value="${k.qty}" data-kind-qty="${k.id}" aria-label="How many of ${k.label}"> × <a href="#/products/${k.kind_key}"><strong>${k.label}</strong></a>
                <span class="muted small-text">${k.details ? html`· ${k.details} ` : ''}· ${cap(k.category)} ${k.type} · ${k.available} of ${k.total} in stock</span></span>
              <button class="btn ghost small" type="button" data-kind-unlink="${k.id}" title="Remove this child category">Remove</button></li>`)}</ul>`
              : html`<div class="muted">Nothing linked.</div>`}
            <form id="link-form" class="inline-form" style="margin-top:12px" autocomplete="off">
              <select name="role" aria-label="How it is linked">
                <option value="pair">Pair with (both needed)</option>
                <option value="child">Add a child (accessory of this)</option>
                <option value="parent">Make this a child of</option>
                <option value="kind">Add a child category (any one of a kind)</option>
              </select>
              <input name="barcode" type="text" inputmode="numeric" placeholder="Barcode (scan or type)" aria-label="The other item's barcode" required style="max-width:180px">
              <button class="btn secondary" type="submit" data-link-submit>Link</button>
              <div class="kind-form" data-kind-form hidden style="flex:1 1 100%">
                <span class="muted small-text">Choose the kind of item, or scan any one of its barcodes into the box above and its kind is picked for you.</span>
                <div class="inline-form">
                  <select name="kind_category" aria-label="Category"><option value="">Any category</option>${Object.keys(app.meta.catalog).map((c) => html`<option value="${c}">${cap(c)}</option>`)}</select>
                  <select name="kind_type" aria-label="Sub-category"><option value="">Any sub-category</option></select>
                  <select name="kind_key" aria-label="Kind of item"><option value="">Loading…</option></select>
                  <label class="ctx-field">Quantity <input name="kind_qty" type="number" min="1" max="99" value="1" class="req-qty-sm" aria-label="How many"></label>
                </div>
              </div>
            </form>
            ${set ? html`<div class="set-box">
              <strong>What is included</strong> <span class="muted small-text">· this whole set counts as one in the Stock overview, and is only available when every part is in stock</span>
              <ul class="set-list">${set.members.map((m) => html`<li style="--depth:${m.depth}">
                ${m.rel ? html`<span class="link-mark" title="${m.rel === 'pair' ? `Paired with ${m.of}` : `Accessory of ${m.of}`}">${m.rel === 'pair' ? '⇄' : '↳'}</span>` : ''}
                ${m.id === it.id ? html`<span class="barcode"><strong>${m.barcode}</strong></span>` : html`<a class="barcode" href="#/items/${m.id}">${m.barcode}</a>`}
                <span>${m.label}</span> ${statusBadge(m.status)}</li>`)}
                ${set.kind_children.map((k) => html`<li class="kind" style="--depth:${(set.members.find((m) => m.id === k.parent_id)?.depth ?? 0) + 1}"><span class="link-mark">↳</span>any ${k.qty} × <a href="#/products/${k.kind_key}">${k.label}</a> <span class="small-text">(for ${k.parent_barcode})</span></li>`)}
              </ul></div>` : ''}
          </section>

          ${sold ? html`<section class="card"><h2>PAT testing</h2><p class="muted" style="margin:0">Sold items are not PAT tested.${it.last_pat_date ? html` Last test before sale: ${fmtDate(it.last_pat_date)} (${it.last_pat_result === 'pass' ? 'pass' : 'FAIL'}).` : ''}</p></section>` : html`<section class="card">
            <h2>PAT testing</h2>
            <dl class="dl" style="margin-bottom:12px">
              <dt>Status</dt><dd>${patBadge(it.pat_status)}</dd>
              <dt>Required</dt><dd>${it.pat_required ? `Yes, every ${it.pat_interval_months} months` : 'No'}</dd>
              <dt>Last test</dt><dd>${it.last_pat_date ? html`${fmtDate(it.last_pat_date)} (${it.last_pat_result === 'pass' ? 'pass' : 'FAIL'})` : 'Never'}</dd>
              <dt>Next due</dt><dd>${it.next_pat_due && it.pat_required ? fmtDate(it.next_pat_due) : '—'}</dd>
            </dl>
            <form id="pat-form" class="stack" style="gap:8px">
              <div class="inline-form">
                <div class="field"><label for="pat-result">Result</label><select id="pat-result" name="result"><option value="pass">Pass</option><option value="fail">Fail</option></select></div>
                <div class="field"><label for="pat-date">Date</label><input id="pat-date" name="date" type="date" value="${app.meta.today}"></div>
              </div>
              <div class="field"><label for="pat-tester">Tester</label><input id="pat-tester" name="tester" type="text" value="${scanState.tester}" maxlength="60"></div>
              <div class="field"><label for="pat-notes">Notes</label><input id="pat-notes" name="notes" type="text" placeholder="optional"></div>
              <div><button class="btn secondary" type="submit">Record PAT test</button></div>
            </form>
            ${d.pat_tests.length ? html`<h3 style="margin:16px 0 6px">History</h3><ul class="feed">${d.pat_tests.map((t) => html`
              <li><span class="what"><strong>${t.result === 'pass' ? '✓ Pass' : '✕ Fail'}</strong> · ${fmtDate(t.tested_at)}${t.tester ? html` · ${t.tester}` : ''}${t.notes ? html`<div class="muted small-text">${t.notes}</div>` : ''}</span>
              <span class="when">${t.next_due ? 'due ' + fmtDate(t.next_due) : ''}</span>
              <button class="btn ghost small" data-del-pat="${t.id}" title="Delete this PAT test">Delete</button></li>`)}</ul>` : ''}
          </section>`}

          <section class="card"><h2>Danger zone</h2>
            <button class="btn danger" data-act="delete" ${it.rental_id ? 'disabled title="Return it from its rental first"' : ''}>Delete this item</button>
          </section>
        </div>
      </div>`);
  }

  async function run(fn, okMsg) {
    try { await fn(); if (okMsg) toast(okMsg, 'ok'); notifyChanged(); } catch (err) { toast(err.message, 'error', 5000); }
  }

  el.onclick = (e) => {
    const marker = e.target.closest('[data-marker]');
    if (marker) {
      const status = marker.dataset.marker;
      const undoSale = status === 'in_stock' && marker.textContent.trim() === 'Undo sale';
      const question = undoSale ? 'Undo the sale and put it back in stock — add a note (optional):'
        : status === 'in_stock' ? 'Restore to stock — add a note (optional):'
        : status === 'sold' ? 'Mark as SOLD — it stays on the register but can no longer be scanned in or out. Add a note (who to, price, date…) (optional):'
        : `Mark as ${statusLabel(status).toUpperCase()} — add a note (optional):`;
      const note = prompt(question, '');
      if (note === null) return;
      run(() => api.post(`/api/items/${id}/marker`, { status, note }), undoSale ? 'Sale undone — back in stock' : status === 'in_stock' ? 'Restored to stock' : `Marked ${statusLabel(status).toLowerCase()}`);
      return;
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'return') run(() => api.post(`/api/items/${id}/return`), 'Returned to stock');
    if (act === 'unstore') run(() => api.post(`/api/items/${id}/unstore`), 'Removed from container');
    if (act === 'hire-toggle') {
      const off = e.target.closest('[data-act]').textContent.trim() === 'Mark not for hire';
      run(() => api.post('/api/items/unrentable', { itemIds: [id], unrentable: off }), off ? 'Not for hire: it no longer counts on the hire site' : 'Offered for hire again');
    }
    if (act === 'delete' && confirm('Delete this item permanently, including its comments and PAT history?')) {
      api.del(`/api/items/${id}`).then(() => { toast('Item deleted', 'ok'); notifyChanged(); location.hash = '#/inventory'; }).catch((err) => toast(err.message, 'error', 5000));
    }
    const delPat = e.target.closest('[data-del-pat]');
    if (delPat) {
      const t = delPat.closest('li').querySelector('.what').textContent.replace(/\s+/g, ' ').trim();
      const failWarn = it_status_is_repair ? ' The item is in REPAIR; deleting the test does not move it back, so restore it yourself if that was a mistake.' : '';
      if (confirm(`Delete this PAT test (${t})? The item's last test and due date are recalculated from the tests that remain.${failWarn}`)) {
        run(() => api.del(`/api/items/${id}/pat/${delPat.dataset.delPat}`), 'PAT test deleted');
      }
      return;
    }
    const kindUnlink = e.target.closest('[data-kind-unlink]');
    if (kindUnlink) {
      if (confirm('Remove this child category?')) run(() => api.del(`/api/items/${id}/kind-links/${kindUnlink.dataset.kindUnlink}`), 'Child category removed');
      return;
    }
    const unlink = e.target.closest('[data-unlink]');
    if (unlink) {
      if (confirm('Remove this link? Both items stay as they are; they just no longer have to go out together.')) {
        run(() => api.del(`/api/items/${id}/links/${unlink.dataset.unlink}`), 'Unlinked');
      }
      return;
    }
    const del = e.target.closest('[data-del-comment]');
    if (del && confirm('Delete this comment?')) run(() => api.del(`/api/comments/${del.dataset.delComment}`));
  };

  el.onsubmit = (e) => {
    e.preventDefault();
    const f = e.target;
    if (f.id === 'comment-form') {
      run(() => api.post(`/api/items/${id}/comments`, { text: f.text.value }), 'Comment added');
    } else if (f.id === 'link-form') {
      const role = f.role.value;
      if (role === 'kind') {
        const kindKey = f.kind_key.value;
        if (!kindKey && !f.barcode.value.trim()) { toast('Choose a kind of item, or scan one of its barcodes', 'error'); return; }
        run(() => api.post(`/api/items/${id}/kind-links`, { kindKey: kindKey || undefined, barcode: kindKey ? undefined : f.barcode.value, qty: f.kind_qty.value }),
          'Child category added');
        return;
      }
      run(() => api.post(`/api/items/${id}/links`, { role, barcode: f.barcode.value }),
        role === 'pair' ? 'Paired' : role === 'child' ? 'Child added' : 'Linked as a child');
    } else if (f.id === 'pat-form') {
      scanState.tester = f.tester.value.trim();
      run(() => api.post(`/api/items/${id}/pat`, { result: f.result.value, date: f.date.value, tester: f.tester.value, notes: f.notes.value }),
        `PAT ${f.result.value === 'pass' ? 'pass' : 'fail'} recorded`);
    }
  };

  /* ---------- child category picker: category → sub-category → kind, or scan any barcode of the kind ---------- */
  let products = null;
  const kindForm = () => $('#link-form', el);
  function fillKinds(selectKey) {
    const f = kindForm();
    if (!f || !products) return;
    const cat = f.kind_category.value;
    const typ = f.kind_type.value;
    const types = [...new Set(products.filter((p) => !cat || p.template.category === cat).map((p) => p.template.type))].sort();
    mount(f.kind_type, html`<option value="">Any sub-category</option>${types.map((t) => html`<option value="${t}" ${t === typ ? 'selected' : ''}>${cap(t)}</option>`)}`);
    const list = products.filter((p) => (!cat || p.template.category === cat) && (!f.kind_type.value || p.template.type === f.kind_type.value));
    mount(f.kind_key, html`<option value="">${list.length ? 'Choose the kind of item…' : 'No items here'}</option>${list.map((p) => html`<option value="${p.key}" ${p.key === selectKey ? 'selected' : ''}>${p.label}${p.details ? ` · ${p.details}` : ''} (${p.counts.in_stock} of ${p.counts.total} in stock)</option>`)}`);
  }
  async function showKindForm(on) {
    const f = kindForm();
    if (!f) return;
    $('[data-kind-form]', f).hidden = !on;
    f.barcode.required = !on;
    f.barcode.placeholder = on ? 'or scan any one of them' : 'Barcode (scan or type)';
    $('[data-link-submit]', f).textContent = on ? 'Add child category' : 'Link';
    if (on && !products) {
      try { products = (await api.get('/api/products')).filter((p) => p.counts.total > 0); } catch (err) { toast(err.message, 'error', 5000); return; }
    }
    if (on) fillKinds(f.kind_key.value);
  }
  // A scanned / typed barcode picks its kind in the list (it is the kind that is linked, not that one barcode)
  async function pickKindFromBarcode() {
    const f = kindForm();
    const code = normalizeBarcode(f.barcode.value.trim(), app.meta.barcodeDigits);
    if (!code) return;
    let other = null;
    try { other = await api.get(`/api/items/lookup/${encodeURIComponent(code)}`); } catch { /* handled below */ }
    if (!other) { toast(`No item has the barcode ${code}`, 'error'); return; }
    if (!products) await showKindForm(true);
    const p = products?.find((x) => x.key === other.product_key);
    if (!p) { toast('That item is sold, so its kind cannot be used', 'error'); return; }
    f.kind_category.value = p.template.category;
    f.kind_type.value = '';
    fillKinds();
    f.kind_type.value = p.template.type;
    fillKinds(p.key);
    f.barcode.value = '';
    toast(`Picked ${p.label}: any one of them will do`, 'ok');
    f.kind_qty.focus();
  }

  el.onchange = (e) => {
    const t = e.target;
    if (t.name === 'role' && t.form?.id === 'link-form') showKindForm(t.value === 'kind');
    else if (t.name === 'kind_category') { kindForm().kind_type.value = ''; fillKinds(); }
    else if (t.name === 'kind_type') fillKinds();
    else if (t.dataset.kindQty) {
      const qty = Math.max(1, Math.min(99, Math.floor(Number(t.value)) || 1));
      t.value = qty;
      run(() => api.put(`/api/items/${id}/kind-links/${t.dataset.kindQty}`, { qty }), 'Quantity changed');
    }
  };
  el.onkeydown = (e) => {
    const f = e.target.form;
    if (e.key !== 'Enter' || f?.id !== 'link-form' || e.target.name !== 'barcode' || f.role.value !== 'kind') return;
    e.preventDefault(); // a scanner presses Enter: pick the kind instead of submitting
    pickKindFromBarcode();
  };

  await load();
  return { refresh: load, destroy() { el.onclick = null; el.onsubmit = null; el.onchange = null; el.onkeydown = null; } };
}
