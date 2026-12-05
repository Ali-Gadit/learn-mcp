import { requireMcpAuth } from "@better-auth/mcp";
import { oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { createBetterAuth } from "./auth-config";
import { forTenant } from "./db";
import { renderConsentPage, renderLoginPage } from "./pages";
import {
  createOrder,
  CreateOrderInputSchema,
  getSalesSummary,
  listOrders,
  ListOrdersFilterSchema,
  listReferenceCatalog,
  OrderStatusSchema,
  SummaryGroupBySchema,
} from "./sales";
import {
  getTenantContext,
  isOrgAdmin,
  listCompanyMembers,
  resolveTenantContext,
  runWithTenantContext,
} from "./tenant";

const OrderSummarySchema = z.object({
  order_id: z.string(),
  order_date: z.string(),
  status: z.string(),
  total_cents: z.number(),
  customer_id: z.string(),
  customer_name: z.string(),
  city: z.string(),
  line_count: z.number(),
});

const ListOrdersOutputSchema = z.object({
  orders: z.array(OrderSummarySchema),
  nextCursor: z.string().nullable(),
});

const GetSalesSummaryInputSchema = z.object({
  groupBy: SummaryGroupBySchema.describe(
    "How to aggregate sales totals: 'month', 'product', or 'customer'.",
  ),
  fromDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format.")
    .optional(),
  toDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format.")
    .optional(),
});

const GetSalesSummaryOutputSchema = z.object({
  groupBy: SummaryGroupBySchema,
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))),
});

const CreateOrderOutputSchema = z.object({
  orderId: z.string(),
  customerId: z.string(),
  customerName: z.string(),
  orderDate: z.string(),
  status: z.string(),
  totalCents: z.number(),
  items: z.array(
    z.object({
      lineNumber: z.number(),
      productId: z.string(),
      productName: z.string(),
      quantity: z.number(),
      unitPriceCents: z.number(),
    }),
  ),
});

const CatalogOutputSchema = z.object({
  customers: z.array(
    z.object({
      customer_id: z.string(),
      name: z.string(),
      city: z.string(),
    }),
  ),
  products: z.array(
    z.object({
      product_id: z.string(),
      sku: z.string(),
      name: z.string(),
      current_price_cents: z.number(),
    }),
  ),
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
 * Builds a fresh McpServer per request; every Postgres query runs through
 * Cloudflare Hyperdrive inside a `forTenant` transaction with Forced RLS.
 */
function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-06",
    version: "0.1.0",
  });

  server.registerTool(
    "list_orders",
    {
      title: "List Company Orders",
      description:
        "Browse your Stockroom company's orders with optional date range, customerId, productId, or status filters and cursor pagination (1-20 per page).",
      inputSchema: ListOrdersFilterSchema,
      outputSchema: ListOrdersOutputSchema,
      annotations: {
        title: "List Company Orders",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async (filters) => {
      const tenant = getTenantContext();
      const result = await forTenant(
        env.HYPERDRIVE.connectionString,
        tenant,
        (tx) => listOrders(tx, tenant.orgId, filters),
      );

      if (!result.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: result.error }],
        };
      }

      const text =
        result.orders.length === 0
          ? "No orders matched those filters."
          : result.orders
              .map(
                (o) =>
                  `- ${o.order_id} (${o.order_date}) | ${o.customer_name} (${o.city}) | $${(o.total_cents / 100).toFixed(2)} [${o.status}]`,
              )
              .join("\n") +
            (result.nextCursor ? `\nNext cursor: ${result.nextCursor}` : "");

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          orders: result.orders,
          nextCursor: result.nextCursor,
        },
      };
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Compute revenue and volume summaries grouped by 'month', 'product', or 'customer' (with optional YYYY-MM-DD date filters) inside your company.",
      inputSchema: GetSalesSummaryInputSchema,
      outputSchema: GetSalesSummaryOutputSchema,
      annotations: {
        title: "Get Sales Summary",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async (args) => {
      const tenant = getTenantContext();
      const result = await forTenant(
        env.HYPERDRIVE.connectionString,
        tenant,
        (tx) => getSalesSummary(tx, tenant.orgId, args),
      );

      return {
        content: [
          {
            type: "text",
            text: `Sales summary by ${result.groupBy}:\n${JSON.stringify(result.rows, null, 2)}`,
          },
        ],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "list_catalog_and_customers",
    {
      title: "List Customers & Products",
      description:
        "List your company's active customer IDs and product IDs with current catalog prices before calling create_order.",
      inputSchema: z.object({}),
      outputSchema: CatalogOutputSchema,
      annotations: {
        title: "List Customers & Products",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      const tenant = getTenantContext();
      const result = await forTenant(
        env.HYPERDRIVE.connectionString,
        tenant,
        (tx) => listReferenceCatalog(tx, tenant.orgId),
      );

      return {
        content: [
          {
            type: "text",
            text: `Customers (${result.customers.length}): ${result.customers.map((c) => `${c.customer_id} (${c.name})`).join(", ")}\nProducts (${result.products.length}): ${result.products.map((p) => `${p.product_id} ($${(p.current_price_cents / 100).toFixed(2)})`).join(", ")}`,
          },
        ],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create Customer Order",
      description:
        "Record a new customer order and its line items in a single atomic transaction, snapshotting each product's current catalog price into unit_price_cents.",
      inputSchema: CreateOrderInputSchema,
      outputSchema: CreateOrderOutputSchema,
      annotations: {
        title: "Create Customer Order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async (input) => {
      const tenant = getTenantContext();
      const result = await forTenant(
        env.HYPERDRIVE.connectionString,
        tenant,
        (tx) => createOrder(tx, tenant.orgId, input),
      );

      if (!result.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: result.error }],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Created order ${result.order.orderId} for ${result.order.customerName} on ${result.order.orderDate} — total $${(result.order.totalCents / 100).toFixed(2)} across ${result.order.items.length} line item(s).`,
          },
        ],
        structuredContent: result.order,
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
        server: "learn-mcp-step-06",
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
