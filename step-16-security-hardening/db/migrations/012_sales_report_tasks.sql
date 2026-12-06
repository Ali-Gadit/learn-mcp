-- Migration 012: MCP Tasks progress, cancellation, and large-report input_required state

ALTER TABLE public.sales_reports
  DROP CONSTRAINT IF EXISTS sales_reports_status_check;

ALTER TABLE public.sales_reports
  ADD CONSTRAINT sales_reports_status_check CHECK (
    status IN (
      'running',
      'awaiting_input',
      'awaiting_approval',
      'published',
      'rejected',
      'refused',
      'cancelled',
      'timed_out',
      'failed'
    )
  );

ALTER TABLE public.sales_reports
  ADD COLUMN IF NOT EXISTS from_date DATE,
  ADD COLUMN IF NOT EXISTS to_date DATE,
  ADD COLUMN IF NOT EXISTS months_span INTEGER NOT NULL DEFAULT 12 CHECK (months_span BETWEEN 1 AND 120),
  ADD COLUMN IF NOT EXISTS progress_percent INTEGER NOT NULL DEFAULT 0 CHECK (progress_percent BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS status_message TEXT,
  ADD COLUMN IF NOT EXISTS input_required_payload JSONB,
  ADD COLUMN IF NOT EXISTS confirmed_by_user_id TEXT;
