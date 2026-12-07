import type { Client } from "pg";
import { z } from "zod";
import { ensureTenantStarterData, forResolvedTenant } from "./db";
import type { TenantContext } from "./tenant";
import { getUserStateStub } from "./user-state";

export const GetSalesKpiOverviewInputSchema = z.object({
  fromDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "fromDate must be YYYY-MM-DD")
    .optional(),
  toDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "toDate must be YYYY-MM-DD")
    .optional(),
  periodLabel: z.string().trim().max(80).optional(),
});

export const GetSalesKpiOverviewOutputSchema = z.object({
  windowLabel: z.string(),
  fromDate: z.string(),
  toDate: z.string(),
  totalOrders: z.number().int(),
  completedRevenueCents: z.number().int(),
  pendingRevenueCents: z.number().int(),
  avgOrderCents: z.number().int(),
  projectedPeriodRevenueCents: z.number().int(),
  topCustomer: z
    .object({ name: z.string(), revenueCents: z.number().int() })
    .nullable(),
  topProduct: z
    .object({ name: z.string(), sku: z.string(), revenueCents: z.number().int() })
    .nullable(),
  highValueThresholdCents: z.number().int(),
  highValueOrderCount: z.number().int(),
  activeDraftItemCount: z.number().int(),
  latestImport: z
    .object({
      importId: z.string(),
      status: z.string(),
      doneRows: z.number().int(),
      totalRows: z.number().int(),
    })
    .nullable(),
  latestReport: z
    .object({
      runId: z.string(),
      fiscalYear: z.number().int(),
      status: z.string(),
      progressPercent: z.number().int(),
    })
    .nullable(),
});

export const GetOperationsOverviewOutputSchema = z.object({
  draft: z.object({
    hasDraft: z.boolean(),
    draftId: z.string().nullable(),
    customerId: z.string().nullable(),
    status: z.string().nullable(),
    items: z.array(
      z.object({
        productId: z.string(),
        quantity: z.number().int(),
      }),
    ),
    expiresAt: z.string().nullable(),
  }),
  recentImports: z.array(
    z.object({
      importId: z.string(),
      status: z.string(),
      doneRows: z.number().int(),
      failedRows: z.number().int(),
      totalRows: z.number().int(),
      createdAt: z.string(),
    }),
  ),
  recentReports: z.array(
    z.object({
      runId: z.string(),
      fiscalYear: z.number().int(),
      status: z.string(),
      progressPercent: z.number().int(),
      currentStep: z.string(),
    }),
  ),
  recentEventsCount: z.number().int(),
});

async function queryKpiMetrics(
  tx: Client,
  orgId: string,
  fromDate: string,
  toDate: string,
) {
  await ensureTenantStarterData(tx, orgId);

  const summaryRes = await tx.query<{
    total_orders: number;
    completed_cents: string;
    pending_cents: string;
    avg_order_cents: number;
  }>(
    `SELECT
       COUNT(*)::int AS total_orders,
       COALESCE(SUM(total_cents) FILTER (WHERE status = 'completed'), 0)::bigint AS completed_cents,
       COALESCE(SUM(total_cents) FILTER (WHERE status = 'pending'), 0)::bigint AS pending_cents,
       COALESCE(ROUND(AVG(total_cents))::int, 0) AS avg_order_cents
     FROM public.orders
     WHERE org_id = $1
       AND status != 'cancelled'
       AND order_date >= $2::date
       AND order_date <= $3::date`,
    [orgId, fromDate, toDate],
  );

  const settingsRes = await tx.query<{ high_value_threshold_cents: number }>(
    `SELECT high_value_threshold_cents
     FROM public.company_settings
     WHERE org_id = $1
     LIMIT 1`,
    [orgId],
  );
  const highValueThresholdCents =
    settingsRes.rows[0]?.high_value_threshold_cents ?? 50_000;

  const hvRes = await tx.query<{ hv_count: number }>(
    `SELECT COUNT(*)::int AS hv_count
     FROM public.orders
     WHERE org_id = $1
       AND status != 'cancelled'
       AND order_date >= $2::date
       AND order_date <= $3::date
       AND total_cents >= $4`,
    [orgId, fromDate, toDate, highValueThresholdCents],
  );

  const topCustRes = await tx.query<{ name: string; rev: string }>(
    `SELECT c.name AS name, SUM(o.total_cents)::bigint AS rev
     FROM public.orders o
     JOIN public.customers c
       ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     WHERE o.org_id = $1
       AND o.status = 'completed'
       AND o.order_date >= $2::date
       AND o.order_date <= $3::date
     GROUP BY c.customer_id, c.name
     ORDER BY rev DESC
     LIMIT 1`,
    [orgId, fromDate, toDate],
  );

  const topProdRes = await tx.query<{ name: string; sku: string; rev: string }>(
    `SELECT p.name AS name, p.sku AS sku, SUM(oi.quantity * oi.unit_price_cents)::bigint AS rev
     FROM public.order_items oi
     JOIN public.orders o
       ON o.org_id = oi.org_id AND o.order_id = oi.order_id
     JOIN public.products p
       ON p.org_id = oi.org_id AND p.product_id = oi.product_id
     WHERE oi.org_id = $1
       AND o.status = 'completed'
       AND o.order_date >= $2::date
       AND o.order_date <= $3::date
     GROUP BY p.product_id, p.name, p.sku
     ORDER BY rev DESC
     LIMIT 1`,
    [orgId, fromDate, toDate],
  );

  const latestImpRes = await tx.query<{
    import_id: string;
    status: string;
    done_rows: number;
    total_rows: number;
  }>(
    `SELECT import_id, status, done_rows, total_rows
     FROM public.imports
     WHERE org_id = $1
     ORDER BY created_at DESC
     LIMIT 1`,
    [orgId],
  );

  const latestRepRes = await tx.query<{
    run_id: string;
    fiscal_year: number;
    status: string;
    progress_percent: number;
  }>(
    `SELECT run_id, fiscal_year, status, progress_percent
     FROM public.sales_reports
     WHERE org_id = $1
     ORDER BY created_at DESC
     LIMIT 1`,
    [orgId],
  );

  const s = summaryRes.rows[0];
  const completedRevenueCents = Number(s?.completed_cents ?? 0);
  const pendingRevenueCents = Number(s?.pending_cents ?? 0);
  const imp = latestImpRes.rows[0];
  const rep = latestRepRes.rows[0];

  return {
    totalOrders: s?.total_orders ?? 0,
    completedRevenueCents,
    pendingRevenueCents,
    avgOrderCents: s?.avg_order_cents ?? 0,
    projectedPeriodRevenueCents: Math.round(
      completedRevenueCents + pendingRevenueCents * 0.75,
    ),
    topCustomer: topCustRes.rows[0]
      ? {
          name: topCustRes.rows[0].name,
          revenueCents: Number(topCustRes.rows[0].rev),
        }
      : null,
    topProduct: topProdRes.rows[0]
      ? {
          name: topProdRes.rows[0].name,
          sku: topProdRes.rows[0].sku,
          revenueCents: Number(topProdRes.rows[0].rev),
        }
      : null,
    highValueThresholdCents,
    highValueOrderCount: hvRes.rows[0]?.hv_count ?? 0,
    latestImport: imp
      ? {
          importId: imp.import_id,
          status: imp.status,
          doneRows: imp.done_rows,
          totalRows: imp.total_rows,
        }
      : null,
    latestReport: rep
      ? {
          runId: rep.run_id,
          fiscalYear: rep.fiscal_year,
          status: rep.status,
          progressPercent: rep.progress_percent,
        }
      : null,
  };
}

