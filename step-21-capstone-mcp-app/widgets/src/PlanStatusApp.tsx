import { useState } from "react";
import { formatMoneyCents, KpiCard, StatusBadge, WidgetShell } from "../shared/components";
import { extractToolPayload, useMcpWidget } from "../shared/useMcpWidget";

interface PlanStatusPayload {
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
  reportsUsed: number;
  role: string;
  canManageBilling: boolean;
  directoryMode: "standard" | "chatgpt";
  upgradeUrl: string | null;
}

interface UpgradePayload {
  sessionId: string;
  planId: "pro" | "team";
  checkoutUrl: string | null;
  stripeMode: "stripe_api_test" | "local_test_sandbox";
  message: string;
}

export function PlanStatusApp() {
  const {
    app,
    isConnected,
    connectError,
    data,
    toolError,
    setToolError,
    superseded,
    containerStyle,
  } = useMcpWidget<PlanStatusPayload>("PlanStatus", "stockroom-plan-status");

  const [checkoutUrl, setCheckoutUrl] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busyPlan, setBusyPlan] = useState<"pro" | "team" | null>(null);

  async function requestUpgrade(target: "pro" | "team") {
    if (!app || superseded) return;
    setBusyPlan(target);
    try {
      const res = await app.callServerTool({
        name: "upgrade_plan",
        arguments: { planId: target },
      });
      const parsed = extractToolPayload<UpgradePayload>(res as any);
      if (parsed.error) setToolError(parsed.error);
      else if (parsed.data) {
        setToolError(null);
        setCheckoutUrl(parsed.data.checkoutUrl);
        setMessage(parsed.data.message);
      }
    } finally {
      setBusyPlan(null);
    }
  }

  const activeUrl = checkoutUrl ?? data?.upgradeUrl ?? null;

  return (
    <WidgetShell
      title={data ? data.displayName : "Stockroom Inventory Plan"}
      subtitle={data ? `Billing period ${data.periodYm} · Role: ${data.role}` : undefined}
      isConnected={isConnected}
      connectError={connectError}
      toolError={toolError}
      superseded={superseded}
      containerStyle={containerStyle}
      headerRight={data ? <StatusBadge status={data.status.toUpperCase()} /> : null}
    >
      {message ? <div className="banner banner-info">{message}</div> : null}

      {!data ? (
        <div className="empty-state">Loading company billing &amp; quota state...</div>
      ) : (
        <div style={{ display: "grid", gap: 12 }}>
          <div className="kpi-grid">
            <KpiCard
              label="Monthly Plan Price"
              value={formatMoneyCents(data.monthlyPriceCents)}
              detail={`${data.planId.toUpperCase()} tier`}
            />
            <KpiCard
              label="MCP Tool Calls Used"
              value={`${data.callsUsed} / ${data.monthlyCallLimit}`}
              detail={`${data.remainingCalls} remaining this month`}
              accent={data.remainingCalls <= 5 ? "warn" : "ok"}
            />
            <KpiCard
              label="Max PO Line Items"
              value={`${data.maxImportRows}`}
              detail="Per purchase order"
            />
          </div>

          {data.directoryMode === "chatgpt" ? (
            <div className="banner banner-info">
              Directory Compliance Mode active: manage subscription upgrades externally in the Stockroom billing portal.
            </div>
          ) : data.canManageBilling ? (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              {data.planId !== "pro" ? (
                <button
                  className="primary"
                  disabled={superseded || busyPlan !== null}
                  onClick={() => requestUpgrade("pro")}
                >
                  Upgrade to Pro ($49/mo · 2,000 calls)
                </button>
              ) : null}
              {data.planId !== "team" ? (
                <button
                  disabled={superseded || busyPlan !== null}
                  onClick={() => requestUpgrade("team")}
                >
                  Upgrade to Team ($149/mo · 10,000 calls)
                </button>
              ) : null}
              {activeUrl ? (
                <a href={activeUrl} target="_blank" rel="noopener noreferrer" className="btn-link">
                  Open Stripe Test Checkout -&gt;
                </a>
              ) : null}
            </div>
          ) : (
            <div className="muted">Ask a company manager to upgrade the company plan.</div>
          )}
        </div>
      )}
    </WidgetShell>
  );
}
