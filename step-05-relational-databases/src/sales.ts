import type { Client } from "pg";
import { z } from "zod";
import { copyDemoSalesToOrg } from "./db";

export const BusinessQuestionSchema = z.enum([
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "orders_by_city",
  "average_order_value",
  "repeat_customers",
  "historical_price_impact",
  "monthly_order_volume",
  "customer_order_summary",
]);

export type BusinessQuestion = z.infer<typeof BusinessQuestionSchema>;

export const DesignComparisonTypeSchema = z.enum([
  "customer_city_mismatch",
  "multi_product_cells",
  "price_history_vs_catalog",
  "delete_anomaly_risk",
]);

export type DesignComparisonType = z.infer<typeof DesignComparisonTypeSchema>;

export interface SchemaColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
}

export interface SchemaTableInfo {
  schema: string;
  table: string;
  normalFormStage: string;
  columns: SchemaColumnInfo[];
  primaryKey: string[];
  foreignKeys: Array<{
    columns: string[];
    referencesTable: string;
    referencesColumns: string[];
  }>;
}

const STAGE_NOTES: Record<string, string> = {
  "staging.flat_sales":
    "Unnormalized spreadsheet import (violates 1NF/2NF/3NF; exhibits update, insert, and delete anomalies)",
  "staging.sales_1nf":
    "1NF intermediate (atomic single-product cells and composite primary key, still has 2NF/3NF partial dependencies)",
  "public.customers":
    "3NF entity table (one row per customer per company; resolves city/email update anomalies)",
  "public.categories":
    "3NF lookup table (removes transitive dependency of category description on product_id)",
  "public.products":
    "3NF catalog table (prevents delete anomaly when a product has few or zero orders)",
  "public.orders":
    "3NF order header table (composite FK to customers with org_id)",
  "public.order_items":
    "3NF order line table (intentionally preserves historical sale unit_price_cents)",
};

export async function describeSalesSchema(client: Client): Promise<{
  tables: SchemaTableInfo[];
}> {
  const colRes = await client.query<{
    table_schema: string;
    table_name: string;
    column_name: string;
    data_type: string;
    is_nullable: string;
  }>(
    `SELECT table_schema, table_name, column_name, data_type, is_nullable
     FROM information_schema.columns
     WHERE table_schema IN ('public', 'staging')
       AND table_name <> 'schema_migrations'
     ORDER BY table_schema, table_name, ordinal_position`,
  );

  const pkRes = await client.query<{
    table_schema: string;
    table_name: string;
    column_name: string;
  }>(
    `SELECT tc.table_schema, tc.table_name, kcu.column_name
     FROM information_schema.table_constraints tc
     JOIN information_schema.key_column_usage kcu
       ON tc.constraint_schema = kcu.constraint_schema
      AND tc.constraint_name = kcu.constraint_name
     WHERE tc.table_schema IN ('public', 'staging')
       AND tc.table_name <> 'schema_migrations'
       AND tc.constraint_type = 'PRIMARY KEY'
     ORDER BY tc.table_schema, tc.table_name, kcu.ordinal_position`,
  );

  const fkRes = await client.query<{
    table_schema: string;
    table_name: string;
    constraint_name: string;
    column_name: string;
    ref_table: string;
    ref_column: string;
  }>(
    `SELECT
       tc.table_schema,
       tc.table_name,
       tc.constraint_name,
       kcu.column_name,
       ccu.table_schema || '.' || ccu.table_name AS ref_table,
       ccu.column_name AS ref_column
     FROM information_schema.table_constraints tc
     JOIN information_schema.key_column_usage kcu
       ON tc.constraint_schema = kcu.constraint_schema
      AND tc.constraint_name = kcu.constraint_name
     JOIN information_schema.constraint_column_usage ccu
       ON tc.constraint_schema = ccu.constraint_schema
      AND tc.constraint_name = ccu.constraint_name
     WHERE tc.table_schema IN ('public', 'staging')
       AND tc.constraint_type = 'FOREIGN KEY'
     ORDER BY tc.table_schema, tc.table_name, tc.constraint_name, kcu.ordinal_position`,
  );

  const tableMap = new Map<string, SchemaTableInfo>();
  for (const row of colRes.rows) {
    const key = `${row.table_schema}.${row.table_name}`;
    let entry = tableMap.get(key);
    if (!entry) {
      entry = {
        schema: row.table_schema,
        table: row.table_name,
        normalFormStage: STAGE_NOTES[key] ?? "Table",
        columns: [],
        primaryKey: [],
        foreignKeys: [],
      };
      tableMap.set(key, entry);
    }
    entry.columns.push({
      name: row.column_name,
      dataType: row.data_type,
      nullable: row.is_nullable === "YES",
    });
  }

  for (const pk of pkRes.rows) {
    const entry = tableMap.get(`${pk.table_schema}.${pk.table_name}`);
    if (entry) {
      entry.primaryKey.push(pk.column_name);
    }
  }

  const fkGroups = new Map<
    string,
    {
      tableKey: string;
      columns: string[];
      referencesTable: string;
      referencesColumns: string[];
    }
  >();
  for (const fk of fkRes.rows) {
    const groupKey = `${fk.table_schema}.${fk.table_name}:${fk.constraint_name}`;
    let grp = fkGroups.get(groupKey);
    if (!grp) {
      grp = {
        tableKey: `${fk.table_schema}.${fk.table_name}`,
        columns: [],
        referencesTable: fk.ref_table,
        referencesColumns: [],
      };
      fkGroups.set(groupKey, grp);
    }
    if (!grp.columns.includes(fk.column_name)) {
      grp.columns.push(fk.column_name);
    }
    if (!grp.referencesColumns.includes(fk.ref_column)) {
      grp.referencesColumns.push(fk.ref_column);
    }
  }

  for (const grp of fkGroups.values()) {
    const entry = tableMap.get(grp.tableKey);
    if (entry) {
      entry.foreignKeys.push({
        columns: grp.columns,
        referencesTable: grp.referencesTable,
        referencesColumns: grp.referencesColumns,
      });
    }
  }

  return { tables: Array.from(tableMap.values()) };
}

