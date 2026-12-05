import { AsyncLocalStorage } from "node:async_hooks";
import type { JWTPayload } from "jose";

export interface TenantContext {
  userId: string;
  orgId: string;
  role: string;
}

export interface CompanyMember {
  userId: string;
  name: string;
  email: string;
  role: string;
}

const tenantStorage = new AsyncLocalStorage<TenantContext>();

export function runWithTenantContext<T>(
  ctx: TenantContext,
  fn: () => T,
): T {
  return tenantStorage.run(ctx, fn);
}

export function getTenantContext(): TenantContext {
  const ctx = tenantStorage.getStore();
  if (!ctx) {
    throw new Error("Missing tenant context: /mcp request was not authorized.");
  }
  return ctx;
}

/**
 * Resolves the caller's verified identity (`sub` and `org_id` from the JWT)
 * and re-checks current company membership & role in D1 on every request.
 */
export async function resolveTenantContext(
  db: D1Database,
  claims: JWTPayload,
): Promise<TenantContext | null> {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  if (!userId) {
    return null;
  }

  let orgId = typeof claims.org_id === "string" ? claims.org_id : "";

  if (!orgId) {
    const fallback = await db
      .prepare(
        "SELECT organizationId AS orgId FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1",
      )
      .bind(userId)
      .first<{ orgId: string }>();
    orgId = fallback?.orgId ?? "";
  }

  if (!orgId) {
    return null;
  }

  // Always check current role from D1 on every call (never trust stale role claims).
  const membership = await db
    .prepare(
      "SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1",
    )
    .bind(orgId, userId)
    .first<{ role: string }>();

  if (!membership?.role) {
    return null;
  }

  return {
    userId,
    orgId,
    role: membership.role,
  };
}

export function isOrgAdmin(role: string): boolean {
  return role === "admin" || role === "owner";
}

export async function listCompanyMembers(
  db: D1Database,
  orgId: string,
): Promise<CompanyMember[]> {
  const rows = await db
    .prepare(
      `SELECT m.userId AS userId, u.name AS name, u.email AS email, m.role AS role
       FROM member m
       JOIN user u ON u.id = m.userId
       WHERE m.organizationId = ?
       ORDER BY m.createdAt ASC`,
    )
    .bind(orgId)
    .all<CompanyMember>();

  return rows.results ?? [];
}
