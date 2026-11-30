import { ConflictException, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { Pool } from 'pg';
import { IdentityInfrastructure } from '../identity/identity-infrastructure';
import { isPublicCampaignEligible } from './campaign-eligibility';
import { prepareCampaignImage } from './campaign-image';
import type { MediaScannerPort } from '../media/media-ports';

export interface CampaignInput { title: string; description: string; assetId: string; categoryId?: string | null; priority: number; validFrom?: string | null; validTo?: string | null; }
export interface CampaignActor { actorId: string; requestId: string; idempotencyKey: string; }

@Injectable()
export class CampaignService {
  constructor(private readonly infrastructure: IdentityInfrastructure, private readonly scanner: MediaScannerPort) {}

  async home(now = new Date()) {
    const pool = this.requirePool();
    const result = await pool.query(`SELECT c.id,c.title,c.description,c.priority,c.valid_from,c.valid_to,m.id AS asset_id
      FROM commerce.campaigns c JOIN commerce.campaign_media m ON m.id=c.asset_id
      LEFT JOIN catalogue.categories cat ON cat.id=c.category_id
      WHERE c.state='PUBLISHED' AND m.scan_state='CLEAN' AND m.rights_state IN ('ATTESTED','REVIEWED')
        AND (c.category_id IS NULL OR cat.active=true) ORDER BY c.priority DESC,c.created_at DESC`);
    return { campaigns: result.rows.filter((row) => isPublicCampaignEligible({ state: 'PUBLISHED', validFrom: row.valid_from?.toISOString() ?? null, validTo: row.valid_to?.toISOString() ?? null, mediaApproved: true, categoryEligible: true }, now)).map(this.publicRow) };
  }

  async list() {
    const rows = (await this.requirePool().query(`SELECT c.*,m.scan_state,m.rights_state FROM commerce.campaigns c JOIN commerce.campaign_media m ON m.id=c.asset_id ORDER BY c.updated_at DESC`)).rows;
    return { campaigns: rows.map(this.adminRow) };
  }

  async uploadImage(bytes: Buffer, actor: CampaignActor) {
    const prepared = await prepareCampaignImage(bytes, this.scanner);
    const pool = this.requirePool();
    const result = await pool.query(`INSERT INTO commerce.campaign_media(storage_key,sha256,image_bytes,mime_type,width,height,scan_state,rights_state,uploaded_by)
      VALUES ($1,$2,$3,$4,$5,$6,'CLEAN','ATTESTED',$7) RETURNING id`, [`campaigns/${actor.actorId}/${actor.requestId.replace(/[^A-Za-z0-9_-]/g, '_')}.webp`, prepared.sha256, prepared.bytes, prepared.mimeType, prepared.width, prepared.height, actor.actorId]);
    return { id: result.rows[0].id, status: 'READY' };
  }

  async create(input: CampaignInput, actor: CampaignActor) {
    validateInput(input);
    const pool = this.requirePool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const row = (await client.query(`INSERT INTO commerce.campaigns(title,description,category_id,asset_id,priority,valid_from,valid_to,created_by,updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) RETURNING id,row_version,state`, [input.title.trim(), input.description.trim(), input.categoryId ?? null, input.assetId, input.priority, input.validFrom ?? null, input.validTo ?? null, actor.actorId])).rows[0];
      await client.query(`INSERT INTO commerce.campaign_audit_events(campaign_id,actor_id,action,row_version,request_id) VALUES ($1,$2,'CREATED',$3,$4)`, [row.id, actor.actorId, row.row_version, actor.requestId]);
      await client.query('COMMIT');
      return { id: row.id, status: row.state, rowVersion: Number(row.row_version), requestId: actor.requestId };
    } catch (error) { await client.query('ROLLBACK'); throw mapDbError(error); } finally { client.release(); }
  }

  async update(id: string, input: CampaignInput, expectedVersion: number, actor: CampaignActor) {
    validateInput(input);
    const client = await this.requirePool().connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(`UPDATE commerce.campaigns SET title=$1,description=$2,category_id=$3,asset_id=$4,priority=$5,valid_from=$6,valid_to=$7,updated_by=$8,updated_at=now(),row_version=row_version+1
        WHERE id=$9 AND row_version=$10 AND state <> 'ARCHIVED' RETURNING row_version,state`, [input.title.trim(), input.description.trim(), input.categoryId ?? null, input.assetId, input.priority, input.validFrom ?? null, input.validTo ?? null, actor.actorId, id, expectedVersion]);
      if (result.rowCount !== 1) throw new ConflictException({ code: 'CAMPAIGN_STALE', message: 'The campaign changed; reload before updating.' });
      const row = result.rows[0];
      await client.query(`INSERT INTO commerce.campaign_audit_events(campaign_id,actor_id,action,row_version,request_id) VALUES ($1,$2,'UPDATED',$3,$4)`, [id, actor.actorId, row.row_version, actor.requestId]);
      await client.query('COMMIT');
      return { id, status: row.state, rowVersion: Number(row.row_version), requestId: actor.requestId };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  async transition(id: string, state: 'PUBLISHED' | 'UNPUBLISHED' | 'ARCHIVED', expectedVersion: number, actor: CampaignActor) {
    const action = state;
    const client = await this.requirePool().connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(`UPDATE commerce.campaigns c SET state=$1,updated_by=$2,updated_at=now(),row_version=row_version+1
        WHERE c.id=$3 AND c.row_version=$4 AND c.state <> 'ARCHIVED'
          AND ($1 <> 'PUBLISHED' OR (SELECT m.scan_state='CLEAN' AND m.rights_state IN ('ATTESTED','REVIEWED') FROM commerce.campaign_media m WHERE m.id=c.asset_id))
        RETURNING c.row_version,c.state`, [state, actor.actorId, id, expectedVersion]);
      if (result.rowCount !== 1) throw new ConflictException({ code: state === 'PUBLISHED' ? 'CAMPAIGN_NOT_PUBLISHABLE' : 'CAMPAIGN_STALE', message: 'The campaign is unavailable or changed; reload before retrying.' });
      const row = result.rows[0];
      await client.query(`INSERT INTO commerce.campaign_audit_events(campaign_id,actor_id,action,row_version,request_id) VALUES ($1,$2,$3,$4,$5)`, [id, actor.actorId, action, row.row_version, actor.requestId]);
      await client.query('COMMIT');
      return { id, status: row.state, rowVersion: Number(row.row_version), requestId: actor.requestId };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }

  async image(id: string) {
    const result = await this.requirePool().query(`SELECT m.image_bytes,m.mime_type FROM commerce.campaign_media m JOIN commerce.campaigns c ON c.asset_id=m.id WHERE c.id=$1 AND c.state='PUBLISHED' AND m.scan_state='CLEAN' AND m.rights_state IN ('ATTESTED','REVIEWED')`, [id]);
    if (result.rowCount !== 1 || !result.rows[0].image_bytes) throw new NotFoundException({ code: 'CAMPAIGN_NOT_FOUND', message: 'Campaign image not found.' });
    return { bytes: result.rows[0].image_bytes as Buffer, mimeType: result.rows[0].mime_type as string };
  }

  private requirePool(): Pool { if (!this.infrastructure.pool) throw new Error('Campaign database is unavailable'); return this.infrastructure.pool; }
  private publicRow(row: CampaignRow) { return { id: row.id, title: row.title, description: row.description, priority: row.priority, imageUrl: `/api/w2/storefront/campaigns/${row.id}/image` }; }
  private adminRow(row: CampaignRow) { return { id: row.id, title: row.title, description: row.description, state: row.state, priority: row.priority, validFrom: row.valid_from, validTo: row.valid_to, rowVersion: Number(row.row_version), assetId: row.asset_id, scanState: row.scan_state, rightsState: row.rights_state }; }
}

interface CampaignRow { id: string; title: string; description: string; state: string; priority: number; valid_from: Date | null; valid_to: Date | null; row_version: number | string; asset_id: string; scan_state?: string; rights_state?: string; }

function validateInput(input: CampaignInput): void {
  if (!input || typeof input.title !== 'string' || input.title.trim().length < 1 || input.title.trim().length > 200 || typeof input.description !== 'string' || input.description.trim().length < 1 || input.description.trim().length > 4000 || typeof input.assetId !== 'string' || !/^[0-9a-f-]{36}$/i.test(input.assetId) || !Number.isSafeInteger(input.priority)) throw new UnprocessableEntityException({ code: 'CAMPAIGN_INVALID', message: 'The campaign request is invalid.' });
  if (input.validFrom && Number.isNaN(Date.parse(input.validFrom))) throw new UnprocessableEntityException({ code: 'CAMPAIGN_INVALID', message: 'The campaign request is invalid.' });
  if (input.validTo && Number.isNaN(Date.parse(input.validTo))) throw new UnprocessableEntityException({ code: 'CAMPAIGN_INVALID', message: 'The campaign request is invalid.' });
}
function mapDbError(error: unknown): Error { const code = (error as { code?: string })?.code; if (code === '23503') return new NotFoundException({ code: 'CAMPAIGN_REFERENCE_NOT_FOUND', message: 'The campaign reference is not available.' }); if (code === '23514') return new UnprocessableEntityException({ code: 'CAMPAIGN_INVALID', message: 'The campaign request is invalid.' }); return error instanceof Error ? error : new Error('Campaign database operation failed'); }
