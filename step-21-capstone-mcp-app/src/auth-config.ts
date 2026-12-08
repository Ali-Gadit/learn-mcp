import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { BetterAuthOptions } from "better-auth";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { createCimdFetcher } from "./cimd-fetch";

export interface AuthEnvConfig {
  database: BetterAuthOptions["database"];
  secret: string;
  baseURL: string;
  d1?: D1Database;
  fetchImpl?: typeof fetch;
}

function defaultOrgSlug(userId: string): string {
  return `org-${userId.slice(0, 12).toLowerCase()}`;
}

export async function ensurePersonalOrganization(
  db: D1Database,
  user: { id: string; name?: string | null; email: string },
): Promise<string> {
  const existing = await db
    .prepare("SELECT organizationId FROM member WHERE userId = ? LIMIT 1")
    .bind(user.id)
    .first<{ organizationId: string }>();

  if (existing?.organizationId) {
    return existing.organizationId;
  }

  const orgId = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  const label =
    user.name?.trim() || user.email.split("@")[0] || "Personal";
  const now = Date.now();

  await db.batch([
    db
      .prepare(
        "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)",
      )
      .bind(orgId, `${label}'s Company`, defaultOrgSlug(orgId), now),
    db
      .prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
      )
      .bind(memberId, orgId, user.id, "manager", now),
  ]);

  return orgId;
}

export async function resolveUserActiveOrgId(
  db: D1Database,
  userId: string,
): Promise<string | null> {
  // Prefer the most recent session's activeOrganizationId if still a member.
  const fromSession = await db
    .prepare(
      `SELECT s.activeOrganizationId AS orgId
       FROM session s
       JOIN member m ON m.organizationId = s.activeOrganizationId AND m.userId = s.userId
       WHERE s.userId = ? AND s.activeOrganizationId IS NOT NULL
       ORDER BY s.updatedAt DESC
       LIMIT 1`,
    )
    .bind(userId)
    .first<{ orgId: string }>();

  if (fromSession?.orgId) {
    return fromSession.orgId;
  }

  const firstMember = await db
    .prepare(
      "SELECT organizationId AS orgId FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1",
    )
    .bind(userId)
    .first<{ orgId: string }>();

  return firstMember?.orgId ?? null;
}

export function createBetterAuth(config: AuthEnvConfig) {
  const normalizedBase = config.baseURL.replace(/\/$/, "");
  const resourceUrl = `${normalizedBase}/mcp`;

  return betterAuth({
    database: config.database,
    secret: config.secret,
    baseURL: normalizedBase,
    basePath: "/api/auth",
    disabledPaths: ["/token"],
    emailAndPassword: {
      enabled: true,
    },
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            if (config.d1) {
              await ensurePersonalOrganization(config.d1, {
                id: user.id,
                name: user.name,
                email: user.email,
              });
            }
          },
        },
      },
    },
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      organization(),
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        resource: resourceUrl,
        scopes: [
          "openid",
          "profile",
          "email",
          "offline_access",
          "mcp:read",
          "mcp:write",
          "mcp:admin",
        ],
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!config.d1 || !user) {
            return {};
          }
          const orgId =
            referenceId ||
            (await resolveUserActiveOrgId(config.d1, user.id)) ||
            (await ensurePersonalOrganization(config.d1, {
              id: user.id,
              name: user.name,
              email: user.email,
            }));

          return {
            org_id: orgId,
          };
        },
      }),
      cimd({
        fetchClientMetadataResource: createCimdFetcher(config.fetchImpl),
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });
}
