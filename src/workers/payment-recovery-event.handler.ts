import type { PoolClient } from 'pg';
import type { EventHandler, DurableEvent } from './durable-worker';
import type { PaymentProviderAdapter } from '../modules/commerce/payment-provider.adapter';

export class PaymentRecoveryEventHandler implements EventHandler {
  readonly consumerId = 'payments.reconcile';
  readonly eventTypes = ['payment.recovery.requested'] as const;
  readonly authorization = Object.freeze({ scope: 'system' as const });
  constructor(private readonly provider: PaymentProviderAdapter) {}
  async handle(event: DurableEvent, client: PoolClient): Promise<void> {
    const payload = event.eventPayload as { attemptId?: unknown };
    if (typeof payload?.attemptId !== 'string') throw Object.assign(new Error('PAYMENT_ATTEMPT_INVALID'), { code: 'PAYMENT_ATTEMPT_INVALID' });
    const attempt = (await client.query(`SELECT pa.*,q.quote_hash FROM commerce.payment_attempts pa JOIN commerce.quotes q ON q.id=pa.quote_id WHERE pa.id=$1 FOR UPDATE`, [payload.attemptId])).rows[0];
    if (!attempt) throw Object.assign(new Error('PAYMENT_ATTEMPT_NOT_FOUND'), { code: 'PAYMENT_ATTEMPT_NOT_FOUND' });
    const payment = await this.provider.getPayment(attempt.provider_payment_ref ?? attempt.provider_order_ref);
    if (payment.amountMinor !== String(attempt.amount_minor) || payment.currency !== attempt.currency) {
      await client.query(`UPDATE commerce.payment_attempts SET state='UNKNOWN',updated_at=now() WHERE id=$1`, [attempt.id]);
      return;
    }
    const state = payment.state === 'CAPTURED' ? 'VERIFIED_CAPTURED' : payment.state === 'FAILED' ? 'VERIFIED_FAILED' : payment.state === 'PENDING' ? 'PROVIDER_PENDING' : 'UNKNOWN';
    await client.query(`UPDATE commerce.payment_attempts SET state=$2,updated_at=now() WHERE id=$1`, [attempt.id, state]);
    await client.query(`INSERT INTO commerce.payment_attempt_status_history(payment_attempt_id,from_state,to_state,evidence_ref) VALUES($1,$2,$3,$4)`, [attempt.id, attempt.state, state, payment.providerPaymentRef]);
  }
}

export class RefundReconciliationEventHandler implements EventHandler {
  readonly consumerId = 'payments.refunds';
  readonly eventTypes = ['payment.refund.requested'] as const;
  readonly authorization = Object.freeze({ scope: 'system' as const });
  constructor(private readonly provider: PaymentProviderAdapter) {}
  private async recordRefundJournal(client: PoolClient, refund: { id: string; amount_minor: string; currency: string }) {
    const effectKey = `refund:${refund.id}`;
    const created = (await client.query(`INSERT INTO commerce.journals(effect_key,currency) VALUES($1,$2) ON CONFLICT(effect_key) DO NOTHING RETURNING id`, [effectKey, refund.currency])).rows[0];
    const journalId = created?.id ?? (await client.query(`SELECT id FROM commerce.journals WHERE effect_key=$1`, [effectKey])).rows[0]?.id;
    if (!journalId) throw new Error('REFUND_JOURNAL_UNAVAILABLE');
    if (created?.id) await client.query(`INSERT INTO commerce.journal_entries(journal_id,account_key,side,amount_minor) VALUES($1,'customer.refund', 'DEBIT',$2),($1,'provider.refund.clearing','CREDIT',$2)`, [journalId, refund.amount_minor]);
  }
  async handle(event: DurableEvent, client: PoolClient): Promise<void> {
    const payload = event.eventPayload as { refundId?: unknown };
    if (typeof payload?.refundId !== 'string') throw Object.assign(new Error('REFUND_INTENT_INVALID'), { code: 'REFUND_INTENT_INVALID' });
    const refund = (await client.query(`SELECT r.*,c.provider_capture_ref FROM commerce.refund_intents r JOIN commerce.captures c ON c.id=r.capture_id WHERE r.id=$1 FOR UPDATE`, [payload.refundId])).rows[0];
    if (!refund) throw Object.assign(new Error('REFUND_INTENT_NOT_FOUND'), { code: 'REFUND_INTENT_NOT_FOUND' });
    if (refund.state === 'CONFIRMED' || refund.state === 'MANUAL_RECONCILIATION') {
      if (refund.state === 'CONFIRMED') await this.recordRefundJournal(client, refund);
      return;
    }
    if (refund.attempt_count >= 5) {
      await client.query(`UPDATE commerce.refund_intents SET state='MANUAL_RECONCILIATION',last_error_code='RETRY_LIMIT_EXCEEDED',updated_at=now() WHERE id=$1`, [refund.id]);
      return;
    }
    if ((refund.state === 'UNKNOWN' || refund.state === 'SUBMITTED') && refund.provider_ref) {
      const status = await this.provider.getRefund(refund.provider_ref);
      if (status.state === 'CONFIRMED' || status.state === 'PENDING') {
        await client.query(`UPDATE commerce.refund_intents SET state=$2,updated_at=now() WHERE id=$1`, [refund.id, status.state === 'CONFIRMED' ? 'CONFIRMED' : 'SUBMITTED']);
        if (status.state === 'CONFIRMED') await this.recordRefundJournal(client, refund);
        return;
      }
      if (status.state === 'UNKNOWN') {
        await client.query(`UPDATE commerce.refund_intents SET state='MANUAL_RECONCILIATION',last_error_code='PROVIDER_UNKNOWN',updated_at=now() WHERE id=$1`, [refund.id]);
        return;
      }
    }
    const response = await this.provider.submitRefund({ providerCaptureRef: refund.provider_capture_ref, amountMinor: String(refund.amount_minor), idempotencyKey: refund.id });
    const nextState = response.state === 'CONFIRMED' ? 'CONFIRMED' : response.state === 'FAILED' ? 'RETRYABLE_FAILURE' : 'SUBMITTED';
    await client.query(`UPDATE commerce.refund_intents SET state=$2,provider_ref=$3,attempt_count=attempt_count+1,updated_at=now() WHERE id=$1`, [refund.id, nextState, response.providerRefundRef]);
    if (nextState === 'CONFIRMED') await this.recordRefundJournal(client, refund);
  }
}

