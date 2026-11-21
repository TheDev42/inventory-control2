import { all, get, run, tx, nowIso, logEvent, HttpError, nextJobNumber } from './db.js';
import { STATUS_LABEL, kindKey, packedTowards } from './catalog.js';
import { itemSelect, getItem, returnItem, describeItem } from './items.js';
import { closeContainer } from './containers.js';
import { rentalKindNeeds, kindShortfallFor } from './kits.js';

const str = (v) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
};
const isDate = (s) => s === null || /^\d{4}-\d{2}-\d{2}$/.test(s);

export const getRental = (id) => get('SELECT * FROM rentals WHERE id = ?', id);

function cleanRental(d) {
  const name = str(d.name);
  if (!name) throw new HttpError(400, 'Rental name is required');
  const start = str(d.start_date);
  const end = str(d.end_date);
  if (!isDate(start) || !isDate(end)) throw new HttpError(400, 'Invalid date');
  if (start && end && end < start) throw new HttpError(400, 'End date is before start date');
  return { name, customer: str(d.customer), start_date: start, end_date: end, notes: str(d.notes) };
}

export function listRentals({ status, q } = {}) {
  const where = [];
  const args = [];
  if (status) { where.push('r.status = ?'); args.push(status); }
  for (const term of String(q || '').trim().split(/\s+/).filter(Boolean)) {
    const like = `%${term.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    where.push(`(r.name LIKE ? ESCAPE '\\' OR r.customer LIKE ? ESCAPE '\\' OR r.notes LIKE ? ESCAPE '\\')`);
    args.push(like, like, like);
  }
  return all(
    `SELECT r.*,
       (SELECT COUNT(*) FROM rental_items ri WHERE ri.rental_id = r.id) AS total_count,
       (SELECT COUNT(*) FROM rental_items ri JOIN items i ON i.id = ri.item_id
          WHERE ri.rental_id = r.id AND ri.outcome IS NULL AND i.status = 'on_rental') AS out_count,
       (SELECT COUNT(*) FROM rental_items ri WHERE ri.rental_id = r.id AND ri.outcome = 'returned') AS returned_count,
       (SELECT COUNT(*) FROM rental_items ri JOIN items i ON i.id = ri.item_id
          WHERE ri.rental_id = r.id AND (ri.outcome = 'lost' OR (ri.outcome IS NULL AND i.status = 'lost'))) AS lost_count
     FROM rentals r ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY (r.status = 'active') DESC, COALESCE(r.start_date, r.created_at) DESC, r.id DESC`,
    ...args
  );
}

export function rentalItems(rentalId) {
  return all(
    `${itemSelect('ri.id AS row_id, ri.added_at, ri.returned_at, ri.outcome, ri.case_id, cc.name AS case_name, cc.barcode AS case_barcode, cc.kind AS case_kind')}
     JOIN rental_items ri ON ri.item_id = i.id
     LEFT JOIN containers cc ON cc.id = ri.case_id
     WHERE ri.rental_id = ?
     ORDER BY i.category, i.type, i.barcode COLLATE NOCASE, ri.added_at`,
    rentalId
  ).map((it) => ({ ...it, product_key: kindKey(it) }));
}

// The cases on this rental, in the order they were added (that order gives the "1 of 3" box numbers on labels)
export function rentalCases(rentalId) {
  return all(
    `SELECT rc.id, rc.container_id, rc.added_at, rc.returned_at, rc.ended_contents, c.name, c.barcode, c.kind, c.closed_at,
       (SELECT COUNT(*) FROM rental_items ri WHERE ri.rental_id = rc.rental_id AND ri.case_id = rc.container_id AND ri.outcome IS NULL) AS packed_count
     FROM rental_cases rc JOIN containers c ON c.id = rc.container_id
     WHERE rc.rental_id = ? ORDER BY rc.id`,
    rentalId
  ).map(({ ended_contents: snap, ...c }) => {
    let ended = null; // what was in it when the job was marked as ended (null when it hasn't been)
    try { ended = snap ? JSON.parse(snap) : null; } catch { /* unreadable: none */ }
    return { ...c, ended_contents: ended };
  });
}

// Linked kit on a rental. `links`: the links between lines on it, so an accessory can be listed under its parent.
// `missing`: while kit can still go out on it, every item that a line still out needs with it (its pair, its
// accessories) but that is not out on this rental too — each with the lines that need it.
export function rentalLinks(rental, items) {
  if (!items.length) return { links: [], missing: [] };
  const onSheet = new Set(items.map((it) => it.id));
  const out = new Map(items.filter((it) => it.outcome === null && it.status === 'on_rental').map((it) => [it.id, it]));
  const rows = all(
    `SELECT id, parent_id, child_id, kind FROM item_links
     WHERE parent_id IN (SELECT item_id FROM rental_items WHERE rental_id = ?) OR child_id IN (SELECT item_id FROM rental_items WHERE rental_id = ?)`,
    rental.id, rental.id
  );
  const links = rows.filter((l) => onSheet.has(l.parent_id) && onSheet.has(l.child_id));
  const missing = new Map();
  if (rental.status === 'active' && !rental.ended_at) {
    for (const l of rows) {
      const needs = l.kind === 'pair' ? [[l.parent_id, l.child_id], [l.child_id, l.parent_id]] : [[l.parent_id, l.child_id]];
      for (const [have, want] of needs) {
        if (!out.has(have) || out.has(want)) continue;
        let m = missing.get(want);
        if (!m) {
          const it = getItem(want);
          if (!it || it.status === 'sold') continue; // sold kit can't go out, so there is nothing to ask for
          m = {
            id: it.id, barcode: it.barcode, category: it.category, type: it.type, category2: it.category2, type2: it.type2,
            name: it.name, status: it.status, rental_id: it.rental_id, rental_name: it.rental_name, kind: l.kind, for: [],
          };
          missing.set(want, m);
        }
        const by = out.get(have);
        if (!m.for.some((f) => f.id === by.id)) m.for.push({ id: by.id, barcode: by.barcode, name: by.name, category: by.category, type: by.type });
      }
    }
  }
  return { links, missing: [...missing.values()] };
}

export function rentalDetail(id) {
  const rental = getRental(id);
  if (!rental) throw new HttpError(404, 'Rental not found');
  const items = rentalItems(id);
  const direct = rentalLinks(rental, items);
  const kinds = rentalKindNeeds(rental, items); // child categories: any item of a kind
  return {
    rental, items, cases: rentalCases(id), requirements: requirements(id),
    links: [...direct.links, ...kinds.links], missing: [...direct.missing, ...kinds.missing],
  };
}

// For a scan message: the linked kit this item needs with it that is not out on the rental yet — particular
// barcodes ("00012") and child categories it still needs more of ("1 × IEC lead")
export function missingFor(item, rentalId) {
  return [...all(
    `SELECT i.barcode FROM item_links l
     JOIN items i ON i.id = CASE WHEN l.parent_id = ? THEN l.child_id ELSE l.parent_id END
     WHERE (l.parent_id = ? OR (l.kind = 'pair' AND l.child_id = ?)) AND i.status != 'sold'
       AND NOT (i.status = 'on_rental' AND i.rental_id = ?)
     ORDER BY i.barcode COLLATE NOCASE`,
    item.id, item.id, item.id, rentalId
  ).map((r) => r.barcode), ...kindShortfallFor(item, rentalId)];
}

export function createRental(data) {
  const c = cleanRental(data);
  return tx(() => {
    const res = run(
      `INSERT INTO rentals (name, customer, start_date, end_date, notes, status, created_at, job_number) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
      c.name, c.customer, c.start_date, c.end_date, c.notes, nowIso(), nextJobNumber()
    );
    const rental = getRental(Number(res.lastInsertRowid));
    logEvent({ action: 'rental_created', rental, detail: `Rental ${rental.job_number} "${rental.name}" created` });
    return rental;
  });
}

