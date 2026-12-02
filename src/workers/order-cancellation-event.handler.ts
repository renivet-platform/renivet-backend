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
  async handle(event: DurableEvent,_transaction: PoolClient,authorization?: WorkerAuthorizationContext): Promise<void> {
    if(!authorization||event.aggregateType!=='checkout.order'||event.eventType!=='order.cancellation.requested'||event.eventVersion!==1) throw invalid();
    const payload=event.eventPayload as Record<string,unknown>; const lines=payload?.lines;
    if(typeof payload?.brandId!=='string'||!UUID.test(payload.brandId)||payload.brandId!==authorization.brandId||!Array.isArray(lines)||lines.length<1) throw invalid();
    for(const raw of lines){
      if(!raw||typeof raw!=='object') throw invalid(); const line=raw as Record<string,unknown>;
      if(typeof line.allocationId!=='string'||!UUID.test(line.allocationId)||typeof line.brandId!=='string'||line.brandId!==authorization.brandId||typeof line.expectedBalanceVersion!=='number'||!Number.isSafeInteger(line.expectedBalanceVersion)||line.expectedBalanceVersion<1) throw invalid();
      await this.inventory.releaseTrusted(authorization,{brandId:authorization.brandId,allocationId:line.allocationId,expectedBalanceVersion:line.expectedBalanceVersion,idempotencyKey:event.id+':'+line.allocationId,sourceEventType:event.eventType,sourceAggregateId:event.aggregateId});
    }
  }
}

