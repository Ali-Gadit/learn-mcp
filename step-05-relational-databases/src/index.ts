import { requireMcpAuth } from "@better-auth/mcp";
import { oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { createBetterAuth } from "./auth-config";
import { withPgClient } from "./db";
import { renderConsentPage, renderLoginPage } from "./pages";
import {
  answerBusinessQuestion,
  BusinessQuestionSchema,
  compareDesigns,
  DesignComparisonTypeSchema,
  describeSalesSchema,
} from "./sales";
import {
  getTenantContext,
  isOrgAdmin,
  listCompanyMembers,
  resolveTenantContext,
  runWithTenantContext,
} from "./tenant";

const DescribeSchemaOutput = z.object({
  tables: z.array(
    z.object({
      schema: z.string(),
      table: z.string(),
      normalFormStage: z.string(),
      columns: z.array(
        z.object({
          name: z.string(),
          dataType: z.string(),
          nullable: z.boolean(),
        }),
      ),
      primaryKey: z.array(z.string()),
      foreignKeys: z.array(
        z.object({
          columns: z.array(z.string()),
          referencesTable: z.string(),
          referencesColumns: z.array(z.string()),
        }),
      ),
    }),
  ),
});

const AnswerBusinessQuestionInput = z.object({
  question: BusinessQuestionSchema.describe(
    "Named Stockroom sales analytics question to run via fixed, parameterized SQL for your company.",
  ),
});

const AnswerBusinessQuestionOutput = z.object({
  question: BusinessQuestionSchema,
  summary: z.string(),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))),
});

const CompareDesignsInput = z.object({
  comparison: DesignComparisonTypeSchema.describe(
    "Which spreadsheet anomaly vs. 3NF improvement to inspect side by side.",
  ),
});

const CompareDesignsOutput = z.object({
  comparison: DesignComparisonTypeSchema,
  normalFormRule: z.string(),
  flatSpreadsheetRows: z.array(
    z.record(z.string(), z.union([z.string(), z.number(), z.null()])),
  ),
  normalized3nfRows: z.array(
    z.record(z.string(), z.union([z.string(), z.number(), z.null()])),
  ),
  explanation: z.string(),
});

const ListCompanyMembersOutput = z.object({
  organizationId: z.string(),
  members: z.array(
    z.object({
      userId: z.string(),
      name: z.string(),
      email: z.string(),
      role: z.string(),
    }),
  ),
});

/**
 * Builds a fresh McpServer per request; every sales tool scopes SQL queries
 * exclusively to the signed-in company (`orgId`) verified in D1.
 */
