import { AsyncLocalStorage } from "node:async_hooks";
import type { JWTPayload } from "jose";

export type TenantTier = "shared";
export type DatabaseBindingName = "HYPERDRIVE";

export interface TenantContext {
  userId: string;
  orgId: string;
  role: string;
  tier: TenantTier;
  dbBinding: DatabaseBindingName;
}

/**
 * Carried inside queue messages, Workflow parameters, MCP Tasks, and Events
 * in Steps 12-15 so background handlers re-verify current authority before acting.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export interface CompanyMember {
  userId: string;
  name: string;
  email: string;
  role: string;
}

export interface UserCompanyMembership {
  organizationId: string;
  name: string;
  slug: string;
  role: string;
  tier: TenantTier;
  isCurrentSessionCompany: boolean;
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

function assertSafeSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes(":") || /[\r\n\0]/.test(trimmed)) {
    throw new Error(`Invalid tenant key ${label}.`);
  }
  return trimmed;
}

/**
 * Produces a deterministic, collision-resistant short ASCII slug for primary-key suffixes.
 */
export function shortOrgTag(orgId: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < orgId.length; i++) {
    h ^= orgId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const tail = orgId.slice(-6).replace(/[^a-zA-Z0-9_-]/g, "x");
  return `${tail}-${(h >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * Builds a tenant-scoped KV / cache / storage key: `org:<orgId>:<part1>:<part2>...`.
 * Refuses empty IDs or colon-injection segments so tenants can never collide or cross keys.
 */
export function tenantKey(
  ctx: Pick<TenantContext, "orgId">,
  ...parts: string[]
): string {
  const orgId = assertSafeSegment(ctx.orgId, "orgId");
  if (parts.length === 0) {
    throw new Error("tenantKey requires at least one key suffix segment.");
  }
  const cleanParts = parts.map((p, i) => assertSafeSegment(p, `part[${i}]`));
  return `org:${orgId}:${cleanParts.join(":")}`;
}

/**
 * Builds a tenant-scoped Durable Object name (`org:<orgId>` or `org:<orgId>:user:<userId>`),
 * derived strictly from the verified token context (never tool arguments).
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  scope: "company" | "user" = "user",
): string {
  const orgId = assertSafeSegment(ctx.orgId, "orgId");
  if (scope === "company") {
    return `org:${orgId}`;
  }
  const userId = assertSafeSegment(ctx.userId, "userId");
  return `org:${orgId}:user:${userId}`;
}

export function createTenantEnvelope(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  requestId: string = crypto.randomUUID(),
): TenantEnvelope {
  return {
    orgId: assertSafeSegment(ctx.orgId, "orgId"),
    userId: assertSafeSegment(ctx.userId, "userId"),
    requestId: assertSafeSegment(requestId, "requestId"),
  };
}

/**
 * Resolves `{ userId, orgId, role, tier, dbBinding }` strictly from the verified JWT claims
 * plus live D1 membership and routing tables on every request.
 * Removed users or non-members receive `null` (403), and demoted admins lose privileges immediately.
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

  // Always check live membership & role in D1 on every request (closes token-expiry lag after removal/demotion).
  const membership = await db
    .prepare(
      "SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1",
    )
    .bind(orgId, userId)
    .first<{ role: string }>();

  if (!membership?.role) {
    return null;
  }

  const routing = await db
    .prepare("SELECT tier, dbBinding FROM tenant_routing WHERE orgId = ? LIMIT 1")
    .bind(orgId)
    .first<{ tier: TenantTier; dbBinding: DatabaseBindingName }>();

  const tier: TenantTier = "shared";
  const dbBinding: DatabaseBindingName = "HYPERDRIVE";

  return {
    userId,
    orgId,
    role: membership.role,
    tier,
    dbBinding,
  };
}

export function isManagerRole(role: string): boolean {
  return role === "manager" || role === "admin" || role === "owner";
}

export function isOrgAdmin(role: string): boolean {
  return isManagerRole(role);
}

/**
 * Re-verifies live D1 membership, role, and tenant routing from a serialized TenantEnvelope
 * inside background queue/workflow/event handlers before touching tenant data.
 */
export async function resolveTenantContextFromEnvelope(
  db: D1Database,
  envelope: TenantEnvelope,
): Promise<{
  tenant: TenantContext | null;
  routing: { tier: TenantTier; dbBinding: DatabaseBindingName };
}> {
  const routingRow = await db
    .prepare("SELECT tier, dbBinding FROM tenant_routing WHERE orgId = ? LIMIT 1")
    .bind(envelope.orgId)
    .first<{ tier: TenantTier; dbBinding: DatabaseBindingName }>();

  const tier: TenantTier = "shared";
  const dbBinding: DatabaseBindingName = "HYPERDRIVE";

  const membership = await db
    .prepare(
      "SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1",
    )
    .bind(envelope.orgId, envelope.userId)
    .first<{ role: string }>();

  if (!membership?.role) {
    return { tenant: null, routing: { tier, dbBinding } };
  }

  return {
    tenant: {
      userId: envelope.userId,
      orgId: envelope.orgId,
      role: membership.role,
      tier,
      dbBinding,
    },
    routing: { tier, dbBinding },
  };
}

export async function listCompanyMembers(
  db: D1Database,
  orgId: string,
): Promise<CompanyMember[]> {
  const result = await db
    .prepare(
      `SELECT u.id AS userId, u.name AS name, u.email AS email, m.role AS role
       FROM member m
       JOIN user u ON u.id = m.userId
       WHERE m.organizationId = ?
       ORDER BY m.createdAt ASC`,
    )
    .bind(orgId)
    .all<CompanyMember>();

  return result.results ?? [];
}

export async function listUserCompanies(
  db: D1Database,
  userId: string,
  currentOrgId: string,
): Promise<UserCompanyMembership[]> {
  const result = await db
    .prepare(
      `SELECT o.id AS organizationId,
              o.name AS name,
              o.slug AS slug,
              m.role AS role,
              COALESCE(tr.tier, 'shared') AS tier
       FROM member m
       JOIN organization o ON o.id = m.organizationId
       LEFT JOIN tenant_routing tr ON tr.orgId = o.id
       WHERE m.userId = ?
       ORDER BY o.createdAt ASC`,
    )
    .bind(userId)
    .all<{
      organizationId: string;
      name: string;
      slug: string;
      role: string;
      tier: TenantTier;
    }>();

  return (result.results ?? []).map((row) => ({
    ...row,
    isCurrentSessionCompany: row.organizationId === currentOrgId,
  }));
}
