import {
  api, el, card, pageHead, tile, money, prettyDate, dataTable, openForm, confirmDialog, toast,
  reload, clientName, titleCase, paymentOptions, moneyOptions, expiredNote, todayISO, daysBetween, sum, button, pill,
  fromCents, toCents,
} from '../core.js';

function status(g) {
  if (g.voided_at) {
    const what = g.void_outcome === 'refund'
      ? `voided · ${money(g.void_refund_cents)} refunded`
      : g.void_outcome === 'lapse' ? 'voided · lapsed' : 'voided';
    return pill(what, 'muted');
  }
  if (g.balance_cents <= 0) return pill('redeemed', 'good');
  if (g.expires_on && daysBetween(todayISO(), g.expires_on) < 0) return pill('expired', 'critical');
  if (g.redeemed_cents > 0) return pill('partly used', 'warning');
  return pill('open', 'serious');
}

async function giftForm(existing) {
  const clients = (await api('/clients')).filter((c) => c.active);
  const clientOptions = [{ value: '', label: '— not a client on file —' },
    ...clients.map((c) => ({ value: c.id, label: clientName(c) }))];

  openForm({
    title: existing ? `Edit ${existing.code}` : 'Issue a gift card',
    wide: true,
    values: existing || { issue_date: todayISO(), payment_method: 'card' },
    submitLabel: existing ? 'Save changes' : 'Issue card',
    fields: [
      { name: 'code', label: 'Code', type: 'text', span: 1, hint: existing ? null : 'Leave blank to generate one' },
      { name: 'issue_date', label: 'Issue date', type: 'date', required: true, span: 1 },
      { name: 'face_value_cents', label: 'Face value', type: 'money', required: true, span: 1, hint: 'What it can be spent on' },
      { name: 'amount_paid_cents', label: 'Amount paid', type: 'money', span: 1, hint: 'Lower than face value for a promotion' },
      { name: 'payment_method', label: 'Paid by', type: 'select', span: 1, options: moneyOptions },
      { name: 'expires_on', label: 'Expires', type: 'date', span: 1, hint: 'Optional' },
      { type: 'note', label: 'Who it is for' },
      { name: 'purchaser_name', label: 'Purchaser name', type: 'text', span: 1 },
      { name: 'purchaser_client_id', label: 'Purchaser on file', type: 'select', span: 1, options: clientOptions },
      { name: 'recipient_name', label: 'Recipient name', type: 'text', span: 1 },
      { name: 'recipient_client_id', label: 'Recipient on file', type: 'select', span: 1, options: clientOptions },
      { name: 'notes', label: 'Notes', type: 'textarea', rows: 2 },
    ],
    onSubmit: async (data) => {
      await api(existing ? `/gift-certificates/${existing.id}` : '/gift-certificates', {
        method: existing ? 'PUT' : 'POST',
        body: data,
      });
      toast(existing ? 'Gift card updated' : 'Gift card issued');
      reload();
    },
  });
}

/** Voiding a card with value left on it: ask whether that value was refunded or lapsed. */
function voidForm(g) {
  const refundMethods = paymentOptions.filter((o) => o.value !== 'gift_certificate');
  openForm({
    title: `Void ${g.code}`,
    values: { void_date: todayISO() },
    submitLabel: 'Void card',
    fields: [
      { type: 'note', label: `${g.code} still has ${money(g.balance_cents)} on it. Once voided it can no longer be redeemed.` },
      { name: 'void_date', label: 'Date', type: 'date', required: true, span: 1 },
      {
        name: 'outcome', type: 'custom',
        render: (wrap) => {
          const outcome = el('select', { name: 'outcome', required: true },
            el('option', { value: '' }, '— choose —'),
            el('option', { value: 'refund' }, 'Refunded to the customer'),
            el('option', { value: 'lapse' }, 'Lapsed — nothing paid back'));
          const amount = el('input', { type: 'number', step: '0.01', min: '0.01', inputmode: 'decimal', value: fromCents(g.balance_cents) });
          const method = el('select', {}, refundMethods.map((o) => el('option', { value: o.value }, o.label)));
          method.value = g.payment_method !== 'gift_certificate' ? g.payment_method : 'card';
          const refundFields = el('div', { class: 'modal-grid', style: 'display:none' },
            el('label', { class: 'field' }, 'Amount refunded',
              el('div', { class: 'money-input' }, amount),
              el('span', { class: 'hint' }, `Up to ${money(g.balance_cents)}. Anything not refunded lapses.`)),
            el('label', { class: 'field' }, 'Refunded by', method));
          const hint = el('span', { class: 'hint' });
          const sync = () => {
            refundFields.style.display = outcome.value === 'refund' ? '' : 'none';
            hint.textContent = outcome.value === 'refund'
              ? 'Counts as cash out on the void date.'
              : outcome.value === 'lapse' ? 'No money changes hands; the card simply stops being owed.' : '';
          };
          outcome.addEventListener('change', sync);
          wrap.append(
            el('label', { class: 'field' }, `What happened to the ${money(g.balance_cents)} left?`, outcome, hint),
            refundFields);
          return () => (outcome.value === 'refund'
            ? { outcome: 'refund', refund_cents: toCents(amount.value), payment_method: method.value }
            : { outcome: outcome.value });
        },
      },
    ],
    onSubmit: async (data) => {
      // Thrown here rather than while collecting, so it shows in the form.
      if (!data.outcome) throw new Error('Choose whether the balance was refunded or lapsed');
      await api(`/gift-certificates/${g.id}/void`, { method: 'POST', body: { voided: 1, ...data } });
      toast(data.outcome === 'refund'
        ? `${g.code} voided, ${money(data.refund_cents)} refunded`
        : `${g.code} voided, ${money(g.balance_cents)} lapsed`);
      reload();
    },
  });
}