export async function answerBusinessQuestion(
  client: Client,
  orgId: string,
  question: BusinessQuestion,
): Promise<{
  question: BusinessQuestion;
  summary: string;
  rows: Array<Record<string, string | number | boolean | null>>;
}> {
  await copyDemoSalesToOrg(client, orgId);

  switch (question) {
    case "monthly_revenue": {
      const res = await client.query<Record<string, string | number>>(
        `SELECT TO_CHAR(order_date, 'YYYY-MM') AS month,
                COUNT(*)::int AS order_count,
                SUM(total_cents)::int AS revenue_cents
         FROM orders
         WHERE org_id = $1 AND status <> 'cancelled'
         GROUP BY 1
         ORDER BY 1 ASC`,
        [orgId],
      );
      return {
        question,
        summary: `Monthly revenue across ${res.rows.length} active months for your company.`,
        rows: res.rows,
      };
    }

    case "top_products": {
      const res = await client.query<Record<string, string | number>>(
        `SELECT p.product_id,
                p.name AS product_name,
                c.name AS category_name,
                SUM(oi.quantity)::int AS units_sold,
                SUM(oi.quantity * oi.unit_price_cents)::int AS revenue_cents
         FROM order_items oi
         JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
         WHERE oi.org_id = $1 AND o.status <> 'cancelled'
         GROUP BY p.product_id, p.name, c.name
         ORDER BY revenue_cents DESC`,
        [orgId],
      );
      return {
        question,
        summary: `Products ranked by total revenue across ${res.rows.length} catalog SKUs.`,
        rows: res.rows,
      };
    }

    case "best_customers": {
      const res = await client.query<Record<string, string | number>>(
        `SELECT cu.customer_id,
                cu.name AS customer_name,
                cu.city,
                COUNT(o.order_id)::int AS order_count,
                SUM(o.total_cents)::int AS total_spend_cents
         FROM customers cu
         JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
         WHERE cu.org_id = $1 AND o.status <> 'cancelled'
         GROUP BY cu.customer_id, cu.name, cu.city
         ORDER BY total_spend_cents DESC`,
        [orgId],
      );
      return {
        question,
        summary: `Customers ranked by total spend (${res.rows.length} accounts).`,
        rows: res.rows,
      };
    }

    case "revenue_by_category": {
      const res = await client.query<Record<string, string | number>>(
        `SELECT cat.name AS category_name,
                SUM(oi.quantity)::int AS units_sold,
                SUM(oi.quantity * oi.unit_price_cents)::int AS revenue_cents
         FROM order_items oi
         JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         JOIN categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
         WHERE oi.org_id = $1 AND o.status <> 'cancelled'
         GROUP BY cat.name
         ORDER BY revenue_cents DESC`,
        [orgId],
      );
      return {
        question,
        summary: `Revenue breakdown across ${res.rows.length} product categories.`,
        rows: res.rows,
      };
    }

    case "orders_by_city": {
      const res = await client.query<Record<string, string | number>>(
        `SELECT cu.city,
                COUNT(DISTINCT cu.customer_id)::int AS customer_count,
                COUNT(o.order_id)::int AS order_count,
                SUM(o.total_cents)::int AS revenue_cents
         FROM customers cu
         JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
         WHERE cu.org_id = $1 AND o.status <> 'cancelled'
         GROUP BY cu.city
         ORDER BY revenue_cents DESC`,
        [orgId],
      );
      return {
        question,
        summary: `Orders and revenue grouped by each customer's single canonical city in 3NF.`,
        rows: res.rows,
      };
    }

    case "average_order_value": {
      const res = await client.query<Record<string, string | number>>(
        `SELECT COUNT(*)::int AS total_orders,
                SUM(total_cents)::int AS total_revenue_cents,
                ROUND(AVG(total_cents))::int AS avg_order_value_cents,
                MIN(total_cents)::int AS min_order_cents,
                MAX(total_cents)::int AS max_order_cents
         FROM orders
         WHERE org_id = $1 AND status <> 'cancelled'`,
        [orgId],
      );
      return {
        question,
        summary: "Overall order count, total revenue, and average order value (in cents).",
        rows: res.rows,
      };
    }

    case "repeat_customers": {
      const res = await client.query<Record<string, string | number>>(
        `SELECT cu.customer_id,
                cu.name AS customer_name,
                cu.city,
                COUNT(o.order_id)::int AS order_count,
                MIN(o.order_date)::text AS first_order,
                MAX(o.order_date)::text AS last_order
         FROM customers cu
         JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
         WHERE cu.org_id = $1 AND o.status <> 'cancelled'
         GROUP BY cu.customer_id, cu.name, cu.city
         HAVING COUNT(o.order_id) > 1
         ORDER BY order_count DESC, cu.name ASC`,
        [orgId],
      );
      return {
        question,
        summary: `Customers with multiple orders (${res.rows.length} repeat buyers).`,
        rows: res.rows,
      };
    }

    case "historical_price_impact": {
      const res = await client.query<Record<string, string | number>>(
        `SELECT p.name AS product_name,
                p.current_price_cents,
                oi.unit_price_cents AS sold_unit_price_cents,
                COUNT(*)::int AS order_line_count,
                SUM(oi.quantity)::int AS units_sold,
                SUM(oi.quantity * oi.unit_price_cents)::int AS actual_historical_revenue_cents,
                SUM(oi.quantity * p.current_price_cents)::int AS if_revalued_at_current_price_cents
         FROM order_items oi
         JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         WHERE oi.org_id = $1
           AND oi.unit_price_cents <> p.current_price_cents
         GROUP BY p.name, p.current_price_cents, oi.unit_price_cents`,
        [orgId],
      );
      return {
        question,
        summary:
          "Shows why order_items intentionally preserves unit_price_cents: H1 orders keep their actual $45.00 sale price even after the catalog price became $49.00.",
        rows: res.rows,
      };
    }

    case "monthly_order_volume": {
      const res = await client.query<Record<string, string | number>>(
        `SELECT TO_CHAR(o.order_date, 'YYYY-MM') AS month,
                COUNT(DISTINCT o.order_id)::int AS order_count,
                SUM(oi.quantity)::int AS total_units
         FROM orders o
         JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1 AND o.status <> 'cancelled'
         GROUP BY 1
         ORDER BY 1 ASC`,
        [orgId],
      );
      return {
        question,
        summary: "Monthly order and unit volume across the 12-month period.",
        rows: res.rows,
      };
    }

    case "customer_order_summary": {
      const res = await client.query<Record<string, string | number>>(
        `SELECT o.order_id,
                o.order_date::text AS order_date,
                cu.name AS customer_name,
                cu.city,
                COUNT(oi.line_number)::int AS line_count,
                o.total_cents
         FROM orders o
         JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
         JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
         GROUP BY o.order_id, o.order_date, cu.name, cu.city, o.total_cents
         ORDER BY o.order_date DESC`,
        [orgId],
      );
      return {
        question,
        summary: `Recent normalized orders (${res.rows.length} orders) with customer and line-item counts.`,
        rows: res.rows,
      };
    }
  }
}

