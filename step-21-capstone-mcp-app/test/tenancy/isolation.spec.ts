import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../../migrations/0001_better_auth.sql?raw";
import routingMigrationSql from "../../migrations/0002_tenant_routing.sql?raw";
import { getBillingMeterStub, currentBillingPeriodYm } from "../../src/billing-do";
import { getUserStateStub } from "../../src/user-state";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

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
  const ct = response.headers.get("content-type") ?? "";
  const raw = await response.text();
  if (ct.includes("text/event-stream")) {
    const line = raw.split(/\r?\n/).find((l) => l.startsWith("data: "));
    if (!line) throw new Error(`Expected SSE line: ${raw}`);
    return JSON.parse(line.slice("data: ".length)) as JsonRpcResponse;
  }
  return JSON.parse(raw) as JsonRpcResponse;
}

async function provisionCompany(email: string, name: string) {
  const baseUrl = env.BETTER_AUTH_URL.replace(/\/$/, "");
  const signUp = await exports.default.fetch(`${baseUrl}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { host: new URL(baseUrl).host, "content-type": "application/json" },
    body: JSON.stringify({ email, name, password: "Password123!" }),
  });
  expect(signUp.status).toBe(200);
  const { user } = (await signUp.json()) as { user: { id: string } };
  const cookie = (signUp.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

  const member = await env.AUTH_DB.prepare(
    "SELECT organizationId AS orgId FROM member WHERE userId = ? LIMIT 1",
  )
    .bind(user.id)
    .first<{ orgId: string }>();

  const dcr = await exports.default.fetch(`${baseUrl}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { host: new URL(baseUrl).host, "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Cross-Tenant Matrix Step 21",
      redirect_uris: ["https://client.example/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  const { client_id } = (await dcr.json()) as { client_id: string };

  const verifier = "cross-tenant-pkce-verifier-with-more-than-43-characters-step21";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  const authUrl = new URL(`${baseUrl}/api/auth/oauth2/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", client_id);
  authUrl.searchParams.set("redirect_uri", "https://client.example/callback");
  authUrl.searchParams.set("scope", "openid profile email");
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", `${baseUrl}/mcp`);

  const authRes = await exports.default.fetch(authUrl.toString(), {
    method: "GET",
    headers: { host: new URL(baseUrl).host, cookie },
    redirect: "manual",
  });
  const consentQuery = new URL(authRes.headers.get("location") ?? "", baseUrl).search.slice(1);
  const consentRes = await exports.default.fetch(`${baseUrl}/api/auth/oauth2/consent`, {
    method: "POST",
    headers: {
      host: new URL(baseUrl).host,
      origin: baseUrl,
      "content-type": "application/json",
      cookie,
    },
    body: JSON.stringify({ accept: true, oauth_query: consentQuery }),
  });
  const { url: cbUrl } = (await consentRes.json()) as { url: string };
  const code = new URL(cbUrl).searchParams.get("code")!;

  const tokenRes = await exports.default.fetch(`${baseUrl}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { host: new URL(baseUrl).host, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: "https://client.example/callback",
      client_id,
      code_verifier: verifier,
      resource: `${baseUrl}/mcp`,
    }).toString(),
  });
  const { access_token } = (await tokenRes.json()) as { access_token: string };
  return { userId: user.id, orgId: member!.orgId, token: access_token };
}

async function callTool(token: string, name: string, args: Record<string, unknown>) {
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
  return parseMcpResponse(res);
}

describe("Step 21 Cross-Tenant Isolation Suite (Stockroom Inventory)", () => {
  beforeAll(async () => {
    await applyD1Migrations();
  });

  it("isolates suppliers, SKUs, purchase orders, DO drafts, BillingMeter quotas, and audit logs across companies", async () => {
    const companyA = await provisionCompany(
      `tenant-a-${crypto.randomUUID().slice(0, 6)}@demo.example`,
      "Halal Fresh Admin",
    );
    const companyB = await provisionCompany(
      `tenant-b-${crypto.randomUUID().slice(0, 6)}@demo.example`,
      "UrbanMart Admin",
    );

    const secretMarkerA = `SECRET_SUPPLIER_A_${crypto.randomUUID().slice(0, 8)}`;
    const supA = await callTool(companyA.token, "add_supplier", {
      name: secretMarkerA,
      contactEmail: "secret-a@demo.example",
      notes: `Confidential Company A note ${secretMarkerA}`,
    });
    const supAId = (
      supA.result?.structuredContent as { supplier: { supplierId: string } }
    ).supplier.supplierId;

    const prodA = await callTool(companyA.token, "upsert_product", {
      sku: `ONLYA-${crypto.randomUUID().slice(0, 4)}`,
      name: `Company A Exclusive SKU ${secretMarkerA}`,
      category: "Exclusive",
      primarySupplierId: supAId,
      unitCostCents: 5000,
    });
    const prodAId = (prodA.result?.structuredContent as { productId: string }).productId;

    const poARes = await callTool(companyA.token, "create_purchase_order", {
      supplierId: supAId,
      items: [{ productId: prodAId, quantity: 10 }],
      notes: `Confidential PO ${secretMarkerA}`,
    });
    const poAId = (poARes.result?.structuredContent as { po: { poId: string } }).po.poId;

    // Company B sees ZERO suppliers, products, or POs from Company A
    const supBList = await callTool(companyB.token, "list_suppliers", {});
    expect(JSON.stringify(supBList.result?.structuredContent)).not.toContain(secretMarkerA);

    const stockBList = await callTool(companyB.token, "list_stock", { lowStockOnly: false });
    expect(JSON.stringify(stockBList.result?.structuredContent)).not.toContain(secretMarkerA);

    const poBList = await callTool(companyB.token, "list_purchase_orders", { status: "all" });
    expect(JSON.stringify(poBList.result?.structuredContent)).not.toContain(poAId);

    // Company B cannot fetch, approve, adjust, or receive Company A's IDs
    const crossGetPo = await callTool(companyB.token, "get_purchase_order", { poId: poAId });
    expect(crossGetPo.result?.isError).toBe(true);

    const crossApprovePo = await callTool(companyB.token, "approve_purchase_order", { poId: poAId });
    expect(crossApprovePo.result?.isError).toBe(true);

    const crossAdjustStock = await callTool(companyB.token, "adjust_stock", {
      productId: prodAId,
      delta: 5,
      reason: "manual_adjustment",
    });
    expect(crossAdjustStock.result?.isError).toBe(true);

    // Durable Objects isolation (even for identical userId assigned to two orgs)
    const draftAStub = getUserStateStub(env, { orgId: companyA.orgId, userId: "shared-u1" });
    const draftBStub = getUserStateStub(env, { orgId: companyB.orgId, userId: "shared-u1" });
    await draftAStub.addToDraft({ supplierId: supAId, items: [{ productId: prodAId, quantity: 99 }] });
    expect(await draftBStub.getDraft()).toBeNull();

    // BillingMeter isolation per org (incrementing Company A never mutates Company B's meter)
    const ym = currentBillingPeriodYm();
    const beforeB = await getBillingMeterStub(env, { orgId: companyB.orgId, userId: companyB.userId }).getUsage(ym);
    await getBillingMeterStub(env, { orgId: companyA.orgId, userId: companyA.userId }).consumeToolCall(50, ym);
    const afterB = await getBillingMeterStub(env, { orgId: companyB.orgId, userId: companyB.userId }).getUsage(ym);
    expect(afterB.callsUsed).toBe(beforeB.callsUsed);

    // Audit log isolation
    const logsB = await callTool(companyB.token, "list_audit_logs", { limit: 20 });
    expect(JSON.stringify(logsB.result?.structuredContent)).not.toContain(secretMarkerA);
  }, 120_000);
});