function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-05",
    version: "0.1.0",
  });

  server.registerTool(
    "describe_schema",
    {
      title: "Describe Sales Schema",
      description:
        "Inspect Stockroom's Postgres sales tables, columns, primary keys, foreign keys, and 1NF-3NF design stages (compact structure with no sample rows).",
      inputSchema: z.object({}),
      outputSchema: DescribeSchemaOutput,
      annotations: {
        title: "Describe Sales Schema",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      getTenantContext();
      const result = await withPgClient(env.DATABASE_URL, (client) =>
        describeSalesSchema(client),
      );
      const summary = result.tables
        .map(
          (t) =>
            `${t.schema}.${t.table} (PK: ${t.primaryKey.join(", ") || "none"}) — ${t.columns.length} cols [${t.normalFormStage}]`,
        )
        .join("\n");

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer Sales Business Question",
      description:
        "Run one of ten fixed, parameterized SQL queries (monthly_revenue, top_products, best_customers, revenue_by_category, orders_by_city, average_order_value, repeat_customers, historical_price_impact, monthly_order_volume, customer_order_summary) scoped to your company's 3NF sales database.",
      inputSchema: AnswerBusinessQuestionInput,
      outputSchema: AnswerBusinessQuestionOutput,
      annotations: {
        title: "Answer Sales Business Question",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ question }) => {
      const tenant = getTenantContext();
      const result = await withPgClient(env.DATABASE_URL, (client) =>
        answerBusinessQuestion(client, tenant.orgId, question),
      );

      return {
        content: [
          {
            type: "text",
            text: `${result.summary}\n${JSON.stringify(result.rows, null, 2)}`,
          },
        ],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare Flat vs 3NF Design",
      description:
        "Compare the messy staging.flat_sales spreadsheet against the normalized 3NF tables to inspect specific update, 1NF multi-value, price-history, or delete anomalies for your company.",
      inputSchema: CompareDesignsInput,
      outputSchema: CompareDesignsOutput,
      annotations: {
        title: "Compare Flat vs 3NF Design",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ comparison }) => {
      const tenant = getTenantContext();
      const result = await withPgClient(env.DATABASE_URL, (client) =>
        compareDesigns(client, tenant.orgId, comparison),
      );

      return {
        content: [
          {
            type: "text",
            text: `${result.normalFormRule}: ${result.explanation}\n\nFlat rows: ${JSON.stringify(result.flatSpreadsheetRows)}\n3NF rows: ${JSON.stringify(result.normalized3nfRows)}`,
          },
        ],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List Company Members",
      description:
        "Admin-only tool that returns members and roles in your signed-in Stockroom company workspace.",
      inputSchema: z.object({}),
      outputSchema: ListCompanyMembersOutput,
      annotations: {
        title: "List Company Members",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      const tenant = getTenantContext();
      if (!isOrgAdmin(tenant.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `403 Forbidden: role '${tenant.role}' cannot list company members. Ask an organization admin or owner.`,
            },
          ],
        };
      }

      const members = await listCompanyMembers(env.AUTH_DB, tenant.orgId);
      return {
        content: [
          {
            type: "text",
            text: members
              .map((m) => `- ${m.name} <${m.email}> (${m.role})`)
              .join("\n"),
          },
        ],
        structuredContent: {
          organizationId: tenant.orgId,
          members,
        },
      };
    },
  );

  return server;
}

const mcpHandler = createMcpHandler(createServer);

export function createWorkerAuth(runtimeEnv: Env) {
  return createBetterAuth({
    database: runtimeEnv.AUTH_DB,
    d1: runtimeEnv.AUTH_DB,
    secret: runtimeEnv.BETTER_AUTH_SECRET,
    baseURL: runtimeEnv.BETTER_AUTH_URL,
  });
}

export default {
  async fetch(
    request: Request,
    envArg: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    const baseUrl = envArg.BETTER_AUTH_URL.replace(/\/$/, "");
    const resourceUrl = `${baseUrl}/mcp`;

    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({
        status: "ok",
        server: "learn-mcp-step-05",
      });
    }

    if (url.pathname === "/login" && request.method === "GET") {
      return renderLoginPage();
    }

    if (url.pathname === "/consent" && request.method === "GET") {
      return renderConsentPage();
    }

    const auth = createWorkerAuth(envArg);

    if (
      url.pathname === "/.well-known/oauth-authorization-server" &&
      (request.method === "GET" || request.method === "OPTIONS")
    ) {
      return oauthProviderAuthServerMetadata(auth)(request);
    }

    if (
      url.pathname.startsWith("/.well-known/oauth-protected-resource") ||
      url.pathname.startsWith("/api/auth")
    ) {
      return auth.handler(request);
    }

    if (url.pathname === "/mcp") {
      const protectedMcp = requireMcpAuth(
        auth,
        async (req, claims) => {
          const tenant = await resolveTenantContext(envArg.AUTH_DB, claims);
          if (!tenant) {
            return Response.json(
              {
                jsonrpc: "2.0",
                error: {
                  code: -32001,
                  message:
                    "Forbidden: caller is not an active member of the requested organization.",
                },
                id: null,
              },
              { status: 403 },
            );
          }

          return runWithTenantContext(tenant, () =>
            mcpHandler(req, envArg, ctx),
          );
        },
        {
          resource: resourceUrl,
          challengeScopes: ["openid", "profile", "email", "offline_access"],
        },
      );

      return protectedMcp(request);
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
