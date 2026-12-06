# Step 15 Notes — MCP Events & Transactional Outbox

## Deployed Endpoint & Resources

- **MCP Endpoint:** `https://learn-mcp-step-15.aligadit9192.workers.dev/mcp`
- **Health Endpoint:** `https://learn-mcp-step-15.aligadit9192.workers.dev/health`
- **Worker & Account:** `learn-mcp-step-15` (Account ID `bf621b59da89163dfabb2bdffe4c3f75`)
- **Auth D1 Database:** `learn-mcp-step-15-auth` (`5faab882-2d1a-439e-b516-2cb22246f20e`)
- **Settings KV:** `learn-mcp-step-15-settings` (`98ba1c534c1c40cca0bb07009d267b91`)
- **Neon Project (`learn-mcp-part2`):** branch `step-15` (`br-cool-math-biuejbit`, dev tests on `step-15-dev` / `br-solitary-flower-bivcgxjq`)
- **Hyperdrive Configs (caching disabled):** `learn-mcp-step-15-shared` (`dece7c734126497092d1bfb6e18e6c81`), `learn-mcp-step-15-enterprise` (`64df139bf3b943cbb1f272d9622c45ac`)
- **Queues:**
  - `learn-mcp-step-15-order-imports` (+ `-dlq`)
  - `learn-mcp-step-15-events` (+ `-dlq`)
- **Workflow:** `learn-mcp-step-15-sales-report` (`SALES_REPORT_WORKFLOW`, class `GenerateSalesReportWorkflow`)

## Transactional Outbox, Subscriptions & Security Design

1. **Compact, Actionable Domain Events (`src/events.ts`):**
   - `order.created`: `{ eventId, eventType, orgId, orderId, totalCents, customerName, orderDate, occurredAt }` — omits personal phone, email, address, and payment details; prompts models to call `list_orders` or widgets only if more context is needed.
   - `sales.threshold_reached`: `{ eventId, eventType, orgId, month, monthRevenueCents, thresholdCents, occurredAt }` — emitted **at most once** per `(org_id, month_key, threshold_cents)` via `INSERT INTO public.monthly_threshold_alerts ... ON CONFLICT DO NOTHING`.

2. **Transactional Outbox (`src/sales.ts` -> `013_events_outbox.sql` -> `EVENTS_QUEUE`):**
   - `createOrder` writes `domain_events` and `event_outbox` rows inside the exact same Neon Postgres transaction as the order header and line items. A rolled-back order writes zero events.
   - Only after the transaction commits do `create_order` and `submit_draft` publish the event ID + verified `TenantEnvelope` onto `EVENTS_QUEUE`, keeping order creation fast even when webhook subscribers are slow.

3. **Subscriptions & Deduplication Trade-off (`UserState` DO vs Company DO):**
   - **Choice made:** Company-wide subscription records (`public.event_subscriptions`) and monthly crossing guards (`public.monthly_threshold_alerts`) live in Neon under `FORCE ROW LEVEL SECURITY` so a company-wide `sales.threshold_reached` event can fan out cleanly to all active subscribers in that company without querying a central single-company DO bottleneck; meanwhile, each user's per-company `UserState` DO (`org:<orgId>:user:<userId>`) caches their active subscription preferences and maintains a SQLite `delivered_events` table keyed by `event_id` so duplicate queue deliveries are ignored (`duplicate: true`).
   - **Trade-off:** Using a single company-scoped DO (`org:<orgId>`) would serialize fan-out writes in one place, whereas combining RLS-enforced Postgres subscription lookup + per-user `UserState` DO deduplication avoids hot-company write contention while preserving strict per-user isolation and runtime D1 membership re-checks at delivery time.

4. **Webhook SSRF Protection (`validateWebhookUrl` + `deliverWebhookSafe`):**
   - Accepts `https://` URLs only; rejects credentials, localhost, `.local`/`.internal`, bare numeric/hex host aliases, IPv4 loopback/private/RFC1918/CGNAT/link-local ranges (`127.*`, `10.*`, `172.16-31.*`, `192.168.*`, `169.254.*`), and IPv6 local/ULA/mapped ranges (`::1`, `fc00::/7`, `fe80::/10`, `::ffff:*`).
   - Sends webhook POSTs with `redirect: "manual"` (never following redirects) and `X-Stockroom-Event-Id` deduplication header.

5. **MCP Protocol + Fallback Tools + Task Flow (`src/index.ts`):**
   - Advertises `io.modelcontextprotocol/events` on `initialize` and handles `events/subscribe`, `events/unsubscribe`, `events/list`, and `events/poll` under `runWithTenantContext`.
   - Provides `subscribe_events` and `list_recent_events` (fallback polling tool) which suggests launching `generate_sales_report` (`TaskStatus` workflow) whenever `sales.threshold_reached` appears.

## Verification

- `npm run db:migrate:all` & `npm run db:migrate:all:prod`: applied `013_events_outbox.sql` across dev and prod shared/enterprise databases.
- `npm run d1:migrate:local` & `npm run d1:migrate:remote`: applied D1 migrations on `learn-mcp-step-15-auth`.
- `npm run typecheck`: passed with `0` errors.
- `npm test` (`vitest run`): `2` test files, `18` tests passed in the Workers runtime, proving:
  - Transactional outbox commits `order.created` (compact payload) and single-fire `sales.threshold_reached`, writes zero events on SQL rollback, and chains cleanly into `generate_sales_report` Tasks.
  - Strict SSRF rejection for `http://` and private/loopback/link-local hosts + `redirect: "manual"` enforcement.
  - Duplicate `EVENTS_QUEUE` deliveries are deduplicated harmlessly in `UserState` DO and isolated strictly per company.

## Client Support & Defence Recording

- Client Support Matrix (`https://modelcontextprotocol.io/extensions/client-matrix`): Claude doesn't yet support `io.modelcontextprotocol/events` push natively, and ChatGPT supports webhook delivery only; both clients work seamlessly via `subscribe_events` and `list_recent_events`.
- Project Defence Video #4 link: _(add YouTube link before final submission + screenshots `claude.png` / `chatgpt.png`)_.

## Reflection

- **What I learned:** How the transactional outbox pattern guarantees zero lost events on downstream failure and zero phantom events on database rollback, combined with Cloudflare Queues and Durable Object `event_id` deduplication.
- **What was hard and how I got past it:** Keeping monthly threshold crossing strictly single-fire without extra locks across concurrent orders; solving it with an `ON CONFLICT (org_id, month_key, threshold_cents) DO NOTHING RETURNING event_id` guard in Postgres inside the order transaction.
- **What I will learn next on my own:** Run a full threat-model pass and harden tokens, least privilege, elicitation confirmations, prompt injection boundaries, and audit logs in Step 16.
