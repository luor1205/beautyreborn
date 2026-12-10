import {
  api, el, card, pageHead, tile, money, prettyDate, dataTable, openForm, confirmDialog, toast,
  reload, titleCase, todayISO, rangeControl, query, sum, button, pill, clientName, paymentOptions, expiredNote,
} from '../core.js';

const PRODUCT_FIELDS = (values = {}) => [
  { name: 'name', label: 'Product name', type: 'text', required: true },
  { name: 'sku', label: 'SKU / code', type: 'text', span: 1 },
  { name: 'category', label: 'Category', type: 'text', span: 1, placeholder: 'Serum, peel, mask…' },
  { name: 'unit', label: 'Unit', type: 'text', span: 1, placeholder: 'each, ml, oz' },
  { name: 'reorder_level', label: 'Reorder at', type: 'number', span: 1, step: '0.01', hint: 'Flagged on the dashboard at or below this' },
  { name: 'unit_cost_cents', label: 'Cost per unit', type: 'money', span: 1 },
  { name: 'retail_price_cents', label: 'Retail price', type: 'money', span: 1, hint: 'Leave 0 for back-bar only' },
  { name: 'supplier', label: 'Supplier', type: 'text' },
  { name: 'notes', label: 'Notes', type: 'textarea', rows: 2 },
  { name: 'active', label: 'Active', type: 'checkbox', default: values.active === undefined ? true : !!values.active },
];

function productForm(existing) {
  openForm({
    title: existing ? `Edit ${existing.name}` : 'New product',
    fields: PRODUCT_FIELDS(existing || {}),
    values: existing || { unit: 'each' },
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

const MOVEMENTS = {
  purchase: { title: 'Receive stock', verb: 'Received', priced: false, label: 'Quantity received' },
  sale: { title: 'Sell to a client', verb: 'Sold', priced: true, label: 'Quantity sold' },
  use: { title: 'Use in treatment', verb: 'Used', priced: false, label: 'Quantity used' },
  waste: { title: 'Write off', verb: 'Written off', priced: false, label: 'Quantity discarded' },
  adjust: { title: 'Correct the count', verb: 'Adjusted', priced: false, label: 'Change (+/-)' },
};

async function movementForm(product, type) {
  const spec = MOVEMENTS[type];
  const clients = type === 'sale' ? (await api('/clients')).filter((c) => c.active) : [];
  const openCards = type === 'sale'
    ? (await api('/gift-certificates')).filter((g) => !g.voided_at && g.balance_cents > 0)
    : [];

  openForm({
    title: `${spec.title} — ${product.name}`,
    values: {
      tx_date: todayISO(),
      qty: type === 'adjust' ? '' : 1,
      unit_cost_cents: product.unit_cost_cents,
      unit_price_cents: product.retail_price_cents,
    },
    submitLabel: spec.title,
    fields: [
      { name: 'tx_date', label: 'Date', type: 'date', required: true, span: 1 },
      {
        name: 'qty', label: `${spec.label} (${product.unit})`, type: 'number', required: true, span: 1, step: '0.01',
        hint: type === 'adjust' ? `On hand now: ${product.qty_on_hand}` : null,
      },
      { name: 'unit_cost_cents', label: 'Cost per unit', type: 'money', span: 1 },
      spec.priced ? { name: 'unit_price_cents', label: 'Price per unit', type: 'money', span: 1 } : null,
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
      await api('/inventory-tx', { method: 'POST', body: { ...data, product_id: product.id, tx_type: type } });
      toast(`${spec.verb} ${data.qty} ${product.unit} of ${product.name}`);
      reload();
    },
  });
}

export async function render() {
  const products = await api('/products');
  const value = sum(products, (p) => p.qty_on_hand * p.unit_cost_cents);
  const low = products.filter((p) => p.active && p.reorder_level > 0 && p.qty_on_hand <= p.reorder_level);
  const retailValue = sum(products, (p) => p.qty_on_hand * p.retail_price_cents);

  const search = el('input', { type: 'search', placeholder: 'Search product, SKU, category, supplier…' });
  const productBody = el('div');

  const stockCell = (p) => {
    const text = `${Number(p.qty_on_hand.toFixed(2))} ${p.unit}`;
    // Below zero means stock went out that was never recorded coming in.
    if (p.qty_on_hand < 0) return el('span', {}, text, ' ', pill('record a purchase', 'critical'));
    if (p.qty_on_hand === 0) return el('span', {}, text, ' ', pill('out', 'critical'));
    if (p.reorder_level > 0 && p.qty_on_hand <= p.reorder_level) return el('span', {}, text, ' ', pill('low', 'warning'));
    return text;
  };

  const drawProducts = () => {
    const q = search.value.trim().toLowerCase();
    const rows = products.filter((p) =>
      !q || [p.name, p.sku, p.category, p.supplier].join(' ').toLowerCase().includes(q));
    productBody.replaceChildren(dataTable({
      columns: [
        { key: 'name', label: 'Product', cls: 'wrap', render: (p) => el('div', {}, p.name, p.active ? null : ' ', p.active ? null : pill('inactive', 'muted'), p.sku ? el('div', { class: 'hint' }, p.sku) : null) },
        { key: 'category', label: 'Category' },
        { key: 'qty_on_hand', label: 'On hand', align: 'num', render: stockCell },
        { key: 'unit_cost_cents', label: 'Cost', align: 'num', render: (p) => money(p.unit_cost_cents) },
        { key: 'retail_price_cents', label: 'Retail', align: 'num', render: (p) => (p.retail_price_cents ? money(p.retail_price_cents) : '—') },
        { key: 'value', label: 'Value at cost', align: 'num', render: (p) => money(p.qty_on_hand * p.unit_cost_cents), foot: (rs) => money(sum(rs, (p) => p.qty_on_hand * p.unit_cost_cents)) },
        { key: 'supplier', label: 'Supplier', cls: 'wrap' },
        {
          key: 'actions', label: '',
          render: (p) => el('span', { style: 'display:flex;gap:2px;flex-wrap:wrap' },
            button('Receive', () => movementForm(p, 'purchase'), 'link'),
            p.retail_price_cents ? button('Sell', () => movementForm(p, 'sale'), 'link') : null,
            button('Use', () => movementForm(p, 'use'), 'link'),
            button('Adjust', () => movementForm(p, 'adjust'), 'link'),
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
        { key: 'tx_type', label: 'Movement', render: (t) => titleCase(t.tx_type) },
        { key: 'qty', label: 'Qty', align: 'num', render: (t) => `${t.qty > 0 ? '+' : ''}${Number(t.qty.toFixed(2))}` },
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
      button('New product', () => productForm())),
    el('div', { class: 'tiles' },
      tile({ label: 'Value at cost', value: money(value), hero: true, foot: 'What the shelves are worth' }),
      tile({ label: 'Value at retail', value: money(retailValue) }),
      tile({ label: 'Needs reordering', value: String(low.length), foot: low.length ? low.slice(0, 3).map((p) => p.name).join(', ') : 'Nothing low' })),
    el('div', { style: 'height:16px' }),
    card(null,
      el('div', { class: 'filters' }, el('label', { class: 'field grow' }, 'Search products', search)),
      productBody),
    card('Stock movements',
      el('div', { class: 'filters' },
        range.node,
        el('label', { class: 'field' }, 'Product', productFilter)),
      ledgerBody));
}
