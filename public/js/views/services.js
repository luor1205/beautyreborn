import {
  api, el, card, pageHead, tile, money, prettyDate, dataTable, openForm, confirmDialog, toast,
  reload, clientName, titleCase, paymentOptions, expiredNote, plural, todayISO, rangeControl, query, sum, button, pill,
  fromCents, toCents,
} from '../core.js';

/** Everything the service form needs to populate its pickers. */
async function formData() {
  const [clients, types, products, gifts, usual] = await Promise.all([
    api('/clients'),
    api('/service-types'),
    api('/products'),
    api('/gift-certificates'),
    api('/service-type-products'),
  ]);
  const typical = new Map();
  for (const u of usual) {
    if (!typical.has(u.service_type_id)) typical.set(u.service_type_id, []);
    typical.get(u.service_type_id).push({ product_id: u.product_id, qty: u.qty });
  }
  return {
    clients: clients.filter((c) => c.active),
    types: types.filter((t) => t.active),
    products: products.filter((p) => p.active),
    gifts: gifts.filter((g) => !g.voided_at && g.balance_cents > 0),
    typical,
  };
}

/**
 * Rows of product and amount, in each product's usage unit (ml, pieces...).
 * Used for what a visit used and for a service's usual products.
 * Returns { node, items(), set(items), onChange(fn) }.
 */
export function productRows(products, initial = []) {
  const byId = new Map(products.map((p) => [p.id, p]));
  const rows = el('div', { style: 'display:flex;flex-direction:column;gap:8px' });
  const specs = [];
  const listeners = [];
  const changed = (byUser) => listeners.forEach((fn) => fn(byUser));

  const addRow = (value = {}, byUser = true) => {
    const select = el('select', {},
      el('option', { value: '' }, '— choose a product —'),
      products.map((p) => el('option', { value: p.id }, p.name)));
    select.value = value.product_id ?? '';
    const qty = el('input', { type: 'number', step: 'any', min: '0', inputmode: 'decimal', value: value.qty ?? '', style: 'max-width:88px' });
    const unit = el('span', { class: 'hint', style: 'min-width:48px' });
    const showUnit = () => {
      const p = byId.get(Number(select.value));
      unit.textContent = p ? plural(p.unit, Number(qty.value) === 1 ? 1 : 2) : '';
    };
    const spec = { select, qty };
    const row = el('div', { style: 'display:flex;gap:8px;align-items:center' },
      select, qty, unit,
      el('button', {
        class: 'ghost sm', type: 'button',
        onclick: () => { row.remove(); specs.splice(specs.indexOf(spec), 1); changed(true); },
      }, 'Remove'));
    for (const c of [select, qty]) {
      c.addEventListener('input', () => { showUnit(); changed(true); });
      c.addEventListener('change', () => { showUnit(); changed(true); });
    }
    showUnit();
    specs.push(spec);
    rows.append(row);
    if (byUser) changed(true);
    return select;
  };

  const set = (items) => {
    for (const sp of specs.splice(0)) sp.select.parentElement.remove();
    items.forEach((it) => addRow(it, false));
    changed(false);
  };
  initial.forEach((it) => addRow(it, false));

  return {
    node: el('div', {}, rows,
      el('button', { class: 'ghost sm', type: 'button', style: 'margin-top:8px', onclick: () => addRow().focus() }, '+ Add product')),
    items: () => specs
      .filter((sp) => sp.select.value && Number(sp.qty.value) > 0)
      .map((sp) => ({ product_id: Number(sp.select.value), qty: Number(sp.qty.value) })),
    set,
    onChange: (fn) => listeners.push(fn),
  };
}

const sameItems = (a, b) => a.length === b.length
  && a.every((x) => b.some((y) => y.product_id === x.product_id && Math.abs(y.qty - x.qty) < 1e-9));

/**
 * Product used on a visit. Picking a service fills in its usual products; the
 * form then offers to save them as the usual ones (the first time) or to
 * update them (when this visit used different amounts).
 */