/**
 * Aggregates live Neon revenue, forecast run-rate, top drivers, and UserState DO draft count
 * on the server so the KPI card widget stays compact and tenant-isolated.
 */
export async function getSalesKpiOverview(
  env: Env,
  tenant: TenantContext,
  input: z.infer<typeof GetSalesKpiOverviewInputSchema>,
): Promise<z.infer<typeof GetSalesKpiOverviewOutputSchema>> {
  const fromDate = input.fromDate ?? "2026-01-01";
  const toDate = input.toDate ?? "2026-12-31";
  const windowLabel = input.periodLabel ?? "Full Year / Selected Window";

  const [metrics, draft] = await Promise.all([
    forResolvedTenant(env, tenant, (tx) =>
      queryKpiMetrics(tx, tenant.orgId, fromDate, toDate),
    ),
    getUserStateStub(env, tenant).getDraft(),
  ]);

  return {
    windowLabel,
    fromDate,
    toDate,
    ...metrics,
    activeDraftItemCount: draft?.items.length ?? 0,
  };
}

/**
 * Combines Neon bulk CSV import progress, durable sales reports, recent domain events,
 * and the user's private UserState DO draft order into one operations snapshot.
 */
export async function getOperationsOverview(
  env: Env,
  tenant: TenantContext,
): Promise<z.infer<typeof GetOperationsOverviewOutputSchema>> {
  const [dbData, draft] = await Promise.all([
    forResolvedTenant(env, tenant, async (tx) => {
      const [impRes, repRes, evtRes] = await Promise.all([
        tx.query<{
          import_id: string;
          status: string;
          done_rows: number;
          failed_rows: number;
          total_rows: number;
          created_at: Date | string;
        }>(
          `SELECT import_id, status, done_rows, failed_rows, total_rows, created_at
           FROM public.imports
           WHERE org_id = $1
           ORDER BY created_at DESC
           LIMIT 5`,
          [tenant.orgId],
        ),
        tx.query<{
          run_id: string;
          fiscal_year: number;
          status: string;
          progress_percent: number;
          current_step: string;
        }>(
          `SELECT run_id, fiscal_year, status, progress_percent, current_step
           FROM public.sales_reports
           WHERE org_id = $1
           ORDER BY created_at DESC
           LIMIT 5`,
          [tenant.orgId],
        ),
        tx.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM public.domain_events WHERE org_id = $1`,
          [tenant.orgId],
        ),
      ]);

      return {
        recentImports: impRes.rows.map((r) => ({
          importId: r.import_id,
          status: r.status,
          doneRows: r.done_rows,
          failedRows: r.failed_rows,
          totalRows: r.total_rows,
          createdAt:
            r.created_at instanceof Date
              ? r.created_at.toISOString()
              : String(r.created_at),
        })),
        recentReports: repRes.rows.map((r) => ({
          runId: r.run_id,
          fiscalYear: r.fiscal_year,
          status: r.status,
          progressPercent: r.progress_percent,
          currentStep: r.current_step,
        })),
        recentEventsCount: evtRes.rows[0]?.cnt ?? 0,
      };
    }),
    getUserStateStub(env, tenant).getDraft(),
  ]);

  return {
    draft: draft
      ? {
          hasDraft: true,
          draftId: draft.draftId,
          customerId: draft.customerId,
          status: draft.status,
          items: draft.items,
          expiresAt: draft.expiresAt,
        }
      : {
          hasDraft: false,
          draftId: null,
          customerId: null,
          status: null,
          items: [],
          expiresAt: null,
        },
    ...dbData,
  };
}
