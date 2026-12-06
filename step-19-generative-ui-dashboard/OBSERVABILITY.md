# Stockroom MCP Server — Observability & Runbook

This server emits structured JSON telemetry for every MCP request, custom spans around Postgres/Queue/Workflow dependencies, and Cloudflare Workers Logs & Traces (`wrangler.jsonc` -> `"observability": { "enabled": true, "head_sampling_rate": 1, "traces": { "enabled": true, "head_sampling_rate": 1 } }`).

## 1. Telemetry Event Schemas

| Event Type (`event`) | Emitted By | Key Fields | Privacy Guarantee |
| --- | --- | --- | --- |
| `mcp_tool_call` | `logToolCallEvent` (`src/observability.ts` via `src/index.ts`) | `traceId`, `requestId`, `toolName`, `rpcMethod`, `orgId`, `userId`, `tier`, `httpStatus`, `durationMs`, `outcome`, `errorType`, `note`, `recordedAt` | `sanitizeTelemetryText` strips Bearer tokens, `postgresql://` URIs, emails, and 32+ char hex secrets |
| `mcp_span` | `withObservedSpan` (`src/observability.ts`) | `spanName`, `traceId`, `requestId`, `orgId`, `userId`, `durationMs`, `status`, `errorType`, `attributes`, `recordedAt` | Only safe metadata (`tier`, `importId`, `runId`, counts) attached; zero credentials or raw PII |
| `mcp_audit` | `recordAuditLog` (`src/security.ts`) + `public.audit_logs` | `orgId`, `userId`, `toolName`, `outcome`, `durationMs`, `summary` | Append-only Postgres audit log under `FORCE ROW LEVEL SECURITY` (`list_audit_logs`, admin-only) |

## 2. Custom Spans Instrumented

- **`db.forResolvedTenant` (`src/db.ts`)**: Wraps Hyperdrive connection routing + `BEGIN` + `set_config('app.tenant_id', ...)` + SQL work + `COMMIT`. Response headers `x-request-id` and `x-trace-id` tie a client call straight to its database spans.
- **`queue.order_imports.sendBatch` (`src/importer.ts`)**: Measures queueing CSV batches to `ORDER_IMPORTS_QUEUE`.
- **`queue.events.send` (`src/events.ts`)**: Measures publishing committed domain event envelopes to `EVENTS_QUEUE`.
- **`workflow.sales_report.create` (`src/workflow.ts`)**: Measures launching durable `GenerateSalesReportWorkflow` instances.

## 3. Where to Look First When Something Breaks

| Symptom | Where to Look First | Diagnostic Query / Check |
| --- | --- | --- |
| **"Tool call failed or felt slow"** | Cloudflare Dashboard -> Workers -> `learn-mcp-step-17` -> **Logs / Traces** | Filter by `x-trace-id` or `requestId` returned on `/mcp`, compare `mcp_tool_call.durationMs` vs `db.forResolvedTenant.durationMs`. If `db.forResolvedTenant` dominates (>2s), check Neon compute wake-up (`suspend_timeout_seconds`) or Hyperdrive config (`--caching-disabled=true`). |
| **"Bulk CSV import stuck or rows missing"** | Workers Logs (`queue.order_imports.*`) + `get_import_status` tool | Search `importId` in Workers Logs for `completed_with_errors`, `dlq`, or permission refusal. Query `import_row_results` via `get_import_status`. |
| **"Report completed in UI but nothing published"** | `mcp_span` (`workflow.sales_report.create`) + `get_report_status` tool + `sales_reports` | Check `current_step`, `status`, and `error_message`: demoted admins (`approve_report` / `verify-authority-and-publish`), stale `input_required`, or `timed_out` are explicitly recorded. |
| **"Unexpected 401 or 403 error"** | `mcp_tool_call` (`outcome: "denied"`, `errorType`) + `list_audit_logs` | `HTTP_401` indicates invalid/expired/wrong-audience JWT; `insufficient_scope` shows the exact missing scope (`mcp:write` or `mcp:admin`) or removed D1 membership. |
| **"Webhook or event not delivered"** | Workers Logs + `list_recent_events` fallback tool | Check `event_outbox.status` / `last_error` for SSRF blocks, HTTP redirects (`3xx` rejected), or D1 membership revocation. |
