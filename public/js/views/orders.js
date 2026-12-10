/* Supplier orders: a whole receipt entered at once. Each line is either stock
   (an existing product, or a new one described on the spot) or something not
   for stock, which becomes an expense. Tax and shipping, less any discount, are
   spread over the lines by price, so every product's cost includes its share.
   The server does the same sums and refuses an order whose lines do not add up
   to the receipt total; the form shows the same figures as you type. */

import {
  api, el, money, toCents, fromCents, openForm, confirmDialog, toast, reload, todayISO, prettyDate,
  dataTable, card, button, rangeControl, query, moneyOptions, EXPENSE_CATEGORIES, packLabel, packName, plural,
} from '../core.js';

/** Same rule as the server: shares by line price, to the cent, adding up exactly. */
function allocate(lineCents, extra) {
  const base = lineCents.reduce((t, c) => t + c, 0);
  const raw = lineCents.map((c) => (base > 0 ? (c / base) * extra : extra / (lineCents.length || 1)));
  const share = raw.map(Math.floor);
  let left = extra - share.reduce((t, c) => t + c, 0);
  const byRemainder = raw.map((r, i) => [r - share[i], i]).sort((a, b) => b[0] - a[0]);
  for (const [, i] of byRemainder) {
    if (left <= 0) break;
    share[i] += 1;
    left -= 1;
  }
  return lineCents.map((c, i) => c + share[i]);
}

const moneyBox = (value, attrs = {}) => {
  const input = el('input', { type: 'number', step: '0.01', min: '0', inputmode: 'decimal', ...attrs });
  input.value = value ? fromCents(value) : '';
  return { input, node: el('div', { class: 'money-input' }, input) };
};
const field = (label, control, hint) => el('label', { class: 'field' }, label, control, hint || null);

