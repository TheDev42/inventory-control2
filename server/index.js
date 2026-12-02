import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { all, db, DATA_DIR, HttpError, today } from './db.js';
import { CONNECTOR_SUGGESTIONS, STATUSES, STATUS_LABEL, PAT_STATUSES, BARCODE_DIGITS, OWNERS, OWNER_LABEL, formatOutputs, formatLayout, kindKey } from './catalog.js';
import * as items from './items.js';
import * as rentals from './rentals.js';
import * as containers from './containers.js';
import { handleScan } from './scan.js';
import { dashboard, overview } from './dashboard.js';
import { writeRentalPdf, pdfName, safeFilename } from './pdf.js';
import { writeLabelPdf, writeLabelsPdf, code128B } from './label.js';
import * as hire from './hire.js';
import * as categories from './categories.js';
import * as products from './products.js';
import * as kits from './kits.js';
import { createHireApp } from './hire-server.js';
import { dashboardMetrics } from './api-v1.js';

const app = express();
const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const COMPANY = process.env.COMPANY_NAME || 'FaderUp';
const id = (req) => {
  const n = parseInt(req.params.id, 10);
  if (!Number.isInteger(n)) throw new HttpError(400, 'Invalid id');
  return n;
};

app.disable('x-powered-by');
app.get('/healthz', (_req, res) => res.json({ ok: true }));

const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => crypto.timingSafeEqual(digest(a), digest(b));

/* Read-only summary for the network Dashboard. With API_KEY set, it needs that key (X-API-Key header or ?key=)
   and skips the basic-auth login below; without API_KEY it is treated like any other page. */
const API_KEY = process.env.API_KEY || '';
app.get('/api/v1/dashboard', (req, res, next) => {
  if (!API_KEY) return next();
  if (!same(req.get('x-api-key') || req.query.key || '', API_KEY)) return res.status(401).json({ error: 'Wrong or missing API key' });
  res.set('Cache-Control', 'no-store').json(dashboardMetrics());
});

/* Optional basic-auth: set AUTH_USER and AUTH_PASS */
if (process.env.AUTH_USER && process.env.AUTH_PASS) {
  app.use((req, res, next) => {
    const [scheme, b64] = (req.headers.authorization || '').split(' ');
    if (scheme === 'Basic' && b64) {
      const decoded = Buffer.from(b64, 'base64').toString();
      const i = decoded.indexOf(':');
      if (i >= 0 && same(decoded.slice(0, i), process.env.AUTH_USER) && same(decoded.slice(i + 1), process.env.AUTH_PASS)) return next();
    }
    res.set('WWW-Authenticate', 'Basic realm="Inventory"').status(401).send('Authentication required');
  });
}

app.use(express.json({ limit: '5mb' }));

/* ---------- meta ---------- */
app.get('/api/meta', (_req, res) => {
  const seen = new Set(CONNECTOR_SUGGESTIONS.map((c) => c.toLowerCase()));
  const connectors = [...CONNECTOR_SUGGESTIONS];
  for (const r of all(`SELECT male_connector AS c FROM items WHERE male_connector IS NOT NULL
                       UNION SELECT female_connector FROM items WHERE female_connector IS NOT NULL
                       UNION SELECT input_connector FROM items WHERE input_connector IS NOT NULL
                       UNION SELECT json_extract(o.value, '$.connector') FROM items, json_each(items.outputs) o
                         WHERE items.outputs IS NOT NULL AND json_valid(items.outputs)
                       ORDER BY 1`)) {
    if (!seen.has(r.c.toLowerCase())) { seen.add(r.c.toLowerCase()); connectors.push(r.c); }
  }
  res.json({
    catalog: categories.getCatalog(),
    typeFields: categories.typeFieldsMap(),
    layouts: categories.layoutsMap(),
    statuses: STATUSES,
    statusLabels: STATUS_LABEL,
    owners: OWNERS,
    ownerLabels: OWNER_LABEL,
    patStatuses: PAT_STATUSES,
    connectors,
    barcodeDigits: BARCODE_DIGITS,
    company: COMPANY,
    today: today(),
  });
});

app.get('/api/dashboard', (_req, res) => res.json(dashboard()));
app.get('/api/v1/dashboard', (_req, res) => res.set('Cache-Control', 'no-store').json(dashboardMetrics()));
// ?sets=1: linked kit (pairs and children) is listed as one line per set instead of one per item
app.get('/api/overview', (req, res) => res.json(overview(req.query.owner, { withSets: req.query.sets === '1' })));

