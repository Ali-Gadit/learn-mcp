# Step 21 Capstone Notes — Stockroom Inventory MCP App

- **Production MCP Endpoint:** `https://learn-mcp-step-21.codeverseweddingwebsite.workers.dev/mcp`
- **Staging MCP Endpoint:** `https://learn-mcp-step-21-staging.codeverseweddingwebsite.workers.dev/mcp`
- **Cloudflare Account:** #4 (`Codeverseweddingwebsite@gmail.com`, Account ID `a7c5837faee909781ed830f586c4bfae`) — Production D1 `5d59d9c4-f0b8-4d08-bdd6-93b632839302` + Hyperdrive `6c274dabba5c4e0ba17c27db8b179f37`; Staging D1 `efaf5c68-08f4-4a4c-8b8d-b726ecde57e4` + Hyperdrive `4561a967f666496cbcd5f6b32fa69718`
- **Neon Project:** `stockroom-inventory-capstone` (`wandering-hall-76426585`, Postgres 17, `aws-ap-southeast-1`, branches `production` & `staging`)
- **Stripe Sandbox Webhook & Prices (Test Mode):** `we_1Uk51yQ0W1YEiAJvaL2zHHmI`, Pro `$49/mo` (`price_1Uk51wQ0W1YEiAJvWa2YHv77`), Team `$149/mo` (`price_1Uk51xQ0W1YEiAJvdnC0FXF8`)
- **Demo Video (<= 3 min):** https://youtu.be/VQ3lBju_1-A
- **Project Defence Video #6 (<= 10 min):** https://www.youtube.com/watch?v=QqdN6LCIxKs

---

## 1. Product Brief & Tenant Architecture

**Stockroom Inventory** is a multi-tenant AI-native inventory and purchasing workspace for small distributors and retailers. Warehouse **staff** and operations **managers** manage SKUs, supplier terms, stock counts, reorder drafts, purchase orders, and delivery receipts directly inside **Claude** and **ChatGPT**.

- **Authentication & Tenants:** Better Auth + Cloudflare D1 (`AUTH_DB`), `@better-auth/mcp`, `@better-auth/cimd`, and the `organization` plugin. Every user belongs to one or more tenant companies with explicit role enforcement (`staff` for daily inventory lookups/adjustments/drafts; `manager` / `admin` / `owner` for PO approval, cancellation, large write-offs, member management, company settings, audit logs, and billing).
- **Zero-Trust Identity Derivation:** `orgId` and `userId` are derived strictly from the verified JWT + live D1 `member` lookup via `resolveTenantContext`, stored in `AsyncLocalStorage` (`runWithTenantContext`), and **never** accepted in any MCP tool input schema.

```mermaid
flowchart LR
  Clients["Claude & ChatGPT"] -->|"OAuth 2.1 + PKCE / MCP over Streamable HTTP (/mcp)"| Worker["Cloudflare Worker (learn-mcp-step-21)"]
  Worker -->|"Session, OAuth, CIMD, Roles"| D1["Cloudflare D1 (AUTH_DB)"]
  Worker -->|"Draft POs & Write Rate Limits (org:orgId:user:userId)"| DO1["Durable Object (InventoryUserState)"]
  Worker -->|"Monthly Plan Quota (org:orgId)"| DO2["Durable Object (BillingMeter)"]
  Worker -->|"PO Approval -> Delivery Wait -> Stock Receipt"| WF["Cloudflare Workflow (PurchaseOrderWorkflow)"]
  Worker -->|"bge-m3 1024-dim Query Embeddings"| AI["Workers AI"]
  Worker -->|"Pooled Postgres (app.tenant_id + FORCE RLS)"| HD["Cloudflare Hyperdrive"]
  HD -->|"3NF Tables + pgvector Passages + Billing"| Neon["Neon Postgres (NOBYPASSRLS role)"]
  Worker -->|"/billing/upgrade & /webhooks/stripe (sk_test_)"| Stripe["Stripe Checkout Sandbox"]
```

---

## 2. Core vs Extras Judgment Table

