# Step 19 Notes — Generative UI: An Intent-Driven Sales Dashboard

## Deployed Endpoint & Resources

- **MCP Endpoint:** `https://learn-mcp-step-19.aligadit4.workers.dev/mcp`
- **Health Endpoint:** `https://learn-mcp-step-19.aligadit4.workers.dev/health` (`version: "0.3.0"`, Version ID `e3c7aefa-89dd-4ab3-acb5-6e538dc87938`)
- **Cloudflare Account:** Account #3 (`aligadit4@gmail.com`, Account ID `4205d14bd9235780c4c11938d4ce152b`)
- **Auth D1 Database:** `learn-mcp-step-19-auth` (`5661e480-08ff-4da4-932d-d291646147d4`)
- **Settings KV:** `learn-mcp-step-19-settings` (`ea802acce76946938bac684dbe5d7b33`)
- **Neon Project (`learn-mcp-part2`):** branch `step-19` (`br-solitary-firefly-bigu09pf`; all earlier Step 12–18 branches left intact)
- **Hyperdrive Configs (caching disabled):** `learn-mcp-step-19-shared` (`6ab7d276a76040278c0a0a9a4ed216a5`), `learn-mcp-step-19-enterprise` (`d09d707ddd36482cab1e50528b74b88c`)
- **Queues:** `learn-mcp-step-19-order-imports` (+ `-dlq`), `learn-mcp-step-19-events` (+ `-dlq`)
- **Workflow:** `learn-mcp-step-19-sales-report` (`SALES_REPORT_WORKFLOW`, class `GenerateSalesReportWorkflow`)

## Composable Widget Library & Intent-to-UI Architecture

Instead of forcing managers through fixed navigation menus or letting the model emit raw HTML, the server provides **6 approved, self-contained React MCP App surfaces** sharing [`widgets/shared/components.tsx`](./widgets/shared/components.tsx) and host theme CSS tokens ([`widgets/shared/styles.css`](./widgets/shared/styles.css)), with plain React text rendering (zero raw HTML injection):

1. **`kpi-overview` (`ui://stockroom/kpi-overview.html`, `get_sales_kpi_overview`):** Executive KPI cards (completed revenue, pending pipeline, projected run-rate, high-value count, top customer/product, and DO draft badge). Server computes totals so chat context stays compact.
2. **`sales-chart` (`ui://stockroom/sales-chart.html`, `get_sales_summary`):** Interactive bar charts grouped by month, product, or customer.
3. **`orders-table` (`ui://stockroom/orders-table.html`, `list_orders`):** Searchable, cursor-paginated order explorer (`OrdersTableApp`).
4. **`order-form` (`ui://stockroom/order-form.html`, `open_order_form`):** Guided customer & SKU entry form (`OrderFormApp`).
5. **`ops-board` (`ui://stockroom/ops-board.html`, `get_operations_overview`):** Unified operations view feeding simultaneously from the caller's private **UserState Durable Object** (`getDraft()`), **Neon Postgres** (`public.imports`, `public.sales_reports`, `public.domain_events`), and queue/workflow job state.
6. **`task-status` (`ui://stockroom/task-status.html`, `generate_sales_report` / `get_report_status`):** Live MCP Task progress monitor for durable Workflows.

- Updated [`src/skills/monthly-sales-review/SKILL.md`](./src/skills/monthly-sales-review/SKILL.md) with an explicit Intent-to-Widget selection matrix so models select the right widget cleanly in both `claude.ai` and ChatGPT.
- Built [`evals/dashboard-prompts.json`](./evals/dashboard-prompts.json) (**20** realistic dashboard intents across read, analytics, operations, and governance workflows) + [`evals/run-dashboard-eval.mjs`](./evals/run-dashboard-eval.mjs) + [`evals/dashboard-results.md`](./evals/dashboard-results.md).

## Retrospective: Where Generative UI Helps vs. Where Fixed UI Wins

- **Where Generative UI clearly helped:** Ad-hoc executive questions (*"how did Q4 go vs run-rate?"*, *"show my draft alongside pending imports"*, *"chart our top SKUs"*) skip deep tab navigation completely—the model immediately opens the exact matching surface populated with verified company data.
- **Where a Fixed UI is better:** Repetitive high-speed data entry (multi-row order entry, bulk CSV reconciliation, rapid cursor paging inside tables) works better inside deterministic stateful React components once opened, rather than re-prompting an LLM for every row filter or quantity increment. Combining **intent-driven initial screen selection** with **interactive intra-widget `callServerTool` callbacks** captures both strengths safely.

## Verification

- `npm run check:arch`: `Architecture check PASSED` across `src/`, `widgets/`, and `test/`.
- `npm run evals -- --validate-only` & `npm run eval:dashboard -- --validate-only`: validated `30` core eval prompts + `20` dashboard intent prompts.
- `npm run typecheck`: built all `6` widgets + skill bundles, generated `worker-configuration.d.ts`, `tsc` exited `0`.
- `npm test` (`vitest run`): `2` test files passed (**`23/23`** tests — `19/19` in `test/server.spec.ts`, `4/4` in `test/tenancy/isolation.spec.ts`), proving all 6 widget bundles, cross-company isolation on `get_sales_kpi_overview` + `get_operations_overview`, DO draft vs Neon isolation, and XSS-safe plain data handling.
- Live probes (`https://learn-mcp-step-19.aligadit4.workers.dev`): `/health`, `/.well-known/*`, `/api/auth/jwks`, `/login`, `/consent`, `/accept-invite` -> `200`; unauthenticated `POST /mcp` -> `401`.
- Client screenshots (`claude.png`, `claude-2.png`, `chatgpt.png`, `chatgpt-2.png`): captured and committed proving two distinct intents automatically rendering `Stockroom Sales KPI & Forecast Snapshot` (`kpi-overview` + `sales-chart`) and `Stockroom Operations Workspace` (`ops-board`) across both `claude.ai` and ChatGPT.

## Reflection

- **What I learned:** How approved composable MCP App widgets powered by server-computed KPIs and unified store composition (Neon + Durable Objects + Workflows) deliver intent-driven Generative UI safely under strict OAuth and Forced RLS guarantees.
- **What was hard and how I got past it:** Keeping widget bundles compact and verifying Postgres column expressions (`oi.quantity * oi.unit_price_cents` on `order_items`)—structured telemetry (`mcp_tool_call.note`) surfaced the SQL column mismatch in seconds during integration testing.
- **What I will learn next on my own:** Add Stripe Test Mode subscriptions, tier/usage metering inside `org:<orgId>` Durable Objects, and Marketplace/directory distribution readiness in Step 20.
