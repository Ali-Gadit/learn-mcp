import { readdirSync, readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "pg";

function loadDevVars(): Record<string, string> {
  const varsPath = resolve(process.cwd(), ".dev.vars");
  if (!existsSync(varsPath)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const rawLine of readFileSync(varsPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

async function main(): Promise<void> {
  const useProd = process.argv.includes("--prod");
  const fileVars = loadDevVars();
  const connectionString = useProd
    ? (process.env.NEON_PROD_DATABASE_URL ?? fileVars.NEON_PROD_DATABASE_URL)
    : (process.env.DATABASE_URL ?? fileVars.DATABASE_URL);

  if (!connectionString) {
    throw new Error(
      useProd
        ? "Missing NEON_PROD_DATABASE_URL in env or .dev.vars."
        : "Missing DATABASE_URL in env or .dev.vars.",
    );
  }

  const targetLabel = useProd ? "step-05 (prod branch)" : "dev branch";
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
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
