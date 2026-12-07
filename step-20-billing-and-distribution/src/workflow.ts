import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { QueryResult } from "pg";
import { z } from "zod";
import {
  consumeMonthlyReportQuota,
  getCompanyBillingRecord,
  resolveDirectoryMode,
} from "./billing";
import { forResolvedTenant } from "./db";
import { withObservedSpan } from "./observability";
import {
  createTenantEnvelope,
  isOrgAdmin,
  resolveTenantContextFromEnvelope,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant";

export const APPROVAL_EVENT_TYPE = "manager-approval";
export const LARGE_REPORT_CONFIRM_EVENT = "large-report-confirm";
const REPORT_PAGE_SIZE = 100;
const LARGE_REPORT_THRESHOLD_MONTHS = 12;

export interface SalesReportParams {
  envelope: TenantEnvelope;
  runId: string;
  fiscalYear: number;
  fromDate: string;
  toDate: string;
  monthsSpan: number;
  requireManagerApproval: boolean;
}

export interface ManagerApprovalPayload {
  approved: boolean;
  approverUserId: string;
  note?: string;
}

export interface LargeReportConfirmPayload {
  confirm: boolean;
  responderUserId: string;
  note?: string;
}

export interface SalesReportRunOutput {
  runId: string;
  status: "published" | "rejected" | "refused" | "cancelled" | "timed_out";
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
  fromDate: z.string(),
  toDate: z.string(),
  monthsSpan: z.number().int(),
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
    .optional()
    .describe("Calendar fiscal year (YYYY). Defaults to 2026 when fromDate/toDate are omitted."),
  fromDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format.")
    .optional()
    .describe("Optional inclusive start date (YYYY-MM-DD) for custom or multi-year reports."),
  toDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format.")
    .optional()
    .describe("Optional inclusive end date (YYYY-MM-DD). Spans > 12 months pause in input_required."),
});

export const GenerateSalesReportInputSchema = StartSalesReportInputSchema.extend({
  requireManagerApproval: z
    .boolean()
    .default(false)
    .describe("Set true to also pause for manager approve_report confirmation before publishing."),
});

export const StartSalesReportOutputSchema = z.object({
  taskId: z.string(),
  runId: z.string(),
  fiscalYear: z.number().int(),
  fromDate: z.string(),
  toDate: z.string(),
  monthsSpan: z.number().int(),
  status: z.string(),
  taskStatus: z.string(),
  currentStep: z.string(),
  progressPercent: z.number().int(),
  statusMessage: z.string(),
  message: z.string(),
});

export const GetReportStatusInputSchema = z.object({
  runId: z.string().trim().min(1, "runId is required.").max(128),
});

