# Stockroom MCP Server — Directory Submission & Distribution Guide

Target remote MCP endpoint: `https://learn-mcp-step-20.aligadit4.workers.dev/mcp`  
Privacy policy route: `https://learn-mcp-step-20.aligadit4.workers.dev/privacy`  
Terms of service route: `https://learn-mcp-step-20.aligadit4.workers.dev/terms`

## 1. Plans, Quotas, and Architecture Summary

| Plan | Monthly Price | Tool Calls / Month | Max Import Rows / Batch | Full Sales Reports / Month | Enforcement Boundary |
| --- | ---: | ---: | ---: | ---: | --- |
| `free` | $0 | 50 | 25 | 2 | Postgres (`public.billing_plans`) + single-threaded `BillingMeter` DO (`org:<orgId>`) |
| `pro` | $29 | 1,000 | 250 | 25 | Same + verified Stripe Test Mode webhook |
| `team` | $99 | 10,000 | 500 | 200 | Same + enterprise distributor scale |

- **Billing Authority:** Tool call metering is enforced per verified `orgId` (strictly derived from Better Auth OAuth tokens) inside the `BillingMeter` Durable Object. Every MCP tool call increments and checks the monthly quota atomically inside a single-threaded SQLite Durable Object transaction (`get_my_plan` and `upgrade_plan` remain callable when quota is exhausted so admins can inspect usage or upgrade).
- **Zero In-Chat Card Collection:** `upgrade_plan` uses MCP URL-mode elicitation (`inputRequired.url(...)`) or `app.openLink({ url })` from `PlanStatusApp` to open Stripe's hosted Checkout URL outside the AI host. No credit card, CVC, or billing address fields appear in any tool schema or MCP App widget.
- **Webhook Authenticity & Ordering:** `POST /webhooks/stripe` verifies the HMAC-SHA256 `Stripe-Signature` header within a 300-second replay window, resolves `org_id` exclusively from server-recorded `public.billing_checkout_sessions` or `public.company_subscriptions` (never from spoofable `event.data.object.metadata`), deduplicates `event.id` in `public.processed_stripe_events`, and rejects stale events whose `created` timestamp is older than or equal to `last_event_created_at`.

## 2. Claude Connectors Directory Checklist

| Requirement | Status | Implementation Evidence |
| --- | --- | --- |
| Remote Streamable HTTP transport at `/mcp` | Ready | `POST /mcp` and `GET /mcp` on `https://learn-mcp-step-20.aligadit4.workers.dev/mcp` |
| OAuth 2.1 with PKCE, `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, and consent screen | Ready | Better Auth (`better-auth` + `@better-auth/mcp` + `@better-auth/oauth-provider` + `@better-auth/cimd`) on Cloudflare D1 |
| Every tool declares `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) | Ready | All tools in `src/index.ts`, including `get_my_plan` and `upgrade_plan` |
| Every tool and prompt name <= 64 characters | Ready | Longest tool name is 25 chars (`list_catalog_and_customers`) |
| MCP Apps widgets sized <= 500px height with transparent background & light/dark host theming | Ready | `orders-table`, `sales-chart`, `order-form`, `task-status`, `kpi-overview`, `ops-board`, and `plan-status` (`WidgetShell`) |
| External links use `app.openLink` and allowlist CSP domains | Ready | `PlanStatusApp` uses `app.openLink({ url })`; `_meta.ui.csp` allowlists Stripe Checkout (`https://checkout.stripe.com`) |
| Privacy Policy & Terms URLs live over HTTPS | Ready | `GET /privacy` and `GET /terms` return live HTML pages |
| Reviewer test account & sample prompt set | Prepared | See Section 4 below |
| 3–5 high-resolution screenshots (>= 1000px wide) | Pending capture | Capture alongside Step 11–20 demo screenshots (list in Section 5) |

## 3. ChatGPT Plugins (Developer Mode & Store) Checklist + Guideline 5.1 Mode

| Requirement | Status | Implementation Evidence |
| --- | --- | --- |
| Standard MCP Apps `_meta["ui/resourceUri"]` & `_meta.ui.resourceUri` metadata | Ready | Dual keys emitted by `registerAppTool` & `registerAppResource` in `src/mcp-apps.ts` |
| Standard `@modelcontextprotocol/ext-apps` API only (zero `window.openai`) | Ready | Checked across `widgets/` |
| OpenAI Guideline 5.1 non-monetization toggle for directory listing | Ready | Set `DIRECTORY_MODE="chatgpt"` in Worker env/secrets |
| Privacy Policy & Terms links | Ready | `https://learn-mcp-step-20.aligadit4.workers.dev/privacy` & `/terms` |

### OpenAI Guideline 5.1 Compliance (`DIRECTORY_MODE="chatgpt"`)

When submitted to the public ChatGPT plugin directory (which restricts promoting paid upgrades or rendering checkout links inside chat):
1. Deploy with `DIRECTORY_MODE="chatgpt"` (or pass `x-stockroom-directory-mode: chatgpt` header in integration checks).
2. Plan limits and `BillingMeter` quota tracking **remain active** on the server.
3. `get_my_plan`, quota-exceeded errors, and `PlanStatusApp` **omit all checkout URLs, pricing amounts, and upgrade buttons**, instructing users only to manage their company plan in the external Stockroom web portal.
4. `upgrade_plan` returns a non-promotional message explaining that in-chat upgrades are disabled in directory mode.

## 4. Reviewer Test Account Plan

For directory reviewers (Claude Connectors Directory and ChatGPT Plugin review):
- Provision a dedicated seeded demo organization (`org-review-demo`) using `npm run db:seed -- org-review-demo --prod`.
- Create two reviewer accounts in Better Auth with pre-verified passwords (stored only in the submission portal form, never in Git):
  - `reviewer-owner@stockroom-demo.example` (`owner` role, able to test `get_my_plan`, `upgrade_plan` on `free` tier using Stripe Test Mode, and full sales operations).
  - `reviewer-member@stockroom-demo.example` (`member` role, able to verify least-privilege RBAC and `upgrade_plan` refusal).
- Stripe remains strictly in **Test Mode** (`sk_test_...`) so no real card charges can occur during review.

## 5. Required Submission Screenshots (>= 1000px PNGs)

1. Connected **Plan & Monthly Usage** widget (`ui://stockroom/plan-status.html`) showing `Stockroom Free` quota gauge in Claude.
2. Stripe Checkout external link handoff triggered via `upgrade_plan` (URL-mode elicitation / `openLink`) in Test Mode.
3. Post-webhook upgrade in Claude showing `Stockroom Pro` unlocked (`1,000` calls/mo).
4. **Sales KPI Overview** (`ui://stockroom/kpi-overview.html`) + **Operations Workspace** (`ui://stockroom/ops-board.html`) running with dark/light host theme matching.
5. Quota-exceeded recoverable refusal vs non-admin `upgrade_plan` refusal screenshot for governance verification.
