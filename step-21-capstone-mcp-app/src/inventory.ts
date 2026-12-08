import type { Client } from "pg";
import { z } from "zod";
import { ensureTenantStarterData } from "./db";

export const ListStockInputSchema = z.object({
  category: z.string().trim().max(80).optional(),
  lowStockOnly: z.boolean().default(false),
  search: z.string().trim().max(120).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});

export const UpsertProductInputSchema = z.object({
  sku: z.string().trim().min(2).max(40),
  name: z.string().trim().min(2).max(140),
  category: z.string().trim().min(2).max(80),
  primarySupplierId: z.string().trim().min(2).max(80),
  unitCostCents: z.number().int().min(0).max(50_000_000),
  reorderPoint: z.number().int().min(0).max(100_000).default(15),
  reorderQuantity: z.number().int().min(1).max(100_000).default(25),
  unit: z.string().trim().min(1).max(24).default("units"),
});

export const AdjustStockInputSchema = z.object({
  productId: z.string().trim().min(2).max(80),
  delta: z
    .number()
    .int()
    .refine((v) => v !== 0, "Stock delta cannot be 0.")
    .refine((v) => v >= -10_000 && v <= 10_000, "Delta must stay within -10,000..10,000."),
  reason: z.enum(["manual_adjustment", "damaged", "cycle_count"]),
  note: z.string().trim().max(300).default(""),
  confirmationToken: z.string().trim().min(10).max(2000).optional(),
  confirmText: z.string().trim().min(1).max(120).optional(),
});

export const AddSupplierInputSchema = z.object({
  name: z.string().trim().min(2).max(120),
  contactEmail: z.string().trim().email(),
  leadTimeDays: z.number().int().min(0).max(120).default(5),
  paymentTerms: z.string().trim().min(2).max(60).default("Net 30"),
  notes: z.string().trim().max(500).default(""),
});

export const PoLineInputSchema = z.object({
  productId: z.string().trim().min(2).max(80),
  quantity: z.number().int().min(1).max(50_000),
});

export const AddToPoDraftInputSchema = z.object({
  supplierId: z.string().trim().min(2).max(80).optional(),
  productId: z.string().trim().min(2).max(80),
  quantity: z.number().int().min(1).max(50_000),
  notes: z.string().trim().max(300).optional(),
});

export const SubmitPoDraftInputSchema = z.object({
  notes: z.string().trim().max(400).optional(),
  idempotencyKey: z.string().trim().min(4).max(120).optional(),
});

export const CreatePurchaseOrderInputSchema = z.object({
  supplierId: z.string().trim().min(2).max(80),
  items: z.array(PoLineInputSchema).min(1).max(25),
  notes: z.string().trim().max(400).default(""),
  idempotencyKey: z.string().trim().min(4).max(120).optional(),
});

export const ListPurchaseOrdersInputSchema = z.object({
  status: z
    .enum(["all", "pending_approval", "approved", "awaiting_delivery", "received", "cancelled"])
    .default("all"),
  limit: z.number().int().min(1).max(50).default(20),
});

export const GetPurchaseOrderInputSchema = z.object({
  poId: z.string().trim().min(2).max(80),
});

export const ApprovePurchaseOrderInputSchema = z.object({
  poId: z.string().trim().min(2).max(80),
  note: z.string().trim().max(300).default(""),
});

export const ConfirmPoDeliveryInputSchema = z.object({
  poId: z.string().trim().min(2).max(80),
  note: z.string().trim().max(300).default("Delivery received and verified at dock"),
});

export const CancelPurchaseOrderInputSchema = z.object({
  poId: z.string().trim().min(2).max(80),
  reason: z.string().trim().max(300).default("Cancelled by operations manager"),
  confirmationToken: z.string().trim().min(10).max(2000).optional(),
  confirmText: z.string().trim().min(1).max(120).optional(),
});

export interface StockProductRow {
  productId: string;
  sku: string;
  name: string;
  category: string;
  supplierId: string;
  supplierName: string;
  leadTimeDays: number;
  unitCostCents: number;
  stockOnHand: number;
  reorderPoint: number;
  reorderQuantity: number;
  unit: string;
  isLowStock: boolean;
  stockValueCents: number;
}

