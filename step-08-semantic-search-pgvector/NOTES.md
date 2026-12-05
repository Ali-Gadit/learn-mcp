# Step 08 — Search by Meaning (pgvector + Workers AI `bge-m3`)

- **Live MCP URL:** `https://learn-mcp-step-08.codeverseinnovation.workers.dev/mcp`
- **Health Endpoint:** `https://learn-mcp-step-08.codeverseinnovation.workers.dev/health`
- **Project Defence Video #2 (Milestone Step 08):** `[TODO — Add YouTube Unlisted / Loom link covering pgvector HNSW indexing, bge-m3 1,024-dim invariant, hybrid SKU+semantic lookup, cross-tenant RLS/dedicated policy isolation, and the retrieval eval before tagging step-08-done]`

---

## 1. What We Built

- **Neon `pgvector` schema (`db/migrations/007_pgvector_search.sql`):**
  - Enabled `vector` extension (`pgvector`) on both shared (`neondb`) and dedicated (`enterprise_dev` / `enterprise_prod`) Postgres databases.
  - Added `products.description` + `products.description_embedding vector(1024)` for semantic + SKU product lookup.
  - Added `policy_documents` and `policy_passages` (`embedding vector(1024)`) with composite tenant keys `(org_id, document_id, line)`, `ENABLE` + `FORCE ROW LEVEL SECURITY` scoped by `current_setting('app.tenant_id', true)`, and HNSW cosine indexes (`idx_policy_passages_hnsw`, `idx_products_desc_hnsw`).
- **Embedding wrapper (`src/embeddings.ts`):**
  - Enforces a single invariant (`EMBEDDING_DIMENSIONS = 1024`) for `@cf/baai/bge-m3` whether called via Workers `env.AI`, the Cloudflare Workers AI REST API (`WORKERS_AI_API_TOKEN` for offline scripts), or the deterministic offline test embedder (`USE_TEST_EMBEDDER=true` in `.dev.vars` + `vitest.config.ts` with `remoteBindings: false`).
  - Production `wrangler.jsonc` leaves `USE_TEST_EMBEDDER` unset so the deployed Worker always uses live Cloudflare Workers AI `@cf/baai/bge-m3`.
- **Tenant-scoped MCP tools (`src/index.ts`, `src/search.ts`):**
  - `search_sales_policy` — embeds the question, fetches top-3 nearest company passages inside `forResolvedTenant(...)`, cites `documentId` + `line` + similarity, or abstains cleanly (`abstained: true`, `passages: []`) below `POLICY_SIMILARITY_THRESHOLD`.
  - `find_products` — hybrid semantic + SKU search across active company products.
  - `add_policy_document` — admin-only policy uploader (`12,000` char / `100` rule limit) that splits markdown into rule passages, embeds with `bge-m3`, and upserts scoped strictly to the caller's `org_id`.

---

## 2. Similarity Threshold Tuning (`0.42` → `0.58`)

- Started at `POLICY_SIMILARITY_THRESHOLD = 0.42` and ran `npm run eval:retrieval` across 12 policy questions (`6` for Company A on shared RLS, `6` for Enterprise Company B on a dedicated DB, including `2` unanswerable out-of-scope questions).
- **Observed bug on initial run:** Question `q12-b-abstain-crypto` (*"Does the company settle warehouse leases using Bitcoin or Ethereum cryptocurrency?"*) returned `topSim = 0.5342` because of incidental word overlap with Enterprise B's `"warehouse RMA"` and `"settled via bank wire"`, causing a false positive at `0.42`.
- Meanwhile, all 10 answerable questions scored between **`0.7703`** and **`0.9477`**.
- Raising `POLICY_SIMILARITY_THRESHOLD` to **`0.58`** eliminated the false positive (`12/12`: `10/10` answerable hits, `2/2` clean abstentions).

---

## 3. Hybrid Search Experiment (Exact SKU vs. Vector-Only)

Running `evals/run-retrieval.ts` on `productQueries`:

| Query | Expected Product | Vector-Only Rank #1 | Hybrid (`cosine + SKU boost`) Rank #1 |
| --- | --- | --- | --- |
| `"STK-IOT-004"` | `prod-sensor` (Cold-Chain IoT Sensor) | `prod-rfid-kit` (miss) | **`prod-sensor`** (`matchedBy: "hybrid"`) |
| `"cold storage vaccine temperature monitor"` | `prod-sensor` | `prod-sensor` | **`prod-sensor`** (`matchedBy: "semantic"`) |
| `"wireless handheld 2D barcode reader for checkout"` | `prod-scanner` | `prod-scanner` | **`prod-scanner`** (`matchedBy: "semantic"`) |

Dense embeddings alone struggle with opaque SKU codes like `STK-IOT-004`; combining `(1 - (description_embedding <=> $2::vector))` with an exact/partial SKU & product-name boost fixes exact code lookups (`3/3`) without degrading semantic paraphrasing.

---

## 4. HNSW Index (`EXPLAIN`) & Workers AI Cost Estimate

- **Installed index:** `CREATE INDEX idx_policy_passages_hnsw ON public.policy_passages USING hnsw (embedding vector_cosine_ops)` verified in `pg_indexes`.
- **Small-table planner observation:** On 11 rows inside a single company, PostgreSQL defaults to `Seq Scan on policy_passages` (`cost=2.31..2.34`), and with `SET LOCAL enable_seqscan = off` either selects `policy_passages_pkey (org_id)` + top-N heapsort (`0.180 ms`) or `Index Scan using idx_policy_passages_hnsw` (`0.393 ms`, 78 shared buffers, observed on the initial minimal table). As tenant passage counts scale into the thousands, HNSW keeps top-3 retrieval sub-linear instead of sorting every passage vector.
- **Cost estimate per 1,000 passages:** At ~35–45 tokens per rule passage (~40k tokens total for 1,000 passages), indexing with `@cf/baai/bge-m3` fits comfortably inside Cloudflare Workers AI's 10,000 free daily Neurons tier (~$0.011 per 1,000 Neurons on paid usage — pennies per 1,000 indexed passages and fractions of a micro-cent per search query).

---

## 5. Reflection

- **What I learned:** Semantic retrieval is only trustworthy when paired with an empirical retrieval eval (`top-k` + abstention set), hybrid lexical/SKU signals for identifiers, and strict tenant scoping inside the vector table itself (`org_id` + Forced RLS + separate DB routing).
- **What was hard and how I solved it:** PostgreSQL returns SQL `NUMERIC` literals (`0.75`, `0.0`) as strings in `node-postgres`, which turned `r.cos_sim + r.keyword_boost` into string concatenation (`"0.210.75"`) and `NaN` inside Zod `outputSchema` validation — casting `keyword_boost` with `::float8` in SQL and `Number(...)` in TypeScript resolved it cleanly. Also, our adversarial crypto abstention test uncovered that `0.42` was too permissive (`0.5342`), guiding the tuned `0.58` threshold.
- **What I will learn next on my own:** Evaluating real `@cf/baai/bge-m3` similarity distributions over longer multi-paragraph PDFs and adding MCP Apps React widgets (Generative UI) in Step 09.
