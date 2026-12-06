import { createHmac, timingSafeEqual } from 'node:crypto';
import Redis from 'ioredis';
import type { PaymentProviderAdapter, ProviderPayment, ProviderRefund } from './payment-provider.adapter';

export type ProviderRuntimeConfig = Readonly<{
  mode: 'mock' | 'sandbox' | 'production';
  keyId?: string;
  keySecret?: string;
  webhookSecret?: string;
  baseUrl?: string;
}>;

type MockStateStore = Pick<Redis, 'get' | 'set'>;

function jsonResponse(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object') throw new Error('Provider returned an invalid response');
  return value as Record<string, unknown>;
}

/** One adapter for mock, sandbox and production. Business code never branches on provider mode. */
export class RazorpayProviderAdapter implements PaymentProviderAdapter {
  private readonly mockPayments = new Map<string, ProviderPayment>();
  private readonly mockRefunds = new Map<string, ProviderRefund>();
  constructor(private readonly config: ProviderRuntimeConfig, private readonly request: typeof fetch = fetch, private readonly mockState?: MockStateStore) {
    if (config.mode !== 'mock' && (!config.keyId || !config.keySecret || !config.baseUrl)) {
      throw new Error('Razorpay credentials and base URL are required outside mock mode');
    }
  }

  private stateKey(kind: 'payment' | 'refund', ref: string) { return `renivet:disposable:razorpay:${kind}:${ref}`; }
  private async saveMock(kind: 'payment' | 'refund', ref: string, value: ProviderPayment | ProviderRefund) {
    if (this.mockState) await this.mockState.set(this.stateKey(kind, ref), JSON.stringify(value), 'EX', 86400);
  }
  private async loadMock<T extends ProviderPayment | ProviderRefund>(kind: 'payment' | 'refund', ref: string): Promise<T | undefined> {
    const value = this.mockState ? await this.mockState.get(this.stateKey(kind, ref)) : null;
    return value ? JSON.parse(value) as T : undefined;
  }

  private async http(path: string, init: RequestInit): Promise<Record<string, unknown>> {
    const response = await this.request(`${this.config.baseUrl}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(`${this.config.keyId}:${this.config.keySecret}`).toString('base64')}`, ...(init.headers ?? {}) },
    });
    const body = jsonResponse(await response.json().catch(() => ({})));
    if (!response.ok) throw new Error(`Razorpay request failed (${response.status})`);
    return body;
  }

  async createPaymentOrder(input: { providerOrderRef: string; amountMinor: string; currency: string }): Promise<ProviderPayment> {
    if (this.config.mode === 'mock') {
      const payment = { providerOrderRef: input.providerOrderRef, providerPaymentRef: `mock_payment_${input.providerOrderRef}`, state: 'PENDING' as const, amountMinor: input.amountMinor, currency: input.currency };
      this.mockPayments.set(payment.providerPaymentRef, payment);
      await this.saveMock('payment', payment.providerPaymentRef, payment);
      return payment;
    }
    const body = await this.http('/v1/orders', { method: 'POST', body: JSON.stringify({ amount: Number(input.amountMinor), currency: input.currency, receipt: input.providerOrderRef, notes: { renivetOrderRef: input.providerOrderRef } }) });
    return { providerOrderRef: String(body.id), providerPaymentRef: '', state: 'PENDING', amountMinor: String(body.amount), currency: String(body.currency) };
  }

  async getPayment(providerPaymentRef: string): Promise<ProviderPayment> {
    if (this.config.mode === 'mock') return this.mockPayments.get(providerPaymentRef) ?? await this.loadMock<ProviderPayment>('payment', providerPaymentRef) ?? { providerOrderRef: providerPaymentRef.replace(/^mock_payment_/, ''), providerPaymentRef, state: 'UNKNOWN', amountMinor: '', currency: '' };
    const body = await this.http(`/v1/payments/${encodeURIComponent(providerPaymentRef)}`, { method: 'GET' });
    const status = String(body.status ?? '');
    return { providerOrderRef: String(body.order_id ?? ''), providerPaymentRef, state: status === 'captured' ? 'CAPTURED' : status === 'failed' ? 'FAILED' : status === 'authorized' ? 'PENDING' : 'UNKNOWN', amountMinor: String(body.amount ?? ''), currency: String(body.currency ?? '') };
  }

  async submitRefund(input: { providerCaptureRef: string; amountMinor: string; idempotencyKey: string }): Promise<ProviderRefund> {
    if (this.config.mode === 'mock') {
      const refund = { providerRefundRef: `mock_refund_${input.idempotencyKey}`, state: 'PENDING' as const, amountMinor: input.amountMinor };
      this.mockRefunds.set(refund.providerRefundRef, refund);
      await this.saveMock('refund', refund.providerRefundRef, refund);
      return refund;
    }
    const body = await this.http(`/v1/payments/${encodeURIComponent(input.providerCaptureRef)}/refund`, { method: 'POST', headers: { 'x-razorpay-idempotency-key': input.idempotencyKey }, body: JSON.stringify({ amount: Number(input.amountMinor) }) });
    return { providerRefundRef: String(body.id), state: String(body.status) === 'processed' ? 'CONFIRMED' : String(body.status) === 'failed' ? 'FAILED' : 'PENDING', amountMinor: String(body.amount ?? input.amountMinor) };
  }

  async getRefund(providerRefundRef: string): Promise<ProviderRefund> {
    if (this.config.mode === 'mock') return this.mockRefunds.get(providerRefundRef) ?? await this.loadMock<ProviderRefund>('refund', providerRefundRef) ?? { providerRefundRef, state: 'UNKNOWN', amountMinor: '' };
    const body = await this.http(`/v1/refunds/${encodeURIComponent(providerRefundRef)}`, { method: 'GET' });
    const status = String(body.status ?? '');
    return { providerRefundRef, state: status === 'processed' ? 'CONFIRMED' : status === 'failed' ? 'FAILED' : status === 'pending' ? 'PENDING' : 'UNKNOWN', amountMinor: String(body.amount ?? '') };
  }

  async markMockPaymentCaptured(providerPaymentRef: string): Promise<ProviderPayment> {
    const current = this.mockPayments.get(providerPaymentRef) ?? await this.loadMock<ProviderPayment>('payment', providerPaymentRef);
    if (!current) throw new Error('Unknown mock payment');
    const updated = { ...current, state: 'CAPTURED' as const };
    this.mockPayments.set(providerPaymentRef, updated);
    await this.saveMock('payment', providerPaymentRef, updated);
    return updated;
  }

  async markMockRefundConfirmed(providerRefundRef: string): Promise<ProviderRefund> {
    const current = this.mockRefunds.get(providerRefundRef) ?? await this.loadMock<ProviderRefund>('refund', providerRefundRef);
    if (!current) throw new Error('Unknown mock refund');
    const updated = { ...current, state: 'CONFIRMED' as const };
    this.mockRefunds.set(providerRefundRef, updated);
    await this.saveMock('refund', providerRefundRef, updated);
    return updated;
  }

  verifyWebhook(rawBody: string, signature: string): boolean {
    if (!this.config.webhookSecret || !signature) return false;
    const expected = createHmac('sha256', this.config.webhookSecret).update(rawBody).digest('hex');
    const actual = Buffer.from(signature, 'utf8');
    const digest = Buffer.from(expected, 'utf8');
    return actual.length === digest.length && timingSafeEqual(actual, digest);
  }
}

