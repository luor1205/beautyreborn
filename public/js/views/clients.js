import {
  api, el, card, pageHead, tile, money, prettyDate, dataTable, openForm, confirmDialog,
  toast, reload, clientName, titleCase, pill, button, todayISO, paymentOptions, moneyOptions, stockText,
} from '../core.js';

const FIELDS = (values = {}) => [
  { name: 'first_name', label: 'First name', type: 'text', required: true, span: 1 },
  { name: 'last_name', label: 'Last name', type: 'text', span: 1 },
  { name: 'phone', label: 'Phone', type: 'text', span: 1 },
  { name: 'email', label: 'Email', type: 'text', span: 1 },
  { name: 'birthday', label: 'Birthday', type: 'date', span: 1, hint: 'Used for birthday offers' },
  { name: 'skin_type', label: 'Skin type', type: 'text', span: 1, placeholder: 'Combination, sensitive…' },
  { name: 'address', label: 'Address', type: 'text' },
  { name: 'allergies', label: 'Allergies & contraindications', type: 'textarea', rows: 2 },
  { name: 'notes', label: 'Notes', type: 'textarea', rows: 3 },
  { name: 'active', label: 'Active client', type: 'checkbox', default: values.active === undefined ? true : !!values.active },
];

export function clientForm(existing) {
  openForm({
    title: existing ? `Edit ${clientName(existing)}` : 'New client',
    fields: FIELDS(existing || {}),
    values: existing || {},
    submitLabel: existing ? 'Save changes' : 'Add client',
    onSubmit: async (data) => {
      await api(existing ? `/clients/${existing.id}` : '/clients', {
        method: existing ? 'PUT' : 'POST',
        body: data,
      });
      toast(existing ? 'Client updated' : 'Client added');
      reload();
    },
  });
}

/** Loading funds, paying some back, or correcting a balance. */
function accountForm(client, type) {
  const spec = {
    deposit: {
      title: `Load funds for ${clientName(client)}`,
      submit: 'Load funds',
      label: 'Amount to load',
      hint: 'Cash in now. It becomes revenue as the client uses it, not today.',
      done: 'Funds loaded',
    },
    refund: {
      title: `Refund ${clientName(client)}`,
      submit: 'Record refund',
      label: 'Amount to pay back',
      hint: `Cannot exceed the ${money(client.account_balance_cents)} on account.`,
      done: 'Refund recorded',
    },
    adjust: {
      title: `Correct the balance for ${clientName(client)}`,
      submit: 'Apply correction',
      label: 'Change (negative to reduce)',
      hint: 'For fixing a mistake. Say why in the note.',
      done: 'Balance corrected',
    },
  }[type];

  openForm({
    title: spec.title,
    submitLabel: spec.submit,
    values: { tx_date: todayISO(), payment_method: 'card' },
    fields: [
      { name: 'tx_date', label: 'Date', type: 'date', required: true, span: 1 },
      { name: 'amount_cents', label: spec.label, type: 'money', required: true, span: 1, hint: spec.hint },
      type === 'adjust'
        ? null
        : { name: 'payment_method', label: type === 'deposit' ? 'Paid by' : 'Refunded by', type: 'select', span: 1, options: moneyOptions },
      { name: 'note', label: 'Note', type: 'text', required: type === 'adjust' },
    ].filter(Boolean),
    onSubmit: async (data) => {
      await api('/account-tx', { method: 'POST', body: { ...data, client_id: client.id, tx_type: type } });
      toast(spec.done);
      reload();
    },
  });
}

export async function render([id]) {
  return id ? detail(Number(id)) : list();
}

