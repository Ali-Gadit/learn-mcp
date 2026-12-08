import {
  formatMoneyCents,
  KpiCard,
  StatusBadge,
  WidgetShell,
} from "../shared/components";
import { useMcpWidget } from "../shared/useMcpWidget";

interface CategoryStat {
  category: string;
  skuCount: number;
  unitsOnHand: number;
  valuationCents: number;
  lowStockCount: number;
}

interface LowStockRow {
  productId: string;
  sku: string;
  name: string;
  supplierName: string;
  stockOnHand: number;
  reorderPoint: number;
  reorderQuantity: number;
}

interface InventoryDashboardPayload {
  totalSkus: number;
  totalUnitsOnHand: number;
  totalValuationCents: number;
  lowStockCount: number;
  outOfStockCount: number;
  openPoCount: number;
  pendingApprovalCount: number;
  openPoSpendCents: number;
  byCategory: CategoryStat[];
  lowStockAlerts: LowStockRow[];
}

export function InventoryDashboardApp() {
  const {
    app,
    isConnected,
    connectError,
    data,
    toolError,
    setToolError,
    superseded,
    containerStyle,
  } = useMcpWidget<InventoryDashboardPayload>(
    "InventoryDashboard",
    "stockroom-inventory-dashboard",
  );

  const maxCatVal = Math.max(
    1,
    ...(data?.byCategory ?? []).map((c) => c.valuationCents),
  );

  async function openReorderForSku(productId?: string) {
    if (!app || superseded) return;
    try {
      await app.callServerTool({
        name: "open_reorder_form",
        arguments: productId ? { focusProductId: productId } : {},
      });
    } catch (err) {
      setToolError(err instanceof Error ? err.message : "Could not open reorder form.");
    }
  }

  return (
    <WidgetShell
      title="Stockroom Inventory KPI Dashboard"
      subtitle="Live valuation, stock health, and open purchasing overview"
      isConnected={isConnected}
      connectError={connectError}
      toolError={toolError}
      superseded={superseded}
      containerStyle={containerStyle}
    >
      {!data ? (
        <div className="empty-state">Loading inventory metrics...</div>
      ) : (
        <div style={{ display: "grid", gap: 14 }}>
          <div className="kpi-grid">
            <KpiCard
              label="Inventory Valuation"
              value={formatMoneyCents(data.totalValuationCents)}
              detail={`${data.totalUnitsOnHand} total units across ${data.totalSkus} SKUs`}
              accent="ok"
            />
            <KpiCard
              label="Low-Stock Alerts"
              value={`${data.lowStockCount}`}
              detail={`${data.outOfStockCount} out of stock`}
              accent={data.lowStockCount > 0 ? "warn" : "ok"}
            />
            <KpiCard
              label="Open Purchase Orders"
              value={`${data.openPoCount}`}
              detail={`${data.pendingApprovalCount} awaiting manager approval`}
              accent={data.pendingApprovalCount > 0 ? "warn" : "neutral"}
            />
            <KpiCard
              label="Open PO Spend"
              value={formatMoneyCents(data.openPoSpendCents)}
              detail="Committed incoming stock value"
              accent="neutral"
            />
          </div>

          <div>
            <h3 style={{ margin: "0 0 8px", fontSize: 13 }}>Valuation by Category</h3>
            <div style={{ display: "grid", gap: 8 }}>
              {data.byCategory.map((cat) => {
                const pct = Math.max(6, Math.round((cat.valuationCents / maxCatVal) * 100));
                return (
                  <div key={cat.category} style={{ display: "grid", gap: 3 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                      <span>
                        <strong>{cat.category}</strong> ({cat.skuCount} SKUs · {cat.unitsOnHand} units)
                      </span>
                      <span>
                        {formatMoneyCents(cat.valuationCents)}
                        {cat.lowStockCount > 0 ? ` · ${cat.lowStockCount} low` : ""}
                      </span>
                    </div>
                    <div style={{ height: 8, background: "var(--bg-muted)", borderRadius: 4, overflow: "hidden" }}>
                      <div
                        style={{
                          width: `${pct}%`,
                          height: "100%",
                          background: cat.lowStockCount > 0 ? "var(--warn)" : "var(--accent)",
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div>
            <h3 style={{ margin: "0 0 8px", fontSize: 13 }}>Urgent Reorder Queue</h3>
            {data.lowStockAlerts.length === 0 ? (
              <div className="banner banner-info">All SKUs are above their reorder points.</div>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>SKU</th>
                      <th>Product</th>
                      <th>On Hand / Min</th>
                      <th>Status</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.lowStockAlerts.map((row) => (
                      <tr key={row.productId}>
                        <td><code>{row.sku}</code></td>
                        <td>{row.name}</td>
                        <td>{row.stockOnHand} / {row.reorderPoint}</td>
                        <td><StatusBadge status="LOW STOCK" /></td>
                        <td>
                          <button
                            className="primary"
                            disabled={superseded || !app}
                            onClick={() => openReorderForSku(row.productId)}
                          >
                            Reorder +{row.reorderQuantity}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </WidgetShell>
  );
}
