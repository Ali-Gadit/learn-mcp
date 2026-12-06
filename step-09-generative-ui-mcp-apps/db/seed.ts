import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ensureTenantStarterData, forTenant } from "../src/db.ts";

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

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const useProd = args.includes("--prod");
  const orgIds = args.filter((a) => !a.startsWith("--"));
  if (orgIds.length === 0) {
    throw new Error("Usage: npm run db:seed -- <org_id> [--prod]");
  }

  const fileVars = loadDevVars();
  const connectionString = useProd
    ? (process.env.MIGRATE_PROD_DATABASE_URL ?? fileVars.MIGRATE_PROD_DATABASE_URL)
    : (process.env.MIGRATE_DEV_DATABASE_URL ??
        process.env.DATABASE_URL ??
        fileVars.MIGRATE_DEV_DATABASE_URL ??
        fileVars.DATABASE_URL);

  if (!connectionString) {
    throw new Error("Missing MIGRATE_DEV_DATABASE_URL / MIGRATE_PROD_DATABASE_URL.");
  }

  for (const orgId of orgIds) {
    await forTenant(connectionString, { orgId }, async (tx) => {
      await ensureTenantStarterData(tx, orgId);
    });
    console.log(`Seeded starter Stockroom sales data into company org_id=${orgId}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
