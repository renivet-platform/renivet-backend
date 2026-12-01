import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IdentityInfrastructure } from '../identity/identity-infrastructure';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SORTS = new Set(['newest', 'price_asc', 'price_desc', 'title']);
const clean = (value: unknown, max: number) => typeof value === 'string' ? value.trim().slice(0, max) : '';
type SearchCursor = { sort: string; value: string | number | null; id: string };
function encodeCursor(sort: string, value: unknown, id: string): string { return Buffer.from(JSON.stringify({ sort, value: value == null ? null : String(value), id }), 'utf8').toString('base64url'); }
function decodeCursor(raw: string, sort: string): SearchCursor | null {
  try {
    if (raw.length > 512) return null;
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<SearchCursor>;
    if (parsed.sort !== sort || typeof parsed.id !== 'string' || !UUID.test(parsed.id) || (parsed.value !== null && typeof parsed.value !== 'string' && typeof parsed.value !== 'number')) return null;
    return { sort, value: parsed.value ?? null, id: parsed.id };
  } catch { return null; }
}

@Injectable()
export class StorefrontCatalogService {
  constructor(private readonly infrastructure: IdentityInfrastructure, private readonly config: ConfigService) {}

  async categories() {
    return this.query(async pool => ({ categories: (await pool.query(`SELECT id,code,name,parent_id AS "parentId",active FROM catalogue.categories WHERE active=true ORDER BY parent_id NULLS FIRST,code,id`)).rows }));
  }