export const GetReportStatusOutputSchema = z.object({
  taskId: z.string(),
  runId: z.string(),
  fiscalYear: z.number().int(),
  fromDate: z.string().nullable(),
  toDate: z.string().nullable(),
  monthsSpan: z.number().int(),
  status: z.string(),
  taskStatus: z.string(),
  workflowStatus: z.string(),
  currentStep: z.string(),
  progressPercent: z.number().int(),
  statusMessage: z.string().nullable(),
  finished: z.boolean(),
  approvedByUserId: z.string().nullable(),
  approvalNote: z.string().nullable(),
  errorMessage: z.string().nullable(),
  publishedAt: z.string().nullable(),
  inputRequiredPayload: z.record(z.string(), z.unknown()).nullable(),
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

export function resolveReportRange(input: {
  year?: number;
  fromDate?: string;
  toDate?: string;
}):
  | {
      ok: true;
      fiscalYear: number;
      fromDate: string;
      toDate: string;
      monthsSpan: number;
    }
  | { ok: false; error: string } {
  if ((input.fromDate && !input.toDate) || (!input.fromDate && input.toDate)) {
    return {
      ok: false,
      error: "Provide both fromDate and toDate, or omit both and pass year.",
    };
  }

  if (input.fromDate && input.toDate) {
    if (input.fromDate > input.toDate) {
      return { ok: false, error: "fromDate must be on or before toDate." };
    }
    const [fromY, fromM] = input.fromDate.split("-").map(Number);
    const [toY, toM] = input.toDate.split("-").map(Number);
    if (!fromY || !fromM || !toY || !toM || fromM < 1 || fromM > 12 || toM < 1 || toM > 12) {
      return { ok: false, error: "Invalid calendar date in fromDate/toDate." };
    }
    const monthsSpan = (toY - fromY) * 12 + (toM - fromM) + 1;
    if (monthsSpan > 60) {
      return { ok: false, error: "Report range cannot exceed 60 months." };
    }
    return {
      ok: true,
      fiscalYear: toY,
      fromDate: input.fromDate,
      toDate: input.toDate,
      monthsSpan,
    };
  }

  const fiscalYear = input.year ?? 2026;
  return {
    ok: true,
    fiscalYear,
    fromDate: `${fiscalYear}-01-01`,
    toDate: `${fiscalYear}-12-31`,
    monthsSpan: 12,
  };
}

export function mapDbStatusToMcpTaskStatus(
  dbStatus: string,
): "working" | "input_required" | "completed" | "failed" | "cancelled" {
  switch (dbStatus) {
    case "running":
      return "working";
    case "awaiting_input":
    case "awaiting_approval":
      return "input_required";
    case "published":
      return "completed";
    case "cancelled":
      return "cancelled";
    default:
      return "failed";
  }
}

async function computePagedRangeSummary(
  env: Env,
  tenant: Pick<TenantContext, "orgId" | "tier" | "dbBinding">,
  range: { fiscalYear: number; fromDate: string; toDate: string; monthsSpan: number },
): Promise<SalesReportSummary> {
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
          range.fromDate,
          range.toDate,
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
      fiscalYear: range.fiscalYear,
      fromDate: range.fromDate,
      toDate: range.toDate,
      monthsSpan: range.monthsSpan,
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

export async function checkLiveMemberRole(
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
    const {
      envelope,
      runId,
      fiscalYear,
      fromDate,
      toDate,
      monthsSpan,
      requireManagerApproval,
    } = event.payload;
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
                 org_id, run_id, started_by_user_id, fiscal_year, from_date, to_date, months_span,
                 status, current_step, progress_percent, status_message, error_message
               ) VALUES ($1, $2, $3, $4, $5::date, $6::date, $7, 'cancelled', 'cancelled', 100, $8, $8)
               ON CONFLICT (org_id, run_id) DO UPDATE SET
                 status = 'cancelled',
                 current_step = 'cancelled',
                 status_message = EXCLUDED.status_message,
                 error_message = EXCLUDED.error_message,
                 updated_at = NOW()`,
              [
                envelope.orgId,
                runId,
                envelope.userId,
                fiscalYear,
                fromDate,
                toDate,
                monthsSpan,
                "Task cancelled: report starter is no longer an active member of this organization.",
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
             org_id, run_id, started_by_user_id, fiscal_year, from_date, to_date, months_span,
             status, current_step, progress_percent, status_message
           ) VALUES ($1, $2, $3, $4, $5::date, $6::date, $7, 'running', 'initialize-report-run', 10, $8)
           ON CONFLICT (org_id, run_id) DO UPDATE SET
             current_step = 'initialize-report-run',
             progress_percent = GREATEST(public.sales_reports.progress_percent, 10),
             status_message = EXCLUDED.status_message,
             updated_at = NOW()`,
          [
            tenant.orgId,
            runId,
            tenant.userId,
            fiscalYear,
            fromDate,
            toDate,
            monthsSpan,
            `Initialized ${monthsSpan}-month report (${fromDate} to ${toDate})`,
          ],
        );
      });

      return { initialized: true };
    });

    if (monthsSpan > LARGE_REPORT_THRESHOLD_MONTHS) {
      await step.do("request-large-report-confirmation", async () => {
        const { tenant } = await resolveTenantContextFromEnvelope(
          this.env.AUTH_DB,
          envelope,
        );
        if (!tenant) {
          throw new NonRetryableError(
            "Starter lost organization membership before large-report confirmation.",
          );
        }

        const promptMsg = `Report covers ${monthsSpan} months (${fromDate} to ${toDate}), exceeding 12 months. This costly run consumes 1 monthly report quota slot from your Stockroom plan; confirm via tasks/update to proceed.`;
        const elicitationPayload = {
          mode: "form",
          message: promptMsg,
          fromDate,
          toDate,
          monthsSpan,
          requestedSchema: {
            type: "object",
            properties: {
              confirm: {
                type: "boolean",
                title: "Confirm multi-year report",
              },
              note: {
                type: "string",
                title: "Optional note",
              },
            },
            required: ["confirm"],
          },
        };

        await forResolvedTenant(this.env, tenant, async (tx) => {
          await tx.query(
            `UPDATE public.sales_reports
             SET status = 'awaiting_input',
                 current_step = 'input_required',
                 progress_percent = 25,
                 status_message = $3,
                 input_required_payload = $4::jsonb,
                 updated_at = NOW()
             WHERE org_id = $1 AND run_id = $2`,
            [tenant.orgId, runId, promptMsg, JSON.stringify(elicitationPayload)],
          );
        });

        return { awaitingInput: true };
      });

      let confirmPayload: LargeReportConfirmPayload;
      try {
        const confirmEvent = await step.waitForEvent<LargeReportConfirmPayload>(
          "wait-for-large-report-confirm",
          {
            type: LARGE_REPORT_CONFIRM_EVENT,
            timeout: "24 hours",
          },
        );
        confirmPayload = confirmEvent.payload;
      } catch (waitErr) {
        const reason =
          waitErr instanceof Error
            ? `Task cancelled: confirmation timed out (${waitErr.message}).`
            : "Task cancelled: confirmation timed out.";
        await step.do("record-large-report-timeout", async () => {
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
                 SET status = 'cancelled',
                     current_step = 'cancelled',
                     status_message = $3,
                     error_message = $3,
                     updated_at = NOW()
                 WHERE org_id = $1 AND run_id = $2`,
                [envelope.orgId, runId, reason],
              );
            },
          );
        });
        return { runId, status: "cancelled", published: false, reason };
      }

      const authOutcome = await step.do("verify-large-report-authority", async () => {
        const { tenant, routing } = await resolveTenantContextFromEnvelope(
          this.env.AUTH_DB,
          envelope,
        );

        if (!tenant) {
          const reason =
            "Task cancelled: report starter was removed from the company while awaiting confirmation.";
          await forResolvedTenant(
            this.env,
            { orgId: envelope.orgId, ...routing },
            async (tx) => {
              await tx.query(
                `UPDATE public.sales_reports
                 SET status = 'cancelled',
                     current_step = 'cancelled',
                     status_message = $3,
                     error_message = $3,
                     published_at = NULL,
                     updated_at = NOW()
                 WHERE org_id = $1 AND run_id = $2`,
                [envelope.orgId, runId, reason],
              );
            },
          );
          return { continueRun: false, reason };
        }

        if (confirmPayload.responderUserId !== envelope.userId) {
          const reason =
            "Task cancelled: confirmation response did not come from the user who started the task.";
          await forResolvedTenant(this.env, tenant, async (tx) => {
            await tx.query(
              `UPDATE public.sales_reports
               SET status = 'cancelled',
                   current_step = 'cancelled',
                   status_message = $3,
                   error_message = $3,
                   published_at = NULL,
                   updated_at = NOW()
               WHERE org_id = $1 AND run_id = $2`,
              [tenant.orgId, runId, reason],
            );
          });
          return { continueRun: false, reason };
        }

        if (!confirmPayload.confirm) {
          const reason =
            confirmPayload.note?.trim() || "Large report cancelled by user confirmation.";
          await forResolvedTenant(this.env, tenant, async (tx) => {
            await tx.query(
              `UPDATE public.sales_reports
               SET status = 'cancelled',
                   current_step = 'cancelled',
                   confirmed_by_user_id = $3,
                   status_message = $4,
                   error_message = $4,
                   published_at = NULL,
                   updated_at = NOW()
               WHERE org_id = $1 AND run_id = $2`,
              [tenant.orgId, runId, tenant.userId, reason],
            );
          });
          return { continueRun: false, reason };
        }

        await forResolvedTenant(this.env, tenant, async (tx) => {
          await tx.query(
            `UPDATE public.sales_reports
             SET status = 'running',
                 current_step = 'computing_summary',
                 progress_percent = 35,
                 confirmed_by_user_id = $3,
                 status_message = 'Confirmed multi-year scope; aggregating sales pages',
                 updated_at = NOW()
             WHERE org_id = $1 AND run_id = $2`,
            [tenant.orgId, runId, tenant.userId],
          );
        });
        return { continueRun: true };
      });

      if (!authOutcome.continueRun) {
        return {
          runId,
          status: "cancelled",
          published: false,
          reason: authOutcome.reason,
        };
      }
    }

    const summaryStep = await step.do("compute-annual-summary", async () => {
      const { tenant } = await resolveTenantContextFromEnvelope(
        this.env.AUTH_DB,
        envelope,
      );
      if (!tenant) {
        throw new NonRetryableError(
          "Starter lost organization membership before annual computation.",
        );
      }
      const billingCheck = await forResolvedTenant(this.env, tenant, async (tx) => {
        const billing = await getCompanyBillingRecord(tx, tenant.orgId);
        const rep = await tx.query<{ status: string }>(
          `SELECT status FROM public.sales_reports WHERE org_id = $1 AND run_id = $2 LIMIT 1`,
          [tenant.orgId, runId],
        );
        const alreadyRefused = rep.rows[0]?.status === "refused";
        if (billing.status === "cancelled" || alreadyRefused) {
          const reason = "Report stopped: company subscription was cancelled.";
          await tx.query(
            `UPDATE public.sales_reports
             SET status = 'refused',
                 error_message = COALESCE(error_message, $3),
                 updated_at = NOW()
             WHERE org_id = $1 AND run_id = $2`,
            [tenant.orgId, runId, reason],
          );
          return { stopped: true as const, reason };
        }
        return { stopped: false as const };
      });
      if (billingCheck.stopped) {
        return { stopped: true as const, reason: billingCheck.reason, summary: null };
      }
      const computed = await computePagedRangeSummary(this.env, tenant, {
        fiscalYear,
        fromDate,
        toDate,
        monthsSpan,
      });
      return { stopped: false as const, summary: computed };
    });

    if (summaryStep.stopped || !summaryStep.summary) {
      return {
        runId,
        status: "refused",
        published: false,
        reason: summaryStep.reason ?? "Subscription cancelled",
      };
    }
    const summary = summaryStep.summary;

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
           SET status = $3,
               current_step = $4,
               progress_percent = 80,
               status_message = $5,
               summary_json = $6::jsonb,
               updated_at = NOW()
           WHERE org_id = $1 AND run_id = $2`,
          [
            tenant.orgId,
            runId,
            requireManagerApproval ? "awaiting_approval" : "running",
            requireManagerApproval ? "awaiting_manager_approval" : "finalizing_report",
            requireManagerApproval
              ? "Draft summary ready; awaiting manager approval"
              : "Draft summary computed; finalizing publication",
            JSON.stringify(summary),
          ],
        );
      });

      return { savedDraft: true };
    });

    let approvalPayload: ManagerApprovalPayload | null = null;
    if (requireManagerApproval) {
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
                     status_message = $3,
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
    }

    return step.do("verify-authority-and-publish", async () => {
      const { tenant: starterTenant, routing } = await resolveTenantContextFromEnvelope(
        this.env.AUTH_DB,
        envelope,
      );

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
                   status_message = $5,
                   error_message = $5,
                   published_at = NULL,
                   updated_at = NOW()
               WHERE org_id = $1 AND run_id = $2`,
              [
                envelope.orgId,
                runId,
                approvalPayload?.approverUserId || null,
                approvalPayload?.note?.trim() || null,
                reason,
              ],
            );
          },
        );
        return { runId, status: "refused", published: false, reason };
      }

      if (approvalPayload) {
        const approverUserId = approvalPayload.approverUserId ?? "";
        const approverRole = approverUserId
          ? await checkLiveMemberRole(this.env.AUTH_DB, envelope.orgId, approverUserId)
          : null;
        const approvalNote = approvalPayload.note?.trim() || null;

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
                   status_message = $5,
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
                   status_message = $5,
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
      }

      await forResolvedTenant(this.env, starterTenant, async (tx) => {
        await tx.query(
          `UPDATE public.sales_reports
           SET status = 'published',
               current_step = 'published',
               progress_percent = 100,
               approved_by_user_id = $3,
               approval_note = $4,
               status_message = 'Sales report completed and published',
               error_message = NULL,
               published_at = COALESCE(published_at, NOW()),
               updated_at = NOW()
           WHERE org_id = $1 AND run_id = $2`,
          [
            starterTenant.orgId,
            runId,
            approvalPayload?.approverUserId ?? null,
            approvalPayload?.note?.trim() || null,
          ],
        );
      });

      return { runId, status: "published", published: true };
    });
  }
}

export async function startSalesReport(
  env: Env,
  tenant: TenantContext,
  options: {
    year?: number;
    fromDate?: string;
    toDate?: string;
    requireManagerApproval: boolean;
  },
): Promise<
  | {
      ok: true;
      result: z.infer<typeof StartSalesReportOutputSchema>;
    }
  | { ok: false; error: string }
> {
  const range = resolveReportRange(options);
  if (!range.ok) {
    return range;
  }

  const quotaCheck = await consumeMonthlyReportQuota(
    env,
    tenant,
    resolveDirectoryMode(env),
  );
  if (!quotaCheck.ok) {
    return { ok: false, error: quotaCheck.error };
  }

  const runId = `rep-${crypto.randomUUID().slice(0, 12)}`;
  const envelope = createTenantEnvelope(tenant, runId);
  const initialMsg = `Queued ${range.monthsSpan}-month sales report (${range.fromDate} to ${range.toDate})`;

  await forResolvedTenant(env, tenant, async (tx) => {
    await tx.query(
      `INSERT INTO public.sales_reports (
         org_id, run_id, started_by_user_id, fiscal_year, from_date, to_date, months_span,
         status, current_step, progress_percent, status_message
       ) VALUES ($1, $2, $3, $4, $5::date, $6::date, $7, 'running', 'queued', 5, $8)`,
      [
        tenant.orgId,
        runId,
        tenant.userId,
        range.fiscalYear,
        range.fromDate,
        range.toDate,
        range.monthsSpan,
        initialMsg,
      ],
    );
  });

  try {
    await withObservedSpan(
      "workflow.sales_report.create",
      {
        orgId: tenant.orgId,
        userId: tenant.userId,
        runId,
        fiscalYear: range.fiscalYear,
        monthsSpan: range.monthsSpan,
      },
      async () => {
        await env.SALES_REPORT_WORKFLOW.create({
          id: runId,
          params: {
            envelope,
            runId,
            fiscalYear: range.fiscalYear,
            fromDate: range.fromDate,
            toDate: range.toDate,
            monthsSpan: range.monthsSpan,
            requireManagerApproval: options.requireManagerApproval,
          },
        });
      },
    );
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to start Workflow run.";
    await forResolvedTenant(env, tenant, async (tx) => {
      await tx.query(
        `UPDATE public.sales_reports
         SET status = 'failed',
             current_step = 'failed',
             status_message = $3,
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
      taskId: runId,
      runId,
      fiscalYear: range.fiscalYear,
      fromDate: range.fromDate,
      toDate: range.toDate,
      monthsSpan: range.monthsSpan,
      status: "running",
      taskStatus: "working",
      currentStep: "queued",
      progressPercent: 5,
      statusMessage: initialMsg,
      message: `Started sales report task ${runId} (${range.fromDate} to ${range.toDate}). Track via tasks/get or get_report_status(runId="${runId}").`,
    },
  };
}

