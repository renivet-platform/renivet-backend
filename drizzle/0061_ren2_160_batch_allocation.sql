-- REN2-160: versioned W2 batch allocation contract.
-- This is a receipt/coordination layer over the existing stock ledger; it does
-- not create a second inventory authority and does not activate production use.
CREATE TABLE inventory.batch_allocation_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admission_id uuid NOT NULL UNIQUE REFERENCES commerce.admission_requests(id),
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{1,120}$'),
  request_sha256 char(64) NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
  command_hash char(64) NOT NULL CHECK (command_hash ~ '^[0-9a-f]{64}$'),
  method text NOT NULL CHECK (method IN ('COD','PREPAID')),
  worker_principal text NOT NULL CHECK (worker_principal ~ '^[a-z][a-z0-9._-]{0,127}$' OR worker_principal ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  state text NOT NULL CHECK (state IN ('ALLOCATED','REPLAYED')),
  result_payload jsonb NOT NULL CHECK (jsonb_typeof(result_payload) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (admission_id, idempotency_key)
);
CREATE UNIQUE INDEX batch_allocation_receipts_request_uq
  ON inventory.batch_allocation_receipts(admission_id, request_sha256);

CREATE TABLE inventory.batch_allocation_receipt_lines (
  receipt_id uuid NOT NULL REFERENCES inventory.batch_allocation_receipts(id),
  checkout_line_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  pool_key text NOT NULL CHECK (pool_key ~ '^pool:[A-Za-z0-9._:-]{1,200}$'),
  quantity bigint NOT NULL CHECK (quantity > 0),
  allocation_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (receipt_id, checkout_line_id),
  FOREIGN KEY (allocation_id, brand_id, variant_id, location_id)
    REFERENCES inventory.stock_allocations(id, brand_id, variant_id, location_id),
  UNIQUE (receipt_id, allocation_id)
);

CREATE FUNCTION inventory.reject_batch_allocation_receipt_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'batch allocation receipts are immutable';
END $$;
CREATE TRIGGER batch_allocation_receipts_immutable
  BEFORE UPDATE OR DELETE ON inventory.batch_allocation_receipts
  FOR EACH ROW EXECUTE FUNCTION inventory.reject_batch_allocation_receipt_mutation();
CREATE TRIGGER batch_allocation_receipt_lines_immutable
  BEFORE UPDATE OR DELETE ON inventory.batch_allocation_receipt_lines
  FOR EACH ROW EXECUTE FUNCTION inventory.reject_batch_allocation_receipt_mutation();
