import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import { Pool } from 'pg';
import { IdentityInfrastructure } from '../identity/identity-infrastructure';
import type { PaymentProviderAdapter } from './payment-provider.adapter';

@Injectable()
export class PaymentRecoveryService {
  constructor(private readonly infrastructure: IdentityInfrastructure) {}
  private pool(): Pool { if (!this.infrastructure.pool) throw new Error('Commerce database is unavailable'); return this.infrastructure.pool; }

  async scheduleAttemptRecovery(attemptId: string) {
    if (!attemptId) throw new UnprocessableEntityException('Invalid payment attempt');
    return (await this.pool().query(`INSERT INTO platform.durable_jobs(job_kind,business_key,max_attempts) VALUES('payments.reconcile',$1,5) ON CONFLICT(job_kind,business_key) DO UPDATE SET scheduled_for=now(),updated_at=now() RETURNING id,state,attempt_count AS "attemptCount"`, [attemptId])).rows[0];
  }

  async reconcileAttempt(attemptId: string, provider: PaymentProviderAdapter) {
    const db = this.pool();
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const attempt = (await client.query(`SELECT pa.*,q.quote_hash FROM commerce.payment_attempts pa JOIN commerce.quotes q ON q.id=pa.quote_id WHERE pa.id=$1 FOR UPDATE`, [attemptId])).rows[0];
      if (!attempt) throw new UnprocessableEntityException('Payment attempt not found');
      const payment = await provider.getPayment(attempt.provider_order_ref);
      if (payment.amountMinor !== String(attempt.amount_minor) || payment.currency !== attempt.currency) {
        await client.query(`UPDATE commerce.payment_attempts SET state='UNKNOWN',updated_at=now() WHERE id=$1`, [attemptId]);
        await client.query('COMMIT'); return { state: 'UNKNOWN', reason: 'PAYMENT_MISMATCH' };
      }
      const state = payment.state === 'CAPTURED' ? 'VERIFIED_CAPTURED' : payment.state === 'FAILED' ? 'VERIFIED_FAILED' : payment.state === 'PENDING' ? 'PROVIDER_PENDING' : 'UNKNOWN';
      await client.query(`UPDATE commerce.payment_attempts SET state=$2,updated_at=now() WHERE id=$1`, [attemptId, state]);
      await client.query(`INSERT INTO commerce.payment_attempt_status_history(payment_attempt_id,to_state,evidence_ref) VALUES($1,$2,$3)`, [attemptId, state, payment.providerPaymentRef]);
      await client.query('COMMIT'); return { state, providerPaymentRef: payment.providerPaymentRef };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  async submitRefund(refundId: string, provider: PaymentProviderAdapter) {
    const db = this.pool();
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const refund = (await client.query(`SELECT r.*,c.provider_capture_ref FROM commerce.refund_intents r JOIN commerce.captures c ON c.id=r.capture_id WHERE r.id=$1 FOR UPDATE`, [refundId])).rows[0];
      if (!refund) throw new UnprocessableEntityException('Refund intent not found');
      if (refund.state === 'CONFIRMED') { await client.query('COMMIT'); return { state: refund.state, replayed: true }; }
      if (refund.attempt_count >= 5) { await client.query(`UPDATE commerce.refund_intents SET state='MANUAL_RECONCILIATION',last_error_code='RETRY_LIMIT_EXCEEDED',updated_at=now() WHERE id=$1`, [refundId]); await client.query('COMMIT'); return { state: 'MANUAL_RECONCILIATION', replayed: true }; }
      if (refund.state === 'UNKNOWN' && refund.provider_ref) {
        const status = await provider.getRefund(refund.provider_ref);
        if (status.state === 'CONFIRMED' || status.state === 'PENDING') {
          await client.query(`UPDATE commerce.refund_intents SET state=$2,updated_at=now() WHERE id=$1`, [refundId, status.state === 'CONFIRMED' ? 'CONFIRMED' : 'SUBMITTED']);
          await client.query('COMMIT'); return { state: status.state, providerRefundRef: status.providerRefundRef, reconciled: true };
        }
        if (status.state === 'UNKNOWN') { await client.query(`UPDATE commerce.refund_intents SET state='MANUAL_RECONCILIATION',last_error_code='PROVIDER_UNKNOWN',updated_at=now() WHERE id=$1`, [refundId]); await client.query('COMMIT'); return { state: 'MANUAL_RECONCILIATION', reconciled: true }; }
      }
      const response = await provider.submitRefund({ providerCaptureRef: refund.provider_capture_ref, amountMinor: String(refund.amount_minor), idempotencyKey: refund.id });
      await client.query(`UPDATE commerce.refund_intents SET state=$2,provider_ref=$3,attempt_count=attempt_count+1,updated_at=now() WHERE id=$1`, [refundId, response.state === 'CONFIRMED' ? 'CONFIRMED' : response.state === 'FAILED' ? 'RETRYABLE_FAILURE' : 'SUBMITTED', response.providerRefundRef]);
      await client.query('COMMIT'); return { state: response.state, providerRefundRef: response.providerRefundRef };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }
}
