import PDFDocument from 'pdfkit';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cap, formatOutputs, layoutLines } from './catalog.js';

// Company logo shown on the PDF header. It sits directly on the dark blue band, so use a white logo with a
// transparent background. Override with LOGO_PATH.
const LOGO_PATH = process.env.LOGO_PATH || path.join(path.dirname(fileURLToPath(import.meta.url)), 'assets', 'FaderUp-Logo-white.png');
let logoData = null;
try { logoData = fs.readFileSync(LOGO_PATH); } catch { /* no logo file: the header is text only */ }

const INK = '#1a1a19';
const MUTED = '#6b6a66';
const BRAND = '#1f3a5f';
const BAND = '#e6ebf2';
const ZEBRA = '#f6f7f9';
const LINE = '#d5d7dc';
const RED = '#b3261e';

/* ---------- ordering & grouping (pure, exported for tests) ---------- */

const cmpStr = (a, b) => String(a ?? '').localeCompare(String(b ?? ''), 'en', { numeric: true, sensitivity: 'base' });
const cmpNum = (a, b) => {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  return a - b;
};

// Category, then type, then anything that makes two items "the same kit": male end, female end, length,
// description. Barcode is only the last tie-break, so identical items sit next to each other.
export function sortForSheet(items) {
  return [...items].sort((a, b) =>
    cmpStr(a.category, b.category) || cmpStr(a.type, b.type) ||
    cmpStr(a.male_connector, b.male_connector) || cmpStr(a.female_connector, b.female_connector) ||
    cmpStr(a.input_connector, b.input_connector) || cmpStr(a.outputs, b.outputs) ||
    cmpNum(a.length_m, b.length_m) || cmpStr(a.name, b.name) || cmpStr(a.barcode, b.barcode));
}

// Client copy: identical items collapse into one line with a quantity. Description is part of "identical"
// so that two different things (e.g. a 12" and a 15" speaker) are never merged just because they have no connectors.
export function groupForClient(items) {
  const groups = new Map();
  for (const it of items) {
    const key = [it.category, it.type, it.name, it.male_connector, it.female_connector, it.input_connector, it.outputs, it.layout_values, it.length_m]
      .map((v) => String(v ?? '').trim().toLowerCase()).join('|');
    let g = groups.get(key);
    if (!g) {
      g = {
        category: it.category, type: it.type, name: it.name,
        male_connector: it.male_connector, female_connector: it.female_connector,
        input_connector: it.input_connector, outputs: it.outputs, layout_values: it.layout_values, length_m: it.length_m, qty: 0,
        replacement_total: 0, replacement_known: 0, replacement_values: new Set(),
        weight_total: 0, weight_known: 0,
      };
      groups.set(key, g);
    }
    g.qty++;
    if (it.weight_kg != null) {
      g.weight_total += it.weight_kg;
      g.weight_known++;
    }
    if (it.replacement_cost != null) {
      g.replacement_total += it.replacement_cost;
      g.replacement_known++;
      g.replacement_values.add(it.replacement_cost);
    }
  }
  return sortForSheet([...groups.values()]);
}

/* ---------- formatting ---------- */

// 2.5 KG / 12 KG / 1,250.4 KG
export const fmtKg = (n) => `${Number((Math.round(n * 10) / 10).toFixed(1)).toLocaleString('en-GB', { maximumFractionDigits: 1 })} KG`;

// £45 / £45.50 / £1,250
export const fmtGBP = (n) => (n == null ? '' : `£${Number(n).toLocaleString('en-GB', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`);

const fmtDate = (iso) => {
  if (!iso) return '';
  const d = new Date(iso.length === 10 ? iso + 'T00:00:00' : iso);
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
};
// Compact numeric date for narrow columns, e.g. 20/09/2026
const fmtShort = (iso) => {
  if (!iso) return '';
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
};

// JOB0001-Internal-Summer_festival_main_stage.pdf / JOB0001-Client-…: the same pattern for every hire sheet.
// Only the file name drops the dash; the job number itself (and on the sheet) stays JOB-0001.
export function pdfName(rental, label) {
  const job = safeFilename(String(rental.job_number || '').replace(/^JOB-/i, 'JOB'));
  return `${rental.job_number ? `${job}-` : ''}${label}-${safeFilename(rental.name)}.pdf`;
}

export function safeFilename(name) {
  return String(name || 'rental').replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'rental';
}

/* ---------- the two layouts ---------- */

