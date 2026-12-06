import { forResolvedTenant } from "./db";
import type { TenantContext } from "./tenant";
import {
  checkLiveMemberRole,
  GenerateSalesReportInputSchema,
  getSalesReportRow,
  LARGE_REPORT_CONFIRM_EVENT,
  type LargeReportConfirmPayload,
  mapDbStatusToMcpTaskStatus,
  type SalesReportRowRecord,
  startSalesReport,
} from "./workflow";

export const TASK_STATUS_WIDGET_URI = "ui://stockroom/task-status.html";
const DEFAULT_POLL_INTERVAL_MS = 2000;
const DEFAULT_TASK_TTL_MS = 86_400_000;

export const TASKS_CAPABILITY = {
  list: {},
  cancel: {},
  requests: {
    tools: {
      call: {},
    },
  },
} as const;

export interface JsonRpcRequestPayload {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function toIsoString(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : String(val);
}

function buildTaskObject(
  row: SalesReportRowRecord,
  workflowStatus?: string,
): Record<string, unknown> {
  const effectiveStatus =
    workflowStatus === "errored" && row.status === "running"
      ? "failed"
      : workflowStatus === "terminated" && row.status === "running"
        ? "cancelled"
        : row.status;

  const taskStatus = mapDbStatusToMcpTaskStatus(effectiveStatus);
  const statusMessage =
    row.error_message ??
    row.status_message ??
    `Step: ${row.current_step} (${row.progress_percent}%)`;

  const taskObj: Record<string, unknown> = {
    taskId: row.run_id,
    status: taskStatus,
    statusMessage,
    createdAt: toIsoString(row.created_at),
    lastUpdatedAt: toIsoString(row.updated_at),
    ttl: DEFAULT_TASK_TTL_MS,
    pollInterval: DEFAULT_POLL_INTERVAL_MS,
    progress: {
      progress: row.progress_percent,
      total: 100,
      message: statusMessage,
    },
  };

  if (taskStatus === "input_required" && row.input_required_payload) {
    taskObj.elicitation = row.input_required_payload;
  }

  return taskObj;
}

function jsonRpcResult(
  id: string | number | null | undefined,
  result: unknown,
): Response {
  return Response.json({
    jsonrpc: "2.0",
    id: id ?? null,
    result,
  });
}

function jsonRpcError(
  id: string | number | null | undefined,
  code: number,
  message: string,
  status: number = 200,
): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code, message },
    },
    { status },
  );
}

async function resolveOwnedTaskRow(
  env: Env,
  tenant: TenantContext,
  taskId: string,
): Promise<SalesReportRowRecord | null> {
  if (!taskId || taskId.length > 128) {
    return null;
  }
  return getSalesReportRow(env, tenant, taskId);
}

