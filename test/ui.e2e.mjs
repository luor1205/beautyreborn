/* End-to-end test. Drives the real UI in headless Chrome over the DevTools
   Protocol: opens each modal form, fills it, submits it, and checks the server
   actually recorded the row.

   Needs the app running (`npm start`) against a database seeded with demo data
   (`npm run seed`), since it reuses the demo gift cards. Run it with:

     npm run test:ui

   Node's WebSocket client is still flagged on Node 21, hence the flag in the
   npm script. */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
].filter(Boolean);

const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!CHROME) {
  console.log('Skipping UI test: no Chrome found. Set CHROME_PATH to run it.');
  process.exit(0);
}

/** Which instance to drive, and the password to use if it asks for one. */
const BASE = process.env.BR_URL || 'http://127.0.0.1:4000';
const PASSWORD = process.env.BR_TEST_PASSWORD || 'test-password-1234';

const PORT = 9335;
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${mkdtempSync(join(tmpdir(), 'br-ui-'))}`,
  // CI runners restrict the user namespaces Chrome's sandbox needs.
  ...(process.env.CI ? ['--no-sandbox'] : []),
  'about:blank',
], { stdio: 'ignore' });

let ws, id = 0;
const pending = new Map();
const send = (method, params = {}) =>
  new Promise((res, rej) => { pending.set(++id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });

async function connect() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) {
        ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((r) => { ws.onopen = r; });
        ws.onmessage = (e) => {
          const msg = JSON.parse(e.data);
          const p = pending.get(msg.id);
          if (!p) return;
          pending.delete(msg.id);
          msg.error ? p.rej(new Error(JSON.stringify(msg.error))) : p.res(msg.result);
        };
        return;
      }
    } catch {}
    await sleep(250);
  }
  throw new Error('could not attach to Chrome');
}

async function js(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval failed');
  return r.result.value;
}

const goto = async (hash) => {
  await js(`location.hash = ${JSON.stringify(hash)}`);
  await sleep(1200);
};

/** Click a button by its visible text. */
const click = (text, scope = 'document') =>
  js(`(() => {
    const btns = [...${scope}.querySelectorAll('button, a')];
    const hit = btns.find(b => b.textContent.trim() === ${JSON.stringify(text)});
    if (!hit) throw new Error('no clickable "' + ${JSON.stringify(text)} + '"');
    hit.click(); return true;
  })()`);

const setField = (label, value) =>
  js(`(() => {
    const field = [...document.querySelectorAll('#modal-root label.field')]
      .find(l => l.textContent.trim().startsWith(${JSON.stringify(label)}));
    if (!field) throw new Error('no field "' + ${JSON.stringify(label)} + '" — have: ' +
      [...document.querySelectorAll('#modal-root label.field')].map(l=>l.textContent.trim().slice(0,28)).join(' | '));
    const input = field.querySelector('input, select, textarea');
    const want = ${JSON.stringify(String(value))};
    input.value = want;
    // A select silently ignores a value with no matching option, which would
    // otherwise show up as a confusing failure much later.
    if (input.value !== want) {
      throw new Error('field "' + ${JSON.stringify(label)} + '" rejected "' + want + '"; options: ' +
        [...(input.options || [])].map(o => o.value + '=' + o.textContent.slice(0, 20)).join(' , '));
    }
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return input.value;
  })()`);

const modalError = () => js(`(() => {
  const e = document.querySelector('#modal-root .form-error');
  return e && e.style.display !== 'none' ? e.textContent : null;
})()`);

const modalOpen = () => js(`!!document.querySelector('#modal-root .modal')`);

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const apiGet = (p) => js(`fetch('/api${p}').then(r => r.json())`);

try {
  await connect();
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: `${BASE}/` });
  await sleep(1500);

  /* 0. Sign in if this instance is protected. A fresh network-exposed instance
        shows the create-a-password screen; an existing one shows sign-in. */
  let isProtected = false;
  if (await js(`location.pathname === '/login'`)) {
    isProtected = true;
    const setup = await js(`document.getElementById('heading').textContent.includes('Create')`);
    await js(`document.getElementById('password').value = ${JSON.stringify(PASSWORD)}`);
    if (setup) await js(`document.getElementById('confirm').value = ${JSON.stringify(PASSWORD)}`);
    await js(`document.getElementById('form').dispatchEvent(new Event('submit', {cancelable:true, bubbles:true}))`);
    await sleep(1500);
    check(setup ? 'first-run password screen signs you in' : 'sign-in works',
      await js(`location.pathname === '/' && !!document.getElementById('nav')`),
      await js(`document.getElementById('msg')?.textContent || ''`));
    check('a sign-out button appears once a password is set',
      await js(`[...document.querySelectorAll('.sidebar-foot button')].some(b => b.textContent === 'Sign out')`));
  }

  await goto('#/clients');

  /* 1. New client via the UI */
  const before = (await apiGet('/clients')).length;
  await click('New client');
  await sleep(300);
  await setField('First name', 'Rowan');
  await setField('Last name', 'Delacroix');
  await setField('Phone', '512-555-0101');
  await setField('Skin type', 'Sensitive');
  await click('Add client', 'document.getElementById("modal-root")');
  await sleep(900);
  const clients = await apiGet('/clients');
  const rowan = clients.find((c) => c.last_name === 'Delacroix');
  check('client form creates a client', !!rowan && clients.length === before + 1, rowan ? `id ${rowan.id}` : '');
  check('client form closes on success', !(await modalOpen()));

  /* 1b. Clicking outside a popup never closes it; Escape asks before losing typing */
  const clickOutside = () => js(`document.querySelector('#modal-root .scrim').click()`);
  const pressEscape = () => js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
  const unsavedShown = () => js(`(() => { const b = document.querySelector('#modal-root .unsaved-bar'); return !!b && !b.hidden; })()`);
  await click('New client');
  await sleep(300);
  await clickOutside();
  await sleep(200);
  check('an untouched form stays open on an outside click', await modalOpen());
  await setField('First name', 'Unsaved');
  await clickOutside();
  await sleep(200);
  const afterClick = await js(`document.querySelector('#modal-root [name="first_name"]').value`);
  check('an edited form stays open on an outside click, typing kept, nothing asked',
    (await modalOpen()) && !(await unsavedShown()) && afterClick === 'Unsaved', afterClick);
  await pressEscape();
  await sleep(200);
  check('Escape on an edited form asks', (await modalOpen()) && (await unsavedShown()));
  await click('Keep editing', 'document.getElementById("modal-root")');
  await sleep(200);
  const kept = await js(`document.querySelector('#modal-root [name="first_name"]').value`);
  check('keep editing leaves the typing in place', (await modalOpen()) && !(await unsavedShown()) && kept === 'Unsaved', kept);
  await pressEscape();
  await sleep(200);
  await click('Discard', 'document.getElementById("modal-root")');
  await sleep(300);
  check('discard closes it without saving',
    !(await modalOpen()) && !(await apiGet('/clients')).some((c) => c.first_name === 'Unsaved'));

  /* 2. Validation surfaces inline instead of closing */
  await click('New client');
  await sleep(300);
  await setField('Birthday', '1990-01-01');
  await js(`document.querySelector('#modal-root form').dispatchEvent(new Event('submit', {cancelable:true, bubbles:true}))`);
  await sleep(600);
  check('empty name is rejected inline', (await modalError()) === 'First name is required', String(await modalError()));
  await click('Close', 'document.getElementById("modal-root")');
  await sleep(300);

  /* 3. Service type, then a service that uses it */
  await goto('#/setup');
  await click('New service type');
  await sleep(300);
  await setField('Service name', 'Oxygen infusion');
  await setField('Standard price', '155');
  await setField('Minutes', '50');
  await click('Add service', 'document.getElementById("modal-root")');
  await sleep(900);
  const types = await apiGet('/service-types');
  const oxygen = types.find((t) => t.name === 'Oxygen infusion');
  check('service type form works', !!oxygen && oxygen.default_price_cents === 15500,
    oxygen ? `${oxygen.default_price_cents} cents` : '');

  /* 4. Log a service with a gift card and product usage */
  const gifts = await apiGet('/gift-certificates');
  const openCard = gifts.find((g) => !g.voided_at && g.balance_cents >= 5000);
  const products = await apiGet('/products');
  await goto('#/services');
  await click('Log a service');
  await sleep(500);
  await setField('Date', '2026-10-04');
  await setField('Client', String(rowan.id));
  await setField('Service', String(oxygen.id));
  await sleep(700);
  const autofilled = await js(`document.querySelector('#modal-root [name="price_cents"]').value`);
  check('choosing a service autofills its price', autofilled === '155.00', `got "${autofilled}"`);
  const priceState = () => js(`(() => {
    const input = document.querySelector('#modal-root [name="price_cents"]');
    const label = input.closest('label');
    return { text: label.querySelector('strong').textContent, box: !input.closest('.money-input').hidden };
  })()`);
  const asText = await priceState();
  check('the price reads as text once a service sets it', asText.text === '$155.00' && !asText.box, JSON.stringify(asText));
  await click('Edit', 'document.getElementById("modal-root")');
  await sleep(200);
  check('Edit turns the price into a box', (await priceState()).box);
  await setField('Gratuity', '30');
  await setField('Gift card', openCard.code);
  await setField('Amount applied', '50');
  await sleep(200);
  const collected = await js(`(() => {
    const label = [...document.querySelectorAll('#modal-root .hint')].find(h => h.textContent === 'Collected today');
    return label.parentElement.querySelector('strong').textContent;
  })()`);
  check('the form shows what is left to collect today', collected === '$135.00', `got "${collected}"`);
  await click('+ Add product');
  await sleep(200);
  await js(`(() => {
    const sel = document.querySelector('#modal-root select:not([name])');
    sel.value = ${JSON.stringify(String(products[0].id))};
    sel.dispatchEvent(new Event('change', {bubbles:true}));
    const qty = sel.parentElement.querySelector('input[type=number]');
    qty.value = '2';
    return [sel.value, qty.value];
  })()`);
  await click('Log service', 'document.getElementById("modal-root")');
  await sleep(1000);
  check('service form closes on success', !(await modalOpen()), String(await modalError()));

  const services = await apiGet('/services?from=2026-10-04&to=2026-10-04');
  const logged = services.find((s) => s.client_id === rowan.id);
  check('service recorded with price and gratuity', logged?.price_cents === 15500 && logged?.gratuity_cents === 3000,
    logged ? `${logged.price_cents}/${logged.gratuity_cents}` : 'not found');
  check('gift card value applied to the service', logged?.gift_applied_cents === 5000, String(logged?.gift_applied_cents));
  check('product usage costed onto the service',
    logged?.product_cost_cents === Math.round(products[0].pack_cost_cents / products[0].pack_size * 2),
    String(logged?.product_cost_cents));

  const cardAfter = (await apiGet('/gift-certificates')).find((g) => g.id === openCard.id);
  check('gift card balance reduced', cardAfter.balance_cents === openCard.balance_cents - 5000,
    `${openCard.balance_cents} -> ${cardAfter.balance_cents}`);
  const stockAfter = (await apiGet('/products')).find((p) => p.id === products[0].id);
  check('stock reduced by the product used', Math.abs(stockAfter.qty_on_hand - (products[0].qty_on_hand - 2)) < 1e-6,
    `${products[0].qty_on_hand} -> ${stockAfter.qty_on_hand}`);

  /* 5. Over-applying a gift card is blocked with a readable message */
  await click('Log a service');
  await sleep(500);
  await setField('Date', '2026-10-04');
  await setField('Client', String(rowan.id));
  await setField('Price charged', '40');
  await setField('Gift card', openCard.code);
  await setField('Amount applied', '90');
  await click('Log service', 'document.getElementById("modal-root")');
  await sleep(800);
  // Either guard may fire first depending on the remaining balance; both are correct.
  const overErr = await modalError();
  check('over-applying a gift card is rejected and the form stays open',
    !!overErr && (await modalOpen()) &&
      (overErr === 'Gift amount cannot exceed the service price' || /has only \$/.test(overErr)),
    String(overErr));
  await click('Close', 'document.getElementById("modal-root")');
  await sleep(300);

  /* 6. Expense */
  await goto('#/expenses');
  await click('Record an expense');
  await sleep(400);
  await setField('Date', '2026-10-04');
  await setField('Amount', '64.25');
  await setField('Category', 'Supplies');
  await setField('Paid to', 'ClinicSupply Co');
  await click('Record expense', 'document.getElementById("modal-root")');
  await sleep(900);
  const expense = (await apiGet('/expenses?from=2026-10-04&to=2026-10-04')).find((e) => e.vendor === 'ClinicSupply Co');
  check('expense form works', expense?.amount_cents === 6425, String(expense?.amount_cents));

  /* 7. Receive stock */
  await goto('#/inventory');
  await click('Receive');
  await sleep(400);
  await setField('Date', '2026-10-04');
  await click('Receive stock', 'document.getElementById("modal-root")');
  await sleep(900);
  check('stock receipt form works', !(await modalOpen()), String(await modalError()));

  /* 8. Issue a gift card with a generated code */
  await goto('#/gift-certificates');
  await click('Issue a gift card');
  await sleep(400);
  await setField('Issue date', '2026-10-04');
  await setField('Face value', '175');
  await setField('Amount paid', '175');
  await setField('Recipient name', 'Rowan Delacroix');
  await click('Issue card', 'document.getElementById("modal-root")');
  await sleep(900);
  const issued = (await apiGet('/gift-certificates')).find((g) => g.issue_date === '2026-10-04' && g.face_value_cents === 17500);
  check('gift card issued with a generated code', !!issued && /^GC\d{4}-[A-Z0-9]{5}$/.test(issued.code), issued?.code);

  /* 9. Accounting page still renders with the new rows */
  await goto('#/accounting');
  await sleep(1500);
  const chartBars = await js(`document.querySelectorAll('.chart svg path').length`);
  const hero = await js(`document.querySelector('.tile.hero .value')?.textContent`);
  check('accounting chart drew its columns', chartBars > 0, `${chartBars} marks, hero ${hero}`);
  const clipped = await js(`(() => {
    const v = document.querySelector('.tile.hero .value');
    return v.scrollWidth > v.clientWidth + 1;
  })()`);
  check('hero figure is not clipped', clipped === false);

  /* 10. Pre-paid credit and the package rate, end to end through the UI */
  await goto('#/setup');
  await click('Edit');                       // the first service type in the menu
  await sleep(400);
  await setField('Standard price', '200');
  await setField('Package price', '150');
  await click('Save changes', 'document.getElementById("modal-root")');
  await sleep(900);
  const packaged = (await apiGet('/service-types')).find((t) => t.package_price_cents === 15000);
  check('a package price can be set on a service', !!packaged, packaged?.name);

  await click('Edit');
  await sleep(400);
  await setField('Package price', '900');     // higher than the standard price
  await click('Save changes', 'document.getElementById("modal-root")');
  await sleep(700);
  check('a package price above the standard price is refused',
    /higher than the standard price/.test(String(await modalError())), String(await modalError()));
  await click('Close', 'document.getElementById("modal-root")');
  await sleep(300);

  // Demo data may already have visits on this date, so the books are checked
  // for what loading the funds changed, not for absolute totals.
  const booksBefore = await apiGet('/reports/summary?from=2026-10-09&to=2026-10-09');

  // Load funds onto the new client's account.
  await goto(`#/clients/${rowan.id}`);
  await click('Load funds');
  await sleep(400);
  await setField('Date', '2026-10-09');
  await setField('Amount to load', '500');
  await click('Load funds', 'document.getElementById("modal-root")');
  await sleep(900);
  let balance = (await apiGet(`/clients/${rowan.id}`)).account_balance_cents;
  check('loading funds credits the account', balance === 50000, `${balance} cents`);

  // Credit fills itself in, on a service with no package price too, and steps
  // back to cover only what a gift card does not.
  await goto('#/services');
  await click('Log a service');
  await sleep(500);
  await setField('Client', String(rowan.id));
  await setField('Service', String(oxygen.id));
  await sleep(800);
  const creditValue = () => js(`[...document.querySelectorAll('#modal-root label.field')]
    .find(l => l.textContent.trim().startsWith('Paid from pre-paid credit')).querySelector('input').value`);
  const autoCredit = await creditValue();
  check('credit fills in the normal price when there is no package price', autoCredit === '155.00', `got "${autoCredit}"`);
  await setField('Gift card', openCard.code);
  await sleep(200);
  const giftAmount = () => js(`[...document.querySelectorAll('#modal-root label.field')]
    .find(l => l.textContent.trim().startsWith('Amount applied')).querySelector('input').value`);
  const cardOnly = { gift: await giftAmount(), credit: await creditValue() };
  check('picking a gift card keeps the credit already applied',
    cardOnly.gift === '' && cardOnly.credit === '155.00', JSON.stringify(cardOnly));
  await setField('Amount applied', '50');
  await sleep(200);
  const afterCard = await creditValue();
  check('entering a gift card amount makes the credit cover only the rest',
    afterCard === '105.00', `credit "${afterCard}"`);
  await setField('Gift card', openCard.code.toLowerCase());
  await sleep(200);
  const giftHintText = () => js(`[...document.querySelectorAll('#modal-root label.field')]
    .find(l => l.textContent.trim().startsWith('Gift card')).querySelector('.hint').textContent`);
  const lowerHint = await giftHintText();
  check('a gift card code matches whatever the case', lowerHint.includes(`left on ${openCard.code}`), lowerHint);
  await setField('Gift card', 'NO-SUCH-CARD');
  await click('Log service', 'document.getElementById("modal-root")');
  await sleep(500);
  check('an unknown gift card code is refused, not ignored',
    /No open gift card has the code/.test(String(await modalError())) && await modalOpen(), String(await modalError()));
  await click('Close', 'document.getElementById("modal-root")');
  await sleep(300);

  // The package rate should now be offered, priced, and drawn from the balance.
  await goto('#/services');
  await click('Log a service');
  await sleep(500);
  await setField('Date', '2026-10-05');
  await setField('Client', String(rowan.id));
  await setField('Service', String(packaged.id));
  await sleep(700);                           // the form re-quotes from the server
  const offered = await js(`(() => {
    const sel = document.querySelector('#modal-root select[name="rate"]');
    return { disabled: sel.options[1].disabled, note: sel.closest('.modal-grid').textContent };
  })()`);
  check('the package rate is offered once the client has credit', offered.disabled === false);
  const defaulted = await js(`({
    rate: document.querySelector('#modal-root select[name="rate"]').value,
    price: document.querySelector('#modal-root [name="price_cents"]').value,
  })`);
  check('a client with credit gets the package price by default',
    defaulted.rate === 'package' && defaulted.price === '150.00', JSON.stringify(defaulted));

  await setField('Rate', 'package');
  await sleep(400);
  const pkgPrice = await js(`document.querySelector('#modal-root [name="price_cents"]').value`);
  check('choosing the package rate fills in the package price', pkgPrice === '150.00', `got "${pkgPrice}"`);
  const inFull = await js(`(() => {
    const method = document.querySelector('#modal-root select[name="payment_method"]').closest('label');
    const note = [...document.querySelectorAll('#modal-root .hint')].find(h => h.textContent.startsWith('Paid in full'));
    return { methodHidden: method.hidden, noteShown: !!note && !note.hidden };
  })()`);
  check('a visit covered by credit says paid in full and asks no method',
    inFull.methodHidden && inFull.noteShown, JSON.stringify(inFull));
  await click('Log service', 'document.getElementById("modal-root")');
  await sleep(1000);
  check('a package-rate service saves', !(await modalOpen()), String(await modalError()));

  const pkgService = (await apiGet('/services?from=2026-10-05&to=2026-10-05'))
    .find((s) => s.client_id === rowan.id);
  check('the visit is recorded at the package rate',
    pkgService?.rate === 'package' && pkgService?.price_cents === 15000,
    `${pkgService?.rate} / ${pkgService?.price_cents}`);
  check('the visit draws the package price from the account',
    pkgService?.account_applied_cents === 15000, String(pkgService?.account_applied_cents));

  balance = (await apiGet(`/clients/${rowan.id}`)).account_balance_cents;
  check('the balance falls by the package price', balance === 35000, `${balance} cents`);

  // Spending more than the balance must be refused.
  await click('Log a service');
  await sleep(500);
  await setField('Date', '2026-10-05');
  await setField('Client', String(rowan.id));
  await sleep(600);
  await setField('Price charged', '9000');
  await setField('Paid from pre-paid credit', '9000');
  await click('Log service', 'document.getElementById("modal-root")');
  await sleep(800);
  check('overdrawing the account is refused',
    /only holds/.test(String(await modalError())), String(await modalError()));
  await click('Close', 'document.getElementById("modal-root")');
  await sleep(300);

  // Deleting the visit returns the credit.
  await js(`fetch('/api/services/${pkgService.id}', { method: 'DELETE' }).then(r => r.status)`);
  await sleep(500);
  balance = (await apiGet(`/clients/${rowan.id}`)).account_balance_cents;
  check('deleting the visit returns the credit', balance === 50000, `${balance} cents`);

  // The liability must show up in the books, and must not be counted as revenue.
  const books = await apiGet('/reports/summary?from=2026-10-09&to=2026-10-09');
  const loadedCash = books.cash.from_account_loads_cents - booksBefore.cash.from_account_loads_cents;
  const addedRevenue = books.earned.total_revenue_cents - booksBefore.earned.total_revenue_cents;
  check('loaded funds are cash but not revenue',
    loadedCash === 50000 && addedRevenue === 0,
    `cash +${loadedCash}, revenue +${addedRevenue}`);
  check('loaded funds show as an outstanding liability',
    books.client_accounts.outstanding_liability_cents >= 50000,
    String(books.client_accounts.outstanding_liability_cents));

  /* 11. Voiding a gift card with value left asks whether it was refunded or lapsed */
  const post = (p, body) => js(`fetch('/api${p}', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: ${JSON.stringify(JSON.stringify(body))} }).then(r => r.json())`);
  const tag = Date.now().toString(36).toUpperCase();
  const cardA = await post('/gift-certificates', { code: `GC-VOIDA-${tag}`, issue_date: '2026-10-10', face_value_cents: 10000, payment_method: 'card' });
  const cardB = await post('/gift-certificates', { code: `GC-VOIDB-${tag}`, issue_date: '2026-10-10', face_value_cents: 8000, payment_method: 'cash' });
  await post(`/gift-certificates/${cardA.id}/redeem`, { redeem_date: '2026-10-11', amount_cents: 4000 });

  const voidDay = '/reports/summary?from=2026-10-12&to=2026-10-12';
  const saleDay = '/reports/summary?from=2026-10-10&to=2026-10-10';
  const beforeVoid = await apiGet(voidDay);
  const saleBefore = await apiGet(saleDay);

  /** Click a button in the first table row that mentions this text and has that button. */
  const clickInRow = (code, text) => js(`(() => {
    const has = (r) => [...r.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(text)});
    const row = [...document.querySelectorAll('table.data tbody tr')].find(r => r.textContent.includes(${JSON.stringify(code)}) && has(r));
    const btn = row && has(row);
    if (!btn) throw new Error('no ' + ${JSON.stringify(JSON.stringify(text))} + ' button for ' + ${JSON.stringify(code)});
    btn.click(); return true;
  })()`);

  await goto('#/gift-certificates');
  await clickInRow(cardA.code, 'Void');
  await sleep(400);
  await js(`document.querySelector('#modal-root form').dispatchEvent(new Event('submit', {cancelable:true, bubbles:true}))`);
  await sleep(500);
  check('voiding a card with a balance asks refunded or lapsed',
    /refunded or lapsed/.test(String(await modalError())), String(await modalError()));

  await setField('Date', '2026-10-12');
  await setField('What happened', 'refund');
  await setField('Amount refunded', '50');
  await setField('Refunded by', 'cash');
  await click('Void card', 'document.getElementById("modal-root")');
  await sleep(900);
  let a = await apiGet(`/gift-certificates/${cardA.id}`);
  check('a refunded void records the outcome and amount',
    a.voided_at === '2026-10-12' && a.void_outcome === 'refund' && a.void_refund_cents === 5000 && a.void_refund_method === 'cash',
    `${a.voided_at} ${a.void_outcome} ${a.void_refund_cents} ${a.void_refund_method}`);

  await clickInRow(cardB.code, 'Void');
  await sleep(400);
  await setField('Date', '2026-10-12');
  await setField('What happened', 'lapse');
  await click('Void card', 'document.getElementById("modal-root")');
  await sleep(900);
  const bCard = await apiGet(`/gift-certificates/${cardB.id}`);
  check('a lapsed void records no refund',
    bCard.void_outcome === 'lapse' && bCard.void_refund_cents === 0, `${bCard.void_outcome} ${bCard.void_refund_cents}`);

  const afterVoid = await apiGet(voidDay);
  const d = (f) => f(afterVoid) - f(beforeVoid);
  check('the refund is cash out on the void date',
    d((s) => s.cash.gift_refunds_cents) === 5000 && d((s) => s.cash.cash_out_cents) === 5000,
    `refunds +${d((s) => s.cash.gift_refunds_cents)}, cash out +${d((s) => s.cash.cash_out_cents)}`);
  check('the unrefunded rest of each card counts as lapsed',
    d((s) => s.gift_certificates.lapsed_cents) === 1000 + 8000, `lapsed +${d((s) => s.gift_certificates.lapsed_cents)}`);
  check('lapsed value is earned revenue on the void date',
    d((s) => s.earned.gift_lapsed_cents) === 9000 && d((s) => s.earned.total_revenue_cents) === 9000,
    `lapsed income +${d((s) => s.earned.gift_lapsed_cents)}, revenue +${d((s) => s.earned.total_revenue_cents)}`);
  check('voided cards drop out of the liability entirely',
    d((s) => s.gift_certificates.outstanding_liability_cents) === -(6000 + 8000),
    `liability ${d((s) => s.gift_certificates.outstanding_liability_cents)}`);
  const saleAfter = await apiGet(saleDay);
  check('voiding does not rewrite the month the cards were sold',
    saleAfter.cash.from_gift_sales_cents === saleBefore.cash.from_gift_sales_cents,
    `${saleBefore.cash.from_gift_sales_cents} -> ${saleAfter.cash.from_gift_sales_cents}`);

  await clickInRow(cardA.code, 'Un-void');
  await sleep(400);
  await click('Restore card', 'document.getElementById("modal-root")');
  await sleep(900);
  a = await apiGet(`/gift-certificates/${cardA.id}`);
  const restored = await apiGet(voidDay);
  check('restoring a card removes its refund from the books',
    !a.voided_at && a.void_refund_cents === 0 && restored.cash.gift_refunds_cents === beforeVoid.cash.gift_refunds_cents,
    `voided ${a.voided_at}, refunds ${restored.cash.gift_refunds_cents}`);

  // A face value below what has been spent would leave a negative balance.
  await clickInRow(cardA.code, 'Edit');
  await sleep(500);
  await setField('Face value', '30');
  await click('Save changes', 'document.getElementById("modal-root")');
  await sleep(700);
  a = await apiGet(`/gift-certificates/${cardA.id}`);
  check('face value cannot drop below what was redeemed',
    /already been redeemed/.test(String(await modalError())) && a.face_value_cents === 10000,
    `${await modalError()} (face ${a.face_value_cents})`);
  await setField('Face value', '40');
  await click('Save changes', 'document.getElementById("modal-root")');
  await sleep(900);
  a = await apiGet(`/gift-certificates/${cardA.id}`);
  check('face value can drop to exactly what was redeemed', a.face_value_cents === 4000 && a.balance_cents === 0,
    `face ${a.face_value_cents}, balance ${a.balance_cents}`);

  /* 12. A gift card paying for a retail sale, and a redemption tied to nothing */
  const cardG = await post('/gift-certificates', { code: `GC-RETAIL-${tag}`, issue_date: '2026-10-13', face_value_cents: 6000 });
  const product = (await apiGet('/products')).find((p) => p.active && p.pack_price_cents > 0);
  const packWord = product.pack_name || product.unit;
  const retailDay = '/reports/summary?from=2026-10-14&to=2026-10-14';
  const beforeSale = await apiGet(retailDay);
  const methodsDay = '/reports/by-payment-method?from=2026-10-14&to=2026-10-14';
  const beforeMethods = await apiGet(methodsDay);

  await goto('#/inventory');
  await clickInRow(product.name, 'Sell');
  await sleep(500);
  await setField('Date', '2026-10-14');
  await setField(`${packWord[0].toUpperCase()}${packWord.slice(1)}s sold`, '1');
  await setField(`Price per ${packWord}`, '40');
  await setField('Payment method', 'cash');
  await setField('Paid with gift card', String(cardG.id));
  await setField('Amount from gift card', '25');
  await click('Sell to a client', 'document.getElementById("modal-root")');
  await sleep(900);
  let g = await apiGet(`/gift-certificates/${cardG.id}`);
  const saleRedemption = (await apiGet(`/gift-certificates/${cardG.id}/redemptions`))[0];
  check('a sale paid with a gift card takes it off the card', g.balance_cents === 3500, `balance ${g.balance_cents}`);
  check('the redemption is linked to the sale', !!saleRedemption?.inventory_tx_id, `inventory_tx_id ${saleRedemption?.inventory_tx_id}`);
  await click('All', `[...document.querySelectorAll('.card')].find(c => c.querySelector('h2')?.textContent === 'Stock movements')`);
  await sleep(700);
  const paidByCell = await js(`(() => {
    const row = [...document.querySelectorAll('tr')].find((r) => r.textContent.includes(${JSON.stringify(product.name)})
      && r.textContent.includes('gift $25.00'));
    return row ? row.textContent : '';
  })()`);
  check('the movements table shows what the sale took that day and the gift card part',
    paidByCell.includes('Cash $15.00') && paidByCell.includes('gift $25.00'), paidByCell.slice(0, 160) || 'no row');

  const afterSale = await apiGet(retailDay);
  const ds = (f) => f(afterSale) - f(beforeSale);
  check('the sale is revenue at its full price',
    ds((s) => s.earned.retail_revenue_cents) === 4000 && ds((s) => s.earned.total_revenue_cents) === 4000,
    `retail +${ds((s) => s.earned.retail_revenue_cents)}, total +${ds((s) => s.earned.total_revenue_cents)}`);
  check('retail cash counts only what the client paid that day',
    ds((s) => s.cash.from_retail_cents) === 1500 && ds((s) => s.cash.from_services_cents) === 0,
    `retail cash +${ds((s) => s.cash.from_retail_cents)}, services cash +${ds((s) => s.cash.from_services_cents)}`);

  const afterMethods = await apiGet(methodsDay);
  const cashRetail = (m) => m.methods.find((r) => r.payment_method === 'cash')?.retail_cents || 0;
  check('payment report files only the cash part under cash',
    cashRetail(afterMethods) - cashRetail(beforeMethods) === 1500,
    `cash retail +${cashRetail(afterMethods) - cashRetail(beforeMethods)}`);
  check('payment report shows the gift card part separately',
    afterMethods.gift_card_used_cents - beforeMethods.gift_card_used_cents === 2500,
    `gift card used +${afterMethods.gift_card_used_cents - beforeMethods.gift_card_used_cents}`);

  await goto('#/gift-certificates');
  await clickInRow(cardG.code, 'Redeem');
  await sleep(400);
  await setField('Date', '2026-10-14');
  await setField('Amount redeemed', '10');
  await click('Record redemption', 'document.getElementById("modal-root")');
  await sleep(900);
  const afterOther = await apiGet(retailDay);
  const dr = (f) => f(afterOther) - f(afterSale);
  check('a redemption tied to nothing is revenue on its own',
    dr((s) => s.earned.gift_redeemed_other_cents) === 1000 && dr((s) => s.earned.total_revenue_cents) === 1000,
    `own line +${dr((s) => s.earned.gift_redeemed_other_cents)}, total +${dr((s) => s.earned.total_revenue_cents)}`);
  check('and it moves no cash', dr((s) => s.cash.cash_in_cents) === 0 && dr((s) => s.cash.net_cash_cents) === 0,
    `cash in +${dr((s) => s.cash.cash_in_cents)}`);

  await js(`fetch('/api/inventory-tx/${saleRedemption.inventory_tx_id}', { method: 'DELETE' }).then(r => r.status)`);
  await sleep(400);
  g = await apiGet(`/gift-certificates/${cardG.id}`);
  check('deleting the sale puts the value back on the card', g.balance_cents === 5000, `balance ${g.balance_cents}`);

  /* 13. Editing a visit leaves its price alone; a gift card is not a payment method */
  const custom = await post('/services', {
    service_date: '2026-10-15', client_id: rowan.id, service_type_id: oxygen.id,
    price_cents: 9900, payment_method: 'cash', notes: `custom-${tag}`,
  });
  await goto('#/services');
  await click('All');
  await sleep(1000);
  await clickInRow(`custom-${tag}`, 'Edit');
  await sleep(1200);                          // long enough for the form to re-quote
  const editing = await js(`({
    price: document.querySelector('#modal-root [name="price_cents"]').value,
    method: document.querySelector('#modal-root select[name="payment_method"]').value,
  })`);
  check('opening a visit to edit keeps its custom price', editing.price === '99.00' && editing.method === 'cash',
    JSON.stringify(editing));
  await click('Close', 'document.getElementById("modal-root")');
  await sleep(300);
  const asMethod = await post('/services', {
    service_date: '2026-10-15', client_id: rowan.id, price_cents: 5000, payment_method: 'gift_certificate',
  });
  check('gift certificate is refused as a payment method', /Gift card field/.test(String(asMethod.error)), asMethod.error);
  await js(`fetch('/api/services/${custom.id}', { method: 'DELETE' })`);

  /* 13b. No money amount may be negative; zero is still fine */
  const negatives = [
    ['/services', { service_date: '2026-10-15', client_id: rowan.id, price_cents: -8500, payment_method: 'card' }, 'Price charged'],
    ['/services', { service_date: '2026-10-15', client_id: rowan.id, price_cents: 8500, gratuity_cents: -1000, payment_method: 'card' }, 'Gratuity'],
    ['/expenses', { expense_date: '2026-10-15', category: 'Supplies', amount_cents: -2500 }, 'Amount'],
    ['/gift-certificates', { issue_date: '2026-10-15', face_value_cents: 5000, amount_paid_cents: -5000, payment_method: 'card' }, 'Amount paid'],
    ['/products', { name: `Negative ${tag}`, pack_cost_cents: -100, pack_price_cents: 500 }, 'Cost per pack'],
    ['/products', { name: `Negative ${tag}`, pack_cost_cents: 100, pack_price_cents: -500 }, 'Retail price'],
    ['/inventory-tx', { tx_date: '2026-10-15', product_id: product.id, tx_type: 'sale', packs: 1, pack_price_cents: -4000, payment_method: 'card' }, 'Price per pack'],
  ];
  for (const [path, body, label] of negatives) {
    const res = await post(path, body);
    check(`a negative ${label.toLowerCase()} is refused (${path})`, res.error === `${label} cannot be negative`, res.error || JSON.stringify(res));
  }
  const free = await post('/services', { service_date: '2026-10-15', client_id: rowan.id, price_cents: 0, payment_method: 'card' });
  check('a complimentary $0 visit is still allowed', !!free.id, free.error);
  if (free.id) await js(`fetch('/api/services/${free.id}', { method: 'DELETE' })`);
  const minOk = await js(`(async () => {
    location.hash = '#/expenses'; await new Promise(r => setTimeout(r, 600));
    [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Record an expense')?.click();
    await new Promise(r => setTimeout(r, 300));
    const min = document.querySelector('#modal-root [name="amount_cents"]')?.min;
    [...document.querySelectorAll('#modal-root button')].find(b => b.textContent.trim() === 'Close')?.click();
    return min;
  })()`);
  check('money boxes in forms stop at zero', minOk === '0', `min "${minOk}"`);

  /* 13c. Product used on a visit can only be changed through the visit */
  const usedOnVisit = (await apiGet('/inventory-tx')).find((t) => t.service_log_id);
  const delUsed = await js(`fetch('/api/inventory-tx/${usedOnVisit.id}', { method: 'DELETE' }).then(r => r.json())`);
  const stillThere = (await apiGet('/inventory-tx')).some((t) => t.id === usedOnVisit.id);
  check('a stock movement from a visit cannot be deleted on its own',
    /Edit or delete the visit/.test(String(delUsed.error)) && stillThere, delUsed.error || JSON.stringify(delUsed));

  /* 13d. A gift card is never money in; duplicates, bad dates, outside sites; expired cards */
  const viaCard = await post('/account-tx', { client_id: rowan.id, tx_type: 'deposit', amount_cents: 5000, payment_method: 'gift_certificate', tx_date: '2026-10-15' });
  check('pre-paid credit cannot be paid for with a gift card', /cannot pay for pre-paid credit/.test(String(viaCard.error)), viaCard.error || 'saved');
  const cardViaCard = await post('/gift-certificates', { issue_date: '2026-10-15', face_value_cents: 5000, payment_method: 'gift_certificate' });
  check('a gift card cannot be paid for with a gift card', /cannot pay for another gift card/.test(String(cardViaCard.error)), cardViaCard.error || 'saved');
  const someType = (await apiGet('/service-types'))[0];
  const dupType = await post('/service-types', { name: someType.name, default_price_cents: 1000 });
  check('a duplicate service name gets a plain message', /service with that name already exists/.test(String(dupType.error)), dupType.error);
  const dupCard = await post('/gift-certificates', { code: openCard.code, issue_date: '2026-10-15', face_value_cents: 1000, payment_method: 'card' });
  check('a duplicate gift card code gets a plain message', /gift card with that code already exists/.test(String(dupCard.error)), dupCard.error);
  const negType = await post('/service-types', { name: `Negative ${tag}`, default_price_cents: -5000 });
  check('a negative standard price is refused', negType.error === 'Standard price cannot be negative', negType.error || 'saved');
  const badDate = await post('/expenses', { expense_date: '2026-02-31', amount_cents: 100 });
  check('an impossible date is refused', /not a real date/.test(String(badDate.error)), badDate.error || 'saved');
  const { request } = await import('node:http');
  const foreignHost = await new Promise((resolve) => {
    const u = new URL(`${BASE}/api/clients`);
    request({ host: u.hostname, port: u.port, path: u.pathname, headers: { Host: `rebind.example:${u.port}` } },
      (r) => { r.resume(); resolve(r.statusCode); }).on('error', () => resolve('error')).end();
  });
  check('a request addressed to another site name is refused on loopback', foreignHost === 421, String(foreignHost));

  const expired = await post('/gift-certificates', { code: `GC-OLD-${tag}`, issue_date: '2025-01-01', expires_on: '2026-01-01', face_value_cents: 3000, payment_method: 'card' });
  await goto('#/services');
  await click('Log a service');
  await sleep(500);
  await setField('Gift card', expired.code);
  await sleep(200);
  const expiredHint = await js(`(() => { const h = [...document.querySelectorAll('#modal-root label.field')]
    .find(l => l.textContent.trim().startsWith('Gift card')).querySelector('.hint');
    return { text: h.textContent, warn: h.classList.contains('hint-warning') }; })()`);
  check('an expired gift card shows a warning on the visit form',
    expiredHint.text.includes('Expired Jan 1, 2026') && expiredHint.warn, JSON.stringify(expiredHint));
  await click('Close', 'document.getElementById("modal-root")');

  /* 13e. Products bought in packs and used in smaller units */
  const cream = await post('/products', { name: `Pack Cream ${tag}`, pack_name: 'bottle', pack_size: 500, unit: 'ml',
    pack_cost_cents: 6000, pack_price_cents: 9000, reorder_level: 1 });
  const stockOf = async (id) => (await apiGet('/products')).find((p) => p.id === id);
  await post('/inventory-tx', { tx_date: '2026-10-16', product_id: cream.id, tx_type: 'purchase', packs: 2, pack_cost_cents: 6000 });
  await post('/inventory-tx', { tx_date: '2026-10-16', product_id: cream.id, tx_type: 'purchase', packs: 1, pack_cost_cents: 7500 });
  let c = await stockOf(cream.id);
  check('receiving packs adds stock in the usage unit', c.qty_on_hand === 1500, String(c.qty_on_hand));
  check('receiving sets the cost to the average paid', c.pack_cost_cents === 6500, String(c.pack_cost_cents));
  const used = await post('/inventory-tx', { tx_date: '2026-10-16', product_id: cream.id, tx_type: 'use', qty: 10 });
  check('using 10 ml costs a share of the bottle', Math.round(-used.qty * used.unit_cost_cents) === 130,
    `${used.qty} ml at ${used.unit_cost_cents}`);
  const sold = await post('/inventory-tx', { tx_date: '2026-10-16', product_id: cream.id, tx_type: 'sale', packs: 1, payment_method: 'card' });
  check('selling a bottle takes a whole bottle at the bottle price',
    sold.qty === -500 && Math.round(-sold.qty * sold.unit_price_cents) === 9000, `${sold.qty} at ${sold.unit_price_cents}`);
  await goto('#/inventory');
  await sleep(300);
  await clickInRow(`Pack Cream ${tag}`, 'Count');
  await sleep(400);
  await setField('Full bottles', '1');
  await setField('Plus in the open bottle (ml)', '400');
  await click('Count stock', 'document.getElementById("modal-root")');
  await sleep(800);
  c = await stockOf(cream.id);
  check('a stock count in bottles and ml sets what is on hand', c.qty_on_hand === 900, String(c.qty_on_hand));
  const shown = await js(`[...document.querySelectorAll('table.data tbody tr')]
    .find(r => r.textContent.includes(${JSON.stringify(`Pack Cream ${tag}`)}))?.textContent || ''`);
  check('stock reads as full bottles plus the open one', shown.includes('1 bottle + 400 ml'), shown.slice(0, 120));
  const sameCount = await post('/inventory-tx', { tx_date: '2026-10-16', product_id: cream.id, tx_type: 'count', counted_qty: 900 });
  check('a count that matches changes nothing', /nothing to change/.test(String(sameCount.error)), sameCount.error || 'saved');

  const tubes = await post('/products', { name: `Pack Convert ${tag}`, unit: 'bottle', pack_size: 1, pack_cost_cents: 5000 });
  await post('/inventory-tx', { tx_date: '2026-10-16', product_id: tubes.id, tx_type: 'purchase', packs: 3 });
  await js(`fetch('/api/products/${tubes.id}', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Pack Convert ${tag}', pack_name: 'bottle', pack_size: 500, unit: 'ml', pack_cost_cents: 5000 }) }).then(r => r.json())`);
  const converted = await stockOf(tubes.id);
  check('a new pack size converts the stock on hand', converted.qty_on_hand === 1500, String(converted.qty_on_hand));
  // Already counted in ml: the stock stays, and the cost per ml holds at the new pack size.
  const byMl = await post('/products', { name: `Pack Ml ${tag}`, unit: 'ml', pack_size: 1, pack_cost_cents: 32, reorder_level: 100 });
  await post('/inventory-tx', { tx_date: '2026-10-16', product_id: byMl.id, tx_type: 'purchase', packs: 1000 });
  await js(`fetch('/api/products/${byMl.id}', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Pack Ml ${tag}', pack_name: 'jar', pack_size: 250, unit: 'ml', pack_cost_cents: 32, reorder_level: 100 }) }).then(r => r.json())`);
  const jar = await stockOf(byMl.id);
  check('a pack size for a product already counted in ml keeps its stock and cost per ml',
    jar.qty_on_hand === 1000 && jar.pack_cost_cents === 8000 && jar.reorder_level === 0.4,
    `${jar.qty_on_hand} ml, ${jar.pack_cost_cents} per jar, reorder ${jar.reorder_level}`);

  /* 13f. A whole supplier order entered at once, tax and shipping spread over it */
  await goto('#/inventory');
  const creamBefore = await stockOf(cream.id);
  await click('Receive an order');
  await sleep(900);
  const fillLine = (i, values) => js(`(() => {
    const line = document.querySelectorAll('#modal-root .order-line')[${i}];
    const inputs = [...line.querySelector('.order-line-main').querySelectorAll('input, select')];
    ${JSON.stringify(values)}.forEach((v, k) => { if (v === null) return; inputs[k].value = v;
      inputs[k].dispatchEvent(new Event('input', { bubbles: true })); inputs[k].dispatchEvent(new Event('change', { bubbles: true })); });
    return line.textContent;
  })()`);
  const setTotals = (discount, tax, shipping, total) => js(`(() => {
    const inputs = [...document.querySelectorAll('#modal-root .order-totals input')];
    [${JSON.stringify(discount)}, ${JSON.stringify(tax)}, ${JSON.stringify(shipping)}, ${JSON.stringify(total)}].forEach((v, k) => {
      inputs[k].value = v; inputs[k].dispatchEvent(new Event('input', { bubbles: true })); });
    return document.querySelector('#modal-root .order-block > .hint:last-child').textContent;
  })()`);
  await setField('Supplier', `Supplier ${tag}`);
  await setField('Order or receipt #', `PO-${tag}`);
  await fillLine(0, [`Pack Cream ${tag}`, '2', '100.00']);
  await click('+ Product line');
  await fillLine(1, [`Order Serum ${tag}`, '3', '60.00']);
  const newBoxShown = await js(`!document.querySelectorAll('#modal-root .order-new-product')[1].hidden
    && document.querySelectorAll('#modal-root .order-new-product')[0].hidden`);
  check('an order line for a name not in the list asks how the new product comes', newBoxShown);
  // Only the new product's box is showing; the hidden one on the cream line has the same labels.
  const sentence = await js(`(() => {
    const box = [...document.querySelectorAll('#modal-root .order-new-product')].find(b => !b.hidden);
    const set = (label, v) => { const i = box.querySelector('input[aria-label="' + label + '"]');
      i.value = v; i.dispatchEvent(new Event('input', { bubbles: true })); };
    set('Bought as', 'bottle'); set('Amount in each', '30'); set('Unit used in treatments', 'ml');
    return box.textContent;
  })()`);
  check('the new product box follows what it is bought as ("Each bottle contains")',
    /Each bottle contains/.test(sentence) && /Retail price per bottle/.test(sentence), sentence.slice(0, 140));
  await click('+ Line not for stock');
  await fillLine(2, ['Cotton pads', null, '40.00']);
  let hint = await setTotals('', '24.00', '16.00', '200.00');
  check('the form flags a receipt total the lines do not reach', /Off by \$40\.00/.test(hint), hint);
  hint = await setTotals('', '24.00', '16.00', '240.00');
  check('the form confirms when the lines match the receipt', /Matches/.test(hint), hint);
  const lineInfo = await js(`document.querySelectorAll('#modal-root .order-line .hint')[0].textContent`);
  // $40 of tax and shipping over $200 of lines: the cream's $100 carries $20, so $60 a bottle.
  check('each line shows its cost with tax and shipping', lineInfo.includes('$60.00 each'), lineInfo);
  await click('Receive order', 'document.getElementById("modal-root")');
  await sleep(1200);
  check('a matching order saves', !(await modalOpen()), (await modalError()) || '');

  const orders = await apiGet('/orders?from=2000-01-01&to=2100-01-01');
  const order = orders.find((o) => o.reference === `PO-${tag}`);
  const detail = order ? await apiGet(`/orders/${order.id}`) : { lines: [] };
  check('the order is listed with its total and lines', order?.total_cents === 24000 && order?.line_count === 3,
    JSON.stringify(order || {}).slice(0, 120));
  check('tax and shipping are spread so the lines add up to the receipt exactly',
    detail.lines.reduce((t, l) => t + l.landed_cents, 0) === 24000 && detail.lines[0].landed_cents === 12000,
    detail.lines.map((l) => l.landed_cents).join(' + '));
  const creamAfter = await stockOf(cream.id);
  check('received stock arrives in usage units', creamAfter.qty_on_hand - creamBefore.qty_on_hand === 1000,
    `${creamBefore.qty_on_hand} → ${creamAfter.qty_on_hand}`);
  const serum = (await apiGet('/products')).find((p) => p.name === `Order Serum ${tag}`);
  check('a new product on the order is created with its pack and landed cost',
    serum?.pack_size === 30 && serum?.unit === 'ml' && serum?.qty_on_hand === 90 && serum?.pack_cost_cents === 2400
      && serum?.supplier === `Supplier ${tag}`,
    JSON.stringify(serum || {}).slice(0, 160));
  const expenses = await apiGet('/expenses');
  const pads = expenses.find((e) => e.purchase_order_id === order?.id);
  check('a line not for stock becomes an expense with its share', pads?.amount_cents === 4800 && pads?.category === 'Supplies',
    JSON.stringify(pads || {}));
  const ledger = await apiGet(`/inventory-tx?product_id=${cream.id}&from=2000-01-01&to=2100-01-01`);
  const delivery = (Array.isArray(ledger) ? ledger : ledger.rows || []).find((t) => t.purchase_order_id === order?.id);
  const delRes = delivery ? await js(`fetch('/api/inventory-tx/${delivery.id}', { method: 'DELETE' }).then(r => r.json())`) : {};
  check('a delivery from an order cannot be deleted on its own', /supplier order/.test(String(delRes.error)), delRes.error || 'deleted');
  const expRes = pads ? await js(`fetch('/api/expenses/${pads.id}', { method: 'DELETE' }).then(r => r.json())`) : {};
  check('an expense from an order cannot be deleted on its own', /supplier order/.test(String(expRes.error)), expRes.error || 'deleted');
  const wrong = await post('/orders', { order_date: '2026-10-16', payment_method: 'card', total_cents: 5000,
    lines: [{ kind: 'expense', description: 'x', line_cents: 4000 }] });
  check('the server refuses an order that does not add up', /receipt total/.test(String(wrong.error)), wrong.error || 'saved');

  // A photo, then an edit: one cream instead of two. Stock moves by the difference, not twice.
  const photo = await js(`fetch('/api/receipt-photos', { method: 'POST', headers: { 'Content-Type': 'image/png' },
    body: Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='), c => c.charCodeAt(0)) }).then(r => r.json())`);
  const body = { ...detail, photo_ids: [photo.id],
    lines: detail.lines.map((l, i) => (l.kind === 'expense' ? l : { ...l, packs: i === 0 ? 1 : l.packs })) };
  body.lines[0].line_cents = 5000;
  body.total_cents = 15000 + 4000; // $50 + $60 + $40 of lines, plus $40 tax and shipping
  const edited = await js(`fetch('/api/orders/${order?.id}', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: ${JSON.stringify(JSON.stringify(body))} }).then(r => r.json())`);
  const creamEdited = await stockOf(cream.id);
  check('editing an order moves stock by the difference', !edited.error && creamEdited.qty_on_hand - creamBefore.qty_on_hand === 500,
    edited.error || `${creamBefore.qty_on_hand} → ${creamEdited.qty_on_hand}`);
  check('a receipt photo is kept with the order', edited.photos?.length === 1
    && (await js(`fetch('/api/receipt-photos/${photo.id}').then(r => r.status)`)) === 200);
  await js(`fetch('/api/orders/${order?.id}', { method: 'DELETE' }).then(r => r.json())`);
  const creamGone = await stockOf(cream.id);
  const serumGone = await stockOf(serum?.id);
  check('deleting an order takes its stock, expenses and photos back out',
    creamGone.qty_on_hand === creamBefore.qty_on_hand && creamGone.pack_cost_cents === creamBefore.pack_cost_cents
      && serumGone.qty_on_hand === 0 && !(await apiGet('/expenses')).some((e) => e.purchase_order_id === order?.id)
      && (await js(`fetch('/api/receipt-photos/${photo.id}').then(r => r.status)`)) === 404,
    `${creamGone.qty_on_hand} ml at ${creamGone.pack_cost_cents}, was ${creamBefore.qty_on_hand} at ${creamBefore.pack_cost_cents}; `
      + `serum ${serumGone?.qty_on_hand}; photo ${await js(`fetch('/api/receipt-photos/${photo.id}').then(r => r.status)`)}; `
      + `expenses ${(await apiGet('/expenses')).filter((e) => e.purchase_order_id === order?.id).length}`);

  /* 13g. Filling an order from a receipt photo (the test server runs a stand-in reader) */
  const reader = await apiGet('/receipt-reader');
  await goto('#/inventory');
  await click('Receive an order');
  await sleep(900);
  if (!reader.available) {
    check('without a reader the order form says how to set one up',
      await js(`document.querySelector('#modal-root').textContent.includes('set up receipt reading')`));
  } else {
    await js(`(() => {
      const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='), c => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], 'receipt.png', { type: 'image/png' }));
      const picker = document.querySelector('#modal-root input[type=file]');
      picker.files = dt.files;
      picker.dispatchEvent(new Event('change'));
    })()`);
    await sleep(800);
    const whileReading = await js(`(() => {
      const banner = document.querySelector('#modal-root .order-reading');
      return { text: banner?.textContent || '', spinner: !!banner?.querySelector('.spinner'),
        dimmed: document.querySelector('#modal-root .order-block').classList.contains('is-reading') };
    })()`);
    check('while a receipt is read, a banner with a timer says so and the lines are dimmed',
      /Reading the receipt/.test(whileReading.text) && /\d+ s/.test(whileReading.text) && whileReading.spinner && whileReading.dimmed,
      JSON.stringify(whileReading).slice(0, 160));
    await sleep(2200);
    const filled = await js(`(() => {
      const m = document.getElementById('modal-root');
      const lines = [...m.querySelectorAll('.order-line')];
      const box = lines[1]?.querySelector('.order-new-product');
      return {
        supplier: m.querySelector('[name=supplier]').value,
        reference: m.querySelector('[name=reference]').value,
        date: m.querySelector('[name=order_date]').value,
        lines: lines.length,
        firstInfo: lines[0]?.querySelector('.hint').textContent,
        newBox: box && !box.hidden ? [...box.querySelectorAll('input')].slice(0, 3).map(i => i.value).join('/') : 'hidden',
        sentence: box?.textContent || '',
        category: box?.querySelector('input[list=order-categories]')?.value,
        expenseCategory: lines[2]?.querySelector('.qty select')?.value,
        dimmed: m.querySelector('.order-block').classList.contains('is-reading'),
        done: m.querySelector('.order-read-done')?.textContent || '',
        check: m.querySelector('.order-block > .hint:last-child').textContent,
        note: [...m.querySelectorAll('.hint.hint-warning')].map(n => n.textContent).join(' '),
      };
    })()`);
    check('a receipt photo fills in the supplier, number and date', filled.supplier === 'Sample Supply Co'
      && filled.reference === 'INV-0001' && filled.date === '2026-11-02', JSON.stringify(filled).slice(0, 160));
    check('lines read off the receipt match existing products and describe new ones',
      filled.lines === 3 && !/New product/.test(filled.firstInfo) && filled.newBox === 'jar/50/ml',
      `${filled.lines} lines; "${filled.firstInfo}"; new ${filled.newBox}`);
    check('a new product reads as a sentence that follows what it is bought as',
      /Each jar contains/.test(filled.sentence) && /Retail price per jar/.test(filled.sentence), filled.sentence.slice(0, 160));
    check('categories are predicted for new products and expenses',
      filled.category === 'Eye care' && filled.expenseCategory === 'Equipment', `${filled.category} / ${filled.expenseCategory}`);
    check('after reading, the lines are back to normal and the result says how many lines were filled',
      !filled.dimmed && /Filled in 3 lines/.test(filled.done), filled.done.slice(0, 120));
    check('the read order is checked against the receipt total and flagged for review',
      /Matches/.test(filled.check) && /Check each line/.test(filled.done), `${filled.check} | ${filled.done}`);
    // A line read as the wrong kind can be switched either way, keeping its name and amount.
    const lineState = () => js(`[...document.querySelectorAll('#modal-root .order-line')].map(l => {
      const name = l.querySelector('.grow input').value;
      const kind = l.querySelector('.qty select') ? 'expense' : 'stock';
      return kind + ':' + name + ':' + l.querySelector('.price input').value;
    }).join('|')`);
    await js(`[...document.querySelectorAll('#modal-root .order-line')][2].querySelector('button.link').click()`);
    await sleep(300);
    const asStock = await lineState();
    const stockCheck = await js(`document.querySelector('#modal-root .order-block > .hint:last-child').textContent`);
    check('an expense line read off a receipt can be made stock, keeping its name, amount and place',
      asStock.split('|')[2] === 'stock:Spatulas:8.00' && asStock.split('|').length === 3 && /Matches/.test(stockCheck),
      `${asStock} | ${stockCheck}`);
    await js(`[...document.querySelectorAll('#modal-root .order-line')][2].querySelector('button.link').click()`);
    await sleep(300);
    const backToExpense = await lineState();
    check('a stock line can be turned back into an expense', backToExpense.split('|')[2] === 'expense:Spatulas:8.00', backToExpense);
    await click('Receive order', 'document.getElementById("modal-root")');
    await sleep(1200);
    const readOrder = (await apiGet('/orders?from=2000-01-01&to=2100-01-01')).find((o) => o.reference === 'INV-0001');
    check('an order filled from a photo saves with its photo', readOrder?.total_cents === 11825 && readOrder?.photo_count === 1,
      (await modalError()) || JSON.stringify(readOrder || {}).slice(0, 120));
    if (readOrder) await js(`fetch('/api/orders/${readOrder.id}', { method: 'DELETE' }).then(r => r.json())`);
    const eye = (await apiGet('/products')).find((p) => p.name === 'Peptide Eye Cream 50ml');
    check('a new product from a receipt is saved with its predicted category', eye?.category === 'Eye care', eye?.category);
    if (eye) await js(`fetch('/api/products/${eye.id}', { method: 'DELETE' }).then(r => r.json())`);
  }

  /* 13j. Old receipts and orders entered twice */
  const dupTag = Date.now().toString(36).toUpperCase();
  const firstCopy = await js(`fetch('/api/orders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
    order_date: '2024-11-28', supplier: 'Twice Supply ${dupTag}', reference: 'R-${dupTag}', payment_method: 'card',
    lines: [{ kind: 'expense', description: 'Gloves', category: 'Supplies', line_cents: 2000 }],
    discount_cents: 0, tax_cents: 0, shipping_cents: 0, total_cents: 2000 }) }).then(r => r.json())`);
  await js(`sessionStorage.removeItem('br-range-orders')`);
  await goto('#/inventory');
  await click('Receive an order');
  await sleep(900);
  await setField('Date', '2024-11-28');
  const dateNote = await js(`document.querySelector('#modal-root [name=order_date]').closest('label, .field').querySelector('.order-header-note')`
    + `?.hidden === false ? document.querySelector('#modal-root [name=order_date]').closest('label, .field').querySelector('.order-header-note').textContent : ''`);
  check('a receipt dated long ago says so under the date', /over a year ago/.test(dateNote), dateNote);
  await setField('Supplier', `twice supply ${dupTag}`);
  await setField('Order or receipt #', `R-${dupTag}`);
  const refNote = await js(`(() => { const n = document.querySelector('#modal-root [name=reference]').closest('label, .field').querySelector('.order-header-note');
    return n && !n.hidden ? n.textContent : ''; })()`);
  check('an order number already entered for that supplier is flagged before saving', /Already entered/.test(refNote), refNote);
  await fillLine(0, ['Gloves', '1', '20.00']);
  await click('Receive order', 'document.getElementById("modal-root")');
  await sleep(900);
  const dupError = await modalError();
  check('the same supplier order cannot be received twice', /already entered/.test(dupError || ''), dupError || 'no error');
  // A different number, still dated 2024: saves, and the list (this year by default) widens to show it.
  await setField('Order or receipt #', `R2-${dupTag}`);
  await js(`[...document.querySelectorAll('#modal-root .order-line')].forEach((l, i) => i === 0
    && l.querySelector('button.link').click())`);
  await sleep(200);
  await click('Receive order', 'document.getElementById("modal-root")');
  await sleep(1300);
  const listed = await js(`[...document.querySelectorAll('.card')].find(c => c.textContent.includes('Supplier orders'))?.textContent.includes('R2-${dupTag}')`);
  check('an order dated before this year still shows in Supplier orders after saving',
    !(await modalOpen()) && listed, (await modalError()) || `listed: ${listed}`);
  for (const o of (await apiGet('/orders?from=1900-01-01&to=2999-12-31')).filter((o) => o.reference.endsWith(dupTag))) {
    await js(`fetch('/api/orders/${o.id}', { method: 'DELETE' }).then(r => r.json())`);
  }
  if (!firstCopy?.id) check('setting up the duplicate test order', false, JSON.stringify(firstCopy).slice(0, 120));
  await js(`sessionStorage.removeItem('br-range-orders')`);

  /* 13k. The reader remembers what the owner chose for each item last time */
  if (reader.available) {
    const memTag = Date.now().toString(36).toUpperCase();
    const uploadReceipt = () => js(`(() => {
      const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='), c => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], 'receipt.png', { type: 'image/png' }));
      const picker = document.querySelector('#modal-root input[type=file]');
      picker.files = dt.files;
      picker.dispatchEvent(new Event('change'));
    })()`);
    const readLines = () => js(`[...document.querySelectorAll('#modal-root .order-line')].map(l => ({
      name: l.querySelector('.grow input').value,
      kind: l.querySelector('.qty select') ? 'expense' : 'stock',
      category: l.querySelector('.qty select')?.value || '',
      info: l.querySelector('.hint')?.textContent || '',
    }))`);
    await goto('#/inventory');
    await click('Receive an order');
    await sleep(900);
    await uploadReceipt();
    await sleep(3200);
    // This time: the eye cream is not stock but an expense under Other, and spatulas are Supplies.
    await js(`[...document.querySelectorAll('#modal-root .order-line')][1].querySelector('button.link').click()`);
    await sleep(200);
    await js(`(() => {
      const sel = (i) => [...document.querySelectorAll('#modal-root .order-line')][i].querySelector('.qty select');
      for (const [i, v] of [[1, 'Other'], [2, 'Supplies']]) { const s = sel(i); s.value = v; s.dispatchEvent(new Event('change', { bubbles: true })); }
    })()`);
    await setField('Order or receipt #', `MEM-${memTag}`);
    await click('Receive order', 'document.getElementById("modal-root")');
    await sleep(1200);
    check('an order read from a receipt saves with the owner\'s choices', !(await modalOpen()), (await modalError()) || '');

    await click('Receive an order');
    await sleep(900);
    await uploadReceipt();
    await sleep(3200);
    const again = await readLines();
    const eyeLine = again.find((l) => l.name === 'Peptide Eye Cream 50ml');
    const spatulas = again.find((l) => l.name === 'Spatulas');
    check('the next receipt with the same item comes back as the owner chose last time',
      eyeLine?.kind === 'expense' && eyeLine?.category === 'Other' && spatulas?.category === 'Supplies',
      JSON.stringify(again.map((l) => `${l.kind}:${l.name}:${l.category}`)));
    check('a line that follows an earlier choice says so', /as last time/.test(eyeLine?.info || ''), eyeLine?.info);
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(400);
    for (const o of (await apiGet('/orders?from=1900-01-01&to=2999-12-31')).filter((o) => o.reference === `MEM-${memTag}`)) {
      await js(`fetch('/api/orders/${o.id}', { method: 'DELETE' }).then(r => r.json())`);
    }
  }

  /* 13h. Log a service from the dashboard opens the form right there */
  await goto('#/dashboard');
  await click('Log a service');
  await sleep(900);
  check('Log a service on the dashboard opens the form without leaving the dashboard',
    (await modalOpen()) && (await js(`location.hash`)) === '#/dashboard'
      && (await js(`document.querySelector('#modal-root .modal h2, #modal-root .modal-title')?.textContent || ''`)).includes('Log a service'),
    await js(`location.hash`));
  await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await sleep(400);

  /* 13i. Usual products per service: filled in when the service is picked, saved or updated from a visit */
  const allTypes = await apiGet('/service-types');
  const peel = allTypes.find((t) => t.name === 'Chemical peel');
  const dermaplaning = allTypes.find((t) => t.name === 'Dermaplaning');
  const anyClient = (await apiGet('/clients')).find((c) => c.active);
  const productRowsNow = () => js(`[...document.querySelectorAll('#modal-root select:not([name])')]
    .filter(s => s.options[0]?.textContent === '— choose a product —')
    .map(s => ({ id: Number(s.value), qty: s.parentElement.querySelector('input[type=number]').value }))`);
  const offerNow = () => js(`(() => {
    const box = [...document.querySelectorAll('#modal-root label')].find(l => /usual (products|amounts) for/.test(l.textContent) && l.querySelector('input[type=checkbox]'));
    return box && box.offsetParent !== null ? { text: box.textContent.trim(), checked: box.querySelector('input').checked } : null;
  })()`);
  const usualOf = async (typeId) => (await apiGet('/service-type-products')).filter((u) => u.service_type_id === typeId)
    .map((u) => `${u.product_id}:${u.qty}`).sort().join(',');
  const peelBefore = await usualOf(peel.id);

  await goto('#/services');
  await click('Log a service');
  await sleep(700);
  await setField('Date', '2026-10-20');
  await setField('Client', String(anyClient.id));
  await setField('Service', String(peel.id));
  await sleep(500);
  let rowsNow = await productRowsNow();
  check('picking a service fills in its usual products and amounts',
    rowsNow.map((r) => `${r.id}:${r.qty}`).sort().join(',') === peelBefore && rowsNow.length === 2,
    `${JSON.stringify(rowsNow)} vs ${peelBefore}`);
  check('usual amounts used as they are need no offer', (await offerNow()) === null, JSON.stringify(await offerNow()));
  await js(`(() => { const q = [...document.querySelectorAll('#modal-root select:not([name])')]
    .filter(s => s.options[0]?.textContent === '— choose a product —')[1].parentElement.querySelector('input[type=number]');
    q.value = '8'; q.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await sleep(200);
  let offer = await offerNow();
  check('changed amounts offer to update the usual ones, unticked', /Make these the usual amounts for Chemical peel/.test(offer?.text)
    && offer.checked === false, JSON.stringify(offer));
  await click('Log service', 'document.getElementById("modal-root")');
  await sleep(1000);
  check('a visit with different amounts leaves the usual ones alone unless asked', (await usualOf(peel.id)) === peelBefore,
    (await modalError()) || await usualOf(peel.id));

  await click('Log a service');
  await sleep(700);
  await setField('Date', '2026-10-20');
  await setField('Client', String(anyClient.id));
  await setField('Service', String(peel.id));
  await sleep(400);
  await js(`(() => { const q = [...document.querySelectorAll('#modal-root select:not([name])')]
    .filter(s => s.options[0]?.textContent === '— choose a product —')[1].parentElement.querySelector('input[type=number]');
    q.value = '8'; q.dispatchEvent(new Event('input', { bubbles: true }));
    const box = [...document.querySelectorAll('#modal-root label')].find(l => /usual amounts for/.test(l.textContent)).querySelector('input');
    box.checked = true; })()`);
  await click('Log service', 'document.getElementById("modal-root")');
  await sleep(1000);
  check('ticking the offer updates the usual amounts', (await usualOf(peel.id)).includes(':8') && (await usualOf(peel.id)) !== peelBefore,
    (await modalError()) || await usualOf(peel.id));

  // A service with no usual products: the first products entered are offered as the usual ones.
  await click('Log a service');
  await sleep(700);
  await setField('Date', '2026-10-20');
  await setField('Client', String(anyClient.id));
  await setField('Service', String(dermaplaning.id));
  await sleep(400);
  check('a service without usual products starts with none', (await productRowsNow()).length === 0);
  await click('+ Add product');
  await sleep(200);
  await js(`(() => { const s = [...document.querySelectorAll('#modal-root select:not([name])')]
    .filter(s => s.options[0]?.textContent === '— choose a product —')[0];
    s.value = ${JSON.stringify(String(products[1].id))}; s.dispatchEvent(new Event('change', { bubbles: true }));
    const q = s.parentElement.querySelector('input[type=number]'); q.value = '3'; q.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await sleep(200);
  offer = await offerNow();
  check('the first products for a service are offered as its usual ones, ticked',
    /Save these as the usual products for Dermaplaning/.test(offer?.text) && offer.checked === true, JSON.stringify(offer));
  await click('Log service', 'document.getElementById("modal-root")');
  await sleep(1000);
  check('logging the visit saves them as the usual products', (await usualOf(dermaplaning.id)) === `${products[1].id}:3`,
    (await modalError()) || await usualOf(dermaplaning.id));

  await goto('#/setup');
  const setupRow = await js(`[...document.querySelectorAll('table.data tbody tr')].find(r => r.textContent.includes('Dermaplaning'))?.textContent || ''`);
  check('Setup lists each service\'s usual products', setupRow.includes(`3 `) && setupRow.includes(products[1].name), setupRow.slice(0, 160));
  const dup = await js(`fetch('/api/service-types/${dermaplaning.id}/products', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: [{ product_id: ${products[1].id}, qty: 1 }, { product_id: ${products[1].id}, qty: 2 }] }) }).then(r => r.json())`);
  check('a product cannot be listed twice in the usual products', /listed twice/.test(String(dup.error)), dup.error || 'saved');

  /* 14. The payment report adds up to the cash statement */
  const allBooks = await apiGet('/reports/summary');
  const allMethods = await apiGet('/reports/by-payment-method');
  const methodsNet = allMethods.methods.reduce((t, r) => t + r.net_cents, 0);
  const cashNet = allBooks.cash.cash_in_cents - allBooks.cash.account_refunds_cents - allBooks.cash.gift_refunds_cents;
  check('payment methods add up to cash in less refunds', methodsNet === cashNet, `${methodsNet} vs ${cashNet}`);

  /* 15. Signing out really ends the session */
  if (isProtected) {
    await click('Sign out');
    await sleep(1200);
    check('sign out returns to the login page', await js(`location.pathname === '/login'`));
    const status = await js(`fetch('/api/clients').then(r => r.status)`);
    check('the API refuses a signed-out session', status === 401, `got ${status}`);

    // A device that has never signed in must be offered sign-in, never the
    // create-a-password screen, on an instance that already has a password.
    const heading = await js(`document.getElementById('heading').textContent`);
    check('a signed-out device is offered sign-in, not password creation',
      heading.trim() === 'Sign in' && (await js(`window.__AUTH_SETUP__`)) === false,
      `heading "${heading.trim()}", flag ${await js(`window.__AUTH_SETUP__`)}`);
    /* Check what the viewer sees, not the attribute. `hidden` is only a hint to
       the browser's own stylesheet, which any author `display` rule overrides —
       asserting the property passed happily while the field was on screen. */
    const confirmVisible = await js(`(() => {
      const f = document.getElementById('confirm-field');
      return !!(f && f.offsetParent !== null && getComputedStyle(f).display !== 'none');
    })()`);
    check('the confirm-password field is not visible on the sign-in screen',
      confirmVisible === false);
    const passwordFields = await js(
      `document.querySelectorAll('#form input[type="password"]:not([hidden])').length`);
    check('the sign-in screen shows exactly one password box',
      // Both inputs exist in the markup; only one may be laid out.
      await js(`[...document.querySelectorAll('#form input[type="password"]')]
                 .filter(i => i.offsetParent !== null).length`) === 1,
      `${passwordFields} in markup`);

    // Same check with every cookie and cache cleared, which is what a genuinely
    // new device looks like to the server.
    await send('Network.enable');
    await send('Network.clearBrowserCookies');
    await send('Network.clearBrowserCache');
    await send('Page.navigate', { url: `${BASE}/` });
    await sleep(2000);
    const freshHeading = await js(`document.getElementById('heading')?.textContent || ''`);
    check('a brand-new device (no cookies, empty cache) is offered sign-in',
      freshHeading.trim() === 'Sign in' && (await js(`window.__AUTH_SETUP__`)) === false,
      `heading "${freshHeading.trim()}"`);
  }
} catch (err) {
  console.error('ABORTED:', err.message);
  // A run that stops partway must fail, or CI would publish what was never tested.
  results.push({ ok: false, name: `aborted: ${err.message}` });
} finally {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  ws?.close();
  chrome.kill();
  process.exit(failed.length ? 1 : 0);
}