export function updateRental(id, data) {
  const existing = getRental(id);
  if (!existing) throw new HttpError(404, 'Rental not found');
  const c = cleanRental({ ...existing, ...data });
  run('UPDATE rentals SET name=?, customer=?, start_date=?, end_date=?, notes=? WHERE id=?',
    c.name, c.customer, c.start_date, c.end_date, c.notes, id);
  return getRental(id);
}

// Completing a rental closes it off: every item that has not been returned is marked LOST (it stays flagged LOST in
// inventory, with a note, until it is found and restored). `markLost` must be passed when items are still out, as the confirmation.
export function completeRental(id, markLost) {
  const rental = getRental(id);
  if (!rental) throw new HttpError(404, 'Rental not found');
  if (rental.status !== 'active') throw new HttpError(409, 'Rental is already completed');
  const stillOut = all(`${itemSelect()} WHERE i.rental_id = ? AND i.status = 'on_rental'`, id);
  if (stillOut.length && !markLost) {
    throw new HttpError(409, `${stillOut.length} item(s) have not been returned — completing this rental would mark them LOST`);
  }
  tx(() => {
    for (const item of stillOut) {
      run(`UPDATE items SET status = 'lost', container_id = NULL, updated_at = ? WHERE id = ?`, nowIso(), item.id);
      run(`INSERT INTO comments (item_id, kind, text, created_at) VALUES (?, 'marker', ?, ?)`,
        item.id, `Marked LOST: not returned when "${rental.name}" was completed`, nowIso());
      logEvent({ action: 'lost', item, rental, detail: `Not returned when "${rental.name}" was completed: marked lost` });
    }
    // Anything lost on this job is closed off as lost; the item itself stays flagged LOST in inventory.
    run(`UPDATE rental_items SET outcome = 'lost' WHERE rental_id = ? AND outcome IS NULL`, id);
    run(`UPDATE items SET rental_id = NULL WHERE rental_id = ? AND status = 'lost'`, id);
    run(`UPDATE rental_cases SET returned_at = ? WHERE rental_id = ? AND returned_at IS NULL`, nowIso(), id);
    run(`UPDATE rentals SET status = 'completed', completed_at = ? WHERE id = ?`, nowIso(), id);
    logEvent({ action: 'rental_completed', rental, detail: `Rental "${rental.name}" completed${stillOut.length ? `, ${stillOut.length} item(s) not returned were marked lost` : ''}` });
  });
  return { ...getRental(id), marked_lost: stillOut.length };
}

