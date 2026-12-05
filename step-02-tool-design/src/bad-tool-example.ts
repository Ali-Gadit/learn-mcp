import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Deliberately poorly designed tool example for Step 02 comparison only.
 * This is NOT registered on the deployed server.
 *
 * Anti-patterns demonstrated:
 * 1. Vague name (`do_note`) that merges read, write, and delete operations.
 * 2. Loose schema (`z.string()`, `z.any()`) with no enum, lengths, or .describe().
 * 3. Non-descriptive summary ("Manage notes.") with no disambiguation.
 * 4. Missing annotations (host cannot auto-approve reads or guard deletes).
 * 5. Throws opaque raw errors ("ERR_404") instead of recoverable isError hints.
 * 6. Stores state in module-level memory (lost/inconsistent across Worker isolates).
 */
const moduleMemoryNotes = new Map<string, unknown>();

export function registerBadToolExample(server: McpServer): void {
  server.registerTool(
    "do_note",
    {
      description: "Manage notes.",
      inputSchema: z.object({
        action: z.string().optional(),
        id: z.string().optional(),
        data: z.any().optional(),
      }),
    },
    async ({ action, id, data }) => {
      if (action === "get") {
        const found = id ? moduleMemoryNotes.get(id) : undefined;
        if (!found) {
          throw new Error("ERR_404");
        }
        return { content: [{ type: "text", text: JSON.stringify(found) }] };
      }

      if (action === "save") {
        const key = id ?? String(Date.now());
        moduleMemoryNotes.set(key, data);
        return { content: [{ type: "text", text: "ok" }] };
      }

      if (action === "remove" && id) {
        moduleMemoryNotes.delete(id);
        return { content: [{ type: "text", text: "ok" }] };
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify([...moduleMemoryNotes.entries()]),
          },
        ],
      };
    },
  );
}
