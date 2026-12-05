import { Client } from "pg";

/**
 * Creates a request-scoped Postgres client and always attaches an error listener
 * before connecting so dropped connections log cleanly instead of crashing the Worker.
 */
export async function withPgClient<T>(
  connectionString: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  if (!connectionString) {
    throw new Error("Missing DATABASE_URL secret for Neon Postgres.");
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
 * Copies the 'demo' company dataset (both normalized 3NF tables and staging.flat_sales)
 * into the target orgId so any signed-in Stockroom workspace starts with realistic data.
 */
export async function copyDemoSalesToOrg(
  client: Client,
  targetOrgId: string,
): Promise<void> {
  if (!targetOrgId || targetOrgId === "demo") {
    return;
  }

  const existing = await client.query<{ found: number }>(
    "SELECT 1 AS found FROM orders WHERE org_id = $1 LIMIT 1",
    [targetOrgId],
  );
  if (existing.rows.length > 0) {
    return;
  }

  await client.query("BEGIN");
  try {
    await client.query(
      `INSERT INTO categories (org_id, category_id, name, description)
       SELECT $1, category_id, name, description
       FROM categories WHERE org_id = 'demo'
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [targetOrgId],
    );

    await client.query(
      `INSERT INTO customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city
       FROM customers WHERE org_id = 'demo'
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [targetOrgId],
    );

    await client.query(
      `INSERT INTO products (org_id, product_id, category_id, sku, name, current_price_cents, active)
       SELECT $1, product_id, category_id, sku, name, current_price_cents, active
       FROM products WHERE org_id = 'demo'
       ON CONFLICT (org_id, product_id) DO NOTHING`,
      [targetOrgId],
    );

    await client.query(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date, status, total_cents)
       SELECT $1, order_id, customer_id, order_date, status, total_cents
       FROM orders WHERE org_id = 'demo'
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [targetOrgId],
    );

    await client.query(
      `INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price_cents)
       SELECT $1, order_id, line_number, product_id, quantity, unit_price_cents
       FROM order_items WHERE org_id = 'demo'
       ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
      [targetOrgId],
    );

    await client.query(
      `INSERT INTO staging.flat_sales (
         org_id, order_id, order_date, customer_id, customer_name, customer_email,
         customer_city, products_list, product_ids_list, category_name,
         unit_price_cents, quantity, row_total_cents
       )
       SELECT
         $1, order_id, order_date, customer_id, customer_name, customer_email,
         customer_city, products_list, product_ids_list, category_name,
         unit_price_cents, quantity, row_total_cents
       FROM staging.flat_sales
       WHERE org_id = 'demo'
         AND NOT EXISTS (SELECT 1 FROM staging.flat_sales s WHERE s.org_id = $1 LIMIT 1)`,
      [targetOrgId],
    );

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}
