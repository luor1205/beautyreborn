import {
  api, el, card, pageHead, tile, pill, money, prettyDate, dataTable, daysBetween, todayISO, stockText, plural, packName,
} from '../core.js';
import { serviceForm } from './services.js';

export async function render() {
  const d = await api('/reports/dashboard');
  const month = d.month_summary.earned;
  const today = d.today_summary;

  const tiles = el('div', { class: 'tiles' },
    tile({
      label: 'Revenue this month',
      value: money(month.total_revenue_cents),
      foot: `${d.month_summary.visits} visit${d.month_summary.visits === 1 ? '' : 's'} · ${d.month_summary.unique_clients} client${d.month_summary.unique_clients === 1 ? '' : 's'}`,
      hero: true,
    }),
    tile({ label: 'Net income this month', value: money(month.net_income_cents), foot: `${month.margin_pct}% margin` }),
    tile({ label: 'Collected today', value: money(today.cash.cash_in_cents), foot: `${today.visits} visit${today.visits === 1 ? '' : 's'} logged` }),
    tile({ label: 'Average ticket', value: money(d.month_summary.avg_ticket_cents), foot: 'Service + gratuity, month to date' }),
    tile({ label: 'Gift card liability', value: money(d.month_summary.gift_certificates.outstanding_liability_cents), foot: `${d.outstanding_gifts.length} card${d.outstanding_gifts.length === 1 ? '' : 's'} unredeemed` }),
    tile({
      label: 'Pre-paid client credit',
      value: money(d.month_summary.client_accounts.outstanding_liability_cents),
      foot: `${d.client_accounts.length} client${d.client_accounts.length === 1 ? '' : 's'} with a balance`,
    }),
    tile({ label: 'Inventory on hand', value: money(d.month_summary.inventory_value_cents), foot: 'At cost' }));

  const attention = [];

  if (d.low_stock.length) {
    attention.push(card('Reorder soon',
      dataTable({
        columns: [
          { key: 'name', label: 'Product', cls: 'wrap' },
          { key: 'qty_on_hand', label: 'On hand', align: 'num', render: (r) => stockText(r, r.qty_on_hand) },
          { key: 'reorder_level', label: 'Reorder at', align: 'num', render: (r) => `${r.reorder_level} ${plural(packName(r), r.reorder_level)}` },
          { key: 'supplier', label: 'Supplier' },
        ],
        rows: d.low_stock,
      })));
  }

  if (d.expiring_gifts.length) {
    attention.push(card('Gift cards expiring within 60 days',
      dataTable({
        columns: [
          { key: 'code', label: 'Code' },
          { key: 'recipient_name', label: 'Recipient', cls: 'wrap' },
          { key: 'balance_cents', label: 'Balance', align: 'num', render: (r) => money(r.balance_cents) },
          {
            key: 'expires_on', label: 'Expires',
            render: (r) => {
              const days = daysBetween(todayISO(), r.expires_on);
              return el('span', {}, prettyDate(r.expires_on), ' ',
                pill(days < 0 ? 'past due' : `${days}d`, days < 0 ? 'critical' : days <= 14 ? 'serious' : 'warning'));
            },
          },
        ],
        rows: d.expiring_gifts,
      })));
  }

  if (d.client_accounts.length) {
    attention.push(card('Clients with pre-paid credit',
      dataTable({
        columns: [
          { key: 'name', label: 'Client', cls: 'wrap', render: (c) => el('a', { href: `#/clients/${c.id}` }, `${c.first_name} ${c.last_name}`.trim()) },
          { key: 'account_balance_cents', label: 'Balance', align: 'num', render: (c) => money(c.account_balance_cents), foot: (rs) => money(rs.reduce((t, c) => t + c.account_balance_cents, 0)) },
          { key: 'account_deposited_cents', label: 'Loaded', align: 'num', render: (c) => money(c.account_deposited_cents) },
          { key: 'last_visit', label: 'Last visit', render: (c) => prettyDate(c.last_visit) },
        ],
        rows: d.client_accounts,
      })));
  }

  if (d.lapsed_clients.length) {
    attention.push(card('Clients not seen in 90+ days',
      dataTable({
        columns: [
          { key: 'name', label: 'Client', cls: 'wrap', render: (r) => el('a', { href: `#/clients/${r.id}` }, `${r.first_name} ${r.last_name}`.trim()) },
          { key: 'last_visit', label: 'Last visit', render: (r) => prettyDate(r.last_visit) },
          { key: 'visit_count', label: 'Visits', align: 'num' },
          { key: 'phone', label: 'Phone' },
        ],
        rows: d.lapsed_clients.slice(0, 12),
      })));
  }

  return el('div', {},
    pageHead('Dashboard', `${prettyDate(d.today)} · month to date`,
      el('button', { type: 'button', onclick: () => serviceForm() }, 'Log a service')),
    tiles,
    el('div', { style: 'height:16px' }),
    card('Recent services',
      dataTable({
        columns: [
          { key: 'service_date', label: 'Date', render: (r) => prettyDate(r.service_date) },
          { key: 'client_name', label: 'Client', cls: 'wrap', render: (r) => el('a', { href: `#/clients/${r.client_id}` }, r.client_name) },
          { key: 'service_type_name', label: 'Service', cls: 'wrap' },
          { key: 'price_cents', label: 'Price', align: 'num', render: (r) => money(r.price_cents) },
          { key: 'gratuity_cents', label: 'Gratuity', align: 'num', render: (r) => money(r.gratuity_cents) },
        ],
        rows: d.recent_services,
        empty: 'No services logged yet — add your first one from the Services page.',
      })),
    attention.length ? el('div', { class: 'grid cols-2', style: 'margin-top:16px' }, attention) : null);
}
