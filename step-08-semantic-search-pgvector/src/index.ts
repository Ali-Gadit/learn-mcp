import { requireMcpAuth } from "@better-auth/mcp";
import { oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { createBetterAuth } from "./auth-config";
import {
  CompanySettingsSchema,
  createCompanyInvitation,
  getCompanySettings,
  InviteMemberInputSchema,
  removeCompanyMember,
  RemoveMemberInputSchema,
  updateCompanySettings,
  UpdateCompanySettingsInputSchema,
} from "./company";
import { forResolvedTenant } from "./db";
import { type EmbedOptions } from "./embeddings";
import {
  renderAcceptInvitePage,
  renderConsentPage,
  renderLoginPage,
} from "./pages";
import {
  createOrder,
  CreateOrderInputSchema,
  getSalesSummary,
  listOrders,
  ListOrdersFilterSchema,
  listReferenceCatalog,
  SummaryGroupBySchema,
} from "./sales";
import {
  AddPolicyDocumentInputSchema,
  FindProductsInputSchema,
  findProductsByMeaning,
  SearchSalesPolicyInputSchema,
  searchSalesPolicy,
  upsertPolicyDocument,
} from "./search";
import {
  getTenantContext,
  isOrgAdmin,
  listCompanyMembers,
  listUserCompanies,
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

const ListMyCompaniesOutput = z.object({
  currentCompanyId: z.string(),
  switchGuidance: z.string(),
  companies: z.array(
    z.object({
      organizationId: z.string(),
      name: z.string(),
      slug: z.string(),
      role: z.string(),
      tier: z.enum(["shared", "dedicated"]),
      isCurrentSessionCompany: z.boolean(),
    }),
  ),
});

const GetCompanySettingsOutput = z.object({
  cacheScope: z.literal("private"),
  cacheHit: z.boolean(),
  settings: CompanySettingsSchema,
});

const InviteMemberOutput = z.object({
  invitationId: z.string(),
  email: z.string(),
  role: z.string(),
  acceptUrl: z.string(),
  expiresAt: z.string(),
});

const RemoveMemberOutput = z.object({
  removedEmail: z.string(),
});

const SearchSalesPolicyOutputSchema = z.object({
  query: z.string(),
  threshold: z.number(),
  abstained: z.boolean(),
  message: z.string(),
  passages: z.array(
    z.object({
      documentId: z.string(),
      title: z.string(),
      line: z.number(),
      content: z.string(),
      similarity: z.number(),
    }),
  ),
});

const FindProductsOutputSchema = z.object({
  query: z.string(),
  products: z.array(
    z.object({
      productId: z.string(),
      sku: z.string(),
      name: z.string(),
      description: z.string(),
      currentPriceCents: z.number(),
      similarity: z.number(),
      matchedBy: z.enum(["semantic", "hybrid"]),
    }),
  ),
});

const AddPolicyDocumentOutputSchema = z.object({
  documentId: z.string(),
  title: z.string(),
  passageCount: z.number(),
});

function getEmbedOptions(runtimeEnv: Env): EmbedOptions {
  const withVars = runtimeEnv as Env & {
    AI?: Ai;
    USE_TEST_EMBEDDER?: string;
  };
  return {
    ai: withVars.AI,
    useTestEmbedder: withVars.USE_TEST_EMBEDDER === "true",
  };
}

/**
 * Builds a fresh McpServer per request; no tool accepts org_id or user_id arguments
 * and no tool knows whether the caller routes to shared RLS or a dedicated database.
 */
function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-08",
    version: "0.1.0",
  });

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search Company Sales Policy",
      description:
        "Semantic search over your Stockroom company's discount, returns, and credit rules in pgvector. Returns up to 3 passages with documentId and line citations, or abstains cleanly if no rule clears the similarity threshold.",
      inputSchema: SearchSalesPolicyInputSchema,
      outputSchema: SearchSalesPolicyOutputSchema,
      annotations: {
        title: "Search Company Sales Policy",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ query }) => {
      const tenant = getTenantContext();
      const result = await forResolvedTenant(env, tenant, (tx) =>
        searchSalesPolicy(tx, tenant.orgId, query, getEmbedOptions(env), {
          tier: tenant.tier,
        }),
      );

      const text = result.abstained
        ? `${result.message} (threshold=${result.threshold})`
        : result.passages
            .map(
              (p) =>
                `[${p.documentId}#L${p.line} | sim=${p.similarity}] ${p.content}`,
            )
            .join("\n") + `\n\n${result.message}`;

      return {
        content: [{ type: "text", text }],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find Products by Meaning or SKU",
      description:
        "Hybrid semantic + SKU search across your company's active product catalog using pgvector description embeddings plus exact/partial SKU boost.",
      inputSchema: FindProductsInputSchema,
      outputSchema: FindProductsOutputSchema,
      annotations: {
        title: "Find Products by Meaning or SKU",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ query, limit }) => {
      const tenant = getTenantContext();
      const result = await forResolvedTenant(env, tenant, (tx) =>
        findProductsByMeaning(
          tx,
          tenant.orgId,
          query,
          limit,
          getEmbedOptions(env),
          tenant.tier,
        ),
      );

      const text =
        result.products.length === 0
          ? "No active catalog products found."
          : result.products
              .map(
                (p) =>
                  `- ${p.sku} (${p.productId}) | ${p.name} | $${(p.currentPriceCents / 100).toFixed(2)} | sim=${p.similarity} [${p.matchedBy}] — ${p.description}`,
              )
              .join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or Update Company Policy Document",
      description:
        "Admin-only tool to upload or replace one of your company's policy documents, split it into rule passages, embed with bge-m3, and store it scoped to your company.",
      inputSchema: AddPolicyDocumentInputSchema,
      outputSchema: AddPolicyDocumentOutputSchema,
      annotations: {
        title: "Add or Update Company Policy Document",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async (input) => {
      const tenant = getTenantContext();
      if (!isOrgAdmin(tenant.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `403 Forbidden: role '${tenant.role}' cannot update policy documents. Ask a company admin or owner.`,
            },
          ],
        };
      }

      const result = await forResolvedTenant(env, tenant, (tx) =>
        upsertPolicyDocument(tx, tenant.orgId, input, getEmbedOptions(env)),
      );

      return {
        content: [
          {
            type: "text",
            text: `Indexed policy '${result.documentId}' (${result.title}) across ${result.passageCount} rule passage(s).`,
          },
        ],
        structuredContent: result,
      };
    },
  );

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
      const result = await forResolvedTenant(env, tenant, (tx) =>
        listOrders(tx, tenant.orgId, filters),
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
      const result = await forResolvedTenant(env, tenant, (tx) =>
        getSalesSummary(tx, tenant.orgId, args),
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
      const result = await forResolvedTenant(env, tenant, (tx) =>
        listReferenceCatalog(tx, tenant.orgId),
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
      const result = await forResolvedTenant(env, tenant, (tx) =>
        createOrder(tx, tenant.orgId, input),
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
    "list_my_companies",
    {
      title: "List My Companies",
      description:
        "Show the Stockroom companies you belong to and which one your current connector token is bound to. No tool switches companies; reconnect to pick another workspace.",
      inputSchema: z.object({}),
      outputSchema: ListMyCompaniesOutput,
      annotations: {
        title: "List My Companies",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      const tenant = getTenantContext();
      const companies = await listUserCompanies(
        env.AUTH_DB,
        tenant.userId,
        tenant.orgId,
      );
      const switchGuidance =
        "To work in a different company, disconnect and reconnect this MCP connector and pick that company on the consent screen. A token stays bound to one company for its lifetime.";

      return {
        content: [
          {
            type: "text",
            text:
              companies
                .map(
                  (c) =>
                    `- ${c.name} (${c.organizationId}) | role=${c.role} | tier=${c.tier}${c.isCurrentSessionCompany ? " [ACTIVE]" : ""}`,
                )
                .join("\n") + `\n\n${switchGuidance}`,
          },
        ],
        structuredContent: {
          currentCompanyId: tenant.orgId,
          switchGuidance,
          companies,
        },
      };
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get Company Settings",
      description:
        "Read your current company's currency, fiscal year start month, and high-value order alert threshold (cached privately per company in Workers KV).",
      inputSchema: z.object({}),
      outputSchema: GetCompanySettingsOutput,
      annotations: {
        title: "Get Company Settings",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      const tenant = getTenantContext();
      const result = await forResolvedTenant(env, tenant, (tx) =>
        getCompanySettings(env.SETTINGS_KV, tx, tenant),
      );

      return {
        content: [
          {
            type: "text",
            text: `Settings (${result.cacheHit ? "KV cache hit" : "Postgres"}): currency=${result.settings.currency}, fiscalYearStartMonth=${result.settings.fiscalYearStartMonth}, highValueThresholdCents=${result.settings.highValueThresholdCents}`,
          },
        ],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update Company Settings",
      description:
        "Admin-only tool to update your company's currency, fiscal year start month (1-12), or high-value order threshold, clearing the tenant KV cache.",
      inputSchema: UpdateCompanySettingsInputSchema,
      outputSchema: CompanySettingsSchema,
      annotations: {
        title: "Update Company Settings",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async (patch) => {
      const tenant = getTenantContext();
      if (!isOrgAdmin(tenant.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `403 Forbidden: role '${tenant.role}' cannot update company settings. Ask a company admin or owner.`,
            },
          ],
        };
      }

      const updated = await forResolvedTenant(env, tenant, (tx) =>
        updateCompanySettings(env.SETTINGS_KV, tx, tenant, patch),
      );

      return {
        content: [
          {
            type: "text",
            text: `Updated company settings: currency=${updated.currency}, fiscalYearStartMonth=${updated.fiscalYearStartMonth}, highValueThresholdCents=${updated.highValueThresholdCents}.`,
          },
        ],
        structuredContent: updated,
      };
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite Company Member",
      description:
        "Admin-only tool to invite a teammate by email into your current company workspace. Returns a sign-in acceptance link for a matching verified email.",
      inputSchema: InviteMemberInputSchema,
      outputSchema: InviteMemberOutput,
      annotations: {
        title: "Invite Company Member",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async (input) => {
      const tenant = getTenantContext();
      if (!isOrgAdmin(tenant.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `403 Forbidden: role '${tenant.role}' cannot invite members. Ask a company admin or owner.`,
            },
          ],
        };
      }

      const res = await createCompanyInvitation(
        env.AUTH_DB,
        tenant,
        env.BETTER_AUTH_URL,
        input,
      );
      if (!res.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: res.error }],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Invited ${res.email} (${res.role}). Share this acceptance link (requires verified email match): ${res.acceptUrl}`,
          },
        ],
        structuredContent: {
          invitationId: res.invitationId,
          email: res.email,
          role: res.role,
          acceptUrl: res.acceptUrl,
          expiresAt: res.expiresAt,
        },
      };
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove Company Member",
      description:
        "Admin-only destructive tool that removes a member (by email) from your current company. Their existing token loses access on its very next request.",
      inputSchema: RemoveMemberInputSchema,
      outputSchema: RemoveMemberOutput,
      annotations: {
        title: "Remove Company Member",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
      },
    },
    async ({ email }) => {
      const tenant = getTenantContext();
      if (!isOrgAdmin(tenant.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `403 Forbidden: role '${tenant.role}' cannot remove company members. Ask a company admin or owner.`,
            },
          ],
        };
      }

      const res = await removeCompanyMember(env.AUTH_DB, tenant, email);
      if (!res.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: res.error }],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Removed ${res.removedEmail} from this company. Any active connector tokens for this workspace will fail on their next request.`,
          },
        ],
        structuredContent: { removedEmail: res.removedEmail },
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
        server: "learn-mcp-step-08",
      });
    }

    if (url.pathname === "/login" && request.method === "GET") {
      return renderLoginPage();
    }

    if (url.pathname === "/consent" && request.method === "GET") {
      return renderConsentPage();
    }

    if (url.pathname === "/accept-invite" && request.method === "GET") {
      return renderAcceptInvitePage(url.searchParams.get("id") ?? "");
    }

    const auth = createWorkerAuth(envArg);

    // Accept organization invitation only for an authenticated user whose verified email matches.
    if (url.pathname === "/api/invitations/accept" && request.method === "POST") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session?.user) {
        return Response.json(
          { error: "Sign in before accepting an invitation." },
          { status: 401 },
        );
      }

      if (!session.user.emailVerified) {
        return Response.json(
          {
            error:
              "Forbidden: verified email is required to accept a company invitation.",
          },
          { status: 403 },
        );
      }

      const body = (await request.json().catch(() => null)) as {
        invitationId?: string;
      } | null;
      const invitationId = body?.invitationId?.trim();
      if (!invitationId) {
        return Response.json(
          { error: "Missing invitationId." },
          { status: 400 },
        );
      }

      const inv = await envArg.AUTH_DB.prepare(
        `SELECT i.id, i.organizationId, i.email, i.role, i.status, i.expiresAt, o.name AS organizationName
         FROM invitation i
         JOIN organization o ON o.id = i.organizationId
         WHERE i.id = ?
         LIMIT 1`,
      )
        .bind(invitationId)
        .first<{
          id: string;
          organizationId: string;
          email: string;
          role: string;
          status: string;
          expiresAt: number;
          organizationName: string;
        }>();

      if (!inv || inv.status !== "pending" || inv.expiresAt < Date.now()) {
        return Response.json(
          { error: "Invitation is invalid or expired." },
          { status: 404 },
        );
      }

      if (inv.email.toLowerCase() !== session.user.email.toLowerCase()) {
        return Response.json(
          { error: "Forbidden: invitation email does not match your account." },
          { status: 403 },
        );
      }

      await envArg.AUTH_DB.batch([
        envArg.AUTH_DB.prepare(
          `INSERT INTO member (id, organizationId, userId, role, createdAt)
           VALUES (?, ?, ?, ?, ?)`,
        ).bind(
          crypto.randomUUID(),
          inv.organizationId,
          session.user.id,
          inv.role,
          Date.now(),
        ),
        envArg.AUTH_DB.prepare(
          "UPDATE invitation SET status = 'accepted' WHERE id = ?",
        ).bind(inv.id),
      ]);

      return Response.json({
        accepted: true,
        organizationId: inv.organizationId,
        organizationName: inv.organizationName,
        role: inv.role,
      });
    }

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
