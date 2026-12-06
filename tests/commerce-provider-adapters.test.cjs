const test = require('node:test');
const assert = require('node:assert/strict');
const { RazorpayProviderAdapter, DelhiveryProviderAdapter, createRazorpayProviderFromEnvironment, createDelhiveryProviderFromEnvironment } = require('../dist/modules/commerce/provider-adapters');

test('mock Razorpay exercises the same payment and refund contract deterministically', async () => {
  const adapter = new RazorpayProviderAdapter({ mode: 'mock' });
  const order = await adapter.createPaymentOrder({ providerOrderRef: 'order-1', amountMinor: '1250', currency: 'INR' });
  assert.equal(order.state, 'PENDING');
  assert.equal(order.amountMinor, '1250');
  const refund = await adapter.submitRefund({ providerCaptureRef: 'capture-1', amountMinor: '1250', idempotencyKey: 'refund-1' });
  assert.equal(refund.state, 'PENDING');
  assert.equal((await adapter.getRefund(refund.providerRefundRef)).amountMinor, '1250');
  adapter.markMockRefundConfirmed(refund.providerRefundRef);
  assert.equal((await adapter.getRefund(refund.providerRefundRef)).state, 'CONFIRMED');
  assert.equal(refund.providerRefundRef, 'mock_refund_refund-1');
});

test('Razorpay webhook verification is constant-time and rejects altered payloads', () => {
  const adapter = new RazorpayProviderAdapter({ mode: 'mock', webhookSecret: 'webhook-secret' });
  const crypto = require('node:crypto');
  const body = JSON.stringify({ id: 'evt_1' });
  const signature = crypto.createHmac('sha256', 'webhook-secret').update(body).digest('hex');
  assert.equal(adapter.verifyWebhook(body, signature), true);
  assert.equal(adapter.verifyWebhook(`${body} `, signature), false);
  assert.equal(adapter.verifyWebhook(body, ''), false);
});

test('mock Delhivery returns deterministic serviceability and COD eligibility', async () => {
  const adapter = new DelhiveryProviderAdapter({ mode: 'mock' });
  assert.deepEqual(await adapter.checkServiceability('560001'), { serviceable: true, codEligible: true, carrier: 'synthetic-delhivery' });
  assert.deepEqual(await adapter.checkServiceability('110001'), { serviceable: true, codEligible: false, carrier: 'synthetic-delhivery' });
  assert.equal((await adapter.checkServiceability('400001')).serviceable, false);
  await assert.rejects(() => adapter.checkServiceability('000000'), /Invalid PIN/);
});

test('non-mock adapters fail closed without credentials', () => {
  assert.throws(() => new RazorpayProviderAdapter({ mode: 'sandbox' }), /credentials/);
  assert.throws(() => new DelhiveryProviderAdapter({ mode: 'production' }), /credentials/);
  assert.throws(() => createRazorpayProviderFromEnvironment({ NODE_ENV: 'production' }), /credentials/);
  assert.throws(() => createDelhiveryProviderFromEnvironment({ NODE_ENV: 'staging' }), /credentials/);
});


