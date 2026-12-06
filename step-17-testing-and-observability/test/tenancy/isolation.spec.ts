import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../../migrations/0001_better_auth.sql?raw";
import routingMigrationSql from "../../migrations/0002_tenant_routing.sql?raw";
import { forResolvedTenant } from "../../src/db";
import {
  handleOrderImportQueueBatch,
  type ImportQueueMessage,
  parseAndValidateOrderCsv,
} from "../../src/importer";
import { createTenantEnvelope } from "../../src/tenant";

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
        client_name: "Cross-Tenant Matrix Step 09 Client",
        redirect_uris: ["https://client.example/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    },
  );
  expect(dcrRes.status).toBe(201);
  const client = (await dcrRes.json()) as { client_id: string };

  const verifier = "cross-tenant-pkce-verifier-with-more-than-43-characters-step12";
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

async function mcpMethod(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  const baseUrl = env.BETTER_AUTH_URL.replace(/\/$/, "");
  const res = await exports.default.fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      host: new URL(baseUrl).host,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    }),
  });
  return { status: res.status, headers: res.headers, body: await parseMcpResponse(res) };
}

async function mcpCall(
  token: string,
  name: string,
  args: Record<string, unknown> = {},
) {
  return mcpMethod(token, "tools/call", { name, arguments: args });
}

