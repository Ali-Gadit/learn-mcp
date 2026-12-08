import { Client } from "pg";
import { withObservedSpan } from "./observability.ts";
import { shortOrgTag, type TenantContext } from "./tenant.ts";

export interface HyperdriveBindings {
  HYPERDRIVE: Hyperdrive;
}

/**
 * Resolves the tenant's pooled Postgres connection string via Hyperdrive (query caching disabled).
 */
export function resolveHyperdriveConnectionString(
  bindings: HyperdriveBindings,
  _tenant?: Pick<TenantContext, "orgId">,
): string {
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
 * `set_config('app.tenant_id', $1, true)` under Forced RLS.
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
 * Enters the tenant Postgres transaction, ensures tenant/settings rows exist,
 * and runs caller logic strictly inside Forced RLS.
 */
export async function forResolvedTenant<T>(
  bindings: HyperdriveBindings,
  tenant: Pick<TenantContext, "orgId">,
  fn: (tx: Client) => Promise<T>,
): Promise<T> {
  return withObservedSpan(
    "db.forResolvedTenant",
    {
      orgId: tenant.orgId,
      tier: "shared",
      dbBinding: "HYPERDRIVE",
    },
    async () => {
      const conn = resolveHyperdriveConnectionString(bindings, tenant);
      return forTenant(conn, tenant, async (tx) => {
        await tx.query(
          `INSERT INTO public.tenants (org_id, tier, database_binding)
           VALUES ($1, 'shared', 'HYPERDRIVE')
           ON CONFLICT (org_id) DO NOTHING`,
          [tenant.orgId],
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
  tier: "shared";
  dbBinding: "HYPERDRIVE";
}

export interface BillingSubscriptionTarget {
  orgId: string;
  planId: "free" | "pro" | "team";
  subscriptionStatus: string;
  tier: "shared";
  dbBinding: "HYPERDRIVE";
}

export async function resolveBillingCheckoutTarget(
  bindings: HyperdriveBindings,
  sessionId: string,
): Promise<BillingCheckoutTarget | null> {
  const conn = bindings.HYPERDRIVE?.connectionString;
  if (!conn) return null;

  return withPgClient(conn, async (client) => {
    const res = await client.query<{
      org_id: string;
      target_plan_id: "free" | "pro" | "team";
      session_status: string;
    }>(
      `SELECT org_id, target_plan_id, session_status
       FROM public.resolve_billing_checkout_session($1)`,
      [sessionId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      orgId: row.org_id,
      targetPlanId: row.target_plan_id,
      sessionStatus: row.session_status,
      tier: "shared",
      dbBinding: "HYPERDRIVE",
    };
  });
}

export async function resolveBillingSubscriptionTarget(
  bindings: HyperdriveBindings,
  stripeSubscriptionId: string,
): Promise<BillingSubscriptionTarget | null> {
  const conn = bindings.HYPERDRIVE?.connectionString;
  if (!conn) return null;

  return withPgClient(conn, async (client) => {
    const res = await client.query<{
      org_id: string;
      plan_id: "free" | "pro" | "team";
      subscription_status: string;
    }>(
      `SELECT org_id, plan_id, subscription_status
       FROM public.resolve_billing_subscription_org($1)`,
      [stripeSubscriptionId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      orgId: row.org_id,
      planId: row.plan_id,
      subscriptionStatus: row.subscription_status,
      tier: "shared",
      dbBinding: "HYPERDRIVE",
    };
  });
}

/**
 * Idempotently populates starter Stockroom Inventory data strictly scoped to the caller's org_id.
 */
export async function ensureTenantStarterData(
  tx: Client,
  orgId: string,
): Promise<void> {
  await tx.query(
    `INSERT INTO public.tenants (org_id, tier, database_binding)
     VALUES ($1, 'shared', 'HYPERDRIVE')
     ON CONFLICT (org_id) DO NOTHING`,
    [orgId],
  );

  await tx.query(
    `INSERT INTO public.company_settings (org_id, currency, default_low_stock_threshold, large_adjustment_threshold)
     VALUES ($1, 'USD', 15, 50)
     ON CONFLICT (org_id) DO NOTHING`,
    [orgId],
  );

  const existing = await tx.query<{ found: number }>(
    "SELECT 1 AS found FROM public.suppliers WHERE org_id = $1 LIMIT 1",
    [orgId],
  );
  if (existing.rows.length > 0) {
    return;
  }

  const slug = shortOrgTag(orgId);
  const supAcme = `sup-${slug}-acme`;
  const supIndus = `sup-${slug}-indus`;
  const prodRice = `prod-${slug}-rice`;
  const prodOil = `prod-${slug}-oil`;
  const prodYogurt = `prod-${slug}-yogurt`;
  const prodCardamom = `prod-${slug}-cardamom`;
  const poInit = `po-${slug}-1001`;

  await tx.query(
    `INSERT INTO public.suppliers (supplier_id, org_id, name, contact_email, lead_time_days, payment_terms, notes)
     VALUES
       ($2, $1, 'Acme Cold-Chain Foods', 'orders@acmecold.example', 4, 'Net 30', 'Inspect chilled seals upon arrival; 48h damaged-crate claim window.'),
       ($3, $1, 'Indus Grain & Spice Mills', 'supply@indusmills.example', 6, 'Net 15', 'Minimum order 20 bags per SKU; moisture check mandatory.')
     ON CONFLICT (supplier_id) DO NOTHING`,
    [orgId, supAcme, supIndus],
  );

  await tx.query(
    `INSERT INTO public.products (product_id, org_id, sku, name, category, primary_supplier_id, unit_cost_cents, stock_on_hand, reorder_point, reorder_quantity, unit)
     VALUES
       ($2, $1, 'STK-GRN-101', 'Saffron Basmati Rice (5kg)', 'Dry Goods', $7, 1850, 9, 20, 40, 'bags'),
       ($3, $1, 'STK-OIL-204', 'Cold-Pressed Olive Oil (1L)', 'Pantry Oils', $6, 1240, 42, 18, 36, 'bottles'),
       ($4, $1, 'STK-CLD-301', 'Probiotic Greek Yogurt Case (12ct)', 'Cold Chain', $6, 2600, 6, 15, 25, 'cases'),
       ($5, $1, 'STK-SPC-408', 'Green Cardamom Whole (1kg)', 'Spices', $7, 3400, 28, 10, 15, 'pouches')
     ON CONFLICT (product_id) DO NOTHING`,
    [orgId, prodRice, prodOil, prodYogurt, prodCardamom, supAcme, supIndus],
  );

  await tx.query(
    `INSERT INTO public.stock_movements (movement_id, org_id, product_id, delta, reason, reference_id, note, recorded_by_user_id)
     VALUES
       ($2, $1, $6, 9, 'initial_seed', 'seed-init', 'Opening cycle count', 'system'),
       ($3, $1, $7, 42, 'initial_seed', 'seed-init', 'Opening cycle count', 'system'),
       ($4, $1, $8, 6, 'initial_seed', 'seed-init', 'Opening cold-room count', 'system'),
       ($5, $1, $9, 28, 'initial_seed', 'seed-init', 'Opening spice rack count', 'system')
     ON CONFLICT (movement_id) DO NOTHING`,
    [
      orgId,
      `mov-${slug}-1`,
      `mov-${slug}-2`,
      `mov-${slug}-3`,
      `mov-${slug}-4`,
      prodRice,
      prodOil,
      prodYogurt,
      prodCardamom,
    ],
  );

  await tx.query(
    `INSERT INTO public.purchase_orders (po_id, org_id, supplier_id, status, total_cents, requested_by_user_id, notes)
     VALUES ($2, $1, $3, 'pending_approval', 74000, 'system-seed', 'Starter basmati reorder waiting manager sign-off')
     ON CONFLICT (po_id) DO NOTHING`,
    [orgId, poInit, supIndus],
  );

  await tx.query(
    `INSERT INTO public.purchase_order_items (item_id, org_id, po_id, product_id, quantity, unit_cost_cents, received_quantity)
     VALUES ($2, $1, $3, $4, 40, 1850, 0)
     ON CONFLICT (item_id) DO NOTHING`,
    [orgId, `poi-${slug}-1`, poInit, prodRice],
  );
}