export interface SupplierRecord {
  supplierId: string;
  name: string;
  contactEmail: string;
  leadTimeDays: number;
  paymentTerms: string;
  notes: string;
  productCount: number;
}

export interface PurchaseOrderLineItem {
  itemId: string;
  productId: string;
  sku: string;
  productName: string;
  quantity: number;
  unitCostCents: number;
  lineTotalCents: number;
  receivedQuantity: number;
}

export interface PurchaseOrderRecord {
  poId: string;
  supplierId: string;
  supplierName: string;
  leadTimeDays: number;
  status: "pending_approval" | "approved" | "awaiting_delivery" | "received" | "cancelled";
  totalCents: number;
  requestedByUserId: string;
  approvedByUserId: string | null;
  workflowInstanceId: string | null;
  notes: string;
  createdAt: string;
  receivedAt: string | null;
  items: PurchaseOrderLineItem[];
}

export interface InventoryDashboardData {
  totalSkus: number;
  totalUnitsOnHand: number;
  totalValuationCents: number;
  lowStockCount: number;
  outOfStockCount: number;
  openPoCount: number;
  pendingApprovalCount: number;
  openPoSpendCents: number;
  byCategory: Array<{
    category: string;
    skuCount: number;
    unitsOnHand: number;
    valuationCents: number;
    lowStockCount: number;
  }>;
  lowStockAlerts: StockProductRow[];
}

export async function listStock(
  tx: Client,
  orgId: string,
  input: z.infer<typeof ListStockInputSchema>,
): Promise<{ items: StockProductRow[]; categories: string[]; lowStockCount: number }> {
  await ensureTenantStarterData(tx, orgId);

  const conditions: string[] = ["p.org_id = $1", "p.active = TRUE"];
  const params: unknown[] = [orgId];
  let idx = 2;

  if (input.category) {
    conditions.push(`LOWER(p.category) = LOWER($${idx})`);
    params.push(input.category);
    idx += 1;
  }

  if (input.lowStockOnly) {
    conditions.push("p.stock_on_hand <= p.reorder_point");
  }

  if (input.search) {
    conditions.push(`(p.name ILIKE $${idx} OR p.sku ILIKE $${idx} OR s.name ILIKE $${idx})`);
    params.push(`%${input.search}%`);
    idx += 1;
  }

  params.push(input.limit);

  const res = await tx.query<{
    product_id: string;
    sku: string;
    name: string;
    category: string;
    primary_supplier_id: string;
    supplier_name: string;
    lead_time_days: number;
    unit_cost_cents: number;
    stock_on_hand: number;
    reorder_point: number;
    reorder_quantity: number;
    unit: string;
  }>(
    `SELECT p.product_id, p.sku, p.name, p.category, p.primary_supplier_id,
            s.name AS supplier_name, s.lead_time_days,
            p.unit_cost_cents, p.stock_on_hand, p.reorder_point, p.reorder_quantity, p.unit
     FROM public.products p
     JOIN public.suppliers s ON s.supplier_id = p.primary_supplier_id AND s.org_id = p.org_id
     WHERE ${conditions.join(" AND ")}
     ORDER BY (p.stock_on_hand <= p.reorder_point) DESC, p.stock_on_hand ASC, p.sku ASC
     LIMIT $${idx}`,
    params,
  );

  const catRes = await tx.query<{ category: string }>(
    `SELECT DISTINCT category FROM public.products WHERE org_id = $1 AND active = TRUE ORDER BY category ASC`,
    [orgId],
  );

  const items: StockProductRow[] = res.rows.map((r) => ({
    productId: r.product_id,
    sku: r.sku,
    name: r.name,
    category: r.category,
    supplierId: r.primary_supplier_id,
    supplierName: r.supplier_name,
    leadTimeDays: Number(r.lead_time_days),
    unitCostCents: Number(r.unit_cost_cents),
    stockOnHand: Number(r.stock_on_hand),
    reorderPoint: Number(r.reorder_point),
    reorderQuantity: Number(r.reorder_quantity),
    unit: r.unit,
    isLowStock: Number(r.stock_on_hand) <= Number(r.reorder_point),
    stockValueCents: Number(r.stock_on_hand) * Number(r.unit_cost_cents),
  }));

  return {
    items,
    categories: catRes.rows.map((c) => c.category),
    lowStockCount: items.filter((i) => i.isLowStock).length,
  };
}

