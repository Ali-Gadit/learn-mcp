import type { Client } from "pg";
import { z } from "zod";
import { getCompanyBillingRecord } from "./billing";
import { forResolvedTenant } from "./db";
import { withObservedSpan } from "./observability";
import { createOrder } from "./sales";
import {
  createTenantEnvelope,
  resolveTenantContextFromEnvelope,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant";

export const MAX_CSV_CHARS = 100_000;
export const MAX_CSV_ROWS = 500;
export const IMPORT_BATCH_SIZE = 50;
export const MAX_STATUS_FAILURES = 20;
export const ALLOWED_IMPORT_ROLES = new Set(["owner", "admin", "member"]);

export function canImportOrders(role: string): boolean {
  return ALLOWED_IMPORT_ROLES.has(role);
}

export interface ImportQueueRow {
  rowNumber: number;
  customerId: string;
  productId: string;
  quantityRaw: string;
  orderDateRaw: string;
  statusRaw: string;
}

export interface ImportQueueMessage {
  envelope: TenantEnvelope;
  importId: string;
  rows: ImportQueueRow[];
}

export const BulkImportOrdersInputSchema = z.object({
  csv: z
    .string()
    .min(1, "CSV text is required.")
    .max(
      MAX_CSV_CHARS,
      `CSV text exceeds inline limit of ${MAX_CSV_CHARS} characters. Split the file or wait for client file uploads.`,
    )
    .describe(
      "CSV text with header: customer_id,product_id,quantity,order_date,status (max 500 rows, max 100,000 chars).",
    ),
  confirmationToken: z
    .string()
    .optional()
    .describe("Sealed confirmation token required before queuing paid batches above 25 rows."),
  confirmText: z
    .string()
    .optional()
    .describe("Exact confirmation phrase ('IMPORT-BATCH') for batches above 25 rows."),
});

export const BulkImportOrdersOutputSchema = z.object({
  importId: z.string().optional(),
  status: z.enum(["queued", "confirmation_required"]),
  totalRows: z.number().int(),
  batchCount: z.number().int(),
  confirmationRequired: z.boolean().optional(),
  confirmationToken: z.string().optional(),
  expectedPhrase: z.string().optional(),
  elicitation: z.record(z.string(), z.unknown()).optional(),
  message: z.string(),
});

export const GetImportStatusInputSchema = z.object({
  importId: z
    .string()
    .trim()
    .min(1, "importId is required.")
    .max(100)
    .describe("The import ID returned by bulk_import_orders."),
});

export const GetImportStatusOutputSchema = z.object({
  importId: z.string(),
  status: z.enum([
    "queued",
    "processing",
    "completed",
    "completed_with_errors",
    "refused",
  ]),
  finished: z.boolean(),
  totalRows: z.number().int(),
  doneRows: z.number().int(),
  failedRows: z.number().int(),
  refusalReason: z.string().nullable(),
  failures: z.array(
    z.object({
      rowNumber: z.number().int(),
      reason: z.string(),
    }),
  ),
  omittedFailureCount: z.number().int(),
});

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === "," && !inQuotes) {
      fields.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  fields.push(current.trim());
  return fields;
}

