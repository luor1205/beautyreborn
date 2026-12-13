import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const dataDir = process.env.BR_DATA_DIR || join(here, '..', 'data');
export const dbPath = join(dataDir, 'beautyreborn.db');

/* A permission problem on the data directory is the single most common way a
   container deployment fails, and SQLite's own message ("unable to open database
   file") gives no hint why. Say what is actually wrong. */
function explainDataDirFailure(err) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const who = uid === null ? '' : ` The app is running as uid ${uid}:${process.getgid()}.`;
  return new Error(
    `Cannot use the data directory ${dataDir} (${err.code || err.message}).${who}\n` +
    'If this is a container, the mounted directory on the host must be writable by that user, e.g.\n' +
    `  chown -R ${uid ?? 1000}:${uid === null ? 1000 : process.getgid()} /path/to/your/data\n` +
    'Set BR_DATA_DIR to point somewhere else if you would rather move it.'
  );
}

try {
  mkdirSync(dataDir, { recursive: true });
} catch (err) {
  throw explainDataDirFailure(err);
}

export const db = (() => {
  try {
    return new Database(dbPath);
  } catch (err) {
    throw explainDataDirFailure(err);
  }
})();

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// All money is stored as integer cents. All dates are ISO 'YYYY-MM-DD' strings.
db.exec(`
CREATE TABLE IF NOT EXISTS clients (
  id          INTEGER PRIMARY KEY,
  first_name  TEXT NOT NULL,
  last_name   TEXT NOT NULL DEFAULT '',
  phone       TEXT NOT NULL DEFAULT '',
  email       TEXT NOT NULL DEFAULT '',
  birthday    TEXT,
  address     TEXT NOT NULL DEFAULT '',
  skin_type   TEXT NOT NULL DEFAULT '',
  allergies   TEXT NOT NULL DEFAULT '',
  notes       TEXT NOT NULL DEFAULT '',
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS service_types (
  id                 INTEGER PRIMARY KEY,
  name               TEXT NOT NULL UNIQUE,
  default_price_cents INTEGER NOT NULL DEFAULT 0,
  -- Charged instead of the standard price when the client pays from pre-paid
  -- account credit. Zero means "no package rate — always charge standard".
  package_price_cents INTEGER NOT NULL DEFAULT 0,
  default_minutes    INTEGER NOT NULL DEFAULT 60,
  notes              TEXT NOT NULL DEFAULT '',
  active             INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS service_logs (
  id              INTEGER PRIMARY KEY,
  service_date    TEXT NOT NULL,
  client_id       INTEGER NOT NULL REFERENCES clients(id),
  service_type_id INTEGER REFERENCES service_types(id),
  price_cents     INTEGER NOT NULL DEFAULT 0,
  gratuity_cents  INTEGER NOT NULL DEFAULT 0,
  payment_method  TEXT NOT NULL DEFAULT 'card',
  -- 'standard' or 'package'. Recorded on the visit so reporting can split the
  -- two honestly, instead of comparing against a price that may change later.
  rate            TEXT NOT NULL DEFAULT 'standard',
  notes           TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_service_logs_date ON service_logs(service_date);
CREATE INDEX IF NOT EXISTS idx_service_logs_client ON service_logs(client_id);

CREATE TABLE IF NOT EXISTS products (
  id                 INTEGER PRIMARY KEY,
  name               TEXT NOT NULL,
  sku                TEXT NOT NULL DEFAULT '',
  category           TEXT NOT NULL DEFAULT '',
  -- Bought in packs (a bottle of 500 ml, a box of 10 masks) and used in "unit"
  -- (ml, piece). Stock and every movement are counted in "unit". Cost, retail
  -- price and the reorder level are per pack; the cost is the running average
  -- of what was paid. A product with pack_size 1 is simply counted in packs.
  unit               TEXT NOT NULL DEFAULT 'each',
  pack_name          TEXT NOT NULL DEFAULT '',
  pack_size          REAL NOT NULL DEFAULT 1,
  reorder_level      REAL NOT NULL DEFAULT 0,
  pack_cost_cents    INTEGER NOT NULL DEFAULT 0,
  pack_price_cents   INTEGER NOT NULL DEFAULT 0,
  supplier           TEXT NOT NULL DEFAULT '',
  notes              TEXT NOT NULL DEFAULT '',
  active             INTEGER NOT NULL DEFAULT 1,
  created_at         TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Every stock movement. qty is a signed delta in the product's "unit": positive
-- adds stock, negative removes it. unit_cost_cents and unit_price_cents are per
-- "unit" too, so they can hold fractions of a cent (a $68.94 bottle of 500 ml is
-- 13.788 cents per ml); totals are rounded where they are reported.
-- tx_type: purchase | sale | use | adjust | waste
CREATE TABLE IF NOT EXISTS inventory_tx (
  id               INTEGER PRIMARY KEY,
  tx_date          TEXT NOT NULL,
  product_id       INTEGER NOT NULL REFERENCES products(id),
  tx_type          TEXT NOT NULL,
  qty              REAL NOT NULL,
  unit_cost_cents  INTEGER NOT NULL DEFAULT 0,
  unit_price_cents INTEGER NOT NULL DEFAULT 0,
  client_id        INTEGER REFERENCES clients(id),
  service_log_id   INTEGER REFERENCES service_logs(id) ON DELETE SET NULL,
  -- How the client paid, on a sale only. Empty on other movements, and on sales
  -- recorded before this was asked.
  payment_method   TEXT NOT NULL DEFAULT '',
  note             TEXT NOT NULL DEFAULT '',
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_inventory_tx_date ON inventory_tx(tx_date);
CREATE INDEX IF NOT EXISTS idx_inventory_tx_product ON inventory_tx(product_id);

CREATE TABLE IF NOT EXISTS gift_certificates (
  id                INTEGER PRIMARY KEY,
  code              TEXT NOT NULL UNIQUE,
  issue_date        TEXT NOT NULL,
  expires_on        TEXT,
  face_value_cents  INTEGER NOT NULL,
  amount_paid_cents INTEGER NOT NULL DEFAULT 0,
  payment_method    TEXT NOT NULL DEFAULT 'card',
  purchaser_name    TEXT NOT NULL DEFAULT '',
  purchaser_client_id INTEGER REFERENCES clients(id),
  recipient_name    TEXT NOT NULL DEFAULT '',
  recipient_client_id INTEGER REFERENCES clients(id),
  notes             TEXT NOT NULL DEFAULT '',
  voided_at         TEXT,
  -- What happened to the balance left on a card when it was voided:
  -- 'refund' (some or all paid back, the rest lapsed) or 'lapse' (nothing paid
  -- back). NULL on cards voided before this was asked, and on cards with no balance.
  void_outcome        TEXT,
  void_refund_cents   INTEGER NOT NULL DEFAULT 0,
  void_refund_method  TEXT NOT NULL DEFAULT '',
  created_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS gift_redemptions (
  id                   INTEGER PRIMARY KEY,
  gift_certificate_id  INTEGER NOT NULL REFERENCES gift_certificates(id) ON DELETE CASCADE,
  service_log_id       INTEGER REFERENCES service_logs(id) ON DELETE SET NULL,
  -- Set when the card paid for a retail sale. Linked to neither a visit nor a
  -- sale, a redemption is revenue in its own right (e.g. a fee taken from the card).
  inventory_tx_id      INTEGER REFERENCES inventory_tx(id),
  redeem_date          TEXT NOT NULL,
  amount_cents         INTEGER NOT NULL,
  note                 TEXT NOT NULL DEFAULT '',
  created_at           TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_redemptions_date ON gift_redemptions(redeem_date);
CREATE INDEX IF NOT EXISTS idx_redemptions_cert ON gift_redemptions(gift_certificate_id);

CREATE TABLE IF NOT EXISTS expenses (
  id           INTEGER PRIMARY KEY,
  expense_date TEXT NOT NULL,
  category     TEXT NOT NULL DEFAULT 'Other',
  vendor       TEXT NOT NULL DEFAULT '',
  amount_cents INTEGER NOT NULL DEFAULT 0,
  note         TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(expense_date);

/* The products a service usually uses, and how much of each (in the product's
   usage unit: ml, pieces...). The visit form fills these in when the service
   is picked; what a visit actually used is still recorded on the visit. */
CREATE TABLE IF NOT EXISTS service_type_products (
  service_type_id INTEGER NOT NULL REFERENCES service_types(id) ON DELETE CASCADE,
  product_id      INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  qty             REAL NOT NULL,
  PRIMARY KEY (service_type_id, product_id)
);

/* A supplier order or receipt, entered as one. Its stock lines become 'purchase'
   movements and its other lines become expenses, each tagged with the order's
   id and carrying its share of tax and shipping (less any discount), so the
   books see exactly the receipt total. Those rows are rewritten whenever the
   order is saved; the lines below are what the order form edits. */
CREATE TABLE IF NOT EXISTS purchase_orders (
  id             INTEGER PRIMARY KEY,
  order_date     TEXT NOT NULL,
  supplier       TEXT NOT NULL DEFAULT '',
  reference      TEXT NOT NULL DEFAULT '',
  discount_cents INTEGER NOT NULL DEFAULT 0,
  tax_cents      INTEGER NOT NULL DEFAULT 0,
  shipping_cents INTEGER NOT NULL DEFAULT 0,
  total_cents    INTEGER NOT NULL DEFAULT 0,
  payment_method TEXT NOT NULL DEFAULT '',
  note           TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_purchase_orders_date ON purchase_orders(order_date);

-- kind: 'stock' (product_id, packs) or 'expense' (description, category).
-- line_cents is the line as printed on the receipt, before tax and shipping.
CREATE TABLE IF NOT EXISTS purchase_order_lines (
  id          INTEGER PRIMARY KEY,
  order_id    INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  line_no     INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  product_id  INTEGER REFERENCES products(id),
  packs       REAL NOT NULL DEFAULT 0,
  description TEXT NOT NULL DEFAULT '',
  category    TEXT NOT NULL DEFAULT '',
  line_cents  INTEGER NOT NULL DEFAULT 0,
  -- The item as the receipt reader read it, so the next receipt with the same
  -- item comes back as the owner chose this time (stock or expense, which product).
  read_as     TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_po_lines_order ON purchase_order_lines(order_id);

-- Photos or PDFs of a receipt, stored as files in the data folder's receipts/.
-- order_id is empty between uploading and saving the order.
CREATE TABLE IF NOT EXISTS receipt_photos (
  id          INTEGER PRIMARY KEY,
  order_id    INTEGER REFERENCES purchase_orders(id) ON DELETE SET NULL,
  filename    TEXT NOT NULL,
  mime        TEXT NOT NULL,
  bytes       INTEGER NOT NULL,
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
);

/* Pre-paid client credit. Every movement is a signed row, so a balance is a SUM
   and can never drift from its history:
     deposit  +  money loaded onto the account (cash in, not revenue yet)
     redeem   -  credit spent on a service (revenue, no cash)
     refund   -  credit paid back out to the client (cash out)
     adjust  +/- a correction, with a note explaining it                        */
CREATE TABLE IF NOT EXISTS account_tx (
  id             INTEGER PRIMARY KEY,
  tx_date        TEXT NOT NULL,
  client_id      INTEGER NOT NULL REFERENCES clients(id),
  tx_type        TEXT NOT NULL,
  amount_cents   INTEGER NOT NULL,
  payment_method TEXT NOT NULL DEFAULT '',
  service_log_id INTEGER REFERENCES service_logs(id) ON DELETE SET NULL,
  note           TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_account_tx_date ON account_tx(tx_date);
CREATE INDEX IF NOT EXISTS idx_account_tx_client ON account_tx(client_id);

-- Owner password hash and anything else that is a single stored value.
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Login sessions. Kept in the database so a container restart does not log you out.
CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  label      TEXT NOT NULL DEFAULT ''
);

-- Current stock on hand, derived from the movement ledger so the two can never disagree.
CREATE VIEW IF NOT EXISTS product_stock AS
SELECT p.*,
       COALESCE((SELECT SUM(qty) FROM inventory_tx t WHERE t.product_id = p.id), 0) AS qty_on_hand
FROM products p;

-- Remaining value on each certificate.
CREATE VIEW IF NOT EXISTS gift_certificate_balances AS
SELECT g.*,
       COALESCE((SELECT SUM(amount_cents) FROM gift_redemptions r
                 WHERE r.gift_certificate_id = g.id), 0) AS redeemed_cents,
       g.face_value_cents - COALESCE((SELECT SUM(amount_cents) FROM gift_redemptions r
                 WHERE r.gift_certificate_id = g.id), 0) AS balance_cents
FROM gift_certificates g;
`);

