import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "pg";
import type { EmbedOptions } from "../src/embeddings.ts";
import {
  ensureTenantRetrievalData,
  searchCatalog,
  searchSupplierTerms,
} from "../src/search.ts";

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

async function main(): Promise<void> {
  const vars = loadLocalVars();
  const embedOpts: EmbedOptions = { useTestEmbedder: true };
  const evalSet = JSON.parse(
    readFileSync(resolve(process.cwd(), "evals/retrieval.json"), "utf8"),
  ) as {
    supplierPolicyQuestions: Array<{
      id: string;
      query: string;
      expectAbstain: boolean;
      expectedDocSlug?: string;
      expectedLine?: number;
    }>;
    catalogQueries: Array<{ id: string; query: string; expectedSku: string }>;
  };

  if (process.argv.includes("--validate-only")) {
    console.log(
      `Validated retrieval benchmark: ${evalSet.supplierPolicyQuestions.length} policy + ${evalSet.catalogQueries.length} catalog queries.`,
    );
    return;
  }

  const conn =
    process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??
    vars.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE;
  if (!conn || conn.includes("replace-with-password")) {
    throw new Error("Configure CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE before running eval:retrieval.");
  }

  const client = new Client({ connectionString: conn });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", ["demo-company-a"]);
    await ensureTenantRetrievalData(client, "demo-company-a", embedOpts);

    let failures = 0;
    for (const q of evalSet.supplierPolicyQuestions) {
      const res = await searchSupplierTerms(client, "demo-company-a", q.query, embedOpts);
      if (q.expectAbstain) {
        if (res.answered) {
          console.error(`FAIL [${q.id}] expected abstain, got answer (${res.topSimilarity})`);
          failures += 1;
        }
      } else if (!res.answered || res.citations[0]?.docSlug !== q.expectedDocSlug) {
        console.error(`FAIL [${q.id}] expected ${q.expectedDocSlug}, got ${res.citations[0]?.docSlug ?? "none"}`);
        failures += 1;
      }
    }

    for (const c of evalSet.catalogQueries) {
      const res = await searchCatalog(client, "demo-company-a", { query: c.query, limit: 3 }, embedOpts);
      if (res.matches[0]?.sku !== c.expectedSku) {
        console.error(`FAIL [${c.id}] expected ${c.expectedSku}, got ${res.matches[0]?.sku ?? "none"}`);
        failures += 1;
      }
    }

    await client.query("COMMIT");
    if (failures > 0) process.exit(1);
    console.log("Retrieval benchmark PASSED (all policy citation/abstention & catalog queries matched).");
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
