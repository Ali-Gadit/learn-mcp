# Step 19 Dashboard Intent Evaluation Matrix (20 Prompts)

Eval set: [`evals/dashboard-prompts.json`](./dashboard-prompts.json) · Runner: `npm run eval:dashboard` ([`evals/run-dashboard-eval.mjs`](./run-dashboard-eval.mjs))

## Composable Widget Library (6 Approved MCP App Surfaces)

1. **`kpi-overview`** (`ui://stockroom/kpi-overview.html`, `get_sales_kpi_overview`) — Revenue, pipeline, run-rate forecast, high-value count, top customer/product, and DO draft badge.
2. **`sales-chart`** (`ui://stockroom/sales-chart.html`, `get_sales_summary`) — Monthly, SKU, or customer revenue bar chart.
3. **`orders-table`** (`ui://stockroom/orders-table.html`, `list_orders`) — Filterable, cursor-paginated order explorer.
4. **`order-form`** (`ui://stockroom/order-form.html`, `open_order_form`) — Guided customer & SKU entry form.
5. **`ops-board`** (`ui://stockroom/ops-board.html`, `get_operations_overview`) — Multi-source view: UserState DO draft + Neon CSV import jobs + Workflow runs + queued events.
6. **`task-status`** (`ui://stockroom/task-status.html`, `generate_sales_report` / `get_report_status`) — Durable Workflow MCP Task monitor.

## 20-Prompt Evaluation Tracking (`claude.ai` & ChatGPT)

| ID | Intent | Expected Tool | Expected Widget | `claude.ai` | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| dash-01 | Executive check-in | `get_sales_kpi_overview` | `kpi-overview` | Pending | Pending |
| dash-02 | Quarter forecast | `get_sales_kpi_overview` | `kpi-overview` | Pending | Pending |
| dash-03 | Monthly chart | `get_sales_summary` | `sales-chart` | Pending | Pending |
| dash-04 | Product revenue ranking | `get_sales_summary` | `sales-chart` | Pending | Pending |
| dash-05 | Customer revenue ranking | `get_sales_summary` | `sales-chart` | Pending | Pending |
| dash-06 | Inspect order list | `list_orders` | `orders-table` | Pending | Pending |
| dash-07 | Filter pending orders | `list_orders` | `orders-table` | Pending | Pending |
| dash-08 | Interactive phone order | `open_order_form` | `order-form` | Pending | Pending |
| dash-09 | Draft + imports workspace | `get_operations_overview` | `ops-board` | Pending | Pending |
| dash-10 | Ops pulse | `get_operations_overview` | `ops-board` | Pending | Pending |
| dash-11 | Full fiscal report task | `generate_sales_report` | `task-status` | Pending | Pending |
| dash-12 | Check report run | `get_report_status` | `task-status` | Pending | Pending |
| dash-13 | High-value check | `get_sales_kpi_overview` | `kpi-overview` | Pending | Pending |
| dash-14 | Catalog lookup | `find_products` | — | Pending | Pending |
| dash-15 | Policy lookup | `search_sales_policy` | — | Pending | Pending |
| dash-16 | Approve workflow | `approve_report` | — | Pending | Pending |
| dash-17 | Quick order draft item | `add_to_draft` | — | Pending | Pending |
| dash-18 | Check event feed | `list_recent_events` | — | Pending | Pending |
| dash-19 | Audit inspection | `list_audit_logs` | — | Pending | Pending |
| dash-20 | Company context | `get_company_settings` | — | Pending | Pending |
