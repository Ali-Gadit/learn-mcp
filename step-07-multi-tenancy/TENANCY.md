# Stockroom MCP — Multi-Tenancy Decision Record (`TENANCY.md`)

## 1. Isolation Models Comparison

| Dimension | Shared Schema + Forced RLS (Pool) | Schema per Tenant (Bridge) | Database / Neon Branch per Tenant (Silo) |
| --- | --- | --- | --- |
| **Isolation Strength** | Logical isolation enforced in Postgres via `ENABLE` + `FORCE ROW LEVEL SECURITY` (`USING` & `WITH CHECK` on `app.tenant_id`) + composite `(org_id, ...)` PKs/FKs + `NOBYPASSRLS` role. | Namespace isolation (`SET search_path`), still sharing one database catalog and compute/storage pool; easy for `search_path` bugs to cross schemas unless tables stay distinct. | Physical/logical DB boundary per enterprise tenant, separate Hyperdrive pool, separate compute/connection limits. |
| **Cost at Scale** | Lowest — hundreds of small distributors share compute, migrations, and one Hyperdrive pool. | Medium — catalog bloat at thousands of schemas slows Postgres planner/autovacuum. | Highest per tenant — each silo requires its own database/branch & Hyperdrive config. |
| **Migrations & Schema Drift** | Single migration pass updates every shared tenant together. | Must loop migrations across every tenant schema; easy for schemas to drift without automation. | Must apply every migration across shared DB + every dedicated enterprise DB (`npm run db:migrate:all` / `db:migrate:all:prod`). |
| **Noisy Neighbours** | Shared I/O and CPU; mitigated via app-level pagination, rate limits, and moving heavy tenants to dedicated tier. | Shared compute/I/O inside the same Postgres database. | Best containment — enterprise retailer heavy imports/reporting cannot starve small shared distributors. |
| **Backups & Compliance** | Point-in-time recovery restores the shared DB; per-tenant export requires filtered SQL dumps. | Logical schema dump/restore possible (`pg_dump -n`). | Independent per-tenant backup/restore, audit boundary, and regional placement for strict enterprise contracts. |

## 2. Decision: Hybrid Tiered Architecture
- **Shared Tier (`tier = 'shared'`, default)**: Most Stockroom distributors route to the shared Neon database (`HYPERDRIVE`) protected by `ENABLE` + `FORCE ROW LEVEL SECURITY`, composite `(org_id, ...)` keys, and `forResolvedTenant` (`set_config('app.tenant_id', $1, true)`).
- **Dedicated Tier (`tier = 'dedicated'`, enterprise)**: Large retailers insisting on isolated storage/compute route transparently through `HYPERDRIVE_ENTERPRISE` to a dedicated Neon database (`step-07-enterprise` in production, `enterprise_dev` in test), running identical migrations `001`–`006` (`npm run db:migrate:all:prod`).
- **Tier-Agnostic Tools**: Tool handlers in `src/sales.ts`, `src/company.ts`, and `src/index.ts` call only `forResolvedTenant(env, tenant, ...)` and never branch on `tier` or DB names. No tool accepts `org_id`, `orgId`, `user_id`, or `userId`.

## 3. Inventory of Tenant Touchpoints
| Surface | Storage / Runtime | How Tenant Context Arrives |
| --- | --- | --- |
| Auth & Membership (`resolveTenantContext`) | Cloudflare D1 (`AUTH_DB`) | Verified JWT `sub` + `org_id` -> live query on `member` + `tenant_routing` on **every** `/mcp` call. Removed users receive `403` immediately; demoted admins lose admin rights immediately. |
| Business & Order Data | Neon Postgres (`HYPERDRIVE` or `HYPERDRIVE_ENTERPRISE`) | `forResolvedTenant` opens a transaction and executes `set_config('app.tenant_id', $1, true)` using `tenant.orgId`. |
| Per-Company Settings Cache | Workers KV (`SETTINGS_KV`) | Keyed strictly via `tenantKey(ctx, "settings")` -> `org:<orgId>:settings`; returns `cacheScope: "private"` and deletes key on `update_company_settings`. |
| Future Stateful Objects (Step 11+) | Cloudflare Durable Objects | Named strictly via `tenantObjectName(ctx, scope)` -> `org:<orgId>` or `org:<orgId>:user:<userId>`. |
| Future Async Jobs & Events (Steps 12–15) | Queues / Workflows / Tasks / Events | Carried in `TenantEnvelope` (`{ orgId, userId, requestId }`) and re-verified against `member` before any write/side effect. |
| Company Switching (`list_my_companies`) | MCP Read Tool | Token remains bound to one `orgId` for its entire lifetime; users reconnect and pick another company on `/consent` to switch. |
| Invitations (`invite_member` / `/accept-invite`) | D1 `invitation` + HTTPS accept page | **Limit:** This server sends no outbound email, so `/api/invitations/accept` requires an active authenticated session where **`session.user.emailVerified`** is `true` and matches the invited email (case-insensitive). |

## 4. Verification & Cross-Tenant Test Results
Ran `npm test` (`vitest run` in `@cloudflare/vitest-plugin`) across both [test/server.spec.ts](test/server.spec.ts) and [test/tenancy/isolation.spec.ts](test/tenancy/isolation.spec.ts) against live Neon Postgres (`step-07-dev` `neondb` and `enterprise_dev`), Workers KV (`SETTINGS_KV`), and D1 (`AUTH_DB`):

- **2 test files passed, 3/3 tests passed**:
  - **Helper & schema guards**: Validated `tenantKey`, `tenantObjectName`, and `createTenantEnvelope` rejection of empty/malformed IDs; asserted zero tools expose `org_id`, `orgId`, `user_id`, or `userId` in `inputSchema`.
  - **Live revocation & role checks**: Demoting an admin in D1 denied their next `update_company_settings` call immediately; deleting membership via `remove_member` / D1 returned HTTP `403` on the very next `/mcp` call without waiting for JWT expiry.
  - **Settings cache & verified invites**: Verified `get_company_settings` KV cache hit/miss and invalidation on update; verified `/api/invitations/accept` rejects unverified emails (`403`) and accepts verified matching emails (`200`).
  - **Shared vs Dedicated Cross-Tenant Suite (`test/tenancy/isolation.spec.ts`)**: Routed Shared Company A through `HYPERDRIVE` and Dedicated Company B through `HYPERDRIVE_ENTERPRISE` (`current_database() = 'enterprise_dev'`); verified cross-company `create_order` fails, omitted `WHERE org_id` queries still return `0` rows due to Forced RLS, and `PKR`/`EUR` settings caches never collide.
