import {
  all, get, run, tx, today, addDays, addMonths, nowIso, logEvent, HttpError,
} from './db.js';
import { STATUS_LABEL, BARCODE_DIGITS, cap, normalizeBarcode, parseOutputs, formatOutputs, parseOwner, kindKey, parseLayoutValues, formatLayout } from './catalog.js';
import { getCatalog, fieldsFor, layoutIdOf, getLayout } from './categories.js';

/* ---------- SQL fragments ---------- */

// PAT state derived from the item's last test. Dates are generated internally, never user input.
export function patCase() {
  const t = today();
  const soon = addDays(t, 30);
  return `CASE
    WHEN i.status = 'sold' THEN 'na'
    WHEN i.pat_required = 0 THEN 'na'
    WHEN i.last_pat_date IS NULL THEN 'never'
    WHEN i.last_pat_result = 'fail' THEN 'failed'
    WHEN i.next_pat_due < '${t}' THEN 'overdue'
    WHEN i.next_pat_due <= '${soon}' THEN 'due_soon'
    ELSE 'ok' END`;
}

export function itemSelect(extraCols = '') {
  return `SELECT i.*,
      r.name AS rental_name,
      c.name AS container_name, c.barcode AS container_barcode,
      ${patCase()} AS pat_status
      ${extraCols ? ',' + extraCols : ''}
    FROM items i
    LEFT JOIN rentals r ON r.id = i.rental_id
    LEFT JOIN containers c ON c.id = i.container_id`;
}

export const getItem = (id) => get(`${itemSelect()} WHERE i.id = ?`, id);
export const getItemByBarcode = (barcode) => get(`${itemSelect()} WHERE i.barcode = ?`, normalizeBarcode(barcode));
export const getContainerByBarcode = (barcode) => get('SELECT * FROM containers WHERE barcode = ?', normalizeBarcode(barcode));

export function describeItem(item) {
  const parts = [`${cap(item.category)} ${item.type}${item.category2 ? ` + ${cap(item.category2)} ${item.type2}` : ''}`];
  if (item.name) parts.push(item.name);
  // an end that isn't set is simply left out (plenty of kit has only the one connector)
  if (item.male_connector || item.female_connector) {
    parts.push([item.male_connector, item.female_connector].filter(Boolean).join(' → '));
  }
  if (item.input_connector || item.outputs) {
    const outs = formatOutputs(item.outputs);
    parts.push([item.input_connector && `${item.input_connector} in`, outs && `${outs} out`].filter(Boolean).join(' → '));
  }
  if (item.layout_values) parts.push(formatLayout(item.layout_values, ', '));
  return parts.join(' · ');
}

/* ---------- listing / search / sort ---------- */

const SORTS = {
  barcode: { expr: 'i.barcode', text: true },
  category: { expr: 'i.category', text: true },
  type: { expr: 'i.type', text: true },
  name: { expr: 'i.name', text: true },
  male: { expr: 'i.male_connector', text: true },
  female: { expr: 'i.female_connector', text: true },
  length: { expr: 'i.length_m', text: false },
  weight: { expr: 'i.weight_kg', text: false },
  weight: { expr: 'i.weight_kg', text: false },
  status: { expr: 'i.status', text: true },
  owner: { expr: 'i.owner', text: true },
  rental: { expr: 'r.name', text: true },
  container: { expr: 'c.name', text: true },
  location: { expr: 'i.location', text: true },
  pat: { expr: () => patCase(), text: true },
  last_pat: { expr: 'i.last_pat_date', text: true },
  next_pat: { expr: 'i.next_pat_due', text: true },
  created: { expr: 'i.created_at', text: true },
};

const escapeLike = (s) => s.replace(/[\\%_]/g, (c) => '\\' + c);

// Flags each numbered item whose barcode does not follow on from the one before it (00013 then 00015: 00015 gets
// gap_before). It looks at every barcode in the system, containers included, not just the rows listed, so a
// filter or a page break never invents a gap. The lowest number of all has nothing before it, so it is never flagged.
function markBarcodeGaps(items) {
  const numbered = items.filter((it) => /^\d+$/.test(it.barcode) && Number(it.barcode) > 0);
  if (!numbered.length) return;
  // the number before it, as it would be written: same width, or the standard width (99999 comes before 100000)
  const prevOf = (it) => [it.barcode.length, BARCODE_DIGITS].map((w) => String(Number(it.barcode) - 1).padStart(w, '0'));
  const used = new Set();
  const prevs = [...new Set(numbered.flatMap(prevOf))];
  for (let i = 0; i < prevs.length; i += 400) {
    const chunk = prevs.slice(i, i + 400);
    const marks = chunk.map(() => '?').join(',');
    for (const r of all(`SELECT barcode FROM items WHERE barcode IN (${marks}) UNION SELECT barcode FROM containers WHERE barcode IN (${marks})`, ...chunk, ...chunk)) used.add(r.barcode);
  }
  const lowest = get(`SELECT MIN(CAST(barcode AS INTEGER)) AS n FROM items WHERE barcode NOT GLOB '*[^0-9]*'`).n;
  for (const it of numbered) if (Number(it.barcode) > lowest && !prevOf(it).some((code) => used.has(code))) it.gap_before = 1;
}