export async function listSuppliers(
  tx: Client,
  orgId: string,
): Promise<SupplierRecord[]> {
  await ensureTenantStarterData(tx, orgId);
  const res = await tx.query<{
    supplier_id: string;
    name: string;
    contact_email: string;
    lead_time_days: number;
    payment_terms: string;
    notes: string;
    product_count: string | number;
  }>(
    `SELECT s.supplier_id, s.name, s.contact_email, s.lead_time_days, s.payment_terms, s.notes,
            COUNT(p.product_id)::int AS product_count
     FROM public.suppliers s
     LEFT JOIN public.products p ON p.primary_supplier_id = s.supplier_id AND p.org_id = s.org_id
     WHERE s.org_id = $1 AND s.active = TRUE
     GROUP BY s.supplier_id, s.name, s.contact_email, s.lead_time_days, s.payment_terms, s.notes
     ORDER BY s.name ASC`,
    [orgId],
  );

  return res.rows.map((r) => ({
    supplierId: r.supplier_id,
    name: r.name,
    contactEmail: r.contact_email,
    leadTimeDays: Number(r.lead_time_days),
    paymentTerms: r.payment_terms,
    notes: r.notes,
    productCount: Number(r.product_count),
  }));
}

export async function addSupplier(
  tx: Client,
  orgId: string,
  input: z.infer<typeof AddSupplierInputSchema>,
): Promise<{ ok: true; supplier: SupplierRecord } | { ok: false; error: string }> {
  await ensureTenantStarterData(tx, orgId);
  const dup = await tx.query<{ supplier_id: string }>(
    `SELECT supplier_id FROM public.suppliers WHERE org_id = $1 AND LOWER(name) = LOWER($2) LIMIT 1`,
    [orgId, input.name],
  );
  if (dup.rows.length > 0) {
    return { ok: false, error: `Supplier '${input.name}' already exists for your company.` };
  }

  const supplierId = `sup-${crypto.randomUUID().slice(0, 10)}`;
  await tx.query(
    `INSERT INTO public.suppliers (supplier_id, org_id, name, contact_email, lead_time_days, payment_terms, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      supplierId,
      orgId,
      input.name,
      input.contactEmail.toLowerCase(),
      input.leadTimeDays,
      input.paymentTerms,
      input.notes,
    ],
  );

  return {
    ok: true,
    supplier: {
      supplierId,
      name: input.name,
      contactEmail: input.contactEmail.toLowerCase(),
      leadTimeDays: input.leadTimeDays,
      paymentTerms: input.paymentTerms,
      notes: input.notes,
      productCount: 0,
    },
  };
}

export async function upsertProduct(
  tx: Client,
  orgId: string,
  input: z.infer<typeof UpsertProductInputSchema>,
): Promise<{ ok: true; productId: string; created: boolean } | { ok: false; error: string }> {
  await ensureTenantStarterData(tx, orgId);

  const supCheck = await tx.query<{ supplier_id: string }>(
    `SELECT supplier_id FROM public.suppliers WHERE org_id = $1 AND supplier_id = $2 LIMIT 1`,
    [orgId, input.primarySupplierId],
  );
  if (supCheck.rows.length === 0) {
    return {
      ok: false,
      error: `Supplier '${input.primarySupplierId}' not found for your company. Call list_suppliers first.`,
    };
  }

  const existing = await tx.query<{ product_id: string }>(
    `SELECT product_id FROM public.products WHERE org_id = $1 AND UPPER(sku) = UPPER($2) LIMIT 1`,
    [orgId, input.sku],
  );

  if (existing.rows.length > 0) {
    const productId = existing.rows[0]!.product_id;
    await tx.query(
      `UPDATE public.products
       SET name = $3, category = $4, primary_supplier_id = $5,
           unit_cost_cents = $6, reorder_point = $7, reorder_quantity = $8, unit = $9,
           updated_at = NOW()
       WHERE org_id = $1 AND product_id = $2`,
      [
        orgId,
        productId,
        input.name,
        input.category,
        input.primarySupplierId,
        input.unitCostCents,
        input.reorderPoint,
        input.reorderQuantity,
        input.unit,
      ],
    );
    return { ok: true, productId, created: false };
  }

  const productId = `prod-${crypto.randomUUID().slice(0, 10)}`;
  await tx.query(
    `INSERT INTO public.products (
       product_id, org_id, sku, name, category, primary_supplier_id,
       unit_cost_cents, stock_on_hand, reorder_point, reorder_quantity, unit
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, $9, $10)`,
    [
      productId,
      orgId,
      input.sku.toUpperCase(),
      input.name,
      input.category,
      input.primarySupplierId,
      input.unitCostCents,
      input.reorderPoint,
      input.reorderQuantity,
      input.unit,
    ],
  );
  return { ok: true, productId, created: true };
}

export async function adjustStock(
  tx: Client,
  orgId: string,
  userId: string,
  input: {
    productId: string;
    delta: number;
    reason: "manual_adjustment" | "damaged" | "cycle_count";
    note: string;
  },
): Promise<
  | {
      ok: true;
      movementId: string;
      productId: string;
      sku: string;
      name: string;
      previousStock: number;
      newStock: number;
      isLowStock: boolean;
    }
  | { ok: false; error: string }
> {
  await ensureTenantStarterData(tx, orgId);

  const prodRes = await tx.query<{
    product_id: string;
    sku: string;
    name: string;
    stock_on_hand: number;
    reorder_point: number;
  }>(
    `SELECT product_id, sku, name, stock_on_hand, reorder_point
     FROM public.products
     WHERE org_id = $1 AND product_id = $2
     FOR UPDATE`,
    [orgId, input.productId],
  );

  if (prodRes.rows.length === 0) {
    return {
      ok: false,
      error: `Product '${input.productId}' not found for your company.`,
    };
  }

  const product = prodRes.rows[0]!;
  const previousStock = Number(product.stock_on_hand);
  const newStock = previousStock + input.delta;
  if (newStock < 0) {
    return {
      ok: false,
      error: `Insufficient stock for ${product.sku} (${product.name}): current stock is ${previousStock}, cannot apply delta ${input.delta}.`,
    };
  }

  await tx.query(
    `UPDATE public.products SET stock_on_hand = $3, updated_at = NOW() WHERE org_id = $1 AND product_id = $2`,
    [orgId, product.product_id, newStock],
  );

  const movementId = `mov-${crypto.randomUUID().slice(0, 10)}`;
  await tx.query(
    `INSERT INTO public.stock_movements (
       movement_id, org_id, product_id, delta, reason, reference_id, note, recorded_by_user_id
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      movementId,
      orgId,
      product.product_id,
      input.delta,
      input.reason,
      movementId,
      input.note,
      userId,
    ],
  );

  return {
    ok: true,
    movementId,
    productId: product.product_id,
    sku: product.sku,
    name: product.name,
    previousStock,
    newStock,
    isLowStock: newStock <= Number(product.reorder_point),
  };
}

