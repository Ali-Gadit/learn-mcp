import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { QueryResult } from "pg";
import { z } from "zod";
import { forResolvedTenant } from "./db";
import {
  createTenantEnvelope,
  isOrgAdmin,
  resolveTenantContextFromEnvelope,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant";

export const APPROVAL_EVENT_TYPE = "manager-approval";
const REPORT_PAGE_SIZE = 100;

export interface SalesReportParams {
  envelope: TenantEnvelope;
  runId: string;
  fiscalYear: number;
}

export interface ManagerApprovalPayload {
  approved: boolean;
  approverUserId: string;
  note?: string;
}

export interface SalesReportRunOutput {
  runId: string;
  status: "published" | "rejected" | "refused" | "timed_out";
  published: boolean;
  reason?: string;
}

export const MonthSummarySchema = z.object({
  month: z.string(),
  orderCount: z.number().int(),
  revenueCents: z.number().int(),
});

export const ProductSummarySchema = z.object({
  productId: z.string(),
  sku: z.string(),
  name: z.string(),
  unitsSold: z.number().int(),
  revenueCents: z.number().int(),
});

export const CustomerSummarySchema = z.object({
  customerId: z.string(),
  name: z.string(),
  city: z.string(),
  orderCount: z.number().int(),
  revenueCents: z.number().int(),
});

export const SalesReportSummarySchema = z.object({
  fiscalYear: z.number().int(),
  totalOrders: z.number().int(),
  totalUnitsSold: z.number().int(),
  totalRevenueCents: z.number().int(),
  pagesProcessed: z.number().int(),
  byMonth: z.array(MonthSummarySchema),
  topProducts: z.array(ProductSummarySchema),
  topCustomers: z.array(CustomerSummarySchema),
});

export type SalesReportSummary = z.infer<typeof SalesReportSummarySchema>;

export const StartSalesReportInputSchema = z.object({
  year: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .default(2026)
    .describe("Calendar fiscal year (YYYY) for the year-end sales report."),
});

export const StartSalesReportOutputSchema = z.object({
  runId: z.string(),
  fiscalYear: z.number().int(),
  status: z.string(),
  currentStep: z.string(),
  message: z.string(),
});

export const GetReportStatusInputSchema = z.object({
  runId: z.string().trim().min(1, "runId is required.").max(128),
});

export const GetReportStatusOutputSchema = z.object({
  runId: z.string(),
  fiscalYear: z.number().int(),
  status: z.string(),
  workflowStatus: z.string(),
  currentStep: z.string(),
  finished: z.boolean(),
  approvedByUserId: z.string().nullable(),
  approvalNote: z.string().nullable(),
  errorMessage: z.string().nullable(),
  publishedAt: z.string().nullable(),
  summary: SalesReportSummarySchema.nullable(),
});

export const ApproveReportInputSchema = z.object({
  runId: z.string().trim().min(1, "runId is required.").max(128),
  approved: z
    .boolean()
    .default(true)
    .describe("True to approve and publish the report; false to reject it."),
  note: z
    .string()
    .trim()
    .max(300)
    .optional()
    .describe("Optional approval or rejection note saved in the report audit record."),
});

export const ApproveReportOutputSchema = z.object({
  runId: z.string(),
  approved: z.boolean(),
  workflowStatus: z.string(),
  message: z.string(),
});

async function computePagedYearSummary(
  env: Env,
  tenant: Pick<TenantContext, "orgId" | "tier" | "dbBinding">,
  fiscalYear: number,
): Promise<SalesReportSummary> {
  const startDate = `${fiscalYear}-01-01`;
  const endDate = `${fiscalYear}-12-31`;

  return forResolvedTenant(env, tenant, async (tx) => {
    const byMonth = new Map<string, { month: string; orderCount: number; revenueCents: number }>();
    const byProduct = new Map<
      string,
      { productId: string; sku: string; name: string; unitsSold: number; revenueCents: number }
    >();
    const byCustomer = new Map<
      string,
      { customerId: string; name: string; city: string; orderCount: number; revenueCents: number }
    >();

    let totalOrders = 0;
    let totalUnitsSold = 0;
    let totalRevenueCents = 0;
    let pagesProcessed = 0;
    let lastOrderDate: string | null = null;
    let lastOrderId: string | null = null;

    while (true) {
      interface OrderPageRow {
        order_id: string;
        order_date: string;
        total_cents: number;
        customer_id: string;
        customer_name: string;
        customer_city: string;
      }
      const pageRes: QueryResult<OrderPageRow> = await tx.query<OrderPageRow>(
        `SELECT o.order_id,
                o.order_date::text AS order_date,
                o.total_cents,
                o.customer_id,
                c.name AS customer_name,
                c.city AS customer_city
         FROM public.orders o
         JOIN public.customers c
           ON c.org_id = o.org_id AND c.customer_id = o.customer_id
         WHERE o.org_id = $1
           AND o.status <> 'cancelled'
           AND o.order_date >= $2::date
           AND o.order_date <= $3::date
           AND ($4::text IS NULL OR (o.order_date::text, o.order_id) > ($4::text, $5::text))
         ORDER BY o.order_date ASC, o.order_id ASC
         LIMIT $6`,
        [
          tenant.orgId,
          startDate,
          endDate,
          lastOrderDate,
          lastOrderId,
          REPORT_PAGE_SIZE,
        ],
      );

      if (pageRes.rows.length === 0) {
        break;
      }

      pagesProcessed += 1;
      const orderIds: string[] = [];

      for (const order of pageRes.rows) {
        orderIds.push(order.order_id);
        totalOrders += 1;
        totalRevenueCents += order.total_cents;

        const monthKey = order.order_date.slice(0, 7);
        const existingMonth = byMonth.get(monthKey) ?? {
          month: monthKey,
          orderCount: 0,
          revenueCents: 0,
        };
        existingMonth.orderCount += 1;
        existingMonth.revenueCents += order.total_cents;
        byMonth.set(monthKey, existingMonth);

        const existingCust = byCustomer.get(order.customer_id) ?? {
          customerId: order.customer_id,
          name: order.customer_name,
          city: order.customer_city,
          orderCount: 0,
          revenueCents: 0,
        };
        existingCust.orderCount += 1;
        existingCust.revenueCents += order.total_cents;
        byCustomer.set(order.customer_id, existingCust);
      }

      const itemsRes = await tx.query<{
        product_id: string;
        sku: string;
        product_name: string;
        quantity: number;
        unit_price_cents: number;
      }>(
        `SELECT oi.product_id,
                p.sku,
                p.name AS product_name,
                oi.quantity,
                oi.unit_price_cents
         FROM public.order_items oi
         JOIN public.products p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         WHERE oi.org_id = $1
           AND oi.order_id = ANY($2::text[])`,
        [tenant.orgId, orderIds],
      );

      for (const item of itemsRes.rows) {
        totalUnitsSold += item.quantity;
        const lineRevenue = item.quantity * item.unit_price_cents;
        const existingProd = byProduct.get(item.product_id) ?? {
          productId: item.product_id,
          sku: item.sku,
          name: item.product_name,
          unitsSold: 0,
          revenueCents: 0,
        };
        existingProd.unitsSold += item.quantity;
        existingProd.revenueCents += lineRevenue;
        byProduct.set(item.product_id, existingProd);
      }

      const lastRow = pageRes.rows[pageRes.rows.length - 1]!;
      lastOrderDate = lastRow.order_date;
      lastOrderId = lastRow.order_id;

      if (pageRes.rows.length < REPORT_PAGE_SIZE) {
        break;
      }
    }

    return {
      fiscalYear,
      totalOrders,
      totalUnitsSold,
      totalRevenueCents,
      pagesProcessed,
      byMonth: [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month)),
      topProducts: [...byProduct.values()]
        .sort((a, b) => b.revenueCents - a.revenueCents || b.unitsSold - a.unitsSold)
        .slice(0, 10),
      topCustomers: [...byCustomer.values()]
        .sort((a, b) => b.revenueCents - a.revenueCents || b.orderCount - a.orderCount)
        .slice(0, 10),
    };
  });
}