// Marks the job as ended: it stays active (nothing is marked lost, and Complete works as before), but from now on
// kit can only come back. Its temporary boxes are closed there and then; what was packed in them stays out on the
// rental and still has to be scanned back item by item.
export function endRental(id) {
  const rental = getRental(id);
  if (!rental) throw new HttpError(404, 'Rental not found');
  if (rental.status !== 'active') throw new HttpError(409, `"${rental.name}" is already completed`);
  if (rental.ended_at) throw new HttpError(409, `"${rental.name}" is already marked as ended`);
  let closed = 0;
  let emptied = 0;
  tx(() => {
    // What was in each case at this moment is written down on the rental (so its page still shows it), then every
    // case is emptied: the kit in them stays out on the job and comes back item by item.
    for (const c of all('SELECT id, container_id FROM rental_cases WHERE rental_id = ?', id)) {
      const contents = all(
        `${itemSelect()} WHERE i.container_id = ?
           OR i.id IN (SELECT item_id FROM rental_items WHERE rental_id = ? AND case_id = ? AND outcome IS NULL)
         ORDER BY i.category, i.type, i.barcode COLLATE NOCASE`, c.container_id, id, c.container_id);
      run('UPDATE rental_cases SET ended_contents = ? WHERE id = ?',
        JSON.stringify(contents.map((it) => ({ id: it.id, barcode: it.barcode, description: describeItem(it) }))), c.id);
    }
    const boxes = all(
      `SELECT c.id FROM rental_cases rc JOIN containers c ON c.id = rc.container_id
       WHERE rc.rental_id = ? AND c.kind = 'temporary' AND c.closed_at IS NULL ORDER BY rc.id`, id);
    for (const box of boxes) closeContainer(box.id, { endedRental: rental });
    closed = boxes.length;
    emptied = run(`UPDATE items SET container_id = NULL, updated_at = ? WHERE container_id IN (SELECT container_id FROM rental_cases WHERE rental_id = ?)`,
      nowIso(), id).changes;
    run('UPDATE rentals SET ended_at = ? WHERE id = ?', nowIso(), id);
    logEvent({ action: 'rental_ended', rental, detail: `Rental "${rental.name}" marked as ended${closed ? `, ${closed} temporary box(es) closed` : ''}${emptied ? `, ${emptied} item(s) taken out of its cases` : ''}` });
  });
  return { ...getRental(id), closed_boxes: closed, emptied };
}

