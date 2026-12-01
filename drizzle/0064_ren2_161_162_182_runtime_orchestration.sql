-- REN2-161/162/182: atomic checkout orchestration, terminal recovery and durable notification intents.
ALTER TABLE commerce.refund_intents
  ADD COLUMN IF NOT EXISTS provider_ref text,
  ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS last_error_code text;
ALTER TABLE commerce.refund_intents
  ADD CONSTRAINT refund_attempt_count_bounded CHECK (attempt_count BETWEEN 0 AND 5),
  ADD CONSTRAINT refund_error_code_safe CHECK (last_error_code IS NULL OR last_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$');
CREATE INDEX IF NOT EXISTS commerce_refund_recovery_idx
  ON commerce.refund_intents(state,next_attempt_at)
  WHERE state IN ('INTENT','UNKNOWN','RETRYABLE_FAILURE');

CREATE TABLE IF NOT EXISTS commerce.notification_intents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES platform.outbox_events(id),
  recipient_id uuid NOT NULL,
  channel text NOT NULL CHECK (channel IN ('EMAIL','SMS','PUSH')),
  template_key text NOT NULL CHECK (template_key ~ '^[a-z][a-z0-9._-]{1,95}$'),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload)='object'),
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','SENT','RETRYABLE_FAILURE','DEAD_LETTER','OPTED_OUT')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 5),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  provider_ref text,
  last_error_code text CHECK (last_error_code IS NULL OR last_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(event_id,recipient_id,channel,template_key)
);
CREATE INDEX IF NOT EXISTS commerce_notification_recovery_idx
  ON commerce.notification_intents(state,next_attempt_at)
  WHERE state IN ('PENDING','RETRYABLE_FAILURE');

CREATE OR REPLACE FUNCTION commerce.enqueue_notification_intent(
  p_event_id uuid, p_recipient_id uuid, p_channel text, p_template_key text, p_payload jsonb
) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v_id uuid;
BEGIN
  INSERT INTO commerce.notification_intents(event_id,recipient_id,channel,template_key,payload)
  VALUES(p_event_id,p_recipient_id,p_channel,p_template_key,p_payload)
  ON CONFLICT(event_id,recipient_id,channel,template_key) DO UPDATE SET updated_at=now()
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION commerce.mark_refund_submitted(
  p_refund_id uuid, p_provider_ref text
) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE commerce.refund_intents SET state='SUBMITTED',provider_ref=p_provider_ref,attempt_count=attempt_count+1,next_attempt_at=now(),updated_at=now()
  WHERE id=p_refund_id AND state IN ('INTENT','UNKNOWN','RETRYABLE_FAILURE');
  IF NOT FOUND THEN RAISE EXCEPTION 'REFUND_STATE_CONFLICT'; END IF;
END $$;

CREATE OR REPLACE FUNCTION commerce.mark_refund_reconciled(
  p_refund_id uuid, p_state text, p_error_code text DEFAULT NULL
) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_state NOT IN ('CONFIRMED','UNKNOWN','RETRYABLE_FAILURE','MANUAL_RECONCILIATION') THEN RAISE EXCEPTION 'REFUND_STATE_INVALID'; END IF;
  UPDATE commerce.refund_intents SET state=p_state,last_error_code=p_error_code,next_attempt_at=now(),updated_at=now()
  WHERE id=p_refund_id AND state IN ('SUBMITTED','UNKNOWN','RETRYABLE_FAILURE','INTENT');
  IF NOT FOUND THEN RAISE EXCEPTION 'REFUND_STATE_CONFLICT'; END IF;
END $$;
