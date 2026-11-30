-- REN2-176: reviewed additive W3 commerce foundation.
-- This migration creates physical foundations only. It does not implement checkout,
-- payment-provider, refund, tax, commission, shipping or financial activation workflows.
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE SCHEMA IF NOT EXISTS commerce;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS commerce.addresses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid NOT NULL REFERENCES identity.users(id),
  address_data jsonb NOT NULL, pin text NOT NULL CHECK (pin ~ '^[1-9][0-9]{5}$'),
  is_default boolean NOT NULL DEFAULT false, archived_at timestamptz, row_version bigint NOT NULL DEFAULT 1 CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, customer_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS commerce_default_address_uq ON commerce.addresses(customer_id) WHERE is_default AND archived_at IS NULL;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS commerce.carts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid NOT NULL REFERENCES identity.users(id),
  row_version bigint NOT NULL DEFAULT 1 CHECK (row_version > 0), closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE (id, customer_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS commerce_active_cart_uq ON commerce.carts(customer_id) WHERE closed_at IS NULL;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS commerce.cart_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), cart_id uuid NOT NULL REFERENCES commerce.carts(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL, brand_id uuid NOT NULL, variant_id uuid NOT NULL, location_id uuid,
  quantity integer NOT NULL CHECK (quantity > 0), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (cart_id, customer_id) REFERENCES commerce.carts(id, customer_id) ON DELETE CASCADE,
  FOREIGN KEY (variant_id, brand_id) REFERENCES catalogue.product_variants(id, brand_id),
  FOREIGN KEY (location_id, brand_id) REFERENCES inventory.stock_locations(id, brand_id)
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS commerce.rule_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), rule_kind text NOT NULL CHECK (rule_kind IN ('TAX','COMMISSION','SHIPPING','DISCOUNT')),
  scope_key text NOT NULL, version integer NOT NULL CHECK (version > 0), state text NOT NULL CHECK (state IN ('DRAFT','APPROVED','RETIRED')),
  config jsonb NOT NULL, valid_from timestamptz NOT NULL, valid_to timestamptz, maker_id uuid NOT NULL REFERENCES identity.users(id),
  checker_id uuid REFERENCES identity.users(id), created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (valid_to IS NULL OR valid_from < valid_to), CHECK (state <> 'APPROVED' OR (checker_id IS NOT NULL AND checker_id <> maker_id)),
  UNIQUE (rule_kind, scope_key, version)
);
ALTER TABLE commerce.rule_versions DROP CONSTRAINT IF EXISTS commerce_rule_versions_approved_no_overlap;
ALTER TABLE commerce.rule_versions ADD CONSTRAINT commerce_rule_versions_approved_no_overlap EXCLUDE USING gist
  (rule_kind WITH =, scope_key WITH =, tstzrange(valid_from, COALESCE(valid_to, 'infinity'::timestamptz), '[)') WITH &&)
  WHERE (state = 'APPROVED');
--> statement-breakpoint