  async search(input: { q?: string; categoryId?: string; brandId?: string; size?: string; colour?: string; color?: string; minPrice?: string; maxPrice?: string; sustainability?: string; sort?: string; limit?: string; cursor?: string }) {
    const q = clean(input.q, 120); const size = clean(input.size, 64); const colour = clean(input.colour ?? input.color, 64);
    if (input.categoryId && !UUID.test(input.categoryId)) throw new BadRequestException({ code: 'SEARCH_FILTER_INVALID', message: 'The catalogue filter is invalid.' });
    if (input.brandId && !UUID.test(input.brandId)) throw new BadRequestException({ code: 'SEARCH_FILTER_INVALID', message: 'The catalogue filter is invalid.' });
    const limit = input.limit === undefined ? 24 : Number(input.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 48) throw new BadRequestException({ code: 'SEARCH_LIMIT_INVALID', message: 'The catalogue page size is invalid.' });
    const minPrice = input.minPrice === undefined || input.minPrice === '' ? null : Number(input.minPrice);
    const maxPrice = input.maxPrice === undefined || input.maxPrice === '' ? null : Number(input.maxPrice);
    if ((minPrice !== null && (!Number.isSafeInteger(minPrice) || minPrice < 0)) || (maxPrice !== null && (!Number.isSafeInteger(maxPrice) || maxPrice < 0)) || (minPrice !== null && maxPrice !== null && minPrice > maxPrice)) throw new BadRequestException({ code: 'SEARCH_PRICE_INVALID', message: 'The catalogue price filter is invalid.' });
    const sort = input.sort && SORTS.has(input.sort) ? input.sort : 'newest';
    if (input.sort && !SORTS.has(input.sort)) throw new BadRequestException({ code: 'SEARCH_SORT_INVALID', message: 'The catalogue sort is invalid.' });
    const cursor = input.cursor ? decodeCursor(input.cursor, sort) : null;
    if (input.cursor && !cursor) throw new BadRequestException({ code: 'SEARCH_CURSOR_INVALID', message: 'The catalogue cursor is invalid.' });
    return this.query(async pool => {
      const params: unknown[] = [q, input.categoryId ?? null, input.brandId ?? null, size || null, colour || null, minPrice, maxPrice, input.sustainability === 'verified'];
      const order = sort === 'price_asc' ? 'price_minor ASC NULLS LAST,id ASC' : sort === 'price_desc' ? 'price_minor DESC NULLS LAST,id ASC' : sort === 'title' ? 'title ASC,id ASC' : 'updated_at DESC,id DESC';
      const cursorParams = cursor ? [cursor.value, cursor.id] : [null, null];
      const cursorPredicate = sort === 'price_asc' ? '($9::bigint IS NULL OR price_minor > $9 OR (price_minor = $9 AND id > $10))' : sort === 'price_desc' ? '($9::bigint IS NULL OR price_minor < $9 OR (price_minor = $9 AND id > $10))' : sort === 'title' ? '($9::text IS NULL OR title > $9 OR (title = $9 AND id > $10))' : '($9::timestamptz IS NULL OR updated_at < $9 OR (updated_at = $9 AND id < $10))';
      params.push(...cursorParams, limit + 1);
      const rows = (await pool.query(`WITH listing AS (SELECT DISTINCT ON (p.id) p.id,p.brand_id AS "brandId",b.display_name AS "brandName",p.category_id AS "categoryId",p.title,p.style_code AS "styleCode",p.publication_version AS "publicationVersion",p.updated_at, v.id AS "defaultVariantId",v.sku AS "defaultSku",vp.amount_minor AS price_minor,vp.mrp_minor AS mrp_minor,vp.currency,EXISTS (SELECT 1 FROM catalogue.sustainability_claims sc JOIN catalogue.claim_evidence ce ON ce.claim_id=sc.id AND ce.brand_id=sc.brand_id AND ce.product_id=sc.product_id WHERE sc.product_id=p.id AND sc.brand_id=p.brand_id AND sc.claim_state='VERIFIED' AND sc.expires_at>now() AND ce.evidence_state='ACCEPTED' AND (ce.document_expires_at IS NULL OR ce.document_expires_at>now())) AS "hasVerifiedSustainability"
        FROM catalogue.products p JOIN brands.brands b ON b.id=p.brand_id AND b.onboarding_state='approved' JOIN catalogue.categories c ON c.id=p.category_id AND c.active
        JOIN catalogue.product_variants v ON v.product_id=p.id AND v.brand_id=p.brand_id AND v.variant_state='ACTIVE'
        LEFT JOIN LATERAL (SELECT amount_minor,mrp_minor,currency FROM catalogue.variant_prices WHERE variant_id=v.id AND brand_id=v.brand_id AND price_state='APPROVED' AND valid_from<=now() AND (valid_to IS NULL OR valid_to>now()) ORDER BY valid_from DESC,id DESC LIMIT 1) vp ON true
        WHERE p.publication_state='PUBLISHED' AND p.qc_state='APPROVED' AND ($1='' OR to_tsvector('simple',coalesce(p.title,'')||' '||coalesce(p.description,'')||' '||coalesce(p.style_code,'')) @@ plainto_tsquery('simple',$1)) AND ($2::uuid IS NULL OR p.category_id=$2) AND ($3::uuid IS NULL OR p.brand_id=$3)
          AND (($4::text IS NULL AND $5::text IS NULL AND $6::bigint IS NULL AND $7::bigint IS NULL) OR EXISTS (SELECT 1 FROM catalogue.product_variants vf LEFT JOIN LATERAL (SELECT amount_minor FROM catalogue.variant_prices WHERE variant_id=vf.id AND brand_id=vf.brand_id AND price_state='APPROVED' AND valid_from<=now() AND (valid_to IS NULL OR valid_to>now()) ORDER BY valid_from DESC,id DESC LIMIT 1) vfp ON true WHERE vf.product_id=p.id AND vf.brand_id=p.brand_id AND vf.variant_state='ACTIVE' AND ($4::text IS NULL OR lower(coalesce(vf.options->>'size',''))=lower($4)) AND ($5::text IS NULL OR lower(coalesce(vf.options->>'colour',vf.options->>'color',''))=lower($5)) AND ($6::bigint IS NULL OR vfp.amount_minor >= $6) AND ($7::bigint IS NULL OR vfp.amount_minor <= $7)))
          AND ($8=false OR EXISTS (SELECT 1 FROM catalogue.sustainability_claims sv JOIN catalogue.claim_evidence se ON se.claim_id=sv.id AND se.brand_id=sv.brand_id AND se.product_id=sv.product_id WHERE sv.product_id=p.id AND sv.brand_id=p.brand_id AND sv.claim_state='VERIFIED' AND sv.expires_at>now() AND se.evidence_state='ACCEPTED' AND (se.document_expires_at IS NULL OR se.document_expires_at>now()))) ORDER BY p.id,${order}) SELECT * FROM listing WHERE ${cursorPredicate} ORDER BY ${order} LIMIT $11`, params)).rows;
      const items = rows.slice(0, limit).map(row => ({ ...row, priceMinor: row.price_minor, mrpMinor: row.mrp_minor, price: row.price_minor == null ? null : { amountMinor: row.price_minor, amountPaise: row.price_minor, mrpMinor: row.mrp_minor, currency: row.currency ?? 'INR' } }));
      const suggestions = items.length || !q ? [] : (await pool.query(`SELECT DISTINCT p.title FROM catalogue.products p JOIN brands.brands b ON b.id=p.brand_id AND b.onboarding_state='approved' JOIN catalogue.categories c ON c.id=p.category_id AND c.active WHERE p.publication_state='PUBLISHED' AND p.qc_state='APPROVED' AND p.title ILIKE $1 ORDER BY p.title LIMIT 3`, [`%${q.slice(0, 40)}%`])).rows.map(row => row.title);
      const last = items[items.length - 1];
      const nextCursor = rows.length > limit && last ? encodeCursor(sort, sort === 'price_asc' || sort === 'price_desc' ? last.price_minor : sort === 'title' ? last.title : last.updated_at, last.id) : null;
      return { items, suggestions, nextCursor, indexedAt: new Date().toISOString(), source: 'postgres_authoritative' };
    });
  }