async function checkLiveMemberRole(
  db: D1Database,
  orgId: string,
  userId: string,
): Promise<string | null> {
  const row = await db
    .prepare("SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1")
    .bind(orgId, userId)
    .first<{ role: string }>();
  return row?.role ?? null;
}

export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<
  Env,
  SalesReportParams
> {
  async run(
    event: Readonly<WorkflowEvent<SalesReportParams>>,
    step: WorkflowStep,
  ): Promise<SalesReportRunOutput> {
    const { envelope, runId, fiscalYear } = event.payload;
    if (!envelope?.orgId || !envelope?.userId || !runId) {
      throw new NonRetryableError("Missing required sales report Workflow parameters.");
    }

    await step.do("initialize-report-run", async () => {
      const { tenant, routing } = await resolveTenantContextFromEnvelope(
        this.env.AUTH_DB,
        envelope,
      );
      if (!tenant) {
        await forResolvedTenant(
          this.env,
          { orgId: envelope.orgId, ...routing },
          async (tx) => {
            await tx.query(
              `INSERT INTO public.sales_reports (
                 org_id, run_id, started_by_user_id, fiscal_year, status, current_step, error_message
               ) VALUES ($1, $2, $3, $4, 'refused', 'authority_refused', $5)
               ON CONFLICT (org_id, run_id) DO UPDATE SET
                 status = 'refused',
                 current_step = 'authority_refused',
                 error_message = EXCLUDED.error_message,
                 updated_at = NOW()`,
              [
                envelope.orgId,
                runId,
                envelope.userId,
                fiscalYear,
                "Starter is no longer an active member of the organization.",
              ],
            );
          },
        );
        throw new NonRetryableError(
          "Starter is no longer an active member of the organization.",
        );
      }

      await forResolvedTenant(this.env, tenant, async (tx) => {
        await tx.query(
          `INSERT INTO public.sales_reports (
             org_id, run_id, started_by_user_id, fiscal_year, status, current_step
           ) VALUES ($1, $2, $3, $4, 'running', 'initialize-report-run')
           ON CONFLICT (org_id, run_id) DO UPDATE SET
             current_step = 'initialize-report-run',
             updated_at = NOW()`,
          [tenant.orgId, runId, tenant.userId, fiscalYear],
        );
      });

      return { initialized: true };
    });

    const summary = await step.do("compute-annual-summary", async () => {
      const { tenant } = await resolveTenantContextFromEnvelope(
        this.env.AUTH_DB,
        envelope,
      );
      if (!tenant) {
        throw new NonRetryableError(
          "Starter lost organization membership before annual computation.",
        );
      }
      return computePagedYearSummary(this.env, tenant, fiscalYear);
    });

    await step.do("save-draft-report", async () => {
      const { tenant } = await resolveTenantContextFromEnvelope(
        this.env.AUTH_DB,
        envelope,
      );
      if (!tenant) {
        throw new NonRetryableError(
          "Starter lost organization membership before saving draft report.",
        );
      }

      await forResolvedTenant(this.env, tenant, async (tx) => {
        await tx.query(
          `UPDATE public.sales_reports
           SET status = 'awaiting_approval',
               current_step = 'awaiting_manager_approval',
               summary_json = $3::jsonb,
               updated_at = NOW()
           WHERE org_id = $1 AND run_id = $2`,
          [tenant.orgId, runId, JSON.stringify(summary)],
        );
      });

      return { savedDraft: true };
    });

    let approvalPayload: ManagerApprovalPayload;
    try {
      const approvalEvent = await step.waitForEvent<ManagerApprovalPayload>(
        "wait-for-manager-approval",
        {
          type: APPROVAL_EVENT_TYPE,
          timeout: "48 hours",
        },
      );
      approvalPayload = approvalEvent.payload;
    } catch (waitErr) {
      const timeoutMsg =
        waitErr instanceof Error ? waitErr.message : "Approval wait timed out.";
      await step.do("record-approval-timeout", async () => {
        const { routing } = await resolveTenantContextFromEnvelope(
          this.env.AUTH_DB,
          envelope,
        );
        await forResolvedTenant(
          this.env,
          { orgId: envelope.orgId, ...routing },
          async (tx) => {
            await tx.query(
              `UPDATE public.sales_reports
               SET status = 'timed_out',
                   current_step = 'timed_out',
                   error_message = $3,
                   updated_at = NOW()
               WHERE org_id = $1 AND run_id = $2`,
              [envelope.orgId, runId, timeoutMsg],
            );
          },
        );
      });
      return {
        runId,
        status: "timed_out",
        published: false,
        reason: timeoutMsg,
      };
    }

    return step.do("verify-authority-and-publish", async () => {
      const { tenant: starterTenant, routing } = await resolveTenantContextFromEnvelope(
        this.env.AUTH_DB,
        envelope,
      );

      const approverUserId = approvalPayload?.approverUserId ?? "";
      const approverRole = approverUserId
        ? await checkLiveMemberRole(this.env.AUTH_DB, envelope.orgId, approverUserId)
        : null;
      const approvalNote = approvalPayload?.note?.trim() || null;

      if (!starterTenant) {
        const reason =
          "Refused to publish: report starter is no longer an active company member.";
        await forResolvedTenant(
          this.env,
          { orgId: envelope.orgId, ...routing },
          async (tx) => {
            await tx.query(
              `UPDATE public.sales_reports
               SET status = 'refused',
                   current_step = 'authority_refused',
                   approved_by_user_id = $3,
                   approval_note = $4,
                   error_message = $5,
                   published_at = NULL,
                   updated_at = NOW()
               WHERE org_id = $1 AND run_id = $2`,
              [envelope.orgId, runId, approverUserId || null, approvalNote, reason],
            );
          },
        );
        return { runId, status: "refused", published: false, reason };
      }

      if (!approverRole || !isOrgAdmin(approverRole)) {
        const reason =
          "Refused to publish: approver is no longer an active company admin or owner.";
        await forResolvedTenant(this.env, starterTenant, async (tx) => {
          await tx.query(
            `UPDATE public.sales_reports
             SET status = 'refused',
                 current_step = 'authority_refused',
                 approved_by_user_id = $3,
                 approval_note = $4,
                 error_message = $5,
                 published_at = NULL,
                 updated_at = NOW()
             WHERE org_id = $1 AND run_id = $2`,
            [
              starterTenant.orgId,
              runId,
              approverUserId || null,
              approvalNote,
              reason,
            ],
          );
        });
        return { runId, status: "refused", published: false, reason };
      }

      if (!approvalPayload.approved) {
        const reason = approvalNote ?? "Sales report was rejected by manager.";
        await forResolvedTenant(this.env, starterTenant, async (tx) => {
          await tx.query(
            `UPDATE public.sales_reports
             SET status = 'rejected',
                 current_step = 'rejected',
                 approved_by_user_id = $3,
                 approval_note = $4,
                 error_message = $5,
                 published_at = NULL,
                 updated_at = NOW()
             WHERE org_id = $1 AND run_id = $2`,
            [
              starterTenant.orgId,
              runId,
              approverUserId,
              approvalNote,
              reason,
            ],
          );
        });
        return { runId, status: "rejected", published: false, reason };
      }

      await forResolvedTenant(this.env, starterTenant, async (tx) => {
        await tx.query(
          `UPDATE public.sales_reports
           SET status = 'published',
               current_step = 'published',
               approved_by_user_id = $3,
               approval_note = $4,
               error_message = NULL,
               published_at = COALESCE(published_at, NOW()),
               updated_at = NOW()
           WHERE org_id = $1 AND run_id = $2`,
          [starterTenant.orgId, runId, approverUserId, approvalNote],
        );
      });

      return { runId, status: "published", published: true };
    });
  }
}

