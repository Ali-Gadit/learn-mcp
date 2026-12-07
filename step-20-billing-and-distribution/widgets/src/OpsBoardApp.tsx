import { useState } from "react";
import {
  extractToolPayload,
  type ToolResultLike,
  useMcpWidget,
} from "../shared/useMcpWidget";
import { StatusBadge, WidgetShell } from "../shared/components";

export interface OperationsOverviewPayload {
  draft: {
    hasDraft: boolean;
    draftId: string | null;
    customerId: string | null;
    status: string | null;
    items: Array<{ productId: string; quantity: number }>;
    expiresAt: string | null;
  };
  recentImports: Array<{
    importId: string;
    status: string;
    doneRows: number;
    failedRows: number;
    totalRows: number;
    createdAt: string;
  }>;
  recentReports: Array<{
    runId: string;
    fiscalYear: number;
    status: string;
    progressPercent: number;
    currentStep: string;
  }>;
  recentEventsCount: number;
}

export function OpsBoardApp() {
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
  } = useMcpWidget<OperationsOverviewPayload, Record<string, unknown>>(
    "StockroomOpsBoard",
    "stockroom-ops-board",
  );

  const [busy, setBusy] = useState(false);

  async function refreshBoard() {
    if (!app || superseded || busy) return;
    setBusy(true);
    setToolError(null);
    try {
      const res = await app.callServerTool({
        name: "get_operations_overview",
        arguments: {},
      });
      const parsed = extractToolPayload<OperationsOverviewPayload>(
        res as ToolResultLike,
      );
      if (parsed.error) setToolError(parsed.error);
      else if (parsed.data) setData(parsed.data);
    } catch (err) {
      setToolError(err instanceof Error ? err.message : "Refresh failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <WidgetShell
      title="Stockroom Operations Workspace"
      subtitle="Live Draft (Durable Object) + CSV Import Queue + Workflow Reports"
      isConnected={isConnected}
      connectError={connectError}
      toolError={toolError}
      superseded={superseded}
      containerStyle={containerStyle}
      headerRight={
        <button
          type="button"
          onClick={refreshBoard}
          disabled={!app || superseded || busy}
        >
          {busy ? "Refreshing..." : "Refresh"}
        </button>
      }
    >
      {!data ? (
        <div className="empty-state">
          Loading draft order, queue imports, and workflow runs...
        </div>
      ) : (
        <div className="stack-gap">
          <div className="mini-panel">
            <div className="panel-heading">
              Your Current Draft Order{" "}
              {data.draft.hasDraft ? (
                <StatusBadge status={data.draft.status ?? "draft"} />
              ) : (
                <span className="badge badge-muted">Empty</span>
              )}
            </div>
            {data.draft.hasDraft ? (
              <div>
                <div className="muted">
                  Draft ID: <code>{data.draft.draftId}</code> ·{" "}
                  {data.draft.items.length} line(s) · expires{" "}
                  {data.draft.expiresAt ?? "in 24h"}
                </div>
                <ul className="compact-list">
                  {data.draft.items.map((item) => (
                    <li key={item.productId}>
                      <code>{item.productId}</code> × {item.quantity}
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <div className="muted">
                No active draft in your UserState Durable Object.
              </div>
            )}
          </div>

          <div className="split-grid">
            <div className="mini-panel">
              <div className="panel-heading">Recent Bulk CSV Imports</div>
              {data.recentImports.length === 0 ? (
                <div className="muted">No CSV imports submitted yet.</div>
              ) : (
                <ul className="compact-list">
                  {data.recentImports.map((imp) => (
                    <li key={imp.importId} className="kv-row">
                      <span>
                        <code>{imp.importId}</code> ({imp.doneRows}/{imp.totalRows}
                        {imp.failedRows > 0 ? `, ${imp.failedRows} err` : ""})
                      </span>
                      <StatusBadge status={imp.status} />
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="mini-panel">
              <div className="panel-heading">
                Recent Sales Reports ({data.recentEventsCount} domain event(s) queued)
              </div>
              {data.recentReports.length === 0 ? (
                <div className="muted">No report workflows launched yet.</div>
              ) : (
                <ul className="compact-list">
                  {data.recentReports.map((rep) => (
                    <li key={rep.runId} className="kv-row">
                      <span>
                        <code>{rep.runId}</code> FY{rep.fiscalYear} ({rep.progressPercent}%)
                      </span>
                      <StatusBadge status={rep.status} />
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}
    </WidgetShell>
  );
}
