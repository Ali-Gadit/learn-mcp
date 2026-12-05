import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import { withPgClient } from "../src/db";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

const createdTestOrgIds: string[] = [];

async function parseMcpResponse(response: Response): Promise<JsonRpcResponse> {
  const contentType = response.headers.get("content-type") ?? "";
  const raw = await response.text();
  if (contentType.includes("text/event-stream")) {
    const dataLine = raw
      .split(/\r?\n/)
      .find((line) => line.startsWith("data: "));
    if (!dataLine) {
      throw new Error(`Expected SSE data line in response: ${raw}`);
    }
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
        client_name: "Vitest MCP Step 05 Client",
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

describe("learn-mcp-step-05", () => {
  beforeAll(async () => {
    const statements = authMigrationSql
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    for (const stmt of statements) {
      await env.AUTH_DB.prepare(stmt).run();
    }
  });

  afterAll(async () => {
    if (createdTestOrgIds.length === 0) return;
    await withPgClient(env.DATABASE_URL, async (client) => {
      await client.query("DELETE FROM order_items WHERE org_id = ANY($1)", [createdTestOrgIds]);
      await client.query("DELETE FROM orders WHERE org_id = ANY($1)", [createdTestOrgIds]);
      await client.query("DELETE FROM products WHERE org_id = ANY($1)", [createdTestOrgIds]);
      await client.query("DELETE FROM categories WHERE org_id = ANY($1)", [createdTestOrgIds]);
      await client.query("DELETE FROM customers WHERE org_id = ANY($1)", [createdTestOrgIds]);
      await client.query("DELETE FROM staging.flat_sales WHERE org_id = ANY($1)", [createdTestOrgIds]);
    });
  });

  it("enforces Bearer auth and serves step-05 OAuth discovery + /health", async () => {
    const baseUrl = env.BETTER_AUTH_URL.replace(/\/$/, "");
    const health = await exports.default.fetch(`${baseUrl}/health`, {
      headers: { host: new URL(baseUrl).host },
    });
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok", server: "learn-mcp-step-05" });

    const unauth = await exports.default.fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        host: new URL(baseUrl).host,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain("oauth-protected-resource");
  });

  it("exposes 3NF schema, answers all 10 sales questions, compares spreadsheet anomalies, and isolates companies in Neon", async () => {
    const orgA = await signUpAndCreateMcpToken({
      email: `orga-${crypto.randomUUID().slice(0, 6)}@stockroom.example`,
      name: "Org A Owner",
      password: "Password123!",
    });

    const orgB = await signUpAndCreateMcpToken({
      email: `orgb-${crypto.randomUUID().slice(0, 6)}@stockroom.example`,
      name: "Org B Owner",
      password: "Password123!",
    });

    const toolsList = await callAuthenticatedMcp(orgA.token, "tools/list");
    const toolNames = (
      (toolsList.body.result as { tools: Array<{ name: string }> }).tools ?? []
    ).map((t) => t.name);
    expect(toolNames).toContain("describe_schema");
    expect(toolNames).toContain("answer_business_question");
    expect(toolNames).toContain("compare_designs");
    expect(toolNames).toContain("list_company_members");
    expect(toolNames).not.toContain("create_note");

    // 1. describe_schema returns staging + normalized 3NF tables
    const schemaRes = await callAuthenticatedMcp(orgA.token, "tools/call", {
      name: "describe_schema",
      arguments: {},
    });
    const schemaTables = (
      schemaRes.body.result as {
        structuredContent: { tables: Array<{ schema: string; table: string }> };
      }
    ).structuredContent.tables.map((t) => `${t.schema}.${t.table}`);
    expect(schemaTables).toContain("staging.flat_sales");
    expect(schemaTables).toContain("staging.sales_1nf");
    expect(schemaTables).toContain("public.customers");
    expect(schemaTables).toContain("public.categories");
    expect(schemaTables).toContain("public.products");
    expect(schemaTables).toContain("public.orders");
    expect(schemaTables).toContain("public.order_items");

    // 2. historical_price_impact proves intentional unit_price_cents copy works
    const priceImpact = await callAuthenticatedMcp(orgA.token, "tools/call", {
      name: "answer_business_question",
      arguments: { question: "historical_price_impact" },
    });
    const priceRows = (
      priceImpact.body.result as {
        structuredContent: {
          rows: Array<{ current_price_cents: number; sold_unit_price_cents: number }>;
        };
      }
    ).structuredContent.rows;
    expect(priceRows.length).toBeGreaterThan(0);
    expect(priceRows[0]?.current_price_cents).toBe(4900);
    expect(priceRows[0]?.sold_unit_price_cents).toBe(4500);

    // 3. compare_designs demonstrates update anomaly (2 cities in flat vs 1 in 3NF)
    const cityCompare = await callAuthenticatedMcp(orgA.token, "tools/call", {
      name: "compare_designs",
      arguments: { comparison: "customer_city_mismatch" },
    });
    const cityStructured = (
      cityCompare.body.result as {
        structuredContent: {
          flatSpreadsheetRows: Array<{ customer_city: string }>;
          normalized3nfRows: Array<{ canonical_city: string }>;
        };
      }
    ).structuredContent;
    expect(cityStructured.flatSpreadsheetRows.length).toBe(2);
    expect(cityStructured.normalized3nfRows.length).toBe(1);
    expect(cityStructured.normalized3nfRows[0]?.canonical_city).toBe("Lahore");

    // 3b. Smoke-check all remaining business questions and design comparisons
    for (const q of [
      "monthly_revenue",
      "top_products",
      "revenue_by_category",
      "orders_by_city",
      "average_order_value",
      "repeat_customers",
      "monthly_order_volume",
      "customer_order_summary",
    ]) {
      const r = await callAuthenticatedMcp(orgA.token, "tools/call", {
        name: "answer_business_question",
        arguments: { question: q },
      });
      expect((r.body.result as { isError?: boolean }).isError).not.toBe(true);
    }

    for (const cmp of [
      "multi_product_cells",
      "price_history_vs_catalog",
      "delete_anomaly_risk",
    ]) {
      const r = await callAuthenticatedMcp(orgA.token, "tools/call", {
        name: "compare_designs",
        arguments: { comparison: cmp },
      });
      expect((r.body.result as { isError?: boolean }).isError).not.toBe(true);
    }

    // 4. Tenant isolation in real Neon Postgres: add a private customer+order ONLY in orgA
    await withPgClient(env.DATABASE_URL, async (client) => {
      await client.query(
        "INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, $2, $3, $4, $5)",
        [orgA.orgId, "cust-only-a", "Alpha Secret Buyer", "alpha@secret.pk", "Quetta"],
      );
      await client.query(
        "INSERT INTO orders (org_id, order_id, customer_id, order_date, status, total_cents) VALUES ($1, $2, $3, DATE '2026-11-30', 'completed', 99900)",
        [orgA.orgId, "ord-only-a", "cust-only-a"],
      );

      // Composite FK (org_id, customer_id) makes cross-company links fail at Postgres level
      await expect(
        client.query(
          "INSERT INTO orders (org_id, order_id, customer_id, order_date, status, total_cents) VALUES ($1, $2, $3, DATE '2026-11-30', 'completed', 500)",
          [orgB.orgId, "ord-cross-fail", "cust-only-a"],
        ),
      ).rejects.toThrow(/foreign key constraint/i);
    });

    const orgACustomers = await callAuthenticatedMcp(orgA.token, "tools/call", {
      name: "answer_business_question",
      arguments: { question: "best_customers" },
    });
    const orgANames = (
      orgACustomers.body.result as {
        structuredContent: { rows: Array<{ customer_name: string }> };
      }
    ).structuredContent.rows.map((r) => r.customer_name);
    expect(orgANames).toContain("Alpha Secret Buyer");

    const orgBCustomers = await callAuthenticatedMcp(orgB.token, "tools/call", {
      name: "answer_business_question",
      arguments: { question: "best_customers" },
    });
    const orgBNames = (
      orgBCustomers.body.result as {
        structuredContent: { rows: Array<{ customer_name: string }> };
      }
    ).structuredContent.rows.map((r) => r.customer_name);
    expect(orgBNames).not.toContain("Alpha Secret Buyer");
  });
});
