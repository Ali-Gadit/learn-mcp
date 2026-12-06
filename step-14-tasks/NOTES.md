# Step 14 Notes — Long-Running Work with MCP Tasks

## Deployed Endpoint & Resources

- **MCP Endpoint:** `https://learn-mcp-step-14.aligadit9192.workers.dev/mcp`
- **Health Endpoint:** `https://learn-mcp-step-14.aligadit9192.workers.dev/health`
- **Worker & Account:** `learn-mcp-step-14` (Account ID `bf621b59da89163dfabb2bdffe4c3f75`)
- **Auth D1 Database:** `learn-mcp-step-14-auth` (`b171a568-2d24-447d-872d-e9554cbc7598`)
- **Settings KV:** `learn-mcp-step-14-settings` (`61d727c98e674746bcc1bafe83f2527c`)
- **Neon Project (`learn-mcp-part2`):** branch `step-14` (`br-winter-lab-bia8bska`, dev tests on `step-14-dev` / `br-gentle-bread-biz4j3kg`)
- **Hyperdrive Configs (caching disabled):** `learn-mcp-step-14-shared` (`43c97472643e469080c3ba040c84b0cf`), `learn-mcp-step-14-enterprise` (`6ba2bf98115e4b7e93b6d4cc78e309d2`)
- **Queues:** `learn-mcp-step-14-order-imports`, `learn-mcp-step-14-order-imports-dlq`
- **Workflow:** `learn-mcp-step-14-sales-report` (`SALES_REPORT_WORKFLOW`, class `GenerateSalesReportWorkflow`)

## MCP Tasks Architecture & Workflow Engine

1. **Protocol Layer on Top of Cloudflare Workflows (`src/tasks.ts`, `src/index.ts`):**
   - Because `@modelcontextprotocol/server` v2.4.0 exposes the Tasks wire types without built-in runtime request handlers, `POST /mcp` authenticates callers with `requireMcpAuth` + live D1 `resolveTenantContext`, advertises `capabilities.extensions["io.modelcontextprotocol/tasks"]` on `initialize`, and routes Tasks extension requests (`tasks/get`, `tasks/result`, `tasks/list`, `tasks/cancel`, `tasks/update`, plus task-augmented `tools/call` for `generate_sales_report`) inside `runWithTenantContext`.
   - Every task ID equals its Cloudflare Workflow `runId` (`rep-...`) persisted in `public.sales_reports` (under `FORCE ROW LEVEL SECURITY`), so any stateless Worker instance answers `tasks/*` consistently.

2. **Ownership & Zero-Leak Checks:**
   - `tasks/get`, `tasks/result`, and `tasks/cancel` resolve the task row inside `forResolvedTenant` (`WHERE org_id = $1 AND run_id = $2`). Any foreign-company `taskId` receives the exact same not-found error (`Task '<id>' was not found.`) as a missing ID and never touches another company's Workflow.
   - `tasks/cancel` terminates the backing Workflow instance (`instance.terminate()`) and records `status = 'cancelled'`.

3. **Real Progress & Multi-Year `input_required` Gate (`src/workflow.ts`):**
   - `GenerateSalesReportWorkflow` writes real stage progress to Postgres (`10%` init -> `25%/35%` multi-year confirmation -> `80%` draft summary -> `100%` published).
   - Reports spanning more than 12 months (`monthsSpan > 12`) pause in `awaiting_input` (`input_required` in MCP Tasks) via `step.waitForEvent("wait-for-large-report-confirm")` with an elicitation form payload stating the date span.
   - `tasks/update` enforces that only the **exact starter user in the same company** can reply, and both `tasks/update` and the resumed Workflow step (`verify-large-report-authority`) re-query live D1 membership — cancelling the task cleanly if the user was removed while waiting.

4. **UI & Fallback Tools (`widgets/src/TaskStatusApp.tsx` -> `ui://stockroom/task-status.html`):**
   - Added the `TaskStatus` React widget showing live status, progress bar, `input_required` confirmation state, errors/cancellation reasons, and concise summary tables.
   - Kept Step 13's `start_sales_report`, `get_report_status`, and `approve_report` tools intact for clients (such as ChatGPT custom MCP connectors) without native MCP Tasks extension support.

## Verification

- `npm run db:migrate:all` & `npm run db:migrate:all:prod`: applied `012_sales_report_tasks.sql` across dev and prod shared/enterprise databases.
- `npm run d1:migrate:local` & `npm run d1:migrate:remote`: applied D1 migrations on `learn-mcp-step-14-auth`.
- `npm run typecheck`: `build:widgets && wrangler types && tsc` passed with `0` errors (building `orders-table.html`, `sales-chart.html`, `order-form.html`, and `task-status.html`).
- `npm test` (`vitest run`): `2` test files, `16` tests passed in the Workers runtime, proving `io.modelcontextprotocol/tasks` negotiation, `TaskStatus` widget delivery, task creation/polling/listing/results, foreign-ID zero-leak denial, `tasks/cancel` Workflow termination, `input_required` confirmation authorization, and live D1 starter removal cancellation.

## Client Support Notes

- Check `https://modelcontextprotocol.io/extensions/client-matrix`: Claude supports `io.modelcontextprotocol/tasks` on Pro/Max/Ultra plans, while ChatGPT uses the fallback `start_sales_report` + `get_report_status` tools (and `TaskStatus` UI widget on `get_report_status`).

## Reflection

- **What I learned:** How MCP Tasks decouples long-running protocol semantics (`working`, `input_required`, `completed`, `cancelled`, `failed`) from the durable execution engine (`GenerateSalesReportWorkflow` + Postgres state) so stateless Workers never hold runtime state in memory.
- **What was hard and how I got past it:** `@modelcontextprotocol/server` v2.4.0 treats `tasks/*` as wire vocabulary without built-in typed handlers; inspecting the SDK declarations revealed the exact seam in `POST /mcp` to intercept `tasks/*` and patch `initialize` capabilities cleanly alongside `mcpHandler`.
- **What I will learn next on my own:** Emit durable tenant-scoped MCP Events backed by an outbox + Queue/Durable Object stream in Step 15.
