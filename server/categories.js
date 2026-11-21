/* The categories (POWER, LIGHTING, …) and the sub-categories — "types" — inside each one (cable, distro, …).
   They live in the database so they can be added from the Categories page; catalog.js only supplies the
   starting set a brand-new database is seeded with. */
import { all, get, run, tx, db, HttpError } from './db.js';
import { CATALOG, CONNECTOR_TYPES, OUTPUT_TYPES } from './catalog.js';

db.exec(`
CREATE TABLE IF NOT EXISTS catalog_categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE
);

-- fields: which extra boxes an item of this type gets — 'ends' (male + female connector),
-- 'outputs' (one input connector + a list of outputs, like a distro) or 'none'.
CREATE TABLE IF NOT EXISTS catalog_types (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL REFERENCES catalog_categories(name) ON DELETE CASCADE,
  type TEXT NOT NULL,
  fields TEXT NOT NULL DEFAULT 'none',
  UNIQUE (category, type)
);
`);

// Custom connector layouts: a named list of connector boxes ("slots") that a sub-category's items get on their form
// instead of the built-in male/female or input/outputs boxes — e.g. a lighting fixture with "Mains in", "Mains thru",
// "DMX in" and "DMX out". A slot is either one connector, or a list of connectors with quantities (like distro outputs).
db.exec(`
CREATE TABLE IF NOT EXISTS connector_layouts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  slots TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`);

export const FIELD_KINDS = ['none', 'ends', 'outputs'];
const LAYOUT_FIELD = /^layout:(\d{1,9})$/;
export const layoutIdOf = (fields) => { const m = LAYOUT_FIELD.exec(String(fields ?? '')); return m ? Number(m[1]) : null; };

const readLayout = (row) => {
  if (!row) return null;
  let slots = [];
  try { slots = JSON.parse(row.slots); } catch { /* unreadable: no slots */ }
  return { id: row.id, name: row.name, slots: Array.isArray(slots) ? slots : [] };
};
export const getLayout = (id) => readLayout(get('SELECT * FROM connector_layouts WHERE id = ?', id));

// Every layout, with the sub-categories that use it
export function listLayouts() {
  const uses = all(`SELECT category, type, fields FROM catalog_types WHERE fields LIKE 'layout:%'`);
  return all('SELECT * FROM connector_layouts ORDER BY name COLLATE NOCASE').map((r) => {
    const l = readLayout(r);
    return { ...l, used_by: uses.filter((u) => layoutIdOf(u.fields) === l.id).map((u) => ({ category: u.category, type: u.type })) };
  });
}
// { 3: { id, name, slots }, … } — sent to the browser with the rest of the meta, so the item form can draw the boxes
export const layoutsMap = () => Object.fromEntries(listLayouts().map((l) => [l.id, { id: l.id, name: l.name, slots: l.slots }]));

// Slots arrive as [{ id?, label, multi }]. Ids are kept (they tie stored values to a slot), new slots get the next free one.
function cleanLayout(d, existing = null) {
  const name = String(d.name ?? '').trim().replace(/\s+/g, ' ');
  if (!name) throw new HttpError(400, 'Give the layout a name');
  if (name.length > 40) throw new HttpError(400, 'Layout name is too long (max 40 characters)');
  if (!Array.isArray(d.slots) || !d.slots.length) throw new HttpError(400, 'Add at least one connector to the layout');
  if (d.slots.length > 20) throw new HttpError(400, 'Too many connectors in one layout (max 20)');
  const known = new Set((existing?.slots || []).map((s) => s.id));
  let next = Math.max(0, ...[...known].map((s) => Number(String(s).slice(1)) || 0)) + 1;
  const used = new Set();
  const slots = d.slots.map((s, i) => {
    const label = String(s?.label ?? '').trim().replace(/\s+/g, ' ');
    if (!label) throw new HttpError(400, `Connector ${i + 1} needs a name`);
    if (label.length > 40) throw new HttpError(400, `"${label.slice(0, 20)}…" is too long (max 40 characters)`);
    let id = /^s\d{1,6}$/.test(String(s?.id ?? '')) && !used.has(s.id) ? s.id : null;
    if (!id) { while (known.has(`s${next}`) || used.has(`s${next}`)) next++; id = `s${next++}`; }
    used.add(id);
    return { id, label, multi: !!s?.multi };
  });
  return { name, slots };
}

export function createLayout(d) {
  const l = cleanLayout(d || {});
  if (get('SELECT 1 AS x FROM connector_layouts WHERE name = ?', l.name)) throw new HttpError(409, `There is already a layout called ${l.name}`);
  const res = run('INSERT INTO connector_layouts (name, slots, created_at) VALUES (?, ?, ?)', l.name, JSON.stringify(l.slots), new Date().toISOString());
  return getLayout(Number(res.lastInsertRowid));
}

