import { requireMcpAuth } from "@better-auth/mcp";
import { oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import { McpServer, inputRequired } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import {
  inventoryDashboardHtml,
  planStatusHtml,
  poCardHtml,
  reorderFormHtml,
  stockTableHtml,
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
  CompanySettingsSchema,
  getCompanySettings,
  inviteCompanyMember,
  InviteMemberInputSchema,
  removeCompanyMember,
  RemoveMemberInputSchema,
  updateCompanySettings,
  UpdateCompanySettingsInputSchema,
} from "./company";
import { forResolvedTenant } from "./db";
import type { EmbedOptions } from "./embeddings";
import {
  addSupplier,
  AddSupplierInputSchema,
  AddToPoDraftInputSchema,
  adjustStock,
  AdjustStockInputSchema,
  approvePurchaseOrderRecord,
  ApprovePurchaseOrderInputSchema,
  cancelPurchaseOrderRecord,
  CancelPurchaseOrderInputSchema,
  confirmPoDeliveryRecord,
  ConfirmPoDeliveryInputSchema,
  createPurchaseOrder,
  CreatePurchaseOrderInputSchema,
  getInventoryDashboard,
  getPurchaseOrder,
  GetPurchaseOrderInputSchema,
  listPurchaseOrders,
  ListPurchaseOrdersInputSchema,
  listStock,
  ListStockInputSchema,
  listSuppliers,
  SubmitPoDraftInputSchema,
  upsertProduct,
  UpsertProductInputSchema,
} from "./inventory";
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
  searchCatalog,
  SearchCatalogInputSchema,
  searchSupplierTerms,
  SearchSupplierTermsInputSchema,
} from "./search";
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
  createTenantEnvelope,
  getTenantContext,
  isManagerRole,
  listCompanyMembers,
  listUserCompanies,
  resolveTenantContext,
  runWithTenantContext,
  type TenantContext,
} from "./tenant";
import { getUserStateStub, UserState } from "./user-state";
import {
  DELIVERY_RECEIVED_EVENT,
  PO_APPROVED_EVENT,
  PurchaseOrderWorkflow,
  signalPoWorkflowSafe,
  startPoWorkflowSafe,
} from "./workflow";

export { BillingMeter, PurchaseOrderWorkflow, UserState };

const STOCK_TABLE_URI = "ui://stockroom/stock-table.html";
const REORDER_FORM_URI = "ui://stockroom/reorder-form.html";
const PO_CARD_URI = "ui://stockroom/po-card.html";
const INVENTORY_DASHBOARD_URI = "ui://stockroom/inventory-dashboard.html";
const PLAN_STATUS_URI = "ui://stockroom/plan-status.html";

const StockProductSchema = z.object({
  productId: z.string(),
  sku: z.string(),
  name: z.string(),
  category: z.string(),
  supplierId: z.string(),
  supplierName: z.string(),
  leadTimeDays: z.number().int(),
  unitCostCents: z.number().int(),
  stockOnHand: z.number().int(),
  reorderPoint: z.number().int(),
  reorderQuantity: z.number().int(),
  unit: z.string(),
  isLowStock: z.boolean(),
  stockValueCents: z.number().int(),
});

const PoLineItemSchema = z.object({
  itemId: z.string(),
  productId: z.string(),
  sku: z.string(),
  productName: z.string(),
  quantity: z.number().int(),
  unitCostCents: z.number().int(),
  lineTotalCents: z.number().int(),
  receivedQuantity: z.number().int(),
});

const PurchaseOrderSchema = z.object({
  poId: z.string(),
  supplierId: z.string(),
  supplierName: z.string(),
  leadTimeDays: z.number().int(),
  status: z.enum([
    "pending_approval",
    "approved",
    "awaiting_delivery",
    "received",
    "cancelled",
  ]),
  totalCents: z.number().int(),
  requestedByUserId: z.string(),
  approvedByUserId: z.string().nullable(),
  workflowInstanceId: z.string().nullable(),
  notes: z.string(),
  createdAt: z.string(),
  receivedAt: z.string().nullable(),
  items: z.array(PoLineItemSchema),
});

function getEmbedOptions(runtimeEnv: Env): EmbedOptions {
  if (runtimeEnv.USE_TEST_EMBEDDER === "true") {
    return { useTestEmbedder: true };
  }
  return { ai: runtimeEnv.AI };
}

async function enforceWriteRateLimit(
  runtimeEnv: Env,
  tenant: Pick<TenantContext, "orgId" | "userId">,
) {
  const quota = await getUserStateStub(runtimeEnv, tenant).checkAndConsumeWriteQuota();
  if (quota.allowed) return null;
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `Rate limit exceeded: max ${quota.limit} inventory write actions per minute for your user in this company. Retry after ${quota.retryAfterSeconds}s (resets ${quota.resetAt}).`,
      },
    ],
  };
}

interface JsonRpcRequestPayload {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: { name?: string; [k: string]: unknown };
}