CREATE OR REPLACE FUNCTION commerce.reject_rule_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state = 'APPROVED' THEN RAISE EXCEPTION 'approved rule versions are immutable'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS rule_versions_immutable ON commerce.rule_versions;
CREATE TRIGGER rule_versions_immutable BEFORE UPDATE OR DELETE ON commerce.rule_versions FOR EACH ROW EXECUTE FUNCTION commerce.reject_rule_mutation();
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS commerce.quotes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid NOT NULL REFERENCES identity.users(id), address_id uuid REFERENCES commerce.addresses(id),
  method text NOT NULL CHECK (method IN ('PREPAID','COD')), currency char(3) NOT NULL CHECK (currency = 'INR'), amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL, address_snapshot jsonb NOT NULL, rule_snapshot jsonb NOT NULL,
  carrier_snapshot jsonb NOT NULL, quote_hash text NOT NULL CHECK (quote_hash ~ '^[0-9a-f]{64}$'), CHECK (expires_at > created_at)
);
CREATE TABLE IF NOT EXISTS commerce.quote_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), quote_id uuid NOT NULL REFERENCES commerce.quotes(id) ON DELETE CASCADE,
  brand_id uuid NOT NULL, variant_id uuid NOT NULL, location_id uuid NOT NULL, price_id uuid NOT NULL, publication_version bigint NOT NULL CHECK (publication_version > 0),
  price_row_version bigint NOT NULL CHECK (price_row_version > 0), quantity integer NOT NULL CHECK (quantity > 0), unit_minor bigint NOT NULL CHECK (unit_minor >= 0),
  tax_minor bigint NOT NULL CHECK (tax_minor >= 0), shipping_minor bigint NOT NULL CHECK (shipping_minor >= 0), discount_minor bigint NOT NULL CHECK (discount_minor >= 0),
  total_minor bigint NOT NULL CHECK (total_minor >= 0), snapshot jsonb NOT NULL,
  FOREIGN KEY (variant_id, brand_id) REFERENCES catalogue.product_variants(id, brand_id),
  FOREIGN KEY (location_id, brand_id) REFERENCES inventory.stock_locations(id, brand_id),
  FOREIGN KEY (price_id, brand_id, variant_id) REFERENCES catalogue.variant_prices(id, brand_id, variant_id),
  CHECK (total_minor::numeric = unit_minor::numeric * quantity + tax_minor + shipping_minor - discount_minor)
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS commerce.payment_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), quote_id uuid NOT NULL REFERENCES commerce.quotes(id), provider text NOT NULL,
  merchant_scope text NOT NULL, provider_payment_ref text, amount_minor bigint NOT NULL CHECK (amount_minor >= 0), currency char(3) NOT NULL CHECK (currency = 'INR'),
  state text NOT NULL CHECK (state IN ('CREATED','PROVIDER_PENDING','UNKNOWN','VERIFIED_CAPTURED','VERIFIED_FAILED')), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS commerce.captures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), payment_attempt_id uuid NOT NULL REFERENCES commerce.payment_attempts(id), provider text NOT NULL,
  merchant_scope text NOT NULL, provider_capture_ref text NOT NULL, amount_minor bigint NOT NULL CHECK (amount_minor > 0), currency char(3) NOT NULL CHECK (currency = 'INR'),
  evidence_ref uuid REFERENCES platform.webhook_inbox(id), captured_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, merchant_scope, provider_capture_ref)
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS commerce.admission_counter (singleton boolean PRIMARY KEY CHECK (singleton), last_sequence bigint NOT NULL CHECK (last_sequence >= 0));
CREATE TABLE IF NOT EXISTS commerce.admissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), quote_id uuid NOT NULL REFERENCES commerce.quotes(id), method text NOT NULL CHECK (method IN ('PREPAID','COD')),
  capture_id uuid REFERENCES commerce.captures(id), acceptance_sequence bigint NOT NULL UNIQUE CHECK (acceptance_sequence > 0), command_hash text NOT NULL CHECK (command_hash ~ '^[0-9a-f]{64}$'),
  cod_request_key text UNIQUE, state text NOT NULL CHECK (state IN ('ACCEPTED','ALLOCATING','COMMITTED','REJECTED')),
  created_at timestamptz NOT NULL DEFAULT now(), CHECK ((method='PREPAID' AND capture_id IS NOT NULL AND cod_request_key IS NULL) OR (method='COD' AND capture_id IS NULL AND cod_request_key IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS commerce_one_active_admission_quote ON commerce.admissions(quote_id) WHERE state IN ('ACCEPTED','ALLOCATING','COMMITTED');
CREATE TABLE IF NOT EXISTS commerce.admission_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), admission_id uuid NOT NULL REFERENCES commerce.admissions(id) ON DELETE CASCADE,
  brand_id uuid NOT NULL, variant_id uuid NOT NULL, location_id uuid NOT NULL, quantity integer NOT NULL CHECK (quantity > 0),
  FOREIGN KEY (variant_id, brand_id) REFERENCES catalogue.product_variants(id, brand_id), FOREIGN KEY (location_id, brand_id) REFERENCES inventory.stock_locations(id, brand_id)
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS commerce.parent_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid NOT NULL REFERENCES identity.users(id), admission_id uuid NOT NULL UNIQUE REFERENCES commerce.admissions(id),
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0), currency char(3) NOT NULL CHECK (currency = 'INR'), method text NOT NULL CHECK (method IN ('PREPAID','COD')), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS commerce.brand_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), parent_id uuid NOT NULL REFERENCES commerce.parent_orders(id) ON DELETE CASCADE, brand_id uuid NOT NULL REFERENCES brands.brands(id),
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0), UNIQUE (parent_id, brand_id), UNIQUE (id, brand_id)
);
CREATE TABLE IF NOT EXISTS commerce.order_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), brand_order_id uuid NOT NULL, brand_id uuid NOT NULL, variant_id uuid NOT NULL, location_id uuid NOT NULL, allocation_id uuid NOT NULL UNIQUE,
  total_minor bigint NOT NULL CHECK (total_minor >= 0), line_snapshot jsonb NOT NULL,
  FOREIGN KEY (brand_order_id, brand_id) REFERENCES commerce.brand_orders(id, brand_id), FOREIGN KEY (variant_id, brand_id) REFERENCES catalogue.product_variants(id, brand_id),
  FOREIGN KEY (allocation_id, brand_id, variant_id, location_id) REFERENCES inventory.stock_allocations(id, brand_id, variant_id, location_id)
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS commerce.refund_intents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), capture_id uuid NOT NULL REFERENCES commerce.captures(id), provider text NOT NULL, merchant_scope text NOT NULL,
  provider_ref text, amount_minor bigint NOT NULL CHECK (amount_minor > 0), currency char(3) NOT NULL CHECK (currency = 'INR'),
  reason text NOT NULL, state text NOT NULL CHECK (state IN ('INTENT','SUBMITTED','UNKNOWN','CONFIRMED','RETRYABLE_FAILURE','MANUAL_RECONCILIATION')), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS commerce_shortage_refund_uq ON commerce.refund_intents(capture_id) WHERE reason = 'PAID_STOCK_UNAVAILABLE';
