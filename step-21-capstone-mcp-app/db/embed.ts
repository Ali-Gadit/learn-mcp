import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "pg";
import type { EmbedOptions } from "../src/embeddings.ts";
import { ensureTenantRetrievalData } from "../src/search.ts";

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

function getEmbedOptions(vars: Record<string, string>): EmbedOptions {
  const apiToken = process.env.WORKERS_AI_API_TOKEN ?? vars.WORKERS_AI_API_TOKEN;
  const accountId =
    process.env.CLOUDFLARE_ACCOUNT_ID ?? vars.CLOUDFLARE_ACCOUNT_ID;
  const forceTest =
    (process.env.USE_TEST_EMBEDDER ?? vars.USE_TEST_EMBEDDER) === "true";

  if (apiToken && accountId && !process.argv.includes("--test-embedder")) {
    return { apiToken, accountId };
  }
  if (forceTest || process.argv.includes("--test-embedder")) {
    return { useTestEmbedder: true };
  }
  return { useTestEmbedder: true };
}

async function main(): Promise<void> {
  const vars = loadLocalVars();
  const embedOpts = getEmbedOptions(vars);
  const useProd = process.argv.includes("--prod");

  const conn = useProd
    ? (process.env.PROD_SHARED_CONNECTOR_URI ?? vars.PROD_SHARED_CONNECTOR_URI)
    : (process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??
        vars.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE);

  if (!conn) {
    throw new Error("Missing Hyperdrive connector URI for db:embed.");
  }

  for (const orgId of ["demo-company-a", "demo-company-b"]) {
    const client = new Client({ connectionString: conn });
    client.on("error", () => {});
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      await ensureTenantRetrievalData(client, orgId, embedOpts);
      await client.query("COMMIT");
      console.log(`[embedded] ${orgId}`);
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      await client.end();
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