export async function createPurchaseOrder(
  tx: Client,
  orgId: string,
  userId: string,
  input: z.infer<typeof CreatePurchaseOrderInputSchema>,
): Promise<{ ok: true; po: PurchaseOrderRecord; deduplicated: boolean } | { ok: false; error: string }> {
  await ensureTenantStarterData(tx, orgId);

  if (input.idempotencyKey) {
    const existingRes = await tx.query<{ po_id: string }>(
      `SELECT po_id FROM public.purchase_orders WHERE org_id = $1 AND idempotency_key = $2 LIMIT 1`,
      [orgId, input.idempotencyKey],
    );
    if (existingRes.rows.length > 0) {
      const existingPo = await getPurchaseOrder(tx, orgId, existingRes.rows[0]!.po_id);
      if (existingPo) {
        return { ok: true, po: existingPo, deduplicated: true };
      }
    }
  }

  const supRes = await tx.query<{
    supplier_id: string;
    name: string;
    lead_time_days: number;
  }>(
    `SELECT supplier_id, name, lead_time_days
     FROM public.suppliers WHERE org_id = $1 AND supplier_id = $2 LIMIT 1`,
    [orgId, input.supplierId],
  );
  if (supRes.rows.length === 0) {
    return { ok: false, error: `Supplier '${input.supplierId}' not found for your company.` };
  }

  const qtyByProduct = new Map<string, number>();
  for (const line of input.items) {
    qtyByProduct.set(line.productId, (qtyByProduct.get(line.productId) ?? 0) + line.quantity);
  }
  const productIds = Array.from(qtyByProduct.keys());

  const prodRes = await tx.query<{
    product_id: string;
    sku: string;
    name: string;
    unit_cost_cents: number;
  }>(
    `SELECT product_id, sku, name, unit_cost_cents
     FROM public.products
     WHERE org_id = $1 AND product_id = ANY($2::text[])`,
    [orgId, productIds],
  );

  const byId = new Map(prodRes.rows.map((p) => [p.product_id, p]));
  for (const pid of productIds) {
    if (!byId.has(pid)) {
      return { ok: false, error: `Product '${pid}' not found for your company.` };
    }
  }

  let totalCents = 0;
  for (const [pid, qty] of qtyByProduct.entries()) {
    const prod = byId.get(pid)!;
    totalCents += Number(prod.unit_cost_cents) * qty;
  }

  const poId = `po-${crypto.randomUUID().slice(0, 8)}`;
  const etaMs = Date.now() + Number(supRes.rows[0]!.lead_time_days) * 24 * 60 * 60 * 1000;

  await tx.query(
    `INSERT INTO public.purchase_orders (
       po_id, org_id, supplier_id, status, total_cents, requested_by_user_id,
       idempotency_key, notes, expected_delivery_at
     ) VALUES ($1, $2, $3, 'pending_approval', $4, $5, $6, $7, $8)`,
    [
      poId,
      orgId,
      input.supplierId,
      totalCents,
      userId,
      input.idempotencyKey ?? null,
      input.notes,
      new Date(etaMs).toISOString(),
    ],
  );

  for (const [pid, qty] of qtyByProduct.entries()) {
    const prod = byId.get(pid)!;
    await tx.query(
      `INSERT INTO public.purchase_order_items (
         item_id, org_id, po_id, product_id, quantity, unit_cost_cents, received_quantity
       ) VALUES ($1, $2, $3, $4, $5, $6, 0)`,
      [
        `poi-${crypto.randomUUID().slice(0, 10)}`,
        orgId,
        poId,
        pid,
        qty,
        Number(prod.unit_cost_cents),
      ],
    );
  }

  const created = await getPurchaseOrder(tx, orgId, poId);
  return { ok: true, po: created!, deduplicated: false };
}

