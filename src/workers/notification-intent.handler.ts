import type { PoolClient } from 'pg';
import type { DurableEvent, EventHandler } from './durable-worker';

export type NotificationDelivery = Readonly<{
  send(input: { recipientId: string; channel: string; templateKey: string; payload: Record<string, unknown> }): Promise<{ providerRef: string }>;
}>;

function invalid(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/** Converts committed business events into durable, deduplicated notification intents. */
export class NotificationIntentEventHandler implements EventHandler {
  readonly consumerId = 'notifications.intents';
  readonly eventTypes = ['order.confirmed', 'payment.refund.requested'] as const;
  readonly authorization = Object.freeze({ scope: 'system' as const });

  async handle(event: DurableEvent, client: PoolClient): Promise<void> {
    const payload = event.eventPayload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw invalid('NOTIFICATION_PAYLOAD_INVALID');
    const data = payload as Record<string, unknown>;
    let recipientId: string | undefined;
    let templateKey: string;
    if (event.eventType === 'order.confirmed') {
      if (typeof data.orderId !== 'string') throw invalid('ORDER_NOTIFICATION_PAYLOAD_INVALID');
      recipientId = (await client.query('SELECT customer_id FROM commerce.parent_orders WHERE id=$1', [data.orderId])).rows[0]?.customer_id;
      templateKey = 'order.confirmed';
    } else {
      if (typeof data.refundId !== 'string') throw invalid('REFUND_NOTIFICATION_PAYLOAD_INVALID');
      recipientId = (await client.query(`SELECT q.customer_id
        FROM commerce.refund_intents r
        JOIN commerce.captures c ON c.id=r.capture_id
        JOIN commerce.payment_attempts pa ON pa.id=c.payment_attempt_id
        JOIN commerce.quotes q ON q.id=pa.quote_id WHERE r.id=$1`, [data.refundId])).rows[0]?.customer_id;
      templateKey = 'payment.refund.requested';
    }
    if (typeof recipientId !== 'string') throw invalid('NOTIFICATION_RECIPIENT_NOT_FOUND');
    const intent = (await client.query(`SELECT commerce.enqueue_notification_intent($1,$2,'EMAIL',$3,$4::jsonb) AS id`, [
      event.id, recipientId, templateKey, JSON.stringify(data),
    ])).rows[0]?.id;
    if (typeof intent !== 'string') throw invalid('NOTIFICATION_INTENT_CREATE_FAILED');
    await client.query(`INSERT INTO platform.outbox_events(aggregate_type,aggregate_id,event_type,event_version,event_payload,event_key)
      VALUES('commerce.notification',$1,'notification.delivery.requested',1,$2::jsonb,$3)
      ON CONFLICT (aggregate_type,aggregate_id,event_key) DO NOTHING`, [intent, JSON.stringify({ intentId: intent }), `notification-delivery:${intent}`]);
  }
}

/** Delivers pending intents through an injected provider and is safe to replay. */
export class NotificationDeliveryEventHandler implements EventHandler {
  readonly consumerId = 'notifications.delivery';
  readonly eventTypes = ['notification.delivery.requested'] as const;
  readonly authorization = Object.freeze({ scope: 'system' as const });
  constructor(private readonly delivery: NotificationDelivery) {}

  async handle(event: DurableEvent, client: PoolClient): Promise<void> {
    const payload = event.eventPayload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || typeof (payload as Record<string, unknown>).intentId !== 'string') {
      throw invalid('NOTIFICATION_DELIVERY_PAYLOAD_INVALID');
    }
    const intent = (await client.query(`SELECT id,recipient_id,channel,template_key,payload,state
      FROM commerce.notification_intents WHERE id=$1 FOR UPDATE`, [(payload as Record<string, string>).intentId])).rows[0];
    if (!intent) throw invalid('NOTIFICATION_INTENT_NOT_FOUND');
    if (intent.state === 'SENT' || intent.state === 'OPTED_OUT') return;
    const result = await this.delivery.send({ recipientId: intent.recipient_id, channel: intent.channel, templateKey: intent.template_key, payload: intent.payload });
    if (!result || typeof result.providerRef !== 'string' || result.providerRef.length === 0) throw invalid('NOTIFICATION_PROVIDER_REFERENCE_INVALID');
    await client.query(`UPDATE commerce.notification_intents SET state='SENT',provider_ref=$2,attempt_count=attempt_count+1,next_attempt_at=now(),last_error_code=NULL,updated_at=now() WHERE id=$1`, [intent.id, result.providerRef]);
  }
}


