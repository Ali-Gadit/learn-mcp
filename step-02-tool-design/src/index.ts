import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import {
  createNote,
  deleteNote,
  formatUntrustedNoteText,
  getNote,
  listNotes,
  NoteRecordSchema,
  NoteSummarySchema,
  NoteTagSchema,
} from "./notes";

const ListNotesInput = z.object({
  tag: NoteTagSchema.optional().describe(
    "Optional category filter ('sales', 'follow_up', 'pricing', or 'general'). Omit to list notes across all tags.",
  ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(20)
    .default(10)
    .describe("Maximum note summaries per page (1 to 20, default 10)."),
  cursor: z
    .string()
    .min(1)
    .optional()
    .describe("Pagination cursor returned by a previous list_notes call."),
});

const ListNotesOutput = z.object({
  notes: z.array(NoteSummarySchema),
  nextCursor: z.string().nullable(),
});

const NoteIdInput = z.object({
  id: z
    .string()
    .trim()
    .min(1, "Note ID is required.")
    .max(100)
    .describe("Unique note ID returned by list_notes or create_note."),
});

const CreateNoteInput = z.object({
  title: z
    .string()
    .trim()
    .min(1, "Title cannot be empty.")
    .max(120, "Title must be 120 characters or fewer.")
    .describe("Short, clear title for the customer or account note."),
  body: z
    .string()
    .trim()
    .min(1, "Note body cannot be empty.")
    .max(4000, "Note body must be 4000 characters or fewer.")
    .describe("Full note contents."),
  tag: NoteTagSchema.default("general"),
});

const DeleteNoteOutput = z.object({
  deleted: z.boolean(),
  id: z.string(),
});

/**
 * Builds a fresh McpServer per request so no request state lives in isolate memory.
 * All notes persist in Workers KV (env.NOTES).
 */
function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
    version: "0.1.0",
  });

  server.registerTool(
    "list_notes",
    {
      title: "List Account Notes",
      description:
        "Browse saved Stockroom account notes as compact summaries (ID, title, tag, updatedAt) with optional tag filtering and cursor pagination. Does not return full note text — call get_note with an ID to read a note's body.",
      inputSchema: ListNotesInput,
      outputSchema: ListNotesOutput,
      annotations: {
        title: "List Account Notes",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ tag, limit, cursor }) => {
      const result = await listNotes(env.NOTES, { tag, limit, cursor });
      const summaryLines =
        result.notes.length === 0
          ? "No notes found."
          : result.notes
              .map((n) => `- [${n.tag}] ${n.title} (id: ${n.id})`)
              .join("\n");
      const cursorNote = result.nextCursor
        ? `\nMore results available. Pass cursor "${result.nextCursor}" to load the next page.`
        : "";

      return {
        content: [
          {
            type: "text",
            text: `Found ${result.notes.length} note(s):\n${summaryLines}${cursorNote}`,
          },
        ],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get Account Note",
      description:
        "Read the full body and metadata of one Stockroom account note by its ID. Use list_notes first if you do not have the exact note ID.",
      inputSchema: NoteIdInput,
      outputSchema: NoteRecordSchema,
      annotations: {
        title: "Get Account Note",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ id }) => {
      const note = await getNote(env.NOTES, id);
      if (!note) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `No note exists with ID "${id}". Call list_notes to see available note IDs.`,
            },
          ],
        };
      }

      return {
        content: [{ type: "text", text: formatUntrustedNoteText(note) }],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create Account Note",
      description:
        "Save a new Stockroom account note in Workers KV with a title, body, and category tag ('sales', 'follow_up', 'pricing', or 'general'). Returns the newly created note ID and metadata.",
      inputSchema: CreateNoteInput,
      outputSchema: NoteRecordSchema,
      annotations: {
        title: "Create Account Note",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ title, body, tag }) => {
      const created = await createNote(env.NOTES, { title, body, tag });
      return {
        content: [
          {
            type: "text",
            text: `Created note "${created.title}" (ID: ${created.id}, tag: ${created.tag}). Note: Workers KV is eventually consistent across edge locations.`,
          },
        ],
        structuredContent: created,
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete Account Note",
      description:
        "Permanently delete a Stockroom account note by its exact ID. Call list_notes first if you need to confirm the ID before deleting.",
      inputSchema: NoteIdInput,
      outputSchema: DeleteNoteOutput,
      annotations: {
        title: "Delete Account Note",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
      },
    },
    async ({ id }) => {
      const deleted = await deleteNote(env.NOTES, id);
      if (!deleted) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Cannot delete note "${id}" because no note with that ID exists. Call list_notes to verify valid note IDs.`,
            },
          ],
        };
      }

      return {
        content: [{ type: "text", text: `Deleted note "${id}".` }],
        structuredContent: { deleted: true, id },
      };
    },
  );

  return server;
}

const mcpHandler = createMcpHandler(createServer);

export default {
  async fetch(
    request: Request,
    _env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      return mcpHandler(request, _env, ctx);
    }

    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({
        status: "ok",
        server: "learn-mcp-step-02",
      });
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
