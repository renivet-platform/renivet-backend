import { Body, Controller, Get, Headers, Param, Patch, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBody, ApiCookieAuth, ApiExtension, ApiHeader, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { MfaGuard, RequireMfa } from '../../common/guards/require-mfa';
import { PlatformPermissionGuard, RequirePlatformPermission } from '../access/platform-permission.guard';
import { csrfMatches, readSessionToken, SessionService } from '../identity/session.service';
import { CampaignActor, CampaignInput, CampaignService } from './campaign.service';
import { ConfigService } from '@nestjs/config';

interface CampaignRequest { id?: string; headers: Record<string, string | string[] | undefined>; platformPermission?: { userId: string; permission: string }; }
interface ImageResponse { type(value: string): this; send(value: Buffer): unknown; }
const KEY = /^[A-Za-z0-9._:-]{1,128}$/;

@ApiTags('Campaigns')
@ApiExtension('x-renivet-implementation-wave', 'W3')
@Controller()
export class CampaignController {
  constructor(private readonly campaigns: CampaignService, private readonly sessions: SessionService, private readonly config: ConfigService) {}

  @Get('storefront/home')
  @ApiOperation({ operationId: 'getHome', summary: 'Read currently eligible public campaigns' })
  async home() { return this.campaigns.home(); }

  @Get('storefront/campaigns/:campaignId/image')
  @ApiParam({ name: 'campaignId', format: 'uuid' })
  async image(@Param('campaignId') id: string, @Res() response: ImageResponse) { const value = await this.campaigns.image(id); response.type(value.mimeType); return response.send(value.bytes); }

  @Get('admin/campaigns')
  @UseGuards(PlatformPermissionGuard)
  @RequirePlatformPermission('campaign.view')
  @ApiCookieAuth('renivetSession')
  @ApiExtension('x-renivet-permission', 'campaign.view')
  @ApiOperation({ operationId: 'listCampaigns', summary: 'List campaign drafts and published campaigns' })
  async list() { return this.campaigns.list(); }

  @Post('admin/campaigns/media')
  @UseGuards(PlatformPermissionGuard, MfaGuard)
  @RequirePlatformPermission('campaign.create')
  @RequireMfa('campaign.create')
  @ApiCookieAuth('renivetSession')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiBody({ schema: { type: 'object', required: ['dataBase64', 'rightsAttested'], properties: { dataBase64: { type: 'string' }, rightsAttested: { type: 'boolean', const: true } } } })
  async upload(@Body() body: { dataBase64?: string; rightsAttested?: boolean }, @Req() request: CampaignRequest, @Headers('Idempotency-Key') key?: string) {
    const actor = await this.actor(request, key, 'campaign.create');
    if (body?.rightsAttested !== true || !body?.dataBase64 || !/^[A-Za-z0-9+/=]+$/.test(body.dataBase64)) throw new Error('Invalid campaign image rights');
    return this.campaigns.uploadImage(Buffer.from(body.dataBase64, 'base64'), actor);
  }

  @Post('admin/campaigns')
  @UseGuards(PlatformPermissionGuard, MfaGuard)
  @RequirePlatformPermission('campaign.create')
  @RequireMfa('campaign.create')
  @ApiCookieAuth('renivetSession')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiExtension('x-renivet-permission', 'campaign.create')
  @ApiOperation({ operationId: 'createCampaign', summary: 'Create a campaign draft' })
  async create(@Body() body: CampaignInput, @Req() request: CampaignRequest, @Headers('Idempotency-Key') key?: string) { return this.campaigns.create(body, await this.actor(request, key, 'campaign.create')); }

  @Patch('admin/campaigns/:campaignId')
  @UseGuards(PlatformPermissionGuard, MfaGuard)
  @RequirePlatformPermission('campaign.update')
  @RequireMfa('campaign.update')
  @ApiCookieAuth('renivetSession')
  @ApiParam({ name: 'campaignId', format: 'uuid' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiHeader({ name: 'If-Match', required: true, description: 'Expected campaign row version.' })
  @ApiExtension('x-renivet-permission', 'campaign.update')
  @ApiOperation({ operationId: 'updateCampaign', summary: 'Update a campaign draft with compare-and-swap' })
  async update(@Param('campaignId') id: string, @Body() body: CampaignInput, @Req() request: CampaignRequest, @Headers('If-Match') match?: string, @Headers('Idempotency-Key') key?: string) {
    const version = Number((match ?? '').replace(/^W\//, '').replace(/^"|"$/g, '')); if (!Number.isSafeInteger(version) || version < 1) throw new Error('Invalid If-Match');
    return this.campaigns.update(id, body, version, await this.actor(request, key, 'campaign.update'));
  }

  @Post('admin/campaigns/:campaignId/publish')
  @UseGuards(PlatformPermissionGuard, MfaGuard)
  @RequirePlatformPermission('campaign.publish')
  @RequireMfa('campaign.publish')
  @ApiCookieAuth('renivetSession')
  async publish(@Param('campaignId') id: string, @Req() request: CampaignRequest, @Headers('If-Match') match?: string, @Headers('Idempotency-Key') key?: string) { return this.transition(id, 'PUBLISHED', match, request, key, 'campaign.publish'); }

  @Post('admin/campaigns/:campaignId/unpublish')
  @UseGuards(PlatformPermissionGuard, MfaGuard)
  @RequirePlatformPermission('campaign.unpublish')
  @RequireMfa('campaign.unpublish')
  @ApiCookieAuth('renivetSession')
  async unpublish(@Param('campaignId') id: string, @Req() request: CampaignRequest, @Headers('If-Match') match?: string, @Headers('Idempotency-Key') key?: string) { return this.transition(id, 'UNPUBLISHED', match, request, key, 'campaign.unpublish'); }

  @Post('admin/campaigns/:campaignId/archive')
  @UseGuards(PlatformPermissionGuard, MfaGuard)
  @RequirePlatformPermission('campaign.archive')
  @RequireMfa('campaign.archive')
  @ApiCookieAuth('renivetSession')
  async archive(@Param('campaignId') id: string, @Req() request: CampaignRequest, @Headers('If-Match') match?: string, @Headers('Idempotency-Key') key?: string) { return this.transition(id, 'ARCHIVED', match, request, key, 'campaign.archive'); }

  private async transition(id: string, state: 'PUBLISHED' | 'UNPUBLISHED' | 'ARCHIVED', match: string | undefined, request: CampaignRequest, key: string | undefined, permission: string) {
    const version = Number((match ?? '').replace(/^W\//, '').replace(/^"|"$/g, '')); if (!Number.isSafeInteger(version) || version < 1) throw new Error('Invalid If-Match');
    return this.campaigns.transition(id, state, version, await this.actor(request, key, permission));
  }

  private async actor(request: CampaignRequest, key: string | undefined, action: string): Promise<CampaignActor> {
    if (!key || !KEY.test(key)) throw new Error('A valid idempotency key is required');
    const token = readSessionToken(request.headers.cookie); if (!token) throw new Error('Authentication is required');
    const session = await this.sessions.authenticate(token);
    const origins = this.config.get<string[]>('AUTH_ALLOWED_ORIGINS') ?? [];
    if (!csrfMatches(request.headers, origins, this.sessions.expectedCsrf(token))) throw new Error('CSRF validation failed');
    return { actorId: session.userId, requestId: request.id ?? `${action}:${key}`, idempotencyKey: key };
  }
}
