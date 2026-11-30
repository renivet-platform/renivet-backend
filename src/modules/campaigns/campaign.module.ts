import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AccessModule } from '../access/access.module';
import { IdentityModule } from '../identity/identity.module';
import { MediaModule } from '../media/media.module';
import { CampaignController } from './campaign.controller';
import { CampaignService } from './campaign.service';
import { MEDIA_SCANNER } from '../media/media-ports';
import { IdentityInfrastructure } from '../identity/identity-infrastructure';
import type { MediaScannerPort } from '../media/media-ports';

@Module({
  imports: [ConfigModule, IdentityModule, AccessModule, MediaModule],
  controllers: [CampaignController],
  providers: [{ provide: CampaignService, useFactory: (infrastructure: IdentityInfrastructure, scanner: MediaScannerPort) => new CampaignService(infrastructure, scanner), inject: [IdentityInfrastructure, MEDIA_SCANNER] }],
  exports: [CampaignService],
})
export class CampaignModule {}
