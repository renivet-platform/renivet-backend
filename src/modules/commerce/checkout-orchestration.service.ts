import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import { PoolClient } from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { IdentityInfrastructure } from '../identity/identity-infrastructure';
import { InventoryPostgresRepository } from '../inventory/inventory.repository';
import type { WorkerAuthorizationContext } from '../../workers/worker-authorization';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type AllocationResult = { allocations?: Array<{ allocationId?: string }>; replayed?: boolean };

/** Internal W3 transaction boundary. No provider or network call is made in this transaction. */
@Injectable()
export class CheckoutOrchestrationService {
  private readonly inventory: InventoryPostgresRepository;
  constructor(private readonly infrastructure: IdentityInfrastructure) { this.inventory = new InventoryPostgresRepository(infrastructure); }
  private digest(value: unknown) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
  private async tx<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    if (!this.infrastructure.pool) throw new Error('Commerce database is unavailable');
    const client = await this.infrastructure.pool.connect();
    try { await client.query('BEGIN'); const result = await work(client); await client.query('COMMIT'); return result; }
    catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  async commitAdmission(admissionId: string, idempotencyKey: string, requestHash: string) {
    if (!UUID.test(admissionId) || !/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey) || !/^[0-9a-f]{64}$/.test(requestHash)) {
      throw new UnprocessableEntityException('Invalid checkout commit request');
    }
    return this.tx(async client => {
      const admission = (await client.query(`SELECT a.*,q.customer_id FROM commerce.admission_requests a JOIN commerce.quotes q ON q.id=a.quote_id WHERE a.id=$1 FOR UPDATE`, [admissionId])).rows[0];
      if (!admission) throw new UnprocessableEntityException('Admission not found');
      if (admission.state === 'COMMITTED') return (await client.query(`SELECT id AS "orderId",admission_id AS "admissionId" FROM commerce.parent_orders WHERE admission_id=$1`, [admissionId])).rows[0];
      if (!['ACCEPTED', 'ALLOCATING'].includes(admission.state)) throw new UnprocessableEntityException('Admission is not committable');
      const source = (await client.query(`INSERT INTO platform.outbox_events(aggregate_type,aggregate_id,event_type,event_version,event_payload,event_key)
        VALUES('checkout.order',$1,'checkout.accepted',2,$2::jsonb,$3)
        ON CONFLICT(aggregate_type,aggregate_id,event_key) DO UPDATE SET event_payload=platform.outbox_events.event_payload RETURNING id`,
      [admissionId, JSON.stringify({ admissionId, method: admission.method, acceptedSequence: Number(admission.acceptance_sequence), commandHash: admission.command_hash }), `checkout-accepted:${admissionId}`])).rows[0];
      const authorization: WorkerAuthorizationContext = {
        principalId: 'renivet.checkout.orchestrator', jobId: randomUUID(), sourceEventId: source.id, brandId: '00000000-0000-0000-0000-000000000000',
        purpose: 'inventory.allocate_batch_v2', effects: ['inventory.allocate'], provenance: 'internal.checkout.orchestrator',
        async authorizeEffect(effect: string) { if (effect !== 'inventory.allocate') throw new Error('WORKER_AUTHORIZATION_DENIED'); },
      };
      const input = { admissionId, acceptedSequence: Number(admission.acceptance_sequence), commandHash: admission.command_hash, idempotencyKey };
      let allocation: AllocationResult;
      try {
        allocation = await this.inventory.allocateBatchTrusted(authorization, input, client);
      } catch (error: unknown) {
        const response = typeof error === 'object' && error !== null && 'response' in error ? (error as { response?: { code?: unknown } }).response : undefined;
        if (response?.code !== 'BATCH_INSUFFICIENT_STOCK') throw error;
        await client.query(`UPDATE commerce.admission_requests SET state='REJECTED' WHERE id=$1 AND state IN ('ACCEPTED','ALLOCATING')`, [admissionId]);
        if (admission.method === 'PREPAID' && admission.capture_id) {
          const capture = (await client.query(`SELECT c.* FROM commerce.captures c WHERE c.id=$1 FOR SHARE`, [admission.capture_id])).rows[0];
          if (capture) {
            const refund = (await client.query(`INSERT INTO commerce.refund_intents(capture_id,provider,merchant_scope,amount_minor,currency,reason,state)
              VALUES($1,$2,$3,$4,$5,'PAID_STOCK_UNAVAILABLE','INTENT') ON CONFLICT(capture_id,reason) WHERE reason='PAID_STOCK_UNAVAILABLE' DO NOTHING RETURNING id`,
            [capture.id, capture.provider, capture.merchant_scope, capture.amount_minor, capture.currency])).rows[0];
            if (refund) await client.query(`INSERT INTO platform.outbox_events(aggregate_type,aggregate_id,event_type,event_version,event_payload,event_key)
              VALUES('commerce.capture',$1,'payment.refund.requested',1,$2::jsonb,$3) ON CONFLICT DO NOTHING`, [capture.id, JSON.stringify({ captureId: capture.id, refundId: refund.id, amountMinor: capture.amount_minor }), `refund-requested:${capture.id}:PAID_STOCK_UNAVAILABLE`]);
          }
        }
        return { state: 'REJECTED', admissionId, reason: 'PAID_STOCK_UNAVAILABLE' };
      }
      await client.query(`SELECT commerce.complete_admission_v2($1,'COMMITTED')`, [admissionId]);
      const lines = (Array.isArray(admission.canonical_lines) ? admission.canonical_lines : []).map((line: Record<string, unknown>, index: number) => ({ ...line, allocationId: allocation.allocations?.[index]?.allocationId }));
      const order = (await client.query(`SELECT commerce.create_parent_order_v1($1,$2,$3,$4::jsonb)`, [admissionId, idempotencyKey, requestHash, JSON.stringify(lines)])).rows[0].create_parent_order_v1;
      if (order?.eventId) await client.query(`SELECT commerce.enqueue_notification_intent($1,$2,'EMAIL','order.confirmed',$3::jsonb)`, [order.eventId, admission.customer_id, JSON.stringify({ orderId: order.orderId })]);
      return { ...order, allocationState: 'COMMITTED' };
    });
  }

  async enqueueRecoveryJob(jobKind: string, businessKey: string, maxAttempts = 5) {
    if (!/^[a-z][a-z0-9._-]{1,63}$/.test(jobKind) || !businessKey || maxAttempts < 1 || maxAttempts > 5) throw new UnprocessableEntityException('Invalid recovery job');
    if (!this.infrastructure.pool) throw new Error('Commerce database is unavailable');
    const row = (await this.infrastructure.pool.query(`INSERT INTO platform.durable_jobs(job_kind,business_key,max_attempts) VALUES($1,$2,$3) ON CONFLICT(job_kind,business_key) DO UPDATE SET updated_at=now() RETURNING id,state,attempt_count AS "attemptCount"`, [jobKind, businessKey, maxAttempts])).rows[0];
    return row;
  }

  async terminalSkip(admissionId: string, reasonCode: 'PREDECESSOR_INVALID'|'PREDECESSOR_EXPIRED'|'PREDECESSOR_CANCELLED'|'OPERATOR_RECOVERY') {
    return this.tx(async client => {
      const row = (await client.query(`SELECT * FROM commerce.admission_requests WHERE id=$1 FOR UPDATE`, [admissionId])).rows[0];
      if (!row) throw new UnprocessableEntityException('Admission not found');
      if (row.state === 'REJECTED') return { admissionId, replayed: true, state: row.state };
      if (!['ACCEPTED','ALLOCATING'].includes(row.state)) throw new UnprocessableEntityException('Admission cannot be skipped');
      const lines = Array.isArray(row.canonical_lines) ? row.canonical_lines : [];
      if (lines.length === 0) throw new UnprocessableEntityException('Admission has no canonical lines');
      const accepted = (await client.query(`INSERT INTO platform.outbox_events(aggregate_type,aggregate_id,event_type,event_version,event_payload,event_key) VALUES('checkout.order',$1,'checkout.accepted',2,$2::jsonb,$3) ON CONFLICT(aggregate_type,aggregate_id,event_key) DO UPDATE SET event_payload=platform.outbox_events.event_payload RETURNING id`, [admissionId, JSON.stringify({ admissionId, method: row.method, acceptedSequence: Number(row.acceptance_sequence), commandHash: row.command_hash }), `checkout-accepted:${admissionId}`])).rows[0];
      for (const [index, line] of lines.entries()) {
        const event = (await client.query(`INSERT INTO platform.outbox_events(aggregate_type,aggregate_id,event_type,event_version,event_payload,event_key) VALUES('checkout.order',$1,'checkout.allocation_skipped',2,$2::jsonb,$3) ON CONFLICT DO NOTHING RETURNING id`, [admissionId, JSON.stringify({ admissionId, poolKey: line.poolKey, reasonCode }), `checkout-skipped:${admissionId}:${line.poolKey ?? index}`])).rows[0];
        if (!event) continue;
        await client.query(`INSERT INTO inventory.checkout_admission_skips(brand_id,checkout_id,accepted_sequence,eligibility_sequence,variant_id,location_id,accepted_event_id,source_event_id,reason_code) VALUES($1,$2,$3,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`, [line.brandId, admissionId, row.acceptance_sequence, line.variantId, line.locationId, accepted.id, event.id, reasonCode]);
      }
      await client.query(`SELECT commerce.complete_admission_v2($1,'REJECTED')`, [admissionId]);
      return { admissionId, state: 'REJECTED', reasonCode };
    });
  }
}
