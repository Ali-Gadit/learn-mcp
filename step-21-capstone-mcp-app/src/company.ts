import type { Client } from "pg";
import { z } from "zod";
import type { TenantContext } from "./tenant";

export const CompanySettingsSchema = z.object({
  currency: z
    .string()
    .trim()
    .regex(/^[A-Z]{3}$/, "Currency must be a 3-letter ISO code like USD or PKR."),
  defaultLowStockThreshold: z.number().int().min(0).max(100_000),
  largeAdjustmentThreshold: z.number().int().min(1).max(100_000),
  updatedAt: z.string(),
});

export type CompanySettings = z.infer<typeof CompanySettingsSchema>;

export const UpdateCompanySettingsInputSchema = z.object({
  currency: z
    .string()
    .trim()
    .regex(/^[A-Z]{3}$/, "Currency must be a 3-letter uppercase ISO code (e.g. USD, PKR).")
    .optional(),
  defaultLowStockThreshold: z.number().int().min(0).max(100_000).optional(),
  largeAdjustmentThreshold: z.number().int().min(1).max(100_000).optional(),
});

export const InviteMemberInputSchema = z.object({
  email: z.string().trim().email("Provide a valid email address."),
  role: z.enum(["staff", "manager"]).default("staff"),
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
  defaultLowStockThreshold: 15,
  largeAdjustmentThreshold: 50,
  updatedAt: new Date(0).toISOString(),
};

/**
 * Reads per-company inventory settings directly from Neon Postgres under Forced RLS.
 */
export async function getCompanySettings(
  tx: Client,
  tenant: Pick<TenantContext, "orgId">,
): Promise<{ settings: CompanySettings }> {
  let res = await tx.query<{
    currency: string;
    default_low_stock_threshold: number;
    large_adjustment_threshold: number;
    updated_at: Date | string;
  }>(
    `SELECT currency, default_low_stock_threshold, large_adjustment_threshold, updated_at
     FROM public.company_settings
     WHERE org_id = $1`,
    [tenant.orgId],
  );

  if (res.rows.length === 0) {
    res = await tx.query(
      `INSERT INTO public.company_settings (
         org_id, currency, default_low_stock_threshold, large_adjustment_threshold
       ) VALUES ($1, $2, $3, $4)
       ON CONFLICT (org_id) DO UPDATE SET org_id = EXCLUDED.org_id
       RETURNING currency, default_low_stock_threshold, large_adjustment_threshold, updated_at`,
      [
        tenant.orgId,
        DEFAULT_SETTINGS.currency,
        DEFAULT_SETTINGS.defaultLowStockThreshold,
        DEFAULT_SETTINGS.largeAdjustmentThreshold,
      ],
    );
  }

  const row = res.rows[0]!;
  return {
    settings: {
      currency: row.currency,
      defaultLowStockThreshold: Number(row.default_low_stock_threshold),
      largeAdjustmentThreshold: Number(row.large_adjustment_threshold),
      updatedAt:
        row.updated_at instanceof Date
          ? row.updated_at.toISOString()
          : String(row.updated_at),
    },
  };
}

export async function updateCompanySettings(
  tx: Client,
  tenant: Pick<TenantContext, "orgId">,
  patch: z.infer<typeof UpdateCompanySettingsInputSchema>,
): Promise<CompanySettings> {
  const { settings: current } = await getCompanySettings(tx, tenant);
  const nextCurrency = patch.currency ?? current.currency;
  const nextLowStock =
    patch.defaultLowStockThreshold ?? current.defaultLowStockThreshold;
  const nextLargeAdj =
    patch.largeAdjustmentThreshold ?? current.largeAdjustmentThreshold;

  const updated = await tx.query<{
    currency: string;
    default_low_stock_threshold: number;
    large_adjustment_threshold: number;
    updated_at: Date | string;
  }>(
    `INSERT INTO public.company_settings (
       org_id, currency, default_low_stock_threshold, large_adjustment_threshold, updated_at
     ) VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (org_id) DO UPDATE SET
       currency = EXCLUDED.currency,
       default_low_stock_threshold = EXCLUDED.default_low_stock_threshold,
       large_adjustment_threshold = EXCLUDED.large_adjustment_threshold,
       updated_at = NOW()
     RETURNING currency, default_low_stock_threshold, large_adjustment_threshold, updated_at`,
    [tenant.orgId, nextCurrency, nextLowStock, nextLargeAdj],
  );

  const row = updated.rows[0]!;
  return {
    currency: row.currency,
    defaultLowStockThreshold: Number(row.default_low_stock_threshold),
    largeAdjustmentThreshold: Number(row.large_adjustment_threshold),
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at),
  };
}

export async function inviteCompanyMember(
  db: D1Database,
  orgId: string,
  inviterUserId: string,
  input: z.infer<typeof InviteMemberInputSchema>,
): Promise<{
  ok: true;
  invitationId: string;
  email: string;
  role: string;
  acceptPath: string;
} | { ok: false; error: string }> {
  const normalizedEmail = input.email.trim().toLowerCase();
  const existingUser = await db
    .prepare("SELECT id FROM user WHERE LOWER(email) = ? LIMIT 1")
    .bind(normalizedEmail)
    .first<{ id: string }>();

  if (existingUser?.id) {
    const alreadyMember = await db
      .prepare("SELECT id FROM member WHERE organizationId = ? AND userId = ? LIMIT 1")
      .bind(orgId, existingUser.id)
      .first<{ id: string }>();
    if (alreadyMember?.id) {
      return {
        ok: false,
        error: `${normalizedEmail} is already a member of your current company.`,
      };
    }
  }

  const invitationId = crypto.randomUUID();
  const now = Date.now();
  const expiresAt = now + 7 * 24 * 60 * 60 * 1000;

  await db
    .prepare(
      `INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId)
       VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
    )
    .bind(invitationId, orgId, normalizedEmail, input.role, expiresAt, now, inviterUserId)
    .run();

  return {
    ok: true,
    invitationId,
    email: normalizedEmail,
    role: input.role,
    acceptPath: `/accept-invite?id=${invitationId}`,
  };
}

export async function removeCompanyMember(
  db: D1Database,
  orgId: string,
  actingUserId: string,
  email: string,
): Promise<{ ok: true; removedUserId: string; email: string } | { ok: false; error: string }> {
  const normalizedEmail = email.trim().toLowerCase();
  const target = await db
    .prepare(
      `SELECT m.id AS memberId, m.userId AS userId, m.role AS role, u.email AS email
       FROM member m
       JOIN user u ON u.id = m.userId
       WHERE m.organizationId = ? AND LOWER(u.email) = ?
       LIMIT 1`,
    )
    .bind(orgId, normalizedEmail)
    .first<{ memberId: string; userId: string; role: string; email: string }>();

  if (!target) {
    return {
      ok: false,
      error: `No member with email ${normalizedEmail} found in your current company.`,
    };
  }

  if (target.userId === actingUserId) {
    return {
      ok: false,
      error: "You cannot remove yourself from your own active company.",
    };
  }

  if (target.role === "owner") {
    return {
      ok: false,
      error: "Company owners cannot be removed via this tool.",
    };
  }

  await db.batch([
    db.prepare("DELETE FROM member WHERE id = ? AND organizationId = ?").bind(target.memberId, orgId),
    db
      .prepare(
        "UPDATE session SET activeOrganizationId = NULL WHERE userId = ? AND activeOrganizationId = ?",
      )
      .bind(target.userId, orgId),
  ]);

  return { ok: true, removedUserId: target.userId, email: target.email };
}
