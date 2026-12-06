import { classifyHost } from "@better-auth/core/utils/host";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Checks whether a hostname is a non-public local/internal name that must
 * never be fetched for Client ID Metadata Documents (SSRF protection).
 */
function isBlockedHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal")
  );
}

/**
 * Workers-compatible CIMD metadata fetcher.
 * - Requires HTTPS and GET/HEAD only.
 * - Blocks localhost/internal names and RFC 6890 non-public IP literals.
 * - Uses `redirect: "manual"` and explicitly rejects HTTP 301/302/303/307/308.
 * - Allows HTTP 304 Not Modified through so Better Auth's ETag/If-None-Match
 *   revalidation works cleanly.
 */
export function createCimdFetcher(
  fetchImpl: typeof fetch = fetch,
): ClientMetadataResourceFetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.protocol !== "https:") {
      throw new TypeError("CIMD fetcher requires an HTTPS URL.");
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      throw new TypeError("CIMD fetcher supports only GET and HEAD.");
    }

    if (isBlockedHostname(url.hostname)) {
      throw new TypeError(`CIMD fetcher blocked internal host "${url.hostname}".`);
    }

    const hostClass = classifyHost(url.hostname);
    if (hostClass.literal !== "fqdn" && hostClass.kind !== "public") {
      throw new TypeError(
        `CIMD fetcher blocked non-public address "${url.hostname}".`,
      );
    }

    const response = await fetchImpl(request, { redirect: "manual" });

    if (REDIRECT_STATUSES.has(response.status)) {
      throw new TypeError(
        `CIMD fetcher refuses HTTP redirects (received ${response.status}).`,
      );
    }

    return response;
  };
}
