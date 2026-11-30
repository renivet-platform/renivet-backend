import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { IdentityInfrastructure } from '../identity/identity-infrastructure';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Injectable()
export class StorefrontCatalogService {
  constructor(private readonly infrastructure: IdentityInfrastructure) {}

  async categories() {
    return this.query(async pool => ({ categories: (await pool.query(`SELECT id,code,name,parent_id AS "parentId",active FROM catalogue.categories WHERE active=true ORDER BY parent_id NULLS FIRST,code,id`)).rows }));
  }

  async search(input: { q?: string; categoryId?: string; brandId?: string; limit?: string; cursor?: string }) {
    const q = typeof input.q === 'string' ? input.q.trim().slice(0, 120) : '';
    if (input.categoryId && !UUID.test(input.categoryId)) throw new BadRequestException({ code: 'SEARCH_FILTER_INVALID', message: 'The catalogue filter is invalid.' });
    if (input.brandId && !UUID.test(input.brandId)) throw new BadRequestException({ code: 'SEARCH_FILTER_INVALID', message: 'The catalogue filter is invalid.' });
    const limit = input.limit === undefined ? 24 : Number(input.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 48) throw new BadRequestException({ code: 'SEARCH_LIMIT_INVALID', message: 'The catalogue page size is invalid.' });
    const cursor = input.cursor && UUID.test(input.cursor) ? input.cursor : null;
    if (input.cursor && !cursor) throw new BadRequestException({ code: 'SEARCH_CURSOR_INVALID', message: 'The catalogue cursor is invalid.' });
    return this.query(async pool => {
      const result = await pool.query(`SELECT p.id,p.brand_id AS "brandId",b.display_name AS "brandName",p.category_id AS "categoryId",p.title,p.style_code AS "styleCode",p.publication_version AS "publicationVersion",
        v.id AS "defaultVariantId",v.sku AS "defaultSku",vp.amount_minor AS "amountMinor",vp.mrp_minor AS "mrpMinor"
        FROM catalogue.products p JOIN brands.brands b ON b.id=p.brand_id
        JOIN catalogue.product_variants v ON v.product_id=p.id AND v.brand_id=p.brand_id AND v.variant_state='ACTIVE'
        LEFT JOIN LATERAL (SELECT amount_minor,mrp_minor FROM catalogue.variant_prices WHERE variant_id=v.id AND brand_id=v.brand_id AND price_state='APPROVED' AND valid_from<=now() AND (valid_to IS NULL OR valid_to>now()) ORDER BY valid_from DESC LIMIT 1) vp ON true
        WHERE p.publication_state='PUBLISHED' AND ($1='' OR to_tsvector('simple',coalesce(p.title,'')||' '||coalesce(p.description,'')||' '||coalesce(p.style_code,'')) @@ plainto_tsquery('simple',$1))
          AND ($2::uuid IS NULL OR p.category_id=$2) AND ($3::uuid IS NULL OR p.brand_id=$3) AND ($4::uuid IS NULL OR p.id>$4)
        ORDER BY p.id LIMIT $5`, [q, input.categoryId ?? null, input.brandId ?? null, cursor, limit + 1]);
      const items = result.rows.slice(0, limit).map(row => ({ ...row, price: row.amountMinor == null ? null : { amountMinor: row.amountMinor, amountPaise: row.amountMinor, mrpMinor: row.mrpMinor, currency: row.currency ?? 'INR' } })); return { items, nextCursor: result.rows.length > limit ? items[items.length - 1].id : null, indexedAt: new Date().toISOString() };
    });
  }

  async product(productId: string) {
    if (!UUID.test(productId)) throw new BadRequestException({ code: 'PRODUCT_ID_INVALID', message: 'The product identifier is invalid.' });
    return this.query(async pool => {
      const product = (await pool.query(`SELECT p.id,p.brand_id AS "brandId",b.display_name AS "brandName",p.category_id AS "categoryId",p.title,p.description,p.style_code AS "styleCode",p.publication_version AS "publicationVersion" FROM catalogue.products p JOIN brands.brands b ON b.id=p.brand_id WHERE p.id=$1 AND p.publication_state='PUBLISHED'`, [productId])).rows[0];
      if (!product) return null;
      const variants = (await pool.query(`SELECT v.id,v.sku,v.options,v.weight_g AS "weightG",vp.amount_minor AS "amountMinor",vp.mrp_minor AS "mrpMinor",vp.currency FROM catalogue.product_variants v LEFT JOIN LATERAL (SELECT amount_minor,mrp_minor,currency FROM catalogue.variant_prices WHERE variant_id=v.id AND brand_id=v.brand_id AND price_state='APPROVED' AND valid_from<=now() AND (valid_to IS NULL OR valid_to>now()) ORDER BY valid_from DESC LIMIT 1) vp ON true WHERE v.product_id=$1 AND v.variant_state='ACTIVE' ORDER BY v.id`, [productId])).rows.map(row => ({ ...row, label: row.sku, price: row.amountMinor == null ? null : { amountMinor: row.amountMinor, amountPaise: row.amountMinor, currency: row.currency ?? 'INR' } }));
      const media = (await pool.query(`SELECT pm.id,pm.variant_id AS "variantId",pm.display_role AS "displayRole",pm.display_order AS "displayOrder",pm.alt_text AS "altText" FROM media.product_media pm JOIN media.media_assets ma ON ma.id=pm.media_asset_id AND ma.brand_id=pm.brand_id WHERE pm.product_id=$1 AND ma.scan_state='CLEAN' AND ma.rights_state IN ('ATTESTED','REVIEWED') ORDER BY pm.display_order,pm.id`, [productId])).rows;
      return { ...product, variants, media, serviceability: { state: 'UNAVAILABLE', message: 'Delivery availability will appear when the serviceability API is available.' } };
    }).then(value => value ?? (() => { throw new BadRequestException({ code: 'PRODUCT_NOT_FOUND', message: 'The product is unavailable.' }); })());
  }

  private async query<T>(operation: (pool: import('pg').Pool) => Promise<T>): Promise<T> {
    if (!this.infrastructure.pool) throw new ServiceUnavailableException({ code: 'CATALOG_UNAVAILABLE', message: 'The catalogue is temporarily unavailable.' });
    try { return await operation(this.infrastructure.pool); } catch (error) { const code = (error as { code?: string })?.code; if (code?.startsWith('08') || ['ECONNREFUSED','ETIMEDOUT','57P01'].includes(code ?? '')) throw new ServiceUnavailableException({ code: 'CATALOG_UNAVAILABLE', message: 'The catalogue is temporarily unavailable.' }); throw error; }
  }
}
