-- REN2-134: configurable commercial rules, coupon admission and serviceability.
-- Development-only additive contract. Production rates and provider credentials
-- are deliberately not supplied by this migration.
CREATE TABLE IF NOT EXISTS commerce.coupon_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  state text NOT NULL CHECK (state IN ('DRAFT','APPROVED','RETIRED')),
  config jsonb NOT NULL,
  max_redemptions bigint NOT NULL CHECK (max_redemptions >= 0),
  redeemed_count bigint NOT NULL DEFAULT 0 CHECK (redeemed_count >= 0 AND redeemed_count <= max_redemptions),
  valid_from timestamptz NOT NULL,
  valid_to timestamptz,
  maker_id uuid NOT NULL REFERENCES identity.users(id),
  checker_id uuid REFERENCES identity.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (valid_to IS NULL OR valid_from < valid_to),
  CHECK (state <> 'APPROVED' OR (checker_id IS NOT NULL AND checker_id <> maker_id)),
  UNIQUE (code, version)
);
CREATE UNIQUE INDEX IF NOT EXISTS coupon_approved_code_uq ON commerce.coupon_versions(code) WHERE state='APPROVED';
CREATE OR REPLACE FUNCTION commerce.reject_approved_coupon_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND OLD.state = 'APPROVED' THEN RAISE EXCEPTION 'approved coupon versions are immutable'; END IF;
  IF TG_OP = 'UPDATE' AND OLD.state = 'APPROVED' AND (NEW.code IS DISTINCT FROM OLD.code OR NEW.version IS DISTINCT FROM OLD.version OR NEW.config IS DISTINCT FROM OLD.config OR NEW.max_redemptions IS DISTINCT FROM OLD.max_redemptions OR NEW.valid_from IS DISTINCT FROM OLD.valid_from OR NEW.valid_to IS DISTINCT FROM OLD.valid_to OR NEW.maker_id IS DISTINCT FROM OLD.maker_id OR NEW.checker_id IS DISTINCT FROM OLD.checker_id) THEN
    RAISE EXCEPTION 'approved coupon versions are immutable';
  END IF;
  IF NEW.redeemed_count < OLD.redeemed_count THEN RAISE EXCEPTION 'coupon redemption count cannot decrease'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS coupon_version_immutable ON commerce.coupon_versions;
CREATE TRIGGER coupon_version_immutable BEFORE UPDATE OR DELETE ON commerce.coupon_versions FOR EACH ROW EXECUTE FUNCTION commerce.reject_approved_coupon_mutation();
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS commerce.coupon_redemptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  coupon_id uuid NOT NULL REFERENCES commerce.coupon_versions(id),
  quote_id uuid NOT NULL REFERENCES commerce.quotes(id),
  customer_id uuid NOT NULL REFERENCES identity.users(id),
  effect_key text NOT NULL UNIQUE,
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  state text NOT NULL CHECK (state IN ('CONSUMED','RELEASED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (coupon_id, customer_id, quote_id)
);
--> statement-breakpoint

CREATE OR REPLACE FUNCTION commerce.consume_coupon_v2(p_coupon_id uuid, p_quote_id uuid, p_customer_id uuid, p_effect_key text, p_amount_minor bigint) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE coupon_row commerce.coupon_versions%ROWTYPE; prior commerce.coupon_redemptions%ROWTYPE; redemption_id uuid;
BEGIN
  SELECT * INTO prior FROM commerce.coupon_redemptions WHERE effect_key=p_effect_key FOR UPDATE;
  IF FOUND THEN RETURN jsonb_build_object('redemptionId',prior.id,'state',prior.state,'amountMinor',prior.amount_minor); END IF;
  SELECT * INTO coupon_row FROM commerce.coupon_versions WHERE id=p_coupon_id AND state='APPROVED' FOR UPDATE;
  IF NOT FOUND OR coupon_row.valid_from>now() OR (coupon_row.valid_to IS NOT NULL AND coupon_row.valid_to<=now()) OR coupon_row.redeemed_count>=coupon_row.max_redemptions THEN RAISE EXCEPTION 'COUPON_CAP_EXCEEDED'; END IF;
  INSERT INTO commerce.coupon_redemptions(coupon_id,quote_id,customer_id,effect_key,amount_minor,state) VALUES(p_coupon_id,p_quote_id,p_customer_id,p_effect_key,p_amount_minor,'CONSUMED') RETURNING id INTO redemption_id;
  UPDATE commerce.coupon_versions SET redeemed_count=redeemed_count+1 WHERE id=p_coupon_id;
  RETURN jsonb_build_object('redemptionId',redemption_id,'state','CONSUMED','amountMinor',p_amount_minor);
END $$;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS commerce.carrier_serviceability (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  carrier text NOT NULL CHECK (carrier = 'DELHIVERY'),
  pin_prefix text NOT NULL CHECK (pin_prefix ~ '^[1-9][0-9]{0,5}$'),
  location_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  active boolean NOT NULL DEFAULT true,
  synthetic boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (location_id, brand_id) REFERENCES inventory.stock_locations(id, brand_id),
  UNIQUE (carrier, pin_prefix, location_id, brand_id)
);
--> statement-breakpoint

CREATE OR REPLACE FUNCTION commerce.reject_quote_snapshot_mutation_v2() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.customer_id IS DISTINCT FROM OLD.customer_id OR NEW.address_id IS DISTINCT FROM OLD.address_id OR NEW.method IS DISTINCT FROM OLD.method OR NEW.currency IS DISTINCT FROM OLD.currency OR NEW.amount_minor IS DISTINCT FROM OLD.amount_minor OR NEW.expires_at IS DISTINCT FROM OLD.expires_at OR NEW.address_snapshot IS DISTINCT FROM OLD.address_snapshot OR NEW.rule_snapshot IS DISTINCT FROM OLD.rule_snapshot OR NEW.carrier_snapshot IS DISTINCT FROM OLD.carrier_snapshot OR NEW.quote_hash IS DISTINCT FROM OLD.quote_hash THEN
    RAISE EXCEPTION 'quote financial snapshot is immutable';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS quotes_snapshot_immutable_v2 ON commerce.quotes;
CREATE TRIGGER quotes_snapshot_immutable_v2 BEFORE UPDATE ON commerce.quotes FOR EACH ROW EXECUTE FUNCTION commerce.reject_quote_snapshot_mutation_v2();
CREATE OR REPLACE FUNCTION commerce.reject_quote_line_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'quote lines are immutable';
END $$;
DROP TRIGGER IF EXISTS quote_lines_immutable ON commerce.quote_lines;
CREATE TRIGGER quote_lines_immutable BEFORE UPDATE OR DELETE ON commerce.quote_lines FOR EACH ROW EXECUTE FUNCTION commerce.reject_quote_line_mutation();
