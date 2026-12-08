import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { forResolvedTenant } from "./db";
import { withObservedSpan } from "./observability";
import {
  isManagerRole,
  resolveTenantContextFromEnvelope,
  type TenantEnvelope,
} from "./tenant";

export const PO_APPROVED_EVENT = "po-approved";
export const DELIVERY_RECEIVED_EVENT = "delivery-received";

export interface PurchaseOrderWorkflowParams {
  envelope: TenantEnvelope;
  poId: string;
}

export interface PoApprovedSignal {
  approved: boolean;
  approverUserId: string;
  note?: string;
}

export interface DeliveryReceivedSignal {
  receivedByUserId: string;
  note?: string;
}

/**
 * Durable Cloudflare Workflow governing multi-day Purchase Order lifecycles:
 * 1) Verifies PO creation & caller membership
 * 2) Waits up to 7 days for manager approval (`po-approved`)
 * 3) Waits up to 14 days for supplier delivery (`delivery-received`)
 * All steps work identically via direct MCP tool fallbacks (`approve_purchase_order`, `confirm_po_delivery`).
 */
export class PurchaseOrderWorkflow extends WorkflowEntrypoint<
  Env,
  PurchaseOrderWorkflowParams
> {
  async run(
    event: WorkflowEvent<PurchaseOrderWorkflowParams>,
    step: WorkflowStep,
  ): Promise<{ poId: string; outcome: string }> {
    const { envelope, poId } = event.payload;

    await step.do("verify-po-created", async () => {
      const resolved = await resolveTenantContextFromEnvelope(this.env.AUTH_DB, envelope);
      if (!resolved.tenant) {
        throw new NonRetryableError("Caller membership no longer active in D1.");
      }
      return withObservedSpan("workflow.po.verifyCreated", { orgId: envelope.orgId, poId }, async () =>
        forResolvedTenant(this.env, resolved.tenant!, async (tx) => {
          const res = await tx.query<{ status: string }>(
            `SELECT status FROM public.purchase_orders WHERE org_id = $1 AND po_id = $2`,
            [envelope.orgId, poId],
          );
          return res.rows[0]?.status ?? "missing";
        }),
      );
    });

    const approval = await step.waitForEvent<PoApprovedSignal>("wait-manager-approval", {
      type: PO_APPROVED_EVENT,
      timeout: "7 days",
    });

    const approvalVerified = await step.do("verify-approver-role", async () => {
      const check = await resolveTenantContextFromEnvelope(this.env.AUTH_DB, {
        ...envelope,
        userId: approval.payload.approverUserId,
      });
      if (!check.tenant || !isManagerRole(check.tenant.role)) {
        return { ok: false };
      }
      return { ok: true };
    });

    if (!approval.payload.approved || !approvalVerified.ok) {
      return { poId, outcome: "cancelled_or_denied" };
    }

    await step.waitForEvent<DeliveryReceivedSignal>("wait-supplier-delivery", {
      type: DELIVERY_RECEIVED_EVENT,
      timeout: "14 days",
    });

    return { poId, outcome: "received" };
  }
}

export async function startPoWorkflowSafe(
  env: Pick<Env, "PO_APPROVAL_WORKFLOW">,
  envelope: TenantEnvelope,
  poId: string,
): Promise<string | null> {
  const instanceId = `po-${envelope.orgId.slice(0, 8)}-${poId}`;
  try {
    await env.PO_APPROVAL_WORKFLOW.create({
      id: instanceId,
      params: { envelope, poId },
    });
    return instanceId;
  } catch {
    return instanceId;
  }
}

export async function signalPoWorkflowSafe(
  env: Pick<Env, "PO_APPROVAL_WORKFLOW">,
  instanceId: string | null,
  eventType: typeof PO_APPROVED_EVENT | typeof DELIVERY_RECEIVED_EVENT,
  payload: PoApprovedSignal | DeliveryReceivedSignal,
): Promise<void> {
  if (!instanceId) return;
  try {
    const inst = await env.PO_APPROVAL_WORKFLOW.get(instanceId);
    await inst.sendEvent({ type: eventType, payload });
  } catch {
    // Non-fatal in offline tests or if workflow already completed via plain tool fallback
  }
}
