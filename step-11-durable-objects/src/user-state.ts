import { DurableObject } from "cloudflare:workers";
import { type TenantContext, tenantObjectName } from "./tenant";

export const WRITE_RATE_LIMIT = 10;
export const WRITE_RATE_WINDOW_MS = 60_000;
export const DRAFT_INACTIVITY_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DRAFT_ITEMS = 25;

export interface DraftLineItem {
  productId: string;
  quantity: number;
}

export interface DraftOrderRecord {
  draftId: string;
  customerId: string | null;
  status: "pending" | "completed";
  orderDate: string | null;
  items: DraftLineItem[];
  updatedAt: number;
  expiresAt: string;
}

export type WriteQuotaResult =
  | {
      allowed: true;
      limit: number;
      remaining: number;
    }
  | {
      allowed: false;
      limit: number;
      retryAfterSeconds: number;
      resetAt: string;
    };

export interface DraftPatchInput {
  customerId?: string;
  status?: "pending" | "completed";
  orderDate?: string;
  items?: DraftLineItem[];
}

interface DraftOrderRow extends Record<string, SqlStorageValue> {
  draft_id: string;
  customer_id: string | null;
  status: string;
  order_date: string | null;
  items_json: string;
  updated_at: number;
}

interface WriteEventRow extends Record<string, SqlStorageValue> {
  created_at: number;
}

/**
 * Resolves the caller's strictly scoped `UserState` Durable Object stub using
 * the Step 7 `org:<orgId>:user:<userId>` naming helper (never tool arguments).
 */
export function getUserStateStub(
  runtimeEnv: Pick<Env, "USER_STATE">,
  tenant: Pick<TenantContext, "orgId" | "userId">,
): DurableObjectStub<UserState> {
  const name = tenantObjectName(tenant, "user");
  return runtimeEnv.USER_STATE.getByName(name);
}

/**
 * SQLite-backed per-user/per-company Durable Object storing:
 * 1) Multi-call draft orders with 24-hour inactivity expiry via Durable Object Alarm
 * 2) Strongly consistent sliding-window write rate limits (10 write calls / 60s)
 */
export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS draft_order (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          draft_id TEXT NOT NULL,
          customer_id TEXT,
          status TEXT NOT NULL DEFAULT 'completed',
          order_date TEXT,
          items_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS write_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          created_at INTEGER NOT NULL
        );
      `);
    });
  }

  /**
   * Checks and records a write-tool invocation atomically inside single-threaded DO SQLite.
   */
  async consumeWriteQuota(): Promise<WriteQuotaResult> {
    const now = Date.now();
    const cutoff = now - WRITE_RATE_WINDOW_MS;

    this.ctx.storage.sql.exec(
      "DELETE FROM write_events WHERE created_at <= ?",
      cutoff,
    );

    const events = this.ctx.storage.sql
      .exec<WriteEventRow>(
        "SELECT created_at FROM write_events ORDER BY created_at ASC",
      )
      .toArray();

    if (events.length >= WRITE_RATE_LIMIT) {
      const oldest = Number(events[0]!.created_at);
      const retryAfterMs = Math.max(1000, oldest + WRITE_RATE_WINDOW_MS - now);
      return {
        allowed: false,
        limit: WRITE_RATE_LIMIT,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
        resetAt: new Date(oldest + WRITE_RATE_WINDOW_MS).toISOString(),
      };
    }

    this.ctx.storage.sql.exec(
      "INSERT INTO write_events (created_at) VALUES (?)",
      now,
    );

    return {
      allowed: true,
      limit: WRITE_RATE_LIMIT,
      remaining: WRITE_RATE_LIMIT - (events.length + 1),
    };
  }

  async getDraft(): Promise<DraftOrderRecord | null> {
    const rows = this.ctx.storage.sql
      .exec<DraftOrderRow>(
        "SELECT draft_id, customer_id, status, order_date, items_json, updated_at FROM draft_order WHERE id = 1",
      )
      .toArray();
    if (rows.length === 0) return null;
    const row = rows[0]!;
    const items = JSON.parse(row.items_json) as DraftLineItem[];
    return {
      draftId: row.draft_id,
      customerId: row.customer_id,
      status: row.status === "pending" ? "pending" : "completed",
      orderDate: row.order_date,
      items,
      updatedAt: Number(row.updated_at),
      expiresAt: new Date(Number(row.updated_at) + DRAFT_INACTIVITY_TTL_MS).toISOString(),
    };
  }

  async addToDraft(patch: DraftPatchInput): Promise<DraftOrderRecord> {
    const existing = await this.getDraft();
    const draftId = existing?.draftId ?? `drf-${crypto.randomUUID()}`;
    const customerId = patch.customerId ?? existing?.customerId ?? null;
    const status = patch.status ?? existing?.status ?? "completed";
    const orderDate = patch.orderDate ?? existing?.orderDate ?? null;

    const merged = new Map<string, number>();
    for (const item of existing?.items ?? []) {
      merged.set(item.productId, item.quantity);
    }
    for (const item of patch.items ?? []) {
      const nextQty = Math.min(10000, (merged.get(item.productId) ?? 0) + item.quantity);
      merged.set(item.productId, nextQty);
    }

    if (merged.size > MAX_DRAFT_ITEMS) {
      throw new Error(`Draft order exceeds maximum ${MAX_DRAFT_ITEMS} unique line items.`);
    }

    const items: DraftLineItem[] = Array.from(merged.entries()).map(
      ([productId, quantity]) => ({ productId, quantity }),
    );
    const now = Date.now();

    this.ctx.storage.sql.exec(
      `INSERT INTO draft_order (id, draft_id, customer_id, status, order_date, items_json, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         draft_id = excluded.draft_id,
         customer_id = excluded.customer_id,
         status = excluded.status,
         order_date = excluded.order_date,
         items_json = excluded.items_json,
         updated_at = excluded.updated_at`,
      draftId,
      customerId,
      status,
      orderDate,
      JSON.stringify(items),
      now,
    );

    // Every edit resets the 24-hour inactivity expiry alarm.
    await this.ctx.storage.setAlarm(now + DRAFT_INACTIVITY_TTL_MS);

    return {
      draftId,
      customerId,
      status,
      orderDate,
      items,
      updatedAt: now,
      expiresAt: new Date(now + DRAFT_INACTIVITY_TTL_MS).toISOString(),
    };
  }

  async clearDraft(
    expectedDraftId?: string,
  ): Promise<{ cleared: boolean; draftId: string | null }> {
    const existing = await this.getDraft();
    if (!existing) {
      return { cleared: false, draftId: null };
    }
    if (expectedDraftId && existing.draftId !== expectedDraftId) {
      return { cleared: false, draftId: existing.draftId };
    }

    this.ctx.storage.sql.exec("DELETE FROM draft_order WHERE id = 1");
    await this.ctx.storage.deleteAlarm();
    return { cleared: true, draftId: existing.draftId };
  }

  /**
   * Fires when the single inactivity alarm matures (after 24 hours untouched)
   * and evicts any abandoned draft so stale items do not accumulate indefinitely.
   */
  async alarm(): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM draft_order WHERE id = 1");
  }
}
