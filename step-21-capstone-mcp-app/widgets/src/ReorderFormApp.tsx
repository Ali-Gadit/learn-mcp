import { useState } from "react";
import { formatMoneyCents, StatusBadge, WidgetShell } from "../shared/components";
import { extractToolPayload, useMcpWidget } from "../shared/useMcpWidget";

interface SupplierOption {
  supplierId: string;
  name: string;
  leadTimeDays: number;
}

interface ProductOption {
  productId: string;
  sku: string;
  name: string;
  supplierId: string;
  unitCostCents: number;
  stockOnHand: number;
  reorderQuantity: number;
}

interface DraftState {
  draftId: string;
  supplierId: string | null;
  notes: string;
  items: Array<{ productId: string; quantity: number }>;
  expiresAt: string;
}

interface ReorderFormPayload {
  suppliers?: SupplierOption[];
  products?: ProductOption[];
  draft?: DraftState | null;
  po?: {
    poId: string;
    status: string;
    totalCents: number;
  };
}

export function ReorderFormApp() {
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
  } = useMcpWidget<ReorderFormPayload>("ReorderForm", "stockroom-reorder-form");

  const suppliers = data?.suppliers ?? [];
  const products = data?.products ?? [];
  const draft = data?.draft ?? null;

  const [supplierId, setSupplierId] = useState("");
  const [productId, setProductId] = useState("");
  const [quantity, setQuantity] = useState("25");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const activeSupplier =
    supplierId || draft?.supplierId || suppliers[0]?.supplierId || "";
  const filteredProducts = products.filter(
    (p) => !activeSupplier || p.supplierId === activeSupplier,
  );
  const activeProduct =
    productId || filteredProducts[0]?.productId || products[0]?.productId || "";

  const draftTotalCents = (draft?.items ?? []).reduce((sum, line) => {
    const p = products.find((x) => x.productId === line.productId);
    return sum + (p ? p.unitCostCents * line.quantity : 0);
  }, 0);

  async function handleAddLine() {
    if (!app || !activeProduct || superseded) return;
    const qty = Math.max(1, parseInt(quantity, 10) || 1);
    setBusy(true);
    try {
      const res = await app.callServerTool({
        name: "add_to_po_draft",
        arguments: {
          supplierId: activeSupplier || undefined,
          productId: activeProduct,
          quantity: qty,
          notes: notes || undefined,
        },
      });
      const parsed = extractToolPayload<ReorderFormPayload>(res as any);
      if (parsed.error) {
        setToolError(parsed.error);
      } else if (parsed.data) {
        setToolError(null);
        setData((prev) => ({ ...prev, ...parsed.data }));
        setStatusMsg("Added SKU line to persistent PO draft.");
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmitDraft() {
    if (!app || superseded) return;
    setBusy(true);
    try {
      const res = await app.callServerTool({
        name: "submit_po_draft",
        arguments: {
          notes: notes || undefined,
          idempotencyKey: draft?.draftId,
        },
      });
      const parsed = extractToolPayload<ReorderFormPayload>(res as any);
      if (parsed.error) {
        setToolError(parsed.error);
      } else {
        setToolError(null);
        setStatusMsg(
          `Submitted Purchase Order ${parsed.data?.po?.poId ?? ""} for manager approval.`,
        );
        setData((prev) => ({
          ...prev,
          draft: null,
          po: parsed.data?.po,
        }));
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleClearDraft() {
    if (!app || superseded) return;
    setBusy(true);
    try {
      const res = await app.callServerTool({
        name: "clear_po_draft",
        arguments: {},
      });
      const parsed = extractToolPayload<ReorderFormPayload>(res as any);
      if (parsed.error) setToolError(parsed.error);
      else {
        setData((prev) => ({ ...prev, draft: null }));
        setStatusMsg("Cleared PO draft.");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <WidgetShell
      title="Stockroom Reorder Builder"
      subtitle="Multi-turn Purchase Order draft saved in per-user Durable Object"
      isConnected={isConnected}
      connectError={connectError}
      toolError={toolError}
      superseded={superseded}
      containerStyle={containerStyle}
    >
      {statusMsg ? <div className="banner banner-info">{statusMsg}</div> : null}

      <div style={{ display: "grid", gap: 10, marginBottom: 14 }}>
        <div className="toolbar">
          <select
            value={activeSupplier}
            onChange={(e) => {
              setSupplierId(e.target.value);
              setProductId("");
            }}
          >
            {suppliers.map((s) => (
              <option key={s.supplierId} value={s.supplierId}>
                {s.name} ({s.leadTimeDays}d lead)
              </option>
            ))}
          </select>

          <select
            value={activeProduct}
            onChange={(e) => setProductId(e.target.value)}
          >
            {filteredProducts.map((p) => (
              <option key={p.productId} value={p.productId}>
                {p.sku} — {p.name} ({p.stockOnHand} on hand · {formatMoneyCents(p.unitCostCents)})
              </option>
            ))}
          </select>

          <input
            type="number"
            min={1}
            max={50000}
            value={quantity}
            onChange={(e) => setQuantity(e.target.value)}
            style={{ width: 90 }}
          />
        </div>

        <div className="toolbar">
          <input
            type="text"
            placeholder="Delivery or dock instructions..."
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            style={{ flex: 1, minWidth: 200 }}
          />
          <button
            className="primary"
            disabled={superseded || busy || !activeProduct}
            onClick={handleAddLine}
          >
            + Add to Draft
          </button>
        </div>
      </div>

      {draft && draft.items.length > 0 ? (
        <div className="card-section" style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 8 }}>
            <strong>Draft {draft.draftId}</strong>
            <StatusBadge status="PENDING" />
          </div>
          <ul style={{ margin: "0 0 10px", paddingLeft: 18 }}>
            {draft.items.map((line) => {
              const p = products.find((x) => x.productId === line.productId);
              return (
                <li key={line.productId}>
                  {p ? `${p.sku} — ${p.name}` : line.productId}: <strong>{line.quantity}</strong>{" "}
                  {p ? `(${formatMoneyCents(p.unitCostCents * line.quantity)})` : ""}
                </li>
              );
            })}
          </ul>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span>Estimated Total: <strong>{formatMoneyCents(draftTotalCents)}</strong></span>
            <div style={{ display: "flex", gap: 8 }}>
              <button disabled={superseded || busy} onClick={handleClearDraft}>
                Clear Draft
              </button>
              <button className="primary" disabled={superseded || busy} onClick={handleSubmitDraft}>
                Submit PO for Approval
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="empty-state">
          Add SKUs above to assemble a purchase order draft across messages.
        </div>
      )}
    </WidgetShell>
  );
}