function productsUsedField(products, typical, types, existing) {
  return {
    name: 'products_used',
    type: 'custom',
    render(wrap) {
      const list = productRows(products, existing?.products_used || []);
      const nameOf = new Map(products.map((p) => [p.id, p]));
      // Typed into by hand (rather than filled from the service): picking a service no longer replaces it.
      let touched = !!existing;
      const saveBox = el('input', { type: 'checkbox' });
      const saveText = el('span');
      const saveHint = el('div', { class: 'hint' });
      const saveRow = el('div', { hidden: true, style: 'margin-top:8px' },
        el('label', { style: 'display:flex;gap:8px;align-items:center;font-weight:500' }, saveBox, saveText), saveHint);
      const useUsual = el('button', { class: 'link', type: 'button', hidden: true }, 'Use the usual products');
      let offer = null; // 'save' | 'update' | null
      let lastOffer = null;

      const typeSelect = () => wrap.closest('form')?.elements?.service_type_id;
      const currentType = () => types.find((t) => String(t.id) === typeSelect()?.value);
      const usualFor = (t) => (t ? typical.get(t.id) || [] : []);
      const describe = (items) => items.map((i) => {
        const p = nameOf.get(i.product_id);
        return p ? `${i.qty} ${plural(p.unit, i.qty === 1 ? 1 : 2)} ${p.name}` : '';
      }).filter(Boolean).join(', ');

      function refresh() {
        const t = currentType();
        const used = list.items();
        const usual = usualFor(t);
        offer = !t || !used.length ? null : !usual.length ? 'save' : sameItems(used, usual) ? null : 'update';
        saveRow.hidden = !offer;
        useUsual.hidden = !(t && usual.length && !sameItems(used, usual));
        useUsual.textContent = `Use the usual products for ${t?.name || 'this service'}`;
        if (offer && offer !== lastOffer) {
          // Saving them the first time is almost always wanted; changing them is not, as one visit can be unusual.
          saveBox.checked = offer === 'save';
        }
        lastOffer = offer;
        if (offer === 'save') {
          saveText.textContent = `Save these as the usual products for ${t.name}`;
          saveHint.textContent = 'Next time, picking this service fills them in.';
        } else if (offer === 'update') {
          saveText.textContent = `Make these the usual amounts for ${t.name}`;
          saveHint.textContent = `Usually: ${describe(usual)}.`;
        }
      }

      list.onChange((byUser) => { if (byUser) touched = true; refresh(); });
      useUsual.addEventListener('click', () => { list.set(usualFor(currentType())); touched = false; refresh(); });
      setTimeout(() => {
        typeSelect()?.addEventListener('change', () => {
          if (!touched) list.set(usualFor(currentType()));
          refresh();
        });
        refresh();
      });

      wrap.append(
        el('label', { class: 'field' }, 'Product used (back bar)'),
        list.node,
        useUsual,
        saveRow,
        el('div', { class: 'hint', style: 'margin-top:6px' }, 'Deducts from stock at cost and counts toward cost of services.'));

      return () => ({
        products_used: list.items(),
        _save_usual: offer && saveBox.checked ? { service_type_id: currentType().id, items: list.items() } : null,
      });
    },
  };
}

/** Payment methods for money the client pays on the day. A gift card is applied
 *  with its own field, so it is not one of them. */
const moneyMethods = paymentOptions.filter((o) => o.value !== 'gift_certificate');

/**
 * Rate and payment, which share one picture of the visit: the rate decides the
 * price, and payment covers price plus gratuity from pre-paid credit, one gift
 * card, and one money method for whatever is left. That remainder is worked out,
 * never typed, so the three parts always add up to what the client owes.
 *
 * Both controls re-quote from the server when the client or service changes, so
 * the package rate and the credit line only appear when this client has credit.
 * Mistakes show as warnings while typing; the server still has the final say on
 * save, and its message appears in the form.
 */
