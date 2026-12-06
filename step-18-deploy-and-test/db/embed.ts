import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "pg";
import { ensureTenantStarterData } from "../src/db.ts";
import type { EmbedOptions } from "../src/embeddings.ts";
import { ensureTenantRetrievalData, upsertPolicyDocument } from "../src/search.ts";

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
  throw new Error(
    "Set WORKERS_AI_API_TOKEN + CLOUDFLARE_ACCOUNT_ID (or USE_TEST_EMBEDDER=true) before running db:embed.",
  );
}

async function withTenantTx<T>(
  connectionString: string,
  orgId: string,
  fn: (tx: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

async function seedCompanyPoliciesFromDisk(
  tx: Client,
  orgId: string,
  dirPath: string,
  tier: "shared" | "dedicated",
  embedOpts: EmbedOptions,
): Promise<number> {
  await ensureTenantStarterData(tx, orgId);
  await ensureTenantRetrievalData(tx, orgId, embedOpts, tier);

  const files = readdirSync(dirPath)
    .filter((f) => f.endsWith(".md"))
    .sort();

  let totalPassages = 0;
  for (const file of files) {
    const content = readFileSync(resolve(dirPath, file), "utf8");
    const headingLine = content
      .split(/\r?\n/)
      .find((line) => line.startsWith("# "));
    const title = headingLine ? headingLine.replace(/^#\s+/, "").trim() : file;
    const res = await upsertPolicyDocument(
      tx,
      orgId,
      { documentId: file, title, content },
      embedOpts,
    );
    totalPassages += res.passageCount;
    console.log(
      `[embedded] ${orgId} (${tier}) -> ${res.documentId} (${res.passageCount} passages)`,
    );
  }
  return totalPassages;
}

async function main(): Promise<void> {
  const vars = loadLocalVars();
  const embedOpts = getEmbedOptions(vars);
  const useProd = process.argv.includes("--prod");

  const sharedUri = useProd
    ? (process.env.PROD_SHARED_CONNECTOR_URI ?? vars.PROD_SHARED_CONNECTOR_URI)
    : (process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??
      vars.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE);

  const enterpriseUri = useProd
    ? (process.env.PROD_ENTERPRISE_CONNECTOR_URI ??
      vars.PROD_ENTERPRISE_CONNECTOR_URI)
    : (process.env
        .CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??
      vars.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE);

  if (!sharedUri || !enterpriseUri) {
    throw new Error(
      "Missing connector URIs in .dev.vars or .env for db:embed.",
    );
  }

  console.log(
    `Embedding starter policies and catalog using ${embedOpts.useTestEmbedder ? "deterministic test embedder" : "Workers AI @cf/baai/bge-m3"}...`,
  );

  const aCount = await withTenantTx(sharedUri, "eval-company-a", (tx) =>
    seedCompanyPoliciesFromDisk(
      tx,
      "eval-company-a",
      resolve(process.cwd(), "policies/company-a"),
      "shared",
      embedOpts,
    ),
  );

  const bCount = await withTenantTx(enterpriseUri, "eval-company-b", (tx) =>
    seedCompanyPoliciesFromDisk(
      tx,
      "eval-company-b",
      resolve(process.cwd(), "policies/company-b"),
      "dedicated",
      embedOpts,
    ),
  );

  console.log(
    `Done. Indexed ${aCount} passages for eval-company-a and ${bCount} passages for eval-company-b.`,
  );
}

main().catch((err) => {
  console.error("db:embed failed:", err);
  process.exit(1);
});