// The highest all-number barcode in use (items and containers share the numbering), and the one after it — so you
// can tell what to put on the next new item. Codes with letters in them (temporary boxes, T0001…) don't count.
export function highestBarcode() {
  const top = (table) => get(
    `SELECT id, barcode FROM ${table} WHERE barcode != '' AND barcode NOT GLOB '*[^0-9]*'
     ORDER BY CAST(barcode AS INTEGER) DESC, LENGTH(barcode) DESC LIMIT 1`);
  const item = top('items');
  const box = top('containers');
  const best = !box || (item && BigInt(item.barcode) >= BigInt(box.barcode)) ? item && { ...item, kind: 'item' } : { ...box, kind: 'container' };
  if (!best) return null;
  const next = String(BigInt(best.barcode) + 1n).padStart(Math.max(best.barcode.length, BARCODE_DIGITS), '0');
  return { barcode: best.barcode, kind: best.kind, id: best.id, next };
}

export function listItems(query = {}) {
  const where = [];
  const args = [];
  // Category and type match an item's second category/type as well as its main one
  const cat = query.category !== undefined && query.category !== '' ? String(query.category).toUpperCase() : null;
  const typ = query.type !== undefined && query.type !== '' ? String(query.type).toLowerCase() : null;
  if (cat && typ) { where.push('((i.category = ? AND i.type = ?) OR (i.category2 = ? AND i.type2 = ?))'); args.push(cat, typ, cat, typ); }
  else if (cat) { where.push('(i.category = ? OR i.category2 = ?)'); args.push(cat, cat); }
  else if (typ) { where.push('(i.type = ? OR i.type2 = ?)'); args.push(typ, typ); }
  const exact = { status: 'i.status', owner: 'i.owner', rental_id: 'i.rental_id', container_id: 'i.container_id' };
  for (const [key, col] of Object.entries(exact)) {
    if (query[key] !== undefined && query[key] !== '') {
      where.push(`${col} = ?`);
      args.push(key === 'owner' ? (parseOwner(query[key]) ?? query[key]) : query[key]);
    }
  }
  if (query.male) { where.push('i.male_connector = ? COLLATE NOCASE'); args.push(query.male); }
  if (query.female) { where.push('i.female_connector = ? COLLATE NOCASE'); args.push(query.female); }
  if (query.pat) where.push("i.status != 'sold'"); // sold items are out of PAT altogether
  if (query.pat === 'required') where.push('i.pat_required = 1');
  else if (query.pat) { where.push(`${patCase()} = ?`); args.push(query.pat); }
  if (query.unassigned === '1') where.push('i.container_id IS NULL');

  const pat = patCase();
  // Status and PAT status are turned into space-separated phrases for searching (e.g. 'in_stock' -> 'in stock').
  // Matched as substrings like everything else, a short query word can accidentally land inside one of those words
  // instead of matching it as a whole word — e.g. "to" is a substring of "stock", so any multi-word search containing
  // "to" would match nearly every in-stock item regardless of what the rest of the query said. These two columns are
  // matched as whole words (padded with spaces) to close that off; free-text columns keep ordinary substring matching.
  const wordCols = new Set(["replace(i.status, '_', ' ')", `replace(${pat}, '_', ' ')`]);
  const rawQ = String(query.q || '').trim();
  const terms = rawQ.split(/\s+/).filter(Boolean);

  // The flexible search: every word must appear *somewhere*, each independently in any of these columns.
  // A single field can satisfy more than one word on its own — e.g. a male connector logged as "PowerCON TRUE1
  // Old" contains both "PowerCon" and "TRUE1" — so a query naming two different connectors (one per end) can
  // match an item that only actually has one of them, with the other end being something else entirely.
  function looseSearchClause() {
    const w = [];
    const a = [];
    for (const term of terms) {
      const like = `%${escapeLike(term)}%`;
      const wordLike = ` ${escapeLike(term)} `;
      const cols = [
        'i.barcode', 'i.category', 'i.type', "IFNULL(i.category2, '')", "IFNULL(i.type2, '')", 'i.name', 'i.male_connector', 'i.female_connector', 'i.input_connector', 'i.outputs', "IFNULL(i.layout_values, '')",
        'i.location', "(CASE i.owner WHEN 'personal' THEN 'personal mine me' ELSE 'company' END)",
        "replace(i.status, '_', ' ')", 'r.name', 'c.name', 'c.barcode', 'c.location', 'CAST(i.length_m AS TEXT)',
        'i.last_pat_date', 'i.next_pat_due', `replace(${pat}, '_', ' ')`,
      ];
      w.push('(' + cols.map((c) => (wordCols.has(c) ? `(' ' || ${c} || ' ') LIKE ? ESCAPE '\\'` : `${c} LIKE ? ESCAPE '\\'`)).join(' OR ') + ')');
      a.push(...cols.map((c) => (wordCols.has(c) ? wordLike : like)));
    }
    return { where: w, args: a };
  }

  // For a search of more than one word, try an exact-phrase match against the item's own barcode or description
  // first — that's the most precise thing a multi-word query can mean, and it's how you'd naturally search for an
  // item using the description you gave it yourself (e.g. "True1 To PowerCon Blue"). Only fall back to the
  // word-by-word search above when nothing's own text literally contains that phrase; otherwise a shared word
  // (like "PowerCon" above) can pull in a different, unrelated item that merely matches every word individually.
  const baseWhere = where.slice();
  const baseArgs = args.slice();
  const countAndFetch = (extraWhere, extraArgs, orderSql, limit, offset) => {
    const whereSql = [...baseWhere, ...extraWhere].length ? 'WHERE ' + [...baseWhere, ...extraWhere].join(' AND ') : '';
    const allArgs = [...baseArgs, ...extraArgs];
    const total = get(
      `SELECT COUNT(*) AS n FROM items i
       LEFT JOIN rentals r ON r.id = i.rental_id
       LEFT JOIN containers c ON c.id = i.container_id ${whereSql}`,
      ...allArgs
    ).n;
    const items = all(`${itemSelect()} ${whereSql} ${orderSql} LIMIT ? OFFSET ?`, ...allArgs, limit, offset);
    markBarcodeGaps(items);
    for (const it of items) it.product_key = kindKey(it); // the product (kind) it belongs to, for its product page
    return { items, total, whereSql, args: allArgs };
  };

  const sort = SORTS[query.sort] || SORTS.barcode;
  const expr = typeof sort.expr === 'function' ? sort.expr() : sort.expr;
  const dir = String(query.dir).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const orderSql = `ORDER BY (${expr}) IS NULL, ${expr} ${sort.text ? 'COLLATE NOCASE' : ''} ${dir}, i.barcode COLLATE NOCASE ASC`;

  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 1000);
  const offset = Math.max(parseInt(query.offset, 10) || 0, 0);

  if (terms.length > 1) {
    const phraseLike = `%${escapeLike(rawQ)}%`;
    const phraseWhere = [`(i.barcode LIKE ? ESCAPE '\\' OR i.name LIKE ? ESCAPE '\\')`];
    const phraseArgs = [phraseLike, phraseLike];
    const strict = countAndFetch(phraseWhere, phraseArgs, orderSql, limit, offset);
    if (strict.total > 0) return { items: strict.items, total: strict.total };
    // Nothing has that exact phrase — fall back to the flexible word-by-word search.
  }

  const loose = terms.length ? looseSearchClause() : { where: [], args: [] };
  const result = countAndFetch(loose.where, loose.args, orderSql, limit, offset);
  return { items: result.items, total: result.total };
}