async function list() {
  const clients = await api('/clients');
  const search = el('input', { type: 'search', placeholder: 'Search name, phone, email, notes…' });
  const body = el('div');

  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const rows = clients.filter((c) =>
      !q || [c.first_name, c.last_name, c.phone, c.email, c.skin_type, c.notes]
        .join(' ').toLowerCase().includes(q));
    body.replaceChildren(dataTable({
      columns: [
        { key: 'name', label: 'Client', cls: 'wrap', render: (c) => el('div', {}, el('a', { href: `#/clients/${c.id}` }, clientName(c)), c.active ? null : ' ', c.active ? null : pill('inactive', 'muted')) },
        { key: 'phone', label: 'Phone' },
        { key: 'email', label: 'Email', cls: 'wrap' },
        { key: 'skin_type', label: 'Skin type' },
        { key: 'visit_count', label: 'Visits', align: 'num' },
        { key: 'last_visit', label: 'Last visit', render: (c) => prettyDate(c.last_visit) },
        { key: 'lifetime_cents', label: 'Lifetime', align: 'num', render: (c) => money(c.lifetime_cents) },
        {
          key: 'account_balance_cents', label: 'On account', align: 'num',
          render: (c) => (c.account_balance_cents ? money(c.account_balance_cents) : '—'),
          foot: (rs) => money(rs.reduce((t, c) => t + c.account_balance_cents, 0)),
        },
      ],
      rows,
      onRow: (c) => { location.hash = `#/clients/${c.id}`; },
      empty: q ? 'No clients match that search.' : 'No clients yet. Add your first one.',
    }));
  };
  search.addEventListener('input', draw);
  draw();

  return el('div', {},
    pageHead('Clients', `${clients.length} on file`, button('New client', () => clientForm(), '')),
    card(null,
      el('div', { class: 'filters' }, el('label', { class: 'field grow' }, 'Search', search)),
      body));
}

