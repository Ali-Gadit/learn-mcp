import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "pg";
import { embed, formatPgVector, type EmbedOptions } from "../src/embeddings.ts";
import {
  ensureTenantRetrievalData,
  findProductsByMeaning,
  searchSalesPolicy,
} from "../src/search.ts";

interface PolicyEvalCase {
  id: string;
  company: "company-a" | "company-b";
  query: string;
  expectAbstain: boolean;
  expectedDoc?: string;
  expectedSubstring?: string;
}

interface ProductEvalCase {
  id: string;
  query: string;
  expectedProductId: string;
}

interface RetrievalEvalSet {
  policyQuestions: PolicyEvalCase[];
  productQueries: ProductEvalCase[];
}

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

  if (apiToken && accountId && !forceTest) {
    return { apiToken, accountId };
  }
  return { useTestEmbedder: true };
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

async function main(): Promise<void> {
  const vars = loadLocalVars();
  const embedOpts = getEmbedOptions(vars);

  const sharedUri =
    process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??
    vars.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE;
  const enterpriseUri =
    process.env
      .CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??
    vars.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE;

  if (!sharedUri || !enterpriseUri) {
    throw new Error("Missing dev Hyperdrive connection strings in .dev.vars.");
  }

  const evalSet = JSON.parse(
    readFileSync(resolve(process.cwd(), "evals/retrieval.json"), "utf8"),
  ) as RetrievalEvalSet;

  // Ensure both eval companies have populated passages and product embeddings.
  await withTenantTx(sharedUri, "eval-company-a", (tx) =>
    ensureTenantRetrievalData(tx, "eval-company-a", embedOpts, "shared"),
  );
  await withTenantTx(enterpriseUri, "eval-company-b", (tx) =>
    ensureTenantRetrievalData(tx, "eval-company-b", embedOpts, "dedicated"),
  );

  let policyPassed = 0;
  let answerableTotal = 0;
  let answerableHits = 0;
  let abstainTotal = 0;
  let abstainHits = 0;

  for (const q of evalSet.policyQuestions) {
    const uri = q.company === "company-a" ? sharedUri : enterpriseUri;
    const orgId = q.company === "company-a" ? "eval-company-a" : "eval-company-b";
    const tier = q.company === "company-a" ? "shared" : "dedicated";

    const res = await withTenantTx(uri, orgId, (tx) =>
      searchSalesPolicy(tx, orgId, q.query, embedOpts, { tier }),
    );

    let ok = false;
    if (q.expectAbstain) {
      abstainTotal += 1;
      ok = res.abstained && res.passages.length === 0;
      if (ok) abstainHits += 1;
    } else {
      answerableTotal += 1;
      ok =
        !res.abstained &&
        res.passages.some(
          (p) =>
            (!q.expectedDoc || p.documentId === q.expectedDoc) &&
            (!q.expectedSubstring || p.content.includes(q.expectedSubstring)),
        );
      if (ok) answerableHits += 1;
    }

    if (ok) policyPassed += 1;
    const topSim = res.passages[0]?.similarity ?? 0;
    console.log(
      `[${ok ? "PASS" : "FAIL"}] ${q.id} (${q.company}) abstained=${res.abstained} topSim=${topSim}`,
    );
  }

  // Hybrid vs vector-only benchmark on product queries (especially exact SKU code lookup).
  let hybridHits = 0;
  for (const pq of evalSet.productQueries) {
    const hybrid = await withTenantTx(sharedUri, "eval-company-a", (tx) =>
      findProductsByMeaning(tx, "eval-company-a", pq.query, 3, embedOpts, "shared"),
    );

    const [qVec] = await embed([pq.query], embedOpts);
    const vecOnly = await withTenantTx(sharedUri, "eval-company-a", (tx) =>
      tx.query<{ product_id: string; similarity: number }>(
        `SELECT product_id, (1 - (description_embedding <=> $2::vector))::float8 AS similarity
         FROM public.products
         WHERE org_id = $1 AND active = true AND description_embedding IS NOT NULL
         ORDER BY description_embedding <=> $2::vector ASC
         LIMIT 3`,
        ["eval-company-a", formatPgVector(qVec!)],
      ),
    );

    const hybridTop = hybrid.products[0]?.productId ?? "none";
    const vecTop = vecOnly.rows[0]?.product_id ?? "none";
    const ok = hybridTop === pq.expectedProductId;
    if (ok) hybridHits += 1;

    console.log(
      `[${ok ? "PASS" : "FAIL"}] ${pq.id} "${pq.query}" -> hybridTop=${hybridTop} (${hybrid.products[0]?.matchedBy}), vectorOnlyTop=${vecTop}`,
    );
  }

  // Verify HNSW index is installed in pg_indexes and inspect PostgreSQL query plans.
  const [sampleVec] = await embed(["introductory discount"], embedOpts);
  const vecLit = formatPgVector(sampleVec!);
  const explainResult = await withTenantTx(sharedUri, "eval-company-a", async (tx) => {
    const idxCheck = await tx.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'policy_passages' AND indexdef ILIKE '%hnsw%'`,
    );
    const defaultPlan = await tx.query<{ "QUERY PLAN": string }>(
      `EXPLAIN SELECT document_id, line FROM public.policy_passages WHERE org_id = $1 ORDER BY embedding <=> $2::vector LIMIT 3`,
      ["eval-company-a", vecLit],
    );
    await tx.query("SET LOCAL enable_seqscan = off");
    const forcedIndexPlan = await tx.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (ANALYZE, BUFFERS) SELECT document_id, line FROM public.policy_passages WHERE org_id = $1 ORDER BY embedding <=> $2::vector LIMIT 3`,
      ["eval-company-a", vecLit],
    );
    return {
      hnswIndexDef: idxCheck.rows[0]?.indexdef ?? "",
      defaultPlan: defaultPlan.rows.map((r) => r["QUERY PLAN"]).join(" | "),
      forcedIndexPlan: forcedIndexPlan.rows
        .map((r) => r["QUERY PLAN"])
        .join("\n"),
    };
  });

  console.log("\n--- EXPLAIN Check ---");
  console.log("HNSW index definition:", explainResult.hnswIndexDef || "MISSING");
  console.log("Small table default plan:", explainResult.defaultPlan);
  console.log("With enable_seqscan = off:\n" + explainResult.forcedIndexPlan);

  const totalPolicy = evalSet.policyQuestions.length;
  console.log(
    `\nSummary: policy=${policyPassed}/${totalPolicy} (answerable=${answerableHits}/${answerableTotal}, abstain=${abstainHits}/${abstainTotal}), products=${hybridHits}/${evalSet.productQueries.length}`,
  );

  if (
    policyPassed < totalPolicy ||
    hybridHits < evalSet.productQueries.length ||
    !explainResult.hnswIndexDef.includes("idx_policy_passages_hnsw")
  ) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("eval:retrieval failed:", err);
  process.exit(1);
});
