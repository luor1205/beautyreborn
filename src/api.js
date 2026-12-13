import express from 'express';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import db, { dataDir } from './db.js';
import { readReceipt, readerAvailable } from './receipt-reader.js';

export const api = express.Router();

/* ------------------------------------------------------------------ helpers */

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (msg) => new HttpError(400, msg);

const str = (v, fallback = '') => (v === undefined || v === null ? fallback : String(v).trim());

const int = (v, fallback = 0) => {
  if (v === '' || v === undefined || v === null) return fallback;
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) throw bad(`Expected a number, got "${v}"`);
  return n;
};

/**
 * A money amount that may be zero but never negative. Refunds and corrections
 * have their own paths (deleting, Refund, Adjust, voiding), so a minus sign
 * here is a typo that would quietly turn revenue or an expense around.
 */
const cents = (v, label, fallback = 0) => {
  const n = int(v, fallback);
  if (n < 0) throw bad(`${label} cannot be negative`);
  return n;
};

const num = (v, fallback = 0) => {
  if (v === '' || v === undefined || v === null) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw bad(`Expected a number, got "${v}"`);
  return n;
};

const bool = (v, fallback = 1) => {
  if (v === undefined || v === null || v === '') return fallback;
  return v === true || v === 1 || v === '1' || v === 'true' ? 1 : 0;
};

/**
 * Today's date in the server's local time zone (set TZ in a container), never UTC.
 * toISOString() is UTC, so in the evening in the Americas it already reads tomorrow.
 */
const localDate = (offsetDays = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const date = (v, { required = false, field = 'date' } = {}) => {
  const s = str(v);
  if (!s) {
    if (required) throw bad(`${field} is required`);
    return null;
  }
  if (!DATE_RE.test(s)) throw bad(`${field} must be formatted YYYY-MM-DD`);
  // The format alone lets 2026-02-31 through; a real date survives a round trip.
  const [y, m, d] = s.split('-').map(Number);
  const real = new Date(Date.UTC(y, m - 1, d));
  if (real.getUTCFullYear() !== y || real.getUTCMonth() !== m - 1 || real.getUTCDate() !== d) {
    throw bad(`${field} is not a real date: ${s}`);
  }
  return s;
};

const nullableId = (v) => {
  if (v === '' || v === undefined || v === null || v === 'null') return null;
  return int(v);
};

const requiredId = (v, field) => {
  const n = nullableId(v);
  if (!n) throw bad(`${field} is required`);
  return n;
};

/** Range filter shared by every report: inclusive from/to, wide open by default. */
const range = (q) => ({
  from: date(q.from, { field: 'from' }) || '0001-01-01',
  to: date(q.to, { field: 'to' }) || '9999-12-31',
});

/** Wrap an async/throwing handler so errors reach the error middleware. */
const h = (fn) => (req, res, next) => {
  try {
    const out = fn(req, res);
    if (out !== undefined) res.json(out);
  } catch (err) {
    next(err);
  }
};

/**
 * Registers GET /path, GET /path/:id, POST /path, PUT /path/:id, DELETE /path/:id.
 * `parse` turns a request body into a flat column->value object.
 */
function crud(path, { table, parse, listSql, oneSql, orderBy = 'id DESC', skipDelete = false, beforeUpdate }) {
  const list = listSql || `SELECT * FROM ${table}`;
  const one = oneSql || list;

  api.get(path, h(() => db.prepare(`${list} ORDER BY ${orderBy}`).all()));

  api.get(`${path}/:id`, h((req) => {
    const row = db.prepare(`SELECT * FROM (${one}) WHERE id = ?`).get(int(req.params.id));
    if (!row) throw new HttpError(404, 'Not found');
    return row;
  }));

  api.post(path, h((req, res) => {
    const data = parse(req.body || {});
    const cols = Object.keys(data);
    const stmt = db.prepare(
      `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
    );
    const info = stmt.run(cols.map((c) => data[c]));
    res.status(201).json(db.prepare(`SELECT * FROM (${one}) WHERE id = ?`).get(info.lastInsertRowid));
  }));

  // One transaction, so a beforeUpdate that writes is undone if the update fails.
  api.put(`${path}/:id`, h((req) => db.transaction(() => {
    const id = int(req.params.id);
    const data = parse(req.body || {});
    beforeUpdate?.(id, data);
    const cols = Object.keys(data);
    const info = db
      .prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`)
      .run([...cols.map((c) => data[c]), id]);
    if (info.changes === 0) throw new HttpError(404, 'Not found');
    return db.prepare(`SELECT * FROM (${one}) WHERE id = ?`).get(id);
  })()));

  // Tables with referencing rows register their own guarded delete instead.
  if (skipDelete) return;
  api.delete(`${path}/:id`, h((req) => {
    const info = db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(int(req.params.id));
    if (info.changes === 0) throw new HttpError(404, 'Not found');
    return { deleted: true };
  }));
}

/* ------------------------------------------------------------------ clients */

const CLIENT_LIST = `
  SELECT c.*,
         (SELECT COUNT(*) FROM service_logs s WHERE s.client_id = c.id)       AS visit_count,
         (SELECT MAX(s.service_date) FROM service_logs s WHERE s.client_id = c.id) AS last_visit,
         (SELECT COALESCE(SUM(s.price_cents + s.gratuity_cents), 0)
            FROM service_logs s WHERE s.client_id = c.id)                    AS lifetime_cents,
         (SELECT COALESCE(SUM(a.amount_cents), 0)
            FROM account_tx a WHERE a.client_id = c.id)                      AS account_balance_cents,
         (SELECT COALESCE(SUM(a.amount_cents), 0)
            FROM account_tx a WHERE a.client_id = c.id AND a.tx_type = 'deposit') AS account_deposited_cents
  FROM clients c`;

crud('/clients', {
  table: 'clients',
  listSql: CLIENT_LIST,
  orderBy: 'last_name COLLATE NOCASE, first_name COLLATE NOCASE',
  skipDelete: true,
  parse: (b) => {
    const first = str(b.first_name);
    if (!first) throw bad('First name is required');
    return {
      first_name: first,
      last_name: str(b.last_name),
      phone: str(b.phone),
      email: str(b.email),
      birthday: date(b.birthday, { field: 'birthday' }),
      address: str(b.address),
      skin_type: str(b.skin_type),
      allergies: str(b.allergies),
      notes: str(b.notes),
      active: bool(b.active),
    };
  },
});

api.delete('/clients/:id', h((req) => {
  const id = int(req.params.id);
  const visits = db.prepare(`SELECT COUNT(*) AS n FROM service_logs WHERE client_id = ?`).get(id).n;
  if (visits > 0) {
    throw bad(`This client has ${visits} logged service(s). Mark them inactive instead of deleting them.`);
  }
  const account = db.prepare(`SELECT COUNT(*) AS n FROM account_tx WHERE client_id = ?`).get(id).n;
  if (account > 0) {
    throw bad('This client has account activity. Refund any remaining balance, then mark them inactive.');
  }
  return db.transaction(() => {
    // Retail sales and gift cards survive the client record; they just lose the link.
    db.prepare(`UPDATE inventory_tx SET client_id = NULL WHERE client_id = ?`).run(id);
    db.prepare(`UPDATE gift_certificates SET purchaser_client_id = NULL WHERE purchaser_client_id = ?`).run(id);
    db.prepare(`UPDATE gift_certificates SET recipient_client_id = NULL WHERE recipient_client_id = ?`).run(id);
    const info = db.prepare(`DELETE FROM clients WHERE id = ?`).run(id);
    if (info.changes === 0) throw new HttpError(404, 'Not found');
    return { deleted: true };
  })();
}));

/** Everything about one client: profile, visit history, gift certificates, retail purchases. */
api.get('/clients/:id/history', h((req) => {
  const id = int(req.params.id);
  const client = db.prepare(`SELECT * FROM (${CLIENT_LIST}) WHERE id = ?`).get(id);
  if (!client) throw new HttpError(404, 'Client not found');
  return {
    client,
    services: db.prepare(`SELECT * FROM (${SERVICE_LIST}) WHERE client_id = ? ORDER BY service_date DESC, id DESC`).all(id),
    gift_certificates: db
      .prepare(
        `SELECT * FROM gift_certificate_balances
         WHERE recipient_client_id = ? OR purchaser_client_id = ?
         ORDER BY issue_date DESC`
      )
      .all(id, id),
    retail: db
      .prepare(
        `SELECT t.*, p.name AS product_name, p.unit, p.pack_name, p.pack_size
         FROM inventory_tx t JOIN products p ON p.id = t.product_id
         WHERE t.client_id = ? AND t.tx_type = 'sale'
         ORDER BY t.tx_date DESC`
      )
      .all(id),
    account: db.prepare(`SELECT * FROM (${ACCOUNT_LIST}) WHERE client_id = ? ORDER BY tx_date DESC, id DESC`).all(id),
  };
}));

/* ------------------------------------------------------- pre-paid accounts */

const ACCOUNT_LIST = `
  SELECT a.*,
         TRIM(c.first_name || ' ' || c.last_name) AS client_name,
         s.service_date,
         COALESCE(st.name, '')                    AS service_type_name
  FROM account_tx a
  JOIN clients c ON c.id = a.client_id
  LEFT JOIN service_logs s ON s.id = a.service_log_id
  LEFT JOIN service_types st ON st.id = s.service_type_id`;

const accountBalance = (clientId) =>
  db.prepare(`SELECT COALESCE(SUM(amount_cents), 0) AS v FROM account_tx WHERE client_id = ?`).get(clientId).v;

const ACCOUNT_TYPES = new Set(['deposit', 'redeem', 'refund', 'adjust']);

api.get('/account-tx', h((req) => {
  const { from, to } = range(req.query);
  const clientId = nullableId(req.query.client_id);
  return db
    .prepare(
      `SELECT * FROM (${ACCOUNT_LIST})
       WHERE tx_date BETWEEN ? AND ? AND (? IS NULL OR client_id = ?)
       ORDER BY tx_date DESC, id DESC`
    )
    .all(from, to, clientId, clientId);
}));

/** Every client holding pre-paid credit — the studio's liability, client by client. */
api.get('/accounts', h(() =>
  db
    .prepare(
      `SELECT * FROM (${CLIENT_LIST})
       WHERE account_balance_cents <> 0
       ORDER BY account_balance_cents DESC`
    )
    .all()
));

