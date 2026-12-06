import { DurableObject } from "cloudflare:workers";
import { type TenantContext, tenantObjectName } from "./tenant";

export const WRITE_RATE_LIMIT = 20;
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

export interface DeliveredDomainEventRecord {
  eventId: string;
  eventType: string;
  orgId: string;
  payload: Record<string, unknown>;
  occurredAt: string;
}

interface DeliveredEventSqlRow extends Record<string, SqlStorageValue> {
  event_id: string;
  event_type: string;
  org_id: string;
  payload_json: string;
  occurred_at: string;
  delivered_at: number;
}

interface UserSubscriptionSqlRow extends Record<string, SqlStorageValue> {
  subscription_id: string;
  event_types_json: string;
  delivery_mode: string;
  webhook_url: string | null;
  updated_at: number;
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
 * 2) Strongly consistent sliding-window write rate limits (20 write calls / 60s)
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
        CREATE TABLE IF NOT EXISTS user_event_subscriptions (
          subscription_id TEXT PRIMARY KEY,
          event_types_json TEXT NOT NULL,
          delivery_mode TEXT NOT NULL,
          webhook_url TEXT,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS delivered_events (
          event_id TEXT PRIMARY KEY,
          event_type TEXT NOT NULL,
          org_id TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          occurred_at TEXT NOT NULL,
          delivered_at INTEGER NOT NULL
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

  async upsertEventSubscription(input: {
    subscriptionId: string;
    eventTypes: string[];
    deliveryMode: "poll" | "push" | "webhook";
    webhookUrl: string | null;
  }): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO user_event_subscriptions (
         subscription_id, event_types_json, delivery_mode, webhook_url, updated_at
       ) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(subscription_id) DO UPDATE SET
         event_types_json = excluded.event_types_json,
         delivery_mode = excluded.delivery_mode,
         webhook_url = excluded.webhook_url,
         updated_at = excluded.updated_at`,
      input.subscriptionId,
      JSON.stringify(input.eventTypes),
      input.deliveryMode,
      input.webhookUrl,
      Date.now(),
    );
  }

  async removeEventSubscription(subscriptionId: string): Promise<boolean> {
    const existing = this.ctx.storage.sql
      .exec<UserSubscriptionSqlRow>(
        "SELECT subscription_id, event_types_json, delivery_mode, webhook_url, updated_at FROM user_event_subscriptions WHERE subscription_id = ?",
        subscriptionId,
      )
      .toArray();
    this.ctx.storage.sql.exec(
      "DELETE FROM user_event_subscriptions WHERE subscription_id = ?",
      subscriptionId,
    );
    return existing.length > 0;
  }

  /**
   * Records a delivered domain event in the user's DO inbox keyed by `event_id`
   * so duplicate queue deliveries are ignored cleanly (`duplicate: true`).
   */
  async recordDeliveredEvent(
    event: DeliveredDomainEventRecord,
  ): Promise<{ duplicate: boolean }> {
    const existing = this.ctx.storage.sql
      .exec<DeliveredEventSqlRow>(
        "SELECT event_id, event_type, org_id, payload_json, occurred_at, delivered_at FROM delivered_events WHERE event_id = ?",
        event.eventId,
      )
      .toArray();
    if (existing.length > 0) {
      return { duplicate: true };
    }

    this.ctx.storage.sql.exec(
      `INSERT INTO delivered_events (event_id, event_type, org_id, payload_json, occurred_at, delivered_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      event.eventId,
      event.eventType,
      event.orgId,
      JSON.stringify(event.payload),
      event.occurredAt,
      Date.now(),
    );

    // Keep the most recent 200 delivered events in DO SQLite.
    this.ctx.storage.sql.exec(
      `DELETE FROM delivered_events
       WHERE event_id NOT IN (
         SELECT event_id FROM delivered_events ORDER BY delivered_at DESC LIMIT 200
       )`,
    );

    return { duplicate: false };
  }

  async listDeliveredEvents(limit: number = 20): Promise<DeliveredDomainEventRecord[]> {
    const safeLimit = Math.max(1, Math.min(50, limit));
    const rows = this.ctx.storage.sql
      .exec<DeliveredEventSqlRow>(
        `SELECT event_id, event_type, org_id, payload_json, occurred_at, delivered_at
         FROM delivered_events
         ORDER BY delivered_at DESC, event_id DESC
         LIMIT ?`,
        safeLimit,
      )
      .toArray();

    return rows.map((row) => ({
      eventId: row.event_id,
      eventType: row.event_type,
      orgId: row.org_id,
      payload: JSON.parse(row.payload_json) as Record<string, unknown>,
      occurredAt: row.occurred_at,
    }));
  }

  /**
   * Fires when the single inactivity alarm matures (after 24 hours untouched)
   * and evicts any abandoned draft so stale items do not accumulate indefinitely.
   */
  async alarm(): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM draft_order WHERE id = 1");
  }
}
