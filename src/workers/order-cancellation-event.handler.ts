import type { PoolClient } from 'pg';
import { InventoryPostgresRepository } from '../modules/inventory/inventory.repository';
import type { DurableEvent, EventHandler } from './durable-worker';
import type { WorkerAuthorizationContext } from './worker-authorization';

export const ORDER_CANCELLATION_CONSUMER = 'orders.cancellation';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function invalid(): Error { return Object.assign(new Error('WORKER_SOURCE_NOT_VERIFIED'),{code:'WORKER_SOURCE_NOT_VERIFIED'}); }

/** Durable brand-scoped consumer for policy-approved cancellation stock release. */
export class OrderCancellationEventHandler implements EventHandler {
  readonly consumerId=ORDER_CANCELLATION_CONSUMER;
  readonly eventTypes=['order.cancellation.requested'] as const;
  readonly authorization=Object.freeze({scope:'brand' as const,purpose:'inventory.release',effects:['inventory.release'] as const});
  constructor(private readonly inventory: InventoryPostgresRepository) {}
  async handle(event: DurableEvent, transaction: PoolClient, authorization?: WorkerAuthorizationContext): Promise<void> {
    if(!authorization||event.aggregateType!=='checkout.order'||event.eventType!=='order.cancellation.requested'||event.eventVersion!==1) throw invalid();
    const payload=event.eventPayload as Record<string,unknown>; const lines=payload?.lines;
    if(typeof payload?.brandId!=='string'||!UUID.test(payload.brandId)||payload.brandId!==authorization.brandId||!Array.isArray(lines)||lines.length<1) throw invalid();
    for(const raw of lines){
      if(!raw||typeof raw!=='object') throw invalid(); const line=raw as Record<string,unknown>;
      if(typeof line.allocationId!=='string'||!UUID.test(line.allocationId)||typeof line.brandId!=='string'||line.brandId!==authorization.brandId||typeof line.expectedBalanceVersion!=='number'||!Number.isSafeInteger(line.expectedBalanceVersion)||line.expectedBalanceVersion<1) throw invalid();
      await this.inventory.releaseTrusted(authorization,{brandId:authorization.brandId,allocationId:line.allocationId,expectedBalanceVersion:line.expectedBalanceVersion,idempotencyKey:event.id+':'+line.allocationId,sourceEventType:event.eventType,sourceAggregateId:event.aggregateId},transaction);
    }
    const order = (await transaction.query<{ method: string; amountMinor: string; currency: string; admissionId: string }>(
      `SELECT po.method, po.amount_minor AS "amountMinor", po.currency, po.admission_id AS "admissionId"
         FROM commerce.parent_orders po
         JOIN commerce.brand_orders bo ON bo.parent_id = po.id AND bo.brand_id = $2
        WHERE po.id = $1 FOR UPDATE OF po`, [event.aggregateId, authorization.brandId])).rows[0];
    if (!order) throw invalid();
    const dispatched = await transaction.query(
      `SELECT 1 FROM commerce.order_lines ol
         JOIN commerce.brand_orders bo ON bo.id = ol.brand_order_id
         JOIN inventory.stock_allocations sa ON sa.id = ol.allocation_id
        WHERE bo.parent_id = $1 AND sa.allocation_state = 'DISPATCHED' LIMIT 1`, [event.aggregateId]);
    const hasDispatched = (dispatched.rowCount ?? 0) > 0;
    const open = await transaction.query(
      `SELECT 1 FROM commerce.order_lines ol
         JOIN commerce.brand_orders bo ON bo.id = ol.brand_order_id
         JOIN inventory.stock_allocations sa ON sa.id = ol.allocation_id
        WHERE bo.parent_id = $1 AND sa.allocation_state NOT IN ('CANCELLED','DISPATCHED') LIMIT 1`, [event.aggregateId]);
    if (open.rowCount === 0 && !hasDispatched) {
      await transaction.query(`UPDATE commerce.parent_orders SET order_state='CANCELLED', cancelled_at=COALESCE(cancelled_at, now()) WHERE id=$1 AND order_state='CANCEL_REQUESTED'`, [event.aggregateId]);
      if (order.method === 'PREPAID') {
        const refund = await transaction.query(
          `INSERT INTO commerce.refund_intents(capture_id,provider,merchant_scope,amount_minor,currency,reason,state)
             SELECT c.id,c.provider,c.merchant_scope,po.amount_minor,po.currency,'ORDER_CANCELLED','INTENT'
               FROM commerce.parent_orders po
               JOIN commerce.admission_requests a ON a.id=po.admission_id
               JOIN commerce.captures c ON c.id=a.capture_id
              WHERE po.id=$1 AND NOT EXISTS (
                SELECT 1 FROM commerce.refund_intents ri WHERE ri.capture_id=c.id AND ri.reason='ORDER_CANCELLED'
              ) RETURNING id`, [event.aggregateId]);
        if (refund.rowCount) {
          await transaction.query(
            `INSERT INTO platform.outbox_events(aggregate_type,aggregate_id,event_type,event_version,event_payload,event_key)
             SELECT 'commerce.capture', capture_id, 'payment.refund.requested', 1,
                    jsonb_build_object('captureId', capture_id, 'refundId', id, 'amountMinor', amount_minor, 'reason', reason),
                    'refund-requested:' || capture_id || ':' || reason
             FROM commerce.refund_intents WHERE id = $1
             ON CONFLICT DO NOTHING`, [refund.rows[0].id]);
        }
      }
    }
  }
}


