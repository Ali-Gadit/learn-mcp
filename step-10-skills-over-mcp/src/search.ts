import type { Client } from "pg";
import { z } from "zod";
import { ensureTenantStarterData } from "./db.ts";
import { embed, formatPgVector, type EmbedOptions } from "./embeddings.ts";

export const POLICY_SIMILARITY_THRESHOLD = 0.58;

export const SearchSalesPolicyInputSchema = z.object({
  query: z
    .string()
    .trim()
    .min(3, "Provide a search question or topic (at least 3 characters).")
    .max(500),
});

export const FindProductsInputSchema = z.object({
  query: z
    .string()
    .trim()
    .min(2, "Provide a product description, use case, or SKU.")
    .max(500),
  limit: z.number().int().min(1).max(10).default(3),
});

export const AddPolicyDocumentInputSchema = z.object({
  documentId: z
    .string()
    .trim()
    .regex(/^[a-z0-9._-]{2,64}$/i, "Use 2-64 characters: letters, digits, ., _, - (e.g. discounts.md).")
    .describe("Document identifier such as discounts.md or returns.md."),
  title: z.string().trim().min(2).max(120),
  content: z
    .string()
    .trim()
    .min(10, "Document cannot be empty.")
    .max(12000, "Document exceeds maximum allowed size (12,000 characters)."),
});

export interface PolicySearchMatch {
  documentId: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}

export interface ProductSearchMatch {
  productId: string;
  sku: string;
  name: string;
  description: string;
  currentPriceCents: number;
  similarity: number;
  matchedBy: "semantic" | "hybrid";
}

export const STARTER_POLICIES: Record<
  "default" | "strict_enterprise",
  Array<{ documentId: string; title: string; rules: string[] }>
> = {
  default: [
    {
      documentId: "discounts.md",
      title: "Stockroom Standard Discount Policy",
      rules: [
        "Rule 1: Sales representatives may approve up to 5% standard discount on any repeat hardware order without manager sign-off.",
        "Rule 2: New customer accounts may receive up to a 10% introductory discount on their first order if total exceeds $250.",
        "Rule 3: Volume discounts between 11% and 20% require written approval from the Regional Sales Manager.",
        "Rule 4: Consumable label rolls and thermal paper never qualify for discounts above 5% regardless of order size.",
      ],
    },
    {
      documentId: "returns.md",
      title: "Stockroom Standard Returns Policy",
      rules: [
        "Rule 1: Unopened, sealed hardware items may be returned within 30 days of delivery for a full refund with the original invoice.",
        "Rule 2: Opened non-defective hardware returned within 14 days incurs a 15% restocking fee deducted from the credit memo.",
        "Rule 3: Defective or Dead-on-Arrival (DOA) sensors and printers are replaced free of charge within 7 days of delivery.",
        "Rule 4: Opened consumable label rolls cannot be returned unless damaged in transit.",
      ],
    },
    {
      documentId: "credit.md",
      title: "Stockroom Standard Credit Terms",
      rules: [
        "Rule 1: New distributor accounts pay 100% upfront or Cash on Delivery for their first three invoices.",
        "Rule 2: After three paid on-time invoices, verified accounts qualify for Net-30 credit terms up to $5,000.",
        "Rule 3: Accounts more than 15 days overdue enter automatic credit hold until past-due balances clear.",
      ],
    },
  ],
  strict_enterprise: [
    {
      documentId: "discounts.md",
      title: "Enterprise Retailer Discount Policy",
      rules: [
        "Rule 1: Standard catalog pricing applies to all branch reorders unless an annual framework agreement specifies rebates.",
        "Rule 2: New store or franchise locations are capped strictly at a 5% introductory discount on initial hardware kits.",
        "Rule 3: Any promotional discount above 5% must be authorized in writing by the VP of Commercial Operations.",
      ],
    },
    {
      documentId: "returns.md",
      title: "Enterprise Retailer Returns Policy",
      rules: [
        "Rule 1: Sealed overstock equipment may be returned within 14 days with a valid warehouse RMA authorization code.",
        "Rule 2: Opened POS scanners, drawers, and printers are final sale and non-refundable unless confirmed defective within 7 days.",
        "Rule 3: Calibrated cold-chain sensors require QA seal verification before any replacement credit is issued.",
      ],
    },
    {
      documentId: "credit.md",
      title: "Enterprise Retailer Credit Terms",
      rules: [
        "Rule 1: Approved enterprise stores operate on Net-45 consolidated monthly billing tied to an issued Purchase Order.",
        "Rule 2: Invoices require matching goods-received confirmation and are settled via bank wire transfer.",
      ],
    },
  ],
};

