# Step 20 Notes — SaaS Billing, Metering, and Marketplace Distribution

## Deployed Endpoint & Resources

- **MCP Endpoint:** `https://learn-mcp-step-20.aligadit4.workers.dev/mcp`
- **Health Endpoint:** `https://learn-mcp-step-20.aligadit4.workers.dev/health` (`{"status":"ok","server":"learn-mcp-step-20","version":"0.4.0","environment":"production"}`, Version ID `f1d4bb70-13e7-4f6e-a83f-b7adeae22b9c`)
- **Distribution Routes:**
  - `GET https://learn-mcp-step-20.aligadit4.workers.dev/privacy` -> `200`
  - `GET https://learn-mcp-step-20.aligadit4.workers.dev/terms` -> `200`
  - `POST https://learn-mcp-step-20.aligadit4.workers.dev/webhooks/stripe` -> `400` without `Stripe-Signature`
- **Cloudflare Account:** Account #3 (`aligadit4@gmail.com`, Account ID `4205d14bd9235780c4c11938d4ce152b`; Steps 12–19 remain live & untouched)
- **Auth D1 Database:** `learn-mcp-step-20-auth` (`c42aba3f-3733-41d9-abcb-4cef32917d37`, `0001`–`0002` applied)
- **Settings KV:** `learn-mcp-step-20-settings` (`15d483ba91e54ac6802a186fb3e10a8b`)
- **Neon Project (`learn-mcp-part3` / `calm-cherry-75468319`):** branch `step-20` (`br-dry-hat-biyb18c5`), `001`–`015` applied on both `neondb` and `enterprise_prod` with `stockroom_app` configured as `NOBYPASSRLS`
- **Hyperdrive Configs (caching disabled):** `learn-mcp-step-20-shared` (`3776815c480b4e8cbd8d0e7860687de3`), `learn-mcp-step-20-enterprise` (`bd2c95c0891542bea9cf43c2a1851a8f`)
- **Durable Objects:** `USER_STATE` (`UserState`, v1), `BILLING_METER` (`BillingMeter`, v2, keyed strictly via `tenantObjectName(tenant, "company")` = `org:<orgId>`)
- **Queues:** `learn-mcp-step-20-order-imports` (+ `-dlq`), `learn-mcp-step-20-events` (+ `-dlq`)
- **Workflow:** `learn-mcp-step-20-sales-report` (`SALES_REPORT_WORKFLOW`, class `GenerateSalesReportWorkflow`)

## Plans, Metering, Checkout & Webhook Architecture

- **Postgres Billing Catalog & State (`db/migrations/015_billing_plans.sql`):**
  - `public.billing_plans`: `free` ($0/mo, `50` tool calls/mo, `25` import rows/batch, `2` reports/mo), `pro` ($29/mo, `1,000` calls/mo, `250` import rows/batch, `25` reports/mo), `team` ($99/mo, `10,000` calls/mo, `500` import rows/batch, `200` reports/mo).
  - `public.company_subscriptions`, `public.billing_checkout_sessions`, and `public.processed_stripe_events` protected by `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY`.
  - Narrow `SECURITY DEFINER` lookup functions (`public.resolve_billing_checkout_session` and `public.resolve_billing_subscription_org`) resolve the owning `org_id` for Stripe webhooks exclusively from server-recorded Checkout sessions and subscriptions, never from spoofable webhook payload metadata.
