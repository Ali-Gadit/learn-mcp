# Step 17 Notes — Testing, Evals, Architecture Checks & Observability

## Deployed Endpoint & Resources

- **MCP Endpoint:** `https://learn-mcp-step-17.aligadit4.workers.dev/mcp`
- **Health Endpoint:** `https://learn-mcp-step-17.aligadit4.workers.dev/health`
- **Worker & Account:** `learn-mcp-step-17` on Cloudflare Account #3 (`aligadit4@gmail.com`, Account ID `4205d14bd9235780c4c11938d4ce152b`, Version ID `7a617ee6-a0ce-4e00-8f80-1a1137eadddb`)
- **Auth D1 Database:** `learn-mcp-step-17-auth` (`e5450ead-611d-4b47-b3ad-6768ae699f14`)
- **Settings KV:** `learn-mcp-step-17-settings` (`dd6a162716b64cc7b36da2bb0de9df23`)
- **Neon Project (`learn-mcp-part2`):** branch `step-17` (`br-empty-hill-bi2upquh`, dev tests on `step-17-dev` / `br-damp-dew-bi9sot54`)
- **Hyperdrive Configs (caching disabled):** `learn-mcp-step-17-shared` (`b121c8ab2537476c8ad826948d4e6ba8`), `learn-mcp-step-17-enterprise` (`a8bd892f91724723ba2a9ad130b732c4`)
- **Queues:** `learn-mcp-step-17-order-imports` (+ `-dlq`), `learn-mcp-step-17-events` (+ `-dlq`)
- **Workflow:** `learn-mcp-step-17-sales-report` (`SALES_REPORT_WORKFLOW`, class `GenerateSalesReportWorkflow`)
- **Why Account #3:** Cloudflare Account #2 reached the free-plan limit of 10 Hyperdrive configs across Steps 12–16 (`docs/costs-and-cleanup.md`). Moving Step 17–21 onto Account #3 keeps Steps 12–16 live untouched for grading.

## Testing, Evals & Observability Implemented

1. **Workers Runtime Integration + Cross-Tenant Suite (`test/server.spec.ts`, `test/tenancy/isolation.spec.ts`):**
   - Verified `npx tsc --noEmit` (0 errors) and `npm test` (`vitest run` under `@cloudflare/vitest-plugin`): **`2` test files, `22` passed (`18/18` in `test/server.spec.ts`, `4/4` in `test/tenancy/isolation.spec.ts`)**.
   - Added Step 17 test verifying `sanitizeTelemetryText` credential/PII stripping, `withObservedSpan` error propagation & timing, W3C `traceparent` + `x-request-id` / `x-trace-id` header propagation on `/mcp`, and `evals/prompts.json` integrity.
2. **30-Prompt Eval Suite (`evals/prompts.json`, `evals/run-evals.mjs`, `evals/results.md`):**
   - Covers `30` realistic manager/staff prompts (`16` read, `14` write) across `28` unique tools + expected widgets (`orders-table`, `sales-chart`, `order-form`, `task-status`).
   - `npm run evals -- --validate-only` validates all 30 prompts cleanly in CI. Live Claude API automated runs use `ANTHROPIC_API_KEY` + `EVAL_MCP_TOKEN`; without prepaid API credits (`$0` route per `docs/quratulain-zero-cost-ai-workflow.md`), `npm run evals` skips the paid API call and manual verification runs in Claude and ChatGPT against `evals/results.md`.
3. **Structured Observability & Custom Spans (`src/observability.ts`, `OBSERVABILITY.md`, `wrangler.jsonc`):**
   - Configured Workers Logs and Workers Traces (`observability.enabled: true`, `traces.enabled: true`, `head_sampling_rate: 1`).
   - Every `/mcp` call emits structured `mcp_tool_call` JSON with `traceId`, `requestId`, `toolName`, `orgId`, `userId`, `durationMs`, `outcome`, and redacted `note`.
   - `withObservedSpan` wraps `db.forResolvedTenant` (`src/db.ts`), `queue.order_imports.sendBatch` (`src/importer.ts`), `queue.events.send` (`src/events.ts`), and `workflow.sales_report.create` (`src/workflow.ts`).
4. **Architecture Boundaries & CI (`.github/workflows/step-17-ci.yml`, `ARCHITECTURE.md`, `scripts/check-architecture.sh`):**
   - Enforces exclusive DB transaction / `set_config` / `pg` runtime rules in `src/db.ts`, KV/DO key isolation in `src/tenant.ts` / `src/user-state.ts`, secret isolation, zero `orgId`/`userId` inputs in MCP schemas, and browser-only `widgets/` isolation.
   - **Intentional Violation Test Output:** Added `import { Client as _ForbiddenDriverImport } from "pg";` to `src/sales.ts` temporarily and ran `scripts/check-architecture.sh`, which failed immediately with:
     ```text
     FAIL [Rule 1 (Direct runtime pg import outside src/db.ts)] src/sales.ts:1 -> import { Client as _ForbiddenDriverImport } from "pg";
     Architecture check FAILED with 1 violation(s).
     ```
     After reverting the edit, `scripts/check-architecture.sh` exited `0` (`Architecture check PASSED: all boundary rules respected across src/, widgets/, and test/.`).

## Client & Screenshot Status

- Captured and committed screenshots (`claude.png`, `chatgpt.png`, `ci.png`, and `trace.png`) proving passing GitHub Actions CI (`#16`, run `47833179894`), `30`-prompt eval schema validation, live Claude & ChatGPT execution, and end-to-end Cloudflare Workers Observability trace waterfall (`d9484a18b95235eb6b04352c4123d655`).

## Reflection

- **What I learned:** How architectural boundaries (`ARCHITECTURE.md` + `scripts/check-architecture.sh`), eval sets (`evals/prompts.json`), W3C trace correlation, and Cloudflare Workers runtime tests work together so rapid coding-agent edits cannot silently weaken tenant isolation or break tool selection.
- **What was hard and how I got past it:** Hitting Cloudflare's 10-Hyperdrive free-tier cap on Account #2 and discovering that cross-account deployment creates a new account subdomain (`aligadit4.workers.dev`), which required updating `BETTER_AUTH_URL` and redeploying so OAuth issuer/audience discovery matches the live Worker host.
- **What I will learn next on my own:** Build Step 18's separate `staging` and `production` environments, clean smoke checks, and end-to-end multi-client deployment verification in `claude.ai`, Claude Desktop, and ChatGPT.