/* ---------- validation ---------- */

const str = (v) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
};
const truthy = (v) => v === true || v === 1 || ['1', 'true', 'yes', 'y'].includes(String(v).trim().toLowerCase());
const falsy = (v) => v === false || v === 0 || ['0', 'false', 'no', 'n'].includes(String(v).trim().toLowerCase());

export function barcodeTaken(barcode, exceptItemId = null) {
  const it = get('SELECT id FROM items WHERE barcode = ?', barcode);
  if (it && it.id !== exceptItemId) return 'item';
  if (get('SELECT id FROM containers WHERE barcode = ?', barcode)) return 'container';
  return null;
}

// Accepts [{connector, qty}], the stored JSON, or CSV-style text such as "6x 16A Cee (blue); 2x 13A (BS1363)".
export function cleanOutputs(value) {
  let list = value;
  if (typeof value === 'string') {
    const s = value.trim();
    if (s.startsWith('[')) list = parseOutputs(s);
    else {
      list = s.split(/[;\n]+/).map((part) => part.trim()).filter(Boolean).map((part) => {
        const m = part.match(/^(\d+)\s*[x×]\s*(.+)$/i);
        return m ? { qty: Number(m[1]), connector: m[2].trim() } : { qty: 1, connector: part };
      });
    }
  }
  if (value === undefined || value === null || value === '') return [];
  if (!Array.isArray(list)) throw new HttpError(400, 'Outputs must be a list of connectors');
  const merged = new Map();
  for (const o of list) {
    const connector = str(o?.connector);
    if (!connector) continue; // blank rows from the form are ignored
    if (connector.length > 60) throw new HttpError(400, `Output connector "${connector.slice(0, 20)}…" is too long`);
    const qty = o.qty === undefined || o.qty === '' ? 1 : Number(o.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw new HttpError(400, `Invalid quantity "${o.qty}" for output ${connector} (use 1–99)`);
    const key = connector.toLowerCase();
    const cur = merged.get(key);
    if (cur) cur.qty += qty; else merged.set(key, { connector, qty });
  }
  if (merged.size > 20) throw new HttpError(400, 'Too many different output connectors (max 20)');
  return [...merged.values()].map((o) => ({ connector: o.connector, qty: Math.min(o.qty, 99) }));
}

// A custom connector layout's values: [{ slot, connector, qty }] (or its JSON), checked against the layout's slots.
// A one-connector slot keeps the first connector given; a list slot merges repeats like distro outputs. The slot's
// label is stored with each value, so the item still reads properly if the layout is renamed or changed later.
export function cleanLayoutValues(value, layout) {
  if (!layout) return null;
  const given = parseLayoutValues(value);
  const out = [];
  for (const slot of layout.slots) {
    const mine = given.filter((e) => e.slot === slot.id);
    const merged = new Map();
    for (const e of mine) {
      const connector = str(e.connector);
      if (!connector) continue;
      if (connector.length > 60) throw new HttpError(400, `Connector "${connector.slice(0, 20)}…" is too long`);
      const qty = slot.multi ? (e.qty === undefined || e.qty === '' ? 1 : Number(e.qty)) : 1;
      if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw new HttpError(400, `Invalid quantity "${e.qty}" for ${slot.label} (use 1–99)`);
      const k = connector.toLowerCase();
      if (merged.has(k)) merged.get(k).qty = Math.min(99, merged.get(k).qty + qty);
      else merged.set(k, { slot: slot.id, label: slot.label, connector, qty });
      if (!slot.multi) break;
    }
    out.push(...merged.values());
  }
  return out.length ? JSON.stringify(out) : null;
}

export function cleanItem(d) {
  const barcode = str(normalizeBarcode(d.barcode));
  if (!barcode) throw new HttpError(400, 'Barcode is required');
  const category = String(d.category || '').trim().toUpperCase();
  const type = String(d.type || '').trim().toLowerCase();
  const catalog = getCatalog();
  if (!catalog[category]) throw new HttpError(400, `Invalid category "${d.category}" (use ${Object.keys(catalog).join(', ')})`);
  if (!catalog[category].includes(type)) {
    throw new HttpError(400, `Invalid type "${d.type}" for ${category} (use ${catalog[category].join(', ') || 'none yet — add a sub-category first'})`);
  }
  const fields = fieldsFor(category, type);
  // Optional second category + type: both or neither
  const category2 = String(d.category2 || '').trim().toUpperCase() || null;
  const type2 = String(d.type2 || '').trim().toLowerCase() || null;
  if (category2 || type2) {
    if (!category2 || !type2) throw new HttpError(400, 'A second category needs both a category and a type');
    if (!catalog[category2]) throw new HttpError(400, `Invalid second category "${d.category2}" (use ${Object.keys(catalog).join(', ')})`);
    if (!catalog[category2].includes(type2)) throw new HttpError(400, `Invalid second type "${d.type2}" for ${category2} (use ${catalog[category2].join(', ') || 'none yet — add a sub-category first'})`);
    if (category2 === category && type2 === type) throw new HttpError(400, 'The second category and type are the same as the first');
  }
  const hasConnectors = fields === 'ends';
  const isDistro = fields === 'outputs';
  const layoutId = layoutIdOf(fields);
  const layoutValues = layoutId ? cleanLayoutValues(d.layout_values, getLayout(layoutId)) : null;
  const owner = parseOwner(d.owner);
  if (!owner) throw new HttpError(400, `Invalid owner "${d.owner}" (use company or me)`);
  const outputs = isDistro ? cleanOutputs(d.outputs) : [];
  const length = str(d.length_m);
  if (length !== null && !Number.isFinite(Number(length))) throw new HttpError(400, `Invalid length "${d.length_m}"`);
  const cost = str(d.cost);
  if (cost !== null && (!Number.isFinite(Number(cost)) || Number(cost) < 0)) throw new HttpError(400, `Invalid cost "${d.cost}"`);
  const weight = str(d.weight_kg);
  if (weight !== null && (!Number.isFinite(Number(weight)) || Number(weight) < 0)) throw new HttpError(400, `Invalid weight "${d.weight_kg}"`);
  const power = str(d.power_w);
  if (power !== null && (!Number.isFinite(Number(power)) || Number(power) < 0)) throw new HttpError(400, `Invalid power consumption "${d.power_w}"`);
  const replacement = str(d.replacement_cost);
  if (replacement !== null && (!Number.isFinite(Number(replacement)) || Number(replacement) < 0)) throw new HttpError(400, `Invalid replacement cost "${d.replacement_cost}"`);
  let patRequired;
  if (d.pat_required === undefined || d.pat_required === null || d.pat_required === '') {
    patRequired = !(category === 'SOUND' && type === 'cable') ? 1 : 0; // signal cables don't need PAT
  } else if (truthy(d.pat_required)) patRequired = 1;
  else if (falsy(d.pat_required)) patRequired = 0;
  else throw new HttpError(400, `Invalid PAT required value "${d.pat_required}"`);
  const interval = parseInt(d.pat_interval_months, 10);
  const containerId = d.container_id ? parseInt(d.container_id, 10) : null;
  if (containerId && !get('SELECT id FROM containers WHERE id = ?', containerId)) {
    throw new HttpError(400, 'Container not found');
  }
  return {
    barcode, category, type, category2, type2,
    name: str(d.name),
    male_connector: hasConnectors ? str(d.male_connector) : null,
    female_connector: hasConnectors ? str(d.female_connector) : null,
    owner,
    input_connector: isDistro ? str(d.input_connector) : null,
    outputs: outputs.length ? JSON.stringify(outputs) : null,
    layout_values: layoutValues,
    length_m: length === null ? null : Number(length),
    pat_required: patRequired,
    pat_interval_months: interval > 0 ? interval : 12,
    container_id: containerId,
    location: str(d.location),
    cost: cost === null ? null : Number(cost),
    weight_kg: weight === null ? null : Number(weight),
    power_w: power === null ? null : Number(power),
    replacement_cost: replacement === null ? null : Number(replacement),
  };
}

/* ---------- create / update / delete ---------- */

function insertItem(c) {
  const ts = nowIso();
  const res = run(
    `INSERT INTO items (barcode, category, type, category2, type2, name, male_connector, female_connector, input_connector, outputs, layout_values, length_m,
       pat_required, pat_interval_months, container_id, owner, location, cost, weight_kg, power_w, replacement_cost, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    c.barcode, c.category, c.type, c.category2, c.type2, c.name, c.male_connector, c.female_connector, c.input_connector, c.outputs, c.layout_values, c.length_m,
    c.pat_required, c.pat_interval_months, c.container_id, c.owner, c.location, c.cost, c.weight_kg, c.power_w, c.replacement_cost, ts, ts
  );
  return getItem(Number(res.lastInsertRowid));
}

export function createItem(data) {
  const c = cleanItem(data);
  const clash = barcodeTaken(c.barcode);
  if (clash) throw new HttpError(409, `Barcode ${c.barcode} is already used by a ${clash}`);
  return tx(() => {
    const item = insertItem(c);
    logEvent({ action: 'created', item, detail: `Added to inventory: ${describeItem(item)}` });
    return item;
  });
}

export function bulkCreate(list) {
  if (!Array.isArray(list) || !list.length) throw new HttpError(400, 'No items supplied');
  if (list.length > 5000) throw new HttpError(400, 'Too many items in one go (max 5000)');
  const created = [];
  const skipped = [];
  const seen = new Set();
  tx(() => {
    list.forEach((d, idx) => {
      const label = str(normalizeBarcode(d?.barcode)) || `row ${idx + 1}`;
      try {
        const c = cleanItem(d || {});
        const key = c.barcode.toLowerCase();
        if (seen.has(key)) throw new HttpError(409, 'Duplicate barcode in this batch');
        const clash = barcodeTaken(c.barcode);
        if (clash) throw new HttpError(409, `Barcode already used by a ${clash}`);
        seen.add(key);
        created.push(insertItem(c).id);
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        skipped.push({ barcode: label, reason: err.message });
      }
    });
    if (created.length) {
      logEvent({ action: 'bulk_created', detail: `Bulk added ${created.length} item(s)` });
    }
  });
  return { created: created.length, skipped };
}

export function updateItem(id, data) {
  const existing = getItem(id);
  if (!existing) throw new HttpError(404, 'Item not found');
  const c = cleanItem({ ...existing, ...data });
  const clash = barcodeTaken(c.barcode, id);
  if (clash) throw new HttpError(409, `Barcode ${c.barcode} is already used by a ${clash}`);
  if (existing.status === 'sold' && c.container_id) throw new HttpError(409, 'Sold items cannot be stored in a container');
  run(
    `UPDATE items SET barcode=?, category=?, type=?, category2=?, type2=?, name=?, male_connector=?, female_connector=?, input_connector=?, outputs=?, layout_values=?, length_m=?,
       pat_required=?, pat_interval_months=?, container_id=?, owner=?, location=?, cost=?, weight_kg=?, power_w=?, replacement_cost=?, updated_at=? WHERE id=?`,
    c.barcode, c.category, c.type, c.category2, c.type2, c.name, c.male_connector, c.female_connector, c.input_connector, c.outputs, c.layout_values, c.length_m,
    c.pat_required, c.pat_interval_months, c.container_id, c.owner, c.location, c.cost, c.weight_kg, c.power_w, c.replacement_cost, nowIso(), id
  );
  const item = getItem(id);
  logEvent({ action: 'edited', item, detail: 'Details edited' });
  return item;
}

// Sets the owner of many items at once (e.g. everything you personally own). Unknown ids are ignored.
export function setOwner(itemIds, ownerValue) {
  const owner = parseOwner(ownerValue);
  if (!owner || String(ownerValue ?? '').trim() === '') throw new HttpError(400, `Invalid owner "${ownerValue}" (use company or me)`);
  if (!Array.isArray(itemIds) || !itemIds.length) throw new HttpError(400, 'No items selected');
  if (itemIds.length > 5000) throw new HttpError(400, 'Too many items at once (max 5000)');
  const ids = [...new Set(itemIds.map(Number).filter(Number.isInteger))];
  let updated = 0;
  tx(() => {
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      updated += run(`UPDATE items SET owner = ?, updated_at = ? WHERE owner != ? AND id IN (${chunk.map(() => '?').join(',')})`,
        owner, nowIso(), owner, ...chunk).changes;
    }
    if (updated) logEvent({ action: 'owner', detail: `Owner of ${updated} item(s) set to ${owner === 'personal' ? 'me (personal)' : 'the company'}` });
  });
  return { updated, matched: ids.length, owner };
}

// Sets the cost of many items at once (e.g. a batch bought together). Unknown ids are ignored.
export function setCost(itemIds, costValue) {
  const raw = str(costValue);
  if (raw === null || !Number.isFinite(Number(raw)) || Number(raw) < 0) throw new HttpError(400, `Invalid cost "${costValue}"`);
  if (!Array.isArray(itemIds) || !itemIds.length) throw new HttpError(400, 'No items selected');
  if (itemIds.length > 5000) throw new HttpError(400, 'Too many items at once (max 5000)');
  const ids = [...new Set(itemIds.map(Number).filter(Number.isInteger))];
  const cost = Number(raw);
  let updated = 0;
  tx(() => {
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      updated += run(
        `UPDATE items SET cost = ?, updated_at = ? WHERE (cost IS NULL OR cost != ?) AND id IN (${chunk.map(() => '?').join(',')})`,
        cost, nowIso(), cost, ...chunk
      ).changes;
    }
    if (updated) logEvent({ action: 'cost', detail: `Cost of ${updated} item(s) set to £${cost.toFixed(2)}` });
  });
  return { updated, matched: ids.length, cost };
}

// Sets the replacement cost of many items at once (e.g. every 10 m 16A lead). Unknown ids are ignored.
export function setReplacementCost(itemIds, value) {
  const raw = str(value);
  if (raw === null || !Number.isFinite(Number(raw)) || Number(raw) < 0) throw new HttpError(400, `Invalid replacement cost "${value}"`);
  if (!Array.isArray(itemIds) || !itemIds.length) throw new HttpError(400, 'No items selected');
  if (itemIds.length > 5000) throw new HttpError(400, 'Too many items at once (max 5000)');
  const ids = [...new Set(itemIds.map(Number).filter(Number.isInteger))];
  const cost = Number(raw);
  let updated = 0;
  tx(() => {
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      updated += run(
        `UPDATE items SET replacement_cost = ?, updated_at = ? WHERE (replacement_cost IS NULL OR replacement_cost != ?) AND id IN (${chunk.map(() => '?').join(',')})`,
        cost, nowIso(), cost, ...chunk
      ).changes;
    }
    if (updated) logEvent({ action: 'replacement_cost', detail: `Replacement cost of ${updated} item(s) set to £${cost.toFixed(2)}` });
  });
  return { updated, matched: ids.length, cost };
}

// Sets the weight (kg) of many items at once (e.g. every 10 m 16A lead). Unknown ids are ignored.
export function setWeight(itemIds, weightValue) {
  const raw = str(weightValue);
  if (raw === null || !Number.isFinite(Number(raw)) || Number(raw) < 0) throw new HttpError(400, `Invalid weight "${weightValue}"`);
  if (!Array.isArray(itemIds) || !itemIds.length) throw new HttpError(400, 'No items selected');
  if (itemIds.length > 5000) throw new HttpError(400, 'Too many items at once (max 5000)');
  const ids = [...new Set(itemIds.map(Number).filter(Number.isInteger))];
  const weight = Number(raw);
  let updated = 0;
  tx(() => {
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      updated += run(
        `UPDATE items SET weight_kg = ?, updated_at = ? WHERE (weight_kg IS NULL OR weight_kg != ?) AND id IN (${chunk.map(() => '?').join(',')})`,
        weight, nowIso(), weight, ...chunk
      ).changes;
    }
    if (updated) logEvent({ action: 'weight', detail: `Weight of ${updated} item(s) set to ${weight} kg` });
  });
  return { updated, matched: ids.length, weight };
}

// Sets the power consumption (W) of many items at once (e.g. every LED par). Unknown ids are ignored.
export function setPower(itemIds, powerValue) {
  const raw = str(powerValue);
  if (raw === null || !Number.isFinite(Number(raw)) || Number(raw) < 0) throw new HttpError(400, `Invalid power consumption "${powerValue}"`);
  if (!Array.isArray(itemIds) || !itemIds.length) throw new HttpError(400, 'No items selected');
  if (itemIds.length > 5000) throw new HttpError(400, 'Too many items at once (max 5000)');
  const ids = [...new Set(itemIds.map(Number).filter(Number.isInteger))];
  const power = Number(raw);
  let updated = 0;
  tx(() => {
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      updated += run(
        `UPDATE items SET power_w = ?, updated_at = ? WHERE (power_w IS NULL OR power_w != ?) AND id IN (${chunk.map(() => '?').join(',')})`,
        power, nowIso(), power, ...chunk
      ).changes;
    }
    if (updated) logEvent({ action: 'power', detail: `Power consumption of ${updated} item(s) set to ${power} W` });
  });
  return { updated, matched: ids.length, power };
}

// Marks barcodes as not for hire (unrentable = true) or for hire again. A barcode that is not for hire is never
// counted on the public hire site, so 5 items with one not for hire show as 4 there. Rentals are not affected.
export function setUnrentable(itemIds, value) {
  if (!Array.isArray(itemIds) || !itemIds.length) throw new HttpError(400, 'No items selected');
  if (itemIds.length > 5000) throw new HttpError(400, 'Too many items at once (max 5000)');
  const flag = value ? 1 : 0;
  const ids = [...new Set(itemIds.map(Number).filter(Number.isInteger))];
  let updated = 0;
  tx(() => {
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      updated += run(`UPDATE items SET unrentable = ?, updated_at = ? WHERE unrentable != ? AND id IN (${chunk.map(() => '?').join(',')})`,
        flag, nowIso(), flag, ...chunk).changes;
    }
    if (updated) logEvent({ action: 'hire_listing', detail: `${updated} item(s) ${flag ? 'taken off' : 'put back on'} the hire site` });
  });
  return { updated, matched: ids.length, unrentable: !!flag };
}

export function deleteItem(id) {
  const item = getItem(id);
  if (!item) throw new HttpError(404, 'Item not found');
  if (item.rental_id) throw new HttpError(409, `Item is out on "${item.rental_name}" — return it before deleting`);
  tx(() => {
    run('DELETE FROM rental_items WHERE item_id = ?', id);
    run('DELETE FROM items WHERE id = ?', id);
    logEvent({ action: 'deleted', barcode: item.barcode, detail: `Deleted ${describeItem(item)}` });
  });
}

/* ---------- state changes shared by the scanner and the UI ---------- */

// Item comes back to active inventory (from a rental, or from lost / disassembled / repair)
export function returnItem(item, detail, note) {
  tx(() => {
    run(`UPDATE rental_items SET returned_at = ?, outcome = 'returned' WHERE item_id = ? AND outcome IS NULL`, nowIso(), item.id);
    run(`UPDATE items SET status = 'in_stock', rental_id = NULL, updated_at = ? WHERE id = ?`, nowIso(), item.id);
    if (item.status !== 'on_rental') {
      // Leave a trail in the item's comments: it was flagged, now it's back.
      run(`INSERT INTO comments (item_id, kind, text, created_at) VALUES (?, 'marker', ?, ?)`,
        item.id, `Restored to stock (was ${STATUS_LABEL[item.status].toUpperCase()})${note ? ': ' + note : ''}`, nowIso());
    }
    logEvent({
      action: item.status === 'on_rental' ? 'returned' : 'restored',
      item,
      rental: item.rental_id ? { id: item.rental_id } : null,
      detail: detail || (item.rental_name ? `Returned from "${item.rental_name}"` : `Restored to stock (was ${STATUS_LABEL[item.status]})`),
    });
  });
  return getItem(item.id);
}

// Marker: lost / disassembled / repair / sold, or in_stock to clear one. `note` becomes a marker comment.
// Sold items stay on the register but are inert: no scanning, rentals, containers or PAT. Only "in_stock" (undo the sale) moves them.
export function setMarker(id, status, note) {
  const item = getItem(id);
  if (!item) throw new HttpError(404, 'Item not found');
  if (!['in_stock', 'lost', 'disassembled', 'repair', 'sold'].includes(status)) throw new HttpError(400, 'Invalid status');
  if (status === item.status) throw new HttpError(409, `Already marked ${STATUS_LABEL[status]}`);
  if (item.status === 'sold' && status !== 'in_stock') throw new HttpError(409, 'Item is SOLD — undo the sale first');
  if (status === 'sold' && item.status === 'lost') throw new HttpError(409, 'Item is marked LOST — restore it to stock before marking it sold');

  if (status === 'in_stock') {
    if (item.status === 'on_rental') throw new HttpError(409, 'Item is on a rental — return it instead');
    return returnItem(item, undefined, note);
  }

  if (item.status === 'on_rental' && status !== 'lost') {
    throw new HttpError(409, `Item is on "${item.rental_name}" — return it before marking it ${STATUS_LABEL[status]}`);
  }
  tx(() => {
    // Lost items stay linked to their rental so you can see where they went missing.
    run(`UPDATE items SET status = ?, container_id = NULL, updated_at = ? WHERE id = ?`, status, nowIso(), id);
    run(`INSERT INTO comments (item_id, kind, text, created_at) VALUES (?, 'marker', ?, ?)`,
      id, `Marked ${STATUS_LABEL[status].toUpperCase()}${note ? ': ' + note : ''}`, nowIso());
    logEvent({ action: status, item, rental: item.rental_id ? { id: item.rental_id } : null,
      detail: `Marked ${STATUS_LABEL[status]}${note ? ': ' + note : ''}` });
  });
  return getItem(id);
}

export function addComment(itemId, text) {
  const item = getItem(itemId);
  if (!item) throw new HttpError(404, 'Item not found');
  const t = str(text);
  if (!t) throw new HttpError(400, 'Comment is empty');
  const res = run(`INSERT INTO comments (item_id, kind, text, created_at) VALUES (?, 'comment', ?, ?)`, itemId, t, nowIso());
  logEvent({ action: 'comment', item, detail: t.length > 80 ? t.slice(0, 80) + '…' : t });
  return get('SELECT * FROM comments WHERE id = ?', Number(res.lastInsertRowid));
}

export function deleteComment(id) {
  const res = run('DELETE FROM comments WHERE id = ?', id);
  if (!res.changes) throw new HttpError(404, 'Comment not found');
}

export function setContainer(item, containerId) {
  run('UPDATE items SET container_id = ?, updated_at = ? WHERE id = ?', containerId, nowIso(), item.id);
}

/* ---------- PAT ---------- */

export function recordPat(itemId, { result, tester, notes, date } = {}) {
  const item = getItem(itemId);
  if (!item) throw new HttpError(404, 'Item not found');
  if (item.status === 'sold') throw new HttpError(409, 'Item is SOLD — it cannot be PAT tested');
  const res = result === 'fail' ? 'fail' : 'pass';
  const tested = str(date) || today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tested)) throw new HttpError(400, 'Invalid date');
  const nextDue = res === 'pass' ? addMonths(tested, item.pat_interval_months || 12) : null;
  tx(() => {
    run(`INSERT INTO pat_tests (item_id, tested_at, result, tester, notes, next_due, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      itemId, tested, res, str(tester), str(notes), nextDue, nowIso());
    // Record the most recent test only if this one is at least as new as what we already hold
    if (!item.last_pat_date || tested >= item.last_pat_date) {
      run(`UPDATE items SET last_pat_date = ?, last_pat_result = ?, next_pat_due = ?, pat_required = 1, updated_at = ? WHERE id = ?`,
        tested, res, nextDue, nowIso(), itemId);
    }
    if (res === 'fail' && item.status === 'in_stock') {
      run(`UPDATE items SET status = 'repair', container_id = NULL WHERE id = ?`, itemId);
      run(`INSERT INTO comments (item_id, kind, text, created_at) VALUES (?, 'marker', ?, ?)`,
        itemId, `PAT FAILED${notes ? ': ' + notes : ''} — moved to repair`, nowIso());
    } else if (res === 'pass' && item.status === 'repair') {
      run(`UPDATE items SET status = 'in_stock' WHERE id = ?`, itemId);
      run(`INSERT INTO comments (item_id, kind, text, created_at) VALUES (?, 'marker', ?, ?)`,
        itemId, 'PAT passed after repair — back in stock', nowIso());
    }
    logEvent({ action: res === 'pass' ? 'pat_pass' : 'pat_fail', item, detail: `PAT ${res.toUpperCase()}${tester ? ' by ' + tester : ''}` });
  });
  return getItem(itemId);
}