// Undoes "ended" so kit can go out on the job again. Boxes that were closed stay closed.
export function resumeRental(id) {
  const rental = getRental(id);
  if (!rental) throw new HttpError(404, 'Rental not found');
  if (!rental.ended_at) throw new HttpError(409, `"${rental.name}" is not marked as ended`);
  run('UPDATE rentals SET ended_at = NULL WHERE id = ?', id);
  logEvent({ action: 'rental_resumed', rental, detail: `Rental "${rental.name}" no longer marked as ended` });
  return getRental(id);
}

export function reopenRental(id) {
  const rental = getRental(id);
  if (!rental) throw new HttpError(404, 'Rental not found');
  run(`UPDATE rentals SET status = 'active', completed_at = NULL, ended_at = NULL WHERE id = ?`, id);
  logEvent({ action: 'rental_reopened', rental, detail: `Rental "${rental.name}" reopened` });
  return getRental(id);
}

export function deleteRental(id) {
  const rental = getRental(id);
  if (!rental) throw new HttpError(404, 'Rental not found');
  const open = get(`SELECT COUNT(*) AS n FROM rental_items WHERE rental_id = ? AND outcome IS NULL`, id).n;
  if (open) throw new HttpError(409, `${open} item(s) are still out on this rental — return them first`);
  tx(() => {
    run('DELETE FROM rental_items WHERE rental_id = ?', id);
    run('DELETE FROM rental_cases WHERE rental_id = ?', id);
    run('DELETE FROM rentals WHERE id = ?', id);
    logEvent({ action: 'rental_deleted', detail: `Rental "${rental.name}" deleted` });
  });
}

/* ---------- check out (add to rental): shared by the scanner and the manual picker ---------- */

const PAT_WARN = { never: 'never PAT tested', overdue: 'PAT overdue' };

export function checkout(item, rental, viaContainer) {
  if (item.status === 'sold') return { state: 'blocked', text: 'SOLD — it cannot go out on a rental' };
  if (item.status === 'on_rental') {
    if (item.rental_id === rental.id) return { state: 'duplicate', text: 'already on this rental' };
    return { state: 'blocked', text: `already out on "${item.rental_name}" — return it first` };
  }
  if (item.status === 'lost' || item.status === 'disassembled') {
    return { state: 'blocked', text: `marked ${STATUS_LABEL[item.status].toUpperCase()} — scan it in Return mode to restore it first` };
  }
  if (item.status === 'repair') return { state: 'blocked', text: 'marked REPAIR — cannot go out' };
  if (item.pat_status === 'failed') return { state: 'blocked', text: 'PAT FAILED — cannot go out' };

  let readded = false;
  tx(() => {
    // Returned from this same job and now going back out on it: the return was a mistake, so its record is
    // wiped and the original line is simply out again (keeping when it first went out, and its case).
    const back = get(`SELECT id FROM rental_items WHERE rental_id = ? AND item_id = ? AND outcome = 'returned' ORDER BY id DESC LIMIT 1`, rental.id, item.id);
    if (back) {
      run('UPDATE rental_items SET outcome = NULL, returned_at = NULL WHERE id = ?', back.id);
      run(`DELETE FROM rental_items WHERE rental_id = ? AND item_id = ? AND outcome = 'returned' AND id != ?`, rental.id, item.id, back.id);
      readded = true;
    } else run('INSERT INTO rental_items (rental_id, item_id, added_at) VALUES (?, ?, ?)', rental.id, item.id, nowIso());
    // Scanned individually = physically pulled out of its container; via a container it stays packed in it.
    run(`UPDATE items SET status = 'on_rental', rental_id = ?, container_id = ${viaContainer ? 'container_id' : 'NULL'}, updated_at = ? WHERE id = ?`,
      rental.id, nowIso(), item.id);
    logEvent({
      action: 'out', item, rental,
      detail: readded ? `Back out on "${rental.name}": its return was taken off the job`
        : `Out on "${rental.name}"${viaContainer ? ` (in ${item.container_name})` : ''}`,
    });
  });
  return { state: 'added', warning: PAT_WARN[item.pat_status] };
}

