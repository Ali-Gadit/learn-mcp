# Observability Runbook — Stockroom Inventory MCP

- **Workers Logs & Traces:** Enabled at 100% head sampling (`observability.enabled = true`, `traces.enabled = true`) across `staging` and `production` in `wrangler.jsonc`.
- **Trace Correlation:** `createTraceContext` parses incoming W3C `traceparent` headers (or mints a 32-hex `traceId`) alongside `cf-ray` / `x-request-id` and returns both headers (`x-trace-id`, `x-request-id`) on `/mcp` responses.
- **Structured Telemetry (`src/observability.ts`):**
  - `mcp_tool_call`: `{ event, traceId, requestId, toolName, rpcMethod, orgId, userId, tier, httpStatus, durationMs, outcome, errorType, note }`
  - `mcp_span`: `{ event, spanName, traceId, requestId, orgId, userId, durationMs, status, errorType, attributes }` emitted around `db.forResolvedTenant`, `workflow.po.verifyCreated`, and `billing.enforceMonthlyToolQuota`.
- **PII & Secret Hygiene:** All telemetry strings pass through `sanitizeTelemetryText` and `redactSensitiveText` before logging or persisting into Neon `public.audit_logs`.
