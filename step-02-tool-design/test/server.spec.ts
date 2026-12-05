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

describe("learn-mcp-step-02", () => {
  it("advertises the four notes tools with accurate annotations", async () => {
    const body = await callMcp("tools/list");
    expect(body.error).toBeUndefined();

    const tools = body.result?.tools as Array<{
      name: string;
      annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
      };
    }>;

    const byName = new Map(tools.map((t) => [t.name, t]));
    expect([...byName.keys()].sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_notes",
    ]);

    expect(byName.get("list_notes")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("get_note")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("create_note")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("create_note")?.annotations?.destructiveHint).toBe(false);
    expect(byName.get("delete_note")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("delete_note")?.annotations?.destructiveHint).toBe(true);
  });

  it("creates, lists summaries, gets untrusted body, and deletes notes in KV", async () => {
    const created = await callMcp("tools/call", {
      name: "create_note",
      arguments: {
        title: "Karachi Foods Q4 pricing",
        body: "Requested 5% volume discount on SKU-102.",
        tag: "pricing",
      },
    });
    const createdResult = created.result as {
      isError?: boolean;
      structuredContent: { id: string; title: string; tag: string };
    };
    expect(createdResult.isError).not.toBe(true);
    const noteId = createdResult.structuredContent.id;
    expect(noteId).toBeTruthy();

    // list_notes returns compact summaries without full body text
    const listed = await callMcp("tools/call", {
      name: "list_notes",
      arguments: { tag: "pricing", limit: 10 },
    });
    const listedResult = listed.result as {
      structuredContent: {
        notes: Array<Record<string, unknown>>;
        nextCursor: string | null;
      };
    };
    const found = listedResult.structuredContent.notes.find(
      (n) => n.id === noteId,
    );
    expect(found).toBeDefined();
    expect(found?.body).toBeUndefined();

    // get_note wraps user note text with untrusted-data markers
    const fetched = await callMcp("tools/call", {
      name: "get_note",
      arguments: { id: noteId },
    });
    const fetchedResult = fetched.result as {
      content: Array<{ text: string }>;
      structuredContent: { id: string; body: string };
    };
    expect(fetchedResult.content[0]?.text).toContain(
      "BEGIN UNTRUSTED USER NOTE DATA",
    );
    expect(fetchedResult.structuredContent.body).toBe(
      "Requested 5% volume discount on SKU-102.",
    );

    // delete_note removes it, and subsequent get_note returns recoverable error
    const deleted = await callMcp("tools/call", {
      name: "delete_note",
      arguments: { id: noteId },
    });
    expect(
      (deleted.result as { structuredContent: { deleted: boolean } })
        .structuredContent.deleted,
    ).toBe(true);

    const afterDelete = await callMcp("tools/call", {
      name: "get_note",
      arguments: { id: noteId },
    });
    const missingResult = afterDelete.result as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(missingResult.isError).toBe(true);
    expect(missingResult.content[0]?.text).toContain("list_notes");
  });

  it("paginates notes with cursor and handles concurrent creates without loss", async () => {
    const creates = await Promise.all(
      ["Note A", "Note B", "Note C"].map((title, idx) =>
        callMcp(
          "tools/call",
          {
            name: "create_note",
            arguments: { title, body: `Body ${idx}`, tag: "sales" },
          },
          idx + 10,
        ),
      ),
    );
    expect(creates).toHaveLength(3);

    const page1 = await callMcp("tools/call", {
      name: "list_notes",
      arguments: { limit: 2 },
    });
    const page1Data = (
      page1.result as {
        structuredContent: {
          notes: Array<{ id: string }>;
          nextCursor: string | null;
        };
      }
    ).structuredContent;
    expect(page1Data.notes).toHaveLength(2);
    expect(page1Data.nextCursor).not.toBeNull();

    const page2 = await callMcp("tools/call", {
      name: "list_notes",
      arguments: { limit: 2, cursor: page1Data.nextCursor! },
    });
    const page2Data = (
      page2.result as {
        structuredContent: { notes: Array<{ id: string }> };
      }
    ).structuredContent;
    expect(page2Data.notes.length).toBeGreaterThanOrEqual(1);
    expect(page2Data.notes[0]?.id).not.toBe(page1Data.notes[0]?.id);
  });

  it("returns recoverable errors for missing delete IDs and invalid inputs", async () => {
    const missingDelete = await callMcp("tools/call", {
      name: "delete_note",
      arguments: { id: "nonexistent-note-id" },
    });
    const missingResult = missingDelete.result as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(missingResult.isError).toBe(true);
    expect(missingResult.content[0]?.text).toContain("list_notes");

    const invalidCreate = await callMcp("tools/call", {
      name: "create_note",
      arguments: { title: "   ", body: "Valid body", tag: "general" },
    });
    expect((invalidCreate.result as { isError?: boolean }).isError).toBe(true);
  });
});
