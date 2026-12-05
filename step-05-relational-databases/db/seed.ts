import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { copyDemoSalesToOrg, withPgClient } from "../src/db.ts";

function loadDevVars(): Record<string, string> {
  const varsPath = resolve(process.cwd(), ".dev.vars");
  if (!existsSync(varsPath)) return {};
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
  const args = process.argv.slice(2);
  const useProd = args.includes("--prod");
  const orgIds = args.filter((a) => !a.startsWith("--"));
  if (orgIds.length === 0) {
    throw new Error("Usage: npm run db:seed -- <org_id> [--prod]");
  }

  const fileVars = loadDevVars();
  const connectionString = useProd
    ? (process.env.NEON_PROD_DATABASE_URL ?? fileVars.NEON_PROD_DATABASE_URL)
    : (process.env.DATABASE_URL ?? fileVars.DATABASE_URL);

  if (!connectionString) {
    throw new Error("Missing DATABASE_URL / NEON_PROD_DATABASE_URL.");
  }

  await withPgClient(connectionString, async (client) => {
    for (const orgId of orgIds) {
      await copyDemoSalesToOrg(client, orgId);
      console.log(`Seeded demo sales data into company org_id=${orgId}`);
    }
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
