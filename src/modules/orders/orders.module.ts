import { Module } from '@nestjs/common';
import { IdentityModule } from '../identity/identity.module';
import { AccessModule } from '../access/access.module';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';
@Module({imports:[IdentityModule,AccessModule],controllers:[OrdersController],providers:[OrdersService]})
export class OrdersModule {}
