import type { EventHandler } from './durable-worker';
import type { PaymentProviderAdapter } from '../modules/commerce/payment-provider.adapter';
import { PaymentRecoveryEventHandler, RefundReconciliationEventHandler } from './payment-recovery-event.handler';
import { NotificationDeliveryEventHandler, NotificationIntentEventHandler, type NotificationDelivery } from './notification-intent.handler';

/** Authoritative worker registration for commerce recovery and notification events. */
export function createCommerceWorkerHandlers(paymentProvider: PaymentProviderAdapter, notificationDelivery: NotificationDelivery): readonly EventHandler[] {
  return Object.freeze([
    new PaymentRecoveryEventHandler(paymentProvider),
    new RefundReconciliationEventHandler(paymentProvider),
    new NotificationIntentEventHandler(),
    new NotificationDeliveryEventHandler(notificationDelivery),
  ]);
}