// The two copies must never be mistaken for each other: different header colour, a badge, and the label on every page footer.
const INTERNAL = {
  subtitle: 'Internal hire sheet',
  label: 'INTERNAL COPY',
  note: 'Staff use only — not for the client',
  accent: '#2e3138',
  pill: '#f5b83d',
  pillInk: '#1a1a19',
  rowH: 19,
  fontSize: 8.5,
  columns: [
    { key: 'n', title: '#', w: 24, align: 'right' },
    { key: 'barcode', title: 'Barcode', w: 60, bold: true },
    { key: 'type', title: 'Type', w: 64 },
    { key: 'name', title: 'Description', w: 180 },
    { key: 'male', title: 'Male end', w: 86 },
    { key: 'female', title: 'Female end', w: 116 },
    { key: 'len', title: 'Length', w: 40, align: 'right' },
    { key: 'repl', title: 'Replacement', w: 70, align: 'right' },
    { key: 'pat', title: 'PAT tested', w: 70 },
    { key: 'ret', title: 'Returned', w: 60 },
  ],
  portraitColumns: [
    { key: 'n', title: '#', w: 20, align: 'right' },
    { key: 'barcode', title: 'Barcode', w: 42, bold: true },
    { key: 'type', title: 'Type', w: 42 },
    { key: 'name', title: 'Description', w: 93 },
    { key: 'male', title: 'Male end', w: 66 },
    { key: 'female', title: 'Female end', w: 80 },
    { key: 'len', title: 'Length', w: 36, align: 'right' },
    { key: 'repl', title: 'Replace', w: 48, align: 'right' },
    { key: 'pat', title: 'PAT', w: 48 },
    { key: 'ret', title: 'Returned', w: 48 },
  ],
};

const CLIENT = {
  subtitle: 'Client hire list',
  label: 'CLIENT COPY',
  note: '',
  accent: BRAND,
  pill: '#2e9e6a',
  pillInk: '#ffffff',
  rowH: 21,
  fontSize: 9.5,
  columns: [
    { key: 'qty', title: 'Qty', w: 50, align: 'right', bold: true },
    { key: 'type', title: 'Type', w: 100 },
    { key: 'name', title: 'Description', w: 170 },
    { key: 'male', title: 'Male end', w: 120 },
    { key: 'female', title: 'Female end', w: 120 },
    { key: 'len', title: 'Length', w: 55, align: 'right' },
    { key: 'repl_each', title: 'Replacement each', w: 75, align: 'right' },
    { key: 'kg', title: 'Total weight', w: 80, align: 'right' },
  ],
  portraitColumns: [
    { key: 'qty', title: 'Qty', w: 36, align: 'right', bold: true },
    { key: 'type', title: 'Type', w: 60 },
    { key: 'name', title: 'Description', w: 120 },
    { key: 'male', title: 'Male end', w: 85 },
    { key: 'female', title: 'Female end', w: 85 },
    { key: 'len', title: 'Length', w: 37, align: 'right' },
    { key: 'repl_each', title: 'Repl. each', w: 50, align: 'right' },
    { key: 'kg', title: 'Weight', w: 50, align: 'right' },
  ],
};

const lenText = (v) => (v != null ? `${v} m` : '');

// A distro has no male/female end: its input and outputs are printed together, wrapped across the connector columns.
const distroText = (it) => {
  const outs = formatOutputs(it.outputs);
  // a custom connector layout is printed the same way, one connector box per line
  return [it.input_connector ? `In: ${it.input_connector}` : '', outs ? `Out: ${outs}` : '', ...layoutLines(it.layout_values)].filter(Boolean).join('\n');
};

// Turns rental rows into printable lines: { category, weight, cells, lost?, returned_at?, box? }
function internalLines(items) {
  return sortForSheet(items).map((it, i) => ({
    category: it.category,
    type: it.type,
    weight: 1,
    kg: it.weight_kg || 0,
    lost: it.outcome === 'lost' || (it.outcome === null && it.status === 'lost'),
    returned_at: it.returned_at,
    span: distroText(it),
    cells: {
      n: String(i + 1),
      barcode: it.barcode,
      type: cap(it.type),
      name: it.name || '',
      male: it.male_connector || '',
      female: it.female_connector || '',
      len: lenText(it.length_m),
      repl: fmtGBP(it.replacement_cost),
      pat: it.pat_required && it.last_pat_date ? fmtShort(it.last_pat_date) : 'N/A', // never tested and not-required both read N/A
    },
  }));
}