export async function handleTaskExtensionRequest(
  rpc: JsonRpcRequestPayload,
  env: Env,
  tenant: TenantContext,
): Promise<Response | null> {
  const method = rpc.method;
  const params = rpc.params ?? {};

  // Task-augmented `tools/call` for `generate_sales_report` returns a CreateTaskResult handle right away.
  if (
    method === "tools/call" &&
    params.name === "generate_sales_report" &&
    params.task &&
    typeof params.task === "object"
  ) {
    const parsedArgs = GenerateSalesReportInputSchema.safeParse(
      params.arguments ?? {},
    );
    if (!parsedArgs.success) {
      return jsonRpcError(
        rpc.id,
        -32602,
        parsedArgs.error.issues.map((i) => i.message).join("; "),
      );
    }

    const started = await startSalesReport(env, tenant, parsedArgs.data);
    if (!started.ok) {
      return jsonRpcError(rpc.id, -32602, started.error);
    }

    const now = new Date().toISOString();
    return jsonRpcResult(rpc.id, {
      task: {
        taskId: started.result.taskId,
        status: "working",
        statusMessage: started.result.statusMessage,
        createdAt: now,
        lastUpdatedAt: now,
        ttl: DEFAULT_TASK_TTL_MS,
        pollInterval: DEFAULT_POLL_INTERVAL_MS,
        progress: {
          progress: started.result.progressPercent,
          total: 100,
          message: started.result.statusMessage,
        },
      },
      _meta: {
        ui: { resourceUri: TASK_STATUS_WIDGET_URI },
      },
    });
  }

  if (method === "tasks/get") {
    const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
    const row = await resolveOwnedTaskRow(env, tenant, taskId);
    if (!row) {
      // Identical response for foreign-company or missing tasks so existence never leaks.
      return jsonRpcError(rpc.id, -32602, `Task '${taskId || "unknown"}' was not found.`);
    }

    let wfStatus: string | undefined;
    try {
      const instance = await env.SALES_REPORT_WORKFLOW.get(taskId);
      wfStatus = (await instance.status()).status;
    } catch {
      wfStatus = undefined;
    }

    return jsonRpcResult(rpc.id, buildTaskObject(row, wfStatus));
  }

  if (method === "tasks/list") {
    const cursor = typeof params.cursor === "string" ? params.cursor.trim() : "";
    const page = await forResolvedTenant(env, tenant, async (tx) => {
      const res = await tx.query<SalesReportRowRecord>(
        `SELECT run_id, started_by_user_id, fiscal_year, from_date::text AS from_date,
                to_date::text AS to_date, months_span, status, current_step, progress_percent,
                status_message, input_required_payload, summary_json, approved_by_user_id,
                approval_note, error_message, created_at, updated_at, published_at
         FROM public.sales_reports
         WHERE org_id = $1
           AND ($2::text = '' OR run_id < $2::text)
         ORDER BY created_at DESC, run_id DESC
         LIMIT 21`,
        [tenant.orgId, cursor],
      );
      return res.rows;
    });

    const hasMore = page.length > 20;
    const rows = hasMore ? page.slice(0, 20) : page;
    const nextCursor = hasMore ? rows[rows.length - 1]!.run_id : null;
    return jsonRpcResult(rpc.id, {
      tasks: rows.map((r) => buildTaskObject(r)),
      ...(nextCursor ? { nextCursor } : {}),
    });
  }

  if (method === "tasks/result") {
    const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
    const row = await resolveOwnedTaskRow(env, tenant, taskId);
    if (!row) {
      return jsonRpcError(rpc.id, -32602, `Task '${taskId || "unknown"}' was not found.`);
    }

    const mcpStatus = mapDbStatusToMcpTaskStatus(row.status);
    if (mcpStatus === "cancelled") {
      return jsonRpcError(
        rpc.id,
        -32000,
        row.error_message ?? `Task '${taskId}' was cancelled.`,
      );
    }
    if (mcpStatus === "failed") {
      return jsonRpcError(
        rpc.id,
        -32000,
        row.error_message ?? `Task '${taskId}' failed.`,
      );
    }
    if (mcpStatus !== "completed" || !row.summary_json) {
      return jsonRpcError(
        rpc.id,
        -32002,
        `Task '${taskId}' is currently '${mcpStatus}' (${row.progress_percent}%). Poll tasks/get until completed.`,
      );
    }

    const summary = row.summary_json;
    return jsonRpcResult(rpc.id, {
      content: [
        {
          type: "text",
          text: `Sales report ${row.run_id} (${summary.fromDate} to ${summary.toDate}): ${summary.totalOrders} orders, ${summary.totalUnitsSold} units, $${(summary.totalRevenueCents / 100).toFixed(2)} revenue across ${summary.byMonth.length} month(s).`,
        },
      ],
      structuredContent: {
        taskId: row.run_id,
        runId: row.run_id,
        fiscalYear: row.fiscal_year,
        fromDate: row.from_date,
        toDate: row.to_date,
        monthsSpan: row.months_span,
        status: row.status,
        taskStatus: "completed",
        currentStep: row.current_step,
        progressPercent: row.progress_percent,
        statusMessage: row.status_message,
        finished: true,
        summary,
      },
      _meta: {
        "io.modelcontextprotocol/related-task": { taskId: row.run_id },
        ui: { resourceUri: TASK_STATUS_WIDGET_URI },
      },
    });
  }

  if (method === "tasks/cancel") {
    const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
    const row = await resolveOwnedTaskRow(env, tenant, taskId);
    if (!row) {
      return jsonRpcError(rpc.id, -32602, `Task '${taskId || "unknown"}' was not found.`);
    }

    try {
      const instance = await env.SALES_REPORT_WORKFLOW.get(taskId);
      await instance.terminate();
    } catch {
      // Ignore if runtime instance already exited or hasn't started yet.
    }

    const updated = await forResolvedTenant(env, tenant, async (tx) => {
      const res = await tx.query<SalesReportRowRecord>(
        `UPDATE public.sales_reports
         SET status = 'cancelled',
             current_step = 'cancelled',
             status_message = 'Task cancelled by caller.',
             error_message = 'Task cancelled by caller.',
             published_at = NULL,
             updated_at = NOW()
         WHERE org_id = $1 AND run_id = $2
         RETURNING run_id, started_by_user_id, fiscal_year, from_date::text AS from_date,
                   to_date::text AS to_date, months_span, status, current_step, progress_percent,
                   status_message, input_required_payload, summary_json, approved_by_user_id,
                   approval_note, error_message, created_at, updated_at, published_at`,
        [tenant.orgId, taskId],
      );
      return res.rows[0] ?? row;
    });

    return jsonRpcResult(rpc.id, buildTaskObject(updated, "terminated"));
  }

  if (method === "tasks/update") {
    const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
    const row = await resolveOwnedTaskRow(env, tenant, taskId);
    if (!row) {
      return jsonRpcError(rpc.id, -32602, `Task '${taskId || "unknown"}' was not found.`);
    }

    if (row.started_by_user_id !== tenant.userId) {
      return jsonRpcError(
        rpc.id,
        -32001,
        "Forbidden: only the user who started this task can submit confirmation input.",
      );
    }

    const liveRole = await checkLiveMemberRole(env.AUTH_DB, tenant.orgId, tenant.userId);
    if (!liveRole) {
      try {
        const instance = await env.SALES_REPORT_WORKFLOW.get(taskId);
        await instance.terminate();
      } catch {
        // Ignore if already terminated.
      }
      await forResolvedTenant(env, tenant, async (tx) => {
        await tx.query(
          `UPDATE public.sales_reports
           SET status = 'cancelled',
               current_step = 'cancelled',
               status_message = 'Task cancelled: starter is no longer an active company member.',
               error_message = 'Task cancelled: starter is no longer an active company member.',
               updated_at = NOW()
           WHERE org_id = $1 AND run_id = $2`,
          [tenant.orgId, taskId],
        );
      });
      return jsonRpcError(
        rpc.id,
        -32001,
        "Task cancelled: caller is no longer an active member of this organization.",
      );
    }

    if (row.status !== "awaiting_input") {
      return jsonRpcError(
        rpc.id,
        -32602,
        `Task '${taskId}' is in state '${mapDbStatusToMcpTaskStatus(row.status)}' and is not awaiting confirmation input.`,
      );
    }

    const content =
      params.content && typeof params.content === "object"
        ? (params.content as Record<string, unknown>)
        : {};
    const confirm =
      typeof params.confirm === "boolean"
        ? params.confirm
        : typeof content.confirm === "boolean"
          ? content.confirm
          : params.action === "accept"
            ? true
            : params.action === "decline" || params.action === "cancel"
              ? false
              : undefined;

    if (typeof confirm !== "boolean") {
      return jsonRpcError(
        rpc.id,
        -32602,
        "tasks/update requires boolean confirm (or action: 'accept' | 'decline').",
      );
    }

    const note =
      typeof params.note === "string"
        ? params.note.trim()
        : typeof content.note === "string"
          ? content.note.trim()
          : undefined;

    const instance = await env.SALES_REPORT_WORKFLOW.get(taskId);
    await instance.sendEvent({
      type: LARGE_REPORT_CONFIRM_EVENT,
      payload: {
        confirm,
        responderUserId: tenant.userId,
        ...(note ? { note } : {}),
      } satisfies LargeReportConfirmPayload,
    });

    const refreshed = (await getSalesReportRow(env, tenant, taskId)) ?? row;
    return jsonRpcResult(rpc.id, buildTaskObject(refreshed));
  }

  return null;
}

