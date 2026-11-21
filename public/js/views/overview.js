import { api, html, mount, $, debounce, cap, itemTitle, ends, plural, qs, fmtMoney, fmtWeight, statusBadge } from '../util.js';
import { app } from '../state.js';

// Where the items of a group are right now (colours match the dashboard's "Stock by type")
const PLACES = [
  { key: 'available', label: 'Available', c: '--s1' },
  { key: 'on_rental', label: 'On rental', c: '--s2' },
  { key: 'repair', label: 'Repair', c: '--s7' },
  { key: 'lost', label: 'Lost', c: '--s5' },
  { key: 'disassembled', label: 'Disassembled', c: '--s4' },
];

const SORTS = [['name', 'Category, then name'], ['total', 'Most owned first'], ['low', 'Least available first']];

// What the group is called: its description, or (if it has none) its type
const label = (g) => (g.name && g.name.trim()) || itemTitle(g);

// Link into the inventory list for this group (optionally only the ones with a given status)
const inventoryLink = (g, status, owner) => '#/inventory' + qs({ category: g.category, type: g.type, q: g.name || '', status, owner });

export default async function overviewView({ el, isActive }) {
  let data = null;
  let q = '';
  let category = '';
  let sort = 'name';
  let owner = ''; // '' = everyone's, otherwise company / personal
  const open = new Set(); // linked-set lines that are expanded to show what is in each set

  // a kind sits under its main category and under any second category its items have
  const inCategory = (g, cat) => g.category === cat || g.also.some((a) => a.category === cat);
  const allCategories = (groups) => [...new Set(groups.flatMap((g) => [g.category, ...g.also.map((a) => a.category)]))];

  const matches = (g) => {
    if (category && !inCategory(g, category)) return false;
    if (!q) return true;
    const hay = [g.category, g.type, ...g.also.flatMap((a) => [a.category, a.type]), g.name, g.male_connector, g.female_connector, g.input_connector, g.outputs, g.length_m != null ? `${g.length_m}m` : '',
      ...(g.is_set ? ['set', 'linked', ...g.sets.flatMap((st) => st.members.flatMap((m) => [m.barcode, m.label]))] : [])]
      .join(' ').toLowerCase();
    return q.toLowerCase().split(/\s+/).every((t) => hay.includes(t));
  };

  function render() {
    if (!data) return;
    const t = data.totals;
    const shown = data.groups.filter(matches);
    if (sort === 'total') shown.sort((a, b) => b.total - a.total || label(a).localeCompare(label(b)));
    else if (sort === 'low') shown.sort((a, b) => a.available - b.available || label(a).localeCompare(label(b)));
    const categories = allCategories(data.groups);

    // Replacement value of the whole line, and a note when some of its items have none recorded
    // Weight of the whole line (every item of it added up), and a note when some of its items have none recorded
    const weightCell = (g) => html`<td class="num nowrap">${g.weight_kg ? fmtWeight(g.weight_kg) : html`<span class="muted">—</span>`}${g.weight_missing && g.weight_kg ? html`<div class="cell-sub" title="Items with no weight recorded">${g.weight_missing} not weighed</div>` : ''}</td>`;
    const replCell = (g) => html`<td class="num nowrap">${g.replacement_cost || !g.replacement_missing ? fmtMoney(g.replacement_cost) : html`<span class="muted">—</span>`}${g.replacement_missing && g.replacement_cost ? html`<div class="cell-sub" title="Items with no replacement cost recorded">${g.replacement_missing} not recorded</div>` : ''}</td>`;

    // Where the items of one set are, as a small tree: the item, its pair partner, its accessories indented
    const setDetail = (g) => html`<tr class="set-detail"><td colspan="7"><div class="set-instances">${g.sets.map((st, i) => html`<div class="set-instance">
      <div class="small-text muted">Set ${i + 1} · ${st.status === 'available' ? 'available' : `not available (${st.members.filter((m) => m.status !== 'in_stock').length} part${st.members.filter((m) => m.status !== 'in_stock').length === 1 ? '' : 's'} not in stock)`}</div>
      <ul class="set-list">${st.members.map((m) => html`<li style="--depth:${m.depth}">
        ${m.rel ? html`<span class="link-mark" title="${m.rel === 'pair' ? `Paired with ${m.of}` : `Accessory of ${m.of}`}">${m.rel === 'pair' ? '⇄' : '↳'}</span>` : ''}
        <a class="barcode" href="#/items/${m.id}">${m.barcode}</a> <a class="plain-link" href="#/products/${m.product_key}">${m.label}</a> ${statusBadge(m.status)}
        ${m.status === 'on_rental' && m.rental_id ? html`<a class="small-text" href="#/rentals/${m.rental_id}">${m.rental_name}</a>` : ''}</li>`)}
        ${st.kind_children.map((k) => html`<li class="kind" style="--depth:${(st.members.find((m) => m.id === k.parent_id)?.depth ?? 0) + 1}"><span class="link-mark">↳</span>any ${k.qty} × <a href="#/products/${k.kind_key}">${k.label}</a></li>`)}
      </ul></div>`)}</div></td></tr>`;

    const setRow = (g) => html`<tr>
      <td><div class="cell-main"><button class="set-toggle" type="button" data-set="${g.key}" aria-expanded="${String(open.has(g.key))}" title="Show what is in each set">${open.has(g.key) ? '▾' : '▸'} ${g.name}</button></div>
        <div class="cell-sub">Linked set of ${plural(g.parts, 'item')} · ${cap(g.category)} ${g.type}${g.sets.some((st) => st.kind_children.length) ? ` · plus ${g.sets[0].kind_children.map((k) => `any ${k.qty} × ${k.label}`).join(', ')}` : ''}</div></td>
      <td><span class="badge st-rental"><span class="ico" aria-hidden="true">⇄</span>Set</span></td>
      <td class="num"><span class="big-num" title="${plural(g.total, 'set')}">${g.total}</span></td>
      <td class="num avail ${g.available === 0 ? 'none' : g.available === g.total ? 'all' : ''}">
        <span class="big-num" title="Sets with every part in stock">${g.available}</span>
        <span class="track" role="img" aria-label="${PLACES.filter((p) => g[p.key]).map((p) => `${g[p.key]} ${p.label.toLowerCase()}`).join(', ')}">${PLACES.filter((p) => g[p.key] > 0)
          .map((p) => html`<span class="seg-fill" style="--c:var(${p.c});flex:${g[p.key]}" title="${g[p.key]} ${p.label.toLowerCase()}"></span>`)}</span></td>
      <td>${PLACES.slice(1).some((p) => g[p.key] > 0) ? html`<div class="elsewhere">${PLACES.slice(1).filter((p) => g[p.key] > 0).map((p) => html`<span class="chip-place"><span class="dot" style="--c:var(${p.c})"></span>${g[p.key]} ${p.label.toLowerCase()}</span>`)}</div>` : ''}</td>
      ${weightCell(g)}${replCell(g)}
    </tr>${open.has(g.key) ? setDetail(g) : ''}`;

    const row = (g) => (g.is_set ? setRow(g) : html`<tr>
      <td><div class="cell-main"><a class="plain-link" href="#/products/${g.key}" title="Open the product page">${label(g)}</a></div><div class="cell-sub">${itemTitle(g)}${g.also.length ? ` · also in ${g.also.map((a) => `${cap(a.category)} ${a.type}`).join(', ')}` : ''}${g.length_m != null ? ` · ${g.length_m} m` : ''}${g.personal > 0 && g.personal < g.total ? ` · ${g.personal} of ${g.total} are mine` : g.personal === g.total && g.total > 0 && !owner ? ' · all mine' : ''}</div></td>
      <td>${ends(g)}</td>
      <td class="num"><a class="big-num" href="${inventoryLink(g, undefined, owner)}" title="Show all ${g.total} in the inventory">${g.total}</a></td>
      <td class="num avail ${g.available === 0 ? 'none' : g.available === g.total ? 'all' : ''}">
        <a class="big-num" href="${inventoryLink(g, 'in_stock', owner)}" title="Show the ${g.available} available">${g.available}</a>
        <span class="track" role="img" aria-label="${PLACES.filter((p) => g[p.key]).map((p) => `${g[p.key]} ${p.label.toLowerCase()}`).join(', ')}">${PLACES.filter((p) => g[p.key] > 0)
          .map((p) => html`<span class="seg-fill" style="--c:var(${p.c});flex:${g[p.key]}" title="${g[p.key]} ${p.label.toLowerCase()}"></span>`)}</span></td>
      <td>${PLACES.slice(1).some((p) => g[p.key] > 0) ? html`<div class="elsewhere">${PLACES.slice(1).filter((p) => g[p.key] > 0).map((p) => html`<span class="chip-place"><span class="dot" style="--c:var(${p.c})"></span>${g[p.key]} ${p.label.toLowerCase()}</span>`)}</div>` : ''}</td>
      ${weightCell(g)}${replCell(g)}
    </tr>`);

    // grouped under a heading per category when sorted by name; a flat list otherwise
    const body = sort === 'name'
      ? categories.map((cat) => {
        const rows = shown.filter((g) => inCategory(g, cat));
        if (!rows.length) return '';
        const sum = (k) => rows.reduce((s, g) => s + g[k], 0);
        // the whole category's weight: every item in it added up
        const kg = sum('weight_kg');
        const unweighed = sum('weight_missing');
        return html`<tr class="group-row"><td colspan="7">${cap(cat)} <span class="muted">· ${plural(sum('total'), 'item')} in ${plural(rows.length, 'kind')}, ${sum('available')} available</span>
          <span class="group-weight" title="${unweighed ? `${plural(unweighed, 'item')} in ${cap(cat)} ${unweighed === 1 ? 'has' : 'have'} no weight recorded, so the real total is higher` : `Total weight of everything in ${cap(cat)}`}">· ${kg ? fmtWeight(kg) : 'no weights'}${unweighed ? html` <span class="muted small-text">(${unweighed} not weighed)</span>` : ''}</span></td></tr>${rows.map(row)}`;
      })
      : shown.map(row);

    mount($('#ov-results', el), shown.length ? html`<div class="table-wrap cards overview-table"><table class="data">
      <thead><tr><th>Item</th><th>Details</th><th class="num">Total</th><th class="num">Available</th><th>Not available</th><th class="num">Weight</th><th class="num">Replacement value</th></tr></thead>
      <tbody>${body}</tbody></table></div>
      <p class="muted small-text" style="margin-top:10px">Items with identical details are counted together. Click a number to see those items in the inventory. Items linked together (pairs and children) are listed as one set, which is only available when every part of it is in stock; click a set to see what is in it.${data.sold ? ` ${plural(data.sold, 'sold item')} not counted.` : ''}</p>`
      : html`<div class="card"><div class="empty">${data.groups.length ? 'Nothing matches that.' : 'No items yet. Add some from the Inventory or Bulk add pages.'}</div></div>`);

    $('#ov-sub', el).textContent = `${plural(shown.length, 'kind')} of item${shown.length === data.groups.length ? '' : ` (of ${data.groups.length})`}`;
  }

  mount(el, html`
    <div class="page-head">
      <div><h1>Stock overview</h1><div class="sub">Everything you own, grouped by identical details: how many of each, and how many are available right now. <span id="ov-sub"></span></div></div>
    </div>
    <div class="kpis" id="ov-kpis"></div>
    <div class="toolbar">
      <div class="grow"><input type="search" id="ov-q" placeholder="Search: description, type, connector, length…" aria-label="Search the overview"></div>
      <select id="ov-owner" aria-label="Owner"><option value="">All owners</option>${app.meta.owners.map((o) => html`<option value="${o}">${app.meta.ownerLabels[o]}</option>`)}</select>
      <select id="ov-category" aria-label="Category"><option value="">All categories</option></select>
      <select id="ov-sort" aria-label="Sort">${SORTS.map(([v, l]) => html`<option value="${v}">${l}</option>`)}</select>
    </div>
    <div id="ov-results"><div class="empty">Loading…</div></div>`);

  async function load() {
    const d = await api.get('/api/overview' + qs({ owner, sets: 1 }));
    if (!isActive()) return;
    data = d;
    const t = d.totals;
    mount($('#ov-kpis', el), html`
      <div class="kpi kpi-wide">
        <div class="label">${owner === 'personal' ? 'Items I own' : owner === 'company' ? 'Company items' : 'Items you own'}</div>
        <div class="value">${t.items} <span class="kpi-sub">in ${plural(t.kinds, 'kind')}</span></div>
        <div class="kpi-split"><span><span class="muted">Total weight</span> <strong>${fmtWeight(t.total_weight || 0)}</strong></span>
          <span class="${t.weight_missing ? 'kpi-warn' : 'muted'}">${t.weight_missing ? `${plural(t.weight_missing, 'item')} with no weight recorded` : 'Every item has a weight'}</span></div>
        ${t.sets ? html`<div class="note">${plural(t.sets, 'linked set')} counted as one each below</div>` : ''}</div>
      <div class="kpi"><div class="label">Total cost</div><div class="value">${fmtMoney(t.total_cost)}</div><div class="note">${t.cost_missing ? `${plural(t.cost_missing, 'item')} with no cost recorded` : 'Every item has a cost recorded'}</div></div>
      <div class="kpi"><div class="label">Total replacement cost</div><div class="value">${fmtMoney(t.total_replacement_cost)}</div><div class="note">${t.replacement_missing ? `${plural(t.replacement_missing, 'item')} with none recorded` : 'Every item has one recorded'}</div></div>
      <div class="kpi"><div class="label"><span class="dot" style="--c:var(--s1)"></span>Available</div><div class="value">${t.available}</div></div>
      <div class="kpi"><div class="label"><span class="dot" style="--c:var(--s2)"></span>On rental</div><div class="value">${t.on_rental}</div></div>
      <div class="kpi"><div class="label"><span class="dot" style="--c:var(--s7)"></span>Repair, lost or taken apart</div><div class="value">${t.repair + t.lost + t.disassembled}</div>
        <div class="note">${t.repair} repair · ${t.lost} lost · ${t.disassembled} disassembled</div></div>`);
    const sel = $('#ov-category', el);
    sel.innerHTML = '<option value="">All categories</option>' + allCategories(d.groups).map((c) => `<option value="${c}">${cap(c)}</option>`).join('');
    sel.value = category;
    render();
  }

  $('#ov-q', el).addEventListener('input', debounce((e) => { q = e.target.value.trim(); render(); }, 150));
  $('#ov-owner', el).addEventListener('change', (e) => { owner = e.target.value; load(); });
  $('#ov-category', el).addEventListener('change', (e) => { category = e.target.value; render(); });
  $('#ov-sort', el).addEventListener('change', (e) => { sort = e.target.value; render(); });
  $('#ov-results', el).addEventListener('click', (e) => {
    const b = e.target.closest('[data-set]');
    if (!b) return;
    if (open.has(b.dataset.set)) open.delete(b.dataset.set); else open.add(b.dataset.set);
    render();
  });

  await load();
  return { refresh: load };
}
