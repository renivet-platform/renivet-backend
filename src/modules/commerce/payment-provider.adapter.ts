import { createHash } from 'node:crypto';

export type ProviderPayment = Readonly<{ providerPaymentRef: string; providerOrderRef: string; state: 'PENDING'|'CAPTURED'|'FAILED'|'UNKNOWN'; amountMinor: string; currency: string }>;
export type ProviderRefund = Readonly<{ providerRefundRef: string; state: 'PENDING'|'CONFIRMED'|'FAILED'|'UNKNOWN'; amountMinor: string }>;

export interface PaymentProviderAdapter {
  createPaymentOrder(input: { providerOrderRef: string; amountMinor: string; currency: string }): Promise<ProviderPayment>;
  getPayment(providerPaymentRef: string): Promise<ProviderPayment>;
  submitRefund(input: { providerCaptureRef: string; amountMinor: string; idempotencyKey: string }): Promise<ProviderRefund>;
  getRefund(providerRefundRef: string): Promise<ProviderRefund>;
  verifyWebhook?(rawBody: string, signature: string): boolean;
}

/** Adapter boundary used by workers; provider responses are never treated as authoritative without a read-back. */
export class SyntheticRazorpayAdapter implements PaymentProviderAdapter {
  constructor(private readonly transport: { create: PaymentProviderAdapter['createPaymentOrder']; payment: PaymentProviderAdapter['getPayment']; refund: PaymentProviderAdapter['submitRefund']; refundStatus: PaymentProviderAdapter['getRefund'] }) {}
  createPaymentOrder(input: { providerOrderRef: string; amountMinor: string; currency: string }) { return this.transport.create(input); }
  getPayment(providerPaymentRef: string) { return this.transport.payment(providerPaymentRef); }
  submitRefund(input: { providerCaptureRef: string; amountMinor: string; idempotencyKey: string }) { return this.transport.refund(input); }
  getRefund(providerRefundRef: string) { return this.transport.refundStatus(providerRefundRef); }
}

export function providerRequestHash(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

