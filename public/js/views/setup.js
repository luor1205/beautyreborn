import {
  api, el, card, pageHead, money, dataTable, openForm, confirmDialog, toast, reload,
  button, pill, EXPORTS,
} from '../core.js';

function serviceTypeForm(existing) {
  openForm({
    title: existing ? `Edit ${existing.name}` : 'New service type',
    values: existing || { default_minutes: 60 },
    submitLabel: existing ? 'Save changes' : 'Add service',
    fields: [
      { name: 'name', label: 'Service name', type: 'text', required: true, placeholder: 'Signature facial' },
      { name: 'default_price_cents', label: 'Standard price', type: 'money', span: 1 },
      {
        name: 'package_price_cents', label: 'Package price', type: 'money', span: 1,
        hint: 'Charged when the client pays from pre-paid credit. Leave at 0 for no package rate.',
      },
      { name: 'default_minutes', label: 'Minutes', type: 'number', span: 1 },
      { name: 'notes', label: 'Description', type: 'textarea', rows: 2 },
      { name: 'active', label: 'Offered', type: 'checkbox', default: existing ? !!existing.active : true },
    ],
    onSubmit: async (data) => {
      await api(existing ? `/service-types/${existing.id}` : '/service-types', {
        method: existing ? 'PUT' : 'POST',
        body: data,
      });
      toast(existing ? 'Service updated' : 'Service added');
      reload();
    },
  });
}

function passwordForm(passwordSet) {
  openForm({
    title: passwordSet ? 'Change password' : 'Set a password',
    submitLabel: 'Save password',
    fields: [
      passwordSet
        ? { name: 'current', label: 'Current password', type: 'password', required: true }
        : { type: 'note', label: 'Setting a password turns on sign-in, even on this computer.' },
      { name: 'password', label: 'New password', type: 'password', required: true, hint: 'At least 8 characters' },
      { name: 'confirm', label: 'Confirm new password', type: 'password', required: true },
    ],
    onSubmit: async (data) => {
      if (data.password !== data.confirm) throw new Error('Those two passwords do not match.');
      await api('/auth/change-password', {
        method: 'POST',
        body: { current: data.current || '', password: data.password },
      });
      toast('Password saved. Other devices will need to sign in again.');
      reload();
    },
  });
}

async function securityCard() {
  const status = await fetch('/api/auth/status').then((r) => r.json()).catch(() => ({}));
  return card('Access',
    el('p', { style: 'margin-top:0' },
      status.password_set
        ? 'Sign-in is on. Changing the password signs out every other device.'
        : 'No password is set. That is fine while the app only listens on this computer, but it must be set before anything else on your network can reach it.'),
    el('div', { class: 'actions' },
      button(status.password_set ? 'Change password' : 'Set a password', () => passwordForm(status.password_set))));
}

export async function render() {
  const types = await api('/service-types');
  const security = await securityCard();

  const exportRow = Object.entries(EXPORTS).map(([what, label]) =>
    el('a', { href: `/api/export/${what}.csv` },
      el('button', { class: 'ghost sm', type: 'button' }, label)));

  return el('div', {},
    pageHead('Setup', 'Your service menu and your data',
      button('New service type', () => serviceTypeForm())),

    card('Service menu',
      dataTable({
        columns: [
          { key: 'name', label: 'Service', cls: 'wrap', render: (t) => el('div', {}, t.name, t.active ? null : ' ', t.active ? null : pill('not offered', 'muted'), t.notes ? el('div', { class: 'hint' }, t.notes) : null) },
          { key: 'default_price_cents', label: 'Standard price', align: 'num', render: (t) => money(t.default_price_cents) },
          {
            key: 'package_price_cents', label: 'Package price', align: 'num',
            render: (t) => (t.package_price_cents
              ? el('span', {}, money(t.package_price_cents), ' ',
                  pill(`save ${money(t.default_price_cents - t.package_price_cents)}`, 'good'))
              : '—'),
          },
          { key: 'default_minutes', label: 'Minutes', align: 'num' },
          {
            key: 'actions', label: '',
            render: (t) => el('span', { style: 'display:flex;gap:4px' },
              button('Edit', () => serviceTypeForm(t), 'link'),
              button('Delete', async () => {
                if (!(await confirmDialog(`Delete "${t.name}"? Past services keep their own recorded price either way — untick "Offered" if you just want it off the menu.`))) return;
                try {
                  await api(`/service-types/${t.id}`, { method: 'DELETE' });
                  toast('Service type deleted');
                  reload();
                } catch (err) {
                  toast(err.message, 'err');
                }
              }, 'link')),
          },
        ],
        rows: types,
        empty: 'No service types yet. Add the treatments you offer so logging a visit is two clicks.',
      })),

    security,

    card('Your data',
      el('p', { style: 'margin-top:0' },
        'Everything lives in a single SQLite file on this computer — ',
        el('code', {}, 'data/beautyreborn.db'),
        '. Nothing is sent anywhere.'),
      el('p', {}, el('strong', {}, 'Back it up'), ' by running ', el('code', {}, 'npm run backup'),
        ' , which writes a timestamped copy into ', el('code', {}, 'data/backups/'), '. Copy that folder somewhere off this machine from time to time.'),
      el('div', { class: 'actions', style: 'margin-top:12px' },
        el('span', { class: 'hint' }, 'Download a spreadsheet copy:'), ...exportRow)),

    card('How the accounting adds up',
      el('ul', { style: 'margin:0; padding-left:20px; line-height:1.7' },
        el('li', {}, el('strong', {}, 'Service price'), ' is revenue on the day of the treatment.'),
        el('li', {}, el('strong', {}, 'Gratuity'), ' is tracked separately on every service and included in revenue, since you are the one performing the work.'),
        el('li', {}, el('strong', {}, 'Selling a gift card'), ' brings in cash but is not revenue yet — it sits as a liability until the card is used.'),
        el('li', {}, el('strong', {}, 'Redeeming a gift card'), ' is revenue with no cash, which is why the earned and cash statements differ. Apply a card on the visit, or on the Sell form for a product, and that visit or sale is the revenue. A redemption made on the Gift cards page alone counts as revenue on its own line.'),
        el('li', {}, el('strong', {}, 'Voiding a gift card'), ' with value left on it asks whether that value was refunded or lapsed. A refund is cash out on the day you void the card. Lapsed value is revenue that day, up to what was actually paid for the card. The original sale stays as cash in the month it happened.'),
        el('li', {}, el('strong', {}, 'Loading pre-paid funds'), ' works the same way: cash when the client pays you, a liability until they use it, revenue as they do. Each visit paid from credit earns the package price you set above.'),
        el('li', {}, el('strong', {}, 'Receiving stock'), ' is cash out; product only becomes a cost once it is sold, used in a treatment, or written off.'),
        el('li', {}, el('strong', {}, 'Expenses'), ' are rent, utilities and the like — things that are not product.'))));
}
