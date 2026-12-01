-- REN2-133 customer commerce runtime tables. Additive; no stock reservation or payment workflow.
CREATE TABLE IF NOT EXISTS commerce.cart_line_commands (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), cart_id uuid NOT NULL REFERENCES commerce.carts(id) ON DELETE CASCADE,
  idempotency_key text NOT NULL, request_sha256 char(64) NOT NULL, response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(cart_id,idempotency_key)
);
CREATE TABLE IF NOT EXISTS commerce.buy_now_intents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid NOT NULL REFERENCES identity.users(id),
  variant_id uuid NOT NULL, brand_id uuid NOT NULL, quantity integer NOT NULL CHECK(quantity > 0),
  state text NOT NULL DEFAULT 'ACTIVE' CHECK(state IN ('ACTIVE','CONSUMED','EXPIRED','CANCELLED')),
  row_version bigint NOT NULL DEFAULT 1 CHECK(row_version > 0), created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL, UNIQUE(id,customer_id),
  FOREIGN KEY(variant_id,brand_id) REFERENCES catalogue.product_variants(id,brand_id)
);
CREATE TABLE IF NOT EXISTS commerce.customer_command_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid NOT NULL REFERENCES identity.users(id),
  scope_key text NOT NULL, idempotency_key text NOT NULL, request_sha256 char(64) NOT NULL, response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(customer_id,scope_key,idempotency_key)
);
CREATE INDEX IF NOT EXISTS buy_now_customer_state_idx ON commerce.buy_now_intents(customer_id,state,created_at DESC);
ALTER TABLE commerce.cart_lines ADD COLUMN IF NOT EXISTS row_version bigint NOT NULL DEFAULT 1;
ALTER TABLE commerce.cart_lines ADD COLUMN IF NOT EXISTS idempotency_key text;
CREATE UNIQUE INDEX IF NOT EXISTS cart_lines_cart_variant_uq ON commerce.cart_lines(cart_id,variant_id);
CREATE OR REPLACE FUNCTION commerce.reject_cart_line_mutation_without_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.row_version <= OLD.row_version THEN RAISE EXCEPTION 'cart line version must increase'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS cart_line_version_guard ON commerce.cart_lines;
CREATE TRIGGER cart_line_version_guard BEFORE UPDATE ON commerce.cart_lines FOR EACH ROW EXECUTE FUNCTION commerce.reject_cart_line_mutation_without_version();
