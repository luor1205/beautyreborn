import {
  api, el, card, pageHead, tile, money, prettyDate, dataTable, openForm, confirmDialog, toast,
  reload, clientName, titleCase, paymentOptions, todayISO, rangeControl, query, sum, button, pill,
  fromCents, toCents,
} from '../core.js';

/** Everything the service form needs to populate its pickers. */
async function formData() {
  const [clients, types, products, gifts] = await Promise.all([
    api('/clients'),
    api('/service-types'),
    api('/products'),
    api('/gift-certificates'),
  ]);
  return {
    clients: clients.filter((c) => c.active),
    types: types.filter((t) => t.active),
    products: products.filter((p) => p.active),
    gifts: gifts.filter((g) => !g.voided_at && g.balance_cents > 0),
  };
}

/** Repeater for back-bar product consumed during a treatment. */
function productsUsedField(products, initial) {
  return {
    name: 'products_used',
    type: 'custom',
    render(wrap) {
      const rows = el('div', { style: 'display:flex;flex-direction:column;gap:8px' });
      const specs = [];

      const addRow = (value = {}) => {
        const select = el('select', {},
          el('option', { value: '' }, '— choose a product —'),
          products.map((p) => el('option', { value: p.id }, `${p.name} (${p.unit})`)));
        select.value = value.product_id ?? '';
        const qty = el('input', { type: 'number', step: '0.01', min: '0', value: value.qty ?? 1, style: 'max-width:88px' });
        const spec = { select, qty };
        const row = el('div', { style: 'display:flex;gap:8px;align-items:center' },
          select, qty,
          el('button', {
            class: 'ghost sm', type: 'button',
            onclick: () => { row.remove(); specs.splice(specs.indexOf(spec), 1); },
          }, 'Remove'));
        specs.push(spec);
        rows.append(row);
      };

      (initial || []).forEach(addRow);

      wrap.append(
        el('label', { class: 'field' }, 'Product used (back bar)'),
        rows,
        el('button', { class: 'ghost sm', type: 'button', style: 'margin-top:8px;align-self:flex-start', onclick: () => addRow() }, '+ Add product'),
        el('div', { class: 'hint', style: 'margin-top:6px' }, 'Deducts from stock at cost and counts toward cost of services.'));

      return () => ({
        products_used: specs
          .filter((s) => s.select.value && Number(s.qty.value) > 0)
          .map((s) => ({ product_id: Number(s.select.value), qty: Number(s.qty.value) })),
      });
    },
  };
}

/**
 * Rate and pre-paid credit. One control, because the two move together: choosing
 * the package rate is what sets the package price and draws the service from the
 * client's balance. It re-quotes whenever the client or the service changes, so
 * the package option only appears when this client actually has credit and this
 * service actually has a package price.
 */