// Removes one PAT test (a mistaken click, a wrong date...). The item's "last test / next due" are worked out again from the
// tests that remain (none left = never tested). Its status is left alone: if a deleted FAIL had put it in Repair, restore it yourself.
export function deletePatTest(itemId, testId) {
  const item = getItem(itemId);
  if (!item) throw new HttpError(404, 'Item not found');
  const test = get('SELECT * FROM pat_tests WHERE id = ? AND item_id = ?', testId, itemId);
  if (!test) throw new HttpError(404, 'PAT test not found');
  tx(() => {
    run('DELETE FROM pat_tests WHERE id = ?', testId);
    const latest = get('SELECT * FROM pat_tests WHERE item_id = ? ORDER BY tested_at DESC, id DESC LIMIT 1', itemId);
    run('UPDATE items SET last_pat_date = ?, last_pat_result = ?, next_pat_due = ?, updated_at = ? WHERE id = ?',
      latest?.tested_at ?? null, latest?.result ?? null, latest?.next_due ?? null, nowIso(), itemId);
    logEvent({ action: 'pat_deleted', item, detail: `Deleted the PAT ${test.result.toUpperCase()} test from ${test.tested_at}` });
  });
  return getItem(itemId);
}

/* ---------- linked kit: children (accessories) and pairs ---------- */

