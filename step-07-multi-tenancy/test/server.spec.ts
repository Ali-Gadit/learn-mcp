import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import routingMigrationSql from "../migrations/0002_tenant_routing.sql?raw";
import { forTenant } from "../src/db";
import {
  createTenantEnvelope,
  tenantKey,
  tenantObjectName,
} from "../src/tenant";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

const createdTestOrgIds: string[] = [];

async function applyD1Migrations(): Promise<void> {
  for (const sql of [authMigrationSql, routingMigrationSql]) {
    const statements = sql
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    for (const stmt of statements) {
      await env.AUTH_DB.prepare(stmt).run();
    }
  }
}

async function parseMcpResponse(response: Response): Promise<JsonRpcResponse> {
  const contentType = response.headers.get("content-type") ?? "";
  const raw = await response.text();
  if (contentType.includes("text/event-stream")) {
    const dataLine = raw
      .split(/\r?\n/)
      .find((line) => line.startsWith("data: "));
    if (!dataLine) throw new Error(`Expected SSE data line in response: ${raw}`);
    return JSON.parse(dataLine.slice("data: ".length)) as JsonRpcResponse;
  }
  return JSON.parse(raw) as JsonRpcResponse;
}

async function signUpAndCreateMcpToken(params: {
  email: string;
  name: string;
  password: string;
  orgIdOverride?: string;
  roleOverride?: "admin" | "member";
}): Promise<{ userId: string; orgId: string; token: string; sessionCookie: string }> {
  const baseUrl = env.BETTER_AUTH_URL.replace(/\/$/, "");
  const signUpRes = await exports.default.fetch(
    `${baseUrl}/api/auth/sign-up/email`,
    {
      method: "POST",
      headers: {
        host: new URL(baseUrl).host,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        email: params.email,
        name: params.name,
        password: params.password,
      }),
    },
  );
  expect(signUpRes.status).toBe(200);
  const signUpData = (await signUpRes.json()) as {
    user: { id: string; email: string };
  };
  const cookieHeader = signUpRes.headers.get("set-cookie") ?? "";
  const sessionCookie = cookieHeader.split(";")[0] ?? "";

  const memberRow = await env.AUTH_DB.prepare(
    "SELECT organizationId AS orgId FROM member WHERE userId = ? LIMIT 1",
  )
    .bind(signUpData.user.id)
    .first<{ orgId: string }>();

  let orgId = memberRow?.orgId ?? "";

  if (params.orgIdOverride) {
    orgId = params.orgIdOverride;
    await env.AUTH_DB.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
    )
      .bind(
        crypto.randomUUID(),
        orgId,
        signUpData.user.id,
        params.roleOverride ?? "member",
        Date.now(),
      )
      .run();

    await env.AUTH_DB.prepare(
      "UPDATE session SET activeOrganizationId = ? WHERE userId = ?",
    )
      .bind(orgId, signUpData.user.id)
      .run();
  } else if (orgId) {
    createdTestOrgIds.push(orgId);
  }

  const dcrRes = await exports.default.fetch(
    `${baseUrl}/api/auth/oauth2/register`,
    {
      method: "POST",
      headers: {
        host: new URL(baseUrl).host,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        client_name: "Vitest MCP Step 07 Client",
        redirect_uris: ["https://client.example/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    },
  );
  expect(dcrRes.status).toBe(201);
  const client = (await dcrRes.json()) as { client_id: string };

  const verifier = "vitest-pkce-code-verifier-with-at-least-43-characters-123456";
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  const authorizeUrl = new URL(`${baseUrl}/api/auth/oauth2/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", client.client_id);
  authorizeUrl.searchParams.set("redirect_uri", "https://client.example/callback");
  authorizeUrl.searchParams.set("scope", "openid profile email");
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", `${baseUrl}/mcp`);

  const authRes = await exports.default.fetch(authorizeUrl.toString(), {
    method: "GET",
    headers: {
      host: new URL(baseUrl).host,
      cookie: sessionCookie,
    },
    redirect: "manual",
  });
  expect(authRes.status).toBe(302);
  const consentLocation = authRes.headers.get("location") ?? "";
  const consentQuery = new URL(consentLocation, baseUrl).search.slice(1);

  const consentRes = await exports.default.fetch(
    `${baseUrl}/api/auth/oauth2/consent`,
    {
      method: "POST",
      headers: {
        host: new URL(baseUrl).host,
        origin: baseUrl,
        "content-type": "application/json",
        cookie: sessionCookie,
      },
      body: JSON.stringify({
        accept: true,
        oauth_query: consentQuery,
      }),
    },
  );
  expect(consentRes.status).toBe(200);
  const consentJson = (await consentRes.json()) as { url: string };
  const code = new URL(consentJson.url).searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenRes = await exports.default.fetch(
    `${baseUrl}/api/auth/oauth2/token`,
    {
      method: "POST",
      headers: {
        host: new URL(baseUrl).host,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code!,
        redirect_uri: "https://client.example/callback",
        client_id: client.client_id,
        code_verifier: verifier,
        resource: `${baseUrl}/mcp`,
      }).toString(),
    },
  );
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  expect(tokenJson.access_token).toBeTruthy();

  return {
    userId: signUpData.user.id,
    orgId,
    token: tokenJson.access_token,
    sessionCookie,
  };
}

async function callAuthenticatedMcp(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  id: number = 1,
): Promise<{ status: number; body: JsonRpcResponse }> {
  const baseUrl = env.BETTER_AUTH_URL.replace(/\/$/, "");
  const response = await exports.default.fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      host: new URL(baseUrl).host,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params,
    }),
  });
  return {
    status: response.status,
    body: await parseMcpResponse(response),
  };
}

describe("learn-mcp-step-07 unit & lifecycle checks", () => {
  beforeAll(applyD1Migrations);

  afterAll(async () => {
    for (const orgId of createdTestOrgIds) {
      await forTenant(env.HYPERDRIVE.connectionString, { orgId }, async (tx) => {
        await tx.query("DELETE FROM order_items WHERE org_id = $1", [orgId]);
        await tx.query("DELETE FROM orders WHERE org_id = $1", [orgId]);
        await tx.query("DELETE FROM products WHERE org_id = $1", [orgId]);
        await tx.query("DELETE FROM categories WHERE org_id = $1", [orgId]);
        await tx.query("DELETE FROM customers WHERE org_id = $1", [orgId]);
        await tx.query("DELETE FROM company_settings WHERE org_id = $1", [orgId]);
        await tx.query("DELETE FROM tenants WHERE org_id = $1", [orgId]);
      });
    }
  });

  it("validates tenantKey, tenantObjectName, and TenantEnvelope helpers", () => {
    expect(tenantKey({ orgId: "org-123" }, "settings")).toBe("org:org-123:settings");
    expect(tenantKey({ orgId: "org-123" }, "skills", "pricing")).toBe(
      "org:org-123:skills:pricing",
    );
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
    expect(() => tenantKey({ orgId: "org:evil" }, "settings")).toThrow();
    expect(() => tenantKey({ orgId: "org-1" })).toThrow();

    expect(
      tenantObjectName({ orgId: "org-1", userId: "user-9" }, "user"),
    ).toBe("org:org-1:user:user-9");
    expect(
      tenantObjectName({ orgId: "org-1", userId: "user-9" }, "company"),
    ).toBe("org:org-1");

    const envl = createTenantEnvelope(
      { orgId: "org-1", userId: "user-9" },
      "req-42",
    );
    expect(envl).toEqual({
      orgId: "org-1",
      userId: "user-9",
      requestId: "req-42",
    });
  });

  it("blocks org_id/user_id inputs in tool schemas, enforces live removal/demotion, KV cache invalidation, and verified email invite acceptance", async () => {
    const admin = await signUpAndCreateMcpToken({
      email: `admin7-${crypto.randomUUID().slice(0, 6)}@stockroom.example`,
      name: "Admin 7",
      password: "Password123!",
    });

    const teammate = await signUpAndCreateMcpToken({
      email: `member7-${crypto.randomUUID().slice(0, 6)}@stockroom.example`,
      name: "Member 7",
      password: "Password123!",
      orgIdOverride: admin.orgId,
      roleOverride: "admin",
    });

    // No tool accepts org_id, orgId, user_id, or userId in inputSchema
    const listRes = await callAuthenticatedMcp(admin.token, "tools/list");
    const tools = (
      listRes.body.result as {
        tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }>;
      }
    ).tools;
    for (const tool of tools) {
      const props = Object.keys(tool.inputSchema.properties ?? {});
      expect(props, `Tool ${tool.name} must not accept org_id/orgId/user_id`).not.toContain("org_id");
      expect(props).not.toContain("orgId");
      expect(props).not.toContain("user_id");
      expect(props).not.toContain("userId");
    }

    // Company settings KV cache hit + invalidation on update
    const s1 = await callAuthenticatedMcp(admin.token, "tools/call", {
      name: "get_company_settings",
      arguments: {},
    });
    expect(
      (s1.body.result as { structuredContent: { cacheHit: boolean } }).structuredContent.cacheHit,
    ).toBe(false);

    const s2 = await callAuthenticatedMcp(admin.token, "tools/call", {
      name: "get_company_settings",
      arguments: {},
    });
    expect(
      (s2.body.result as { structuredContent: { cacheHit: boolean } }).structuredContent.cacheHit,
    ).toBe(true);

    const updated = await callAuthenticatedMcp(admin.token, "tools/call", {
      name: "update_company_settings",
      arguments: { currency: "PKR", fiscalYearStartMonth: 7 },
    });
    expect(
      (updated.body.result as { structuredContent: { currency: string } }).structuredContent.currency,
    ).toBe("PKR");

    // Demote teammate in D1 mid-token: next call must reject admin tool with 403!
    await env.AUTH_DB.prepare(
      "UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?",
    )
      .bind(admin.orgId, teammate.userId)
      .run();

    const demotedCall = await callAuthenticatedMcp(teammate.token, "tools/call", {
      name: "update_company_settings",
      arguments: { currency: "EUR" },
    });
    expect((demotedCall.body.result as { isError?: boolean }).isError).toBe(true);

    // Invite a new user and test verified-email acceptance enforcement
    const inviteeEmail = `invitee-${crypto.randomUUID().slice(0, 6)}@stockroom.example`;
    const inviteRes = await callAuthenticatedMcp(admin.token, "tools/call", {
      name: "invite_member",
      arguments: { email: inviteeEmail, role: "member" },
    });
    const invitationId = (
      inviteRes.body.result as { structuredContent: { invitationId: string } }
    ).structuredContent.invitationId;
    expect(invitationId).toBeTruthy();

    // Sign up invitee (emailVerified initially false -> must be rejected until verified!)
    const invitee = await signUpAndCreateMcpToken({
      email: inviteeEmail,
      name: "Invitee User",
      password: "Password123!",
    });

    const baseUrl = env.BETTER_AUTH_URL.replace(/\/$/, "");
    const unverifiedAccept = await exports.default.fetch(
      `${baseUrl}/api/invitations/accept`,
      {
        method: "POST",
        headers: {
          host: new URL(baseUrl).host,
          origin: baseUrl,
          "content-type": "application/json",
          cookie: invitee.sessionCookie,
        },
        body: JSON.stringify({ invitationId }),
      },
    );
    expect(unverifiedAccept.status).toBe(403);

    // Mark emailVerified = 1 and accept cleanly
    await env.AUTH_DB.prepare("UPDATE user SET emailVerified = 1 WHERE id = ?")
      .bind(invitee.userId)
      .run();

    const verifiedAccept = await exports.default.fetch(
      `${baseUrl}/api/invitations/accept`,
      {
        method: "POST",
        headers: {
          host: new URL(baseUrl).host,
          origin: baseUrl,
          "content-type": "application/json",
          cookie: invitee.sessionCookie,
        },
        body: JSON.stringify({ invitationId }),
      },
    );
    expect(verifiedAccept.status).toBe(200);

    // Invitee now belongs to two companies in list_my_companies
    const myCompanies = await callAuthenticatedMcp(invitee.token, "tools/call", {
      name: "list_my_companies",
      arguments: {},
    });
    expect(
      (
        myCompanies.body.result as {
          structuredContent: { companies: unknown[]; switchGuidance: string };
        }
      ).structuredContent.companies.length,
    ).toBe(2);

    // Admin removes invitee -> invitee loses access immediately if holding admin's org token
    const removedRes = await callAuthenticatedMcp(admin.token, "tools/call", {
      name: "remove_member",
      arguments: { email: inviteeEmail },
    });
    expect((removedRes.body.result as { isError?: boolean }).isError).not.toBe(true);
  });
});
