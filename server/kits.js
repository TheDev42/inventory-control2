/* Linked kit beyond single barcodes.
   - Child categories: an accessory that can be ANY item of a kind (product), with a quantity — "this speaker needs
     any 1 of the 2 m IEC leads". Stored in item_kind_links; packing it on a rental is just scanning matching items.
   - Linked sets: items joined by pair / child links (item_links) belong together, so the Stock overview lists the
     whole set as one line with one "available" count instead of counting each part on its own. */
import { all, get, run, tx, nowIso, logEvent, HttpError } from './db.js';
import { cap, formatOutputs, formatLayout, kindKey, normalizeBarcode, parseOwner } from './catalog.js';
import { itemSelect, getItem, getItemByBarcode } from './items.js';

const cmpStr = (a, b) => String(a ?? '').localeCompare(String(b ?? ''), 'en', { numeric: true, sensitivity: 'base' });

// "16A to 13A / 10 m": the connectors and length, the same wording the hire site and kit requirements use
function detailLine(g) {
  const parts = [];
  if (g.input_connector || g.outputs) {
    const outs = formatOutputs(g.outputs);
    parts.push([g.input_connector && `${g.input_connector} in`, outs && `${outs} out`].filter(Boolean).join(' to '));
  } else if (g.male_connector || g.female_connector) {
    parts.push([g.male_connector, g.female_connector].filter(Boolean).join(' to '));
  }
  if (g.layout_values) parts.push(formatLayout(g.layout_values, ', '));
  if (g.length_m != null) parts.push(`${g.length_m} m`);
  return parts.join(' / ') || null;
}

const itemLabel = (it) => (it.name && it.name.trim()) || `${cap(it.category)} ${it.type}`;

/* ---------- kinds (products) ---------- */

// Every kind of item that is not sold, by kind key: its name (from the newest item), details, how many there are,
// and the in-stock ones that could go out right now (newest test not failed), in barcode order.
export function kindIndex() {
  const map = new Map();
  for (const it of all(`${itemSelect()} WHERE i.status != 'sold' ORDER BY i.barcode COLLATE NOCASE`)) {
    const key = kindKey(it);
    let k = map.get(key);
    if (!k) { k = { key, newest: it, total: 0, available: 0, stock_ids: [] }; map.set(key, k); }
    if (it.id > k.newest.id) k.newest = it;
    k.total++;
    if (it.status === 'in_stock') {
      k.available++;
      if (it.pat_status !== 'failed') k.stock_ids.push(it.id);
    }
  }
  for (const k of map.values()) {
    Object.assign(k, { label: itemLabel(k.newest), details: detailLine(k.newest), category: k.newest.category, type: k.newest.type });
    delete k.newest;
  }
  return map;
}

// An item's child categories, with the kind's current name and how many of it there are
export function kindLinksOf(parentId, index = kindIndex()) {
  return all('SELECT * FROM item_kind_links WHERE parent_id = ? ORDER BY id', parentId).map((r) => {
    const k = index.get(r.kind_key);
    return {
      id: r.id, kind_key: r.kind_key, qty: r.qty,
      label: k?.label ?? r.label, details: k ? k.details : r.details, category: k?.category ?? r.category, type: k?.type ?? r.type,
      total: k?.total ?? 0, available: k?.available ?? 0,
    };
  });
}

function cleanQty(v) {
  const n = v === undefined || v === null || v === '' ? 1 : Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 99) throw new HttpError(400, 'Quantity must be a whole number from 1 to 99');
  return n;
}