// Every link touching this item, from its side: role 'pair' (they only work together), 'child' (this item needs that
// one with it) or 'parent' (this item is an accessory of that one). Each row is the OTHER item, plus link_id.
export function itemLinks(id) {
  return all(
    `SELECT l.id AS link_id, l.kind, l.parent_id, i.id, i.barcode, i.category, i.type, i.category2, i.type2, i.name,
       i.status, i.rental_id, r.name AS rental_name
     FROM item_links l
     JOIN items i ON i.id = CASE WHEN l.parent_id = ? THEN l.child_id ELSE l.parent_id END
     LEFT JOIN rentals r ON r.id = i.rental_id
     WHERE l.parent_id = ? OR l.child_id = ?
     ORDER BY i.barcode COLLATE NOCASE`,
    id, id, id
  ).map(({ parent_id: parentId, ...r }) => ({ ...r, role: r.kind === 'pair' ? 'pair' : parentId === id ? 'child' : 'parent' }));
}

// role: 'pair' (the two go together), 'child' (the scanned item is an accessory of this one), or 'parent' (this item is an accessory of the scanned one)
export function addLink(itemId, { barcode, role } = {}) {
  const item = getItem(itemId);
  if (!item) throw new HttpError(404, 'Item not found');
  if (!['pair', 'child', 'parent'].includes(role)) throw new HttpError(400, 'Choose pair, child or parent');
  const code = str(normalizeBarcode(barcode));
  if (!code) throw new HttpError(400, 'Scan or type the other item\'s barcode');
  const other = getItemByBarcode(code);
  if (!other) throw new HttpError(404, `No item has the barcode ${code}`);
  if (other.id === item.id) throw new HttpError(400, 'An item cannot be linked to itself');
  if (get('SELECT 1 AS x FROM item_links WHERE (parent_id = ? AND child_id = ?) OR (parent_id = ? AND child_id = ?)', item.id, other.id, other.id, item.id)) {
    throw new HttpError(409, `${item.barcode} and ${other.barcode} are already linked`);
  }
  const [parent, child] = role === 'parent' ? [other, item] : [item, other];
  tx(() => {
    run('INSERT INTO item_links (parent_id, child_id, kind, created_at) VALUES (?, ?, ?, ?)', parent.id, child.id, role === 'pair' ? 'pair' : 'child', nowIso());
    const detail = role === 'pair' ? `Paired ${item.barcode} with ${other.barcode}` : `${child.barcode} set as an accessory (child) of ${parent.barcode}`;
    logEvent({ action: 'linked', item: parent, detail });
    logEvent({ action: 'linked', item: child, detail });
  });
  return itemLinks(itemId);
}

