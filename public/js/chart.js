/* Monthly revenue vs. net income: grouped columns on one shared dollar axis
   (never two y-scales), with legend, one selective direct label, a hover
   tooltip, and a table view so the numbers are never gated behind color. */

import { el, money, moneyShort, prettyMonth, dataTable, sum } from './core.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs = {}) => {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    node.setAttribute(k, v);
  }
  return node;
};

const SERIES = [
  { key: 'revenue_cents', label: 'Revenue', color: 'var(--series-1)' },
  { key: 'net_income_cents', label: 'Net income', color: 'var(--series-2)' },
];

/** Round a value axis to clean steps so ticks read as 0 / 2,000 / 4,000. */
function niceScale(min, max, targetTicks = 5) {
  if (min === max) { min = Math.min(0, min); max = Math.max(0, max || 1); }
  const span = max - min || 1;
  const rough = span / targetTicks;
  const mag = 10 ** Math.floor(Math.log10(rough));
  const norm = rough / mag;
  const step = mag * (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10);
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let t = lo; t <= hi + step / 2; t += step) ticks.push(Math.round(t));
  return { lo, hi, ticks };
}

/** Column with a 4px rounded data-end and a square baseline end. */
function columnPath(x, w, yValue, yZero) {
  const up = yValue <= yZero;
  const top = Math.min(yValue, yZero);
  const h = Math.abs(yZero - yValue);
  const r = Math.min(4, w / 2, h);
  if (h < 0.5) return `M${x},${yZero}h${w}`;
  return up
    ? `M${x},${top + h}L${x},${top + r}Q${x},${top} ${x + r},${top}L${x + w - r},${top}Q${x + w},${top} ${x + w},${top + r}L${x + w},${top + h}Z`
    : `M${x},${top}L${x},${top + h - r}Q${x},${top + h} ${x + r},${top + h}L${x + w - r},${top + h}Q${x + w},${top + h} ${x + w},${top + h - r}L${x + w},${top}Z`;
}

