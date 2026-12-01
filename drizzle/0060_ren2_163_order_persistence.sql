-- REN2-163 additive parent/brand order persistence and transactional creation.
-- REN2-159's admission_requests is the canonical v2 acceptance boundary used by
-- order creation; preserve the column while aligning its FK with that contract.
ALTER TABLE commerce.parent_orders DROP CONSTRAINT IF EXISTS parent_orders_admission_id_fkey;
ALTER TABLE commerce.parent_orders ADD CONSTRAINT parent_orders_admission_request_fk
  FOREIGN KEY (admission_id) REFERENCES commerce.admission_requests(id);
--> statement-breakpoint

ALTER TABLE commerce.parent_orders
  ADD COLUMN IF NOT EXISTS idempotency_key text,
  ADD COLUMN IF NOT EXISTS request_hash char(64),
  ADD COLUMN IF NOT EXISTS address_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS rule_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS carrier_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS policy_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE commerce.parent_orders
  ADD CONSTRAINT parent_orders_idempotency_key_safe CHECK (idempotency_key IS NULL OR idempotency_key ~ '^[A-Za-z0-9._:-]{1,128}$'),
  ADD CONSTRAINT parent_orders_request_hash_sha256 CHECK (request_hash IS NULL OR request_hash ~ '^[0-9a-f]{64}$');