### Core Requirements (All 9 Implemented)

| Core Requirement | Implementation in Stockroom Inventory |
| --- | --- |
| **Remote server, good tools** | Zod 4 `z.object(...)` schemas, explicit annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), `structuredContent` + concise text summaries, recoverable errors (`isError: true`). |
| **Sign-in, many companies** | Better Auth + D1 (`AUTH_DB`), `organization()` plugin with `staff` & `manager` roles, `/login`, `/consent`, `/accept-invite`, `list_my_companies`, `invite_member`, `remove_member`. |
| **Tenant isolation everywhere** | Shared Neon tables with `FORCE ROW LEVEL SECURITY`, `forResolvedTenant` (`BEGIN; set_config('app.tenant_id', $1, true)`), tenant-scoped DO IDs (`org:<orgId>:user:<userId>`, `org:<orgId>`), cross-tenant test suite in `test/tenancy/isolation.spec.ts`. |
| **Business data (3NF)** | `suppliers`, `products`, `stock_movements` (immutable ledger), `purchase_orders`, `purchase_order_items`, `company_settings`, `audit_logs` normalized to 3NF under `stockroom_app` (`NOBYPASSRLS`). |
| **Screens in the chat (4 widgets)** | Intent-selected React MCP Apps: Stock Table (`stock-table.html`), Reorder Form (`reorder-form.html`), Purchase-Order Card (`po-card.html`), Inventory KPI Dashboard (`inventory-dashboard.html`) + Plan Status card (`plan-status.html`). |
| **Safe against attack** | `SECURITY.md` threat model, exact `/mcp` audience check, OAuth scopes (`mcp:read/write/admin`), HMAC-sealed `input_required` elicitation + 2-call phrase fallback for destructive actions (`cancel_purchase_order`, `remove_member`, large negative write-offs), passive untrusted data framing & prompt-injection tests on supplier/PO notes. |
| **Proven and observable** | Workers runtime Vitest suite (`test/server.spec.ts`, `test/tenancy/isolation.spec.ts`), 25-prompt tool/widget eval (`evals/prompts.json`), retrieval CI benchmark (`evals/retrieval.json`), W3C trace IDs & redacted structured logs (`OBSERVABILITY.md`). |
| **Production** | Separate `staging` and `production` Wrangler environments, `.github/workflows/step-21-ci-cd.yml`, release/rollback checklist (`RELEASE.md`). |
| **A price** | Transparent unit-cost math in `CLIENT.md` and Section 6 below (`Free $0`, `Pro $49/mo`, `Team $149/mo`). |

### Chosen Extras (4 Included, Justified by Client Need)

1. **Search by meaning (`pgvector` + Workers AI `bge-m3`):**
   - *Need:* Staff ask natural-language questions like *"What are Acme's return rules for damaged chilled jars?"* or *"Find an FDA food-safe jar SKU"* where exact SQL `LIKE` misses synonyms and cannot cite source lines.
   - *Why simpler isn't enough:* Keyword search misses terminology mismatches and cannot return similarity-threshold abstentions when company policy does not answer a question.
   - *Running cost:* $0/mo fixed (Neon Free 0.5 GB + Workers AI 10,000 free Neurons/day; ~$0.01 per 1,000 queries above free quota).
2. **Consistent per-user state (`Durable Objects` — `InventoryUserState`):**
   - *Need:* Buyers add multiple SKUs to a purchase-order draft across several chat turns before submitting (`add_to_po_draft`, `view_po_draft`, `submit_po_draft`) and every write call needs per-user rate limiting (20/min).
   - *Why simpler isn't enough:* Worker memory does not survive across isolates, and Workers KV is eventually consistent so concurrent SKU additions or rate-limit counters race and lose updates.
   - *Running cost:* $0/mo at starter scale (Cloudflare DO SQLite free tier); ~$0.15/million requests beyond free quota.