export function parseAndValidateOrderCsv(csvText: string):
  | { ok: true; rows: ImportQueueRow[] }
  | { ok: false; error: string } {
  const trimmed = csvText.trim();
  if (!trimmed) {
    return { ok: false, error: "CSV input is empty." };
  }
  if (csvText.length > MAX_CSV_CHARS) {
    return {
      ok: false,
      error: `CSV exceeds ${MAX_CSV_CHARS} characters; split the file before importing.`,
    };
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length < 2) {
    return {
      ok: false,
      error:
        "CSV must include a header row and at least 1 data row (header: customer_id,product_id,quantity,order_date,status).",
    };
  }

  const header = parseCsvLine(lines[0]!).map((h) => h.toLowerCase());
  const expected = [
    "customer_id",
    "product_id",
    "quantity",
    "order_date",
    "status",
  ];
  if (
    header.length !== expected.length ||
    expected.some((col, idx) => header[idx] !== col)
  ) {
    return {
      ok: false,
      error: `Invalid CSV header '${lines[0]}'. Expected: customer_id,product_id,quantity,order_date,status`,
    };
  }

  const dataLines = lines.slice(1);
  if (dataLines.length > MAX_CSV_ROWS) {
    return {
      ok: false,
      error: `CSV has ${dataLines.length} rows (maximum ${MAX_CSV_ROWS} per import). Split into smaller files.`,
    };
  }

  const rows: ImportQueueRow[] = dataLines.map((line, idx) => {
    const cols = parseCsvLine(line);
    return {
      rowNumber: idx + 1,
      customerId: cols[0] ?? "",
      productId: cols[1] ?? "",
      quantityRaw: cols[2] ?? "",
      orderDateRaw: cols[3] ?? "",
      statusRaw: cols[4] ?? "",
    };
  });

  return { ok: true, rows };
}

function isValidIsoCalendarDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m! - 1 &&
    dt.getUTCDate() === d
  );
}

function validateQueueRow(row: ImportQueueRow):
  | {
      ok: true;
      customerId: string;
      productId: string;
      quantity: number;
      orderDate: string;
      status: "completed" | "pending";
    }
  | { ok: false; reason: string } {
  if (!row.customerId) {
    return { ok: false, reason: "Missing customer_id." };
  }
  if (!row.productId) {
    return { ok: false, reason: "Missing product_id." };
  }
  if (!/^\d+$/.test(row.quantityRaw)) {
    return { ok: false, reason: `Invalid integer quantity '${row.quantityRaw}'.` };
  }
  const quantity = Number(row.quantityRaw);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10_000) {
    return {
      ok: false,
      reason: `Quantity '${row.quantityRaw}' must be between 1 and 10000.`,
    };
  }
  if (!isValidIsoCalendarDate(row.orderDateRaw)) {
    return {
      ok: false,
      reason: `Invalid order_date '${row.orderDateRaw}' (expected valid YYYY-MM-DD).`,
    };
  }
  const normalizedStatus = (row.statusRaw || "completed").toLowerCase();
  if (normalizedStatus !== "completed" && normalizedStatus !== "pending") {
    return {
      ok: false,
      reason: `Invalid status '${row.statusRaw}' (expected completed or pending).`,
    };
  }

  return {
    ok: true,
    customerId: row.customerId,
    productId: row.productId,
    quantity,
    orderDate: row.orderDateRaw,
    status: normalizedStatus,
  };
}

/**
 * Records a new `queued` import job in Neon under Forced RLS and sends 50-row batches
 * tagged with the caller's verified TenantEnvelope to Cloudflare Queues.
 */
export async function enqueueBulkOrderImport(
  runtimeEnv: Env,
  tenant: TenantContext,
  csvText: string,
): Promise<
  | {
      ok: true;
      importId: string;
      totalRows: number;
      batchCount: number;
      status: "queued";
      message: string;
    }
  | { ok: false; error: string }
