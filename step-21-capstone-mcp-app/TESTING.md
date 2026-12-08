# Step 21 Cross-Client Test Plan — Stockroom Inventory

- **Production MCP URL:** `https://learn-mcp-step-21.codeverseweddingwebsite.workers.dev/mcp`
- **Staging MCP URL:** `https://learn-mcp-step-21-staging.codeverseweddingwebsite.workers.dev/mcp`

## Automated Gates (Verified)
- `bash scripts/check-architecture.sh` -> **PASSED**
- `npm run evals -- --validate-only` -> **PASSED** (`25` prompts: `14` staff, `11` manager; `23` tools; `5` widgets)
- `npm run eval:retrieval` -> **PASSED** (`acme-cold-chain-terms.md`, `indus-grain-moq-terms.md`, abstention case, `HFD-CLD-301`, `HFD-GRN-101`)
- `npm run typecheck` -> **PASSED** (`0` TypeScript errors; all 5 React single-file bundles built)
- `npm test` -> **PASSED** (`2` files, `7/7` tests: `test/server.spec.ts` `6/6` + `test/tenancy/isolation.spec.ts` `1/1`)

## Interactive Cross-Client Prompts (`Claude` & `ChatGPT`)
1. **"Show me our inventory KPIs and low-stock SKUs"** -> opens `InventoryDashboard` + `StockTable`.
2. **"Check Acme Cold-Chain damage terms for chilled goods above 4C"** -> `search_supplier_terms` cites `acme-cold-chain-terms.md`.
3. **"Start a reorder draft for 20 bags of Saffron Basmati Rice and then submit the PO"** -> `add_to_po_draft` (`ReorderForm`) -> `submit_po_draft` (`PurchaseOrderCard` `pending_approval`).
4. **"Approve that PO and confirm delivery when it arrives"** -> `approve_purchase_order` -> `confirm_po_delivery` (`received`, stock incremented).
5. **"Check my Stockroom Inventory plan and test upgrading to Pro"** -> `get_my_plan` -> `upgrade_plan` (`PlanStatus` + Stripe Test Mode Checkout).
