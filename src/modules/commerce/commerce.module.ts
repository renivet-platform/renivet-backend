import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AccessModule } from '../access/access.module';
import { IdentityModule } from '../identity/identity.module';
import { CommerceController } from './commerce.controller';
import { CommerceService } from './commerce.service';
import { CheckoutOrchestrationService } from './checkout-orchestration.service';
import { PaymentRecoveryService } from './payment-recovery.service';

@Module({ imports: [ConfigModule, IdentityModule, AccessModule], controllers: [CommerceController], providers: [CommerceService, CheckoutOrchestrationService, PaymentRecoveryService] })
export class CommerceModule {}