CREATE UNIQUE INDEX IF NOT EXISTS parent_orders_customer_idempotency_uq
  ON commerce.parent_orders(customer_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
--> statement-breakpoint

ALTER TABLE commerce.brand_orders
  ADD COLUMN IF NOT EXISTS financial_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE commerce.order_lines
  ADD COLUMN IF NOT EXISTS quantity bigint NOT NULL DEFAULT 1 CHECK (quantity > 0),
  ADD COLUMN IF NOT EXISTS unit_minor bigint NOT NULL DEFAULT 0 CHECK (unit_minor >= 0),
  ADD COLUMN IF NOT EXISTS tax_minor bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  ADD COLUMN IF NOT EXISTS shipping_minor bigint NOT NULL DEFAULT 0 CHECK (shipping_minor >= 0),
  ADD COLUMN IF NOT EXISTS discount_minor bigint NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  ADD COLUMN IF NOT EXISTS currency char(3) NOT NULL DEFAULT 'INR' CHECK (currency = 'INR');
--> statement-breakpoint

CREATE OR REPLACE FUNCTION commerce.reject_order_snapshot_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'parent_orders' AND (
    NEW.customer_id IS DISTINCT FROM OLD.customer_id OR NEW.admission_id IS DISTINCT FROM OLD.admission_id OR
    NEW.amount_minor IS DISTINCT FROM OLD.amount_minor OR NEW.currency IS DISTINCT FROM OLD.currency OR NEW.method IS DISTINCT FROM OLD.method OR
    NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key OR NEW.request_hash IS DISTINCT FROM OLD.request_hash OR
    NEW.address_snapshot IS DISTINCT FROM OLD.address_snapshot OR NEW.rule_snapshot IS DISTINCT FROM OLD.rule_snapshot OR
    NEW.carrier_snapshot IS DISTINCT FROM OLD.carrier_snapshot OR NEW.policy_snapshot IS DISTINCT FROM OLD.policy_snapshot) THEN
    RAISE EXCEPTION 'order financial snapshot is immutable';
  ELSIF TG_TABLE_NAME = 'brand_orders' AND (
    NEW.parent_id IS DISTINCT FROM OLD.parent_id OR NEW.brand_id IS DISTINCT FROM OLD.brand_id OR
    NEW.amount_minor IS DISTINCT FROM OLD.amount_minor OR NEW.financial_snapshot IS DISTINCT FROM OLD.financial_snapshot) THEN
    RAISE EXCEPTION 'brand-order financial snapshot is immutable';
  ELSIF TG_TABLE_NAME = 'order_lines' AND (
    NEW.brand_order_id IS DISTINCT FROM OLD.brand_order_id OR NEW.brand_id IS DISTINCT FROM OLD.brand_id OR
    NEW.variant_id IS DISTINCT FROM OLD.variant_id OR NEW.location_id IS DISTINCT FROM OLD.location_id OR
    NEW.allocation_id IS DISTINCT FROM OLD.allocation_id OR NEW.quantity IS DISTINCT FROM OLD.quantity OR
    NEW.unit_minor IS DISTINCT FROM OLD.unit_minor OR NEW.tax_minor IS DISTINCT FROM OLD.tax_minor OR
    NEW.shipping_minor IS DISTINCT FROM OLD.shipping_minor OR NEW.discount_minor IS DISTINCT FROM OLD.discount_minor OR
    NEW.total_minor IS DISTINCT FROM OLD.total_minor OR NEW.currency IS DISTINCT FROM OLD.currency OR
    NEW.line_snapshot IS DISTINCT FROM OLD.line_snapshot) THEN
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

CREATE OR REPLACE FUNCTION commerce.validate_parent_order_totals() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_parent_id uuid; expected bigint; brand_total bigint; line_total bigint;
BEGIN
  IF TG_TABLE_NAME = 'parent_orders' THEN
    v_parent_id := COALESCE(NEW.id, OLD.id);
  ELSIF TG_TABLE_NAME = 'brand_orders' THEN
    v_parent_id := COALESCE(NEW.parent_id, OLD.parent_id);
  ELSE
    v_parent_id := (SELECT bo.parent_id FROM commerce.brand_orders bo WHERE bo.id = COALESCE(NEW.brand_order_id, OLD.brand_order_id));
  END IF;
  SELECT po.amount_minor INTO expected FROM commerce.parent_orders po WHERE po.id=v_parent_id;
  IF expected IS NULL THEN RETURN COALESCE(NEW, OLD); END IF;
  SELECT COALESCE(sum(bo.amount_minor),0) INTO brand_total FROM commerce.brand_orders bo WHERE bo.parent_id=v_parent_id;
  SELECT COALESCE(sum(ol.total_minor),0) INTO line_total
    FROM commerce.order_lines ol JOIN commerce.brand_orders bo ON bo.id=ol.brand_order_id WHERE bo.parent_id=v_parent_id;
  IF expected <> brand_total OR brand_total <> line_total THEN
    RAISE EXCEPTION 'ORDER_TOTALS_INCONSISTENT';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
DROP TRIGGER IF EXISTS parent_orders_totals_deferred ON commerce.parent_orders;
DROP TRIGGER IF EXISTS brand_orders_totals_deferred ON commerce.brand_orders;
DROP TRIGGER IF EXISTS order_lines_totals_deferred ON commerce.order_lines;
CREATE CONSTRAINT TRIGGER parent_orders_totals_deferred AFTER INSERT OR UPDATE ON commerce.parent_orders DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce.validate_parent_order_totals();
CREATE CONSTRAINT TRIGGER brand_orders_totals_deferred AFTER INSERT OR UPDATE ON commerce.brand_orders DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce.validate_parent_order_totals();
CREATE CONSTRAINT TRIGGER order_lines_totals_deferred AFTER INSERT OR UPDATE ON commerce.order_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION commerce.validate_parent_order_totals();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION commerce.create_parent_order_v1(
  p_admission_id uuid,
  p_idempotency_key text,
  p_request_hash char(64),
  p_lines jsonb
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  admission_row commerce.admission_requests%ROWTYPE;
  quote_row commerce.quotes%ROWTYPE;
  order_id uuid;
  event_id uuid;
  input_count integer;
  quote_count integer;
  quote_total bigint;
  normalized_lines jsonb;
  response jsonb;
BEGIN
  IF p_idempotency_key IS NULL OR p_idempotency_key !~ '^[A-Za-z0-9._:-]{1,128}$' OR p_request_hash IS NULL OR p_request_hash !~ '^[0-9a-f]{64}$' OR p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines)=0 THEN
    RAISE EXCEPTION 'ORDER_INPUT_INVALID';
  END IF;
  SELECT * INTO admission_row FROM commerce.admission_requests WHERE id=p_admission_id FOR UPDATE;
  IF NOT FOUND OR admission_row.state <> 'COMMITTED' THEN RAISE EXCEPTION 'ADMISSION_NOT_COMMITTED'; END IF;
  SELECT * INTO quote_row FROM commerce.quotes WHERE id=admission_row.quote_id FOR SHARE;
  IF NOT FOUND OR quote_row.expires_at <= quote_row.created_at THEN RAISE EXCEPTION 'ORDER_QUOTE_INVALID'; END IF;
  SELECT jsonb_agg(jsonb_build_object(
    'checkout_line_id', COALESCE(item->>'checkoutLineId', item->>'checkout_line_id')::uuid,
    'allocation_id', COALESCE(item->>'allocationId', item->>'allocation_id')::uuid,
    'brand_id', COALESCE(item->>'brandId', item->>'brand_id')::uuid,
    'variant_id', COALESCE(item->>'variantId', item->>'variant_id')::uuid,
    'location_id', COALESCE(item->>'locationId', item->>'location_id')::uuid,
    'quantity', COALESCE(item->>'quantity', '0')::bigint
  )) INTO normalized_lines FROM jsonb_array_elements(p_lines) AS items(item);

  SELECT count(*)::integer INTO input_count FROM jsonb_to_recordset(normalized_lines) AS x(checkout_line_id uuid, allocation_id uuid, brand_id uuid, variant_id uuid, location_id uuid, quantity bigint);
  SELECT count(*)::integer, COALESCE(sum(total_minor),0) INTO quote_count, quote_total FROM commerce.quote_lines WHERE quote_id=quote_row.id;
  IF input_count <> quote_count OR quote_total <> quote_row.amount_minor THEN RAISE EXCEPTION 'ORDER_LINES_INCOMPLETE'; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_to_recordset(normalized_lines) AS x(checkout_line_id uuid, allocation_id uuid, brand_id uuid, variant_id uuid, location_id uuid, quantity bigint) GROUP BY checkout_line_id HAVING count(*) <> 1) THEN RAISE EXCEPTION 'ORDER_LINE_DUPLICATE'; END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_to_recordset(normalized_lines) AS x(checkout_line_id uuid, allocation_id uuid, brand_id uuid, variant_id uuid, location_id uuid, quantity bigint)
    LEFT JOIN commerce.quote_lines ql ON ql.id=x.checkout_line_id AND ql.quote_id=quote_row.id AND ql.brand_id=x.brand_id AND ql.variant_id=x.variant_id AND ql.location_id=x.location_id AND ql.quantity=x.quantity
    LEFT JOIN inventory.stock_allocations sa ON sa.id=x.allocation_id AND sa.brand_id=x.brand_id AND sa.variant_id=x.variant_id AND sa.location_id=x.location_id AND sa.checkout_line_id=x.checkout_line_id AND sa.quantity>=x.quantity AND sa.allocation_state IN ('ALLOCATED','PARTIALLY_SHIPPED','DISPATCHED')
    WHERE ql.id IS NULL OR sa.id IS NULL
  ) THEN RAISE EXCEPTION 'FOREIGN_ORDER_LINE_OR_ALLOCATION'; END IF;

  SELECT id INTO order_id FROM commerce.parent_orders WHERE admission_id=p_admission_id FOR UPDATE;
  IF order_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM commerce.parent_orders po WHERE po.id=order_id AND po.idempotency_key=p_idempotency_key AND po.request_hash=p_request_hash) THEN RAISE EXCEPTION 'IDEMPOTENCY_PAYLOAD_CONFLICT'; END IF;
  ELSE
    order_id := gen_random_uuid();
    INSERT INTO commerce.parent_orders(id,customer_id,admission_id,amount_minor,currency,method,idempotency_key,request_hash,address_snapshot,rule_snapshot,carrier_snapshot,policy_snapshot)
      VALUES(order_id,quote_row.customer_id,admission_row.id,quote_row.amount_minor,quote_row.currency,quote_row.method,p_idempotency_key,p_request_hash,quote_row.address_snapshot,quote_row.rule_snapshot,quote_row.carrier_snapshot,jsonb_build_object('admissionSequence',admission_row.acceptance_sequence));
    INSERT INTO commerce.brand_orders(parent_id,brand_id,amount_minor,financial_snapshot)
      SELECT order_id, ql.brand_id, sum(ql.total_minor), jsonb_build_object('currency',quote_row.currency,'ruleSnapshot',quote_row.rule_snapshot)
      FROM jsonb_to_recordset(normalized_lines) AS x(checkout_line_id uuid, allocation_id uuid, brand_id uuid, variant_id uuid, location_id uuid, quantity bigint)
      JOIN commerce.quote_lines ql ON ql.id=x.checkout_line_id AND ql.quote_id=quote_row.id GROUP BY ql.brand_id;
    INSERT INTO commerce.order_lines(brand_order_id,brand_id,variant_id,location_id,allocation_id,quantity,unit_minor,tax_minor,shipping_minor,discount_minor,total_minor,currency,line_snapshot)
      SELECT bo.id, ql.brand_id, ql.variant_id, ql.location_id, x.allocation_id, ql.quantity, ql.unit_minor, ql.tax_minor, ql.shipping_minor, ql.discount_minor, ql.total_minor, quote_row.currency,
             ql.snapshot || jsonb_build_object('checkoutLineId',ql.id,'allocationId',x.allocation_id,'addressSnapshot',quote_row.address_snapshot)
      FROM jsonb_to_recordset(normalized_lines) AS x(checkout_line_id uuid, allocation_id uuid, brand_id uuid, variant_id uuid, location_id uuid, quantity bigint)
      JOIN commerce.quote_lines ql ON ql.id=x.checkout_line_id AND ql.quote_id=quote_row.id
          JOIN commerce.brand_orders bo ON bo.parent_id=order_id AND bo.brand_id=ql.brand_id;
    INSERT INTO platform.outbox_events(aggregate_type,aggregate_id,event_type,event_version,event_payload,event_key)
      VALUES('checkout.order',order_id,'order.confirmed',1,jsonb_build_object('parentOrderId',order_id,'admissionId',p_admission_id,'acceptedSequence',admission_row.acceptance_sequence),format('order-confirmed:%s',order_id))
      ON CONFLICT (aggregate_type,aggregate_id,event_key) DO NOTHING RETURNING id INTO event_id;
  END IF;
  SELECT jsonb_build_object('orderId',order_id,'admissionId',p_admission_id,'state','CONFIRMED','eventId',event_id) INTO response;
  RETURN response;
END $$;
