https://learn-mcp-step-04.codeverseinnovation.workers.dev/mcp

## Step 04 — Multi-User Authentication & Tenant Isolation

### What Was Built
- **Better Auth OAuth 2.1 Authorization Server (`src/auth-config.ts`)**:
  - Uses `@better-auth/mcp` (`mcp()`) paired with `@better-auth/cimd` (`cimd({ metadataProfile: "mcp-2026-07-28" })`), Better Auth `organization()`, and `jwt({ disableSettingJwtHeader: true })`.
  - Mounts RFC 9728 Protected Resource Metadata (`/.well-known/oauth-protected-resource/mcp`), RFC 8414 Authorization Server Metadata (`/.well-known/oauth-authorization-server` via `oauthProviderAuthServerMetadata(auth)`), `/login`, `/consent`, and `/api/auth/*`.
  - Binds D1 (`AUTH_DB`) strictly for auth data (`user`, `session`, `account`, `verification`, `jwks`, `organization`, `member`, `invitation`, `oauth*` tables); business data (`notes`) remains in Cloudflare KV (`NOTES`).
- **Custom Workers-Safe CIMD Fetcher (`src/cimd-fetch.ts`)**:
  - Implemented `createCimdFetcher()` with `redirect: "manual"` because `@better-auth/cimd/node` imports `node:dns/promises`, which is not available in Cloudflare Workers.
  - Explicitly refuses HTTP `301`/`302`/`303`/`307`/`308` redirects to mitigate SSRF/redirect bypasses while returning `304 Not Modified` responses intact for Better Auth ETag revalidation.
- **Tenant Context & Per-User Data Isolation (`src/tenant.ts`, `src/notes.ts`, `src/index.ts`)**:
  - `requireMcpAuth(auth, ...)` verifies Bearer JWT tokens against Better Auth's JWKS, issuing `401` with `WWW-Authenticate: Bearer resource_metadata="...", scope="openid profile email offline_access"` for unauthenticated requests.
  - `resolveTenantContext(env.AUTH_DB, claims)` looks up the caller's live `member` row in D1 for the requested organization (preventing removed/demoted users or cross-org claims from slipping through) and propagates `{ userId, orgId, role }` via `AsyncLocalStorage`.
  - Every KV note key is scoped to `org:<orgId>:user:<userId>:note:<noteId>` so users—even within the same company—cannot read, list, overwrite, or delete each other's notes.
  - `list_company_members` checks `role === "admin" || role === "owner"` on the live D1 `member` record and denies `member` callers with an explicit 403-style MCP tool error.

### CIMD vs DCR
- **CIMD (Client ID Metadata Documents)** is the MCP `2026-07-28` primary client identification mechanism where clients identify via an HTTPS URL pointing to a signed/hosted metadata JSON document (`client_id_metadata_document_supported: true`), avoiding unbounded unauthenticated client registrations.
- **DCR (Dynamic Client Registration, RFC 7591)** remains enabled (`allowDynamicClientRegistration: true`, `allowUnauthenticatedClientRegistration: true`) as fallback compatibility for MCP clients that do not yet support CIMD.

### Verification Results
- `npm run typecheck` (`wrangler types && tsc`): passed with 0 errors.
- `npm test` (`vitest run` via `@cloudflare/vitest-plugin`): 3/3 passed:
  - Unauthenticated `POST /mcp` returns `401` + `WWW-Authenticate` and `/.well-known/*` discovery endpoints return valid metadata.
  - End-to-end sign-up + PKCE OAuth authorization code + consent + JWT verification isolates notes between two users in the same org and restricts `list_company_members` to `admin`/`owner`.
  - `createCimdFetcher` rejects `301`/`302`/`303`/`307`/`308` redirects and preserves `304 Not Modified`.
- Live endpoints verified against `https://learn-mcp-step-04.codeverseinnovation.workers.dev`:
  - `/health` (`200`), `/.well-known/oauth-protected-resource/mcp` (`200`), `/.well-known/oauth-authorization-server` (`200`), `/api/auth/jwks` (`200` with Ed25519 JWK), `/login` (`200`), `/consent` (`200`), `POST /mcp` unauthenticated (`401` + Bearer `WWW-Authenticate`).

### Project Defence — Milestone 1 (Steps 01–04)
- Video link: _(Add unlisted video link after recording <= 5 min walkthrough)_

### Reflection
- **What I learned:** How Better Auth's `mcp()`, `cimd()`, `organization()`, and `jwt()` plugins work together inside a stateless Cloudflare Worker to issue resource-bound OAuth 2.1 tokens and resolve per-request tenant context from live D1 membership rows.
- **What was hard and how I got past it:** First, `@better-auth/cimd/node` cannot bundle in Workers (`node:dns/promises`), so writing a custom `redirect: "manual"` fetcher preserving `304` solved Workers compatibility cleanly; second, Better Auth requires both `allowDynamicClientRegistration` and `allowUnauthenticatedClientRegistration` for open DCR alongside a same-origin header on cookie-authenticated `POST /oauth2/consent` requests.
- **What I will learn next on my own:** How to move Stockroom's relational business entities out of KV into Neon Postgres in Step 05 using 1NF–3NF schema design, migrations, and read-only SQL inspection tools.