> {
  const parsed = parseAndValidateOrderCsv(csvText);
  if (!parsed.ok) {
    return parsed;
  }

  const billing = await forResolvedTenant(runtimeEnv, tenant, async (tx) =>
    getCompanyBillingRecord(tx, tenant.orgId),
  );
  if (billing.status === "cancelled") {
    return {
      ok: false,
      error: `Import refused: ${billing.displayName} subscription is currently 'cancelled'. Reactivate billing before queuing imports.`,
    };
  }
  if (parsed.rows.length > billing.maxImportRows) {
    return {
      ok: false,
      error: `Import exceeds plan cap: ${parsed.rows.length} rows requested, but ${billing.displayName} allows up to ${billing.maxImportRows} rows per batch. Upgrade to Pro (250 rows) or Team (500 rows) via upgrade_plan.`,
    };
  }

  const importId = `imp-${crypto.randomUUID().slice(0, 12)}`;
  const envelope = createTenantEnvelope(tenant, importId);

  await forResolvedTenant(runtimeEnv, tenant, async (tx) => {
    await tx.query(
      `INSERT INTO public.imports (org_id, import_id, started_by_user_id, status, total_rows)
       VALUES ($1, $2, $3, 'queued', $4)`,
      [tenant.orgId, importId, tenant.userId, parsed.rows.length],
    );
  });

  const chunks: ImportQueueRow[][] = [];
  for (let i = 0; i < parsed.rows.length; i += IMPORT_BATCH_SIZE) {
    chunks.push(parsed.rows.slice(i, i + IMPORT_BATCH_SIZE));
  }

  const queueMessages: MessageSendRequest<ImportQueueMessage>[] = chunks.map(
    (rows) => ({
      body: {
        envelope,
        importId,
        rows,
      },
    }),
  );

  await withObservedSpan(
    "queue.order_imports.sendBatch",
    {
      orgId: tenant.orgId,
      userId: tenant.userId,
      importId,
      batchCount: chunks.length,
      totalRows: parsed.rows.length,
    },
    async () => {
      for (let i = 0; i < queueMessages.length; i += 100) {
        await runtimeEnv.ORDER_IMPORTS_QUEUE.sendBatch(
          queueMessages.slice(i, i + 100),
        );
      }
    },
  );

  return {
    ok: true,
    importId,
    totalRows: parsed.rows.length,
    batchCount: chunks.length,
    status: "queued",
    message: `Queued import ${importId} (${parsed.rows.length} row(s) across ${chunks.length} batch message(s)). Call get_import_status with importId='${importId}' to track completion and any failed rows.`,
  };
}

async function refreshImportProgress(
  tx: Client,
  orgId: string,
  importId: string,
): Promise<void> {
  // Serialize concurrent consumer batches for the same importId before counting.
  await tx.query(
    `SELECT status FROM public.imports WHERE org_id = $1 AND import_id = $2 FOR UPDATE`,
    [orgId, importId],
  );
  const counts = await tx.query<{ done_cnt: number; fail_cnt: number }>(
    `SELECT
       COUNT(*) FILTER (WHERE outcome = 'done')::int AS done_cnt,
       COUNT(*) FILTER (WHERE outcome = 'failed')::int AS fail_cnt
     FROM public.import_row_results
     WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId],
  );
  const doneCnt = counts.rows[0]?.done_cnt ?? 0;
  const failCnt = counts.rows[0]?.fail_cnt ?? 0;

  await tx.query(
    `UPDATE public.imports
     SET done_rows = $3::int,
         failed_rows = $4::int,
         status = CASE
           WHEN status = 'refused' THEN 'refused'
           WHEN ($3::int + $4::int) >= total_rows THEN (
             CASE WHEN $4::int > 0 THEN 'completed_with_errors' ELSE 'completed' END
           )
           ELSE 'processing'
         END,
         completed_at = CASE
           WHEN status = 'refused' THEN completed_at
           WHEN ($3::int + $4::int) >= total_rows THEN COALESCE(completed_at, NOW())
           ELSE NULL
         END
     WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId, doneCnt, failCnt],
  );
}

/**
 * Processes an import batch message:
 * 1) Re-checks live D1 membership + import role before writing anything.
 * 2) Applies valid rows idempotently by `(importId, rowNumber)`.
 * 3) Permanent validation/auth failures ack cleanly; transient DB failures call retry().
 */