/**
 * Augments MCP `initialize` responses (JSON or SSE) with `io.modelcontextprotocol/tasks`
 * capability metadata while preserving all existing server capabilities.
 */
export async function withTasksCapabilityOnInitialize(
  response: Response,
): Promise<Response> {
  const contentType = response.headers.get("content-type") ?? "";
  const bodyText = await response.text();
  const headers = new Headers(response.headers);

  const patchInitPayload = (obj: unknown): unknown => {
    if (!obj || typeof obj !== "object") return obj;
    const record = obj as Record<string, unknown>;
    const result = record.result as Record<string, unknown> | undefined;
    if (!result || typeof result !== "object") return obj;
    const caps = (result.capabilities ?? {}) as Record<string, unknown>;
    const extensions = (caps.extensions ?? {}) as Record<string, unknown>;
    return {
      ...record,
      result: {
        ...result,
        capabilities: {
          ...caps,
          extensions: {
            ...extensions,
            "io.modelcontextprotocol/tasks": TASKS_CAPABILITY,
          },
        },
      },
    };
  };

  if (contentType.includes("text/event-stream")) {
    const patchedLines = bodyText
      .split(/\r?\n/)
      .map((line) => {
        if (!line.startsWith("data: ")) return line;
        const jsonPart = line.slice("data: ".length).trim();
        if (!jsonPart) return line;
        try {
          return `data: ${JSON.stringify(patchInitPayload(JSON.parse(jsonPart)))}`;
        } catch {
          return line;
        }
      })
      .join("\n");
    return new Response(patchedLines, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  if (contentType.includes("application/json")) {
    try {
      const patched = patchInitPayload(JSON.parse(bodyText));
      return new Response(JSON.stringify(patched), {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    } catch {
      // Fallback to unmodified response if payload is non-JSON.
    }
  }

  return new Response(bodyText, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
