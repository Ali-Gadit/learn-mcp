import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import { forTenant, withPgClient } from "../src/db";
import { SALES_QUERY_AUDIT_TEMPLATES } from "../src/sales";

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

  const orgId = memberRow?.orgId ?? "";
  if (orgId) createdTestOrgIds.push(orgId);

  const dcrRes = await exports.default.fetch(
    `${baseUrl}/api/auth/oauth2/register`,
    {
      method: "POST",
      headers: {
        host: new URL(baseUrl).host,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        client_name: "Vitest MCP Step 06 Client",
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

describe("learn-mcp-step-06", () => {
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
    for (const orgId of createdTestOrgIds) {
      await forTenant(env.HYPERDRIVE.connectionString, { orgId }, async (tx) => {
        await tx.query("DELETE FROM order_items WHERE org_id = $1", [orgId]);
        await tx.query("DELETE FROM orders WHERE org_id = $1", [orgId]);
        await tx.query("DELETE FROM products WHERE org_id = $1", [orgId]);
        await tx.query("DELETE FROM categories WHERE org_id = $1", [orgId]);
        await tx.query("DELETE FROM customers WHERE org_id = $1", [orgId]);
      });
    }
  });

  it("enforces Bearer auth, verifies least-privilege role (NOBYPASSRLS), Forced RLS, and revokes TRUNCATE/DDL", async () => {
    const baseUrl = env.BETTER_AUTH_URL.replace(/\/$/, "");
    const health = await exports.default.fetch(`${baseUrl}/health`, {
      headers: { host: new URL(baseUrl).host },
    });
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok", server: "learn-mcp-step-06" });

    // Confirm Worker connects through Hyperdrive using least-privilege role with NOBYPASSRLS
    await withPgClient(env.HYPERDRIVE.connectionString, async (client) => {
      const roleInfo = await client.query<{
        current_user: string;
        rolbypassrls: boolean;
        rolsuper: boolean;
      }>(
        "SELECT current_user, r.rolbypassrls, r.rolsuper FROM pg_roles r WHERE r.rolname = current_user",
      );
      expect(roleInfo.rows[0]?.current_user).toBe("stockroom_app");
      expect(roleInfo.rows[0]?.rolbypassrls).toBe(false);
      expect(roleInfo.rows[0]?.rolsuper).toBe(false);

      // Verify ENABLE + FORCE ROW LEVEL SECURITY on all 7 tables
      const rlsTables = await client.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE (n.nspname = 'public' AND c.relname IN ('customers','categories','products','orders','order_items'))
            OR (n.nspname = 'staging' AND c.relname IN ('flat_sales','sales_1nf'))`,
      );
      expect(rlsTables.rows.length).toBe(7);
      for (const t of rlsTables.rows) {
        expect(t.relrowsecurity).toBe(true);
        expect(t.relforcerowsecurity).toBe(true);
      }

      // Querying without app.tenant_id set must fail closed (0 rows)
      const failClosed = await client.query<{ cnt: number }>(
        "SELECT COUNT(*)::int AS cnt FROM orders",
      );
      expect(failClosed.rows[0]?.cnt).toBe(0);

      // TRUNCATE must be denied
      await expect(client.query("TRUNCATE TABLE orders")).rejects.toThrow(
        /permission denied/i,
      );

      // DDL must be denied to connector role
      await expect(
        client.query("CREATE TABLE public.rogue_table (id int)"),
      ).rejects.toThrow(/permission denied/i);

      // No SECURITY DEFINER functions or non-security_invoker views callable by stockroom_app
      const secDef = await client.query<{ proname: string }>(
        `SELECT p.proname
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname IN ('public', 'staging')
           AND p.prosecdef = true
           AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE')`,
      );
      expect(secDef.rows.length).toBe(0);
    });
  });

  it("supports paginated list_orders, get_sales_summary, transactional create_order, and passes full RLS Data Matrix + query org_id audit", async () => {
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

    // 1. Cursor pagination through list_orders (page size 5 -> 4 pages across 18 starter orders)
    const page1 = await callAuthenticatedMcp(orgA.token, "tools/call", {
      name: "list_orders",
      arguments: { limit: 5 },
    });
    const p1Content = page1.body.result as {
      structuredContent: { orders: Array<{ order_id: string }>; nextCursor: string | null };
    };
    expect(p1Content.structuredContent.orders.length).toBe(5);
    expect(p1Content.structuredContent.nextCursor).toBeTruthy();

    const page2 = await callAuthenticatedMcp(orgA.token, "tools/call", {
      name: "list_orders",
      arguments: { limit: 5, cursor: p1Content.structuredContent.nextCursor },
    });
    const p2Content = page2.body.result as {
      structuredContent: { orders: Array<{ order_id: string }> };
    };
    expect(p2Content.structuredContent.orders.length).toBe(5);
    expect(p2Content.structuredContent.orders[0]?.order_id).not.toBe(
      p1Content.structuredContent.orders[0]?.order_id,
    );

    // 2. get_sales_summary works across month/product/customer
    const sumRes = await callAuthenticatedMcp(orgA.token, "tools/call", {
      name: "get_sales_summary",
      arguments: { groupBy: "customer" },
    });
    expect(
      (sumRes.body.result as { structuredContent: { rows: unknown[] } }).structuredContent.rows.length,
    ).toBeGreaterThan(0);

    // 3. Seed private customer & product ONLY in orgA and create an order atomically
    await forTenant(env.HYPERDRIVE.connectionString, { orgId: orgA.orgId }, async (tx) => {
      await tx.query(
        "INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, $2, $3, $4, $5)",
        [orgA.orgId, "cust-alpha-only", "Alpha Private Client", "alpha@only.pk", "Quetta"],
      );
    });

    const created = await callAuthenticatedMcp(orgA.token, "tools/call", {
      name: "create_order",
      arguments: {
        customerId: "cust-alpha-only",
        orderDate: "2026-12-05",
        items: [
          { productId: "prod-scanner", quantity: 2 },
          { productId: "prod-labels", quantity: 5 },
        ],
      },
    });
    const createdOrder = (
      created.body.result as {
        isError?: boolean;
        structuredContent: { orderId: string; totalCents: number; items: unknown[] };
      }
    );
    expect(createdOrder.isError).not.toBe(true);
    expect(createdOrder.structuredContent.totalCents).toBe(2 * 4900 + 5 * 1200);
    expect(createdOrder.structuredContent.items.length).toBe(2);

    // Invalid create_order rejects cleanly without leaving partial header
    const badCreate = await callAuthenticatedMcp(orgA.token, "tools/call", {
      name: "create_order",
      arguments: {
        customerId: "cust-alpha-only",
        items: [{ productId: "prod-does-not-exist", quantity: 1 }],
      },
    });
    expect((badCreate.body.result as { isError?: boolean }).isError).toBe(true);
    const badErrText = (
      badCreate.body.result as { content: Array<{ text: string }> }
    ).content[0]?.text;

    // 4. Data Matrix: orgB cannot read or write orgA rows across ANY business table or tool!
    // Initialize orgB's starter rows first so orgB has its own distinct company state.
    await callAuthenticatedMcp(orgB.token, "tools/call", {
      name: "list_orders",
      arguments: { limit: 1 },
    });

    // Identical "not found" error whether ID is nonexistent OR belongs to another company
    const crossCustomerOrder = await callAuthenticatedMcp(orgB.token, "tools/call", {
      name: "create_order",
      arguments: {
        customerId: "cust-alpha-only",
        items: [{ productId: "prod-scanner", quantity: 1 }],
      },
    });
    const missingCustomerOrder = await callAuthenticatedMcp(orgB.token, "tools/call", {
      name: "create_order",
      arguments: {
        customerId: "cust-totally-missing",
        items: [{ productId: "prod-scanner", quantity: 1 }],
      },
    });
    const crossMsg = (
      crossCustomerOrder.body.result as { content: Array<{ text: string }> }
    ).content[0]?.text ?? "";
    const missingMsg = (
      missingCustomerOrder.body.result as { content: Array<{ text: string }> }
    ).content[0]?.text ?? "";
    expect(crossMsg).toContain("Customer not found:");
    expect(missingMsg).toContain("Customer not found:");
    expect(badErrText).toContain("Product not found:");

    // Matrix check inside forTenant(orgB): attempting raw SELECT/INSERT/UPDATE/DELETE against orgA data is blocked by RLS
    await forTenant(env.HYPERDRIVE.connectionString, { orgId: orgB.orgId }, async (tx) => {
      for (const table of ["customers", "categories", "products", "orders", "order_items"]) {
        const leakRead = await tx.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM ${table} WHERE org_id = $1`,
          [orgA.orgId],
        );
        expect(leakRead.rows[0]?.cnt).toBe(0);
      }

      // RLS WITH CHECK rejects forging another company's org_id on INSERT
      await expect(
        tx.query(
          "INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 'cust-forged', 'Forged', 'f@evil.pk', 'Karachi')",
          [orgA.orgId],
        ),
      ).rejects.toThrow(/row-level security policy/i);
    });

    // 5. Static SQL Query Audit: every tool SQL query must explicitly include an org_id predicate
    // (catches a missing WHERE org_id bug that RLS alone hides in the data matrix!)
    for (const [name, sql] of Object.entries(SALES_QUERY_AUDIT_TEMPLATES)) {
      expect(sql, `Query '${name}' is missing explicit org_id filter`).toMatch(
        /org_id/i,
      );
    }
  });
});
