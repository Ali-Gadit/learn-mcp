import { DurableObject } from "cloudflare:workers";
import { type TenantContext, tenantObjectName } from "./tenant";

export const WRITE_RATE_LIMIT = 20;
export const WRITE_RATE_WINDOW_MS = 60_000;
export const DRAFT_INACTIVITY_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DRAFT_ITEMS = 25;

export interface PoDraftLineItem {
  productId: string;
  quantity: number;
}

export interface PurchaseOrderDraftRecord {
  draftId: string;
  supplierId: string | null;
  notes: string;
  items: PoDraftLineItem[];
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

export interface PoDraftPatchInput {
  supplierId?: string;
  notes?: string;
  items?: PoDraftLineItem[];
}

interface PoDraftRow extends Record<string, SqlStorageValue> {
  draft_id: string;
  supplier_id: string | null;
  notes: string;
  items_json: string;
  updated_at: number;
}

interface WriteEventRow extends Record<string, SqlStorageValue> {
  created_at: number;
}

/**
 * Resolves the caller's strictly scoped `UserState` Durable Object stub using
 * `org:<orgId>:user:<userId>` (derived exclusively from verified token context).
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
 * 1) Multi-message purchase-order drafts with 24h alarm cleanup
 * 2) Strongly consistent sliding-window write rate limits (20 writes / 60s)
 */
export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS po_draft (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          draft_id TEXT NOT NULL,
          supplier_id TEXT,
          notes TEXT NOT NULL DEFAULT '',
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

  private async expireDraftIfStale(now: number): Promise<void> {
    const row = this.ctx.storage.sql
      .exec<PoDraftRow>("SELECT draft_id, supplier_id, notes, items_json, updated_at FROM po_draft WHERE id = 1")
      .toArray()[0];
    if (!row) return;
    if (now - row.updated_at > DRAFT_INACTIVITY_TTL_MS) {
      this.ctx.storage.sql.exec("DELETE FROM po_draft WHERE id = 1");
    }
  }

  async getDraft(): Promise<PurchaseOrderDraftRecord | null> {
    const now = Date.now();
    await this.expireDraftIfStale(now);
    const row = this.ctx.storage.sql
      .exec<PoDraftRow>(
        "SELECT draft_id, supplier_id, notes, items_json, updated_at FROM po_draft WHERE id = 1",
      )
      .toArray()[0];

    if (!row) return null;
    const parsedItems = JSON.parse(row.items_json) as PoDraftLineItem[];
    return {
      draftId: row.draft_id,
      supplierId: row.supplier_id,
      notes: row.notes,
      items: parsedItems,
      updatedAt: row.updated_at,
      expiresAt: new Date(row.updated_at + DRAFT_INACTIVITY_TTL_MS).toISOString(),
    };
  }

  async addToDraft(patch: PoDraftPatchInput): Promise<PurchaseOrderDraftRecord> {
    const now = Date.now();
    await this.expireDraftIfStale(now);
    const existing = await this.getDraft();
    const draftId = existing?.draftId ?? `draft-${crypto.randomUUID().slice(0, 8)}`;
    const supplierId = patch.supplierId ?? existing?.supplierId ?? null;
    const notes = patch.notes !== undefined ? patch.notes : (existing?.notes ?? "");

    const mergedMap = new Map<string, number>();
    for (const item of existing?.items ?? []) {
      mergedMap.set(item.productId, item.quantity);
    }
    for (const item of patch.items ?? []) {
      const nextQty = (mergedMap.get(item.productId) ?? 0) + item.quantity;
      if (nextQty > 0) {
        mergedMap.set(item.productId, nextQty);
      } else {
        mergedMap.delete(item.productId);
      }
    }

    if (mergedMap.size > MAX_DRAFT_ITEMS) {
      throw new Error(`Purchase order draft cannot exceed ${MAX_DRAFT_ITEMS} distinct SKUs.`);
    }

    const mergedItems: PoDraftLineItem[] = Array.from(mergedMap.entries()).map(
      ([productId, quantity]) => ({ productId, quantity }),
    );

    this.ctx.storage.sql.exec(
      `INSERT INTO po_draft (id, draft_id, supplier_id, notes, items_json, updated_at)
       VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         draft_id = excluded.draft_id,
         supplier_id = excluded.supplier_id,
         notes = excluded.notes,
         items_json = excluded.items_json,
         updated_at = excluded.updated_at`,
      draftId,
      supplierId,
      notes,
      JSON.stringify(mergedItems),
      now,
    );

    await this.ctx.storage.setAlarm(now + DRAFT_INACTIVITY_TTL_MS);

    return {
      draftId,
      supplierId,
      notes,
      items: mergedItems,
      updatedAt: now,
      expiresAt: new Date(now + DRAFT_INACTIVITY_TTL_MS).toISOString(),
    };
  }

  async clearDraft(): Promise<{ cleared: boolean }> {
    const existing = await this.getDraft();
    this.ctx.storage.sql.exec("DELETE FROM po_draft WHERE id = 1");
    await this.ctx.storage.deleteAlarm();
    return { cleared: Boolean(existing) };
  }

  async checkAndConsumeWriteQuota(): Promise<WriteQuotaResult> {
    const now = Date.now();
    const cutoff = now - WRITE_RATE_WINDOW_MS;
    this.ctx.storage.sql.exec("DELETE FROM write_events WHERE created_at <= ?", cutoff);

    const rows = this.ctx.storage.sql
      .exec<WriteEventRow>("SELECT created_at FROM write_events ORDER BY created_at ASC")
      .toArray();

    if (rows.length >= WRITE_RATE_LIMIT) {
      const oldest = rows[0]!.created_at;
      const resetMs = oldest + WRITE_RATE_WINDOW_MS;
      return {
        allowed: false,
        limit: WRITE_RATE_LIMIT,
        retryAfterSeconds: Math.max(1, Math.ceil((resetMs - now) / 1000)),
        resetAt: new Date(resetMs).toISOString(),
      };
    }

    this.ctx.storage.sql.exec("INSERT INTO write_events (created_at) VALUES (?)", now);
    return {
      allowed: true,
      limit: WRITE_RATE_LIMIT,
      remaining: Math.max(0, WRITE_RATE_LIMIT - (rows.length + 1)),
    };
  }

  async alarm(): Promise<void> {
    await this.expireDraftIfStale(Date.now());
  }
}