export async function getPurchaseOrder(
  tx: Client,
  orgId: string,
  poId: string,
): Promise<PurchaseOrderRecord | null> {
  const poRes = await tx.query<{
    po_id: string;
    supplier_id: string;
    supplier_name: string;
    lead_time_days: number;
    status: PurchaseOrderRecord["status"];
    total_cents: number;
    requested_by_user_id: string;
    approved_by_user_id: string | null;
    workflow_instance_id: string | null;
    notes: string;
    created_at: Date | string;
    received_at: Date | string | null;
  }>(
    `SELECT po.po_id, po.supplier_id, s.name AS supplier_name, s.lead_time_days,
            po.status, po.total_cents, po.requested_by_user_id, po.approved_by_user_id,
            po.workflow_instance_id, po.notes, po.created_at, po.received_at
     FROM public.purchase_orders po
     JOIN public.suppliers s ON s.supplier_id = po.supplier_id AND s.org_id = po.org_id
     WHERE po.org_id = $1 AND po.po_id = $2
     LIMIT 1`,
    [orgId, poId],
  );

  const row = poRes.rows[0];
  if (!row) return null;

  const itemsRes = await tx.query<{
    item_id: string;
    product_id: string;
    sku: string;
    product_name: string;
    quantity: number;
    unit_cost_cents: number;
    received_quantity: number;
  }>(
    `SELECT i.item_id, i.product_id, p.sku, p.name AS product_name,
            i.quantity, i.unit_cost_cents, i.received_quantity
     FROM public.purchase_order_items i
     JOIN public.products p ON p.product_id = i.product_id AND p.org_id = i.org_id
     WHERE i.org_id = $1 AND i.po_id = $2
     ORDER BY p.sku ASC`,
    [orgId, poId],
  );

  return {
    poId: row.po_id,
    supplierId: row.supplier_id,
    supplierName: row.supplier_name,
    leadTimeDays: Number(row.lead_time_days),
    status: row.status,
    totalCents: Number(row.total_cents),
    requestedByUserId: row.requested_by_user_id,
    approvedByUserId: row.approved_by_user_id,
    workflowInstanceId: row.workflow_instance_id,
    notes: row.notes,
    createdAt:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    receivedAt:
      row.received_at == null
        ? null
        : row.received_at instanceof Date
          ? row.received_at.toISOString()
          : String(row.received_at),
    items: itemsRes.rows.map((i) => ({
      itemId: i.item_id,
      productId: i.product_id,
      sku: i.sku,
      productName: i.product_name,
      quantity: Number(i.quantity),
      unitCostCents: Number(i.unit_cost_cents),
      lineTotalCents: Number(i.quantity) * Number(i.unit_cost_cents),
      receivedQuantity: Number(i.received_quantity),
    })),
  };
}

