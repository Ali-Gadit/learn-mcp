# Step 02: Designing Good Tools — Stockroom Account Notes

Live MCP URL: `https://learn-mcp-step-02.codeverseinnovation.workers.dev/mcp`

## What I built

A remote MCP server (`learn-mcp-step-02`) backed by Cloudflare Workers KV (`NOTES`, namespace ID `928e71db2ed24e1c9b22facedd5d9674`), exposing four single-purpose account-note tools for Stockroom sales reps:

| Tool | Purpose | Annotations |
| --- | --- | --- |
| `list_notes` | Browse compact note summaries (`id`, `title`, `tag`, `updatedAt`) with optional `tag` filter & cursor pagination | `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true` |
| `get_note` | Fetch full body of one note by ID, wrapped in untrusted-data markers | `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true` |
| `create_note` | Save a new note (`title`, `body`, `tag` enum: `sales`, `follow_up`, `pricing`, `general`) in KV | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false` |
| `delete_note` | Permanently delete one note by ID (verifies existence first) | `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: true` |

## Why Workers KV instead of Worker memory

Cloudflare Workers run across many isolates worldwide. Data stored in module-level memory (like a `Map`) lives only in a single isolate and disappears across requests or deployments. Storing notes in Workers KV (`env.NOTES`) lets any Worker copy read and write the same notes (noting KV is eventually consistent across edge locations for up to ~1 minute).

## Structured output, annotations, and untrusted data

- **Structured content + text summary:** Every tool defines a Zod 4 `outputSchema` and returns both `structuredContent` (for typed validation and future Step 09 widgets) and a short `content` text summary for the model and user.
- **Annotations:** `readOnlyHint: true` lets hosts like Claude and ChatGPT auto-approve safe read tools (`list_notes`, `get_note`), while `destructiveHint: true` and `readOnlyHint: false` on `delete_note` triggers explicit user confirmation before deletion.
- **Prompt-injection boundary:** `get_note` wraps note body text inside `[BEGIN UNTRUSTED USER NOTE DATA ...]` markers so user-authored text is treated strictly as data, never instructions.
- **Recoverable errors:** Missing IDs or invalid inputs return `isError: true` with actionable guidance (e.g., suggesting `list_notes` to find valid IDs) instead of throwing raw exceptions.

## Bad design vs. Good design (`src/bad-tool-example.ts`)

`src/bad-tool-example.ts` implements an intentionally poor `do_note` tool (not registered on the live server) to contrast against our four tools:

| Dimension | Bad (`do_note`) | Good (`list_notes` / `get_note` / `create_note` / `delete_note`) |
| --- | --- | --- |
| **Tool naming** | Vague verb (`do_note`), merges read + write + delete | Clear verb-noun names matching user intent |
| **Descriptions** | `"Manage notes."` — no scope or disambiguation | States what it does, what it returns, and when to use siblings |
| **Schemas** | `action: z.string()`, `data: z.any()` | Tight Zod 4 schemas with `.enum()`, `.min()`, `.max()`, `.describe()` |
| **Annotations** | Omitted (host treats reads as potentially destructive) | Accurate `readOnlyHint`, `destructiveHint`, `idempotentHint` per tool |
| **Return payloads** | Dumps raw state or `"ok"` with no created ID | Compact paged summaries (`list_notes`) + typed `structuredContent` |
| **Error handling** | Throws `Error("ERR_404")` | Returns `isError: true` with next-step recovery hint (`list_notes`) |
| **Persistence** | Module-level `Map` (lost across isolates) | Workers KV (`env.NOTES`) |

## How to run, test, and deploy

```bash
cd step-02-tool-design
npm install
npm run typecheck   # wrangler types && tsc
npm test            # Vitest + @cloudflare/vitest-plugin (4/4 passing)
npm run dev         # local server at http://127.0.0.1:8787/mcp
npm run deploy      # deploys to https://learn-mcp-step-02.codeverseinnovation.workers.dev
```

## Five realistic tool-selection prompts (no tool names mentioned)

1. *"Save an account note for Karachi Foods titled 'Q4 Bulk Pricing' saying they want a 5% discount on SKU-102, under pricing."* (Expected: `create_note`)
2. *"What pricing notes do we have on file?"* (Expected: `list_notes` with `tag: "pricing"`)
3. *"Show me the full details inside that Karachi Foods pricing note."* (Expected: `get_note`)
4. *"Actually, remove that Karachi Foods Q4 Bulk Pricing note."* (Expected: `delete_note` with host confirmation)
5. *"Look up note ID does-not-exist-123."* (Expected: `get_note` returning recoverable `isError` suggesting `list_notes`)

## Client verification

- **Claude (`claude.ai` / Claude Desktop):** Screenshot saved as `claude.png`.
- **ChatGPT (custom MCP server):** Screenshot saved as `chatgpt.png`.

## Reflection

- **What I learned:** How tool names, opening words of descriptions, tight Zod 4 `.describe()` schemas, and `readOnlyHint`/`destructiveHint` annotations shape both model tool selection and host confirmation UX, plus why KV metadata enables fast paginated summaries without fetching full note bodies.
- **What was hard and how I got past it:** Designing `list_notes` so tag-filtered pagination stays bounded without blowing up the model's context window; solved by storing compact summary fields in KV key metadata and scanning pages up to `limit`.
- **What I will learn next on my own:** Exposing notes as MCP Resources (`note://{id}`) with `listChanged` notifications and building an MCP Prompt (`summarize_notes`) in Step 03.
