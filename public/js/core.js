/* Small shared layer: DOM building, money/date handling, API access, and the
   modal form + table widgets every view is assembled from. */

/* --------------------------------------------------------------------- DOM */

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  append(node, children);
  return node;
}

function append(node, children) {
  for (const child of children.flat(4)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

export const frag = (...children) => {
  const f = document.createDocumentFragment();
  append(f, children);
  return f;
};

export const clear = (node) => {
  while (node.firstChild) node.firstChild.remove();
  return node;
};

/* ------------------------------------------------------------------- money */

const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const USD0 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

export const money = (cents) => USD.format((Number(cents) || 0) / 100);

/* ------------------------------------------------------------ packs */

// Measures read the same for any amount: "1 ml", "10 ml".
const MEASURES = new Set(['ml', 'l', 'g', 'kg', 'mg', 'oz', 'fl oz', 'cc', 'each']);

/** "bottle" → "bottles", "box" → "boxes"; measures such as ml stay as they are. */
export function plural(word, n) {
  if (Math.abs(n) === 1 || !word || MEASURES.has(word.toLowerCase())) return word;
  if (/(s|x|z|ch|sh)$/i.test(word)) return `${word}es`;
  if (/[^aeiou]y$/i.test(word)) return `${word.slice(0, -1)}ies`;
  return `${word}s`;
}

const tidy = (n) => Number((Math.round(n * 100) / 100).toFixed(2));

/** What a product comes in: "bottle" for a 500 ml bottle, its unit when it is one per pack. */
export const packName = (p) => (p.pack_size > 1 ? p.pack_name || 'pack' : p.pack_name || p.unit);

/** "bottle of 500 ml", "box of 10 pieces", or "tube" for one per pack. */
export const packLabel = (p) => (p.pack_size > 1
  ? `${packName(p)} of ${tidy(p.pack_size)} ${plural(p.unit, p.pack_size)}`
  : packName(p));

/**
 * An amount in a product's usage unit, read the way it is counted: whole packs
 * and what is left over, "2 bottles + 380 ml". Used for stock on hand and for
 * movements alike; a sale of one bottle reads "1 bottle", a use "10 ml".
 */
export function stockText(p, units) {
  const size = p.pack_size || 1;
  const sign = units < 0 ? '−' : '';
  const abs = Math.abs(units);
  if (size === 1) return `${sign}${tidy(abs)} ${plural(packName(p), abs)}`;
  const full = Math.floor(abs / size + 1e-9);
  const rest = tidy(abs - full * size);
  const parts = [];
  if (full) parts.push(`${full} ${plural(packName(p), full)}`);
  if (rest) parts.push(`${rest} ${plural(p.unit, rest)}`);
  return sign + (parts.join(' + ') || `0 ${plural(packName(p), 0)}`);
}

/** Compact form for axis ticks and large tile values: $1.2K, $3.4M. */
export function moneyShort(cents) {
  const dollars = (Number(cents) || 0) / 100;
  const abs = Math.abs(dollars);
  if (abs >= 1_000_000) return `${dollars < 0 ? '-' : ''}$${(abs / 1_000_000).toFixed(abs >= 10_000_000 ? 0 : 1)}M`;
  if (abs >= 10_000) return `${dollars < 0 ? '-' : ''}$${(abs / 1000).toFixed(abs >= 100_000 ? 0 : 1)}K`;
  return USD0.format(dollars);
}

export function toCents(value) {
  if (value === '' || value === null || value === undefined) return 0;
  const n = Number(String(value).replace(/[$,\s]/g, ''));
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

export const fromCents = (cents) => ((Number(cents) || 0) / 100).toFixed(2);

export const pct = (n) => `${(Number(n) || 0).toFixed(1)}%`;

/* -------------------------------------------------------------------- dates */

/** Local calendar date, not UTC — a 9pm appointment must not land on tomorrow. */
export function todayISO(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export const monthStart = (iso = todayISO()) => `${iso.slice(0, 7)}-01`;
export const yearStart = (iso = todayISO()) => `${iso.slice(0, 4)}-01-01`;

export function prettyDate(iso) {
  if (!iso) return '—';
  const [y, m, d] = iso.split('-').map(Number);
  if (!y) return iso;
  return new Date(y, (m || 1) - 1, d || 1).toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric',
  });
}

export function prettyMonth(ym) {
  const [y, m] = ym.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
}

export function daysBetween(a, b) {
  return Math.round((new Date(`${b}T00:00:00`) - new Date(`${a}T00:00:00`)) / 86_400_000);
}

export const titleCase = (s) =>
  String(s || '').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

/* --------------------------------------------------------------------- API */

export async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // A dropped or expired session should land on the sign-in page, not an error card.
  if (res.status === 401) {
    location.replace('/login');
    throw new Error('Signed out');
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) throw new Error(data?.error || `${res.status} ${res.statusText}`);
  return data;
}

/* ------------------------------------------------------------------ toasts */

export function toast(message, kind = 'ok') {
  const node = el('div', { class: kind === 'err' ? 'toast err' : 'toast' }, message);
  document.getElementById('toasts').append(node);
  setTimeout(() => {
    node.style.opacity = '0';
    node.style.transition = 'opacity .3s';
    setTimeout(() => node.remove(), 300);
  }, kind === 'err' ? 6000 : 2800);
}

/* ------------------------------------------------------------------ modals */

/**
 * A modal over the page. Clicking outside it does nothing: a stray click must
 * never close it. Escape dismisses it, except that a `protect`ed one (every
 * form) that has been edited asks first. Its Close and Cancel buttons are a
 * deliberate choice, so they close straight away.
 */
function openModal(buildBody, { title, wide = false, compact = false, onClose, protect = false } = {}) {
  const root = document.getElementById('modal-root');
  let closed = false;
  let edited = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clear(root);
    document.removeEventListener('keydown', onKey);
    onClose?.();
  };

  const keepEditing = el('button', { class: 'ghost sm', type: 'button' }, 'Keep editing');
  const discard = el('button', { class: 'danger sm', type: 'button', onclick: close }, 'Discard');
  const unsaved = el('div', { class: 'unsaved-bar', hidden: true, role: 'alert' },
    el('span', {}, 'You have unsaved changes.'), keepEditing, discard);
  keepEditing.addEventListener('click', () => { unsaved.hidden = true; });

  /** Escape: close, unless that would lose edits. */
  const dismiss = () => {
    if (!(protect && edited)) return close();
    unsaved.hidden = false;
    keepEditing.focus();
  };
  const onKey = (e) => { if (e.key === 'Escape') dismiss(); };

  const body = buildBody(close);
  const modal = el('div', { class: ['modal', wide ? 'wide' : '', compact ? 'compact' : ''].join(' ').trim() },
    el('div', { class: 'modal-head' },
      el('h2', {}, title),
      el('button', { class: 'ghost sm', type: 'button', onclick: close }, 'Close')),
    body,
    unsaved);
  // Setting a value from code fires no event, so only real typing and picking count.
  for (const type of ['input', 'change']) {
    modal.addEventListener(type, (e) => { if (e.target !== keepEditing && e.target !== discard) edited = true; });
  }
  // No click handler: clicking outside the modal never closes it.
  const scrim = el('div', { class: 'scrim' }, modal);

  clear(root).append(scrim);
  document.addEventListener('keydown', onKey);
  // On a touch screen, focusing a field would throw the keyboard up over the form at once.
  if (!matchMedia('(pointer: coarse)').matches) modal.querySelector('input, select, textarea, button:not(.ghost)')?.focus();
  return close;
}