function pricingField(existing) {
  return {
    name: 'pricing',
    type: 'custom',
    render(wrap) {
      const rate = el('select', { name: 'rate' },
        el('option', { value: 'standard' }, 'Standard price'),
        el('option', { value: 'package' }, 'Package price — from pre-paid credit'));
      rate.value = existing?.rate || 'standard';

      const applied = el('input', { type: 'number', step: '0.01', min: '0' });
      applied.value = existing?.account_applied_cents ? fromCents(existing.account_applied_cents) : '';

      const note = el('div', { class: 'hint' }, 'Choose a client to see their pre-paid balance.');
      let quote = null;
      /* Changing the client and then the service fires two overlapping requests.
         Without this, a slow first reply can land after the second and leave the
         form priced for the wrong service. */
      let latest = 0;

      const form = () => wrap.closest('form');
      const field = (name) => form()?.elements?.[name];

      /** Asks the server what this client pays for this service, on each rate. */
      async function requote() {
        const mine = ++latest;
        const clientId = field('client_id')?.value;
        const typeId = field('service_type_id')?.value || '';
        if (!clientId) {
          quote = null;
          note.textContent = 'Choose a client to see their pre-paid balance.';
          rate.options[1].disabled = true;
          return;
        }
        const fresh = await api(`/services/quote?${query({ client_id: clientId, service_type_id: typeId })}`);
        if (mine !== latest) return; // superseded by a later change
        quote = fresh;
        rate.options[1].disabled = !quote.package_available;

        if (quote.account_balance_cents <= 0) {
          note.textContent = 'This client has no pre-paid credit on account.';
        } else if (!quote.package_price_cents) {
          note.textContent = `${money(quote.account_balance_cents)} on account. This service has no package price set, so the standard price applies.`;
        } else {
          note.textContent = `${money(quote.account_balance_cents)} on account. Package price ${money(quote.package_price_cents)} instead of ${money(quote.standard_price_cents)}.`;
        }

        // A package rate that is no longer offered must not stay selected.
        if (rate.value === 'package' && !quote.package_available) rate.value = 'standard';
        applyRate();
      }

      /** Writes the chosen rate's price into the form. */
      function applyRate() {
        const price = field('price_cents');
        if (!price || !quote) return;
        if (rate.value === 'package') {
          price.value = fromCents(quote.package_price_cents);
          applied.value = fromCents(quote.package_price_cents);
        } else if (quote.standard_price_cents) {
          price.value = fromCents(quote.standard_price_cents);
          if (!existing) applied.value = '';
        }
      }

      wrap.append(
        el('div', { class: 'modal-grid' },
          el('label', { class: 'field' }, 'Rate', rate),
          el('label', { class: 'field' }, 'Paid from pre-paid credit',
            el('div', { class: 'money-input' }, applied)),
          el('div', { class: 'span2' }, note)));

      // The sibling fields only exist once openForm has assembled the whole form.
      queueMicrotask(() => {
        field('client_id')?.addEventListener('change', requote);
        field('service_type_id')?.addEventListener('change', requote);
        rate.addEventListener('change', applyRate);
        if (field('client_id')?.value) requote();
      });

      return () => ({ rate: rate.value, account_applied_cents: toCents(applied.value) });
    },
  };
}

export async function serviceForm(existing) {
  const { clients, types, products, gifts } = await formData();
  if (!clients.length) {
    toast('Add a client first — a service has to belong to someone.', 'err');
    return;
  }

  // An edit must keep its own certificate selectable even if now fully redeemed.
  const giftOptions = [{ value: '', label: '— none —' }, ...gifts.map((g) => ({
    value: g.id,
    label: `${g.code} · ${money(g.balance_cents)} left${g.recipient_name ? ` · ${g.recipient_name}` : ''}`,
  }))];
  if (existing?.redemption && !gifts.some((g) => g.id === existing.redemption.gift_certificate_id)) {
    giftOptions.push({ value: existing.redemption.gift_certificate_id, label: `${existing.redemption.code} (current)` });
  }

  const values = {
    service_date: todayISO(),
    payment_method: 'card',
    ...existing,
    gift_certificate_id: existing?.redemption?.gift_certificate_id ?? '',
    gift_applied_cents: existing?.redemption?.amount_cents ?? '',
  };

  openForm({
    title: existing ? 'Edit service' : 'Log a service',
    wide: true,
    values,
    submitLabel: existing ? 'Save changes' : 'Log service',
    fields: [
      { name: 'service_date', label: 'Date', type: 'date', required: true, span: 1 },
      {
        name: 'client_id', label: 'Client', type: 'select', required: true, span: 1,
        options: [{ value: '', label: '— choose —' }, ...clients.map((c) => ({ value: c.id, label: clientName(c) }))],
      },
      {
        // Pricing is owned by pricingField below, which fills in the price for
        // whichever rate is chosen.
        name: 'service_type_id', label: 'Service', type: 'select', span: 1,
        options: [{ value: '', label: '— none —' }, ...types.map((t) => ({
          value: t.id,
          label: `${t.name} · ${money(t.default_price_cents)}${t.package_price_cents ? ` (package ${money(t.package_price_cents)})` : ''}`,
        }))],
      },
      { name: 'price_cents', label: 'Price charged', type: 'money', span: 1 },
      { name: 'gratuity_cents', label: 'Gratuity', type: 'money', span: 1 },
      { name: 'payment_method', label: 'Payment method', type: 'select', span: 1, options: paymentOptions },
      { type: 'note', label: 'Rate and pre-paid credit' },
      pricingField(existing),
      { type: 'note', label: 'Gift card — leave blank unless the client is paying with one.' },
      { name: 'gift_certificate_id', label: 'Gift card', type: 'select', span: 1, options: giftOptions },
      { name: 'gift_applied_cents', label: 'Amount applied', type: 'money', span: 1, hint: 'Cannot exceed the card balance or the price' },
      productsUsedField(products, existing?.products_used),
      { name: 'notes', label: 'Treatment notes', type: 'textarea', rows: 3 },
    ],
    onSubmit: async (data) => {
      await api(existing ? `/services/${existing.id}` : '/services', {
        method: existing ? 'PUT' : 'POST',
        body: data,
      });
      toast(existing ? 'Service updated' : 'Service logged');
      reload();
    },
  });
}

