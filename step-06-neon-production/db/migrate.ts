import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "pg";

function loadDevVars(): Record<string, string> {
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

async function main(): Promise<void> {
  const useProd = process.argv.includes("--prod");
  const fileVars = loadDevVars();
  const connectionString = useProd
    ? (process.env.MIGRATE_PROD_DATABASE_URL ?? fileVars.MIGRATE_PROD_DATABASE_URL)
    : (process.env.MIGRATE_DEV_DATABASE_URL ??
        process.env.DATABASE_URL ??
        fileVars.MIGRATE_DEV_DATABASE_URL ??
        fileVars.DATABASE_URL);

  if (!connectionString) {
    throw new Error(
      useProd
        ? "Missing MIGRATE_PROD_DATABASE_URL in env or .dev.vars."
        : "Missing MIGRATE_DEV_DATABASE_URL in env or .dev.vars.",
    );
  }

  const rolePassword =
    process.env.CONNECTOR_ROLE_PASSWORD ?? fileVars.CONNECTOR_ROLE_PASSWORD;

  const targetLabel = useProd ? "step-06 (prod branch)" : "step-06-dev branch";
  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error("Postgres client error:", err.message);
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
        console.log(`[skip] ${file} already applied on ${targetLabel}`);
        continue;
      }
      const sql = readFileSync(resolve(dir, file), "utf8");
      await client.query("BEGIN");
      try {
        // Set tenant context to 'demo' during owner migrations in case FORCE RLS is active.
        await client.query("SELECT set_config('app.tenant_id', 'demo', true)");
        await client.query(sql);
        await client.query(
          "INSERT INTO public.schema_migrations (filename) VALUES ($1)",
          [file],
        );
        await client.query("COMMIT");
        console.log(`[applied] ${file} -> ${targetLabel}`);
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }

    if (rolePassword) {
      await client.query(
        `ALTER ROLE stockroom_app WITH LOGIN NOBYPASSRLS PASSWORD ${escapeSqlLiteral(rolePassword)}`,
      );
      console.log(`[configured] stockroom_app login & NOBYPASSRLS on ${targetLabel}`);
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
