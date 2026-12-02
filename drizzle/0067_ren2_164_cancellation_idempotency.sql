-- REN2-164: cancellation request idempotency and event uniqueness.
CREATE UNIQUE INDEX IF NOT EXISTS order_action_cancel_request_hash_uq
  ON commerce.order_action_audit(order_id, action, request_hash)
  WHERE action = 'CANCEL_REQUESTED';
CREATE INDEX IF NOT EXISTS order_action_cancel_latest_idx
  ON commerce.order_action_audit(order_id, action, created_at DESC)
  WHERE action = 'CANCEL_REQUESTED';

