'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { StorefrontService } = require('../../dist/modules/storefront/storefront.service');
const url = process.env.RENIVET_TEST_DATABASE_URL;
const enabled = Boolean(url && process.env.RENIVET_TEST_SERVICES_DISPOSABLE === '1');

test('REN2-147 migration preserves policy immutability, permissions and account-scoped consent history', { skip: enabled ? false : 'requires disposable PostgreSQL' }, async () => {
  const parsed = new URL(url);
  assert.equal(parsed.protocol, 'postgresql:');
  assert.equal(parsed.hostname, '127.0.0.1');
  assert.equal(parsed.pathname, '/renivet_ci');
  assert.equal(parsed.username, 'renivet_ci');
  const pool = new Pool({ connectionString: url });
  const client = await pool.connect();
  try {
    const version = Number((await client.query('SHOW server_version_num')).rows[0].server_version_num);
    assert.ok(version >= 160000 && version < 170000, 'REN2-147 requires disposable PostgreSQL 16');
    await client.query('BEGIN');
    const users = await client.query("INSERT INTO identity.users(email,state) VALUES ('ren2-147-a-' || gen_random_uuid()::text || '@example.invalid','active'),('ren2-147-b-' || gen_random_uuid()::text || '@example.invalid','active') RETURNING id");
    const [userA, userB] = users.rows.map((row) => row.id);
    await client.query("INSERT INTO commerce.customer_privacy_consents(user_id,personalization_state,consent_version,granted_at) VALUES($1,'GRANTED','REN2-147-v1',now()),($2,'GRANTED','REN2-147-v1',now())", [userA, userB]);
    await client.query("INSERT INTO commerce.customer_recent_searches(user_id,query) VALUES($1,'linen'),($2,'silk')", [userA, userB]);
    const policyKey = `privacy_${userB.replaceAll('-', '').slice(0, 12)}`;
    const policy = (await client.query("INSERT INTO commerce.policy_versions(policy_key,version,title,body,state,valid_from,created_by,approved_by,approved_at) VALUES($1,1,'Privacy','Approved body','PUBLISHED','2026-11-01T00:00:00Z',$2,$2,now()) RETURNING id", [policyKey, userB])).rows[0].id;
    await client.query('SAVEPOINT immutable_policy');
    await assert.rejects(client.query("UPDATE commerce.policy_versions SET body='tampered' WHERE id=$1", [policy]), error => error.code === '55000');
    await client.query('ROLLBACK TO SAVEPOINT immutable_policy');
    const permissions = await client.query("SELECT r.role_code,p.permission_code FROM access.roles r JOIN access.role_permissions rp ON rp.role_id=r.id JOIN access.permissions p ON p.id=rp.permission_id WHERE r.role_code IN ('renivet_admin','content_manager') AND p.permission_code LIKE 'policy.%' ORDER BY r.role_code,p.permission_code");
    assert.equal(permissions.rows.length, 11);
    await client.query('COMMIT');
    const service = new StorefrontService({ pool }, { home: async () => ({ campaigns: [] }) });
    assert.equal((await service.listPolicies(new Date('2026-11-30T00:00:00Z'))).policies.some((item) => item.policyKey === policyKey), true);
    assert.deepEqual((await service.personalization(userB)).searches.map((row) => row.query), ['silk']);
    assert.equal((await service.setConsent(userA, false, 'REN2-147-v1')).consent, 'WITHDRAWN');
    assert.equal((await client.query('SELECT count(*)::int AS count FROM commerce.customer_recent_searches WHERE user_id=$1', [userA])).rows[0].count, 0);
    // Hold an uncommitted withdrawal while collection starts on another connection.
    // The writer must recheck the locked consent row, not insert using a stale GRANTED snapshot.
    await service.setConsent(userA, true, 'REN2-147-v1');
    await client.query('BEGIN');
    await client.query("UPDATE commerce.customer_privacy_consents SET personalization_state='WITHDRAWN',withdrawn_at=now(),updated_at=now() WHERE user_id=$1", [userA]);
    const pending = service.recordSearch(userA, 'must not survive withdrawal');
    // Wait for the concurrent SELECT FOR UPDATE to be blocked; a non-locking reader
    // can finish early, which is the regression we want to detect.
    let blocked = false;
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        await client.query('SELECT pg_stat_clear_snapshot()');
        const locks = await client.query("SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE '%customer_privacy_consents%'");
        if (locks.rowCount > 0) { blocked = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    } finally {
      await client.query('COMMIT');
    }
    assert.deepEqual(await pending, { collected: false });
    assert.equal(blocked, true, 'Concurrent collection must wait for the consent change');
    assert.equal((await client.query('SELECT count(*)::int AS count FROM commerce.customer_recent_searches WHERE user_id=$1', [userA])).rows[0].count, 0);
    assert.deepEqual((await service.personalization(userB)).searches.map(row => row.query), ['silk']);
    await client.query('UPDATE commerce.policy_versions SET state=\'ARCHIVED\' WHERE id=$1', [policy]);
  } finally { try { await client.query('ROLLBACK'); } catch {} client.release(); await pool.end(); }
});
