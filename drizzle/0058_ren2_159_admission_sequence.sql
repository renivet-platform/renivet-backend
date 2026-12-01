-- REN2-159: isolated W3 admission sequencing foundation.
-- This migration is non-provider and non-financial: it records eligibility
-- inputs and ordering only. Allocation, capture, refund and serviceability
-- remain owned by their downstream tasks.
CREATE TABLE IF NOT EXISTS commerce.admission_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_id uuid NOT NULL REFERENCES commerce.quotes(id),
  method text NOT NULL CHECK (method IN ('PREPAID','COD')),
  capture_id uuid NULL REFERENCES commerce.captures(id),
  cod_request_key text NULL,
  acceptance_sequence bigint NOT NULL UNIQUE CHECK (acceptance_sequence > 0),
  command_hash char(64) NOT NULL CHECK (command_hash ~ '^[0-9a-f]{64}$'),
  canonical_lines jsonb NOT NULL CHECK (jsonb_typeof(canonical_lines) = 'array' AND jsonb_array_length(canonical_lines) > 0),
  pool_keys text[] NOT NULL CHECK (cardinality(pool_keys) > 0),
  state text NOT NULL DEFAULT 'ACCEPTED' CHECK (state IN ('ACCEPTED','ALLOCATING','COMMITTED','REJECTED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((method='PREPAID' AND capture_id IS NOT NULL AND cod_request_key IS NULL) OR
         (method='COD' AND capture_id IS NULL AND cod_request_key IS NOT NULL)),
  UNIQUE (quote_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS admission_requests_cod_key_uq ON commerce.admission_requests(cod_request_key) WHERE cod_request_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS commerce.admission_pool_memberships (
  admission_id uuid NOT NULL REFERENCES commerce.admission_requests(id) ON DELETE CASCADE,
  pool_key text NOT NULL CHECK (pool_key ~ '^pool:[A-Za-z0-9._:-]{1,200}$'),
  PRIMARY KEY (admission_id, pool_key)
);
CREATE INDEX IF NOT EXISTS admission_pool_fifo_idx ON commerce.admission_pool_memberships(pool_key, admission_id);

CREATE OR REPLACE FUNCTION commerce.reject_admission_identity_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR NEW.quote_id IS DISTINCT FROM OLD.quote_id OR NEW.method IS DISTINCT FROM OLD.method OR
     NEW.capture_id IS DISTINCT FROM OLD.capture_id OR NEW.cod_request_key IS DISTINCT FROM OLD.cod_request_key OR
     NEW.acceptance_sequence IS DISTINCT FROM OLD.acceptance_sequence OR NEW.command_hash IS DISTINCT FROM OLD.command_hash OR
     NEW.canonical_lines IS DISTINCT FROM OLD.canonical_lines OR NEW.pool_keys IS DISTINCT FROM OLD.pool_keys THEN
    RAISE EXCEPTION 'admission canonical identity is immutable';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS admission_requests_identity_immutable ON commerce.admission_requests;
CREATE TRIGGER admission_requests_identity_immutable BEFORE UPDATE OR DELETE ON commerce.admission_requests
FOR EACH ROW EXECUTE FUNCTION commerce.reject_admission_identity_mutation();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION commerce.admit_checkout_v2(
  p_quote_id uuid,
  p_method text,
  p_capture_id uuid,
  p_cod_request_key text,
  p_canonical_lines jsonb,
  p_command_hash char(64),
  p_pool_keys text[]
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  quote_row commerce.quotes%ROWTYPE;
  prior commerce.admission_requests%ROWTYPE;
  counter_row commerce.admission_counter%ROWTYPE;
  admission_id uuid;
  accepted_sequence bigint;
  line jsonb;
  key_count integer;
BEGIN
  IF p_method NOT IN ('PREPAID','COD') OR p_canonical_lines IS NULL OR jsonb_typeof(p_canonical_lines) <> 'array' OR
     jsonb_array_length(p_canonical_lines) = 0 OR p_command_hash IS NULL OR p_command_hash !~ '^[0-9a-f]{64}$' OR
     p_pool_keys IS NULL OR cardinality(p_pool_keys) = 0 THEN
    RAISE EXCEPTION 'ELIGIBILITY_NOT_VERIFIED';
  END IF;
  SELECT * INTO quote_row FROM commerce.quotes WHERE id=p_quote_id FOR SHARE;
  IF NOT FOUND OR quote_row.expires_at <= now() OR quote_row.method <> p_method THEN RAISE EXCEPTION 'QUOTE_NOT_ELIGIBLE'; END IF;
  IF p_method='PREPAID' THEN
    IF p_capture_id IS NULL OR EXISTS (SELECT 1 FROM commerce.captures c JOIN commerce.payment_attempts pa ON pa.id=c.payment_attempt_id
      WHERE c.id=p_capture_id AND pa.quote_id=p_quote_id AND pa.state='VERIFIED_CAPTURED') IS NOT TRUE THEN
      RAISE EXCEPTION 'ELIGIBILITY_NOT_VERIFIED';
    END IF;
  ELSIF p_cod_request_key IS NULL OR p_cod_request_key !~ '^cod:[A-Za-z0-9._:-]{1,200}$' THEN
    RAISE EXCEPTION 'ELIGIBILITY_NOT_VERIFIED';
  END IF;
  SELECT count(*)::integer, count(DISTINCT value)::integer INTO key_count, accepted_sequence
    FROM jsonb_array_elements_text(to_jsonb(p_pool_keys)) AS keys(value);
  IF key_count <> accepted_sequence THEN RAISE EXCEPTION 'ELIGIBILITY_NOT_VERIFIED'; END IF;
  FOREACH line IN ARRAY (SELECT array_agg(value) FROM jsonb_array_elements(p_canonical_lines)) LOOP
    IF jsonb_typeof(line) <> 'object' OR NOT (line ? 'checkoutLineId') OR NOT (line ? 'brandId') OR NOT (line ? 'variantId') OR
       NOT (line ? 'locationId') OR NOT (line ? 'quantity') OR NOT (line ? 'poolKey') OR
       (line->>'quantity') !~ '^[1-9][0-9]*$' OR (line->>'poolKey') !~ '^pool:[A-Za-z0-9._:-]{1,200}$' THEN
      RAISE EXCEPTION 'ELIGIBILITY_NOT_VERIFIED';
    END IF;
  END LOOP;
  SELECT * INTO prior FROM commerce.admission_requests WHERE quote_id=p_quote_id FOR UPDATE;
  IF FOUND THEN
    IF prior.command_hash <> p_command_hash OR prior.method <> p_method OR prior.canonical_lines <> p_canonical_lines OR prior.pool_keys <> p_pool_keys THEN
      RAISE EXCEPTION 'IDEMPOTENCY_PAYLOAD_CONFLICT';
    END IF;
    RETURN jsonb_build_object('eventType','checkout.accepted','eventVersion',2,'admissionId',prior.id,'quoteId',prior.quote_id,
      'method',prior.method,'acceptedSequence',prior.acceptance_sequence,'commandHash',prior.command_hash,'canonicalLines',prior.canonical_lines,
      'poolKeys',prior.pool_keys,'state',prior.state,'codRequestKey',prior.cod_request_key);
  END IF;
  INSERT INTO commerce.admission_counter(singleton,last_sequence) VALUES (true,0) ON CONFLICT (singleton) DO NOTHING;
  SELECT * INTO counter_row FROM commerce.admission_counter WHERE singleton=true FOR UPDATE;
  accepted_sequence := counter_row.last_sequence + 1;
  admission_id := gen_random_uuid();
  INSERT INTO commerce.admission_requests(id,quote_id,method,capture_id,cod_request_key,acceptance_sequence,command_hash,canonical_lines,pool_keys)
    VALUES (admission_id,p_quote_id,p_method,p_capture_id,p_cod_request_key,accepted_sequence,p_command_hash,p_canonical_lines,p_pool_keys);
  INSERT INTO commerce.admission_pool_memberships(admission_id,pool_key) SELECT admission_id, value FROM unnest(p_pool_keys) AS keys(value);
  UPDATE commerce.admission_counter SET last_sequence=accepted_sequence WHERE singleton=true;
  RETURN jsonb_build_object('eventType','checkout.accepted','eventVersion',2,'admissionId',admission_id,'quoteId',p_quote_id,
    'method',p_method,'acceptedSequence',accepted_sequence,'commandHash',p_command_hash,'canonicalLines',p_canonical_lines,
    'poolKeys',p_pool_keys,'state','ACCEPTED','codRequestKey',p_cod_request_key);
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION commerce.admission_is_eligible_v2(p_admission_id uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM commerce.admission_requests current WHERE current.id=$1 AND current.state IN ('ACCEPTED','ALLOCATING'))
    AND NOT EXISTS (
      SELECT 1 FROM commerce.admission_requests prior
      JOIN commerce.admission_pool_memberships prior_pool ON prior_pool.admission_id=prior.id
      JOIN commerce.admission_pool_memberships current_pool ON current_pool.pool_key=prior_pool.pool_key AND current_pool.admission_id=$1
      WHERE prior.acceptance_sequence < (SELECT acceptance_sequence FROM commerce.admission_requests WHERE id=$1)
        AND prior.state IN ('ACCEPTED','ALLOCATING')
    );
$$;

CREATE OR REPLACE FUNCTION commerce.complete_admission_v2(p_admission_id uuid, p_state text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_state NOT IN ('ALLOCATING','COMMITTED','REJECTED') THEN RAISE EXCEPTION 'INVALID_ADMISSION_STATE'; END IF;
  UPDATE commerce.admission_requests SET state=p_state WHERE id=p_admission_id AND state IN ('ACCEPTED','ALLOCATING');
  IF NOT FOUND THEN RAISE EXCEPTION 'ADMISSION_STATE_CONFLICT'; END IF;
END $$;
