'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const { DurableWorker } = require('../../dist/workers/durable-worker.js');
const { createCommerceWorkerHandlers } = require('../../dist/workers/commerce-worker-registry.js');

function dbUrl() {
  const raw = process.env.RENIVET_TEST_DATABASE_URL;
  assert.ok(raw, 'RENIVET_TEST_DATABASE_URL is required');
  const url = new URL(raw);
  assert.equal(url.protocol, 'postgresql:');
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(url.hostname));
  assert.equal(url.pathname, '/renivet_ci');
  return raw;
}

test('REN2-182 registered delivery worker processes a durable intent exactly once', { timeout: 30_000, skip: !process.env.RENIVET_TEST_DATABASE_URL }, async () => {
  const pool = new Pool({ connectionString: dbUrl(), max: 4 });
  const eventKey = `worker-test:${randomUUID()}`;
  const recipient = randomUUID();
  let sends = 0;
  const paymentProvider = {
    async createPaymentOrder() { throw new Error('not used'); }, async getPayment() { throw new Error('not used'); },
    async submitRefund() { throw new Error('not used'); }, async getRefund() { throw new Error('not used'); },
  };
  const delivery = { async send() { sends += 1; return { providerRef: `synthetic:${eventKey}` }; } };
  try {
    const source = (await pool.query(`INSERT INTO platform.outbox_events(aggregate_type,aggregate_id,event_type,event_version,event_payload,event_key)
      VALUES('notification.test',$1,'notification.delivery.requested',1,$2::jsonb,$3) RETURNING id`, [randomUUID(), '{}', eventKey])).rows[0].id;
    const intent = (await pool.query(`INSERT INTO commerce.notification_intents(event_id,recipient_id,channel,template_key,payload)
      VALUES($1,$2,'EMAIL','order.confirmed','{"orderId":"synthetic"}') RETURNING id`, [source, recipient])).rows[0].id;
    await pool.query(`UPDATE platform.outbox_events SET event_payload=$2::jsonb WHERE id=$1`, [source, JSON.stringify({ intentId: intent })]);
    const handlers = createCommerceWorkerHandlers(paymentProvider, delivery);
    assert.deepEqual(handlers.map((handler) => handler.consumerId), ['payments.reconcile', 'payments.refunds', 'notifications.intents', 'notifications.delivery']);
    const worker = new DurableWorker(pool, handlers, { maxAttempts: 2, baseRetryDelayMs: 1, maxRetryDelayMs: 2, jitterMs: 0, random: () => 0 });
    assert.equal(await worker.enqueueOutboxBatch(), 1);
    const result = await worker.runOnce('notifications.delivery', `synthetic:${eventKey}`, 1);
    assert.equal(result.processed, 1);
    assert.equal((await pool.query(`SELECT state,provider_ref,attempt_count FROM commerce.notification_intents WHERE id=$1`, [intent])).rows[0].state, 'SENT');
    assert.equal(sends, 1);
    const replay = await worker.runOnce('notifications.delivery', `synthetic:${eventKey}:replay`, 1);
    assert.equal(replay.processed, 0);
    assert.equal(sends, 1);
  } finally { await pool.end(); }
});