const PRODUCT_DESCRIPTIONS: Record<string, string> = {
  "prod-scanner":
    "Handheld wireless 2D barcode scanner with USB charging cradle for rapid retail checkout and stockroom receiving.",
  "prod-labels":
    "Adhesive thermal paper barcode label roll containing 500 smudge-resistant shipping and shelf tags.",
  "prod-printer":
    "Direct thermal desktop label printer producing crisp SKU barcodes and courier shipping labels without ink.",
  "prod-sensor":
    "Cold-chain warehouse temperature and humidity IoT rack sensor engineered to monitor refrigerated rooms, vaccines, and chilled pharmaceuticals.",
  "prod-scale":
    "Industrial steel floor pallet scale weighing up to 2,000 kg with digital RS-232 freight readout.",
  "prod-receipt-printer":
    "Compact high-speed USB thermal receipt printer with auto-cutter for point-of-sale counters.",
  "prod-drawer":
    "Heavy-duty five-slot steel POS cash drawer with RJ11 kick trigger and lockable bill tray.",
  "prod-rfid-kit":
    "UHF RFID warehouse gate starter kit with 100 reusable pallet tags for automated dock-door inventory counts.",
};

/**
 * Splits a policy markdown/text document into one passage per non-empty rule/line
 * (stripping markdown `#` headings while preserving exact rule numbering).
 */
export function splitPolicyPassages(
  rawContent: string,
): Array<{ line: number; content: string }> {
  const lines = rawContent
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));

  if (lines.length > 100) {
    throw new Error("Policy document has too many lines (max 100 rules per document).");
  }

  return lines.map((content, idx) => ({
    line: idx + 1,
    content,
  }));
}

/**
 * Ensures product descriptions/embeddings and starter policy passages exist for
 * the caller's tenant (`org_id`) inside the current Forced-RLS transaction.
 */
export async function ensureTenantRetrievalData(
  tx: Client,
  orgId: string,
  embedOpts: EmbedOptions,
  tier: "shared" | "dedicated" = "shared",
): Promise<void> {
  await ensureTenantStarterData(tx, orgId);

  // Backfill product descriptions + embeddings where missing
  const missingProducts = await tx.query<{
    product_id: string;
    name: string;
    description: string;
  }>(
    `SELECT product_id, name, description
     FROM public.products
     WHERE org_id = $1 AND (description = '' OR description_embedding IS NULL)
     ORDER BY product_id`,
    [orgId],
  );

  if (missingProducts.rows.length > 0) {
    const descList = missingProducts.rows.map(
      (p) =>
        p.description ||
        PRODUCT_DESCRIPTIONS[p.product_id] ||
        `${p.name} commercial stockroom equipment.`,
    );
    const vectors = await embed(descList, embedOpts);

    for (let i = 0; i < missingProducts.rows.length; i++) {
      const p = missingProducts.rows[i]!;
      await tx.query(
        `UPDATE public.products
         SET description = $3, description_embedding = $4::vector
         WHERE org_id = $1 AND product_id = $2`,
        [orgId, p.product_id, descList[i]!, formatPgVector(vectors[i]!)],
      );
    }
  }

  // Ensure starter policies exist for the company if it has zero policy documents
  const docs = await tx.query<{ found: number }>(
    "SELECT 1 AS found FROM public.policy_documents WHERE org_id = $1 LIMIT 1",
    [orgId],
  );
  if (docs.rows.length > 0) {
    return;
  }

  const pack =
    tier === "dedicated"
      ? STARTER_POLICIES.strict_enterprise
      : STARTER_POLICIES.default;

  for (const doc of pack) {
    await tx.query(
      `INSERT INTO public.policy_documents (org_id, document_id, title)
       VALUES ($1, $2, $3)
       ON CONFLICT (org_id, document_id) DO NOTHING`,
      [orgId, doc.documentId, doc.title],
    );

    const vectors = await embed(doc.rules, embedOpts);
    for (let i = 0; i < doc.rules.length; i++) {
      await tx.query(
        `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
         VALUES ($1, $2, $3, $4, $5::vector)
         ON CONFLICT (org_id, document_id, line) DO NOTHING`,
        [orgId, doc.documentId, i + 1, doc.rules[i]!, formatPgVector(vectors[i]!)],
      );
    }
  }
}

