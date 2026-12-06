Live MCP URL: https://learn-mcp-step-12.aligadit9192.workers.dev/mcp

## Step 12: Background Work with Cloudflare Queues (`learn-mcp-step-12`)

Deployed cleanly on Cloudflare Account #2 (`Aligadit9192@gmail.com`) and Neon Project #2 (`learn-mcp-part2`) so Steps 01–11 stay undisturbed on Account #1:
- **Worker:** `learn-mcp-step-12` (`compatibility_date`: `2026-12-06`)
- **Queues:**
  - Primary queue (`ORDER_IMPORTS_QUEUE`): `learn-mcp-step-12-order-imports` (`max_batch_size: 10`, `max_batch_timeout: 5`, `max_retries: 3`, `dead_letter_queue: "learn-mcp-step-12-order-imports-dlq"`)
  - Dead-letter queue: `learn-mcp-step-12-order-imports-dlq` (`max_batch_size: 10`, `max_batch_timeout: 5`, `max_retries: 1`)
- **Durable Object:** `USER_STATE` -> `UserState` (SQLite-backed, 20 writes/min rate limit, 24h draft expiry alarm)
- **D1 auth database:** `learn-mcp-step-12-auth` (`fc4059dd-b7d5-4063-9201-f3d79305b328`)
- **Workers KV (`SETTINGS_KV`):** `0bf04fcd2b8f4989a092e53e430ccc17`
- **Neon (`learn-mcp-part2` project):** `step-12` (prod) + `step-12-dev` (dev), migrations `001`–`010` applied (`imports`, `import_row_results`, `orders.import_id` / `orders.import_row_number` unique partial index, `FORCE ROW LEVEL SECURITY`, `stockroom_app` `NOBYPASSRLS`)
- **Hyperdrive (`--caching-disabled`):**
  - `HYPERDRIVE` (`learn-mcp-step-12-shared`: `292d7d1f178244e4815d3db44994cdad`)
  - `HYPERDRIVE_ENTERPRISE` (`learn-mcp-step-12-enterprise`: `b920ea6141284abdb8cb38f6b6cf5a98`)

## Queue Design & Security Architecture (`src/importer.ts`)

### Producer (`bulk_import_orders`) & Status Reader (`get_import_status`)
- **`bulk_import_orders`:** Validates CSV size (`100,000` chars max / `500` rows max), checks the exact header (`customer_id,product_id,quantity,order_date,status`), inserts a `queued` row in `public.imports`, splits rows into 50-row queue messages wrapped in Step 7's `createTenantEnvelope(tenant, importId)`, sends them via `ORDER_IMPORTS_QUEUE.sendBatch`, and answers right away with `importId`.
- **`get_import_status`:** Reads `public.imports` scoped strictly to `(org_id, import_id, started_by_user_id)` and returns `status`, `finished`, `doneRows`, `failedRows`, `refusalReason`, and up to 20 sample row failures (`failures` + `omittedFailureCount`).

### Looking Ahead: File Uploads vs. Inline CSV
- While CSV travels inline inside `bulk_import_orders`, it consumes model context and is capped at 100 KB / 500 rows. Once MCP's experimental File Uploads extension rolls out, `bulk_import_orders` can return a tenant-scoped R2 pre-signed upload target (`org:<orgId>:imports/<importId>.csv`) so large CSVs upload directly over HTTPS without passing through the model's context window.

### Idempotent Consumer, Live Authority Checks & DLQ
- **At-least-once idempotency:** Orders store `(org_id, import_id, import_row_number)` under a unique partial index, and every row result (`done` or `failed`) records once in `public.import_row_results` (`PRIMARY KEY (org_id, import_id, row_number)`). Aggregate counts (`done_rows`, `failed_rows`) recompute cleanly from `import_row_results`, so delivering the same queue batch multiple times never duplicates orders or inflates counts.
- **Runtime authority check:** Before writing any row in a batch, `resolveTenantContextFromEnvelope` re-checks D1 `member` and `canImportOrders(role)`. If the caller was removed mid-import (or lacks permission), remaining batches stop immediately and mark `imports.status = 'refused'` with `refusal_reason`.
- **Retries vs. Dead-Letter Queue (`msg.ack()` vs. `msg.retry()`):** Permanent validation errors (invalid date, non-positive quantity, unknown SKU/customer, or revoked membership) record row-level errors cleanly and `msg.ack()` so retries aren't wasted. Transient Postgres/Hyperdrive driver errors throw cleanly and call `msg.retry({ delaySeconds })`. Messages that exhaust `max_retries` flow to `learn-mcp-step-12-order-imports-dlq`, whose consumer marks unresolved rows failed so the import finishes instead of waiting four days.

## Test Verification
- `tsc --noEmit`: 0 errors
- `vitest run` (`2/2` files, `10/10` tests passed in Workers runtime): verified CSV batch queuing, duplicate delivery idempotency (same order count on 2x delivery), invalid-date / unknown-SKU per-row reporting, DLQ consumer completion, cross-tenant `get_import_status` denial, and mid-import caller removal refusing batch 2.

## Reflection
- **What I learned:** Why at-least-once queue delivery requires deterministic row keys (`import_id + row_number`), live D1 re-verification inside consumers, and an active dead-letter consumer so exhausted batches close out imports cleanly.
- **What was hard and how I got past it:** Postgres threw `operator is not unique: unknown + unknown` on parameterized `$3 + $4` expressions, and Miniflare's background queue runner raced manual batch ordering in isolation tests; adding explicit `$3::int + $4::int` SQL casts and seeding direct import rows for ordering-sensitive revocation/DLQ tests made every test deterministic.
- **What I will learn next on my own:** Multi-step durable execution with sleeps, retries, and typed step outputs using Cloudflare Workflows in Step 13.
