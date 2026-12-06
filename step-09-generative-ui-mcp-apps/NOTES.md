# Step 09 — Generative UI with MCP Apps (React Widgets)

- **Live MCP URL:** `https://learn-mcp-step-09.codeverseinnovation.workers.dev/mcp`
- **Health Endpoint:** `https://learn-mcp-step-09.codeverseinnovation.workers.dev/health`

---

## 1. What Was Built

- **Vite Single-File React Widget Build (`scripts/build-widgets.mjs`, `widgets/`):**
  - Bundles three standalone, CSP-compliant React widgets into self-contained HTML files in `dist/widgets/*.html` via `vite-plugin-singlefile` (inlining React, styles, and `@modelcontextprotocol/ext-apps/react` so no external CDN script fetches occur inside the host's sandboxed iframe).
  - Rebuilt automatically before `dev`, `test`, `typecheck`, and `deploy`.
- **Portable SEP-1865 MCP Apps Server Helpers (`src/mcp-apps.ts`):**
  - `registerAppTool` and `registerAppResource` work directly on `@modelcontextprotocol/server` v2 without importing legacy `@modelcontextprotocol/sdk` v1, emitting both `_meta.ui.resourceUri` and `_meta["ui/resourceUri"]` plus `mimeType: "text/html;profile=mcp-app"` for cross-client compatibility across **Claude** and **ChatGPT**.
  - `budgetPayloadArray` caps serialized JSON tool arrays below 130 KB to avoid host payload truncation errors.
- **Three Interactive Stockroom Widgets (`src/index.ts`, `widgets/src/`):**
  1. **`OrdersTable` (`ui://stockroom/orders-table.html` -> `list_orders`):** Searchable table of company orders with status pills, row selection (`app.updateModelContext`), `"Discuss"` quick message (`app.sendMessage`), and server-backed Previous/Next cursor pagination (`app.callServerTool`).
  2. **`SalesChart` (`ui://stockroom/sales-chart.html` -> `get_sales_summary`):** KPI summary + responsive SVG revenue bar chart with interactive `Monthly` / `Product` / `Customer` mode switching (`app.callServerTool`) and CSV download (`app.downloadFile`).
  3. **`OrderForm` (`ui://stockroom/order-form.html` -> `open_order_form`):** Interactive customer dropdown, status toggle, multi-line product/quantity editor, live estimated total, and atomic order submission calling `create_order` back through the host (`app.callServerTool`).
- **Graceful Fallback & XSS Safety:**
  - Every widget-linked tool still returns readable plain text in `content` plus `structuredContent` so non-UI clients never receive empty replies.
  - All customer names, product titles, and order IDs render strictly as React JSX text nodes (never `innerHTML`), and host dark/light theming syncs via `useHostStyles`, `applyDocumentTheme`, CSS custom properties (`--color-background-primary`, etc.), `safeAreaInsets`, and `BroadcastChannel` supersession guards.

---

## 2. Prompts to Trigger Each Widget

- **Orders Table (`list_orders` -> `OrdersTable`):**
  `Show me our recent Stockroom company orders in a table (limit 5 per page).`
- **Sales Revenue Chart (`get_sales_summary` -> `SalesChart`):**
  `Show me a visual sales revenue chart grouped by product.`
- **Order Entry Form (`open_order_form` -> `OrderForm`):**
  `Open the interactive order form so I can create a new customer order.`

---

## 3. Verification Results

- `npx wrangler types && tsc --noEmit`: passed with `0` errors across server TypeScript and React TSX widgets.
- `npm test` (`npm run build:widgets && vitest run`): `2/2` test files (`test/server.spec.ts`, `test/tenancy/isolation.spec.ts`), `3/3` tests passed:
  - Verified `_meta.ui.resourceUri` & `_meta["ui/resourceUri"]` on all 3 tools, `resources/list` + `resources/read` MIME type `"text/html;profile=mcp-app"`, single-file HTML integrity (no CDN scripts), `budgetPayloadArray`, fallback text + `structuredContent`, and simulated `create_order` widget callback.
  - Verified cross-tenant widget isolation across Shared A and Dedicated Enterprise B: `open_order_form`, `list_orders`, `get_sales_summary`, cross-tenant `create_order` rejection, and immediate `403` revocation after member removal.

---

## 4. Reflection

- **What I learned:** How MCP Apps bridges React widgets and stateless remote servers using inline `ui://` single-file HTML resources, `_meta.ui.resourceUri` tool pointers, `useApp` / `app.callServerTool` callbacks, and strict host sandbox/CSP boundaries.
- **What was hard and how I got past it:** `@modelcontextprotocol/ext-apps/server` imports legacy `@modelcontextprotocol/sdk` v1 types while our Worker runs pure `@modelcontextprotocol/server` v2, and installing Vite 6 alongside Vitest 4 required pre-bundling `pg` via `esbuildOptions.plugins` rather than `rolldownOptions`. Writing a lightweight `@modelcontextprotocol/server` v2 `registerAppTool` wrapper and marking Node builtins external cleanly inside Vite's esbuild plugin solved both without duplicating server logic.
- **What I will learn next on my own:** How to turn company playbooks and instructions into reusable portable **Skills over MCP** in Step 10.
