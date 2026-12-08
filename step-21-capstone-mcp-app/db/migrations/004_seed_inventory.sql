-- Starter Multi-Tenant Inventory Data for Demo Companies (Forced RLS safe)

DO $$
BEGIN
  -- Company A: Halal Fresh Distributors
  PERFORM set_config('app.tenant_id', 'demo-company-a', true);

  INSERT INTO public.tenants (org_id, tier, database_binding)
  VALUES ('demo-company-a', 'shared', 'HYPERDRIVE')
  ON CONFLICT (org_id) DO NOTHING;

  INSERT INTO public.company_settings (org_id, currency, default_low_stock_threshold, large_adjustment_threshold)
  VALUES ('demo-company-a', 'USD', 15, 50)
  ON CONFLICT (org_id) DO NOTHING;

  INSERT INTO public.suppliers (supplier_id, org_id, name, contact_email, lead_time_days, payment_terms, notes)
  VALUES
    ('sup-a-acme', 'demo-company-a', 'Acme Cold-Chain Foods', 'orders@acmecold.example', 4, 'Net 30', 'Inspect chilled seals upon arrival; 48h damaged-crate claim window.'),
    ('sup-a-indus', 'demo-company-a', 'Indus Grain & Spice Mills', 'supply@indusmills.example', 6, 'Net 15', 'Minimum order 20 bags per SKU; moisture check mandatory.')
  ON CONFLICT (supplier_id) DO NOTHING;

  INSERT INTO public.products (product_id, org_id, sku, name, category, primary_supplier_id, unit_cost_cents, stock_on_hand, reorder_point, reorder_quantity, unit)
  VALUES
    ('prod-a-saffron-rice', 'demo-company-a', 'HFD-GRN-101', 'Saffron Basmati Rice (5kg)', 'Dry Goods', 'sup-a-indus', 1850, 9, 20, 40, 'bags'),
    ('prod-a-olive-oil', 'demo-company-a', 'HFD-OIL-204', 'Cold-Pressed Olive Oil (1L)', 'Pantry Oils', 'sup-a-acme', 1240, 42, 18, 36, 'bottles'),
    ('prod-a-chilled-yogurt', 'demo-company-a', 'HFD-CLD-301', 'Probiotic Greek Yogurt Case (12ct)', 'Cold Chain', 'sup-a-acme', 2600, 6, 15, 25, 'cases'),
    ('prod-a-cardamom', 'demo-company-a', 'HFD-SPC-408', 'Green Cardamom Whole (1kg)', 'Spices', 'sup-a-indus', 3400, 28, 10, 15, 'pouches')
  ON CONFLICT (product_id) DO NOTHING;

  INSERT INTO public.stock_movements (movement_id, org_id, product_id, delta, reason, reference_id, note, recorded_by_user_id)
  VALUES
    ('mov-a-seed-1', 'demo-company-a', 'prod-a-saffron-rice', 9, 'initial_seed', 'seed-init', 'Opening cycle count', 'system'),
    ('mov-a-seed-2', 'demo-company-a', 'prod-a-olive-oil', 42, 'initial_seed', 'seed-init', 'Opening cycle count', 'system'),
    ('mov-a-seed-3', 'demo-company-a', 'prod-a-chilled-yogurt', 6, 'initial_seed', 'seed-init', 'Opening cold-room count', 'system'),
    ('mov-a-seed-4', 'demo-company-a', 'prod-a-cardamom', 28, 'initial_seed', 'seed-init', 'Opening spice rack count', 'system')
  ON CONFLICT (movement_id) DO NOTHING;

  INSERT INTO public.purchase_orders (po_id, org_id, supplier_id, status, total_cents, requested_by_user_id, approved_by_user_id, notes)
  VALUES
    ('po-a-1001', 'demo-company-a', 'sup-a-indus', 'pending_approval', 74000, 'seed-staff-a', NULL, 'Urgent Friday restock for basmati shelf shortage')
  ON CONFLICT (po_id) DO NOTHING;

  INSERT INTO public.purchase_order_items (item_id, org_id, po_id, product_id, quantity, unit_cost_cents, received_quantity)
  VALUES
    ('poi-a-1001-1', 'demo-company-a', 'po-a-1001', 'prod-a-saffron-rice', 40, 1850, 0)
  ON CONFLICT (item_id) DO NOTHING;

  -- Company B: UrbanMart Retail Supply
  PERFORM set_config('app.tenant_id', 'demo-company-b', true);

  INSERT INTO public.tenants (org_id, tier, database_binding)
  VALUES ('demo-company-b', 'shared', 'HYPERDRIVE')
  ON CONFLICT (org_id) DO NOTHING;

  INSERT INTO public.company_settings (org_id, currency, default_low_stock_threshold, large_adjustment_threshold)
  VALUES ('demo-company-b', 'USD', 12, 40)
  ON CONFLICT (org_id) DO NOTHING;

  INSERT INTO public.suppliers (supplier_id, org_id, name, contact_email, lead_time_days, payment_terms, notes)
  VALUES
    ('sup-b-nordic', 'demo-company-b', 'Nordic Packaging Works', 'sales@nordicpack.example', 3, 'Net 30', 'Recyclable mailer boxes; free pallets above $500.'),
    ('sup-b-volt', 'demo-company-b', 'VoltLine Hardware Co', 'supply@voltline.example', 5, 'Net 45', 'POS cables and thermal rolls; 12-month swap warranty.')
  ON CONFLICT (supplier_id) DO NOTHING;

  INSERT INTO public.products (product_id, org_id, sku, name, category, primary_supplier_id, unit_cost_cents, stock_on_hand, reorder_point, reorder_quantity, unit)
  VALUES
    ('prod-b-mailers', 'demo-company-b', 'UMS-PKG-110', 'Kraft Corrugated Mailer (50ct)', 'Packaging', 'sup-b-nordic', 2200, 8, 20, 40, 'bundles'),
    ('prod-b-thermal-paper', 'demo-company-b', 'UMS-POS-220', '80mm BPA-Free Thermal Roll (30ct)', 'POS Supplies', 'sup-b-volt', 1950, 55, 15, 30, 'cartons'),
    ('prod-b-shelf-tags', 'demo-company-b', 'UMS-LBL-330', 'Adhesive Shelf Price Strips (200ct)', 'Merchandising', 'sup-b-nordic', 1100, 5, 12, 25, 'packs')
  ON CONFLICT (product_id) DO NOTHING;

  INSERT INTO public.stock_movements (movement_id, org_id, product_id, delta, reason, reference_id, note, recorded_by_user_id)
  VALUES
    ('mov-b-seed-1', 'demo-company-b', 'prod-b-mailers', 8, 'initial_seed', 'seed-init', 'Opening warehouse audit', 'system'),
    ('mov-b-seed-2', 'demo-company-b', 'prod-b-thermal-paper', 55, 'initial_seed', 'seed-init', 'Opening shelf audit', 'system'),
    ('mov-b-seed-3', 'demo-company-b', 'prod-b-shelf-tags', 5, 'initial_seed', 'seed-init', 'Opening shelf audit', 'system')
  ON CONFLICT (movement_id) DO NOTHING;

  INSERT INTO public.purchase_orders (po_id, org_id, supplier_id, status, total_cents, requested_by_user_id, approved_by_user_id, notes)
  VALUES
    ('po-b-2001', 'demo-company-b', 'sup-b-nordic', 'awaiting_delivery', 88000, 'seed-staff-b', 'seed-manager-b', 'Weekly mailer replenish due Wednesday')
  ON CONFLICT (po_id) DO NOTHING;

  INSERT INTO public.purchase_order_items (item_id, org_id, po_id, product_id, quantity, unit_cost_cents, received_quantity)
  VALUES
    ('poi-b-2001-1', 'demo-company-b', 'po-b-2001', 'prod-b-mailers', 40, 2200, 0)
  ON CONFLICT (item_id) DO NOTHING;
END $$;
