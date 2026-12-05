import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import routingMigrationSql from "../migrations/0002_tenant_routing.sql?raw";
import { forTenant } from "../src/db";
import {
  assertValidEmbeddings,
  EMBEDDING_DIMENSIONS,
  embed,
} from "../src/embeddings";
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
        client_name: "Vitest MCP Step 08 Client",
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

describe("learn-mcp-step-08 unit, semantic search, and auth checks", () => {
  beforeAll(applyD1Migrations);

  afterAll(async () => {
    for (const orgId of createdTestOrgIds) {
      await forTenant(env.HYPERDRIVE.connectionString, { orgId }, async (tx) => {
        await tx.query("DELETE FROM policy_passages WHERE org_id = $1", [orgId]);
        await tx.query("DELETE FROM policy_documents WHERE org_id = $1", [orgId]);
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

  it("validates 1024-dim embed() vectors and tenantKey/tenantObjectName invariants", async () => {
    const vectors = await embed(
      ["introductory discount for new distributor accounts"],
      { useTestEmbedder: true },
    );
    expect(vectors.length).toBe(1);
    expect(vectors[0]!.length).toBe(EMBEDDING_DIMENSIONS);
    expect(() => assertValidEmbeddings([[0.1, 0.2]], 1)).toThrow(/expected 1024/);

    expect(tenantKey({ orgId: "org-123" }, "settings")).toBe("org:org-123:settings");
    expect(tenantObjectName({ orgId: "org-1", userId: "user-9" }, "user")).toBe(
      "org:org-1:user:user-9",
    );
    expect(createTenantEnvelope({ orgId: "org-1", userId: "user-9" }, "req-1")).toEqual({
      orgId: "org-1",
      userId: "user-9",
      requestId: "req-1",
    });
  });

  it("exposes semantic search tools cleanly, cites passages, abstains off-topic, boosts SKUs, and enforces admin policy writes", async () => {
    const admin = await signUpAndCreateMcpToken({
      email: `admin8-${crypto.randomUUID().slice(0, 6)}@stockroom.example`,
      name: "Admin 8",
      password: "Password123!",
    });

    const teammate = await signUpAndCreateMcpToken({
      email: `member8-${crypto.randomUUID().slice(0, 6)}@stockroom.example`,
      name: "Member 8",
      password: "Password123!",
      orgIdOverride: admin.orgId,
      roleOverride: "admin",
    });

    // Ensure no tool accepts org_id/orgId/user_id/userId
    const listRes = await callAuthenticatedMcp(admin.token, "tools/list");
    const tools = (
      listRes.body.result as {
        tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }>;
      }
    ).tools;
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        "search_sales_policy",
        "find_products",
        "add_policy_document",
      ]),
    );
    for (const tool of tools) {
      const props = Object.keys(tool.inputSchema.properties ?? {});
      expect(props).not.toContain("org_id");
      expect(props).not.toContain("orgId");
      expect(props).not.toContain("user_id");
      expect(props).not.toContain("userId");
    }

    // 1. Answerable policy search cites documentId + line and does not abstain
    const policyHit = await callAuthenticatedMcp(admin.token, "tools/call", {
      name: "search_sales_policy",
      arguments: {
        query: "What introductory discount can a new customer get on their first order above $250?",
      },
    });
    const policyHitData = (
      policyHit.body.result as {
        structuredContent: {
          abstained: boolean;
          passages: Array<{ documentId: string; line: number; content: string; similarity: number }>;
        };
      }
    ).structuredContent;
    expect(policyHitData.abstained).toBe(false);
    expect(policyHitData.passages.length).toBeGreaterThan(0);
    expect(policyHitData.passages[0]?.documentId).toBe("discounts.md");

    // 2. Unanswerable off-topic query abstains cleanly
    const offTopic = await callAuthenticatedMcp(admin.token, "tools/call", {
      name: "search_sales_policy",
      arguments: {
        query: "Does Stockroom reimburse airfare and luxury hotel meals for international conferences?",
      },
    });
    const offTopicData = (
      offTopic.body.result as {
        structuredContent: { abstained: boolean; passages: unknown[] };
      }
    ).structuredContent;
    expect(offTopicData.abstained).toBe(true);
    expect(offTopicData.passages).toEqual([]);

    // 3. Hybrid product search resolves exact SKU top-1
    const skuSearch = await callAuthenticatedMcp(admin.token, "tools/call", {
      name: "find_products",
      arguments: { query: "STK-IOT-004", limit: 3 },
    });
    expect(skuSearch.body.error, JSON.stringify(skuSearch.body)).toBeUndefined();
    expect(
      (skuSearch.body.result as { isError?: boolean })?.isError,
      JSON.stringify(skuSearch.body),
    ).not.toBe(true);
    const skuData = (
      skuSearch.body.result as {
        structuredContent: {
          products: Array<{ productId: string; sku: string; matchedBy: string }>;
        };
      }
    ).structuredContent;
    expect(skuData.products[0]?.productId).toBe("prod-sensor");
    expect(skuData.products[0]?.matchedBy).toBe("hybrid");

    // 4. Meaning-based product search finds cold-chain sensor
    const semanticProd = await callAuthenticatedMcp(admin.token, "tools/call", {
      name: "find_products",
      arguments: { query: "cold storage vaccine temperature monitor", limit: 3 },
    });
    const semanticData = (
      semanticProd.body.result as {
        structuredContent: { products: Array<{ productId: string }> };
      }
    ).structuredContent;
    expect(semanticData.products.map((p) => p.productId)).toContain("prod-sensor");

    // 5. Admin uploads a new policy document; searchable immediately afterward
    const addRes = await callAuthenticatedMcp(admin.token, "tools/call", {
      name: "add_policy_document",
      arguments: {
        documentId: "warranty.md",
        title: "Stockroom Extended Warranty Policy",
        content:
          "# Extended Warranty\nRule 1: Extended 24-month calibration warranty covers cold-chain sensors when registered within 30 days.\nRule 2: Battery replacements for handheld barcode scanners carry a 12-month warranty.",
      },
    });
    expect(
      (
        addRes.body.result as {
          structuredContent: { documentId: string; passageCount: number };
        }
      ).structuredContent.passageCount,
    ).toBe(2);

    const warrantySearch = await callAuthenticatedMcp(admin.token, "tools/call", {
      name: "search_sales_policy",
      arguments: { query: "extended 24-month calibration warranty for sensors" },
    });
    const warrantyData = (
      warrantySearch.body.result as {
        structuredContent: {
          abstained: boolean;
          passages: Array<{ documentId: string; line: number }>;
        };
      }
    ).structuredContent;
    expect(warrantyData.abstained).toBe(false);
    expect(warrantyData.passages.some((p) => p.documentId === "warranty.md")).toBe(true);

    // 6. Oversized document > 12,000 chars rejected by validation
    const hugeDoc = await callAuthenticatedMcp(admin.token, "tools/call", {
      name: "add_policy_document",
      arguments: {
        documentId: "too-big.md",
        title: "Oversized",
        content: "Rule 1: ".repeat(2000),
      },
    });
    expect(
      hugeDoc.body.error !== undefined ||
        (hugeDoc.body.result as { isError?: boolean })?.isError === true,
    ).toBe(true);

    // 7. Demote teammate in D1 -> add_policy_document must fail with 403 Forbidden
    await env.AUTH_DB.prepare(
      "UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?",
    )
      .bind(admin.orgId, teammate.userId)
      .run();

    const demotedWrite = await callAuthenticatedMcp(teammate.token, "tools/call", {
      name: "add_policy_document",
      arguments: {
        documentId: "hack.md",
        title: "Unauthorized",
        content: "Rule 1: Unauthorized users must never index policy documents.",
      },
    });
    expect((demotedWrite.body.result as { isError?: boolean }).isError).toBe(true);
  });
});
