import crypto from 'node:crypto';

export const CATALOG = {
  POWER: ['cable', 'adapter', 'splitter', 'distro'],
  LIGHTING: ['cable', 'light', 'unit'],
  SOUND: ['cable', 'audio'],
};

// Types that have a male end and a female end recorded
export const CONNECTOR_TYPES = new Set(['cable', 'adapter', 'splitter']);

// Distros have one input connector and a list of output connectors (e.g. 6 x 16A Cee, 2 x 13A) instead of a male/female end
export const OUTPUT_TYPES = new Set(['distro']);

export const STATUSES = ['in_stock', 'on_rental', 'lost', 'disassembled', 'repair', 'sold'];

export const STATUS_LABEL = {
  in_stock: 'In stock',
  on_rental: 'On rental',
  lost: 'Lost',
  disassembled: 'Disassembled',
  repair: 'Repair',
  sold: 'Sold',
};

// Who owns an item: the company, or you personally
export const OWNERS = ['company', 'personal'];
export const OWNER_LABEL = { company: 'Company', personal: 'Me (personal)' };

// "company" / "me" / "mine" / "personal" ... -> 'company' | 'personal'. Blank means company; anything unrecognised gives null.
export function parseOwner(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (['', 'company', 'work', 'business', 'faderup'].includes(s)) return 'company';
  if (['personal', 'me', 'mine', 'my', 'own', 'private'].includes(s)) return 'personal';
  return null;
}

export const PAT_STATUSES = ['ok', 'due_soon', 'overdue', 'failed', 'never', 'na'];

// Suggestions for the connector pick-lists; anything already in the database is merged in too.
export const CONNECTOR_SUGGESTIONS = [
  '13A (BS1363)',
  '2 Way 13A (BS1363)',
  '4 Way 13A (BS1363)',
  '16A 3-pin (blue)',
  '16A 3-pin (black)',
  '32A 3-pin (blue)',
  '32A 3-pin (black)',
  '63A 3-pin (blue)',
  '16A 5-pin (red)',
  '32A 5-pin (red)',
  '63A 5-pin (red)',
  '125A 5-pin (red)',
  'PowerCON (blue)',
  'PowerCON (grey)',
  'PowerCON TRUE1 Old',
  'PowerCON TRUE1 New',
  'Schuko',
  'IEC C13',
  'IEC C14',
  'IEC C19',
  'IEC C20',
  'Socapex 19-pin',
  'DMX 3-pin XLR',
  'DMX 5-pin XLR',
  'XLR 3-pin',
  'TRS jack',
  'TS jack',
  'Speakon NL4',
  'Speakon NL8',
  'RCA',
  'BNC',
  'Ethercon',
  'Bare ends',
  'HDMI',
  'VGA',
];

// Barcodes are zero-padded numbers (00001). Spreadsheets and hand-typing drop the leading zeros, so purely
// numeric codes shorter than this are padded back up. Set BARCODE_DIGITS=0 to switch padding off.
const parsedDigits = parseInt(process.env.BARCODE_DIGITS ?? '5', 10);
export const BARCODE_DIGITS = Number.isNaN(parsedDigits) ? 5 : Math.max(0, parsedDigits);

export function normalizeBarcode(value) {
  const s = String(value ?? '').trim();
  if (!BARCODE_DIGITS || !/^\d+$/.test(s)) return s;
  if (s.length < BARCODE_DIGITS) return s.padStart(BARCODE_DIGITS, '0');
  // The printed QR codes are one digit longer than the barcode itself, with a spurious leading zero
  // (e.g. "012345" printed for barcode "12345") — strip exactly that one leading zero back off.
  if (s.length === BARCODE_DIGITS + 1 && s[0] === '0') return s.slice(1);
  return s;
}

/* ---------- distro outputs: [{ connector, qty }] stored as JSON in items.outputs ---------- */

// Tolerant reader for display/export: the stored JSON, or an already-parsed array. Never throws.
export function parseOutputs(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const v = JSON.parse(value);
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

export const formatOutputs = (list, sep = ', ') => parseOutputs(list).map((o) => `${o.qty}× ${o.connector}`).join(sep);

export const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : '');

/* ---------- kit requirements: how much of one is packed ---------- */

// `packed`: Map of kind key -> how many of that kind are out on the rental. A requirement is filled by its own kind,
// by any of a combined hire-site item's kinds (member_keys), or, for a linked set (set_keys, { kind: count }), one
// for every complete set of parts.
export function packedTowards(rq, packed) {
  if (rq.set_keys) {
    try {
      const parts = Object.entries(JSON.parse(rq.set_keys));
      if (parts.length) return Math.min(...parts.map(([k, n]) => Math.floor((packed.get(k) || 0) / Math.max(1, Number(n) || 1))));
    } catch { /* fall through */ }
  }
  let keys = [rq.kind_key];
  if (rq.member_keys) {
    try { const k = JSON.parse(rq.member_keys); if (Array.isArray(k) && k.length) keys = k.map(String); } catch { /* own kind only */ }
  }
  return keys.reduce((n, k) => n + (packed.get(k) || 0), 0);
}

/* ---------- "kind" hashing: groups identical items (same grouping the Stock overview and the hire
   site both use — category, type, description, connectors, length), so a rental's quantity
   requirements, the hire catalogue and the Stock overview can all refer to the same group by one key. ---------- */
const normKind = (v) => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

export function kindKey(r) {
  const parts = [r.category, r.type, normKind(r.name), normKind(r.male_connector), normKind(r.female_connector),
    normKind(r.input_connector), r.outputs ?? '', r.length_m ?? ''];
  // only added when set, so every kind that existed before custom connector layouts keeps the key it had
  if (r.layout_values) parts.push(normKind(r.layout_values));
  return crypto.createHash('sha1').update(parts.join('\u0001')).digest('hex').slice(0, 16);
}

/* ---------- custom connector layouts: [{ slot, label, connector, qty }] stored as JSON in items.layout_values ---------- */

// Tolerant reader: the stored JSON, or an already-parsed array. Never throws.
export function parseLayoutValues(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const v = JSON.parse(value);
    return Array.isArray(v) ? v.filter((e) => e && e.connector) : [];
  } catch { return []; }
}

// "Mains in: PowerCON TRUE1 · DMX out: 2× XLR 5-pin", one entry per slot (in the layout's order)
export function layoutLines(value) {
  const bySlot = new Map();
  for (const e of parseLayoutValues(value)) {
    const k = e.slot || e.label;
    if (!bySlot.has(k)) bySlot.set(k, { label: e.label || 'Connector', list: [] });
    bySlot.get(k).list.push(Number(e.qty) > 1 ? `${e.qty}× ${e.connector}` : e.connector);
  }
  return [...bySlot.values()].map((s) => `${s.label}: ${s.list.join(', ')}`);
}
export const formatLayout = (value, sep = ' · ') => layoutLines(value).join(sep);
