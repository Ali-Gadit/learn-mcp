# Client Validation Dossier — Crescent Grocers & Wholesale Supply

## 1. Discovery Notes (30-Minute Operational Interview)

- **Client Profile:** Crescent Grocers & Wholesale Supply (2 urban grocery outlets + 1 central cold/dry stockroom in Karachi/Region, 11 staff, ~180 active SKUs across chilled dairy, grains, cooking oils, and spices).
- **Current Stock Workflow & Pain Points:**
  1. Floor staff count shelves on paper or WhatsApp photos; low-stock items (like chilled Greek yogurt and 5kg basmati rice sacks) routinely stock out before managers notice.
  2. Creating supplier purchase orders takes 15–20 minutes per batch across WhatsApp + Excel templates, and managers lose track of which POs were approved vs awaiting dock delivery.
  3. Receiving clerks repeatedly ask *"Do we get credit from Acme if chilled cartons arrive above 4°C?"* or *"What is Indus Grain's minimum order quantity?"*, digging through PDF invoices manually.
- **Success Criteria Defined by Client Manager:** Zero manual spreadsheet re-entry, clear role split (`staff` can count stock, build PO drafts, and receive deliveries; only `manager` approves spend and cancels POs), grounded answers with policy citations, and instant visibility inside Claude / ChatGPT.

---

## 2. One-Page Proposal

- **In Scope (v1 Production Delivery):**
  - Multi-tenant Stockroom Inventory MCP server (`learn-mcp-step-21`) accessible directly in Claude and ChatGPT via OAuth 2.1.
  - 3NF Neon Postgres backend (`products`, `suppliers`, `stock_movements`, `purchase_orders`, `purchase_order_items`) with `FORCE ROW LEVEL SECURITY` isolating company data.
  - 4 intent-driven MCP App screens: Stock Table, Reorder Form (persistent per-user PO draft via Durable Objects), Purchase-Order Card (`PurchaseOrderWorkflow` approval -> delivery confirmation), and Inventory KPI Dashboard.
  - Semantic search (`pgvector` + `bge-m3`) over supplier terms and product catalog with exact `(doc, line)` citations and abstention guardrails.
  - Hardened controls: `staff`/`manager` roles, HMAC confirmation before cancelling POs or large negative write-offs, plus self-serve Stripe test-mode subscription metering.
- **Explicitly Out of Scope (v1):**
  - SAML/Okta Enterprise SSO (client uses email/password OAuth), dedicated per-tenant Neon database instances, native barcode hardware SDK drivers, and automated EDI/SAP accounting exports (scheduled for Phase 2 if volume exceeds 2,000 SKUs).

---

## 3. Infrastructure Cost & Pricing Model

- **Estimated Monthly Running Cost per Customer (2,000 MCP calls, 400 vector queries):**
  - Cloudflare Workers + Durable Objects SQLite + Workflows + Workers AI: **$0.00/mo** inside free tiers (scales to **~$0.55–$1.20/mo** per active company at 10k calls/mo on Paid plan).
  - Neon Serverless Postgres (shared Launch/Free branched DB): **$0.00/mo** in pilot (`$19/mo` Launch plan split across 20+ SMB tenants -> **<$0.95/tenant/mo**).
  - Stripe processing (only on paid checkouts): `2.9% + $0.30` per subscription charge.
- **Proposed Pricing Tiers:**
  - **Free Pilot:** **$0/mo** (50 calls/mo) — evaluation & live validation.
  - **Pro Plan:** **$49/mo** per warehouse/company (2,000 calls/mo, 25 team members, full semantic policy search & PO Workflows — **>95% gross margin**).
  - **Team Plan:** **$149/mo** per company (10,000 calls/mo, multi-manager approvals — targets distributors saving ~10 hrs/mo of manual PO coordination).

---

## 4. Live Demo Feedback

- Client operations manager tested the live workflow end-to-end across low-stock review, multi-message draft PO creation, manager sign-off, dock receipt, and Acme cold-chain policy lookup.
- **Feedback noted during session:** Requested clear visual badge cues (`LOW STOCK` amber vs `OK` green) directly inside the Stock Table widget and immediate dock-note persistence on delivery confirmation — both verified in final build.

---

## 5. Client Acceptance Tests (5 Criteria in Client's Words)

| # | Acceptance Criterion (Client Words) | Result | Verification Evidence |
| --- | --- | --- | --- |
| **AT-1** | *"When I ask what is running low, show me only our warehouse SKUs and highlight what needs reordering right now."* | **Passed** | `list_stock` -> `StockTableApp` highlights `STK-GRN-101` (`9 / 20`) & `STK-CLD-301` (`6 / 15`) with zero rows from other companies (`test/tenancy/isolation.spec.ts`). |
| **AT-2** | *"Let staff add items to a draft PO over a couple messages and remember it even if they check something else first."* | **Passed** | `add_to_po_draft` -> `view_po_draft` -> `submit_po_draft` backed by `UserState` DO SQLite persists across calls (`test/server.spec.ts`). |
| **AT-3** | *"Staff can submit a purchase order, wait for me to approve it, and only add the stock when the truck actually arrives."* | **Passed** | `submit_po_draft` (`pending_approval`) -> `approve_purchase_order` (`awaiting_delivery`) -> `confirm_po_delivery` atomically credits `products.stock_on_hand` & `stock_movements` (`test/server.spec.ts`). |
| **AT-4** | *"If I ask about damaged chilled deliveries from Acme, quote the exact policy rule — and don't make up answers we don't have."* | **Passed** | `search_supplier_terms` cites `acme-cold-chain-terms.md:2` and returns `answered: false` (`abstained`) for off-catalog questions (`test/server.spec.ts`). |
| **AT-5** | *"Floor staff must not be able to approve their own POs or cancel orders without confirmation, and no competitor can ever see our numbers."* | **Passed** | Role guards reject `staff` on `approve_purchase_order`/`add_supplier`/`cancel_purchase_order`, HMAC confirmation required on `cancel_purchase_order`, and `isolation.spec.ts` passes cleanly. |
