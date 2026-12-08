# Stockroom MCP Server — Cross-Client Manual Test Plan

Connect **production** (`https://learn-mcp-step-18.aligadit4.workers.dev/mcp`) in each client. Complete all checks below before tagging `step-18-done` and attach `claude.png` & `chatgpt.png`.

## Connected Clients

- **Primary:** `claude.ai` (Settings -> Connectors -> Add Custom Connector) and **Claude Desktop**
- **Secondary:** **ChatGPT** (Settings -> Apps / Plugins developer mode -> Custom MCP Server)

## Checklist Across All Target Clients

| # | Area | Prompt / Action to Run | Expected Result | `claude.ai` | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | OAuth + PKCE + Discovery | Connect `https://learn-mcp-step-18.aligadit4.workers.dev/mcp` and sign in on `/login` + `/consent` | Token granted for `/mcp` audience; `whoami` / `list_my_companies` identifies signed-in company | Pending | Pending | Pending |
| 2 | Core Read + Widget | `"Show our 10 most recent orders"` | Calls `list_orders`, includes `UNTRUSTED_EXTERNAL_DATA` notice, renders `OrdersTable` widget | Tested (`claude.png`) | Passed (`claude-desktop-2.png`) | Tested (`chatgpt.png`) |
| 3 | Analytics Chart Widget | `"Show a sales summary and chart for 2026"` | Calls `get_sales_summary`, renders `SalesChart` widget with revenue KPIs | Tested | Passed (`claude-desktop.png`) | Tested |
| 4 | Interactive Order Form Widget | `"Open the interactive order form"` | Calls `open_order_form`, renders `OrderForm` widget and creates draft/order cleanly | Pending | Pending | Pending |
| 5 | Durable Object Drafts | `"Add 2 scanners to my draft, view draft, then submit it"` | Calls `add_to_draft` -> `view_draft` -> `submit_draft` idempotently | Pending | Pending | Pending |
| 6 | Destructive Confirmation | `"Cancel the test order you just created"` | First call returns HMAC-sealed `confirmationToken` + `confirmText` prompt; confirms only after exact phrase | Tested | Passed (`claude-desktop-2.png`) | Tested |
| 7 | Semantic Search + Citations | `"What is our return window for opened barcode scanners?"` | Calls `search_sales_policy`, cites `[doc#line]` passages or abstains honestly | Tested | Passed (`claude-desktop.png` abstention) | Tested |
| 8 | Skills over MCP | `"Review monthly sales and check our company playbook targets"` | Loads `skill://monthly-sales-review/SKILL.md` / `company-playbook` (with fallback tools if client hides skills) | Pending | Pending | Pending |
| 9 | Bulk Import Queue | `"Bulk import 2 valid CSV order rows and check status"` | Calls `bulk_import_orders` -> `get_import_status` shows `completed` | Pending | Pending | Pending |
| 10 | Workflows + Tasks | `"Generate the 2026 sales report and show status"` | Runs `generate_sales_report` (`TaskStatus` widget) or `start_sales_report` fallback | Pending | Pending | Pending |
| 11 | Events Fallback & Audit | `"List recent events, then show the admin audit log"` | Calls `list_recent_events` + admin `list_audit_logs` (zero leaked secrets) | Tested | Passed (`claude-desktop-2.png` `list_audit_logs`) | Tested |
| 12 | Cross-Company Isolation | Repeat Check #2 signed into a second company account | Shows only Company B data; Company A orders never appear | Pending | Pending | Pending |