export function confirmDialog(message, { confirmLabel = 'Delete', danger = true } = {}) {
  return new Promise((resolve) => {
    let answered = false;
    const answer = (value, close) => { answered = true; close(); resolve(value); };
    openModal(
      (close) => el('div', {},
        el('p', {}, message),
        el('div', { class: 'modal-foot' },
          el('button', { class: 'ghost', type: 'button', onclick: () => answer(false, close) }, 'Cancel'),
          el('button', { class: danger ? 'danger' : '', type: 'button', onclick: () => answer(true, close) }, confirmLabel))),
      // Dismissing with Escape counts as "no".
      { title: 'Please confirm', compact: true, onClose: () => { if (!answered) resolve(false); } }
    );
  });
}

/**
 * Field spec: { name, label, type, options, required, hint, span, step, placeholder, readonly }
 * type: text | textarea | date | money | number | select | checkbox | custom | note
 * A `money` field's name ends in `_cents`; the input shows dollars and the
 * collected value is integer cents, so the server only ever sees cents.
 */
export function openForm({ title, fields, values = {}, submitLabel = 'Save', onSubmit, wide = false, footer }) {
  openModal((close) => {
    const grid = el('div', { class: 'modal-grid' });
    const collectors = [];

    for (const f of fields) {
      if (!f) continue;
      if (f.type === 'note') {
        grid.append(el('div', { class: f.warning ? 'fieldset-note note-warning' : 'fieldset-note' }, f.label));
        continue;
      }
      const { node, collect } = buildField(f, values);
      if (f.span !== 1) node.classList.add('span2');
      if (f.span === 1) node.classList.remove('span2');
      grid.append(node);
      collectors.push(collect);
    }

    const error = el('div', { class: 'form-error', style: 'display:none' });
    const save = el('button', { type: 'submit' }, submitLabel);
    const form = el('form', {
      onsubmit: async (e) => {
        e.preventDefault();
        error.style.display = 'none';
        const data = {};
        for (const collect of collectors) Object.assign(data, collect());
        save.disabled = true;
        try {
          await onSubmit(data);
          close();
        } catch (err) {
          error.textContent = err.message;
          error.style.display = 'block';
        } finally {
          save.disabled = false;
        }
      },
    }, grid, error,
      el('div', { class: 'modal-foot' },
        footer,
        el('button', { class: 'ghost', type: 'button', onclick: close }, 'Cancel'),
        save));
    return form;
  }, { title, wide, protect: true });
}