export function createServer(): McpServer {
  const server = new McpServer({
    name: "Stockroom Inventory MCP",
    version: "1.0.0",
  });

  // --- Self-contained React MCP App UI resources ---
  registerAppResource(
    server,
    "stock-table-ui",
    STOCK_TABLE_URI,
    {
      title: "Stockroom Stock Table Widget",
      description: "Filterable warehouse stock levels with low-stock indicators and quick actions.",
      _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } },
    },
    async () => ({ contents: [{ uri: STOCK_TABLE_URI, text: stockTableHtml }] }),
  );

  registerAppResource(
    server,
    "reorder-form-ui",
    REORDER_FORM_URI,
    {
      title: "Stockroom Reorder Form Widget",
      description: "Interactive PO draft builder backed by Durable Objects.",
      _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } },
    },
    async () => ({ contents: [{ uri: REORDER_FORM_URI, text: reorderFormHtml }] }),
  );

  registerAppResource(
    server,
    "po-card-ui",
    PO_CARD_URI,
    {
      title: "Stockroom Purchase Order Card Widget",
      description: "Purchase order lifecycle card with manager approval and dock delivery controls.",
      _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } },
    },
    async () => ({ contents: [{ uri: PO_CARD_URI, text: poCardHtml }] }),
  );

  registerAppResource(
    server,
    "inventory-dashboard-ui",
    INVENTORY_DASHBOARD_URI,
    {
      title: "Stockroom Inventory KPI Dashboard Widget",
      description: "Valuation KPIs, category bars, and urgent low-stock reorder actions.",
      _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } },
    },
    async () => ({
      contents: [{ uri: INVENTORY_DASHBOARD_URI, text: inventoryDashboardHtml }],
    }),
  );

  registerAppResource(
    server,
    "plan-status-ui",
    PLAN_STATUS_URI,
    {
      title: "Stockroom Plan Status Widget",
      description: "Monthly tool quota meter and Stripe test-mode subscription upgrade view.",
      _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } },
    },
    async () => ({ contents: [{ uri: PLAN_STATUS_URI, text: planStatusHtml }] }),
  );

  // --- Core Inventory & Supplier Tools ---
  registerAppTool(
    server,
    "list_stock",
    {
      title: "List Warehouse Stock",
      description:
        "Show current SKU stock levels, reorder points, unit costs, and low-stock flags for the signed-in company. Opens the interactive Stock Table screen.",
      inputSchema: ListStockInputSchema,
      outputSchema: z.object({
        items: z.array(StockProductSchema),
        categories: z.array(z.string()),
        lowStockCount: z.number().int(),
        truncatedCount: z.number().int().optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: STOCK_TABLE_URI } },
    },
    async (input) => {
      const tenant = getTenantContext();
      const result = await forResolvedTenant(env, tenant, (tx) =>
        listStock(tx, tenant.orgId, input),
      );
      const capped = budgetPayloadArray(result.items);
      const summary =
        capped.rows.length === 0
          ? "No SKUs matched your filter."
          : capped.rows
              .slice(0, 12)
              .map(
                (i) =>
                  `- ${i.sku} (${i.name}): ${i.stockOnHand} ${i.unit} [reorder at ${i.reorderPoint}]${i.isLowStock ? " LOW STOCK" : ""}`,
              )
              .join("\n");
      return {
        content: [
          {
            type: "text" as const,
            text: `${summary}\n${UNTRUSTED_DATA_NOTICE}`,
          },
        ],
        structuredContent: {
          items: capped.rows,
          categories: result.categories,
          lowStockCount: result.lowStockCount,
          truncatedCount: capped.truncatedCount,
        },
      };
    },
  );

  registerAppTool(
    server,
    "adjust_stock",
    {
      title: "Adjust SKU Stock Count",
      description:
        "Record a stock adjustment (cycle count, damage write-off, or manual delta) with an immutable ledger row in stock_movements. Negative write-offs larger than the company's largeAdjustmentThreshold require manager role plus confirmation.",
      inputSchema: AdjustStockInputSchema,
      outputSchema: z.object({
        confirmationRequired: z.boolean().optional(),
        confirmationToken: z.string().nullable().optional(),
        expectedPhrase: z.string().nullable().optional(),
        elicitation: z.record(z.string(), z.unknown()).optional(),
        movementId: z.string().nullable(),
        productId: z.string(),
        previousStock: z.number().int().nullable(),
        newStock: z.number().int().nullable(),
        isLowStock: z.boolean().nullable(),
        message: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      _meta: { ui: { resourceUri: STOCK_TABLE_URI } },
    },
    async (input) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;

      const { settings } = await forResolvedTenant(env, tenant, (tx) =>
        getCompanySettings(tx, tenant),
      );

      if (input.delta < -settings.largeAdjustmentThreshold) {
        if (!isManagerRole(tenant.role)) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: `403 Forbidden: write-offs exceeding ${settings.largeAdjustmentThreshold} units require manager approval (your role: '${tenant.role}').`,
              },
            ],
          };
        }

        const expectedPhrase = `WRITEOFF ${input.productId} ${input.delta}`;
        const canonicalArgs = {
          productId: input.productId,
          delta: input.delta,
          reason: input.reason,
        };

        if (!input.confirmationToken && !input.confirmText) {
          const token = await mintDestructiveConfirmationToken(
            env,
            tenant,
            "adjust_stock",
            canonicalArgs,
            expectedPhrase,
          );
          const msg = `Large stock write-off (${input.delta} units) exceeds company threshold (${settings.largeAdjustmentThreshold}). Type '${expectedPhrase}' to confirm.`;
          const elicitation = buildDestructiveElicitationChallenge({
            message: msg,
            expectedPhrase,
            requestState: token,
          });
          return {
            content: [
              {
                type: "text" as const,
                text: `${msg} Retry with confirmationToken="${token}" and confirmText="${expectedPhrase}".`,
              },
            ],
            structuredContent: {
              confirmationRequired: true,
              confirmationToken: token,
              expectedPhrase,
              elicitation: elicitation as unknown as Record<string, unknown>,
              movementId: null,
              productId: input.productId,
              previousStock: null,
              newStock: null,
              isLowStock: null,
              message: msg,
            },
          };
        }

        const verified = await verifyDestructiveConfirmationToken(
          env,
          tenant,
          "adjust_stock",
          canonicalArgs,
          expectedPhrase,
          input.confirmationToken ?? "",
          input.confirmText,
        );
        if (!verified.ok) {
          return { isError: true, content: [{ type: "text" as const, text: verified.reason }] };
        }
      }

      const res = await forResolvedTenant(env, tenant, (tx) =>
        adjustStock(tx, tenant.orgId, tenant.userId, input),
      );
      if (!res.ok) {
        return { isError: true, content: [{ type: "text" as const, text: res.error }] };
      }

      return {
        content: [
          {
            type: "text" as const,
            text: `Updated ${res.sku} (${res.name}): ${res.previousStock} -> ${res.newStock} (movement ${res.movementId}).`,
          },
        ],
        structuredContent: {
          confirmationRequired: false,
          movementId: res.movementId,
          productId: res.productId,
          previousStock: res.previousStock,
          newStock: res.newStock,
          isLowStock: res.isLowStock,
          message: `Stock updated to ${res.newStock}.`,
        },
      };
    },
  );

  server.registerTool(
    "list_suppliers",
    {
      title: "List Approved Suppliers",
      description: "Return active suppliers, payment terms, lead times, and notes for the signed-in company.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        suppliers: z.array(
          z.object({
            supplierId: z.string(),
            name: z.string(),
            contactEmail: z.string(),
            leadTimeDays: z.number().int(),
            paymentTerms: z.string(),
            notes: z.string(),
            productCount: z.number().int(),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      const tenant = getTenantContext();
      const suppliers = await forResolvedTenant(env, tenant, (tx) =>
        listSuppliers(tx, tenant.orgId),
      );
      return {
        content: [
          {
            type: "text" as const,
            text: `${suppliers.map((s) => `- ${s.supplierId}: ${s.name} (${s.paymentTerms}, ${s.leadTimeDays}d) — ${s.notes}`).join("\n")}\n${UNTRUSTED_DATA_NOTICE}`,
          },
        ],
        structuredContent: { suppliers },
      };
    },
  );

  server.registerTool(
    "add_supplier",
    {
      title: "Add Company Supplier",
      description: "Manager-only tool to register a new supplier in the current company workspace.",
      inputSchema: AddSupplierInputSchema,
      outputSchema: z.object({
        supplier: z.object({
          supplierId: z.string(),
          name: z.string(),
          contactEmail: z.string(),
          leadTimeDays: z.number().int(),
          paymentTerms: z.string(),
          notes: z.string(),
          productCount: z.number().int(),
        }),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (input) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;
      if (!isManagerRole(tenant.role)) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `403 Forbidden: role '${tenant.role}' cannot add suppliers.` }],
        };
      }
      const res = await forResolvedTenant(env, tenant, (tx) =>
        addSupplier(tx, tenant.orgId, input),
      );
      if (!res.ok) {
        return { isError: true, content: [{ type: "text" as const, text: res.error }] };
      }
      return {
        content: [{ type: "text" as const, text: `Added supplier ${res.supplier.name} (${res.supplier.supplierId}).` }],
        structuredContent: { supplier: res.supplier },
      };
    },
  );

  registerAppTool(
    server,
    "upsert_product",
    {
      title: "Create or Update SKU",
      description: "Manager-only tool to add a new SKU or update unit cost and reorder thresholds.",
      inputSchema: UpsertProductInputSchema,
      outputSchema: z.object({ productId: z.string(), created: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: STOCK_TABLE_URI } },
    },
    async (input) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;
      if (!isManagerRole(tenant.role)) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `403 Forbidden: role '${tenant.role}' cannot modify product SKUs.` }],
        };
      }
      const res = await forResolvedTenant(env, tenant, (tx) =>
        upsertProduct(tx, tenant.orgId, input),
      );
      if (!res.ok) {
        return { isError: true, content: [{ type: "text" as const, text: res.error }] };
      }
      return {
        content: [{ type: "text" as const, text: `${res.created ? "Created" : "Updated"} product ${res.productId} (${input.sku}).` }],
        structuredContent: { productId: res.productId, created: res.created },
      };
    },
  );

  // --- Durable Object PO Draft & Reorder Form ---
  registerAppTool(
    server,
    "open_reorder_form",
    {
      title: "Open Reorder Form",
      description: "Open the interactive Reorder Form pre-populated with company suppliers, SKUs, and the caller's saved PO draft.",
      inputSchema: z.object({ focusProductId: z.string().trim().optional() }),
      outputSchema: z.object({
        suppliers: z.array(z.object({ supplierId: z.string(), name: z.string(), leadTimeDays: z.number().int() })),
        products: z.array(StockProductSchema),
        draft: z.any().nullable(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: REORDER_FORM_URI } },
    },
    async () => {
      const tenant = getTenantContext();
      const [stock, suppliers, draft] = await Promise.all([
        forResolvedTenant(env, tenant, (tx) => listStock(tx, tenant.orgId, { lowStockOnly: false, limit: 100 })),
        forResolvedTenant(env, tenant, (tx) => listSuppliers(tx, tenant.orgId)),
        getUserStateStub(env, tenant).getDraft(),
      ]);
      return {
        content: [
          {
            type: "text" as const,
            text: `Opened Reorder Form with ${stock.items.length} SKUs and ${suppliers.length} suppliers.`,
          },
        ],
        structuredContent: { suppliers, products: stock.items, draft },
      };
    },
  );

  registerAppTool(
    server,
    "add_to_po_draft",
    {
      title: "Add SKU to Purchase Order Draft",
      description: "Add a product SKU and quantity to your persistent per-user Purchase Order draft stored in Durable Objects.",
      inputSchema: AddToPoDraftInputSchema,
      outputSchema: z.object({ draft: z.any(), suppliers: z.array(z.any()), products: z.array(StockProductSchema) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      _meta: { ui: { resourceUri: REORDER_FORM_URI } },
    },
    async (input) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;

      const [stock, suppliers] = await Promise.all([
        forResolvedTenant(env, tenant, (tx) => listStock(tx, tenant.orgId, { lowStockOnly: false, limit: 100 })),
        forResolvedTenant(env, tenant, (tx) => listSuppliers(tx, tenant.orgId)),
      ]);
      const matched = stock.items.find((p) => p.productId === input.productId);
      if (!matched) {
        return { isError: true, content: [{ type: "text" as const, text: `Product '${input.productId}' not found for your company.` }] };
      }

      const draft = await getUserStateStub(env, tenant).addToDraft({
        supplierId: input.supplierId ?? matched.supplierId,
        notes: input.notes,
        items: [{ productId: input.productId, quantity: input.quantity }],
      });

      return {
        content: [
          {
            type: "text" as const,
            text: `Added ${input.quantity}x ${matched.sku} to draft ${draft.draftId} (${draft.items.length} line(s)).`,
          },
        ],
        structuredContent: { draft, suppliers, products: stock.items },
      };
    },
  );

  registerAppTool(
    server,
    "view_po_draft",
    {
      title: "View Current Purchase Order Draft",
      description: "Inspect your saved per-user Purchase Order draft lines before submitting.",
      inputSchema: z.object({}),
      outputSchema: z.object({ draft: z.any().nullable() }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: REORDER_FORM_URI } },
    },
    async () => {
      const tenant = getTenantContext();
      const draft = await getUserStateStub(env, tenant).getDraft();
      return {
        content: [
          {
            type: "text" as const,
            text: draft
              ? `Draft ${draft.draftId}: ${draft.items.map((i) => `${i.productId} x${i.quantity}`).join(", ")}`
              : "No active PO draft.",
          },
        ],
        structuredContent: { draft },
      };
    },
  );

  registerAppTool(
    server,
    "clear_po_draft",
    {
      title: "Clear Purchase Order Draft",
      description: "Discard the caller's saved Purchase Order draft in Durable Objects.",
      inputSchema: z.object({}),
      outputSchema: z.object({ cleared: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
      _meta: { ui: { resourceUri: REORDER_FORM_URI } },
    },
    async () => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;
      const res = await getUserStateStub(env, tenant).clearDraft();
      return {
        content: [{ type: "text" as const, text: res.cleared ? "PO draft cleared." : "Draft was already empty." }],
        structuredContent: res,
      };
    },
  );

  registerAppTool(
    server,
    "submit_po_draft",
    {
      title: "Submit PO Draft for Approval",
      description: "Create a Neon Purchase Order from the caller's DO draft, start the approval/delivery Workflow, and clear the draft.",
      inputSchema: SubmitPoDraftInputSchema,
      outputSchema: z.object({ po: PurchaseOrderSchema, workflowInstanceId: z.string().nullable() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async (input) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;

      const stub = getUserStateStub(env, tenant);
      const draft = await stub.getDraft();
      if (!draft || draft.items.length === 0 || !draft.supplierId) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: "Draft is empty. Add items with add_to_po_draft first." }],
        };
      }

      const created = await forResolvedTenant(env, tenant, (tx) =>
        createPurchaseOrder(tx, tenant.orgId, tenant.userId, {
          supplierId: draft.supplierId!,
          items: draft.items,
          notes: input.notes ?? draft.notes,
          idempotencyKey: input.idempotencyKey ?? draft.draftId,
        }),
      );
      if (!created.ok) {
        return { isError: true, content: [{ type: "text" as const, text: created.error }] };
      }

      const wfId = await startPoWorkflowSafe(env, createTenantEnvelope(tenant), created.po.poId);
      if (wfId) {
        await forResolvedTenant(env, tenant, (tx) =>
          tx.query(
            `UPDATE public.purchase_orders SET workflow_instance_id = $3 WHERE org_id = $1 AND po_id = $2`,
            [tenant.orgId, created.po.poId, wfId],
          ),
        );
        created.po.workflowInstanceId = wfId;
      }

      await stub.clearDraft();

      return {
        content: [
          {
            type: "text" as const,
            text: `Submitted Purchase Order ${created.po.poId} ($${(created.po.totalCents / 100).toFixed(2)}) for manager approval.`,
          },
        ],
        structuredContent: { po: created.po, workflowInstanceId: wfId },
      };
    },
  );

  // --- Direct Purchase Order & Workflow Lifecycle Tools ---
  registerAppTool(
    server,
    "create_purchase_order",
    {
      title: "Create Purchase Order",
      description: "Create a Purchase Order directly in Neon Postgres and start the approval/delivery Workflow.",
      inputSchema: CreatePurchaseOrderInputSchema,
      outputSchema: z.object({ po: PurchaseOrderSchema, deduplicated: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async (input) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;

      const created = await forResolvedTenant(env, tenant, (tx) =>
        createPurchaseOrder(tx, tenant.orgId, tenant.userId, input),
      );
      if (!created.ok) {
        return { isError: true, content: [{ type: "text" as const, text: created.error }] };
      }
      if (!created.deduplicated) {
        const wfId = await startPoWorkflowSafe(env, createTenantEnvelope(tenant), created.po.poId);
        if (wfId) {
          await forResolvedTenant(env, tenant, (tx) =>
            tx.query(
              `UPDATE public.purchase_orders SET workflow_instance_id = $3 WHERE org_id = $1 AND po_id = $2`,
              [tenant.orgId, created.po.poId, wfId],
            ),
          );
          created.po.workflowInstanceId = wfId;
        }
      }
      return {
        content: [
          {
            type: "text" as const,
            text: `Created PO ${created.po.poId} (${created.po.status}) for ${created.po.supplierName}.\n${UNTRUSTED_DATA_NOTICE}`,
          },
        ],
        structuredContent: { po: created.po, deduplicated: created.deduplicated },
      };
    },
  );

  registerAppTool(
    server,
    "list_purchase_orders",
    {
      title: "List Purchase Orders",
      description: "List company purchase orders filtered by lifecycle status. Shows interactive Purchase Order Cards.",
      inputSchema: ListPurchaseOrdersInputSchema,
      outputSchema: z.object({
        orders: z.array(PurchaseOrderSchema),
        truncatedCount: z.number().int().optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async (input) => {
      const tenant = getTenantContext();
      const orders = await forResolvedTenant(env, tenant, (tx) =>
        listPurchaseOrders(tx, tenant.orgId, input),
      );
      const capped = budgetPayloadArray(orders);
      return {
        content: [
          {
            type: "text" as const,
            text: `${capped.rows.length} purchase order(s).\n${UNTRUSTED_DATA_NOTICE}`,
          },
        ],
        structuredContent: { orders: capped.rows, truncatedCount: capped.truncatedCount },
      };
    },
  );

  registerAppTool(
    server,
    "get_purchase_order",
    {
      title: "Get Purchase Order Details",
      description: "Inspect a single Purchase Order card with line items and workflow stage.",
      inputSchema: GetPurchaseOrderInputSchema,
      outputSchema: z.object({ po: PurchaseOrderSchema }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async ({ poId }) => {
      const tenant = getTenantContext();
      const po = await forResolvedTenant(env, tenant, (tx) =>
        getPurchaseOrder(tx, tenant.orgId, poId),
      );
      if (!po) {
        return { isError: true, content: [{ type: "text" as const, text: `Purchase order '${poId}' not found for your company.` }] };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: `PO ${po.poId} (${po.status}) · ${po.supplierName} · $${(po.totalCents / 100).toFixed(2)}\n${UNTRUSTED_DATA_NOTICE}`,
          },
        ],
        structuredContent: { po },
      };
    },
  );

  registerAppTool(
    server,
    "approve_purchase_order",
    {
      title: "Approve Purchase Order",
      description: "Manager-only tool to approve a pending Purchase Order, dispatch it to awaiting_delivery, and signal PurchaseOrderWorkflow.",
      inputSchema: ApprovePurchaseOrderInputSchema,
      outputSchema: z.object({ po: PurchaseOrderSchema }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async (input) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;
      if (!isManagerRole(tenant.role)) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `403 Forbidden: role '${tenant.role}' cannot approve purchase orders.` }],
        };
      }

      const res = await forResolvedTenant(env, tenant, (tx) =>
        approvePurchaseOrderRecord(tx, tenant.orgId, tenant.userId, input.poId, input.note),
      );
      if (!res.ok) {
        return { isError: true, content: [{ type: "text" as const, text: res.error }] };
      }

      await signalPoWorkflowSafe(env, res.po.workflowInstanceId, PO_APPROVED_EVENT, {
        approved: true,
        approverUserId: tenant.userId,
        note: input.note,
      });

      return {
        content: [{ type: "text" as const, text: `Approved ${res.po.poId}; status is now awaiting_delivery.` }],
        structuredContent: { po: res.po },
      };
    },
  );

  registerAppTool(
    server,
    "confirm_po_delivery",
    {
      title: "Confirm Supplier Delivery & Receive Stock",
      description: "Receive a supplier delivery for an approved PO, incrementing SKU stock_on_hand + stock_movements atomically and completing PurchaseOrderWorkflow.",
      inputSchema: ConfirmPoDeliveryInputSchema,
      outputSchema: z.object({ po: PurchaseOrderSchema, movementsCreated: z.number().int() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async (input) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;

      const res = await forResolvedTenant(env, tenant, (tx) =>
        confirmPoDeliveryRecord(tx, tenant.orgId, tenant.userId, input.poId, input.note),
      );
      if (!res.ok) {
        return { isError: true, content: [{ type: "text" as const, text: res.error }] };
      }

      await signalPoWorkflowSafe(env, res.po.workflowInstanceId, DELIVERY_RECEIVED_EVENT, {
        receivedByUserId: tenant.userId,
        note: input.note,
      });

      return {
        content: [
          {
            type: "text" as const,
            text: `Received delivery for ${res.po.poId}; updated stock across ${res.movementsCreated} SKU(s).`,
          },
        ],
        structuredContent: { po: res.po, movementsCreated: res.movementsCreated },
      };
    },
  );

  registerAppTool(
    server,
    "cancel_purchase_order",
    {
      title: "Cancel Purchase Order",
      description: "Manager-only destructive tool to cancel an unreceived PO. Uses HMAC elicitation confirmation plus plain 2-call phrase fallback.",
      inputSchema: CancelPurchaseOrderInputSchema,
      outputSchema: z.object({
        confirmationRequired: z.boolean().optional(),
        confirmationToken: z.string().nullable().optional(),
        expectedPhrase: z.string().nullable().optional(),
        elicitation: z.record(z.string(), z.unknown()).optional(),
        po: PurchaseOrderSchema.nullable(),
        message: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async (input) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;
      if (!isManagerRole(tenant.role)) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `403 Forbidden: role '${tenant.role}' cannot cancel purchase orders.` }],
        };
      }

      const expectedPhrase = `CANCEL ${input.poId}`;
      const canonicalArgs = { poId: input.poId };
      if (!input.confirmationToken && !input.confirmText) {
        const existing = await forResolvedTenant(env, tenant, (tx) =>
          getPurchaseOrder(tx, tenant.orgId, input.poId),
        );
        if (!existing) {
          return { isError: true, content: [{ type: "text" as const, text: `Purchase order '${input.poId}' not found for your company.` }] };
        }
        const token = await mintDestructiveConfirmationToken(
          env,
          tenant,
          "cancel_purchase_order",
          canonicalArgs,
          expectedPhrase,
        );
        const msg = `Confirm cancelling ${input.poId}. Type '${expectedPhrase}' to proceed.`;
        const elicitation = buildDestructiveElicitationChallenge({
          message: msg,
          expectedPhrase,
          requestState: token,
        });
        return {
          content: [
            {
              type: "text" as const,
              text: `${msg} Retry with confirmationToken="${token}" and confirmText="${expectedPhrase}".`,
            },
          ],
          structuredContent: {
            confirmationRequired: true,
            confirmationToken: token,
            expectedPhrase,
            elicitation: elicitation as unknown as Record<string, unknown>,
            po: null,
            message: msg,
          },
        };
      }

      const verified = await verifyDestructiveConfirmationToken(
        env,
        tenant,
        "cancel_purchase_order",
        canonicalArgs,
        expectedPhrase,
        input.confirmationToken ?? "",
        input.confirmText,
      );
      if (!verified.ok) {
        return { isError: true, content: [{ type: "text" as const, text: verified.reason }] };
      }

      const res = await forResolvedTenant(env, tenant, (tx) =>
        cancelPurchaseOrderRecord(tx, tenant.orgId, input.poId, input.reason),
      );
      if (!res.ok) {
        return { isError: true, content: [{ type: "text" as const, text: res.error }] };
      }

      return {
        content: [{ type: "text" as const, text: `Cancelled purchase order ${res.po.poId}.` }],
        structuredContent: { confirmationRequired: false, po: res.po, message: `Cancelled ${res.po.poId}.` },
      };
    },
  );

  // --- Executive Inventory KPI Dashboard ---
  registerAppTool(
    server,
    "get_inventory_dashboard",
    {
      title: "Get Inventory KPI Dashboard",
      description:
        "Show the company Inventory KPI Dashboard with valuation, low-stock count, open PO spend, category health bars, and urgent reorder alerts.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        totalSkus: z.number().int(),
        totalUnitsOnHand: z.number().int(),
        totalValuationCents: z.number().int(),
        lowStockCount: z.number().int(),
        outOfStockCount: z.number().int(),
        openPoCount: z.number().int(),
        pendingApprovalCount: z.number().int(),
        openPoSpendCents: z.number().int(),
        byCategory: z.array(z.any()),
        lowStockAlerts: z.array(StockProductSchema),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: INVENTORY_DASHBOARD_URI } },
    },
    async () => {
      const tenant = getTenantContext();
      const dash = await forResolvedTenant(env, tenant, (tx) =>
        getInventoryDashboard(tx, tenant.orgId),
      );
      return {
        content: [
          {
            type: "text" as const,
            text: `Inventory Valuation: $${(dash.totalValuationCents / 100).toFixed(2)} across ${dash.totalSkus} SKUs (${dash.lowStockCount} low stock, ${dash.openPoCount} open POs).`,
          },
        ],
        structuredContent: dash,
      };
    },
  );

  // --- Semantic Search by Meaning (pgvector + bge-m3) ---
  server.registerTool(
    "search_supplier_terms",
    {
      title: "Search Supplier Terms & Return Rules",
      description:
        "Search company supplier return policies, MOQs, and cold-chain rules by meaning using pgvector. Cites document and line number or abstains if unsupported.",
      inputSchema: SearchSupplierTermsInputSchema,
      outputSchema: z.object({
        answered: z.boolean(),
        topSimilarity: z.number(),
        citations: z.array(
          z.object({
            docSlug: z.string(),
            docTitle: z.string(),
            supplierName: z.string(),
            line: z.number().int(),
            content: z.string(),
            similarity: z.number(),
          }),
        ),
        abstainReason: z.string().optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ query }) => {
      const tenant = getTenantContext();
      const result = await forResolvedTenant(env, tenant, (tx) =>
        searchSupplierTerms(tx, tenant.orgId, query, getEmbedOptions(env)),
      );
      const text = result.answered
        ? result.citations
            .map(
              (c) =>
                `- [${c.docSlug}:${c.line} | sim=${c.similarity}] ${c.content}`,
            )
            .join("\n")
        : result.abstainReason!;
      return {
        content: [{ type: "text" as const, text: `${text}\n${UNTRUSTED_DATA_NOTICE}` }],
        structuredContent: result,
      };
    },
  );

  registerAppTool(
    server,
    "search_catalog",
    {
      title: "Search Product Catalog by Meaning",
      description: "Semantic search across company product SKUs, categories, and suppliers.",
      inputSchema: SearchCatalogInputSchema,
      outputSchema: z.object({
        matches: z.array(z.any()),
        abstained: z.boolean(),
        message: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: STOCK_TABLE_URI } },
    },
    async (input) => {
      const tenant = getTenantContext();
      const res = await forResolvedTenant(env, tenant, (tx) =>
        searchCatalog(tx, tenant.orgId, input, getEmbedOptions(env)),
      );
      return {
        content: [{ type: "text" as const, text: `${res.message}\n${UNTRUSTED_DATA_NOTICE}` }],
        structuredContent: res,
      };
    },
  );

  // --- Company Settings, Members & Audit ---
  server.registerTool(
    "get_company_settings",
    {
      title: "Get Company Inventory Settings",
      description: "Read currency and alert/write-off thresholds for the signed-in company.",
      inputSchema: z.object({}),
      outputSchema: z.object({ settings: CompanySettingsSchema }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      const tenant = getTenantContext();
      const res = await forResolvedTenant(env, tenant, (tx) =>
        getCompanySettings(tx, tenant),
      );
      return {
        content: [
          {
            type: "text" as const,
            text: `Currency: ${res.settings.currency}, low stock threshold: ${res.settings.defaultLowStockThreshold}, large write-off guard: ${res.settings.largeAdjustmentThreshold}.`,
          },
        ],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update Company Inventory Settings",
      description: "Manager-only tool to update currency or alert thresholds for the signed-in company.",
      inputSchema: UpdateCompanySettingsInputSchema,
      outputSchema: z.object({ settings: CompanySettingsSchema }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (input) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;
      if (!isManagerRole(tenant.role)) {
        return { isError: true, content: [{ type: "text" as const, text: `403 Forbidden: role '${tenant.role}' cannot update company settings.` }] };
      }
      const settings = await forResolvedTenant(env, tenant, (tx) =>
        updateCompanySettings(tx, tenant, input),
      );
      return {
        content: [{ type: "text" as const, text: `Updated company settings (${settings.currency}).` }],
        structuredContent: { settings },
      };
    },
  );

  server.registerTool(
    "list_my_companies",
    {
      title: "List My Companies",
      description: "List companies the caller belongs to and which one is active.",
      inputSchema: z.object({}),
      outputSchema: z.object({ companies: z.array(z.any()) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      const tenant = getTenantContext();
      const companies = await listUserCompanies(env.AUTH_DB, tenant.userId, tenant.orgId);
      return {
        content: [
          {
            type: "text" as const,
            text: companies.map((c) => `- ${c.name} (${c.role})${c.isCurrentSessionCompany ? " [ACTIVE]" : ""}`).join("\n"),
          },
        ],
        structuredContent: { companies },
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List Company Members",
      description: "Manager-only tool to list members and roles in the active company.",
      inputSchema: z.object({}),
      outputSchema: z.object({ organizationId: z.string(), members: z.array(z.any()) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      const tenant = getTenantContext();
      if (!isManagerRole(tenant.role)) {
        return { isError: true, content: [{ type: "text" as const, text: `403 Forbidden: role '${tenant.role}' cannot list members.` }] };
      }
      const members = await listCompanyMembers(env.AUTH_DB, tenant.orgId);
      return {
        content: [{ type: "text" as const, text: members.map((m) => `- ${m.name} (${m.role})`).join("\n") }],
        structuredContent: { organizationId: tenant.orgId, members },
      };
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite Company Member",
      description: "Manager-only tool to create an invitation link for a staff or manager member.",
      inputSchema: InviteMemberInputSchema,
      outputSchema: z.object({
        invitationId: z.string(),
        email: z.string(),
        role: z.string(),
        acceptUrl: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (input) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;
      if (!isManagerRole(tenant.role)) {
        return { isError: true, content: [{ type: "text" as const, text: `403 Forbidden: role '${tenant.role}' cannot invite members.` }] };
      }
      const res = await inviteCompanyMember(env.AUTH_DB, tenant.orgId, tenant.userId, input);
      if (!res.ok) {
        return { isError: true, content: [{ type: "text" as const, text: res.error }] };
      }
      const acceptUrl = `${env.BETTER_AUTH_URL.replace(/\/$/, "")}${res.acceptPath}`;
      return {
        content: [{ type: "text" as const, text: `Invited ${res.email} as ${res.role}: ${acceptUrl}` }],
        structuredContent: {
          invitationId: res.invitationId,
          email: res.email,
          role: res.role,
          acceptUrl,
        },
      };
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove Company Member",
      description: "Manager-only destructive tool to revoke a member's access with elicitation confirmation.",
      inputSchema: RemoveMemberInputSchema,
      outputSchema: z.object({
        confirmationRequired: z.boolean().optional(),
        confirmationToken: z.string().nullable().optional(),
        expectedPhrase: z.string().nullable().optional(),
        elicitation: z.record(z.string(), z.unknown()).optional(),
        removedEmail: z.string().nullable(),
        message: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ email, confirmationToken, confirmText }) => {
      const tenant = getTenantContext();
      const limited = await enforceWriteRateLimit(env, tenant);
      if (limited) return limited;
      if (!isManagerRole(tenant.role)) {
        return { isError: true, content: [{ type: "text" as const, text: `403 Forbidden: role '${tenant.role}' cannot remove members.` }] };
      }
      const normalized = email.trim().toLowerCase();
      const canonical = { email: normalized };
      if (!confirmationToken && !confirmText) {
        const token = await mintDestructiveConfirmationToken(
          env,
          tenant,
          "remove_member",
          canonical,
          normalized,
        );
        const msg = `Confirm removing ${normalized} from your company. Type '${normalized}' to proceed.`;
        const elicitation = buildDestructiveElicitationChallenge({
          message: msg,
          expectedPhrase: normalized,
          requestState: token,
        });
        return {
          content: [
            {
              type: "text" as const,
              text: `${msg} Retry with confirmationToken="${token}" and confirmText="${normalized}".`,
            },
          ],
          structuredContent: {
            confirmationRequired: true,
            confirmationToken: token,
            expectedPhrase: normalized,
            elicitation: elicitation as unknown as Record<string, unknown>,
            removedEmail: null,
            message: msg,
          },
        };
      }
      const verified = await verifyDestructiveConfirmationToken(
        env,
        tenant,
        "remove_member",
        canonical,
        normalized,
        confirmationToken ?? "",
        confirmText,
      );
      if (!verified.ok) {
        return { isError: true, content: [{ type: "text" as const, text: verified.reason }] };
      }
      const res = await removeCompanyMember(env.AUTH_DB, tenant.orgId, tenant.userId, normalized);
      if (!res.ok) {
        return { isError: true, content: [{ type: "text" as const, text: res.error }] };
      }
      return {
        content: [{ type: "text" as const, text: `Removed ${res.email}. Access revoked immediately.` }],
        structuredContent: {
          confirmationRequired: false,
          removedEmail: res.email,
          message: `Removed ${res.email}.`,
        },
      };
    },
  );

  server.registerTool(
    "list_audit_logs",
    {
      title: "List Security Audit Logs",
      description: "Manager-only tool returning redacted tool/protocol audit logs strictly for your current company.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(50).default(20) }),
      outputSchema: z.object({ logs: z.array(z.any()) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ limit }) => {
      const tenant = getTenantContext();
      if (!isManagerRole(tenant.role)) {
        return { isError: true, content: [{ type: "text" as const, text: `403 Forbidden: role '${tenant.role}' cannot read audit logs.` }] };
      }
      const logs = await forResolvedTenant(env, tenant, (tx) =>
        listAuditLogsForCompany(tx, tenant.orgId, limit),
      );
      return {
        content: [
          {
            type: "text" as const,
            text:
              logs.length === 0
                ? "No audit log entries recorded yet."
                : logs.map((l) => `- [${l.outcome}] ${l.toolName} (${l.durationMs}ms): ${l.summary}`).join("\n"),
          },
        ],
        structuredContent: { logs },
      };
    },
  );

  // --- Self-Serve Billing Tools ---
  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "Get Company Plan & Quota",
      description: "Show your company's current Stockroom Inventory plan, monthly call usage, and upgrade status.",
      inputSchema: z.object({}),
      outputSchema: GetMyPlanOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: PLAN_STATUS_URI } },
    },
    async () => {
      const tenant = getTenantContext();
      const billingCtx = getActiveBillingRequestContext(env);
      const status = await getCompanyPlanStatus(env, tenant, billingCtx.directoryMode);
      return {
        content: [
          {
            type: "text" as const,
            text: `${status.displayName}: ${status.callsUsed}/${status.monthlyCallLimit} calls used (${status.periodYm}).`,
          },
        ],
        structuredContent: status,
      };
    },
  );

  registerAppTool(
    server,
    "upgrade_plan",
    {
      title: "Upgrade Company Subscription Plan",
      description:
        "Manager-only tool returning an out-of-chat Stripe Test Mode Checkout URL for upgrading to Pro ($49/mo) or Team ($149/mo).",
      inputSchema: UpgradePlanInputSchema,
      outputSchema: UpgradePlanOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      _meta: { ui: { resourceUri: PLAN_STATUS_URI } },
    },
    async ({ planId }) => {
      const tenant = getTenantContext();
      const billingCtx = getActiveBillingRequestContext(env);
      const created = await createPlanUpgradeCheckout(
        env,
        tenant,
        billingCtx.origin,
        planId,
        billingCtx.directoryMode,
      );
      if (!created.ok) {
        return { isError: true, content: [{ type: "text" as const, text: created.error }] };
      }

      const promptMsg = `Open Stripe Test Checkout in your browser to upgrade to ${planId.toUpperCase()}. Do not enter card numbers in chat.`;
      const elicitation = inputRequired({
        requestState: created.sessionId,
        inputRequests: {
          checkout: inputRequired.elicitUrl({
            url: created.checkoutUrl,
            message: promptMsg,
          }),
        },
      });

      const msg = `Stripe Checkout ready for ${planId.toUpperCase()}: ${created.checkoutUrl}`;
      return {
        content: [{ type: "text" as const, text: msg }],
        structuredContent: {
          sessionId: created.sessionId,
          planId: created.planId,
          checkoutUrl: created.checkoutUrl,
          stripeMode: created.stripeMode,
          elicitation: elicitation as unknown as Record<string, unknown>,
          message: msg,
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
        server: "learn-mcp-step-21",
        product: "stockroom-inventory",
        version: "1.0.0",
        environment: envName,
      });
    }

    if (url.pathname === "/privacy" && request.method === "GET") return renderPrivacyPage();
    if (url.pathname === "/terms" && request.method === "GET") return renderTermsPage();

    if (url.pathname === "/billing/success" && request.method === "GET") {
      return renderBillingNoticePage({
        title: "Stockroom Inventory Upgrade Complete",
        heading: "Stripe Test Checkout Complete",
        body: "Stripe is confirming your upgrade via webhook. Call get_my_plan in chat to verify your new quota.",
      });
    }

    if (url.pathname === "/billing/cancel" && request.method === "GET") {
      return renderBillingNoticePage({
        title: "Checkout Cancelled",
        heading: "Checkout Cancelled",
        body: "No charge occurred. Your company plan remains unchanged.",
      });
    }

    if (url.pathname === "/billing/test-checkout" && request.method === "GET") {
      const sid = url.searchParams.get("session_id") ?? "cs_test_pending";
      const plan = url.searchParams.get("plan") ?? "pro";
      return renderBillingNoticePage({
        title: "Stockroom Inventory Test Sandbox Checkout",
        heading: `Stripe Test Sandbox (${plan.toUpperCase()})`,
        body: `Session ${sid} recorded for your company. Complete Checkout in Stripe Sandbox or deliver a signed webhook to POST /webhooks/stripe.`,
      });
    }

    if (url.pathname === "/webhooks/stripe" && request.method === "POST") {
      return handleStripeWebhook(envArg, request);
    }

    if (url.pathname === "/login" && request.method === "GET") return renderLoginPage();
    if (url.pathname === "/consent" && request.method === "GET") return renderConsentPage();
    if (url.pathname === "/accept-invite" && request.method === "GET") {
      return renderAcceptInvitePage(url.searchParams.get("id") ?? "");
    }

    const auth = createWorkerAuth(envArg);

    if (url.pathname === "/api/invitations/accept" && request.method === "POST") {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session?.user) {
        return Response.json({ error: "Sign in before accepting an invitation." }, { status: 401 });
      }
      if (!session.user.emailVerified) {
        return Response.json({ error: "Forbidden: verified email is required." }, { status: 403 });
      }
      const body = (await request.json().catch(() => null)) as { invitationId?: string } | null;
      const invitationId = body?.invitationId?.trim();
      if (!invitationId) {
        return Response.json({ error: "Missing invitationId." }, { status: 400 });
      }
      const inv = await envArg.AUTH_DB.prepare(
        `SELECT i.id, i.organizationId, i.email, i.role, i.status, i.expiresAt, o.name AS organizationName
         FROM invitation i JOIN organization o ON o.id = i.organizationId WHERE i.id = ? LIMIT 1`,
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
        return Response.json({ error: "Invitation is invalid or expired." }, { status: 404 });
      }
      if (inv.email.toLowerCase() !== session.user.email.toLowerCase()) {
        return Response.json({ error: "Forbidden: invitation email mismatch." }, { status: 403 });
      }
      await envArg.AUTH_DB.batch([
        envArg.AUTH_DB.prepare(
          `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`,
        ).bind(crypto.randomUUID(), inv.organizationId, session.user.id, inv.role, Date.now()),
        envArg.AUTH_DB.prepare("UPDATE invitation SET status = 'accepted' WHERE id = ?").bind(inv.id),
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
          const claimsCheck = verifyTokenClaimsDefenseInDepth(claims, baseUrl, resourceUrl);
          if (!claimsCheck.ok) {
            return Response.json(
              { jsonrpc: "2.0", error: { code: -32001, message: `Unauthorized: ${claimsCheck.reason}` }, id: null },
              { status: 401 },
            );
          }

          const tenant = await resolveTenantContext(envArg.AUTH_DB, claims);
          if (!tenant) {
            return Response.json(
              { jsonrpc: "2.0", error: { code: -32001, message: "Forbidden: caller is not an active company member." }, id: null },
              { status: 403 },
            );
          }

          const traceCtx = createTraceContext(req, { orgId: tenant.orgId, userId: tenant.userId });
          const directoryMode = resolveDirectoryMode(envArg, req);

          return runWithTraceContext(traceCtx, () =>
            runWithBillingRequestContext({ directoryMode, origin: url.origin }, () =>
              runWithTenantContext(tenant, async () => {
                if (req.method === "POST") {
                  const startedAt = Date.now();
                  const rawBody = await req.text();
                  let parsedRpc: JsonRpcRequestPayload | null = null;
                  try {
                    const parsed = JSON.parse(rawBody) as unknown;
                    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                      parsedRpc = parsed as JsonRpcRequestPayload;
                    }
                  } catch {
                    parsedRpc = null;
                  }

                  const rpcMethod = parsedRpc?.method ?? "unknown";
                  const calledToolName =
                    rpcMethod === "tools/call" && typeof parsedRpc?.params?.name === "string"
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
                        { jsonrpc: "2.0", error: { code: -32001, message: scopeCheck.reason }, id: parsedRpc?.id ?? null },
                        { status: 403 },
                      );
                    }

                    const quotaCheck = await enforceMonthlyToolQuota(envArg, tenant, calledToolName, directoryMode);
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
                          result: { isError: true, content: [{ type: "text", text: quotaCheck.message }] },
                        },
                        { status: 200, headers: { "x-request-id": traceCtx.requestId, "x-trace-id": traceCtx.traceId } },
                      );
                    }
                  }

                  const forwarded = new Request(req.url, {
                    method: req.method,
                    headers: req.headers,
                    body: rawBody,
                  });
                  const mcpResponse = await mcpHandler(forwarded, envArg, ctx);

                  if (calledToolName) {
                    const durationMs = Date.now() - startedAt;
                    const clonedText = await mcpResponse.clone().text().catch(() => "");
                    const cleanText = redactSensitiveText(clonedText);
                    let outcome: "allowed" | "denied" | "confirmation_required" | "error" =
                      mcpResponse.status >= 400 ? "denied" : "allowed";
                    let errorType: string | null =
                      mcpResponse.status >= 400 ? `HTTP_${mcpResponse.status}` : null;
                    if (cleanText.includes('"confirmationRequired":true')) {
                      outcome = "confirmation_required";
                      errorType = null;
                    } else if (cleanText.includes('"isError":true') || cleanText.includes('"error":{')) {
                      outcome = "denied";
                      errorType = "tool_error";
                    }
                    logToolCallEvent({
                      toolName: auditLabel,
                      rpcMethod,
                      orgId: tenant.orgId,
                      userId: tenant.userId,
                      tier: tenant.tier,
                      httpStatus: mcpResponse.status,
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
                        summary: `HTTP ${mcpResponse.status} (${outcome})`,
                      });
                    }
                  }

                  const respHeaders = new Headers(mcpResponse.headers);
                  respHeaders.set("x-request-id", traceCtx.requestId);
                  respHeaders.set("x-trace-id", traceCtx.traceId);
                  return new Response(mcpResponse.body, {
                    status: mcpResponse.status,
                    statusText: mcpResponse.statusText,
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
          challengeScopes: ["openid", "profile", "email", "offline_access", "mcp:read", "mcp:write", "mcp:admin"],
        },
      );

      const mcpRes = await protectedMcp(request);
      const headers = new Headers(mcpRes.headers);
      headers.set("cache-control", "private, no-store");
      return new Response(mcpRes.body, { status: mcpRes.status, statusText: mcpRes.statusText, headers });
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
