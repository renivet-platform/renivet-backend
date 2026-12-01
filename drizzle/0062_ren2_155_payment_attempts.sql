-- REN2-155: durable provider-neutral payment-attempt boundary.
-- Synthetic/provider adapters only; no live credentials or financial activation.
ALTER TABLE commerce.payment_attempts
  ADD COLUMN IF NOT EXISTS request_hash text,
  ADD COLUMN IF NOT EXISTS provider_order_ref text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE commerce.payment_attempts
  DROP CONSTRAINT IF EXISTS payment_attempts_request_hash_format;
ALTER TABLE commerce.payment_attempts
  ADD CONSTRAINT payment_attempts_request_hash_format
  CHECK (request_hash IS NULL OR request_hash ~ '^[0-9a-f]{64}$');
CREATE UNIQUE INDEX IF NOT EXISTS commerce_payment_attempt_provider_order_uq
  ON commerce.payment_attempts(provider, merchant_scope, provider_order_ref)
  WHERE provider_order_ref IS NOT NULL;
CREATE TABLE IF NOT EXISTS commerce.payment_attempt_status_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_attempt_id uuid NOT NULL REFERENCES commerce.payment_attempts(id),
  from_state text,
  to_state text NOT NULL CHECK (to_state IN ('CREATED','PROVIDER_PENDING','UNKNOWN','VERIFIED_CAPTURED','VERIFIED_FAILED')),
  evidence_ref uuid REFERENCES platform.webhook_inbox(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS commerce_payment_attempt_status_history_idx
  ON commerce.payment_attempt_status_history(payment_attempt_id, created_at);
CREATE OR REPLACE FUNCTION commerce.reject_payment_attempt_snapshot_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.quote_id IS DISTINCT FROM OLD.quote_id OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.merchant_scope IS DISTINCT FROM OLD.merchant_scope OR NEW.amount_minor IS DISTINCT FROM OLD.amount_minor
     OR NEW.currency IS DISTINCT FROM OLD.currency OR NEW.provider_order_ref IS DISTINCT FROM OLD.provider_order_ref
     OR NEW.request_hash IS DISTINCT FROM OLD.request_hash THEN
    RAISE EXCEPTION 'payment attempt financial snapshot is immutable';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS payment_attempt_snapshot_immutable ON commerce.payment_attempts;
CREATE TRIGGER payment_attempt_snapshot_immutable BEFORE UPDATE ON commerce.payment_attempts
  FOR EACH ROW EXECUTE FUNCTION commerce.reject_payment_attempt_snapshot_mutation();
