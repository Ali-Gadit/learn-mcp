-- Migration 003: Second & Third Normal Form (2NF & 3NF) with Multi-Tenant Keys
--
-- 2NF removes partial dependencies on the composite key (org_id, order_id, line_number):
--   * customer_name, customer_email, customer_city depend only on (org_id, customer_id) -> customers
--   * order_date depends only on (org_id, order_id) -> orders
--   * product_name, current_price_cents depend only on (org_id, product_id) -> products
--
-- 3NF removes transitive dependencies (non-key depending on another non-key):
--   * category attributes (name, description) depend on (org_id, category_id), not product_id -> categories
--
-- Deliberate copy kept on purpose:
--   * order_items.unit_price_cents intentionally stores the historical sale unit price at checkout
--     so raising products.current_price_cents later never alters past order revenue.
--
-- Multi-tenant rule (book lesson 19.7):
--   Every table is owned by org_id, every primary key starts with org_id,
--   and every foreign key includes org_id so cross-company references are impossible at the DB level.

CREATE TABLE IF NOT EXISTS customers (
  org_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  city TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS categories (
  org_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS products (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  sku TEXT NOT NULL,
  name TEXT NOT NULL,
  current_price_cents INTEGER NOT NULL CHECK (current_price_cents >= 0),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE IF NOT EXISTS orders (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('pending', 'completed', 'cancelled')),
  total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE IF NOT EXISTS order_items (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
  PRIMARY KEY (org_id, order_id, line_number),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_orders_org_date ON orders (org_id, order_date);
CREATE INDEX IF NOT EXISTS idx_orders_org_customer ON orders (org_id, customer_id);
CREATE INDEX IF NOT EXISTS idx_order_items_org_product ON order_items (org_id, product_id);
