https://learn-mcp-step-06.codeverseinnovation.workers.dev/mcp

## Step 06 — Production Data Tools on Neon: Hyperdrive, Writes, and Forced Row-Level Security

### Architecture & Security Design
- **Cloudflare Hyperdrive with Query Caching Disabled (`14d5065dc3944302a8045323879af460`)**:
  - `learn-mcp-step-06` holds **zero** Postgres connection strings or passwords in Wrangler secrets or `wrangler.jsonc` — all runtime Postgres traffic goes through `env.HYPERDRIVE.connectionString` backed by the Neon `step-06` branch (and locally via `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` in `.dev.vars` targeting `step-06-dev`).
  - Hyperdrive **query caching is turned off** (`--caching-disabled`): Hyperdrive's cache keys on SQL text, not transaction-local Postgres settings (`app.tenant_id`). Leaving caching enabled would allow identical queries (`SELECT ... FROM orders`) to return Company A's cached rows to Company B.
- **Separate Least-Privilege Role (`stockroom_app`) & Environments**:
  - Owner migrations (`db/migrate.ts`, `db/seed.ts`) run as `neondb_owner` using git-ignored `.env`.
  - The Hyperdrive connector connects as `stockroom_app`, created strictly in SQL (`005_connector_role_and_rls.sql`) with `NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS` (`rolbypassrls = false`), because roles made in the Neon console join `neon_superuser` and silently bypass RLS.
- **Forced Row-Level Security & Transaction-Local `forTenant` (`src/db.ts`)**:
  - All 7 business/staging tables (`customers`, `categories`, `products`, `orders`, `order_items`, `staging.flat_sales`, `staging.sales_1nf`) have both `ENABLE` and `FORCE ROW LEVEL SECURITY` with `FOR ALL USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (org_id = current_setting('app.tenant_id', true))`.
  - `forTenant(connectionString, tenant, fn)` opens a transaction, binds `SELECT set_config('app.tenant_id', $1, true)` strictly for the current transaction (`is_local = true`), runs the query, and commits/rolls back — preventing pooled Hyperdrive connections from carrying a previous request's tenant ID. Any query run without `app.tenant_id` fails closed (`0` rows).
- **Closing the 7 Gaps Outside RLS (Book Lesson 19.10)**:
  1. Composite `(org_id, ...)` PKs/FKs keep every key tenant-scoped.
  2. `create_order` returns identical `"Customer not found: ..."` / `"Product not found: ..."` errors whether an ID does not exist or belongs to another company.
  3. `stockroom_app` has `NOBYPASSRLS` and zero DDL (`CREATE`) privileges.
  4. `TRUNCATE` is explicitly revoked from `PUBLIC`, `stockroom_app`, and `neondb_owner` (since RLS never applies to `TRUNCATE`).
  5. Verified zero `SECURITY DEFINER` functions or non-`security_invoker` views are callable by `stockroom_app`.
  6. Hyperdrive query caching is disabled.
  7. Errors and logs omit customer/order rows and secrets.

### Production Tools (`src/sales.ts`, `src/index.ts`)
- `list_orders`: Cursor-paginated keyset listing (`limit` 1–20, filters: `fromDate`, `toDate`, `customerId`, `productId`, `status`).
- `get_sales_summary`: Context-budgeted aggregations (`groupBy`: `month`, `product`, or `customer`).
- `list_catalog_and_customers`: Lists the company's active customer and product IDs/prices.
- `create_order`: Zod-validated atomic transaction verifying tenant customer/product ownership and copying `products.current_price_cents` into `order_items.unit_price_cents`.
- `list_company_members`: Admin-only D1 company directory.

### Data Matrix vs. Static Query Audit (Planted Bug Coverage)
- **Caught by Data Matrix (`test/server.spec.ts`)**:
  - *Policy `WITH CHECK (true)`*: Caught by the cross-tenant forged `INSERT INTO customers (org_id = orgA)` inside `orgB`'s `forTenant` transaction (fails when RLS rejects the write, passes safely only when `WITH CHECK` checks `app.tenant_id`).
  - *Query outside `forTenant`*: Caught by the unset-tenant check (`SELECT COUNT(*)` without `app.tenant_id` returns `0`; querying un-isolated data or failing to set tenant fails).
- **Caught by Static Query Audit (`SALES_QUERY_AUDIT_TEMPLATES`)**:
  - *Tool query missing `WHERE org_id = $1`*: The runtime Data Matrix alone **cannot** catch a missing `WHERE org_id` clause inside `forTenant`, because Postgres Forced RLS still hides the other company's rows as defense-in-depth. Scanning `SALES_QUERY_AUDIT_TEMPLATES` in Vitest guarantees every SQL statement retains its explicit `org_id` predicate in application code too.

### Verification Results
- `npm run typecheck`: `wrangler types && tsc` passed (`0` errors; Worker env contains only `AUTH_DB`, `HYPERDRIVE`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`).
- `npm test` (`vitest run`): 2/2 suites passed against Neon `step-06-dev` as `stockroom_app`:
  - Role check (`rolbypassrls = false`, `rolsuper = false`), `FORCE ROW LEVEL SECURITY` on all 7 tables, fail-closed `0` rows when `app.tenant_id` unset, `TRUNCATE`/`CREATE` denied, zero executable `SECURITY DEFINER` functions.
  - Paginated `list_orders`, `get_sales_summary`, atomic `create_order` + rollback on bad product, identical missing/cross-org error messages, full 5-table cross-tenant Data Matrix + `WITH CHECK` rejection, and SQL `org_id` audit.
- Confirming Hyperdrive in Cloudflare Dashboard / Wrangler observability: requests show `env.HYPERDRIVE` pooling to Neon `step-06` (`14d5065dc3944302a8045323879af460`) with cache disabled, and `wrangler secret list` on `learn-mcp-step-06` contains no `DATABASE_URL`.

### Reflection
- **What I learned:** Why application `WHERE org_id` checks, `NOBYPASSRLS` connector roles, `ENABLE + FORCE ROW LEVEL SECURITY`, transaction-local `set_config('app.tenant_id', $1, true)`, and Hyperdrive `--caching-disabled` all work together so neither a missing filter nor connection pooling can leak tenant rows.
- **What was hard and how I got past it:** First, `stockroom_app` cannot query `'demo'` rows once Forced RLS is active, so starter company rows now seed directly inside each tenant's own `forTenant` transaction without any cross-tenant reads; second, splitting CLI-only owner URIs into `.env` kept `.dev.vars` and generated `worker-configuration.d.ts` free of database owner credentials.
- **What I will learn next on my own:** How to design Step 07's multi-tenancy routing layer so standard tenants share RLS-isolated tables while enterprise tenants seamlessly route to dedicated Neon databases via separate Hyperdrive configs.