async function detail(id) {
  const { client, services, gift_certificates: gifts, retail, account } = await api(`/clients/${id}/history`);
  const serviceTotal = services.reduce((t, s) => t + s.price_cents + s.gratuity_cents, 0);
  const retailTotal = retail.reduce((t, r) => t + -r.qty * r.unit_price_cents, 0);
  const loaded = account.filter((a) => a.tx_type === 'deposit').reduce((t, a) => t + a.amount_cents, 0);

  return el('div', {},
    pageHead(clientName(client), [client.phone, client.email].filter(Boolean).join(' · ') || 'No contact details on file',
      el('a', { href: '#/clients' }, el('button', { class: 'ghost', type: 'button' }, '← All clients')),
      button('Load funds', () => accountForm(client, 'deposit')),
      button('Edit', () => clientForm(client), 'ghost'),
      button('Delete', async () => {
        if (services.length) {
          toast('This client has logged services. Mark them inactive instead.', 'err');
          return;
        }
        if (!(await confirmDialog(`Delete ${clientName(client)}? This cannot be undone.`))) return;
        await api(`/clients/${id}`, { method: 'DELETE' });
        toast('Client deleted');
        location.hash = '#/clients';
      }, 'danger')),

    el('div', { class: 'tiles' },
      tile({
        label: 'Pre-paid balance',
        value: money(client.account_balance_cents),
        hero: true,
        foot: loaded ? `${money(loaded)} loaded in total` : 'Nothing loaded yet',
      }),
      tile({ label: 'Visits', value: String(services.length), foot: services.length ? `Last ${prettyDate(client.last_visit)}` : 'None yet' }),
      tile({ label: 'Lifetime services', value: money(serviceTotal), foot: 'Includes gratuity' }),
      tile({ label: 'Lifetime retail', value: money(retailTotal) }),
      tile({ label: 'Gift card balance', value: money(gifts.filter((g) => !g.voided_at).reduce((t, g) => t + g.balance_cents, 0)), foot: `${gifts.length} card${gifts.length === 1 ? '' : 's'} linked` })),

    el('div', { style: 'height:16px' }),

    el('div', { class: 'grid cols-2' },
      card('Profile',
        el('table', { class: 'ledger' },
          [
            ['Skin type', client.skin_type],
            ['Birthday', client.birthday ? prettyDate(client.birthday) : ''],
            ['Address', client.address],
            ['Status', client.active ? 'Active' : 'Inactive'],
            ['Client since', prettyDate(client.created_at?.slice(0, 10))],
          ].map(([k, v]) => el('tr', {}, el('td', {}, k), el('td', { class: 'amt' }, v || '—'))))),
      card('Allergies & notes',
        el('p', { style: 'margin:0 0 8px' }, el('strong', {}, 'Allergies: '), client.allergies || 'None recorded'),
        el('p', { style: 'margin:0; white-space:pre-wrap' }, client.notes || 'No notes.'))),

    card(null,
      el('div', { class: 'card-head' },
        el('h2', {}, 'Pre-paid account'),
        el('div', { class: 'actions' },
          button('Load funds', () => accountForm(client, 'deposit'), 'ghost sm'),
          client.account_balance_cents > 0 ? button('Refund', () => accountForm(client, 'refund'), 'ghost sm') : null,
          button('Correct balance', () => accountForm(client, 'adjust'), 'ghost sm'))),
      dataTable({
        columns: [
          { key: 'tx_date', label: 'Date', render: (a) => prettyDate(a.tx_date) },
          { key: 'tx_type', label: 'Movement', render: (a) => titleCase(a.tx_type === 'redeem' ? 'spent' : a.tx_type) },
          {
            key: 'amount_cents', label: 'Amount', align: 'num',
            render: (a) => `${a.amount_cents > 0 ? '+' : ''}${money(a.amount_cents)}`,
            foot: (rs) => money(rs.reduce((t, a) => t + a.amount_cents, 0)),
          },
          { key: 'payment_method', label: 'Paid by', render: (a) => (a.payment_method ? titleCase(a.payment_method) : '—') },
          {
            key: 'note', label: 'Detail', cls: 'wrap',
            render: (a) => a.note || (a.service_log_id ? `${a.service_type_name || 'Service'} on ${prettyDate(a.service_date)}` : ''),
          },
          {
            key: 'actions', label: '',
            render: (a) => (a.service_log_id
              ? el('span', { class: 'hint' }, 'edit on the service')
              : button('Delete', async () => {
                  if (!(await confirmDialog('Remove this account movement? The balance will change.'))) return;
                  try {
                    await api(`/account-tx/${a.id}`, { method: 'DELETE' });
                    toast('Movement removed');
                    reload();
                  } catch (err) {
                    toast(err.message, 'err');
                  }
                }, 'link')),
          },
        ],
        rows: account,
        footer: 'Balance',
        empty: 'No pre-paid funds on this account yet. Load funds to start a package.',
      })),

    card('Service history',
      dataTable({
        columns: [
          { key: 'service_date', label: 'Date', render: (s) => prettyDate(s.service_date) },
          {
            key: 'service_type_name', label: 'Service', cls: 'wrap',
            render: (s) => (s.rate === 'package'
              ? el('span', {}, s.service_type_name, ' ', pill('package', 'serious'))
              : s.service_type_name),
          },
          { key: 'price_cents', label: 'Price', align: 'num', render: (s) => money(s.price_cents), foot: (rs) => money(rs.reduce((t, r) => t + r.price_cents, 0)) },
          { key: 'gratuity_cents', label: 'Gratuity', align: 'num', render: (s) => money(s.gratuity_cents), foot: (rs) => money(rs.reduce((t, r) => t + r.gratuity_cents, 0)) },
          { key: 'payment_method', label: 'Paid by', render: (s) => titleCase(s.payment_method) },
          { key: 'notes', label: 'Notes', cls: 'wrap' },
        ],
        rows: services,
        empty: 'No services logged for this client yet.',
      })),

    gifts.length ? card('Gift cards',
      dataTable({
        columns: [
          { key: 'code', label: 'Code' },
          { key: 'issue_date', label: 'Issued', render: (g) => prettyDate(g.issue_date) },
          { key: 'face_value_cents', label: 'Face value', align: 'num', render: (g) => money(g.face_value_cents) },
          { key: 'balance_cents', label: 'Balance', align: 'num', render: (g) => money(g.balance_cents) },
          { key: 'role', label: 'Role', render: (g) => (g.purchaser_client_id === id ? 'Purchaser' : 'Recipient') },
        ],
        rows: gifts,
      })) : null,

    retail.length ? card('Retail purchases',
      dataTable({
        columns: [
          { key: 'tx_date', label: 'Date', render: (r) => prettyDate(r.tx_date) },
          { key: 'product_name', label: 'Product', cls: 'wrap' },
          { key: 'qty', label: 'Qty', align: 'num', render: (r) => stockText(r, -r.qty) },
          { key: 'total', label: 'Total', align: 'num', render: (r) => money(-r.qty * r.unit_price_cents) },
        ],
        rows: retail,
      })) : null);
}