/** The lines, the totals and the check against the receipt, as one block. */
function linesBlock(products, existing) {
  const byName = new Map(products.map((p) => [p.name.toLowerCase(), p]));
  const productList = el('datalist', { id: 'order-products' },
    products.filter((p) => p.active).map((p) => el('option', { value: p.name }, packLabel(p))));
  const rowsNode = el('div', { class: 'order-lines' });
  const rows = [];

  const discount = moneyBox(existing?.discount_cents);
  const tax = moneyBox(existing?.tax_cents);
  const shipping = moneyBox(existing?.shipping_cents);
  const receiptTotal = moneyBox(existing?.total_cents, { name: 'receipt_total' });
  const subtotalText = el('strong');
  const totalText = el('strong');
  const check = el('div', { class: 'hint' });

  function stockRow(line = {}) {
    const name = el('input', { type: 'text', list: 'order-products', placeholder: 'Product (type to search, or a new name)', value: line.product_name || '' });
    const packs = el('input', { type: 'number', step: 'any', min: '0', inputmode: 'decimal', placeholder: 'Qty', value: line.packs ?? '' });
    const price = moneyBox(line.line_cents);
    const info = el('div', { class: 'hint' });
    // Shown only for a name that is not a product yet.
    const np = {
      pack_name: el('input', { type: 'text', placeholder: 'bottle, box, jar' }),
      pack_size: el('input', { type: 'number', step: 'any', min: '0', value: 1 }),
      unit: el('input', { type: 'text', placeholder: 'ml, piece' }),
      pack_price: moneyBox(0),
      category: el('input', { type: 'text', placeholder: 'Serum, mask…' }),
    };
    const newBox = el('div', { class: 'order-new-product', hidden: true },
      el('div', { class: 'hint', style: 'grid-column:1/-1' }, 'New product: how it comes and how you use it.'),
      field('Bought as', np.pack_name), field('Amount in each', np.pack_size), field('Used in', np.unit),
      field('Retail price per pack', np.pack_price.node, el('span', { class: 'hint' }, '0 if not sold')), field('Category', np.category));
    const remove = el('button', { class: 'ghost sm', type: 'button', title: 'Remove this line' }, '✕');
    const node = el('div', { class: 'order-line' },
      el('div', { class: 'order-line-main' },
        el('div', { class: 'grow' }, name, info),
        el('div', { class: 'qty' }, packs),
        el('div', { class: 'price' }, price.node),
        remove),
      newBox);
    const row = {
      kind: 'stock', node,
      product: () => byName.get(name.value.trim().toLowerCase()) || null,
      cents: () => toCents(price.input.value),
      show(landed) {
        const p = row.product();
        newBox.hidden = !!p || !name.value.trim();
        const n = Number(packs.value) || 0;
        const word = p ? plural(packName(p), n || 2) : 'packs';
        const each = n > 0 ? ` · ${money(landed / n)} each with tax and shipping` : '';
        info.textContent = p ? `${packLabel(p)}${n ? ` · ${n} ${word}` : ''}${each}` : name.value.trim() ? `New product${each}` : '';
      },
      collect() {
        const p = row.product();
        const base = { kind: 'stock', packs: Number(packs.value) || 0, line_cents: row.cents() };
        if (p) return { ...base, product_id: p.id };
        return {
          ...base,
          new_product: {
            name: name.value.trim(), pack_name: np.pack_name.value.trim(), pack_size: Number(np.pack_size.value) || 1,
            unit: np.unit.value.trim(), pack_price_cents: toCents(np.pack_price.input.value), category: np.category.value.trim(),
          },
        };
      },
    };
    remove.addEventListener('click', () => { node.remove(); rows.splice(rows.indexOf(row), 1); recalc(); });
    return row;
  }

  function expenseRow(line = {}) {
    const description = el('input', { type: 'text', placeholder: 'What it is, e.g. cotton pads', value: line.description || '' });
    const category = el('select', {}, EXPENSE_CATEGORIES.map((c) => el('option', { value: c }, c)));
    category.value = line.category || 'Supplies';
    const price = moneyBox(line.line_cents);
    const info = el('div', { class: 'hint' });
    const remove = el('button', { class: 'ghost sm', type: 'button', title: 'Remove this line' }, '✕');
    const node = el('div', { class: 'order-line' },
      el('div', { class: 'order-line-main' },
        el('div', { class: 'grow' }, description, info),
        el('div', { class: 'qty' }, category),
        el('div', { class: 'price' }, price.node),
        remove));
    const row = {
      kind: 'expense', node,
      cents: () => toCents(price.input.value),
      show(landed) { info.textContent = `Not for stock: an expense of ${money(landed)} with tax and shipping`; },
      collect: () => ({ kind: 'expense', description: description.value.trim(), category: category.value, line_cents: row.cents() }),
    };
    remove.addEventListener('click', () => { node.remove(); rows.splice(rows.indexOf(row), 1); recalc(); });
    return row;
  }

  const add = (row) => { rows.push(row); rowsNode.append(row.node); recalc(); return row; };

  function recalc() {
    const lineCents = rows.map((r) => r.cents());
    const extra = toCents(tax.input.value) + toCents(shipping.input.value) - toCents(discount.input.value);
    const landed = rows.length ? allocate(lineCents, extra) : [];
    rows.forEach((r, i) => r.show(landed[i]));
    const subtotal = lineCents.reduce((t, c) => t + c, 0);
    const total = subtotal + extra;
    subtotalText.textContent = money(subtotal);
    totalText.textContent = money(total);
    const stated = receiptTotal.input.value === '' ? null : toCents(receiptTotal.input.value);
    check.className = 'hint';
    if (stated === null) check.textContent = 'Enter the total printed on the receipt to check the lines against it.';
    else if (stated === total) check.textContent = '✓ Matches the receipt.';
    else {
      check.textContent = `Off by ${money(Math.abs(stated - total))}: the lines come to ${money(total)}. Check each line, the tax and the shipping.`;
      check.className = 'hint hint-warning';
    }
  }

  for (const l of existing?.lines || []) add(l.kind === 'expense' ? expenseRow(l) : stockRow(l));
  if (!rows.length) add(stockRow());

  const block = el('div', { class: 'order-block' },
    el('div', { class: 'order-line-head' },
      el('span', { class: 'grow' }, 'On the receipt'), el('span', { class: 'qty' }, 'Qty / category'),
      el('span', { class: 'price' }, 'Line total'), el('span', { style: 'width:34px' })),
    rowsNode, productList,
    el('div', { style: 'display:flex;gap:8px;margin-top:8px;flex-wrap:wrap' },
      el('button', { class: 'ghost sm', type: 'button', onclick: () => add(stockRow()).node.querySelector('input').focus() }, '+ Product line'),
      el('button', { class: 'ghost sm', type: 'button', onclick: () => add(expenseRow()).node.querySelector('input').focus() }, '+ Line not for stock')),
    el('div', { class: 'order-totals' },
      el('span', {}, 'Subtotal'), subtotalText,
      el('span', {}, 'Discount'), discount.node,
      el('span', {}, 'Tax'), tax.node,
      el('span', {}, 'Shipping'), shipping.node,
      el('span', {}, 'Total'), totalText,
      el('span', {}, 'Receipt total'), receiptTotal.node),
    check);
  // Enter in a line moves on rather than sending a half-entered order.
  block.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT') e.preventDefault();
  });
  block.addEventListener('input', recalc);
  block.addEventListener('change', recalc);
  recalc();

  return {
    node: block,
    collect: () => ({
      lines: rows.map((r) => r.collect()),
      discount_cents: toCents(discount.input.value),
      tax_cents: toCents(tax.input.value),
      shipping_cents: toCents(shipping.input.value),
      total_cents: receiptTotal.input.value === '' ? '' : toCents(receiptTotal.input.value),
    }),
  };
}

