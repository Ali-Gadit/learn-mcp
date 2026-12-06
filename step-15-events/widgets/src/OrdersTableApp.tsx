import { useState } from "react";
import {
  extractToolPayload,
  type ToolResultLike,
  useMcpWidget,
} from "../shared/useMcpWidget";

export interface OrderSummary {
  order_id: string;
  order_date: string;
  status: string;
  total_cents: number;
  customer_id: string;
  customer_name: string;
  city: string;
  line_count: number;
}

export interface ListOrdersPayload {
  orders: OrderSummary[];
  nextCursor: string | null;
}

interface OrderFiltersInput {
  fromDate?: string;
  toDate?: string;
  customerId?: string;
  productId?: string;
  status?: string;
  limit?: number;
  cursor?: string;
}

function formatMoney(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function OrdersTableApp() {
  const {
    app,
    isConnected,
    connectError,
    data,
    setData,
    toolInput,
    toolError,
    setToolError,
    superseded,
    containerStyle,
  } = useMcpWidget<ListOrdersPayload, OrderFiltersInput>(
    "StockroomOrdersTable",
    "stockroom-orders-table",
  );

  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [cursorHistory, setCursorHistory] = useState<Array<string | undefined>>([]);
  const [currentCursor, setCurrentCursor] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  const orders = data?.orders ?? [];
  const filtered = orders.filter((o) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      o.order_id.toLowerCase().includes(q) ||
      o.customer_name.toLowerCase().includes(q) ||
      o.city.toLowerCase().includes(q) ||
      o.status.toLowerCase().includes(q)
    );
  });

  const selectedOrder = orders.find((o) => o.order_id === selectedId) ?? null;

  async function loadPage(targetCursor?: string, nextStack?: Array<string | undefined>) {
    if (!app || busy) return;
    setBusy(true);
    setToolError(null);
    try {
      const args: Record<string, unknown> = {
        limit: toolInput?.limit ?? 10,
      };
      if (toolInput?.fromDate) args.fromDate = toolInput.fromDate;
      if (toolInput?.toDate) args.toDate = toolInput.toDate;
      if (toolInput?.customerId) args.customerId = toolInput.customerId;
      if (toolInput?.productId) args.productId = toolInput.productId;
      if (toolInput?.status) args.status = toolInput.status;
      if (targetCursor) args.cursor = targetCursor;

      const res = await app.callServerTool({
        name: "list_orders",
        arguments: args,
      });
      const parsed = extractToolPayload<ListOrdersPayload>(res as ToolResultLike);
      if (parsed.error) {
        setToolError(parsed.error);
        return;
      }
      if (parsed.data) {
        setData(parsed.data);
        setCurrentCursor(targetCursor);
        if (nextStack !== undefined) {
          setCursorHistory(nextStack);
        }
        setSelectedId(null);
      }
    } catch (err) {
      setToolError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSelect(order: OrderSummary) {
    setSelectedId(order.order_id);
    if (!app || superseded) return;
    await app
      .updateModelContext({
        content: [
          {
            type: "text",
            text: `User highlighted order ${order.order_id} (${order.customer_name}, ${formatMoney(order.total_cents)}, status=${order.status}).`,
          },
        ],
      })
      .catch(() => {});
  }

  async function askAboutSelected() {
    if (!app || !selectedOrder || superseded) return;
    await app.sendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text: `Tell me more about order ${selectedOrder.order_id} for ${selectedOrder.customer_name} (${formatMoney(selectedOrder.total_cents)} on ${selectedOrder.order_date}).`,
        },
      ],
    });
  }

  return (
    <div
      className={`widget-shell${superseded ? " superseded" : ""}`}
      style={containerStyle}
    >
      <div className="widget-header">
        <div>
          <h2 className="widget-title">Stockroom Company Orders</h2>
          <p className="widget-subtitle">
            {isConnected
              ? `Showing ${filtered.length} of ${orders.length} orders on this page`
              : "Connecting to host..."}
          </p>
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          <button
            type="button"
            disabled={busy || cursorHistory.length === 0 || superseded}
            onClick={() => {
              const prev = cursorHistory[cursorHistory.length - 1];
              void loadPage(prev, cursorHistory.slice(0, -1));
            }}
          >
            Previous
          </button>
          <button
            type="button"
            disabled={busy || !data?.nextCursor || superseded}
            onClick={() => {
              if (!data?.nextCursor) return;
              void loadPage(data.nextCursor, [...cursorHistory, currentCursor]);
            }}
          >
            Next Page
          </button>
        </div>
      </div>

      {connectError && (
        <div className="alert alert-error">Host error: {connectError.message}</div>
      )}
      {toolError && <div className="alert alert-error">{toolError}</div>}

      <div className="toolbar">
        <input
          type="search"
          aria-label="Filter loaded orders"
          placeholder="Filter page by order ID, customer, city, status..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={{ flex: "1 1 220px" }}
        />
        {selectedOrder && (
          <button
            type="button"
            className="primary"
            disabled={superseded}
            onClick={() => void askAboutSelected()}
          >
            Discuss {selectedOrder.order_id}
          </button>
        )}
      </div>

      {data === null ? (
        <div className="card">Loading company orders...</div>
      ) : filtered.length === 0 ? (
        <div className="card">No orders matched those filters.</div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Order ID</th>
                <th>Date</th>
                <th>Customer</th>
                <th>City</th>
                <th>Lines</th>
                <th>Status</th>
                <th className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((o) => {
                const isSelected = o.order_id === selectedId;
                return (
                  <tr
                    key={o.order_id}
                    className={`selectable${isSelected ? " selected" : ""}`}
                    onClick={() => void handleSelect(o)}
                  >
                    <td>
                      <strong>{o.order_id}</strong>
                    </td>
                    <td>{o.order_date}</td>
                    <td>{o.customer_name}</td>
                    <td>{o.city}</td>
                    <td>{o.line_count}</td>
                    <td>
                      <span className={`badge badge-${o.status}`}>
                        {o.status}
                      </span>
                    </td>
                    <td className="num">{formatMoney(o.total_cents)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