export interface SalesReportRowRecord {
  run_id: string;
  started_by_user_id: string;
  fiscal_year: number;
  from_date: string | null;
  to_date: string | null;
  months_span: number;
  status: string;
  current_step: string;
  progress_percent: number;
  status_message: string | null;
  input_required_payload: Record<string, unknown> | null;
  summary_json: SalesReportSummary | null;
  approved_by_user_id: string | null;
  approval_note: string | null;
  error_message: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  published_at: Date | string | null;
}

export async function getSalesReportRow(
  env: Env,
  tenant: Pick<TenantContext, "orgId" | "tier" | "dbBinding">,
  runId: string,
): Promise<SalesReportRowRecord | null> {
  return forResolvedTenant(env, tenant, async (tx) => {
    const res = await tx.query<SalesReportRowRecord>(
      `SELECT run_id,
              started_by_user_id,
              fiscal_year,
              from_date::text AS from_date,
              to_date::text AS to_date,
              months_span,
              status,
              current_step,
              progress_percent,
              status_message,
              input_required_payload,
              summary_json,
              approved_by_user_id,
              approval_note,
              error_message,
              created_at,
              updated_at,
              published_at
       FROM public.sales_reports
       WHERE org_id = $1 AND run_id = $2
       LIMIT 1`,
      [tenant.orgId, runId],
    );
    return res.rows[0] ?? null;
  });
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
  const row = await getSalesReportRow(env, tenant, runId);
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
    // Keep database state authoritative when Workflow instance status is unavailable.
  }

  const finishedStatuses = new Set([
    "published",
    "rejected",
    "refused",
    "cancelled",
    "timed_out",
    "failed",
  ]);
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
    (row.status === "awaiting_approval" ||
      row.status === "published" ||
      row.status === "rejected" ||
      row.status === "refused");

  const effectiveStatus =
    workflowStatus === "errored" && row.status === "running"
      ? "failed"
      : workflowStatus === "terminated" && row.status === "running"
        ? "cancelled"
        : row.status;

  return {
    ok: true,
    result: {
      taskId: row.run_id,
      runId: row.run_id,
      fiscalYear: row.fiscal_year,
      fromDate: row.from_date,
      toDate: row.to_date,
      monthsSpan: row.months_span,
      status: effectiveStatus,
      taskStatus: mapDbStatusToMcpTaskStatus(effectiveStatus),
      workflowStatus,
      currentStep: row.current_step,
      progressPercent: row.progress_percent,
      statusMessage: row.status_message,
      finished,
      approvedByUserId: row.approved_by_user_id,
      approvalNote: row.approval_note,
      errorMessage: row.error_message ?? workflowError,
      publishedAt,
      inputRequiredPayload:
        effectiveStatus === "awaiting_input" ? row.input_required_payload : null,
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

  const row = await getSalesReportRow(env, tenant, runId);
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
