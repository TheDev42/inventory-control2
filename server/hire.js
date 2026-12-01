/* Public hire site: the data behind the customer-facing catalogue on port 90.
   Everything here is derived from the inventory, so there is no second catalogue to keep up to date:
   sub-categories are the category/type pairs that have stock, and an "item type" is a group of
   identical items (the same grouping the Stock overview uses). The only things stored are the
   pictures and about-text an admin adds, and the hire requests customers send in. */
import crypto from 'node:crypto';
import { all, get, run, tx, db, nowIso, today, logEvent, HttpError, ensureColumn } from './db.js';
import { cap, formatOutputs, formatLayout, kindKey, packedTowards } from './catalog.js';
import { createRental as createRentalRow } from './rentals.js';
import { hireSets } from './kits.js';
import { categoryOrder } from './categories.js';

db.exec(`
-- Picture, about text, display order and (for an item type) a section label like "16A" or "32A", for a
-- sub-category ('subcategory'), an item type ('type'), or the site itself ('site', key 'logo').
CREATE TABLE IF NOT EXISTS hire_meta (
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  label TEXT,
  about TEXT,
  image BLOB,
  image_mime TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope, key)
);

CREATE TABLE IF NOT EXISTS hire_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reference TEXT NOT NULL UNIQUE,
  client TEXT NOT NULL,
  event TEXT NOT NULL,
  renter_name TEXT NOT NULL,
  renter_email TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'new',
  rental_id INTEGER REFERENCES rentals(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hire_req_status ON hire_requests(status);

CREATE TABLE IF NOT EXISTS hire_request_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL REFERENCES hire_requests(id) ON DELETE CASCADE,
  type_key TEXT NOT NULL,
  label TEXT NOT NULL,
  details TEXT,
  qty INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hire_lines_req ON hire_request_lines(request_id);

-- Combined items: several kinds listed on the site as one (e.g. 0.5 m and 1 m IEC leads as "Short IEC leads").
-- A customer books a quantity of the combined item and any mix of its kinds can be packed for it. Its
-- picture, wording, order and section live in hire_meta like any other item, under the key "g-<id>".
CREATE TABLE IF NOT EXISTS hire_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS hire_group_members (
  kind_key TEXT PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES hire_groups(id) ON DELETE CASCADE,
  added_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hire_group_members ON hire_group_members(group_id);

-- More pictures of an item, shown only on its own page (as a carousel after the main picture, which stays in
-- hire_meta and is the one used on the tiles). Keyed like hire_meta: a kind key, or "g-<id>" for a combined item.
CREATE TABLE IF NOT EXISTS hire_images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL,
  image BLOB NOT NULL,
  image_mime TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hire_images_key ON hire_images(key);

-- Multi-part items: several kinds that only work together, hired as ONE item with a set number of each — e.g.
-- 1 transmitter + 1 receiver + 4 belt packs. It is free only when there are enough free of every part, and a booking
-- of it counts as packed once a complete set of parts is on the rental. Its picture, wording, order and section live in
-- hire_meta under the key "b-<id>". A kind can be part of one multi-part item, and is then not listed on its own.
CREATE TABLE IF NOT EXISTS hire_bundles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS hire_bundle_parts (
  kind_key TEXT PRIMARY KEY,
  bundle_id INTEGER NOT NULL REFERENCES hire_bundles(id) ON DELETE CASCADE,
  qty INTEGER NOT NULL DEFAULT 1,
  added_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hire_bundle_parts ON hire_bundle_parts(bundle_id);
`);
ensureColumn('hire_meta', 'hidden', 'INTEGER NOT NULL DEFAULT 0'); // scope='type': 1 = this item (a whole kind, combined item, set…) is not listed on the site
ensureColumn('hire_meta', 'section', 'TEXT'); // only meaningful for scope='type': groups it under a heading within its sub-category
ensureColumn('hire_meta', 'hide_secondary', 'INTEGER NOT NULL DEFAULT 0'); // scope='type': 1 = list it under its main sub-category only, not its second one
ensureColumn('hire_meta', 'sort_order', 'INTEGER'); // manual display order; NULL sorts after everything that has been arranged

export const IMAGE_MIMES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
export const SCOPES = new Set(['subcategory', 'type', 'site']);

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s ?? ''));
const cmpStr = (a, b) => String(a ?? '').localeCompare(String(b ?? ''), 'en', { numeric: true, sensitivity: 'base' });

// A manual sort_order (set from the admin's Reorder control) wins; anything not yet arranged (NULL)
// sorts after everything that has been, falling back to `fallback` so new stock lands somewhere sensible.
const bySortOrder = (fallback) => (a, b) => {
  if (a.sort_order == null && b.sort_order == null) return fallback(a, b);
  if (a.sort_order == null) return 1;
  if (b.sort_order == null) return -1;
  return a.sort_order - b.sort_order || fallback(a, b);
};

/* ---------- keys ---------- */

// A combined item's key: "g-12". Ordinary kinds are 16 hex characters (catalog.js kindKey).
export const groupKey = (id) => `g-${id}`;
const groupIdOf = (key) => (/^g-\d{1,9}$/.test(String(key)) ? Number(String(key).slice(2)) : null);
// A multi-part item's key: "b-3"
export const bundleKey = (id) => `b-${id}`;
const bundleIdOf = (key) => (/^b-\d{1,9}$/.test(String(key)) ? Number(String(key).slice(2)) : null);
const ITEM_KEY = /^(?:[a-f0-9]{16}|g-\d{1,9}|b-\d{1,9})$/;
const KIND_KEY = /^[a-f0-9]{16}$/;
// A linked set's key: "s-" + 16 hex characters (kits.js setKeyOf). It has a picture and wording like any item, but
// cannot be put in a combined item.
const SET_KEY = /^s-[a-f0-9]{16}$/;

// A sub-category is a category/type pair: "power-cable", "lighting-light".
export const subSlug = (category, type) =>
  `${String(category).toLowerCase()}-${String(type).toLowerCase()}`.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/* ---------- availability ---------- */