function buildField(f, values) {
  const raw = values[f.name];
  const span = f.span === 1 ? '' : 'span2';

  if (f.type === 'custom') {
    const wrap = el('div', { class: span });
    const collect = f.render(wrap, values) || (() => ({}));
    return { node: wrap, collect };
  }

  if (f.type === 'checkbox') {
    const input = el('input', { type: 'checkbox', name: f.name });
    input.checked = raw === undefined ? f.default !== false : !!Number(raw);
    return {
      node: el('label', { class: `field checkline ${span}` }, input, f.label),
      collect: () => ({ [f.name]: input.checked ? 1 : 0 }),
    };
  }

  let input;
  if (f.type === 'select') {
    input = el('select', { name: f.name, required: f.required });
    for (const opt of f.options || []) {
      const o = el('option', { value: opt.value ?? '' }, opt.label);
      input.append(o);
    }
    input.value = raw ?? f.default ?? '';
    if (f.onchange) input.addEventListener('change', f.onchange);
  } else if (f.type === 'textarea') {
    input = el('textarea', { name: f.name, rows: f.rows || 3, placeholder: f.placeholder });
    input.value = raw ?? '';
  } else {
    const type = f.type === 'money' || f.type === 'number' ? 'number'
      : f.type === 'date' ? 'date'
      : f.type === 'password' ? 'password'
      : 'text';
    input = el('input', {
      type,
      name: f.name,
      required: f.required,
      placeholder: f.placeholder,
      readonly: f.readonly,
      step: f.type === 'money' ? '0.01' : f.step,
      // Money is never negative; a typed minus sign is caught before it is sent.
      min: f.min ?? (f.type === 'money' ? '0' : undefined),
      inputmode: type === 'number' ? 'decimal' : undefined,
    });
    input.value = f.type === 'money' ? (raw === undefined || raw === null ? '' : fromCents(raw)) : (raw ?? f.default ?? '');
  }

  const control = f.type === 'money' ? el('div', { class: 'money-input' }, input) : input;
  const node = el('label', { class: `field ${span}` },
    f.label,
    control,
    f.hint ? el('span', { class: 'hint' }, f.hint) : null);

  const collect = () => {
    const v = input.value;
    if (f.type === 'money') return { [f.name]: toCents(v) };
    if (f.type === 'number') return { [f.name]: v === '' ? 0 : Number(v) };
    return { [f.name]: v };
  };
  return { node, collect, input };
}

/* ------------------------------------------------------------------ tables */

/**
 * columns: { key, label, render(row), align: 'num', cls, foot }
 * `foot` on any column renders a totals row.
 */
export function dataTable({ columns, rows, empty = 'Nothing recorded yet.', onRow, footer }) {
  if (!rows.length) return el('div', { class: 'empty' }, empty);

  const head = el('tr', {}, columns.map((c) =>
    el('th', { class: [c.align === 'num' ? 'num' : '', c.cls || ''].join(' ').trim() || null }, c.label)));

  const body = rows.map((row) => {
    const tr = el('tr', { class: onRow ? 'clickable' : null }, columns.map((c) => {
      const content = c.render ? c.render(row) : row[c.key];
      return el('td', {
        class: [c.align === 'num' ? 'num' : '', c.cls || '', c.label ? '' : 'nolabel'].join(' ').trim() || null,
        dataset: { label: c.label || '' },
      }, content === null || content === undefined || content === '' ? '—' : content);
    }));
    if (onRow) {
      tr.addEventListener('click', (e) => {
        if (e.target.closest('button, a')) return;
        onRow(row);
      });
    }
    return tr;
  });

  const hasFoot = footer || columns.some((c) => c.foot);
  const foot = hasFoot
    ? el('tfoot', {}, el('tr', {}, columns.map((c, i) =>
        el('td', {
          class: [c.align === 'num' ? 'num' : '', c.foot || i === 0 ? '' : 'empty-foot'].join(' ').trim() || null,
          dataset: { label: i === 0 ? '' : c.label || '' },
        }, c.foot ? c.foot(rows) : i === 0 ? (footer ?? 'Total') : ''))))
    : null;

  return el('div', { class: 'table-wrap' },
    el('table', { class: 'data' }, el('thead', {}, head), el('tbody', {}, body), foot));
}

export const sum = (rows, pick) => rows.reduce((t, r) => t + (Number(pick(r)) || 0), 0);

