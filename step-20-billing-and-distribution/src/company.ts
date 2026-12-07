import type { Client } from "pg";
import { z } from "zod";
import { tenantKey, type TenantContext } from "./tenant";

export const CompanySettingsSchema = z.object({
  currency: z
    .string()
    .trim()
    .regex(/^[A-Z]{3}$/, "Currency must be a 3-letter ISO code like USD or PKR."),
  fiscalYearStartMonth: z.number().int().min(1).max(12),
  highValueThresholdCents: z.number().int().min(0).max(100_000_000),
  monthlySalesThresholdCents: z.number().int().min(0).max(1_000_000_000),
  updatedAt: z.string(),
});

export type CompanySettings = z.infer<typeof CompanySettingsSchema>;

export const UpdateCompanySettingsInputSchema = z.object({
  currency: z
    .string()
    .trim()
    .regex(/^[A-Z]{3}$/, "Currency must be a 3-letter uppercase ISO code (e.g. USD, PKR).")
    .optional(),
  fiscalYearStartMonth: z.number().int().min(1).max(12).optional(),
  highValueThresholdCents: z.number().int().min(0).max(100_000_000).optional(),
  monthlySalesThresholdCents: z.number().int().min(0).max(1_000_000_000).optional(),
});

export const InviteMemberInputSchema = z.object({
  email: z.string().trim().email("Provide a valid email address."),
  role: z.enum(["member", "admin"]).default("member"),
});

export const RemoveMemberInputSchema = z.object({
  email: z.string().trim().email("Provide the email address of the member to remove."),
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
    .max(254)
    .optional()
    .describe("Exact member email typed by the user to confirm removal."),
});

const DEFAULT_SETTINGS: CompanySettings = {
  currency: "USD",
  fiscalYearStartMonth: 1,
  highValueThresholdCents: 50000,
  monthlySalesThresholdCents: 100000,
  updatedAt: new Date(0).toISOString(),
};

/**
 * Reads per-company settings from Workers KV under `tenantKey(ctx, "settings")`,
 * falling back to Postgres (under Forced RLS) on cache miss.
 */
export async function getCompanySettings(
  kv: KVNamespace,
  tx: Client,
  tenant: Pick<TenantContext, "orgId">,
): Promise<{ settings: CompanySettings; cacheHit: boolean; cacheScope: "private" }> {
  const key = tenantKey(tenant, "settings");
  const cached = await kv.get<CompanySettings>(key, "json");
  if (cached) {
    return { settings: cached, cacheHit: true, cacheScope: "private" };
  }

  let res = await tx.query<{
    currency: string;
    fiscal_year_start_month: number;
    high_value_threshold_cents: number;
    monthly_sales_threshold_cents: number;
    updated_at: Date | string;
  }>(
    `SELECT currency, fiscal_year_start_month, high_value_threshold_cents, monthly_sales_threshold_cents, updated_at
     FROM public.company_settings
     WHERE org_id = $1`,
    [tenant.orgId],
  );

  if (res.rows.length === 0) {
    res = await tx.query(
      `INSERT INTO public.company_settings (
         org_id, currency, fiscal_year_start_month, high_value_threshold_cents, monthly_sales_threshold_cents
       ) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (org_id) DO UPDATE SET org_id = EXCLUDED.org_id
       RETURNING currency, fiscal_year_start_month, high_value_threshold_cents, monthly_sales_threshold_cents, updated_at`,
      [
        tenant.orgId,
        DEFAULT_SETTINGS.currency,
        DEFAULT_SETTINGS.fiscalYearStartMonth,
        DEFAULT_SETTINGS.highValueThresholdCents,
        DEFAULT_SETTINGS.monthlySalesThresholdCents,
      ],
    );
  }

  const row = res.rows[0]!;
  const settings: CompanySettings = {
    currency: row.currency,
    fiscalYearStartMonth: row.fiscal_year_start_month,
    highValueThresholdCents: row.high_value_threshold_cents,
    monthlySalesThresholdCents: row.monthly_sales_threshold_cents,
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at),
  };

  await kv.put(key, JSON.stringify(settings), { expirationTtl: 60 });
  return { settings, cacheHit: false, cacheScope: "private" };
}

/**
 * Updates per-company settings in Postgres and deletes the tenant's KV cache entry
 * so subsequent calls never read stale settings.
 */