/**
 * Loading funds, refunding them, or correcting a balance. Redemptions are not
 * created here — they belong to a service, so they are written with it.
 */
api.post('/account-tx', h((req, res) => {
  const b = req.body || {};
  const type = str(b.tx_type, 'deposit').toLowerCase();
  if (!ACCOUNT_TYPES.has(type)) throw bad(`tx_type must be one of: ${[...ACCOUNT_TYPES].join(', ')}`);
  if (type === 'redeem') throw bad('Record account spending on the service itself, not here');

  const clientId = requiredId(b.client_id, 'client_id');
  if (!db.prepare(`SELECT 1 FROM clients WHERE id = ?`).get(clientId)) throw bad('Client not found');

  const magnitude = int(b.amount_cents);
  if (magnitude === 0) throw bad('Amount cannot be zero');
  // Only an adjustment lets the caller choose the sign.
  const amount = type === 'adjust' ? magnitude : type === 'refund' ? -Math.abs(magnitude) : Math.abs(magnitude);

  const balance = accountBalance(clientId);
  if (balance + amount < 0) {
    throw bad(`That would overdraw the account. The balance is $${(balance / 100).toFixed(2)}.`);
  }

  const info = db
    .prepare(
      `INSERT INTO account_tx (tx_date, client_id, tx_type, amount_cents, payment_method, note)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(
      date(b.tx_date, { required: true, field: 'tx_date' }),
      clientId,
      type,
      amount,
      type === 'deposit' ? moneyMethod(b.payment_method, 'pre-paid credit')
        : type === 'refund' ? moneyMethod(b.payment_method, 'a refund') : '',
      str(b.note)
    );
  res.status(201).json(db.prepare(`SELECT * FROM (${ACCOUNT_LIST}) WHERE id = ?`).get(info.lastInsertRowid));
}));

api.delete('/account-tx/:id', h((req) => {
  const id = int(req.params.id);
  const row = db.prepare(`SELECT * FROM account_tx WHERE id = ?`).get(id);
  if (!row) throw new HttpError(404, 'Not found');
  if (row.service_log_id) {
    throw bad('This credit was spent on a service. Edit or delete that service instead.');
  }
  // Removing a deposit must not leave the account overdrawn.
  if (accountBalance(row.client_id) - row.amount_cents < 0) {
    throw bad('Removing this would overdraw the account. Undo the spending that used it first.');
  }
  db.prepare(`DELETE FROM account_tx WHERE id = ?`).run(id);
  return { deleted: true };
}));

/* ------------------------------------------------------------- service types */

crud('/service-types', {
  table: 'service_types',
  orderBy: 'active DESC, name COLLATE NOCASE',
  skipDelete: true,
  parse: (b) => {
    const name = str(b.name);
    if (!name) throw bad('Service name is required');
    const standard = cents(b.default_price_cents, 'Standard price');
    const packagePrice = int(b.package_price_cents);
    if (packagePrice < 0) throw bad('Package price cannot be negative');
    if (packagePrice > standard && standard > 0) {
      throw bad('The package price is higher than the standard price. Pre-paid clients should not pay more.');
    }
    return {
      name,
      default_price_cents: standard,
      package_price_cents: packagePrice,
      default_minutes: int(b.default_minutes, 60),
      notes: str(b.notes),
      active: bool(b.active),
    };
  },
});

api.delete('/service-types/:id', h((req) => {
  const id = int(req.params.id);
  const used = db.prepare(`SELECT COUNT(*) AS n FROM service_logs WHERE service_type_id = ?`).get(id).n;
  if (used > 0) {
    throw bad(`${used} logged service(s) use this type. Untick "Offered" to retire it instead.`);
  }
  const info = db.prepare(`DELETE FROM service_types WHERE id = ?`).run(id);
  if (info.changes === 0) throw new HttpError(404, 'Not found');
  return { deleted: true };
}));

/* --------------------------------------------------------------- service log */

const SERVICE_LIST = `
  SELECT s.*,
         TRIM(c.first_name || ' ' || c.last_name)                AS client_name,
         COALESCE(st.name, '(none)')                             AS service_type_name,
         COALESCE((SELECT SUM(r.amount_cents) FROM gift_redemptions r
                   WHERE r.service_log_id = s.id), 0)            AS gift_applied_cents,
         COALESCE((SELECT -SUM(a.amount_cents) FROM account_tx a
                   WHERE a.service_log_id = s.id AND a.tx_type = 'redeem'), 0) AS account_applied_cents,
         COALESCE((SELECT ROUND(SUM(-t.qty * t.unit_cost_cents)) FROM inventory_tx t
                   WHERE t.service_log_id = s.id AND t.tx_type = 'use'), 0) AS product_cost_cents
  FROM service_logs s
  JOIN clients c ON c.id = s.client_id
  LEFT JOIN service_types st ON st.id = s.service_type_id`;

const PAYMENT_METHODS = new Set(['cash', 'card', 'check', 'venmo', 'zelle', 'gift_certificate', 'other']);

/**
 * How money actually changed hands, for selling a gift card, loading or
 * refunding pre-paid credit. A gift card is not money here: paying with one
 * would count the same value as received twice, once when the card was sold
 * and again now, without taking anything off the card.
 */
function moneyMethod(v, what) {
  const method = str(v, 'card').toLowerCase();
  if (method === 'gift_certificate') throw bad(`A gift card cannot pay for ${what}. Choose how the money was paid.`);
  if (!PAYMENT_METHODS.has(method)) throw bad(`Unknown payment method "${method}"`);
  return method;
}

function parseService(b) {
  const method = str(b.payment_method, 'card').toLowerCase();
  if (!PAYMENT_METHODS.has(method)) throw bad(`Unknown payment method "${method}"`);
  // The payment method is how the rest was paid; a gift card has its own fields.
  if (method === 'gift_certificate') {
    throw bad('Apply a gift card with the Gift card field. The payment method is for whatever is left.');
  }
  const rate = str(b.rate, 'standard').toLowerCase();
  if (rate !== 'standard' && rate !== 'package') throw bad(`rate must be 'standard' or 'package'`);
  return {
    service_date: date(b.service_date, { required: true, field: 'service_date' }),
    client_id: requiredId(b.client_id, 'client_id'),
    service_type_id: nullableId(b.service_type_id),
    price_cents: cents(b.price_cents, 'Price charged'),
    gratuity_cents: cents(b.gratuity_cents, 'Gratuity'),
    payment_method: method,
    rate,
    notes: str(b.notes),
  };
}

/**
 * Side tables that hang off a service: a gift-certificate redemption and any
 * back-bar product consumed. Rewritten wholesale on every save so an edit can
 * never leave a stale redemption or stock movement behind.
 */
function writeServiceChildren(serviceId, body, data) {
  db.prepare(`DELETE FROM gift_redemptions WHERE service_log_id = ?`).run(serviceId);
  db.prepare(`DELETE FROM account_tx WHERE service_log_id = ? AND tx_type = 'redeem'`).run(serviceId);
  db.prepare(`DELETE FROM inventory_tx WHERE service_log_id = ? AND tx_type = 'use'`).run(serviceId);

  // Pre-paid credit spent on this visit. Checked after the delete above so an
  // edit is measured against the balance excluding its own previous draw.
  const accountApplied = int(body.account_applied_cents);
  if (accountApplied > 0) {
    const balance = accountBalance(data.client_id);
    if (accountApplied > balance) {
      throw bad(`That client's account only holds $${(balance / 100).toFixed(2)}.`);
    }
    if (accountApplied > data.price_cents) throw bad('Account credit applied cannot exceed the service price');
    db.prepare(
      `INSERT INTO account_tx (tx_date, client_id, tx_type, amount_cents, service_log_id, note)
       VALUES (?, ?, 'redeem', ?, ?, ?)`
    ).run(data.service_date, data.client_id, -accountApplied, serviceId, str(body.account_note));
  }

  const certId = nullableId(body.gift_certificate_id);
  const applied = int(body.gift_applied_cents);
  if (certId && applied > 0) {
    const cert = db.prepare(`SELECT * FROM gift_certificate_balances WHERE id = ?`).get(certId);
    if (!cert) throw bad('Gift certificate not found');
    if (cert.voided_at) throw bad(`Gift certificate ${cert.code} has been voided`);
    if (applied > cert.balance_cents) {
      throw bad(
        `Gift certificate ${cert.code} has only $${(cert.balance_cents / 100).toFixed(2)} left`
      );
    }
    if (applied > data.price_cents) throw bad('Gift amount cannot exceed the service price');
    if (applied + accountApplied > data.price_cents) {
      throw bad('Gift card and account credit together exceed the service price');
    }
    db.prepare(
      `INSERT INTO gift_redemptions (gift_certificate_id, service_log_id, redeem_date, amount_cents, note)
       VALUES (?, ?, ?, ?, ?)`
    ).run(certId, serviceId, data.service_date, applied, str(body.gift_note));
  }

  for (const row of body.products_used || []) {
    const productId = nullableId(row.product_id);
    const qty = num(row.qty);
    if (!productId || qty <= 0) continue;
    const product = db.prepare(`SELECT * FROM products WHERE id = ?`).get(productId);
    if (!product) throw bad('Product not found');
    // qty is in the product's usage unit (ml, piece), costed at the average cost.
    db.prepare(
      `INSERT INTO inventory_tx (tx_date, product_id, tx_type, qty, unit_cost_cents, client_id, service_log_id, note)
       VALUES (?, ?, 'use', ?, ?, ?, ?, ?)`
    ).run(data.service_date, productId, -qty, costPerUnit(product), data.client_id, serviceId, str(row.note));
  }
}

api.get('/services', h((req) => {
  const { from, to } = range(req.query);
  const clientId = nullableId(req.query.client_id);
  return db
    .prepare(
      `SELECT * FROM (${SERVICE_LIST})
       WHERE service_date BETWEEN ? AND ?
         AND (? IS NULL OR client_id = ?)
       ORDER BY service_date DESC, id DESC`
    )
    .all(from, to, clientId, clientId);
}));

/** What this client would be charged for this service, on each rate. */
api.get('/services/quote', h((req) => {
  const clientId = requiredId(req.query.client_id, 'client_id');
  const typeId = nullableId(req.query.service_type_id);
  const type = typeId ? db.prepare(`SELECT * FROM service_types WHERE id = ?`).get(typeId) : null;
  const balance = accountBalance(clientId);
  const packagePrice = type?.package_price_cents || 0;
  return {
    account_balance_cents: balance,
    standard_price_cents: type?.default_price_cents ?? 0,
    package_price_cents: packagePrice,
    // A package rate is only offered when one is configured and the client has credit.
    package_available: packagePrice > 0 && balance > 0,
  };
}));

api.get('/services/:id', h((req) => {
  const id = int(req.params.id);
  const row = db.prepare(`SELECT * FROM (${SERVICE_LIST}) WHERE id = ?`).get(id);
  if (!row) throw new HttpError(404, 'Not found');
  row.products_used = db
    .prepare(
      `SELECT t.id, t.product_id, -t.qty AS qty, t.note, p.name AS product_name, p.unit, p.pack_name, p.pack_size
       FROM inventory_tx t JOIN products p ON p.id = t.product_id
       WHERE t.service_log_id = ? AND t.tx_type = 'use'`
    )
    .all(id);
  row.redemption = db
    .prepare(
      `SELECT r.*, g.code FROM gift_redemptions r
       JOIN gift_certificates g ON g.id = r.gift_certificate_id
       WHERE r.service_log_id = ?`
    )
    .get(id);
  return row;
}));

api.post('/services', h((req, res) => {
  const body = req.body || {};
  const created = db.transaction(() => {
    const data = parseService(body);
    const cols = Object.keys(data);
    const info = db
      .prepare(`INSERT INTO service_logs (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
      .run(cols.map((c) => data[c]));
    writeServiceChildren(info.lastInsertRowid, body, data);
    return db.prepare(`SELECT * FROM (${SERVICE_LIST}) WHERE id = ?`).get(info.lastInsertRowid);
  })();
  res.status(201).json(created);
}));

api.put('/services/:id', h((req) => {
  const id = int(req.params.id);
  const body = req.body || {};
  return db.transaction(() => {
    const data = parseService(body);
    const cols = Object.keys(data);
    const info = db
      .prepare(`UPDATE service_logs SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`)
      .run([...cols.map((c) => data[c]), id]);
    if (info.changes === 0) throw new HttpError(404, 'Not found');
    writeServiceChildren(id, body, data);
    return db.prepare(`SELECT * FROM (${SERVICE_LIST}) WHERE id = ?`).get(id);
  })();
}));

api.delete('/services/:id', h((req) => {
  const id = int(req.params.id);
  return db.transaction(() => {
    // Gift value, account credit and product all go back where they came from.
    db.prepare(`DELETE FROM gift_redemptions WHERE service_log_id = ?`).run(id);
    db.prepare(`DELETE FROM account_tx WHERE service_log_id = ? AND tx_type = 'redeem'`).run(id);
    db.prepare(`DELETE FROM inventory_tx WHERE service_log_id = ? AND tx_type = 'use'`).run(id);
    const info = db.prepare(`DELETE FROM service_logs WHERE id = ?`).run(id);
    if (info.changes === 0) throw new HttpError(404, 'Not found');
    return { deleted: true };
  })();
}));

/* ----------------------------------------------------------------- products */

/** Cost of one usage unit (one ml, one piece) at the product's average cost. */
const costPerUnit = (product) => product.pack_cost_cents / (product.pack_size || 1);

/**
 * Re-averages a product's cost after stock arrives (units > 0) or a delivery is
 * undone (units < 0), so later use and sales are costed at what stock cost.
 * Call it after the movement is written or deleted. Stock on hand before the
 * change is valued at the current average; if nothing is left to average over,
 * the cost stays as it is.
 */
function reaverage(productId, units, unitCostCents) {
  const p = db.prepare(`SELECT * FROM product_stock WHERE id = ?`).get(productId);
  if (!p) return;
  const before = Math.max(p.qty_on_hand - units, 0);
  const after = before + units;
  if (after <= 0) return;
  const average = (before * costPerUnit(p) + units * unitCostCents) / after;
  if (!(average >= 0)) return;
  // Kept to a hundredth of a cent rather than whole cents, so taking a delivery
  // back out (deleting or editing an order) returns the cost to what it was.
  db.prepare(`UPDATE products SET pack_cost_cents = ? WHERE id = ?`)
    .run(Math.round(average * (p.pack_size || 1) * 100) / 100, productId);
}

crud('/products', {
  table: 'products',
  listSql: `SELECT * FROM product_stock`,
  orderBy: 'active DESC, name COLLATE NOCASE',
  skipDelete: true,
  parse: (b) => {
    const name = str(b.name);
    if (!name) throw bad('Product name is required');
    const unit = str(b.unit, 'each');
    const packSize = num(b.pack_size, 1);
    if (!(packSize > 0)) throw bad('Pack size must be more than zero');
    const reorder = num(b.reorder_level);
    if (reorder < 0) throw bad('Reorder level cannot be negative');
    return {
      name,
      sku: str(b.sku),
      category: str(b.category),
      unit,
      // One per pack needs no pack name: it is counted in its unit.
      pack_name: packSize === 1 ? str(b.pack_name) : str(b.pack_name) || 'pack',
      pack_size: packSize,
      reorder_level: reorder,
      pack_cost_cents: cents(b.pack_cost_cents, 'Cost per pack'),
      pack_price_cents: cents(b.pack_price_cents, 'Retail price'),
      supplier: str(b.supplier),
      notes: str(b.notes),
      active: bool(b.active),
    };
  },
  /* A new pack size means one of two things, told apart by the usage unit.
     - The unit changes too (counted in bottles, now used by the ml): stock was
       counted in packs, so the packs stay and their contents change. 3 bottles
       become 1,500 ml at 500 ml a bottle; every past movement is converted alike
       so totals and history still agree.
     - The unit stays (already counted in ml, now bought in 250 ml jars): stock is
       already right. Only the pack changes, so cost, price and the reorder level,
       which are per pack, are scaled to mean the same per ml, unless this same
       edit sets them. */
  beforeUpdate: (id, data) => {
    const old = db.prepare(`SELECT * FROM products WHERE id = ?`).get(id);
    if (!old || old.pack_size === data.pack_size) return;
    const factor = data.pack_size / old.pack_size;
    if (data.unit !== old.unit) {
      db.prepare(
        `UPDATE inventory_tx
            SET qty = qty * ?, unit_cost_cents = unit_cost_cents / ?, unit_price_cents = unit_price_cents / ?
          WHERE product_id = ?`
      ).run(factor, factor, factor, id);
      return;
    }
    if (data.pack_cost_cents === old.pack_cost_cents) data.pack_cost_cents = Math.round(old.pack_cost_cents * factor);
    if (data.pack_price_cents === old.pack_price_cents) data.pack_price_cents = Math.round(old.pack_price_cents * factor);
    if (data.reorder_level === old.reorder_level) data.reorder_level = Math.round((old.reorder_level / factor) * 100) / 100;
  },
});

api.delete('/products/:id', h((req) => {
  const id = int(req.params.id);
  const used = db.prepare(`SELECT COUNT(*) AS n FROM inventory_tx WHERE product_id = ?`).get(id).n;
  if (used > 0) {
    throw bad(`This product has ${used} stock movements. Mark it inactive instead of deleting it.`);
  }
  const info = db.prepare(`DELETE FROM products WHERE id = ?`).run(id);
  if (info.changes === 0) throw new HttpError(404, 'Not found');
  return { deleted: true };
}));

/* What a movement request may be. 'count' is a stock count: it is stored as an
   'adjust' for the difference between what was counted and what was on hand. */
const TX_TYPES = new Set(['purchase', 'sale', 'use', 'adjust', 'waste', 'count']);

const INVENTORY_LIST = `
  SELECT t.*, p.name AS product_name, p.unit, p.pack_name, p.pack_size,
         TRIM(c.first_name || ' ' || c.last_name) AS client_name,
         COALESCE((SELECT SUM(r.amount_cents) FROM gift_redemptions r
                   WHERE r.inventory_tx_id = t.id), 0) AS gift_applied_cents
  FROM inventory_tx t
  JOIN products p ON p.id = t.product_id
  LEFT JOIN clients c ON c.id = t.client_id`;

api.get('/inventory-tx', h((req) => {
  const { from, to } = range(req.query);
  const productId = nullableId(req.query.product_id);
  return db
    .prepare(
      `SELECT * FROM (${INVENTORY_LIST})
       WHERE tx_date BETWEEN ? AND ? AND (? IS NULL OR product_id = ?)
       ORDER BY tx_date DESC, id DESC`
    )
    .all(from, to, productId, productId);
}));

api.post('/inventory-tx', h((req, res) => {
  const b = req.body || {};
  const type = str(b.tx_type).toLowerCase();
  if (!TX_TYPES.has(type)) throw bad(`tx_type must be one of: ${[...TX_TYPES].join(', ')}`);

  const productId = requiredId(b.product_id, 'product_id');
  const product = db.prepare(`SELECT * FROM products WHERE id = ?`).get(productId);
  if (!product) throw bad('Product not found');

  /* Receiving and selling are in whole packs; using, writing off and correcting
     are in the usage unit (ml, piece). Stock is always kept in the usage unit.
     `packs` is the count of packs; `qty` is accepted too, as packs, so a product
     with one unit per pack works the same either way. */
  const size = product.pack_size || 1;
  const onHand = db.prepare(`SELECT COALESCE(SUM(qty), 0) AS v FROM inventory_tx WHERE product_id = ?`).get(productId).v;
  const packs = num(b.packs ?? b.qty);
  let qty;
  let unitCost = costPerUnit(product);
  let unitPrice = 0;
  let stored = type;
  let note = str(b.note);
  if (type === 'purchase' || type === 'sale') {
    if (!(packs > 0)) throw bad('Enter how many were ' + (type === 'sale' ? 'sold' : 'received'));
    qty = (type === 'sale' ? -1 : 1) * packs * size;
    if (type === 'purchase') {
      unitCost = cents(b.pack_cost_cents ?? b.unit_cost_cents, 'Cost per pack', product.pack_cost_cents) / size;
    } else {
      unitPrice = cents(b.pack_price_cents ?? b.unit_price_cents, 'Price per pack', product.pack_price_cents) / size;
    }
  } else if (type === 'waste' || type === 'use') {
    const amount = num(b.qty);
    if (!(amount > 0)) throw bad('Enter how much was ' + (type === 'use' ? 'used' : 'written off'));
    // A whole bottle that spoiled can be written off as packs.
    qty = -amount * (type === 'waste' && b.in_packs ? size : 1);
  } else if (type === 'count') {
    const counted = num(b.counted_qty, NaN);
    if (!(counted >= 0)) throw bad('Enter what was counted');
    qty = Math.round((counted - onHand) * 1000) / 1000;
    if (qty === 0) throw bad('That matches what is on hand, so there is nothing to change.');
    stored = 'adjust';
    note = note || 'Stock count';
  } else {
    qty = num(b.qty);
    if (qty === 0) throw bad('Quantity cannot be zero');
  }

  const txDate = date(b.tx_date, { required: true, field: 'tx_date' });
  // Gift card value is recorded separately below, so it is not a method here.
  const method = type === 'sale' ? str(b.payment_method, 'card').toLowerCase() : '';
  if (type === 'sale' && (!PAYMENT_METHODS.has(method) || method === 'gift_certificate')) {
    throw bad(`Unknown payment method "${method}"`);
  }

  const id = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO inventory_tx
           (tx_date, product_id, tx_type, qty, unit_cost_cents, unit_price_cents, client_id, payment_method, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(txDate, productId, stored, qty, unitCost, unitPrice, nullableId(b.client_id), method, note);

    if (type === 'purchase') reaverage(productId, qty, unitCost);

    // A sale paid partly or wholly with a gift card: the redemption is tied to
    // the sale, so retail cash only counts what the client paid that day.
    const certId = nullableId(b.gift_certificate_id);
    const applied = int(b.gift_applied_cents);
    if (type === 'sale' && certId && applied > 0) {
      const cert = db.prepare(`SELECT * FROM gift_certificate_balances WHERE id = ?`).get(certId);
      if (!cert) throw bad('Gift certificate not found');
      if (cert.voided_at) throw bad(`Gift certificate ${cert.code} has been voided`);
      if (applied > cert.balance_cents) {
        throw bad(`Gift certificate ${cert.code} has only $${(cert.balance_cents / 100).toFixed(2)} left`);
      }
      const saleTotal = Math.round(Math.abs(qty) * unitPrice);
      if (applied > saleTotal) throw bad('Gift amount cannot exceed the sale total');
      db.prepare(
        `INSERT INTO gift_redemptions (gift_certificate_id, inventory_tx_id, redeem_date, amount_cents, note)
         VALUES (?, ?, ?, ?, ?)`
      ).run(certId, info.lastInsertRowid, txDate, applied, `Retail: ${product.name}`);
    }
    return info.lastInsertRowid;
  })();
  res.status(201).json(db.prepare(`SELECT * FROM (${INVENTORY_LIST}) WHERE id = ?`).get(id));
}));

api.delete('/inventory-tx/:id', h((req) => {
  const id = int(req.params.id);
  return db.transaction(() => {
    // Product used on a visit belongs to that visit: deleting it here would put
    // the stock back and drop the visit's product cost while the visit stays.
    const tx = db.prepare(`SELECT * FROM inventory_tx WHERE id = ?`).get(id);
    if (tx?.service_log_id) {
      throw bad('This product was used in a logged service. Edit or delete the visit to change it.');
    }
    // Likewise a delivery that came in on an order: the order holds its share of
    // tax and shipping, and the receipt total.
    if (tx?.purchase_order_id) {
      throw bad('This delivery is part of a supplier order. Edit or delete the order to change it.');
    }
    // Gift card value that paid for this sale goes back on the card.
    db.prepare(`DELETE FROM gift_redemptions WHERE inventory_tx_id = ?`).run(id);
    const info = db.prepare(`DELETE FROM inventory_tx WHERE id = ?`).run(id);
    if (info.changes === 0) throw new HttpError(404, 'Not found');
    if (tx.tx_type === 'purchase') reaverage(tx.product_id, -tx.qty, tx.unit_cost_cents);
    return { deleted: true };
  })();
}));

/* ------------------------------------------------------- gift certificates */

function nextGiftCode() {
  const year = new Date().getFullYear();
  for (let attempt = 0; attempt < 50; attempt++) {
    const code = `GC${year}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
    if (!db.prepare(`SELECT 1 FROM gift_certificates WHERE code = ?`).get(code)) return code;
  }
  throw new HttpError(500, 'Could not generate a unique gift certificate code');
}

crud('/gift-certificates', {
  table: 'gift_certificates',
  listSql: `SELECT * FROM gift_certificate_balances`,
  orderBy: 'issue_date DESC, id DESC',
  skipDelete: true,
  parse: (b) => {
    const face = int(b.face_value_cents);
    if (face <= 0) throw bad('Face value must be greater than zero');
    return {
      code: str(b.code) || nextGiftCode(),
      issue_date: date(b.issue_date, { required: true, field: 'issue_date' }),
      expires_on: date(b.expires_on, { field: 'expires_on' }),
      face_value_cents: face,
      amount_paid_cents: cents(b.amount_paid_cents, 'Amount paid', face),
      payment_method: moneyMethod(b.payment_method, 'another gift card'),
      purchaser_name: str(b.purchaser_name),
      purchaser_client_id: nullableId(b.purchaser_client_id),
      recipient_name: str(b.recipient_name),
      recipient_client_id: nullableId(b.recipient_client_id),
      notes: str(b.notes),
      // Voiding goes through POST /:id/void only, so it is never set or cleared here.
    };
  },
  // A card's balance is face value minus redemptions, so lowering the face value
  // below what has been spent would leave a negative balance.
  beforeUpdate: (id, data) => {
    const cert = db.prepare(`SELECT code, redeemed_cents FROM gift_certificate_balances WHERE id = ?`).get(id);
    if (cert && data.face_value_cents < cert.redeemed_cents) {
      throw bad(
        `$${(cert.redeemed_cents / 100).toFixed(2)} has already been redeemed from ${cert.code}, ` +
        `so the face value can't be less than that.`
      );
    }
  },
});

api.delete('/gift-certificates/:id', h((req) => {
  const id = int(req.params.id);
  const redeemed = db
    .prepare(`SELECT COUNT(*) AS n FROM gift_redemptions WHERE gift_certificate_id = ?`)
    .get(id).n;
  if (redeemed > 0) throw bad('This certificate has redemptions. Void it instead of deleting it.');
  const info = db.prepare(`DELETE FROM gift_certificates WHERE id = ?`).run(id);
  if (info.changes === 0) throw new HttpError(404, 'Not found');
  return { deleted: true };
}));

/**
 * Void or un-void a card. Voiding leaves history intact but blocks further
 * redemption. A card voided with value left on it must say what happened to that
 * value: 'refund' pays some or all of it back (cash out on the void date, the rest
 * lapses), 'lapse' pays nothing back. Un-voiding clears the outcome, refund included.
 */
api.post('/gift-certificates/:id/void', h((req) => {
  const id = int(req.params.id);
  const b = req.body || {};
  const cert = db.prepare(`SELECT * FROM gift_certificate_balances WHERE id = ?`).get(id);
  if (!cert) throw new HttpError(404, 'Not found');

  if (!bool(b.voided, 1)) {
    db.prepare(
      `UPDATE gift_certificates
       SET voided_at = NULL, void_outcome = NULL, void_refund_cents = 0, void_refund_method = ''
       WHERE id = ?`
    ).run(id);
    return db.prepare(`SELECT * FROM gift_certificate_balances WHERE id = ?`).get(id);
  }

  if (cert.voided_at) throw bad(`${cert.code} is already voided`);
  const voidDate = date(b.void_date, { field: 'void_date' }) || localDate();
  if (voidDate < cert.issue_date) throw bad('A card cannot be voided before the day it was issued');

  let outcome = null;
  let refund = 0;
  let method = '';
  if (cert.balance_cents > 0) {
    outcome = str(b.outcome).toLowerCase();
    if (outcome !== 'refund' && outcome !== 'lapse') {
      throw bad(`Say whether the $${(cert.balance_cents / 100).toFixed(2)} left on ${cert.code} was refunded or lapsed`);
    }
    if (outcome === 'refund') {
      refund = int(b.refund_cents, cert.balance_cents);
      if (refund <= 0) throw bad('Refund amount must be greater than zero');
      if (refund > cert.balance_cents) {
        throw bad(`Only $${(cert.balance_cents / 100).toFixed(2)} is left on ${cert.code} to refund`);
      }
      method = str(b.payment_method, 'card').toLowerCase();
      if (!PAYMENT_METHODS.has(method) || method === 'gift_certificate') {
        throw bad(`Unknown refund method "${method}"`);
      }
    }
  }

  db.prepare(
    `UPDATE gift_certificates
     SET voided_at = ?, void_outcome = ?, void_refund_cents = ?, void_refund_method = ?
     WHERE id = ?`
  ).run(voidDate, outcome, refund, method, id);
  return db.prepare(`SELECT * FROM gift_certificate_balances WHERE id = ?`).get(id);
}));

/** Standalone redemption, for value taken against retail or without a logged service. */
api.post('/gift-certificates/:id/redeem', h((req, res) => {
  const id = int(req.params.id);
  const amount = int(req.body?.amount_cents);
  if (amount <= 0) throw bad('Redemption amount must be greater than zero');
  const cert = db.prepare(`SELECT * FROM gift_certificate_balances WHERE id = ?`).get(id);
  if (!cert) throw new HttpError(404, 'Gift certificate not found');
  if (cert.voided_at) throw bad('This certificate has been voided');
  if (amount > cert.balance_cents) {
    throw bad(`Only $${(cert.balance_cents / 100).toFixed(2)} remains on ${cert.code}`);
  }
  db.prepare(
    `INSERT INTO gift_redemptions (gift_certificate_id, service_log_id, redeem_date, amount_cents, note)
     VALUES (?, NULL, ?, ?, ?)`
  ).run(id, date(req.body?.redeem_date, { required: true, field: 'redeem_date' }), amount, str(req.body?.note));
  res.status(201).json(db.prepare(`SELECT * FROM gift_certificate_balances WHERE id = ?`).get(id));
}));

api.get('/gift-certificates/:id/redemptions', h((req) =>
  db
    .prepare(
      `SELECT r.*, s.service_date, p.name AS product_name,
              TRIM(c.first_name || ' ' || c.last_name) AS client_name
       FROM gift_redemptions r
       LEFT JOIN service_logs s ON s.id = r.service_log_id
       LEFT JOIN inventory_tx t ON t.id = r.inventory_tx_id
       LEFT JOIN products p ON p.id = t.product_id
       LEFT JOIN clients c ON c.id = COALESCE(s.client_id, t.client_id)
       WHERE r.gift_certificate_id = ?
       ORDER BY r.redeem_date DESC, r.id DESC`
    )
    .all(int(req.params.id))
));

api.delete('/gift-redemptions/:id', h((req) => {
  const row = db.prepare(`SELECT * FROM gift_redemptions WHERE id = ?`).get(int(req.params.id));
  if (!row) throw new HttpError(404, 'Not found');
  // Removing only the redemption would leave its visit or sale counted as paid by card.
  if (row.service_log_id) throw bad('This was applied to a visit. Edit or delete the visit instead.');
  if (row.inventory_tx_id) throw bad('This paid for a retail sale. Delete the sale instead.');
  db.prepare(`DELETE FROM gift_redemptions WHERE id = ?`).run(row.id);
  return { deleted: true };
}));

/* ----------------------------------------------------------------- expenses */

const FROM_ORDER = 'This expense is a line on a supplier order. Edit or delete the order to change it.';

crud('/expenses', {
  table: 'expenses',
  orderBy: 'expense_date DESC, id DESC',
  skipDelete: true,
  parse: (b) => ({
    expense_date: date(b.expense_date, { required: true, field: 'expense_date' }),
    category: str(b.category, 'Other'),
    vendor: str(b.vendor),
    amount_cents: cents(b.amount_cents, 'Amount'),
    note: str(b.note),
  }),
  beforeUpdate: (id) => {
    if (db.prepare(`SELECT purchase_order_id FROM expenses WHERE id = ?`).get(id)?.purchase_order_id) throw bad(FROM_ORDER);
  },
});

api.delete('/expenses/:id', h((req) => {
  const id = int(req.params.id);
  const row = db.prepare(`SELECT purchase_order_id FROM expenses WHERE id = ?`).get(id);
  if (!row) throw new HttpError(404, 'Not found');
  if (row.purchase_order_id) throw bad(FROM_ORDER);
  db.prepare(`DELETE FROM expenses WHERE id = ?`).run(id);
  return { deleted: true };
}));
/* ------------------------------------------- usual products for a service */

/** Every service's usual products, for the visit form. */
api.get('/service-type-products', h(() => db.prepare(
  `SELECT stp.service_type_id, stp.product_id, stp.qty
   FROM service_type_products stp JOIN products p ON p.id = stp.product_id
   WHERE p.active = 1 ORDER BY stp.service_type_id, p.name COLLATE NOCASE`
).all()));

/** Replaces a service's usual products. An empty list clears them. */
api.put('/service-types/:id/products', h((req) => {
  const typeId = int(req.params.id);
  if (!db.prepare(`SELECT 1 FROM service_types WHERE id = ?`).get(typeId)) throw new HttpError(404, 'Service not found');
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  const seen = new Set();
  const rows = items.map((it) => {
    const productId = int(it.product_id);
    const qty = num(it.qty);
    if (!db.prepare(`SELECT 1 FROM products WHERE id = ?`).get(productId)) throw bad('One of those products no longer exists');
    if (!(qty > 0)) throw bad('Each usual amount must be more than zero');
    if (seen.has(productId)) throw bad('A product is listed twice. Combine the amounts into one line.');
    seen.add(productId);
    return [typeId, productId, qty];
  });
  db.transaction(() => {
    db.prepare(`DELETE FROM service_type_products WHERE service_type_id = ?`).run(typeId);
    const insert = db.prepare(`INSERT INTO service_type_products (service_type_id, product_id, qty) VALUES (?, ?, ?)`);
    for (const r of rows) insert.run(...r);
  })();
  return { items: rows.map(([, product_id, qty]) => ({ product_id, qty })) };
}));

/* ---------------------------------------------------------- supplier orders */

/**
 * Spreads `extra` (tax + shipping − discount) over the lines in proportion to
 * their receipt price, to the cent: the shares always add up to `extra`
 * exactly, the leftover cents going to the lines that rounded down the most.
 * With every line at $0, it is shared equally. Returns each line's landed cost.
 */
function allocate(lineCents, extra) {
  const base = lineCents.reduce((t, c) => t + c, 0);
  const raw = lineCents.map((c) => (base > 0 ? (c / base) * extra : extra / lineCents.length));
  const share = raw.map(Math.floor);
  let left = extra - share.reduce((t, c) => t + c, 0);
  const byRemainder = raw.map((r, i) => [r - share[i], i]).sort((a, b) => b[0] - a[0]);
  for (const [, i] of byRemainder) {
    if (left <= 0) break;
    share[i] += 1;
    left -= 1;
  }
  return lineCents.map((c, i) => c + share[i]);
}

const EXPENSE_LINE_CATEGORY = 'Supplies';

/** Turns an order request into a checked order and its lines. Products are not created here. */
function parseOrder(b) {
  const order = {
    order_date: date(b.order_date, { required: true, field: 'Date' }),
    supplier: str(b.supplier),
    reference: str(b.reference),
    discount_cents: cents(b.discount_cents, 'Discount'),
    tax_cents: cents(b.tax_cents, 'Tax'),
    shipping_cents: cents(b.shipping_cents, 'Shipping'),
    payment_method: moneyMethod(b.payment_method, 'an order'),
    note: str(b.note),
  };
  const lines = (Array.isArray(b.lines) ? b.lines : []).map((l, i) => {
    const n = i + 1;
    const lineCents = cents(l.line_cents, `Line ${n}'s price`);
    const readAs = str(l.read_as).slice(0, 200);
    if (l.kind === 'expense') {
      const description = str(l.description);
      if (!description) throw bad(`Line ${n}: say what it is`);
      return { kind: 'expense', description, category: str(l.category, EXPENSE_LINE_CATEGORY), line_cents: lineCents, read_as: readAs };
    }
    const packs = num(l.packs);
    if (!(packs > 0)) throw bad(`Line ${n}: enter how many arrived`);
    const productId = nullableId(l.product_id);
    let newProduct = null;
    if (!productId) {
      const np = l.new_product || {};
      const name = str(np.name);
      if (!name) throw bad(`Line ${n}: choose a product, or name the new one`);
      const packSize = num(np.pack_size, 1);
      if (!(packSize > 0)) throw bad(`Line ${n}: the amount in each must be more than zero`);
      newProduct = {
        name,
        category: str(np.category),
        unit: str(np.unit) || 'each',
        pack_name: str(np.pack_name) || (packSize === 1 ? '' : 'pack'),
        pack_size: packSize,
        pack_price_cents: cents(np.pack_price_cents, `Line ${n}'s retail price`),
      };
    }
    return { kind: 'stock', product_id: productId, new_product: newProduct, packs, line_cents: lineCents, read_as: readAs };
  });
  if (!lines.length) throw bad('Add at least one line from the receipt');

  const subtotal = lines.reduce((t, l) => t + l.line_cents, 0);
  const computed = subtotal - order.discount_cents + order.tax_cents + order.shipping_cents;
  if (computed < 0) throw bad('The discount is more than the order is worth');
  const stated = b.total_cents === '' || b.total_cents === undefined || b.total_cents === null
    ? computed : cents(b.total_cents, 'Receipt total');
  if (stated !== computed) {
    throw bad(`The lines, tax and shipping come to $${(computed / 100).toFixed(2)}, but the receipt total is `
      + `$${(stated / 100).toFixed(2)}. Check the lines, or correct the total.`);
  }
  order.total_cents = computed;
  return { order, lines, photoIds: (Array.isArray(b.photo_ids) ? b.photo_ids : []).map(int) };
}

/** Takes an order's deliveries and expenses back out, re-averaging each product's cost. */
function undoOrderEffects(orderId) {
  const deliveries = db.prepare(`SELECT * FROM inventory_tx WHERE purchase_order_id = ?`).all(orderId);
  db.prepare(`DELETE FROM inventory_tx WHERE purchase_order_id = ?`).run(orderId);
  for (const t of deliveries) reaverage(t.product_id, -t.qty, t.unit_cost_cents);
  db.prepare(`DELETE FROM expenses WHERE purchase_order_id = ?`).run(orderId);
  db.prepare(`DELETE FROM purchase_order_lines WHERE order_id = ?`).run(orderId);
}

/** Writes an order's lines, deliveries and expenses. The order row must exist. */
function writeOrderEffects(orderId, { order, lines, photoIds }) {
  const landed = allocate(lines.map((l) => l.line_cents), order.tax_cents + order.shipping_cents - order.discount_cents);
  const label = `Order${order.reference ? ` ${order.reference}` : ''}${order.supplier ? ` from ${order.supplier}` : ''}`;
  lines.forEach((l, i) => {
    let productId = l.product_id;
    if (l.kind === 'stock' && !productId) {
      const np = l.new_product;
      productId = db.prepare(
        `INSERT INTO products (name, category, unit, pack_name, pack_size, pack_price_cents, supplier)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(np.name, np.category, np.unit, np.pack_name, np.pack_size, np.pack_price_cents, order.supplier).lastInsertRowid;
    }
    db.prepare(
      `INSERT INTO purchase_order_lines (order_id, line_no, kind, product_id, packs, description, category, line_cents, read_as)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(orderId, i + 1, l.kind, l.kind === 'stock' ? productId : null, l.kind === 'stock' ? l.packs : 0,
      l.description || '', l.category || '', l.line_cents, l.read_as || '');

    if (l.kind === 'expense') {
      db.prepare(
        `INSERT INTO expenses (expense_date, category, vendor, amount_cents, note, purchase_order_id)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(order.order_date, l.category, order.supplier, landed[i], `${l.description} (${label})`, orderId);
      return;
    }
    const product = db.prepare(`SELECT * FROM products WHERE id = ?`).get(productId);
    if (!product) throw bad(`Line ${i + 1}: that product no longer exists`);
    const units = l.packs * (product.pack_size || 1);
    const unitCost = landed[i] / units;
    db.prepare(
      `INSERT INTO inventory_tx (tx_date, product_id, tx_type, qty, unit_cost_cents, note, purchase_order_id)
       VALUES (?, ?, 'purchase', ?, ?, ?, ?)`
    ).run(order.order_date, productId, units, unitCost, label, orderId);
    reaverage(productId, units, unitCost);
  });

  // Photos listed are this order's; any it had before and no longer lists go.
  const keep = new Set(photoIds);
  for (const p of db.prepare(`SELECT * FROM receipt_photos WHERE order_id = ?`).all(orderId)) {
    if (!keep.has(p.id)) removePhoto(p);
  }
  for (const id of keep) {
    db.prepare(`UPDATE receipt_photos SET order_id = ? WHERE id = ? AND (order_id IS NULL OR order_id = ?)`)
      .run(orderId, id, orderId);
  }
}

const ORDER_LIST = `
  SELECT o.*,
         (SELECT COUNT(*) FROM purchase_order_lines l WHERE l.order_id = o.id) AS line_count,
         (SELECT COUNT(*) FROM receipt_photos r WHERE r.order_id = o.id)     AS photo_count
  FROM purchase_orders o`;

/** An order with its lines (each with its landed cost) and photos, as the form needs it. */
function orderDetail(id) {
  const order = db.prepare(`SELECT * FROM (${ORDER_LIST}) WHERE id = ?`).get(id);
  if (!order) throw new HttpError(404, 'Order not found');
  order.lines = db.prepare(
    `SELECT l.*, p.name AS product_name, p.unit, p.pack_name, p.pack_size
     FROM purchase_order_lines l LEFT JOIN products p ON p.id = l.product_id
     WHERE l.order_id = ? ORDER BY l.line_no`
  ).all(id);
  const landed = allocate(order.lines.map((l) => l.line_cents), order.tax_cents + order.shipping_cents - order.discount_cents);
  order.lines.forEach((l, i) => { l.landed_cents = landed[i]; });
  order.photos = db.prepare(`SELECT id, mime, bytes FROM receipt_photos WHERE order_id = ? ORDER BY id`).all(id);
  return order;
}

api.get('/orders', h((req) => {
  const { from, to } = range(req.query);
  return db.prepare(`SELECT * FROM (${ORDER_LIST}) WHERE order_date BETWEEN ? AND ? ORDER BY order_date DESC, id DESC`)
    .all(from, to);
}));

api.get('/orders/:id', h((req) => orderDetail(int(req.params.id))));

/** The same supplier's order number entered twice would count its stock and expenses twice. */
function refuseDuplicateOrder(o, exceptId = 0) {
  if (!o.reference) return;
  const twin = db.prepare(
    `SELECT order_date, total_cents FROM purchase_orders
     WHERE lower(trim(reference)) = lower(?) AND lower(trim(supplier)) = lower(?) AND id != ?`
  ).get(o.reference.trim(), o.supplier.trim(), exceptId);
  if (twin) {
    throw bad(`Order ${o.reference}${o.supplier ? ` from ${o.supplier}` : ''} is already entered (dated ${twin.order_date}, `
      + `$${(twin.total_cents / 100).toFixed(2)}). Open it under Supplier orders to change it, rather than entering it again.`);
  }
}

api.post('/orders', h((req, res) => {
  const parsed = parseOrder(req.body || {});
  refuseDuplicateOrder(parsed.order);
  const id = db.transaction(() => {
    const o = parsed.order;
    const orderId = db.prepare(
      `INSERT INTO purchase_orders (order_date, supplier, reference, discount_cents, tax_cents, shipping_cents, total_cents, payment_method, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(o.order_date, o.supplier, o.reference, o.discount_cents, o.tax_cents, o.shipping_cents, o.total_cents,
      o.payment_method, o.note).lastInsertRowid;
    writeOrderEffects(orderId, parsed);
    return orderId;
  })();
  res.status(201).json(orderDetail(id));
}));

api.put('/orders/:id', h((req) => {
  const id = int(req.params.id);
  const parsed = parseOrder(req.body || {});
  refuseDuplicateOrder(parsed.order, id);
  db.transaction(() => {
    const o = parsed.order;
    const info = db.prepare(
      `UPDATE purchase_orders SET order_date = ?, supplier = ?, reference = ?, discount_cents = ?, tax_cents = ?,
         shipping_cents = ?, total_cents = ?, payment_method = ?, note = ? WHERE id = ?`
    ).run(o.order_date, o.supplier, o.reference, o.discount_cents, o.tax_cents, o.shipping_cents, o.total_cents,
      o.payment_method, o.note, id);
    if (info.changes === 0) throw new HttpError(404, 'Order not found');
    undoOrderEffects(id);
    writeOrderEffects(id, parsed);
  })();
  return orderDetail(id);
}));

api.delete('/orders/:id', h((req) => {
  const id = int(req.params.id);
  db.transaction(() => {
    if (!db.prepare(`SELECT 1 FROM purchase_orders WHERE id = ?`).get(id)) throw new HttpError(404, 'Order not found');
    undoOrderEffects(id);
    for (const p of db.prepare(`SELECT * FROM receipt_photos WHERE order_id = ?`).all(id)) removePhoto(p);
    db.prepare(`DELETE FROM purchase_orders WHERE id = ?`).run(id);
  })();
  return { deleted: true };
}));

/* ----------------------------------------------------------- receipt photos */

const receiptsDir = join(dataDir, 'receipts');
mkdirSync(receiptsDir, { recursive: true });
const PHOTO_TYPES = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'image/heic': 'heic', 'image/heif': 'heif', 'application/pdf': 'pdf',
};

function removePhoto(photo) {
  db.prepare(`DELETE FROM receipt_photos WHERE id = ?`).run(photo.id);
  rmSync(join(receiptsDir, photo.filename), { force: true });
}

// A photo uploaded for an order that was never saved is cleared after a day.
for (const p of db.prepare(
  `SELECT * FROM receipt_photos WHERE order_id IS NULL AND uploaded_at < datetime('now', '-1 day')`
).all()) removePhoto(p);

/** Upload one photo or PDF as the raw request body. It joins an order when the order is saved. */
api.post('/receipt-photos', express.raw({ type: Object.keys(PHOTO_TYPES), limit: '20mb' }), h((req, res) => {
  const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const ext = PHOTO_TYPES[mime];
  if (!ext) throw bad('Upload a photo (JPEG, PNG, WebP, HEIC) or a PDF');
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw bad('The file is empty');
  const filename = `${Date.now().toString(36)}-${randomBytes(6).toString('hex')}.${ext}`;
  writeFileSync(join(receiptsDir, filename), req.body);
  const id = db.prepare(`INSERT INTO receipt_photos (filename, mime, bytes) VALUES (?, ?, ?)`)
    .run(filename, mime, req.body.length).lastInsertRowid;
  res.status(201).json({ id, mime, bytes: req.body.length });
}));

api.get('/receipt-photos/:id', (req, res, next) => {
  const photo = db.prepare(`SELECT * FROM receipt_photos WHERE id = ?`).get(int(req.params.id));
  if (!photo) return next(new HttpError(404, 'Photo not found'));
  res.type(photo.mime).set('Cache-Control', 'private, no-cache')
    .sendFile(join(receiptsDir, photo.filename), (err) => err && next(new HttpError(404, 'Photo file is missing')));
});

/** Whether receipts can be read automatically, so the form knows whether to offer it. */
api.get('/receipt-reader', h(() => ({ available: readerAvailable() })));

/** Reads a stored photo or PDF and returns what is on it, for the order form to fill in. Saves nothing. */
/**
 * What the owner chose for each item on past receipts, newest choice first: an
 * expense and its category, or the product it was received as. Keyed by what the
 * receipt said (or an expense's description), so the reader can repeat it.
 */
function pastChoices(products) {
  const active = new Map(products.map((p) => [p.id, p]));
  const rows = db.prepare(
    `SELECT l.kind, l.product_id, l.category,
            CASE WHEN l.read_as != '' THEN l.read_as WHEN l.kind = 'expense' THEN l.description ELSE '' END AS text
     FROM purchase_order_lines l JOIN purchase_orders o ON o.id = l.order_id
     ORDER BY o.order_date DESC, o.id DESC, l.line_no`
  ).all();
  const seen = new Set();
  const choices = [];
  for (const r of rows) {
    const key = r.text.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (r.kind === 'stock' && !active.has(r.product_id)) continue;
    choices.push({ text: r.text.trim(), kind: r.kind, product_id: r.kind === 'stock' ? r.product_id : null, category: r.kind === 'expense' ? r.category : '' });
    if (choices.length >= 150) break;
  }
  return choices;
}

api.post('/receipt-photos/:id/read', async (req, res, next) => {
  try {
    const photo = db.prepare(`SELECT * FROM receipt_photos WHERE id = ?`).get(int(req.params.id));
    if (!photo) throw new HttpError(404, 'Photo not found');
    const products = db.prepare(`SELECT id, name, category, unit, pack_name, pack_size FROM products WHERE active = 1 ORDER BY name`).all();
    res.json(await readReceipt(readFileSync(join(receiptsDir, photo.filename)), photo.mime, products, pastChoices(products)));
  } catch (err) {
    next(err);
  }
});

/** Only a photo not yet part of a saved order; an order's photos change by saving the order. */
api.delete('/receipt-photos/:id', h((req) => {
  const photo = db.prepare(`SELECT * FROM receipt_photos WHERE id = ?`).get(int(req.params.id));
  if (!photo) throw new HttpError(404, 'Photo not found');
  if (photo.order_id) throw bad('Remove it from the order and save the order instead');
  removePhoto(photo);
  return { deleted: true };
}));


/* ------------------------------------------------------------------ reports */

const scalar = (sql, ...params) => db.prepare(sql).get(...params)?.v ?? 0;

/**
 * One period's books on two bases, because they answer different questions:
 *   earned  — revenue recognised when the service is performed (true profitability)
 *   cash    — money that actually moved (what hit the bank)
 * A gift certificate is cash on the day it sells and revenue on the day it is used.
 */
function summary(from, to) {
  const serviceRevenue = scalar(
    `SELECT COALESCE(SUM(price_cents), 0) v FROM service_logs WHERE service_date BETWEEN ? AND ?`, from, to);
  const gratuities = scalar(
    `SELECT COALESCE(SUM(gratuity_cents), 0) v FROM service_logs WHERE service_date BETWEEN ? AND ?`, from, to);
  const visits = scalar(
    `SELECT COUNT(*) v FROM service_logs WHERE service_date BETWEEN ? AND ?`, from, to);
  const uniqueClients = scalar(
    `SELECT COUNT(DISTINCT client_id) v FROM service_logs WHERE service_date BETWEEN ? AND ?`, from, to);

  const retailRevenue = scalar(
    `SELECT COALESCE(ROUND(SUM(-qty * unit_price_cents)), 0) v FROM inventory_tx
     WHERE tx_type = 'sale' AND tx_date BETWEEN ? AND ?`, from, to);
  const retailCogs = scalar(
    `SELECT COALESCE(ROUND(SUM(-qty * unit_cost_cents)), 0) v FROM inventory_tx
     WHERE tx_type = 'sale' AND tx_date BETWEEN ? AND ?`, from, to);
  const backBarCost = scalar(
    `SELECT COALESCE(ROUND(SUM(-qty * unit_cost_cents)), 0) v FROM inventory_tx
     WHERE tx_type = 'use' AND tx_date BETWEEN ? AND ?`, from, to);
  const wasteCost = scalar(
    `SELECT COALESCE(ROUND(SUM(-qty * unit_cost_cents)), 0) v FROM inventory_tx
     WHERE tx_type = 'waste' AND tx_date BETWEEN ? AND ?`, from, to);
  const inventoryPurchases = scalar(
    `SELECT COALESCE(ROUND(SUM(qty * unit_cost_cents)), 0) v FROM inventory_tx
     WHERE tx_type = 'purchase' AND tx_date BETWEEN ? AND ?`, from, to);

  const operatingExpenses = scalar(
    `SELECT COALESCE(SUM(amount_cents), 0) v FROM expenses WHERE expense_date BETWEEN ? AND ?`, from, to);

  // A sale is cash on the day it happened, even if the card is voided later:
  // voiding must not rewrite a past month. Money paid back on voiding is cash out
  // on the void date instead.
  const giftSoldCash = scalar(
    `SELECT COALESCE(SUM(amount_paid_cents), 0) v FROM gift_certificates
     WHERE issue_date BETWEEN ? AND ?`, from, to);
  const giftFaceIssued = scalar(
    `SELECT COALESCE(SUM(face_value_cents), 0) v FROM gift_certificates
     WHERE issue_date BETWEEN ? AND ?`, from, to);
  const giftRedeemed = scalar(
    `SELECT COALESCE(SUM(amount_cents), 0) v FROM gift_redemptions WHERE redeem_date BETWEEN ? AND ?`, from, to);
  // Split by what the card paid for. On a visit or a sale, that line already
  // carries the revenue, so the card only reduces the cash collected for it.
  // Applied to neither, the redemption itself is the revenue.
  const giftOnVisits = scalar(
    `SELECT COALESCE(SUM(amount_cents), 0) v FROM gift_redemptions
     WHERE service_log_id IS NOT NULL AND redeem_date BETWEEN ? AND ?`, from, to);
  const giftOnSales = scalar(
    `SELECT COALESCE(SUM(amount_cents), 0) v FROM gift_redemptions
     WHERE service_log_id IS NULL AND inventory_tx_id IS NOT NULL AND redeem_date BETWEEN ? AND ?`, from, to);
  const giftOnOther = giftRedeemed - giftOnVisits - giftOnSales;
  const giftRefunded = scalar(
    `SELECT COALESCE(SUM(void_refund_cents), 0) v FROM gift_certificates
     WHERE voided_at BETWEEN ? AND ?`, from, to);
  // Whatever was left on a voided card and not paid back. Cards voided before the
  // refund question existed recorded no refund, so all their balance counts here.
  const giftLapsed = scalar(
    `SELECT COALESCE(SUM(balance_cents - void_refund_cents), 0) v FROM gift_certificate_balances
     WHERE voided_at BETWEEN ? AND ?`, from, to);
  // Lapsed value is income on the void date, but only up to money actually kept:
  // what was paid for the card, less what was already redeemed or refunded. A free
  // or promotional card cannot earn more on lapsing than was ever collected for it.
  const giftLapsedIncome = scalar(
    `SELECT COALESCE(SUM(MAX(0, MIN(balance_cents - void_refund_cents,
                                    amount_paid_cents - redeemed_cents - void_refund_cents))), 0) v
     FROM gift_certificate_balances
     WHERE voided_at BETWEEN ? AND ?`, from, to);
  // Liability as of the end of the period, not just within it. A card voided by
  // then owes nothing, so neither its face value nor its redemptions count.
  const giftOutstanding = scalar(
    `SELECT COALESCE(SUM(g.face_value_cents - COALESCE(
              (SELECT SUM(r.amount_cents) FROM gift_redemptions r
               WHERE r.gift_certificate_id = g.id AND r.redeem_date <= ?), 0)), 0) v
     FROM gift_certificates g
     WHERE g.issue_date <= ? AND (g.voided_at IS NULL OR g.voided_at > ?)`, to, to, to);

  // Pre-paid client credit behaves exactly like a gift card: cash when loaded,
  // revenue when spent, a liability in between.
  const accountLoaded = scalar(
    `SELECT COALESCE(SUM(amount_cents), 0) v FROM account_tx
     WHERE tx_type = 'deposit' AND tx_date BETWEEN ? AND ?`, from, to);
  const accountRedeemed = -scalar(
    `SELECT COALESCE(SUM(amount_cents), 0) v FROM account_tx
     WHERE tx_type = 'redeem' AND tx_date BETWEEN ? AND ?`, from, to);
  const accountRefunded = -scalar(
    `SELECT COALESCE(SUM(amount_cents), 0) v FROM account_tx
     WHERE tx_type = 'refund' AND tx_date BETWEEN ? AND ?`, from, to);
  const accountOutstanding = scalar(
    `SELECT COALESCE(SUM(amount_cents), 0) v FROM account_tx WHERE tx_date <= ?`, to);

  const packageRevenue = scalar(
    `SELECT COALESCE(SUM(price_cents), 0) v FROM service_logs
     WHERE rate = 'package' AND service_date BETWEEN ? AND ?`, from, to);
  const packageVisits = scalar(
    `SELECT COUNT(*) v FROM service_logs
     WHERE rate = 'package' AND service_date BETWEEN ? AND ?`, from, to);

  const cogs = retailCogs + backBarCost + wasteCost;
  const revenueEarned = serviceRevenue + retailRevenue + gratuities + giftOnOther + giftLapsedIncome;
  const netIncome = revenueEarned - cogs - operatingExpenses;

  // Cash in: what clients actually paid today. Value funded by a gift card or by
  // pre-paid credit was collected earlier, so it is netted out of the visit or
  // sale it paid for and counted on its own line when it was sold or loaded.
  const cashFromServices = serviceRevenue + gratuities - giftOnVisits - accountRedeemed;
  const cashFromRetail = retailRevenue - giftOnSales;
  const cashIn = cashFromServices + cashFromRetail + giftSoldCash + accountLoaded;
  const cashOut = inventoryPurchases + operatingExpenses + accountRefunded + giftRefunded;

  const inventoryValue = scalar(
    `SELECT COALESCE(ROUND(SUM(s.qty_on_hand * s.pack_cost_cents / s.pack_size)), 0) v FROM product_stock s`);

  return {
    from,
    to,
    visits,
    unique_clients: uniqueClients,
    avg_ticket_cents: visits ? Math.round((serviceRevenue + gratuities) / visits) : 0,
    earned: {
      service_revenue_cents: serviceRevenue,
      retail_revenue_cents: retailRevenue,
      gratuities_cents: gratuities,
      gift_redeemed_other_cents: giftOnOther,
      gift_lapsed_cents: giftLapsedIncome,
      total_revenue_cents: revenueEarned,
      retail_cogs_cents: retailCogs,
      back_bar_cost_cents: backBarCost,
      waste_cost_cents: wasteCost,
      cogs_cents: cogs,
      gross_profit_cents: revenueEarned - cogs,
      operating_expenses_cents: operatingExpenses,
      net_income_cents: netIncome,
      margin_pct: revenueEarned ? Math.round((netIncome / revenueEarned) * 1000) / 10 : 0,
    },
    cash: {
      from_services_cents: cashFromServices,
      from_retail_cents: cashFromRetail,
      from_gift_sales_cents: giftSoldCash,
      from_account_loads_cents: accountLoaded,
      cash_in_cents: cashIn,
      inventory_purchases_cents: inventoryPurchases,
      operating_expenses_cents: operatingExpenses,
      account_refunds_cents: accountRefunded,
      gift_refunds_cents: giftRefunded,
      cash_out_cents: cashOut,
      net_cash_cents: cashIn - cashOut,
    },
    client_accounts: {
      loaded_cents: accountLoaded,
      redeemed_cents: accountRedeemed,
      refunded_cents: accountRefunded,
      outstanding_liability_cents: accountOutstanding,
      package_revenue_cents: packageRevenue,
      package_visits: packageVisits,
    },
    gift_certificates: {
      face_issued_cents: giftFaceIssued,
      cash_collected_cents: giftSoldCash,
      redeemed_cents: giftRedeemed,
      refunded_cents: giftRefunded,
      lapsed_cents: giftLapsed,
      outstanding_liability_cents: giftOutstanding,
    },
    inventory_value_cents: inventoryValue,
  };
}

api.get('/reports/summary', h((req) => {
  const { from, to } = range(req.query);
  return summary(from, to);
}));

api.get('/reports/by-service-type', h((req) => {
  const { from, to } = range(req.query);
  return db
    .prepare(
      `SELECT COALESCE(st.name, '(none)') AS name,
              COUNT(*)                     AS visits,
              SUM(s.price_cents)           AS revenue_cents,
              SUM(s.gratuity_cents)        AS gratuity_cents,
              CAST(ROUND(AVG(s.price_cents)) AS INTEGER) AS avg_price_cents
       FROM service_logs s
       LEFT JOIN service_types st ON st.id = s.service_type_id
       WHERE s.service_date BETWEEN ? AND ?
       GROUP BY name ORDER BY revenue_cents DESC`
    )
    .all(from, to);
}));

/** Standard versus package pricing, with each service's current standard rate
 *  alongside so the cost of the package discount is visible. */
api.get('/reports/by-rate', h((req) => {
  const { from, to } = range(req.query);
  return db
    .prepare(
      `SELECT COALESCE(st.name, '(none)')                  AS name,
              s.rate                                       AS rate,
              COUNT(*)                                     AS visits,
              SUM(s.price_cents)                           AS revenue_cents,
              CAST(ROUND(AVG(s.price_cents)) AS INTEGER)   AS avg_price_cents,
              COALESCE(st.default_price_cents, 0)          AS standard_price_cents,
              COALESCE(st.package_price_cents, 0)          AS package_price_cents
       FROM service_logs s
       LEFT JOIN service_types st ON st.id = s.service_type_id
       WHERE s.service_date BETWEEN ? AND ?
       GROUP BY name, s.rate
       ORDER BY name, s.rate`
    )
    .all(from, to);
}));

/**
 * Money received and paid back, by how it moved, so each method can be checked
 * against its own statement: card processor, cash drawer, Venmo and so on.
 *
 * A visit or sale counts only the part the client paid that day under its
 * method. Value drawn from a gift card or pre-paid credit was paid for earlier,
 * when the card was sold or the funds loaded, so it is reported separately
 * rather than as money received. Summed, `net_cents` equals cash in less
 * refunds on the cash-basis statement.
 */
api.get('/reports/by-payment-method', h((req) => {
  const { from, to } = range(req.query);
  const COLUMNS = ['services_cents', 'retail_cents', 'gift_sales_cents', 'account_loads_cents', 'refunds_cents'];
  const methods = new Map();
  const add = (column, rows) => {
    for (const { m, v } of rows) {
      if (!v) continue;
      const key = m || 'not_recorded';
      if (!methods.has(key)) methods.set(key, Object.fromEntries(COLUMNS.map((c) => [c, 0])));
      methods.get(key)[column] += Math.round(v);
    }
  };

  add('services_cents', db.prepare(
    `SELECT s.payment_method m,
            SUM(s.price_cents + s.gratuity_cents
                - COALESCE((SELECT SUM(r.amount_cents) FROM gift_redemptions r WHERE r.service_log_id = s.id), 0)
                + COALESCE((SELECT SUM(a.amount_cents) FROM account_tx a
                            WHERE a.service_log_id = s.id AND a.tx_type = 'redeem'), 0)) v
     FROM service_logs s WHERE s.service_date BETWEEN ? AND ?
     GROUP BY m`).all(from, to));
  add('retail_cents', db.prepare(
    `SELECT t.payment_method m,
            ROUND(SUM(-t.qty * t.unit_price_cents
                - COALESCE((SELECT SUM(r.amount_cents) FROM gift_redemptions r WHERE r.inventory_tx_id = t.id), 0))) v
     FROM inventory_tx t WHERE t.tx_type = 'sale' AND t.tx_date BETWEEN ? AND ?
     GROUP BY m`).all(from, to));
  add('gift_sales_cents', db.prepare(
    `SELECT payment_method m, SUM(amount_paid_cents) v FROM gift_certificates
     WHERE issue_date BETWEEN ? AND ? GROUP BY m`).all(from, to));
  add('account_loads_cents', db.prepare(
    `SELECT payment_method m, SUM(amount_cents) v FROM account_tx
     WHERE tx_type = 'deposit' AND tx_date BETWEEN ? AND ? GROUP BY m`).all(from, to));
  // Refunds are stored as negative account movements; gift card refunds as positive amounts.
  add('refunds_cents', db.prepare(
    `SELECT payment_method m, SUM(-amount_cents) v FROM account_tx
     WHERE tx_type = 'refund' AND tx_date BETWEEN ? AND ? GROUP BY m`).all(from, to));
  add('refunds_cents', db.prepare(
    `SELECT void_refund_method m, SUM(void_refund_cents) v FROM gift_certificates
     WHERE void_refund_cents > 0 AND voided_at BETWEEN ? AND ? GROUP BY m`).all(from, to));

  const rows = [...methods].map(([payment_method, c]) => ({
    payment_method,
    ...c,
    received_cents: c.services_cents + c.retail_cents + c.gift_sales_cents + c.account_loads_cents,
    net_cents: c.services_cents + c.retail_cents + c.gift_sales_cents + c.account_loads_cents - c.refunds_cents,
  })).sort((a, b) => b.net_cents - a.net_cents);

  return {
    methods: rows,
    // Paid for earlier, so not money received in this period.
    gift_card_used_cents: scalar(
      `SELECT COALESCE(SUM(amount_cents), 0) v FROM gift_redemptions
       WHERE (service_log_id IS NOT NULL OR inventory_tx_id IS NOT NULL) AND redeem_date BETWEEN ? AND ?`, from, to),
    prepaid_used_cents: -scalar(
      `SELECT COALESCE(SUM(amount_cents), 0) v FROM account_tx
       WHERE tx_type = 'redeem' AND tx_date BETWEEN ? AND ?`, from, to),
  };
}));

api.get('/reports/expenses-by-category', h((req) => {
  const { from, to } = range(req.query);
  return db
    .prepare(
      `SELECT category, COUNT(*) AS count, SUM(amount_cents) AS total_cents
       FROM expenses WHERE expense_date BETWEEN ? AND ?
       GROUP BY category ORDER BY total_cents DESC`
    )
    .all(from, to);
}));

api.get('/reports/top-clients', h((req) => {
  const { from, to } = range(req.query);
  return db
    .prepare(
      `SELECT c.id, TRIM(c.first_name || ' ' || c.last_name) AS client_name,
              COUNT(*) AS visits,
              SUM(s.price_cents + s.gratuity_cents) AS total_cents,
              MAX(s.service_date) AS last_visit
       FROM service_logs s JOIN clients c ON c.id = s.client_id
       WHERE s.service_date BETWEEN ? AND ?
       GROUP BY c.id ORDER BY total_cents DESC LIMIT ?`
    )
    .all(from, to, int(req.query.limit, 10));
}));

/** Month-by-month trend, so the dashboard can chart the year. */
api.get('/reports/monthly', h((req) => {
  const { from, to } = range(req.query);
  const months = db
    .prepare(
      `SELECT DISTINCT m FROM (
         SELECT substr(service_date, 1, 7) m FROM service_logs WHERE service_date BETWEEN ? AND ?
         UNION SELECT substr(tx_date, 1, 7) FROM inventory_tx WHERE tx_date BETWEEN ? AND ?
         UNION SELECT substr(expense_date, 1, 7) FROM expenses WHERE expense_date BETWEEN ? AND ?
         UNION SELECT substr(issue_date, 1, 7) FROM gift_certificates WHERE issue_date BETWEEN ? AND ?
         UNION SELECT substr(voided_at, 1, 7) FROM gift_certificates WHERE voided_at BETWEEN ? AND ?
       ) ORDER BY m`
    )
    .all(from, to, from, to, from, to, from, to, from, to)
    .map((r) => r.m);

  return months.map((m) => {
    const s = summary(`${m}-01`, `${m}-31`);
    return {
      month: m,
      visits: s.visits,
      revenue_cents: s.earned.total_revenue_cents,
      expenses_cents: s.earned.cogs_cents + s.earned.operating_expenses_cents,
      net_income_cents: s.earned.net_income_cents,
      net_cash_cents: s.cash.net_cash_cents,
    };
  });
}));

/** Landing page: today, this month, this year, plus things needing attention. */
api.get('/reports/dashboard', h(() => {
  const today = localDate();
  const month = today.slice(0, 7);
  const year = today.slice(0, 4);
  return {
    today,
    today_summary: summary(today, today),
    month_summary: summary(`${month}-01`, `${month}-31`),
    year_summary: summary(`${year}-01-01`, `${year}-12-31`),
    low_stock: db
      .prepare(
        // Negative stock always surfaces, even with no reorder level set: it means
        // product was used that was never recorded as received.
        // The reorder level is in packs; stock is in the usage unit.
        `SELECT id, name, unit, pack_name, pack_size, qty_on_hand, reorder_level, supplier
         FROM product_stock
         WHERE active = 1
           AND (qty_on_hand < 0 OR (reorder_level > 0 AND qty_on_hand <= reorder_level * pack_size))
         ORDER BY (qty_on_hand / pack_size - reorder_level), name`
      )
      .all(),
    outstanding_gifts: db
      .prepare(
        `SELECT * FROM gift_certificate_balances
         WHERE voided_at IS NULL AND balance_cents > 0
         ORDER BY COALESCE(expires_on, '9999-12-31'), issue_date`
      )
      .all(),
    expiring_gifts: db
      .prepare(
        `SELECT * FROM gift_certificate_balances
         WHERE voided_at IS NULL AND balance_cents > 0
           AND expires_on IS NOT NULL AND expires_on <= ?
         ORDER BY expires_on`
      )
      .all(localDate(60)),
    recent_services: db
      .prepare(`SELECT * FROM (${SERVICE_LIST}) ORDER BY service_date DESC, id DESC LIMIT 8`)
      .all(),
    client_accounts: db
      .prepare(
        `SELECT * FROM (${CLIENT_LIST})
         WHERE account_balance_cents <> 0
         ORDER BY account_balance_cents DESC`
      )
      .all(),
    lapsed_clients: db
      .prepare(
        `SELECT * FROM (${CLIENT_LIST})
         WHERE active = 1 AND visit_count > 0 AND last_visit < ?
         ORDER BY last_visit`
      )
      .all(localDate(-90)),
  };
}));

/* -------------------------------------------------------------------- export */

const CSV_SOURCES = {
  clients: () => db.prepare(`SELECT * FROM (${CLIENT_LIST}) ORDER BY last_name, first_name`).all(),
  services: () => db.prepare(`SELECT * FROM (${SERVICE_LIST}) ORDER BY service_date`).all(),
  products: () => db.prepare(`SELECT * FROM product_stock ORDER BY name`).all(),
  'inventory-tx': () => db.prepare(`SELECT * FROM (${INVENTORY_LIST}) ORDER BY tx_date`).all(),
  'gift-certificates': () => db.prepare(`SELECT * FROM gift_certificate_balances ORDER BY issue_date`).all(),
  'account-tx': () => db.prepare(`SELECT * FROM (${ACCOUNT_LIST}) ORDER BY tx_date`).all(),
  expenses: () => db.prepare(`SELECT * FROM expenses ORDER BY expense_date`).all(),
};

const csvCell = (v) => {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

api.get('/export/:what.csv', h((req, res) => {
  const source = CSV_SOURCES[req.params.what];
  if (!source) throw new HttpError(404, `Nothing to export called "${req.params.what}"`);
  const rows = source();
  const cols = rows.length ? Object.keys(rows[0]) : [];
  const body = [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\n');
  res.type('text/csv').attachment(`${req.params.what}.csv`).send(body);
}));

/* ------------------------------------------------------------- error handler */

const DUPLICATES = {
  'service_types.name': 'A service with that name already exists. Choose another name, or edit the existing one.',
  'gift_certificates.code': 'A gift card with that code already exists. Choose another code, or leave it blank to generate one.',
};

api.use((err, _req, res, _next) => {
  if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
    const column = String(err.message).split(': ')[1];
    return res.status(409).json({ error: DUPLICATES[column] || 'That is already in use. Choose another value.' });
  }
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.message || 'Server error' });
});