export function monthlyTrendChart(rows) {
  const chart = el('div', { class: 'chart' });
  const legend = el('div', { class: 'legend', style: 'margin-bottom:10px' },
    SERIES.map((s) =>
      el('span', { class: 'key' },
        el('span', { class: 'swatch', style: `background:${s.color}` }),
        s.label)));

  if (!rows.length) {
    return el('div', {}, legend, el('div', { class: 'empty' }, 'No activity recorded in this period yet.'));
  }

  const tooltip = el('div', { class: 'tooltip', style: 'display:none' });
  chart.append(tooltip);

  const draw = () => {
    const width = Math.max(chart.clientWidth || 640, 320);
    const H = 300;
    const pad = { top: 28, right: 16, bottom: 34, left: 62 };
    const plotW = width - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;

    const lows = rows.map((r) => Math.min(r.revenue_cents, r.net_income_cents));
    const highs = rows.map((r) => Math.max(r.revenue_cents, r.net_income_cents));
    const { lo, hi, ticks } = niceScale(Math.min(0, ...lows), Math.max(0, ...highs));
    const y = (v) => pad.top + plotH - ((v - lo) / (hi - lo)) * plotH;
    const yZero = y(0);

    const bandW = plotW / rows.length;
    const groupW = Math.min(bandW * 0.72, 24 * SERIES.length + 2);
    const barW = (groupW - 2) / SERIES.length; // the 2px surface gap between neighbours
    const bandX = (i) => pad.left + i * bandW;
    const groupX = (i) => bandX(i) + (bandW - groupW) / 2;

    const svg = svgEl('svg', { viewBox: `0 0 ${width} ${H}`, width, height: H, role: 'img' });
    svg.append(svgEl('title', {}));
    svg.lastChild.textContent = 'Monthly revenue and net income';

    for (const t of ticks) {
      const ty = y(t);
      svg.append(svgEl('line', {
        class: t === 0 ? 'axisline' : 'gridline',
        x1: pad.left, x2: pad.left + plotW, y1: ty, y2: ty,
      }));
      const label = svgEl('text', { x: pad.left - 10, y: ty + 4, 'text-anchor': 'end' });
      label.textContent = moneyShort(t);
      svg.append(label);
    }

    // The month with the largest revenue is the only directly labelled value;
    // the axis, legend and tooltip carry everything else.
    const peak = rows.reduce((best, r, i) => (r.revenue_cents > rows[best].revenue_cents ? i : best), 0);

    rows.forEach((row, i) => {
      SERIES.forEach((s, si) => {
        const x = groupX(i) + si * (barW + 2);
        svg.append(svgEl('path', {
          d: columnPath(x, barW, y(row[s.key]), yZero),
          fill: s.color,
        }));
      });

      const xLabel = svgEl('text', { x: bandX(i) + bandW / 2, y: H - pad.bottom + 18, 'text-anchor': 'middle' });
      xLabel.textContent = prettyMonth(row.month);
      svg.append(xLabel);

      if (i === peak && rows.length > 1) {
        const text = svgEl('text', {
          x: groupX(i) + barW / 2,
          y: y(row.revenue_cents) - 8,
          'text-anchor': 'middle',
          class: 'vlabel',
        });
        text.textContent = moneyShort(row.revenue_cents);
        svg.append(text);
      }
    });

    // Hit bands are the full column slot, which is far easier to hover than a bar.
    rows.forEach((row, i) => {
      const band = svgEl('rect', {
        class: 'band', x: bandX(i), y: pad.top, width: bandW, height: plotH,
      });
      band.addEventListener('pointerenter', () => {
        band.classList.add('on');
        tooltip.replaceChildren(
          el('div', { class: 'tt-title' }, prettyMonth(row.month)),
          ...SERIES.map((s) =>
            el('div', { class: 'tt-row' },
              el('span', { class: 'k' },
                el('span', { class: 'swatch', style: `background:${s.color};width:9px;height:9px;border-radius:2px` }),
                s.label),
              el('span', {}, money(row[s.key])))),
          el('div', { class: 'tt-row' }, el('span', { class: 'k' }, 'Costs & expenses'), el('span', {}, money(row.expenses_cents))),
          el('div', { class: 'tt-row' }, el('span', { class: 'k' }, 'Visits'), el('span', {}, row.visits)));
        tooltip.style.display = 'block';
        const left = Math.min(Math.max(bandX(i) + bandW / 2 - 85, 4), width - 180);
        tooltip.style.left = `${left}px`;
        tooltip.style.top = `${pad.top + 4}px`;
      });
      band.addEventListener('pointerleave', () => {
        band.classList.remove('on');
        tooltip.style.display = 'none';
      });
      svg.append(band);
    });

    chart.querySelector('svg')?.remove();
    chart.prepend(svg);
  };

  // clientWidth is 0 until the node is in the document, so draw on first layout.
  requestAnimationFrame(draw);
  new ResizeObserver(() => { if (chart.clientWidth) draw(); }).observe(chart);

  const table = el('div', { style: 'display:none; margin-top:14px' },
    dataTable({
      columns: [
        { key: 'month', label: 'Month', render: (r) => prettyMonth(r.month) },
        { key: 'visits', label: 'Visits', align: 'num', foot: (rs) => sum(rs, (r) => r.visits) },
        { key: 'revenue_cents', label: 'Revenue', align: 'num', render: (r) => money(r.revenue_cents), foot: (rs) => money(sum(rs, (r) => r.revenue_cents)) },
        { key: 'expenses_cents', label: 'Costs & expenses', align: 'num', render: (r) => money(r.expenses_cents), foot: (rs) => money(sum(rs, (r) => r.expenses_cents)) },
        { key: 'net_income_cents', label: 'Net income', align: 'num', render: (r) => money(r.net_income_cents), foot: (rs) => money(sum(rs, (r) => r.net_income_cents)) },
        { key: 'net_cash_cents', label: 'Net cash', align: 'num', render: (r) => money(r.net_cash_cents), foot: (rs) => money(sum(rs, (r) => r.net_cash_cents)) },
      ],
      rows,
    }));

  const toggle = el('button', {
    class: 'ghost sm', type: 'button',
    onclick: () => {
      const showing = table.style.display !== 'none';
      table.style.display = showing ? 'none' : 'block';
      toggle.textContent = showing ? 'Table view' : 'Hide table';
    },
  }, 'Table view');

  return el('div', {},
    el('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap' },
      legend, toggle),
    chart, table);
}
