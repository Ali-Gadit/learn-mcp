https://learn-mcp-step-05.codeverseinnovation.workers.dev/mcp

## Step 05 — Relational Databases and Normal Forms with Neon

### Architecture Summary
- **Auth vs Business Data Separation**: Cloudflare D1 (`AUTH_DB`) remains dedicated strictly to Better Auth sign-in, sessions, JWKS, and company organizations/memberships. All business sales history moved to **Neon Postgres** (`step-05` branch in production, `dev` branch locally), and the Step 02–04 KV `NOTES` binding and notes tools were retired.
- **Workers Connection Pattern (`src/db.ts`)**: Uses `node-postgres` (`pg` `Client`) per request, attaches an `error` listener before calling `connect()` so dropped connections never crash the Worker isolate, and closes cleanly in `finally`.
- **Fixed Parameterized Read-Only Tools (`src/sales.ts`, `src/index.ts`)**:
  - `describe_schema`: Returns compact schema structure (schemas, tables, columns, PKs, FKs, and normalization stages) without sample rows.
  - `answer_business_question`: Enum of 10 named Stockroom queries (`monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `orders_by_city`, `average_order_value`, `repeat_customers`, `historical_price_impact`, `monthly_order_volume`, `customer_order_summary`), parameterized exclusively with `org_id = $1` from `getTenantContext()`.
  - `compare_designs`: Side-by-side comparison of `staging.flat_sales` against the 3NF schema (`customer_city_mismatch`, `multi_product_cells`, `price_history_vs_catalog`, `delete_anomaly_risk`).

---

### Normalization Walkthrough: Messy Spreadsheet to 3NF

#### 0. Staging Spreadsheet (`staging.flat_sales`, `001_staging_flat_sales.sql`)
One flat row per spreadsheet line repeats customer details (`customer_name`, `customer_email`, `customer_city`) and product details (`products_list`, `category_name`, `unit_price_cents`). This causes three classic anomalies:
- **Update anomaly:** Customer `Karachi Foods` moved warehouses mid-year; earlier rows hold `Karachi` while later rows hold `Lahore`, making city-level totals inconsistent.
- **1NF violation:** Orders `ord-1003` and `ord-1009` pack multiple comma-separated products into one `products_list` cell (`Thermal Label Printer, Barcode Label Roll (500pk)`), corrupting SKU unit totals.
- **Delete anomaly:** `RFID Tag Starter Kit` only appears in `ord-1015`; deleting that single order erases all record of the product and its price.

#### 1. First Normal Form (`staging.sales_1nf`, `002_1nf.sql`)
- **Rule:** Every column holds one atomic value (no comma-separated product lists) and every row has a primary key.
- **Columns split/normalized:** Multi-product rows in `ord-1003` and `ord-1009` are split into atomic line items identified by `(org_id, order_id, line_number)`.

#### 2. Second Normal Form (`003_2nf_3nf.sql`)
- **Rule:** In tables with a composite key `(org_id, order_id, line_number)`, every non-key attribute must depend on the **whole** key, not just part of it.
- **Columns moved out:**
  - `customer_name`, `customer_email`, `customer_city` depend only on `(org_id, customer_id)` -> moved to `customers`.
  - `order_date` depends only on `(org_id, order_id)` -> moved to `orders`.
  - `product_name`, `current_price_cents` depend only on `(org_id, product_id)` -> moved to `products`.

#### 3. Third Normal Form + Multi-Tenant Composite Keys (`003_2nf_3nf.sql`)
- **Rule:** No non-key column may depend on another non-key column (removing transitive dependencies).
- **Columns moved out:** `category_name` and `category_description` depend on `category_id` rather than `product_id`, so they move to `categories`.
- **Deliberate copy preserved (`unit_price_cents` on `order_items`):** Kept intentionally on each order line because historical revenue must preserve the exact checkout price ($45.00 in H1 orders) even after `products.current_price_cents` rises ($49.00).
- **Multi-Tenant Composite Keys:** Every business table starts its primary key with `org_id` and every foreign key includes `org_id` (for example `FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)`), preventing cross-company links at the database level.

---

### Entity-Relationship Diagram

```mermaid
erDiagram
    customers ||--o{ orders : places
    orders ||--|{ order_items : contains
    products ||--o{ order_items : sold_on
    categories ||--o{ products : classifies

    customers {
        text org_id PK
        text customer_id PK
        text name
        text email
        text city
    }
    categories {
        text org_id PK
        text category_id PK
        text name
        text description
    }
    products {
        text org_id PK
        text product_id PK
        text category_id FK
        text sku
        text name
        int current_price_cents
    }
    orders {
        text org_id PK
        text order_id PK
        text customer_id FK
        date order_date
        text status
        int total_cents
    }
    order_items {
        text org_id PK
        text order_id PK
        int line_number PK
        text product_id FK
        int quantity
        int unit_price_cents
    }
```

---

### Verification & How to Run Migrations
- Apply numbered SQL migrations (`db/migrate.ts`) to dev (`DATABASE_URL`) or Step 05 branch (`NEON_PROD_DATABASE_URL`):
  - `npm run db:migrate` / `npm run db:migrate:prod`
  - `npm run db:seed -- <org_id>` (copies `'demo'` company data into a specific company; the server also idempotently initializes `'demo'` sales data for newly signed-up companies on first read).
- `npx tsc`: 0 errors (`src/`, `db/`, `test/`).
- `vitest run` (`@cloudflare/vitest-plugin` against real Neon Postgres `dev` branch): 2/2 test suites passed (unauthenticated `401` + `/health`, `describe_schema`, all 10 business questions, all 4 flat-vs-3NF design comparisons, composite `(org_id, customer_id)` foreign key rejection, and strict cross-org tenant isolation).

### Reflection
- **What I learned:** How moving from KV documents to Neon Postgres with strict 1NF–3NF normalization, composite `(org_id, ...)` foreign keys, and fixed parameterized SQL tools eliminates spreadsheet anomalies while intentionally keeping point-in-time `unit_price_cents` snapshots on `order_items`.
- **What was hard and how I got past it:** Pre-bundling CommonJS `pg` inside Vitest 4 + `@cloudflare/vitest-plugin` required configuring `deps.optimizer.ssr` with `rolldownOptions.external` for Node built-ins, and keeping `createBetterAuth` instantiation behind early `/health`/`/login`/`/consent` routes avoided leaving an unawaited D1 initialization promise inside Vitest's `exports.default.fetch`.
- **What I will learn next on my own:** How to move Step 06 to Cloudflare Hyperdrive connection pooling with transactional writes (`create_order`) and Postgres `FORCE ROW LEVEL SECURITY` (`NOBYPASSRLS`) so even raw queries without a `WHERE` clause cannot leak across companies.