function visitControls({ existing, gifts, types }) {
  let form = null;
  let quote = null;
  /* Changing the client and then the service fires two overlapping requests.
     Without this, a slow first reply can land after the second and leave the
     form priced for the wrong service. */
  let latest = 0;
  const field = (name) => form?.elements?.[name];
  const cents = (name) => toCents(field(name)?.value);
  const sameClient = () => existing && String(existing.client_id) === String(field('client_id')?.value);

  /* ---------------------------------------------------------------- rate */
  const rate = el('select', { name: 'rate' },
    el('option', { value: 'standard' }, 'Standard price'),
    el('option', { value: 'package' }, 'Package price'));
  rate.value = existing?.rate || 'standard';
  rate.options[1].disabled = !(existing?.rate === 'package');
  const rateHint = el('span', { class: 'hint' });

  /* ------------------------------------------------------------- payment */
  /* ------------------------------------------------------------- price */
  /* Read as text once a service sets it, with an Edit link for the visit that
     is priced differently. With no service there is nothing to show, so it is
     a box from the start. Changing the service or rate goes back to the text. */
  const priceInput = el('input', { type: 'number', name: 'price_cents', step: '0.01', min: '0', inputmode: 'decimal' });
  priceInput.value = existing ? fromCents(existing.price_cents) : '';
  let priceEditing = false;
  const priceText = el('strong', { style: 'font-size:16px' });
  const priceEdit = el('button', { class: 'link', type: 'button' }, 'Edit');
  const priceShown = el('div', { style: 'display:flex;align-items:baseline;gap:6px;min-height:34px;padding-top:6px' },
    priceText, priceEdit);
  const priceBox = el('div', { class: 'money-input', hidden: true }, priceInput);
  const priceNote = el('span', { class: 'hint' });
  priceEdit.addEventListener('click', () => {
    priceEditing = true;
    syncPrice();
    priceInput.focus();
    priceInput.select();
  });

  function syncPrice() {
    const type = types.find((t) => String(t.id) === field('service_type_id')?.value);
    const typing = priceEditing || !type;
    priceBox.hidden = !typing;
    priceShown.hidden = typing;
    const price = toCents(priceInput.value);
    priceText.textContent = money(price);
    priceNote.textContent = !type ? ''
      : rate.value === 'package' && quote && price === quote.package_price_cents ? 'Package price'
      : price === type.default_price_cents ? 'Standard price'
      : `Changed from the standard ${money(type.default_price_cents)}`;
  }

  const totalDue = el('strong');
  const warning = el('div', { class: 'pay-warning', hidden: true });

  /* Pre-paid credit fills itself in: as much of the price as the credit covers,
     after any gift card. Typing an amount takes over until the client or rate
     changes. An edit opens with what was recorded, and gets its own earlier
     draw back as available credit while it is open. */
  const creditInput = el('input', { type: 'number', step: '0.01', min: '0', inputmode: 'decimal' });
  creditInput.value = existing?.account_applied_cents ? fromCents(existing.account_applied_cents) : '';
  let creditTyped = !!existing;
  // A client with credit gets the package price by default; picking a rate by
  // hand sticks until the client or the service changes.
  let ratePicked = false;
  const creditHint = el('span', { class: 'hint' });
  const creditRow = el('div', { class: 'modal-grid span2' },
    el('label', { class: 'field' }, 'Paid from pre-paid credit',
      el('div', { class: 'money-input' }, creditInput), creditHint),
    el('div', { class: 'hint', style: 'align-self:center' },
      'Filled in from the client\'s credit. Lower it, or clear it, to collect more today.'));
  const availableCredit = () => {
    if (!quote) return null;
    return quote.account_balance_cents + (sameClient() ? existing.account_applied_cents || 0 : 0);
  };

  // Gift card: this client's own cards first, then any other open card.
  const own = existing?.redemption;
  const cardPool = [...gifts];
  if (own && !cardPool.some((g) => g.id === own.gift_certificate_id)) {
    cardPool.push({ id: own.gift_certificate_id, code: own.code, balance_cents: 0 });
  }
  const cardAvailable = (g) => g.balance_cents + (own && own.gift_certificate_id === g.id ? own.amount_cents : 0);
  /* One box for the card: type its code and the suggestions narrow to matching
     cards, or open the list and pick. This client's cards are listed first. */
  const giftList = el('datalist', { id: 'visit-gift-cards' });
  const giftCode = el('input', {
    type: 'text', name: 'gift_card_code', list: 'visit-gift-cards', autocomplete: 'off',
    placeholder: 'Type a code, or pick from the list', class: 'code-input',
  });
  giftCode.value = own ? own.code : '';
  /** The open card whose code is in the box, if any. Codes match whatever the case. */
  const chosenCard = () => {
    const code = giftCode.value.trim().toUpperCase();
    return code ? cardPool.find((g) => g.code.toUpperCase() === code) || null : null;
  };
  const giftInput = el('input', { type: 'number', step: '0.01', min: '0', inputmode: 'decimal' });
  giftInput.value = own ? fromCents(own.amount_cents) : '';
  const giftHint = el('span', { class: 'hint' });
  const giftRow = el('div', { class: 'modal-grid span2' },
    el('label', { class: 'field' }, 'Gift card', giftCode, giftList, giftHint),
    el('label', { class: 'field' }, 'Amount applied', el('div', { class: 'money-input' }, giftInput),
      el('span', { class: 'hint' }, 'Covers the price, not the gratuity')));
  giftRow.hidden = cardPool.length === 0;

  function fillGiftOptions() {
    const clientId = Number(field('client_id')?.value) || null;
    const theirs = (g) => clientId && (g.recipient_client_id === clientId || g.purchaser_client_id === clientId);
    const option = (g, whose) => el('option', { value: g.code },
      `${money(cardAvailable(g))} left${g.recipient_name ? ` · for ${g.recipient_name}` : ''}${whose}${expiredNote(g) ? ' · EXPIRED' : ''}`);
    giftList.replaceChildren(
      ...cardPool.filter(theirs).map((g) => option(g, " · this client's card")),
      ...cardPool.filter((g) => !theirs(g)).map((g) => option(g, '')));
  }

  // Whatever is left, and how it was paid.
  const restAmount = el('strong');
  const methodSelect = el('select', { name: 'payment_method' });
  const legacyMethod = existing && !moneyMethods.some((o) => o.value === existing.payment_method);
  if (legacyMethod) methodSelect.append(el('option', { value: '' }, '— choose —'));
  methodSelect.append(...moneyMethods.map((o) => el('option', { value: o.value }, o.label)));
  methodSelect.value = legacyMethod ? '' : existing?.payment_method || 'card';
  const methodField = el('label', { class: 'field' }, 'Rest paid by', methodSelect);
  const collectedBox = el('div', { style: 'display:flex;flex-direction:column;gap:5px;justify-content:flex-end;padding-bottom:6px' },
    el('span', { class: 'hint' }, 'Collected today'),
    el('span', { style: 'font-size:16px' }, restAmount));
  const paidInFull = el('div', { class: 'hint', hidden: true }, 'Paid in full from credit and gift card — nothing to collect today.');
  const covered = el('div', { class: 'hint', style: 'text-align:right' });

  /** Re-adds every part and says what is wrong, if anything. */
  function recalc() {
    syncPrice();
    const price = cents('price_cents');
    const due = price + cents('gratuity_cents');
    const card = chosenCard();
    const gift = card ? toCents(giftInput.value) : 0;
    if (!creditTyped) {
      const covers = Math.min(availableCredit() || 0, Math.max(price - gift, 0));
      creditInput.value = covers > 0 ? fromCents(covers) : '';
    }
    const credit = toCents(creditInput.value);
    const rest = due - credit - gift;

    totalDue.textContent = money(due);
    restAmount.textContent = money(Math.max(rest, 0));
    const nothingLeft = rest <= 0 && due > 0;
    methodField.hidden = nothingLeft;
    collectedBox.hidden = nothingLeft;
    paidInFull.hidden = !nothingLeft;
    covered.textContent = `Credit ${money(credit)} + gift card ${money(gift)} + ${nothingLeft ? 'nothing' : money(Math.max(rest, 0))} today = ${money(credit + gift + Math.max(rest, 0))}`;

    const available = availableCredit();
    creditRow.hidden = !(available > 0 || credit > 0);
    creditHint.textContent = available === null ? '' : `${money(available)} available`;
    // Worth a second look when the card was bought by and for someone else.
    const clientId = Number(field('client_id')?.value) || null;
    const someoneElse = card && clientId && (card.recipient_client_id || card.purchaser_client_id)
      && card.recipient_client_id !== clientId && card.purchaser_client_id !== clientId;
    const unknownCode = !card && giftCode.value.trim();
    giftHint.classList.toggle('hint-warning', !!(unknownCode || expiredNote(card) || someoneElse));
    giftHint.textContent = unknownCode
      ? 'No open gift card has that code.'
      : card && !gift && credit >= price && price > 0
        ? `${money(cardAvailable(card))} left on ${card.code}. Pre-paid credit already covers the price; enter an amount to use the card, and the credit drops to match.`
      : card ? `${money(cardAvailable(card))} left on ${card.code}.${expiredNote(card) ? ` ${expiredNote(card)}` : ''}${someoneElse
        ? ` This card is ${card.recipient_name ? `for ${card.recipient_name}` : 'on file for another client'}, not this client.` : ''}`
      : '';

    const problems = [];
    if (available !== null && credit > available) problems.push(`The client only has ${money(available)} of pre-paid credit.`);
    if (card && gift > cardAvailable(card)) problems.push(`${card.code} only has ${money(cardAvailable(card))} left.`);
    if (credit + gift > price) problems.push(`Credit and gift card can cover the ${money(price)} price, but not the gratuity.`);
    warning.textContent = problems.join(' ');
    warning.hidden = problems.length === 0;
  }

  /** Asks the server what this client pays for this service, on each rate. On
   *  opening an existing visit it only reads, so a custom price is left alone. */
  async function requote(opening = false) {
    const mine = ++latest;
    const clientId = field('client_id')?.value;
    const typeId = field('service_type_id')?.value || '';
    fillGiftOptions();
    if (!clientId) {
      quote = null;
      rate.options[1].disabled = true;
      rateHint.textContent = 'Choose a client to see their pre-paid credit.';
      if (opening) recalc(); else applyRate();
      return;
    }
    const fresh = await api(`/services/quote?${query({ client_id: clientId, service_type_id: typeId })}`);
    if (mine !== latest) return; // superseded by a later change
    quote = fresh;
    const balance = availableCredit();
    // An edit already at the package rate keeps it on offer, even if it used the last of the credit.
    const offered = quote.package_price_cents > 0 && (balance > 0 || (sameClient() && existing.rate === 'package'));
    rate.options[1].disabled = !offered;
    rateHint.textContent = !quote.package_price_cents
      ? (typeId && balance > 0 ? 'No package price for this service, so credit pays the normal price.'
        : typeId ? 'This service has no package price.' : '')
      : offered ? `Package ${money(quote.package_price_cents)} instead of ${money(quote.standard_price_cents)}, for clients with credit.`
      : 'Package price needs pre-paid credit, and this client has none.';
    if (!opening && offered && !ratePicked) rate.value = 'package';
    // A package rate that is no longer offered must not stay selected.
    if (rate.value === 'package' && !offered) rate.value = 'standard';
    if (opening) recalc(); else applyRate();
  }

  /** Writes the chosen rate's price into the form. Credit then refills from it. */
  function applyRate() {
    const price = field('price_cents');
    const type = types.find((t) => String(t.id) === field('service_type_id')?.value);
    if (price && rate.value === 'package' && quote) {
      price.value = fromCents(quote.package_price_cents);
    } else if (price && type?.default_price_cents) {
      price.value = fromCents(type.default_price_cents);
    }
    recalc();
  }

  // Fires on every keystroke; the amount only fills in once a whole code matches.
  let lastCard = chosenCard()?.id ?? null;
  const onGiftCode = () => {
    const card = chosenCard();
    if (!giftCode.value.trim()) giftInput.value = '';
    else if (card && card.id !== lastCard) {
      // Credit comes first: the card covers only the part of the price the
      // credit does not. Typing a larger card amount makes the credit step back.
      const open = Math.max(cents('price_cents') - toCents(creditInput.value), 0);
      const covers = Math.min(cardAvailable(card), open);
      giftInput.value = covers > 0 ? fromCents(covers) : '';
    }
    lastCard = card?.id ?? null;
    recalc();
  };
  giftCode.addEventListener('input', onGiftCode);
  giftCode.addEventListener('change', onGiftCode);
  creditInput.addEventListener('input', () => { creditTyped = true; recalc(); });
  giftInput.addEventListener('input', recalc);
  rate.addEventListener('change', () => { ratePicked = true; creditTyped = false; priceEditing = false; applyRate(); });

  function attach(wrap) {
    // The sibling fields only exist once openForm has assembled the whole form.
    queueMicrotask(() => {
      form = wrap.closest('form');
      // A different client means different credit, so it fills in afresh.
      field('client_id')?.addEventListener('change', () => { creditTyped = false; ratePicked = false; requote(); });
      field('service_type_id')?.addEventListener('change', () => { ratePicked = false; priceEditing = false; requote(); });
      for (const name of ['price_cents', 'gratuity_cents']) field(name)?.addEventListener('input', recalc);
      fillGiftOptions();
      if (field('client_id')?.value) requote(true);
      else recalc();
    });
  }

  return {
    priceField: {
      name: 'price_cents', type: 'custom', span: 1,
      render(wrap) {
        wrap.append(el('label', { class: 'field' }, 'Price charged', priceShown, priceBox, priceNote));
        return () => ({ price_cents: toCents(priceInput.value) });
      },
    },
    rateField: {
      name: 'rate', type: 'custom', span: 1,
      render(wrap) {
        wrap.append(el('label', { class: 'field' }, 'Rate', rate, rateHint));
        return () => ({ rate: rate.value });
      },
    },
    paymentField: {
      name: 'payment', type: 'custom',
      render(wrap) {
        wrap.append(
          el('div', { class: 'fieldset-note', style: 'display:flex;justify-content:space-between;margin-bottom:10px' },
            'Payment', el('span', {}, 'Total due ', totalDue)),
          el('div', { class: 'modal-grid' },
            creditRow,
            giftRow,
            methodField,
            collectedBox,
            el('div', { class: 'span2' }, paidInFull, covered, warning)));
        attach(wrap);
        return () => {
          const card = chosenCard();
          const gift = card ? toCents(giftInput.value) : 0;
          return {
            account_applied_cents: toCents(creditInput.value),
            gift_certificate_id: card ? card.id : '',
            gift_applied_cents: gift,
            payment_method: methodSelect.value,
            _rest_cents: cents('price_cents') + cents('gratuity_cents') - toCents(creditInput.value) - gift,
            // A code that matches no open card must not be dropped silently.
            _unknown_gift_code: card ? '' : giftCode.value.trim(),
          };
        };
      },
    },
  };
}

