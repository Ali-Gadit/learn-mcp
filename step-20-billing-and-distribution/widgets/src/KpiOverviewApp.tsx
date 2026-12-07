import { useState } from "react";
import {
  extractToolPayload,
  type ToolResultLike,
  useMcpWidget,
} from "../shared/useMcpWidget";
import {
  formatMoneyCents,
  KpiCard,
  StatusBadge,
  WidgetShell,
} from "../shared/components";

export interface KpiOverviewPayload {
  windowLabel: string;
  fromDate: string;
  toDate: string;
  totalOrders: number;
  completedRevenueCents: number;
  pendingRevenueCents: number;
  avgOrderCents: number;
  projectedPeriodRevenueCents: number;
  topCustomer: { name: string; revenueCents: number } | null;
  topProduct: { name: string; sku: string; revenueCents: number } | null;
  highValueThresholdCents: number;
  highValueOrderCount: number;
  activeDraftItemCount: number;
  latestImport: {
    importId: string;
    status: string;
    doneRows: number;
    totalRows: number;
  } | null;
  latestReport: {
    runId: string;
    fiscalYear: number;
    status: string;
    progressPercent: number;
  } | null;
}

export function KpiOverviewApp() {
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
  } = useMcpWidget<
    KpiOverviewPayload,
    { fromDate?: string; toDate?: string; periodLabel?: string }
  >("StockroomKpiOverview", "stockroom-kpi-overview");

  const [busy, setBusy] = useState(false);

  async function refreshSnapshot() {
    if (!app || superseded || busy) return;
    setBusy(true);
    setToolError(null);
    try {
      const res = await app.callServerTool({
        name: "get_sales_kpi_overview",
        arguments: toolInput ?? {},
      });
      const parsed = extractToolPayload<KpiOverviewPayload>(
        res as ToolResultLike,
      );
      if (parsed.error) {
        setToolError(parsed.error);
      } else if (parsed.data) {
        setData(parsed.data);
      }
    } catch (err) {
      setToolError(err instanceof Error ? err.message : "Refresh failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <WidgetShell
      title="Stockroom Sales KPI & Forecast Snapshot"
      subtitle={
        data ? `${data.windowLabel} (${data.fromDate} → ${data.toDate})` : "Awaiting data"
      }
      isConnected={isConnected}
      connectError={connectError}
      toolError={toolError}
      superseded={superseded}
      containerStyle={containerStyle}
      headerRight={
        <button
          type="button"
          onClick={refreshSnapshot}
          disabled={!app || superseded || busy}
        >
          {busy ? "Refreshing..." : "Refresh"}
        </button>
      }
    >
      {!data ? (
        <div className="empty-state">Loading live KPI summary from Neon...</div>
      ) : (
        <div className="stack-gap">
          <div className="kpi-grid">
            <KpiCard
              label="Completed Revenue"
              value={formatMoneyCents(data.completedRevenueCents)}
              detail={`${data.totalOrders} total order(s)`}
              accent="ok"
            />
            <KpiCard
              label="Pending Pipeline"
              value={formatMoneyCents(data.pendingRevenueCents)}
              detail={`Avg order ${formatMoneyCents(data.avgOrderCents)}`}
              accent="warn"
            />
            <KpiCard
              label="Projected Period Run-Rate"
              value={formatMoneyCents(data.projectedPeriodRevenueCents)}
              detail={`${data.highValueOrderCount} high-value >= ${formatMoneyCents(data.highValueThresholdCents)}`}
              accent="neutral"
            />
            <KpiCard
              label="Your Active Draft"
              value={`${data.activeDraftItemCount} SKU(s)`}
              detail="Stored in UserState Durable Object"
              accent="neutral"
            />
          </div>

          <div className="split-grid">
            <div className="mini-panel">
              <div className="panel-heading">Top Revenue Drivers</div>
              <div className="kv-row">
                <span>Top Customer</span>
                <strong>
                  {data.topCustomer
                    ? `${data.topCustomer.name} (${formatMoneyCents(data.topCustomer.revenueCents)})`
                    : "No completed customer orders"}
                </strong>
              </div>
              <div className="kv-row">
                <span>Top Product</span>
                <strong>
                  {data.topProduct
                    ? `${data.topProduct.name} [${data.topProduct.sku}] (${formatMoneyCents(data.topProduct.revenueCents)})`
                    : "No completed product lines"}
                </strong>
              </div>
            </div>

            <div className="mini-panel">
              <div className="panel-heading">Operations Pulse</div>
              <div className="kv-row">
                <span>Latest CSV Import</span>
                {data.latestImport ? (
                  <span>
                    <code>{data.latestImport.importId}</code>{" "}
                    <StatusBadge status={data.latestImport.status} />
                  </span>
                ) : (
                  <span className="muted">None yet</span>
                )}
              </div>
              <div className="kv-row">
                <span>Latest Sales Report</span>
                {data.latestReport ? (
                  <span>
                    FY{data.latestReport.fiscalYear}{" "}
                    <StatusBadge status={data.latestReport.status} /> (
                    {data.latestReport.progressPercent}%)
                  </span>
                ) : (
                  <span className="muted">None yet</span>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </WidgetShell>
  );
}
