-- Migration 004: Populate normalized 3NF tables for the 'demo' company
-- Resolves the spreadsheet anomalies:
--   * Karachi Foods gets one canonical customer row with its current city ('Lahore').
--   * Products store the current catalog price (Scanner = 4900), while order_items keeps historical sale unit_price_cents (4500 in H1, 4900 in H2).
--   * Multi-product lines from ord-1003 and ord-1009 are cleanly represented as distinct rows in order_items.

INSERT INTO categories (org_id, category_id, name, description)
VALUES
  ('demo', 'cat-pos', 'POS Hardware', 'Scanners, receipt printers, and label printers for checkout & dispatch'),
  ('demo', 'cat-consumables', 'Consumables', 'Thermal paper, barcode labels, and shipping rolls'),
  ('demo', 'cat-smart', 'Smart Hardware', 'IoT rack sensors and RFID tracking kits'),
  ('demo', 'cat-warehouse', 'Warehouse Gear', 'Heavy-duty scales and secure cash drawers')
ON CONFLICT (org_id, category_id) DO NOTHING;

INSERT INTO customers (org_id, customer_id, name, email, city)
VALUES
  ('demo', 'cust-karachi-foods', 'Karachi Foods', 'procurement@karachifoods.pk', 'Lahore'),
  ('demo', 'cust-lahore-mart', 'Lahore Fresh Mart', 'orders@lahoremart.pk', 'Lahore'),
  ('demo', 'cust-isb-pharma', 'Capital Care Pharmacy', 'supply@capitalcare.pk', 'Islamabad'),
  ('demo', 'cust-multan-traders', 'Multan Agro Traders', 'ops@multanagro.pk', 'Multan'),
  ('demo', 'cust-faisalabad-textiles', 'Chenab Wholesale Co', 'buying@chenabwholesale.pk', 'Faisalabad'),
  ('demo', 'cust-clifton-grocers', 'Clifton Fine Grocers', 'accounts@cliftongrocers.pk', 'Karachi')
ON CONFLICT (org_id, customer_id) DO NOTHING;

INSERT INTO products (org_id, product_id, category_id, sku, name, current_price_cents)
VALUES
  ('demo', 'prod-scanner', 'cat-pos', 'STK-POS-001', 'Wireless Barcode Scanner', 4900),
  ('demo', 'prod-labels', 'cat-consumables', 'STK-CON-002', 'Barcode Label Roll (500pk)', 1200),
  ('demo', 'prod-printer', 'cat-pos', 'STK-POS-003', 'Thermal Label Printer', 18500),
  ('demo', 'prod-sensor', 'cat-smart', 'STK-IOT-004', 'Warehouse Rack Sensor', 8900),
  ('demo', 'prod-scale', 'cat-warehouse', 'STK-WH-005', 'Heavy Duty Pallet Scale', 32000),
  ('demo', 'prod-receipt-printer', 'cat-pos', 'STK-POS-006', 'USB Receipt Printer', 14200),
  ('demo', 'prod-drawer', 'cat-warehouse', 'STK-WH-007', 'Cash Drawer 5-Slot', 9500),
  ('demo', 'prod-rfid-kit', 'cat-smart', 'STK-IOT-008', 'RFID Tag Starter Kit', 15500)
ON CONFLICT (org_id, product_id) DO NOTHING;

INSERT INTO orders (org_id, order_id, customer_id, order_date, status, total_cents)
SELECT
  s.org_id,
  s.order_id,
  MIN(s.customer_id) AS customer_id,
  MIN(s.order_date) AS order_date,
  'completed' AS status,
  SUM(s.quantity * s.unit_price_cents) AS total_cents
FROM staging.sales_1nf s
WHERE s.org_id = 'demo'
GROUP BY s.org_id, s.order_id
ON CONFLICT (org_id, order_id) DO NOTHING;

INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price_cents)
SELECT
  s.org_id,
  s.order_id,
  s.line_number,
  s.product_id,
  s.quantity,
  s.unit_price_cents
FROM staging.sales_1nf s
WHERE s.org_id = 'demo'
ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
