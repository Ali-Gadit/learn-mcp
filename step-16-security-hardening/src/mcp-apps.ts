import type { McpServer } from "@modelcontextprotocol/server";

export const RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";
export const RESOURCE_URI_META_KEY = "ui/resourceUri";
export const EXTENSION_ID = "io.modelcontextprotocol/ui";

export interface UiResourceCsp {
  connectDomains?: string[];
  resourceDomains?: string[];
  frameDomains?: string[];
  baseUriDomains?: string[];
}

export interface UiResourceMeta {
  csp?: UiResourceCsp;
  prefersBorder?: boolean;
  domain?: string;
}

export interface UiToolMeta {
  resourceUri?: string;
  visibility?: Array<"model" | "app">;
}

/**
 * Registers a tool linked to a `ui://` MCP Apps resource using `@modelcontextprotocol/server` v2,
 * writing both `_meta.ui.resourceUri` and `_meta["ui/resourceUri"]` for full Claude & ChatGPT compatibility.
 */
export function registerAppTool(
  server: McpServer,
  name: string,
  config: Record<string, unknown> & {
    _meta: {
      ui?: UiToolMeta;
      [RESOURCE_URI_META_KEY]?: string;
      [key: string]: unknown;
    };
  },
  cb: (...args: any[]) => any,
) {
  const rawMeta = config._meta;
  const uri = rawMeta.ui?.resourceUri ?? rawMeta[RESOURCE_URI_META_KEY];
  const normalizedMeta: Record<string, unknown> = { ...rawMeta };
  if (uri) {
    normalizedMeta.ui = { ...(rawMeta.ui ?? {}), resourceUri: uri };
    normalizedMeta[RESOURCE_URI_META_KEY] = uri;
  }

  return server.registerTool(
    name,
    {
      ...(config as any),
      _meta: normalizedMeta,
    },
    cb as any,
  );
}

/**
 * Registers an inline self-contained MCP Apps `ui://` resource with `text/html;profile=mcp-app`.
 */
export function registerAppResource(
  server: McpServer,
  name: string,
  uri: string,
  metadata: Record<string, unknown> & {
    mimeType?: string;
    _meta?: { ui?: UiResourceMeta; [key: string]: unknown };
  },
  readCb: () => Promise<{
    contents: Array<{
      uri: string;
      mimeType?: string;
      text: string;
      _meta?: { ui?: UiResourceMeta; [key: string]: unknown };
    }>;
  }>,
) {
  return server.registerResource(
    name,
    uri,
    {
      mimeType: RESOURCE_MIME_TYPE,
      ...(metadata as any),
    },
    async () => {
      const res = await readCb();
      return {
        contents: res.contents.map((item) => ({
          ...item,
          mimeType: item.mimeType ?? RESOURCE_MIME_TYPE,
        })),
      };
    },
  );
}

/**
 * Truncates an array payload only if serialized JSON exceeds `maxBytes` (default 130 KB),
 * preventing host payload caps from breaking widget `ontoolresult` parsing.
 */
export function budgetPayloadArray<T>(
  rows: T[],
  maxBytes = 130_000,
): { rows: T[]; truncatedCount: number } {
  const fullJson = JSON.stringify(rows);
  if (fullJson.length <= maxBytes || rows.length === 0) {
    return { rows, truncatedCount: 0 };
  }
  const avgRowBytes = Math.max(1, Math.ceil(fullJson.length / rows.length));
  const keepCount = Math.max(1, Math.floor(maxBytes / avgRowBytes));
  const kept = rows.slice(0, keepCount);
  while (kept.length > 1 && JSON.stringify(kept).length > maxBytes) {
    kept.pop();
  }
  return {
    rows: kept,
    truncatedCount: rows.length - kept.length,
  };
}
