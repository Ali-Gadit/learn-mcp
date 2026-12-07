import { useState } from "react";
import {
  extractToolPayload,
  type ToolResultLike,
  useMcpWidget,
} from "../shared/useMcpWidget";

export type GroupBy = "month" | "product" | "customer";

export interface SummaryRow {
  bucket: string;
  bucket_id?: string;
  city?: string | null;
  order_count?: number;
  units_sold?: number;
  revenue_cents: number;
}

export interface SalesSummaryPayload {
  groupBy: GroupBy;
  rows: SummaryRow[];
}

function formatMoney(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function SalesChartApp() {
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
  } = useMcpWidget<SalesSummaryPayload, { groupBy?: GroupBy; fromDate?: string; toDate?: string }>(
    "StockroomSalesChart",
    "stockroom-sales-chart",
  );

  const [busy, setBusy] = useState(false);

  const rows = data?.rows ?? [];
  const activeGroupBy: GroupBy = data?.groupBy ?? toolInput?.groupBy ?? "month";
  const maxRevenue = Math.max(1, ...rows.map((r) => Number(r.revenue_cents) || 0));
  const totalRevenue = rows.reduce((acc, r) => acc + (Number(r.revenue_cents) || 0), 0);
  const topBucket = rows.reduce<SummaryRow | null>(
    (best, r) =>
      !best || (Number(r.revenue_cents) || 0) > (Number(best.revenue_cents) || 0)
        ? r
        : best,
    null,
  );

  async function switchGrouping(nextGroup: GroupBy) {
    if (!app || busy || nextGroup === activeGroupBy) return;
    setBusy(true);
    setToolError(null);
    try {
      const args: Record<string, unknown> = { groupBy: nextGroup };
      if (toolInput?.fromDate) args.fromDate = toolInput.fromDate;
      if (toolInput?.toDate) args.toDate = toolInput.toDate;
      const res = await app.callServerTool({
        name: "get_sales_summary",
        arguments: args,
      });
      const parsed = extractToolPayload<SalesSummaryPayload>(res as ToolResultLike);
      if (parsed.error) {
        setToolError(parsed.error);
        return;
      }
      if (parsed.data) {
        setData(parsed.data);
      }
    } catch (err) {
      setToolError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function exportCsv() {
    if (!app || rows.length === 0 || superseded) return;
    const header =
      activeGroupBy === "product"
        ? "bucket,units_sold,revenue_usd"
        : "bucket,order_count,revenue_usd";
    const lines = rows.map((r) => {
      const count =
        activeGroupBy === "product" ? (r.units_sold ?? 0) : (r.order_count ?? 0);
      const safeLabel = `"${String(r.bucket ?? "").replace(/"/g, '""')}"`;
      return `${safeLabel},${count},${((Number(r.revenue_cents) || 0) / 100).toFixed(2)}`;
    });
    const csv = [header, ...lines].join("\n");
    const encoded = btoa(unescape(encodeURIComponent(csv)));
    await app.downloadFile({
      contents: [
        {
          type: "resource",
          resource: {
            uri: `file:///stockroom-sales-${activeGroupBy}.csv`,
            mimeType: "text/csv",
            blob: encoded,
          },
        },
      ],
    }).catch(() => {});
  }

  return (
    <div
      className={`widget-shell${superseded ? " superseded" : ""}`}
      style={containerStyle}
    >
      <div className="widget-header">
        <div>
          <h2 className="widget-title">Stockroom Sales Revenue</h2>
          <p className="widget-subtitle">
            {isConnected
              ? `Grouped by ${activeGroupBy} (${rows.length} bucket${rows.length === 1 ? "" : "s"})`
              : "Connecting to host..."}
          </p>
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {(["month", "product", "customer"] as const).map((g) => (
            <button
              key={g}
              type="button"
              className={activeGroupBy === g ? "primary" : undefined}
              disabled={busy || superseded}
              onClick={() => void switchGrouping(g)}
            >
              {g === "month" ? "Monthly" : g === "product" ? "Product" : "Customer"}
            </button>
          ))}
          {rows.length > 0 && (
            <button
              type="button"
              disabled={busy || superseded}
              onClick={() => void exportCsv()}
            >
              CSV
            </button>
          )}
        </div>
      </div>

      {connectError && (
        <div className="alert alert-error">Host error: {connectError.message}</div>
      )}
      {toolError && <div className="alert alert-error">{toolError}</div>}

      <div className="kpi-grid">
        <div className="card">
          <div className="kpi-label">Total Revenue</div>
          <div className="kpi-value">{formatMoney(totalRevenue)}</div>
        </div>
        <div className="card">
          <div className="kpi-label">Top {activeGroupBy}</div>
          <div className="kpi-value" style={{ fontSize: 14 }}>
            {topBucket ? `${topBucket.bucket} (${formatMoney(Number(topBucket.revenue_cents) || 0)})` : "—"}
          </div>
        </div>
      </div>

      {data === null ? (
        <div className="card">Loading sales summary...</div>
      ) : rows.length === 0 ? (
        <div className="card">No completed sales recorded for this period.</div>
      ) : (
        <div className="card">
          <svg
            width="100%"
            viewBox={`0 0 600 ${rows.length * 32 + 10}`}
            role="img"
            aria-label={`Sales revenue bar chart grouped by ${activeGroupBy}`}
            style={{ display: "block", overflow: "visible" }}
          >
            {rows.map((r, idx) => {
              const rev = Number(r.revenue_cents) || 0;
              const barWidth = Math.max(4, Math.round((rev / maxRevenue) * 280));
              const y = idx * 32 + 6;
              return (
                <g key={`${r.bucket}-${idx}`} transform={`translate(0, ${y})`}>
                  <text
                    x="0"
                    y="15"
                    fill="var(--text)"
                    fontSize="12"
                    fontWeight="500"
                  >
                    {String(r.bucket).slice(0, 26)}
                  </text>
                  <rect
                    x="200"
                    y="2"
                    width={barWidth}
                    height="18"
                    rx="4"
                    fill="var(--accent)"
                  />
                  <text
                    x={208 + barWidth}
                    y="15"
                    fill="var(--text-muted)"
                    fontSize="12"
                  >
                    {formatMoney(rev)}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      )}
    </div>
  );
}