export async function startSalesReport(
  env: Env,
  tenant: TenantContext,
  fiscalYear: number,
): Promise<
  | {
      ok: true;
      result: z.infer<typeof StartSalesReportOutputSchema>;
    }
  | { ok: false; error: string }
> {
  const runId = `rep-${crypto.randomUUID().slice(0, 12)}`;
  const envelope = createTenantEnvelope(tenant, runId);

  await forResolvedTenant(env, tenant, async (tx) => {
    await tx.query(
      `INSERT INTO public.sales_reports (
         org_id, run_id, started_by_user_id, fiscal_year, status, current_step
       ) VALUES ($1, $2, $3, $4, 'running', 'queued')`,
      [tenant.orgId, runId, tenant.userId, fiscalYear],
    );
  });

  try {
    await env.SALES_REPORT_WORKFLOW.create({
      id: runId,
      params: {
        envelope,
        runId,
        fiscalYear,
      },
    });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to start Workflow run.";
    await forResolvedTenant(env, tenant, async (tx) => {
      await tx.query(
        `UPDATE public.sales_reports
         SET status = 'failed',
             current_step = 'failed',
             error_message = $3,
             updated_at = NOW()
         WHERE org_id = $1 AND run_id = $2`,
        [tenant.orgId, runId, message],
      );
    }).catch(() => {});
    return { ok: false, error: message };
  }

  return {
    ok: true,
    result: {
      runId,
      fiscalYear,
      status: "running",
      currentStep: "queued",
      message: `Started year-end sales report ${runId} for fiscal year ${fiscalYear}. Poll with get_report_status(runId="${runId}").`,
    },
  };
}

