-- Migration 001: Staging messy spreadsheet table (pre-1NF)
-- Deliberately retains flat spreadsheet anomalies for Side-by-Side comparison in compare_designs:
-- 1) 1NF violation: multi-product comma-separated cells on ord-1003 and ord-1009.
-- 2) Update anomaly: Karachi Foods updated city mid-year ('Karachi' in H1 rows, 'Lahore' in H2 rows).
-- 3) Catalog price ambiguity: Scanner unit price changed 4500 -> 4900 without a product catalog table.
-- 4) Delete anomaly: 'prod-rfid-tag-kit' only exists inside ord-1015; deleting that order loses the product.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  row_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  products_list TEXT NOT NULL,
  product_ids_list TEXT NOT NULL,
  category_name TEXT NOT NULL,
  unit_price_cents INTEGER NOT NULL,
  quantity INTEGER NOT NULL,
  row_total_cents INTEGER NOT NULL
);

INSERT INTO staging.flat_sales (
  org_id, order_id, order_date, customer_id, customer_name, customer_email, customer_city,
  products_list, product_ids_list, category_name, unit_price_cents, quantity, row_total_cents
)
SELECT v.*
FROM (VALUES
  ('demo', 'ord-1001', DATE '2025-12-10', 'cust-karachi-foods', 'Karachi Foods', 'procurement@karachifoods.pk', 'Karachi', 'Wireless Barcode Scanner', 'prod-scanner', 'POS Hardware', 4500, 4, 18000),
  ('demo', 'ord-1001', DATE '2025-12-10', 'cust-karachi-foods', 'Karachi Foods', 'procurement@karachifoods.pk', 'Karachi', 'Barcode Label Roll (500pk)', 'prod-labels', 'Consumables', 1200, 10, 12000),
  ('demo', 'ord-1002', DATE '2026-01-14', 'cust-lahore-mart', 'Lahore Fresh Mart', 'orders@lahoremart.pk', 'Lahore', 'Thermal Label Printer', 'prod-printer', 'POS Hardware', 18500, 2, 37000),
  -- Intentional 1NF violation: two products stuffed into a single row cell!
  ('demo', 'ord-1003', DATE '2026-02-08', 'cust-isb-pharma', 'Capital Care Pharmacy', 'supply@capitalcare.pk', 'Islamabad', 'Thermal Label Printer, Barcode Label Roll (500pk)', 'prod-printer, prod-labels', 'POS Hardware / Consumables', 19700, 3, 22100),
  ('demo', 'ord-1004', DATE '2026-02-22', 'cust-karachi-foods', 'Karachi Foods', 'procurement@karachifoods.pk', 'Karachi', 'Warehouse Rack Sensor', 'prod-sensor', 'Smart Hardware', 8900, 5, 44500),
  ('demo', 'ord-1005', DATE '2026-03-11', 'cust-multan-traders', 'Multan Agro Traders', 'ops@multanagro.pk', 'Multan', 'Heavy Duty Pallet Scale', 'prod-scale', 'Warehouse Gear', 32000, 1, 32000),
  ('demo', 'ord-1005', DATE '2026-03-11', 'cust-multan-traders', 'Multan Agro Traders', 'ops@multanagro.pk', 'Multan', 'Wireless Barcode Scanner', 'prod-scanner', 'POS Hardware', 4500, 3, 13500),
  ('demo', 'ord-1006', DATE '2026-04-04', 'cust-lahore-mart', 'Lahore Fresh Mart', 'orders@lahoremart.pk', 'Lahore', 'USB Receipt Printer', 'prod-receipt-printer', 'POS Hardware', 14200, 3, 42600),
  ('demo', 'ord-1007', DATE '2026-04-19', 'cust-faisalabad-textiles', 'Chenab Wholesale Co', 'buying@chenabwholesale.pk', 'Faisalabad', 'Heavy Duty Pallet Scale', 'prod-scale', 'Warehouse Gear', 32000, 2, 64000),
  ('demo', 'ord-1008', DATE '2026-05-07', 'cust-isb-pharma', 'Capital Care Pharmacy', 'supply@capitalcare.pk', 'Islamabad', 'Wireless Barcode Scanner', 'prod-scanner', 'POS Hardware', 4500, 6, 27000),
  -- Intentional 1NF violation #2: repeating products in one row
  ('demo', 'ord-1009', DATE '2026-05-24', 'cust-lahore-mart', 'Lahore Fresh Mart', 'orders@lahoremart.pk', 'Lahore', 'USB Receipt Printer, Cash Drawer 5-Slot', 'prod-receipt-printer, prod-drawer', 'POS Hardware / Warehouse Gear', 23700, 2, 33200),
  ('demo', 'ord-1010', DATE '2026-06-15', 'cust-karachi-foods', 'Karachi Foods', 'procurement@karachifoods.pk', 'Lahore', 'Thermal Label Printer', 'prod-printer', 'POS Hardware', 18500, 3, 55500),
  -- Update anomaly continues: Karachi Foods moved HQ to Lahore; scanner price raised to 4900
  ('demo', 'ord-1011', DATE '2026-07-09', 'cust-karachi-foods', 'Karachi Foods', 'procurement@karachifoods.pk', 'Lahore', 'Wireless Barcode Scanner', 'prod-scanner', 'POS Hardware', 4900, 8, 39200),
  ('demo', 'ord-1012', DATE '2026-07-27', 'cust-faisalabad-textiles', 'Chenab Wholesale Co', 'buying@chenabwholesale.pk', 'Faisalabad', 'Warehouse Rack Sensor', 'prod-sensor', 'Smart Hardware', 8900, 6, 53400),
  ('demo', 'ord-1013', DATE '2026-08-18', 'cust-multan-traders', 'Multan Agro Traders', 'ops@multanagro.pk', 'Multan', 'Barcode Label Roll (500pk)', 'prod-labels', 'Consumables', 1200, 20, 24000),
  ('demo', 'ord-1014', DATE '2026-09-05', 'cust-isb-pharma', 'Capital Care Pharmacy', 'supply@capitalcare.pk', 'Islamabad', 'Cash Drawer 5-Slot', 'prod-drawer', 'Warehouse Gear', 9500, 4, 38000),
  -- Delete anomaly: prod-rfid-kit appears ONLY on ord-1015
  ('demo', 'ord-1015', DATE '2026-09-21', 'cust-clifton-grocers', 'Clifton Fine Grocers', 'accounts@cliftongrocers.pk', 'Karachi', 'RFID Tag Starter Kit', 'prod-rfid-kit', 'Smart Hardware', 15500, 3, 46500),
  ('demo', 'ord-1016', DATE '2026-10-12', 'cust-lahore-mart', 'Lahore Fresh Mart', 'orders@lahoremart.pk', 'Lahore', 'Wireless Barcode Scanner', 'prod-scanner', 'POS Hardware', 4900, 5, 24500),
  ('demo', 'ord-1017', DATE '2026-10-29', 'cust-faisalabad-textiles', 'Chenab Wholesale Co', 'buying@chenabwholesale.pk', 'Faisalabad', 'Thermal Label Printer', 'prod-printer', 'POS Hardware', 18500, 4, 74000),
  ('demo', 'ord-1018', DATE '2026-11-16', 'cust-karachi-foods', 'Karachi Foods', 'procurement@karachifoods.pk', 'Lahore', 'Warehouse Rack Sensor', 'prod-sensor', 'Smart Hardware', 8900, 7, 62300),
  ('demo', 'ord-1018', DATE '2026-11-16', 'cust-karachi-foods', 'Karachi Foods', 'procurement@karachifoods.pk', 'Lahore', 'Barcode Label Roll (500pk)', 'prod-labels', 'Consumables', 1200, 15, 18000)
) AS v(
  org_id, order_id, order_date, customer_id, customer_name, customer_email, customer_city,
  products_list, product_ids_list, category_name, unit_price_cents, quantity, row_total_cents
)
WHERE NOT EXISTS (
  SELECT 1 FROM staging.flat_sales s WHERE s.org_id = v.org_id AND s.order_id = v.order_id
);
