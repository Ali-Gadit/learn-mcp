# Stockroom MCP Server — Architecture & Hard Boundaries

This document defines the small set of structural boundaries every change to `learn-mcp-step-17` must stay inside. Coding agents and CI enforce these rules via [`scripts/check-architecture.sh`](./scripts/check-architecture.sh).

> **Governance rule:** Never change a boundary rule in `ARCHITECTURE.md` / `scripts/check-architecture.sh` and the application code it governs in the same commit. Rule changes get their own review first.

## Boundary Rules

### Rule 1 — Database Transactions & RLS Belong Exclusively in `src/db.ts`
- **Allowed:** `src/db.ts` alone imports runtime `Client` from `"pg"`, constructs `new Client(...)`, calls `SELECT set_config('app.tenant_id', $1, true)`, and reads `HYPERDRIVE` / `HYPERDRIVE_ENTERPRISE` bindings.
- **Forbidden elsewhere:**
  - Tool/domain modules (`src/sales.ts`, `src/company.ts`, `src/importer.ts`, `src/events.ts`, `src/playbook.ts`, `src/search.ts`, `src/security.ts`, `src/workflow.ts`) may import TypeScript **types** (`import type { Client | QueryResult } from "pg"`), never runtime values from `"pg"`.
  - Transport and UI layers (`src/index.ts`, `src/mcp-apps.ts`, `widgets/`) must never import `"pg"` at all (not even types).

### Rule 2 — KV Keys & Durable Object Names Belong Exclusively in `src/tenant.ts` / `src/user-state.ts`
- **Allowed:** `src/tenant.ts` alone defines key/name builders (`companySettingsKvKey`, `tenantObjectName`) backed by `assertSafeSegment`. `src/user-state.ts` alone calls `USER_STATE.getByName(...)`, passing only `tenantObjectName(...)`.
- **Forbidden elsewhere:** Constructing ad-hoc KV keys or Durable Object names with raw string interpolation outside `src/tenant.ts`, or calling `USER_STATE.getByName` / `idFromName` outside `src/user-state.ts`.

### Rule 3 — Secrets Read Access Is Strictly Narrowed
- **Allowed:**
  - `BETTER_AUTH_SECRET`: read only in `src/index.ts` (Better Auth config) and `src/security.ts` (HMAC fallback only when `CONFIRMATION_HMAC_SECRET` is omitted).
  - `CONFIRMATION_HMAC_SECRET`: read only in `src/security.ts`.
- **Forbidden elsewhere:** Business logic modules (`src/sales.ts`, `src/company.ts`, `src/search.ts`, `src/importer.ts`, `src/events.ts`, `src/workflow.ts`), widgets (`widgets/`), and observability (`src/observability.ts`) never touch auth or HMAC secrets.

### Rule 4 — No Caller Identity Fields in Tool Input Schemas
- **Allowed:** Caller `orgId` and `userId` are derived exclusively from the verified OAuth token + live D1 `member` lookup via `resolveTenantContext` and carried in `AsyncLocalStorage` (`runWithTenantContext`).
- **Forbidden elsewhere:** No `*InputSchema` in `src/*.ts` may accept `orgId` or `userId` as an input parameter (which would let a prompt-injected model override tenant identity).

### Rule 5 — Strict UI Isolation (`widgets/` vs Server Code)
- **Allowed:** `widgets/` contains browser-side React apps using `@modelcontextprotocol/ext-apps` and shared UI styles/hooks inside `widgets/`.
- **Forbidden elsewhere:** Files in `widgets/` must never import from `../src/`, `"pg"`, `"cloudflare:*"`, or `@better-auth/*`.

### Rule 6 — Dependency Direction & Acyclic Telemetry
- `src/observability.ts` imports only `node:async_hooks` (zero project module imports) so `db.ts`, `importer.ts`, `events.ts`, `workflow.ts`, and `index.ts` can instrument spans without circular dependencies.