export function updateLayout(id, d) {
  const existing = getLayout(id);
  if (!existing) throw new HttpError(404, 'Layout not found');
  const l = cleanLayout(d || {}, existing);
  if (get('SELECT 1 AS x FROM connector_layouts WHERE name = ? AND id != ?', l.name, id)) throw new HttpError(409, `There is already a layout called ${l.name}`);
  run('UPDATE connector_layouts SET name = ?, slots = ? WHERE id = ?', l.name, JSON.stringify(l.slots), id);
  return getLayout(id);
}

export function deleteLayout(id) {
  if (!getLayout(id)) throw new HttpError(404, 'Layout not found');
  const used = get('SELECT COUNT(*) AS n FROM catalog_types WHERE fields = ?', `layout:${id}`).n;
  if (used) throw new HttpError(409, `${used} sub-categor${used === 1 ? 'y uses' : 'ies use'} this layout — switch ${used === 1 ? 'it' : 'them'} to another one first`);
  run('DELETE FROM connector_layouts WHERE id = ?', id);
  return listLayouts();
}

// 'none' | 'ends' | 'outputs' | 'layout:<id>' (only for a layout that exists)
function cleanFields(v) {
  const s = String(v ?? '');
  if (FIELD_KINDS.includes(s)) return s;
  const lid = layoutIdOf(s);
  if (lid && getLayout(lid)) return `layout:${lid}`;
  throw new HttpError(400, `Invalid connector option "${v}"`);
}
// Lighting fixtures, effects and controllers have a mains/DMX plug in and out, so they get a male + female end too
const LIGHTING_ENDS = /^(lights?|fixtures?|effects?|fx|controllers?|controls?|consoles?)$/;
const defaultFields = (type, category) => (CONNECTOR_TYPES.has(type) || (category === 'LIGHTING' && LIGHTING_ENDS.test(type))
  ? 'ends' : OUTPUT_TYPES.has(type) ? 'outputs' : 'none');

// First run: start from the built-in set. Anything already on an item (an older database) is kept usable too.
if (!get('SELECT 1 AS x FROM catalog_categories LIMIT 1')) {
  tx(() => {
    const pairs = Object.entries(CATALOG).flatMap(([c, types]) => types.map((t) => [c, t]));
    for (const r of all('SELECT DISTINCT category, type FROM items ORDER BY category, type')) pairs.push([r.category, r.type]);
    for (const c of Object.keys(CATALOG)) run('INSERT OR IGNORE INTO catalog_categories (name) VALUES (?)', c);
    for (const [c, t] of pairs) {
      run('INSERT OR IGNORE INTO catalog_categories (name) VALUES (?)', c);
      run('INSERT OR IGNORE INTO catalog_types (category, type, fields) VALUES (?, ?, ?)', c, t, defaultFields(t, c));
    }
  });
}

// One-off upgrade: lighting lights / effects / controllers made before they had connectors get a male + female end.
// Done once only (remembered in app_flags), so switching one back to "No connectors" afterwards sticks.
db.exec('CREATE TABLE IF NOT EXISTS app_flags (name TEXT PRIMARY KEY, done_at TEXT NOT NULL)');
if (!get(`SELECT 1 AS x FROM app_flags WHERE name = 'lighting_ends'`)) {
  tx(() => {
    for (const t of all(`SELECT type FROM catalog_types WHERE category = 'LIGHTING' AND fields = 'none'`)) {
      if (LIGHTING_ENDS.test(t.type)) run(`UPDATE catalog_types SET fields = 'ends' WHERE category = 'LIGHTING' AND type = ?`, t.type);
    }
    run(`INSERT INTO app_flags (name, done_at) VALUES ('lighting_ends', ?)`, new Date().toISOString());
  });
}

// { POWER: ['cable', 'adapter', …], … } in the order they were made
export function getCatalog() {
  const out = {};
  for (const c of all('SELECT name FROM catalog_categories ORDER BY id')) out[c.name] = [];
  for (const t of all('SELECT category, type FROM catalog_types ORDER BY id')) out[t.category]?.push(t.type);
  return out;
}

export const categoryOrder = () => all('SELECT name FROM catalog_categories ORDER BY id').map((c) => c.name);

// 'ends' | 'outputs' | 'none' for a known category/type pair, or null when the pair doesn't exist
export const fieldsFor = (category, type) =>
  get('SELECT fields FROM catalog_types WHERE category = ? AND type = ?', category, type)?.fields ?? null;

// { 'POWER/cable': 'ends', … } — sent to the browser so the item form knows which boxes to show
export const typeFieldsMap = () =>
  Object.fromEntries(all('SELECT category, type, fields FROM catalog_types').map((t) => [`${t.category}/${t.type}`, t.fields]));

