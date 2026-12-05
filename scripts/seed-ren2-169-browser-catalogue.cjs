'use strict';

// Development-only browser acceptance fixture. Never run against shared/staging/production data.
const { randomUUID } = require('node:crypto');
const { Pool } = require('C:/Renivet/_worktrees/final-w3-backend/node_modules/pg');
const { CatalogReviewPostgresRepository } = require('../dist/modules/catalog/catalog-review.repository.js');
const { CatalogPublicationPostgresRepository } = require('../dist/modules/catalog/catalog-publication.repository.js');
const { TaxonomyAdminPostgresRepository } = require('../dist/modules/catalog/taxonomy-admin.repository.js');
const { CatalogSearchProjectionConsumer } = require('../dist/modules/catalog/catalog-search-projection.js');
const { TypesenseProductSearchClient } = require('../dist/workers/typesense-product-search.js');
const { snapshotSha256 } = require('../dist/modules/catalog/catalog-submission.js');

const url = process.env.REN2_169_DATABASE_URL;
if (process.env.NODE_ENV === 'production' || process.env.RENIVET_ALLOW_DISPOSABLE_SEED !== '1') throw new Error('Set RENIVET_ALLOW_DISPOSABLE_SEED=1.');
if (!url) throw new Error('REN2_169_DATABASE_URL is required.');
const parsed = new URL(url);
if (parsed.protocol !== 'postgresql:' || !['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname) || parsed.username !== 'renivet_ci' || !/^\/renivet_ren2_117_parity$/.test(parsed.pathname)) {
  throw new Error('Refusing non-disposable database; expected renivet_ci on loopback database renivet_ren2_117_parity.');
}

const pool = new Pool({ connectionString: url, max: 8 });
const slug = 'ren2-169-browser-fixture-v7';

(async () => {
  const brand = (await pool.query(`INSERT INTO brands.brands(slug,legal_name,display_name,onboarding_state)
    VALUES($1,'REN2-169 Browser Fixture','REN2-169 Browser Fixture','approved')
    ON CONFLICT(slug) DO UPDATE SET onboarding_state='approved' RETURNING id`, [slug])).rows[0].id;
  const category = (await pool.query(`INSERT INTO catalogue.categories(code,name,active)
    VALUES('ren2_169_browser','REN2-169 Browser',false)
    ON CONFLICT(code) DO UPDATE SET code=EXCLUDED.code RETURNING id`)).rows[0].id;
  const operator = (await pool.query("SELECT id FROM identity.users WHERE email='super-admin@renivet-parity.example.test' LIMIT 1")).rows[0]?.id;
  const submitter = (await pool.query("SELECT id FROM identity.users WHERE email='reviewer@renivet-parity.example.test' LIMIT 1")).rows[0]?.id || operator;
  if (!operator) throw new Error('Synthetic super-admin fixture is missing.');
  const role = (await pool.query("SELECT id FROM access.roles WHERE role_code='renivet_admin' AND scope_kind='global' LIMIT 1")).rows[0]?.id;
  if (!role) throw new Error('Synthetic admin role is missing.');
  const permissions = (await pool.query(`INSERT INTO access.permissions(permission_code,resource,action,description)
    VALUES ('catalog.review','catalog','review','REN2-169 browser fixture'),('catalog.publish','catalog','publish','REN2-169 browser fixture')
    ON CONFLICT(permission_code) DO UPDATE SET permission_code=EXCLUDED.permission_code RETURNING id,permission_code`)).rows;
  for (const permission of permissions) await pool.query('INSERT INTO access.role_permissions(role_id,permission_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[role,permission.id]);
  await pool.query("INSERT INTO access.role_assignments(user_id,role_id,scope_type,active_from,granted_by_id) VALUES($1,$2,'global',now(),$1) ON CONFLICT DO NOTHING",[operator,role]);
  const taxonomyState = (await pool.query('SELECT active,schema_version FROM catalogue.categories WHERE id=$1',[category])).rows[0];
  if (!taxonomyState.schema_version) {
    const approver = (await pool.query("SELECT id FROM identity.users WHERE email='reviewer@renivet-parity.example.test' LIMIT 1")).rows[0]?.id || operator;
    const taxonomy = new TaxonomyAdminPostgresRepository({ pool });
    const attribute = (await pool.query('SELECT id,code,value_type,scope_type,allowed_values,unit_code FROM catalogue.attributes ORDER BY code LIMIT 1')).rows[0];
    if (!attribute) throw new Error('Synthetic attribute fixture is missing.');
    const ruleset = { attributes: [{ attributeId: attribute.id, code: attribute.code, scope: attribute.scope_type, valueType: attribute.value_type, allowedValues: attribute.allowed_values, unitCode: attribute.unit_code, requiredByDefault: false }] };
    await taxonomy.propose({ categoryId: category, version: 1, ruleset, validatorVersion: 'w2-attribute-validator-v1' }, { actorId: operator, requestId: `${slug}-propose`, idempotencyKey: `${slug}-propose` });
    await taxonomy.publish({ categoryId: category, version: 1 }, { actorId: approver, requestId: `${slug}-schema-publish`, idempotencyKey: `${slug}-schema-publish` });
    if (!taxonomyState.active) await taxonomy.activate({ categoryId: category, reasonCode: 'REN2_169_BROWSER_FIXTURE' }, { actorId: approver, requestId: `${slug}-activate`, idempotencyKey: `${slug}-activate` });
  }
  // A rerun is successful only when the durable publication and projection state
  // both exist. This prevents a half-seeded product from being mistaken for a
  // usable browser fixture while still making completed runs idempotent.
  const existing = (await pool.query(`SELECT p.id, v.id AS variant_id, p.publication_state,
      EXISTS (SELECT 1 FROM catalogue.search_projection_state s WHERE s.product_id=p.id AND s.document_state='PUBLISHED') AS projected
    FROM catalogue.products p JOIN catalogue.product_variants v ON v.product_id=p.id
    WHERE p.style_code=$1 LIMIT 1`, [slug])).rows[0];
  if (existing) {
    if (existing.publication_state !== 'PUBLISHED' || !existing.projected) {
      throw new Error(`Existing fixture ${slug} is incomplete (state=${existing.publication_state}, projected=${existing.projected}); refusing duplicate records.`);
    }
    console.log(JSON.stringify({ productId: existing.id, variantId: existing.variant_id, reused: true, status: 'PUBLISHED', projection: 'PUBLISHED' }));
    return;
  }
  const productId = randomUUID(); const variantId = randomUUID(); const priceId = randomUUID(); const revisionId = randomUUID(); const assetId = randomUUID(); const linkId = randomUUID();
  const locationId = (await pool.query(`INSERT INTO inventory.stock_locations(brand_id,location_code,name,active) VALUES($1,$2,'REN2-169 Browser Warehouse',true) ON CONFLICT(brand_id,location_code) DO UPDATE SET active=true RETURNING id`, [brand, slug])).rows[0].id;
  await pool.query(`INSERT INTO catalogue.products(id,brand_id,category_id,style_code,title,category_schema_version,publication_state,qc_state) VALUES($1,$2,$3,$4,'REN2-169 Browser Product',1,'PENDING_REVIEW','PENDING')`, [productId, brand, category, slug]);
  await pool.query(`INSERT INTO catalogue.product_variants(id,brand_id,product_id,sku,option_signature,options,variant_state) VALUES($1,$2,$3,$4,'size:M-colour:Black','{"size":"M","colour":"Black"}','ACTIVE')`, [variantId, brand, productId, `${slug}-sku`]);
  await pool.query(`INSERT INTO catalogue.variant_prices(id,brand_id,variant_id,currency,amount_minor,mrp_minor,valid_from,valid_to,price_state,rule_version) VALUES($1,$2,$3,'INR',249900,299900,now()-interval '1 day',now()+interval '30 days','APPROVED',1)`, [priceId, brand, variantId]);
  await pool.query(`INSERT INTO inventory.stock_balances(brand_id,variant_id,location_id,physical_on_hand,quarantined,other_non_sellable,allocated_not_dispatched,safety_buffer) VALUES($1,$2,$3,10,0,0,0,0)`, [brand, variantId, locationId]);
  await pool.query(`INSERT INTO media.media_assets(id,brand_id,storage_key,sha256,mime_type,scan_state,rights_state,derivative_state,completed_at,rights_attested_by,rights_attested_at) VALUES($1,$2,$3,NULL,'image/webp','PENDING','ATTESTED','PENDING',NULL,$4,now())`, [assetId, brand, `${slug}/primary`, operator]);
  for (const kind of ['PREVIEW','THUMBNAIL']) await pool.query(`INSERT INTO media.media_derivatives(brand_id,media_asset_id,derivative_kind,storage_key,sha256,mime_type,byte_length,width,height) VALUES($1,$2,$3,$4,repeat('c',64),'image/webp',16,400,400)`, [brand, assetId, kind, `${slug}/${kind}`]);
  await pool.query(`UPDATE media.media_assets SET sha256=repeat('b',64),scan_state='CLEAN',derivative_state='READY',completed_at=now(),row_version=row_version+1 WHERE id=$1`, [assetId]);
  await pool.query(`INSERT INTO media.product_media(id,brand_id,product_id,media_asset_id,display_role,display_order,alt_text) VALUES($1,$2,$3,$4,'PRIMARY',0,'REN2-169 browser fixture')`, [linkId, brand, productId, assetId]);
  const snapshot = { schema: 'renivet.product-revision.v1', product: { id: productId, brandId: brand, categoryId: category, categorySchemaVersion: 1, contentVersion: 1, styleCode: slug, title: 'REN2-169 Browser Product', description: 'Synthetic browser acceptance product' }, variants: [{ id: variantId, sku: `${slug}-sku`, approvedPrice: { id: priceId } }], media: [{ id: linkId, assetId }], claims: [], attributes: {}, attributeRules: {}, sourceLineage: [] };
  await pool.query(`INSERT INTO catalogue.product_revisions(id,brand_id,product_id,content_version,content_snapshot,content_sha256,submitted_by,review_state,category_id,category_schema_version) VALUES($1,$2,$3,1,$4::jsonb,$5,$6,'SUBMITTED',$7,1)`, [revisionId, brand, productId, JSON.stringify(snapshot), snapshotSha256(snapshot), submitter, category]);
  const infrastructure = { pool };
  const review = await new CatalogReviewPostgresRepository(infrastructure).decide(productId, { decision: 'APPROVED', reasonCode: 'QC_PASSED', expectedRevisionId: revisionId, expectedRowVersion: 1 }, { userId: operator, brandId: brand, idempotencyKey: `${slug}-review` });
  const publication = await new CatalogPublicationPostgresRepository(infrastructure).publish(productId, { approvedRevisionId: revisionId, approvedReviewId: review.decisionId }, { userId: operator, brandId: brand, expectedProductVersion: review.rowVersion, idempotencyKey: `${slug}-publish` });
  if (publication.status !== 'PUBLISHED') throw new Error(`Expected PUBLISHED, got ${publication.status}`);
  const outbox = (await pool.query(`SELECT id,aggregate_type,aggregate_id,event_type,event_version,event_payload FROM platform.outbox_events WHERE event_type='catalogue.product.published' AND aggregate_id=$1 ORDER BY created_at DESC LIMIT 1`, [productId])).rows[0];
  if (!outbox) throw new Error('Publication outbox event missing.');
  const search = new TypesenseProductSearchClient({ url: process.env.TYPESENSE_URL || 'http://127.0.0.1:8108', apiKey: process.env.TYPESENSE_API_KEY || 'local-typesense-do-not-deploy', collection: process.env.TYPESENSE_COLLECTION || 'products_v1' });
  const consumer = new CatalogSearchProjectionConsumer(search);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await consumer.handle({ id: outbox.id, aggregateType: outbox.aggregate_type, aggregateId: outbox.aggregate_id, eventType: outbox.event_type, eventVersion: outbox.event_version, eventPayload: outbox.event_payload }, client, { brandId: brand, sourceEventId: outbox.id, purpose: 'catalog.search_projection', async authorizeEffect() {} });
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  console.log(JSON.stringify({ productId, variantId, brandId: brand, status: publication.status, projection: 'PUBLISHED' }));
})().finally(() => pool.end());