export async function render() {
  const container = el('div');
  const body = el('div');
  const tiles = el('div', { class: 'tiles', style: 'margin-bottom:16px' });

  const range = rangeControl('services', load);

  async function load({ from, to }) {
    const rows = await api(`/services?${query({ from, to })}`);
    const revenue = sum(rows, (r) => r.price_cents);
    const gratuity = sum(rows, (r) => r.gratuity_cents);
    const gift = sum(rows, (r) => r.gift_applied_cents);
    const account = sum(rows, (r) => r.account_applied_cents);
    const packageVisits = rows.filter((r) => r.rate === 'package').length;

    tiles.replaceChildren(
      tile({ label: 'Services logged', value: String(rows.length), foot: packageVisits ? `${packageVisits} at the package rate` : null }),
      tile({ label: 'Service revenue', value: money(revenue) }),
      tile({ label: 'Gratuities', value: money(gratuity) }),
      tile({ label: 'Paid by gift card', value: money(gift), foot: gift ? 'Collected when the card was sold' : null }),
      tile({ label: 'Paid from pre-paid credit', value: money(account), foot: account ? 'Collected when the funds were loaded' : null }));

    body.replaceChildren(dataTable({
      columns: [
        { key: 'service_date', label: 'Date', render: (s) => prettyDate(s.service_date) },
        { key: 'client_name', label: 'Client', cls: 'wrap', render: (s) => el('a', { href: `#/clients/${s.client_id}` }, s.client_name) },
        {
          key: 'service_type_name', label: 'Service', cls: 'wrap',
          render: (s) => (s.rate === 'package'
            ? el('span', {}, s.service_type_name, ' ', pill('package', 'serious'))
            : s.service_type_name),
        },
        { key: 'price_cents', label: 'Price', align: 'num', render: (s) => money(s.price_cents), foot: (rs) => money(sum(rs, (r) => r.price_cents)) },
        { key: 'gratuity_cents', label: 'Gratuity', align: 'num', render: (s) => money(s.gratuity_cents), foot: (rs) => money(sum(rs, (r) => r.gratuity_cents)) },
        {
          key: 'payment_method', label: 'Paid by',
          render: (s) => el('span', { style: 'display:inline-flex;gap:5px;align-items:center' },
            titleCase(s.payment_method),
            s.gift_applied_cents ? pill(`gift ${money(s.gift_applied_cents)}`, 'good') : null,
            s.account_applied_cents ? pill(`account ${money(s.account_applied_cents)}`, 'warning') : null),
        },
        { key: 'product_cost_cents', label: 'Product cost', align: 'num', render: (s) => money(s.product_cost_cents), foot: (rs) => money(sum(rs, (r) => r.product_cost_cents)) },
        { key: 'notes', label: 'Notes', cls: 'wrap' },
        {
          key: 'actions', label: '',
          render: (s) => el('span', { style: 'display:flex;gap:4px' },
            button('Edit', async () => serviceForm(await api(`/services/${s.id}`)), 'link'),
            button('Delete', async () => {
              if (!(await confirmDialog(`Delete the ${prettyDate(s.service_date)} service for ${s.client_name}? Any gift card value and product usage on it will be returned.`))) return;
              await api(`/services/${s.id}`, { method: 'DELETE' });
              toast('Service deleted');
              reload();
            }, 'link')),
        },
      ],
      rows,
      empty: 'No services in this period.',
    }));
  }

  await load(range.value);

  container.append(
    pageHead('Services', 'Every treatment performed, what it earned, and what it consumed',
      button('Log a service', () => serviceForm())),
    range.node,
    tiles,
    card(null, body));
  return container;
}