// The Categories page: every category and sub-category with how many items use it
export function listCategories() {
  // an item counts under its second category/type as well as its main one
  const counts = new Map(all(`SELECT category, type, COUNT(*) AS n FROM (
      SELECT category, type FROM items UNION ALL SELECT category2, type2 FROM items WHERE category2 IS NOT NULL
    ) GROUP BY category, type`).map((r) => [`${r.category}/${r.type}`, r.n]));
  const types = all('SELECT category, type, fields FROM catalog_types ORDER BY id');
  return all('SELECT name FROM catalog_categories ORDER BY id').map((c) => {
    const list = types.filter((t) => t.category === c.name)
      .map((t) => ({ type: t.type, fields: t.fields, items: counts.get(`${c.name}/${t.type}`) || 0 }));
    return { name: c.name, types: list, items: list.reduce((n, t) => n + t.items, 0) };
  });
}

function cleanName(value, what) {
  const s = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (!s) throw new HttpError(400, `${what} name is required`);
  if (s.length > 30) throw new HttpError(400, `${what} name is too long (max 30 characters)`);
  if (!/^[a-z0-9][a-z0-9 &+\-]*$/i.test(s)) throw new HttpError(400, `${what} names can only use letters, numbers, spaces, & + and -`);
  return s;
}
// Categories are stored in capitals and sub-categories in lower case, the same as the built-in ones
const categoryName = (v) => cleanName(v, 'Category').toUpperCase();
const typeName = (v) => cleanName(v, 'Sub-category').toLowerCase();

function mustExist(category) {
  if (!get('SELECT 1 AS x FROM catalog_categories WHERE name = ?', category)) throw new HttpError(404, `Category "${category}" not found`);
}

export function addCategory(d) {
  const name = categoryName(d.name);
  if (get('SELECT 1 AS x FROM catalog_categories WHERE name = ?', name)) throw new HttpError(409, `Category ${name} already exists`);
  run('INSERT INTO catalog_categories (name) VALUES (?)', name);
  return listCategories();
}

export function addType(categoryRaw, d) {
  const category = String(categoryRaw ?? '').trim().toUpperCase();
  mustExist(category);
  const type = typeName(d.name);
  const fields = d.fields === undefined || d.fields === '' ? defaultFields(type, category) : cleanFields(d.fields);
  if (fieldsFor(category, type)) throw new HttpError(409, `${category} already has a sub-category called ${type}`);
  run('INSERT INTO catalog_types (category, type, fields) VALUES (?, ?, ?)', category, type, fields);
  return listCategories();
}

// Changes which connector boxes a sub-category's items get. Items already in it keep whatever they have stored;
// the boxes just show (or stop showing) on their form.
export function setTypeFields(categoryRaw, typeRaw, fieldsRaw) {
  const category = String(categoryRaw ?? '').trim().toUpperCase();
  const type = String(typeRaw ?? '').trim().toLowerCase();
  if (!fieldsFor(category, type)) throw new HttpError(404, 'Sub-category not found');
  const fields = cleanFields(fieldsRaw);
  run('UPDATE catalog_types SET fields = ? WHERE category = ? AND type = ?', fields, category, type);
  return listCategories();
}

// Only something no item uses can be removed, so no item is ever left pointing at a category that is gone
export function deleteType(categoryRaw, typeRaw) {
  const category = String(categoryRaw ?? '').trim().toUpperCase();
  const type = String(typeRaw ?? '').trim().toLowerCase();
  if (!fieldsFor(category, type)) throw new HttpError(404, 'Sub-category not found');
  const used = get('SELECT COUNT(*) AS n FROM items WHERE (category = ? AND type = ?) OR (category2 = ? AND type2 = ?)', category, type, category, type).n;
  if (used) throw new HttpError(409, `${used} item${used === 1 ? ' is' : 's are'} still in ${category} ${type} — move or delete ${used === 1 ? 'it' : 'them'} first`);
  run('DELETE FROM catalog_types WHERE category = ? AND type = ?', category, type);
  return listCategories();
}

export function deleteCategory(categoryRaw) {
  const category = String(categoryRaw ?? '').trim().toUpperCase();
  mustExist(category);
  const used = get('SELECT COUNT(*) AS n FROM items WHERE category = ? OR category2 = ?', category, category).n;
  if (used) throw new HttpError(409, `${used} item${used === 1 ? ' is' : 's are'} still in ${category} — move or delete ${used === 1 ? 'it' : 'them'} first`);
  tx(() => {
    run('DELETE FROM catalog_types WHERE category = ?', category);
    run('DELETE FROM catalog_categories WHERE name = ?', category);
  });
  return listCategories();
}
