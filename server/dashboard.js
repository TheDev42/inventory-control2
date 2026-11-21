import { all, get, today } from './db.js';
import { itemSelect, patCase } from './items.js';
import { parseOwner, kindKey } from './catalog.js';
import { overviewSets } from './kits.js';

export function dashboard() {
  const t = today();
  const totals = get(
    `SELECT COUNT(*) AS total,
       SUM(status = 'in_stock') AS in_stock,
       SUM(status = 'on_rental') AS on_rental,
       SUM(status = 'lost') AS lost,
       SUM(status = 'disassembled') AS disassembled,
       SUM(status = 'repair') AS repair,
       SUM(status = 'sold') AS sold,
       SUM(container_id IS NOT NULL) AS in_containers
     FROM items`
  );
  for (const k of Object.keys(totals)) totals[k] = totals[k] || 0;
  totals.containers = get('SELECT COUNT(*) AS n FROM containers WHERE closed_at IS NULL').n; // closed temporary boxes are history, not containers in use

  const byType = all(
    `SELECT category, type, COUNT(*) AS total,
       SUM(status = 'in_stock') AS in_stock, SUM(status = 'on_rental') AS on_rental,
       SUM(status = 'repair') AS repair, SUM(status = 'lost') AS lost, SUM(status = 'disassembled') AS disassembled, SUM(status = 'sold') AS sold
     FROM items GROUP BY category, type ORDER BY category, type`
  );

  const patRows = all(`SELECT ${patCase()} AS s, COUNT(*) AS n FROM items i WHERE i.status != 'sold' GROUP BY s`);
  const pat = { ok: 0, due_soon: 0, overdue: 0, failed: 0, never: 0, na: 0 };
  for (const r of patRows) pat[r.s] = r.n;

  const activeRentals = all(
    `SELECT r.*,
       (SELECT COUNT(*) FROM rental_items ri JOIN items i ON i.id = ri.item_id
          WHERE ri.rental_id = r.id AND ri.outcome IS NULL AND i.status = 'on_rental') AS out_count,
       (SELECT COUNT(*) FROM rental_items ri WHERE ri.rental_id = r.id) AS total_count
     FROM rentals r WHERE r.status = 'active'
     ORDER BY (r.end_date IS NULL), r.end_date, r.id DESC LIMIT 12`
  ).map((r) => ({ ...r, overdue: !!r.end_date && r.end_date < t }));

  // The note typed when it was flagged ("Marked REPAIR: fuse blown" -> "fuse blown"), from its latest marker comment
  const attention = all(
    `${itemSelect(`(SELECT cm.text FROM comments cm WHERE cm.item_id = i.id AND cm.kind = 'marker' ORDER BY cm.id DESC LIMIT 1) AS flag_text`)}
     WHERE i.status IN ('lost','repair','disassembled') ORDER BY i.updated_at DESC LIMIT 10`
  ).map(({ flag_text: text, ...it }) => ({ ...it, flag_note: text ? text.replace(/^Marked [A-Z ]+(?::\s*)?/, '').trim() || null : null }));
  const patAttention = all(
    `${itemSelect()} WHERE ${patCase()} IN ('overdue','failed') ORDER BY i.next_pat_due LIMIT 8`
  );
  const activity = all('SELECT * FROM events ORDER BY id DESC LIMIT 15');

  return { totals, byType, pat, activeRentals, attention, patAttention, activity, today: t };
}

