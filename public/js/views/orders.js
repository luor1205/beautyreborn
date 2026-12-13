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
  const options = (id, values) => el('datalist', { id }, values.map((v) => el('option', { value: v })));
  const seen = (key, extra) => [...new Set([...extra, ...products.map((p) => p[key]).filter(Boolean)])].sort();
  const productList = el('div', { hidden: true },
    el('datalist', { id: 'order-products' },
      products.filter((p) => p.active).map((p) => el('option', { value: p.name }, packLabel(p)))),
    options('order-pack-names', seen('pack_name', ['bottle', 'box', 'jar', 'tube', 'pack', 'bag'])),
    options('order-units', seen('unit', ['ml', 'g', 'oz', 'piece'])),
    options('order-categories', seen('category', [])));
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
    const d = line.new_product || {};
    const np = {
      pack_name: el('input', { type: 'text', list: 'order-pack-names', placeholder: 'bottle, box, jar', value: d.pack_name || '', 'aria-label': 'Bought as' }),
      pack_size: el('input', { type: 'number', step: 'any', min: '0', value: d.pack_size || 1, 'aria-label': 'Amount in each' }),
      unit: el('input', { type: 'text', list: 'order-units', placeholder: 'ml, piece', value: d.unit || '', 'aria-label': 'Unit used in treatments' }),
      category: el('input', { type: 'text', list: 'order-categories', placeholder: 'Serum, Mask…', value: d.category || '', 'aria-label': 'Category' }),
      pack_price: moneyBox(0, { 'aria-label': 'Retail price' }),
    };
    // "Each bottle contains", "Retail price per bottle": follows what it is bought as.
    const eachWord = el('span'), perWord = el('span');
    const sayPack = () => { const w = np.pack_name.value.trim() || 'pack'; eachWord.textContent = w; perWord.textContent = w; };
    np.pack_name.addEventListener('input', sayPack);
    sayPack();
    const newBox = el('div', { class: 'order-new-product', hidden: true },
      el('div', { class: 'order-np-title' }, 'New product: how it comes and how you use it'),
      el('div', { class: 'order-np-row' },
        el('span', { class: 'np-pair' }, 'Bought as', np.pack_name),
        el('span', { class: 'np-pair' }, el('span', {}, 'Each ', eachWord, ' contains'), np.pack_size, np.unit)),
      el('div', { class: 'order-np-row' },
        el('span', { class: 'np-pair' }, 'Category', np.category),
        el('span', { class: 'np-pair' }, el('span', {}, 'Retail price per ', perWord), np.pack_price.node,
          el('span', { class: 'hint' }, '0 if not sold'))));
    const remove = el('button', { class: 'ghost sm', type: 'button', title: 'Remove this line' }, '✕');
    const toExpense = el('button', { class: 'link sm', type: 'button' }, 'Not for stock? Make it an expense');
    const node = el('div', { class: 'order-line' },
      el('div', { class: 'order-line-main' },
        el('div', { class: 'grow' }, name, el('div', { class: 'order-line-info' }, info, toExpense)),
        el('div', { class: 'qty' }, packs),
        el('div', { class: 'price' }, price.node),
        remove),
      newBox);
    const row = {
      kind: 'stock', node,
      // What the receipt reader read this line as, saved so the same item is recognised next time.
      readAs: line.read_as || '',
      product: () => byName.get(name.value.trim().toLowerCase()) || null,
      cents: () => toCents(price.input.value),
      show(landed) {
        const p = row.product();
        newBox.hidden = !!p || !name.value.trim();
        const n = Number(packs.value) || 0;
        const word = p ? plural(packName(p), n || 2) : 'packs';
        const each = n > 0 ? ` · ${money(landed / n)} each with tax and shipping` : '';
        const again = line.remembered && p ? ' · as last time' : '';
        info.textContent = p ? `${packLabel(p)}${n ? ` · ${n} ${word}` : ''}${each}${again}` : name.value.trim() ? `New product${each}` : '';
      },
      collect() {
        const p = row.product();
        const base = { kind: 'stock', packs: Number(packs.value) || 0, line_cents: row.cents(), read_as: row.readAs };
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
    toExpense.addEventListener('click', () => swap(row, expenseRow({ description: name.value.trim(), line_cents: row.cents(), read_as: row.readAs })));
    return row;
  }

  function expenseRow(line = {}) {
    const description = el('input', { type: 'text', placeholder: 'What it is, e.g. cotton pads', value: line.description || '' });
    const category = el('select', {}, EXPENSE_CATEGORIES.map((c) => el('option', { value: c }, c)));
    category.value = EXPENSE_CATEGORIES.includes(line.category) ? line.category : 'Supplies';
    const price = moneyBox(line.line_cents);
    const info = el('div', { class: 'hint' });
    const remove = el('button', { class: 'ghost sm', type: 'button', title: 'Remove this line' }, '✕');
    const toStock = el('button', { class: 'link sm', type: 'button' }, 'Keep track of it? Make it stock');
    const node = el('div', { class: 'order-line' },
      el('div', { class: 'order-line-main' },
        el('div', { class: 'grow' }, description, el('div', { class: 'order-line-info' }, info, toStock)),
        el('div', { class: 'qty' }, category),
        el('div', { class: 'price' }, price.node),
        remove));
    const row = {
      kind: 'expense', node,
      readAs: line.read_as || '',
      cents: () => toCents(price.input.value),
      show(landed) {
        info.textContent = `Not for stock${line.remembered ? ' (as last time)' : ''}: an expense of ${money(landed)} with tax and shipping`;
      },
      collect: () => ({ kind: 'expense', description: description.value.trim(), category: category.value, line_cents: row.cents(), read_as: row.readAs }),
    };
    remove.addEventListener('click', () => { node.remove(); rows.splice(rows.indexOf(row), 1); recalc(); });
    toStock.addEventListener('click', () => {
      const next = swap(row, stockRow({ product_name: description.value.trim(), packs: 1, line_cents: row.cents(), read_as: row.readAs }));
      next.node.querySelector('.qty input').select();
    });
    return row;
  }

  const add = (row) => { rows.push(row); rowsNode.append(row.node); recalc(); return row; };
  /** Turns a line into the other kind in place, keeping its name and amount. */
  const swap = (from, to) => {
    from.node.replaceWith(to.node);
    rows[rows.indexOf(from)] = to;
    recalc();
    return to;
  };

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

  const setMoney = (box, cents) => { box.input.value = cents ? fromCents(cents) : ''; };

  /** Replaces the lines and totals with what was read off a receipt. */
  function fill(reading) {
    const byId = new Map(products.map((p) => [p.id, p]));
    for (const r of rows.splice(0)) r.node.remove();
    for (const l of reading.lines) {
      const known = l.kind === 'stock' && byId.get(l.product_id);
      const memo = { read_as: l.description, remembered: !!l.remembered };
      if (l.kind === 'expense') add(expenseRow({ ...memo, description: l.description, category: l.category, line_cents: l.line_total_cents }));
      else {
        add(stockRow({
          ...memo,
          product_name: known ? known.name : l.description,
          packs: l.quantity || 1,
          line_cents: l.line_total_cents,
          new_product: known ? null : { pack_name: l.pack_name, pack_size: l.pack_size || 1, unit: l.unit, category: l.category },
        }));
      }
    }
    if (!rows.length) add(stockRow());
    setMoney(discount, reading.discount_cents);
    setMoney(tax, reading.tax_cents);
    setMoney(shipping, reading.shipping_cents);
    setMoney(receiptTotal, reading.total_cents);
    recalc();
  }

  return {
    node: block,
    fill,
    collect: () => ({
      lines: rows.map((r) => r.collect()),
      discount_cents: toCents(discount.input.value),
      tax_cents: toCents(tax.input.value),
      shipping_cents: toCents(shipping.input.value),
      total_cents: receiptTotal.input.value === '' ? '' : toCents(receiptTotal.input.value),
    }),
  };
}

