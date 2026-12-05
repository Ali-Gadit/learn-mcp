import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createCimdFetcher } from "../src/cimd-fetch";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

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

/**
 * Generates a real signed JWT access token via Better Auth's sign-in + JWKS
 * or oauthAccessToken / test client OAuth flow in D1 so requireMcpAuth verifies it end-to-end.
 */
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
  }

  // Register a test OAuth client via DCR and run PKCE authorization_code flow
  // against our real Better Auth endpoints so the issued JWT is signed by Better Auth.
  const dcrRes = await exports.default.fetch(
    `${baseUrl}/api/auth/oauth2/register`,
    {
      method: "POST",
      headers: {
        host: new URL(baseUrl).host,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        client_name: "Vitest MCP Client",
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

describe("learn-mcp-step-04", () => {
  beforeAll(async () => {
    const statements = authMigrationSql
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    for (const stmt of statements) {
      await env.AUTH_DB.prepare(stmt).run();
    }
  });

  it("returns 401 with WWW-Authenticate protected-resource metadata when unauthenticated", async () => {
    const baseUrl = env.BETTER_AUTH_URL.replace(/\/$/, "");
    const res = await exports.default.fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        host: new URL(baseUrl).host,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    const wwwAuth = res.headers.get("www-authenticate") ?? "";
    expect(wwwAuth).toContain("Bearer");
    expect(wwwAuth).toContain("oauth-protected-resource");

    const prm = await exports.default.fetch(
      `${baseUrl}/.well-known/oauth-protected-resource/mcp`,
      { headers: { host: new URL(baseUrl).host } },
    );
    expect(prm.status).toBe(200);
    const prmJson = (await prm.json()) as { resource: string };
    expect(prmJson.resource).toBe(`${baseUrl}/mcp`);

    const asMeta = await exports.default.fetch(
      `${baseUrl}/.well-known/oauth-authorization-server`,
      { headers: { host: new URL(baseUrl).host } },
    );
    expect(asMeta.status).toBe(200);
  }, 15000);

  it("isolates notes between users and enforces admin-only list_company_members", async () => {
    const adminUser = await signUpAndCreateMcpToken({
      email: `admin-${crypto.randomUUID().slice(0, 6)}@stockroom.example`,
      name: "Admin User",
      password: "Password123!",
    });

    const memberUser = await signUpAndCreateMcpToken({
      email: `member-${crypto.randomUUID().slice(0, 6)}@stockroom.example`,
      name: "Member User",
      password: "Password123!",
      orgIdOverride: adminUser.orgId,
      roleOverride: "member",
    });

    // Admin creates a note
    const created = await callAuthenticatedMcp(adminUser.token, "tools/call", {
      name: "create_note",
      arguments: {
        title: "Admin Private Note",
        body: "Confidential pricing floor.",
        tag: "pricing",
      },
    });
    expect(created.status).toBe(200);
    const noteId = (
      created.body.result as { structuredContent: { id: string } }
    ).structuredContent.id;

    // Member in same org cannot read Admin's note (notes are scoped org:<orgId>:user:<userId>:note:<id>)
    const memberRead = await callAuthenticatedMcp(
      memberUser.token,
      "tools/call",
      { name: "get_note", arguments: { id: noteId } },
    );
    expect((memberRead.body.result as { isError?: boolean }).isError).toBe(
      true,
    );

    // Admin can call list_company_members, Member gets 403-style error
    const adminMembers = await callAuthenticatedMcp(
      adminUser.token,
      "tools/call",
      { name: "list_company_members", arguments: {} },
    );
    expect(
      (adminMembers.body.result as { isError?: boolean }).isError,
    ).not.toBe(true);
    expect(
      (
        adminMembers.body.result as {
          structuredContent: { members: Array<{ userId: string }> };
        }
      ).structuredContent.members.length,
    ).toBe(2);

    const memberDenied = await callAuthenticatedMcp(
      memberUser.token,
      "tools/call",
      { name: "list_company_members", arguments: {} },
    );
    expect((memberDenied.body.result as { isError?: boolean }).isError).toBe(
      true,
    );
    expect(
      (
        memberDenied.body.result as {
          content: Array<{ text: string }>;
        }
      ).content[0]?.text,
    ).toContain("403");
  }, 15000);

  it("CIMD fetcher refuses 301/302/303/307/308 redirects and passes 304 Not Modified", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const fetcher = createCimdFetcher(
        async () =>
          new Response(null, {
            status,
            headers: { location: "https://evil.example/client.json" },
          }),
      );
      await expect(
        fetcher("https://chatgpt.com/oauth/client.json"),
      ).rejects.toThrow(/refuses HTTP redirects/);
    }

    const notModifiedFetcher = createCimdFetcher(
      async () =>
        new Response(null, {
          status: 304,
          headers: { etag: '"v1"' },
        }),
    );
    const res304 = await notModifiedFetcher(
      "https://chatgpt.com/oauth/client.json",
      { headers: { "if-none-match": '"v1"' } },
    );
    expect(res304.status).toBe(304);
  });
});
