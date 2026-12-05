# Step 01: Hello World — Remote MCP Server on Cloudflare

Live MCP URL: `https://learn-mcp-step-01.codeverseinnovation.workers.dev/mcp`

## What I built

A minimal, stateless remote MCP server for Stockroom deployed on Cloudflare Workers (`learn-mcp-step-01`) over Streamable HTTP at `/mcp`, built with:

- **`agents/mcp/server` (`createMcpHandler`)** and **MCP SDK v2 (`@modelcontextprotocol/server@2.4.0`)**
- **Zod 4 (`zod`)** input and output schemas (`z.object(...)`)
- **TypeScript 7** (`noEmit`, `moduleResolution: "bundler"`, `isolatedModules: true`, `wrangler types && tsc`)
- **`compatibility_date: "2026-12-05"`** (UTC), with Node.js compatibility enabled by default

### Tools

1. `greet` (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`) — takes a required `name` (`1..100` chars) and returns a greeting message + `structuredContent`.
2. `get_time` (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: false`) — takes an optional IANA `timezone` (defaults to `UTC`), formats the current time via `Intl.DateTimeFormat`, and returns a recoverable `isError: true` message if the timezone is invalid.

## Why `createServer()` builds a fresh `McpServer` per request

`mcpHandler = createMcpHandler(createServer)` is created **once** at module scope, while `createServer()` constructs a new `McpServer` and registers tools **on every incoming request**. Because a single Worker isolate handles multiple concurrent requests, creating a single `McpServer` at module level would share transport and per-request context across users. Using a factory guarantees zero cross-request state leakage—verified by sending 20 concurrent `tools/call` (`greet`) requests in `test/server.spec.ts`.

## How to run, test, and deploy

```bash
cd step-01-hello-world
npm install
npm run typecheck   # wrangler types && tsc
npm test            # Vitest + @cloudflare/vitest-plugin in workerd (4/4 passing)
npm run dev         # local server at http://127.0.0.1:8787/mcp
npm run deploy      # deploys to https://learn-mcp-step-01.codeverseinnovation.workers.dev
```

Verify locally or live with MCP Inspector:

```bash
npx @modelcontextprotocol/inspector --cli https://learn-mcp-step-01.codeverseinnovation.workers.dev/mcp --transport http --method tools/list
npx @modelcontextprotocol/inspector --cli https://learn-mcp-step-01.codeverseinnovation.workers.dev/mcp --transport http --method tools/call --tool-name greet --tool-arg name=Stockroom
```

## Client verification

- **Claude (`claude.ai` / Claude Desktop):** Screenshot saved as `claude.png` (showing custom connector calling `greet`).
- **ChatGPT (custom MCP server):** Screenshot saved as `chatgpt.png` (showing custom MCP connector calling `greet`).

## Reflection

- **What I learned:** How `createMcpHandler` from `agents/mcp/server` bridges MCP SDK v2 (`@modelcontextprotocol/server`) onto stateless Cloudflare Workers without sessions or `McpAgent`, and how Zod 4 schemas generate Draft 2020-12 tool schemas plus runtime `structuredContent` validation.
- **What was hard and how I got past it:** An older global `npm 10.9.0` triggered a peer-dependency `edgesOut` error until switching to Node 24's bundled `npm 11.19.1`, and `exports.default.fetch` in `@cloudflare/vitest-plugin` returned `403` until passing an explicit `host: "localhost"` header to satisfy `createMcpHandler`'s DNS-rebinding Host validation.
- **What I will learn next on my own:** Designing multi-tool account-notes operations backed by Cloudflare Workers KV and writing crisp disambiguating tool descriptions in Step 02.