/** A phone photo shrunk to at most 2400 px as a JPEG: still sharp enough to read, a fraction of the size. */
async function shrink(file) {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 2400 / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && file.size < 1.5e6) return file;
    const canvas = el('canvas', { width: Math.round(bitmap.width * scale), height: Math.round(bitmap.height * scale) });
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
    return blob && blob.size < file.size ? blob : file;
  } catch {
    return file;
  }
}

const READABLE = /^(image\/(jpeg|png|webp|gif)|application\/pdf)$/;

/**
 * Photos or PDFs of the receipt: uploaded as soon as they are chosen, kept with
 * the order on save. With a receipt reader set up, each can fill in the order.
 */
function photosBlock(existing, { canRead, onRead }) {
  const photos = [...(existing?.photos || [])];
  const list = el('div', { class: 'order-photos' });
  const status = el('span', { class: 'hint' });
  const readNote = el('div', { class: 'hint' });
  let reading = false;

  async function read(photo) {
    if (reading) return;
    reading = true;
    const started = Date.now();
    const clock = el('span', { class: 'order-reading-clock' }, '0 s');
    const detail = el('div', { class: 'hint' }, 'Finding the supplier, each item and the totals. This usually takes 15–45 seconds; the lines below fill in when it is done.');
    readNote.className = 'order-reading';
    readNote.setAttribute('role', 'status');
    readNote.replaceChildren(
      el('div', { class: 'order-reading-head' }, el('span', { class: 'spinner', 'aria-hidden': 'true' }), el('strong', {}, 'Reading the receipt…'), clock),
      detail);
    const tick = setInterval(() => {
      const secs = Math.round((Date.now() - started) / 1000);
      clock.textContent = `${secs} s`;
      if (secs === 50) detail.textContent = 'Still reading: long or hard-to-read receipts can take up to two minutes. Keep this open.';
    }, 1000);
    onRead.busy?.(true);
    list.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    try {
      const result = await api(`/receipt-photos/${photo.id}/read`, { method: 'POST' });
      onRead(result);
      const n = result.lines?.length || 0;
      readNote.className = 'order-read-done';
      readNote.replaceChildren(
        el('div', {}, el('strong', {}, `✓ Filled in ${n} ${n === 1 ? 'line' : 'lines'} from the receipt.`),
          ' Check each line, quantity and price against it before receiving.'),
        result.notes ? el('div', { class: 'hint hint-warning' }, `To check: ${result.notes}`) : '');
    } catch (err) {
      readNote.className = 'hint hint-warning';
      readNote.textContent = `Could not read the receipt: ${err.message}`;
    } finally {
      clearInterval(tick);
      reading = false;
      onRead.busy?.(false);
      list.querySelectorAll('button').forEach((b) => { b.disabled = false; });
    }
  }
  const picker = el('input', { type: 'file', accept: 'image/*,application/pdf', multiple: true, hidden: true });

  const draw = () => list.replaceChildren(...photos.map((p) => {
    const url = `/api/receipt-photos/${p.id}`;
    const preview = p.mime.startsWith('image/') && !/hei[cf]/.test(p.mime)
      ? el('img', { src: url, alt: 'Receipt photo' })
      : el('span', { class: 'order-photo-file' }, p.mime === 'application/pdf' ? 'PDF' : 'Photo');
    return el('div', { class: 'order-photo' },
      el('a', { href: url, target: '_blank', rel: 'noopener', title: 'Open full size' }, preview),
      canRead && READABLE.test(p.mime) ? el('button', { class: 'sm', type: 'button', onclick: () => read(p) }, 'Read this receipt') : null,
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
        const body = await shrink(file);
        const res = await fetch('/api/receipt-photos', {
          method: 'POST', headers: { 'Content-Type': body.type || 'application/octet-stream' }, body,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
        photos.push(data);
        draw();
        // One new readable receipt on an order with nothing entered yet: read it straight away.
        if (canRead && files.length === 1 && READABLE.test(data.mime) && onRead.isBlank()) read(data);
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
      readNote,
      canRead ? null : el('div', { class: 'hint' },
        'To fill in an order from its receipt photo automatically, set up receipt reading (see the README).'),
      picker),
    collect: () => ({ photo_ids: photos.map((p) => p.id) }),
  };
}

export async function orderForm(existingId) {
  const [products, existing, reader, allOrders] = await Promise.all([
    api('/products'),
    existingId ? api(`/orders/${existingId}`) : null,
    api('/receipt-reader').catch(() => ({ available: false })),
    api(`/orders?${query(ALL_TIME)}`).catch(() => []),
  ]);
  let lines = null;
  const modalInput = (name) => document.querySelector(`#modal-root [name="${name}"]`);
  const onRead = (reading) => {
    // The header only where it is still empty or untouched; the lines always.
    const supplier = modalInput('supplier');
    if (reading.supplier && !supplier.value.trim()) supplier.value = reading.supplier;
    const reference = modalInput('reference');
    if (reading.reference && !reference.value.trim()) reference.value = reading.reference;
    if (/^\d{4}-\d{2}-\d{2}$/.test(reading.order_date) && !existing) modalInput('order_date').value = reading.order_date;
    lines.fill(reading);
    supplier.dispatchEvent(new Event('input', { bubbles: true }));
    modalInput('order_date').dispatchEvent(new Event('change', { bubbles: true }));
  };
  onRead.busy = (on) => lines.node.classList.toggle('is-reading', on);
  onRead.isBlank = () => !lines.collect().lines.some((l) => l.line_cents || l.product_id || l.new_product?.name || l.description);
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
        name: 'photos', type: 'custom',
        render(wrap) {
          const block = photosBlock(existing, { canRead: reader.available, onRead });
          wrap.append(block.node);
          return block.collect;
        },
      },
      {
        name: 'lines', type: 'custom',
        render(wrap) {
          lines = linesBlock(products, existing);
          wrap.append(lines.node);
          return lines.collect;
        },
      },
      { name: 'note', label: 'Note', type: 'text' },
    ],
    onSubmit: async (data) => {
      const saved = await api(existing ? `/orders/${existing.id}` : '/orders', { method: existing ? 'PUT' : 'POST', body: data });
      const widened = showInOrdersList(saved.order_date);
      toast(`${existing ? 'Saved' : 'Received'} order${saved.reference ? ` ${saved.reference}` : ''}: ${money(saved.total_cents)}`
        + (widened ? `, dated ${prettyDate(saved.order_date)}. Supplier orders now shows all dates.` : ''));
      reload();
    },
  });
  watchHeader(existing, allOrders);
}

