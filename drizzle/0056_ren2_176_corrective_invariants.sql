-- REN2-176 corrective invariants. 0055 is merged and immutable; this migration is additive.
--> statement-breakpoint
ALTER TABLE commerce.quotes DROP CONSTRAINT IF EXISTS quotes_address_id_fkey;
ALTER TABLE commerce.quotes ADD CONSTRAINT quotes_address_customer_fk
  FOREIGN KEY (address_id, customer_id) REFERENCES commerce.addresses(id, customer_id);
--> statement-breakpoint

CREATE OR REPLACE FUNCTION commerce.reject_quote_snapshot_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.customer_id IS DISTINCT FROM OLD.customer_id OR NEW.address_id IS DISTINCT FROM OLD.address_id
     OR NEW.method IS DISTINCT FROM OLD.method OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.amount_minor IS DISTINCT FROM OLD.amount_minor OR NEW.address_snapshot IS DISTINCT FROM OLD.address_snapshot
     OR NEW.rule_snapshot IS DISTINCT FROM OLD.rule_snapshot OR NEW.carrier_snapshot IS DISTINCT FROM OLD.carrier_snapshot
     OR NEW.quote_hash IS DISTINCT FROM OLD.quote_hash THEN
    RAISE EXCEPTION 'quote financial and ownership snapshots are immutable';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS quotes_snapshot_immutable ON commerce.quotes;
CREATE TRIGGER quotes_snapshot_immutable BEFORE UPDATE ON commerce.quotes FOR EACH ROW EXECUTE FUNCTION commerce.reject_quote_snapshot_mutation();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION commerce.reject_order_snapshot_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'parent_orders' AND (NEW.customer_id IS DISTINCT FROM OLD.customer_id OR NEW.admission_id IS DISTINCT FROM OLD.admission_id OR NEW.amount_minor IS DISTINCT FROM OLD.amount_minor OR NEW.currency IS DISTINCT FROM OLD.currency OR NEW.method IS DISTINCT FROM OLD.method) THEN
    RAISE EXCEPTION 'order financial snapshot is immutable';
  ELSIF TG_TABLE_NAME = 'brand_orders' AND (NEW.parent_id IS DISTINCT FROM OLD.parent_id OR NEW.brand_id IS DISTINCT FROM OLD.brand_id OR NEW.amount_minor IS DISTINCT FROM OLD.amount_minor) THEN
    RAISE EXCEPTION 'brand-order financial snapshot is immutable';
  ELSIF TG_TABLE_NAME = 'order_lines' AND (NEW.brand_order_id IS DISTINCT FROM OLD.brand_order_id OR NEW.brand_id IS DISTINCT FROM OLD.brand_id OR NEW.variant_id IS DISTINCT FROM OLD.variant_id OR NEW.location_id IS DISTINCT FROM OLD.location_id OR NEW.total_minor IS DISTINCT FROM OLD.total_minor OR NEW.line_snapshot IS DISTINCT FROM OLD.line_snapshot) THEN
    RAISE EXCEPTION 'order-line financial snapshot is immutable';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS parent_orders_snapshot_immutable ON commerce.parent_orders;
DROP TRIGGER IF EXISTS brand_orders_snapshot_immutable ON commerce.brand_orders;
DROP TRIGGER IF EXISTS order_lines_snapshot_immutable ON commerce.order_lines;
CREATE TRIGGER parent_orders_snapshot_immutable BEFORE UPDATE ON commerce.parent_orders FOR EACH ROW EXECUTE FUNCTION commerce.reject_order_snapshot_mutation();
CREATE TRIGGER brand_orders_snapshot_immutable BEFORE UPDATE ON commerce.brand_orders FOR EACH ROW EXECUTE FUNCTION commerce.reject_order_snapshot_mutation();
CREATE TRIGGER order_lines_snapshot_immutable BEFORE UPDATE ON commerce.order_lines FOR EACH ROW EXECUTE FUNCTION commerce.reject_order_snapshot_mutation();
--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS commerce_capture_payment_attempt_uq ON commerce.captures(payment_attempt_id);
CREATE UNIQUE INDEX IF NOT EXISTS commerce_admission_capture_uq ON commerce.admissions(capture_id) WHERE capture_id IS NOT NULL;
CREATE OR REPLACE FUNCTION commerce.validate_admission_consistency() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE quote_method text; capture_quote uuid;
BEGIN
  SELECT method INTO quote_method FROM commerce.quotes WHERE id = NEW.quote_id;
  IF quote_method IS NULL OR quote_method <> NEW.method THEN RAISE EXCEPTION 'admission method does not match quote'; END IF;
  IF NEW.method = 'PREPAID' THEN
    SELECT pa.quote_id INTO capture_quote FROM commerce.captures c JOIN commerce.payment_attempts pa ON pa.id = c.payment_attempt_id WHERE c.id = NEW.capture_id;
    IF capture_quote IS NULL OR capture_quote <> NEW.quote_id THEN RAISE EXCEPTION 'capture does not belong to admission quote'; END IF;
  ELSIF NEW.capture_id IS NOT NULL THEN
    RAISE EXCEPTION 'COD admission cannot reference a capture';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS admissions_consistency ON commerce.admissions;
CREATE TRIGGER admissions_consistency BEFORE INSERT OR UPDATE ON commerce.admissions FOR EACH ROW EXECUTE FUNCTION commerce.validate_admission_consistency();
--> statement-breakpoint

ALTER TABLE commerce.journal_entries DROP CONSTRAINT IF EXISTS journal_entries_journal_id_fkey;
ALTER TABLE commerce.journal_entries ADD CONSTRAINT journal_entries_journal_id_fkey FOREIGN KEY (journal_id) REFERENCES commerce.journals(id) ON DELETE RESTRICT;
CREATE OR REPLACE FUNCTION commerce.reject_journal_entry_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'journal entries are append-only; moving or deleting entries is forbidden';
END $$;
DROP TRIGGER IF EXISTS journal_entries_immutable ON commerce.journal_entries;
CREATE TRIGGER journal_entries_immutable BEFORE UPDATE OR DELETE ON commerce.journal_entries FOR EACH ROW EXECUTE FUNCTION commerce.reject_journal_entry_mutation();
CREATE OR REPLACE FUNCTION commerce.reject_journal_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND EXISTS (SELECT 1 FROM commerce.journal_entries WHERE journal_id = OLD.id) THEN RAISE EXCEPTION 'journal with entries is immutable'; END IF;
  IF TG_OP = 'UPDATE' AND (NEW.effect_key IS DISTINCT FROM OLD.effect_key OR NEW.currency IS DISTINCT FROM OLD.currency) THEN RAISE EXCEPTION 'journal financial identity is immutable'; END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
DROP TRIGGER IF EXISTS journals_immutable ON commerce.journals;
CREATE TRIGGER journals_immutable BEFORE UPDATE OR DELETE ON commerce.journals FOR EACH ROW EXECUTE FUNCTION commerce.reject_journal_mutation();
