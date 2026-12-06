import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "pg";

function loadLocalVars(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of [".dev.vars", ".env"]) {
    const varsPath = resolve(process.cwd(), name);
    if (!existsSync(varsPath)) continue;
    for (const rawLine of readFileSync(varsPath, "utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }
  }
  return out;
}

function escapeSqlLiteral(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

async function ensureDatabaseExists(
  adminUri: string,
  targetUri: string,
): Promise<void> {
  const targetUrl = new URL(targetUri);
  const dbName = targetUrl.pathname.replace(/^\//, "");
  if (!dbName || dbName === "neondb") return;

  const client = new Client({ connectionString: adminUri });
  client.on("error", () => {});
  await client.connect();
  try {
    const check = await client.query<{ exists: number }>(
      "SELECT 1 AS exists FROM pg_database WHERE datname = $1",
      [dbName],
    );
    if (check.rows.length === 0) {
      await client.query(`CREATE DATABASE "${dbName.replace(/"/g, "")}"`);
      console.log(`[created] database ${dbName}`);
    }
  } finally {
    await client.end();
  }
}

async function migrateTarget(
  label: string,
  connectionString: string,
  rolePassword?: string,
): Promise<void> {
  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error(`[${label}] Postgres client error:`, err.message);
  });

  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const appliedRes = await client.query<{ filename: string }>(
      "SELECT filename FROM public.schema_migrations",
    );
    const applied = new Set(appliedRes.rows.map((r) => r.filename));

    const dir = resolve(process.cwd(), "db", "migrations");
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    for (const file of files) {
      if (applied.has(file)) {
        console.log(`[skip] ${file} already applied on ${label}`);
        continue;
      }
      const sql = readFileSync(resolve(dir, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.tenant_id', 'demo', true)");
        await client.query(sql);
        await client.query(
          "INSERT INTO public.schema_migrations (filename) VALUES ($1)",
          [file],
        );
        await client.query("COMMIT");
        console.log(`[applied] ${file} -> ${label}`);
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }

    if (rolePassword) {
      await client.query(
        `ALTER ROLE stockroom_app WITH LOGIN NOBYPASSRLS PASSWORD ${escapeSqlLiteral(rolePassword)}`,
      );
      console.log(`[configured] stockroom_app login & NOBYPASSRLS on ${label}`);
    }
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const useProd = process.argv.includes("--prod");
  const migrateAll = process.argv.includes("--all");
  const fileVars = loadLocalVars();
  const rolePassword =
    process.env.CONNECTOR_ROLE_PASSWORD ?? fileVars.CONNECTOR_ROLE_PASSWORD;

  if (useProd) {
    const sharedProd =
      process.env.MIGRATE_PROD_DATABASE_URL ?? fileVars.MIGRATE_PROD_DATABASE_URL;
    if (!sharedProd) throw new Error("Missing MIGRATE_PROD_DATABASE_URL.");
    await migrateTarget("step-07 shared (prod)", sharedProd, rolePassword);

    if (migrateAll) {
      const entProd =
        process.env.MIGRATE_ENTERPRISE_PROD_DATABASE_URL ??
        fileVars.MIGRATE_ENTERPRISE_PROD_DATABASE_URL;
      if (!entProd) {
        throw new Error("Missing MIGRATE_ENTERPRISE_PROD_DATABASE_URL.");
      }
      await ensureDatabaseExists(sharedProd, entProd);
      await migrateTarget("step-08 enterprise (prod)", entProd, rolePassword);
    }
    return;
  }

  const sharedDev =
    process.env.MIGRATE_DEV_DATABASE_URL ?? fileVars.MIGRATE_DEV_DATABASE_URL;
  if (!sharedDev) throw new Error("Missing MIGRATE_DEV_DATABASE_URL.");
  await migrateTarget("step-07 shared (dev)", sharedDev, rolePassword);

  if (migrateAll) {
    const entDev =
      process.env.MIGRATE_ENTERPRISE_DEV_DATABASE_URL ??
      fileVars.MIGRATE_ENTERPRISE_DEV_DATABASE_URL;
    if (!entDev) {
      throw new Error("Missing MIGRATE_ENTERPRISE_DEV_DATABASE_URL.");
    }
    await ensureDatabaseExists(sharedDev, entDev);
    await migrateTarget("step-07 enterprise (dev)", entDev, rolePassword);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