/* ---------- cases: which cases are on a rental, and which case each line is packed in ---------- */

const getContainerRow = (id) => get('SELECT * FROM containers WHERE id = ?', id);

// Sets which case each of these lines is packed in (null = none). Only lines still out on this rental can be packed.
function setLineCase(rentalId, itemIds, caseId) {
  let assigned = 0;
  const skipped = [];
  for (const raw of new Set(itemIds.map(Number))) {
    const row = Number.isInteger(raw)
      ? get('SELECT id FROM rental_items WHERE rental_id = ? AND item_id = ? AND outcome IS NULL', rentalId, raw) : null;
    if (!row) { skipped.push({ id: raw, reason: 'not out on this rental' }); continue; }
    run('UPDATE rental_items SET case_id = ? WHERE id = ?', caseId, row.id);
    assigned++;
  }
  return { assigned, skipped };
}

// Everything stored in the case goes out on the rental with it, packed into it. Items that cannot go out
// (repair, PAT failed, already on another job…) stay in the case and are reported back in `problems`.
function sendCaseContents(rental, containerId) {
  const contents = all(`${itemSelect()} WHERE i.container_id = ? ORDER BY i.barcode`, containerId);
  let added = 0;
  let warned = 0;
  const problems = [];
  const packedIds = [];
  for (const it of contents) {
    const r = checkout(it, rental, true);
    if (r.state === 'added') { added++; packedIds.push(it.id); if (r.warning) warned++; }
    else if (r.state === 'duplicate') packedIds.push(it.id);
    else problems.push(`${it.barcode} ${r.text}`);
  }
  if (packedIds.length) setLineCase(rental.id, packedIds, containerId);
  return { total: contents.length, added, warned, problems };
}

// Puts a case on the rental (or back on it, if it had been marked returned), and sends whatever is stored
// in it out on the rental too. Returns what happened to its contents.
export function attachCase(rentalId, containerId) {
  const box = getContainerRow(containerId);
  if (box?.closed_at) throw new HttpError(409, `${box.name} is closed — it cannot be used on a rental again`);
  return tx(() => {
    const row = get('SELECT * FROM rental_cases WHERE rental_id = ? AND container_id = ?', rentalId, containerId);
    if (!row) run('INSERT INTO rental_cases (rental_id, container_id, added_at) VALUES (?, ?, ?)', rentalId, containerId, nowIso());
    else if (row.returned_at) run('UPDATE rental_cases SET returned_at = NULL WHERE id = ?', row.id);
    return sendCaseContents(getRental(rentalId), containerId);
  });
}

// Packs lines into a case (caseId null = take them out of any case). Only lines still out on this rental can be packed.
export function packItems(rentalId, itemIds, caseId) {
  return tx(() => {
    const res = setLineCase(rentalId, itemIds, caseId);
    if (caseId && res.assigned) attachCase(rentalId, caseId);
    return res;
  });
}

// The active rental a case is on right now (added to it and not yet scanned back), if any. A rental that has
// ended does not count: nothing more goes out on it, so its cases are simply being filled back up.
export const caseRental = (containerId) => get(
  `SELECT r.* FROM rental_cases rc JOIN rentals r ON r.id = rc.rental_id
   WHERE rc.container_id = ? AND rc.returned_at IS NULL AND r.status = 'active' AND r.ended_at IS NULL ORDER BY rc.id DESC LIMIT 1`, containerId);

function caseIdOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const id = Number(v);
  const box = Number.isInteger(id) ? getContainerRow(id) : null;
  if (!box) throw new HttpError(404, 'Case not found');
  if (box.closed_at) throw new HttpError(409, `${box.name} is closed — it cannot be used on a rental again`);
  return id;
}

function activeRental(rentalId) {
  const rental = getRental(rentalId);
  if (!rental) throw new HttpError(404, 'Rental not found');
  if (rental.status !== 'active') throw new HttpError(409, `"${rental.name}" is completed — reopen it to change its cases`);
  return rental;
}

