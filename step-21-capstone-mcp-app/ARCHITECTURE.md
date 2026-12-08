# Stockroom Inventory — Architecture & Hard Boundaries

This document defines the structural boundaries enforced by [`scripts/check-architecture.sh`](./scripts/check-architecture.sh) and CI across `step-21-capstone-mcp-app`.

> **Governance rule:** Never relax a rule in `ARCHITECTURE.md` / `scripts/check-architecture.sh` and violate it in the same change.

## Boundary Rules

### Rule 1 — Database Transactions & RLS Belong Exclusively in `src/db.ts`
- **Allowed:** `src/db.ts` alone imports runtime `Client` from `"pg"`, runs `SELECT set_config('app.tenant_id', $1, true)`, and reads `HYPERDRIVE`.
- **Forbidden elsewhere:**
  - Domain modules (`src/inventory.ts`, `src/company.ts`, `src/search.ts`, `src/security.ts`, `src/workflow.ts`, `src/billing.ts`) may import TypeScript **types** (`import type { Client } from "pg"`), never runtime `Client`.
  - Transport and UI layers (`src/index.ts`, `src/mcp-apps.ts`, `widgets/`) must never import `"pg"` at all.

### Rule 2 — Tenant Object & Key Builders Belong Exclusively in `src/tenant.ts` / `src/user-state.ts` / `src/billing-do.ts`
- **Allowed:** `src/tenant.ts` alone constructs `tenantKey` / `tenantObjectName` (`org:<orgId>:user:<userId>`, `org:<orgId>`) backed by `assertSafeSegment`. `USER_STATE` and `BILLING_METER` stubs are accessed strictly through their dedicated DO modules.

### Rule 3 — Secrets Read Access Is Strictly Narrowed
- **Allowed:**
  - `BETTER_AUTH_SECRET`: read only in `src/index.ts` and `src/security.ts`.
  - `CONFIRMATION_HMAC_SECRET`: read only in `src/security.ts`.
  - `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET`: read only in `src/billing.ts`.
- **Forbidden elsewhere:** Domain logic (`src/inventory.ts`, `src/search.ts`, `src/company.ts`, `src/workflow.ts`), widgets (`widgets/`), and observability (`src/observability.ts`) never read secrets.

### Rule 4 — No Caller Identity Fields in Tool Input Schemas
- **Allowed:** Caller `orgId` and `userId` come exclusively from verified OAuth JWT claims + live D1 membership (`resolveTenantContext`), carried in `AsyncLocalStorage` (`runWithTenantContext`). No `*InputSchema` may declare `orgId` or `userId`.

### Rule 5 — Strict UI Isolation (`widgets/` vs Server Code)
- **Allowed:** `widgets/` uses React + `@modelcontextprotocol/ext-apps` and stays isolated from `../src/`, `"pg"`, `"cloudflare:*"`, and `@better-auth/*`.

### Rule 6 — Dependency Direction & Acyclic Telemetry
- `src/observability.ts` imports only `node:async_hooks` so database, billing, workflow, and transport layers log spans without circular imports.
