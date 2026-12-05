import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

async function callMcp(
  method: string,
  params: Record<string, unknown> = {},
  id: number = 1,
): Promise<JsonRpcResponse> {
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params,
    }),
  });

  expect(response.status).toBe(200);
  const contentType = response.headers.get("content-type") ?? "";
  const raw = await response.text();

  if (contentType.includes("text/event-stream")) {
    const dataLine = raw
      .split(/\r?\n/)
      .find((line) => line.startsWith("data: "));
    if (!dataLine) {
      throw new Error(`Expected SSE data line in response: ${raw}`);
    }
    return JSON.parse(dataLine.slice("data: ".length)) as JsonRpcResponse;
  }

  return JSON.parse(raw) as JsonRpcResponse;
}

describe("learn-mcp-step-01", () => {
  it("serves health check on /health and 404 on unknown routes", async () => {
    const health = await exports.default.fetch("http://localhost/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      status: "ok",
      server: "learn-mcp-step-01",
    });

    const missing = await exports.default.fetch("http://localhost/unknown");
    expect(missing.status).toBe(404);
  });

  it("advertises greet and get_time via tools/list", async () => {
    const body = await callMcp("tools/list");
    expect(body.error).toBeUndefined();

    const tools = body.result?.tools as Array<{
      name: string;
      annotations?: { readOnlyHint?: boolean };
    }>;
    const names = tools.map((t) => t.name);
    expect(names).toContain("greet");
    expect(names).toContain("get_time");

    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
    }
  });

  it("handles 20 concurrent greet calls without leaking state between requests", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `StockroomUser-${i + 1}`);

    const responses = await Promise.all(
      names.map((name, idx) =>
        callMcp("tools/call", { name: "greet", arguments: { name } }, idx + 1),
      ),
    );

    responses.forEach((body, idx) => {
      const expectedName = names[idx];
      expect(body.error).toBeUndefined();

      const result = body.result as {
        isError?: boolean;
        content: Array<{ type: string; text: string }>;
        structuredContent: { greeting: string; name: string };
      };
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent.name).toBe(expectedName);
      expect(result.content[0]?.text).toContain(expectedName);
    });
  });

  it("returns current time for valid IANA timezones and a recoverable error for invalid ones", async () => {
    const valid = await callMcp("tools/call", {
      name: "get_time",
      arguments: { timezone: "Asia/Karachi" },
    });
    const validResult = valid.result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
      structuredContent: { timezone: string; formattedTime: string; isoUtc: string };
    };
    expect(validResult.isError).not.toBe(true);
    expect(validResult.structuredContent.timezone).toBe("Asia/Karachi");
    expect(validResult.content[0]?.text).toContain("Asia/Karachi");

    const invalid = await callMcp("tools/call", {
      name: "get_time",
      arguments: { timezone: "Mars/Olympus_Mons" },
    });
    const invalidResult = invalid.result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
    };
    expect(invalidResult.isError).toBe(true);
    expect(invalidResult.content[0]?.text).toContain("Invalid IANA timezone");
  });
});
