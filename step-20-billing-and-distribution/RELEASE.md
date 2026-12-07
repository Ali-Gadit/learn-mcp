# Stockroom MCP Server — Release Runbook, Rollout & Rollback

## 1. Environments & Resource Isolation

Each environment owns isolated Cloudflare bindings, Wrangler secrets, OAuth issuer/audience URLs, D1 auth databases, and Neon branches (`learn-mcp-part2`):

| Environment | Worker Name | Public MCP URL | D1 Auth DB | Neon Branch | Wrangler Env Flag |
| --- | --- | --- | --- | --- | --- |
| **Local Dev** | `learn-mcp-step-18` (Miniflare) | `http://localhost:8787/mcp` | Local `.wrangler` D1 | `step-18-staging` | `npm run dev` |
| **Staging** | `learn-mcp-step-18-staging` | `https://learn-mcp-step-18-staging.aligadit4.workers.dev/mcp` | `learn-mcp-step-18-staging-auth` | `step-18-staging` | `npm run deploy:staging` (`--env staging`) |
| **Production** | `learn-mcp-step-18` | `https://learn-mcp-step-18.aligadit4.workers.dev/mcp` | `learn-mcp-step-18-auth` | `step-18` | `npm run deploy:production` (`--env production` / default) |

> **Audience isolation:** Tokens minted against `staging` (`aud: .../step-18-staging.../mcp`) are cryptographically rejected (`401`) by `production` (`aud: .../step-18.../mcp`), and vice versa. Secrets (`BETTER_AUTH_SECRET`, `CONFIRMATION_HMAC_SECRET`) are stored separately via `npx wrangler secret put ... --env staging` vs `--env production`. Never share secrets or commit `.dev.vars`.

## 2. Changelog & Versioning

- Bump `version` in `package.json` and `McpServer` constructor (`src/index.ts`) before each production promotion.
- Breaking tool contract rule: keep deprecated output fields alongside new fields for at least one release window and announce changes in release notes so saved prompts keep working.

## 3. Pre-Release & Promotion Flow

1. Every push/PR runs `.github/workflows/step-18-ci-cd.yml`:
   - `bash scripts/check-architecture.sh`
   - `npm run evals -- --validate-only`
   - `npm run typecheck`
   - Full Workers runtime + cross-tenant suite (`npm test`)
2. Merges to `main` deploy automatically to `staging`, verify `/health` + `/.well-known/*` + unauth `POST /mcp` (`401`), and run `npm run evals` against `staging` (gating release if tool selection pass rate drops below threshold).
3. Production deploys require manual GitHub Environment (`production`) approval.

## 4. Gradual Rollout & Post-Release Monitoring

After running `npm run deploy:production`:
- Optionally split traffic with `npx wrangler versions upload` + `npx wrangler versions deploy` (e.g. `10%` canary -> `100%` once metrics stay healthy).
- Watch Cloudflare Dashboard -> Workers -> `learn-mcp-step-18` -> **Logs / Traces / Metrics** for 15–60 minutes:
  - Error rate (`HTTP_5xx`, unhandled exceptions)
  - `mcp_tool_call` p95 `durationMs` and `db.forResolvedTenant` span latency
  - Queue consumer backlogs or new messages entering `*-dlq`

## 5. One-Command Practice Rollback

If error rates spike or a client regression appears, immediately roll back **first** before debugging a hotfix:

```bash
# 1. Inspect recent deployed versions on production
npx wrangler deployments list --env production

# 2. Roll back traffic immediately to the previous healthy version
npx wrangler rollback --env production --message "Emergency rollback after post-release anomaly"

# 3. Verify health endpoint and OAuth discovery immediately after rollback
curl -s https://learn-mcp-step-18.aligadit4.workers.dev/health
```