/* Columns added after the first release. The CREATE TABLE statements above cover
   a fresh database; these bring an existing one up to date on startup. Adding a
   column with a default is non-destructive and safe to re-run. */
function addColumn(table, column, definition) {
  const present = db.prepare(`SELECT 1 FROM pragma_table_info(?) WHERE name = ?`).get(table, column);
  if (present) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  console.log(`Migrated: added ${table}.${column}`);
  return true;
}

/* Cost and retail price became per pack when products gained pack sizes. Every
   product before that is one unit per pack, so the values carry over as they are. */
function renameColumn(table, from, to) {
  const has = (c) => !!db.prepare(`SELECT 1 FROM pragma_table_info(?) WHERE name = ?`).get(table, c);
  if (!has(from) || has(to)) return;
  db.exec(`ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to}`);
  console.log(`Migrated: renamed ${table}.${from} to ${to}`);
}

renameColumn('products', 'unit_cost_cents', 'pack_cost_cents');
renameColumn('products', 'retail_price_cents', 'pack_price_cents');
addColumn('products', 'pack_name', `TEXT NOT NULL DEFAULT ''`);
addColumn('products', 'pack_size', 'REAL NOT NULL DEFAULT 1');
addColumn('inventory_tx', 'purchase_order_id', 'INTEGER REFERENCES purchase_orders(id)');
addColumn('expenses', 'purchase_order_id', 'INTEGER REFERENCES purchase_orders(id)');
addColumn('purchase_order_lines', 'read_as', `TEXT NOT NULL DEFAULT ''`);
addColumn('service_types', 'package_price_cents', 'INTEGER NOT NULL DEFAULT 0');
addColumn('service_logs', 'rate', `TEXT NOT NULL DEFAULT 'standard'`);
addColumn('gift_redemptions', 'inventory_tx_id', 'INTEGER REFERENCES inventory_tx(id)');
addColumn('inventory_tx', 'payment_method', `TEXT NOT NULL DEFAULT ''`);
addColumn('gift_certificates', 'void_outcome', 'TEXT');
addColumn('gift_certificates', 'void_refund_cents', 'INTEGER NOT NULL DEFAULT 0');
addColumn('gift_certificates', 'void_refund_method', `TEXT NOT NULL DEFAULT ''`);

export default db;