CREATE UNIQUE INDEX IF NOT EXISTS commerce_provider_refund_uq ON commerce.refund_intents(provider, merchant_scope, provider_ref) WHERE provider_ref IS NOT NULL;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS commerce.command_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), scope_key text NOT NULL, idempotency_key text NOT NULL, request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  response jsonb, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (scope_key, idempotency_key)
);
CREATE TABLE IF NOT EXISTS commerce.journals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), effect_key text UNIQUE NOT NULL, currency char(3) NOT NULL CHECK (currency = 'INR'), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS commerce.journal_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), journal_id uuid NOT NULL REFERENCES commerce.journals(id) ON DELETE CASCADE,
  account_key text NOT NULL, side text NOT NULL CHECK (side IN ('DEBIT','CREDIT')), amount_minor bigint NOT NULL CHECK (amount_minor > 0), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION commerce.enforce_journal_balance() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE debit_total numeric; credit_total numeric;
BEGIN
  SELECT COALESCE(sum(amount_minor) FILTER (WHERE side='DEBIT'),0), COALESCE(sum(amount_minor) FILTER (WHERE side='CREDIT'),0) INTO debit_total, credit_total FROM commerce.journal_entries WHERE journal_id = COALESCE(NEW.journal_id, OLD.journal_id);
  IF debit_total <> credit_total THEN RAISE EXCEPTION 'journal % is not balanced', COALESCE(NEW.journal_id, OLD.journal_id); END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
DROP TRIGGER IF EXISTS journal_entries_balance ON commerce.journal_entries;
CREATE CONSTRAINT TRIGGER journal_entries_balance AFTER INSERT OR UPDATE OR DELETE ON commerce.journal_entries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce.enforce_journal_balance();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION commerce.reject_capture_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'captures are immutable';
END $$;
DROP TRIGGER IF EXISTS captures_immutable ON commerce.captures;
CREATE TRIGGER captures_immutable BEFORE UPDATE OR DELETE ON commerce.captures FOR EACH ROW EXECUTE FUNCTION commerce.reject_capture_mutation();
