import { AsyncLocalStorage } from "node:async_hooks";
import type { Client } from "pg";
import { z } from "zod";
import {
  currentBillingPeriodYm,
  getBillingMeterStub,
  type MonthlyMeterConsumeResult,
} from "./billing-do";
import {
  forResolvedTenant,
  resolveBillingCheckoutTarget,
  resolveBillingSubscriptionTarget,
} from "./db";
import { withObservedSpan } from "./observability";
import { isOrgAdmin, type TenantContext } from "./tenant";

export type BillingPlanId = "free" | "pro" | "team";
export type SubscriptionStatus = "active" | "past_due" | "cancelled";
export type DirectoryMode = "standard" | "chatgpt";

const billingRequestStorage = new AsyncLocalStorage<{
  directoryMode: DirectoryMode;
  origin: string;
}>();

export function runWithBillingRequestContext<T>(
  ctx: { directoryMode: DirectoryMode; origin: string },
  fn: () => T,
): T {
  return billingRequestStorage.run(ctx, fn);
}

export function getActiveBillingRequestContext(
  runtimeEnv: Pick<Env, "DIRECTORY_MODE" | "BETTER_AUTH_URL">,
): { directoryMode: DirectoryMode; origin: string } {
  const stored = billingRequestStorage.getStore();
  if (stored) return stored;
  return {
    directoryMode: resolveDirectoryMode(runtimeEnv),
    origin: runtimeEnv.BETTER_AUTH_URL.replace(/\/$/, ""),
  };
}

export interface CompanyBillingRecord {
  orgId: string;
  planId: BillingPlanId;
  displayName: string;
  monthlyPriceCents: number;
  monthlyCallLimit: number;
  maxImportRows: number;
  monthlyReportLimit: number;
  status: SubscriptionStatus;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  lastEventCreatedAt: number;
}

export const BILLING_EXEMPT_TOOLS = new Set(["get_my_plan", "upgrade_plan"]);
export const STRIPE_WEBHOOK_TOLERANCE_SECONDS = 300;

export const GetMyPlanOutputSchema = z.object({
  orgId: z.string(),
  planId: z.enum(["free", "pro", "team"]),
  displayName: z.string(),
  status: z.enum(["active", "past_due", "cancelled"]),
  periodYm: z.string(),
  monthlyPriceCents: z.number().int(),
  callsUsed: z.number().int(),
  monthlyCallLimit: z.number().int(),
  remainingCalls: z.number().int(),
  maxImportRows: z.number().int(),
  monthlyReportLimit: z.number().int(),
  reportsUsed: z.number().int(),
  role: z.string(),
  canManageBilling: z.boolean(),
  directoryMode: z.enum(["standard", "chatgpt"]),
  upgradeUrl: z.string().nullable(),
});

export const UpgradePlanInputSchema = z.object({
  planId: z
    .enum(["pro", "team"])
    .describe("Target Stockroom subscription tier to subscribe to ('pro' or 'team')."),
});

export const UpgradePlanOutputSchema = z.object({
  sessionId: z.string(),
  planId: z.enum(["pro", "team"]),
  checkoutUrl: z.string().nullable(),
  stripeMode: z.enum(["stripe_api_test", "local_test_sandbox"]),
  elicitation: z.record(z.string(), z.unknown()).optional(),
  message: z.string(),
});

export function resolveDirectoryMode(
  runtimeEnv: Pick<Env, "DIRECTORY_MODE">,
  request?: Request,
): DirectoryMode {
  const headerOverride = request?.headers
    .get("x-stockroom-directory-mode")
    ?.trim()
    .toLowerCase();
  if (headerOverride === "chatgpt") {
    return "chatgpt";
  }
  const envMode = (runtimeEnv as { DIRECTORY_MODE?: string }).DIRECTORY_MODE
    ?.trim()
    .toLowerCase();
  return envMode === "chatgpt" ? "chatgpt" : "standard";
}

/**
 * Fails closed if a configured Stripe API key is not explicitly a test-mode key.
 */
export function assertStripeTestModeKey(secretKey: string): string {
  const trimmed = secretKey.trim();
  if (!trimmed.startsWith("sk_test_") && !trimmed.startsWith("rk_test_")) {
    throw new Error(
      "STRIPE_KEY_NOT_TEST_MODE: STRIPE_SECRET_KEY must begin with sk_test_ or rk_test_. Live keys are forbidden.",
    );
  }
  return trimmed;
}

