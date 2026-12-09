import {
  api, el, card, pageHead, tile, money, prettyDate, dataTable, rangeControl, query, sum,
  titleCase, pct, EXPORTS, pill,
} from '../core.js';
import { monthlyTrendChart } from '../chart.js';

/** Let a card span every column of its grid, for tables too wide for half. */
const fullWidth = (node) => {
  node.classList.add('full');
  return node;
};

/** A labelled money line in one of the statements. */
const line = (label, cents, { sub = false, total = false, negate = false } = {}) =>
  el('tr', { class: [sub ? 'sub' : '', total ? 'total' : ''].join(' ').trim() || null },
    el('td', {}, label),
    el('td', { class: 'amt' }, `${negate && cents ? '(' : ''}${money(negate ? Math.abs(cents) : cents)}${negate && cents ? ')' : ''}`));

const statement = (caption, rows) =>
  el('table', { class: 'ledger' },
    el('caption', {}, caption),
    el('tbody', {}, rows));

export async function render() {
  const head = el('div');
  const tiles = el('div', { class: 'tiles', style: 'margin-bottom:16px' });
  const statements = el('div', { class: 'grid cols-2' });
  const trend = el('div');
  const breakdowns = el('div', { class: 'grid cols-2' });

  // Year to date by default: the month-by-month trend needs more than one month.
  const range = rangeControl('accounting', load, 'year');

  async function load({ from, to }) {
    const q = query({ from, to });
    const [s, monthly, byType, byMethod, byCategory, topClients, byRate, accounts] = await Promise.all([
      api(`/reports/summary?${q}`),
      api(`/reports/monthly?${q}`),
      api(`/reports/by-service-type?${q}`),
      api(`/reports/by-payment-method?${q}`),
      api(`/reports/expenses-by-category?${q}`),
      api(`/reports/top-clients?${q}&limit=10`),
      api(`/reports/by-rate?${q}`),
      api('/accounts'),
    ]);
    const e = s.earned;
    const c = s.cash;
    const g = s.gift_certificates;
    const a = s.client_accounts;

    head.textContent = `${prettyDate(s.from === '0001-01-01' ? null : s.from)} — ${prettyDate(s.to === '9999-12-31' ? null : s.to)}`;

    tiles.replaceChildren(
      tile({ label: 'Net income', value: money(e.net_income_cents), hero: true, foot: `${pct(e.margin_pct)} of revenue · revenue recognised when earned` }),
      tile({ label: 'Total revenue', value: money(e.total_revenue_cents), foot: `${money(e.service_revenue_cents)} services · ${money(e.retail_revenue_cents)} retail` }),
      tile({ label: 'Net cash movement', value: money(c.net_cash_cents), foot: `${money(c.cash_in_cents)} in · ${money(c.cash_out_cents)} out` }),
      tile({ label: 'Visits', value: String(s.visits), foot: `${s.unique_clients} client${s.unique_clients === 1 ? '' : 's'} · ${money(s.avg_ticket_cents)} average ticket` }),
      tile({ label: 'Gift card liability', value: money(g.outstanding_liability_cents), foot: 'Unredeemed value as of the end date' }),
      tile({
        label: 'Pre-paid client credit',
        value: money(a.outstanding_liability_cents),
        foot: `${accounts.length} client${accounts.length === 1 ? '' : 's'} holding a balance`,
      }));

    statements.replaceChildren(
      card(null, statement('Earned basis — revenue counted on the day the service happened. This is the profitability number.', [
        line('Service revenue', e.service_revenue_cents, { sub: true }),
        line('Retail product sales', e.retail_revenue_cents, { sub: true }),
        line('Gratuities', e.gratuities_cents, { sub: true }),
        line('Gift card value redeemed outside a visit or sale', e.gift_redeemed_other_cents, { sub: true }),
        line('Lapsed gift card value', e.gift_lapsed_cents, { sub: true }),
        line('Total revenue', e.total_revenue_cents, { total: true }),
        line('Product sold at cost', e.retail_cogs_cents, { sub: true, negate: true }),
        line('Back-bar product used in treatments', e.back_bar_cost_cents, { sub: true, negate: true }),
        line('Product written off', e.waste_cost_cents, { sub: true, negate: true }),
        line('Gross profit', e.gross_profit_cents, { total: true }),
        line('Operating expenses', e.operating_expenses_cents, { sub: true, negate: true }),
        line('Net income', e.net_income_cents, { total: true }),
      ])),
      card(null, statement('Cash basis — money that actually moved. A gift card or a pre-paid load is cash the day the client pays, revenue the day they use it.', [
        line('Collected from services & gratuities', c.from_services_cents, { sub: true }),
        line('Collected from retail', c.from_retail_cents, { sub: true }),
        line('Gift cards sold', c.from_gift_sales_cents, { sub: true }),
        line('Pre-paid funds loaded', c.from_account_loads_cents, { sub: true }),
        line('Cash in', c.cash_in_cents, { total: true }),
        line('Inventory purchased', c.inventory_purchases_cents, { sub: true, negate: true }),
        line('Operating expenses', c.operating_expenses_cents, { sub: true, negate: true }),
        line('Pre-paid funds refunded', c.account_refunds_cents, { sub: true, negate: true }),
        line('Gift cards refunded on voiding', c.gift_refunds_cents, { sub: true, negate: true }),
        line('Cash out', c.cash_out_cents, { total: true }),
        line('Net cash movement', c.net_cash_cents, { total: true }),
      ])));

    trend.replaceChildren(card('Month by month', monthlyTrendChart(monthly)));

    breakdowns.replaceChildren(
      card('Revenue by service', dataTable({
        columns: [
          { key: 'name', label: 'Service', cls: 'wrap' },
          { key: 'visits', label: 'Visits', align: 'num', foot: (rs) => sum(rs, (r) => r.visits) },
          { key: 'avg_price_cents', label: 'Average', align: 'num', render: (r) => money(r.avg_price_cents) },
          { key: 'revenue_cents', label: 'Revenue', align: 'num', render: (r) => money(r.revenue_cents), foot: (rs) => money(sum(rs, (r) => r.revenue_cents)) },
          { key: 'gratuity_cents', label: 'Gratuity', align: 'num', render: (r) => money(r.gratuity_cents), foot: (rs) => money(sum(rs, (r) => r.gratuity_cents)) },
        ],
        rows: byType,
        empty: 'No services in this period.',
      })),
      fullWidth(card('How clients paid',
        el('p', { class: 'hint' }, 'Money received by method, to check against each statement. Gift card and pre-paid value was paid for when it was sold or loaded, so it is shown below rather than counted again.'),
        dataTable({
          columns: [
            { key: 'payment_method', label: 'Method', render: (r) => titleCase(r.payment_method) },
            ...[
              ['services_cents', 'Visits'],
              ['retail_cents', 'Retail'],
              ['gift_sales_cents', 'Gift cards sold'],
              ['account_loads_cents', 'Pre-paid loaded'],
            ].map(([key, label]) => ({
              key, label, align: 'num',
              render: (r) => (r[key] ? money(r[key]) : '—'),
              foot: (rs) => money(sum(rs, (r) => r[key])),
            })),
            { key: 'refunds_cents', label: 'Refunded', align: 'num', render: (r) => (r.refunds_cents ? money(-r.refunds_cents) : '—'), foot: (rs) => money(-sum(rs, (r) => r.refunds_cents)) },
            { key: 'net_cents', label: 'Net', align: 'num', render: (r) => el('strong', {}, money(r.net_cents)), foot: (rs) => money(sum(rs, (r) => r.net_cents)) },
          ],
          rows: byMethod.methods,
          empty: 'No money received in this period.',
        }),
        el('p', { class: 'hint', style: 'margin-top:10px' },
          `Also paid from gift cards: ${money(byMethod.gift_card_used_cents)} · from pre-paid credit: ${money(byMethod.prepaid_used_cents)}`))),
      card('Operating expenses by category', dataTable({
        columns: [
          { key: 'category', label: 'Category' },
          { key: 'count', label: 'Entries', align: 'num' },
          { key: 'total_cents', label: 'Total', align: 'num', render: (r) => money(r.total_cents), foot: (rs) => money(sum(rs, (r) => r.total_cents)) },
        ],
        rows: byCategory,
        empty: 'No expenses in this period.',
      })),
      card('Top clients', dataTable({
        columns: [
          { key: 'client_name', label: 'Client', cls: 'wrap', render: (r) => el('a', { href: `#/clients/${r.id}` }, r.client_name) },
          { key: 'visits', label: 'Visits', align: 'num' },
          { key: 'total_cents', label: 'Spent', align: 'num', render: (r) => money(r.total_cents) },
          { key: 'last_visit', label: 'Last visit', render: (r) => prettyDate(r.last_visit) },
        ],
        rows: topClients,
        empty: 'No services in this period.',
      })),
      card('Pre-paid client accounts', statement('Loaded funds are a liability until the client uses them.', [
        line('Funds loaded this period', a.loaded_cents, { sub: true }),
        line('Credit spent on services', a.redeemed_cents, { sub: true }),
        line('Refunded to clients', a.refunded_cents, { sub: true }),
        line('Outstanding liability', a.outstanding_liability_cents, { total: true }),
        line(`Earned at the package rate (${a.package_visits} visit${a.package_visits === 1 ? '' : 's'})`, a.package_revenue_cents, { total: true }),
      ])),
      card('Standard versus package pricing', dataTable({
        columns: [
          { key: 'name', label: 'Service', cls: 'wrap' },
          { key: 'rate', label: 'Rate', render: (r) => (r.rate === 'package' ? pill('package', 'serious') : 'Standard') },
          { key: 'visits', label: 'Visits', align: 'num', foot: (rs) => sum(rs, (r) => r.visits) },
          { key: 'avg_price_cents', label: 'Average charged', align: 'num', render: (r) => money(r.avg_price_cents) },
          { key: 'revenue_cents', label: 'Revenue', align: 'num', render: (r) => money(r.revenue_cents), foot: (rs) => money(sum(rs, (r) => r.revenue_cents)) },
        ],
        rows: byRate,
        empty: 'No services in this period.',
      })),
      accounts.length ? card('Who is holding credit', dataTable({
        columns: [
          { key: 'name', label: 'Client', cls: 'wrap', render: (r) => el('a', { href: `#/clients/${r.id}` }, `${r.first_name} ${r.last_name}`.trim()) },
          { key: 'account_deposited_cents', label: 'Loaded', align: 'num', render: (r) => money(r.account_deposited_cents) },
          { key: 'account_balance_cents', label: 'Balance', align: 'num', render: (r) => money(r.account_balance_cents), foot: (rs) => money(sum(rs, (r) => r.account_balance_cents)) },
          { key: 'last_visit', label: 'Last visit', render: (r) => prettyDate(r.last_visit) },
        ],
        rows: accounts,
      })) : null,
      card('Gift card movement', statement('Issued value is a liability until it is used.', [
        line('Face value issued', g.face_issued_cents, { sub: true }),
        line('Cash collected on issue', g.cash_collected_cents, { sub: true }),
        line('Redeemed in this period', g.redeemed_cents, { sub: true }),
        line('Refunded when voided', g.refunded_cents, { sub: true }),
        line('Lapsed when voided', g.lapsed_cents, { sub: true }),
        line('Outstanding liability', g.outstanding_liability_cents, { total: true }),
      ])),
      card('Inventory', statement('Valued at what you paid for it.', [
        line('Purchased this period', c.inventory_purchases_cents, { sub: true }),
        line('Consumed in treatments', e.back_bar_cost_cents, { sub: true }),
        line('Sold at cost', e.retail_cogs_cents, { sub: true }),
        line('Written off', e.waste_cost_cents, { sub: true }),
        line('On hand now, at cost', s.inventory_value_cents, { total: true }),
      ])));
  }

  await load(range.value);

  const exportLinks = Object.entries(EXPORTS).map(([what, label]) =>
    el('a', { href: `/api/export/${what}.csv` },
      el('button', { class: 'ghost sm', type: 'button' }, label)));

  return el('div', {},
    pageHead('Accounting', head, el('span', { class: 'hint' }, 'Export CSV:'), ...exportLinks),
    range.node,
    tiles,
    statements,
    el('div', { style: 'height:16px' }),
    trend,
    el('div', { style: 'height:16px' }),
    breakdowns);
}