export async function listPurchaseOrders(
  tx: Client,
  orgId: string,
  input: z.infer<typeof ListPurchaseOrdersInputSchema>,
): Promise<PurchaseOrderRecord[]> {
  await ensureTenantStarterData(tx, orgId);
  const whereStatus = input.status === "all" ? "" : "AND po.status = $3";
  const params: unknown[] =
    input.status === "all" ? [orgId, input.limit] : [orgId, input.limit, input.status];

  const poRes = await tx.query<{ po_id: string }>(
    `SELECT po.po_id
     FROM public.purchase_orders po
     WHERE po.org_id = $1 ${whereStatus}
     ORDER BY po.created_at DESC
     LIMIT $2`,
    params,
  );

  const records: PurchaseOrderRecord[] = [];
  for (const r of poRes.rows) {
    const full = await getPurchaseOrder(tx, orgId, r.po_id);
    if (full) records.push(full);
  }
  return records;
}

export async function approvePurchaseOrderRecord(
  tx: Client,
  orgId: string,
  approverUserId: string,
  poId: string,
  note: string,
): Promise<{ ok: true; po: PurchaseOrderRecord } | { ok: false; error: string }> {
  const existing = await getPurchaseOrder(tx, orgId, poId);
  if (!existing) {
    return { ok: false, error: `Purchase order '${poId}' not found for your company.` };
  }
  if (existing.status !== "pending_approval") {
    return {
      ok: false,
      error: `Purchase order '${poId}' is currently '${existing.status}' and cannot be approved.`,
    };
  }

  const nextNotes = note
    ? existing.notes
      ? `${existing.notes} | Manager note: ${note}`
      : `Manager note: ${note}`
    : existing.notes;

  await tx.query(
    `UPDATE public.purchase_orders
     SET status = 'awaiting_delivery', approved_by_user_id = $3, notes = $4, updated_at = NOW()
     WHERE org_id = $1 AND po_id = $2`,
    [orgId, poId, approverUserId, nextNotes],
  );

  const updated = await getPurchaseOrder(tx, orgId, poId);
  return { ok: true, po: updated! };
}

export async function confirmPoDeliveryRecord(
  tx: Client,
  orgId: string,
  receiverUserId: string,
  poId: string,
  note: string,
): Promise<
  { ok: true; po: PurchaseOrderRecord; movementsCreated: number } | { ok: false; error: string }
> {
  const existing = await getPurchaseOrder(tx, orgId, poId);
  if (!existing) {
    return { ok: false, error: `Purchase order '${poId}' not found for your company.` };
  }
  if (existing.status !== "approved" && existing.status !== "awaiting_delivery") {
    return {
      ok: false,
      error: `Purchase order '${poId}' is '${existing.status}'; only 'approved' or 'awaiting_delivery' orders can be received.`,
    };
  }

  for (const item of existing.items) {
    await tx.query(
      `UPDATE public.products
       SET stock_on_hand = stock_on_hand + $3, updated_at = NOW()
       WHERE org_id = $1 AND product_id = $2`,
      [orgId, item.productId, item.quantity],
    );

    await tx.query(
      `UPDATE public.purchase_order_items
       SET received_quantity = $3
       WHERE org_id = $1 AND item_id = $2`,
      [orgId, item.itemId, item.quantity],
    );

    await tx.query(
      `INSERT INTO public.stock_movements (
         movement_id, org_id, product_id, delta, reason, reference_id, note, recorded_by_user_id
       ) VALUES ($1, $2, $3, $4, 'po_receipt', $5, $6, $7)`,
      [
        `mov-${crypto.randomUUID().slice(0, 10)}`,
        orgId,
        item.productId,
        item.quantity,
        poId,
        note,
        receiverUserId,
      ],
    );
  }

  await tx.query(
    `UPDATE public.purchase_orders
     SET status = 'received', received_at = NOW(), updated_at = NOW()
     WHERE org_id = $1 AND po_id = $2`,
    [orgId, poId],
  );

  const updated = await getPurchaseOrder(tx, orgId, poId);
  return { ok: true, po: updated!, movementsCreated: existing.items.length };
}