3. **Multi-step PO approval & delivery job (`Cloudflare Workflows` — `PurchaseOrderWorkflow`):**
   - *Need:* A purchase order waits hours for a manager's approval, then days for a supplier truck delivery before stock is credited (`pending_approval -> approved -> awaiting_delivery -> received`).
   - *Why simpler isn't enough:* A single MCP tool request cannot stay open for hours/days waiting on human sign-off and truck delivery.
   - *Fallback for clients:* All transitions work cleanly through standard MCP tools (`submit_po_draft`, `approve_purchase_order`, `confirm_po_delivery`, `get_purchase_order`) with interactive buttons in `PurchaseOrderCardApp` across both Claude and ChatGPT.
   - *Running cost:* $0/mo on Cloudflare Workflows Free tier (up to 5,000 workflow instances/day).
4. **Self-serve plans & billing (`BillingMeter` DO + Stripe Test Mode):**
   - *Need:* Stockroom sells Stockroom Inventory self-serve to multiple small distributors (`Free` 50 calls/mo, `Pro` $49/mo 2,000 calls, `Team` $149/mo 10,000 calls).
   - *Why simpler isn't enough:* Manual invoicing adds onboarding friction and cannot enforce automated monthly plan quotas inside `/mcp`.
   - *Running cost:* $0/mo fixed + Stripe standard processing (`2.9% + $0.30` per paid subscription; $0 in Stripe Test Mode).

### Extras Intentionally Left Out (1-Line Judgment Reasons)

- **Reference data & starter prompts (Resources/Prompts):** Left out because MCP Apps tool UI and `search_supplier_terms` answer catalog/policy queries directly without extra prompt boilerplate.
- **Company sign-in (SSO):** Left out on v1 because target small distributors/retailers (5–25 staff) sign in with email/password OAuth rather than enterprise Okta/SAML IdPs.
- **Dedicated Enterprise Neon DB tier:** Left out for launch because shared Postgres tables with `FORCE ROW LEVEL SECURITY` satisfy SMB compliance without provisioning a $19+/mo dedicated database per tenant.
- **Fast slightly stale cache (Workers KV):** Left out because `company_settings` is tiny and read inside the same Hyperdrive transaction as stock queries, avoiding stale threshold cache bugs.
- **Skills over MCP:** Left out because client rollout is uneven across ChatGPT/Claude and reorder workflows are deterministic through typed PO draft + approval tools and `PurchaseOrderWorkflow`.
- **Background CSV Queues:** Left out to keep initial deployment inside Cloudflare Free limits (Queues require Workers Paid) and target SMB catalogs (< 500 SKUs) load directly via transactional tools.
- **MCP Tasks extension:** Left out because ChatGPT lacks native Tasks support and stock valuation/PO approvals already respond cleanly via standard tools and Workflows.
- **MCP Events extension:** Left out because Claude does not support native push Events yet and managers inspect low-stock SKUs directly via `list_stock` and `get_inventory_dashboard`.
- **Directory listing pack (`DISTRIBUTION.md`):** Left out in initial rollout because Stockroom onboards pilot distributor customers directly before applying to public connector stores.

---

## 3. Tool Surface & Annotations