function clientLines(items) {
  return groupForClient(items).map((g) => ({
    category: g.category,
    type: g.type,
    weight: g.qty,
    kg: g.weight_total,
    span: distroText(g),
    cells: {
      qty: String(g.qty),
      type: cap(g.type),
      name: g.name || '',
      male: g.male_connector || '',
      female: g.female_connector || '',
      len: lenText(g.length_m),
      // "each" only when every one of them has the same replacement cost recorded
      repl_each: g.replacement_known === g.qty && g.replacement_values.size === 1 ? fmtGBP([...g.replacement_values][0]) : g.replacement_known ? 'varies' : '',
      kg: g.weight_known ? fmtKg(g.weight_total) + (g.weight_known < g.qty ? '+' : '') : '',
    },
  }));
}

export const sheetLines = { internal: internalLines, client: clientLines };

/* ---------- renderer ---------- */

// orientation: 'portrait' (default, A4 upright) or 'landscape' (wider columns)
export function writeRentalPdf(res, { rental, items, company, mode = 'internal', orientation = 'portrait' }) {
  const portrait = orientation === 'portrait';
  const base = mode === 'client' ? CLIENT : INTERNAL;
  const layout = { ...base, columns: portrait ? base.portraitColumns : base.columns };
  const lines = sheetLines[mode === 'client' ? 'client' : 'internal'](items);
  const totalUnits = lines.reduce((s, l) => s + l.weight, 0);
  // Replacement value of everything on the sheet, and how many have none recorded
  const replacementTotal = items.reduce((s, it) => s + (it.replacement_cost || 0), 0);
  const replacementMissing = items.filter((it) => it.replacement_cost == null).length;
  const replacementText = items.length && replacementMissing === items.length ? '—' : fmtGBP(replacementTotal);
  // Weight of everything on the sheet (items with none recorded count as nothing)
  const weightTotal = items.reduce((s, it) => s + (it.weight_kg || 0), 0);
  const weightText = items.some((it) => it.weight_kg != null) ? fmtKg(weightTotal) : '—';
  const { columns, rowH: ROW_H } = layout;

  const doc = new PDFDocument({
    size: 'A4', layout: portrait ? 'portrait' : 'landscape', margin: 36, bufferPages: true,
    info: { Title: `${layout.subtitle} - ${rental.name}`, Author: company },
  });
  doc.pipe(res);

  const left = doc.page.margins.left;
  const tableW = columns.reduce((s, c) => s + c.w, 0);
  const bottom = () => doc.page.height - doc.page.margins.bottom - 24; // leave room for footer

  const fit = (text, w) => {
    const width = w - 1; // a hair of slack: text measured as exactly the cell width can still wrap onto a hidden second line
    let s = String(text ?? '');
    if (doc.widthOfString(s) <= width) return s;
    while (s.length > 1 && doc.widthOfString(s + '…') > width) s = s.slice(0, -1);
    return s + '…';
  };
  const textY = (size) => (ROW_H - size) / 2 - 0.5; // vertically centre text in a row

  /* ----- header block ----- */
  const accent = layout.accent;
  doc.rect(0, 0, doc.page.width, 64).fill(accent);
  let headX = left;
  if (logoData) {
    const img = doc.openImage(logoData);
    const scale = Math.min(150 / img.width, 46 / img.height);
    const w = img.width * scale;
    const h = img.height * scale;
    doc.image(img, left, (64 - h) / 2, { width: w, height: h });
    headX = left + w + 18;
  }
  doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(18).text(company, headX, 18, { lineBreak: false });
  doc.font('Helvetica').fontSize(11).text(layout.subtitle, headX, 41, { lineBreak: false });
  // Badge top-right says which copy this is; internal copies also carry a warning line
  doc.font('Helvetica-Bold').fontSize(11);
  const pillW = doc.widthOfString(layout.label) + 26;
  doc.roundedRect(left + tableW - pillW, 10, pillW, 21, 10.5).fill(layout.pill);
  doc.fillColor(layout.pillInk).text(layout.label, left + tableW - pillW, 15.5, { width: pillW, align: 'center', lineBreak: false });
  doc.fillColor('#ffffff').font('Helvetica').fontSize(9).text(`Generated ${fmtDate(new Date().toISOString())}`,
    left, layout.note ? 38 : 42, { width: tableW, align: 'right', lineBreak: false });
  if (layout.note) doc.font('Helvetica-Bold').fontSize(8.5).text(layout.note, left, 50, { width: tableW, align: 'right', lineBreak: false });

  let y = 82;
  const title = rental.job_number ? `${rental.job_number}  ·  ${rental.name}` : rental.name;
  doc.fillColor(INK).font('Helvetica-Bold').fontSize(16).text(title, left, y, { width: tableW, lineBreak: false });
  y += 24;

  const dates = rental.start_date || rental.end_date
    ? `${fmtDate(rental.start_date) || '?'}  to  ${fmtDate(rental.end_date) || '?'}` : '—';
  const meta = mode === 'client'
    ? [['Customer', rental.customer || '—'], ['Hire dates', dates], ['Total items', String(totalUnits)], ['Total weight', weightText], ['Replacement', replacementText]]
    : [['Customer', rental.customer || '—'], ['Hire dates', dates],
      ['Status', rental.status === 'completed' ? 'Completed' : 'Active'], ['Items', String(totalUnits)], ['Replacement', replacementText]];
  // Hire dates are the longest value, so that slot gets twice the width (matters on the narrow portrait page)
  const weights = meta.map(([label]) => (label === 'Hire dates' ? 2 : 1));
  const weightSum = weights.reduce((a, w) => a + w, 0);
  let mx = left;
  meta.forEach(([label, value], i) => {
    const w = (tableW * weights[i]) / weightSum;
    doc.fillColor(MUTED).font('Helvetica').fontSize(8).text(label.toUpperCase(), mx, y, { width: w - 8, lineBreak: false });
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(10.5).text(fit(value, w - 8), mx, y + 11, { width: w - 8, lineBreak: false });
    mx += w;
  });
  y += 34;

  // Notes are internal (delivery details, contacts, etc.), so they stay off the client copy.
  if (mode !== 'client' && rental.notes) {
    doc.fillColor(MUTED).font('Helvetica').fontSize(8).text('NOTES', left, y, { lineBreak: false });
    doc.fillColor(INK).font('Helvetica').fontSize(9.5).text(rental.notes, left, y + 11, { width: tableW, height: 36, ellipsis: true });
    y += 11 + Math.min(36, doc.heightOfString(rental.notes, { width: tableW })) + 8;
  }

  /* ----- summary by type ----- */
  const counts = new Map();
  for (const l of lines) {
    const key = `${l.category}|${l.type}`;
    counts.set(key, (counts.get(key) || 0) + l.weight);
  }
  if (counts.size) {
    doc.fillColor(MUTED).font('Helvetica').fontSize(8).text('SUMMARY', left, y, { lineBreak: false });
    y += 11;
    let x = left;
    doc.font('Helvetica').fontSize(9);
    for (const [key, n] of [...counts].sort()) {
      const [category, type] = key.split('|');
      const label = `${cap(category)} / ${type}: ${n}`;
      const w = doc.widthOfString(label) + 14;
      if (x + w > left + tableW) { x = left; y += 20; }
      doc.roundedRect(x, y, w, 16, 3).fill(BAND);
      doc.fillColor(INK).text(label, x + 7, y + 4, { lineBreak: false });
      x += w + 6;
    }
    y += 26;
  }

  /* ----- table ----- */
  const drawHead = () => {
    doc.rect(left, y, tableW, 19).fill(accent);
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(8);
    let x = left;
    for (const c of columns) {
      doc.text(c.title, x + 4, y + 6, { width: c.w - 8, align: c.align || 'left', lineBreak: false });
      x += c.w;
    }
    y += 19;
  };

  const ensure = (needed) => {
    if (y + needed > bottom()) { doc.addPage(); y = doc.page.margins.top; drawHead(); return true; }
    return false;
  };

  if (!lines.length) {
    doc.fillColor(MUTED).font('Helvetica-Oblique').fontSize(11).text('No items have been scanned onto this rental yet.', left, y);
  } else {
    drawHead();
    let lastCat = null;
    let zebra = false;
    const fs = layout.fontSize;
    for (const l of lines) {
      if (l.category !== lastCat) {
        ensure(ROW_H * 2);
        const catLines = lines.filter((x) => x.category === l.category);
        const catCount = catLines.reduce((s, x) => s + x.weight, 0);
        // the client copy adds up the section's weight too: "POWER · 12 items · 45.5 KG"
        const catKg = catLines.reduce((s, x) => s + (x.kg || 0), 0);
        const kgText = mode === 'client' && catKg ? `  ·  ${fmtKg(catKg)}` : '';
        doc.rect(left, y, tableW, ROW_H).fill(BAND);
        doc.fillColor(accent).font('Helvetica-Bold').fontSize(9)
          .text(`${l.category}  ·  ${catCount} item${catCount === 1 ? '' : 's'}${kgText}`, left + 4, y + textY(9), { lineBreak: false });
        y += ROW_H;
        lastCat = l.category;
        zebra = false;
      }
      // Distros print "In: … / Out: …" wrapped across the male + female (+ length, when empty) columns, so their row grows to fit.
      const spanKeys = l.span ? ['male', 'female', ...(l.cells.len ? [] : ['len'])] : [];
      const spanW = columns.filter((c) => spanKeys.includes(c.key)).reduce((s, c) => s + c.w, 0) - 8;
      let rh = ROW_H;
      if (l.span) {
        doc.font('Helvetica').fontSize(fs);
        rh = Math.max(ROW_H, Math.ceil(doc.heightOfString(l.span, { width: spanW, lineGap: 1 })) + 8);
      }
      const ty = rh === ROW_H ? textY(fs) : 4; // tall rows are top-aligned so every cell lines up with the first text line
      ensure(rh);
      if (zebra) doc.rect(left, y, tableW, rh).fill(ZEBRA);
      zebra = !zebra;

      let x = left;
      for (const c of columns) {
        if (l.span && spanKeys.includes(c.key)) {
          if (c.key === 'male') doc.fillColor(INK).font('Helvetica').fontSize(fs).text(l.span, x + 4, y + ty, { width: spanW, lineGap: 1 });
        } else if (c.key === 'ret') {
          if (l.lost) {
            doc.fillColor(RED).font('Helvetica-Bold').fontSize(fs).text('LOST', x + 4, y + ty, { width: c.w - 8, lineBreak: false });
          } else if (l.returned_at) {
            doc.fillColor(INK).font('Helvetica').fontSize(fs).text(fmtShort(l.returned_at), x + 4, y + ty, { width: c.w - 8, lineBreak: false });
          } else {
            doc.lineWidth(0.8).strokeColor(MUTED).rect(x + 6, y + (rh === ROW_H ? (ROW_H - 10) / 2 : 4), 10, 10).stroke();
          }
        } else {
          doc.fillColor(INK).font(c.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(fs);
          doc.text(fit(l.cells[c.key], c.w - 8), x + 4, y + ty, { width: c.w - 8, align: c.align || 'left', lineBreak: false });
        }
        x += c.w;
      }
      doc.moveTo(left, y + rh).lineTo(left + tableW, y + rh).lineWidth(0.4).strokeColor(LINE).stroke();
      y += rh;
    }

    /* ----- replacement value total ----- */
    ensure(ROW_H + 4);
    y += 4;
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(10)
      .text(`Total replacement value: ${replacementText}`, left, y + textY(10), { width: tableW - 4, align: 'right', lineBreak: false });
    y += ROW_H;
    if (replacementMissing && replacementMissing < items.length && mode !== 'client') {
      doc.fillColor(MUTED).font('Helvetica').fontSize(8)
        .text(`${replacementMissing} item${replacementMissing === 1 ? ' has' : 's have'} no replacement cost recorded`, left, y, { width: tableW - 4, align: 'right', lineBreak: false });
      y += 12;
    }

    /* ----- sign-off ----- */
    y += 22;
    if (y + 90 > bottom()) { doc.addPage(); y = doc.page.margins.top; } // new page, without repeating the table header
    doc.font('Helvetica').fontSize(9).fillColor(MUTED);
    const colW = (tableW - 40) / 2;
    [['Issued by', left], ['Received by', left + colW + 40]].forEach(([label, x]) => {
      doc.strokeColor(MUTED).lineWidth(0.6).moveTo(x, y + 28).lineTo(x + colW, y + 28).stroke();
      doc.text(`${label} (name & signature)`, x, y + 32, { width: colW, lineBreak: false });
      doc.strokeColor(MUTED).moveTo(x, y + 62).lineTo(x + 140, y + 62).stroke();
      doc.text('Date', x, y + 66, { lineBreak: false });
    });
  }

  /* ----- footers ----- */
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const oldBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0; // otherwise text this low triggers an automatic new page
    doc.font('Helvetica').fontSize(8).fillColor(MUTED);
    doc.text(`${company}  ·  ${rental.name}  ·  `, left, doc.page.height - 26, { width: tableW / 2, lineBreak: false, continued: true });
    doc.font('Helvetica-Bold').fillColor(layout.accent).text(layout.label, { lineBreak: false, continued: false });
    doc.font('Helvetica').fillColor(MUTED);
    doc.text(`Page ${i - range.start + 1} of ${range.count}`, left + tableW / 2, doc.page.height - 26,
      { width: tableW / 2, align: 'right', lineBreak: false });
    doc.page.margins.bottom = oldBottom;
  }
  doc.end();
}
