import type { EventHandler } from './durable-worker';
import type { PaymentProviderAdapter } from '../modules/commerce/payment-provider.adapter';
import { PaymentRecoveryEventHandler, RefundReconciliationEventHandler } from './payment-recovery-event.handler';
import { NotificationDeliveryEventHandler, NotificationIntentEventHandler, type NotificationDelivery } from './notification-intent.handler';
import { OrderCancellationEventHandler } from './order-cancellation-event.handler';
import { InventoryPostgresRepository } from '../modules/inventory/inventory.repository';
import type { IdentityInfrastructure } from '../modules/identity/identity-infrastructure';

/** Authoritative worker registration for commerce recovery and notification events. */
export function createCommerceWorkerHandlers(paymentProvider: PaymentProviderAdapter, notificationDelivery: NotificationDelivery, infrastructure?: IdentityInfrastructure): readonly EventHandler[] {
  const cancellation = infrastructure ? new OrderCancellationEventHandler(new InventoryPostgresRepository(infrastructure)) : null;
  return Object.freeze([
    new PaymentRecoveryEventHandler(paymentProvider),
    new RefundReconciliationEventHandler(paymentProvider),
    new NotificationIntentEventHandler(),
    new NotificationDeliveryEventHandler(notificationDelivery),
    ...(cancellation ? [cancellation] : []),
  ]);
}
// Registry wiring is intentionally dependency-injected so cancellation uses the same inventory infrastructure.
