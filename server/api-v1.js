// Read-only summary for the network Dashboard (GET /api/v1/dashboard).
// Every figure is one "metric": { key, label, group, format, value, tone? }. A list metric's value is
// [{ title, sub?, value?, tone? }]. Keys are stable; the Dashboard stores them in its layout, so rename with care.
import { all, get, today, addDays } from './db.js';
import { patCase } from './items.js';

const n = (v) => Number(v) || 0;

export function dashboardMetrics() {
  const t = today();
  const in7 = addDays(t, 7);
  const metrics = [];
  const add = (group, key, label, value, format = 'number', extra = {}) => metrics.push({ key, label, group, format, value, ...extra });

  /* ---------- stock ---------- */
  const s = get(
    `SELECT COUNT(*) AS total,
       SUM(status = 'in_stock') AS in_stock, SUM(status = 'on_rental') AS on_rental, SUM(status = 'repair') AS repair,
       SUM(status = 'lost') AS lost, SUM(status = 'disassembled') AS disassembled,
       SUM(container_id IS NOT NULL) AS in_containers,
       SUM(COALESCE(replacement_cost, 0)) AS value,
       SUM(CASE WHEN status = 'on_rental' THEN COALESCE(replacement_cost, 0) ELSE 0 END) AS value_out,
       SUM(CASE WHEN status = 'on_rental' THEN COALESCE(weight_kg, 0) ELSE 0 END) AS weight_out,
       SUM(CASE WHEN status = 'on_rental' THEN COALESCE(power_w, 0) ELSE 0 END) AS power_out
     FROM items WHERE status != 'sold'`
  );
  const sold = get(`SELECT COUNT(*) AS n FROM items WHERE status = 'sold'`).n;
  add('Stock', 'items_total', 'Items owned', n(s.total));
  add('Stock', 'items_in_stock', 'Items in stock', n(s.in_stock), 'number', { tone: 'good' });
  add('Stock', 'items_on_rental', 'Items out on rental', n(s.on_rental));
  add('Stock', 'items_out_percent', 'Share of stock out on rental', s.total ? (n(s.on_rental) / n(s.total)) * 100 : 0, 'percent');
  add('Stock', 'items_repair', 'Items in repair', n(s.repair), 'number', { tone: n(s.repair) ? 'warning' : undefined });
  add('Stock', 'items_lost', 'Items lost', n(s.lost), 'number', { tone: n(s.lost) ? 'critical' : undefined });
  add('Stock', 'items_disassembled', 'Items disassembled', n(s.disassembled));
  add('Stock', 'items_sold', 'Items sold', n(sold));
  add('Stock', 'items_in_containers', 'Items packed in containers', n(s.in_containers));
  add('Stock', 'containers_in_use', 'Containers in use', get('SELECT COUNT(*) AS n FROM containers WHERE closed_at IS NULL').n);
  add('Stock', 'replacement_value', 'Replacement value of all stock', n(s.value), 'money');
  add('Stock', 'replacement_value_out', 'Replacement value out on rental', n(s.value_out), 'money');
  add('Stock', 'weight_out_kg', 'Weight out on rental (kg)', Math.round(n(s.weight_out) * 10) / 10);
  add('Stock', 'power_out_w', 'Power draw of kit out (W)', Math.round(n(s.power_out)));

  const byCat = all(
    `SELECT category, COUNT(*) AS total, SUM(status = 'in_stock') AS in_stock, SUM(status = 'on_rental') AS on_rental
     FROM items WHERE status != 'sold' GROUP BY category ORDER BY category`
  );
  add('Stock', 'stock_by_category', 'Stock by category (in stock / owned)', byCat.map((c) => ({
    title: c.category, sub: `${n(c.on_rental)} out on rental`, value: `${n(c.in_stock)} / ${n(c.total)}`,
  })), 'list');
  for (const c of byCat) {
    const slug = String(c.category).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    add('Stock by category', `cat_${slug}_in_stock`, `${c.category}: in stock`, n(c.in_stock));
    add('Stock by category', `cat_${slug}_on_rental`, `${c.category}: on rental`, n(c.on_rental));
  }

  const attention = all(
    `SELECT i.barcode, i.status, i.name, i.type, i.category,
       (SELECT cm.text FROM comments cm WHERE cm.item_id = i.id AND cm.kind = 'marker' ORDER BY cm.id DESC LIMIT 1) AS note
     FROM items i WHERE i.status IN ('lost','repair','disassembled') ORDER BY i.updated_at DESC LIMIT 25`
  );
  add('Stock', 'items_attention', 'Items needing attention', attention.map((i) => ({
    title: `${i.barcode} · ${i.name || i.type}`,
    sub: i.note ? i.note.replace(/^Marked [A-Z ]+(?::\s*)?/, '').trim() || i.category : i.category,
    value: i.status.toUpperCase(),
    tone: i.status === 'lost' ? 'critical' : 'warning',
  })), 'list');

  /* ---------- PAT ---------- */
  const pat = { ok: 0, due_soon: 0, overdue: 0, failed: 0, never: 0, na: 0 };
  for (const r of all(`SELECT ${patCase()} AS s, COUNT(*) AS n FROM items i WHERE i.status != 'sold' GROUP BY s`)) pat[r.s] = r.n;
  add('PAT', 'pat_ok', 'PAT in date', pat.ok, 'number', { tone: 'good' });
  add('PAT', 'pat_due_soon', 'PAT due soon', pat.due_soon, 'number', { tone: pat.due_soon ? 'warning' : undefined });
  add('PAT', 'pat_overdue', 'PAT overdue', pat.overdue, 'number', { tone: pat.overdue ? 'critical' : undefined });
  add('PAT', 'pat_failed', 'PAT failed', pat.failed, 'number', { tone: pat.failed ? 'critical' : undefined });
  add('PAT', 'pat_never', 'PAT never tested', pat.never);
  const patTotal = pat.ok + pat.due_soon + pat.overdue + pat.failed + pat.never;
  add('PAT', 'pat_compliance', 'PAT compliance', patTotal ? ((pat.ok + pat.due_soon) / patTotal) * 100 : 100, 'percent');
  add('PAT', 'pat_attention', 'PAT overdue / failed items', all(
    `SELECT i.barcode, i.name, i.type, i.next_pat_due, ${patCase()} AS s FROM items i
     WHERE ${patCase()} IN ('overdue','failed') ORDER BY i.next_pat_due LIMIT 25`
  ).map((i) => ({ title: `${i.barcode} · ${i.name || i.type}`, sub: i.next_pat_due ? `Due ${i.next_pat_due}` : '', value: i.s === 'failed' ? 'FAILED' : 'OVERDUE', tone: 'critical' })), 'list');

  /* ---------- rentals ---------- */
  const rentalRows = all(
    `SELECT r.id, r.job_number, r.name, r.customer, r.start_date, r.end_date, r.ended_at,
       (SELECT COUNT(*) FROM rental_items ri JOIN items i ON i.id = ri.item_id
          WHERE ri.rental_id = r.id AND ri.outcome IS NULL AND i.status = 'on_rental') AS out_count
     FROM rentals r WHERE r.status = 'active'
     ORDER BY (r.end_date IS NULL), r.end_date, r.id DESC`
  );
  const job = (r) => [r.job_number, r.name].filter(Boolean).join(' · ');
  const overdue = rentalRows.filter((r) => r.end_date && r.end_date < t && r.out_count > 0);
  const live = rentalRows.filter((r) => !r.start_date || r.start_date <= t);
  const upcoming = rentalRows.filter((r) => r.start_date && r.start_date > t).sort((a, b) => a.start_date.localeCompare(b.start_date));
  add('Rentals', 'rentals_active', 'Active rentals', rentalRows.length);
  add('Rentals', 'rentals_live', 'Rentals running now', live.length);
  add('Rentals', 'rentals_upcoming', 'Rentals not started yet', upcoming.length);
  add('Rentals', 'rentals_overdue', 'Rentals overdue back', overdue.length, 'number', { tone: overdue.length ? 'critical' : 'good' });
  add('Rentals', 'rentals_starting_today', 'Rentals going out today', rentalRows.filter((r) => r.start_date === t).length);
  add('Rentals', 'rentals_due_back_today', 'Rentals due back today', rentalRows.filter((r) => r.end_date === t).length);
  add('Rentals', 'rentals_starting_7d', 'Rentals going out in the next 7 days', rentalRows.filter((r) => r.start_date && r.start_date >= t && r.start_date <= in7).length);
  add('Rentals', 'rentals_due_back_7d', 'Rentals due back in the next 7 days', rentalRows.filter((r) => r.end_date && r.end_date >= t && r.end_date <= in7).length);
  const monthStart = t.slice(0, 8) + '01';
  add('Rentals', 'rentals_completed_month', 'Rentals completed this month', get(`SELECT COUNT(*) AS n FROM rentals WHERE status = 'completed' AND completed_at >= ?`, monthStart).n);
  add('Rentals', 'rentals_created_month', 'Rentals created this month', get(`SELECT COUNT(*) AS n FROM rentals WHERE created_at >= ?`, monthStart).n);
  add('Rentals', 'latest_job_number', 'Latest job number', get(`SELECT job_number FROM rentals WHERE job_number IS NOT NULL ORDER BY id DESC LIMIT 1`)?.job_number || '—', 'text');

  const rentalLine = (r) => ({
    title: job(r),
    sub: [r.customer, r.start_date && `${r.start_date} → ${r.end_date || 'open'}`].filter(Boolean).join(' · '),
    value: `${r.out_count} out`,
    tone: r.end_date && r.end_date < t && r.out_count > 0 ? 'critical' : r.ended_at ? 'warning' : undefined,
  });
  add('Rentals', 'rentals_active_list', 'Active rentals', rentalRows.slice(0, 40).map(rentalLine), 'list');
  add('Rentals', 'rentals_overdue_list', 'Rentals overdue back', overdue.map(rentalLine), 'list');
  add('Rentals', 'rentals_due_back_list', 'Due back in the next 7 days',
    rentalRows.filter((r) => r.end_date && r.end_date >= t && r.end_date <= in7).map(rentalLine), 'list');
  add('Rentals', 'rentals_upcoming_list', 'Upcoming rentals', upcoming.slice(0, 40).map((r) => ({
    title: job(r), sub: [r.customer, `starts ${r.start_date}`].filter(Boolean).join(' · '), value: r.start_date,
  })), 'list');

  /* ---------- hire site bookings ---------- */
  const b = get(
    `SELECT COUNT(*) AS total, SUM(created_at >= ?) AS today, SUM(created_at >= ?) AS week, SUM(created_at >= ?) AS month FROM hire_requests`,
    t, addDays(t, -6), monthStart
  );
  add('Hire site', 'bookings_today', 'Hire-site bookings today', n(b.today));
  add('Hire site', 'bookings_7d', 'Hire-site bookings, last 7 days', n(b.week));
  add('Hire site', 'bookings_month', 'Hire-site bookings this month', n(b.month));
  add('Hire site', 'bookings_total', 'Hire-site bookings, all time', n(b.total));
  add('Hire site', 'bookings_recent', 'Latest hire-site bookings', all(
    `SELECT reference, client, event, renter_name, start_date, end_date, created_at FROM hire_requests ORDER BY id DESC LIMIT 15`
  ).map((r) => ({ title: `${r.client} · ${r.event}`, sub: `${r.renter_name} · ${r.start_date} → ${r.end_date}`, value: r.reference })), 'list');

  /* ---------- activity ---------- */
  add('Activity', 'scans_today', 'Activity events today', get('SELECT COUNT(*) AS n FROM events WHERE ts >= ?', t).n);
  add('Activity', 'recent_activity', 'Recent activity', all('SELECT ts, action, barcode, detail FROM events ORDER BY id DESC LIMIT 25')
    .map((e) => ({ title: [e.action.replace(/_/g, ' '), e.barcode].filter(Boolean).join(' · '), sub: e.detail || '', value: String(e.ts).slice(11, 16) })), 'list');

  return { app: 'inventory', name: process.env.COMPANY_NAME ? `${process.env.COMPANY_NAME} Hire` : 'Hire', generated_at: new Date().toISOString(), metrics };
}
