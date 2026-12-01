import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { IdentityModule } from '../identity/identity.module';
import { CommerceController } from './commerce.controller';
import { CommerceService } from './commerce.service';

@Module({ imports: [ConfigModule, IdentityModule], controllers: [CommerceController], providers: [CommerceService] })
export class CommerceModule {}
