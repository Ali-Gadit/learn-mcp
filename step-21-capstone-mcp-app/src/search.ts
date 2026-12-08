import type { Client } from "pg";
import { z } from "zod";
import { ensureTenantStarterData } from "./db.ts";
import { embed, formatPgVector, type EmbedOptions } from "./embeddings.ts";
import { shortOrgTag } from "./tenant.ts";

export const SUPPLIER_TERM_THRESHOLD = 0.52;
export const CATALOG_SIMILARITY_THRESHOLD = 0.45;

export const SearchSupplierTermsInputSchema = z.object({
  query: z
    .string()
    .trim()
    .min(3, "Provide a question about supplier terms, MOQs, returns, or cold-chain rules.")
    .max(500),
});

export const SearchCatalogInputSchema = z.object({
  query: z
    .string()
    .trim()
    .min(2, "Provide a product description, use case, or SKU.")
    .max(500),
  limit: z.number().int().min(1).max(10).default(4),
});

export interface SupplierTermCitation {
  docSlug: string;
  docTitle: string;
  supplierName: string;
  line: number;
  content: string;
  similarity: number;
}

export interface CatalogSearchMatch {
  productId: string;
  sku: string;
  name: string;
  category: string;
  supplierName: string;
  stockOnHand: number;
  reorderPoint: number;
  unitCostCents: number;
  similarity: number;
}

const DEFAULT_POLICY_DOCS = [
  {
    docSlug: "acme-cold-chain-terms.md",
    docTitle: "Acme Cold-Chain Return & Receiving Rules",
    supplierName: "Acme Cold-Chain Foods",
    lines: [
      "Rule 1: Chilled yogurt cases and cold-chain goods must be inspected within 48 hours of dock delivery for seal breaks.",
      "Rule 2: Damaged cold-chain shipments exceeding 4 degrees Celsius receive 100% replacement credit if dock photos are attached within 48 hours.",
      "Rule 3: Unopened pantry oils in original cartons can be returned within 14 days with zero restocking fee; opened cases are non-returnable.",
      "Rule 4: Emergency next-day cold-chain reorders carry a $35 refrigerated courier surcharge.",
    ],
  },
  {
    docSlug: "indus-grain-moq-terms.md",
    docTitle: "Indus Grain & Spice Minimum Order & Quality Terms",
    supplierName: "Indus Grain & Spice Mills",
    lines: [
      "Rule 1: Basmati rice 5kg sacks require a minimum order quantity (MOQ) of 20 bags per shipment.",
      "Rule 2: Moisture testing above 13% on incoming spice pouches qualifies for immediate lot rejection at supplier expense.",
      "Rule 3: Net 15 invoices paid within 7 days earn a 2% early settlement rebate applied on the next purchase order.",
    ],
  },
];

export async function ensureTenantRetrievalData(
  tx: Client,
  orgId: string,
  embedOpts: EmbedOptions,
): Promise<void> {
  await ensureTenantStarterData(tx, orgId);

  const policyCheck = await tx.query<{ count: string | number }>(
    `SELECT COUNT(*)::int AS count FROM public.supplier_policy_passages WHERE org_id = $1`,
    [orgId],
  );

  if (Number(policyCheck.rows[0]?.count ?? 0) === 0) {
    const texts: string[] = [];
    const rows: Array<{
      passageId: string;
      docSlug: string;
      docTitle: string;
      supplierName: string;
      lineNumber: number;
      content: string;
    }> = [];

    for (const doc of DEFAULT_POLICY_DOCS) {
      doc.lines.forEach((line, idx) => {
        const lineNumber = idx + 1;
        rows.push({
          passageId: `pol-${shortOrgTag(orgId)}-${doc.docSlug}-${lineNumber}`,
          docSlug: doc.docSlug,
          docTitle: doc.docTitle,
          supplierName: doc.supplierName,
          lineNumber,
          content: line,
        });
        texts.push(`${doc.docTitle} (${doc.supplierName}) ${line}`);
      });
    }

    const vectors = await embed(texts, embedOpts);
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      await tx.query(
        `INSERT INTO public.supplier_policy_passages (
           passage_id, org_id, doc_slug, doc_title, supplier_name, line_number, content, embedding
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::vector)
         ON CONFLICT (org_id, doc_slug, line_number) DO NOTHING`,
        [
          r.passageId,
          orgId,
          r.docSlug,
          r.docTitle,
          r.supplierName,
          r.lineNumber,
          r.content,
          formatPgVector(vectors[i]!),
        ],
      );
    }
  }

  const catCheck = await tx.query<{ count: string | number }>(
    `SELECT COUNT(*)::int AS count FROM public.catalog_passages WHERE org_id = $1`,
    [orgId],
  );

  if (Number(catCheck.rows[0]?.count ?? 0) === 0) {
    const prodRes = await tx.query<{
      product_id: string;
      sku: string;
      name: string;
      category: string;
      supplier_name: string;
    }>(
      `SELECT p.product_id, p.sku, p.name, p.category, s.name AS supplier_name
       FROM public.products p
       JOIN public.suppliers s ON s.supplier_id = p.primary_supplier_id AND s.org_id = p.org_id
       WHERE p.org_id = $1`,
      [orgId],
    );

    if (prodRes.rows.length > 0) {
      const texts = prodRes.rows.map(
        (p) => `${p.sku} ${p.name} category ${p.category} supplied by ${p.supplier_name}`,
      );
      const vectors = await embed(texts, embedOpts);
      for (let i = 0; i < prodRes.rows.length; i++) {
        const p = prodRes.rows[i]!;
        await tx.query(
          `INSERT INTO public.catalog_passages (
             passage_id, org_id, product_id, sku, title, content, embedding
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::vector)
           ON CONFLICT (org_id, product_id) DO NOTHING`,
          [
            `catp-${p.product_id}`,
            orgId,
            p.product_id,
            p.sku,
            p.name,
            texts[i]!,
            formatPgVector(vectors[i]!),
          ],
        );
      }
    }
  }
}