async function handlePrimaryMessage(
  msg: Message<ImportQueueMessage>,
  runtimeEnv: Env,
): Promise<void> {
  const { envelope, importId, rows } = msg.body;
  if (!envelope?.orgId || !envelope?.userId || !importId || !Array.isArray(rows)) {
    msg.ack();
    return;
  }

  const resolved = await resolveTenantContextFromEnvelope(
    runtimeEnv.AUTH_DB,
    envelope,
  );

  // Stop & refuse if caller was removed or lacks an import-permitted role.
  if (!resolved.tenant || !canImportOrders(resolved.tenant.role)) {
    const fallbackTenant = {
      orgId: envelope.orgId,
      tier: resolved.routing.tier,
      dbBinding: resolved.routing.dbBinding,
    };
    const reason = !resolved.tenant
      ? "Import refused: caller is no longer an active member of this organization."
      : `Import refused: role '${resolved.tenant.role}' is not permitted to import orders.`;

    await forResolvedTenant(runtimeEnv, fallbackTenant, async (tx) => {
      await tx.query(
        `UPDATE public.imports
         SET status = 'refused',
             refusal_reason = $3,
             completed_at = COALESCE(completed_at, NOW())
         WHERE org_id = $1 AND import_id = $2`,
        [envelope.orgId, importId, reason],
      );
    });
    msg.ack();
    return;
  }

  const tenant = resolved.tenant;

  await forResolvedTenant(runtimeEnv, tenant, async (tx) => {
    const impCheck = await tx.query<{ status: string }>(
      `SELECT status FROM public.imports WHERE org_id = $1 AND import_id = $2 LIMIT 1`,
      [tenant.orgId, importId],
    );
    if (impCheck.rows.length === 0 || impCheck.rows[0]!.status === "refused") {
      return;
    }

    const billing = await getCompanyBillingRecord(tx, tenant.orgId);
    if (billing.status === "cancelled" || rows.length > billing.maxImportRows) {
      const stopReason =
        billing.status === "cancelled"
          ? "Import stopped: company subscription was cancelled before this batch ran."
          : `Import stopped: batch (${rows.length} rows) exceeds current ${billing.displayName} limit (${billing.maxImportRows} rows).`;
      await tx.query(
        `UPDATE public.imports
         SET status = 'refused',
             refusal_reason = $3,
             completed_at = COALESCE(completed_at, NOW())
         WHERE org_id = $1 AND import_id = $2`,
        [tenant.orgId, importId, stopReason],
      );
      return;
    }

    for (const row of rows) {
      const existingRow = await tx.query<{ outcome: string }>(
        `SELECT outcome FROM public.import_row_results
         WHERE org_id = $1 AND import_id = $2 AND row_number = $3
         LIMIT 1`,
        [tenant.orgId, importId, row.rowNumber],
      );
      if (existingRow.rows.length > 0) {
        continue;
      }

      const validated = validateQueueRow(row);
      if (!validated.ok) {
        await tx.query(
          `INSERT INTO public.import_row_results (org_id, import_id, row_number, outcome, error_reason)
           VALUES ($1, $2, $3, 'failed', $4)
           ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
          [tenant.orgId, importId, row.rowNumber, validated.reason],
        );
        continue;
      }

      const orderRes = await createOrder(
        tx,
        tenant.orgId,
        {
          customerId: validated.customerId,
          orderDate: validated.orderDate,
          status: validated.status,
          items: [{ productId: validated.productId, quantity: validated.quantity }],
        },
        { importRef: { importId, rowNumber: row.rowNumber } },
      );

      if (!orderRes.ok) {
        await tx.query(
          `INSERT INTO public.import_row_results (org_id, import_id, row_number, outcome, error_reason)
           VALUES ($1, $2, $3, 'failed', $4)
           ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
          [tenant.orgId, importId, row.rowNumber, orderRes.error],
        );
      } else {
        await tx.query(
          `INSERT INTO public.import_row_results (org_id, import_id, row_number, outcome, order_id)
           VALUES ($1, $2, $3, 'done', $4)
           ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
          [tenant.orgId, importId, row.rowNumber, orderRes.order.orderId],
        );
      }
    }

    await refreshImportProgress(tx, tenant.orgId, importId);
  });

  msg.ack();
}

/**
 * Dead-letter queue handler: records unresolved rows as failed so imports whose messages
 * exhausted retries finish cleanly instead of staying `queued`/`processing` forever.
 */
async function handleDeadLetterMessage(
  msg: Message<ImportQueueMessage>,
  runtimeEnv: Env,
): Promise<void> {
  const { envelope, importId, rows } = msg.body;
  if (!envelope?.orgId || !importId || !Array.isArray(rows)) {
    msg.ack();
    return;
  }

  const resolved = await resolveTenantContextFromEnvelope(
    runtimeEnv.AUTH_DB,
    envelope,
  );
  const routingTenant = {
    orgId: envelope.orgId,
    tier: resolved.routing.tier,
    dbBinding: resolved.routing.dbBinding,
  };

  await forResolvedTenant(runtimeEnv, routingTenant, async (tx) => {
    const impCheck = await tx.query<{ status: string }>(
      `SELECT status FROM public.imports WHERE org_id = $1 AND import_id = $2 LIMIT 1`,
      [envelope.orgId, importId],
    );
    if (impCheck.rows.length === 0) return;

    for (const row of rows) {
      await tx.query(
        `INSERT INTO public.import_row_results (org_id, import_id, row_number, outcome, error_reason)
         VALUES ($1, $2, $3, 'failed', $4)
         ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
        [
          envelope.orgId,
          importId,
          row.rowNumber,
          "Moved to dead-letter queue after exhausting delivery retries.",
        ],
      );
    }

    await refreshImportProgress(tx, envelope.orgId, importId);
  });

  msg.ack();
}

export async function handleOrderImportQueueBatch(
  batch: MessageBatch<ImportQueueMessage>,
  runtimeEnv: Env,
): Promise<void> {
  const isDlq = batch.queue.endsWith("-dlq");
  for (const msg of batch.messages) {
    try {
      if (isDlq) {
        await handleDeadLetterMessage(msg, runtimeEnv);
      } else {
        await handlePrimaryMessage(msg, runtimeEnv);
      }
    } catch (err) {
      console.error(
        JSON.stringify({
          event: "queue_message_error",
          queue: batch.queue,
          messageId: msg.id,
          attempts: msg.attempts,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      msg.retry({ delaySeconds: Math.min(60, 5 * Math.max(1, msg.attempts)) });
    }
  }
}

export async function getImportStatus(
  tx: Client,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  importId: string,
) {
  const impRes = await tx.query<{
    import_id: string;
    status: "queued" | "processing" | "completed" | "completed_with_errors" | "refused";
    total_rows: number;
    done_rows: number;
    failed_rows: number;
    refusal_reason: string | null;
  }>(
    `SELECT import_id, status, total_rows, done_rows, failed_rows, refusal_reason
     FROM public.imports
     WHERE org_id = $1 AND import_id = $2 AND started_by_user_id = $3
     LIMIT 1`,
    [tenant.orgId, importId, tenant.userId],
  );

  const row = impRes.rows[0];
  if (!row) {
    return { ok: false as const, error: `Import not found: ${importId}` };
  }

  const failRes = await tx.query<{
    row_number: number;
    error_reason: string | null;
  }>(
    `SELECT row_number, error_reason
     FROM public.import_row_results
     WHERE org_id = $1 AND import_id = $2 AND outcome = 'failed'
     ORDER BY row_number ASC
     LIMIT $3`,
    [tenant.orgId, importId, MAX_STATUS_FAILURES],
  );

  const failures = failRes.rows.map((f) => ({
    rowNumber: f.row_number,
    reason: f.error_reason ?? "Unknown row error",
  }));

  return {
    ok: true as const,
    result: {
      importId: row.import_id,
      status: row.status,
      finished:
        row.status === "completed" ||
        row.status === "completed_with_errors" ||
        row.status === "refused",
      totalRows: row.total_rows,
      doneRows: row.done_rows,
      failedRows: row.failed_rows,
      refusalReason: row.refusal_reason,
      failures,
      omittedFailureCount: Math.max(0, row.failed_rows - failures.length),
    },
  };
}
