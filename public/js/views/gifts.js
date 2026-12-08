import {
  api, el, card, pageHead, tile, money, prettyDate, dataTable, openForm, confirmDialog, toast,
  reload, clientName, titleCase, paymentOptions, todayISO, daysBetween, sum, button, pill,
} from '../core.js';

function status(g) {
  if (g.voided_at) return pill('voided', 'muted');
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
      { name: 'payment_method', label: 'Paid by', type: 'select', span: 1, options: paymentOptions },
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
        // The form has no void control, so carry the existing state through an edit.
        body: { ...data, voided_at: existing?.voided_at || '' },
      });
      toast(existing ? 'Gift card updated' : 'Gift card issued');
      reload();
    },
  });
}

function redeemForm(g) {
  openForm({
    title: `Redeem ${g.code}`,
    values: { redeem_date: todayISO(), amount_cents: g.balance_cents },
    submitLabel: 'Record redemption',
    fields: [
      { type: 'note', label: `Balance available: ${money(g.balance_cents)}. For a treatment, record the redemption on the service instead so it lands in the right revenue line.` },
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
            { key: 'note', label: 'Note', cls: 'wrap', render: (r) => r.note || (r.service_log_id ? 'Applied to a service' : '') },
            {
              key: 'actions', label: '',
              render: (r) => (r.service_log_id
                ? el('span', { class: 'hint' }, 'edit on the service')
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
            button(g.voided_at ? 'Un-void' : 'Void', async () => {
              const voiding = !g.voided_at;
              if (voiding && !(await confirmDialog(`Void ${g.code}? Its remaining ${money(g.balance_cents)} stops counting as a liability and it can no longer be redeemed.`, { confirmLabel: 'Void card' }))) return;
              await api(`/gift-certificates/${g.id}/void`, { method: 'POST', body: { voided: voiding ? 1 : 0 } });
              toast(voiding ? `${g.code} voided` : `${g.code} restored`);
              reload();
            }, 'link'),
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