| Tool | Role / Scope | Annotations (`readOnly`, `destructive`, `idempotent`) | Linked Widget |
| --- | --- | --- | --- |
| `list_stock` | Any (`mcp:read`) | `true / false / true` | `ui://stockroom/stock-table.html` |
| `adjust_stock` | Staff+ (`mcp:write`, `manager` + elicitation if delta < -50) | `false / true* / false` | `ui://stockroom/stock-table.html` |
| `list_suppliers` | Any (`mcp:read`) | `true / false / true` | — |
| `add_supplier` | Manager (`mcp:admin`) | `false / false / false` | — |
| `upsert_product` | Manager (`mcp:admin`) | `false / false / true` | `ui://stockroom/stock-table.html` |
| `open_reorder_form` | Any (`mcp:read`) | `true / false / true` | `ui://stockroom/reorder-form.html` |
| `add_to_po_draft` | Staff+ (`mcp:write`) | `false / false / false` | `ui://stockroom/reorder-form.html` |
| `view_po_draft` | Any (`mcp:read`) | `true / false / true` | `ui://stockroom/reorder-form.html` |
| `clear_po_draft` | Staff+ (`mcp:write`) | `false / true / true` | `ui://stockroom/reorder-form.html` |
| `submit_po_draft` | Staff+ (`mcp:write`) | `false / false / false` | `ui://stockroom/po-card.html` |
| `create_purchase_order` | Staff+ (`mcp:write`) | `false / false / false` | `ui://stockroom/po-card.html` |
| `list_purchase_orders` | Any (`mcp:read`) | `true / false / true` | `ui://stockroom/po-card.html` |
| `get_purchase_order` | Any (`mcp:read`) | `true / false / true` | `ui://stockroom/po-card.html` |
| `approve_purchase_order` | Manager (`mcp:admin`) | `false / false / false` | `ui://stockroom/po-card.html` |
| `confirm_po_delivery` | Staff+ (`mcp:write`) | `false / false / false` | `ui://stockroom/po-card.html` |
| `cancel_purchase_order` | Manager (`mcp:admin`, elicitation + phrase fallback) | `false / true / false` | `ui://stockroom/po-card.html` |
| `get_inventory_dashboard` | Any (`mcp:read`) | `true / false / true` | `ui://stockroom/inventory-dashboard.html` |
| `search_supplier_terms` | Any (`mcp:read`) | `true / false / true` | — |
| `search_catalog` | Any (`mcp:read`) | `true / false / true` | `ui://stockroom/stock-table.html` |
| `get_company_settings` / `update_company_settings` | Any / Manager | `true/false/true` & `false/false/true` | — |
| `list_my_companies` / `list_company_members` | Any (`mcp:read`) | `true / false / true` | — |
| `invite_member` / `remove_member` | Manager (`mcp:admin`) | `false/false/false` & `false/true/false` | — |
| `list_audit_logs` | Manager (`mcp:admin`) | `true / false / true` | — |
| `get_my_plan` / `upgrade_plan` | Any / Manager (`mcp:read` / `mcp:admin`) | `true/false/true` & `false/false/false` | `ui://stockroom/plan-status.html` |

---

## 4. Setup Steps for a New Client

1. Provision staging/production Cloudflare D1 (`AUTH_DB`), Neon Postgres branch, and Hyperdrive configs (query caching **off**).
2. Run Neon SQL migrations `db/migrations/001..004` (`npm run db:migrate:all:prod`) and Workers AI `npm run embed`.
3. Apply D1 auth migrations (`npx wrangler d1 migrations apply AUTH_DB --remote`).
4. Set secrets (`BETTER_AUTH_SECRET`, `CONFIRMATION_HMAC_SECRET`, `STRIPE_SECRET_KEY` `sk_test_...`, `STRIPE_PRO_PRICE_ID`, `STRIPE_TEAM_PRICE_ID`, `STRIPE_WEBHOOK_SECRET`).
5. Deploy (`npm run deploy:staging` -> test -> `npm run deploy`), then connect `https://<worker>/mcp` in **Claude** (`claude.ai` / Claude Desktop) and **ChatGPT Plugins**.

## 5. Known Limits & Fallbacks

- Workers AI rate-limits embeddings at very high write bursts; local/CI tests use deterministic normalized embeddings (`USE_TEST_EMBEDDER=true`).
- Clients without MCP Elicitation still complete `cancel_purchase_order`, `remove_member`, and large negative stock adjustments safely via the two-call confirmation phrase fallback, and upgrade via `upgrade_plan` link.
- Staging/Prod PO approvals resume `PurchaseOrderWorkflow` via `sendEvent` with database state reconciliation if a workflow callback expires.

## 6. Pricing & Cost Rationale