export async function updateCompanySettings(
  kv: KVNamespace,
  tx: Client,
  tenant: Pick<TenantContext, "orgId">,
  patch: z.infer<typeof UpdateCompanySettingsInputSchema>,
): Promise<CompanySettings> {
  const { settings: current } = await getCompanySettings(kv, tx, tenant);

  const nextCurrency = patch.currency ?? current.currency;
  const nextFiscalMonth =
    patch.fiscalYearStartMonth ?? current.fiscalYearStartMonth;
  const nextThreshold =
    patch.highValueThresholdCents ?? current.highValueThresholdCents;
  const nextMonthlyThreshold =
    patch.monthlySalesThresholdCents ?? current.monthlySalesThresholdCents;

  const res = await tx.query<{
    currency: string;
    fiscal_year_start_month: number;
    high_value_threshold_cents: number;
    monthly_sales_threshold_cents: number;
    updated_at: Date | string;
  }>(
    `INSERT INTO public.company_settings (
       org_id, currency, fiscal_year_start_month, high_value_threshold_cents, monthly_sales_threshold_cents, updated_at
     ) VALUES ($1, $2, $3, $4, $5, NOW())
     ON CONFLICT (org_id) DO UPDATE SET
       currency = EXCLUDED.currency,
       fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
       high_value_threshold_cents = EXCLUDED.high_value_threshold_cents,
       monthly_sales_threshold_cents = EXCLUDED.monthly_sales_threshold_cents,
       updated_at = NOW()
     RETURNING currency, fiscal_year_start_month, high_value_threshold_cents, monthly_sales_threshold_cents, updated_at`,
    [
      tenant.orgId,
      nextCurrency,
      nextFiscalMonth,
      nextThreshold,
      nextMonthlyThreshold,
    ],
  );

  const row = res.rows[0]!;
  const updated: CompanySettings = {
    currency: row.currency,
    fiscalYearStartMonth: row.fiscal_year_start_month,
    highValueThresholdCents: row.high_value_threshold_cents,
    monthlySalesThresholdCents: row.monthly_sales_threshold_cents,
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at),
  };

  await kv.delete(tenantKey(tenant, "settings"));
  return updated;
}

/**
 * Creates a Better Auth organization invitation in D1 for the caller's verified company.
 * The server sends no email, so acceptance requires an authenticated user whose verified
 * email matches the invitation address.
 */
export async function createCompanyInvitation(
  db: D1Database,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  baseUrl: string,
  input: z.infer<typeof InviteMemberInputSchema>,
): Promise<
  | { ok: true; invitationId: string; email: string; role: string; acceptUrl: string; expiresAt: string }
  | { ok: false; error: string }
> {
  const email = input.email.trim().toLowerCase();

  const existingMember = await db
    .prepare(
      `SELECT m.id FROM member m
       JOIN user u ON u.id = m.userId
       WHERE m.organizationId = ? AND LOWER(u.email) = ?
       LIMIT 1`,
    )
    .bind(tenant.orgId, email)
    .first<{ id: string }>();

  if (existingMember) {
    return { ok: false, error: `${email} is already a member of this company.` };
  }

  const invitationId = crypto.randomUUID();
  const now = Date.now();
  const expiresAtMs = now + 7 * 24 * 60 * 60 * 1000;

  await db
    .prepare(
      `INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId)
       VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
    )
    .bind(
      invitationId,
      tenant.orgId,
      email,
      input.role,
      expiresAtMs,
      now,
      tenant.userId,
    )
    .run();

  const cleanBase = baseUrl.replace(/\/$/, "");
  return {
    ok: true,
    invitationId,
    email,
    role: input.role,
    acceptUrl: `${cleanBase}/accept-invite?id=${encodeURIComponent(invitationId)}`,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

/**
 * Removes a member from the caller's company inside D1. Subsequent requests using
 * that user's existing token fail `resolveTenantContext` immediately (403).
 */
export async function removeCompanyMember(
  db: D1Database,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  memberEmail: string,
): Promise<{ ok: true; removedEmail: string; removedUserId: string } | { ok: false; error: string }> {
  const email = memberEmail.trim().toLowerCase();
  const target = await db
    .prepare(
      `SELECT m.id AS memberId, m.userId AS userId, m.role AS role, u.email AS email
       FROM member m
       JOIN user u ON u.id = m.userId
       WHERE m.organizationId = ? AND LOWER(u.email) = ?
       LIMIT 1`,
    )
    .bind(tenant.orgId, email)
    .first<{ memberId: string; userId: string; role: string; email: string }>();

  if (!target) {
    return { ok: false, error: `Member not found in this company: ${email}` };
  }

  if (target.userId === tenant.userId) {
    return { ok: false, error: "You cannot remove yourself from the current company." };
  }

  if (target.role === "owner") {
    const owners = await db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM member WHERE organizationId = ? AND role = 'owner'",
      )
      .bind(tenant.orgId)
      .first<{ cnt: number }>();
    if ((owners?.cnt ?? 0) <= 1) {
      return { ok: false, error: "Cannot remove the last company owner." };
    }
  }

  await db
    .prepare("DELETE FROM member WHERE organizationId = ? AND id = ?")
    .bind(tenant.orgId, target.memberId)
    .run();

  await db
    .prepare(
      "UPDATE session SET activeOrganizationId = NULL WHERE userId = ? AND activeOrganizationId = ?",
    )
    .bind(target.userId, tenant.orgId)
    .run();

  return {
    ok: true,
    removedEmail: target.email,
    removedUserId: target.userId,
  };
}