/**
 * Reads (or initializes to `'free'`) the company's subscription row + plan entitlements
 * inside an existing Forced-RLS tenant transaction.
 */
export async function getCompanyBillingRecord(
  tx: Client,
  orgId: string,
): Promise<CompanyBillingRecord> {
  await tx.query(
    `INSERT INTO public.company_subscriptions (org_id, plan_id, status)
     VALUES ($1, 'free', 'active')
     ON CONFLICT (org_id) DO NOTHING`,
    [orgId],
  );

  const res = await tx.query<{
    org_id: string;
    plan_id: BillingPlanId;
    display_name: string;
    monthly_price_cents: number;
    monthly_call_limit: number;
    max_import_rows: number;
    monthly_report_limit: number;
    status: SubscriptionStatus;
    stripe_customer_id: string | null;
    stripe_subscription_id: string | null;
    last_event_created_at: string | number;
  }>(
    `SELECT
       s.org_id,
       s.plan_id,
       p.display_name,
       p.monthly_price_cents,
       p.monthly_call_limit,
       p.max_import_rows,
       p.monthly_report_limit,
       s.status,
       s.stripe_customer_id,
       s.stripe_subscription_id,
       s.last_event_created_at
     FROM public.company_subscriptions s
     JOIN public.billing_plans p ON p.plan_id = s.plan_id
     WHERE s.org_id = $1
     LIMIT 1`,
    [orgId],
  );

  const row = res.rows[0];
  if (!row) {
    throw new Error(`Missing billing plan metadata for company ${orgId}.`);
  }

  return {
    orgId: row.org_id,
    planId: row.plan_id,
    displayName: row.display_name,
    monthlyPriceCents: Number(row.monthly_price_cents),
    monthlyCallLimit: Number(row.monthly_call_limit),
    maxImportRows: Number(row.max_import_rows),
    monthlyReportLimit: Number(row.monthly_report_limit),
    status: row.status,
    stripeCustomerId: row.stripe_customer_id,
    stripeSubscriptionId: row.stripe_subscription_id,
    lastEventCreatedAt: Number(row.last_event_created_at),
  };
}

export async function getCompanyPlanStatus(
  runtimeEnv: Env,
  tenant: Pick<TenantContext, "orgId" | "userId" | "role" | "tier" | "dbBinding">,
  directoryMode: DirectoryMode,
): Promise<z.infer<typeof GetMyPlanOutputSchema>> {
  const billing = await forResolvedTenant(runtimeEnv, tenant, async (tx) =>
    getCompanyBillingRecord(tx, tenant.orgId),
  );
  const periodYm = currentBillingPeriodYm();
  const usage = await getBillingMeterStub(runtimeEnv, tenant).getUsage(periodYm);

  const openCheckout =
    directoryMode === "chatgpt" || !isOrgAdmin(tenant.role)
      ? null
      : await forResolvedTenant(runtimeEnv, tenant, async (tx) => {
          const latest = await tx.query<{ checkout_url: string }>(
            `SELECT checkout_url
             FROM public.billing_checkout_sessions
             WHERE org_id = $1 AND status = 'open'
             ORDER BY created_at DESC
             LIMIT 1`,
            [tenant.orgId],
          );
          return latest.rows[0]?.checkout_url ?? null;
        });

  return {
    orgId: tenant.orgId,
    planId: billing.planId,
    displayName: billing.displayName,
    status: billing.status,
    periodYm,
    monthlyPriceCents: billing.monthlyPriceCents,
    callsUsed: usage.callsUsed,
    monthlyCallLimit: billing.monthlyCallLimit,
    remainingCalls: Math.max(0, billing.monthlyCallLimit - usage.callsUsed),
    maxImportRows: billing.maxImportRows,
    monthlyReportLimit: billing.monthlyReportLimit,
    reportsUsed: usage.reportsUsed,
    role: tenant.role,
    canManageBilling: isOrgAdmin(tenant.role),
    directoryMode,
    upgradeUrl: openCheckout,
  };
}

export function formatQuotaExceededMessage(
  consume: MonthlyMeterConsumeResult,
  planName: string,
  directoryMode: DirectoryMode,
): string {
  const base = `Monthly tool quota reached for ${planName} (${consume.callsUsed}/${consume.limit} calls used in ${consume.periodYm}).`;
  if (directoryMode === "chatgpt") {
    return `${base} Manage your company plan in the external Stockroom web portal or inspect usage with get_my_plan.`;
  }
  return `${base} Inspect usage with get_my_plan or ask a company owner/admin to run upgrade_plan to upgrade.`;
}