/* ---------- categories and their sub-categories (item types) ---------- */
app.get('/api/categories', (_req, res) => res.json(categories.listCategories()));
app.post('/api/categories', (req, res) => res.status(201).json(categories.addCategory(req.body || {})));
app.delete('/api/categories/:category', (req, res) => res.json(categories.deleteCategory(req.params.category)));
app.post('/api/categories/:category/types', (req, res) => res.status(201).json(categories.addType(req.params.category, req.body || {})));
app.delete('/api/categories/:category/types/:type', (req, res) => res.json(categories.deleteType(req.params.category, req.params.type)));
app.put('/api/categories/:category/types/:type', (req, res) => res.json(categories.setTypeFields(req.params.category, req.params.type, req.body?.fields)));

// Custom connector layouts (a sub-category can use one instead of male/female or input/outputs)
app.get('/api/layouts', (_req, res) => res.json(categories.listLayouts()));
app.get('/api/layouts/:id', (req, res) => {
  const l = categories.getLayout(id(req));
  if (!l) throw new HttpError(404, 'Layout not found');
  res.json(l);
});
app.post('/api/layouts', (req, res) => res.status(201).json(categories.createLayout(req.body || {})));
app.put('/api/layouts/:id', (req, res) => res.json(categories.updateLayout(id(req), req.body || {})));
app.delete('/api/layouts/:id', (req, res) => res.json(categories.deleteLayout(id(req))));

/* ---------- scanning ---------- */
app.post('/api/scan', (req, res) => res.json(handleScan(req.body)));

/* ---------- items ---------- */
app.get('/api/items', (req, res) => res.json(items.listItems(req.query)));
// The highest number barcode in use (items and containers) and the next one after it
app.get('/api/items/highest-barcode', (_req, res) => res.json(items.highestBarcode()));

