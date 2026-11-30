-- REN2-146 candidate implementation: platform-owned campaign data. No role grants or routes.
CREATE SCHEMA IF NOT EXISTS commerce;
--> statement-breakpoint
INSERT INTO access.roles (role_code, scope_kind, description, is_system)
VALUES ('content_manager', 'global', 'Manage public editorial campaigns without staff-access administration.', true)
ON CONFLICT (role_code) DO NOTHING;
--> statement-breakpoint
INSERT INTO access.permissions (permission_code, resource, action, description)
VALUES
  ('campaign.view', 'campaign', 'view', 'View campaign drafts and previews.'),
  ('campaign.create', 'campaign', 'create', 'Create public editorial campaign drafts and upload campaign media.'),
  ('campaign.update', 'campaign', 'update', 'Edit campaign content, media and schedule.'),
  ('campaign.publish', 'campaign', 'publish', 'Publish a campaign to the public homepage.'),
  ('campaign.unpublish', 'campaign', 'unpublish', 'Remove a campaign from public publication.'),
  ('campaign.archive', 'campaign', 'archive', 'Archive a campaign and its public media reference.')
ON CONFLICT (permission_code) DO NOTHING;
--> statement-breakpoint
INSERT INTO access.role_permissions (role_id, permission_id)
SELECT roles.id, permissions.id
FROM access.roles AS roles
CROSS JOIN access.permissions AS permissions
WHERE roles.role_code IN ('renivet_admin', 'content_manager')
  AND roles.scope_kind='global'
  AND permissions.permission_code LIKE 'campaign.%'
ON CONFLICT (role_id, permission_id) DO NOTHING;
--> statement-breakpoint
CREATE TABLE commerce.campaign_media (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  storage_key text NOT NULL UNIQUE CHECK (storage_key ~ '^campaigns/[A-Za-z0-9_./-]+$' AND storage_key NOT LIKE '%..%'),
  sha256 char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  image_bytes bytea,
  mime_type text NOT NULL CHECK (mime_type = 'image/webp'),
  width integer NOT NULL CHECK (width BETWEEN 1 AND 1600),
  height integer NOT NULL CHECK (height BETWEEN 1 AND 1600),
  scan_state text NOT NULL CHECK (scan_state IN ('CLEAN','REJECTED','REVOKED')),
  rights_state text NOT NULL CHECK (rights_state IN ('ATTESTED','REVIEWED','REVOKED')),
  uploaded_by uuid NOT NULL REFERENCES identity.users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE commerce.campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  description text NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 4000),
  category_id uuid REFERENCES catalogue.categories(id),
  asset_id uuid NOT NULL REFERENCES commerce.campaign_media(id),
  state text NOT NULL DEFAULT 'DRAFT' CHECK (state IN ('DRAFT','PUBLISHED','UNPUBLISHED','ARCHIVED')),
  priority integer NOT NULL,
  valid_from timestamptz,
  valid_to timestamptz,
  row_version bigint NOT NULL DEFAULT 1 CHECK (row_version > 0),
  created_by uuid NOT NULL REFERENCES identity.users(id),
  updated_by uuid NOT NULL REFERENCES identity.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (valid_from IS NULL OR valid_to IS NULL OR valid_from < valid_to)
);
--> statement-breakpoint
CREATE INDEX campaigns_public_schedule_idx ON commerce.campaigns (state, priority, valid_from, valid_to);
--> statement-breakpoint
CREATE TABLE commerce.campaign_audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES commerce.campaigns(id),
  actor_id uuid NOT NULL REFERENCES identity.users(id),
  action text NOT NULL CHECK (action IN ('CREATED','UPDATED','PUBLISHED','UNPUBLISHED','ARCHIVED')),
  row_version bigint NOT NULL CHECK (row_version > 0),
  request_id text NOT NULL CHECK (length(btrim(request_id)) BETWEEN 1 AND 160),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, row_version)
);
--> statement-breakpoint
CREATE FUNCTION commerce.reject_campaign_audit_mutation() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,commerce AS $$
BEGIN
  RAISE EXCEPTION 'CAMPAIGN_AUDIT_IMMUTABLE' USING ERRCODE='23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER campaign_audit_immutable BEFORE UPDATE OR DELETE ON commerce.campaign_audit_events
FOR EACH ROW EXECUTE FUNCTION commerce.reject_campaign_audit_mutation();