// Items that cannot go out at all, plus (when dates are given) items already promised to an active
// rental whose window overlaps the one asked for. With no dates, "available" just means in stock now.
//
// A rental with no end date, or one that is physically still out past its end date, counts as
// overlapping everything: nobody can say when that kit is coming back, so it is not offered.
function stockRows(startDate, endDate) {
  if (isDate(startDate) && isDate(endDate)) {
    const t = today(); // generated here, never user input, so it is safe to inline
    return all(
      `SELECT i.id, i.category, i.type, i.category2, i.type2, i.name, i.male_connector, i.female_connector, i.input_connector, i.outputs, i.layout_values, i.length_m,
         (i.status IN ('lost','disassembled','repair')
          OR EXISTS (SELECT 1 FROM rental_items ri JOIN rentals r ON r.id = ri.rental_id
                     WHERE ri.item_id = i.id AND ri.outcome IS NULL AND r.status = 'active'
                       AND (r.start_date IS NULL OR r.start_date <= ?)
                       AND (r.end_date IS NULL OR r.end_date >= ?
                            OR (r.end_date < '${t}' AND i.status = 'on_rental')))) AS busy
       FROM items i WHERE i.status != 'sold' AND i.unrentable = 0 ORDER BY i.id`,
      endDate, startDate
    );
  }
  return all(
    `SELECT id, category, type, category2, type2, name, male_connector, female_connector, input_connector, outputs, layout_values, length_m,
       (status != 'in_stock') AS busy
     FROM items WHERE status != 'sold' AND unrentable = 0 ORDER BY id`
  );
}

// Outstanding (not-yet-packed) quantity on OTHER active rentals whose dates overlap the window being
// checked, per kind. A hire request becomes a real active rental the moment it is submitted, but it
// names kinds and quantities, not barcodes — until someone actually packs it, nothing else would stop
// a second booking being offered the same stock unless this is subtracted too. Only matters when dates
// are given: an unpacked future booking shouldn't affect "what's in stock right now" browsing.
function reservedByKind(startDate, endDate) {
  const reserved = new Map();
  const reqRows = all(
    `SELECT rq.rental_id, rq.kind_key, rq.member_keys, rq.set_keys, rq.qty
     FROM rental_requirements rq JOIN rentals r ON r.id = rq.rental_id
     WHERE r.status = 'active' AND (r.start_date IS NULL OR r.start_date <= ?) AND (r.end_date IS NULL OR r.end_date >= ?)`,
    endDate, startDate
  );
  if (!reqRows.length) return reserved;
  const packedRows = all(
    `SELECT ri.rental_id, i.category, i.type, i.name, i.male_connector, i.female_connector, i.input_connector, i.outputs, i.layout_values, i.length_m
     FROM rental_items ri JOIN items i ON i.id = ri.item_id JOIN rentals r ON r.id = ri.rental_id
     WHERE ri.outcome IS NULL AND r.status = 'active' AND (r.start_date IS NULL OR r.start_date <= ?) AND (r.end_date IS NULL OR r.end_date >= ?)`,
    endDate, startDate
  );
  const packedByRental = new Map(); // rental_id -> Map<kind_key, count>
  for (const row of packedRows) {
    let m = packedByRental.get(row.rental_id);
    if (!m) packedByRental.set(row.rental_id, (m = new Map()));
    const k = kindKey(row);
    m.set(k, (m.get(k) || 0) + 1);
  }
  for (const rq of reqRows) {
    // a combined item's requirement is filled by any of its kinds, and is reserved against the combined item
    const packed = packedTowards(rq, packedByRental.get(rq.rental_id) || new Map());
    const outstanding = Math.max(0, rq.qty - packed);
    if (outstanding) reserved.set(rq.kind_key, (reserved.get(rq.kind_key) || 0) + outstanding);
  }
  return reserved;
}

// The kinds that fill a requirement: its own kind, or every kind of the combined item it was booked as
export function requirementKeys(rq) {
  if (rq.member_keys) {
    try { const keys = JSON.parse(rq.member_keys); if (Array.isArray(keys) && keys.length) return keys.map(String); } catch { /* fall through */ }
  }
  return [rq.kind_key];
}

/* ---------- the catalogue ---------- */

