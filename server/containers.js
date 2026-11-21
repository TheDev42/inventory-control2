import { db, all, get, run, tx, nowIso, today, logEvent, HttpError, ensureColumn } from './db.js';
import { barcodeTaken, itemSelect, getItem, describeItem } from './items.js';
import { normalizeBarcode, kindKey } from './catalog.js';
import { contentsLines } from './label.js';
import { kindIndex } from './kits.js';

const str = (v) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
};

export const getContainer = (id) => get('SELECT * FROM containers WHERE id = ?', id);

// permanent = a case you always use (part of your kit); temporary = a one-off box made for a job
const kindOf = (v) => (v === 'temporary' ? 'temporary' : 'permanent');

// A closed temporary box is kept (with a record of what was in it) but can never be used again
ensureColumn('containers', 'closed_at', 'TEXT');
ensureColumn('containers', 'closed_contents', 'TEXT'); // JSON snapshot of what was stored in it when it was closed
ensureColumn('containers', 'weight_kg', 'REAL'); // what the empty case weighs; when set, its label shows GROSS weight (case + contents) instead of NET
ensureColumn('containers', 'is_case', 'INTEGER NOT NULL DEFAULT 0'); // 1 = a Case: always holds the same things (see case_contents)

// A Case's expected contents: how many of each kind of item (product) belong in it — e.g. 3 × 13A plug, 2 × charger,
// 1 × remote. kind_key is the same hash the Stock overview uses; label / details / category / type are a snapshot, for
// when none of that kind is left.
db.exec(`
CREATE TABLE IF NOT EXISTS case_contents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  container_id INTEGER NOT NULL REFERENCES containers(id) ON DELETE CASCADE,
  kind_key TEXT NOT NULL,
  qty INTEGER NOT NULL DEFAULT 1,
  label TEXT,
  details TEXT,
  category TEXT,
  type TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (container_id, kind_key)
);
CREATE INDEX IF NOT EXISTS idx_case_contents ON case_contents(container_id);
`);

// Blank = not set. Anything else must be a weight in kg.
function caseWeight(v) {
  const s = str(v);
  if (s === null) return null;
  if (!Number.isFinite(Number(s)) || Number(s) < 0) throw new HttpError(400, `Invalid weight "${v}"`);
  return Number(s);
}

// A checkbox from a form ("on"), a boolean or 1/0
const isCaseFlag = (v) => (v === true || v === 1 || ['1', 'on', 'true', 'yes'].includes(String(v ?? '').toLowerCase()) ? 1 : 0);

// Running counters that must never go backwards, even when the rows they numbered are deleted
db.exec('CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL)');

// Temporary boxes get their barcode automatically: T0001, T0002, ... Every new box gets a number that has
// never been used before: a deleted box's number is not handed out again, so an old label can never be
// mistaken for a new box. Call inside the transaction that inserts the box.
function nextTempBarcode() {
  const highest = get(`SELECT MAX(CAST(SUBSTR(barcode, 2) AS INTEGER)) AS n FROM containers WHERE barcode LIKE 'T%' AND SUBSTR(barcode, 2) GLOB '[0-9]*'`).n || 0;
  let n = Math.max(highest, get(`SELECT value FROM counters WHERE name = 'temp_box'`)?.value || 0);
  let code;
  do {
    n++;
    if (n >= 1000000) throw new HttpError(500, 'Could not find a free temporary barcode');
    code = `T${String(n).padStart(4, '0')}`;
  } while (barcodeTaken(code));
  run(`INSERT INTO counters (name, value) VALUES ('temp_box', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value`, n);
  return code;
}

// Scalar subquery: column `col` of the active rental this case is currently on (if any); `idExpr` is the case's id (a column or ?)
const onRental = (col, idExpr) => `(SELECT r.${col} FROM rental_cases rc JOIN rentals r ON r.id = rc.rental_id
  WHERE rc.container_id = ${idExpr} AND rc.returned_at IS NULL AND r.status = 'active' ORDER BY rc.id DESC LIMIT 1)`;