app.get('/api/items/export.csv', (req, res) => {
  const { items: rows } = items.listItems({ ...req.query, limit: 1000, offset: 0 });
  const total = items.listItems({ ...req.query, limit: 1 }).total;
  let list = rows;
  for (let off = 1000; off < total; off += 1000) list = list.concat(items.listItems({ ...req.query, limit: 1000, offset: off }).items);
  const cols = ['barcode', 'category', 'type', 'category2', 'type2', 'name', 'male_connector', 'female_connector', 'input_connector', 'outputs', 'connectors', 'length_m', 'weight_kg', 'power_w', 'replacement_cost', 'status', 'owner',
    'rental_name', 'container_name', 'location', 'not_for_hire', 'pat_required', 'pat_status', 'last_pat_date', 'next_pat_due'];
  const value = (r, c) => (c === 'outputs' ? formatOutputs(r.outputs, '; ') : c === 'connectors' ? formatLayout(r.layout_values, '; ')
    : c === 'not_for_hire' ? (r.unrentable ? 'yes' : '') : r[c]);
  // Guard against spreadsheet formula injection in text cells
  const cell = (v) => {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s) && Number.isNaN(Number(s))) s = "'" + s;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = [cols.join(','), ...list.map((r) => cols.map((c) => cell(value(r, c))).join(','))].join('\r\n');
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="inventory-${today()}.csv"` });
  res.send('﻿' + csv);
});

app.post('/api/items/bulk', (req, res) => res.json(items.bulkCreate(req.body?.items)));
// Set the owner (company / me) of many items at once
app.post('/api/items/owner', (req, res) => res.json(items.setOwner(req.body?.itemIds, req.body?.owner)));
// Set the cost of many items at once
app.post('/api/items/cost', (req, res) => res.json(items.setCost(req.body?.itemIds, req.body?.cost)));
// Set the replacement cost of many items at once
app.post('/api/items/replacement-cost', (req, res) => res.json(items.setReplacementCost(req.body?.itemIds, req.body?.cost)));
// Set the weight (kg) of many items at once
app.post('/api/items/weight', (req, res) => res.json(items.setWeight(req.body?.itemIds, req.body?.weight)));
// Set the power consumption (W) of many items at once
app.post('/api/items/power', (req, res) => res.json(items.setPower(req.body?.itemIds, req.body?.power)));
// Take barcodes off the public hire site (unrentable: true) or put them back on it
app.post('/api/items/unrentable', (req, res) => res.json(items.setUnrentable(req.body?.itemIds, !!req.body?.unrentable)));
app.post('/api/items', (req, res) => res.status(201).json(items.createItem(req.body || {})));
// null (not a 404) when the barcode is unknown, so the UI can check without a console error
app.get('/api/items/lookup/:barcode', (req, res) => {
  const item = items.getItemByBarcode(req.params.barcode);
  res.json(item ? { ...item, product_key: kindKey(item) } : null);
});
app.get('/api/items/:id', (req, res) => {
  const detail = items.itemDetail(id(req));
  // its child categories (any item of a kind), and the whole linked set it is part of, if any
  res.json({ ...detail, kind_links: kits.kindLinksOf(detail.item.id), set: kits.setOf(detail.item.id) });
});
app.put('/api/items/:id', (req, res) => res.json(items.updateItem(id(req), req.body || {})));
app.delete('/api/items/:id', (req, res) => { items.deleteItem(id(req)); res.json({ ok: true }); });
app.post('/api/items/:id/marker', (req, res) => res.json(items.setMarker(id(req), req.body?.status, req.body?.note)));
app.post('/api/items/:id/comments', (req, res) => res.status(201).json(items.addComment(id(req), req.body?.text)));
app.post('/api/items/:id/pat', (req, res) => res.status(201).json(items.recordPat(id(req), req.body || {})));
app.delete('/api/items/:id/pat/:testId', (req, res) => res.json(items.deletePatTest(id(req), parseInt(req.params.testId, 10))));
app.post('/api/items/:id/unstore', (req, res) => res.json(containers.unstoreItem(id(req))));
// Linked kit: pairs (both needed) and children (accessories that go out with the item)
app.post('/api/items/:id/links', (req, res) => res.status(201).json(items.addLink(id(req), req.body || {})));
app.delete('/api/items/:id/links/:linkId', (req, res) => res.json(items.removeLink(id(req), parseInt(req.params.linkId, 10))));
// Child categories: any `qty` items of a kind (body: { kindKey } or { barcode } of any item of that kind, and qty)
app.post('/api/items/:id/kind-links', (req, res) => res.status(201).json(kits.addKindLink(id(req), req.body || {})));
app.put('/api/items/:id/kind-links/:linkId', (req, res) => res.json(kits.updateKindLink(id(req), parseInt(req.params.linkId, 10), req.body?.qty)));
app.delete('/api/items/:id/kind-links/:linkId', (req, res) => res.json(kits.removeKindLink(id(req), parseInt(req.params.linkId, 10))));
app.post('/api/items/:id/return', (req, res) => {
  const item = items.getItem(id(req));
  if (!item) throw new HttpError(404, 'Item not found');
  if (item.status === 'sold') throw new HttpError(409, 'Item is SOLD — undo the sale from its item page first');
  res.json(items.returnItem(item));
});
app.delete('/api/comments/:id', (req, res) => { items.deleteComment(id(req)); res.json({ ok: true }); });

/* ---------- products (groups of identical items) ---------- */
app.get('/api/products', (_req, res) => res.json(products.listProducts()));
app.get('/api/products/:key', (req, res) => res.json(products.productDetail(req.params.key)));
// Edit every item of a product at once. 409 with `conflicts` / `merge` when the user has to choose first.
app.put('/api/products/:key', (req, res) => res.json(products.updateProduct(req.params.key, req.body || {})));

/* ---------- rentals ---------- */
app.get('/api/rentals', (req, res) => res.json(rentals.listRentals(req.query)));
app.post('/api/rentals', (req, res) => res.status(201).json(rentals.createRental(req.body || {})));
app.get('/api/rentals/:id', (req, res) => res.json(rentals.rentalDetail(id(req))));
app.put('/api/rentals/:id', (req, res) => res.json(rentals.updateRental(id(req), req.body || {})));
app.delete('/api/rentals/:id', (req, res) => { rentals.deleteRental(id(req)); res.json({ ok: true }); });
app.post('/api/rentals/:id/complete', (req, res) => res.json(rentals.completeRental(id(req), !!req.body?.markLost)));
app.post('/api/rentals/:id/reopen', (req, res) => res.json(rentals.reopenRental(id(req))));
// "Ended": still active, but nothing more can go out on it (its temporary boxes are closed); resume undoes it
app.post('/api/rentals/:id/end', (req, res) => res.json(rentals.endRental(id(req))));
app.post('/api/rentals/:id/resume', (req, res) => res.json(rentals.resumeRental(id(req))));
// Manual picker: add the chosen items to the rental in one go (same rules as scanning them OUT)
app.post('/api/rentals/:id/items', (req, res) => res.json(rentals.addItemsToRental(id(req), req.body?.itemIds, req.body?.caseId)));
// Shipment: which cases are on the rental, and which case each line is packed in (caseId null/"" = no case)
app.put('/api/rentals/:id/case', (req, res) => res.json(rentals.assignCase(id(req), req.body?.itemIds, req.body?.caseId)));
app.post('/api/rentals/:id/cases', (req, res) => res.status(201).json(rentals.addCaseToRental(id(req), req.body?.caseId)));
app.delete('/api/rentals/:id/cases/:caseId', (req, res) => res.json(rentals.removeCaseFromRental(id(req), parseInt(req.params.caseId, 10))));
app.delete('/api/rentals/:id/items/:itemId', (req, res) => {
  res.json(rentals.removeFromRental(id(req), parseInt(req.params.itemId, 10)));
});
// Kit requirements: "N of this kind of item" instead of N specific barcodes — packing it is just
// scanning any N matching items, so these endpoints never touch rental_items at all.
app.post('/api/rentals/:id/requirements', (req, res) => res.status(201).json(rentals.addRequirement(id(req), req.body || {})));
app.put('/api/rentals/:id/requirements/:reqId', (req, res) => res.json(rentals.updateRequirementQty(id(req), parseInt(req.params.reqId, 10), req.body?.qty)));
app.delete('/api/rentals/:id/requirements/:reqId', (req, res) => res.json(rentals.removeRequirement(id(req), parseInt(req.params.reqId, 10))));
// Two PDFs per rental: the internal hire sheet (barcodes, PAT, return boxes) and the client copy (quantities only).
// Each one is built from the rental as it is at that moment, every time the link is opened or refreshed: no-store
// stops the browser (or a proxy in front of the app) from showing an older copy instead.
const sendRentalPdf = (mode, label) => (req, res) => {
  const { rental, items: rows } = rentals.rentalDetail(id(req));
  res.set({
    'Content-Type': 'application/pdf',
    'Cache-Control': 'no-store, max-age=0',
    // Opens in the browser's PDF viewer (still named properly if saved from there); ?download=1 downloads it instead
    'Content-Disposition': `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="${pdfName(rental, label)}"`,
  });
  // Upright A4 by default; ?orientation=landscape gives the wide layout
  writeRentalPdf(res, { rental, items: rows, company: COMPANY, mode, orientation: req.query.orientation === 'landscape' ? 'landscape' : 'portrait' });
};
// Every case on the job's 4" x 6" label in one PDF (one per page, in box order: "1 of 5", "2 of 5"…), to print in one go
app.get('/api/rentals/:id/labels.pdf', (req, res) => {
  const { rental, cases } = rentals.rentalDetail(id(req));
  if (!cases.length) throw new HttpError(404, 'There are no cases on this rental');
  const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const labels = cases.map((c, i) => {
    const d = containers.labelDefaults(c.container_id, rental.id);
    try { code128B(d.barcode); } catch (err) { throw new HttpError(400, `${err.message} (case ${d.barcode})`); }
    return {
      barcode: d.barcode, name: d.name, client: clean(d.client, 60), event: clean(d.event, 60), date: clean(d.date, 20),
      box: clean(d.box || `${i + 1} of ${cases.length}`, 20), weight: clean(d.weight, 20), gross: d.gross,
      contents: d.contents.split(/\r?\n/).map((l) => clean(l, 120)).filter(Boolean).slice(0, 80),
    };
  });
  res.set({
    'Content-Type': 'application/pdf',
    'Cache-Control': 'no-store, max-age=0',
    'Content-Disposition': `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="${pdfName(rental, 'Labels')}"`,
  });
  writeLabelsPdf(res, labels, { company: COMPANY, title: `Case labels - ${rental.name}` });
});
app.get('/api/rentals/:id/pdf', sendRentalPdf('internal', 'Internal'));
app.get('/api/rentals/:id/client-pdf', sendRentalPdf('client', 'Client'));

/* ---------- containers ---------- */
app.get('/api/containers', (req, res) => res.json(containers.listContainers(req.query.q, req.query.kind, req.query.closed === '1')));
app.post('/api/containers', (req, res) => res.status(201).json(containers.createContainer(req.body || {})));
app.get('/api/containers/:id', (req, res) => res.json(containers.containerDetail(id(req))));
app.put('/api/containers/:id', (req, res) => res.json(containers.updateContainer(id(req), req.body || {})));
app.delete('/api/containers/:id', (req, res) => { containers.deleteContainer(id(req)); res.json({ ok: true }); });
// 4" x 6" case label. Query: client, event, date (YYYY-MM-DD), box, weight (e.g. "12.5 kg"), gross (1 = print it as GROSS, 0 = NET), contents (one line per row), download=1 to save instead of
// opening. Any of those left out is filled in from the case (its contents, and the rental it is packed for), like the form does.
app.get('/api/containers/:id/label-defaults', (req, res) => res.json(containers.labelDefaults(id(req))));
app.get('/api/containers/:id/label.pdf', (req, res) => {
  const defaults = containers.labelDefaults(id(req)); // 404 for an unknown container
  try { code128B(defaults.barcode); } catch (err) { throw new HttpError(400, `${err.message} (container ${defaults.barcode})`); }
  const q = req.query;
  const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const field = (key, max) => clean(typeof q[key] === 'string' ? q[key] : defaults[key], max);
  const contents = (typeof q.contents === 'string' ? q.contents : defaults.contents)
    .split(/\r?\n/).map((l) => clean(l, 120)).filter(Boolean).slice(0, 80);
  res.set({
    'Content-Type': 'application/pdf',
    'Cache-Control': 'no-store, max-age=0',
    'Content-Disposition': `${q.download === '1' ? 'attachment' : 'inline'}; filename="label-${safeFilename(defaults.name)}.pdf"`,
  });
  writeLabelPdf(res, {
    company: COMPANY, barcode: defaults.barcode, name: defaults.name,
    client: field('client', 60), event: field('event', 60), date: field('date', 20), box: field('box', 20), weight: field('weight', 20),
    gross: typeof q.gross === 'string' ? q.gross === '1' : defaults.gross, contents,
  });
});
// Closes temporary boxes that have finished their job (used on a rental, now empty and not on an active rental)
app.post('/api/containers/clear-temporary', (_req, res) => res.json({ removed: containers.closeFinishedTemporary() }));
app.post('/api/containers/:id/close', (req, res) => res.json(containers.closeContainer(id(req))));
// A Case's expected contents (body: { kindKey } or { barcode } of any item of that kind, and qty)
app.post('/api/containers/:id/contents', (req, res) => res.status(201).json(containers.addCaseContent(id(req), req.body || {})));
app.put('/api/containers/:id/contents/:rowId', (req, res) => res.json(containers.updateCaseContent(id(req), parseInt(req.params.rowId, 10), req.body?.qty)));
app.delete('/api/containers/:id/contents/:rowId', (req, res) => res.json(containers.removeCaseContent(id(req), parseInt(req.params.rowId, 10))));
app.post('/api/containers/:id/empty', (req, res) => res.json({ removed: containers.emptyContainer(id(req)) }));

/* ---------- hire site (admin side: pictures, about text and the requests that come in) ---------- */
// The public site itself is a separate app on its own port — see hire-server.js.
const hireKey = (req) => {
  const { scope, key } = req.params;
  if (!hire.SCOPES.has(scope) || !/^[a-z0-9-]{1,80}$/.test(key)) throw new HttpError(400, 'Invalid picture key');
  return { scope, key };
};
app.get('/api/hire/catalogue', (_req, res) => res.json(hire.adminCatalogue()));
app.get('/api/hire/img/:scope/:key', (req, res) => {
  const { scope, key } = hireKey(req);
  const row = hire.getImage(scope, key);
  if (!row) throw new HttpError(404, 'No picture');
  res.set({ 'Content-Type': row.image_mime, 'Cache-Control': 'no-store' }).send(Buffer.from(row.image));
});
// The picture arrives as a data URL; the browser has already cropped it square and shrunk it.
app.put('/api/hire/meta/:scope/:key', (req, res) => {
  const { scope, key } = hireKey(req);
  const body = req.body || {};
  const patch = { label: body.label, about: body.about, clearImage: body.image === null };
  if (typeof body.hideSecondary === 'boolean') patch.hideSecondary = body.hideSecondary;
  if (typeof body.hidden === 'boolean') patch.hidden = body.hidden; // true = not listed on the hire site at all
  if (typeof body.image === 'string' && body.image) {
    const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(body.image.trim());
    if (!m) throw new HttpError(400, 'Pictures must be PNG, JPEG or WebP');
    patch.imageMime = m[1];
    patch.image = Buffer.from(m[2], 'base64');
  }
  res.json(hire.saveMeta(scope, key, patch));
});
// More pictures of an item, for the carousel on its own page (the main picture above is the one on the tiles)
app.get('/api/hire/extra-img/:id', (req, res) => {
  const row = hire.getExtraImage(id(req));
  if (!row) throw new HttpError(404, 'No picture');
  res.set({ 'Content-Type': row.image_mime, 'Cache-Control': 'no-store' }).send(Buffer.from(row.image));
});
app.post('/api/hire/images/:key', (req, res) => {
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body?.image || '').trim());
  if (!m) throw new HttpError(400, 'Pictures must be PNG, JPEG or WebP');
  res.status(201).json(hire.addExtraImage(String(req.params.key), Buffer.from(m[2], 'base64'), m[1]));
});
app.delete('/api/hire/images/:id', (req, res) => res.json(hire.removeExtraImage(id(req))));
// Read-only history: a booking is a real active rental from the moment it is submitted, so there is
// nothing left to accept, decline or turn into a rental here — just a link to the one it already made.
app.get('/api/hire/requests', (_req, res) => res.json(hire.listRequests()));
app.get('/api/hire/requests/:id', (req, res) => res.json(hire.requestDetail(id(req))));
// Batch reorder / re-section for the public site: [{ scope, key, sortOrder, section? }, …]
app.post('/api/hire/order', (req, res) => res.json(hire.reorder(req.body)));
// Combined items: several kinds listed on the hire site as one
app.post('/api/hire/groups', (req, res) => res.json(hire.combineKinds(req.body?.name, req.body?.keys)));
app.delete('/api/hire/groups/:id', (req, res) => res.json(hire.splitGroup(id(req))));
app.delete('/api/hire/groups/:id/members/:key', (req, res) => res.json(hire.removeFromGroup(id(req), String(req.params.key))));
// Multi-part items: several kinds hired as one, with a set number of each (body: { name, parts: [{ key, qty }] })
app.post('/api/hire/bundles', (req, res) => res.json(hire.createBundle(req.body?.name, req.body?.parts)));
app.put('/api/hire/bundles/:id/parts/:key', (req, res) => res.json(hire.setBundlePart(id(req), String(req.params.key), req.body?.qty)));
app.delete('/api/hire/bundles/:id', (req, res) => res.json(hire.splitBundle(id(req))));
app.delete('/api/hire/bundles/:id/parts/:key', (req, res) => res.json(hire.removeFromBundle(id(req), String(req.params.key))));

/* ---------- activity + backup ---------- */
app.get('/api/events', (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 50, 500);
  res.json(all('SELECT * FROM events ORDER BY id DESC LIMIT ?', limit));
});

app.get('/api/backup', (_req, res, next) => {
  const file = path.join(DATA_DIR, `backup-${Date.now()}.db`);
  try {
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  } catch (err) { return next(err); }
  res.download(file, `inventory-backup-${today()}.db`, () => fs.rm(file, { force: true }, () => {}));
});

/* ---------- static frontend ---------- */
app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Not found')));
app.use(express.static(publicDir, { etag: true, maxAge: 0 }));
app.get('*', (_req, res) => res.sendFile(path.join(publicDir, 'index.html')));

/* ---------- errors ---------- */
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...(err.details || {}) });
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
  if (err?.status >= 400 && err.status < 500) return res.status(err.status).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

const port = parseInt(process.env.PORT, 10) || 3000;
app.listen(port, '0.0.0.0', () => console.log(`Inventory tracker listening on :${port} (data in ${DATA_DIR})`));

/* The public hire site, on its own port so only that one needs to be exposed to the internet.
   Set HIRE_PORT=0 to turn it off. */
const parsedHirePort = parseInt(process.env.HIRE_PORT ?? '', 10);
const hirePort = Number.isNaN(parsedHirePort) ? 3090 : parsedHirePort;
if (hirePort > 0) {
  // Its own listener, so a problem with the public site (a taken port, say) cannot take the staff app down with it.
  createHireApp()
    .listen(hirePort, '0.0.0.0', () => console.log(`Hire site listening on :${hirePort}`))
    .on('error', (err) => console.error(`Hire site could not start on :${hirePort} — ${err.message}. The staff app is unaffected.`));
} else {
  console.log('Hire site disabled (HIRE_PORT=0)');
}