export async function serviceForm(existing) {
  const { clients, types, products, gifts, typical } = await formData();
  if (!clients.length) {
    toast('Add a client first — a service has to belong to someone.', 'err');
    return;
  }

  const controls = visitControls({ existing, gifts, types });

  openForm({
    title: existing ? 'Edit service' : 'Log a service',
    wide: true,
    values: { service_date: todayISO(), ...existing },
    submitLabel: existing ? 'Save changes' : 'Log service',
    fields: [
      { name: 'service_date', label: 'Date', type: 'date', required: true, span: 1 },
      {
        name: 'client_id', label: 'Client', type: 'select', required: true, span: 1,
        options: [{ value: '', label: '— choose —' }, ...clients.map((c) => ({ value: c.id, label: clientName(c) }))],
      },
      {
        name: 'service_type_id', label: 'Service', type: 'select', span: 1,
        options: [{ value: '', label: '— none —' }, ...types.map((t) => ({
          value: t.id,
          label: `${t.name} · ${money(t.default_price_cents)}${t.package_price_cents ? ` (package ${money(t.package_price_cents)})` : ''}`,
        }))],
      },
      controls.rateField,
      controls.priceField,
      { name: 'gratuity_cents', label: 'Gratuity', type: 'money', span: 1 },
      controls.paymentField,
      productsUsedField(products, typical, types, existing),
      { name: 'notes', label: 'Treatment notes', type: 'textarea', rows: 3 },
    ],
    onSubmit: async (data) => {
      const { _rest_cents: rest, _unknown_gift_code: unknownCode, gift_card_code: _code, _save_usual: saveUsual, ...body } = data;
      if (unknownCode) throw new Error(`No open gift card has the code "${unknownCode}". Check the code, or clear the box.`);
      if (rest > 0 && !body.payment_method) throw new Error('Choose how the rest was paid');
      // Nothing collected today: the method is moot, so record the usual one.
      if (rest <= 0 && !body.payment_method) body.payment_method = 'card';
      await api(existing ? `/services/${existing.id}` : '/services', {
        method: existing ? 'PUT' : 'POST',
        body,
      });
      // The visit is saved by now, so a failure here must not leave the form open to be sent twice.
      let usualSaved = false;
      if (saveUsual) {
        try {
          await api(`/service-types/${saveUsual.service_type_id}/products`, { method: 'PUT', body: { items: saveUsual.items } });
          usualSaved = true;
        } catch (err) {
          toast(`The usual products were not saved: ${err.message}`, 'err');
        }
      }
      toast(`${existing ? 'Service updated' : 'Service logged'}${usualSaved ? '. Usual products saved' : ''}`);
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
          render: (s) => {
            const today = s.price_cents + s.gratuity_cents - s.gift_applied_cents - s.account_applied_cents;
            return el('span', { style: 'display:inline-flex;gap:5px;align-items:center;flex-wrap:wrap' },
              today > 0 ? `${titleCase(s.payment_method)} ${money(today)}` : null,
              s.gift_applied_cents ? pill(`gift ${money(s.gift_applied_cents)}`, 'good') : null,
              s.account_applied_cents ? pill(`credit ${money(s.account_applied_cents)}`, 'warning') : null);
          },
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
