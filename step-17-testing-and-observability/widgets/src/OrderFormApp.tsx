import { type FormEvent, useEffect, useState } from "react";
import {
  extractToolPayload,
  type ToolResultLike,
  useMcpWidget,
} from "../shared/useMcpWidget";

export interface CatalogCustomer {
  customer_id: string;
  name: string;
  city: string;
}

export interface CatalogProduct {
  product_id: string;
  sku: string;
  name: string;
  current_price_cents: number;
}

export interface OrderFormPayload {
  customers: CatalogCustomer[];
  products: CatalogProduct[];
  suggestedCustomerId?: string;
  note?: string;
}

interface OrderLineDraft {
  productId: string;
  quantity: number;
}

interface CreatedOrderResult {
  orderId: string;
  customerId: string;
  customerName: string;
  orderDate: string;
  status: string;
  totalCents: number;
  items: Array<{
    lineNumber: number;
    productId: string;
    productName: string;
    quantity: number;
    unitPriceCents: number;
  }>;
}

function formatMoney(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function OrderFormApp() {
  const {
    app,
    isConnected,
    connectError,
    data,
    toolError,
    setToolError,
    superseded,
    containerStyle,
  } = useMcpWidget<OrderFormPayload>("StockroomOrderForm", "stockroom-order-form");

  const [customerId, setCustomerId] = useState("");
  const [status, setStatus] = useState<"completed" | "pending">("completed");
  const [lines, setLines] = useState<OrderLineDraft[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [createdOrder, setCreatedOrder] = useState<CreatedOrderResult | null>(null);

  const customers = data?.customers ?? [];
  const products = data?.products ?? [];

  useEffect(() => {
    if (!data) return;
    if (!customerId && data.customers.length > 0) {
      const preferred =
        data.suggestedCustomerId &&
        data.customers.some((c) => c.customer_id === data.suggestedCustomerId)
          ? data.suggestedCustomerId
          : data.customers[0]!.customer_id;
      setCustomerId(preferred);
    }
    if (lines.length === 0 && data.products.length > 0) {
      setLines([{ productId: data.products[0]!.product_id, quantity: 1 }]);
    }
  }, [data, customerId, lines.length]);

  const productMap = new Map(products.map((p) => [p.product_id, p]));
  const estimatedCents = lines.reduce((sum, item) => {
    const p = productMap.get(item.productId);
    return sum + (p ? p.current_price_cents * (item.quantity || 0) : 0);
  }, 0);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!app || submitting || superseded) return;
    if (!customerId || lines.length === 0) {
      setToolError("Select a customer and at least one product line.");
      return;
    }

    setSubmitting(true);
    setToolError(null);
    try {
      const res = await app.callServerTool({
        name: "create_order",
        arguments: {
          customerId,
          status,
          items: lines.map((l) => ({
            productId: l.productId,
            quantity: Math.max(1, Math.floor(l.quantity)),
          })),
        },
      });
      const parsed = extractToolPayload<CreatedOrderResult>(res as ToolResultLike);
      if (parsed.error) {
        setToolError(parsed.error);
        return;
      }
      if (parsed.data) {
        setCreatedOrder(parsed.data);
        await app
          .updateModelContext({
            content: [
              {
                type: "text",
                text: `User submitted order ${parsed.data.orderId} for ${parsed.data.customerName}, total ${formatMoney(parsed.data.totalCents)}.`,
              },
            ],
          })
          .catch(() => {});
      }
    } catch (err) {
      setToolError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className={`widget-shell${superseded ? " superseded" : ""}`}
      style={containerStyle}
    >
      <div className="widget-header">
        <div>
          <h2 className="widget-title">Create Stockroom Order</h2>
          <p className="widget-subtitle">
            {data?.note ??
              (isConnected
                ? "Submitted through create_order for your active company"
                : "Connecting to host...")}
          </p>
        </div>
      </div>

      {connectError && (
        <div className="alert alert-error">Host error: {connectError.message}</div>
      )}
      {toolError && <div className="alert alert-error">{toolError}</div>}

      {createdOrder ? (
        <div className="card">
          <div className="alert alert-success">
            Order <strong>{createdOrder.orderId}</strong> created for{" "}
            <strong>{createdOrder.customerName}</strong> ({formatMoney(createdOrder.totalCents)})
          </div>
          <p className="widget-subtitle">
            Date: {createdOrder.orderDate} | Status: {createdOrder.status}
          </p>
          <div className="toolbar" style={{ marginTop: 10 }}>
            <button
              type="button"
              className="primary"
              disabled={superseded}
              onClick={() =>
                void app?.sendMessage({
                  role: "user",
                  content: [
                    {
                      type: "text",
                      text: `Confirmed order ${createdOrder.orderId} for ${createdOrder.customerName} (${formatMoney(createdOrder.totalCents)}). Please summarize it.`,
                    },
                  ],
                })
              }
            >
              Confirm in Chat
            </button>
            <button
              type="button"
              disabled={superseded}
              onClick={() => setCreatedOrder(null)}
            >
              New Order
            </button>
          </div>
        </div>
      ) : data === null ? (
        <div className="card">Loading customer and product catalog...</div>
      ) : (
        <form onSubmit={(e) => void handleSubmit(e)} className="card">
          <div style={{ display: "grid", gap: 10 }}>
            <label style={{ display: "grid", gap: 4 }}>
              <span className="kpi-label">Customer</span>
              <select
                value={customerId}
                onChange={(e) => setCustomerId(e.target.value)}
                disabled={submitting || superseded}
              >
                {customers.map((c) => (
                  <option key={c.customer_id} value={c.customer_id}>
                    {c.name} ({c.city})
                  </option>
                ))}
              </select>
            </label>

            <label style={{ display: "grid", gap: 4 }}>
              <span className="kpi-label">Order Status</span>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value as "completed" | "pending")}
                disabled={submitting || superseded}
              >
                <option value="completed">Completed</option>
                <option value="pending">Pending</option>
              </select>
            </label>

            <div>
              <div className="widget-header" style={{ marginBottom: 6 }}>
                <span className="kpi-label">Line Items</span>
                <button
                  type="button"
                  disabled={submitting || superseded || products.length === 0}
                  onClick={() =>
                    setLines((prev) => [
                      ...prev,
                      { productId: products[0]!.product_id, quantity: 1 },
                    ])
                  }
                >
                  + Add Line
                </button>
              </div>
              <div style={{ display: "grid", gap: 6 }}>
                {lines.map((line, idx) => (
                  <div
                    key={idx}
                    style={{ display: "flex", gap: 6, alignItems: "center" }}
                  >
                    <select
                      aria-label={`Product line ${idx + 1}`}
                      value={line.productId}
                      disabled={submitting || superseded}
                      style={{ flex: "1 1 200px" }}
                      onChange={(e) => {
                        const val = e.target.value;
                        setLines((prev) =>
                          prev.map((l, i) => (i === idx ? { ...l, productId: val } : l)),
                        );
                      }}
                    >
                      {products.map((p) => (
                        <option key={p.product_id} value={p.product_id}>
                          {p.name} ({formatMoney(p.current_price_cents)})
                        </option>
                      ))}
                    </select>
                    <input
                      type="number"
                      aria-label={`Quantity line ${idx + 1}`}
                      min={1}
                      max={10000}
                      value={line.quantity}
                      disabled={submitting || superseded}
                      style={{ width: 80 }}
                      onChange={(e) => {
                        const qty = Math.max(1, Number(e.target.value) || 1);
                        setLines((prev) =>
                          prev.map((l, i) => (i === idx ? { ...l, quantity: qty } : l)),
                        );
                      }}
                    />
                    {lines.length > 1 && (
                      <button
                        type="button"
                        disabled={submitting || superseded}
                        onClick={() =>
                          setLines((prev) => prev.filter((_, i) => i !== idx))
                        }
                      >
                        Remove
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <div className="widget-header" style={{ marginTop: 6, marginBottom: 0 }}>
              <strong>Estimated Total: {formatMoney(estimatedCents)}</strong>
              <button
                type="submit"
                className="primary"
                disabled={submitting || superseded || lines.length === 0}
              >
                {submitting ? "Submitting..." : "Submit Order"}
              </button>
            </div>
          </div>
        </form>
      )}
    </div>
  );
}
