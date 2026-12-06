import { useEffect, useState } from "react";
import {
  extractToolPayload,
  type ToolResultLike,
  useMcpWidget,
} from "../shared/useMcpWidget";

export interface ReportSummaryPayload {
  fiscalYear: number;
  totalOrders: number;
  totalUnitsSold: number;
  totalRevenueCents: number;
  pagesProcessed: number;
  byMonth: Array<{ month: string; orderCount: number; revenueCents: number }>;
  topProducts: Array<{
    productId: string;
    sku: string;
    name: string;
    unitsSold: number;
    revenueCents: number;
  }>;
  topCustomers: Array<{
    customerId: string;
    name: string;
    city: string;
    orderCount: number;
    revenueCents: number;
  }>;
}

export interface TaskStatusWidgetPayload {
  taskId?: string;
  runId: string;
  fiscalYear: number;
  fromDate?: string | null;
  toDate?: string | null;
  monthsSpan?: number;
  status: string;
  taskStatus?: string;
  workflowStatus?: string;
  currentStep?: string;
  progressPercent?: number;
  statusMessage?: string | null;
  finished?: boolean;
  errorMessage?: string | null;
  inputRequiredPayload?: {
    message?: string;
    monthsSpan?: number;
    fromDate?: string;
    toDate?: string;
  } | null;
  summary?: ReportSummaryPayload | null;
}

function formatMoney(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function TaskStatusApp() {
  const {
    app,
    isConnected,
    connectError,
    data,
    toolError,
    setToolError,
    superseded,
    containerStyle,
  } = useMcpWidget<TaskStatusWidgetPayload>(
    "StockroomTaskStatus",
    "stockroom-task-status",
  );

  const [latest, setLatest] = useState<TaskStatusWidgetPayload | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    if (data) {
      setLatest(data);
    }
  }, [data]);

  const active = latest ?? data;
  const runId = active?.taskId ?? active?.runId ?? "";
  const pct = Math.max(0, Math.min(100, active?.progressPercent ?? 0));
  const displayStatus = active?.taskStatus ?? active?.status ?? "working";
  const isFinished =
    Boolean(active?.finished) ||
    displayStatus === "completed" ||
    displayStatus === "failed" ||
    displayStatus === "cancelled";

  async function refreshStatus() {
    if (!app || !runId || refreshing) return;
    setRefreshing(true);
    setToolError(null);
    try {
      const result = (await app.callServerTool({
        name: "get_report_status",
        arguments: { runId },
      })) as ToolResultLike;
      if (result.isError) {
        const msg =
          result.content?.find((c) => c.type === "text")?.text ??
          "Failed to refresh task status.";
        setToolError(msg);
      } else {
        const parsed = extractToolPayload<TaskStatusWidgetPayload>(result);
        if (parsed.error) {
          setToolError(parsed.error);
        } else if (parsed.data) {
          setLatest(parsed.data);
        }
      }
    } catch (err) {
      setToolError(
        err instanceof Error ? err.message : "Failed refreshing task status.",
      );
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <div className="widget-shell" style={containerStyle}>
      <header className="widget-header">
        <div>
          <span className="eyebrow">Stockroom MCP Tasks</span>
          <h1>Sales Report Task Status</h1>
        </div>
        <div className="header-actions">
          <span className="pill">{displayStatus}</span>
          {runId && !isFinished ? (
            <button
              type="button"
              className="btn-secondary"
              disabled={!isConnected || refreshing}
              onClick={() => void refreshStatus()}
            >
              {refreshing ? "Refreshing..." : "Refresh"}
            </button>
          ) : null}
        </div>
      </header>

      {superseded ? (
        <div className="banner info">A newer task view replaced this widget.</div>
      ) : null}
      {connectError ? (
        <div className="banner error">Host bridge error: {connectError.message}</div>
      ) : null}
      {toolError ? <div className="banner error">{toolError}</div> : null}

      {!active ? (
        <div className="empty-state">
          Waiting for task handle or report payload from host...
        </div>
      ) : (
        <div className="stack">
          <section className="card">
            <div className="meta-row">
              <strong>Task ID:</strong> <code>{runId}</code>
              <span>
                Range:{" "}
                {active.fromDate && active.toDate
                  ? `${active.fromDate} → ${active.toDate} (${active.monthsSpan ?? 12} mo)`
                  : `FY ${active.fiscalYear}`}
              </span>
              {active.currentStep ? (
                <span>Step: {active.currentStep}</span>
              ) : null}
            </div>

            <div className="progress-track" aria-label="Task progress">
              <div
                className="progress-fill"
                style={{
                  width: `${pct}%`,
                  height: "10px",
                  borderRadius: "999px",
                  background:
                    displayStatus === "failed" || displayStatus === "cancelled"
                      ? "#dc2626"
                      : "#2563eb",
                  transition: "width 0.25s ease",
                }}
              />
            </div>
            <div className="meta-row">
              <span>{pct}% complete</span>
              {active.statusMessage ? <span>{active.statusMessage}</span> : null}
            </div>

            {displayStatus === "input_required" || active.status === "awaiting_input" ? (
              <div className="banner info">
                <strong>Confirmation required:</strong>{" "}
                {active.inputRequiredPayload?.message ??
                  "This report covers more than 12 months. Confirm via tasks/update to proceed or cancel."}
              </div>
            ) : null}

            {active.errorMessage ? (
              <div className="banner error">{active.errorMessage}</div>
            ) : null}
          </section>

          {active.summary ? (
            <section className="card">
              <h2>Concise Summary (FY {active.summary.fiscalYear})</h2>
              <div className="kpi-grid">
                <div className="kpi">
                  <span className="kpi-label">Orders</span>
                  <strong>{active.summary.totalOrders}</strong>
                </div>
                <div className="kpi">
                  <span className="kpi-label">Units Sold</span>
                  <strong>{active.summary.totalUnitsSold}</strong>
                </div>
                <div className="kpi">
                  <span className="kpi-label">Revenue</span>
                  <strong>{formatMoney(active.summary.totalRevenueCents)}</strong>
                </div>
              </div>

              {active.summary.byMonth.length > 0 ? (
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Month</th>
                      <th>Orders</th>
                      <th>Revenue</th>
                    </tr>
                  </thead>
                  <tbody>
                    {active.summary.byMonth.map((m) => (
                      <tr key={m.month}>
                        <td>{m.month}</td>
                        <td>{m.orderCount}</td>
                        <td>{formatMoney(m.revenueCents)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : null}

              {active.summary.topProducts.length > 0 ? (
                <div>
                  <h3>Top Products</h3>
                  <ul>
                    {active.summary.topProducts.slice(0, 5).map((p) => (
                      <li key={p.productId}>
                        {p.name} ({p.sku}) — {p.unitsSold} units,{" "}
                        {formatMoney(p.revenueCents)}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </section>
          ) : null}
        </div>
      )}
    </div>
  );
}