/**
 * Enforces per-company monthly MCP call limits inside the single-threaded BillingMeter DO.
 * Exempts `get_my_plan` and `upgrade_plan` so locked-out companies can still inspect or upgrade.
 */
export async function enforceMonthlyToolQuota(
  runtimeEnv: Env,
  tenant: TenantContext,
  toolName: string,
  directoryMode: DirectoryMode,
): Promise<
  | { ok: true; billing: CompanyBillingRecord; meter: MonthlyMeterConsumeResult }
  | { ok: false; message: string; billing: CompanyBillingRecord; meter: MonthlyMeterConsumeResult }
> {
  return withObservedSpan(
    "billing.enforceMonthlyToolQuota",
    { orgId: tenant.orgId, toolName },
    async () => {
      const billing = await forResolvedTenant(runtimeEnv, tenant, async (tx) =>
        getCompanyBillingRecord(tx, tenant.orgId),
      );
      const periodYm = currentBillingPeriodYm();

      if (BILLING_EXEMPT_TOOLS.has(toolName)) {
        const snapshot = await getBillingMeterStub(runtimeEnv, tenant).getUsage(periodYm);
        return {
          ok: true,
          billing,
          meter: {
            allowed: true,
            periodYm,
            callsUsed: snapshot.callsUsed,
            limit: billing.monthlyCallLimit,
            remaining: Math.max(0, billing.monthlyCallLimit - snapshot.callsUsed),
          },
        };
      }

      const meter = await getBillingMeterStub(runtimeEnv, tenant).consumeToolCall(
        billing.monthlyCallLimit,
        periodYm,
      );
      if (!meter.allowed) {
        return {
          ok: false,
          billing,
          meter,
          message: formatQuotaExceededMessage(meter, billing.displayName, directoryMode),
        };
      }
      return { ok: true, billing, meter };
    },
  );
}

export async function consumeMonthlyReportQuota(
  runtimeEnv: Env,
  tenant: TenantContext,
  directoryMode: DirectoryMode,
): Promise<{ ok: true; billing: CompanyBillingRecord } | { ok: false; error: string }> {
  const billing = await forResolvedTenant(runtimeEnv, tenant, async (tx) =>
    getCompanyBillingRecord(tx, tenant.orgId),
  );
  if (billing.status === "cancelled") {
    const suffix =
      directoryMode === "chatgpt"
        ? "Manage your company plan in the external Stockroom web portal."
        : "Use upgrade_plan as an admin to reactivate a subscription.";
    return {
      ok: false,
      error: `Report refused: company subscription status is 'cancelled'. ${suffix}`,
    };
  }

  const periodYm = currentBillingPeriodYm();
  const res = await getBillingMeterStub(runtimeEnv, tenant).consumeReportRun(
    billing.monthlyReportLimit,
    periodYm,
  );
  if (!res.allowed) {
    const suffix =
      directoryMode === "chatgpt"
        ? "Manage your company plan in the external Stockroom web portal."
        : "Ask a company owner/admin to call upgrade_plan for a higher monthly report allowance.";
    return {
      ok: false,
      error: `Monthly durable report limit reached for ${billing.displayName} (${res.reportsUsed}/${res.limit} runs in ${periodYm}). ${suffix}`,
    };
  }
  return { ok: true, billing };
}

export async function createPlanUpgradeCheckout(
  runtimeEnv: Env,
  tenant: TenantContext,
  requestOrigin: string,
  targetPlan: "pro" | "team",
  directoryMode: DirectoryMode,
): Promise<
  | {
      ok: true;
      sessionId: string;
      planId: "pro" | "team";
      checkoutUrl: string;
      stripeMode: "stripe_api_test" | "local_test_sandbox";
    }
  | { ok: false; status: 400 | 403 | 500; error: string }