export async function compareDesigns(
  client: Client,
  orgId: string,
  comparison: DesignComparisonType,
): Promise<{
  comparison: DesignComparisonType;
  normalFormRule: string;
  flatSpreadsheetRows: Array<Record<string, string | number | null>>;
  normalized3nfRows: Array<Record<string, string | number | null>>;
  explanation: string;
}> {
  await copyDemoSalesToOrg(client, orgId);

  switch (comparison) {
    case "customer_city_mismatch": {
      const flatRes = await client.query<Record<string, string | number | null>>(
        `SELECT customer_id, customer_name, customer_city,
                COUNT(*)::int AS flat_row_count,
                SUM(row_total_cents)::int AS flat_revenue_cents
         FROM staging.flat_sales
         WHERE org_id = $1 AND customer_id = 'cust-karachi-foods'
         GROUP BY customer_id, customer_name, customer_city
         ORDER BY customer_city`,
        [orgId],
      );

      const normRes = await client.query<Record<string, string | number | null>>(
        `SELECT cu.customer_id, cu.name AS customer_name, cu.city AS canonical_city,
                COUNT(o.order_id)::int AS order_count,
                SUM(o.total_cents)::int AS normalized_revenue_cents
         FROM customers cu
         JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
         WHERE cu.org_id = $1 AND cu.customer_id = 'cust-karachi-foods'
         GROUP BY cu.customer_id, cu.name, cu.city`,
        [orgId],
      );

      return {
        comparison,
        normalFormRule: "2NF / Update Anomaly",
        flatSpreadsheetRows: flatRes.rows,
        normalized3nfRows: normRes.rows,
        explanation:
          "In staging.flat_sales, Karachi Foods appears under BOTH 'Karachi' (old rows) and 'Lahore' (new rows) because the customer's city is repeated on every row. Moving customer attributes to public.customers keeps one canonical city ('Lahore') in one place.",
      };
    }

    case "multi_product_cells": {
      const flatRes = await client.query<Record<string, string | number | null>>(
        `SELECT order_id, order_date::text AS order_date, products_list,
                unit_price_cents, quantity, row_total_cents
         FROM staging.flat_sales
         WHERE org_id = $1 AND POSITION(',' IN products_list) > 0
         ORDER BY order_id`,
        [orgId],
      );

      const normRes = await client.query<Record<string, string | number | null>>(
        `SELECT oi.order_id, oi.line_number, p.name AS product_name,
                oi.unit_price_cents, oi.quantity,
                (oi.unit_price_cents * oi.quantity)::int AS line_total_cents
         FROM order_items oi
         JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         WHERE oi.org_id = $1 AND oi.order_id IN ('ord-1003', 'ord-1009')
         ORDER BY oi.order_id, oi.line_number`,
        [orgId],
      );

      return {
        comparison,
        normalFormRule: "1NF / Atomic Values",
        flatSpreadsheetRows: flatRes.rows,
        normalized3nfRows: normRes.rows,
        explanation:
          "Orders ord-1003 and ord-1009 store multiple comma-separated products in a single cell in staging.flat_sales, making per-product unit counts and totals wrong. 1NF and order_items split each product onto its own row keyed by (org_id, order_id, line_number).",
      };
    }

    case "price_history_vs_catalog": {
      const flatRes = await client.query<Record<string, string | number | null>>(
        `SELECT order_id, order_date::text AS order_date, products_list AS product_name,
                unit_price_cents
         FROM staging.flat_sales
         WHERE org_id = $1 AND product_ids_list = 'prod-scanner'
         ORDER BY order_date`,
        [orgId],
      );

      const normRes = await client.query<Record<string, string | number | null>>(
        `SELECT o.order_id, o.order_date::text AS order_date, p.name AS product_name,
                p.current_price_cents, oi.unit_price_cents AS sold_unit_price_cents
         FROM order_items oi
         JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         WHERE oi.org_id = $1 AND oi.product_id = 'prod-scanner'
         ORDER BY o.order_date`,
        [orgId],
      );

      return {
        comparison,
        normalFormRule: "Intentional Copy (unit_price_cents) vs 3NF Catalog",
        flatSpreadsheetRows: flatRes.rows,
        normalized3nfRows: normRes.rows,
        explanation:
          "staging.flat_sales mixes past transaction prices (4500) and new prices (4900) with no single source of truth for current catalog pricing. The 3NF design stores the canonical current price in products.current_price_cents (4900) while intentionally keeping unit_price_cents on order_items so historical revenue stays accurate.",
      };
    }

    case "delete_anomaly_risk": {
      const flatRes = await client.query<Record<string, string | number | null>>(
        `SELECT order_id, products_list AS product_name, category_name, unit_price_cents
         FROM staging.flat_sales
         WHERE org_id = $1 AND product_ids_list = 'prod-rfid-kit'`,
        [orgId],
      );

      const normRes = await client.query<Record<string, string | number | null>>(
        `SELECT p.product_id, p.sku, p.name AS product_name,
                c.name AS category_name, p.current_price_cents,
                COUNT(oi.order_id)::int AS referencing_orders
         FROM products p
         JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
         LEFT JOIN order_items oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
         WHERE p.org_id = $1 AND p.product_id = 'prod-rfid-kit'
         GROUP BY p.product_id, p.sku, p.name, c.name, p.current_price_cents`,
        [orgId],
      );

      return {
        comparison,
        normalFormRule: "2NF / Delete Anomaly",
        flatSpreadsheetRows: flatRes.rows,
        normalized3nfRows: normRes.rows,
        explanation:
          "In staging.flat_sales, deleting ord-1015 would erase every trace of RFID Tag Starter Kit (its name, category, and price). Separating public.products and public.categories means an order can be cancelled or deleted without losing catalog records.",
      };
    }
  }
}
