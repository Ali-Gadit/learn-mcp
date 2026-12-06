import type { Client } from "pg";
import { z } from "zod";
import { ensureTenantStarterData } from "./db";
import {
  recordOrderCreatedEventsInTx,
  type RecordedOutboxEvent,
} from "./events";

export const CancelOrderInputSchema = z.object({
  orderId: z
    .string()
    .trim()
    .regex(/^ord-[a-z0-9-]+$/i, "Provide a valid orderId (e.g. ord-1001)."),
  confirmationToken: z
    .string()
    .trim()
    .min(10)
    .max(2000)
    .optional()
    .describe("HMAC-sealed confirmation token returned on the first call."),
  confirmText: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe("Exact orderId typed by the user to confirm cancellation."),
});

export const CancelOrderOutputSchema = z.object({
  confirmationRequired: z.boolean(),
  confirmationToken: z.string().nullable(),
  expectedPhrase: z.string().nullable(),
  elicitation: z.record(z.string(), z.unknown()).nullable(),
  cancelled: z.boolean(),
  orderId: z.string(),
  status: z.string(),
  message: z.string(),
});

export interface CreatedOrder {
  orderId: string;
  customerId: string;
  customerName: string;
  orderDate: string;
  status: string;
  totalCents: number;
  items: Array<{
    lineNumber: number;
    productId: string;
    productName: string;
    quantity: number;
    unitPriceCents: number;
  }>;
}

export const OrderStatusSchema = z.enum(["pending", "completed", "cancelled"]);
export type OrderStatus = z.infer<typeof OrderStatusSchema>;

export const SummaryGroupBySchema = z.enum(["month", "product", "customer"]);
export type SummaryGroupBy = z.infer<typeof SummaryGroupBySchema>;

export const ListOrdersFilterSchema = z.object({
  fromDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format.")
    .optional(),
  toDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format.")
    .optional(),
  customerId: z.string().trim().min(1).max(100).optional(),
  productId: z.string().trim().min(1).max(100).optional(),
  status: OrderStatusSchema.optional(),
  limit: z.number().int().min(1).max(20).default(10),
  cursor: z.string().min(1).max(300).optional(),
});

export const CreateOrderInputSchema = z.object({
  customerId: z
    .string()
    .trim()
    .min(1, "customerId is required.")
    .max(100),
  orderDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format.")
    .optional(),
  status: z.enum(["pending", "completed"]).default("completed"),
  items: z
    .array(
      z.object({
        productId: z.string().trim().min(1).max(100),
        quantity: z.number().int().min(1).max(10000),
      }),
    )
    .min(1, "At least one order line item is required.")
    .max(25, "Maximum 25 line items per order."),
});

interface OrderCursor {
  orderDate: string;
  orderId: string;
}

function encodeCursor(c: OrderCursor): string {
  return btoa(JSON.stringify(c));
}