async function voidOrRestore(g) {
  if (!g.voided_at) {
    if (g.balance_cents > 0) return voidForm(g);
    if (!(await confirmDialog(`Void ${g.code}? Nothing is left on it, so this only marks it as no longer valid.`, { confirmLabel: 'Void card' }))) return;
    await api(`/gift-certificates/${g.id}/void`, { method: 'POST', body: { voided: 1 } });
    toast(`${g.code} voided`);
    return reload();
  }
  const undoRefund = g.void_refund_cents > 0
    ? ` The ${money(g.void_refund_cents)} refund recorded on ${prettyDate(g.voided_at)} will be taken off the books.`
    : '';
  if (!(await confirmDialog(`Restore ${g.code}? Its ${money(g.balance_cents)} balance becomes redeemable again.${undoRefund}`, { confirmLabel: 'Restore card', danger: !!undoRefund }))) return;
  await api(`/gift-certificates/${g.id}/void`, { method: 'POST', body: { voided: 0 } });
  toast(`${g.code} restored`);
  reload();
}

function redeemForm(g) {
  openForm({
    title: `Redeem ${g.code}`,
    values: { redeem_date: todayISO(), amount_cents: g.balance_cents },
    submitLabel: 'Record redemption',
    fields: [
      expiredNote(g) ? { type: 'note', label: expiredNote(g), warning: true } : null,
      { type: 'note', label: `Balance available: ${money(g.balance_cents)}. For a treatment, apply the card on the visit; for a product, use Sell on the Inventory page. Use this for anything else, such as a fee taken from the card: it counts as revenue on its own.` },
      { name: 'redeem_date', label: 'Date', type: 'date', required: true, span: 1 },
      { name: 'amount_cents', label: 'Amount redeemed', type: 'money', required: true, span: 1 },
      { name: 'note', label: 'What it went toward', type: 'text' },
    ],
    onSubmit: async (data) => {
      await api(`/gift-certificates/${g.id}/redeem`, { method: 'POST', body: data });
      toast(`Redeemed ${money(data.amount_cents)} from ${g.code}`);
      reload();
    },
  });
}

async function showRedemptions(g) {
  const rows = await api(`/gift-certificates/${g.id}/redemptions`);
  openForm({
    title: `${g.code} — redemption history`,
    wide: true,
    submitLabel: 'Done',
    fields: [{
      name: '_', type: 'custom',
      render: (wrap) => {
        wrap.append(dataTable({
          columns: [
            { key: 'redeem_date', label: 'Date', render: (r) => prettyDate(r.redeem_date) },
            { key: 'amount_cents', label: 'Amount', align: 'num', render: (r) => money(r.amount_cents), foot: (rs) => money(sum(rs, (r) => r.amount_cents)) },
            { key: 'client_name', label: 'Client', render: (r) => r.client_name || '—' },
            { key: 'note', label: 'Note', cls: 'wrap', render: (r) => r.note || (r.service_log_id ? 'Applied to a service' : r.product_name ? `Retail: ${r.product_name}` : '') },
            {
              key: 'actions', label: '',
              render: (r) => (r.service_log_id
                ? el('span', { class: 'hint' }, 'edit on the service')
                : r.inventory_tx_id
                ? el('span', { class: 'hint' }, 'delete the sale to undo')
                : button('Delete', async () => {
                    await api(`/gift-redemptions/${r.id}`, { method: 'DELETE' });
                    toast('Redemption removed');
                    reload();
                  }, 'link')),
            },
          ],
          rows,
          empty: 'Nothing redeemed yet.',
        }));
        return () => ({});
      },
    }],
    onSubmit: async () => {},
  });
}

