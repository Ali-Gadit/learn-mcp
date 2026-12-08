import { AsyncLocalStorage } from "node:async_hooks";

export interface TraceContext {
  requestId: string;
  traceId: string;
  orgId?: string;
  userId?: string;
}

const traceStorage = new AsyncLocalStorage<TraceContext>();

/**
 * Strips bearer tokens, database connection strings, emails, and long hex secrets
 * before writing structured logs or spans to Workers Logs.
 */
export function sanitizeTelemetryText(input: string): string {
  return input
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]")
    .replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "postgresql://[REDACTED]")
    .replace(/\b(?:sk|rk|whsec)_(?:test|live)_[A-Za-z0-9]+\b/g, "[REDACTED_STRIPE_KEY]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[REDACTED_EMAIL]")
    .replace(/\b[0-9a-f]{32,}\b/gi, "[REDACTED_HEX]")
    .slice(0, 320);
}

/**
 * Extracts W3C `traceparent` trace ID if supplied by the caller or mints a fresh trace/request pair.
 */
export function createTraceContext(
  request: Request,
  identity?: { orgId?: string; userId?: string },
): TraceContext {
  const traceparent = request.headers.get("traceparent") ?? "";
  const match = traceparent.match(/^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/i);
  const traceId = match ? match[1]!.toLowerCase() : crypto.randomUUID().replace(/-/g, "");
  const requestId =
    request.headers.get("cf-ray") ??
    request.headers.get("x-request-id") ??
    `req-${crypto.randomUUID().slice(0, 12)}`;

  return {
    requestId,
    traceId,
    orgId: identity?.orgId,
    userId: identity?.userId,
  };
}

export function runWithTraceContext<T>(
  ctx: TraceContext,
  fn: () => Promise<T>,
): Promise<T> {
  return traceStorage.run(ctx, fn);
}

export function getCurrentTraceContext(): TraceContext | undefined {
  return traceStorage.getStore();
}

export interface SpanRecord {
  event: "mcp_span";
  spanName: string;
  traceId: string;
  requestId: string;
  orgId: string | null;
  userId: string | null;
  durationMs: number;
  status: "ok" | "error";
  errorType: string | null;
  attributes: Record<string, string | number | boolean>;
  recordedAt: string;
}

/**
 * Wraps database, queue, or workflow calls in a structured custom span log that correlates
 * to the active request traceId / requestId and can be queried in Cloudflare Workers Logs & Traces.
 */
export async function withObservedSpan<T>(
  spanName: string,
  attributes: Record<string, string | number | boolean>,
  fn: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  const active = getCurrentTraceContext();
  const traceId = active?.traceId ?? crypto.randomUUID().replace(/-/g, "");
  const requestId = active?.requestId ?? `bg-${crypto.randomUUID().slice(0, 12)}`;

  let status: "ok" | "error" = "ok";
  let errorType: string | null = null;
  try {
    return await fn();
  } catch (err) {
    status = "error";
    errorType = err instanceof Error ? err.name || "Error" : "UnknownError";
    throw err;
  } finally {
    const record: SpanRecord = {
      event: "mcp_span",
      spanName,
      traceId,
      requestId,
      orgId:
        typeof attributes.orgId === "string"
          ? attributes.orgId
          : (active?.orgId ?? null),
      userId:
        typeof attributes.userId === "string"
          ? attributes.userId
          : (active?.userId ?? null),
      durationMs: Math.max(0, Date.now() - startedAt),
      status,
      errorType,
      attributes,
      recordedAt: new Date().toISOString(),
    };
    console.info(JSON.stringify(record));
  }
}

export interface StructuredToolLogInput {
  toolName: string;
  rpcMethod: string;
  orgId: string;
  userId: string;
  tier?: string;
  httpStatus: number;
  durationMs: number;
  outcome: "allowed" | "denied" | "confirmation_required" | "error";
  errorType?: string | null;
  note?: string;
}

/**
 * Emits a structured JSON log record for every MCP tool or protocol extension call without leaking
 * secrets, bearer credentials, connection URLs, or full PII.
 */
export function logToolCallEvent(input: StructuredToolLogInput): void {
  const active = getCurrentTraceContext();
  console.info(
    JSON.stringify({
      event: "mcp_tool_call",
      traceId: active?.traceId ?? crypto.randomUUID().replace(/-/g, ""),
      requestId: active?.requestId ?? `req-${crypto.randomUUID().slice(0, 12)}`,
      toolName: input.toolName,
      rpcMethod: input.rpcMethod,
      orgId: input.orgId,
      userId: input.userId,
      tier: input.tier ?? "shared",
      httpStatus: input.httpStatus,
      durationMs: Math.max(0, Math.round(input.durationMs)),
      outcome: input.outcome,
      errorType: input.errorType ?? null,
      note: input.note ? sanitizeTelemetryText(input.note) : null,
      recordedAt: new Date().toISOString(),
    }),
  );
}
