import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AccessModule } from '../access/access.module';
import { IdentityModule } from '../identity/identity.module';
import { CommerceController } from './commerce.controller';
import { CommerceService } from './commerce.service';

@Module({ imports: [ConfigModule, IdentityModule, AccessModule], controllers: [CommerceController], providers: [CommerceService] })
export class CommerceModule {}
