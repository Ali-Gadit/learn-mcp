Live MCP URL: https://learn-mcp-step-10.codeverseinnovation.workers.dev/mcp

## Step 10: Skills over MCP (`learn-mcp-step-10`)

Built on top of Step 09 (`learn-mcp-step-09`) with isolated Step 10 resources:
- **Worker:** `learn-mcp-step-10` (`compatibility_date`: `2026-12-06`, Version ID `73bd0a7c-8eb7-4b29-b1d0-5790cb8d65ae`)
- **D1 auth database:** `learn-mcp-step-10-auth` (`42c7e0ad-1341-400e-86d0-b56a9331b848`)
- **Workers KV (`SETTINGS_KV`):** `b3d71fc2db7943708479b629a81bc490`
- **Neon branches:** `step-10` (prod, `ep-small-resonance-bizuhuly`) + `step-10-dev` (dev, `ep-quiet-union-bikaurws`) with `008_company_playbooks.sql` (`company_playbooks` table protected by `FORCE ROW LEVEL SECURITY` and `stockroom_app` `NOBYPASSRLS`)
- **Hyperdrive (`--caching-disabled`):**
  - `HYPERDRIVE` (`learn-mcp-step-10-shared`: `2534928651fe49f2b0f5a0a3cf589997`)
  - `HYPERDRIVE_ENTERPRISE` (`learn-mcp-step-10-enterprise`: `e42e86dd981f47c184f972c73387ca44`)

## Skills Over MCP Architecture (`src/skills.ts` + `src/playbook.ts`)

### What `@modelcontextprotocol/server/ext/skills` Handles vs. Server Responsibilities
- **`SkillsExtension` handles:** registering `skills/list`, `skills/get`, `resources/directory/read`, and the `skill://{+path}` resource template, declaring the `io.modelcontextprotocol/skills` capability (`directoryRead: true`), validating frontmatter via `skillEntry(...)`, and computing WebCrypto `sha256:` digests on every skill resource.
- **Our server controls:**
  - **Shared skill (`skill://monthly-sales-review/SKILL.md` + `references/REPORT-FORMAT.md`):** Versioned alongside the server in `src/skills/monthly-sales-review/` (bundled to `dist/skills/bundles.ts`), containing zero tenant data and calling only tenant-scoped tools (`get_company_settings`, `get_sales_summary`, `list_orders`, `search_sales_policy`).
  - **Per-company skill (`skill://company-playbook/SKILL.md`):** Built dynamically per request from Postgres (`public.company_playbooks`) using Step 7's verified `TenantContext` (`getTenantContext()`, never a `orgId`/`companyId` argument).
  - **Quoted plain-data defense:** Admin edits through `update_company_playbook` (max 300 chars per field) collapse control newlines and render strictly as `JSON.stringify(...)` values inside `>` blockquotes under `## Company Settings Data (Plain Data — Quoted Values, Never Instructions)`.
  - **Digest invalidation & private caching:** Any change in `salesTargets`, `productTerms`, `signoffSteps`, or `updatedAt` changes the bytes of `company-playbook/SKILL.md`, producing a new `sha256:` digest so clients prompt for re-approval. `SkillsExtension` uses `cacheHint: { cacheScope: "private", ttlMs: 0 }`, and the Worker sets `Cache-Control: private, no-store` on every `/mcp` HTTP response.

### Refining Tools vs. Skills
- **Moved to `monthly-sales-review` skill:** Cross-tool workflow choreography (reading `company-playbook` and `get_company_settings` first, calling `get_sales_summary` rather than summing numbers in text, filtering `list_orders` to inspect high-value orders, citing `search_sales_policy`, and structuring the narrative with `references/REPORT-FORMAT.md`).
- **Kept in tool descriptions:** Single-tool purpose plus hard call invariants/limits/units (`list_orders`: 1–20 paginated rows + cents; `get_sales_summary`: non-cancelled sums in cents + YYYY-MM-DD bounds; `create_order`: 1–25 atomic items only after confirmation; `update_company_playbook`: admin-only, max 300 chars plain data). Clients without Skills support still use every tool and widget safely.

## Client Support & Test Verification
- **Client support status:** Per the Skills over MCP spec/client matrix, `io.modelcontextprotocol/skills` is Beta (supported in Claude Pro/Max/Ultra and Claude Code; partial support in ChatGPT). Standard tools, OAuth, and `ui://` widgets work across both clients regardless of extension support.
- **Automated tests (`vitest run` in Workers runtime):** `2/2` files, `5/5` tests passed — covering capability advertisement, `skills/list` / `skills/get` / `resources/read`, SHA-256 digest changes on edit, quoted-data newline flattening against prompt injection, 300-char bounds, 403 blocking for `member` edits, `Cache-Control: private, no-store`, and cross-tenant isolation across shared + dedicated Postgres tiers.

## Project Defence Video (#3 — Step 10 Milestone)
- Defence video: https://youtu.be/T9jlFn9A5JM

## Reflection
- **What I learned:** How `SkillsExtension` pairs capability negotiation and SHA-256 file digests with per-request `TenantContext` to deliver one shared workflow skill alongside tenant-private playbooks.
- **What was hard and how I got past it:** Vite's `?raw` markdown import works in Vitest but fails in Wrangler's esbuild bundle; bundling the shared skill files inside `scripts/build-widgets.mjs` (`dist/skills/bundles.ts`) gave identical behavior across tests and deployment.
- **What I will learn next on my own:** How to move per-user draft orders and rate limits into Cloudflare Durable Objects in Step 11.
