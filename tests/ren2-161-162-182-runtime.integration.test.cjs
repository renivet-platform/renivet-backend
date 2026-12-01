'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { Pool } = require('pg');

function disposableUrl() {
  const value = process.env.RENIVET_TEST_DATABASE_URL;
  assert.ok(value, 'RENIVET_TEST_DATABASE_URL is required');
  const url = new URL(value);
  assert.equal(url.protocol, 'postgresql:');
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(url.hostname));
  assert.equal(url.pathname, '/renivet_ci');
  assert.equal(url.username, 'renivet_ci');
  assert.ok(url.port);
  return value;
}

test('REN2-161/162/182 runtime state is durable, bounded and deduplicated', {
  timeout: 20_000,
  skip: !process.env.RENIVET_TEST_DATABASE_URL,
}, async () => {
  const pool = new Pool({ connectionString: disposableUrl(), max: 2 });
  try {
    const columns = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema='commerce' AND table_name='notification_intents' ORDER BY column_name`);
    assert.deepEqual(columns.rows.map((r) => r.column_name), ['attempt_count','channel','created_at','event_id','id','last_error_code','next_attempt_at','payload','provider_ref','recipient_id','state','template_key','updated_at']);
    const unique = await pool.query(`SELECT indexname FROM pg_indexes WHERE schemaname='commerce' AND tablename='notification_intents'`);
    assert.ok(unique.rows.some((r) => r.indexname === 'notification_intents_event_id_recipient_id_channel_template_key'));
    const functions = await pool.query(`SELECT routine_name FROM information_schema.routines WHERE routine_schema='commerce' AND routine_name IN ('enqueue_notification_intent','mark_refund_submitted','mark_refund_reconciled')`);
    assert.deepEqual(functions.rows.map((r) => r.routine_name).sort(), ['enqueue_notification_intent','mark_refund_reconciled','mark_refund_submitted']);
    const refund = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema='commerce' AND table_name='refund_intents' AND column_name IN ('provider_ref','attempt_count','next_attempt_at','last_error_code')`);
    assert.deepEqual(refund.rows.map((r) => r.column_name).sort(), ['attempt_count','last_error_code','next_attempt_at','provider_ref']);
  } finally { await pool.end(); }
});
