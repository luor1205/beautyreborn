/* Optional demo data so the dashboard and reports have something to show.
   Refuses to run against a database that already has clients in it. */

import db from './db.js';

const existing = db.prepare(`SELECT COUNT(*) AS n FROM clients`).get().n;
if (existing > 0 && !process.argv.includes('--force')) {
  console.error(`Database already has ${existing} client(s). Refusing to seed.`);
  console.error('Pass --force only if you are sure you want demo data mixed in.');
  process.exit(1);
}

const iso = (offsetDays) => {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const dollars = (n) => Math.round(n * 100);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

const run = db.transaction(() => {
  const clientIds = [
    ['Maya', 'Okonkwo', '512-555-0137', 'maya.o@example.com', 'Combination', 'None'],
    ['Daniel', 'Reyes', '512-555-0182', 'dreyes@example.com', 'Oily, acne-prone', 'Salicylic sensitivity'],
    ['Priya', 'Natarajan', '512-555-0119', 'priya.n@example.com', 'Dry', 'None'],
    ['Jordan', 'Whitfield', '512-555-0164', 'jwhit@example.com', 'Sensitive, rosacea', 'Fragrance, essential oils'],
    ['Elena', 'Costa', '512-555-0198', 'elena.c@example.com', 'Mature, dehydrated', 'None'],
    ['Sam', 'Berglund', '512-555-0145', 'sberglund@example.com', 'Normal', 'Latex'],
  ].map(([first, last, phone, email, skin, allergies]) =>
    db.prepare(
      `INSERT INTO clients (first_name, last_name, phone, email, skin_type, allergies, notes)
       VALUES (?, ?, ?, ?, ?, ?, '')`
    ).run(first, last, phone, email, skin, allergies).lastInsertRowid);

  // name, standard price, package price (0 = no package rate), minutes
  const types = [
    ['Signature facial', 125, 100, 60],
    ['Deep-cleansing facial', 145, 120, 75],
    ['Chemical peel', 175, 145, 45],
    ['Dermaplaning', 110, 90, 45],
    ['Microdermabrasion', 160, 135, 60],
    ['Back treatment', 135, 0, 60],
    ['Brow wax & tint', 45, 0, 30],
  ].map(([name, price, packagePrice, minutes]) =>
    db.prepare(
      `INSERT INTO service_types (name, default_price_cents, package_price_cents, default_minutes)
       VALUES (?, ?, ?, ?)`
    ).run(name, dollars(price), dollars(packagePrice), minutes).lastInsertRowid);

  /* Bought in packs, used in smaller units. The serum and cleanser are both used
     on the back bar and sold by the bottle. Cost and retail price are per pack;
     restockPacks is how many of each arrive in a monthly restock, roughly what
     a month of visits uses, so a few products end up due for reordering. */
  const products = [
    ['Vitamin C Serum 30ml', 'Serum', 'bottle', 30, 'ml', 2, 2400, 6800, 'Hale & Hearty Labs'],
    ['Hydrating Cleanser 200ml', 'Cleanser', 'bottle', 200, 'ml', 3, 1100, 3200, 'Hale & Hearty Labs'],
    ['Glycolic Peel Solution 100ml', 'Peel', 'bottle', 100, 'ml', 3, 6500, 0, 'Dermaline Pro'],
    ['Enzyme Mask 250ml', 'Mask', 'jar', 250, 'ml', 2, 8000, 0, 'Dermaline Pro'],
    ['SPF 46 Mineral 60ml', 'Sun care', '', 1, 'tube', 4, 1600, 4200, 'Solaris Skin'],
    ['Nitrile Gloves', 'Supplies', 'box', 100, 'glove', 1, 1200, 0, 'ClinicSupply Co'],
    ['Retinol Night Cream 50ml', 'Treatment', '', 1, 'jar', 2, 2800, 7400, 'Hale & Hearty Labs'],
    ['Hydrogel Sheet Masks', 'Mask', 'box', 10, 'piece', 2, 2500, 0, 'Dermaline Pro'],
  ].map(([name, category, packName, packSize, unit, reorder, cost, retail, supplier]) =>
    db.prepare(
      `INSERT INTO products (name, category, pack_name, pack_size, unit, reorder_level, pack_cost_cents, pack_price_cents, supplier, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(name, category, packName, packSize, unit, reorder, cost, retail, supplier, '').lastInsertRowid);
  const restockPacks = [2, 3, 3, 2, 3, 1, 3, 1];

  // qty is in the usage unit; cost and price are per usage unit, as the app stores them.
  const addTx = (date, productId, type, qty, cost, price = 0, clientId = null, serviceId = null) =>
    db.prepare(
      `INSERT INTO inventory_tx (tx_date, product_id, tx_type, qty, unit_cost_cents, unit_price_cents, client_id, service_log_id, payment_method)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(date, productId, type, qty, cost, price, clientId, serviceId,
      type === 'sale' ? (Math.random() < 0.75 ? 'card' : 'cash') : '');
  const productRow = (id) => db.prepare(`SELECT * FROM products WHERE id = ?`).get(id);

  // Usual products for a few services: [service, product, amount in its usage unit].
  // The rest have none yet, so logging them shows the offer to save some.
  for (const [type, product, qty] of [
    [0, 3, 12], [0, 1, 5], [0, 7, 1], // Signature facial: enzyme mask, cleanser, a sheet mask
    [1, 3, 15], [1, 1, 5],            // Deep-cleansing facial
    [2, 2, 12], [2, 1, 5],            // Chemical peel: glycolic, cleanser
  ]) {
    db.prepare(`INSERT INTO service_type_products (service_type_id, product_id, qty) VALUES (?, ?, ?)`)
      .run(types[type], products[product], qty);
  }
  const perUnit = (p, packCents) => packCents / p.pack_size;

  // Opening stock, then a restock every month, sized so the back bar never runs dry.
  products.forEach((id, i) => {
    const product = productRow(id);
    for (const day of [-150, -120, -90, -60, -30]) {
      addTx(iso(day), id, 'purchase', restockPacks[i] * product.pack_size, perUnit(product, product.pack_cost_cents));
    }
  });

  /* Two clients buy a pre-paid package up front, so the demo shows the package
     rate and the liability it creates. Balances are tracked as we go so a visit
     only draws credit the client actually has. */
  const balances = new Map();
  // Applied as the simulated day reaches each one, so no visit ever spends
  // credit that had not been loaded yet.
  const LOADS = [
    [clientIds[0], -140, 2000, 'Pre-paid package'],
    [clientIds[2], -130, 1200, 'Pre-paid package'],
    [clientIds[0], -45, 1500, 'Package top-up'],
  ];
  let nextLoad = 0;

  // Five months of appointments.
  const methods = ['card', 'card', 'card', 'cash', 'venmo', 'check'];
  let day = -148;
  while (day < 0) {
    while (nextLoad < LOADS.length && LOADS[nextLoad][1] <= day) {
      const [clientId, loadDay, amount, note] = LOADS[nextLoad++];
      db.prepare(
        `INSERT INTO account_tx (tx_date, client_id, tx_type, amount_cents, payment_method, note)
         VALUES (?, ?, 'deposit', ?, 'check', ?)`
      ).run(iso(loadDay), clientId, dollars(amount), note);
      balances.set(clientId, (balances.get(clientId) || 0) + dollars(amount));
    }

    const perDay = Math.random() < 0.35 ? 0 : Math.random() < 0.6 ? 1 : 2;
    for (let n = 0; n < perDay; n++) {
      const typeId = pick(types);
      const type = db.prepare(`SELECT * FROM service_types WHERE id = ?`).get(typeId);
      const clientId = pick(clientIds);

      // Pay from credit whenever this client has enough and the service has a package rate.
      const balance = balances.get(clientId) || 0;
      const usePackage = type.package_price_cents > 0 && balance >= type.package_price_cents;
      const price = usePackage
        ? type.package_price_cents
        : type.default_price_cents + (Math.random() < 0.2 ? 1500 : 0);
      const gratuity = Math.random() < 0.7 ? Math.round((price * (0.15 + Math.random() * 0.08)) / 100) * 100 : 0;
      const serviceId = db.prepare(
        `INSERT INTO service_logs (service_date, client_id, service_type_id, price_cents, gratuity_cents, payment_method, rate, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, '')`
      ).run(iso(day), clientId, typeId, price, gratuity, usePackage ? 'cash' : pick(methods),
            usePackage ? 'package' : 'standard').lastInsertRowid;

      if (usePackage) {
        db.prepare(
          `INSERT INTO account_tx (tx_date, client_id, tx_type, amount_cents, service_log_id)
           VALUES (?, ?, 'redeem', ?, ?)`
        ).run(iso(day), clientId, -price, serviceId);
        balances.set(clientId, balance - price);
      }

      // Back-bar product consumed by the treatment: some ml of a peel or mask,
      // a little cleanser, and a sheet mask now and then.
      const consumable = products[Math.random() < 0.5 ? 2 : 3];
      const product = productRow(consumable);
      addTx(iso(day), consumable, 'use', -(8 + Math.round(Math.random() * 10)), perUnit(product, product.pack_cost_cents), 0, clientId, serviceId);
      const cleanser = productRow(products[1]);
      addTx(iso(day), cleanser.id, 'use', -5, perUnit(cleanser, cleanser.pack_cost_cents), 0, clientId, serviceId);
      if (Math.random() < 0.3) {
        const masks = productRow(products[7]);
        addTx(iso(day), masks.id, 'use', -1, perUnit(masks, masks.pack_cost_cents), 0, clientId, serviceId);
      }

      // Occasional retail add-on, sold by the bottle, tube or jar.
      if (Math.random() < 0.18) {
        const retail = productRow(pick([products[0], products[1], products[4], products[6]]));
        addTx(iso(day), retail.id, 'sale', -retail.pack_size, perUnit(retail, retail.pack_cost_cents),
          perUnit(retail, retail.pack_price_cents), clientId);
      }
    }
    day += 1;
  }

  // Gift cards: one fully used, one partly used, one untouched, one expiring soon.
  const gifts = [
    ['GC-DEMO-A', iso(-120), null, 150, 150, 'Maya Okonkwo', clientIds[0], 'Jordan Whitfield', clientIds[3]],
    ['GC-DEMO-B', iso(-80), iso(-80 + 365), 250, 225, 'Elena Costa', clientIds[4], 'Sam Berglund', clientIds[5]],
    ['GC-DEMO-C', iso(-30), null, 100, 100, 'Walk-in', null, 'Gift', null],
    ['GC-DEMO-D', iso(-300), iso(30), 200, 200, 'Priya Natarajan', clientIds[2], 'Daniel Reyes', clientIds[1]],
  ].map(([code, issued, expires, face, paid, pName, pId, rName, rId]) =>
    db.prepare(
      `INSERT INTO gift_certificates
         (code, issue_date, expires_on, face_value_cents, amount_paid_cents, payment_method,
          purchaser_name, purchaser_client_id, recipient_name, recipient_client_id)
       VALUES (?, ?, ?, ?, ?, 'card', ?, ?, ?, ?)`
    ).run(code, issued, expires, dollars(face), dollars(paid), pName, pId, rName, rId).lastInsertRowid);

  /* Each card is spent on its recipient's visits, nearest the given date first,
     so the redemptions sit on visits the way they would in real use. */
  const redeem = (giftId, recipientId, near, amount) => {
    let left = dollars(amount);
    const visits = db.prepare(
      `SELECT s.id, s.service_date, s.price_cents
              - COALESCE((SELECT SUM(r.amount_cents) FROM gift_redemptions r WHERE r.service_log_id = s.id), 0) AS open
       FROM service_logs s
       WHERE s.client_id = ? AND s.service_date >= (SELECT issue_date FROM gift_certificates WHERE id = ?)
       ORDER BY ABS(julianday(s.service_date) - julianday(?))`
    ).all(recipientId, giftId, near);
    for (const v of visits) {
      const take = Math.min(left, v.open);
      if (take <= 0) continue;
      db.prepare(
        `INSERT INTO gift_redemptions (gift_certificate_id, service_log_id, redeem_date, amount_cents, note)
         VALUES (?, ?, ?, ?, '')`
      ).run(giftId, v.id, v.service_date, take);
      left -= take;
      if (left === 0) break;
    }
    // Too few visits to absorb it: the rest is a plain redemption, revenue on its own.
    if (left > 0) {
      db.prepare(
        `INSERT INTO gift_redemptions (gift_certificate_id, redeem_date, amount_cents, note)
         VALUES (?, ?, ?, 'Demo redemption')`
      ).run(giftId, near, left);
    }
  };
  redeem(gifts[0], clientIds[3], iso(-95), 150);
  redeem(gifts[1], clientIds[5], iso(-40), 125);

  const expenses = [
    ['Rent', 'Suite 204 Lease', 1450],
    ['Utilities', 'City Power & Water', 185],
    ['Insurance', 'Esthetician Liability', 92],
    ['Software & Fees', 'Card processing', 120],
    ['Laundry', 'FreshFold Linens', 78],
    ['Marketing', 'Local ads', 140],
  ];
  for (let m = 4; m >= 0; m--) {
    for (const [category, vendor, amount] of expenses) {
      const d = new Date();
      d.setMonth(d.getMonth() - m, 3);
      db.prepare(
        `INSERT INTO expenses (expense_date, category, vendor, amount_cents, note)
         VALUES (?, ?, ?, ?, '')`
      ).run(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-03`, category, vendor, dollars(amount * (0.92 + Math.random() * 0.16)));
    }
  }
  db.prepare(
    `INSERT INTO expenses (expense_date, category, vendor, amount_cents, note)
     VALUES (?, 'Licensing & Education', 'State Board renewal', ?, 'Two-year license')`
  ).run(iso(-70), dollars(135));
});

run();

const counts = {
  clients: db.prepare(`SELECT COUNT(*) AS n FROM clients`).get().n,
  services: db.prepare(`SELECT COUNT(*) AS n FROM service_logs`).get().n,
  products: db.prepare(`SELECT COUNT(*) AS n FROM products`).get().n,
  gift_cards: db.prepare(`SELECT COUNT(*) AS n FROM gift_certificates`).get().n,
  package_visits: db.prepare(`SELECT COUNT(*) AS n FROM service_logs WHERE rate = 'package'`).get().n,
  prepaid_balance: db.prepare(`SELECT COALESCE(SUM(amount_cents),0) AS n FROM account_tx`).get().n / 100,
  expenses: db.prepare(`SELECT COUNT(*) AS n FROM expenses`).get().n,
};
console.log('Demo data loaded:', counts);