function decodeCursor(raw?: string): OrderCursor | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(atob(raw)) as Partial<OrderCursor>;
    if (
      typeof parsed.orderDate === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(parsed.orderDate) &&
      typeof parsed.orderId === "string" &&
      parsed.orderId.length > 0
    ) {
      return { orderDate: parsed.orderDate, orderId: parsed.orderId };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Audited query templates used by query-audit tests to prove every tool query
 * explicitly filters by `org_id` in addition to PostgreSQL Forced RLS.
 */
export const SALES_QUERY_AUDIT_TEMPLATES = {
  listOrdersBase: `
    SELECT o.order_id, o.order_date::text AS order_date, o.status, o.total_cents,
           c.customer_id, c.name AS customer_name, c.city,
           COUNT(oi.line_number)::int AS line_count
    FROM orders o
    JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE o.org_id = $1
  `,
  summaryByMonth: `
    SELECT TO_CHAR(o.order_date, 'YYYY-MM') AS bucket,
           COUNT(*)::int AS order_count,
           SUM(o.total_cents)::int AS revenue_cents
    FROM orders o
    WHERE o.org_id = $1 AND o.status <> 'cancelled'
  `,
  summaryByProduct: `
    SELECT p.product_id AS bucket_id, p.name AS bucket,
           SUM(oi.quantity)::int AS units_sold,
           SUM(oi.quantity * oi.unit_price_cents)::int AS revenue_cents
    FROM order_items oi
    JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
    JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
    WHERE oi.org_id = $1 AND o.status <> 'cancelled'
  `,
  summaryByCustomer: `
    SELECT c.customer_id AS bucket_id, c.name AS bucket, c.city,
           COUNT(o.order_id)::int AS order_count,
           SUM(o.total_cents)::int AS revenue_cents
    FROM customers c
    JOIN orders o ON o.org_id = c.org_id AND o.customer_id = c.customer_id
    WHERE c.org_id = $1 AND o.status <> 'cancelled'
  `,
  createOrderCustomerCheck: `
    SELECT customer_id, name, city FROM customers WHERE org_id = $1 AND customer_id = $2
  `,
  createOrderProductsFetch: `
    SELECT product_id, name, current_price_cents, active
    FROM products WHERE org_id = $1 AND product_id = ANY($2)
  `,
  createOrderInsertHeader: `
    INSERT INTO orders (org_id, order_id, customer_id, order_date, status, total_cents, draft_id, import_id, import_row_number)
    VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, $9)
  `,
  createOrderInsertLine: `
    INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price_cents)
    VALUES ($1, $2, $3, $4, $5, $6)
  `,
} as const;

export async function listOrders(
  tx: Client,
  orgId: string,
  filters: z.infer<typeof ListOrdersFilterSchema>,
) {
  await ensureTenantStarterData(tx, orgId);

  const cursor = decodeCursor(filters.cursor);
  if (filters.cursor && !cursor) {
    return { ok: false as const, error: "Invalid pagination cursor." };
  }

  const params: Array<string | number> = [orgId];
  const conditions: string[] = ["o.org_id = $1"];

  if (filters.fromDate) {
    params.push(filters.fromDate);
    conditions.push(`o.order_date >= $${params.length}::date`);
  }
  if (filters.toDate) {
    params.push(filters.toDate);
    conditions.push(`o.order_date <= $${params.length}::date`);
  }
  if (filters.customerId) {
    params.push(filters.customerId);
    conditions.push(`o.customer_id = $${params.length}`);
  }
  if (filters.status) {
    params.push(filters.status);
    conditions.push(`o.status = $${params.length}`);
  }
  if (filters.productId) {
    params.push(filters.productId);
    conditions.push(
      `EXISTS (SELECT 1 FROM order_items pfilter WHERE pfilter.org_id = o.org_id AND pfilter.order_id = o.order_id AND pfilter.product_id = $${params.length})`,
    );
  }
  if (cursor) {
    params.push(cursor.orderDate, cursor.orderId);
    conditions.push(
      `(o.order_date, o.order_id) < ($${params.length - 1}::date, $${params.length})`,
    );
  }

  const fetchLimit = filters.limit + 1;
  params.push(fetchLimit);

  const sql = `
    SELECT o.order_id, o.order_date::text AS order_date, o.status, o.total_cents,
           c.customer_id, c.name AS customer_name, c.city,
           COUNT(oi.line_number)::int AS line_count
    FROM orders o
    JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
    LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE ${conditions.join(" AND ")}
    GROUP BY o.order_id, o.order_date, o.status, o.total_cents, c.customer_id, c.name, c.city
    ORDER BY o.order_date DESC, o.order_id DESC
    LIMIT $${params.length}
  `;

  const res = await tx.query<{
    order_id: string;
    order_date: string;
    status: string;
    total_cents: number;
    customer_id: string;
    customer_name: string;
    city: string;
    line_count: number;
  }>(sql, params);

  const hasMore = res.rows.length > filters.limit;
  const pageRows = hasMore ? res.rows.slice(0, filters.limit) : res.rows;
  const last = pageRows[pageRows.length - 1];

  return {
    ok: true as const,
    orders: pageRows,
    nextCursor:
      hasMore && last
        ? encodeCursor({ orderDate: last.order_date, orderId: last.order_id })
        : null,
  };
}

export async function getSalesSummary(
  tx: Client,
  orgId: string,
  opts: {
    groupBy: SummaryGroupBy;
    fromDate?: string;
    toDate?: string;
  },
) {
  await ensureTenantStarterData(tx, orgId);

  const params: Array<string> = [orgId];
  const dateFilters: string[] = [];
  if (opts.fromDate) {
    params.push(opts.fromDate);
    dateFilters.push(`o.order_date >= $${params.length}::date`);
  }
  if (opts.toDate) {
    params.push(opts.toDate);
    dateFilters.push(`o.order_date <= $${params.length}::date`);
  }
  const extraWhere =
    dateFilters.length > 0 ? ` AND ${dateFilters.join(" AND ")}` : "";

  if (opts.groupBy === "month") {
    const res = await tx.query<Record<string, string | number>>(
      `${SALES_QUERY_AUDIT_TEMPLATES.summaryByMonth} ${extraWhere}
       GROUP BY 1
       ORDER BY 1 ASC`,
      params,
    );
    return { groupBy: opts.groupBy, rows: res.rows };
  }

  if (opts.groupBy === "product") {
    const res = await tx.query<Record<string, string | number>>(
      `${SALES_QUERY_AUDIT_TEMPLATES.summaryByProduct} ${extraWhere}
       GROUP BY p.product_id, p.name
       ORDER BY revenue_cents DESC, p.product_id ASC`,
      params,
    );
    return { groupBy: opts.groupBy, rows: res.rows };
  }

  const res = await tx.query<Record<string, string | number>>(
    `${SALES_QUERY_AUDIT_TEMPLATES.summaryByCustomer} ${extraWhere}
     GROUP BY c.customer_id, c.name, c.city
     ORDER BY revenue_cents DESC, c.customer_id ASC`,
    params,
  );
  return { groupBy: opts.groupBy, rows: res.rows };
}

export async function createOrder(
  tx: Client,
  orgId: string,
  input: z.infer<typeof CreateOrderInputSchema>,
  options?: {
    draftId?: string;
    importRef?: { importId: string; rowNumber: number };
  },
): Promise<
  | {
      ok: true;
      idempotentReplay?: boolean;
      order: CreatedOrder;
      events?: RecordedOutboxEvent[];
    }
  | { ok: false; error: string }
> {
  await ensureTenantStarterData(tx, orgId);

  if (options?.importRef) {
    const existingImpRes = await tx.query<{
      order_id: string;
      customer_id: string;
      customer_name: string;
      order_date: string;
      status: string;
      total_cents: number;
    }>(
      `SELECT o.order_id, o.customer_id, c.name AS customer_name,
              o.order_date::text AS order_date, o.status, o.total_cents
       FROM orders o
       JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       WHERE o.org_id = $1 AND o.import_id = $2 AND o.import_row_number = $3
       LIMIT 1`,
      [orgId, options.importRef.importId, options.importRef.rowNumber],
    );
    const existingOrder = existingImpRes.rows[0];
    if (existingOrder) {
      const itemRes = await tx.query<{
        line_number: number;
        product_id: string;
        product_name: string;
        quantity: number;
        unit_price_cents: number;
      }>(
        `SELECT oi.line_number, oi.product_id, p.name AS product_name,
                oi.quantity, oi.unit_price_cents
         FROM order_items oi
         JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         WHERE oi.org_id = $1 AND oi.order_id = $2
         ORDER BY oi.line_number ASC`,
        [orgId, existingOrder.order_id],
      );
      return {
        ok: true,
        idempotentReplay: true,
        order: {
          orderId: existingOrder.order_id,
          customerId: existingOrder.customer_id,
          customerName: existingOrder.customer_name,
          orderDate: existingOrder.order_date,
          status: existingOrder.status,
          totalCents: existingOrder.total_cents,
          items: itemRes.rows.map((r) => ({
            lineNumber: r.line_number,
            productId: r.product_id,
            productName: r.product_name,
            quantity: r.quantity,
            unitPriceCents: r.unit_price_cents,
          })),
        },
      };
    }
  }

  if (options?.draftId) {
    const existingRes = await tx.query<{
      order_id: string;
      customer_id: string;
      customer_name: string;
      order_date: string;
      status: string;
      total_cents: number;
    }>(
      `SELECT o.order_id, o.customer_id, c.name AS customer_name,
              o.order_date::text AS order_date, o.status, o.total_cents
       FROM orders o
       JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       WHERE o.org_id = $1 AND o.draft_id = $2
       LIMIT 1`,
      [orgId, options.draftId],
    );
    const existingOrder = existingRes.rows[0];
    if (existingOrder) {
      const itemRes = await tx.query<{
        line_number: number;
        product_id: string;
        product_name: string;
        quantity: number;
        unit_price_cents: number;
      }>(
        `SELECT oi.line_number, oi.product_id, p.name AS product_name,
                oi.quantity, oi.unit_price_cents
         FROM order_items oi
         JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         WHERE oi.org_id = $1 AND oi.order_id = $2
         ORDER BY oi.line_number ASC`,
        [orgId, existingOrder.order_id],
      );
      return {
        ok: true,
        idempotentReplay: true,
        order: {
          orderId: existingOrder.order_id,
          customerId: existingOrder.customer_id,
          customerName: existingOrder.customer_name,
          orderDate: existingOrder.order_date,
          status: existingOrder.status,
          totalCents: existingOrder.total_cents,
          items: itemRes.rows.map((r) => ({
            lineNumber: r.line_number,
            productId: r.product_id,
            productName: r.product_name,
            quantity: r.quantity,
            unitPriceCents: r.unit_price_cents,
          })),
        },
      };
    }
  }

  // Merge duplicate product lines cleanly so line_number & product totals stay consistent.
  const mergedQuantities = new Map<string, number>();
  for (const item of input.items) {
    mergedQuantities.set(
      item.productId,
      (mergedQuantities.get(item.productId) ?? 0) + item.quantity,
    );
  }
  const uniqueProductIds = Array.from(mergedQuantities.keys());

  // 1. Verify customer belongs to this tenant (identical message if missing or foreign).
  const custRes = await tx.query<{
    customer_id: string;
    name: string;
    city: string;
  }>(SALES_QUERY_AUDIT_TEMPLATES.createOrderCustomerCheck, [
    orgId,
    input.customerId,
  ]);
  const customer = custRes.rows[0];
  if (!customer) {
    return { ok: false, error: `Customer not found: ${input.customerId}` };
  }

  // 2. Fetch active product prices for this tenant (identical message if missing or foreign).
  const prodRes = await tx.query<{
    product_id: string;
    name: string;
    current_price_cents: number;
    active: boolean;
  }>(SALES_QUERY_AUDIT_TEMPLATES.createOrderProductsFetch, [
    orgId,
    uniqueProductIds,
  ]);
  const productMap = new Map(prodRes.rows.map((p) => [p.product_id, p]));

  for (const pid of uniqueProductIds) {
    const prod = productMap.get(pid);
    if (!prod || !prod.active) {
      return { ok: false, error: `Product not found: ${pid}` };
    }
  }

  const orderId = `ord-${crypto.randomUUID().slice(0, 8)}`;
  const orderDate = input.orderDate ?? new Date().toISOString().slice(0, 10);

  let totalCents = 0;
  const lineItems = uniqueProductIds.map((pid, idx) => {
    const prod = productMap.get(pid)!;
    const quantity = mergedQuantities.get(pid)!;
    const unitPriceCents = prod.current_price_cents;
    totalCents += quantity * unitPriceCents;
    return {
      lineNumber: idx + 1,
      productId: pid,
      productName: prod.name,
      quantity,
      unitPriceCents,
    };
  });

  // 3. Insert header + lines atomically inside the caller's forTenant transaction.
  await tx.query(SALES_QUERY_AUDIT_TEMPLATES.createOrderInsertHeader, [
    orgId,
    orderId,
    customer.customer_id,
    orderDate,
    input.status,
    totalCents,
    options?.draftId ?? null,
    options?.importRef?.importId ?? null,
    options?.importRef?.rowNumber ?? null,
  ]);

  for (const line of lineItems) {
    await tx.query(SALES_QUERY_AUDIT_TEMPLATES.createOrderInsertLine, [
      orgId,
      orderId,
      line.lineNumber,
      line.productId,
      line.quantity,
      line.unitPriceCents,
    ]);
  }

  const order: CreatedOrder = {
    orderId,
    customerId: customer.customer_id,
    customerName: customer.name,
    orderDate,
    status: input.status,
    totalCents,
    items: lineItems,
  };

  // Write domain_events + event_outbox inside the exact same Postgres transaction as the order.
  const events = await recordOrderCreatedEventsInTx(tx, orgId, order);

  return {
    ok: true,
    order,
    events,
  };
}

export async function cancelOrder(
  tx: Client,
  orgId: string,
  orderId: string,
): Promise<
  | {
      ok: true;
      orderId: string;
      customerName: string;
      totalCents: number;
      status: string;
      alreadyCancelled: boolean;
    }
  | { ok: false; error: string }
> {
  const existing = await tx.query<{
    order_id: string;
    status: string;
    total_cents: number;
    customer_name: string;
  }>(
    `SELECT o.order_id, o.status, o.total_cents, c.name AS customer_name
     FROM orders o
     JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     WHERE o.org_id = $1 AND o.order_id = $2
     LIMIT 1`,
    [orgId, orderId],
  );
  const row = existing.rows[0];
  if (!row) {
    return { ok: false, error: `Order not found: ${orderId}` };
  }
  if (row.status === "cancelled") {
    return {
      ok: true,
      orderId: row.order_id,
      customerName: row.customer_name,
      totalCents: row.total_cents,
      status: "cancelled",
      alreadyCancelled: true,
    };
  }

  await tx.query(
    `UPDATE orders
     SET status = 'cancelled'
     WHERE org_id = $1 AND order_id = $2`,
    [orgId, orderId],
  );

  return {
    ok: true,
    orderId: row.order_id,
    customerName: row.customer_name,
    totalCents: row.total_cents,
    status: "cancelled",
    alreadyCancelled: false,
  };
}

export async function listReferenceCatalog(tx: Client, orgId: string) {
  await ensureTenantStarterData(tx, orgId);

  const custRes = await tx.query<{
    customer_id: string;
    name: string;
    city: string;
  }>(
    "SELECT customer_id, name, city FROM customers WHERE org_id = $1 ORDER BY name ASC",
    [orgId],
  );
  const prodRes = await tx.query<{
    product_id: string;
    sku: string;
    name: string;
    current_price_cents: number;
  }>(
    "SELECT product_id, sku, name, current_price_cents FROM products WHERE org_id = $1 AND active = true ORDER BY name ASC",
    [orgId],
  );
  return {
    customers: custRes.rows,
    products: prodRes.rows,
  };
}
