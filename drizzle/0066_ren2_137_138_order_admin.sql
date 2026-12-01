-- REN2-137/138 order management and commerce administration.
ALTER TABLE commerce.parent_orders
  ADD COLUMN IF NOT EXISTS order_state text NOT NULL DEFAULT 'CONFIRMED',
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancellation_reason text;
ALTER TABLE commerce.parent_orders DROP CONSTRAINT IF EXISTS parent_orders_order_state_ck;
ALTER TABLE commerce.parent_orders ADD CONSTRAINT parent_orders_order_state_ck CHECK (order_state IN ('CONFIRMED','CANCEL_REQUESTED','CANCELLED','RECOVERY_REQUIRED'));
CREATE INDEX IF NOT EXISTS parent_orders_customer_created_idx ON commerce.parent_orders(customer_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS parent_orders_state_idx ON commerce.parent_orders(order_state, created_at DESC);
CREATE TABLE IF NOT EXISTS commerce.order_action_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL REFERENCES commerce.parent_orders(id),
  actor_id uuid NOT NULL REFERENCES identity.users(id), action text NOT NULL, reason text NOT NULL,
  request_hash char(64) NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_action_audit_order_idx ON commerce.order_action_audit(order_id, created_at DESC);
ALTER TABLE commerce.parent_orders DROP CONSTRAINT IF EXISTS parent_orders_order_snapshot_immutable;
CREATE OR REPLACE FUNCTION commerce.reject_order_snapshot_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.customer_id IS DISTINCT FROM OLD.customer_id OR NEW.admission_id IS DISTINCT FROM OLD.admission_id
    OR NEW.amount_minor IS DISTINCT FROM OLD.amount_minor OR NEW.currency IS DISTINCT FROM OLD.currency
    OR NEW.method IS DISTINCT FROM OLD.method OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
    OR NEW.request_hash IS DISTINCT FROM OLD.request_hash OR NEW.address_snapshot IS DISTINCT FROM OLD.address_snapshot
    OR NEW.rule_snapshot IS DISTINCT FROM OLD.rule_snapshot OR NEW.carrier_snapshot IS DISTINCT FROM OLD.carrier_snapshot
    OR NEW.policy_snapshot IS DISTINCT FROM OLD.policy_snapshot THEN RAISE EXCEPTION 'order financial snapshot is immutable'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER parent_orders_order_snapshot_immutable BEFORE UPDATE ON commerce.parent_orders
  FOR EACH ROW EXECUTE FUNCTION commerce.reject_order_snapshot_mutation();
--> statement-breakpoint
