import { requireMcpAuth } from "@better-auth/mcp";
import { oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import { McpServer, inputRequired } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import {
  kpiOverviewHtml,
  opsBoardHtml,
  orderFormHtml,
  ordersTableHtml,
  planStatusHtml,
  salesChartHtml,
  taskStatusHtml,
} from "../dist/widgets/bundles";
import { createBetterAuth } from "./auth-config";
import { BillingMeter } from "./billing-do";
import {
  createPlanUpgradeCheckout,
  enforceMonthlyToolQuota,
  getActiveBillingRequestContext,
  getCompanyBillingRecord,
  getCompanyPlanStatus,
  GetMyPlanOutputSchema,
  handleStripeWebhook,
  resolveDirectoryMode,
  runWithBillingRequestContext,
  UpgradePlanInputSchema,
  UpgradePlanOutputSchema,
} from "./billing";
import {
  getOperationsOverview,
  GetOperationsOverviewOutputSchema,
  getSalesKpiOverview,
  GetSalesKpiOverviewInputSchema,
  GetSalesKpiOverviewOutputSchema,
} from "./dashboard";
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
  BulkImportOrdersInputSchema,
  BulkImportOrdersOutputSchema,
  canImportOrders,
  enqueueBulkOrderImport,
  getImportStatus,
  GetImportStatusInputSchema,
  GetImportStatusOutputSchema,
  handleOrderImportQueueBatch,
  parseAndValidateOrderCsv,
  type ImportQueueMessage,
} from "./importer";
import {
  budgetPayloadArray,
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "./mcp-apps";
import {
  createTraceContext,
  logToolCallEvent,
  runWithTraceContext,
} from "./observability";
import {
  renderAcceptInvitePage,
  renderBillingNoticePage,
  renderConsentPage,
  renderLoginPage,
  renderPrivacyPage,
  renderTermsPage,
} from "./pages";
import {
  CompanyPlaybookSchema,
  updateCompanyPlaybook,
  UpdateCompanyPlaybookInputSchema,
} from "./playbook";
import {
  cancelOrder,
  CancelOrderInputSchema,
  CancelOrderOutputSchema,
  createOrder,
  CreateOrderInputSchema,
  getSalesSummary,
  listOrders,
  ListOrdersFilterSchema,
  listReferenceCatalog,
  SummaryGroupBySchema,
} from "./sales";
import {
  buildDestructiveElicitationChallenge,
  isToolScopeAuthorized,
  listAuditLogsForCompany,
  mintDestructiveConfirmationToken,
  recordAuditLog,
  redactSensitiveText,
  UNTRUSTED_DATA_NOTICE,
  verifyDestructiveConfirmationToken,
  verifyTokenClaimsDefenseInDepth,
} from "./security";
import {
  AddPolicyDocumentInputSchema,
  FindProductsInputSchema,
  findProductsByMeaning,
  SearchSalesPolicyInputSchema,
  searchSalesPolicy,
  upsertPolicyDocument,
} from "./search";
import { createStockroomSkillsExtension } from "./skills";
import {
  getTenantContext,
  isOrgAdmin,
  listCompanyMembers,
  listUserCompanies,
  resolveTenantContext,
  runWithTenantContext,
  type TenantContext,
} from "./tenant";
import { getUserStateStub, UserState } from "./user-state";
import {
  enqueueOutboxEvents,
  type EventQueueMessage,
  handleEventsExtensionRequest,
  handleEventsQueueBatch,
  listRecentCompanyEvents,
  ListRecentEventsInputSchema,
  ListRecentEventsOutputSchema,
  subscribeToCompanyEvents,
  SubscribeEventsInputSchema,
  SubscribeEventsOutputSchema,
  withEventsCapabilityOnInitialize,
} from "./events";
import {
  ApproveReportInputSchema,
  ApproveReportOutputSchema,
  approveSalesReport,
  GenerateSalesReportInputSchema,
  GenerateSalesReportWorkflow,
  GetReportStatusInputSchema,
  GetReportStatusOutputSchema,
  getReportStatus,
  StartSalesReportInputSchema,
  StartSalesReportOutputSchema,
  startSalesReport,
} from "./workflow";
import {
  handleTaskExtensionRequest,
  type JsonRpcRequestPayload,
  TASK_STATUS_WIDGET_URI,
  withTasksCapabilityOnInitialize,
} from "./tasks";

export { BillingMeter, GenerateSalesReportWorkflow, UserState };

const ORDERS_TABLE_URI = "ui://stockroom/orders-table.html";
const SALES_CHART_URI = "ui://stockroom/sales-chart.html";
const ORDER_FORM_URI = "ui://stockroom/order-form.html";
const KPI_OVERVIEW_URI = "ui://stockroom/kpi-overview.html";
const OPS_BOARD_URI = "ui://stockroom/ops-board.html";
const PLAN_STATUS_URI = "ui://stockroom/plan-status.html";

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

const OpenOrderFormInputSchema = z.object({
  suggestedCustomerId: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe("Optional customer ID to preselect in the interactive order form."),
  note: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe("Optional short instruction or context subtitle displayed in the order form header."),
});

const OpenOrderFormOutputSchema = z.object({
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
  suggestedCustomerId: z.string().optional(),
  note: z.string().optional(),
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
  confirmationRequired: z.boolean(),
  confirmationToken: z.string().nullable(),
  expectedPhrase: z.string().nullable(),
  elicitation: z.record(z.string(), z.unknown()).nullable(),
  removedEmail: z.string().nullable(),
  message: z.string(),
});

const ListAuditLogsInputSchema = z.object({
  limit: z.number().int().min(1).max(50).default(20),
});

const ListAuditLogsOutputSchema = z.object({
  logs: z.array(
    z.object({
      auditId: z.string(),
      userId: z.string(),
      toolName: z.string(),
      outcome: z.string(),
      durationMs: z.number().int(),
      summary: z.string(),
      createdAt: z.string(),
    }),
  ),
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

const AddToDraftInputSchema = z
  .object({
    customerId: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .describe("Optional customer ID for this draft order."),
    productId: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .describe("Product ID to add or increment in the draft order."),
    quantity: z
      .number()
      .int()
      .min(1)
      .max(10000)
      .optional()
      .describe("Positive integer quantity (1-10000) to add to the draft."),
    orderDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format.")
      .optional(),
    status: z.enum(["pending", "completed"]).optional(),
  })
  .refine(
    (v) =>
      v.customerId !== undefined ||
      (v.productId !== undefined && v.quantity !== undefined) ||
      v.status !== undefined ||
      v.orderDate !== undefined,
    {
      message:
        "Provide customerId, status, orderDate, or both productId and quantity.",
    },
  )
  .refine((v) => (v.productId === undefined) === (v.quantity === undefined), {
    message: "Provide both productId and quantity together when adding a product line.",
  });

const DraftOrderOutputSchema = z.object({
  hasDraft: z.boolean(),
  draftId: z.string().nullable(),
  customerId: z.string().nullable(),
  customerName: z.string().nullable(),
  status: z.enum(["pending", "completed"]).nullable(),
  orderDate: z.string().nullable(),
  estimatedTotalCents: z.number(),
  expiresAt: z.string().nullable(),
  items: z.array(
    z.object({
      productId: z.string(),
      productName: z.string().nullable(),
      quantity: z.number(),
      unitPriceCents: z.number().nullable(),
      lineTotalCents: z.number().nullable(),
    }),
  ),
});

const ClearDraftOutputSchema = z.object({
  cleared: z.boolean(),
  draftId: z.string().nullable(),
});

const SubmitDraftInputSchema = z.object({
  customerId: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe("Optional customer ID if not yet set on the draft."),
  status: z.enum(["pending", "completed"]).optional(),
  orderDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD format.")
    .optional(),
});

async function enforceWriteRateLimit(
  runtimeEnv: Env,
  tenant: Pick<TenantContext, "orgId" | "userId">,
) {
  const stub = getUserStateStub(runtimeEnv, tenant);
  const quota = await stub.consumeWriteQuota();
  if (!quota.allowed) {
    return {
      isError: true as const,
      content: [
        {
          type: "text" as const,
          text: `Rate limit exceeded (${quota.limit} write-tool calls per minute for your user). Wait ${quota.retryAfterSeconds} second(s) and try again after ${quota.resetAt}. Do not retry immediately.`,
        },
      ],
    };
  }
  return null;
}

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
 * Builds a fresh McpServer per request with MCP Apps `ui://` resources, `skills://` playbooks,
 * and widget-linked tools; every call resolves user/org exclusively from the verified token + D1 membership.
 */
const skillsExtension = createStockroomSkillsExtension(env);

function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-20",
    version: "0.4.0",
  });

  skillsExtension.attach(server);

  registerAppResource(
    server,
    "Orders Table Widget",
    ORDERS_TABLE_URI,
    {
      description:
        "Interactive Stockroom company orders table supporting page search, row selection, and cursor paging.",
      _meta: { ui: { prefersBorder: true } },
    },
    async () => ({
      contents: [
        {
          uri: ORDERS_TABLE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: ordersTableHtml,
          _meta: { ui: { prefersBorder: true } },
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Sales Chart Widget",
    SALES_CHART_URI,
    {
      description:
        "Interactive Stockroom sales revenue bar chart supporting monthly, product, and customer views plus CSV export.",
      _meta: { ui: { prefersBorder: true } },
    },
    async () => ({
      contents: [
        {
          uri: SALES_CHART_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: salesChartHtml,
          _meta: { ui: { prefersBorder: true } },
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Order Entry Form Widget",
    ORDER_FORM_URI,
    {
      description:
        "Interactive Stockroom customer order form for selecting customer, status, products, and quantities.",
      _meta: { ui: { prefersBorder: true } },
    },
    async () => ({
      contents: [
        {
          uri: ORDER_FORM_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: orderFormHtml,
          _meta: { ui: { prefersBorder: true } },
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Task Status Widget",
    TASK_STATUS_WIDGET_URI,
    {
      description:
        "Interactive Stockroom MCP Task & sales report monitor displaying Workflow progress stages, input_required prompts, and final summaries.",
      _meta: { ui: { prefersBorder: true } },
    },
    async () => ({
      contents: [
        {
          uri: TASK_STATUS_WIDGET_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: taskStatusHtml,
          _meta: { ui: { prefersBorder: true } },
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Sales KPI & Forecast Widget",
    KPI_OVERVIEW_URI,
    {
      description:
        "Executive KPI card grid & forecast run-rate view backed by Neon revenue totals, UserState DO draft badge, and top drivers.",
      _meta: { ui: { prefersBorder: true } },
    },
    async () => ({
      contents: [
        {
          uri: KPI_OVERVIEW_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: kpiOverviewHtml,
          _meta: { ui: { prefersBorder: true } },
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Operations Board Widget",
    OPS_BOARD_URI,
    {
      description:
        "Live Stockroom operations view combining the user's UserState DO draft order, recent CSV import Queue jobs, and Workflow report runs.",
      _meta: { ui: { prefersBorder: true } },
    },
    async () => ({
      contents: [
        {
          uri: OPS_BOARD_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: opsBoardHtml,
          _meta: { ui: { prefersBorder: true } },
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Plan Status Widget",
    PLAN_STATUS_URI,
    {
      description:
        "Stockroom subscription tier, monthly tool-call meter, and Stripe Checkout upgrade launcher.",
      _meta: {
        ui: {
          prefersBorder: true,
          csp: {
            connectDomains: [],
            resourceDomains: [],
            frameDomains: ["https://checkout.stripe.com"],
          },
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: PLAN_STATUS_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: planStatusHtml,
          _meta: { ui: { prefersBorder: true } },
        },
      ],
    }),
  );

  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "Get Company Plan & Monthly Usage",
      description:
        "Show the current company's subscription tier ('free', 'pro', or 'team'), monthly MCP tool usage against its limit, import batch cap, report cap, and available billing actions.",
      inputSchema: z.object({}),
      outputSchema: GetMyPlanOutputSchema,
      annotations: {
        title: "Get Company Plan & Monthly Usage",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: PLAN_STATUS_URI } },
    },
    async () => {
      const tenant = getTenantContext();
      const { directoryMode } = getActiveBillingRequestContext(env);
      const status = await getCompanyPlanStatus(env, tenant, directoryMode);
      const upgradeNote =
        directoryMode === "chatgpt"
          ? "Directory compliance mode active: manage plan upgrades in the Stockroom web portal."
          : status.upgradeUrl
            ? `Open Checkout URL: ${status.upgradeUrl}`
            : status.planId === "team"
              ? "Company is on the top Stockroom Team tier."
              : status.canManageBilling
                ? "Company admins can run upgrade_plan ('pro' or 'team') to increase limits."
                : `Only owners or admins can upgrade plans (your role: ${status.role}).`;

      return {
        content: [
          {
            type: "text",
            text: `${status.displayName} (${status.status}): ${status.callsUsed}/${status.monthlyCallLimit} tool calls used in ${status.periodYm}; max ${status.maxImportRows} import rows/batch; ${status.reportsUsed}/${status.monthlyReportLimit} reports used. ${upgradeNote}`,
          },
        ],
        structuredContent: status,
        _meta: { ui: { resourceUri: PLAN_STATUS_URI } },
      };
    },
  );

  registerAppTool(
    server,
    "upgrade_plan",
    {
      title: "Upgrade Company Subscription Plan",
      description:
        "Owner/admin only: create a Stripe Test Mode Checkout Session for upgrading the active company to 'pro' ($29/mo) or 'team' ($99/mo) and return a URL-mode elicitation link (never collects card numbers in chat).",
      inputSchema: UpgradePlanInputSchema,
      outputSchema: UpgradePlanOutputSchema,
      annotations: {
        title: "Upgrade Company Subscription Plan",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      _meta: { ui: { resourceUri: PLAN_STATUS_URI } },
    },
    async ({ planId }) => {
      const tenant = getTenantContext();
      const { directoryMode, origin } = getActiveBillingRequestContext(env);
      const checkout = await createPlanUpgradeCheckout(
        env,
        tenant,
        origin,
        planId,
        directoryMode,
      );
      if (!checkout.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: checkout.error }],
        };
      }

      const promptMsg = `Complete your Stockroom ${planId.toUpperCase()} upgrade securely on Stripe Checkout (Test Mode). Do not enter card numbers in chat.`;
      const elicitation = inputRequired({
        requestState: checkout.sessionId,
        inputRequests: {
          checkout: inputRequired.elicitUrl({
            message: promptMsg,
            url: checkout.checkoutUrl,
          }),
        },
      });

      return {
        content: [
          {
            type: "text",
            text: `${promptMsg}\nCheckout URL: ${checkout.checkoutUrl}\nSession ID: ${checkout.sessionId}`,
          },
        ],
        structuredContent: {
          sessionId: checkout.sessionId,
          planId: checkout.planId,
          checkoutUrl: checkout.checkoutUrl,
          stripeMode: checkout.stripeMode,
          elicitation: elicitation as unknown as Record<string, unknown>,
          message: promptMsg,
        },
        _meta: { ui: { resourceUri: PLAN_STATUS_URI } },
      };
    },
  );

  registerAppTool(
    server,
    "get_sales_kpi_overview",
    {
      title: "Get Sales KPI & Forecast Snapshot (KPI Overview Widget)",
      description:
        "Render the Sales KPI & Forecast widget with executive metrics (completed revenue, pending pipeline, projected run-rate, top customer/product, high-value count, and active draft badge). Ideal for broad executive check-ins like 'how did we do last quarter?'.",
      inputSchema: GetSalesKpiOverviewInputSchema,
      outputSchema: GetSalesKpiOverviewOutputSchema,
      annotations: {
        title: "Get Sales KPI & Forecast Snapshot",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: { ui: { resourceUri: KPI_OVERVIEW_URI } },
    },
    async (input) => {
      const tenant = getTenantContext();
      const snapshot = await getSalesKpiOverview(env, tenant, input);
      return {
        content: [
          {
            type: "text",
            text: `KPI Snapshot (${snapshot.fromDate}..${snapshot.toDate}): completed=$${(snapshot.completedRevenueCents / 100).toFixed(2)}, pending=$${(snapshot.pendingRevenueCents / 100).toFixed(2)}, projected=$${(snapshot.projectedPeriodRevenueCents / 100).toFixed(2)}, orders=${snapshot.totalOrders}, activeDraftSkus=${snapshot.activeDraftItemCount}.`,
          },
        ],
        structuredContent: snapshot,
        _meta: { ui: { resourceUri: KPI_OVERVIEW_URI } },
      };
    },
  );

  registerAppTool(
    server,
    "get_operations_overview",
    {
      title: "Get Operations Workspace Overview (Operations Board Widget)",
      description:
        "Render the Operations Board widget combining the signed-in user's UserState DO draft order, recent CSV bulk imports from Neon, and durable sales report Workflow status.",
      inputSchema: z.object({}),
      outputSchema: GetOperationsOverviewOutputSchema,
      annotations: {
        title: "Get Operations Workspace Overview",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: { ui: { resourceUri: OPS_BOARD_URI } },
    },
    async () => {
      const tenant = getTenantContext();
      const ops = await getOperationsOverview(env, tenant);
      return {
        content: [
          {
            type: "text",
            text: `Operations Overview: draft=${ops.draft.hasDraft ? `${ops.draft.items.length} SKU(s)` : "empty"}, recentImports=${ops.recentImports.length}, recentReports=${ops.recentReports.length}, queuedEvents=${ops.recentEventsCount}.`,
          },
        ],
        structuredContent: ops,
        _meta: { ui: { resourceUri: OPS_BOARD_URI } },
      };
    },
  );

  registerAppTool(
    server,
    "list_orders",
    {
      title: "List Company Orders (Orders Table Widget)",
      description:
        "Render the Orders Table widget and return 1-20 paginated orders per page for your Stockroom company (totals in cents; optional YYYY-MM-DD fromDate/toDate, customerId, productId, status filters, and opaque cursor).",
      inputSchema: ListOrdersFilterSchema,
      outputSchema: ListOrdersOutputSchema,
      annotations: {
        title: "List Company Orders",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: { ui: { resourceUri: ORDERS_TABLE_URI } },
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

      const budgeted = budgetPayloadArray(result.orders);
      const text =
        budgeted.rows.length === 0
          ? "No orders matched those filters."
          : `${UNTRUSTED_DATA_NOTICE}\n` +
            budgeted.rows
              .map(
                (o) =>
                  `- ${o.order_id} (${o.order_date}) | ${o.customer_name} (${o.city}) | $${(o.total_cents / 100).toFixed(2)} [${o.status}]`,
              )
              .join("\n") +
            (result.nextCursor ? `\nNext cursor: ${result.nextCursor}` : "");

      return {
        content: [{ type: "text", text }],
        structuredContent: {
          orders: budgeted.rows,
          nextCursor: result.nextCursor,
        },
      };
    },
  );

  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Get Sales Summary (Revenue Chart Widget)",
      description:
        "Render the Sales Revenue Chart widget and compute company non-cancelled order totals in minor units (cents) grouped by 'month', 'product', or 'customer' with optional YYYY-MM-DD date filters.",
      inputSchema: GetSalesSummaryInputSchema,
      outputSchema: GetSalesSummaryOutputSchema,
      annotations: {
        title: "Get Sales Summary",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: { ui: { resourceUri: SALES_CHART_URI } },
    },
    async (args) => {
      const tenant = getTenantContext();
      const result = await forResolvedTenant(env, tenant, (tx) =>
        getSalesSummary(tx, tenant.orgId, args),
      );

      const budgeted = budgetPayloadArray(result.rows);
      return {
        content: [
          {
            type: "text",
            text: `Sales summary by ${result.groupBy}:\n${JSON.stringify(budgeted.rows, null, 2)}`,
          },
        ],
        structuredContent: {
          groupBy: result.groupBy,
          rows: budgeted.rows,
        },
      };
    },
  );

  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open Order Entry Form Widget",
      description:
        "Open the interactive Order Entry Form widget pre-loaded with active company customers and catalog products when the user has not yet supplied exact line items.",
      inputSchema: OpenOrderFormInputSchema,
      outputSchema: OpenOrderFormOutputSchema,
      annotations: {
        title: "Open Order Entry Form",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: { ui: { resourceUri: ORDER_FORM_URI } },
    },
    async ({ suggestedCustomerId, note }) => {
      const tenant = getTenantContext();
      const catalog = await forResolvedTenant(env, tenant, (tx) =>
        listReferenceCatalog(tx, tenant.orgId),
      );

      const budgetedCustomers = budgetPayloadArray(catalog.customers, 60_000).rows;
      const budgetedProducts = budgetPayloadArray(catalog.products, 60_000).rows;

      return {
        content: [
          {
            type: "text",
            text: [
              "Order Entry Form ready.",
              `Customers (${budgetedCustomers.length}): ${budgetedCustomers.map((c) => `${c.customer_id} (${c.name})`).join(", ")}`,
              `Products (${budgetedProducts.length}): ${budgetedProducts.map((p) => `${p.product_id} ($${(p.current_price_cents / 100).toFixed(2)})`).join(", ")}`,
            ].join("\n"),
          },
        ],
        structuredContent: {
          customers: budgetedCustomers,
          products: budgetedProducts,
          ...(suggestedCustomerId ? { suggestedCustomerId } : {}),
          ...(note ? { note } : {}),
        },
      };
    },
  );

  server.registerTool(
    "list_catalog_and_customers",
    {
      title: "List Customers & Products",
      description:
        "List active customer IDs and product IDs with authoritative catalog prices in cents for your company.",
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
        "Create a customer order with 1-25 line items in one atomic transaction using authoritative catalog prices in cents. Call only once customerId, productId, and integer quantities (1-10000) are confirmed.",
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
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;

      const result = await forResolvedTenant(env, tenant, (tx) =>
        createOrder(tx, tenant.orgId, input),
      );

      if (!result.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: result.error }],
        };
      }

      if (result.events && result.events.length > 0) {
        await enqueueOutboxEvents(env, tenant, result.events);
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
    "cancel_order",
    {
      title: "Cancel Customer Order (Sealed Confirmation)",
      description:
        "Destructive tool to cancel a company order. Returns an elicitation confirmation challenge and HMAC-sealed confirmationToken on the first call; pass back confirmationToken + confirmText matching the orderId to execute.",
      inputSchema: CancelOrderInputSchema,
      outputSchema: CancelOrderOutputSchema,
      annotations: {
        title: "Cancel Customer Order",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
      },
    },
    async ({ orderId, confirmationToken, confirmText }) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;

      const canonicalArgs = { orderId };

      if (!confirmationToken && !confirmText) {
        const lookup = await forResolvedTenant(env, tenant, async (tx) => {
          const res = await tx.query<{ order_id: string; status: string; total_cents: number }>(
            "SELECT order_id, status, total_cents FROM orders WHERE org_id = $1 AND order_id = $2 LIMIT 1",
            [tenant.orgId, orderId],
          );
          return res.rows[0] ?? null;
        });

        if (!lookup) {
          return {
            isError: true,
            content: [{ type: "text", text: `Order not found: ${orderId}` }],
          };
        }

        const sealedToken = await mintDestructiveConfirmationToken(
          env,
          tenant,
          "cancel_order",
          canonicalArgs,
          orderId,
        );
        const promptMsg = `Confirm cancelling order ${orderId} ($${(lookup.total_cents / 100).toFixed(2)}, current status=${lookup.status}). Type '${orderId}' to proceed.`;
        const elicitation = buildDestructiveElicitationChallenge({
          message: promptMsg,
          expectedPhrase: orderId,
          requestState: sealedToken,
        });

        return {
          content: [
            {
              type: "text",
              text: `${promptMsg} Retry cancel_order with confirmationToken="${sealedToken}" and confirmText="${orderId}".`,
            },
          ],
          structuredContent: {
            confirmationRequired: true,
            confirmationToken: sealedToken,
            expectedPhrase: orderId,
            elicitation: elicitation as unknown as Record<string, unknown>,
            cancelled: false,
            orderId,
            status: lookup.status,
            message: promptMsg,
          },
        };
      }

      const verified = await verifyDestructiveConfirmationToken(
        env,
        tenant,
        "cancel_order",
        canonicalArgs,
        orderId,
        confirmationToken ?? "",
        confirmText,
      );
      if (!verified.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: verified.reason }],
        };
      }

      const cancelled = await forResolvedTenant(env, tenant, (tx) =>
        cancelOrder(tx, tenant.orgId, orderId),
      );
      if (!cancelled.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: cancelled.error }],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Cancelled order ${cancelled.orderId} (status=cancelled).`,
          },
        ],
        structuredContent: {
          confirmationRequired: false,
          confirmationToken: null,
          expectedPhrase: null,
          elicitation: null,
          cancelled: true,
          orderId: cancelled.orderId,
          status: cancelled.status,
          message: `Order ${cancelled.orderId} is now cancelled.`,
        },
      };
    },
  );

  server.registerTool(
    "add_to_draft",
    {
      title: "Add Item to Draft Order",
      description:
        "Add a product quantity (1-10000) or set customerId/status/orderDate on your UserState Durable Object draft order (expires after 24h inactivity). Call view_draft to inspect or submit_draft to finalize.",
      inputSchema: AddToDraftInputSchema,
      outputSchema: DraftOrderOutputSchema,
      annotations: {
        title: "Add to Draft Order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async (input) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;

      const catalog = await forResolvedTenant(env, tenant, (tx) =>
        listReferenceCatalog(tx, tenant.orgId),
      );
      if (
        input.customerId &&
        !catalog.customers.some((c) => c.customer_id === input.customerId)
      ) {
        return {
          isError: true,
          content: [
            { type: "text", text: `Customer not found: ${input.customerId}` },
          ],
        };
      }
      if (
        input.productId &&
        !catalog.products.some((p) => p.product_id === input.productId)
      ) {
        return {
          isError: true,
          content: [
            { type: "text", text: `Product not found: ${input.productId}` },
          ],
        };
      }

      const stub = getUserStateStub(env, tenant);
      const draft = await stub.addToDraft({
        ...(input.customerId !== undefined ? { customerId: input.customerId } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.orderDate !== undefined ? { orderDate: input.orderDate } : {}),
        ...(input.productId !== undefined && input.quantity !== undefined
          ? { items: [{ productId: input.productId, quantity: input.quantity }] }
          : {}),
      });

      const custMap = new Map(catalog.customers.map((c) => [c.customer_id, c]));
      const prodMap = new Map(catalog.products.map((p) => [p.product_id, p]));
      const items = draft.items.map((item) => {
        const prod = prodMap.get(item.productId);
        const unitPrice = prod?.current_price_cents ?? null;
        return {
          productId: item.productId,
          productName: prod?.name ?? null,
          quantity: item.quantity,
          unitPriceCents: unitPrice,
          lineTotalCents: unitPrice !== null ? unitPrice * item.quantity : null,
        };
      });
      const estimatedTotalCents = items.reduce(
        (sum, line) => sum + (line.lineTotalCents ?? 0),
        0,
      );
      const customerName = draft.customerId
        ? (custMap.get(draft.customerId)?.name ?? null)
        : null;

      return {
        content: [
          {
            type: "text",
            text: `Updated draft ${draft.draftId}${customerName ? ` for ${customerName}` : ""}: ${items.length} line item(s), estimated total $${(estimatedTotalCents / 100).toFixed(2)}.`,
          },
        ],
        structuredContent: {
          hasDraft: true,
          draftId: draft.draftId,
          customerId: draft.customerId,
          customerName,
          status: draft.status,
          orderDate: draft.orderDate,
          estimatedTotalCents,
          expiresAt: draft.expiresAt,
          items,
        },
      };
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "View Draft Order",
      description:
        "Read your current UserState Durable Object draft order with live customer details, unit prices, and estimated total in cents.",
      inputSchema: z.object({}),
      outputSchema: DraftOrderOutputSchema,
      annotations: {
        title: "View Draft Order",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      const tenant = getTenantContext();
      const stub = getUserStateStub(env, tenant);
      const draft = await stub.getDraft();
      if (!draft) {
        return {
          content: [{ type: "text", text: "You have no active draft order." }],
          structuredContent: {
            hasDraft: false,
            draftId: null,
            customerId: null,
            customerName: null,
            status: null,
            orderDate: null,
            estimatedTotalCents: 0,
            expiresAt: null,
            items: [],
          },
        };
      }

      const catalog = await forResolvedTenant(env, tenant, (tx) =>
        listReferenceCatalog(tx, tenant.orgId),
      );
      const custMap = new Map(catalog.customers.map((c) => [c.customer_id, c]));
      const prodMap = new Map(catalog.products.map((p) => [p.product_id, p]));
      const items = draft.items.map((item) => {
        const prod = prodMap.get(item.productId);
        const unitPrice = prod?.current_price_cents ?? null;
        return {
          productId: item.productId,
          productName: prod?.name ?? null,
          quantity: item.quantity,
          unitPriceCents: unitPrice,
          lineTotalCents: unitPrice !== null ? unitPrice * item.quantity : null,
        };
      });
      const estimatedTotalCents = items.reduce(
        (sum, line) => sum + (line.lineTotalCents ?? 0),
        0,
      );
      const customerName = draft.customerId
        ? (custMap.get(draft.customerId)?.name ?? null)
        : null;

      return {
        content: [
          {
            type: "text",
            text: `Draft ${draft.draftId}${customerName ? ` for ${customerName}` : ""}: ${items.map((i) => `${i.quantity}x ${i.productId}`).join(", ") || "empty items"} — estimated $${(estimatedTotalCents / 100).toFixed(2)} (expires ${draft.expiresAt}).`,
          },
        ],
        structuredContent: {
          hasDraft: true,
          draftId: draft.draftId,
          customerId: draft.customerId,
          customerName,
          status: draft.status,
          orderDate: draft.orderDate,
          estimatedTotalCents,
          expiresAt: draft.expiresAt,
          items,
        },
      };
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear Draft Order",
      description:
        "Discard your unsubmitted draft order from your UserState Durable Object.",
      inputSchema: z.object({}),
      outputSchema: ClearDraftOutputSchema,
      annotations: {
        title: "Clear Draft Order",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
      },
    },
    async () => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;

      const stub = getUserStateStub(env, tenant);
      const cleared = await stub.clearDraft();
      return {
        content: [
          {
            type: "text",
            text: cleared.cleared
              ? `Cleared draft order ${cleared.draftId}.`
              : "No active draft order to clear.",
          },
        ],
        structuredContent: cleared,
      };
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit Draft Order",
      description:
        "Validate your UserState draft order, save it atomically to Neon via create_order (idempotent per draftId), and clear the draft only after the Neon order is saved.",
      inputSchema: SubmitDraftInputSchema,
      outputSchema: CreateOrderOutputSchema,
      annotations: {
        title: "Submit Draft Order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async (input) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;

      const stub = getUserStateStub(env, tenant);
      const draft = await stub.getDraft();
      if (!draft) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "No active draft order found. Call add_to_draft before submitting.",
            },
          ],
        };
      }
      const customerId = input.customerId ?? draft.customerId;
      if (!customerId) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Draft order has no customerId. Pass customerId in add_to_draft or submit_draft.",
            },
          ],
        };
      }
      if (draft.items.length === 0) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Draft order has no line items. Add at least one product with add_to_draft.",
            },
          ],
        };
      }

      const result = await forResolvedTenant(env, tenant, (tx) =>
        createOrder(
          tx,
          tenant.orgId,
          {
            customerId,
            status: input.status ?? draft.status,
            orderDate: input.orderDate ?? draft.orderDate ?? undefined,
            items: draft.items,
          },
          { draftId: draft.draftId },
        ),
      );

      if (!result.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: result.error }],
        };
      }

      await stub.clearDraft(draft.draftId);
      if (result.events && result.events.length > 0) {
        await enqueueOutboxEvents(env, tenant, result.events);
      }
      return {
        content: [
          {
            type: "text",
            text: `Submitted draft ${draft.draftId} as order ${result.order.orderId} for ${result.order.customerName} on ${result.order.orderDate} — total $${(result.order.totalCents / 100).toFixed(2)}.`,
          },
        ],
        structuredContent: result.order,
      };
    },
  );

  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk Import Orders (CSV Queue)",
      description:
        "Accept CSV order rows (header: customer_id,product_id,quantity,order_date,status; max 500 rows / 100k chars), chunk them into batches of 50 on Cloudflare Queues, and return an importId immediately to track via get_import_status.",
      inputSchema: BulkImportOrdersInputSchema,
      outputSchema: BulkImportOrdersOutputSchema,
      annotations: {
        title: "Bulk Import Orders (CSV Queue)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ csv, confirmationToken, confirmText }) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;

      if (!canImportOrders(tenant.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `403 Forbidden: role '${tenant.role}' is not permitted to import orders.`,
            },
          ],
        };
      }

      const preParsed = parseAndValidateOrderCsv(csv);
      if (!preParsed.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: preParsed.error }],
        };
      }

      if (preParsed.rows.length > 25) {
        const billing = await forResolvedTenant(env, tenant, async (tx) =>
          getCompanyBillingRecord(tx, tenant.orgId),
        );
        if (billing.status === "cancelled") {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Import refused: ${billing.displayName} subscription is cancelled.`,
              },
            ],
          };
        }
        if (preParsed.rows.length > billing.maxImportRows) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Import exceeds plan cap: ${preParsed.rows.length} rows requested, but ${billing.displayName} allows up to ${billing.maxImportRows} rows per batch.`,
              },
            ],
          };
        }

        const expectedPhrase = "IMPORT-BATCH";
        const canonicalArgs = { rowCount: preParsed.rows.length };
        if (!confirmationToken && !confirmText) {
          const sealedToken = await mintDestructiveConfirmationToken(
            env,
            tenant,
            "bulk_import_orders",
            canonicalArgs,
            expectedPhrase,
          );
          const batchCount = Math.ceil(preParsed.rows.length / 50);
          const promptMsg = `Cost confirmation: queuing ${preParsed.rows.length} CSV rows spends 1 tool call + ${batchCount} queue batch(es) against your ${billing.displayName} plan (${billing.maxImportRows} row max/batch). Type '${expectedPhrase}' to proceed.`;
          const elicitation = buildDestructiveElicitationChallenge({
            message: promptMsg,
            expectedPhrase,
            requestState: sealedToken,
          });
          return {
            content: [
              {
                type: "text",
                text: `${promptMsg} Retry bulk_import_orders with confirmationToken="${sealedToken}" and confirmText="${expectedPhrase}".`,
              },
            ],
            structuredContent: {
              status: "confirmation_required" as const,
              totalRows: preParsed.rows.length,
              batchCount,
              confirmationRequired: true,
              confirmationToken: sealedToken,
              expectedPhrase,
              elicitation: elicitation as unknown as Record<string, unknown>,
              message: promptMsg,
            },
          };
        }

        const verified = await verifyDestructiveConfirmationToken(
          env,
          tenant,
          "bulk_import_orders",
          canonicalArgs,
          expectedPhrase,
          confirmationToken ?? "",
          confirmText,
        );
        if (!verified.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: verified.reason }],
          };
        }
      }

      const queued = await enqueueBulkOrderImport(env, tenant, csv);
      if (!queued.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: queued.error }],
        };
      }

      return {
        content: [{ type: "text", text: queued.message }],
        structuredContent: {
          importId: queued.importId,
          status: queued.status,
          totalRows: queued.totalRows,
          batchCount: queued.batchCount,
          message: queued.message,
        },
      };
    },
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Get Bulk Import Status",
      description:
        "Check progress, completion state, and any per-row failure reasons for a CSV bulk import started by your signed-in user inside the current Stockroom company.",
      inputSchema: GetImportStatusInputSchema,
      outputSchema: GetImportStatusOutputSchema,
      annotations: {
        title: "Get Bulk Import Status",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ importId }) => {
      const tenant = getTenantContext();
      const res = await forResolvedTenant(env, tenant, (tx) =>
        getImportStatus(tx, tenant, importId),
      );
      if (!res.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: res.error }],
        };
      }

      const r = res.result;
      const lines = [
        `Import ${r.importId} status: ${r.status} (${r.doneRows}/${r.totalRows} succeeded, ${r.failedRows} failed)`,
      ];
      if (r.refusalReason) {
        lines.push(`Refusal reason: ${r.refusalReason}`);
      }
      if (r.failures.length > 0) {
        lines.push("Sample row failures:");
        for (const f of r.failures) {
          lines.push(`- Row ${f.rowNumber}: ${f.reason}`);
        }
        if (r.omittedFailureCount > 0) {
          lines.push(`...and ${r.omittedFailureCount} additional failed row(s).`);
        }
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: r,
      };
    },
  );

  registerAppTool(
    server,
    "generate_sales_report",
    {
      title: "Generate Sales Report (MCP Task + TaskStatus Widget)",
      description:
        "Launch a durable sales report Cloudflare Workflow exposed as a standard MCP Task. Supports optional date ranges (fromDate/toDate); spans over 12 months pause in input_required for user confirmation via tasks/update.",
      inputSchema: GenerateSalesReportInputSchema,
      outputSchema: StartSalesReportOutputSchema,
      annotations: {
        title: "Generate Sales Report",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
      _meta: { ui: { resourceUri: TASK_STATUS_WIDGET_URI } },
    },
    async ({ year, fromDate, toDate, requireManagerApproval }) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;

      const started = await startSalesReport(env, tenant, {
        year,
        fromDate,
        toDate,
        requireManagerApproval: Boolean(requireManagerApproval),
      });
      if (!started.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: started.error }],
        };
      }

      return {
        content: [{ type: "text", text: started.result.message }],
        structuredContent: started.result,
        _meta: { ui: { resourceUri: TASK_STATUS_WIDGET_URI } },
      };
    },
  );

  server.registerTool(
    "start_sales_report",
    {
      title: "Start Year-End Sales Report (Fallback)",
      description:
        "Fallback tool for clients without MCP Tasks: starts the durable sales report Cloudflare Workflow (awaiting manager approval) and returns runId immediately.",
      inputSchema: StartSalesReportInputSchema,
      outputSchema: StartSalesReportOutputSchema,
      annotations: {
        title: "Start Year-End Sales Report",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ year, fromDate, toDate }) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;

      const started = await startSalesReport(env, tenant, {
        year,
        fromDate,
        toDate,
        requireManagerApproval: true,
      });
      if (!started.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: started.error }],
        };
      }

      return {
        content: [{ type: "text", text: started.result.message }],
        structuredContent: started.result,
      };
    },
  );

  registerAppTool(
    server,
    "get_report_status",
    {
      title: "Get Sales Report Status",
      description:
        "Inspect a sales report Workflow run for your current company (fallback for clients without tasks/get): status, current step, progress %, any error or refusal reason, and concise summary when available.",
      inputSchema: GetReportStatusInputSchema,
      outputSchema: GetReportStatusOutputSchema,
      annotations: {
        title: "Get Sales Report Status",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: { ui: { resourceUri: TASK_STATUS_WIDGET_URI } },
    },
    async ({ runId }) => {
      const tenant = getTenantContext();
      const statusRes = await getReportStatus(env, tenant, runId);
      if (!statusRes.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: statusRes.error }],
        };
      }

      const r = statusRes.result;
      const lines = [
        `Report ${r.runId} (FY${r.fiscalYear}, ${r.progressPercent}%): status=${r.status}, taskStatus=${r.taskStatus}, workflow=${r.workflowStatus}, step=${r.currentStep}, finished=${r.finished}`,
      ];
      if (r.errorMessage) {
        lines.push(`Error/Reason: ${r.errorMessage}`);
      }
      if (r.summary) {
        lines.push(
          `Summary: ${r.summary.totalOrders} orders, ${r.summary.totalUnitsSold} units, $${(r.summary.totalRevenueCents / 100).toFixed(2)} revenue (${r.summary.pagesProcessed} page(s), ${r.summary.byMonth.length} month(s))`,
        );
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: r,
        _meta: { ui: { resourceUri: TASK_STATUS_WIDGET_URI } },
      };
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve or Reject Sales Report",
      description:
        "Company admin/owner tool to approve (or reject) a waiting year-end sales report Workflow run. The Workflow re-verifies live D1 admin and starter membership before publishing.",
      inputSchema: ApproveReportInputSchema,
      outputSchema: ApproveReportOutputSchema,
      annotations: {
        title: "Approve or Reject Sales Report",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ runId, approved, note }) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;

      const approval = await approveSalesReport(env, tenant, runId, approved, note);
      if (!approval.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: approval.error }],
        };
      }

      return {
        content: [{ type: "text", text: approval.result.message }],
        structuredContent: approval.result,
      };
    },
  );

  server.registerTool(
    "subscribe_events",
    {
      title: "Subscribe to Company Events",
      description:
        "Subscribe to Stockroom business events (`order.created`, `sales.threshold_reached`) for your current company via poll, push, or SSRF-checked HTTPS webhook.",
      inputSchema: SubscribeEventsInputSchema,
      outputSchema: SubscribeEventsOutputSchema,
      annotations: {
        title: "Subscribe to Company Events",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async (input) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;

      const sub = await subscribeToCompanyEvents(env, tenant, input);
      if (!sub.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: sub.error }],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Subscribed (${sub.subscription.subscriptionId}) via ${sub.subscription.deliveryMode} to: ${sub.subscription.eventTypes.join(", ")}.`,
          },
        ],
        structuredContent: sub.subscription,
      };
    },
  );

  server.registerTool(
    "list_recent_events",
    {
      title: "List Recent Company Events (Fallback)",
      description:
        "Poll deduplicated `order.created` and `sales.threshold_reached` events from your company's transactional outbox feed (fallback for clients without MCP Events push/webhook support).",
      inputSchema: ListRecentEventsInputSchema,
      outputSchema: ListRecentEventsOutputSchema,
      annotations: {
        title: "List Recent Company Events",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async (input) => {
      const tenant = getTenantContext();
      const feed = await listRecentCompanyEvents(env, tenant, input);
      const summaryLines =
        feed.events.length === 0
          ? ["No recent domain events found for your current company."]
          : [
              UNTRUSTED_DATA_NOTICE,
              ...feed.events.map(
                (e) => `- [${e.eventType}] ${e.eventId} at ${e.occurredAt}: ${JSON.stringify(e.payload)}`,
              ),
            ];
      if (feed.suggestedNextAction) {
        summaryLines.push(`\nSuggested next action: ${feed.suggestedNextAction}`);
      }

      return {
        content: [{ type: "text", text: summaryLines.join("\n") }],
        structuredContent: feed,
      };
    },
  );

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
          : `${UNTRUSTED_DATA_NOTICE}\n` +
            result.products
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
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;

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
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;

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
    "update_company_playbook",
    {
      title: "Update Company Playbook",
      description:
        "Admin-only tool to update your company's plain-data sales targets, product terms, or sign-off checklist items (max 300 chars per field). Stored as quoted data inside skill://company-playbook/SKILL.md and updates its SHA-256 digest.",
      inputSchema: UpdateCompanyPlaybookInputSchema,
      outputSchema: CompanyPlaybookSchema,
      annotations: {
        title: "Update Company Playbook",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async (patch) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;

      if (!isOrgAdmin(tenant.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `403 Forbidden: role '${tenant.role}' cannot update the company playbook. Ask a company admin or owner.`,
            },
          ],
        };
      }

      const updated = await forResolvedTenant(env, tenant, (tx) =>
        updateCompanyPlaybook(tx, tenant.orgId, tenant.userId, patch),
      );

      return {
        content: [
          {
            type: "text",
            text: `Updated company playbook plain-data settings (updatedAt=${updated.updatedAt}). skill://company-playbook/SKILL.md digest has changed so clients re-approve before loading.`,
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
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;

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
    async ({ email, confirmationToken, confirmText }) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;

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

      const normalizedEmail = email.trim().toLowerCase();
      const canonicalArgs = { email: normalizedEmail };

      if (!confirmationToken && !confirmText) {
        const target = await env.AUTH_DB.prepare(
          `SELECT u.email AS email, m.role AS role
           FROM member m
           JOIN user u ON u.id = m.userId
           WHERE m.organizationId = ? AND LOWER(u.email) = ?
           LIMIT 1`,
        )
          .bind(tenant.orgId, normalizedEmail)
          .first<{ email: string; role: string }>();

        if (!target) {
          return {
            isError: true,
            content: [{ type: "text", text: `Member not found in this company: ${normalizedEmail}` }],
          };
        }

        const sealedToken = await mintDestructiveConfirmationToken(
          env,
          tenant,
          "remove_member",
          canonicalArgs,
          normalizedEmail,
        );
        const promptMsg = `Confirm removing ${target.email} (role=${target.role}) from your company. Type '${normalizedEmail}' to proceed.`;
        const elicitation = buildDestructiveElicitationChallenge({
          message: promptMsg,
          expectedPhrase: normalizedEmail,
          requestState: sealedToken,
        });

        return {
          content: [
            {
              type: "text",
              text: `${promptMsg} Retry remove_member with confirmationToken="${sealedToken}" and confirmText="${normalizedEmail}".`,
            },
          ],
          structuredContent: {
            confirmationRequired: true,
            confirmationToken: sealedToken,
            expectedPhrase: normalizedEmail,
            elicitation: elicitation as unknown as Record<string, unknown>,
            removedEmail: null,
            message: promptMsg,
          },
        };
      }

      const verified = await verifyDestructiveConfirmationToken(
        env,
        tenant,
        "remove_member",
        canonicalArgs,
        normalizedEmail,
        confirmationToken ?? "",
        confirmText,
      );
      if (!verified.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: verified.reason }],
        };
      }

      const res = await removeCompanyMember(env.AUTH_DB, tenant, normalizedEmail);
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
        structuredContent: {
          confirmationRequired: false,
          confirmationToken: null,
          expectedPhrase: null,
          elicitation: null,
          removedEmail: res.removedEmail,
          message: `Removed ${res.removedEmail} from this company.`,
        },
      };
    },
  );

  server.registerTool(
    "list_audit_logs",
    {
      title: "List Security Audit Logs",
      description:
        "Admin-only tool returning redacted tool/protocol audit logs strictly for your current company (zero secrets or personal fields).",
      inputSchema: ListAuditLogsInputSchema,
      outputSchema: ListAuditLogsOutputSchema,
      annotations: {
        title: "List Security Audit Logs",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ limit }) => {
      const tenant = getTenantContext();
      if (!isOrgAdmin(tenant.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `403 Forbidden: role '${tenant.role}' cannot read audit logs. Ask an admin or owner.`,
            },
          ],
        };
      }

      const logs = await forResolvedTenant(env, tenant, (tx) =>
        listAuditLogsForCompany(tx, tenant.orgId, limit),
      );
      return {
        content: [
          {
            type: "text",
            text:
              logs.length === 0
                ? "No audit log entries recorded yet for this company."
                : logs
                    .map(
                      (l) =>
                        `- [${l.outcome}] ${l.toolName} by ${l.userId} (${l.durationMs}ms) at ${l.createdAt}: ${l.summary}`,
                    )
                    .join("\n"),
          },
        ],
        structuredContent: { logs },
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
      const envName = baseUrl.includes("-staging")
        ? "staging"
        : baseUrl.includes("localhost") || baseUrl.includes("127.0.0.1")
          ? "dev"
          : "production";
      return Response.json({
        status: "ok",
        server: "learn-mcp-step-20",
        version: "0.4.0",
        environment: envName,
      });
    }

    if (url.pathname === "/privacy" && request.method === "GET") {
      return renderPrivacyPage();
    }

    if (url.pathname === "/terms" && request.method === "GET") {
      return renderTermsPage();
    }

    if (url.pathname === "/billing/success" && request.method === "GET") {
      return renderBillingNoticePage({
        title: "Stockroom Upgrade Complete",
        heading: "Stripe Test Checkout Complete",
        body: "Stripe is confirming your upgrade via webhook. Call get_my_plan in chat to verify your updated plan quota.",
      });
    }

    if (url.pathname === "/billing/cancel" && request.method === "GET") {
      return renderBillingNoticePage({
        title: "Stockroom Checkout Cancelled",
        heading: "Checkout Cancelled",
        body: "Your company plan was not changed. Return to chat and call get_my_plan whenever you are ready.",
      });
    }

    if (url.pathname === "/billing/test-checkout" && request.method === "GET") {
      const sid = url.searchParams.get("session_id") ?? "cs_test_pending";
      const plan = url.searchParams.get("plan") ?? "pro";
      return renderBillingNoticePage({
        title: "Stockroom Stripe Test Sandbox Checkout",
        heading: `Stripe Test Sandbox (${plan.toUpperCase()})`,
        body: `Checkout session ${sid} was recorded in Postgres for your verified company. Configure STRIPE_SECRET_KEY (sk_test_...) + Stripe price IDs to open Stripe's hosted Checkout page, or deliver a signed Stripe webhook to POST /webhooks/stripe.`,
      });
    }

    if (url.pathname === "/webhooks/stripe" && request.method === "POST") {
      return handleStripeWebhook(envArg, request);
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
          const claimsCheck = verifyTokenClaimsDefenseInDepth(
            claims,
            baseUrl,
            resourceUrl,
          );
          if (!claimsCheck.ok) {
            return Response.json(
              {
                jsonrpc: "2.0",
                error: {
                  code: -32001,
                  message: `Unauthorized: ${claimsCheck.reason}`,
                },
                id: null,
              },
              { status: 401 },
            );
          }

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

          const traceCtx = createTraceContext(req, {
            orgId: tenant.orgId,
            userId: tenant.userId,
          });

          const directoryMode = resolveDirectoryMode(envArg, req);

          return runWithTraceContext(traceCtx, () =>
            runWithBillingRequestContext(
              { directoryMode, origin: url.origin },
              () =>
                runWithTenantContext(tenant, async () => {
                  if (req.method === "POST") {
                    const startedAt = Date.now();
                    const rawBody = await req.text();
                    let parsedRpc: JsonRpcRequestPayload | null = null;
                    try {
                      const json = JSON.parse(rawBody) as unknown;
                      if (json && typeof json === "object" && !Array.isArray(json)) {
                        parsedRpc = json as JsonRpcRequestPayload;
                      }
                    } catch {
                      parsedRpc = null;
                    }

                    const rpcMethod = parsedRpc?.method ?? "unknown";
                    const calledToolName =
                      rpcMethod === "tools/call" &&
                      typeof parsedRpc?.params?.name === "string"
                        ? parsedRpc.params.name
                        : null;
                    const auditLabel = calledToolName ?? rpcMethod;

                    if (calledToolName) {
                      const scopeCheck = isToolScopeAuthorized(claims, calledToolName);
                      if (!scopeCheck.ok) {
                        const durationMs = Date.now() - startedAt;
                        logToolCallEvent({
                          toolName: auditLabel,
                          rpcMethod,
                          orgId: tenant.orgId,
                          userId: tenant.userId,
                          tier: tenant.tier,
                          httpStatus: 403,
                          durationMs,
                          outcome: "denied",
                          errorType: "insufficient_scope",
                          note: scopeCheck.reason,
                        });
                        await recordAuditLog(envArg, tenant, {
                          toolName: auditLabel,
                          outcome: "denied",
                          durationMs,
                          summary: scopeCheck.reason,
                        });
                        return Response.json(
                          {
                            jsonrpc: "2.0",
                            error: {
                              code: -32001,
                              message: scopeCheck.reason,
                            },
                            id: parsedRpc?.id ?? null,
                          },
                          { status: 403 },
                        );
                      }

                      const quotaCheck = await enforceMonthlyToolQuota(
                        envArg,
                        tenant,
                        calledToolName,
                        directoryMode,
                      );
                      if (!quotaCheck.ok) {
                        const durationMs = Date.now() - startedAt;
                        logToolCallEvent({
                          toolName: auditLabel,
                          rpcMethod,
                          orgId: tenant.orgId,
                          userId: tenant.userId,
                          tier: tenant.tier,
                          httpStatus: 200,
                          durationMs,
                          outcome: "denied",
                          errorType: "plan_quota_exceeded",
                          note: quotaCheck.message,
                        });
                        await recordAuditLog(envArg, tenant, {
                          toolName: auditLabel,
                          outcome: "denied",
                          durationMs,
                          summary: quotaCheck.message,
                        });
                        return Response.json(
                          {
                            jsonrpc: "2.0",
                            id: parsedRpc?.id ?? null,
                            result: {
                              isError: true,
                              content: [{ type: "text", text: quotaCheck.message }],
                            },
                          },
                          {
                            status: 200,
                            headers: {
                              "x-request-id": traceCtx.requestId,
                              "x-trace-id": traceCtx.traceId,
                            },
                          },
                        );
                      }
                    }

                let responseToReturn: Response | null = null;
                if (parsedRpc) {
                  responseToReturn =
                    (await handleTaskExtensionRequest(parsedRpc, envArg, tenant)) ??
                    (await handleEventsExtensionRequest(parsedRpc, envArg, tenant));
                }

                if (!responseToReturn) {
                  const forwarded = new Request(req.url, {
                    method: req.method,
                    headers: req.headers,
                    body: rawBody,
                  });
                  const mcpResponse = await mcpHandler(forwarded, envArg, ctx);
                  responseToReturn =
                    parsedRpc?.method === "initialize"
                      ? await withEventsCapabilityOnInitialize(
                          await withTasksCapabilityOnInitialize(mcpResponse),
                        )
                      : mcpResponse;
                }

                if (calledToolName || rpcMethod.startsWith("tasks/") || rpcMethod.startsWith("events/")) {
                  const durationMs = Date.now() - startedAt;
                  const clonedText = await responseToReturn.clone().text().catch(() => "");
                  const cleanText = redactSensitiveText(clonedText);
                  let outcome: "allowed" | "denied" | "confirmation_required" | "error" =
                    responseToReturn.status >= 400 ? "denied" : "allowed";
                  let errorType: string | null =
                    responseToReturn.status >= 400 ? `HTTP_${responseToReturn.status}` : null;
                  if (cleanText.includes('"confirmationRequired":true')) {
                    outcome = "confirmation_required";
                    errorType = null;
                  } else if (
                    cleanText.includes('"isError":true') ||
                    cleanText.includes('"error":{')
                  ) {
                    outcome = "denied";
                    errorType = "tool_error";
                  }
                  logToolCallEvent({
                    toolName: auditLabel,
                    rpcMethod,
                    orgId: tenant.orgId,
                    userId: tenant.userId,
                    tier: tenant.tier,
                    httpStatus: responseToReturn.status,
                    durationMs,
                    outcome,
                    errorType,
                    note: cleanText,
                  });
                  if (calledToolName !== "list_audit_logs") {
                    await recordAuditLog(envArg, tenant, {
                      toolName: auditLabel,
                      outcome,
                      durationMs,
                      summary: `HTTP ${responseToReturn.status} (${outcome})`,
                    });
                  }
                }

                const respHeaders = new Headers(responseToReturn.headers);
                respHeaders.set("x-request-id", traceCtx.requestId);
                respHeaders.set("x-trace-id", traceCtx.traceId);
                return new Response(responseToReturn.body, {
                  status: responseToReturn.status,
                  statusText: responseToReturn.statusText,
                  headers: respHeaders,
                });
              }

              return mcpHandler(req, envArg, ctx);
                }),
            ),
          );
        },
        {
          resource: resourceUrl,
          requiredScopes: ["openid"],
          challengeScopes: [
            "openid",
            "profile",
            "email",
            "offline_access",
            "mcp:read",
            "mcp:write",
            "mcp:admin",
          ],
        },
      );

      const mcpRes = await protectedMcp(request);
      const headers = new Headers(mcpRes.headers);
      headers.set("cache-control", "private, no-store");
      return new Response(mcpRes.body, {
        status: mcpRes.status,
        statusText: mcpRes.statusText,
        headers,
      });
    }

    return new Response("Not Found", { status: 404 });
  },

  async queue(
    batch: MessageBatch<ImportQueueMessage | EventQueueMessage>,
    envArg: Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    if (batch.queue.includes("-events")) {
      await handleEventsQueueBatch(
        batch as MessageBatch<EventQueueMessage>,
        envArg,
      );
      return;
    }
    await handleOrderImportQueueBatch(
      batch as MessageBatch<ImportQueueMessage>,
      envArg,
    );
  },
} satisfies ExportedHandler<Env, ImportQueueMessage | EventQueueMessage>;
