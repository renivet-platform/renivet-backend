'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const url = process.env.RENIVET_TEST_DATABASE_URL;
const enabled = Boolean(url && process.env.RENIVET_TEST_SERVICES_DISPOSABLE === '1');

test('campaign persistence enforces ownership, version and schedule constraints', {skip: enabled ? false : 'requires disposable PostgreSQL'}, async () => {
  const parsed = new URL(url);
  assert.equal(parsed.hostname, '127.0.0.1');
  assert.equal(parsed.port, '25445');
  assert.equal(parsed.pathname, '/renivet_ci');
  assert.equal(parsed.username, 'renivet_ci');
  const pool = new Pool({connectionString:url});
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const actor = (await client.query("INSERT INTO identity.users(email,state) VALUES ('ren2-146-schema-' || gen_random_uuid()::text || '@example.invalid','active') RETURNING id")).rows[0].id;
    const asset = (await client.query("INSERT INTO commerce.campaign_media(storage_key,sha256,mime_type,width,height,scan_state,rights_state,uploaded_by) VALUES ('campaigns/test.webp',repeat('a',64),'image/webp',20,20,'CLEAN','ATTESTED',$1) RETURNING id", [actor])).rows[0].id;
    const campaign = await client.query("INSERT INTO commerce.campaigns(title,description,asset_id,state,priority,created_by,updated_by) VALUES ('Title','Description',$1,'DRAFT',1,$2,$2) RETURNING id,row_version", [asset,actor]);
    assert.equal(Number(campaign.rows[0].row_version), 1);
    await client.query('SAVEPOINT invalid_window');
    await assert.rejects(client.query("UPDATE commerce.campaigns SET valid_from='2026-12-01T00:00:00Z', valid_to='2026-11-01T00:00:00Z' WHERE id=$1", [campaign.rows[0].id]), error => error.code === '23514');
    await client.query('ROLLBACK TO SAVEPOINT invalid_window');
    await client.query('SAVEPOINT invalid_asset');
    await assert.rejects(client.query("INSERT INTO commerce.campaigns(title,description,asset_id,state,priority,created_by,updated_by) VALUES ('No asset','Description',gen_random_uuid(),'DRAFT',1,$1,$1)", [actor]), error => error.code === '23503');
    await client.query('ROLLBACK TO SAVEPOINT invalid_asset');
    const audit = await client.query("INSERT INTO commerce.campaign_audit_events(campaign_id,actor_id,action,row_version,request_id) VALUES ($1,$2,'CREATED',1,'synthetic-request') RETURNING id", [campaign.rows[0].id,actor]);
    for (const statement of ['UPDATE commerce.campaign_audit_events SET request_id=\'tampered\' WHERE id=$1', 'DELETE FROM commerce.campaign_audit_events WHERE id=$1']) {
      await client.query('SAVEPOINT audit_mutation');
      await assert.rejects(client.query(statement, [audit.rows[0].id]), error => error.code === '23514');
      await client.query('ROLLBACK TO SAVEPOINT audit_mutation');
    }
  } finally {
    await client.query('ROLLBACK'); client.release(); await pool.end();
  }
});

test('campaign permissions are explicit global grants for Super Admin and Content Manager', {skip: enabled ? false : 'requires disposable PostgreSQL'}, async () => {
  const pool = new Pool({connectionString:url});
  try {
    const result = await pool.query(`
      SELECT r.role_code, p.permission_code
      FROM access.roles r
      JOIN access.role_permissions rp ON rp.role_id=r.id
      JOIN access.permissions p ON p.id=rp.permission_id
      WHERE r.scope_kind='global' AND r.role_code IN ('renivet_admin','content_manager')
        AND p.permission_code LIKE 'campaign.%'
      ORDER BY r.role_code,p.permission_code`);
    assert.deepEqual(result.rows, [
      { role_code: 'content_manager', permission_code: 'campaign.archive' },
      { role_code: 'content_manager', permission_code: 'campaign.create' },
      { role_code: 'content_manager', permission_code: 'campaign.publish' },
      { role_code: 'content_manager', permission_code: 'campaign.unpublish' },
      { role_code: 'content_manager', permission_code: 'campaign.update' },
      { role_code: 'content_manager', permission_code: 'campaign.view' },
      { role_code: 'renivet_admin', permission_code: 'campaign.archive' },
      { role_code: 'renivet_admin', permission_code: 'campaign.create' },
      { role_code: 'renivet_admin', permission_code: 'campaign.publish' },
      { role_code: 'renivet_admin', permission_code: 'campaign.unpublish' },
      { role_code: 'renivet_admin', permission_code: 'campaign.update' },
      { role_code: 'renivet_admin', permission_code: 'campaign.view' },
    ]);
  } finally { await pool.end(); }
});
