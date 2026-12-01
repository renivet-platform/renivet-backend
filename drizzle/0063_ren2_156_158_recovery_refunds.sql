-- REN2-156/157/158: trusted recovery and bounded full-refund invariants.
CREATE INDEX IF NOT EXISTS commerce_payment_attempts_recovery_idx
  ON commerce.payment_attempts(state, updated_at)
  WHERE state IN ('PROVIDER_PENDING','UNKNOWN');
CREATE OR REPLACE FUNCTION commerce.enforce_refund_limit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE captured bigint; refunded bigint;
BEGIN
  SELECT amount_minor INTO captured FROM commerce.captures WHERE id=NEW.capture_id FOR SHARE;
  IF captured IS NULL THEN RAISE EXCEPTION 'CAPTURE_NOT_FOUND'; END IF;
  SELECT COALESCE(sum(amount_minor),0) INTO refunded FROM commerce.refund_intents
    WHERE capture_id=NEW.capture_id AND state IN ('INTENT','SUBMITTED','UNKNOWN','CONFIRMED','RETRYABLE_FAILURE','MANUAL_RECONCILIATION') AND id<>NEW.id;
  IF refunded + NEW.amount_minor > captured THEN RAISE EXCEPTION 'REFUND_EXCEEDS_CAPTURE'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS refund_limit_enforced ON commerce.refund_intents;
CREATE TRIGGER refund_limit_enforced BEFORE INSERT OR UPDATE ON commerce.refund_intents
  FOR EACH ROW EXECUTE FUNCTION commerce.enforce_refund_limit();
CREATE UNIQUE INDEX IF NOT EXISTS commerce_capture_full_refund_reason_uq
  ON commerce.refund_intents(capture_id, reason)
  WHERE reason IN ('PAID_STOCK_UNAVAILABLE','PAYMENT_SURPLUS');