export async function cancelPurchaseOrderRecord(
  tx: Client,
  orgId: string,
  poId: string,
  reason: string,
): Promise<{ ok: true; po: PurchaseOrderRecord } | { ok: false; error: string }> {
  const existing = await getPurchaseOrder(tx, orgId, poId);
  if (!existing) {
    return { ok: false, error: `Purchase order '${poId}' not found for your company.` };
  }
  if (existing.status === "received" || existing.status === "cancelled") {
    return {
      ok: false,
      error: `Purchase order '${poId}' is already '${existing.status}' and cannot be cancelled.`,
    };
  }

  const nextNotes = existing.notes
    ? `${existing.notes} | Cancelled: ${reason}`
    : `Cancelled: ${reason}`;

  await tx.query(
    `UPDATE public.purchase_orders
     SET status = 'cancelled', notes = $3, updated_at = NOW()
     WHERE org_id = $1 AND po_id = $2`,
    [orgId, poId, nextNotes],
  );

  const updated = await getPurchaseOrder(tx, orgId, poId);
  return { ok: true, po: updated! };
}

export async function getInventoryDashboard(
  tx: Client,
  orgId: string,
): Promise<InventoryDashboardData> {
  await ensureTenantStarterData(tx, orgId);

  const stock = await listStock(tx, orgId, { lowStockOnly: false, limit: 100 });
  const poAgg = await tx.query<{
    open_count: string | number;
    pending_count: string | number;
    open_spend_cents: string | number;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE status IN ('pending_approval','approved','awaiting_delivery'))::int AS open_count,
       COUNT(*) FILTER (WHERE status = 'pending_approval')::int AS pending_count,
       COALESCE(SUM(total_cents) FILTER (WHERE status IN ('pending_approval','approved','awaiting_delivery')), 0)::bigint AS open_spend_cents
     FROM public.purchase_orders
     WHERE org_id = $1`,
    [orgId],
  );

  const catMap = new Map<
    string,
    { skuCount: number; unitsOnHand: number; valuationCents: number; lowStockCount: number }
  >();

  let totalUnitsOnHand = 0;
  let totalValuationCents = 0;
  let lowStockCount = 0;
  let outOfStockCount = 0;

  for (const item of stock.items) {
    totalUnitsOnHand += item.stockOnHand;
    totalValuationCents += item.stockValueCents;
    if (item.isLowStock) lowStockCount += 1;
    if (item.stockOnHand === 0) outOfStockCount += 1;

    const existing = catMap.get(item.category) ?? {
      skuCount: 0,
      unitsOnHand: 0,
      valuationCents: 0,
      lowStockCount: 0,
    };
    existing.skuCount += 1;
    existing.unitsOnHand += item.stockOnHand;
    existing.valuationCents += item.stockValueCents;
    if (item.isLowStock) existing.lowStockCount += 1;
    catMap.set(item.category, existing);
  }

  const row = poAgg.rows[0];
  return {
    totalSkus: stock.items.length,
    totalUnitsOnHand,
    totalValuationCents,
    lowStockCount,
    outOfStockCount,
    openPoCount: Number(row?.open_count ?? 0),
    pendingApprovalCount: Number(row?.pending_count ?? 0),
    openPoSpendCents: Number(row?.open_spend_cents ?? 0),
    byCategory: Array.from(catMap.entries())
      .map(([category, stats]) => ({ category, ...stats }))
      .sort((a, b) => b.valuationCents - a.valuationCents),
    lowStockAlerts: stock.items.filter((i) => i.isLowStock).slice(0, 10),
  };
}
