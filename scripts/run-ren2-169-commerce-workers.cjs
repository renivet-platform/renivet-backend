/*
 * Disposable-development commerce worker runner.
 * This is intentionally opt-in and refuses every non-local/shared database.
 * It commits accepted W3 admissions through CheckoutOrchestrationService, then
 * drains the registered payment and notification consumers with synthetic
 * providers. Production applications must not enable this runner.
 */
const { Pool } = require('pg');
const { CheckoutOrchestrationService } = require('../dist/modules/commerce/checkout-orchestration.service.js');
const { DurableWorker } = require('../dist/workers/durable-worker.js');
const { createCommerceWorkerHandlers } = require('../dist/workers/commerce-worker-registry.js');
const { createRazorpayProviderFromEnvironment } = require('../dist/modules/commerce/provider-adapters.js');
const { DatabaseWorkerAuthorizationService } = require('../dist/workers/worker-authorization.js');

function assertDisposable(url) {
  if (process.env.NODE_ENV === 'production' || process.env.RENIVET_ALLOW_DISPOSABLE_WORKERS !== '1') throw new Error('Set RENIVET_ALLOW_DISPOSABLE_WORKERS=1 for disposable workers only.');
  if (process.env.COMMERCE_WORKER_ENABLED !== 'true') throw new Error('Set COMMERCE_WORKER_ENABLED=true for this explicit disposable worker process only.');
  const parsed = new URL(url);
  if (!['127.0.0.1', 'localhost'].includes(parsed.hostname) || parsed.pathname !== '/renivet_ren2_117_parity' || parsed.username !== 'renivet_ci') throw new Error('Refusing non-disposable database.');
}

async function main() {
  const url = process.env.REN2_169_DATABASE_URL;
  if (!url) throw new Error('REN2_169_DATABASE_URL is required.');
  assertDisposable(url);
  const pool = new Pool({ connectionString: url, max: 5 });
  const infrastructure = { pool };
  const provider = createRazorpayProviderFromEnvironment(process.env);
  const handlers = createCommerceWorkerHandlers(provider, { send: async ({ templateKey }) => ({ providerRef: `synthetic-notification:${templateKey}:${Date.now()}` }) }, infrastructure);
  const workerAuthorization = new DatabaseWorkerAuthorizationService(pool, {
    async authenticate() {
      return {
        id: 'renivet.disposable.w3.worker',
        active: true,
        permittedConsumers: ['payments.reconcile', 'payments.refunds', 'notifications.intents', 'notifications.delivery', 'order.cancellation'],
        provenance: 'internal.disposable.worker',
      };
    },
  });
  const worker = new DurableWorker(pool, handlers, { maxAttempts: 3, baseRetryDelayMs: 5, maxRetryDelayMs: 100, jitterMs: 0, random: () => 0, workerAuthorization });
  const orchestrator = new CheckoutOrchestrationService(infrastructure);
  const admissions = (await pool.query(`SELECT a.id,a.command_hash FROM commerce.admission_requests a WHERE a.state='ACCEPTED' ORDER BY a.acceptance_sequence FOR UPDATE`)).rows;
  const committed = [];
  for (const admission of admissions) committed.push(await orchestrator.commitAdmission(admission.id, `worker:${admission.id}`, admission.command_hash));
  await pool.query(`INSERT INTO platform.outbox_events(aggregate_type,aggregate_id,event_type,event_version,event_payload,event_key)
    SELECT 'commerce.notification',id,'notification.delivery.requested',1,jsonb_build_object('intentId',id),'notification-delivery:'||id
    FROM commerce.notification_intents WHERE state IN ('PENDING','RETRYABLE_FAILURE')
    ON CONFLICT (aggregate_type,aggregate_id,event_key) DO NOTHING`);
  const consumers = ['payments.reconcile', 'payments.refunds', 'notifications.intents', 'notifications.delivery'];
  const batches = [];
  for (let cycle = 0; cycle < 5; cycle += 1) {
    batches.push(await worker.enqueueOutboxBatch());
    for (const consumer of consumers) batches.push(await worker.runOnce(consumer, `disposable:${consumer}:${cycle}`, 50));
  }
  const orders = (await pool.query(`SELECT id,order_state AS "orderState" FROM commerce.parent_orders ORDER BY created_at DESC LIMIT 20`)).rows;
  console.log(JSON.stringify({ committed, orders, workerCycles: batches.length }));
  await pool.end();
}

main().catch(async (error) => { console.error(error.message); process.exitCode = 1; });