// Stock overview: everything you own, grouped by identical details (same category, type, description, connectors and
// length; capitals and stray spaces don't count as a difference), with how many there are and how many are available
// (in stock). Sold items are no longer yours, so they are left out. Each group is labelled with its most common spelling.
// With `withSets`, items linked together (pairs and children) are taken out of their own lines and listed as one line
// per kind of linked set instead, so a transmitter + receiver counts as one available set, not one of each.
export function overview(ownerFilter, { withSets = false } = {}) {
  const owner = ownerFilter ? parseOwner(ownerFilter) : null;
  const rows = all(
    `SELECT id, category, type, category2, type2, name, male_connector, female_connector, input_connector, outputs, layout_values, length_m, status, owner, cost, replacement_cost, weight_kg
     FROM items WHERE status != 'sold' ${owner ? 'AND owner = ?' : ''} ORDER BY id`,
    ...(owner ? [owner] : [])
  );
  const sets = withSets ? overviewSets(owner) : null;
  const groups = new Map();
  let totalCost = 0;
  let totalReplacement = 0;
  let replacementMissing = 0;
  let costMissing = 0;
  let totalWeight = 0;
  let weightMissing = 0;
  for (const r of rows) {
    totalCost += r.cost || 0;
    totalReplacement += r.replacement_cost || 0;
    totalWeight += r.weight_kg || 0;
    if (r.replacement_cost == null) replacementMissing++;
    if (r.cost == null) costMissing++;
    if (r.weight_kg == null) weightMissing++;
    if (sets?.memberIds.has(r.id)) continue; // counted on its linked set's line instead
    const key = kindKey(r); // same hash hire.js and rentals.js use, so a requirement can reference one of these groups directly
    let g = groups.get(key);
    if (!g) {
      g = { key, category: r.category, type: r.type, outputs: r.outputs, layout_values: r.layout_values, length_m: r.length_m, personal: 0, total: 0, available: 0, on_rental: 0, repair: 0, lost: 0, disassembled: 0, replacement_cost: 0, replacement_missing: 0, weight_kg: 0, weight_missing: 0, spellings: {}, also: new Map() };
      groups.set(key, g);
    }
    if (r.replacement_cost == null) g.replacement_missing++; else g.replacement_cost += r.replacement_cost;
    if (r.weight_kg == null) g.weight_missing++; else g.weight_kg += r.weight_kg;
    // a second category/type on any of its items lists the whole kind under that category as well
    if (r.category2 && r.type2 && !(r.category2 === g.category && r.type2 === g.type)) g.also.set(`${r.category2}/${r.type2}`, { category: r.category2, type: r.type2 });
    g.total++;
    if (r.owner === 'personal') g.personal++;
    if (r.status === 'in_stock') g.available++;
    else if (g[r.status] !== undefined) g[r.status]++;
    for (const f of ['name', 'male_connector', 'female_connector', 'input_connector']) {
      const v = String(r[f] ?? '').trim();
      if (v) { g.spellings[f] ??= new Map(); g.spellings[f].set(v, (g.spellings[f].get(v) || 0) + 1); }
    }
  }
  const commonest = (m) => (m ? [...m.entries()].sort((a, b) => b[1] - a[1])[0][0] : null); // ties: the first one seen
  const list = [...groups.values()].map(({ spellings, also, ...g }) => ({
    ...g,
    also: [...also.values()],
    name: commonest(spellings.name), male_connector: commonest(spellings.male_connector),
    female_connector: commonest(spellings.female_connector), input_connector: commonest(spellings.input_connector),
  }));
  if (sets) list.push(...sets.lines);
  const cmp = (a, b) => String(a ?? '').localeCompare(String(b ?? ''), 'en', { numeric: true, sensitivity: 'base' });
  list.sort((a, b) => cmp(a.category, b.category) || cmp(a.type, b.type) || cmp(a.name, b.name) ||
    cmp(a.male_connector, b.male_connector) || cmp(a.female_connector, b.female_connector) || (a.length_m ?? 0) - (b.length_m ?? 0));
  const totals = { kinds: list.length, total: 0, available: 0, on_rental: 0, repair: 0, lost: 0, disassembled: 0 };
  for (const g of list) for (const k of Object.keys(totals)) if (k !== 'kinds') totals[k] += g[k];
  totals.total_cost = totalCost;
  totals.total_replacement_cost = totalReplacement;
  totals.replacement_missing = replacementMissing;
  totals.cost_missing = costMissing;
  totals.total_weight = totalWeight;
  totals.weight_missing = weightMissing;
  totals.items = rows.length; // every item, however it is listed (a linked set is one line but several items)
  totals.sets = sets ? sets.lines.reduce((n, l) => n + l.total, 0) : 0;
  return { groups: list, totals, sold: get(`SELECT COUNT(*) AS n FROM items WHERE status = 'sold'`).n };
}
