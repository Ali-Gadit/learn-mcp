# Step 17 Eval Results & Client Pass Tracking

Two-part eval script: [`evals/run-evals.mjs`](./run-evals.mjs) over the **30 prompts** in [`evals/prompts.json`](./prompts.json).

> **Quratulain Zero-Cost AI Workflow Note:** Automated Claude API evaluation (`ANTHROPIC_API_KEY` + `EVAL_MCP_TOKEN`) is ready to run via `npm run evals`; where Anthropic API prepaid credits are omitted (`$0` route), offline schema validation runs via `npm run evals -- --validate-only` in CI and the full 30-prompt manual pass runs interactively in `claude.ai` / Claude Desktop and ChatGPT.

## Toolset Overlap Review (Design Audit)

Reviewing all 28 Stockroom tools against the 30 realistic prompts shows **2 intentional pair overlaps** that require crisp tool descriptions so the model disambiguates reliably:

| Pair | Disambiguation Boundary | Action Kept |
| --- | --- | --- |
| `generate_sales_report` vs `start_sales_report` | `generate_sales_report` renders the `TaskStatus` MCP App widget & uses MCP Tasks; `start_sales_report` is clearly labeled `(Fallback)` for non-Tasks clients and defaults to `requireManagerApproval: true`. | Descriptions emphasize **MCP Task + TaskStatus widget** vs **Fallback without Tasks**. |
| `search_sales_policy` vs `find_products` | `search_sales_policy` searches internal discount/return/credit policy rules; `find_products` searches physical SKU/warehouse catalog items. | Disjoint input domains + distinct example keywords. |
| `list_orders` vs `get_sales_summary` | `list_orders` displays individual customer order rows (`OrdersTable`); `get_sales_summary` shows aggregated revenue/AOV metrics & charts (`SalesChart`). | Kept distinct widgets and descriptions. |

## Manual & Automated Eval Matrix (30 Prompts)

| ID | Role | Expected Tool | Expected Widget | `claude.ai` / Desktop | ChatGPT Plugins | Automated (`evals`) |
| --- | --- | --- | --- | --- | --- | --- |
| eval-01 | staff | `list_orders` | `orders-table` | Pending pass | Pending pass | Validated |
| eval-02 | manager | `list_orders` | `orders-table` | Pending pass | Pending pass | Validated |
| eval-03 | manager | `get_sales_summary` | `sales-chart` | Pending pass | Pending pass | Validated |
| eval-04 | manager | `get_sales_summary` | `sales-chart` | Pending pass | Pending pass | Validated |
| eval-05 | staff | `open_order_form` | `order-form` | Pending pass | Pending pass | Validated |
| eval-06 | staff | `list_catalog_and_customers` | — | Pending pass | Pending pass | Validated |
| eval-07 | staff | `create_order` | — | Pending pass | Pending pass | Validated |
| eval-08 | manager | `cancel_order` | — | Pending pass | Pending pass | Validated |
| eval-09 | staff | `add_to_draft` | — | Pending pass | Pending pass | Validated |
| eval-10 | staff | `view_draft` | — | Pending pass | Pending pass | Validated |
| eval-11 | staff | `clear_draft` | — | Pending pass | Pending pass | Validated |
| eval-12 | staff | `submit_draft` | — | Pending pass | Pending pass | Validated |
| eval-13 | staff | `bulk_import_orders` | — | Pending pass | Pending pass | Validated |
| eval-14 | staff | `get_import_status` | — | Pending pass | Pending pass | Validated |
| eval-15 | manager | `generate_sales_report` | `task-status` | Pending pass | Pending pass | Validated |
| eval-16 | manager | `start_sales_report` | — | Pending pass | Pending pass | Validated |
| eval-17 | manager | `get_report_status` | `task-status` | Pending pass | Pending pass | Validated |
| eval-18 | manager | `approve_report` | — | Pending pass | Pending pass | Validated |
| eval-19 | manager | `subscribe_events` | — | Pending pass | Pending pass | Validated |
| eval-20 | staff | `list_recent_events` | — | Pending pass | Pending pass | Validated |
| eval-21 | staff | `search_sales_policy` | — | Pending pass | Pending pass | Validated |
| eval-22 | staff | `find_products` | — | Pending pass | Pending pass | Validated |
| eval-23 | manager | `add_policy_document` | — | Pending pass | Pending pass | Validated |
| eval-24 | staff | `list_my_companies` | — | Pending pass | Pending pass | Validated |
| eval-25 | staff | `get_company_settings` | — | Pending pass | Pending pass | Validated |
| eval-26 | manager | `update_company_settings` | — | Pending pass | Pending pass | Validated |
| eval-27 | manager | `update_company_playbook` | — | Pending pass | Pending pass | Validated |
| eval-28 | manager | `list_company_members` | — | Pending pass | Pending pass | Validated |
| eval-29 | manager | `invite_member` | — | Pending pass | Pending pass | Validated |
| eval-30 | manager | `list_audit_logs` | — | Pending pass | Pending pass | Validated |