// As activeRental(), for anything that sends more kit out: not allowed once the rental has been marked as ended
function openRental(rentalId) {
  const rental = activeRental(rentalId);
  if (rental.ended_at) throw new HttpError(409, `"${rental.name}" has ended — items can only be returned from it now`);
  return rental;
}

export function assignCase(rentalId, itemIds, caseId) {
  const rental = caseId === null || caseId === undefined || caseId === '' ? activeRental(rentalId) : openRental(rentalId);
  if (!Array.isArray(itemIds) || !itemIds.length) throw new HttpError(400, 'No items selected');
  if (itemIds.length > 1000) throw new HttpError(400, 'Too many items selected at once (max 1000)');
  const cid = caseIdOrNull(caseId);
  const res = packItems(rentalId, itemIds, cid);
  if (res.assigned) {
    const box = cid ? getContainerRow(cid) : null;
    logEvent({ action: 'packed', rental, container: box, detail: box
      ? `${res.assigned} item(s) packed into ${box.name} for "${rental.name}"`
      : `${res.assigned} item(s) taken out of their case on "${rental.name}"` });
  }
  return res;
}

export function addCaseToRental(rentalId, caseId) {
  const rental = openRental(rentalId);
  const cid = caseIdOrNull(caseId);
  if (!cid) throw new HttpError(400, 'No case chosen');
  const sent = attachCase(rentalId, cid);
  const box = getContainerRow(cid);
  logEvent({ action: 'case_added', rental, container: box,
    detail: `${box.name} added to "${rental.name}"${sent.added ? ` with ${sent.added} item(s) stored in it` : ''}` });
  return { cases: rentalCases(rentalId), ...sent };
}

// Takes the case off the rental; its lines stay on the rental, just no longer packed in it
export function removeCaseFromRental(rentalId, caseId) {
  const rental = activeRental(rentalId);
  const box = getContainerRow(caseId);
  if (!box) throw new HttpError(404, 'Case not found');
  tx(() => {
    run('UPDATE rental_items SET case_id = NULL WHERE rental_id = ? AND case_id = ?', rentalId, caseId);
    run('DELETE FROM rental_cases WHERE rental_id = ? AND container_id = ?', rentalId, caseId);
    logEvent({ action: 'case_removed', rental, container: box, detail: `${box.name} taken off "${rental.name}"` });
  });
  return rentalCases(rentalId);
}

// Manual picker: add several chosen items at once (optionally straight into a case). Items that cannot go out are skipped with a reason.
export function addItemsToRental(rentalId, itemIds, caseId = null) {
  const rental = getRental(rentalId);
  if (!rental) throw new HttpError(404, 'Rental not found');
  if (rental.status !== 'active') throw new HttpError(409, `"${rental.name}" is completed — reopen it to add items`);
  if (rental.ended_at) throw new HttpError(409, `"${rental.name}" has ended — items can only be returned from it now`);
  if (!Array.isArray(itemIds) || !itemIds.length) throw new HttpError(400, 'No items selected');
  if (itemIds.length > 1000) throw new HttpError(400, 'Too many items selected at once (max 1000)');
  const cid = caseIdOrNull(caseId);

  const addedIds = [];
  let added = 0;
  let warned = 0;
  const skipped = [];
  for (const raw of new Set(itemIds.map(Number))) {
    const item = Number.isInteger(raw) ? getItem(raw) : null;
    if (!item) { skipped.push({ id: raw, barcode: String(raw), reason: 'item not found' }); continue; }
    const r = checkout(item, rental, false);
    if (r.state === 'added') { added++; addedIds.push(item.id); if (r.warning) warned++; }
    else skipped.push({ id: item.id, barcode: item.barcode, reason: r.text });
  }
  if (cid && addedIds.length) packItems(rentalId, addedIds, cid);
  return { added, warned, skipped, packed: cid ? addedIds.length : 0 };
}

/* ---------- kit requirements: "N of this kind of item" instead of N specific barcodes ----------
   Fulfilment is never stored — it's read off the rental's current items every time, by matching each
   one's kindKey() against the requirement's kind_key. So scanning (or picking) any matching barcode
   onto the rental "fills" a requirement automatically; nothing here has to know about scanning at all. */

