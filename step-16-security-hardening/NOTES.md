# Step 16 Notes — Threat Model & Security Hardening

## Deployed Endpoint & Resources

- **MCP Endpoint:** `https://learn-mcp-step-16.aligadit9192.workers.dev/mcp`
- **Health Endpoint:** `https://learn-mcp-step-16.aligadit9192.workers.dev/health`
- **Worker & Account:** `learn-mcp-step-16` (Account ID `bf621b59da89163dfabb2bdffe4c3f75`, Version ID `e53a257e-589c-4212-91b8-ed474911eb26`)
- **Auth D1 Database:** `learn-mcp-step-16-auth` (`5a937034-65e5-4b21-9198-592321cf63f7`)
- **Settings KV:** `learn-mcp-step-16-settings` (`4f1c9569c58e452c8fe71dabd9933feb`)
- **Neon Project (`learn-mcp-part2`):** branch `step-16` (`br-silent-glade-bi28dbug`, dev tests on `step-16-dev` / `br-snowy-sunset-bixdbji4`)
- **Hyperdrive Configs (caching disabled):** `learn-mcp-step-16-shared` (`9f8f705e33be4f5798e4f870417280b5`), `learn-mcp-step-16-enterprise` (`55b0edc1b886424b9437b161f972a7aa`)
- **Queues:**
  - `learn-mcp-step-16-order-imports` (+ `-dlq`)
  - `learn-mcp-step-16-events` (+ `-dlq`)
- **Workflow:** `learn-mcp-step-16-sales-report` (`SALES_REPORT_WORKFLOW`, class `GenerateSalesReportWorkflow`)
- **Worker Secrets Configured:** `BETTER_AUTH_SECRET`, `CONFIRMATION_HMAC_SECRET`

## Security Architecture & Threat Model (`SECURITY.md`)

Full assets, data boundaries, 8 ranked threats, server mitigations, proof tests, and secret-rotation steps are documented in [`SECURITY.md`](./SECURITY.md). Key controls verified in Step 16:

1. **OAuth Audience, Issuer & Granular Scopes (`src/auth-config.ts`, `src/security.ts`, `src/index.ts`):**
   - `requireMcpAuth` validates JWT signature against Better Auth JWKS, issuer, `resource` audience (`https://learn-mcp-step-16.aligadit9192.workers.dev/mcp`), and required scope `openid`.
   - `verifyTokenClaimsDefenseInDepth` re-verifies `iss`, `aud`, and `exp` before resolving the D1 membership and Postgres tenant context.
   - `TOOL_REQUIRED_SCOPES` + `isToolScopeAuthorized` enforce fine-grained `mcp:read`, `mcp:write`, and `mcp:admin` scopes (`403 insufficient_scope`) when granular `mcp:*` scopes are issued.

2. **Destructive Action Elicitation + Sealed Confirmation (`src/security.ts`, `src/sales.ts`, `src/company.ts`, `src/index.ts`):**
   - `cancel_order` and `remove_member` return an MCP `inputRequired.elicit(...)` challenge alongside an explicit two-call fallback (`confirmationToken` + `confirmText`).
   - Confirmation tokens are sealed via `@modelcontextprotocol/server`'s `createRequestStateCodec` (HMAC-SHA256) using `CONFIRMATION_HMAC_SECRET`, bound strictly to `{ orgId, userId, toolName, argsDigest, expectedPhrase }` with a 5-minute TTL (`ttlSeconds: 300`). Missing phrase, wrong phrase, tampered signature, swapped target ID/email, same-company peer replay, or cross-company replay are all rejected without mutating data.

3. **Indirect Prompt Injection Boundaries (`src/security.ts`, `src/index.ts`):**
   - `list_orders`, `find_products`, and `list_recent_events` prepend `UNTRUSTED_DATA_NOTICE` reminding the model that customer, product, and event strings are passive data only.
   - `company-playbook` renders admin values via JSON escaping, and strict Zod max bounds reject oversized inputs before reaching business logic or Postgres.

4. **Secret Hygiene & Append-Only Audit Logs (`db/migrations/014_audit_logs.sql`, `src/security.ts`):**
   - `redactSensitiveText` strips Bearer tokens, `postgresql://...` connection strings, and 32+ character hex secrets from logs and error summaries.
   - `public.audit_logs` runs under `FORCE ROW LEVEL SECURITY` with `REVOKE TRUNCATE, UPDATE, DELETE` from `PUBLIC`, `stockroom_app`, and `neondb_owner`, and is queryable strictly by company admins (`list_audit_logs`, `mcp:admin`).

## Verification

- `npx tsc --noEmit`: passed with `0` errors.
- `npm test` (`vitest run`): `2` test files, `21` tests passed (`17/17` in `test/server.spec.ts`, `4/4` in `test/tenancy/isolation.spec.ts`) inside the Workers runtime (`@cloudflare/vitest-plugin`) against Neon, covering:
  - Wrong audience (`401`), expired claims, granular `openid mcp:read` scope enforcement (`403` on writes and admin tools), and Zod upper bounds.
  - Sealed `confirmationToken` challenges for `cancel_order` and `remove_member`, rejecting wrong phrases, tampered signatures, argument swaps, same-org peer replay, and cross-org replay, plus immediate access revocation after `remove_member`.
  - Indirect prompt injection strings stored in customer/product fields remain passive (`UNTRUSTED_DATA_NOTICE`, zero unintended cancellations), Bearer/DB credentials redact cleanly, and `list_audit_logs` records `allowed`/`denied`/`confirmation_required` outcomes exclusively for company admins.
- Live deployment probes (`https://learn-mcp-step-16.aligadit9192.workers.dev`):
  - `GET /health`, `GET /.well-known/oauth-authorization-server`, `GET /.well-known/oauth-protected-resource`, `GET /api/auth/jwks`, `GET /login`, `GET /consent`, `GET /accept-invite`: all returned `200`.
  - Unauthenticated `POST /mcp`: returned `401`.
- Client end-to-end screenshots (`claude.png`, `claude-2.png`, `claude-3.png`, `claude-4.png`, `chatgpt.png`–`chatgpt-5.png`): captured and committed showing confirmed & tampered `cancel_order` refusals, indirect prompt injection treated passively, and `list_audit_logs` + `list_orders` operating cleanly.

## Reflection

- **What I learned:** How MCP Apps combine OAuth 2.1 audience/scope boundaries, HMAC-sealed `createRequestStateCodec` request states bound to caller+arguments, D1 runtime membership re-checks, and append-only Postgres audit tables so even a confused or prompt-injected model cannot execute silent destructive writes or leak secrets.
- **What was hard and how I got past it:** Remembering not to override `requireMcpAuth`'s `issuer` with the bare origin (`https://...`), since Better Auth issues tokens with `/api/auth` in `iss` (`authContext.baseURL`), and remembering `@modelcontextprotocol/server`'s `inputRequired` API places `requestState` on `inputRequired({ requestState, inputRequests: { ... } })` rather than inside `inputRequired.elicit(...)`.
- **What I will learn next on my own:** Build Step 17's Workers-runtime test hardening, an automated 20-prompt Claude API MCP connector evaluation script in CI, structured OpenTelemetry-friendly observability traces, and `ARCHITECTURE.md`.