// Closed boxes are left out unless `withClosed` is set (only the Containers page asks for them)
export function listContainers(q, kind, withClosed = false) {
  const where = [];
  const args = [];
  if (kind === 'permanent' || kind === 'temporary') { where.push('c.kind = ?'); args.push(kind); }
  if (!withClosed) where.push('c.closed_at IS NULL');
  for (const term of String(q || '').trim().split(/\s+/).filter(Boolean)) {
    const like = `%${term.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    where.push(`(c.name LIKE ? ESCAPE '\\' OR c.barcode LIKE ? ESCAPE '\\' OR c.location LIKE ? ESCAPE '\\' OR c.notes LIKE ? ESCAPE '\\')`);
    args.push(like, like, like, like);
  }
  return all(
    `SELECT c.*, (SELECT COUNT(*) FROM items i WHERE i.container_id = c.id) AS item_count,
       ${onRental('id', 'c.id')} AS out_rental_id, ${onRental('name', 'c.id')} AS out_rental_name
     FROM containers c ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY c.name COLLATE NOCASE`,
    ...args
  );
}

export function containerDetail(id) {
  const container = getContainer(id);
  if (!container) throw new HttpError(404, 'Container not found');
  const items = all(`${itemSelect()} WHERE i.container_id = ? ORDER BY i.category, i.type, i.barcode COLLATE NOCASE`, id);
  const rental = get(`SELECT ${onRental('id', '?')} AS id, ${onRental('name', '?')} AS name`, id, id);
  // Every rental this case has been on, with what was packed in it there (kept after the case is closed)
  const lines = all(
    `${itemSelect('ri.rental_id AS line_rental_id, ri.outcome, ri.returned_at AS line_returned_at')}
     JOIN rental_items ri ON ri.item_id = i.id WHERE ri.case_id = ? ORDER BY i.barcode COLLATE NOCASE`, id);
  const history = all(
    `SELECT r.id, r.name, r.job_number, r.customer, r.start_date, r.status, rc.added_at, rc.returned_at
     FROM rental_cases rc JOIN rentals r ON r.id = rc.rental_id WHERE rc.container_id = ? ORDER BY rc.id DESC`, id
  ).map((r) => ({ ...r, items: lines.filter((l) => l.line_rental_id === r.id) }));
  let closedContents = [];
  try { closedContents = container.closed_contents ? JSON.parse(container.closed_contents) : []; } catch { /* unreadable snapshot: show none */ }
  return { container, items, onRental: rental?.id ? rental : null, history, closedContents, ...(container.is_case ? caseCheck(id, items) : {}) };
}

/* ---------- Cases: the same things in them every time ---------- */

// Expected contents next to what is actually in the case right now. `expected`: each kind it should hold, with how many
// are in it (`actual`); `unexpected`: kinds in it that are not on its list.
function caseCheck(id, items) {
  const index = kindIndex();
  const counts = new Map();
  for (const it of items) {
    const k = kindKey(it);
    if (!counts.has(k)) counts.set(k, { kind_key: k, count: 0, sample: it, barcodes: [] });
    const c = counts.get(k);
    c.count++;
    c.barcodes.push({ id: it.id, barcode: it.barcode });
  }
  const expected = all('SELECT * FROM case_contents WHERE container_id = ? ORDER BY id', id).map((r) => {
    const k = index.get(r.kind_key);
    return {
      id: r.id, kind_key: r.kind_key, qty: r.qty, actual: counts.get(r.kind_key)?.count || 0,
      label: k?.label ?? r.label, details: k ? k.details : r.details, category: k?.category ?? r.category, type: k?.type ?? r.type,
      in_stock: k?.available ?? 0,
    };
  });
  const listed = new Set(expected.map((e) => e.kind_key));
  const unexpected = [...counts.values()].filter((c) => !listed.has(c.kind_key)).map((c) => ({
    kind_key: c.kind_key, count: c.count, barcodes: c.barcodes,
    label: index.get(c.kind_key)?.label ?? ((c.sample.name || '').trim() || `${c.sample.category} ${c.sample.type}`),
    details: index.get(c.kind_key)?.details ?? null,
  }));
  const short = expected.reduce((n, e) => n + Math.max(0, e.qty - e.actual), 0);
  return { expected, unexpected, caseStatus: { short, extra: unexpected.reduce((n, u) => n + u.count, 0) + expected.reduce((n, e) => n + Math.max(0, e.actual - e.qty), 0), complete: expected.length > 0 && !short } };
}

function caseQty(v) {
  const n = v === undefined || v === null || v === '' ? 1 : Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 999) throw new HttpError(400, 'Quantity must be a whole number from 1 to 999');
  return n;
}

// Adds a kind of item to a Case's expected contents: `kindKey` (picked from the list) or `barcode` (any item of that
// kind, scanned). Adding a kind that is already on the list just changes its quantity.
export function addCaseContent(id, { kindKey: key, barcode, qty } = {}) {
  const container = getContainer(id);
  if (!container) throw new HttpError(404, 'Container not found');
  if (!container.is_case) throw new HttpError(409, `${container.name} is not set up as a Case`);
  const n = caseQty(qty);
  let k = String(key ?? '').trim();
  if (!k) {
    const code = normalizeBarcode(barcode);
    if (!code) throw new HttpError(400, 'Choose a kind of item, or scan one of its barcodes');
    const item = get('SELECT * FROM items WHERE barcode = ?', code);
    if (!item) throw new HttpError(404, `No item has the barcode ${code}`);
    k = kindKey(item);
  }
  if (!/^[a-f0-9]{16}$/.test(k)) throw new HttpError(400, 'Invalid kind of item');
  const kind = kindIndex().get(k);
  if (!kind) throw new HttpError(404, 'There are no items of that kind');
  const existing = get('SELECT id FROM case_contents WHERE container_id = ? AND kind_key = ?', id, k);
  if (existing) run('UPDATE case_contents SET qty = ?, label = ?, details = ?, category = ?, type = ? WHERE id = ?', n, kind.label, kind.details, kind.category, kind.type, existing.id);
  else {
    run('INSERT INTO case_contents (container_id, kind_key, qty, label, details, category, type, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id, k, n, kind.label, kind.details, kind.category, kind.type, nowIso());
  }
  logEvent({ action: 'case_contents', container, detail: `${container.name} should hold ${n} × ${kind.label}` });
  return containerDetail(id);
}

export function updateCaseContent(id, rowId, qty) {
  const row = get('SELECT * FROM case_contents WHERE id = ? AND container_id = ?', rowId, id);
  if (!row) throw new HttpError(404, 'Not on this case\'s list');
  run('UPDATE case_contents SET qty = ? WHERE id = ?', caseQty(qty), rowId);
  return containerDetail(id);
}

export function removeCaseContent(id, rowId) {
  const row = get('SELECT * FROM case_contents WHERE id = ? AND container_id = ?', rowId, id);
  if (!row) throw new HttpError(404, 'Not on this case\'s list');
  run('DELETE FROM case_contents WHERE id = ?', rowId);
  return containerDetail(id);
}

// Closes a temporary box for good. What was stored in it is written down first (and stays on its page),
// then it is emptied so those items are loose stock again. It keeps its barcode, which is never reused.
// `endedRental` is passed when the rental the box is on has just been marked as ended: the box is closed even
// though it is still out, and what was packed in it stays out on that rental, to be scanned back item by item.
export function closeContainer(id, { endedRental = null } = {}) {
  const container = getContainer(id);
  if (!container) throw new HttpError(404, 'Container not found');
  if (container.kind !== 'temporary') throw new HttpError(409, 'Only temporary boxes can be closed: permanent cases are kept for reuse');
  if (container.closed_at) throw new HttpError(409, `${container.name} is already closed`);
  const out = endedRental ? null : get(`SELECT ${onRental('name', '?')} AS name`, id).name;
  if (out) throw new HttpError(409, `${container.name} is still out on "${out}". Scan it back (or take it off the rental) first`);
  tx(() => {
    // what was in it: whatever is stored in it, plus (when its rental ended) the lines packed into it on that rental
    const items = all(
      `${itemSelect()} WHERE i.container_id = ?
         OR i.id IN (SELECT item_id FROM rental_items WHERE rental_id = ? AND case_id = ? AND outcome IS NULL)
       ORDER BY i.barcode COLLATE NOCASE`, id, endedRental?.id ?? null, id);
    const snapshot = items.map((it) => ({ id: it.id, barcode: it.barcode, description: describeItem(it) }));
    run('UPDATE items SET container_id = NULL, updated_at = ? WHERE container_id = ?', nowIso(), id);
    run('UPDATE rental_cases SET returned_at = ? WHERE container_id = ? AND returned_at IS NULL', nowIso(), id);
    run('UPDATE containers SET closed_at = ?, closed_contents = ? WHERE id = ?', nowIso(), JSON.stringify(snapshot), id);
    logEvent({ action: 'container_closed', container, rental: endedRental, detail: endedRental
      ? `Temporary box "${container.name}" closed: "${endedRental.name}" ended${items.length ? ` (${items.length} item(s) from it still to scan back)` : ''}`
      : `Temporary box "${container.name}" closed${items.length ? ` (${items.length} item(s) taken out of it)` : ''}` });
  });
  return getContainer(id);
}

export function createContainer(data) {
  const kind = kindOf(data.kind);
  let barcode = str(normalizeBarcode(data.barcode));
  let name = str(data.name);
  const weight = caseWeight(data.weight_kg);
  return tx(() => {
    if (!barcode && kind === 'temporary') barcode = nextTempBarcode(); // one-off boxes only need a name
    if (!name && kind === 'temporary') name = `Temp box ${barcode}`;
    if (!barcode) throw new HttpError(400, 'Barcode is required');
    if (!name) throw new HttpError(400, 'Name is required');
    const clash = barcodeTaken(barcode);
    if (clash) throw new HttpError(409, `Barcode ${barcode} is already used by a ${clash}`);
    const res = run('INSERT INTO containers (barcode, name, location, notes, kind, weight_kg, is_case, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      barcode, name, str(data.location), str(data.notes), kind, weight, isCaseFlag(data.is_case), nowIso());
    const container = getContainer(Number(res.lastInsertRowid));
    logEvent({ action: 'container_created', container, detail: `${kind === 'temporary' ? 'Temporary box' : 'Container'} "${name}" created` });
    return container;
  });
}

export function updateContainer(id, data) {
  const existing = getContainer(id);
  if (!existing) throw new HttpError(404, 'Container not found');
  if (existing.closed_at) throw new HttpError(409, `${existing.name} is closed, so it can no longer be changed`);
  const merged = { ...existing, ...data };
  const barcode = str(normalizeBarcode(merged.barcode));
  const name = str(merged.name);
  if (!barcode || !name) throw new HttpError(400, 'Barcode and name are required');
  if (barcode.toLowerCase() !== existing.barcode.toLowerCase()) {
    const clash = barcodeTaken(barcode);
    if (clash) throw new HttpError(409, `Barcode ${barcode} is already used by a ${clash}`);
  }
  run('UPDATE containers SET barcode=?, name=?, location=?, notes=?, kind=?, weight_kg=?, is_case=? WHERE id=?',
    barcode, name, str(merged.location), str(merged.notes), kindOf(merged.kind), caseWeight(merged.weight_kg), isCaseFlag(merged.is_case), id);
  return getContainer(id);
}

export function deleteContainer(id) {
  const container = getContainer(id);
  if (!container) throw new HttpError(404, 'Container not found');
  tx(() => {
    run('UPDATE items SET container_id = NULL WHERE container_id = ?', id); // contents go back to loose stock
    run('UPDATE rental_items SET case_id = NULL WHERE case_id = ?', id);
    run('DELETE FROM rental_cases WHERE container_id = ?', id);
    run('DELETE FROM containers WHERE id = ?', id);
    logEvent({ action: 'container_deleted', detail: `Container "${container.name}" deleted` });
  });
}

export function unstoreItem(itemId) {
  const item = getItem(itemId);
  if (!item) throw new HttpError(404, 'Item not found');
  if (!item.container_id) throw new HttpError(409, 'Item is not in a container');
  run('UPDATE items SET container_id = NULL, updated_at = ? WHERE id = ?', nowIso(), itemId);
  logEvent({ action: 'unstored', item, container: { id: item.container_id }, detail: `Removed from ${item.container_name}` });
  return getItem(itemId);
}

export function emptyContainer(id) {
  const container = getContainer(id);
  if (!container) throw new HttpError(404, 'Container not found');
  const res = run('UPDATE items SET container_id = NULL, updated_at = ? WHERE container_id = ?', nowIso(), id);
  logEvent({ action: 'unstored', container, detail: `Emptied ${container.name} (${res.changes} items)` });
  return res.changes;
}

// Temporary boxes that have done their job: they were on at least one rental, are empty, and are not on an
// active rental now. They are closed (kept, with their history), not deleted, so their numbers are never reused.
export function closeFinishedTemporary() {
  const done = all(
    `SELECT c.id, c.name FROM containers c
     WHERE c.kind = 'temporary' AND c.closed_at IS NULL
       AND EXISTS (SELECT 1 FROM rental_cases rc WHERE rc.container_id = c.id)
       AND NOT EXISTS (SELECT 1 FROM items i WHERE i.container_id = c.id)
       AND NOT EXISTS (SELECT 1 FROM rental_cases rc JOIN rentals r ON r.id = rc.rental_id
                       WHERE rc.container_id = c.id AND r.status = 'active' AND rc.returned_at IS NULL)`
  );
  for (const c of done) closeContainer(c.id);
  return done.length;
}

// What goes on a case label. If the case is packed for an active rental, the contents are the lines packed into it
// on that rental (and client / event / start date / "2 of 3" come from that rental). Otherwise it is whatever is in the case.
// `rentalId`: the label for this case on that particular rental (used to print every label of a job at once).
export function labelData(id, rentalId = null) {
  const { container, items } = containerDetail(id);
  const active = rentalId
    ? get(`SELECT rc.rental_id, r.name AS rental_name, r.customer, r.start_date FROM rental_cases rc JOIN rentals r ON r.id = rc.rental_id
           WHERE rc.container_id = ? AND rc.rental_id = ?`, id, rentalId)
    : get(
    `SELECT rc.rental_id, r.name AS rental_name, r.customer, r.start_date FROM rental_cases rc JOIN rentals r ON r.id = rc.rental_id
     WHERE rc.container_id = ? AND rc.returned_at IS NULL AND r.status = 'active' ORDER BY rc.id DESC LIMIT 1`, id);
  if (active) {
    const packed = all(`${itemSelect()} JOIN rental_items ri ON ri.item_id = i.id
                        WHERE ri.rental_id = ? AND ri.case_id = ? AND ri.outcome IS NULL`, active.rental_id, id);
    const cases = all('SELECT container_id FROM rental_cases WHERE rental_id = ? ORDER BY id', active.rental_id);
    const pos = cases.findIndex((c) => c.container_id === id);
    return {
      container, contents: packed,
      client: active.customer || '', event: active.rental_name, date: active.start_date || today(),
      box: pos >= 0 ? `${pos + 1} of ${cases.length}` : '',
    };
  }
  // older data (case scanned out before rentals tracked cases): if everything from the case is out on one rental, use that one
  const rentalIds = [...new Set(items.filter((i) => i.status === 'on_rental' && i.rental_id).map((i) => i.rental_id))];
  const rental = rentalIds.length === 1 ? get('SELECT * FROM rentals WHERE id = ?', rentalIds[0]) : null;
  return { container, contents: items, client: rental?.customer || '', event: rental?.name || '', date: rental?.start_date || today(), box: '' };
}

// Starting values for the "print label" form
export function labelDefaults(id, rentalId = null) {
  const d = labelData(id, rentalId);
  // NET weight: the contents' weights added up. When the case has a weight of its own that is added on too, and
  // the figure is the GROSS weight instead. Items with no weight set
  // can't be counted, so the form is told how many there are.
  const weighed = d.contents.filter((it) => it.weight_kg != null);
  const net = weighed.reduce((sum, it) => sum + it.weight_kg, 0);
  const caseKg = d.container.weight_kg;
  return {
    client: d.client, event: d.event, date: d.date, box: d.box,
    gross: caseKg != null,
    weight: weighed.length || caseKg != null ? `${Math.round((net + (caseKg ?? 0)) * 100) / 100} kg` : '',
    unweighed: d.contents.length - weighed.length,
    contents: contentsLines(d.contents).join('\n'),
    name: d.container.name, barcode: d.container.barcode,
  };
}