/* ------------------------------------------------------------------- misc */

export const tile = ({ label, value, foot, hero = false, status }) =>
  el('div', { class: hero ? 'tile hero' : 'tile' },
    el('div', { class: 'label' }, label),
    el('div', { class: 'value' }, value),
    foot ? el('div', { class: 'foot' }, status ? pill(foot, status) : foot) : null);

export const pill = (text, kind = 'muted') =>
  el('span', { class: `pill ${kind}` }, el('span', { class: 'dot' }), text);

export const card = (titleOrNull, ...children) =>
  el('div', { class: 'card' },
    titleOrNull ? el('div', { class: 'card-head' }, el('h2', {}, titleOrNull)) : null,
    ...children);

export const pageHead = (title, sub, ...actions) =>
  el('div', { class: 'page-head' },
    el('div', {}, el('h1', {}, title), sub ? el('div', { class: 'sub' }, sub) : null),
    actions.length ? el('div', { class: 'actions' }, ...actions) : null);

export const button = (label, onclick, cls = '') =>
  el('button', { type: 'button', class: cls, onclick }, label);

export const clientName = (c) => `${c.first_name} ${c.last_name}`.trim();

export const PAYMENT_METHODS = ['cash', 'card', 'check', 'venmo', 'zelle', 'gift_certificate', 'other'];

export const paymentOptions = PAYMENT_METHODS.map((m) => ({ value: m, label: titleCase(m) }));
/** Ways money actually changes hands: everything but a gift card. */
export const moneyOptions = paymentOptions.filter((o) => o.value !== 'gift_certificate');

/** A gift card past its expiry date can still be used; this says so. Empty otherwise. */
export const expiredNote = (card) => (card?.expires_on && card.expires_on < todayISO()
  ? `Expired ${prettyDate(card.expires_on)}. Check before accepting it.` : '');

/** Re-run the current route so a view reflects data it just changed. */
export const reload = () => window.dispatchEvent(new Event('br:refresh'));

/**
 * Date-range control shared by the reporting views. Remembers the choice per
 * `key` in the URL hash-free way (sessionStorage) so navigating away and back
 * keeps the period the user was looking at.
 */
export function rangeControl(key, onChange, defaultPreset = 'month') {
  const saved = JSON.parse(sessionStorage.getItem(`br-range-${key}`) || 'null');

  const presets = {
    today: () => ({ from: todayISO(), to: todayISO() }),
    week: () => ({ from: todayISO(-6), to: todayISO() }),
    month: () => ({ from: monthStart(), to: todayISO() }),
    last30: () => ({ from: todayISO(-29), to: todayISO() }),
    year: () => ({ from: yearStart(), to: todayISO() }),
    all: () => ({ from: '', to: '' }),
  };
  const labels = { today: 'Today', week: '7 days', month: 'Month', last30: '30 days', year: 'Year', all: 'All' };
  const state = saved || { ...presets[defaultPreset](), preset: defaultPreset };

  const fromInput = el('input', { type: 'date', value: state.from });
  const toInput = el('input', { type: 'date', value: state.to });

  const persist = () => sessionStorage.setItem(`br-range-${key}`, JSON.stringify(state));
  const emit = () => { persist(); onChange({ from: state.from, to: state.to }); };

  const buttons = Object.keys(presets).map((name) =>
    el('button', {
      type: 'button',
      class: state.preset === name ? 'on' : '',
      onclick: () => {
        Object.assign(state, presets[name](), { preset: name });
        fromInput.value = state.from;
        toInput.value = state.to;
        for (const b of seg.children) b.classList.toggle('on', b.dataset.name === name);
        emit();
      },
      dataset: { name },
    }, labels[name]));
  const seg = el('div', { class: 'seg' }, buttons);

  const onManual = () => {
    state.from = fromInput.value;
    state.to = toInput.value;
    state.preset = 'custom';
    for (const b of seg.children) b.classList.remove('on');
    emit();
  };
  fromInput.addEventListener('change', onManual);
  toInput.addEventListener('change', onManual);

  const node = el('div', { class: 'filters' },
    seg,
    el('label', { class: 'field' }, 'From', fromInput),
    el('label', { class: 'field' }, 'To', toInput));

  return { node, get value() { return { from: state.from, to: state.to }; } };
}

export const query = (params) =>
  Object.entries(params)
    .filter(([, v]) => v !== '' && v !== null && v !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');

/** CSV downloads offered on the Accounting and Setup pages. */
export const EXPORTS = {
  clients: 'Clients',
  services: 'Services',
  products: 'Products',
  'inventory-tx': 'Stock movements',
  'gift-certificates': 'Gift cards',
  'account-tx': 'Pre-paid accounts',
  expenses: 'Expenses',
};

export { EXPENSE_CATEGORIES } from './categories.js';
