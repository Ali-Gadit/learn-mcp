import { Client } from "pg";
import { withObservedSpan } from "./observability";
import type { TenantContext } from "./tenant";

export interface HyperdriveBindings {
  HYPERDRIVE: Hyperdrive;
  HYPERDRIVE_ENTERPRISE: Hyperdrive;
}

/**
 * Routes shared-tier companies through HYPERDRIVE and dedicated-tier enterprise companies
 * through HYPERDRIVE_ENTERPRISE so tool handlers stay tier-agnostic.
 */
export function resolveHyperdriveConnectionString(
  bindings: HyperdriveBindings,
  tenant: Pick<TenantContext, "tier" | "dbBinding">,
): string {
  if (
    tenant.tier === "dedicated" &&
    tenant.dbBinding === "HYPERDRIVE_ENTERPRISE"
  ) {
    return bindings.HYPERDRIVE_ENTERPRISE.connectionString;
  }
  return bindings.HYPERDRIVE.connectionString;
}

/**
 * Opens a short-lived pg.Client, attaches an error listener before connecting,
 * and tears down cleanly in finally.
 */
export async function withPgClient<T>(
  connectionString: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  if (!connectionString) {
    throw new Error("Missing Hyperdrive / Postgres connection string.");
  }

  const client = new Client({ connectionString });
  let closing = false;
  client.on("error", (err) => {
    if (closing && err.message.includes("socket has been closed")) {
      return;
    }
    console.error(
      JSON.stringify({
        event: "pg_client_error",
        message: err.message,
      }),
    );
  });

  await client.connect();
  try {
    return await fn(client);
  } finally {
    closing = true;
    await client.end().catch((endErr: unknown) => {
      console.error("Failed closing pg client cleanly:", endErr);
    });
  }
}

/**
 * Wraps every tenant database operation in a transaction with transaction-local
 * `set_config('app.tenant_id', $1, true)` against the tenant's routed Hyperdrive database.
 */
