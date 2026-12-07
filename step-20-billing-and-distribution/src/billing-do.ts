import { DurableObject } from "cloudflare:workers";
import { type TenantContext, tenantObjectName } from "./tenant";

export interface MonthlyMeterConsumeResult {
  allowed: boolean;
  periodYm: string;
  callsUsed: number;
  limit: number;
  remaining: number;
}

export interface MonthlyReportConsumeResult {
  allowed: boolean;
  periodYm: string;
  reportsUsed: number;
  limit: number;
  remaining: number;
}

export interface MonthlyMeterSnapshot {
  periodYm: string;
  callsUsed: number;
  reportsUsed: number;
}

interface MonthlyUsageRow extends Record<string, SqlStorageValue> {
  period_ym: string;
  calls_used: number;
  reports_used: number;
  updated_at: number;
}

export function currentBillingPeriodYm(nowMs: number = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 7);
}

/**
 * Resolves the company-level BillingMeter Durable Object stub using the
 * Step 7 `org:<orgId>` naming helper (never trusting client input).
 */
export function getBillingMeterStub(
  runtimeEnv: Pick<Env, "BILLING_METER">,
  tenant: Pick<TenantContext, "orgId" | "userId">,
): DurableObjectStub<BillingMeter> {
  const name = tenantObjectName(tenant, "company");
  return runtimeEnv.BILLING_METER.getByName(name);
}

/**
 * Single-threaded SQLite Durable Object per company (`org:<orgId>`).
 * Serializes monthly MCP tool-call and report-run quota checks atomically so
 * concurrent requests cannot race past plan limits.
 */
export class BillingMeter extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS monthly_usage (
          period_ym TEXT PRIMARY KEY,
          calls_used INTEGER NOT NULL DEFAULT 0,
          reports_used INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );
      `);
    });
  }

  private readRow(periodYm: string): MonthlyUsageRow | null {
    const rows = this.ctx.storage.sql
      .exec<MonthlyUsageRow>(
        `SELECT period_ym, calls_used, reports_used, updated_at
         FROM monthly_usage
         WHERE period_ym = ?`,
        periodYm,
      )
      .toArray();
    return rows[0] ?? null;
  }

  async consumeToolCall(
    limit: number,
    periodYm: string = currentBillingPeriodYm(),
  ): Promise<MonthlyMeterConsumeResult> {
    const safeLimit = Math.max(0, Math.floor(limit));
    const existing = this.readRow(periodYm);
    const current = existing?.calls_used ?? 0;

    if (current >= safeLimit) {
      return {
        allowed: false,
        periodYm,
        callsUsed: current,
        limit: safeLimit,
        remaining: 0,
      };
    }

    const next = current + 1;
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO monthly_usage (period_ym, calls_used, reports_used, updated_at)
       VALUES (?, 1, 0, ?)
       ON CONFLICT(period_ym) DO UPDATE SET
         calls_used = excluded.calls_used + monthly_usage.calls_used,
         updated_at = excluded.updated_at`,
      periodYm,
      now,
    );

    return {
      allowed: true,
      periodYm,
      callsUsed: next,
      limit: safeLimit,
      remaining: Math.max(0, safeLimit - next),
    };
  }

  async consumeReportRun(
    limit: number,
    periodYm: string = currentBillingPeriodYm(),
  ): Promise<MonthlyReportConsumeResult> {
    const safeLimit = Math.max(0, Math.floor(limit));
    const existing = this.readRow(periodYm);
    const current = existing?.reports_used ?? 0;

    if (current >= safeLimit) {
      return {
        allowed: false,
        periodYm,
        reportsUsed: current,
        limit: safeLimit,
        remaining: 0,
      };
    }

    const next = current + 1;
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO monthly_usage (period_ym, calls_used, reports_used, updated_at)
       VALUES (?, 0, 1, ?)
       ON CONFLICT(period_ym) DO UPDATE SET
         reports_used = excluded.reports_used + monthly_usage.reports_used,
         updated_at = excluded.updated_at`,
      periodYm,
      now,
    );

    return {
      allowed: true,
      periodYm,
      reportsUsed: next,
      limit: safeLimit,
      remaining: Math.max(0, safeLimit - next),
    };
  }

  async getUsage(
    periodYm: string = currentBillingPeriodYm(),
  ): Promise<MonthlyMeterSnapshot> {
    const existing = this.readRow(periodYm);
    return {
      periodYm,
      callsUsed: existing?.calls_used ?? 0,
      reportsUsed: existing?.reports_used ?? 0,
    };
  }
}
