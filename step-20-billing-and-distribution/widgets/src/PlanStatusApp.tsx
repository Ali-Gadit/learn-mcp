import { useState } from "react";
import {
  extractToolPayload,
  type ToolResultLike,
  useMcpWidget,
} from "../shared/useMcpWidget";
import { KpiCard, StatusBadge, WidgetShell } from "../shared/components";

export interface PlanStatusPayload {
  orgId: string;
  planId: "free" | "pro" | "team";
  displayName: string;
  status: "active" | "past_due" | "cancelled";
  periodYm: string;
  monthlyPriceCents: number;
  callsUsed: number;
  monthlyCallLimit: number;
  remainingCalls: number;
  maxImportRows: number;
  monthlyReportLimit: number;
  role: string;
  canManageBilling: boolean;
  directoryMode: "standard" | "chatgpt";
  upgradeUrl: string | null;
}

export function PlanStatusApp() {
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
  } = useMcpWidget<PlanStatusPayload, Record<string, unknown>>(
    "StockroomPlanStatus",
    "stockroom-plan-status",
  );

  const [busy, setBusy] = useState(false);
  const [checkoutUrl, setCheckoutUrl] = useState<string | null>(null);

  async function refreshPlan() {
    if (!app || superseded || busy) return;
    setBusy(true);
    setToolError(null);
    try {
      const res = await app.callServerTool({
        name: "get_my_plan",
        arguments: {},
      });
      const parsed = extractToolPayload<PlanStatusPayload>(res as ToolResultLike);
      if (parsed.error) setToolError(parsed.error);
      else if (parsed.data) setData(parsed.data);
    } catch (err) {
      setToolError(err instanceof Error ? err.message : "Failed to refresh plan.");
    } finally {
      setBusy(false);
    }
  }

  async function startUpgrade(targetPlan: "pro" | "team") {
    if (!app || superseded || busy || !data || data.directoryMode === "chatgpt") {
      return;
    }
    setBusy(true);
    setToolError(null);
    try {
      const res = await app.callServerTool({
        name: "upgrade_plan",
        arguments: { planId: targetPlan },
      });
      const parsed = extractToolPayload<{ checkoutUrl?: string }>(res as ToolResultLike);
      const url = parsed.data?.checkoutUrl ?? null;
      if (url) {
        setCheckoutUrl(url);
        await app.openLink({ url });
      } else if (parsed.error) {
        setToolError(parsed.error);
      }
    } catch (err) {
      setToolError(err instanceof Error ? err.message : "Failed to start checkout.");
    } finally {
      setBusy(false);
    }
  }

  const pct = data
    ? Math.min(100, Math.round((data.callsUsed / Math.max(1, data.monthlyCallLimit)) * 100))
    : 0;
  const activeUrl = checkoutUrl ?? data?.upgradeUrl ?? null;
  const showUpgradeControls =
    Boolean(data) &&
    data?.directoryMode !== "chatgpt" &&
    Boolean(data?.canManageBilling) &&
    data?.planId !== "team";

  return (
    <WidgetShell
      title="Stockroom Plan & Monthly Usage"
      subtitle={data ? `${data.displayName} (${data.periodYm})` : "Loading company plan..."}
      isConnected={isConnected}
      connectError={connectError}
      toolError={toolError}
      superseded={superseded}
      containerStyle={containerStyle}
      headerRight={
        <div className="row-actions">
          {data ? <StatusBadge status={data.status === "active" ? "ok" : data.status} /> : null}
          <button
            type="button"
            onClick={refreshPlan}
            disabled={!app || superseded || busy}
          >
            {busy ? "Loading..." : "Refresh"}
          </button>
        </div>
      }
    >
      {!data ? (
        <div className="empty-state">Waiting for `get_my_plan` result...</div>
      ) : (
        <div className="stack">
          <div className="kpi-grid">
            <KpiCard
              label="Current Plan"
              value={data.displayName}
              detail={data.status === "cancelled" ? "Downgraded / cancelled" : "Active tier"}
              accent={data.status === "active" ? "ok" : "warn"}
            />
            <KpiCard
              label="Monthly Tool Calls"
              value={`${data.callsUsed} / ${data.monthlyCallLimit}`}
              detail={`${data.remainingCalls} remaining (${pct}%)`}
              accent={data.remainingCalls === 0 ? "warn" : "neutral"}
            />
            <KpiCard
              label="Import Batch Cap"
              value={`${data.maxImportRows} rows`}
              detail={`Reports: ${data.monthlyReportLimit}/mo`}
            />
          </div>

          <div
            style={{
              width: "100%",
              height: "8px",
              borderRadius: "999px",
              background: "rgba(127, 127, 127, 0.22)",
              overflow: "hidden",
            }}
            aria-label="Monthly quota utilization"
          >
            <div
              style={{
                width: `${pct}%`,
                height: "100%",
                background: pct >= 90 ? "#dc2626" : "#0ea5e9",
              }}
            />
          </div>

          {data.directoryMode === "chatgpt" ? (
            <div className="banner banner-info">
              Directory compliance mode: billing upgrades are managed outside chat in the Stockroom dashboard.
            </div>
          ) : null}

          {showUpgradeControls ? (
            <div className="row-actions">
              {data.planId === "free" ? (
                <button
                  type="button"
                  onClick={() => startUpgrade("pro")}
                  disabled={!app || superseded || busy}
                >
                  Upgrade to Pro ($29/mo)
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => startUpgrade("team")}
                disabled={!app || superseded || busy}
              >
                Upgrade to Team ($99/mo)
              </button>
              {activeUrl ? (
                <button
                  type="button"
                  onClick={() => app?.openLink({ url: activeUrl })}
                  disabled={!app || superseded}
                >
                  Open Stripe Checkout
                </button>
              ) : null}
            </div>
          ) : data.directoryMode !== "chatgpt" && !data.canManageBilling ? (
            <div className="banner banner-info">
              Only a company owner or admin can upgrade the billing plan (your role: {data.role}).
            </div>
          ) : null}
        </div>
      )}
    </WidgetShell>
  );
}