const ALL_TIME = { from: '1900-01-01', to: '2999-12-31' };

/** A note under a field of the open form, created on first use. */
function noteUnder(input) {
  const wrap = input.closest('label, .field') || input.parentElement;
  let note = wrap.querySelector(':scope > .order-header-note');
  if (!note) {
    note = el('div', { class: 'hint hint-warning order-header-note', hidden: true });
    wrap.append(note);
  }
  return note;
}

/**
 * Says when the date is far from today (a receipt from last year lands in last
 * year's books) and when the order number is already entered for that supplier.
 */
function watchHeader(existing, allOrders) {
  const input = (name) => document.querySelector(`#modal-root [name="${name}"]`);
  const date = input('order_date'), supplier = input('supplier'), reference = input('reference');
  if (!date || !supplier || !reference) return;
  const dateNote = noteUnder(date), refNote = noteUnder(reference);
  const update = () => {
    const days = Math.round((new Date(`${todayISO()}T00:00`) - new Date(`${date.value}T00:00`)) / 86400000);
    dateNote.hidden = !date.value || (days <= 60 && days >= 0);
    if (!dateNote.hidden) {
      dateNote.textContent = days < 0
        ? `This date is in the future (${prettyDate(date.value)}). Check it against the receipt.`
        : `Dated ${prettyDate(date.value)}, ${days > 365 ? 'over a year' : `${days} days`} ago. The stock and expenses are recorded on this date; check it against the receipt.`;
    }
    const ref = reference.value.trim().toLowerCase(), sup = supplier.value.trim().toLowerCase();
    const twin = ref && allOrders.find((o) => o.id !== existing?.id
      && (o.reference || '').trim().toLowerCase() === ref && (o.supplier || '').trim().toLowerCase() === sup);
    refNote.hidden = !twin;
    if (twin) {
      refNote.textContent = `Already entered: order ${twin.reference}${twin.supplier ? ` from ${twin.supplier}` : ''}, `
        + `${prettyDate(twin.order_date)}, ${money(twin.total_cents)}. It cannot be received twice; open it under Supplier orders to change it.`;
    }
  };
  for (const i of [date, supplier, reference]) {
    i.addEventListener('input', update);
    i.addEventListener('change', update);
  }
  update();
}

/** Widens the Supplier orders list when a saved order falls outside its dates; true if it did. */
function showInOrdersList(orderDate) {
  const key = 'br-range-orders';
  const saved = JSON.parse(sessionStorage.getItem(key) || 'null');
  const from = saved ? saved.from : `${todayISO().slice(0, 4)}-01-01`;
  const to = saved ? saved.to : todayISO();
  if ((!from || orderDate >= from) && (!to || orderDate <= to)) return false;
  sessionStorage.setItem(key, JSON.stringify({ from: '', to: '', preset: 'all' }));
  return true;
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
