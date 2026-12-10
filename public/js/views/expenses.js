import {
  api, el, card, pageHead, tile, money, prettyDate, dataTable, openForm, confirmDialog, toast,
  reload, todayISO, rangeControl, query, sum, button, EXPENSE_CATEGORIES,
} from '../core.js';
import { orderForm } from './orders.js';

function expenseForm(existing) {
  openForm({
    title: existing ? 'Edit expense' : 'Record an expense',
    values: existing || { expense_date: todayISO(), category: 'Supplies' },
    submitLabel: existing ? 'Save changes' : 'Record expense',
    fields: [
      { name: 'expense_date', label: 'Date', type: 'date', required: true, span: 1 },
      { name: 'amount_cents', label: 'Amount', type: 'money', required: true, span: 1 },
      {
        name: 'category', label: 'Category', type: 'select', span: 1,
        options: EXPENSE_CATEGORIES.map((c) => ({ value: c, label: c })),
      },
      { name: 'vendor', label: 'Paid to', type: 'text', span: 1 },
      { name: 'note', label: 'Note', type: 'textarea', rows: 2 },
      { type: 'note', label: 'Product purchases belong in Inventory → Receive an order, so they land in cost of goods rather than here. Supplies on the same receipt can go on the order too.' },
    ],
    onSubmit: async (data) => {
      await api(existing ? `/expenses/${existing.id}` : '/expenses', {
        method: existing ? 'PUT' : 'POST',
        body: data,
      });
      toast(existing ? 'Expense updated' : 'Expense recorded');
      reload();
    },
  });
}

export async function render() {
  const body = el('div');
  const tiles = el('div', { class: 'tiles', style: 'margin-bottom:16px' });
  const byCategory = el('div');
  const range = rangeControl('expenses', load);

  async function load({ from, to }) {
    const [rows, grouped] = await Promise.all([
      api(`/expenses?${query({ from, to })}`),
      api(`/reports/expenses-by-category?${query({ from, to })}`),
    ]);
    const total = sum(rows, (r) => r.amount_cents);

    tiles.replaceChildren(
      tile({ label: 'Operating expenses', value: money(total), hero: true, foot: `${rows.length} entr${rows.length === 1 ? 'y' : 'ies'}` }),
      tile({ label: 'Largest category', value: grouped[0] ? grouped[0].category : '—', foot: grouped[0] ? money(grouped[0].total_cents) : null }),
      tile({ label: 'Average entry', value: money(rows.length ? Math.round(total / rows.length) : 0) }));

    byCategory.replaceChildren(dataTable({
      columns: [
        { key: 'category', label: 'Category' },
        { key: 'count', label: 'Entries', align: 'num' },
        { key: 'total_cents', label: 'Total', align: 'num', render: (r) => money(r.total_cents), foot: (rs) => money(sum(rs, (r) => r.total_cents)) },
        { key: 'share', label: 'Share', align: 'num', render: (r) => `${total ? ((r.total_cents / total) * 100).toFixed(1) : '0.0'}%` },
      ],
      rows: grouped,
      empty: 'Nothing to summarise yet.',
    }));

    body.replaceChildren(dataTable({
      columns: [
        { key: 'expense_date', label: 'Date', render: (r) => prettyDate(r.expense_date) },
        { key: 'category', label: 'Category' },
        { key: 'vendor', label: 'Paid to', cls: 'wrap' },
        { key: 'amount_cents', label: 'Amount', align: 'num', render: (r) => money(r.amount_cents), foot: (rs) => money(sum(rs, (r) => r.amount_cents)) },
        { key: 'note', label: 'Note', cls: 'wrap' },
        {
          key: 'actions', label: '',
          // An expense from a supplier order changes with the order.
          render: (r) => (r.purchase_order_id ? button('Open order', () => orderForm(r.purchase_order_id), 'link') : el('span', { style: 'display:flex;gap:4px' },
            button('Edit', () => expenseForm(r), 'link'),
            button('Delete', async () => {
              if (!(await confirmDialog('Delete this expense?'))) return;
              await api(`/expenses/${r.id}`, { method: 'DELETE' });
              toast('Expense deleted');
              reload();
            }, 'link'))),
        },
      ],
      rows,
      empty: 'No expenses in this period.',
    }));
  }

  await load(range.value);

  return el('div', {},
    pageHead('Expenses', 'Rent, utilities, supplies — everything that is not product cost',
      button('Record an expense', () => expenseForm())),
    range.node,
    tiles,
    el('div', { class: 'grid cols-2' },
      card('By category', byCategory),
      card('Entries', body)));
}
