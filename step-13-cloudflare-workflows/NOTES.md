# Step 13 Notes — Durable Jobs with Cloudflare Workflows

## Deployed Endpoint & Resources

- **Worker:** `learn-mcp-step-13` (Account ID `bf621b59da89163dfabb2bdffe4c3f75`)
- **MCP Endpoint:** `https://learn-mcp-step-13.aligadit9192.workers.dev/mcp`
- **Health Endpoint:** `https://learn-mcp-step-13.aligadit9192.workers.dev/health`
- **Auth D1 Database:** `learn-mcp-step-13-auth` (`acb95133-04d9-4843-a760-75dd48836412`)
- **Settings KV:** `SETTINGS_KV` (`78e6600439ee4ca6b4ec70c9deb31888`)
- **Neon Project (`learn-mcp-part2`):** branch `step-13` (`br-aged-forest-bivprv1r`, dev tests on `step-13-dev` / `br-little-term-bibkrcqh`)
- **Hyperdrive Configs (caching disabled):** `learn-mcp-step-13-shared` (`3af7b71578574bfeaa13fb1339db1708`), `learn-mcp-step-13-enterprise` (`763f2666f2f14408868d8cb6dd8a6c06`)
- **Queues:** `learn-mcp-step-13-order-imports`, `learn-mcp-step-13-order-imports-dlq`
- **Workflow:** `learn-mcp-step-13-sales-report` (`SALES_REPORT_WORKFLOW`, class `GenerateSalesReportWorkflow`)

## Architecture & Durability Decisions

1. **Why a Workflow rather than a Queue or Request Handler:**
   - Annual year-end sales reporting combines multi-page Postgres reads (`orders` + `order_items`), draft persistence (`public.sales_reports` keyed by `(org_id, run_id)` under `FORCE ROW LEVEL SECURITY`), a multi-hour/multi-day human approval pause (`step.waitForEvent("wait-for-manager-approval", { type: "manager-approval", timeout: "48 hours" })`), and final publication after live D1 role re-verification.
   - Cloudflare Workflows persists every completed `step.do` result across sleeps, retries, and hibernating waits without keeping Worker memory or HTTP connections open.

2. **Bounded Paged Reads & Idempotent Steps:**
   - `computePagedYearSummary` reads non-cancelled orders in keyset pages (`REPORT_PAGE_SIZE = 100`) ordered by `(order_date ASC, order_id ASC)` and aggregates compact monthly, product (top 10), and customer (top 10) totals — never caching or returning unbounded raw order pages.
   - Every database step is keyed by `(org_id, run_id)` (`ON CONFLICT` upsert for `initialize-report-run`, deterministic update for `save-draft-report` and `verify-authority-and-publish` using `COALESCE(published_at, NOW())`), so transient retries recover cleanly without duplicate report rows.

3. **Runtime Authority Re-Check Right Before Publishing:**
   - The `verify-authority-and-publish` step re-queries D1 `member` directly for both the original starter (`envelope.userId`) and the approver (`approvalPayload.approverUserId`).
   - If the starter lost company membership or the approver was removed/demoted from `admin`/`owner` while the Workflow was waiting, the Workflow records `status = 'refused'`, clears `published_at = NULL`, and completes without publishing.

4. **MCP Tools Added (`src/workflow.ts`, `src/index.ts`):**
   - `start_sales_report`: Inserts the initial `sales_reports` row (`status = 'running'`), launches `SALES_REPORT_WORKFLOW`, and returns `{ runId, fiscalYear, status, currentStep, message }` immediately.
   - `get_report_status`: Company-scoped lookup combining Neon `sales_reports` state and live Workflow instance status, returning status, current step, any error/refusal message, and the concise summary once computed.
   - `approve_report`: Company admin/owner-only tool that validates the run belongs to the caller's company and delivers the `"manager-approval"` event via `instance.sendEvent(...)`.

## Verification

- `npm run db:migrate:all` & `npm run db:migrate:all:prod`: applied `011_sales_reports.sql` across dev and prod shared/enterprise databases.
- `npm run d1:migrate:local` & `npm run d1:migrate:remote`: applied `0001_better_auth.sql` and `0002_tenant_routing.sql`.
- `npm run typecheck`: `build:widgets && wrangler types && tsc` passed with 0 errors.
- `npm test` (`vitest run`): 2 test files, 13 tests passed in the Workers runtime, including:
  - End-to-end paged aggregation with simulated step failure retry recovery (`mockStepError`), non-admin denial, cross-company isolation, and admin approval -> `published`.
  - Live D1 approver demotion test (`verify-authority-and-publish` refuses to publish when approver is demoted before publish executes).
  - Approval timeout test (`forceEventTimeout` records `timed_out` cleanly with `publishedAt = null`).

## Client Testing Notes

- Connect `https://learn-mcp-step-13.aligadit9192.workers.dev/mcp` in Claude and ChatGPT Plugins (Developer Mode), run `start_sales_report`, poll `get_report_status`, approve via `approve_report`, and capture screenshots (`claude.png`, `chatgpt.png`).

## Reflection

- **What I learned:** How Cloudflare Workflows checkpoint `step.do` outputs, hibernate on `step.waitForEvent`, and why long-lived workflows must re-check live D1 authorization right before final state transitions.
- **What was hard and how I got past it:** `tsx`/`tsc` circular inference inside the keyset pagination `while` loop (`QueryResult` typing solved `TS7022`), plus configuring `@cloudflare/vitest-plugin/types/cloudflare-test.d.ts` so `introspectWorkflow` typechecks cleanly under strict TS 7.
- **What I will learn next on my own:** Expose Step 13 Workflows cleanly behind standard MCP Tasks (`tasks/get`, `tasks/result`, `tasks/cancel`) in Step 14.
