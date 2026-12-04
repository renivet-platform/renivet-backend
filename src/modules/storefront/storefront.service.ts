import { ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { Pool } from 'pg';
import { IdentityInfrastructure } from '../identity/identity-infrastructure';
import { CampaignService } from '../campaigns/campaign.service';
import { isPolicyPubliclyEffective, MAX_RECENT_PRODUCTS, MAX_RECENT_SEARCHES, normalizeSearchQuery, RETENTION_DAYS } from './recent-policy';

export interface PolicyInput { policyKey: string; version: number; title: string; body: string; validFrom: string; validTo?: string | null; }
export interface PolicyActor { actorId: string; requestId: string; }

@Injectable()
export class StorefrontService {
  constructor(private readonly infrastructure: IdentityInfrastructure, private readonly campaigns: CampaignService) {}

  async home(userId?: string | null) {
    const campaigns = await this.campaigns.home();
    const pool = this.requirePool();
    const related = await this.related(pool, null);
    const recent = userId ? await this.recent(pool, userId) : { products: [], searches: [], consent: 'UNKNOWN' };
    return { ...campaigns, relatedProducts: related, recent };
  }

  async listPolicies(now = new Date()) {
    const result = await this.requirePool().query(`SELECT policy_key,version,title,body,valid_from,valid_to,approved_at
      FROM commerce.policy_versions WHERE state='PUBLISHED' ORDER BY policy_key,version DESC`);
    const byKey = new Map<string, Record<string, unknown>>();
    for (const row of result.rows) {
      if (!byKey.has(row.policy_key) && isPolicyPubliclyEffective({ state: 'PUBLISHED', approved: Boolean(row.approved_at), validFrom: row.valid_from, validTo: row.valid_to }, now)) {
        byKey.set(row.policy_key, { policyKey: row.policy_key, version: Number(row.version), title: row.title, body: row.body, validFrom: row.valid_from, validTo: row.valid_to, approvedAt: row.approved_at });
      }
    }
    return { policies: [...byKey.values()] };
  }

  async adminPolicies() {
    const rows = (await this.requirePool().query(`SELECT id,policy_key,version,title,body,state,valid_from,valid_to,approved_by,approved_at,row_version,created_at,updated_at FROM commerce.policy_versions ORDER BY policy_key,version DESC`)).rows;
    return { policies: rows.map((row) => ({ id: row.id, policyKey: row.policy_key, version: Number(row.version), title: row.title, body: row.body, state: row.state, validFrom: row.valid_from, validTo: row.valid_to, approvedBy: row.approved_by, approvedAt: row.approved_at, rowVersion: Number(row.row_version), createdAt: row.created_at, updatedAt: row.updated_at })) };
  }

  async createPolicy(input: PolicyInput, actor: PolicyActor) {
    validatePolicyInput(input);
    const pool = this.requirePool();
    try {
      const row = (await pool.query(`INSERT INTO commerce.policy_versions(policy_key,version,title,body,valid_from,valid_to,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,row_version,state`, [input.policyKey, input.version, input.title.trim(), input.body.trim(), input.validFrom, input.validTo ?? null, actor.actorId])).rows[0];
      return { id: row.id, status: row.state, rowVersion: Number(row.row_version), requestId: actor.requestId };
    } catch (error) { throw mapPolicyDbError(error); }
  }

  async updatePolicy(id: string, input: Omit<PolicyInput, 'version' | 'policyKey'>, expectedVersion: number, actor: PolicyActor) {
    if (!isUuid(id) || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw new UnprocessableEntityException({ code: 'POLICY_INVALID', message: 'The policy request is invalid.' });
    validatePolicyInput({ ...input, policyKey: 'policy', version: 1 });
    const result = await this.requirePool().query(`UPDATE commerce.policy_versions SET title=$1,body=$2,valid_from=$3,valid_to=$4,row_version=row_version+1,updated_at=now() WHERE id=$5 AND row_version=$6 AND state='DRAFT' RETURNING row_version,state`, [input.title.trim(), input.body.trim(), input.validFrom, input.validTo ?? null, id, expectedVersion]);
    if (!result.rows[0]) throw new ConflictException({ code: 'POLICY_STALE_OR_IMMUTABLE', message: 'The policy changed or is no longer editable.' });
    return { id, status: result.rows[0].state, rowVersion: Number(result.rows[0].row_version), requestId: actor.requestId };
  }

  async transitionPolicy(id: string, state: 'APPROVED' | 'PUBLISHED' | 'ARCHIVED', expectedVersion: number, actor: PolicyActor) {
    if (!isUuid(id) || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw new UnprocessableEntityException({ code: 'POLICY_INVALID', message: 'The policy request is invalid.' });
    const client = await this.requirePool().connect();
    try {
      await client.query('BEGIN');
      const current = (await client.query(`SELECT state,valid_from,valid_to,approved_by,approved_at FROM commerce.policy_versions WHERE id=$1 AND row_version=$2 FOR UPDATE`, [id, expectedVersion])).rows[0];
      if (!current) throw new ConflictException({ code: 'POLICY_STALE', message: 'The policy changed; reload before retrying.' });
      if (state === 'APPROVED' && current.state !== 'DRAFT') throw new ConflictException({ code: 'POLICY_STATE_INVALID', message: 'Only drafts can be approved.' });
      if (state === 'PUBLISHED' && current.state !== 'APPROVED') throw new ConflictException({ code: 'POLICY_STATE_INVALID', message: 'Only approved policies can be published.' });
      if (state === 'PUBLISHED' && !current.valid_from) throw new UnprocessableEntityException({ code: 'POLICY_WINDOW_INVALID', message: 'A policy must have an effective start.' });
      const row = (await client.query(`UPDATE commerce.policy_versions SET state=$1,approved_by=CASE WHEN $1='APPROVED' THEN $2 ELSE approved_by END,approved_at=CASE WHEN $1='APPROVED' THEN now() ELSE approved_at END,row_version=row_version+1,updated_at=now() WHERE id=$3 AND row_version=$4 RETURNING row_version,state`, [state, actor.actorId, id, expectedVersion])).rows[0];
      await client.query('COMMIT');
      return { id, status: row.state, rowVersion: Number(row.row_version), requestId: actor.requestId };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  async personalization(userId: string) { return this.recent(this.requirePool(), userId); }

  async setConsent(userId: string, granted: boolean, version: string) {
    if (typeof version !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(version)) throw new UnprocessableEntityException({ code: 'CONSENT_INVALID', message: 'The consent request is invalid.' });
    const pool = this.requirePool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (granted) await client.query(`INSERT INTO commerce.customer_privacy_consents(user_id,personalization_state,consent_version,granted_at,withdrawn_at,updated_at) VALUES($1,'GRANTED',$2,now(),NULL,now()) ON CONFLICT(user_id) DO UPDATE SET personalization_state='GRANTED',consent_version=$2,granted_at=now(),withdrawn_at=NULL,updated_at=now()`, [userId, version]);
      else { await client.query(`INSERT INTO commerce.customer_privacy_consents(user_id,personalization_state,consent_version,granted_at,withdrawn_at,updated_at) VALUES($1,'WITHDRAWN',$2,NULL,now(),now()) ON CONFLICT(user_id) DO UPDATE SET personalization_state='WITHDRAWN',consent_version=$2,withdrawn_at=now(),updated_at=now()`, [userId, version]); await this.clearWithClient(client, userId); }
      await client.query('COMMIT');
      return { consent: granted ? 'GRANTED' : 'WITHDRAWN', collected: granted };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  async recordView(userId: string, productId: string) {
    if (!isUuid(productId)) throw new UnprocessableEntityException({ code: 'PRODUCT_INVALID', message: 'The product identifier is invalid.' });
    const pool = this.requirePool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const consent = await client.query(`SELECT 1 FROM commerce.customer_privacy_consents WHERE user_id=$1 AND personalization_state='GRANTED' FOR UPDATE`, [userId]);
      if (!consent.rows[0]) { await client.query('COMMIT'); return { collected: false }; }
      const product = await client.query(`SELECT 1 FROM catalogue.products p JOIN brands.brands b ON b.id=p.brand_id AND b.onboarding_state='approved' JOIN catalogue.categories c ON c.id=p.category_id AND c.active WHERE p.id=$1 AND p.publication_state='PUBLISHED'`, [productId]);
      if (!product.rows[0]) throw new NotFoundException({ code: 'PRODUCT_NOT_FOUND', message: 'The product is not available.' });
      await client.query(`INSERT INTO commerce.customer_recent_product_views(user_id,product_id,last_viewed_at) VALUES($1,$2,now()) ON CONFLICT(user_id,product_id) DO UPDATE SET last_viewed_at=now()`, [userId, productId]);
      await this.pruneWithClient(client, userId);
      await client.query('COMMIT');
      return { collected: true };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  async recordSearch(userId: string, value: unknown) {
    const query = normalizeSearchQuery(value); if (!query) throw new UnprocessableEntityException({ code: 'SEARCH_INVALID', message: 'The search query is invalid.' });
    const client = await this.requirePool().connect();
    try {
      await client.query('BEGIN');
      const consent = await client.query(`SELECT 1 FROM commerce.customer_privacy_consents WHERE user_id=$1 AND personalization_state='GRANTED' FOR UPDATE`, [userId]);
      if (!consent.rows[0]) { await client.query('COMMIT'); return { collected: false }; }
      await client.query(`INSERT INTO commerce.customer_recent_searches(user_id,query,searched_at) VALUES($1,$2,now())`, [userId, query]);
      await this.pruneWithClient(client, userId);
      await client.query('COMMIT');
      return { collected: true };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  async clearHistory(userId: string) { const client = await this.requirePool().connect(); try { await client.query('BEGIN'); await this.clearWithClient(client, userId); await client.query('COMMIT'); return { deleted: true }; } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); } }

  private async recent(pool: Pool, userId: string) {
    const consent = (await pool.query(`SELECT personalization_state FROM commerce.customer_privacy_consents WHERE user_id=$1`, [userId])).rows[0]?.personalization_state ?? 'UNKNOWN';
    if (consent !== 'GRANTED') return { consent, products: [], searches: [] };
    await pool.query(`DELETE FROM commerce.customer_recent_product_views WHERE user_id=$1 AND last_viewed_at < now() - interval '${RETENTION_DAYS} days'`, [userId]);
    await pool.query(`DELETE FROM commerce.customer_recent_searches WHERE user_id=$1 AND searched_at < now() - interval '${RETENTION_DAYS} days'`, [userId]);
    const products = (await pool.query(`SELECT p.id,p.title,p.category_id AS "categoryId",v.last_viewed_at AS "viewedAt" FROM commerce.customer_recent_product_views v JOIN catalogue.products p ON p.id=v.product_id JOIN brands.brands b ON b.id=p.brand_id AND b.onboarding_state='approved' JOIN catalogue.categories c ON c.id=p.category_id AND c.active WHERE v.user_id=$1 AND p.publication_state='PUBLISHED' AND p.qc_state='APPROVED' ORDER BY v.last_viewed_at DESC LIMIT $2`, [userId, MAX_RECENT_PRODUCTS])).rows;
    const searches = (await pool.query(`SELECT query,searched_at AS "searchedAt" FROM commerce.customer_recent_searches WHERE user_id=$1 ORDER BY searched_at DESC LIMIT $2`, [userId, MAX_RECENT_SEARCHES])).rows;
    return { consent, products, searches };
  }

  private async related(pool: Pool, categoryId: string | null) {
    // Product/category/brand joins are one-to-one here; avoiding DISTINCT keeps
    // PostgreSQL's ordering deterministic while remaining valid on empty catalogues.
    const rows = (await pool.query(`SELECT p.id,p.title,p.category_id AS "categoryId",b.display_name AS "brandName" FROM catalogue.products p JOIN brands.brands b ON b.id=p.brand_id AND b.onboarding_state='approved' JOIN catalogue.categories c ON c.id=p.category_id AND c.active WHERE p.publication_state='PUBLISHED' AND p.qc_state='APPROVED' AND ($1::uuid IS NULL OR p.category_id=$1) ORDER BY p.updated_at DESC,p.id DESC LIMIT 8`, [categoryId])).rows;
    return rows;
  }
  private async pruneWithClient(client: import('pg').PoolClient, userId: string) { await client.query(`DELETE FROM commerce.customer_recent_product_views WHERE user_id=$1 AND last_viewed_at < now() - interval '${RETENTION_DAYS} days'`, [userId]); await client.query(`DELETE FROM commerce.customer_recent_searches WHERE user_id=$1 AND searched_at < now() - interval '${RETENTION_DAYS} days'`, [userId]); await client.query(`DELETE FROM commerce.customer_recent_product_views WHERE user_id=$1 AND product_id IN (SELECT product_id FROM commerce.customer_recent_product_views WHERE user_id=$1 ORDER BY last_viewed_at DESC OFFSET $2)`, [userId, MAX_RECENT_PRODUCTS]); await client.query(`DELETE FROM commerce.customer_recent_searches WHERE user_id=$1 AND id IN (SELECT id FROM commerce.customer_recent_searches WHERE user_id=$1 ORDER BY searched_at DESC OFFSET $2)`, [userId, MAX_RECENT_SEARCHES]); }
  private async clearWithClient(client: import('pg').PoolClient, userId: string) { await client.query('DELETE FROM commerce.customer_recent_product_views WHERE user_id=$1', [userId]); await client.query('DELETE FROM commerce.customer_recent_searches WHERE user_id=$1', [userId]); }
  private requirePool(): Pool { if (!this.infrastructure.pool) throw new Error('Storefront database is unavailable'); return this.infrastructure.pool; }
}

function isUuid(value: string): boolean { return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value); }
function validatePolicyInput(input: PolicyInput): void { if (!/^[a-z][a-z0-9_-]{1,63}$/.test(input.policyKey) || !Number.isSafeInteger(input.version) || input.version < 1 || typeof input.title !== 'string' || input.title.trim().length < 1 || input.title.trim().length > 200 || typeof input.body !== 'string' || input.body.trim().length < 1 || input.body.length > 200000 || !input.validFrom || Number.isNaN(Date.parse(input.validFrom)) || (input.validTo != null && Number.isNaN(Date.parse(input.validTo)))) throw new UnprocessableEntityException({ code: 'POLICY_INVALID', message: 'The policy request is invalid.' }); }
function mapPolicyDbError(error: unknown): Error { const code = (error as { code?: string })?.code; if (code === '23505') return new ConflictException({ code: 'POLICY_VERSION_EXISTS', message: 'That policy version already exists.' }); if (code === '23503') return new NotFoundException({ code: 'POLICY_ACTOR_NOT_FOUND', message: 'The policy actor is unavailable.' }); return error instanceof Error ? error : new Error('Policy operation failed'); }

