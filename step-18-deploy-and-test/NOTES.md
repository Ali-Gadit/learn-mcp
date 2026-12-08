# Step 18 Notes — Multi-Environment Staging, Production Deploy & Cross-Client Verification

## Deployed Production & Staging Endpoints

- **Production MCP Endpoint:** `https://learn-mcp-step-18.aligadit4.workers.dev/mcp`
- **Production Health:** `https://learn-mcp-step-18.aligadit4.workers.dev/health` (`environment: "production"`, Version ID `1b617180-e223-4045-991a-d419ccf0e756`)
- **Staging MCP Endpoint:** `https://learn-mcp-step-18-staging.aligadit4.workers.dev/mcp`
- **Staging Health:** `https://learn-mcp-step-18-staging.aligadit4.workers.dev/health` (`environment: "staging"`, rolled back to Version ID `cbaa843f-1ac5-459c-8b16-0187578371b0`)
- **Cloudflare Account:** Account #3 (`aligadit4@gmail.com`, Account ID `4205d14bd9235780c4c11938d4ce152b`)

### Isolated Resources Per Environment

| Resource | Staging (`--env staging`) | Production (`--env production`) |
| --- | --- | --- |
| **Worker** | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| **Auth D1** | `learn-mcp-step-18-staging-auth` (`8a407e28-d212-4fe1-ae16-5069ce3ce1d1`) | `learn-mcp-step-18-auth` (`478f58b5-b6b6-4ae3-897b-44ef7c8498ad`) |
| **Settings KV** | `learn-mcp-step-18-staging-settings` (`9f8b5e4a2b0740ea909a0da6a2e65c16`) | `learn-mcp-step-18-settings` (`aee8fd0911b34ad2a97cd87239aedd95`) |
| **Neon (`learn-mcp-part2`)** | `step-18-staging` (`br-wild-moon-bijwvabp`) | `step-18` (`br-red-queen-biuqv8iu`) |
| **Hyperdrive (Shared)** | `a644a7aec28649f98d1ffc9cb2046d4b` | `479780f7290c4b0aaf94b2f84503c825` |
| **Hyperdrive (Enterprise)** | `8775f775041d4743b001d99d2cbaa05d` | `07aee06b4f1d47c3b82f90a83e5baf04` |
| **Queues** | `learn-mcp-step-18-staging-order-imports*`, `learn-mcp-step-18-staging-events*` | `learn-mcp-step-18-order-imports*`, `learn-mcp-step-18-events*` |
| **Workflow** | `learn-mcp-step-18-staging-sales-report` | `learn-mcp-step-18-sales-report` |
| **Secrets** | Independent staging `BETTER_AUTH_SECRET` & `CONFIRMATION_HMAC_SECRET` | Independent production `BETTER_AUTH_SECRET` & `CONFIRMATION_HMAC_SECRET` |

## Verification, CI/CD & Practice Rollback

- **Typecheck & Evals Validation:** `npm run evals -- --validate-only` (30 prompts, 28 unique tools) and `npm run typecheck` (`0` errors, generated `StagingEnv` + `ProductionEnv` types).
- **Architecture Boundary Check:** `scripts/check-architecture.sh` exited `0`.
- **Workers Runtime & Cross-Tenant Tests (`npm test`):** `2` test files passed (**`22/22`** tests — `18/18` in `test/server.spec.ts`, `4/4` in `test/tenancy/isolation.spec.ts`), including environment `/health` verification and cross-environment token audience rejection (`staging` token rejected for `production` `/mcp`).
- **Live Probes (both `staging` and `production`):** `/health`, `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource`, `/api/auth/jwks` (separate signing keys per env), `/login`, `/consent`, and `/accept-invite` returned `200`; unauthenticated `POST /mcp` returned `401`.
- **Practice Rollback Drill (`staging`):** Deployed new version `afd4d248-cfe1-4b5b-bc1e-c55a974b85fb`, then ran `npx wrangler rollback --env staging --yes --message "Step 18 practice rollback drill"`, immediately restoring `cbaa843f-1ac5-459c-8b16-0187578371b0` at 100% traffic (`deployments list` confirmed).
- **CI/CD & Documentation:** Created [`.github/workflows/step-18-ci-cd.yml`](../.github/workflows/step-18-ci-cd.yml) (gate -> auto-staging + evals -> manual-approval production), [`RELEASE.md`](./RELEASE.md), and [`TESTING.md`](./TESTING.md).

## Cross-Client Manual Verification & Defence Video #5

- Cross-client screenshots committed: `claude.png`–`claude-4.png` (`claude.ai`), `claude-desktop.png`–`claude-desktop-2.png` (Claude Desktop), and `chatgpt.png`–`chatgpt-3.png` (ChatGPT).
- Project Defence Video #5 link: pending upload before adding tag `step-18-done`.

## Reflection

- **What I learned:** How isolated Cloudflare Wrangler environments (`staging` and `production`) keep D1 auth databases, Neon branches, Hyperdrive configs, Queues, Workflows, OAuth token audiences, and secrets strictly separated while CI/CD and one-command `wrangler rollback` make promotions reversible.
- **What was hard and how I got past it:** Remembering that Wrangler `env.<name>` overrides do not auto-merge top-level bindings once an environment defines its own bindings — writing out every KV/D1/Hyperdrive/DO/Queue/Workflow/AI block explicitly for both `staging` and `production` kept both Workers identical structurally and completely isolated at runtime.
- **What I will learn next on my own:** Build Step 19's intent-driven composable generative UI sales dashboard with React MCP App widgets and evaluate multi-widget tool composition.
