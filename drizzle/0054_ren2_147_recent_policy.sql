-- REN2-147: privacy-scoped recent items and immutable public policy versions.
CREATE TABLE IF NOT EXISTS commerce.customer_privacy_consents (
  user_id uuid PRIMARY KEY REFERENCES identity.users(id),
  personalization_state text NOT NULL CHECK (personalization_state IN ('GRANTED','WITHDRAWN')),
  consent_version text NOT NULL,
  granted_at timestamptz NULL,
  withdrawn_at timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((personalization_state='GRANTED' AND granted_at IS NOT NULL AND withdrawn_at IS NULL)
      OR (personalization_state='WITHDRAWN' AND withdrawn_at IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS commerce.customer_recent_product_views (
  user_id uuid NOT NULL REFERENCES identity.users(id),
  product_id uuid NOT NULL REFERENCES catalogue.products(id),
  last_viewed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, product_id)
);
CREATE INDEX IF NOT EXISTS customer_recent_product_views_user_time_idx
  ON commerce.customer_recent_product_views(user_id, last_viewed_at DESC);

CREATE TABLE IF NOT EXISTS commerce.customer_recent_searches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES identity.users(id),
  query text NOT NULL CHECK (length(query) BETWEEN 1 AND 200),
  searched_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS customer_recent_searches_user_time_idx
  ON commerce.customer_recent_searches(user_id, searched_at DESC);

CREATE TABLE IF NOT EXISTS commerce.policy_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_key text NOT NULL CHECK (policy_key ~ '^[a-z][a-z0-9_-]{1,63}$'),
  version integer NOT NULL CHECK (version > 0),
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  body text NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 200000),
  state text NOT NULL DEFAULT 'DRAFT' CHECK (state IN ('DRAFT','APPROVED','PUBLISHED','ARCHIVED')),
  valid_from timestamptz NULL,
  valid_to timestamptz NULL,
  created_by uuid NOT NULL REFERENCES identity.users(id),
  approved_by uuid NULL REFERENCES identity.users(id),
  approved_at timestamptz NULL,
  row_version bigint NOT NULL DEFAULT 1 CHECK (row_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(policy_key, version),
  CHECK (valid_to IS NULL OR valid_from IS NULL OR valid_to > valid_from),
  CHECK (state NOT IN ('APPROVED','PUBLISHED') OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)),
  CHECK (state <> 'PUBLISHED' OR valid_from IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS policy_versions_public_idx
  ON commerce.policy_versions(policy_key, state, valid_from, valid_to);

CREATE OR REPLACE FUNCTION commerce.reject_policy_version_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'commerce.policy_versions is immutable' USING ERRCODE='55000';
  END IF;
  IF OLD.state <> 'DRAFT' AND (NEW.policy_key,NEW.version,NEW.title,NEW.body,NEW.valid_from,NEW.valid_to)
      IS DISTINCT FROM (OLD.policy_key,OLD.version,OLD.title,OLD.body,OLD.valid_from,OLD.valid_to) THEN
    RAISE EXCEPTION 'approved policy content is immutable' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS policy_versions_immutable ON commerce.policy_versions;
CREATE TRIGGER policy_versions_immutable
BEFORE UPDATE OR DELETE ON commerce.policy_versions
FOR EACH ROW EXECUTE FUNCTION commerce.reject_policy_version_mutation();

INSERT INTO access.permissions(permission_code,resource,action,description) VALUES
 ('policy.view','policy','view','View policy drafts and published versions.'),
 ('policy.create','policy','create','Create policy drafts.'),
 ('policy.update','policy','update','Edit policy drafts.'),
 ('policy.preview','policy','preview','Preview policy drafts.'),
 ('policy.approve','policy','approve','Approve policy versions for publication.'),
 ('policy.publish','policy','publish','Publish an approved policy version.'),
 ('policy.archive','policy','archive','Archive a policy version.')
ON CONFLICT(permission_code) DO NOTHING;
WITH grants(role_code,permission_code) AS (VALUES
 ('renivet_admin','policy.view'),('renivet_admin','policy.create'),('renivet_admin','policy.update'),('renivet_admin','policy.preview'),('renivet_admin','policy.approve'),('renivet_admin','policy.publish'),('renivet_admin','policy.archive'),
 ('content_manager','policy.view'),('content_manager','policy.create'),('content_manager','policy.update'),('content_manager','policy.preview'))
INSERT INTO access.role_permissions(role_id,permission_id)
SELECT r.id,p.id FROM grants g JOIN access.roles r ON r.role_code=g.role_code AND r.scope_kind='global' JOIN access.permissions p ON p.permission_code=g.permission_code
ON CONFLICT(role_id,permission_id) DO NOTHING;
