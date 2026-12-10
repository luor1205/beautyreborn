import {
  api, el, card, pageHead, tile, money, prettyDate, dataTable, openForm, confirmDialog, toast,
  reload, titleCase, todayISO, rangeControl, query, sum, button, pill, clientName, paymentOptions, expiredNote,
  plural, packName, packLabel, stockText,
} from '../core.js';
import { orderForm, ordersCard } from './orders.js';

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
/** Cost of one usage unit (one ml, one piece). */
const unitCost = (p) => p.pack_cost_cents / (p.pack_size || 1);

const PRODUCT_FIELDS = (values = {}, hasStock = false) => [
  { name: 'name', label: 'Product name', type: 'text', required: true },
  { name: 'sku', label: 'SKU / code', type: 'text', span: 1 },
  { name: 'category', label: 'Category', type: 'text', span: 1, placeholder: 'Serum, peel, mask…' },
  { type: 'note', label: 'How it comes and how you use it. A cream in 500 ml bottles used by the ml: bottle, 500, ml. Masks in boxes of 10 used one at a time: box, 10, piece. Something used or sold whole: tube, 1, tube.' },
  { name: 'pack_name', label: 'Bought as', type: 'text', span: 1, placeholder: 'bottle, box, jar, tube' },
  { name: 'pack_size', label: 'Amount in each', type: 'number', span: 1, step: 'any', required: true,
    hint: hasStock
      ? 'Stock on hand is kept. If Used in changes too (bottle to ml), it is converted: 3 bottles become 1,500 ml.'
      : '1 if it is used or sold whole' },
  { name: 'unit', label: 'Used in', type: 'text', span: 1, required: true, placeholder: 'ml, piece, g' },
  { name: 'reorder_level', label: 'Reorder at (packs)', type: 'number', span: 1, step: 'any', hint: 'Flagged on the dashboard at or below this' },
  { name: 'pack_cost_cents', label: 'Cost per pack', type: 'money', span: 1, hint: 'Becomes the average of what you paid each time stock arrives' },
  { name: 'pack_price_cents', label: 'Retail price per pack', type: 'money', span: 1, hint: 'Leave 0 if you do not sell it' },
  { name: 'supplier', label: 'Supplier', type: 'text' },
  { name: 'notes', label: 'Notes', type: 'textarea', rows: 2 },
  { name: 'active', label: 'Active', type: 'checkbox', default: values.active === undefined ? true : !!values.active },
];

function productForm(existing) {
  openForm({
    title: existing ? `Edit ${existing.name}` : 'New product',
    fields: PRODUCT_FIELDS(existing || {}, !!existing && existing.qty_on_hand !== 0),
    values: existing || { unit: 'each', pack_size: 1 },
    submitLabel: existing ? 'Save changes' : 'Add product',
    onSubmit: async (data) => {
      await api(existing ? `/products/${existing.id}` : '/products', {
        method: existing ? 'PUT' : 'POST',
        body: data,
      });
      toast(existing ? 'Product updated' : 'Product added');
      reload();
    },
  });
}

/** How each stored movement reads in the ledger. A stock count is stored as an adjustment. */
const MOVEMENT_NAMES = { purchase: 'Received', sale: 'Sold', use: 'Used', waste: 'Written off', adjust: 'Count / correction' };

const MOVEMENTS = {
  purchase: { title: 'Receive stock', verb: 'Received' },
  sale: { title: 'Sell to a client', verb: 'Sold' },
  use: { title: 'Use in treatment', verb: 'Used' },
  waste: { title: 'Write off', verb: 'Written off' },
  count: { title: 'Count stock', verb: 'Counted' },
};