export function removeLink(itemId, linkId) {
  const link = get('SELECT * FROM item_links WHERE id = ? AND (parent_id = ? OR child_id = ?)', linkId, itemId, itemId);
  if (!link) throw new HttpError(404, 'Link not found');
  const parent = getItem(link.parent_id);
  const child = getItem(link.child_id);
  tx(() => {
    run('DELETE FROM item_links WHERE id = ?', linkId);
    const detail = `Unlinked ${parent.barcode} and ${child.barcode}`;
    logEvent({ action: 'unlinked', item: parent, detail });
    logEvent({ action: 'unlinked', item: child, detail });
  });
  return itemLinks(itemId);
}

export function itemDetail(id) {
  const item = getItem(id);
  if (!item) throw new HttpError(404, 'Item not found');
  item.product_key = kindKey(item);
  return {
    item,
    links: itemLinks(id),
    comments: all('SELECT * FROM comments WHERE item_id = ? ORDER BY id DESC', id),
    pat_tests: all('SELECT * FROM pat_tests WHERE item_id = ? ORDER BY tested_at DESC, id DESC', id),
    rentals: all(
      `SELECT ri.*, r.name AS rental_name, r.customer FROM rental_items ri
       JOIN rentals r ON r.id = ri.rental_id WHERE ri.item_id = ? ORDER BY ri.added_at DESC`, id),
    events: all('SELECT * FROM events WHERE item_id = ? ORDER BY id DESC LIMIT 50', id),
  };
}