// Adds a child category to an item: give either `kindKey` (picked from the list) or `barcode` (any item of that
// kind, scanned — its kind is used, not that one barcode). Adding a kind it already has just changes the quantity.
export function addKindLink(itemId, { kindKey: key, barcode, qty } = {}) {
  const item = getItem(itemId);
  if (!item) throw new HttpError(404, 'Item not found');
  const n = cleanQty(qty);
  let k = String(key ?? '').trim();
  if (!k) {
    const code = normalizeBarcode(barcode);
    if (!code) throw new HttpError(400, 'Choose a kind of item, or scan one of its barcodes');
    const other = getItemByBarcode(code);
    if (!other) throw new HttpError(404, `No item has the barcode ${code}`);
    k = kindKey(other);
  }
  if (!/^[a-f0-9]{16}$/.test(k)) throw new HttpError(400, 'Invalid kind of item');
  if (k === kindKey(item)) throw new HttpError(400, 'That is the same kind of item as this one — link a particular barcode as a pair instead');
  const kind = kindIndex().get(k);
  if (!kind) throw new HttpError(404, 'There are no items of that kind');
  tx(() => {
    const existing = get('SELECT * FROM item_kind_links WHERE parent_id = ? AND kind_key = ?', itemId, k);
    if (existing) {
      run('UPDATE item_kind_links SET qty = ?, label = ?, details = ?, category = ?, type = ? WHERE id = ?', n, kind.label, kind.details, kind.category, kind.type, existing.id);
      logEvent({ action: 'linked', item, detail: `Child category "${kind.label}" on ${item.barcode} changed to ${n}` });
    } else {
      run(`INSERT INTO item_kind_links (parent_id, kind_key, qty, label, details, category, type, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        itemId, k, n, kind.label, kind.details, kind.category, kind.type, nowIso());
      logEvent({ action: 'linked', item, detail: `Child category added to ${item.barcode}: any ${n} × ${kind.label}` });
    }
  });
  return kindLinksOf(itemId);
}

export function updateKindLink(itemId, linkId, qty) {
  const link = get('SELECT * FROM item_kind_links WHERE id = ? AND parent_id = ?', linkId, itemId);
  if (!link) throw new HttpError(404, 'Child category not found');
  const n = cleanQty(qty);
  run('UPDATE item_kind_links SET qty = ? WHERE id = ?', n, linkId);
  logEvent({ action: 'linked', item: getItem(itemId), detail: `Child category "${link.label}" changed to ${n}` });
  return kindLinksOf(itemId);
}

export function removeKindLink(itemId, linkId) {
  const link = get('SELECT * FROM item_kind_links WHERE id = ? AND parent_id = ?', linkId, itemId);
  if (!link) throw new HttpError(404, 'Child category not found');
  run('DELETE FROM item_kind_links WHERE id = ?', linkId);
  logEvent({ action: 'unlinked', item: getItem(itemId), detail: `Child category "${link.label}" removed` });
  return kindLinksOf(itemId);
}

/* ---------- linked sets ---------- */

const SET_STATUS_ORDER = ['on_rental', 'repair', 'lost', 'disassembled'];

// Groups items joined by pair / child links into sets (everything connected, however indirectly: if A and B both
// have child C, A, B and C are one set). Sold items are left out. Only sets of two or more items are returned.
// Each set lists its members in the order they read best: an item, its pair partner, then its accessories (indented).
function buildSets(items) {
  const byId = new Map(items.map((it) => [it.id, it]));
  const links = all('SELECT parent_id, child_id, kind FROM item_links').filter((l) => byId.has(l.parent_id) && byId.has(l.child_id));
  const up = new Map();
  const find = (x) => { while (up.get(x) !== x) { up.set(x, up.get(up.get(x))); x = up.get(x); } return x; };
  for (const l of links) for (const id of [l.parent_id, l.child_id]) if (!up.has(id)) up.set(id, id);
  for (const l of links) { const a = find(l.parent_id); const b = find(l.child_id); if (a !== b) up.set(a, b); }
  const groups = new Map();
  for (const id of up.keys()) { const r = find(id); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(byId.get(id)); }

  const pairsOf = new Map();
  const kidsOf = new Map();
  const hasParent = new Set();
  const add = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };
  for (const l of links) {
    if (l.kind === 'pair') { add(pairsOf, l.parent_id, l.child_id); add(pairsOf, l.child_id, l.parent_id); } else { add(kidsOf, l.parent_id, l.child_id); hasParent.add(l.child_id); }
  }

  const sets = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    members.sort((a, b) => cmpStr(a.barcode, b.barcode));
    const placed = new Set();
    const order = [];
    const emit = (start, depth, rel, of) => {
      const unit = [start];
      placed.add(start.id);
      for (let i = 0; i < unit.length; i++) {
        for (const pid of pairsOf.get(unit[i].id) || []) if (!placed.has(pid)) { placed.add(pid); unit.push(byId.get(pid)); }
      }
      unit.forEach((it, i) => order.push({ it, depth, rel: i ? 'pair' : rel, of: i ? unit[0].barcode : of }));
      for (const it of unit) for (const cid of (kidsOf.get(it.id) || []).map((c) => byId.get(c)).sort((a, b) => cmpStr(a.barcode, b.barcode))) {
        if (!placed.has(cid.id)) emit(cid, depth + 1, 'child', it.barcode);
      }
    };
    for (const it of members) if (!placed.has(it.id) && !hasParent.has(it.id)) emit(it, 0, '', null);
    for (const it of members) if (!placed.has(it.id)) emit(it, 0, '', null); // linked in a loop: nothing to hang it under
    sets.push(order);
  }
  return sets;
}

// One set as the UI shows it
function describeSet(order, index) {
  const members = order.map(({ it, depth, rel, of }) => ({
    id: it.id, barcode: it.barcode, label: itemLabel(it), category: it.category, type: it.type, name: it.name,
    status: it.status, rental_id: it.rental_id, rental_name: it.rental_name, owner: it.owner,
    product_key: kindKey(it), depth, rel, of, replacement_cost: it.replacement_cost, weight_kg: it.weight_kg,
  }));
  const ids = members.map((m) => m.id);
  const kindChildren = ids.length
    ? all(`SELECT * FROM item_kind_links WHERE parent_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, ...ids).map((r) => ({
      parent_id: r.parent_id, parent_barcode: members.find((m) => m.id === r.parent_id)?.barcode, kind_key: r.kind_key, qty: r.qty,
      label: index.get(r.kind_key)?.label ?? r.label, details: index.get(r.kind_key)?.details ?? r.details,
    }))
    : [];
  const notIn = members.filter((m) => m.status !== 'in_stock').map((m) => m.status);
  const status = notIn.length ? SET_STATUS_ORDER.find((s) => notIn.includes(s)) || notIn[0] : 'available';
  return { members, kind_children: kindChildren, status, root: members[0] };
}

// "TX + RX + 2 × PSU" from the set's members, in order
function setLabel(set) {
  const counts = new Map();
  for (const m of set.members) counts.set(m.label, (counts.get(m.label) || 0) + 1);
  return [...counts.entries()].map(([l, n]) => (n > 1 ? `${n} × ${l}` : l)).join(' + ');
}

// The linked set an item belongs to (null when it is not linked to anything that is not sold)
export function setOf(itemId) {
  const items = all(`${itemSelect()} WHERE i.status != 'sold'`);
  const order = buildSets(items).find((o) => o.some((x) => x.it.id === itemId));
  return order ? describeSet(order, kindIndex()) : null;
}

// The Stock overview's linked-set lines: identical sets (the same kinds of item, and the same child categories)
// share one line with how many sets there are and how many are complete and available. A set counts as available
// only when every item in it is in stock; otherwise it is wherever its first missing part is (on rental first).
// `memberIds` is every item in a set, so the overview can leave them out of their own product lines.
export function overviewSets(ownerFilter) {
  const owner = ownerFilter ? parseOwner(ownerFilter) : null;
  const items = all(`${itemSelect()} WHERE i.status != 'sold'`);
  const index = kindIndex();
  const memberIds = new Set();
  const lines = new Map();
  for (const order of buildSets(items)) {
    for (const x of order) memberIds.add(x.it.id);
    const set = describeSet(order, index);
    if (owner && !set.members.some((m) => m.owner === owner)) continue;
    const signature = [...set.members.map((m) => m.product_key).sort(), '|', ...set.kind_children.map((c) => `${c.kind_key}x${c.qty}`).sort()].join(',');
    let line = lines.get(signature);
    if (!line) {
      line = {
        key: `set-${kindKey({ category: 'set', type: signature })}`, is_set: true,
        category: set.root.category, type: set.root.type, name: setLabel(set), parts: set.members.length,
        total: 0, available: 0, on_rental: 0, repair: 0, lost: 0, disassembled: 0, personal: 0,
        replacement_cost: 0, replacement_missing: 0, weight_kg: 0, weight_missing: 0, also: [], sets: [],
      };
      lines.set(signature, line);
    }
    line.total++;
    if (set.status === 'available') line.available++;
    else if (line[set.status] !== undefined) line[set.status]++;
    if (set.members.every((m) => m.owner === 'personal')) line.personal++;
    for (const m of set.members) {
      if (m.replacement_cost == null) line.replacement_missing++; else line.replacement_cost += m.replacement_cost;
      if (m.weight_kg == null) line.weight_missing++; else line.weight_kg += m.weight_kg;
    }
    line.sets.push(set);
  }
  return { lines: [...lines.values()], memberIds };
}

/* ---------- hire site: linked sets listed as one item ---------- */

// The key a kind of linked set is known by on the hire site: "s-" + 16 hex characters, from what is in it
export const setKeyOf = (signature) => `s-${kindKey({ category: 'set', type: signature })}`;

// Every kind of linked set, for the hire catalogue. Identical sets (the same kinds of item) share one listing; a set
// is free only when none of its items is busy (`busyIds`: items that cannot go out for the dates asked about).
// `set_keys` is how many of each kind one set is made of, so a booking can tell when a whole set has been packed.
// `excluded(item)`: items that are not offered on the hire site at all (a barcode marked not for hire, or a kind
// hidden from the site). They are left out before the sets are worked out, so a set is hired without them.
export function hireSets(busyIds, excluded = () => false) {
  const items = all(`${itemSelect()} WHERE i.status != 'sold'`).filter((it) => !excluded(it));
  const index = kindIndex();
  const memberIds = new Set();
  const lines = new Map();
  for (const order of buildSets(items)) {
    for (const x of order) memberIds.add(x.it.id);
    const set = describeSet(order, index);
    const setKeys = {};
    for (const m of set.members) setKeys[m.product_key] = (setKeys[m.product_key] || 0) + 1;
    const signature = Object.keys(setKeys).sort().map((k) => `${k}x${setKeys[k]}`).join(',');
    let line = lines.get(signature);
    if (!line) {
      const kinds = new Map();
      for (const m of set.members) {
        const k = kinds.get(m.product_key);
        if (k) k.count++;
        else kinds.set(m.product_key, { key: m.product_key, name: m.label, details: index.get(m.product_key)?.details ?? null, count: 1 });
      }
      // child categories on its items (e.g. "any 1 charger"): they go out with the set, so the site says so
      const children = new Map();
      for (const c of set.kind_children) {
        const k = children.get(c.kind_key);
        if (k) k.qty += c.qty;
        else children.set(c.kind_key, { key: c.kind_key, label: c.label, details: c.details ?? null, qty: c.qty });
      }
      line = {
        key: setKeyOf(signature), category: set.root.category, type: set.root.type, name: setLabel(set),
        set_keys: setKeys, parts: set.members.length, total: 0, available: 0,
        members: [...kinds.values()].map((k) => ({ key: k.key, label: k.name, qty: k.count, details: k.details })),
        children: [...children.values()],
      };
      lines.set(signature, line);
    }
    line.total++;
    if (!set.members.some((m) => busyIds.has(m.id))) line.available++;
  }
  return { lines: [...lines.values()], memberIds };
}

/* ---------- rentals: child categories that a job still needs ---------- */

// For the rental page. `links`: extra parent → child links so that lines filling a parent's child category are
// listed under it. `missing`: while kit can still go out, each kind that lines still out need more of than the
// rental has out, with how many short and which in-stock ones could be added.
export function rentalKindNeeds(rental, lines) {
  if (!lines.length) return { links: [], missing: [] };
  const ids = [...new Set(lines.map((l) => l.id))];
  const rows = all(`SELECT * FROM item_kind_links WHERE parent_id IN (${ids.map(() => '?').join(',')}) ORDER BY parent_id, id`, ...ids);
  if (!rows.length) return { links: [], missing: [] };
  const byId = new Map(lines.map((l) => [l.id, l]));
  const isOut = (l) => l.outcome === null && l.status === 'on_rental';
  const directChildren = new Set(all(
    `SELECT child_id FROM item_links WHERE kind = 'child' AND parent_id IN (${ids.map(() => '?').join(',')})`, ...ids).map((r) => r.child_id));

  // hang matching lines under their parent (out lines with out parents first)
  const taken = new Set();
  const links = [];
  for (const r of rows) {
    const parent = byId.get(r.parent_id);
    const candidates = lines.filter((l) => l.product_key === r.kind_key && l.id !== parent.id && !taken.has(l.id) && !directChildren.has(l.id))
      .sort((a, b) => Number(isOut(b) === isOut(parent)) - Number(isOut(a) === isOut(parent)));
    for (const c of candidates.slice(0, r.qty)) { taken.add(c.id); links.push({ id: `k${r.id}-${c.id}`, parent_id: parent.id, child_id: c.id, kind: 'child' }); }
  }

  const missing = [];
  if (rental.status === 'active' && !rental.ended_at) {
    const index = kindIndex();
    const need = new Map();
    for (const r of rows) {
      const parent = byId.get(r.parent_id);
      if (!isOut(parent)) continue;
      let n = need.get(r.kind_key);
      if (!n) { n = { qty: 0, for: [], label: r.label, details: r.details }; need.set(r.kind_key, n); }
      n.qty += r.qty;
      n.for.push({ id: parent.id, barcode: parent.barcode, name: parent.name, category: parent.category, type: parent.type });
    }
    for (const [key, n] of need) {
      const have = lines.filter((l) => isOut(l) && l.product_key === key).length;
      if (have >= n.qty) continue;
      const k = index.get(key);
      const short = n.qty - have;
      missing.push({
        kind: 'kind', kind_key: key, label: k?.label ?? n.label, details: k ? k.details : n.details,
        needed: n.qty, have, short, available: k?.available ?? 0, stock_ids: (k?.stock_ids ?? []).slice(0, short), for: n.for,
      });
    }
  }
  return { links, missing };
}

// For a scan message: "1 × IEC lead" for each child category of this item that its job still needs more of
export function kindShortfallFor(item, rentalId) {
  const mine = all('SELECT * FROM item_kind_links WHERE parent_id = ?', item.id);
  if (!mine.length) return [];
  const index = kindIndex();
  const out = all(`${itemSelect()} WHERE i.rental_id = ? AND i.status = 'on_rental'`, rentalId);
  const outIds = out.map((it) => it.id);
  const all_ = outIds.length ? all(`SELECT * FROM item_kind_links WHERE parent_id IN (${outIds.map(() => '?').join(',')})`, ...outIds) : [];
  return mine.map((r) => {
    const needed = all_.filter((x) => x.kind_key === r.kind_key).reduce((s, x) => s + x.qty, 0);
    const have = out.filter((it) => kindKey(it) === r.kind_key).length;
    return needed > have ? `${needed - have} × ${index.get(r.kind_key)?.label ?? r.label}` : null;
  }).filter(Boolean);
}