export async function render() {
  const gifts = await api('/gift-certificates');
  const live = gifts.filter((g) => !g.voided_at);
  const outstanding = sum(live, (g) => g.balance_cents);
  const issuedFace = sum(live, (g) => g.face_value_cents);
  const collected = sum(live, (g) => g.amount_paid_cents);

  const filter = el('input', { type: 'search', placeholder: 'Search code, purchaser, recipient…' });
  const onlyOpen = el('input', { type: 'checkbox' });
  const body = el('div');

  const draw = () => {
    const q = filter.value.trim().toLowerCase();
    const rows = gifts.filter((g) => {
      if (onlyOpen.checked && (g.voided_at || g.balance_cents <= 0)) return false;
      return !q || [g.code, g.purchaser_name, g.recipient_name, g.notes].join(' ').toLowerCase().includes(q);
    });
    body.replaceChildren(dataTable({
      columns: [
        { key: 'code', label: 'Code', render: (g) => el('div', {}, el('strong', {}, g.code), el('div', { class: 'hint' }, status(g))) },
        { key: 'issue_date', label: 'Issued', render: (g) => prettyDate(g.issue_date) },
        { key: 'expires_on', label: 'Expires', render: (g) => (g.expires_on ? prettyDate(g.expires_on) : 'No expiry') },
        { key: 'purchaser_name', label: 'Purchaser', cls: 'wrap', render: (g) => (g.purchaser_client_id ? el('a', { href: `#/clients/${g.purchaser_client_id}` }, g.purchaser_name || 'On file') : g.purchaser_name) },
        { key: 'recipient_name', label: 'Recipient', cls: 'wrap', render: (g) => (g.recipient_client_id ? el('a', { href: `#/clients/${g.recipient_client_id}` }, g.recipient_name || 'On file') : g.recipient_name) },
        { key: 'face_value_cents', label: 'Face value', align: 'num', render: (g) => money(g.face_value_cents), foot: (rs) => money(sum(rs, (g) => g.face_value_cents)) },
        { key: 'amount_paid_cents', label: 'Paid', align: 'num', render: (g) => money(g.amount_paid_cents), foot: (rs) => money(sum(rs, (g) => g.amount_paid_cents)) },
        { key: 'redeemed_cents', label: 'Redeemed', align: 'num', render: (g) => money(g.redeemed_cents), foot: (rs) => money(sum(rs, (g) => g.redeemed_cents)) },
        { key: 'balance_cents', label: 'Balance', align: 'num', render: (g) => money(g.balance_cents), foot: (rs) => money(sum(rs.filter((g) => !g.voided_at), (g) => g.balance_cents)) },
        { key: 'payment_method', label: 'Paid by', render: (g) => titleCase(g.payment_method) },
        {
          key: 'actions', label: '',
          render: (g) => el('span', { style: 'display:flex;gap:2px;flex-wrap:wrap' },
            !g.voided_at && g.balance_cents > 0 ? button('Redeem', () => redeemForm(g), 'link') : null,
            g.redeemed_cents > 0 ? button('History', () => showRedemptions(g), 'link') : null,
            button('Edit', () => giftForm(g), 'link'),
            button(g.voided_at ? 'Un-void' : 'Void', () => voidOrRestore(g), 'link'),
            g.redeemed_cents === 0 ? button('Delete', async () => {
              if (!(await confirmDialog(`Delete ${g.code}? Use Void instead if the card was really sold.`))) return;
              await api(`/gift-certificates/${g.id}`, { method: 'DELETE' });
              toast('Gift card deleted');
              reload();
            }, 'link') : null),
        },
      ],
      rows,
      empty: 'No gift cards match.',
    }));
  };
  filter.addEventListener('input', draw);
  onlyOpen.addEventListener('change', draw);
  draw();

  return el('div', {},
    pageHead('Gift cards', 'Issued, redeemed, and what is still owed',
      button('Issue a gift card', () => giftForm())),
    el('div', { class: 'tiles' },
      tile({ label: 'Outstanding liability', value: money(outstanding), hero: true, foot: 'Services still owed to card holders' }),
      tile({ label: 'Face value issued', value: money(issuedFace), foot: `${live.length} card${live.length === 1 ? '' : 's'}` }),
      tile({ label: 'Cash collected', value: money(collected), foot: collected < issuedFace ? `${money(issuedFace - collected)} given as promotion` : 'Sold at face value' }),
      tile({ label: 'Redeemed to date', value: money(sum(live, (g) => g.redeemed_cents)) })),
    el('div', { style: 'height:16px' }),
    card(null,
      el('div', { class: 'filters' },
        el('label', { class: 'field grow' }, 'Search', filter),
        el('label', { class: 'field checkline' }, onlyOpen, 'Only cards with a balance')),
      body));
}
