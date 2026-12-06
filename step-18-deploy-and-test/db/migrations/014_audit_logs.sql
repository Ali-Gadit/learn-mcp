-- Migration 014: Security audit logs & prompt-injection/access telemetry (Forced RLS)

CREATE TABLE IF NOT EXISTS public.audit_logs (
  org_id TEXT NOT NULL,
  audit_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('allowed', 'denied', 'confirmation_required', 'error')),
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  summary TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, audit_id)
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_org_created
  ON public.audit_logs (org_id, created_at DESC, audit_id DESC);

GRANT SELECT, INSERT ON public.audit_logs TO stockroom_app;
REVOKE TRUNCATE, UPDATE, DELETE ON public.audit_logs FROM PUBLIC, stockroom_app, neondb_owner;

ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.audit_logs;
CREATE POLICY tenant_isolation ON public.audit_logs
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