// One line describing the kit, for the grids, the request and the admin list
export function detailLine(g) {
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

// Every item type with stock, grouped like the Stock overview and labelled with its commonest spelling.
function groupTypes(startDate, endDate) {
  const dated = isDate(startDate) && isDate(endDate);
  const groups = new Map();
  const rows = stockRows(startDate, endDate); // barcodes marked not for hire are already left out
  // Kinds hidden from the site (e.g. remote controls) are left out of linked sets, so a set is hired without them.
  // They are still listed (tagged `hidden`) so the admin can switch them back on; the public site drops them.
  const hiddenKeys = new Set(all(`SELECT key FROM hire_meta WHERE scope = 'type' AND hidden = 1`).map((m) => m.key));
  const keyOf = new Map(rows.map((r) => [r.id, kindKey(r)]));
  // items linked together (pairs and children) are hired as one set, so they are not listed on their own
  const sets = hireSets(new Set(rows.filter((r) => r.busy).map((r) => r.id)),
    (it) => it.unrentable || hiddenKeys.has(keyOf.get(it.id) ?? kindKey(it)));
  for (const r of rows) {
    if (sets.memberIds.has(r.id)) continue;
    const key = keyOf.get(r.id);
    let g = groups.get(key);
    if (!g) {
      g = {
        key, category: r.category, type: r.type, subcategory: subSlug(r.category, r.type),
        outputs: r.outputs, layout_values: r.layout_values, length_m: r.length_m, total: 0, available: 0, spellings: {}, also: new Map(),
      };
      groups.set(key, g);
    }
    // A second category/type on any of its items lists the whole kind there too. It stays one kind with one
    // key, so the picture, wording and bookings are the same ones wherever it is shown.
    if (r.category2 && r.type2) {
      const slug = subSlug(r.category2, r.type2);
      if (slug !== g.subcategory) g.also.set(slug, { slug, category: r.category2, type: r.type2 });
    }
    g.total++;
    if (!r.busy) g.available++;
    for (const f of ['name', 'male_connector', 'female_connector', 'input_connector']) {
      const v = String(r[f] ?? '').trim();
      if (v) { g.spellings[f] ??= new Map(); g.spellings[f].set(v, (g.spellings[f].get(v) || 0) + 1); }
    }
  }
  // Child categories ("any 1 charger") on a kind's items go out with each one, so the site lists them as included.
  // Items of a kind can disagree (one charger missed off a barcode): the most any of them needs is what is shown.
  const childrenOf = new Map(); // kind key -> Map<child kind key, { key, label, details, qty }>
  for (const l of all('SELECT parent_id, kind_key, qty, label, details FROM item_kind_links ORDER BY id')) {
    const parent = keyOf.get(l.parent_id);
    if (!parent || sets.memberIds.has(l.parent_id) || l.kind_key === parent) continue; // a set says its own children
    let m = childrenOf.get(parent);
    if (!m) childrenOf.set(parent, (m = new Map()));
    const c = m.get(l.kind_key);
    if (c) c.qty = Math.max(c.qty, l.qty);
    else m.set(l.kind_key, { key: l.kind_key, label: l.label, details: l.details ?? null, qty: l.qty });
  }
  for (const g of groups.values()) g.children = [...(childrenOf.get(g.key)?.values() || [])];
  const reservedKinds = dated ? reservedByKind(startDate, endDate) : null;
  if (reservedKinds) for (const g of groups.values()) g.available = Math.max(0, g.available - (reservedKinds.get(g.key) || 0));
  const commonest = (m) => (m ? [...m.entries()].sort((a, b) => b[1] - a[1])[0][0] : null);
  const metaByKey = new Map(all(`SELECT key, label, about, section, sort_order, hide_secondary, hidden, image IS NOT NULL AS has_image FROM hire_meta WHERE scope = 'type'`).map((m) => [m.key, m]));
  const extras = extraImageIds();
  const list = [...groups.values()].map(({ spellings, also, ...g }) => {
    const out = {
      ...g,
      also: [...also.values()],
      name: commonest(spellings.name),
      male_connector: commonest(spellings.male_connector),
      female_connector: commonest(spellings.female_connector),
      input_connector: commonest(spellings.input_connector),
    };
    const meta = metaByKey.get(g.key);
    out.label = (meta?.label || out.name || `${cap(g.category)} ${g.type}`).trim();
    out.about = meta?.about || null;
    out.section = meta?.section || null;
    out.sort_order = meta?.sort_order ?? null;
    out.hide_secondary = !!meta?.hide_secondary;
    out.image = !!meta?.has_image;
    out.extra_images = extras.get(g.key) || [];
    out.details = detailLine(out);
    return out;
  });
  // kinds hidden from the site are not put into combined items or multi-part items
  const shown = list.filter((k) => !hiddenKeys.has(k.key));
  list.push(...bundleItems(shown, metaByKey, reservedKinds || new Map(), extras));
  list.push(...combinedItems(shown.filter((k) => !k.bundle), metaByKey, reservedKinds || new Map(), extras));
  list.push(...setItems(sets.lines, metaByKey, reservedKinds || new Map(), extras));
  // what comes with each item: named as the site names that kind, and leaving out kinds hidden from the site
  const byKey = new Map(list.map((t) => [t.key, t]));
  for (const t of list) {
    t.children = (t.children || []).filter((c) => !hiddenKeys.has(c.key)).map((c) => {
      const k = byKey.get(c.key);
      return k ? { ...c, label: k.label, details: k.details } : c;
    });
  }
  for (const t of list) t.hidden = !!metaByKey.get(t.key)?.hidden;
  list.sort(bySortOrder((a, b) => cmpStr(a.label, b.label) || (a.length_m ?? 0) - (b.length_m ?? 0)));
  return list;
}

// Builds a combined item from its kinds (each kind is tagged with `group`, so the listing can leave it out).
// Its total and free count are the sum of its kinds', less any bookings made against the combined item
// that have not been packed yet. Connectors / length show only when every kind has the same one.
function combinedItems(kinds, metaByKey, reserved, extras) {
  const byKey = new Map(kinds.map((k) => [k.key, k]));
  const groups = new Map();
  for (const m of all(`SELECT m.kind_key, g.id, g.name FROM hire_group_members m JOIN hire_groups g ON g.id = m.group_id ORDER BY m.added_at, m.rowid`)) {
    const kind = byKey.get(m.kind_key);
    if (!kind) continue; // nothing of that kind in stock any more
    let g = groups.get(m.id);
    if (!g) groups.set(m.id, (g = { id: m.id, name: m.name, kinds: [] }));
    g.kinds.push(kind);
  }
  const out = [];
  for (const g of groups.values()) {
    const key = groupKey(g.id);
    const ks = [...g.kinds].sort((a, b) => cmpStr(a.label, b.label) || (a.length_m ?? 0) - (b.length_m ?? 0));
    for (const k of ks) k.group = key;
    const same = (f) => (ks.every((k) => String(k[f] ?? '') === String(ks[0][f] ?? '')) ? ks[0][f] ?? null : null);
    // listed under the sub-category most of its kinds are in, and also under every other one they are in
    const counts = new Map();
    for (const k of ks) counts.set(k.subcategory, (counts.get(k.subcategory) || 0) + 1);
    const main = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    const home = ks.find((k) => k.subcategory === main);
    const also = new Map();
    for (const k of ks) {
      if (k.subcategory !== main) also.set(k.subcategory, { slug: k.subcategory, category: k.category, type: k.type });
      for (const a of k.also) if (a.slug !== main) also.set(a.slug, a);
    }
    const common = {
      male_connector: same('male_connector'), female_connector: same('female_connector'),
      input_connector: same('input_connector'), outputs: same('outputs'), length_m: same('length_m'),
    };
    const lengths = [...new Set(ks.map((k) => k.length_m).filter((v) => v != null))].sort((a, b) => a - b);
    const ends = detailLine({ ...common, length_m: null });
    const details = [ends, lengths.length ? lengths.map((l) => `${l} m`).join(', ') : null].filter(Boolean).join(' / ') || null;
    const meta = metaByKey.get(key);
    const available = ks.reduce((n, k) => n + k.available, 0) - (reserved.get(key) || 0);
    out.push({
      key, combined: true, category: home.category, type: home.type, subcategory: main,
      ...common, name: g.name, also: [...also.values()],
      total: ks.reduce((n, k) => n + k.total, 0), available: Math.max(0, available),
      label: (meta?.label || g.name).trim(), about: meta?.about || null, section: meta?.section || null,
      sort_order: meta?.sort_order ?? null, hide_secondary: !!meta?.hide_secondary, image: !!meta?.has_image, extra_images: extras.get(key) || [],
      details,
      members: ks.map((k) => ({ key: k.key, label: k.label, details: k.details, length_m: k.length_m, total: k.total, available: k.available })),
    });
  }
  return out;
}

// Linked sets as hire items: one listing per kind of set, free only when every part of a set is free, less any
// bookings of the set that have not been packed yet. "Includes" lists what is in one.
function setItems(lines, metaByKey, reserved, extras) {
  return lines.map((s) => {
    const meta = metaByKey.get(s.key);
    return {
      key: s.key, set: true, category: s.category, type: s.type, subcategory: subSlug(s.category, s.type), also: [],
      name: s.name, male_connector: null, female_connector: null, input_connector: null, outputs: null, length_m: null,
      total: s.total, available: Math.max(0, s.available - (reserved.get(s.key) || 0)),
      label: (meta?.label || s.name).trim(), about: meta?.about || null, section: meta?.section || null,
      sort_order: meta?.sort_order ?? null, hide_secondary: !!meta?.hide_secondary, image: !!meta?.has_image, extra_images: extras.get(s.key) || [],
      details: `Set of ${s.parts} items`, members: s.members, set_keys: s.set_keys, children: s.children || [],
    };
  });
}

// Multi-part items: one listing made of a set number of each of its kinds (each kind is tagged with `bundle`, so the
// listing leaves it out). How many can be hired is how many complete sets the free stock makes up, less any bookings
// of it that have not been packed yet. One whose parts are no longer all in stock is not listed.
function bundleItems(kinds, metaByKey, reserved, extras) {
  const byKey = new Map(kinds.map((k) => [k.key, k]));
  const bundles = new Map();
  for (const p of all(`SELECT p.kind_key, p.qty, b.id, b.name FROM hire_bundle_parts p JOIN hire_bundles b ON b.id = p.bundle_id ORDER BY p.added_at, p.rowid`)) {
    let b = bundles.get(p.id);
    if (!b) bundles.set(p.id, (b = { id: p.id, name: p.name, parts: [], missing: false }));
    const kind = byKey.get(p.kind_key);
    if (!kind) { b.missing = true; continue; }
    b.parts.push({ kind, qty: p.qty });
  }
  const out = [];
  for (const b of bundles.values()) {
    if (b.missing || !b.parts.length) continue;
    const key = bundleKey(b.id);
    for (const p of b.parts) p.kind.bundle = key;
    const home = b.parts[0].kind;
    const meta = metaByKey.get(key);
    const sets = (f) => Math.min(...b.parts.map((p) => Math.floor(p.kind[f] / p.qty)));
    const pieces = b.parts.reduce((n, p) => n + p.qty, 0);
    // each part's child categories, as many times over as that part is in one (2 belt packs → 2 chargers)
    const children = new Map();
    for (const p of b.parts) for (const c of p.kind.children || []) {
      const k = children.get(c.key);
      if (k) k.qty += c.qty * p.qty;
      else children.set(c.key, { ...c, qty: c.qty * p.qty });
    }
    out.push({
      key, bundled: true, category: home.category, type: home.type, subcategory: home.subcategory, also: [],
      name: b.name, male_connector: null, female_connector: null, input_connector: null, outputs: null, layout_values: null, length_m: null,
      total: sets('total'), available: Math.max(0, sets('available') - (reserved.get(key) || 0)),
      label: (meta?.label || b.name).trim(), about: meta?.about || null, section: meta?.section || null,
      sort_order: meta?.sort_order ?? null, hide_secondary: false, image: !!meta?.has_image, extra_images: extras.get(key) || [],
      details: `Multi-part item: ${pieces} pieces`,
      members: b.parts.map((p) => ({ key: p.kind.key, label: p.kind.label, details: p.kind.details, qty: p.qty, total: p.kind.total, available: p.kind.available })),
      set_keys: Object.fromEntries(b.parts.map((p) => [p.kind.key, p.qty])),
      children: [...children.values()],
    });
  }
  return out;
}

// The sub-category tiles on the hire home page.
// `admin` keeps every kind's second sub-category and its on/off switch; the public site only ever gets
// the ones that are switched on.
export function catalogue({ start, end, admin = false, withGrouped = admin } = {}) {
  const everything = groupTypes(start, end);
  // kinds that are part of a combined or multi-part item are listed only through it; the admin also gets them (tagged
  // `group` / `bundle`). Anything hidden from the site is only ever sent to the admin.
  const types = everything.filter((t) => !t.group && !t.bundle && (admin || !t.hidden));
  const metaBySlug = new Map(all(`SELECT key, label, about, sort_order, image IS NOT NULL AS has_image FROM hire_meta WHERE scope = 'subcategory'`).map((m) => [m.key, m]));
  const subs = new Map();
  for (const t of types) {
    const shownIn = t.hide_secondary ? [] : t.also;
    if (!admin) { t.also = shownIn; delete t.hide_secondary; }
    for (const place of [{ slug: t.subcategory, category: t.category, type: t.type }, ...shownIn]) {
      let s = subs.get(place.slug);
      if (!s) {
        const meta = metaBySlug.get(place.slug);
        s = {
          slug: place.slug, category: place.category, type: place.type,
          label: (meta?.label || `${cap(place.category)} ${place.type}`).trim(),
          about: meta?.about || null, image: !!meta?.has_image, sort_order: meta?.sort_order ?? null,
          kinds: 0, total: 0, available: 0,
        };
        subs.set(place.slug, s);
      }
      s.kinds++;
      s.total += t.total;
      s.available += t.available;
    }
  }
  const order = categoryOrder();
  const rank = (c) => { const i = order.indexOf(c); return i < 0 ? order.length : i; };
  const list = [...subs.values()].sort(bySortOrder((a, b) => rank(a.category) - rank(b.category) || cmpStr(a.label, b.label)));
  return { subcategories: list, types: withGrouped ? everything : types, dated: isDate(start) && isDate(end), today: today() };
}

export function subcategoryPage(slug, { start, end } = {}) {
  const c = catalogue({ start, end });
  const sub = c.subcategories.find((s) => s.slug === slug);
  if (!sub) throw new HttpError(404, 'Not found');
  return { subcategory: sub, types: c.types.filter((t) => !t.group && (t.subcategory === slug || t.also.some((a) => a.slug === slug))), dated: c.dated };
}

export function typePage(key, { start, end } = {}) {
  const c = catalogue({ start, end, withGrouped: true });
  let item = c.types.find((g) => g.key === key);
  if (item?.group) item = c.types.find((g) => g.key === item.group); // an old link to a kind that is now combined
  else if (item?.bundle) item = c.types.find((g) => g.key === item.bundle); // …or part of a multi-part item
  if (!item || item.hidden) throw new HttpError(404, 'Not found');
  return { item, subcategory: c.subcategories.find((s) => s.slug === item.subcategory) || null, dated: c.dated };
}

// Everything the admin "Hire site" page needs: each tile and item type with whatever has been filled in for it.
export function adminCatalogue() {
  const c = catalogue({ admin: true });
  const meta = all('SELECT scope, key, label, about, section, sort_order, image IS NOT NULL AS has_image, updated_at FROM hire_meta');
  const bySub = new Map(meta.filter((m) => m.scope === 'subcategory').map((m) => [m.key, m]));
  const byType = new Map(meta.filter((m) => m.scope === 'type').map((m) => [m.key, m]));
  return {
    subcategories: c.subcategories.map((s) => ({ ...s, custom_label: bySub.get(s.slug)?.label || null, updated_at: bySub.get(s.slug)?.updated_at || null })),
    types: c.types.map((t) => ({ ...t, custom_label: byType.get(t.key)?.label || null, updated_at: byType.get(t.key)?.updated_at || null })),
  };
}

// Batch reorder / re-section: [{ scope, key, sortOrder, section? }, …], all under one transaction.
// `section` is only applied when the entry is for scope='type' and the field is present.
export function reorder(entries) {
  if (!Array.isArray(entries) || !entries.length) throw new HttpError(400, 'Nothing to reorder');
  if (entries.length > 2000) throw new HttpError(400, 'Too many rows at once');
  const now = nowIso();
  tx(() => {
    for (const e of entries) {
      const scope = e?.scope;
      const key = e?.key;
      if (!SCOPES.has(scope) || !/^[a-z0-9-]{1,80}$/.test(String(key))) throw new HttpError(400, 'Invalid row');
      const sortOrder = Number.isInteger(e?.sortOrder) ? e.sortOrder : null;
      const section = scope === 'type' && e?.section !== undefined ? (String(e.section).trim().slice(0, 60) || null) : undefined;
      const existing = get('SELECT * FROM hire_meta WHERE scope = ? AND key = ?', scope, key);
      run(
        `INSERT INTO hire_meta (scope, key, label, about, section, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (scope, key) DO UPDATE SET sort_order=excluded.sort_order,
           section=CASE WHEN ? THEN excluded.section ELSE hire_meta.section END, updated_at=excluded.updated_at`,
        scope, key, existing?.label ?? null, existing?.about ?? null, section ?? existing?.section ?? null, sortOrder, now,
        section !== undefined ? 1 : 0
      );
    }
  });
  return adminCatalogue();
}

/* ---------- pictures and about text (written from the admin app) ---------- */

export const getImage = (scope, key) =>
  get('SELECT image, image_mime, updated_at FROM hire_meta WHERE scope = ? AND key = ? AND image IS NOT NULL', scope, key);

export function saveMeta(scope, key, { label, about, image, imageMime, clearImage, hideSecondary, hidden } = {}) {
  if (!SCOPES.has(scope)) throw new HttpError(400, 'Unknown scope');
  if (!/^[a-z0-9-]{1,80}$/.test(String(key))) throw new HttpError(400, 'Invalid key');
  // A combined (or multi-part) item's name is that item's own name, not an override on top of one
  const gid = scope === 'type' ? groupIdOf(key) : null;
  const bid = scope === 'type' ? bundleIdOf(key) : null;
  if ((gid || bid) && label !== undefined) {
    const name = String(label ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (name && gid) run('UPDATE hire_groups SET name = ? WHERE id = ?', name, gid);
    if (name && bid) run('UPDATE hire_bundles SET name = ? WHERE id = ?', name, bid);
    label = null;
  }
  const existing = get('SELECT * FROM hire_meta WHERE scope = ? AND key = ?', scope, key);
  const clean = (v, max) => {
    const s = String(v ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
    return s || null;
  };
  const row = {
    label: label === undefined ? existing?.label ?? null : clean(label, 120),
    about: about === undefined ? existing?.about ?? null : clean(about, 4000),
    image: existing?.image ?? null,
    image_mime: existing?.image_mime ?? null,
    hide_secondary: hideSecondary === undefined ? existing?.hide_secondary ?? 0 : hideSecondary ? 1 : 0,
    hidden: scope !== 'type' ? 0 : hidden === undefined ? existing?.hidden ?? 0 : hidden ? 1 : 0,
  };
  if (clearImage) {
    row.image = null;
    row.image_mime = null;
  } else if (image) {
    if (!IMAGE_MIMES[imageMime]) throw new HttpError(400, 'Pictures must be PNG, JPEG or WebP');
    if (image.length > 2_000_000) throw new HttpError(413, 'Picture is too big (2 MB max)');
    row.image = image;
    row.image_mime = imageMime;
  }
  run(
    `INSERT INTO hire_meta (scope, key, label, about, image, image_mime, hide_secondary, hidden, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (scope, key) DO UPDATE SET label=excluded.label, about=excluded.about, image=excluded.image,
       image_mime=excluded.image_mime, hide_secondary=excluded.hide_secondary, hidden=excluded.hidden, updated_at=excluded.updated_at`,
    scope, key, row.label, row.about, row.image, row.image_mime, row.hide_secondary, row.hidden, nowIso()
  );
  if (hidden !== undefined && !!existing?.hidden !== !!row.hidden) {
    logEvent({ action: 'hire_listing', detail: row.hidden ? `${row.label || key} hidden from the hire site` : `${row.label || key} listed on the hire site again` });
  }
  return { ok: true, scope, key, label: row.label, about: row.about, image: !!row.image, hidden: !!row.hidden };
}

/* ---------- more pictures of an item (its own page only) ---------- */

const MAX_EXTRA_IMAGES = 8;

// key -> [image id, ...] in the order they were added
function extraImageIds() {
  const map = new Map();
  for (const r of all('SELECT id, key FROM hire_images ORDER BY id')) {
    if (!map.has(r.key)) map.set(r.key, []);
    map.get(r.key).push(r.id);
  }
  return map;
}

export const getExtraImage = (id) => get('SELECT image, image_mime, created_at FROM hire_images WHERE id = ?', id);

export function addExtraImage(key, image, imageMime) {
  if (!ITEM_KEY.test(String(key)) && !SET_KEY.test(String(key))) throw new HttpError(400, 'Invalid key');
  if (!IMAGE_MIMES[imageMime]) throw new HttpError(400, 'Pictures must be PNG, JPEG or WebP');
  if (image.length > 2_000_000) throw new HttpError(413, 'Picture is too big (2 MB max)');
  const have = get('SELECT COUNT(*) AS n FROM hire_images WHERE key = ?', key).n;
  if (have >= MAX_EXTRA_IMAGES) throw new HttpError(409, `An item can have up to ${MAX_EXTRA_IMAGES} extra pictures — remove one first`);
  const res = run('INSERT INTO hire_images (key, image, image_mime, created_at) VALUES (?, ?, ?, ?)', key, image, imageMime, nowIso());
  return { id: Number(res.lastInsertRowid) };
}

export function removeExtraImage(id) {
  if (!run('DELETE FROM hire_images WHERE id = ?', id).changes) throw new HttpError(404, 'Picture not found');
  return { ok: true };
}

/* ---------- combined items (written from the admin app) ---------- */

const dropGroup = (id) => {
  run('DELETE FROM hire_images WHERE key = ?', groupKey(id));
  run('DELETE FROM hire_group_members WHERE group_id = ?', id);
  run('DELETE FROM hire_groups WHERE id = ?', id);
  run(`DELETE FROM hire_meta WHERE scope = 'type' AND key = ?`, groupKey(id));
};

// Combines the ticked items into one. Ticking a combined item along with others adds them to it (it keeps its
// picture and wording); ticking two combined items merges them into the first. A brand-new combined item takes
// its place in the list, section and (if it has one) picture and wording from the first ticked kind.
export function combineKinds(name, keys) {
  if (!Array.isArray(keys)) throw new HttpError(400, 'Tick the items to combine');
  const list = [...new Set(keys.map(String))];
  if (list.length < 2) throw new HttpError(400, 'Tick at least two items to combine');
  if (list.some((k) => SET_KEY.test(k))) throw new HttpError(400, 'A linked set cannot be combined with other items');
  if (list.length > 200 || list.some((k) => !ITEM_KEY.test(k) || bundleIdOf(k))) throw new HttpError(400, 'Invalid item');
  if (list.some((k) => get('SELECT 1 AS x FROM hire_bundle_parts WHERE kind_key = ?', k))) throw new HttpError(409, 'Part of a multi-part item cannot also be combined — take it out of the multi-part item first');
  const nm = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const now = nowIso();
  tx(() => {
    const groupIds = list.map(groupIdOf).filter((id) => id && get('SELECT 1 FROM hire_groups WHERE id = ?', id));
    let gid = groupIds[0];
    if (!gid) {
      if (!nm) throw new HttpError(400, 'Give the combined item a name');
      gid = Number(run('INSERT INTO hire_groups (name, created_at) VALUES (?, ?)', nm, now).lastInsertRowid);
      const first = list.map((k) => get(`SELECT * FROM hire_meta WHERE scope = 'type' AND key = ?`, k)).find(Boolean);
      const withPicture = list.map((k) => get(`SELECT * FROM hire_meta WHERE scope = 'type' AND key = ? AND image IS NOT NULL`, k)).find(Boolean);
      run(`INSERT INTO hire_meta (scope, key, about, image, image_mime, section, sort_order, updated_at) VALUES ('type', ?, ?, ?, ?, ?, ?, ?)`,
        groupKey(gid), withPicture?.about ?? first?.about ?? null, withPicture?.image ?? null, withPicture?.image_mime ?? null,
        first?.section ?? null, first?.sort_order ?? null, now);
    } else if (nm) run('UPDATE hire_groups SET name = ? WHERE id = ?', nm, gid);
    for (const other of groupIds.slice(1)) {
      run('UPDATE hire_group_members SET group_id = ? WHERE group_id = ?', gid, other);
      dropGroup(other);
    }
    for (const k of list.filter((key) => !groupIdOf(key))) {
      run(`INSERT INTO hire_group_members (kind_key, group_id, added_at) VALUES (?, ?, ?)
           ON CONFLICT (kind_key) DO UPDATE SET group_id = excluded.group_id, added_at = excluded.added_at`, k, gid, now);
    }
    // a kind taken from another combined item can leave that one empty
    for (const g of all('SELECT id FROM hire_groups g WHERE NOT EXISTS (SELECT 1 FROM hire_group_members m WHERE m.group_id = g.id)')) dropGroup(g.id);
  });
  return adminCatalogue();
}

// Splits a combined item back into its kinds, which are listed on their own again (with their own pictures)
export function splitGroup(id) {
  if (!get('SELECT 1 FROM hire_groups WHERE id = ?', id)) throw new HttpError(404, 'Combined item not found');
  tx(() => dropGroup(id));
  return adminCatalogue();
}

// Takes one kind out of a combined item; a combined item left with nothing in it goes too
export function removeFromGroup(id, kindKey) {
  const res = run('DELETE FROM hire_group_members WHERE group_id = ? AND kind_key = ?', id, String(kindKey));
  if (!res.changes) throw new HttpError(404, 'That item is not part of this combined item');
  if (!get('SELECT 1 FROM hire_group_members WHERE group_id = ?', id)) dropGroup(id);
  return adminCatalogue();
}

/* ---------- multi-part items (written from the admin app) ---------- */

const dropBundle = (id) => {
  run('DELETE FROM hire_images WHERE key = ?', bundleKey(id));
  run('DELETE FROM hire_bundle_parts WHERE bundle_id = ?', id);
  run('DELETE FROM hire_bundles WHERE id = ?', id);
  run(`DELETE FROM hire_meta WHERE scope = 'type' AND key = ?`, bundleKey(id));
};

function partQty(v) {
  const n = v === undefined || v === null || v === '' ? 1 : Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 99) throw new HttpError(400, 'Each part needs a quantity from 1 to 99');
  return n;
}

// parts: [{ key, qty }] — kinds of item, with how many of each make up one. A brand-new one takes its place in the
// list, section and picture from the first part. A kind already in another multi-part item is moved into this one.
export function createBundle(name, parts) {
  if (!Array.isArray(parts) || !parts.length) throw new HttpError(400, 'Tick the items that make up the multi-part item');
  if (parts.length > 30) throw new HttpError(400, 'Too many parts (max 30)');
  const clean = new Map();
  for (const p of parts) {
    const key = String(p?.key ?? '');
    if (!KIND_KEY.test(key)) throw new HttpError(400, 'Only single kinds of item can be parts (not combined items, sets or other multi-part items)');
    clean.set(key, partQty(p?.qty));
  }
  if ([...clean.values()].reduce((a, b) => a + b, 0) < 2) throw new HttpError(400, 'A multi-part item needs at least two pieces');
  const nm = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!nm) throw new HttpError(400, 'Give the multi-part item a name');
  for (const key of clean.keys()) {
    if (get('SELECT 1 AS x FROM hire_group_members WHERE kind_key = ?', key)) throw new HttpError(409, 'One of those is in a combined item — take it out of that first');
  }
  const now = nowIso();
  tx(() => {
    const id = Number(run('INSERT INTO hire_bundles (name, created_at) VALUES (?, ?)', nm, now).lastInsertRowid);
    const keys = [...clean.keys()];
    const first = keys.map((k) => get(`SELECT * FROM hire_meta WHERE scope = 'type' AND key = ?`, k)).find(Boolean);
    const withPicture = keys.map((k) => get(`SELECT * FROM hire_meta WHERE scope = 'type' AND key = ? AND image IS NOT NULL`, k)).find(Boolean);
    run(`INSERT INTO hire_meta (scope, key, image, image_mime, section, sort_order, updated_at) VALUES ('type', ?, ?, ?, ?, ?, ?)`,
      bundleKey(id), withPicture?.image ?? null, withPicture?.image_mime ?? null, first?.section ?? null, first?.sort_order ?? null, now);
    for (const [k, qty] of clean) {
      run(`INSERT INTO hire_bundle_parts (kind_key, bundle_id, qty, added_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (kind_key) DO UPDATE SET bundle_id = excluded.bundle_id, qty = excluded.qty, added_at = excluded.added_at`, k, id, qty, now);
    }
    for (const b of all('SELECT id FROM hire_bundles b WHERE NOT EXISTS (SELECT 1 FROM hire_bundle_parts p WHERE p.bundle_id = b.id)')) dropBundle(b.id);
    logEvent({ action: 'hire_bundle', detail: `Multi-part hire item "${nm}" made from ${clean.size} kind(s)` });
  });
  return adminCatalogue();
}

// Adds a part, or changes how many of it one is made of
export function setBundlePart(id, key, qty) {
  if (!get('SELECT 1 AS x FROM hire_bundles WHERE id = ?', id)) throw new HttpError(404, 'Multi-part item not found');
  if (!KIND_KEY.test(String(key))) throw new HttpError(400, 'Invalid item');
  if (get('SELECT 1 AS x FROM hire_group_members WHERE kind_key = ?', key)) throw new HttpError(409, 'That is in a combined item — take it out of that first');
  const n = partQty(qty);
  tx(() => {
    run(`INSERT INTO hire_bundle_parts (kind_key, bundle_id, qty, added_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (kind_key) DO UPDATE SET bundle_id = excluded.bundle_id, qty = excluded.qty`, key, id, n, nowIso());
    for (const b of all('SELECT id FROM hire_bundles b WHERE NOT EXISTS (SELECT 1 FROM hire_bundle_parts p WHERE p.bundle_id = b.id)')) dropBundle(b.id);
  });
  return adminCatalogue();
}

export function removeFromBundle(id, key) {
  const res = run('DELETE FROM hire_bundle_parts WHERE bundle_id = ? AND kind_key = ?', id, String(key));
  if (!res.changes) throw new HttpError(404, 'That item is not part of this multi-part item');
  if (!get('SELECT 1 AS x FROM hire_bundle_parts WHERE bundle_id = ?', id)) dropBundle(id);
  return adminCatalogue();
}

export function splitBundle(id) {
  if (!get('SELECT 1 AS x FROM hire_bundles WHERE id = ?', id)) throw new HttpError(404, 'Multi-part item not found');
  tx(() => dropBundle(id));
  return adminCatalogue();
}

/* ---------- hire requests ---------- */

const REFERENCE_ALPHABET = 'ACDEFGHJKLMNPQRTUVWXY34679'; // no look-alike characters
const makeReference = () =>
  'FC-' + Array.from(crypto.randomFillSync(new Uint8Array(6)), (b) => REFERENCE_ALPHABET[b % REFERENCE_ALPHABET.length]).join('');

const text = (v, max, what) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (!s) throw new HttpError(400, `${what} is required`);
  return s.slice(0, max);
};