/** The quantity fields for each movement, in the unit it is naturally counted in. */
function quantityFields(product, type) {
  const size = product.pack_size || 1;
  const packs = plural(packName(product), 2);
  const units = plural(product.unit, 2);
  if (type === 'purchase') {
    return [
      { name: 'packs', label: `${cap(packs)} received`, type: 'number', required: true, span: 1, step: 'any', min: '0' },
      { name: 'pack_cost_cents', label: `Cost per ${packName(product)}`, type: 'money', span: 1, hint: 'Before tax and shipping, as on the receipt' },
    ];
  }
  if (type === 'sale') {
    return [
      { name: 'packs', label: `${cap(packs)} sold`, type: 'number', required: true, span: 1, step: 'any', min: '0' },
      { name: 'pack_price_cents', label: `Price per ${packName(product)}`, type: 'money', span: 1 },
    ];
  }
  if (type === 'use') {
    return [{ name: 'qty', label: `Amount used (${units})`, type: 'number', required: true, span: 1, step: 'any', min: '0' }];
  }
  if (type === 'waste') {
    return [
      { name: 'qty', label: 'Amount written off', type: 'number', required: true, span: 1, step: 'any', min: '0' },
      size > 1 ? {
        name: 'in_packs', label: 'Counted in', type: 'select', span: 1,
        options: [{ value: '', label: units }, { value: '1', label: `whole ${packs}` }],
      } : null,
    ];
  }
  // A count asks the way stock is counted on the shelf: full packs, then what is
  // left in the open one.
  const onHand = `On hand now: ${stockText(product, product.qty_on_hand)}`;
  return size > 1 ? [
    { name: 'full_packs', label: `Full ${packs}`, type: 'number', required: true, span: 1, step: '1', min: '0', hint: onHand },
    { name: 'loose', label: `Plus in the open ${packName(product)} (${units})`, type: 'number', span: 1, step: 'any', min: '0' },
  ] : [
    { name: 'full_packs', label: `${cap(packs)} on the shelf`, type: 'number', required: true, span: 1, step: 'any', min: '0', hint: onHand },
  ];
}

async function movementForm(product, type) {
  const spec = MOVEMENTS[type];
  const size = product.pack_size || 1;
  const clients = type === 'sale' ? (await api('/clients')).filter((c) => c.active) : [];
  const openCards = type === 'sale'
    ? (await api('/gift-certificates')).filter((g) => !g.voided_at && g.balance_cents > 0)
    : [];

  openForm({
    title: `${spec.title} — ${product.name}`,
    values: {
      tx_date: todayISO(),
      packs: 1,
      pack_cost_cents: product.pack_cost_cents,
      pack_price_cents: product.pack_price_cents,
    },
    submitLabel: spec.title,
    fields: [
      { name: 'tx_date', label: 'Date', type: 'date', required: true, span: 1 },
      ...quantityFields(product, type),
      type === 'sale' ? {
        name: 'client_id', label: 'Client', type: 'select', span: 1,
        options: [{ value: '', label: '— walk-in —' }, ...clients.map((c) => ({ value: c.id, label: clientName(c) }))],
      } : null,
      type === 'sale' ? {
        name: 'payment_method', label: 'Payment method', type: 'select', span: 1, default: 'card',
        options: paymentOptions.filter((o) => o.value !== 'gift_certificate'),
        hint: openCards.length ? 'For what the client pays today' : null,
      } : null,
      type === 'sale' && openCards.length ? {
        name: 'gift_certificate_id', label: 'Paid with gift card', type: 'select', span: 1,
        options: [{ value: '', label: '— none —' },
          ...openCards.map((g) => ({ value: g.id, label: `${g.code} (${money(g.balance_cents)} left)${expiredNote(g) ? ' · EXPIRED' : ''}` }))],
      } : null,
      type === 'sale' && openCards.length ? {
        name: 'gift_applied_cents', label: 'Amount from gift card', type: 'money', span: 1,
        hint: 'The rest is what the client pays today',
      } : null,
      { name: 'note', label: 'Note', type: 'text' },
    ].filter(Boolean),
    onSubmit: async (data) => {
      if (data.gift_certificate_id && !(data.gift_applied_cents > 0)) {
        throw new Error('Enter how much came off the gift card');
      }
      if (!data.gift_certificate_id && data.gift_applied_cents > 0) {
        throw new Error('Choose which gift card paid for this');
      }
      const { full_packs: full, loose, ...body } = data;
      if (type === 'count') body.counted_qty = (Number(full) || 0) * size + (Number(loose) || 0);
      const saved = await api('/inventory-tx', { method: 'POST', body: { ...body, product_id: product.id, tx_type: type } });
      toast(type === 'count'
        ? `${product.name}: now ${stockText(product, product.qty_on_hand + saved.qty)}`
        : `${spec.verb} ${stockText(product, Math.abs(saved.qty))} of ${product.name}`);
      reload();
    },
  });
}

