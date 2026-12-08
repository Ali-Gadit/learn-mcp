import { useState } from "react";
import {
  formatMoneyCents,
  StatusBadge,
  WidgetShell,
} from "../shared/components";
import { extractToolPayload, useMcpWidget } from "../shared/useMcpWidget";

interface StockRow {
  productId: string;
  sku: string;
  name: string;
  category: string;
  supplierId: string;
  supplierName: string;
  unitCostCents: number;
  stockOnHand: number;
  reorderPoint: number;
  reorderQuantity: number;
  unit: string;
  isLowStock: boolean;
  stockValueCents: number;
}

interface StockTablePayload {
  items: StockRow[];
  categories?: string[];
  lowStockCount?: number;
  truncatedCount?: number;
}

export function StockTableApp() {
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
  } = useMcpWidget<StockTablePayload>("StockTable", "stockroom-stock-table");

  const [category, setCategory] = useState("");
  const [lowOnly, setLowOnly] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);

  const items = data?.items ?? [];
  const categories =
    data?.categories ?? Array.from(new Set(items.map((i) => i.category))).sort();

  const visibleItems = items.filter((item) => {
    if (category && item.category !== category) return false;
    if (lowOnly && !item.isLowStock) return false;
    return true;
  });

  async function refreshStock(nextCategory = category, nextLowOnly = lowOnly) {
    if (!app) return;
    setBusyId("refresh");
    try {
      const res = await app.callServerTool({
        name: "list_stock",
        arguments: {
          category: nextCategory || undefined,
          lowStockOnly: nextLowOnly,
          limit: 50,
        },
      });
      const parsed = extractToolPayload<StockTablePayload>(res as any);
      if (parsed.error) setToolError(parsed.error);
      else if (parsed.data) {
        setToolError(null);
        setData(parsed.data);
      }
    } catch (err) {
      setToolError(err instanceof Error ? err.message : "Failed refreshing stock.");
    } finally {
      setBusyId(null);
    }
  }

  async function quickAdjust(product: StockRow, delta: number) {
    if (!app || superseded) return;
    setBusyId(product.productId);
    try {
      const res = await app.callServerTool({
        name: "adjust_stock",
        arguments: {
          productId: product.productId,
          delta,
          reason: "cycle_count",
          note: "Quick adjustment from Stock Table widget",
        },
      });
      const parsed = extractToolPayload<any>(res as any);
      if (parsed.error) {
        setToolError(parsed.error);
      } else {
        setBanner(`Adjusted ${product.sku} by +${delta} ${product.unit}.`);
        await refreshStock();
      }
    } finally {
      setBusyId(null);
    }
  }

  async function addToDraft(product: StockRow) {
    if (!app || superseded) return;
    setBusyId(`po:${product.productId}`);
    try {
      const res = await app.callServerTool({
        name: "add_to_po_draft",
        arguments: {
          supplierId: product.supplierId,
          productId: product.productId,
          quantity: product.reorderQuantity,
        },
      });
      const parsed = extractToolPayload<any>(res as any);
      if (parsed.error) {
        setToolError(parsed.error);
      } else {
        setBanner(
          `Added ${product.reorderQuantity}x ${product.sku} (${product.name}) to PO draft.`,
        );
      }
    } finally {
      setBusyId(null);
    }
  }

  return (
    <WidgetShell
      title="Stockroom Inventory"
      subtitle={`${visibleItems.length} SKUs shown · ${visibleItems.filter((i) => i.isLowStock).length} low stock`}
      isConnected={isConnected}
      connectError={connectError}
      toolError={toolError}
      superseded={superseded}
      containerStyle={containerStyle}
      headerRight={
        <button
          disabled={!app || busyId === "refresh"}
          onClick={() => refreshStock()}
        >
          Refresh
        </button>
      }
    >
      {banner ? <div className="banner banner-info">{banner}</div> : null}

      <div className="toolbar">
        <select
          value={category}
          onChange={(e) => {
            const next = e.target.value;
            setCategory(next);
          }}
        >
          <option value="">All Categories</option>
          {categories.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>

        <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13 }}>
          <input
            type="checkbox"
            checked={lowOnly}
            onChange={(e) => setLowOnly(e.target.checked)}
          />
          Low stock only
        </label>
      </div>

      {visibleItems.length === 0 ? (
        <div className="empty-state">No SKUs match the current filter.</div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>SKU</th>
                <th>Product</th>
                <th>Supplier</th>
                <th>On Hand</th>
                <th>Reorder Pt</th>
                <th>Unit Cost</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {visibleItems.map((item) => (
                <tr key={item.productId}>
                  <td><code>{item.sku}</code></td>
                  <td>
                    <div>{item.name}</div>
                    <div className="muted" style={{ fontSize: 11 }}>{item.category}</div>
                  </td>
                  <td>{item.supplierName}</td>
                  <td><strong>{item.stockOnHand}</strong> {item.unit}</td>
                  <td>{item.reorderPoint}</td>
                  <td>{formatMoneyCents(item.unitCostCents)}</td>
                  <td>
                    <StatusBadge status={item.stockOnHand === 0 ? "FAILED" : item.isLowStock ? "LOW STOCK" : "OK"} />
                  </td>
                  <td>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        disabled={superseded || busyId !== null}
                        onClick={() => quickAdjust(item, 5)}
                      >
                        +5 Count
                      </button>
                      <button
                        className="primary"
                        disabled={superseded || busyId !== null}
                        onClick={() => addToDraft(item)}
                      >
                        Reorder ({item.reorderQuantity})
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </WidgetShell>
  );
}
