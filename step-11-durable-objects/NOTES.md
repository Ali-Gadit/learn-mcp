Live MCP URL: https://learn-mcp-step-11.codeverseinnovation.workers.dev/mcp

## Step 11: Per-User State with Durable Objects (`learn-mcp-step-11`)

Built on top of Step 10 (`learn-mcp-step-10`) with isolated Step 11 resources:
- **Worker:** `learn-mcp-step-11` (`compatibility_date`: `2026-12-06`, Version ID `69639ac7-690d-4d35-8c0e-cd5ed6515ff5`)
- **Durable Object binding:** `USER_STATE` -> class `UserState` (SQLite-backed via `"new_sqlite_classes": ["UserState"]`, migration `v1`)
- **D1 auth database:** `learn-mcp-step-11-auth` (`fa689dab-36a0-49c6-b654-62a138a38f40`)
- **Workers KV (`SETTINGS_KV`):** `44ab413d8da44fc28a73f01e06d6de5e`
- **Neon branches:** `step-11` (prod, `ep-damp-term-bi5mu5kn`) + `step-11-dev` (dev, `ep-cold-poetry-bijx9j4c`) with `009_order_draft_idempotency.sql` (`orders.draft_id` + unique `(org_id, draft_id)` partial index)
- **Hyperdrive (`--caching-disabled`):**
  - `HYPERDRIVE` (`learn-mcp-step-11-shared`: `a9f2f41c5ab24769b5ad31c59325682c`)
  - `HYPERDRIVE_ENTERPRISE` (`e42e86dd981f47c184f972c73387ca44` -> shared `enterprise_prod` Hyperdrive slot to fit the 10-config Cloudflare limit while keeping earlier steps live)

## Architecture & Design Decisions

### Stateless `/mcp` Handler vs. `UserState` Durable Object
- **Stateless handler:** `createMcpHandler(createServer)` in `src/index.ts` stays completely stateless across HTTP requests—unlike the deprecated `McpAgent` class that bound one Durable Object per MCP session. Application state lives in `UserState` behind verified identity (`org:<orgId>:user:<userId>`), never tied to an ephemeral MCP connection.
- **Per-user/company naming (`tenantObjectName`):** `getUserStateStub` names every `UserState` instance strictly using `tenantObjectName(tenant, "user")` (`org:<orgId>:user:<userId>`) derived from verified OAuth claims + live D1 membership, never from tool arguments. Even if one user ID belongs to two companies, each workspace resolves to a completely separate Durable Object.
- **SQLite-backed storage (`src/user-state.ts`):** Draft orders (`draft_order`) and per-minute write timestamps (`write_events`) run inside single-threaded DO SQLite, eliminating Workers KV read-after-write races under parallel bursts. Neon remains the system of record for durable business orders; DO stays small and fast for per-user ephemeral drafts and quotas.

### Draft Tools, Idempotency & 24-Hour Cleanup Alarm
- **Multi-call draft flow:** `add_to_draft`, `view_draft`, `clear_draft`, and `submit_draft` validate customer/product IDs against the tenant's Neon catalog, store draft items in `UserState`, and write finalized orders through `createOrder` in Neon.
- **Idempotent submission:** Each draft carries a generated `draftId` persisted onto `public.orders.draft_id`. If a transient failure happens after Neon commits but before `clearDraft` runs, retrying `submit_draft` returns the saved order rather than creating a duplicate row.
- **24-hour alarm cleanup:** Every `addToDraft` call resets `ctx.storage.setAlarm(Date.now() + 24 * 60 * 60 * 1000)`. When no requests arrive for 24 hours, Cloudflare wakes `alarm()` automatically to delete abandoned draft state so stale drafts never accumulate.
- **Exact write rate limit:** `consumeWriteQuota()` checks a sliding 60-second window (max 20 write calls per user per minute) at the start of every write tool (`create_order`, `add_to_draft`, `clear_draft`, `submit_draft`, `add_policy_document`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`) and returns a clear `isError: true` recovery message with exact wait seconds and reset ISO timestamp.

## Test Verification
- `vitest run` in Workers runtime: `2/2` files, `8/8` tests passed — covering multi-call draft persistence, `submit_draft` idempotent replay, `clear_draft`, direct `runDurableObjectAlarm` 24h cleanup execution, 22-call parallel `Promise.all` burst proving exact 20 writes/min limit, and cross-org isolation for the same `userId` belonging to two organizations.

## Reflection
- **What I learned:** Why Durable Objects run single-threaded per named key with SQLite transactions, making per-user rate limits and multi-turn drafts atomic without polluting Postgres with half-built orders.
- **What was hard and how I got past it:** Hitting the 10-Hyperdrive free-tier cap while keeping Steps 06–10 live and testing parallel bursts cleanly without cross-test user collisions; assigning each test user/org pair its own isolated `UserState` key and checking `runDurableObjectAlarm` in Vitest verified every edge case cleanly.
- **What I will learn next on my own:** Moving long CSV bulk imports off the HTTP request path onto Cloudflare Queues with tenant re-verification in Step 12.
