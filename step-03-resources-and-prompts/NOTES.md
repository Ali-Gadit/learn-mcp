# Step 03: Resources and Prompts — Stockroom Account Notes

Live MCP URL: `https://learn-mcp-step-03.codeverseinnovation.workers.dev/mcp`

## What I built

Extended the Workers KV account-notes server (`learn-mcp-step-03`, KV namespace `learn-mcp-step-03-notes` ID `ffa518fd938249b68857477812d7ae7e`) to expose all three MCP primitives side by side:

1. **Tools (model-controlled):** `list_notes`, `get_note`, `create_note`, `delete_note` (kept from Step 02 so clients without resource/prompt UI can still reach every note).
2. **Resources (host/app or user-controlled):** `ResourceTemplate("note://{id}")` exposing each saved note for `resources/list`, `resources/templates/list`, and `resources/read` (wrapped in untrusted-data framing), plus `mcpHandler.notify.resourcesChanged()` fired on `create_note` and `delete_note`.
3. **Prompts (user-controlled):** `summarize_notes` with an optional `tag` argument (`sales`, `follow_up`, `pricing`, `general`), returning messages that guide the model to read attached `note://` resources and call `list_notes` / `get_note`.

## Why each feature is a Tool, Resource, or Prompt

| Feature | Primitive | Who controls it | Why it fits |
| --- | --- | --- | --- |
| `create_note`, `delete_note` | **Tool** | Model | Mutate KV state; need Zod validation, `destructiveHint` confirmations, and structured IDs |
| `list_notes`, `get_note` | **Tool** | Model | Portable read fallback for clients/turns where the model autonomously looks up context |
| `note://{id}` | **Resource** | Host app or user | Stable-URI reference data that reps can intentionally attach to a conversation |
| `summarize_notes` | **Prompt** | User | Repeatable manager workflow triggered deliberately by the user with an optional `tag` |

## Why MCP prompts are rarely used today vs. Skills over MCP (Step 10)

- **Prompts** are static message templates picked manually by the user (often from a `/` menu), and client support varies widely across chat hosts.
- **Skills over MCP (`skill://`, Step 10)** ship reusable multi-step instructions and domain playbooks that the **model** discovers and loads dynamically only when a task needs them—without forcing the user to remember slash commands, and while keeping server tools portable across clients.

## List-changed notifications (`subscriptions/listen`)

`create_note` and `delete_note` call `mcpHandler.notify.resourcesChanged()`. Because Cloudflare Workers are stateless and each isolate keeps its own `InMemoryServerEventBus` inside `mcpHandler`, `notifications/resources/list_changed` reaches clients holding an open `subscriptions/listen` SSE stream on that same Worker isolate instance (sufficient for single-isolate local dev and this step; durable multi-isolate push moves to Events/Queues in Step 15).

Verified locally against `npm run dev` (`http://127.0.0.1:8788/mcp`):

```powershell
# Terminal 1 — keep a 2026-07-28 subscriptions/listen SSE stream open:
'{"jsonrpc":"2.0","id":1,"method":"subscriptions/listen","params":{"notifications":{"resourcesListChanged":true},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}' |
  curl.exe -s -N -X POST http://127.0.0.1:8788/mcp `
    -H "Content-Type: application/json" `
    -H "Accept: application/json, text/event-stream" `
    -H "MCP-Protocol-Version: 2026-07-28" `
    -H "Mcp-Method: subscriptions/listen" `
    --data-binary "@-"

# Terminal 2 — create a note while Terminal 1 is listening:
'{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"create_note","arguments":{"title":"Test Stream Note","body":"Checking listChanged notification.","tag":"general"}}}' |
  curl.exe -s -X POST http://127.0.0.1:8788/mcp `
    -H "Content-Type: application/json" `
    -H "Accept: application/json, text/event-stream" `
    --data-binary "@-"
```

Terminal 1 received `notifications/subscriptions/acknowledged` followed immediately by `notifications/resources/list_changed`.

## How to run, test, and deploy

```bash
cd step-03-resources-and-prompts
npm install
npm run typecheck   # wrangler types && tsc
npm test            # Vitest + @cloudflare/vitest-plugin (3/3 passing)
npm run dev         # local server at http://127.0.0.1:8787/mcp
npm run deploy      # deploys to https://learn-mcp-step-03.codeverseinnovation.workers.dev
```

## Client verification & support notes

- **Claude (`claude.ai`):** Screenshots saved as `claude.png`, `claude-2.png`, and `claude-3.png`. Claude surfaced both `note://` resources (under **+ → Plugins → Files**) and the `summarize_notes` prompt (`Summarize Account Notes`), and executed both cleanly. *(Note: when leaving the optional `Tag` field blank in Claude's prompt modal, Claude sends `tag: ""`, so `SummarizeNotesArgs` accepts blank strings and treats them as unfiltered.)*
- **ChatGPT (custom MCP server):** Screenshots saved as `chatgpt.png` and `chatgpt-2.png`. ChatGPT's custom MCP connector currently exposes tools only and does not show MCP resources or prompts in its UI; the portable `list_notes` / `get_note` fallback tools handled the full summary cleanly.

## Reflection

- **What I learned:** How MCP separates control across three primitives (model = tools, app/user = resources, user = prompts), how `ResourceTemplate` powers both `resources/list` and `resources/read`, and how the 2026-07-28 `subscriptions/listen` + `Mcp-Method` + `_meta` envelope delivers `notifications/resources/list_changed`.
- **What was hard and how I got past it:** Getting the raw `curl.exe` `subscriptions/listen` test right in PowerShell required checking `@modelcontextprotocol/server`'s `listenRouter` source to see the exact `Mcp-Method: subscriptions/listen` header, `_meta` protocol envelope, and `notifications.resourcesListChanged` filter.
- **What I will learn next on my own:** Adding multi-company OAuth sign-in with Better Auth, Cloudflare D1, `organization` roles, and scoped KV keys in Step 04.