describe("cross-tenant widget & tool isolation suite (shared + dedicated tiers)", () => {
  beforeAll(applyD1Migrations);

  afterAll(async () => {
    for (const orgId of sharedOrgIds) {
      await forResolvedTenant(
        env,
        { orgId, tier: "shared", dbBinding: "HYPERDRIVE" },
        async (tx) => {
          await tx.query("DELETE FROM import_row_results WHERE org_id = $1", [orgId]);
          await tx.query("DELETE FROM imports WHERE org_id = $1", [orgId]);
          await tx.query("DELETE FROM company_playbooks WHERE org_id = $1", [orgId]);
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
          await tx.query("DELETE FROM import_row_results WHERE org_id = $1", [orgId]);
          await tx.query("DELETE FROM imports WHERE org_id = $1", [orgId]);
          await tx.query("DELETE FROM company_playbooks WHERE org_id = $1", [orgId]);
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

  it("scopes OrdersTable, SalesChart, and OrderForm widget payloads & callbacks strictly to the signed-in company", async () => {
    const sharedA = await provisionCompanyUser({
      email: `shared-a9-${crypto.randomUUID().slice(0, 6)}@dist.example`,
      name: "Shared A9",
      tier: "shared",
    });
    const enterpriseB = await provisionCompanyUser({
      email: `ent-b9-${crypto.randomUUID().slice(0, 6)}@retail.example`,
      name: "Enterprise B9",
      tier: "dedicated",
    });

    // Seed private VIP customer only in Shared A and place a high-value order
    await forResolvedTenant(
      env,
      { orgId: sharedA.orgId, tier: "shared", dbBinding: "HYPERDRIVE" },
      async (tx) => {
        await tx.query(
          "INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 'cust-vip-alpha', 'Alpha Confidential Mart', 'alpha@secret.pk', 'Quetta')",
          [sharedA.orgId],
        );
      },
    );

    const aCreate = await mcpCall(sharedA.token, "create_order", {
      customerId: "cust-vip-alpha",
      status: "completed",
      items: [{ productId: "prod-scale", quantity: 3 }],
    });
    const aOrderId = (
      aCreate.body.result as { structuredContent: { orderId: string } }
    ).structuredContent.orderId;

    // 1. OrderForm widget payload (open_order_form) for A includes cust-vip-alpha; Enterprise B's form does NOT
    const aForm = await mcpCall(sharedA.token, "open_order_form");
    const bForm = await mcpCall(enterpriseB.token, "open_order_form");
    const aCustomerIds = (
      aForm.body.result as { structuredContent: { customers: Array<{ customer_id: string }> } }
    ).structuredContent.customers.map((c) => c.customer_id);
    const bCustomerIds = (
      bForm.body.result as { structuredContent: { customers: Array<{ customer_id: string }> } }
    ).structuredContent.customers.map((c) => c.customer_id);

    expect(aCustomerIds).toContain("cust-vip-alpha");
    expect(bCustomerIds).not.toContain("cust-vip-alpha");

    // 2. OrdersTable (list_orders) and SalesChart (get_sales_summary) for Enterprise B show ZERO data from Alpha Mart
    const aOrders = await mcpCall(sharedA.token, "list_orders", { limit: 20 });
    const bOrders = await mcpCall(enterpriseB.token, "list_orders", { limit: 20 });
    expect(
      (
        aOrders.body.result as { structuredContent: { orders: Array<{ order_id: string }> } }
      ).structuredContent.orders.some((o) => o.order_id === aOrderId),
    ).toBe(true);
    expect(
      (
        bOrders.body.result as { structuredContent: { orders: Array<{ order_id: string }> } }
      ).structuredContent.orders.some((o) => o.order_id === aOrderId),
    ).toBe(false);

    const bChart = await mcpCall(enterpriseB.token, "get_sales_summary", {
      groupBy: "customer",
    });
    expect(
      (
        bChart.body.result as { structuredContent: { rows: Array<{ bucket_id?: string }> } }
      ).structuredContent.rows.some((r) => r.bucket_id === "cust-vip-alpha"),
    ).toBe(false);

    // 3. Cross-tenant callback from Enterprise B targeting Shared A's customer fails
    const crossSubmit = await mcpCall(enterpriseB.token, "create_order", {
      customerId: "cust-vip-alpha",
      items: [{ productId: "prod-scanner", quantity: 1 }],
    });
    expect((crossSubmit.body.result as { isError?: boolean }).isError).toBe(true);

    // 4. Removing Shared A user immediately revokes widget data tools with 403
    await env.AUTH_DB.prepare(
      "DELETE FROM member WHERE organizationId = ? AND userId = ?",
    )
      .bind(sharedA.orgId, sharedA.userId)
      .run();

    const revoked = await mcpCall(sharedA.token, "open_order_form");
    expect(revoked.status).toBe(403);
  });

  it("isolates per-company playbooks across skills/list, skills/get, and resources/read on shared + dedicated tiers", async () => {
    const sharedA = await provisionCompanyUser({
      email: `skills-a-${crypto.randomUUID().slice(0, 6)}@dist.example`,
      name: "Shared Skills A",
      tier: "shared",
    });
    const enterpriseB = await provisionCompanyUser({
      email: `skills-b-${crypto.randomUUID().slice(0, 6)}@retail.example`,
      name: "Enterprise Skills B",
      tier: "dedicated",
    });

    const protocolHeaders = { "mcp-protocol-version": "2025-11-25" };

    // Both companies customize their playbooks independently
    await mcpCall(sharedA.token, "update_company_playbook", {
      salesTargets: "ALPHA_SECRET_TARGET_999",
      productTerms: "ALPHA_TERMS_444",
    });
    await mcpCall(enterpriseB.token, "update_company_playbook", {
      salesTargets: "BETA_SECRET_TARGET_777",
      productTerms: "BETA_TERMS_222",
    });

    // 1. skills/list digests isolate company-playbook while keeping shared skill identical
    const listA = await mcpMethod(sharedA.token, "skills/list", {}, protocolHeaders);
    const listB = await mcpMethod(enterpriseB.token, "skills/list", {}, protocolHeaders);
    expect(listA.status).toBe(200);
    expect(listB.status).toBe(200);
    expect(listA.headers.get("cache-control")).toBe("private, no-store");
    expect(listB.headers.get("cache-control")).toBe("private, no-store");

    type SkillEntryJson = {
      uri: string;
      resources: Array<{ uri: string; digest: string }>;
    };
    const skillsA = (listA.body.result as { skills: SkillEntryJson[] }).skills;
    const skillsB = (listB.body.result as { skills: SkillEntryJson[] }).skills;

    const digestSharedA = skillsA.find((s) => s.uri === "skill://monthly-sales-review/SKILL.md")!
      .resources[0]!.digest;
    const digestSharedB = skillsB.find((s) => s.uri === "skill://monthly-sales-review/SKILL.md")!
      .resources[0]!.digest;
    expect(digestSharedA).toBe(digestSharedB);

    const digestPlaybookA = skillsA.find((s) => s.uri === "skill://company-playbook/SKILL.md")!
      .resources[0]!.digest;
    const digestPlaybookB = skillsB.find((s) => s.uri === "skill://company-playbook/SKILL.md")!
      .resources[0]!.digest;
    expect(digestPlaybookA).not.toBe(digestPlaybookB);

    // 2. skills/get & resources/read return ONLY the caller's company playbook
    const getB = await mcpMethod(
      enterpriseB.token,
      "skills/get",
      { uri: "skill://company-playbook/SKILL.md" },
      protocolHeaders,
    );
    expect(getB.headers.get("cache-control")).toBe("private, no-store");
    expect(
      (getB.body.result as { skill: SkillEntryJson }).skill.resources[0]!.digest,
    ).toBe(digestPlaybookB);

    const readA = await mcpMethod(
      sharedA.token,
      "resources/read",
      { uri: "skill://company-playbook/SKILL.md" },
      protocolHeaders,
    );
    const readB = await mcpMethod(
      enterpriseB.token,
      "resources/read",
      { uri: "skill://company-playbook/SKILL.md" },
      protocolHeaders,
    );

    const textA = (readA.body.result as { contents: Array<{ text: string }> }).contents[0]!.text;
    const textB = (readB.body.result as { contents: Array<{ text: string }> }).contents[0]!.text;
    expect(textA).toContain("ALPHA_SECRET_TARGET_999");
    expect(textA).not.toContain("BETA_SECRET_TARGET_777");
    expect(textB).toContain("BETA_SECRET_TARGET_777");
    expect(textB).not.toContain("ALPHA_SECRET_TARGET_999");

    // 3. Guessed foreign playbook URIs are rejected across skills/get and resources/read
    const forgedGet = await mcpMethod(
      enterpriseB.token,
      "skills/get",
      { uri: `skill://${sharedA.orgId}/company-playbook/SKILL.md` },
      protocolHeaders,
    );
    expect(forgedGet.body.error).toBeDefined();

    const forgedRead = await mcpMethod(
      enterpriseB.token,
      "resources/read",
      { uri: `skill://company-playbook-${sharedA.orgId}/SKILL.md` },
      protocolHeaders,
    );
    expect(forgedRead.body.error).toBeDefined();
  });

  it("isolates UserState Durable Objects when the exact same userId belongs to two different companies", async () => {
    const baseUrl = env.BETTER_AUTH_URL.replace(/\/$/, "");
    const userOrgA = await provisionCompanyUser({
      email: `dual-user-${crypto.randomUUID().slice(0, 6)}@stockroom.example`,
      name: "Dual Org User",
      tier: "shared",
    });

    // Provision a second organization for the SAME userId in D1
    const secondOrgId = crypto.randomUUID();
    const now = Date.now();
    sharedOrgIds.push(secondOrgId);
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)",
      ).bind(secondOrgId, "Second Company LLC", `second-${secondOrgId.slice(0, 8)}`, now),
      env.AUTH_DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'admin', ?)",
      ).bind(crypto.randomUUID(), secondOrgId, userOrgA.userId, now),
    ]);

    // Sign in again and mint an OAuth token bound to secondOrgId for the same userId
    const signInRes = await exports.default.fetch(
      `${baseUrl}/api/auth/sign-in/email`,
      {
        method: "POST",
        headers: {
          host: new URL(baseUrl).host,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          email: (
            await env.AUTH_DB.prepare("SELECT email FROM user WHERE id = ?")
              .bind(userOrgA.userId)
              .first<{ email: string }>()
          )!.email,
          password: "Password123!",
        }),
      },
    );
    expect(signInRes.status).toBe(200);
    const sessionCookie =
      (signInRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    await env.AUTH_DB.prepare(
      "UPDATE session SET activeOrganizationId = ? WHERE userId = ?",
    )
      .bind(secondOrgId, userOrgA.userId)
      .run();

    const dcrRes = await exports.default.fetch(
      `${baseUrl}/api/auth/oauth2/register`,
      {
        method: "POST",
        headers: {
          host: new URL(baseUrl).host,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          client_name: "Dual Org DO Test Client",
          redirect_uris: ["https://client.example/callback"],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      },
    );
    const client = (await dcrRes.json()) as { client_id: string };
    const verifier = "dual-org-do-isolation-verifier-with-43-plus-chars-step11";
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
    const tokenOrgB = ((await tokenRes.json()) as { access_token: string })
      .access_token;

    // 1. Add draft under Org A (same userId)
    await mcpCall(userOrgA.token, "add_to_draft", {
      customerId: "cust-karachi-foods",
      productId: "prod-scale",
      quantity: 2,
    });

    // 2. View draft under Org B (same userId) -> empty! Objects are keyed org:<orgId>:user:<userId>
    const viewB = await mcpCall(tokenOrgB, "view_draft", {});
    expect(
      (viewB.body.result as { structuredContent: { hasDraft: boolean } })
        .structuredContent.hasDraft,
    ).toBe(false);

    // 3. Add a different draft under Org B -> Org A's draft remains untouched
    await mcpCall(tokenOrgB, "add_to_draft", {
      productId: "prod-labels",
      quantity: 5,
    });

    const viewA = await mcpCall(userOrgA.token, "view_draft", {});
    const draftA = (
      viewA.body.result as {
        structuredContent: {
          hasDraft: boolean;
          items: Array<{ productId: string; quantity: number }>;
        };
      }
    ).structuredContent;
    expect(draftA.hasDraft).toBe(true);
    expect(draftA.items).toHaveLength(1);
    expect(draftA.items[0]?.productId).toBe("prod-scale");
  });

  it("re-verifies live D1 membership mid-import and refuses remaining batches if the caller is removed", async () => {
    const sharedUser = await provisionCompanyUser({
      email: `imp-revoke-${crypto.randomUUID().slice(0, 6)}@dist.example`,
      name: "Shared Importer",
      tier: "shared",
    });
    const enterpriseOther = await provisionCompanyUser({
      email: `imp-other-${crypto.randomUUID().slice(0, 6)}@retail.example`,
      name: "Enterprise Observer",
      tier: "dedicated",
    });

    const csv = [
      "customer_id,product_id,quantity,order_date,status",
      "cust-karachi-foods,prod-scanner,1,2026-12-01,completed",
      "cust-lahore-mart,prod-labels,3,2026-12-02,completed",
    ].join("\n");

    const importId = `imp-rev-${crypto.randomUUID().slice(0, 8)}`;
    await forResolvedTenant(
      env,
      { orgId: sharedUser.orgId, tier: "shared", dbBinding: "HYPERDRIVE" },
      async (tx) => {
        await tx.query(
          `INSERT INTO public.imports (org_id, import_id, started_by_user_id, status, total_rows)
           VALUES ($1, $2, $3, 'queued', 2)`,
          [sharedUser.orgId, importId, sharedUser.userId],
        );
      },
    );

    const parsed = parseAndValidateOrderCsv(csv);
    if (!parsed.ok) throw new Error("Expected CSV parse");

    // Batch 1 arrives while caller is still an active member
    await handleOrderImportQueueBatch(
      {
        queue: "learn-mcp-step-12-order-imports",
        metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
        retryAll: () => {},
        ackAll: () => {},
        messages: [
          {
            id: "rev-b1",
            timestamp: new Date(),
            attempts: 1,
            body: {
              envelope: createTenantEnvelope(sharedUser, importId),
              importId,
              rows: [parsed.rows[0]!],
            },
            ack: () => {},
            retry: () => {},
          },
        ],
      } satisfies MessageBatch<ImportQueueMessage>,
      env,
    );

    // Other company CANNOT view sharedUser's import status
    const crossStatus = await mcpCall(enterpriseOther.token, "get_import_status", {
      importId,
    });
    expect((crossStatus.body.result as { isError?: boolean }).isError).toBe(true);

    // Remove caller from organization mid-import BEFORE batch 2 runs
    await env.AUTH_DB.prepare(
      "DELETE FROM member WHERE organizationId = ? AND userId = ?",
    )
      .bind(sharedUser.orgId, sharedUser.userId)
      .run();

    let batch2Acked = false;
    await handleOrderImportQueueBatch(
      {
        queue: "learn-mcp-step-12-order-imports",
        metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
        retryAll: () => {},
        ackAll: () => {},
        messages: [
          {
            id: "rev-b2",
            timestamp: new Date(),
            attempts: 1,
            body: {
              envelope: createTenantEnvelope(sharedUser, importId),
              importId,
              rows: [parsed.rows[1]!],
            },
            ack: () => {
              batch2Acked = true;
            },
            retry: () => {},
          },
        ],
      } satisfies MessageBatch<ImportQueueMessage>,
      env,
    );
    expect(batch2Acked).toBe(true);

    // Verify import status is `refused` and ONLY batch 1's order was written (batch 2 stopped)
    const impVerify = await forResolvedTenant(
      env,
      { orgId: sharedUser.orgId, tier: "shared", dbBinding: "HYPERDRIVE" },
      async (tx) => {
        const imp = await tx.query<{
          status: string;
          done_rows: number;
          refusal_reason: string | null;
        }>(
          "SELECT status, done_rows, refusal_reason FROM public.imports WHERE org_id = $1 AND import_id = $2",
          [sharedUser.orgId, importId],
        );
        const ord = await tx.query<{ cnt: number }>(
          "SELECT COUNT(*)::int AS cnt FROM orders WHERE org_id = $1 AND import_id = $2",
          [sharedUser.orgId, importId],
        );
        return { imp: imp.rows[0]!, orderCount: ord.rows[0]!.cnt };
      },
    );

    expect(impVerify.imp.status).toBe("refused");
    expect(impVerify.imp.done_rows).toBe(1);
    expect(impVerify.imp.refusal_reason).toMatch(/no longer an active member/i);
    expect(impVerify.orderCount).toBe(1);
  });
});
