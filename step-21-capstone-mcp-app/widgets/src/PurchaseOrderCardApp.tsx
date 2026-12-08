import { useState } from "react";
import { formatMoneyCents, StatusBadge, WidgetShell } from "../shared/components";
import { extractToolPayload, useMcpWidget } from "../shared/useMcpWidget";

interface PoLineItem {
  itemId: string;
  productId: string;
  sku: string;
  productName: string;
  quantity: number;
  unitCostCents: number;
  lineTotalCents: number;
  receivedQuantity: number;
}

interface PurchaseOrder {
  poId: string;
  supplierId: string;
  supplierName: string;
  leadTimeDays: number;
  status: "pending_approval" | "approved" | "awaiting_delivery" | "received" | "cancelled";
  totalCents: number;
  notes: string;
  createdAt: string;
  receivedAt: string | null;
  items: PoLineItem[];
}

interface PoCardPayload {
  po?: PurchaseOrder;
  orders?: PurchaseOrder[];
}

const STEPS = [
  { key: "pending_approval", label: "Pending Approval" },
  { key: "awaiting_delivery", label: "Approved · Awaiting Delivery" },
  { key: "received", label: "Received into Stock" },
];

export function PurchaseOrderCardApp() {
  const {
    app,
    isConnected,
    connectError,
    data,
    setData,
    toolError,
    setToolError,
    superseded,
    containerStyle,
  } = useMcpWidget<PoCardPayload>("PurchaseOrderCard", "stockroom-po-card");

  const [busyPo, setBusyPo] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const orders = data?.po ? [data.po] : (data?.orders ?? []);

  async function handleApprove(poId: string) {
    if (!app || superseded) return;
    setBusyPo(poId);
    try {
      const res = await app.callServerTool({
        name: "approve_purchase_order",
        arguments: { poId, note: "Approved via PO Card widget" },
      });
      const parsed = extractToolPayload<PoCardPayload>(res as any);
      if (parsed.error) setToolError(parsed.error);
      else if (parsed.data?.po) {
        setToolError(null);
        setMsg(`Approved ${poId}; dispatched to supplier (awaiting delivery).`);
        setData((prev) => ({
          ...prev,
          po: prev?.po ? parsed.data!.po : undefined,
          orders: prev?.orders?.map((o) => (o.poId === poId ? parsed.data!.po! : o)),
        }));
      }
    } finally {
      setBusyPo(null);
    }
  }

  async function handleConfirmDelivery(poId: string) {
    if (!app || superseded) return;
    setBusyPo(poId);
    try {
      const res = await app.callServerTool({
        name: "confirm_po_delivery",
        arguments: { poId, note: "Verified and checked in at dock" },
      });
      const parsed = extractToolPayload<PoCardPayload>(res as any);
      if (parsed.error) setToolError(parsed.error);
      else if (parsed.data?.po) {
        setToolError(null);
        setMsg(`Delivery received for ${poId}; warehouse stock updated.`);
        setData((prev) => ({
          ...prev,
          po: prev?.po ? parsed.data!.po : undefined,
          orders: prev?.orders?.map((o) => (o.poId === poId ? parsed.data!.po! : o)),
        }));
      }
    } finally {
      setBusyPo(null);
    }
  }

  return (
    <WidgetShell
      title="Purchase Orders"
      subtitle={`${orders.length} order(s) shown · Approval & Delivery Workflow`}
      isConnected={isConnected}
      connectError={connectError}
      toolError={toolError}
      superseded={superseded}
      containerStyle={containerStyle}
    >
      {msg ? <div className="banner banner-info">{msg}</div> : null}

      {orders.length === 0 ? (
        <div className="empty-state">No purchase orders match the selected filter.</div>
      ) : (
        <div style={{ display: "grid", gap: 12 }}>
          {orders.map((po) => {
            const activeIdx =
              po.status === "received"
                ? 2
                : po.status === "approved" || po.status === "awaiting_delivery"
                  ? 1
                  : 0;

            return (
              <div
                key={po.poId}
                style={{
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                  padding: 12,
                  background: "var(--bg-muted)",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                  <div>
                    <strong>{po.poId}</strong> · {po.supplierName}
                    <div className="muted" style={{ fontSize: 12 }}>
                      Total: <strong>{formatMoneyCents(po.totalCents)}</strong> · Lead time: {po.leadTimeDays}d
                    </div>
                  </div>
                  <StatusBadge
                    status={
                      po.status === "received"
                        ? "COMPLETED"
                        : po.status === "cancelled"
                          ? "CANCELLED"
                          : po.status.toUpperCase()
                    }
                  />
                </div>

                {po.status !== "cancelled" ? (
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 10 }}>
                    {STEPS.map((st, idx) => (
                      <span
                        key={st.key}
                        className={`badge ${idx <= activeIdx ? "badge-ok" : "badge-muted"}`}
                      >
                        {idx + 1}. {st.label}
                      </span>
                    ))}
                  </div>
                ) : null}

                <ul style={{ margin: "0 0 8px", paddingLeft: 18, fontSize: 13 }}>
                  {po.items.map((line) => (
                    <li key={line.itemId}>
                      <code>{line.sku}</code> {line.productName} × <strong>{line.quantity}</strong>{" "}
                      ({formatMoneyCents(line.lineTotalCents)})
                    </li>
                  ))}
                </ul>

                {po.notes ? (
                  <div className="muted" style={{ fontSize: 12, marginBottom: 8 }}>
                    Notes: {po.notes}
                  </div>
                ) : null}

                <div style={{ display: "flex", gap: 8 }}>
                  {po.status === "pending_approval" ? (
                    <button
                      className="primary"
                      disabled={superseded || busyPo === po.poId}
                      onClick={() => handleApprove(po.poId)}
                    >
                      Approve Purchase Order
                    </button>
                  ) : null}
                  {po.status === "approved" || po.status === "awaiting_delivery" ? (
                    <button
                      className="primary"
                      disabled={superseded || busyPo === po.poId}
                      onClick={() => handleConfirmDelivery(po.poId)}
                    >
                      Confirm Delivery &amp; Receive Stock
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </WidgetShell>
  );
}
