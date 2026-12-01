'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { Pool } = require('pg');

function disposableUrl() {
  const value = process.env.RENIVET_TEST_DATABASE_URL;
  assert.ok(value, 'RENIVET_TEST_DATABASE_URL is required');
  const url = new URL(value);
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/renivet_ci');
  assert.equal(url.username, 'renivet_ci');
  assert.ok(url.port, 'explicit disposable port required');
  return value;
}

test('REN2-155/156/157/158 payment schema is additive, immutable and bounded', {
  timeout: 20_000,
  skip: !process.env.RENIVET_TEST_DATABASE_URL,
}, async () => {
  const pool = new Pool({ connectionString: disposableUrl(), max: 2 });
  try {
    const columns = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema='commerce' AND table_name='payment_attempts' AND column_name IN ('request_hash','provider_order_ref','updated_at')`);
    assert.deepEqual(columns.rows.map(r => r.column_name).sort(), ['provider_order_ref', 'request_hash', 'updated_at']);
    const triggers = await pool.query(`SELECT trigger_name FROM information_schema.triggers WHERE event_object_schema='commerce' AND event_object_table='payment_attempts'`);
    assert.ok(triggers.rows.some(r => r.trigger_name === 'payment_attempt_snapshot_immutable'));
    const refundTrigger = await pool.query(`SELECT trigger_name FROM information_schema.triggers WHERE event_object_schema='commerce' AND event_object_table='refund_intents'`);
    assert.ok(refundTrigger.rows.some(r => r.trigger_name === 'refund_limit_enforced'));
    const indexes = await pool.query(`SELECT indexname FROM pg_indexes WHERE schemaname='commerce' AND tablename='payment_attempts'`);
    assert.ok(indexes.rows.some(r => r.indexname === 'commerce_payment_attempt_provider_order_uq'));
  } finally { await pool.end(); }
});