export async function forTenant<T>(
  connectionString: string,
  tenant: Pick<TenantContext, "orgId">,
  fn: (tx: Client) => Promise<T>,
): Promise<T> {
  if (!tenant.orgId) {
    throw new Error("Missing verified orgId for tenant database transaction.");
  }

  return withPgClient(connectionString, async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [
        tenant.orgId,
      ]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}

/**
 * Tier-agnostic router helper: picks the right Hyperdrive config for the tenant,
 * sets transaction-local `app.tenant_id`, and ensures starter sales data exists.
 */
export async function forResolvedTenant<T>(
  bindings: HyperdriveBindings,
  tenant: Pick<TenantContext, "orgId" | "tier" | "dbBinding">,
  fn: (tx: Client) => Promise<T>,
): Promise<T> {
  return withObservedSpan(
    "db.forResolvedTenant",
    {
      orgId: tenant.orgId,
      tier: tenant.tier ?? "shared",
      dbBinding: tenant.dbBinding ?? "HYPERDRIVE",
    },
    async () => {
      const conn = resolveHyperdriveConnectionString(bindings, tenant);
      return forTenant(conn, tenant, async (tx) => {
        await tx.query(
          `INSERT INTO public.tenants (org_id, tier, database_binding)
           VALUES ($1, $2, $3)
           ON CONFLICT (org_id) DO NOTHING`,
          [tenant.orgId, tenant.tier, tenant.dbBinding],
        );
        return fn(tx);
      });
    },
  );
}

export interface BillingCheckoutTarget {
  orgId: string;
  targetPlanId: "free" | "pro" | "team";
  sessionStatus: string;
  tier: "shared" | "dedicated";
  dbBinding: "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE";
}

export interface BillingSubscriptionTarget {
  orgId: string;
  planId: "free" | "pro" | "team";
  subscriptionStatus: string;
  tier: "shared" | "dedicated";
  dbBinding: "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE";
}

function normalizeTenantRouting(
  tierRaw: string | null | undefined,
  bindingRaw: string | null | undefined,
): { tier: "shared" | "dedicated"; dbBinding: "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE" } {
  const tier = tierRaw === "dedicated" ? "dedicated" : "shared";
  const dbBinding =
    tier === "dedicated" && bindingRaw === "HYPERDRIVE_ENTERPRISE"
      ? "HYPERDRIVE_ENTERPRISE"
      : "HYPERDRIVE";
  return { tier, dbBinding };
}

/**
 * Resolves the owning company strictly from server-recorded `billing_checkout_sessions`
 * via the narrow SECURITY DEFINER lookup function (never trusting webhook metadata).
 */
export async function resolveBillingCheckoutTarget(
  bindings: HyperdriveBindings,
  sessionId: string,
): Promise<BillingCheckoutTarget | null> {
  const candidates = [
    bindings.HYPERDRIVE?.connectionString,
    bindings.HYPERDRIVE_ENTERPRISE?.connectionString,
  ].filter((c): c is string => Boolean(c));

  for (const conn of candidates) {
    const row = await withPgClient(conn, async (client) => {
      const res = await client.query<{
        org_id: string;
        target_plan_id: "free" | "pro" | "team";
        session_status: string;
        tenant_tier: string;
        tenant_binding: string;
      }>(
        `SELECT org_id, target_plan_id, session_status, tenant_tier, tenant_binding
         FROM public.resolve_billing_checkout_session($1)`,
        [sessionId],
      );
      return res.rows[0] ?? null;
    });
    if (row) {
      const routing = normalizeTenantRouting(row.tenant_tier, row.tenant_binding);
      return {
        orgId: row.org_id,
        targetPlanId: row.target_plan_id,
        sessionStatus: row.session_status,
        tier: routing.tier,
        dbBinding: routing.dbBinding,
      };
    }
  }
  return null;
}

/**
 * Resolves the owning company strictly from server-recorded `stripe_subscription_id`
 * via the narrow SECURITY DEFINER lookup function.
 */
export async function resolveBillingSubscriptionTarget(
  bindings: HyperdriveBindings,
  stripeSubscriptionId: string,
): Promise<BillingSubscriptionTarget | null> {
  const candidates = [
    bindings.HYPERDRIVE?.connectionString,
    bindings.HYPERDRIVE_ENTERPRISE?.connectionString,
  ].filter((c): c is string => Boolean(c));

  for (const conn of candidates) {
    const row = await withPgClient(conn, async (client) => {
      const res = await client.query<{
        org_id: string;
        plan_id: "free" | "pro" | "team";
        subscription_status: string;
        tenant_tier: string;
        tenant_binding: string;
      }>(
        `SELECT org_id, plan_id, subscription_status, tenant_tier, tenant_binding
         FROM public.resolve_billing_subscription_org($1)`,
        [stripeSubscriptionId],
      );
      return res.rows[0] ?? null;
    });
    if (row) {
      const routing = normalizeTenantRouting(row.tenant_tier, row.tenant_binding);
      return {
        orgId: row.org_id,
        planId: row.plan_id,
        subscriptionStatus: row.subscription_status,
        tier: routing.tier,
        dbBinding: routing.dbBinding,
      };
    }
  }
  return null;
}

/**
 * Idempotently populates Stockroom's starter categories, customers, products, and
 * baseline orders strictly inside the caller's own Forced-RLS org_id.
 */
export async function ensureTenantStarterData(
  tx: Client,
  orgId: string,
): Promise<void> {
  const existing = await tx.query<{ found: number }>(
    "SELECT 1 AS found FROM categories WHERE org_id = $1 LIMIT 1",
    [orgId],
  );
  if (existing.rows.length > 0) {
    return;
  }

  await tx.query(
    `INSERT INTO categories (org_id, category_id, name, description)
     VALUES
       ($1, 'cat-pos', 'POS Hardware', 'Scanners, receipt printers, and label printers for checkout & dispatch'),
       ($1, 'cat-consumables', 'Consumables', 'Thermal paper, barcode labels, and shipping rolls'),
       ($1, 'cat-smart', 'Smart Hardware', 'IoT rack sensors and RFID tracking kits'),
       ($1, 'cat-warehouse', 'Warehouse Gear', 'Heavy-duty scales and secure cash drawers')
     ON CONFLICT (org_id, category_id) DO NOTHING`,
    [orgId],
  );

  await tx.query(
    `INSERT INTO customers (org_id, customer_id, name, email, city)
     VALUES
       ($1, 'cust-karachi-foods', 'Karachi Foods', 'procurement@karachifoods.pk', 'Lahore'),
       ($1, 'cust-lahore-mart', 'Lahore Fresh Mart', 'orders@lahoremart.pk', 'Lahore'),
       ($1, 'cust-isb-pharma', 'Capital Care Pharmacy', 'supply@capitalcare.pk', 'Islamabad'),
       ($1, 'cust-multan-traders', 'Multan Agro Traders', 'ops@multanagro.pk', 'Multan'),
       ($1, 'cust-faisalabad-textiles', 'Chenab Wholesale Co', 'buying@chenabwholesale.pk', 'Faisalabad'),
       ($1, 'cust-clifton-grocers', 'Clifton Fine Grocers', 'accounts@cliftongrocers.pk', 'Karachi')
     ON CONFLICT (org_id, customer_id) DO NOTHING`,
    [orgId],
  );

  await tx.query(
    `INSERT INTO products (org_id, product_id, category_id, sku, name, current_price_cents)
     VALUES
       ($1, 'prod-scanner', 'cat-pos', 'STK-POS-001', 'Wireless Barcode Scanner', 4900),
       ($1, 'prod-labels', 'cat-consumables', 'STK-CON-002', 'Barcode Label Roll (500pk)', 1200),
       ($1, 'prod-printer', 'cat-pos', 'STK-POS-003', 'Thermal Label Printer', 18500),
       ($1, 'prod-sensor', 'cat-smart', 'STK-IOT-004', 'Warehouse Rack Sensor', 8900),
       ($1, 'prod-scale', 'cat-warehouse', 'STK-WH-005', 'Heavy Duty Pallet Scale', 32000),
       ($1, 'prod-receipt-printer', 'cat-pos', 'STK-POS-006', 'USB Receipt Printer', 14200),
       ($1, 'prod-drawer', 'cat-warehouse', 'STK-WH-007', 'Cash Drawer 5-Slot', 9500),
       ($1, 'prod-rfid-kit', 'cat-smart', 'STK-IOT-008', 'RFID Tag Starter Kit', 15500)
     ON CONFLICT (org_id, product_id) DO NOTHING`,
    [orgId],
  );

  await tx.query(
    `INSERT INTO orders (org_id, order_id, customer_id, order_date, status, total_cents)
     VALUES
       ($1, 'ord-1001', 'cust-karachi-foods', DATE '2025-12-10', 'completed', 30000),
       ($1, 'ord-1002', 'cust-lahore-mart', DATE '2026-01-14', 'completed', 37000),
       ($1, 'ord-1003', 'cust-isb-pharma', DATE '2026-02-08', 'completed', 22100),
       ($1, 'ord-1004', 'cust-karachi-foods', DATE '2026-02-22', 'completed', 44500),
       ($1, 'ord-1005', 'cust-multan-traders', DATE '2026-03-11', 'completed', 45500),
       ($1, 'ord-1006', 'cust-lahore-mart', DATE '2026-04-04', 'completed', 42600),
       ($1, 'ord-1007', 'cust-faisalabad-textiles', DATE '2026-04-19', 'completed', 64000),
       ($1, 'ord-1008', 'cust-isb-pharma', DATE '2026-05-07', 'completed', 27000),
       ($1, 'ord-1009', 'cust-lahore-mart', DATE '2026-05-24', 'completed', 33200),
       ($1, 'ord-1010', 'cust-karachi-foods', DATE '2026-06-15', 'completed', 55500),
       ($1, 'ord-1011', 'cust-karachi-foods', DATE '2026-07-09', 'completed', 39200),
       ($1, 'ord-1012', 'cust-faisalabad-textiles', DATE '2026-07-27', 'completed', 53400),
       ($1, 'ord-1013', 'cust-multan-traders', DATE '2026-08-18', 'completed', 24000),
       ($1, 'ord-1014', 'cust-isb-pharma', DATE '2026-09-05', 'completed', 38000),
       ($1, 'ord-1015', 'cust-clifton-grocers', DATE '2026-09-21', 'completed', 46500),
       ($1, 'ord-1016', 'cust-lahore-mart', DATE '2026-10-12', 'completed', 24500),
       ($1, 'ord-1017', 'cust-faisalabad-textiles', DATE '2026-10-29', 'completed', 74000),
       ($1, 'ord-1018', 'cust-karachi-foods', DATE '2026-11-16', 'completed', 80300)
     ON CONFLICT (org_id, order_id) DO NOTHING`,
    [orgId],
  );

  await tx.query(
    `INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price_cents)
     VALUES
       ($1, 'ord-1001', 1, 'prod-scanner', 4, 4500),
       ($1, 'ord-1001', 2, 'prod-labels', 10, 1200),
       ($1, 'ord-1002', 1, 'prod-printer', 2, 18500),
       ($1, 'ord-1003', 1, 'prod-printer', 1, 18500),
       ($1, 'ord-1003', 2, 'prod-labels', 3, 1200),
       ($1, 'ord-1004', 1, 'prod-sensor', 5, 8900),
       ($1, 'ord-1005', 1, 'prod-scale', 1, 32000),
       ($1, 'ord-1005', 2, 'prod-scanner', 3, 4500),
       ($1, 'ord-1006', 1, 'prod-receipt-printer', 3, 14200),
       ($1, 'ord-1007', 1, 'prod-scale', 2, 32000),
       ($1, 'ord-1008', 1, 'prod-scanner', 6, 4500),
       ($1, 'ord-1009', 1, 'prod-receipt-printer', 1, 14200),
       ($1, 'ord-1009', 2, 'prod-drawer', 2, 9500),
       ($1, 'ord-1010', 1, 'prod-printer', 3, 18500),
       ($1, 'ord-1011', 1, 'prod-scanner', 8, 4900),
       ($1, 'ord-1012', 1, 'prod-sensor', 6, 8900),
       ($1, 'ord-1013', 1, 'prod-labels', 20, 1200),
       ($1, 'ord-1014', 1, 'prod-drawer', 4, 9500),
       ($1, 'ord-1015', 1, 'prod-rfid-kit', 3, 15500),
       ($1, 'ord-1016', 1, 'prod-scanner', 5, 4900),
       ($1, 'ord-1017', 1, 'prod-printer', 4, 18500),
       ($1, 'ord-1018', 1, 'prod-sensor', 7, 8900),
       ($1, 'ord-1018', 2, 'prod-labels', 15, 1200)
     ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
    [orgId],
  );
}