export async function getReportStatus(
  env: Env,
  tenant: TenantContext,
  runId: string,
): Promise<
  | {
      ok: true;
      result: z.infer<typeof GetReportStatusOutputSchema>;
    }
  | { ok: false; error: string }
> {
  const row = await forResolvedTenant(env, tenant, async (tx) => {
    const res = await tx.query<{
      run_id: string;
      fiscal_year: number;
      status: string;
      current_step: string;
      summary_json: SalesReportSummary | null;
      approved_by_user_id: string | null;
      approval_note: string | null;
      error_message: string | null;
      published_at: Date | string | null;
    }>(
      `SELECT run_id,
              fiscal_year,
              status,
              current_step,
              summary_json,
              approved_by_user_id,
              approval_note,
              error_message,
              published_at
       FROM public.sales_reports
       WHERE org_id = $1 AND run_id = $2
       LIMIT 1`,
      [tenant.orgId, runId],
    );
    return res.rows[0] ?? null;
  });

  if (!row) {
    return {
      ok: false,
      error: `Report run '${runId}' was not found for your current organization.`,
    };
  }

  let workflowStatus = "unknown";
  let workflowError: string | null = null;
  try {
    const instance = await env.SALES_REPORT_WORKFLOW.get(runId);
    const liveStatus = await instance.status();
    workflowStatus = liveStatus.status;
    if (liveStatus.error?.message) {
      workflowError = liveStatus.error.message;
    }
  } catch {
    // Keep database state authoritative if runtime instance status is expired/unavailable.
  }

  const finishedStatuses = new Set(["published", "rejected", "refused", "timed_out", "failed"]);
  const finished =
    finishedStatuses.has(row.status) ||
    workflowStatus === "complete" ||
    workflowStatus === "errored" ||
    workflowStatus === "terminated";

  const publishedAt =
    row.published_at instanceof Date
      ? row.published_at.toISOString()
      : row.published_at
        ? String(row.published_at)
        : null;

  const includeSummary =
    row.summary_json &&
    (row.status === "awaiting_approval" || row.status === "published" || row.status === "rejected" || row.status === "refused");

  return {
    ok: true,
    result: {
      runId: row.run_id,
      fiscalYear: row.fiscal_year,
      status: row.status,
      workflowStatus,
      currentStep: row.current_step,
      finished,
      approvedByUserId: row.approved_by_user_id,
      approvalNote: row.approval_note,
      errorMessage: row.error_message ?? workflowError,
      publishedAt,
      summary: includeSummary ? row.summary_json : null,
    },
  };
}