- **Single-Threaded Metering (`src/billing-do.ts`):** `BillingMeter` stores monthly `calls_used` and `reports_used` counters in Durable Object SQLite per company (`org:<orgId>`). Synchronous SQLite checks inside the DO guarantee atomic enforcement under concurrent requests, returning recoverable `isError: true` upgrade guidance once quota is exhausted (`get_my_plan` and `upgrade_plan` remain callable).
- **Stripe Test-Mode Compliance & Controls (`src/billing.ts`):**
  - `assertStripeTestModeKey` fails closed (`STRIPE_KEY_NOT_TEST_MODE`) unless `STRIPE_SECRET_KEY` starts with `sk_test_` or `rk_test_`, and webhooks reject `livemode === true`.
  - **Real Stripe Sandbox / Test Mode Configured (`acct_1Uj0cPQ0W1YEiAJv`, `livemode: false`):** Stockroom Pro (`prod_VlaDvN60cZidJf` / `price_1Uk339Q0W1YEiAJvt1LISJa5`, `$29/mo`), Stockroom Team (`prod_VlaDBrsP0fxLKP` / `price_1Uk33AQ0W1YEiAJvJntuc2Sm`, `$99/mo`), and Stripe Webhook Endpoint (`we_1Uk341Q0W1YEiAJv1HwYa3tn` → `https://learn-mcp-step-20.aligadit4.workers.dev/webhooks/stripe`) configured via Wrangler secrets (`STRIPE_SECRET_KEY`, `STRIPE_PRO_PRICE_ID`, `STRIPE_TEAM_PRICE_ID`, `STRIPE_WEBHOOK_SECRET`), enabling real hosted `checkout.stripe.com` Test Mode purchases (`4242 4242 4242 4242`) alongside the offline Vitest sandbox fallback. *(Composio's standard Stripe OAuth connection returned `livemode: true`, so those initial objects were deactivated and replaced with dedicated Sandbox Test Mode keys.)*
  - `upgrade_plan` restricts upgrades strictly to `owner`/`admin` roles and uses MCP URL-mode elicitation (`inputRequired.elicitUrl`) + external `app.openLink({ url })` inside [`widgets/src/PlanStatusApp.tsx`](./widgets/src/PlanStatusApp.tsx) (`ui://stockroom/plan-status.html`), with zero in-chat card fields.
  - `bulk_import_orders` (>25 rows on Pro/Team) and `generate_sales_report` (>12 months) state quota cost and require confirmation before running; `handleOrderImportQueueBatch` and `GenerateSalesReportWorkflow` check live subscription status and cancel queued/running work on cancellation.
- **Directory Compliance & Distribution ([`DISTRIBUTION.md`](./DISTRIBUTION.md)):**
  - `DIRECTORY_MODE="chatgpt"` (also testable via `x-stockroom-directory-mode: chatgpt` header) disables checkout links and plan promotion while keeping monthly plan metering active (OpenAI Guideline 5.1).

## Verification

- `npm run typecheck`: built all `7` widgets (adding `dist/widgets/plan-status.html`) + skill bundles, generated `worker-configuration.d.ts`, and compiled cleanly (`tsc` exit code `0`).
- `scripts/check-architecture.sh`: `Architecture check PASSED: all boundary rules respected across src/, widgets/, and test/`.
- `npm run evals -- --validate-only` & `npm run eval:dashboard -- --validate-only`: `30` core eval prompts and `20` dashboard intent prompts validated.
- `npm test` (`vitest run`): `2` test files passed (**`26/26`** tests — `22/22` in `test/server.spec.ts`, `4/4` in `test/tenancy/isolation.spec.ts`), proving:
  1. `sk_live_` rejection (`STRIPE_KEY_NOT_TEST_MODE`), non-admin `upgrade_plan` `403` refusal, `/privacy` + `/terms` HTML responses, and `ui://stockroom/plan-status.html` serving.
  2. Webhook security: rejected invalid/missing/expired signatures, metadata cross-company spoofing (`metadata.org_id === Company B` still upgraded only Company A), duplicate `event.id` idempotency, and out-of-order stale cancellation ignored.
  3. 20 concurrent calls against 5 remaining calls in `BillingMeter` DO passed strictly `5` and rejected `15` with zero overshoot.
  4. Cost confirmation (`IMPORT-BATCH`) for >25-row batches + queued import stopped (`status: 'refused'`, `0` done rows) after `customer.subscription.deleted`.
  5. `DIRECTORY_MODE=chatgpt` suppressing checkout links/upgrades while keeping limits active.
- Live Worker probes (`https://learn-mcp-step-20.aligadit4.workers.dev`): `/health`, `/privacy`, `/terms`, `/.well-known/*`, `/api/auth/jwks`, `/login`, `/consent`, `/accept-invite` -> `200`; unauthenticated `POST /mcp` -> `401`; unsigned `POST /webhooks/stripe` -> `400`.
- Live Client & Stripe Sandbox Test Mode Screenshots (`claude.png`–`claude-3.png`, `chatgpt.png`–`chatgpt-4.png`, `stripe-checkout.png`): captured and committed showing `Stockroom Free (0/50 -> 50/50)` quota exhaustion, `upgrade_plan` Stripe Test Mode Checkout session (`hackathon fde sandbox` with card `4242 4242 4242 4242`), `/billing/success` redirect, webhook confirmation, and `get_my_plan` showing **`Stockroom Pro (50/1,000 calls, 250 CSV rows)`** in both `claude.ai` and ChatGPT.

## Reflection

- **What I learned:** How Stripe Checkout + HMAC-verified idempotent/out-of-order-safe webhooks, Durable Object single-threaded metering, and directory compliance flags (`DIRECTORY_MODE`) turn a multi-tenant MCP server into a monetizable SaaS connector without exposing card fields or tenant-spoofing surfaces.
- **What was hard and how I got past it:** Checking Composio Stripe responses caught `livemode: true` immediately—so we deactivated those objects right away and enforced `sk_test_` / `livemode === false` fail-closed guards in the Worker. Also fixed a Neon Postgres 17 role ownership issue on `stockroom_app` so `005_connector_role_and_rls.sql` provisions `NOBYPASSRLS` cleanly under `neondb_owner`.
- **What I will learn next on my own:** Architect and build the capstone product **Stockroom Inventory** in Step 21 from the required core and justified extras on a dedicated Cloudflare account.
