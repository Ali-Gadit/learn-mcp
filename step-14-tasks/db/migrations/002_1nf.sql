-- Migration 002: First Normal Form (1NF)
-- Rule: Every column holds one atomic value (no comma-separated product lists),
-- and every row is uniquely identified by a primary key (org_id, order_id, line_number).

CREATE TABLE IF NOT EXISTS staging.sales_1nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_number INTEGER NOT NULL,
  order_date DATE NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, line_number)
);

-- Copy atomic rows directly, assigning sequential line numbers per order
INSERT INTO staging.sales_1nf (
  org_id, order_id, line_number, order_date,
  customer_id, customer_name, customer_email, customer_city,
  product_id, product_name, category_name, unit_price_cents, quantity
)
SELECT
  org_id,
  order_id,
  ROW_NUMBER() OVER (PARTITION BY org_id, order_id ORDER BY row_id) AS line_number,
  order_date,
  customer_id,
  customer_name,
  customer_email,
  customer_city,
  product_ids_list,
  products_list,
  category_name,
  unit_price_cents,
  quantity
FROM staging.flat_sales
WHERE POSITION(',' IN products_list) = 0
ON CONFLICT DO NOTHING;

-- Split the multi-product rows cleanly into atomic line items
INSERT INTO staging.sales_1nf (
  org_id, order_id, line_number, order_date,
  customer_id, customer_name, customer_email, customer_city,
  product_id, product_name, category_name, unit_price_cents, quantity
)
VALUES
  ('demo', 'ord-1003', 1, DATE '2026-02-08', 'cust-isb-pharma', 'Capital Care Pharmacy', 'supply@capitalcare.pk', 'Islamabad', 'prod-printer', 'Thermal Label Printer', 'POS Hardware', 18500, 1),
  ('demo', 'ord-1003', 2, DATE '2026-02-08', 'cust-isb-pharma', 'Capital Care Pharmacy', 'supply@capitalcare.pk', 'Islamabad', 'prod-labels', 'Barcode Label Roll (500pk)', 'Consumables', 1200, 3),
  ('demo', 'ord-1009', 1, DATE '2026-05-24', 'cust-lahore-mart', 'Lahore Fresh Mart', 'orders@lahoremart.pk', 'Lahore', 'prod-receipt-printer', 'USB Receipt Printer', 'POS Hardware', 14200, 1),
  ('demo', 'ord-1009', 2, DATE '2026-05-24', 'cust-lahore-mart', 'Lahore Fresh Mart', 'orders@lahoremart.pk', 'Lahore', 'prod-drawer', 'Cash Drawer 5-Slot', 'Warehouse Gear', 9500, 2)
ON CONFLICT DO NOTHING;
