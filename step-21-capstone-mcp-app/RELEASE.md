# Release & Rollback Checklist — Stockroom Inventory MCP

## Pre-Release Gate
1. `bash scripts/check-architecture.sh` -> exits `0`
2. `npm run evals -- --validate-only` -> validates all 25 prompts (`evals/prompts.json`)
3. `npm run typecheck` -> builds all 5 React widgets + compiles strict TypeScript with `0` errors
4. `npm test` -> all Workers runtime & cross-tenant isolation tests pass

## Staging -> Production Promotion
1. Apply database migrations on staging (`npm run db:migrate:staging` + `npm run d1:migrate:remote:staging`).
2. Deploy staging (`npm run deploy:staging`) and probe `/health` (`environment: "staging"`), `/mcp` (`401`), and `/webhooks/stripe` (`400`).
3. Apply database migrations on production (`npm run db:migrate:prod` + `npm run d1:migrate:remote:prod`) — only additive SQL migrations.
4. Deploy production (`npm run deploy:prod`) and verify `/health` (`environment: "production"`), Better Auth OAuth discovery (`/.well-known/oauth-authorization-server`), and manual smoke tests in **Claude** (`claude.ai` / Claude Desktop) and **ChatGPT**.

## Instant Rollback
```bash
npx wrangler rollback --env staging --yes --message "Emergency staging rollback"
npx wrangler rollback --env production --yes --message "Emergency production rollback"
```
All migrations are additive so prior Worker code remains compatible immediately on rollback.