export async function render() {
  const products = await api('/products');
  const value = sum(products, (p) => p.qty_on_hand * unitCost(p));
  // The reorder level is in packs; stock is in the usage unit.
  const isLow = (p) => p.reorder_level > 0 && p.qty_on_hand <= p.reorder_level * (p.pack_size || 1);
  const low = products.filter((p) => p.active && isLow(p));
  const retailValue = sum(products, (p) => p.qty_on_hand * p.pack_price_cents / (p.pack_size || 1));

  const search = el('input', { type: 'search', placeholder: 'Search product, SKU, category, supplier…' });
  const productBody = el('div');

  const stockCell = (p) => {
    const text = stockText(p, p.qty_on_hand);
    // Below zero means stock went out that was never recorded coming in.
    if (p.qty_on_hand < 0) return el('span', {}, text, ' ', pill('record a purchase', 'critical'));
    if (p.qty_on_hand === 0) return el('span', {}, text, ' ', pill('out', 'critical'));
    if (isLow(p)) return el('span', {}, text, ' ', pill('low', 'warning'));
    return text;
  };

  const drawProducts = () => {
    const q = search.value.trim().toLowerCase();
    const rows = products.filter((p) =>
      !q || [p.name, p.sku, p.category, p.supplier].join(' ').toLowerCase().includes(q));
    productBody.replaceChildren(dataTable({
      columns: [
        {
          key: 'name', label: 'Product', cls: 'wrap',
          render: (p) => el('div', {}, p.name, p.active ? null : ' ', p.active ? null : pill('inactive', 'muted'),
            el('div', { class: 'hint' }, [packLabel(p), p.sku].filter(Boolean).join(' · '))),
        },
        { key: 'category', label: 'Category' },
        { key: 'qty_on_hand', label: 'On hand', align: 'num', render: stockCell },
        {
          key: 'pack_cost_cents', label: 'Cost', align: 'num',
          render: (p) => el('div', {}, money(p.pack_cost_cents),
            p.pack_size > 1 ? el('div', { class: 'hint' }, `${money(unitCost(p))} per ${p.unit}`) : null),
        },
        { key: 'pack_price_cents', label: 'Retail', align: 'num', render: (p) => (p.pack_price_cents ? money(p.pack_price_cents) : '—') },
        { key: 'value', label: 'Value at cost', align: 'num', render: (p) => money(p.qty_on_hand * unitCost(p)), foot: (rs) => money(sum(rs, (p) => p.qty_on_hand * unitCost(p))) },
        { key: 'supplier', label: 'Supplier', cls: 'wrap' },
        {
          key: 'actions', label: '',
          render: (p) => el('span', { style: 'display:flex;gap:0 4px;flex-wrap:wrap;min-width:170px' },
            button('Receive', () => movementForm(p, 'purchase'), 'link'),
            p.pack_price_cents ? button('Sell', () => movementForm(p, 'sale'), 'link') : null,
            button('Use', () => movementForm(p, 'use'), 'link'),
            button('Count', () => movementForm(p, 'count'), 'link'),
            button('Write off', () => movementForm(p, 'waste'), 'link'),
            button('Edit', () => productForm(p), 'link'),
            button('Delete', async () => {
              if (!(await confirmDialog(`Delete ${p.name}? Products with stock history cannot be deleted — mark them inactive instead.`))) return;
              try {
                await api(`/products/${p.id}`, { method: 'DELETE' });
                toast('Product deleted');
                reload();
              } catch (err) {
                toast(err.message, 'err');
              }
            }, 'link')),
        },
      ],
      rows,
      empty: q ? 'No products match that search.' : 'No products yet. Add your first one.',
    }));
  };
  search.addEventListener('input', drawProducts);
  drawProducts();

  /* ---- movement ledger ---- */
  const ledgerBody = el('div');
  const productFilter = el('select', {},
    el('option', { value: '' }, 'All products'),
    products.map((p) => el('option', { value: p.id }, p.name)));
  const range = rangeControl('inventory', () => loadLedger());
  productFilter.addEventListener('change', () => loadLedger());

  async function loadLedger() {
    const { from, to } = range.value;
    const rows = await api(`/inventory-tx?${query({ from, to, product_id: productFilter.value })}`);
    ledgerBody.replaceChildren(dataTable({
      columns: [
        { key: 'tx_date', label: 'Date', render: (t) => prettyDate(t.tx_date) },
        { key: 'product_name', label: 'Product', cls: 'wrap' },
        { key: 'tx_type', label: 'Movement', render: (t) => MOVEMENT_NAMES[t.tx_type] || titleCase(t.tx_type) },
        { key: 'qty', label: 'Qty', align: 'num', render: (t) => `${t.qty > 0 ? '+' : ''}${stockText(t, t.qty)}` },
        { key: 'cost', label: 'Cost value', align: 'num', render: (t) => money(Math.abs(t.qty) * t.unit_cost_cents) },
        { key: 'revenue', label: 'Sale value', align: 'num', render: (t) => (t.tx_type === 'sale' ? money(Math.abs(t.qty) * t.unit_price_cents) : '—') },
        {
          // Same as the services list: what was taken that day, and gift card value apart.
          key: 'payment_method', label: 'Paid by',
          render: (t) => {
            if (t.tx_type !== 'sale') return '—';
            const today = Math.abs(t.qty) * t.unit_price_cents - t.gift_applied_cents;
            return el('span', { style: 'display:inline-flex;gap:5px;align-items:center;flex-wrap:wrap' },
              today > 0 ? `${t.payment_method ? titleCase(t.payment_method) : 'Not recorded'} ${money(today)}` : null,
              t.gift_applied_cents ? pill(`gift ${money(t.gift_applied_cents)}`, 'good') : null);
          },
        },
        { key: 'client_name', label: 'Client', render: (t) => (t.client_id ? el('a', { href: `#/clients/${t.client_id}` }, t.client_name) : '—') },
        { key: 'note', label: 'Note', cls: 'wrap', render: (t) => t.note || (t.service_log_id ? 'Used in a logged service' : '') },
        {
          key: 'actions', label: '',
          render: (t) => (t.service_log_id
            ? el('span', { class: 'hint' }, 'edit on the service')
            : t.purchase_order_id
              ? button('Open order', () => orderForm(t.purchase_order_id), 'link')
              : button('Delete', async () => {
                if (!(await confirmDialog('Delete this stock movement? The on-hand count will change.'))) return;
                await api(`/inventory-tx/${t.id}`, { method: 'DELETE' });
                toast('Movement deleted');
                reload();
              }, 'link')),
        },
      ],
      rows,
      empty: 'No stock movements in this period.',
    }));
  }
  await loadLedger();

  return el('div', {},
    pageHead('Inventory', `${products.filter((p) => p.active).length} active products`,
      button('New product', () => productForm(), 'ghost'),
      button('Receive an order', () => orderForm())),
    el('div', { class: 'tiles' },
      tile({ label: 'Value at cost', value: money(value), hero: true, foot: 'What the shelves are worth' }),
      tile({ label: 'Value at retail', value: money(retailValue) }),
      tile({ label: 'Needs reordering', value: String(low.length), foot: low.length ? low.slice(0, 3).map((p) => p.name).join(', ') : 'Nothing low' })),
    el('div', { style: 'height:16px' }),
    card(null,
      el('div', { class: 'filters' }, el('label', { class: 'field grow' }, 'Search products', search)),
      productBody),
    ordersCard(),
    card('Stock movements',
      el('div', { class: 'filters' },
        range.node,
        el('label', { class: 'field' }, 'Product', productFilter)),
      ledgerBody));
}