  async product(productId: string, variantId?: string) {
    if (!UUID.test(productId)) throw new BadRequestException({ code: 'PRODUCT_ID_INVALID', message: 'The product identifier is invalid.' });
    if (variantId !== undefined && !UUID.test(variantId)) throw new BadRequestException({ code: 'VARIANT_ID_INVALID', message: 'The variant identifier is invalid.' });
    return this.query(async pool => {
      const product = (await pool.query(`SELECT p.id,p.brand_id AS "brandId",b.display_name AS "brandName",p.category_id AS "categoryId",p.title,p.description,p.style_code AS "styleCode",p.publication_version AS "publicationVersion" FROM catalogue.products p JOIN brands.brands b ON b.id=p.brand_id AND b.onboarding_state='approved' JOIN catalogue.categories c ON c.id=p.category_id AND c.active WHERE p.id=$1 AND p.publication_state='PUBLISHED' AND p.qc_state='APPROVED'`, [productId])).rows[0];
      if (!product) throw new BadRequestException({ code: 'PRODUCT_NOT_FOUND', message: 'The product is unavailable.' });
      const variants = (await pool.query(`SELECT v.id,v.sku,v.options,v.weight_g AS "weightG",vp.amount_minor AS "amountMinor",vp.mrp_minor AS "mrpMinor",vp.currency FROM catalogue.product_variants v LEFT JOIN LATERAL (SELECT amount_minor,mrp_minor,currency FROM catalogue.variant_prices WHERE variant_id=v.id AND brand_id=v.brand_id AND price_state='APPROVED' AND valid_from<=now() AND (valid_to IS NULL OR valid_to>now()) ORDER BY valid_from DESC,id DESC LIMIT 1) vp ON true WHERE v.product_id=$1 AND v.variant_state='ACTIVE' ORDER BY v.id`, [productId])).rows.map(row => ({ ...row, label: row.sku, price: row.amountMinor == null ? null : { amountMinor: row.amountMinor, amountPaise: row.amountMinor, mrpMinor: row.mrpMinor, currency: row.currency ?? 'INR' } }));
      if (variantId && !variants.some(variant => variant.id === variantId)) throw new BadRequestException({ code: 'VARIANT_NOT_BUYABLE', message: 'The selected variant is not available for this product.' });
      const mediaBase = clean(this.config.get<string>('PUBLIC_MEDIA_BASE_URL'), 512);
      let mediaBaseUrl: URL | null = null; try { if (mediaBase) { const parsed = new URL(mediaBase); if (parsed.protocol === 'https:') mediaBaseUrl = parsed; } } catch { mediaBaseUrl = null; }
      const media = (await pool.query(`SELECT pm.id,pm.variant_id AS "variantId",pm.display_role AS "displayRole",pm.display_order AS "displayOrder",pm.alt_text AS "altText",d.storage_key AS "previewStorageKey" FROM media.product_media pm JOIN media.media_assets ma ON ma.id=pm.media_asset_id AND ma.brand_id=pm.brand_id LEFT JOIN media.media_derivatives d ON d.media_asset_id=ma.id AND d.brand_id=ma.brand_id AND d.derivative_kind='PREVIEW' WHERE pm.product_id=$1 AND pm.detached_at IS NULL AND ma.scan_state='CLEAN' AND ma.derivative_state='READY' AND ma.rights_state IN ('ATTESTED','REVIEWED') ORDER BY pm.display_order,pm.id`, [productId])).rows.map(row => ({ id: row.id, variantId: row.variantId, displayRole: row.displayRole, displayOrder: row.displayOrder, altText: row.altText, url: mediaBaseUrl && row.previewStorageKey ? new URL(row.previewStorageKey.replace(/^\/+/, ''), mediaBaseUrl).toString() : null }));
      const claims = (await pool.query(`SELECT sc.id,sc.claim_code AS "claimCode",sc.claim_text AS "claimText",sc.expires_at AS "expiresAt" FROM catalogue.sustainability_claims sc WHERE sc.product_id=$1 AND sc.claim_state='VERIFIED' AND sc.expires_at>now() AND EXISTS (SELECT 1 FROM catalogue.claim_evidence ce WHERE ce.claim_id=sc.id AND ce.brand_id=sc.brand_id AND ce.product_id=sc.product_id AND ce.evidence_state='ACCEPTED' AND (ce.document_expires_at IS NULL OR ce.document_expires_at>now())) ORDER BY sc.id`, [productId])).rows;
      return { ...product, variants, media, claims, serviceability: { state: 'UNAVAILABLE', message: 'Delivery availability will appear when the serviceability API is available.' } };
    });
  }

  private async query<T>(operation: (pool: import('pg').Pool) => Promise<T>): Promise<T> { if (!this.infrastructure.pool) throw new ServiceUnavailableException({ code: 'CATALOG_UNAVAILABLE', message: 'The catalogue is temporarily unavailable.' }); try { return await operation(this.infrastructure.pool); } catch (error) { const code = (error as { code?: string })?.code; if (code?.startsWith('08') || ['ECONNREFUSED','ETIMEDOUT','57P01'].includes(code ?? '')) throw new ServiceUnavailableException({ code: 'CATALOG_UNAVAILABLE', message: 'The catalogue is temporarily unavailable.' }); throw error; } }
}