// How many of the rental's current (still out) items match each kind
function packedCountsByKind(rentalId) {
  const counts = new Map();
  for (const it of rentalItems(rentalId)) {
    if (it.outcome !== null) continue; // returned/lost lines no longer count towards packing
    const k = kindKey(it);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  return counts;
}

export function requirements(rentalId) {
  const rows = all('SELECT * FROM rental_requirements WHERE rental_id = ? ORDER BY id', rentalId);
  if (!rows.length) return rows;
  const packed = packedCountsByKind(rentalId);
  // a combined hire-site item is filled by any of its kinds, a linked set by complete sets of its parts
  return rows.map((r) => ({ ...r, fulfilled: Math.min(r.qty, packedTowards(r, packed)) }));
}

function cleanQty(qty) {
  const n = Math.floor(Number(qty));
  if (!Number.isInteger(n) || n < 1 || n > 999) throw new HttpError(400, 'Quantity must be between 1 and 999');
  return n;
}

// `snapshot` carries the kind's display fields (category/type/connectors/length) alongside kindKey,
// since the hash can't be turned back into them — needed so a hire sheet can be printed for this
// requirement before anything has actually been packed onto the rental.
export function addRequirement(rentalId, { kindKey: kind, label, details, qty, snapshot = {} }) {
  const rental = openRental(rentalId);
  const k = str(kind);
  const l = str(label);
  if (!k || !l) throw new HttpError(400, 'Choose a kind of item');
  const n = cleanQty(qty);
  run(
    `INSERT INTO rental_requirements (rental_id, kind_key, label, details, qty, category, type, name,
       male_connector, female_connector, input_connector, outputs, length_m, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    rentalId, k, l, str(details), n,
    str(snapshot.category), str(snapshot.type), str(snapshot.name),
    str(snapshot.male_connector), str(snapshot.female_connector), str(snapshot.input_connector),
    str(snapshot.outputs), snapshot.length_m ?? null, nowIso()
  );
  logEvent({ action: 'requirement_added', rental, detail: `${n} × ${l} added to "${rental.name}" as a kit requirement` });
  return requirements(rentalId);
}

export function updateRequirementQty(rentalId, reqId, qty) {
  const rental = activeRental(rentalId);
  const row = get('SELECT * FROM rental_requirements WHERE id = ? AND rental_id = ?', reqId, rentalId);
  if (!row) throw new HttpError(404, 'Requirement not found');
  run('UPDATE rental_requirements SET qty = ? WHERE id = ?', cleanQty(qty), reqId);
  logEvent({ action: 'requirement_updated', rental, detail: `"${row.label}" on "${rental.name}" changed to ${qty}` });
  return requirements(rentalId);
}

export function removeRequirement(rentalId, reqId) {
  const rental = getRental(rentalId); // allowed even when completed, same as tidying up any other line
  if (!rental) throw new HttpError(404, 'Rental not found');
  const row = get('SELECT * FROM rental_requirements WHERE id = ? AND rental_id = ?', reqId, rentalId);
  if (!row) throw new HttpError(404, 'Requirement not found');
  run('DELETE FROM rental_requirements WHERE id = ?', reqId);
  logEvent({ action: 'requirement_removed', rental, detail: `"${row.label}" removed from "${rental.name}"` });
  return requirements(rentalId);
}

// Undo a mistaken scan-out: takes the item off the rental as if it was never added
export function removeFromRental(rentalId, itemId) {
  const item = getItem(itemId);
  if (!item) throw new HttpError(404, 'Item not found');
  const row = get(`SELECT * FROM rental_items WHERE rental_id = ? AND item_id = ? AND outcome IS NULL`, rentalId, itemId);
  if (!row) throw new HttpError(404, 'Item is not currently on this rental');
  tx(() => {
    run('DELETE FROM rental_items WHERE id = ?', row.id);
    run(`UPDATE items SET rental_id = NULL, status = CASE WHEN status = 'on_rental' THEN 'in_stock' ELSE status END, updated_at = ? WHERE id = ?`,
      nowIso(), itemId);
    logEvent({ action: 'removed', item, rental: { id: rentalId }, detail: `Removed from "${item.rental_name}" (undo)` });
  });
  return getItem(itemId);
}
