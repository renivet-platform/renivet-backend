import { Body, Controller, Delete, Get, Headers, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { ApiCookieAuth, ApiExtension, ApiHeader, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { PlatformPermissionGuard, RequirePlatformPermission } from '../access/platform-permission.guard';
import { MfaGuard, RequireMfa } from '../../common/guards/require-mfa';
import { csrfMatches, readSessionToken, SessionService } from '../identity/session.service';
import { PolicyActor, PolicyInput, StorefrontService } from './storefront.service';

interface RequestLike { id?: string; headers: Record<string, string | string[] | undefined>; platformPermission?: { userId: string; permission: string }; }
const KEY = /^[A-Za-z0-9._:-]{1,128}$/;

@ApiTags('Storefront')
@ApiExtension('x-renivet-implementation-wave', 'W3')
@Controller()
export class StorefrontController {
  constructor(private readonly storefront: StorefrontService, private readonly sessions: SessionService, private readonly config: ConfigService) {}

  @Get('storefront/home')
  @ApiOperation({ operationId: 'getHome', summary: 'Read eligible campaigns, related products and consent-scoped recent items' })
  async home(@Req() request: RequestLike) { return this.storefront.home(await this.optionalUser(request)); }

  @Get('storefront/policies')
  @ApiOperation({ operationId: 'listPolicies', summary: 'List only approved and effective public policy versions' })
  async policies() { return this.storefront.listPolicies(); }

  @Get('storefront/personalization')
  @ApiCookieAuth('renivetSession')
  @ApiOperation({ operationId: 'getPersonalization', summary: 'Read the authenticated account recent history and consent state' })
  async personalization(@Req() request: RequestLike) { return this.storefront.personalization(await this.requireUser(request)); }

  @Post('storefront/personalization/consent')
  @ApiCookieAuth('renivetSession')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({ operationId: 'setPersonalizationConsent', summary: 'Grant or withdraw personalized recent-history collection' })
  async consent(@Body() body: { granted?: boolean; consentVersion?: string }, @Req() request: RequestLike, @Headers('Idempotency-Key') key?: string) {
    await this.mutation(request, key); if (typeof body?.granted !== 'boolean') throw new Error('Invalid consent'); return this.storefront.setConsent(await this.requireUser(request), body.granted, body.consentVersion ?? 'REN2-147-v1');
  }

  @Delete('storefront/personalization')
  @ApiCookieAuth('renivetSession')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({ operationId: 'withdrawPersonalizationConsent', summary: 'Withdraw consent and delete account personalization history' })
  async withdraw(@Req() request: RequestLike, @Headers('Idempotency-Key') key?: string) { await this.mutation(request, key); return this.storefront.setConsent(await this.requireUser(request), false, 'REN2-147-v1'); }

  @Post('storefront/recent/views')
  @ApiCookieAuth('renivetSession')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({ operationId: 'recordRecentView', summary: 'Record a consented account-scoped published product view' })
  async view(@Body() body: { productId?: string }, @Req() request: RequestLike, @Headers('Idempotency-Key') key?: string) { await this.mutation(request, key); return this.storefront.recordView(await this.requireUser(request), body?.productId ?? ''); }

  @Post('storefront/recent/searches')
  @ApiCookieAuth('renivetSession')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({ operationId: 'recordRecentSearch', summary: 'Record a consented account-scoped recent search' })
  async search(@Body() body: { query?: string }, @Req() request: RequestLike, @Headers('Idempotency-Key') key?: string) { await this.mutation(request, key); return this.storefront.recordSearch(await this.requireUser(request), body?.query); }

  @Delete('storefront/recent')
  @ApiCookieAuth('renivetSession')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({ operationId: 'clearRecentHistory', summary: 'Delete the authenticated account recent history' })
  async clear(@Req() request: RequestLike, @Headers('Idempotency-Key') key?: string) { await this.mutation(request, key); return this.storefront.clearHistory(await this.requireUser(request)); }

  @Get('admin/policies')
  @UseGuards(PlatformPermissionGuard)
  @RequirePlatformPermission('policy.view')
  @ApiCookieAuth('renivetSession')
  @ApiExtension('x-renivet-permission', 'policy.view')
  @ApiOperation({ operationId: 'listPolicyDrafts', summary: 'List policy drafts and immutable versions' })
  async adminList() { return this.storefront.adminPolicies(); }

  @Post('admin/policies')
  @UseGuards(PlatformPermissionGuard, MfaGuard)
  @RequirePlatformPermission('policy.create')
  @RequireMfa('policy.create')
  @ApiCookieAuth('renivetSession')
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiExtension('x-renivet-permission', 'policy.create')
  @ApiOperation({ operationId: 'createPolicyDraft', summary: 'Create an editable policy draft' })
  async create(@Body() body: PolicyInput, @Req() request: RequestLike, @Headers('Idempotency-Key') key?: string) { return this.storefront.createPolicy(body, await this.actor(request, key)); }

  @Patch('admin/policies/:policyId')
  @UseGuards(PlatformPermissionGuard, MfaGuard)
  @RequirePlatformPermission('policy.update')
  @RequireMfa('policy.update')
  @ApiCookieAuth('renivetSession')
  @ApiParam({ name: 'policyId', format: 'uuid' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiHeader({ name: 'If-Match', required: true })
  @ApiExtension('x-renivet-permission', 'policy.update')
  @ApiOperation({ operationId: 'updatePolicyDraft', summary: 'Edit a draft policy with compare-and-swap' })
  async update(@Param('policyId') id: string, @Body() body: Omit<PolicyInput, 'version' | 'policyKey'>, @Req() request: RequestLike, @Headers('If-Match') match?: string, @Headers('Idempotency-Key') key?: string) { return this.storefront.updatePolicy(id, body, parseVersion(match), await this.actor(request, key)); }

  @Get('admin/policies/:policyId/preview')
  @UseGuards(PlatformPermissionGuard)
  @RequirePlatformPermission('policy.preview')
  @ApiCookieAuth('renivetSession')
  @ApiParam({ name: 'policyId', format: 'uuid' })
  @ApiExtension('x-renivet-permission', 'policy.preview')
  @ApiOperation({ operationId: 'previewPolicyDraft', summary: 'Preview a policy draft without publishing it' })
  async preview(@Param('policyId') id: string) { const value = await this.storefront.adminPolicies(); const policy = value.policies.find((item) => item.id === id); if (!policy) throw new Error('Policy not found'); return { policy, preview: true }; }

  @Post('admin/policies/:policyId/approve')
  @UseGuards(PlatformPermissionGuard, MfaGuard)
  @RequirePlatformPermission('policy.approve')
  @RequireMfa('policy.approve')
  @ApiCookieAuth('renivetSession')
  @ApiParam({ name: 'policyId', format: 'uuid' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiHeader({ name: 'If-Match', required: true })
  @ApiExtension('x-renivet-permission', 'policy.approve')
  @ApiOperation({ operationId: 'approvePolicy', summary: 'Approve a draft policy version' })
  async approve(@Param('policyId') id: string, @Req() request: RequestLike, @Headers('If-Match') match?: string, @Headers('Idempotency-Key') key?: string) { return this.storefront.transitionPolicy(id, 'APPROVED', parseVersion(match), await this.actor(request, key)); }

  @Post('admin/policies/:policyId/publish')
  @UseGuards(PlatformPermissionGuard, MfaGuard)
  @RequirePlatformPermission('policy.publish')
  @RequireMfa('policy.publish')
  @ApiCookieAuth('renivetSession')
  @ApiParam({ name: 'policyId', format: 'uuid' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiHeader({ name: 'If-Match', required: true })
  @ApiExtension('x-renivet-permission', 'policy.publish')
  @ApiOperation({ operationId: 'publishPolicy', summary: 'Publish an approved policy version' })
  async publish(@Param('policyId') id: string, @Req() request: RequestLike, @Headers('If-Match') match?: string, @Headers('Idempotency-Key') key?: string) { return this.storefront.transitionPolicy(id, 'PUBLISHED', parseVersion(match), await this.actor(request, key)); }

  @Post('admin/policies/:policyId/archive')
  @UseGuards(PlatformPermissionGuard, MfaGuard)
  @RequirePlatformPermission('policy.archive')
  @RequireMfa('policy.archive')
  @ApiCookieAuth('renivetSession')
  @ApiParam({ name: 'policyId', format: 'uuid' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiHeader({ name: 'If-Match', required: true })
  @ApiExtension('x-renivet-permission', 'policy.archive')
  @ApiOperation({ operationId: 'archivePolicy', summary: 'Archive a policy version' })
  async archive(@Param('policyId') id: string, @Req() request: RequestLike, @Headers('If-Match') match?: string, @Headers('Idempotency-Key') key?: string) { return this.storefront.transitionPolicy(id, 'ARCHIVED', parseVersion(match), await this.actor(request, key)); }

  private async optionalUser(request: RequestLike): Promise<string | null> { const token = readSessionToken(request.headers.cookie); if (!token) return null; try { return (await this.sessions.authenticate(token)).userId; } catch { return null; } }
  private async requireUser(request: RequestLike): Promise<string> { const value = await this.optionalUser(request); if (!value) throw new Error('Authentication is required'); return value; }
  private async mutation(request: RequestLike, key?: string) { if (!key || !KEY.test(key)) throw new Error('A valid idempotency key is required'); const token = readSessionToken(request.headers.cookie); if (!token) throw new Error('Authentication is required'); const origins = this.config.get<string[]>('AUTH_ALLOWED_ORIGINS') ?? []; if (!csrfMatches(request.headers, origins, this.sessions.expectedCsrf(token))) throw new Error('CSRF validation failed'); }
  private async actor(request: RequestLike, key?: string): Promise<PolicyActor> { await this.mutation(request, key); const token = readSessionToken(request.headers.cookie)!; const session = await this.sessions.authenticate(token); return { actorId: session.userId, requestId: request.id ?? `policy:${key}` }; }
}
function parseVersion(match?: string): number { const value = Number((match ?? '').replace(/^W\//, '').replace(/^"|"$/g, '')); if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid If-Match'); return value; }