/** Photos or PDFs of the receipt: uploaded as soon as they are chosen, kept with the order on save. */
function photosBlock(existing) {
  const photos = [...(existing?.photos || [])];
  const list = el('div', { class: 'order-photos' });
  const status = el('span', { class: 'hint' });
  const picker = el('input', { type: 'file', accept: 'image/*,application/pdf', multiple: true, hidden: true });

  const draw = () => list.replaceChildren(...photos.map((p) => {
    const url = `/api/receipt-photos/${p.id}`;
    const preview = p.mime.startsWith('image/') && !/hei[cf]/.test(p.mime)
      ? el('img', { src: url, alt: 'Receipt photo' })
      : el('span', { class: 'order-photo-file' }, p.mime === 'application/pdf' ? 'PDF' : 'Photo');
    return el('div', { class: 'order-photo' },
      el('a', { href: url, target: '_blank', rel: 'noopener', title: 'Open full size' }, preview),
      el('button', {
        class: 'ghost sm', type: 'button',
        onclick: () => {
          photos.splice(photos.indexOf(p), 1);
          // A photo not yet saved with an order is deleted now; a saved one goes when the order is saved.
          if (!existing?.photos?.some((s) => s.id === p.id)) api(`/receipt-photos/${p.id}`, { method: 'DELETE' }).catch(() => {});
          list.dispatchEvent(new Event('change', { bubbles: true }));
          draw();
        },
      }, 'Remove'));
  }));

  picker.addEventListener('change', async () => {
    const files = [...picker.files];
    picker.value = '';
    for (const [i, file] of files.entries()) {
      status.textContent = `Uploading ${i + 1} of ${files.length}…`;
      try {
        const res = await fetch('/api/receipt-photos', {
          method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
        photos.push(data);
        draw();
      } catch (err) {
        toast(`${file.name}: ${err.message}`, 'err');
      }
    }
    status.textContent = '';
  });
  draw();

  return {
    node: el('div', { class: 'field' }, 'Receipt photos',
      list,
      el('div', { style: 'display:flex;gap:8px;align-items:center' },
        el('button', { class: 'ghost sm', type: 'button', onclick: () => picker.click() }, '+ Add a photo or PDF'), status),
      picker),
    collect: () => ({ photo_ids: photos.map((p) => p.id) }),
  };
}

export async function orderForm(existingId) {
  const [products, existing] = await Promise.all([
    api('/products'),
    existingId ? api(`/orders/${existingId}`) : null,
  ]);
  const suppliers = [...new Set(products.map((p) => p.supplier).filter(Boolean))].sort();

  openForm({
    title: existing ? `Order${existing.reference ? ` ${existing.reference}` : ''} — ${existing.supplier || 'supplier'}` : 'Receive an order',
    wide: true,
    values: existing || { order_date: todayISO(), payment_method: 'card' },
    submitLabel: existing ? 'Save order' : 'Receive order',
    fields: [
      { name: 'order_date', label: 'Date', type: 'date', required: true, span: 1 },
      {
        name: 'supplier', type: 'custom', span: 1,
        render(wrap, values) {
          const input = el('input', { type: 'text', name: 'supplier', list: 'order-suppliers', value: values.supplier || '' });
          wrap.append(field('Supplier', input), el('datalist', { id: 'order-suppliers' }, suppliers.map((s) => el('option', { value: s }))));
          return () => ({ supplier: input.value.trim() });
        },
      },
      { name: 'reference', label: 'Order or receipt #', type: 'text', span: 1 },
      { name: 'payment_method', label: 'Paid by', type: 'select', span: 1, options: moneyOptions },
      {
        name: 'lines', type: 'custom',
        render(wrap) {
          const block = linesBlock(products, existing);
          wrap.append(block.node);
          return block.collect;
        },
      },
      {
        name: 'photos', type: 'custom',
        render(wrap) {
          const block = photosBlock(existing);
          wrap.append(block.node);
          return block.collect;
        },
      },
      { name: 'note', label: 'Note', type: 'text' },
    ],
    onSubmit: async (data) => {
      const saved = await api(existing ? `/orders/${existing.id}` : '/orders', { method: existing ? 'PUT' : 'POST', body: data });
      toast(`${existing ? 'Saved' : 'Received'} order${saved.reference ? ` ${saved.reference}` : ''}: ${money(saved.total_cents)}`);
      reload();
    },
  });
}

/** The orders card on the Inventory page. */
export function ordersCard() {
  const body = el('div');
  const range = rangeControl('orders', load, 'year');

  async function load({ from, to }) {
    const rows = await api(`/orders?${query({ from, to })}`);
    body.replaceChildren(dataTable({
      columns: [
        { key: 'order_date', label: 'Date', render: (o) => prettyDate(o.order_date) },
        { key: 'supplier', label: 'Supplier', cls: 'wrap', render: (o) => o.supplier || '—' },
        { key: 'reference', label: 'Order #', render: (o) => o.reference || '—' },
        { key: 'line_count', label: 'Lines', align: 'num' },
        { key: 'photo_count', label: 'Photos', align: 'num', render: (o) => o.photo_count || '—' },
        { key: 'total_cents', label: 'Total', align: 'num', render: (o) => money(o.total_cents) },
        {
          key: 'actions', label: '',
          render: (o) => el('span', { style: 'display:flex;gap:4px' },
            button('Open', () => orderForm(o.id), 'link'),
            button('Delete', async () => {
              if (!(await confirmDialog(`Delete this order from ${o.supplier || 'the supplier'}? Its stock comes back out, its expenses are removed, and its photos are deleted.`))) return;
              await api(`/orders/${o.id}`, { method: 'DELETE' });
              toast('Order deleted');
              reload();
            }, 'link')),
        },
      ],
      rows,
      empty: 'No supplier orders in this period. Use Receive an order to enter a receipt.',
    }));
  }
  load(range.value);
  return card('Supplier orders', el('div', { class: 'filters' }, range.node), body);
}