export async function searchSalesPolicy(
  tx: Client,
  orgId: string,
  query: string,
  embedOpts: EmbedOptions,
  opts: {
    threshold?: number;
    tier?: "shared" | "dedicated";
  } = {},
): Promise<{
  query: string;
  threshold: number;
  abstained: boolean;
  message: string;
  passages: PolicySearchMatch[];
}> {
  await ensureTenantRetrievalData(tx, orgId, embedOpts, opts.tier);

  const threshold = opts.threshold ?? POLICY_SIMILARITY_THRESHOLD;
  const [queryVec] = await embed([query], embedOpts);
  const vecParam = formatPgVector(queryVec!);

  const res = await tx.query<{
    document_id: string;
    title: string;
    line: number;
    content: string;
    similarity: number;
  }>(
    `SELECT pp.document_id,
            pd.title,
            pp.line,
            pp.content,
            (1 - (pp.embedding <=> $2::vector))::float8 AS similarity
     FROM public.policy_passages pp
     JOIN public.policy_documents pd
       ON pd.org_id = pp.org_id AND pd.document_id = pp.document_id
     WHERE pp.org_id = $1
     ORDER BY pp.embedding <=> $2::vector ASC
     LIMIT 3`,
    [orgId, vecParam],
  );

  const accepted: PolicySearchMatch[] = res.rows
    .filter((r) => r.similarity >= threshold)
    .map((r) => ({
      documentId: r.document_id,
      title: r.title,
      line: r.line,
      content: r.content,
      similarity: Number(r.similarity.toFixed(4)),
    }));

  if (accepted.length === 0) {
    return {
      query,
      threshold,
      abstained: true,
      message:
        "No policy passage cleared the similarity threshold. Tell the user clearly that your company's policies do not cover this topic instead of guessing.",
      passages: [],
    };
  }

  return {
    query,
    threshold,
    abstained: false,
    message: `Found ${accepted.length} matching policy passage(s). Cite each used documentId and line in your answer.`,
    passages: accepted,
  };
}

/**
 * Finds products by meaning (cosine distance on description_embedding) with a
 * hybrid exact/partial SKU keyword boost for exact codes like `STK-IOT-004`.
 */
export async function findProductsByMeaning(
  tx: Client,
  orgId: string,
  query: string,
  limit: number,
  embedOpts: EmbedOptions,
  tier: "shared" | "dedicated" = "shared",
): Promise<{
  query: string;
  products: ProductSearchMatch[];
}> {
  await ensureTenantRetrievalData(tx, orgId, embedOpts, tier);

  const [queryVec] = await embed([query], embedOpts);
  const vecParam = formatPgVector(queryVec!);
  const codePattern = `%${query.trim().toUpperCase()}%`;

  const res = await tx.query<{
    product_id: string;
    sku: string;
    name: string;
    description: string;
    current_price_cents: number;
    cos_sim: number;
    keyword_boost: number;
  }>(
    `SELECT product_id,
            sku,
            name,
            description,
            current_price_cents,
            (1 - (description_embedding <=> $2::vector))::float8 AS cos_sim,
            (CASE
              WHEN UPPER(sku) = UPPER($3) THEN 0.75
              WHEN UPPER(sku) LIKE $4 THEN 0.45
              WHEN UPPER(name) LIKE $4 THEN 0.20
              ELSE 0.0
            END)::float8 AS keyword_boost
     FROM public.products
     WHERE org_id = $1 AND active = true AND description_embedding IS NOT NULL
     ORDER BY (1 - (description_embedding <=> $2::vector)) +
              CASE
                WHEN UPPER(sku) = UPPER($3) THEN 0.75
                WHEN UPPER(sku) LIKE $4 THEN 0.45
                WHEN UPPER(name) LIKE $4 THEN 0.20
                ELSE 0.0
              END DESC
     LIMIT $5`,
    [orgId, vecParam, query.trim(), codePattern, limit],
  );

  return {
    query,
    products: res.rows.map((r) => ({
      productId: r.product_id,
      sku: r.sku,
      name: r.name,
      description: r.description,
      currentPriceCents: r.current_price_cents,
      similarity: Number(Math.min(1, Number(r.cos_sim) + Number(r.keyword_boost)).toFixed(4)),
      matchedBy: Number(r.keyword_boost) > 0 ? "hybrid" : "semantic",
    })),
  };
}

export async function upsertPolicyDocument(
  tx: Client,
  orgId: string,
  input: z.infer<typeof AddPolicyDocumentInputSchema>,
  embedOpts: EmbedOptions,
): Promise<{
  documentId: string;
  title: string;
  passageCount: number;
}> {
  const passages = splitPolicyPassages(input.content);
  if (passages.length === 0) {
    throw new Error("Document contained no searchable rule lines after stripping headings.");
  }

  const vectors = await embed(
    passages.map((p) => p.content),
    embedOpts,
  );

  await tx.query(
    `INSERT INTO public.policy_documents (org_id, document_id, title, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (org_id, document_id) DO UPDATE SET
       title = EXCLUDED.title,
       updated_at = NOW()`,
    [orgId, input.documentId, input.title],
  );

  await tx.query(
    `DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2`,
    [orgId, input.documentId],
  );

  for (let i = 0; i < passages.length; i++) {
    const p = passages[i]!;
    await tx.query(
      `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
       VALUES ($1, $2, $3, $4, $5::vector)`,
      [orgId, input.documentId, p.line, p.content, formatPgVector(vectors[i]!)],
    );
  }

  return {
    documentId: input.documentId,
    title: input.title,
    passageCount: passages.length,
  };
}
