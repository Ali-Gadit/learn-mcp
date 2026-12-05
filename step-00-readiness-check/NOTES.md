# Step 00: Readiness Check

## Tool versions

Checked on 2026-12-05 (UTC `2026-12-05`):

| Tool | Version | Requirement |
| --- | --- | --- |
| `node` | `v24.22.3` | Node 24 LTS (`24.22.1` or later) — upgraded from `v22.20.0` via `winget` (`OpenJS.NodeJS.24`) |
| `npm` | `10.9.0` | Installed with Node.js |
| `git` | `git version 2.49.0.windows.1` | Installed (`origin` = `https://github.com/Ali-Gadit/learn-mcp.git`, `upstream` = `https://github.com/panaversity/learn-mcp.git`) |
| `npx wrangler` | `4.171.0` | Verified via `npx --yes wrangler --version` |

## Readiness checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Passed | Forked `panaversity/learn-mcp` to `Ali-Gadit/learn-mcp`, cloned locally, configured `upstream` remote, and reviewed `AGENTS.md` / `SUBMITTING.md`. |
| 2. The terminal | Passed | Ran `node`, `npm`, `git`, and `npx wrangler` version checks; verified PowerShell `$env:STOCKROOM_ENV = "dev"` scope across sessions. |
| 3. Reading TypeScript | Passed | Reviewed `checkStock` Zod `safeParse` validation (`int().positive()` rejects `2.5`), `await fetch`, and `!res.ok` 404 handling. |
| 4. HTTP, JSON and APIs | Passed | Probed `https://api.github.com/repos/panaversity/learn-mcp`: `HTTP/1.1 200 OK`, `content-type: application/json; charset=utf-8`, `"default_branch": "main"`, and `404 Not Found` for missing repos. |
| 5. SQL basics | Passed | Verified `WHERE o.total > 100` filters before `GROUP BY`, returning `Karachi Foods | 500` with `orders.customer_id` as the foreign key to `customers.id`. |
| 6. Keeping secrets safe | Passed | Checked `.gitignore` (ignores `.dev.vars`, `.dev.vars.*`, `.env`, `.env.*`, `.wrangler/`, `node_modules/`, allows `.dev.vars.example`); local secrets go in `.dev.vars`, production secrets via `wrangler secret put`, and leaked keys must be rotated immediately. |
| 7. Working with AI agent & bundled skills | Passed | Configured workspace with `AGENTS.md` / `CLAUDE.md` rules (human-in-the-loop: agent never commits or pushes without review), and verified the three bundled skills in `.claude/skills/`: `build-mcp-server` (entry point for choosing deployment model and tool design), `build-mcp-app` (adds interactive MCP UI widgets), and `build-mcpb` (packages local stdio servers into `.mcpb` bundles). |

## Workflow & zero-cost notes

- Following the zero-cost workflow (`docs/quratulain-zero-cost-ai-workflow.md`): using our free coding agent setup with strict local checks (`typecheck`, `vitest`, MCP Inspector) and free-tier Cloudflare, Neon, GitHub, Claude, and ChatGPT accounts.
- Committing, tagging (`step-00-done`), and pushing remain human-reviewed in GitHub Desktop (or by explicit approval).

## Reflection

- **What I learned:** How the bootcamp separates remote Streamable HTTP MCP servers from local stdio/MCPB servers, why Node 24.22.1+ is required for the MCP Inspector, and how `.dev.vars` + `wrangler secret put` keep secrets out of public forks.
- **What was hard and how I got past it:** The machine started on Node `v22.20.0`; checking `winget` showed `OpenJS.NodeJS.LTS` had moved to v26 while `OpenJS.NodeJS.24` (`24.22.3`) matched the bootcamp's exact Node 24 LTS target, so we installed `OpenJS.NodeJS.24`.
- **What I will learn next on my own:** Studying the Step 01 Cloudflare Workers `createMcpHandler` and 2026-07-28 stateless Streamable HTTP MCP specification docs before deploying `learn-mcp-step-01`.