- **Infrastructure cost per company/mo (10k MCP calls, 2k vector searches):** ~$0.00–$0.55 on Cloudflare Workers Free/Paid + Neon Free/Launch (`$0.00` fixed in pilot tier, `~$1.20/mo` blended at scale across Hyperdrive, DOs, Workflows, Workers AI, and Neon Launch pooled DB).
- **Suggested Retail Plans:**
  - **Free Trial ($0/mo):** 50 tool calls/mo, manual POs & search preview — zero-friction onboarding.
  - **Pro ($49/mo):** 2,000 tool calls/mo, full pgvector supplier search, PO approval Workflows, 25 team members (~95% gross margin on infra).
  - **Team ($149/mo):** 10,000 tool calls/mo, priority support & multi-warehouse reporting (~98% gross margin; pays back in < 3 hours/month saved on manual spreadsheets).

## 7. Three-Minute Demo Script & Go-to-Market Service

- **3-Minute Demo Flow:**
  1. *(0:00–0:45)* Sign into Claude as Manager at **Halal Fresh Distributors** -> ask *"Show me our inventory health and low-stock items"* -> `get_inventory_dashboard` + `list_stock` render interactive KPI & Stock Table widgets.
  2. *(0:45–1:45)* Click Reorder or ask *"Check Acme Cold-Chain damage return terms and start a reorder draft for 40 units of Saffron Basmati 5kg"* -> `search_supplier_terms` cites exact doc+line, `add_to_po_draft` builds persistent DO draft -> `submit_po_draft` shows PO Card (`pending_approval`).
  3. *(1:45–2:35)* Switch/act as Manager -> click **Approve PO** -> `PurchaseOrderWorkflow` transitions to `awaiting_delivery` -> staff clicks **Confirm Delivery** -> stock increments atomically with immutable `stock_movements` audit trail.
  4. *(2:35–3:00)* Briefly open ChatGPT showing the exact same connector, cross-tenant guarantee (zero rows leaked from UrbanMart Retail), and `get_my_plan` upgrade status.

- **Required Reading Reflection ([Sell the work, not the software](https://agentfactory.panaversity.org/from-skills-to-income/sell-the-work-not-the-software/) + next 3 pages):**
  - I will first sell **after-hours and weekend AI calling agents** (backed by custom MCP booking and scheduling servers) to **dental clinics** for appointment setting and **roofers** for roof inspection booking—firms closed after 9–5 and on weekends that lose high-value clients whenever inbound calls go unanswered. I would charge a **monthly recurring management & continuous-improvement fee usage-priced at $0.50 per calling minute** (for example, 500 handled calls averaging 3–4 minutes each ≈ 2,000 minutes = **$1,000/month**, or roughly **$2 per handled call / $1.50–$2.00 per booked appointment result**).

## 8. Cross-Client Evaluation Summary

- **25-Prompt Evaluation Dataset (`evals/prompts.json`):** Validated `25` prompts (`14` staff, `11` manager) covering `23` tools and all `5` MCP App widgets (`npm run evals -- --validate-only` passed), plus `eval:retrieval` passed (`acme-cold-chain-terms.md`, `indus-grain-moq-terms.md`, abstention check, `HFD-CLD-301`, `HFD-GRN-101`).
- **Live Client Verification (`claude.png`–`claude-3.png`, `chatgpt.png`–`chatgpt-4.png`):** Verified end-to-end across **Claude** and **ChatGPT** on `https://learn-mcp-step-21.codeverseweddingwebsite.workers.dev/mcp` — including `get_inventory_dashboard`, `list_stock`, `search_supplier_terms`, `add_to_po_draft`, `view_po_draft`, `submit_po_draft`, `approve_purchase_order`, `confirm_po_delivery` (verified `STK-CLD-301` stock incrementing `6 -> 81` cases after delivery), and `get_my_plan`.

## 9. Reflection

- _(I learned how to make a production level mcp for any business and how to add rate limits how to charge them through stripe billing how to make pgvector and save documents in it to get a chunk of data and also how to enable security features using tokens log-in sign-up as manager and i learned how claude can manage everything that is happening in a business custom software through an mcp , i got stuck while testing the rate limit thing as we set it up to 20 per minute and when i tested in claude it did called my tool 25 times so i realized that claude took more than a minute to do it so decreased the limit to 10 and then i tested it and worked absolutely fine `step-21-done`.)_
