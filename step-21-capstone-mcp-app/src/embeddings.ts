export const EMBEDDING_DIMENSIONS = 1024;
export const BGE_M3_MODEL = "@cf/baai/bge-m3";

export interface EmbedOptions {
  ai?: Ai;
  useTestEmbedder?: boolean;
  apiToken?: string;
  accountId?: string;
}

const SYNONYM_BUCKETS: Array<[RegExp, number[]]> = [
  [/\b(discount|rebate|promo|promotion|off|markdown|cap|limit|early|settlement)\b/g, [0, 1, 2]],
  [/\b(new|first|onboarding|intro|introductory|surcharge|courier|emergency|next-day)\b/g, [3, 4]],
  [/\b(return|returns|refund|refunds|exchange|restock|restocking|rejection|reject)\b/g, [5, 6, 7]],
  [/\b(opened|open|unsealed|used|damaged|defective|doa|seal|seals|broken|defect)\b/g, [8, 9]],
  [/\b(credit|invoice|net|payment|billing|overdue|terms|moq|minimum)\b/g, [10, 11, 12]],
  [/\b(vaccine|vaccines|cold|chilled|refrigerated|freeze|freezer|temperature|celsius|yogurt|dairy)\b/g, [13, 14, 15]],
  [/\b(rice|basmati|saffron|grain|sacks|bags|dry)\b/g, [16, 17]],
  [/\b(oil|olive|bottle|bottles|pantry|carton|cartons)\b/g, [18, 19]],
  [/\b(spice|spices|cardamom|pouch|pouches|moisture|humidity)\b/g, [20, 21]],
  [/\b(mailer|mailers|box|boxes|packaging|kraft|shelf|labels|thermal|roll)\b/g, [22, 23]],
  [/\b(rfid|tag|tags|dock|gate|inventory|sensor|iot)\b/g, [24, 25]],
  [/\b(approval|manager|director|vp|admin|written|authorize)\b/g, [26, 27]],
  [/\b(warranty|calibration|extended|guarantee|coverage)\b/g, [28, 29]],
];

function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function l2Normalize(vec: number[]): number[] {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    normSq += vec[i]! * vec[i]!;
  }
  const norm = Math.sqrt(normSq);
  if (norm === 0) {
    vec[0] = 1;
    return vec;
  }
  for (let i = 0; i < vec.length; i++) {
    vec[i] = vec[i]! / norm;
  }
  return vec;
}

/**
 * Deterministic 1,024-dim semantic-bucket + hashed n-gram embedder used when
 * USE_TEST_EMBEDDER=true or in offline CI without Cloudflare credentials.
 */
export function deterministicTestEmbed(texts: string[]): number[][] {
  return texts.map((rawText) => {
    const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    const lower = rawText.toLowerCase();

    for (const [pattern, dims] of SYNONYM_BUCKETS) {
      const matches = lower.match(pattern);
      if (matches) {
        const weight = Math.min(matches.length, 3) * 3.0;
        for (const d of dims) {
          vec[d] = vec[d]! + weight;
        }
      }
    }

    const tokens = lower.match(/[a-z0-9]{2,}/g) ?? [];
    for (const token of tokens) {
      const bucket = 64 + (fnv1a(token) % (EMBEDDING_DIMENSIONS - 64));
      vec[bucket] = vec[bucket]! + 1.0;

      if (token.length >= 4) {
        for (let i = 0; i <= token.length - 3; i++) {
          const tri = token.slice(i, i + 3);
          const triBucket = 64 + (fnv1a(`tri:${tri}`) % (EMBEDDING_DIMENSIONS - 64));
          vec[triBucket] = vec[triBucket]! + 0.35;
        }
      }
    }

    return l2Normalize(vec);
  });
}

export function assertValidEmbeddings(
  vectors: unknown,
  expectedCount: number,
): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new Error(
      `Expected ${expectedCount} embedding vector(s) from ${BGE_M3_MODEL}, got ${Array.isArray(vectors) ? vectors.length : typeof vectors}.`,
    );
  }

  for (let i = 0; i < vectors.length; i++) {
    const vec = vectors[i];
    if (!Array.isArray(vec) || vec.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Embedding[${i}] has ${Array.isArray(vec) ? vec.length : typeof vec} dimensions; expected ${EMBEDDING_DIMENSIONS}.`,
      );
    }
    for (let j = 0; j < vec.length; j++) {
      if (typeof vec[j] !== "number" || !Number.isFinite(vec[j])) {
        throw new Error(`Embedding[${i}][${j}] is not a finite number.`);
      }
    }
  }

  return vectors as number[][];
}

/**
 * Embeds text passages or search queries with `@cf/baai/bge-m3` (1,024 dims).
 * Passages and queries MUST share the same model so cosine distance stays valid.
 */
export async function embed(
  texts: string[],
  opts: EmbedOptions = {},
): Promise<number[][]> {
  if (texts.length === 0) {
    return [];
  }

  if (opts.useTestEmbedder || (!opts.ai && !opts.apiToken)) {
    return assertValidEmbeddings(deterministicTestEmbed(texts), texts.length);
  }

  if (opts.ai) {
    const res = (await opts.ai.run(BGE_M3_MODEL, {
      text: texts,
    })) as { data?: unknown };
    return assertValidEmbeddings(res?.data, texts.length);
  }

  if (!opts.accountId || !opts.apiToken) {
    throw new Error(
      "Missing CLOUDFLARE_ACCOUNT_ID or WORKERS_AI_API_TOKEN for Workers AI REST embedding.",
    );
  }

  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${opts.accountId}/ai/run/${BGE_M3_MODEL}`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${opts.apiToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: texts }),
    },
  );
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Workers AI REST error ${response.status}: ${body}`);
  }
  const json = (await response.json()) as {
    success?: boolean;
    result?: { data?: unknown };
  };
  return assertValidEmbeddings(json.result?.data, texts.length);
}

export function formatPgVector(vector: number[]): string {
  if (vector.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Cannot format vector of length ${vector.length}; expected ${EMBEDDING_DIMENSIONS}.`,
    );
  }
  return `[${vector.join(",")}]`;
}