> {
  if (!isOrgAdmin(tenant.role)) {
    return {
      ok: false,
      status: 403,
      error: `Forbidden: only a company owner or admin can upgrade plans (your role: '${tenant.role}').`,
    };
  }

  if (directoryMode === "chatgpt") {
    return {
      ok: false,
      status: 403,
      error:
        "In-chat checkout links are disabled in ChatGPT directory compliance mode (Guideline 5.1). Manage your subscription in the external Stockroom web portal.",
    };
  }

  const stripeSecret = (runtimeEnv as { STRIPE_SECRET_KEY?: string }).STRIPE_SECRET_KEY?.trim();
  let sessionId: string;
  let checkoutUrl: string;
  let stripeMode: "stripe_api_test" | "local_test_sandbox";

  if (stripeSecret) {
    assertStripeTestModeKey(stripeSecret);
    const priceId =
      targetPlan === "pro"
        ? (runtimeEnv as { STRIPE_PRO_PRICE_ID?: string }).STRIPE_PRO_PRICE_ID?.trim()
        : (runtimeEnv as { STRIPE_TEAM_PRICE_ID?: string }).STRIPE_TEAM_PRICE_ID?.trim();
    if (!priceId) {
      return {
        ok: false,
        status: 500,
        error: `Server missing Stripe test price ID for '${targetPlan}' plan.`,
      };
    }

    const body = new URLSearchParams({
      mode: "subscription",
      "line_items[0][price]": priceId,
      "line_items[0][quantity]": "1",
      success_url: `${requestOrigin}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${requestOrigin}/billing/cancel`,
      client_reference_id: tenant.orgId,
      "metadata[target_plan]": targetPlan,
    });

    const stripeRes = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${stripeSecret}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
    });
    if (!stripeRes.ok) {
      const errBody = await stripeRes.text().catch(() => "");
      return {
        ok: false,
        status: 500,
        error: `Stripe test Checkout creation failed (${stripeRes.status}): ${errBody.slice(0, 200)}`,
      };
    }
    const created = (await stripeRes.json()) as {
      id: string;
      url?: string;
      livemode?: boolean;
    };
    if (created.livemode === true || !created.id || !created.url) {
      return {
        ok: false,
        status: 500,
        error: "Stripe Checkout rejected: live mode sessions or missing URL are not permitted.",
      };
    }
    sessionId = created.id;
    checkoutUrl = created.url;
    stripeMode = "stripe_api_test";
  } else {
    sessionId = `cs_test_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
    checkoutUrl = `${requestOrigin}/billing/test-checkout?session_id=${encodeURIComponent(sessionId)}&plan=${targetPlan}`;
    stripeMode = "local_test_sandbox";
  }

  // Always record session -> org_id on the server BEFORE returning Checkout URL.
  await forResolvedTenant(runtimeEnv, tenant, async (tx) => {
    await tx.query(
      `INSERT INTO public.billing_checkout_sessions (
         session_id, org_id, initiated_by_user_id, target_plan_id, checkout_url, status
       ) VALUES ($1, $2, $3, $4, $5, 'open')`,
      [sessionId, tenant.orgId, tenant.userId, targetPlan, checkoutUrl],
    );
  });

  return {
    ok: true,
    sessionId,
    planId: targetPlan,
    checkoutUrl,
    stripeMode,
  };
}

function constantTimeEqualHex(a: string, b: string): boolean {
  const cleanA = a.toLowerCase();
  const cleanB = b.toLowerCase();
  if (cleanA.length !== cleanB.length || cleanA.length === 0) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < cleanA.length; i++) {
    diff |= cleanA.charCodeAt(i) ^ cleanB.charCodeAt(i);
  }
  return diff === 0;
}

export async function signStripeWebhookPayload(
  rawBody: string,
  webhookSecret: string,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(webhookSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`${timestampSeconds}.${rawBody}`),
  );
  const v1 = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `t=${timestampSeconds},v1=${v1}`;
}

export async function verifyStripeWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  webhookSecret: string | undefined,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<{ ok: true; timestamp: number } | { ok: false; status: 400 | 401; error: string }> {
  if (!webhookSecret) {
    return {
      ok: false,
      status: 400,
      error: "Stripe webhook secret is not configured on this Worker.",
    };
  }
  if (!signatureHeader) {
    return { ok: false, status: 400, error: "Missing Stripe-Signature header." };
  }

  let timestamp: number | null = null;
  const v1Signatures: string[] = [];

  for (const part of signatureHeader.split(",")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (key === "t" && /^\d+$/.test(value)) {
      timestamp = Number(value);
    } else if (key === "v1" && /^[0-9a-f]+$/i.test(value)) {
      v1Signatures.push(value);
    }
  }

  if (timestamp === null || v1Signatures.length === 0) {
    return { ok: false, status: 400, error: "Malformed Stripe-Signature header." };
  }

  if (Math.abs(nowSeconds - timestamp) > STRIPE_WEBHOOK_TOLERANCE_SECONDS) {
    return {
      ok: false,
      status: 400,
      error: "Stripe webhook signature timestamp outside replay tolerance window.",
    };
  }

  const expectedHeader = await signStripeWebhookPayload(rawBody, webhookSecret, timestamp);
  const expectedV1 = expectedHeader.split(",v1=")[1] ?? "";
  const matched = v1Signatures.some((candidate) =>
    constantTimeEqualHex(candidate, expectedV1),
  );
  if (!matched) {
    return { ok: false, status: 401, error: "Invalid Stripe webhook signature." };
  }

  return { ok: true, timestamp };
}

interface StripeWebhookEventPayload {
  id: string;
  type: string;
  created: number;
  livemode?: boolean;
  data?: {
    object?: {
      id?: string;
      customer?: string | null;
      subscription?: string | null;
      status?: string;
      client_reference_id?: string;
      metadata?: Record<string, string>;
    };
  };
}

/**
 * Processes verified Stripe test-mode webhooks idempotently, out-of-order safely,
 * and strictly under the DB-resolved owning `org_id` (ignoring untrusted payload metadata).
 */
export async function handleStripeWebhook(
  runtimeEnv: Env,
  request: Request,
): Promise<Response> {
  const rawBody = await request.text();
  const sigCheck = await verifyStripeWebhookSignature(
    rawBody,
    request.headers.get("stripe-signature"),
    (runtimeEnv as { STRIPE_WEBHOOK_SECRET?: string }).STRIPE_WEBHOOK_SECRET,
  );
  if (!sigCheck.ok) {
    return Response.json({ error: sigCheck.error }, { status: sigCheck.status });
  }

  let event: StripeWebhookEventPayload;
  try {
    event = JSON.parse(rawBody) as StripeWebhookEventPayload;
  } catch {
    return Response.json({ error: "Invalid JSON webhook payload." }, { status: 400 });
  }

  if (!event?.id || !event?.type || typeof event.created !== "number") {
    return Response.json(
      { error: "Stripe event missing required id, type, or created fields." },
      { status: 400 },
    );
  }
  if (event.livemode === true) {
    return Response.json(
      { error: "Live-mode Stripe webhook events are rejected; test mode only." },
      { status: 400 },
    );
  }

  const obj = event.data?.object ?? {};

  if (event.type === "checkout.session.completed") {
    const sessionId = typeof obj.id === "string" ? obj.id.trim() : "";
    if (!sessionId) {
      return Response.json({ error: "Checkout event missing session id." }, { status: 400 });
    }

    const target = await resolveBillingCheckoutTarget(runtimeEnv, sessionId);
    if (!target) {
      return Response.json(
        { received: true, ignored: "unknown_checkout_session" },
        { status: 200 },
      );
    }

    const claimedMetaOrg =
      obj.metadata?.org_id ?? obj.metadata?.orgId ?? obj.client_reference_id ?? null;
    if (claimedMetaOrg && claimedMetaOrg !== target.orgId) {
      console.warn(
        JSON.stringify({
          event: "stripe_webhook_metadata_mismatch_ignored",
          sessionId,
          resolvedOrgId: target.orgId,
          claimedMetaOrg,
        }),
      );
    }

    const result = await forResolvedTenant(runtimeEnv, target, async (tx) => {
      await getCompanyBillingRecord(tx, target.orgId);

      const claimed = await tx.query<{ event_id: string }>(
        `INSERT INTO public.processed_stripe_events (
           event_id, org_id, event_type, stripe_created_at
         ) VALUES ($1, $2, $3, $4)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [event.id, target.orgId, event.type, event.created],
      );
      if (claimed.rows.length === 0) {
        return { received: true, idempotent: true, orgId: target.orgId };
      }

      const subRow = await tx.query<{ last_event_created_at: string | number }>(
        `SELECT last_event_created_at
         FROM public.company_subscriptions
         WHERE org_id = $1
         FOR UPDATE`,
        [target.orgId],
      );
      const lastTs = Number(subRow.rows[0]?.last_event_created_at ?? 0);
      if (event.created <= lastTs) {
        return { received: true, staleIgnored: true, orgId: target.orgId };
      }

      const stripeCustomerId = typeof obj.customer === "string" ? obj.customer : null;
      const stripeSubscriptionId =
        typeof obj.subscription === "string" ? obj.subscription : null;

      await tx.query(
        `UPDATE public.company_subscriptions
         SET plan_id = $2,
             status = 'active',
             stripe_customer_id = COALESCE($3, stripe_customer_id),
             stripe_subscription_id = COALESCE($4, stripe_subscription_id),
             last_event_created_at = $5,
             updated_at = NOW()
         WHERE org_id = $1`,
        [target.orgId, target.targetPlanId, stripeCustomerId, stripeSubscriptionId, event.created],
      );

      await tx.query(
        `UPDATE public.billing_checkout_sessions
         SET status = 'completed',
             completed_at = COALESCE(completed_at, NOW())
         WHERE org_id = $1 AND session_id = $2`,
        [target.orgId, sessionId],
      );

      return {
        received: true,
        applied: true,
        orgId: target.orgId,
        planId: target.targetPlanId,
      };
    });

    return Response.json(result, { status: 200 });
  }

  if (
    event.type === "customer.subscription.deleted" ||
    event.type === "customer.subscription.updated"
  ) {
    const subscriptionId =
      typeof obj.id === "string" && obj.id.startsWith("sub_")
        ? obj.id
        : typeof obj.subscription === "string"
          ? obj.subscription
          : "";
    if (!subscriptionId) {
      return Response.json(
        { error: "Subscription event missing subscription id." },
        { status: 400 },
      );
    }

    const target = await resolveBillingSubscriptionTarget(runtimeEnv, subscriptionId);
    if (!target) {
      return Response.json(
        { received: true, ignored: "unknown_subscription" },
        { status: 200 },
      );
    }

    const isCancellation =
      event.type === "customer.subscription.deleted" || obj.status === "canceled";

    const result = await forResolvedTenant(runtimeEnv, target, async (tx) => {
      await getCompanyBillingRecord(tx, target.orgId);

      const claimed = await tx.query<{ event_id: string }>(
        `INSERT INTO public.processed_stripe_events (
           event_id, org_id, event_type, stripe_created_at
         ) VALUES ($1, $2, $3, $4)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [event.id, target.orgId, event.type, event.created],
      );
      if (claimed.rows.length === 0) {
        return { received: true, idempotent: true, orgId: target.orgId };
      }

      const subRow = await tx.query<{ last_event_created_at: string | number }>(
        `SELECT last_event_created_at
         FROM public.company_subscriptions
         WHERE org_id = $1
         FOR UPDATE`,
        [target.orgId],
      );
      const lastTs = Number(subRow.rows[0]?.last_event_created_at ?? 0);
      if (event.created <= lastTs) {
        return { received: true, staleIgnored: true, orgId: target.orgId };
      }

      if (isCancellation) {
        await tx.query(
          `UPDATE public.company_subscriptions
           SET plan_id = 'free',
               status = 'cancelled',
               last_event_created_at = $2,
               updated_at = NOW()
           WHERE org_id = $1`,
          [target.orgId, event.created],
        );

        // Cancel queued bulk CSV imports and queued/in-flight sales report runs immediately.
        await tx.query(
          `UPDATE public.imports
           SET status = 'refused',
               refusal_reason = 'Import stopped: company subscription was cancelled.',
               completed_at = COALESCE(completed_at, NOW())
           WHERE org_id = $1 AND status IN ('queued', 'processing')`,
          [target.orgId],
        );

        await tx.query(
          `UPDATE public.sales_reports
           SET status = 'refused',
               error_message = 'Report stopped: company subscription was cancelled.'
           WHERE org_id = $1 AND status IN ('running', 'awaiting_approval')`,
          [target.orgId],
        );

        return {
          received: true,
          applied: true,
          cancelled: true,
          orgId: target.orgId,
          planId: "free",
        };
      }

      const mappedStatus: SubscriptionStatus =
        obj.status === "past_due" ? "past_due" : "active";
      await tx.query(
        `UPDATE public.company_subscriptions
         SET status = $2,
             last_event_created_at = $3,
             updated_at = NOW()
         WHERE org_id = $1`,
        [target.orgId, mappedStatus, event.created],
      );

      return {
        received: true,
        applied: true,
        orgId: target.orgId,
        status: mappedStatus,
      };
    });

    return Response.json(result, { status: 200 });
  }

  return Response.json({ received: true, ignored: event.type }, { status: 200 });
}
