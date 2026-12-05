import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const GreetInput = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Name cannot be empty")
    .max(100, "Name must be 100 characters or fewer")
    .describe("Name of the person to greet."),
});

const GreetOutput = z.object({
  greeting: z.string(),
  name: z.string(),
});

const GetTimeInput = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "Optional IANA timezone name (e.g. 'Asia/Karachi', 'America/New_York', or 'UTC'). Defaults to 'UTC'.",
    ),
});

const GetTimeOutput = z.object({
  timezone: z.string(),
  formattedTime: z.string(),
  isoUtc: z.string(),
});

/**
 * Builds a fresh McpServer instance per request so concurrent calls
 * never share mutable server or request state across the Worker isolate.
 */
function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  server.registerTool(
    "greet",
    {
      title: "Greet User",
      description:
        "Return a friendly greeting for the given person's name. Use this when asked to greet someone; do not use it for time or timezone questions.",
      inputSchema: GreetInput,
      outputSchema: GreetOutput,
      annotations: {
        title: "Greet User",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom's MCP server.`;
      const output = { greeting, name };
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get Current Time",
      description:
        "Return the current date and time, optionally formatted for an IANA timezone such as 'Asia/Karachi' or 'UTC'. Use this for time questions; do not use it for greetings.",
      inputSchema: GetTimeInput,
      outputSchema: GetTimeOutput,
      annotations: {
        title: "Get Current Time",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ timezone }) => {
      const tz = timezone ?? "UTC";
      const now = new Date();

      let formattedTime: string;
      try {
        formattedTime = new Intl.DateTimeFormat("en-US", {
          timeZone: tz,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Invalid IANA timezone "${tz}". Pass a valid IANA timezone such as "UTC", "Asia/Karachi", or "America/New_York", or omit timezone to use UTC.`,
            },
          ],
        };
      }

      const output = {
        timezone: tz,
        formattedTime,
        isoUtc: now.toISOString(),
      };

      return {
        content: [
          {
            type: "text",
            text: `Current time in ${tz}: ${formattedTime} (${output.isoUtc})`,
          },
        ],
        structuredContent: output,
      };
    },
  );

  return server;
}

// Create the stateless Streamable HTTP handler once at module scope.
const mcpHandler = createMcpHandler(createServer);

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }

    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({
        status: "ok",
        server: "learn-mcp-step-01",
      });
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
