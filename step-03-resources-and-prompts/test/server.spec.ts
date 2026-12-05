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

describe("learn-mcp-step-03", () => {
  it("exposes notes as note://{id} resources via resources/list and resources/read", async () => {
    const created = await callMcp("tools/call", {
      name: "create_note",
      arguments: {
        title: "Multan Cold Storage Follow-up",
        body: "Send revised cold-chain quote by Thursday.",
        tag: "follow_up",
      },
    });
    const noteId = (
      created.result as { structuredContent: { id: string } }
    ).structuredContent.id;

    const listed = await callMcp("resources/list");
    expect(listed.error).toBeUndefined();
    const resources = listed.result?.resources as Array<{
      uri: string;
      name: string;
      mimeType?: string;
    }>;
    const match = resources.find((r) => r.uri === `note://${noteId}`);
    expect(match).toBeDefined();
    expect(match?.name).toBe("Multan Cold Storage Follow-up");

    const templates = await callMcp("resources/templates/list");
    expect(templates.error).toBeUndefined();
    const resourceTemplates = templates.result?.resourceTemplates as Array<{
      uriTemplate: string;
    }>;
    expect(resourceTemplates.some((t) => t.uriTemplate === "note://{id}")).toBe(
      true,
    );

    const read = await callMcp("resources/read", { uri: `note://${noteId}` });
    expect(read.error).toBeUndefined();
    const contents = read.result?.contents as Array<{
      uri: string;
      text: string;
    }>;
    expect(contents[0]?.uri).toBe(`note://${noteId}`);
    expect(contents[0]?.text).toContain("BEGIN UNTRUSTED USER NOTE DATA");
    expect(contents[0]?.text).toContain(
      "Send revised cold-chain quote by Thursday.",
    );

    const missing = await callMcp("resources/read", {
      uri: "note://missing-id",
    });
    expect(missing.error).toBeDefined();
  });

  it("advertises and renders the summarize_notes prompt with and without tag", async () => {
    const listed = await callMcp("prompts/list");
    expect(listed.error).toBeUndefined();
    const prompts = listed.result?.prompts as Array<{
      name: string;
      arguments?: Array<{ name: string; required?: boolean }>;
    }>;
    const summarize = prompts.find((p) => p.name === "summarize_notes");
    expect(summarize).toBeDefined();
    expect(summarize?.arguments?.[0]?.name).toBe("tag");

    const renderedAll = await callMcp("prompts/get", {
      name: "summarize_notes",
      arguments: {},
    });
    expect(renderedAll.error).toBeUndefined();
    const messagesAll = renderedAll.result?.messages as Array<{
      role: string;
      content: { type: string; text: string };
    }>;
    expect(messagesAll[0]?.role).toBe("user");
    expect(messagesAll[0]?.content.text).toContain("across all tags");
    expect(messagesAll[0]?.content.text).toContain("note://");
    expect(messagesAll[0]?.content.text).toContain("list_notes");

    // Claude's prompt UI sends an empty string when an optional field is left blank.
    const renderedBlank = await callMcp("prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "" },
    });
    expect(renderedBlank.error).toBeUndefined();
    const messagesBlank = renderedBlank.result?.messages as Array<{
      content: { text: string };
    }>;
    expect(messagesBlank[0]?.content.text).toContain("across all tags");

    const renderedPricing = await callMcp("prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "pricing" },
    });
    const messagesPricing = renderedPricing.result?.messages as Array<{
      content: { text: string };
    }>;
    expect(messagesPricing[0]?.content.text).toContain('tagged "pricing"');
  });

  it("keeps Step 02 tools working alongside resources and prompts", async () => {
    const created = await callMcp("tools/call", {
      name: "create_note",
      arguments: {
        title: "Faisalabad Retail Quote",
        body: "Quote 50 cartons at standard rate.",
        tag: "pricing",
      },
    });
    const noteId = (
      created.result as { structuredContent: { id: string } }
    ).structuredContent.id;

    const deleted = await callMcp("tools/call", {
      name: "delete_note",
      arguments: { id: noteId },
    });
    expect(
      (deleted.result as { structuredContent: { deleted: boolean } })
        .structuredContent.deleted,
    ).toBe(true);
  });
});