// Deliberately lenient: this only has to stop obvious nonsense, the reply itself proves the address works.
const EMAIL = /^[^\s@,;:<>"']{1,64}@[^\s@,;:<>"']{1,128}\.[a-z]{2,24}$/i;

// A hire request becomes a real, active rental the moment it is validated — there is no separate
// acceptance step. Its `reference` stays as the unguessable lookup token for the PDF download link
// (sequential job numbers must not be walkable to pull someone else's hire sheet); the number shown to
// the customer everywhere else is the rental's own `job_number`.
export function createRequest(body = {}) {
  const client = text(body.client, 120, 'Client');
  const event = text(body.event, 120, 'Event');
  const renterName = text(body.renter_name, 120, 'Your name');
  const renterEmail = text(body.renter_email, 160, 'Email address');
  if (!EMAIL.test(renterEmail)) throw new HttpError(400, 'That email address does not look right');
  const start = String(body.start_date ?? '').trim();
  const end = String(body.end_date ?? '').trim();
  if (!isDate(start) || !isDate(end)) throw new HttpError(400, 'Pick a start and an end date');
  if (end < start) throw new HttpError(400, 'The end date is before the start date');
  const notes = String(body.notes ?? '').replace(/\r\n/g, '\n').trim().slice(0, 2000) || null;

  const lines = Array.isArray(body.lines) ? body.lines : [];
  if (!lines.length) throw new HttpError(400, 'Your flight case is empty');
  if (lines.length > 100) throw new HttpError(400, 'Too many different items in one request');

  const current = new Map(groupTypes(start, end).map((t) => [t.key, t]));
  const short = [];
  const byKey = new Map();
  for (const l of lines) {
    let t = current.get(String(l?.key ?? ''));
    if (t?.group) t = current.get(t.group); // put in the case before it was combined: book the combined item
    if (!t || t.bundle || t.hidden) throw new HttpError(409, 'Something in your flight case is no longer listed. Please remove it and try again');
    const qty = Math.floor(Number(l?.qty));
    if (!Number.isInteger(qty) || qty < 1 || qty > 999) throw new HttpError(400, `Invalid quantity for ${t.label}`);
    const line = byKey.get(t.key);
    if (line) { line.qty = Math.min(999, line.qty + qty); continue; }
    byKey.set(t.key, {
      key: t.key, label: t.label, details: t.details, qty, available: t.available,
      // a combined item is printed on the hire sheet under its own name
      category: t.category, type: t.type, name: t.combined || t.set || t.bundled ? t.label : t.name,
      male_connector: t.male_connector, female_connector: t.female_connector,
      input_connector: t.input_connector, outputs: t.outputs, length_m: t.length_m,
      member_keys: t.combined ? JSON.stringify(t.members.map((m) => m.key)) : null,
      set_keys: t.set || t.bundled ? JSON.stringify(t.set_keys) : null,
    });
  }
  const clean = [...byKey.values()];
  for (const l of clean) if (l.qty > l.available) short.push({ key: l.key, label: l.label, wanted: l.qty, available: l.available });
  if (short.length) {
    const err = new HttpError(409, 'Some of it is no longer available for those dates');
    err.short = short;
    throw err;
  }

  return tx(() => {
    let reference = makeReference();
    for (let i = 0; i < 5 && get('SELECT 1 FROM hire_requests WHERE reference = ?', reference); i++) reference = makeReference();

    const totalQty = clean.reduce((s, l) => s + l.qty, 0);
    const rental = createRentalRow({
      name: event,
      customer: client,
      start_date: start,
      end_date: end,
      notes: [
        `From the hire site, booking reference ${reference}`,
        `Booked by ${renterName} <${renterEmail}>`,
        '',
        'Asked for:',
        ...clean.map((l) => `${l.qty} x ${l.label}${l.details ? ` (${l.details})` : ''}`),
        ...(notes ? ['', `Their notes: ${notes}`] : []),
      ].join('\n'),
    });
    for (const l of clean) {
      run(
        `INSERT INTO rental_requirements (rental_id, kind_key, label, details, qty, category, type, name,
           male_connector, female_connector, input_connector, outputs, length_m, member_keys, set_keys, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        rental.id, l.key, l.label, l.details, l.qty, l.category, l.type, l.name,
        l.male_connector, l.female_connector, l.input_connector, l.outputs, l.length_m ?? null, l.member_keys, l.set_keys, nowIso()
      );
    }

    const res = run(
      `INSERT INTO hire_requests (reference, client, event, renter_name, renter_email, start_date, end_date, notes, status, rental_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'accepted', ?, ?)`,
      reference, client, event, renterName, renterEmail, start, end, notes, rental.id, nowIso()
    );
    const requestId = Number(res.lastInsertRowid);
    for (const l of clean) {
      run('INSERT INTO hire_request_lines (request_id, type_key, label, details, qty) VALUES (?, ?, ?, ?, ?)', requestId, l.key, l.label, l.details, l.qty);
    }
    logEvent({ action: 'hire_request', rental, detail: `Hire booking from ${renterName} (${client}, ${event}): ${totalQty} item(s), now ${rental.job_number}` });
    return { reference, id: requestId, jobNumber: rental.job_number, rentalId: rental.id };
  });
}

export function listRequests() {
  return all(
    `SELECT q.*, (SELECT SUM(qty) FROM hire_request_lines l WHERE l.request_id = q.id) AS item_count,
       (SELECT COUNT(*) FROM hire_request_lines l WHERE l.request_id = q.id) AS line_count,
       r.name AS rental_name, r.job_number
     FROM hire_requests q LEFT JOIN rentals r ON r.id = q.rental_id
     ORDER BY q.id DESC LIMIT 300`
  ).map((q) => ({ ...q, item_count: q.item_count || 0 }));
}

export function requestDetail(id) {
  const request = get('SELECT q.*, r.name AS rental_name, r.job_number FROM hire_requests q LEFT JOIN rentals r ON r.id = q.rental_id WHERE q.id = ?', id);
  if (!request) throw new HttpError(404, 'Request not found');
  // Availability may have moved on since the request came in, so re-check it for whoever is reading
  const now = new Map(groupTypes(request.start_date, request.end_date).map((t) => [t.key, t]));
  const lines = all('SELECT * FROM hire_request_lines WHERE request_id = ? ORDER BY id', id)
    .map((l) => ({ ...l, available: now.get(l.type_key)?.available ?? null }));
  return { request, lines };
}

// Looks a request up by its unguessable `reference` (never by job number — that's sequential and must
// not be walkable to pull someone else's hire sheet). Used only by the public PDF-download route.
//
// The hire sheet this produces always reflects what was BOOKED (the requirement snapshots), not
// whatever has or hasn't been packed yet — packing progress is an internal concern. writeRentalPdf's
// client layout counts rows to get a quantity per line, so each requirement is expanded into `qty`
// identical synthetic rows for it to count back up again; this keeps requestPdfData a plain data
// lookup and reuses pdf.js completely unmodified.
export function requestPdfData(reference) {
  const request = get('SELECT * FROM hire_requests WHERE reference = ?', String(reference ?? ''));
  if (!request?.rental_id) throw new HttpError(404, 'Not found');
  const rental = get('SELECT * FROM rentals WHERE id = ?', request.rental_id);
  if (!rental) throw new HttpError(404, 'Not found');
  const reqRows = all('SELECT * FROM rental_requirements WHERE rental_id = ?', rental.id);
  // Replacement cost of each kind: the newest item of it that has one recorded
  const replacement = new Map();
  for (const it of all('SELECT * FROM items WHERE replacement_cost IS NOT NULL ORDER BY id')) replacement.set(kindKey(it), it.replacement_cost);
  // …and weight, the same way
  const weight = new Map();
  for (const it of all('SELECT * FROM items WHERE weight_kg IS NOT NULL ORDER BY id')) weight.set(kindKey(it), it.weight_kg);
  // a linked set's (or multi-part item's) figure is its parts' added up (unknown if any part has none recorded)
  const setTotal = (r, map) => {
    if (!r.set_keys) return null;
    try {
      const parts = Object.entries(JSON.parse(r.set_keys));
      if (!parts.every(([k]) => map.has(k))) return null;
      return parts.reduce((s, [k, n]) => s + map.get(k) * n, 0);
    } catch { return null; }
  };
  const items = [];
  for (const r of reqRows) {
    for (let i = 0; i < r.qty; i++) {
      items.push({
        category: r.category, type: r.type, name: r.name,
        male_connector: r.male_connector, female_connector: r.female_connector,
        input_connector: r.input_connector, outputs: r.outputs, length_m: r.length_m,
        replacement_cost: setTotal(r, replacement) ?? replacement.get(r.kind_key) ?? null,
        weight_kg: setTotal(r, weight) ?? weight.get(r.kind_key) ?? null,
      });
    }
  }
  return { rental, items };
}
