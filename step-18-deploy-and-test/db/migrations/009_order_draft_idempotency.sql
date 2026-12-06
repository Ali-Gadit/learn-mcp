-- Migration 009: Idempotency key for submit_draft retries (nullable draft_id per company)

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS draft_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS orders_org_draft_unique
  ON public.orders (org_id, draft_id)
  WHERE draft_id IS NOT NULL;
