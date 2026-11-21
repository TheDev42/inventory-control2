import { api, html, mount, $, $$, toast, plural, cap } from '../util.js';
import { loadMeta } from '../state.js';
import { errorBox, layoutBlock, connectorDatalist } from '../ui.js';

/* The screen for designing a custom connector layout: a name and a list of connector boxes ("slots"). Each box is
   either one connector (e.g. "Mains in") or a list of connectors with quantities (e.g. "Outputs": 4 × 16A, 2 × 13A).
   A preview shows exactly what an item's form will look like. Sub-categories pick the layout on the Categories page. */

// Starting points for the common cases, so a layout is a click and a tweak away
const PRESETS = [
  ['Lighting fixture', [['Mains in'], ['Mains thru'], ['DMX in'], ['DMX out']]],
  ['Speaker', [['Mains in'], ['Mains thru'], ['Signal in'], ['Signal thru']]],
  ['Mixer / stage box', [['Mains in'], ['Inputs', true], ['Outputs', true]]],
  ['Video', [['Power in'], ['Video in', true], ['Video out', true]]],
];

export default async function layoutView({ el, args, isActive }) {
  const id = args[0] ? Number(args[0]) : null;
  let layout = { name: '', slots: [{ label: '', multi: false }] };
  let usedBy = [];
  if (id) {
    try {
      layout = await api.get(`/api/layouts/${id}`);
      usedBy = (await api.get('/api/layouts')).find((l) => l.id === id)?.used_by || [];
    } catch (err) { mount(el, errorBox(err)); return; }
  }
  if (!isActive()) return;
  let slots = layout.slots.map((s) => ({ ...s }));

  const slotRow = (s, i) => html`<div class="layout-edit-row" data-i="${i}">
    <span class="layout-edit-n">${i + 1}</span>
    <input type="text" class="grow" data-f="label" maxlength="40" value="${s.label}" placeholder="Name of this connector, e.g. DMX out" aria-label="Connector ${i + 1} name">
    <select data-f="multi" aria-label="Connector ${i + 1} kind">
      <option value="" ${s.multi ? '' : 'selected'}>One connector</option>
      <option value="1" ${s.multi ? 'selected' : ''}>List with quantities</option>
    </select>
    <span class="reorder-move">
      <button class="btn ghost small" type="button" data-move="-1" ${i === 0 ? 'disabled' : ''} aria-label="Move up">↑</button>
      <button class="btn ghost small" type="button" data-move="1" ${i === slots.length - 1 ? 'disabled' : ''} aria-label="Move down">↓</button>
      <button class="btn ghost small" type="button" data-remove ${slots.length === 1 ? 'disabled' : ''} aria-label="Remove connector ${i + 1}">✕</button>
    </span>
  </div>`;

  // What an item of a sub-category with this layout gets on its form
  const paintPreview = () => {
    const shown = slots.filter((s) => s.label.trim()).map((s, i) => ({ id: s.id || `p${i}`, label: s.label.trim(), multi: s.multi }));
    mount($('#lay-preview', el), shown.length
      ? html`<div class="form-grid" data-item-fields><div class="field wide">${layoutBlock({ name: $('#lay-name', el).value.trim() || 'New layout', slots: shown })}</div></div>`
      : html`<div class="muted small-text">Name a connector to see it here.</div>`);
  };
  const paintSlots = () => { mount($('#lay-slots', el), html`${slots.map(slotRow)}`); paintPreview(); };

  mount(el, html`
    ${connectorDatalist()}
    <div class="crumbs"><a href="#/categories">Categories</a> / ${id ? layout.name : 'New connector layout'}</div>
    <div class="page-head"><div><h1>${id ? 'Edit connector layout' : 'New connector layout'}</h1>
      <div class="sub">A set of connector boxes for items that need their own — choose it for a sub-category on the Categories page and every item in it gets these boxes on its form, its item page, the inventory list and the hire sheets.</div></div></div>
    <div class="grid cols-2">
      <form id="lay-form" class="card" autocomplete="off">
        <div class="field"><label for="lay-name">Layout name *</label>
          <input id="lay-name" type="text" maxlength="40" required value="${layout.name}" placeholder="e.g. Lighting fixture"></div>
        ${id ? '' : html`<div class="field"><span class="lbl">Start from</span>
          <div class="actions">${PRESETS.map(([name], i) => html`<button class="btn ghost small" type="button" data-preset="${i}">${name}</button>`)}</div></div>`}
        <div class="field"><span class="lbl">Connectors</span>
          <div id="lay-slots" class="layout-edit-list"></div>
          <div><button class="btn secondary small" type="button" data-act="add">+ Add a connector</button></div>
          <span class="hint"><strong>One connector</strong> is a single box (Mains in: PowerCON). <strong>List with quantities</strong> takes as many lines as needed, each with a count (Outputs: 4 × 16A, 2 × 13A).</span></div>
        ${usedBy.length ? html`<div class="notice">Used by ${usedBy.map((u) => `${cap(u.category)} ${u.type}`).join(', ')}. Renaming a connector changes the box for every item; items keep what is already stored until they are next saved. Removing a connector removes its box (and its value, the next time an item is saved).</div>` : ''}
        <div id="lay-error"></div>
        <div class="form-actions">
          <button class="btn" type="submit">${id ? 'Save layout' : 'Create layout'}</button>
          <a class="btn ghost" href="#/categories">Cancel</a>
          ${id ? html`<button class="btn danger" type="button" data-act="delete" ${usedBy.length ? `disabled title="Used by ${plural(usedBy.length, 'sub-category', 'sub-categories')}"` : ''}>Delete layout</button>` : ''}
        </div>
      </form>
      <section class="card"><div class="card-head"><h2>Preview</h2><span class="muted small-text">How the boxes look on an item's form</span></div>
        <div id="lay-preview"></div></section>
    </div>`);
  paintSlots();

  // keep `slots` in step with what is typed, without redrawing (so typing never loses focus)
  el.oninput = (e) => {
    const row = e.target.closest('[data-i]');
    if (row && e.target.dataset.f === 'label') slots[Number(row.dataset.i)].label = e.target.value;
    paintPreview();
  };
  el.onchange = (e) => {
    const row = e.target.closest('[data-i]');
    if (row && e.target.dataset.f === 'multi') { slots[Number(row.dataset.i)].multi = !!e.target.value; paintPreview(); }
  };
  el.onclick = async (e) => {
    const row = e.target.closest('[data-i]');
    const i = row ? Number(row.dataset.i) : -1;
    const move = e.target.closest('[data-move]');
    if (move) {
      const j = i + Number(move.dataset.move);
      [slots[i], slots[j]] = [slots[j], slots[i]];
      paintSlots();
      $$('[data-move]', el).find((b) => b.closest('[data-i]')?.dataset.i === String(j) && b.dataset.move === move.dataset.move && !b.disabled)?.focus();
      return;
    }
    if (e.target.closest('[data-remove]')) { slots.splice(i, 1); paintSlots(); return; }
    const preset = e.target.closest('[data-preset]');
    if (preset) {
      const [name, list] = PRESETS[Number(preset.dataset.preset)];
      if (!$('#lay-name', el).value.trim()) $('#lay-name', el).value = name;
      slots = list.map(([label, multi]) => ({ label, multi: !!multi }));
      paintSlots();
      return;
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'add') {
      slots.push({ label: '', multi: false });
      paintSlots();
      $$('[data-f=label]', el).at(-1)?.focus();
    } else if (act === 'delete') {
      if (!confirm(`Delete the layout "${layout.name}"?`)) return;
      try { await api.del(`/api/layouts/${id}`); await loadMeta(); toast('Layout deleted', 'ok'); location.hash = '#/categories'; } catch (err) { toast(err.message, 'error', 5000); }
    }
  };
  el.onsubmit = async (e) => {
    e.preventDefault();
    const body = { name: $('#lay-name', el).value, slots: slots.map((s) => ({ id: s.id, label: s.label, multi: s.multi })) };
    try {
      const saved = id ? await api.put(`/api/layouts/${id}`, body) : await api.post('/api/layouts', body);
      await loadMeta();
      toast(id ? 'Layout saved' : `Layout "${saved.name}" created — now choose it for a sub-category`, 'ok', 5000);
      location.hash = '#/categories';
    } catch (err) { mount($('#lay-error', el), html`<div class="error-box" style="margin-top:12px">${err.message}</div>`); }
  };

  return { destroy() { el.oninput = null; el.onchange = null; el.onclick = null; el.onsubmit = null; } };
}
