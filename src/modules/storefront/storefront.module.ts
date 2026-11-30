import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AccessModule } from '../access/access.module';
import { CampaignModule } from '../campaigns/campaign.module';
import { IdentityModule } from '../identity/identity.module';
import { StorefrontController } from './storefront.controller';
import { StorefrontService } from './storefront.service';
import { StorefrontCatalogController } from './storefront-catalog.controller';
import { StorefrontCatalogService } from './storefront-catalog.service';

@Module({ imports: [ConfigModule, IdentityModule, AccessModule, CampaignModule], controllers: [StorefrontController, StorefrontCatalogController], providers: [StorefrontService, StorefrontCatalogService] })
export class StorefrontModule {}
