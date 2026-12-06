import type { ReactNode } from "react";

export function formatMoneyCents(cents: number): string {
  return `$${(cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function WidgetShell({
  title,
  subtitle,
  isConnected,
  connectError,
  toolError,
  superseded,
  containerStyle,
  headerRight,
  children,
}: {
  title: string;
  subtitle?: string;
  isConnected: boolean;
  connectError?: Error | null;
  toolError?: string | null;
  superseded?: boolean;
  containerStyle: React.CSSProperties;
  headerRight?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div style={containerStyle} className="widget-card">
      <div className="widget-header">
        <div>
          <h2 className="widget-title">{title}</h2>
          {subtitle ? <div className="widget-subtitle">{subtitle}</div> : null}
        </div>
        <div className="widget-header-actions">
          {headerRight}
          <span className={`badge ${isConnected ? "badge-ok" : "badge-muted"}`}>
            {isConnected ? "Connected" : "Connecting..."}
          </span>
        </div>
      </div>

      {superseded ? (
        <div className="banner banner-info">
          A newer dashboard view replaced this card in chat. Controls are read-only here.
        </div>
      ) : null}

      {connectError ? (
        <div className="banner banner-error">
          Host connection warning: {connectError.message}
        </div>
      ) : null}

      {toolError ? <div className="banner banner-error">{toolError}</div> : null}

      {children}
    </div>
  );
}

export function KpiCard({
  label,
  value,
  detail,
  accent,
}: {
  label: string;
  value: string;
  detail?: string;
  accent?: "ok" | "warn" | "neutral";
}) {
  return (
    <div className={`kpi-tile ${accent ? `kpi-${accent}` : ""}`}>
      <div className="kpi-label">{label}</div>
      <div className="kpi-value">{value}</div>
      {detail ? <div className="kpi-detail">{detail}</div> : null}
    </div>
  );
}

export function StatusBadge({ status }: { status: string }) {
  const lower = status.toLowerCase();
  const variant =
    lower === "completed" || lower === "confirmed" || lower === "ok"
      ? "badge-ok"
      : lower === "failed" || lower === "cancelled" || lower === "refused"
        ? "badge-error"
        : "badge-warn";
  return <span className={`badge ${variant}`}>{status}</span>;
}