export type DeliveryServiceability = Readonly<{ serviceable: boolean; codEligible: boolean; carrier: string; rawReference?: string }>;

export class DelhiveryProviderAdapter {
  constructor(private readonly config: { mode: 'mock' | 'sandbox' | 'production'; apiToken?: string; baseUrl?: string }, private readonly request: typeof fetch = fetch) {
    if (config.mode !== 'mock' && (!config.apiToken || !config.baseUrl)) throw new Error('Delhivery credentials and base URL are required outside mock mode');
  }

  async checkServiceability(pin: string): Promise<DeliveryServiceability> {
    if (!/^[1-9][0-9]{5}$/.test(pin)) throw new Error('Invalid PIN');
    if (this.config.mode === 'mock') return { serviceable: pin.startsWith('560') || pin.startsWith('110'), codEligible: pin.startsWith('560'), carrier: 'synthetic-delhivery' };
    const response = await this.request(`${this.config.baseUrl}/c/api/pin-codes/json/?filter_codes=${encodeURIComponent(pin)}`, { headers: { authorization: `Token ${this.config.apiToken}` } });
    if (!response.ok) throw new Error(`Delhivery request failed (${response.status})`);
    const body = jsonResponse(await response.json());
    const entries = Array.isArray(body.delivery_codes) ? body.delivery_codes : [];
    const first = entries[0] as Record<string, unknown> | undefined;
    const postal = first?.postal_code as Record<string, unknown> | undefined;
    const cod = String(postal?.cod ?? first?.cod ?? '').toLowerCase() === 'true';
    return { serviceable: entries.length > 0, codEligible: cod, carrier: 'delhivery', rawReference: pin };
  }
}

export function createRazorpayProviderFromEnvironment(env: NodeJS.ProcessEnv = process.env, mockState?: MockStateStore): RazorpayProviderAdapter {
  const defaultMode = env.NODE_ENV === 'production' ? 'production' : env.NODE_ENV === 'staging' ? 'sandbox' : 'mock';
  const mode = (env.RAZORPAY_MODE ?? defaultMode) as ProviderRuntimeConfig['mode'];
  if (!['mock', 'sandbox', 'production'].includes(mode)) throw new Error('Invalid RAZORPAY_MODE');
  const state = mockState ?? (mode === 'mock' && env.REDIS_URL ? new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 }) : undefined);
  (state as Redis | undefined)?.on('error', () => undefined);
  return new RazorpayProviderAdapter({ mode, keyId: env.RAZORPAY_KEY_ID, keySecret: env.RAZORPAY_KEY_SECRET, webhookSecret: env.RAZORPAY_WEBHOOK_SECRET ?? (mode === 'mock' ? 'mock-webhook-secret' : undefined), baseUrl: env.RAZORPAY_BASE_URL }, fetch, state);
}

export function createDelhiveryProviderFromEnvironment(env: NodeJS.ProcessEnv = process.env): DelhiveryProviderAdapter {
  const defaultMode = env.NODE_ENV === 'production' ? 'production' : env.NODE_ENV === 'staging' ? 'sandbox' : 'mock';
  const mode = (env.DELHIVERY_MODE ?? defaultMode) as 'mock' | 'sandbox' | 'production';
  if (!['mock', 'sandbox', 'production'].includes(mode)) throw new Error('Invalid DELHIVERY_MODE');
  return new DelhiveryProviderAdapter({ mode, apiToken: env.DELHIVERY_API_TOKEN, baseUrl: env.DELHIVERY_BASE_URL });
}