export async function approveSalesReport(
  env: Env,
  tenant: TenantContext,
  runId: string,
  approved: boolean,
  note?: string,
): Promise<
  | {
      ok: true;
      result: z.infer<typeof ApproveReportOutputSchema>;
    }
  | { ok: false; error: string }
> {
  if (!isOrgAdmin(tenant.role)) {
    return {
      ok: false,
      error: `403 Forbidden: role '${tenant.role}' is not permitted to approve sales reports. Only an admin or owner can approve.`,
    };
  }

  const row = await forResolvedTenant(env, tenant, async (tx) => {
    const res = await tx.query<{ status: string }>(
      `SELECT status
       FROM public.sales_reports
       WHERE org_id = $1 AND run_id = $2
       LIMIT 1`,
      [tenant.orgId, runId],
    );
    return res.rows[0] ?? null;
  });

  if (!row) {
    return {
      ok: false,
      error: `Report run '${runId}' was not found for your current organization.`,
    };
  }

  if (row.status !== "awaiting_approval" && row.status !== "running") {
    return {
      ok: false,
      error: `Report '${runId}' is already in terminal state '${row.status}' and cannot be ${approved ? "approved" : "rejected"}.`,
    };
  }

  const instance = await env.SALES_REPORT_WORKFLOW.get(runId);
  await instance.sendEvent({
    type: APPROVAL_EVENT_TYPE,
    payload: {
      approved,
      approverUserId: tenant.userId,
      ...(note ? { note } : {}),
    } satisfies ManagerApprovalPayload,
  });

  const live = await instance.status().catch(() => ({ status: "waiting" }));
  return {
    ok: true,
    result: {
      runId,
      approved,
      workflowStatus: live.status,
      message: approved
        ? `Sent manager approval for report ${runId}. Check get_report_status(runId="${runId}") to confirm publication.`
        : `Sent rejection for report ${runId}.`,
    },
  };
}
