-- REN2-161/162 corrective invariants: one terminal-skip proof per affected pool.
ALTER TABLE commerce.refund_intents
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE inventory.checkout_admission_skips
  DROP CONSTRAINT IF EXISTS checkout_admission_skips_brand_id_accepted_sequence_key,
  DROP CONSTRAINT IF EXISTS checkout_admission_skips_accepted_event_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS checkout_admission_skips_pool_sequence_uq
  ON inventory.checkout_admission_skips(checkout_id, brand_id, variant_id, location_id, eligibility_sequence);
