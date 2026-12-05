import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../../migrations/0001_better_auth.sql?raw";
import routingMigrationSql from "../../migrations/0002_tenant_routing.sql?raw";
import { forResolvedTenant } from "../../src/db";
import { tenantKey } from "../../src/tenant";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

const sharedOrgIds: string[] = [];
const dedicatedOrgIds: string[] = [];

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
    if (!dataLine) throw new Error(`Expected SSE line: ${raw}`);
    return JSON.parse(dataLine.slice("data: ".length)) as JsonRpcResponse;
  }
  return JSON.parse(raw) as JsonRpcResponse;
}

async function provisionCompanyUser(params: {
  email: string;
  name: string;
  tier: "shared" | "dedicated";
}): Promise<{ userId: string; orgId: string; token: string }> {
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
        password: "Password123!",
      }),
    },
  );
  expect(signUpRes.status).toBe(200);
  const signUpData = (await signUpRes.json()) as { user: { id: string } };
  const sessionCookie =
    (signUpRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

  const memberRow = await env.AUTH_DB.prepare(
    "SELECT organizationId AS orgId FROM member WHERE userId = ? LIMIT 1",
  )
    .bind(signUpData.user.id)
    .first<{ orgId: string }>();
  const orgId = memberRow!.orgId;

  if (params.tier === "dedicated") {
    dedicatedOrgIds.push(orgId);
    await env.AUTH_DB.prepare(
      `INSERT INTO tenant_routing (orgId, tier, dbBinding, updatedAt)
       VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE', ?)
       ON CONFLICT (orgId) DO UPDATE SET tier = 'dedicated', dbBinding = 'HYPERDRIVE_ENTERPRISE', updatedAt = excluded.updatedAt`,
    )
      .bind(orgId, Date.now())
      .run();
  } else {
    sharedOrgIds.push(orgId);
  }

  const dcrRes = await exports.default.fetch(
    `${baseUrl}/api/auth/oauth2/register`,
    {
      method: "POST",
      headers: { host: new URL(baseUrl).host, "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Cross-Tenant Matrix Step 08 Client",
        redirect_uris: ["https://client.example/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    },
  );
  expect(dcrRes.status).toBe(201);
  const client = (await dcrRes.json()) as { client_id: string };

  const verifier = "cross-tenant-pkce-verifier-with-more-than-43-characters-987654";
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  const authUrl = new URL(`${baseUrl}/api/auth/oauth2/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", client.client_id);
  authUrl.searchParams.set("redirect_uri", "https://client.example/callback");
  authUrl.searchParams.set("scope", "openid profile email");
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", `${baseUrl}/mcp`);

  const authRes = await exports.default.fetch(authUrl.toString(), {
    method: "GET",
    headers: { host: new URL(baseUrl).host, cookie: sessionCookie },
    redirect: "manual",
  });
  const consentQuery = new URL(
    authRes.headers.get("location") ?? "",
    baseUrl,
  ).search.slice(1);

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
      body: JSON.stringify({ accept: true, oauth_query: consentQuery }),
    },
  );
  const code = new URL(
    ((await consentRes.json()) as { url: string }).url,
  ).searchParams.get("code");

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
  const tokenJson = (await tokenRes.json()) as { access_token: string };

  return { userId: signUpData.user.id, orgId, token: tokenJson.access_token };
}

async function mcpCall(
  token: string,
  name: string,
  args: Record<string, unknown> = {},
) {
  const baseUrl = env.BETTER_AUTH_URL.replace(/\/$/, "");
  const res = await exports.default.fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      host: new URL(baseUrl).host,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  return { status: res.status, body: await parseMcpResponse(res) };
}

describe("cross-tenant semantic search & multi-tenancy isolation suite", () => {
  beforeAll(applyD1Migrations);

  afterAll(async () => {
    for (const orgId of sharedOrgIds) {
      await forResolvedTenant(
        env,
        { orgId, tier: "shared", dbBinding: "HYPERDRIVE" },
        async (tx) => {
          await tx.query("DELETE FROM policy_passages WHERE org_id = $1", [orgId]);
          await tx.query("DELETE FROM policy_documents WHERE org_id = $1", [orgId]);
          await tx.query("DELETE FROM order_items WHERE org_id = $1", [orgId]);
          await tx.query("DELETE FROM orders WHERE org_id = $1", [orgId]);
          await tx.query("DELETE FROM products WHERE org_id = $1", [orgId]);
          await tx.query("DELETE FROM categories WHERE org_id = $1", [orgId]);
          await tx.query("DELETE FROM customers WHERE org_id = $1", [orgId]);
          await tx.query("DELETE FROM company_settings WHERE org_id = $1", [orgId]);
          await tx.query("DELETE FROM tenants WHERE org_id = $1", [orgId]);
        },
      );
    }
    for (const orgId of dedicatedOrgIds) {
      await forResolvedTenant(
        env,
        { orgId, tier: "dedicated", dbBinding: "HYPERDRIVE_ENTERPRISE" },
        async (tx) => {
          await tx.query("DELETE FROM policy_passages WHERE org_id = $1", [orgId]);
          await tx.query("DELETE FROM policy_documents WHERE org_id = $1", [orgId]);
          await tx.query("DELETE FROM order_items WHERE org_id = $1", [orgId]);
          await tx.query("DELETE FROM orders WHERE org_id = $1", [orgId]);
          await tx.query("DELETE FROM products WHERE org_id = $1", [orgId]);
          await tx.query("DELETE FROM categories WHERE org_id = $1", [orgId]);
          await tx.query("DELETE FROM customers WHERE org_id = $1", [orgId]);
          await tx.query("DELETE FROM company_settings WHERE org_id = $1", [orgId]);
          await tx.query("DELETE FROM tenants WHERE org_id = $1", [orgId]);
        },
      );
    }
  });

  it("isolates policy passages, confidential policy uploads, and catalog search across Shared A, Shared C, and Dedicated Enterprise B", async () => {
    const sharedA = await provisionCompanyUser({
      email: `shared-a8-${crypto.randomUUID().slice(0, 6)}@dist.example`,
      name: "Shared A8",
      tier: "shared",
    });
    const sharedC = await provisionCompanyUser({
      email: `shared-c8-${crypto.randomUUID().slice(0, 6)}@dist.example`,
      name: "Shared C8",
      tier: "shared",
    });
    const enterpriseB = await provisionCompanyUser({
      email: `ent-b8-${crypto.randomUUID().slice(0, 6)}@retail.example`,
      name: "Enterprise B8",
      tier: "dedicated",
    });

    // Different companies receive DIFFERENT policy rules for the exact same question
    const aIntro = await mcpCall(sharedA.token, "search_sales_policy", {
      query: "introductory discount for a new customer first order",
    });
    const bIntro = await mcpCall(enterpriseB.token, "search_sales_policy", {
      query: "introductory discount for a new customer franchise location",
    });

    const aPassages = (
      aIntro.body.result as {
        structuredContent: { passages: Array<{ content: string }> };
      }
    ).structuredContent.passages;
    const bPassages = (
      bIntro.body.result as {
        structuredContent: { passages: Array<{ content: string }> };
      }
    ).structuredContent.passages;

    expect(aPassages.some((p) => p.content.includes("10% introductory discount"))).toBe(
      true,
    );
    expect(
      bPassages.some((p) => p.content.includes("capped strictly at a 5% introductory discount")),
    ).toBe(true);

    // Confidential policy uploaded into Shared A must NEVER appear in Shared C (same DB, RLS) or Enterprise B (dedicated DB)
    await mcpCall(sharedA.token, "add_policy_document", {
      documentId: "vip-rebate.md",
      title: "Secret Emerald Partner Rebate",
      content:
        "# Confidential\nRule 1: Emerald VIP syndicate members receive a 42% rebate on quantum sapphire pallets.",
    });

    const secretInA = await mcpCall(sharedA.token, "search_sales_policy", {
      query: "Emerald VIP syndicate quantum sapphire rebate",
    });
    const secretInC = await mcpCall(sharedC.token, "search_sales_policy", {
      query: "Emerald VIP syndicate quantum sapphire rebate",
    });
    const secretInB = await mcpCall(enterpriseB.token, "search_sales_policy", {
      query: "Emerald VIP syndicate quantum sapphire rebate",
    });

    expect(
      (
        secretInA.body.result as {
          structuredContent: { passages: Array<{ documentId: string }> };
        }
      ).structuredContent.passages.some((p) => p.documentId === "vip-rebate.md"),
    ).toBe(true);

    expect(
      (
        secretInC.body.result as {
          structuredContent: { abstained: boolean; passages: Array<{ documentId: string }> };
        }
      ).structuredContent.passages.some((p) => p.documentId === "vip-rebate.md"),
    ).toBe(false);

    expect(
      (
        secretInB.body.result as {
          structuredContent: { abstained: boolean; passages: Array<{ documentId: string }> };
        }
      ).structuredContent.passages.some((p) => p.documentId === "vip-rebate.md"),
    ).toBe(false);

    // RLS check without WHERE org_id returns zero rows of vip-rebate.md from Shared C's transaction
    await forResolvedTenant(
      env,
      { orgId: sharedC.orgId, tier: "shared", dbBinding: "HYPERDRIVE" },
      async (tx) => {
        const noWhere = await tx.query<{ document_id: string }>(
          "SELECT document_id FROM policy_passages WHERE document_id = 'vip-rebate.md'",
        );
        expect(noWhere.rows.length).toBe(0);
      },
    );

    // Confirm KV tenant isolation + instant revocation after membership deletion
    expect(tenantKey({ orgId: sharedA.orgId }, "settings")).not.toBe(
      tenantKey({ orgId: enterpriseB.orgId }, "settings"),
    );

    await env.AUTH_DB.prepare(
      "DELETE FROM member WHERE organizationId = ? AND userId = ?",
    )
      .bind(sharedA.orgId, sharedA.userId)
      .run();

    const afterRemoval = await mcpCall(sharedA.token, "search_sales_policy", {
      query: "introductory discount",
    });
    expect(afterRemoval.status).toBe(403);
  });
});