export async function searchSupplierTerms(
  tx: Client,
  orgId: string,
  query: string,
  embedOpts: EmbedOptions,
): Promise<{
  answered: boolean;
  topSimilarity: number;
  citations: SupplierTermCitation[];
  abstainReason?: string;
}> {
  await ensureTenantRetrievalData(tx, orgId, embedOpts);
  const [queryVec] = await embed([query], embedOpts);
  const vecLit = formatPgVector(queryVec!);

  const res = await tx.query<{
    doc_slug: string;
    doc_title: string;
    supplier_name: string;
    line_number: number;
    content: string;
    similarity: number;
  }>(
    `SELECT doc_slug, doc_title, supplier_name, line_number, content,
            (1 - (embedding <=> $2::vector))::float AS similarity
     FROM public.supplier_policy_passages
     WHERE org_id = $1 AND embedding IS NOT NULL
     ORDER BY embedding <=> $2::vector ASC
     LIMIT 4`,
    [orgId, vecLit],
  );

  const matches = res.rows.map((r) => ({
    docSlug: r.doc_slug,
    docTitle: r.doc_title,
    supplierName: r.supplier_name,
    line: Number(r.line_number),
    content: r.content,
    similarity: Number(r.similarity.toFixed(4)),
  }));

  const top = matches[0]?.similarity ?? 0;
  const passing = matches.filter((m) => m.similarity >= SUPPLIER_TERM_THRESHOLD);

  if (passing.length === 0) {
    return {
      answered: false,
      topSimilarity: top,
      citations: [],
      abstainReason: `Abstained: no company supplier policy matched '${query}' above similarity threshold ${SUPPLIER_TERM_THRESHOLD}.`,
    };
  }

  return {
    answered: true,
    topSimilarity: top,
    citations: passing,
  };
}

export async function searchCatalog(
  tx: Client,
  orgId: string,
  input: z.infer<typeof SearchCatalogInputSchema>,
  embedOpts: EmbedOptions,
): Promise<{
  matches: CatalogSearchMatch[];
  abstained: boolean;
  message: string;
}> {
  await ensureTenantRetrievalData(tx, orgId, embedOpts);
  const [queryVec] = await embed([input.query], embedOpts);
  const vecLit = formatPgVector(queryVec!);

  const res = await tx.query<{
    product_id: string;
    sku: string;
    name: string;
    category: string;
    supplier_name: string;
    stock_on_hand: number;
    reorder_point: number;
    unit_cost_cents: number;
    similarity: number;
  }>(
    `SELECT p.product_id, p.sku, p.name, p.category, s.name AS supplier_name,
            p.stock_on_hand, p.reorder_point, p.unit_cost_cents,
            (1 - (cp.embedding <=> $2::vector))::float AS similarity
     FROM public.catalog_passages cp
     JOIN public.products p ON p.product_id = cp.product_id AND p.org_id = cp.org_id
     JOIN public.suppliers s ON s.supplier_id = p.primary_supplier_id AND s.org_id = p.org_id
     WHERE cp.org_id = $1 AND cp.embedding IS NOT NULL
     ORDER BY cp.embedding <=> $2::vector ASC
     LIMIT $3`,
    [orgId, vecLit, input.limit],
  );

  const matches = res.rows
    .filter(
      (r) =>
        Number(r.similarity) >= CATALOG_SIMILARITY_THRESHOLD ||
        r.sku.toLowerCase().includes(input.query.toLowerCase()) ||
        r.name.toLowerCase().includes(input.query.toLowerCase()),
    )
    .map((r) => ({
      productId: r.product_id,
      sku: r.sku,
      name: r.name,
      category: r.category,
      supplierName: r.supplier_name,
      stockOnHand: Number(r.stock_on_hand),
      reorderPoint: Number(r.reorder_point),
      unitCostCents: Number(r.unit_cost_cents),
      similarity: Number(r.similarity.toFixed(4)),
    }));

  if (matches.length === 0) {
    return {
      matches: [],
      abstained: true,
      message: `No catalog SKU matched '${input.query}' closely enough.`,
    };
  }

  return {
    matches,
    abstained: false,
    message: `Found ${matches.length} catalog item(s) matching '${input.query}'.`,
  };
}
