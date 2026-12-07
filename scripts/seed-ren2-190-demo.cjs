'use strict';

/**
 * REN2-190 local W1–W3 demo seed.
 *
 * This script is deliberately development-only. It creates deterministic
 * synthetic brands, catalogue, inventory, users and commerce orders in a
 * separately named loopback PostgreSQL database. It never accepts a shared,
 * staging or production connection string.
 */
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { CatalogReviewPostgresRepository } = require('../dist/modules/catalog/catalog-review.repository.js');
const { CatalogPublicationPostgresRepository } = require('../dist/modules/catalog/catalog-publication.repository.js');
const { CatalogSearchProjectionConsumer } = require('../dist/modules/catalog/catalog-search-projection.js');
const { TypesenseProductSearchClient } = require('../dist/workers/typesense-product-search.js');

const url = process.env.RENIVET_DEMO_DATABASE_URL;
if (process.env.RENIVET_ALLOW_DEMO_SEED !== '1' || process.env.NODE_ENV === 'production') {
  throw new Error('Set RENIVET_ALLOW_DEMO_SEED=1 and use a non-production environment.');
}
if (!url) throw new Error('RENIVET_DEMO_DATABASE_URL is required.');
const parsed = new URL(url);
const loopback = new Set(['127.0.0.1', 'localhost', '::1']);
const database = decodeURIComponent(parsed.pathname.slice(1));
if (parsed.protocol !== 'postgresql:' || !loopback.has(parsed.hostname)
  || parsed.username !== 'renivet_ci' || !/^renivet_(demo|w13_demo|ren2_117_parity)/.test(database)) {
  throw new Error('Refusing non-disposable database; expected renivet_ci on loopback with a renivet_demo_* database.');
}

const pool = new Pool({ connectionString: url, max: 8, connectionTimeoutMillis: 5000 });
const prefix = 'ren2-190-demo';
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
function uuid(seed) {
  const bytes = Buffer.from(sha(`${prefix}:${seed}`).slice(0, 32), 'hex');
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = bytes.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
const json = value => JSON.stringify(value);
const canonical = value => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
};
const snapshotHash = value => sha(canonical(value));

async function ensureUser(client, email, displayName) {
  const id = uuid(`user:${email}`);
  const row = (await client.query(`
    INSERT INTO identity.users(id,email,display_name,state,email_verified_at)
    VALUES($1,$2,$3,'active',now())
    ON CONFLICT (lower(btrim(email))) DO UPDATE SET display_name=EXCLUDED.display_name,state='active',email_verified_at=now()
    RETURNING id`, [id, email, displayName])).rows[0];
  return row.id;
}

async function ensureRole(client, userId, roleCode, scopeType, brandId, grantedBy) {
  const role = (await client.query('SELECT id FROM access.roles WHERE role_code=$1 AND scope_kind=$2 LIMIT 1', [roleCode, scopeType])).rows[0];
  if (!role) return;
  if (scopeType === 'brand') {
    await client.query(`INSERT INTO brands.brand_memberships(brand_id,user_id,membership_state,invited_by_id,joined_at)
      VALUES($1,$2,'active',$3,now()) ON CONFLICT(user_id,brand_id) DO UPDATE SET membership_state='active',joined_at=COALESCE(brands.brand_memberships.joined_at,now())`, [brandId, userId, grantedBy]);
  }
  await client.query(`INSERT INTO access.role_assignments(user_id,role_id,brand_id,scope_type,granted_by_id)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [userId, role.id, brandId, scopeType, grantedBy]);
}

async function main() {
  const client = await pool.connect();
  try {
    // Each repository publication call owns its own transaction. Keep the
    // fixture writes visible between products so the approved QC/publication
    // services can enforce their normal guards on a separate pool connection.
    const admin = await ensureUser(client, 'demo.superadmin@renivet.local', 'W1–W3 Demo Super Admin');
    const operations = await ensureUser(client, 'demo.operations@renivet.local', 'W1–W3 Demo Operations');
    const customers = [];
    for (let i = 1; i <= 50; i += 1) customers.push(await ensureUser(client, `demo.customer${String(i).padStart(2, '0')}@renivet.local`, `Demo Customer ${i}`));
    await ensureRole(client, admin, 'renivet_admin', 'global', null, admin);
    await ensureRole(client, operations, 'renivet_support', 'global', null, admin);
    for (const [code, resource, action] of [['catalog.review', 'catalog', 'review'], ['catalog.publish', 'catalog', 'publish']]) {
      const permission = (await client.query(`INSERT INTO access.permissions(permission_code,resource,action,description)
        VALUES($1,$2,$3,'REN2-190 local demo') ON CONFLICT(permission_code) DO UPDATE SET description=EXCLUDED.description RETURNING id`, [code, resource, action])).rows[0];
      const role = (await client.query("SELECT id FROM access.roles WHERE role_code='renivet_admin' AND scope_kind='global' LIMIT 1")).rows[0];
      if (role) await client.query('INSERT INTO access.role_permissions(role_id,permission_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [role.id, permission.id]);
    }

    const categories = [];
    for (let i = 1; i <= 4; i += 1) {
      const code = `${prefix}-category-${i}`;
      await client.query("SELECT set_config('app.taxonomy_actor_user_id',$1,false)", [admin]);
      await client.query("SELECT set_config('app.taxonomy_request_id',$1,false)", [`ren2-190:category:${i}`]);
      await client.query("SELECT set_config('app.taxonomy_reason_code','DEMO_SEED',false)");
      const category = (await client.query(`INSERT INTO catalogue.categories(id,code,name,active,schema_version)
        VALUES($1,$2,$3,false,NULL) ON CONFLICT(code) DO UPDATE SET active=false RETURNING id`, [uuid(`category:${i}`), code, `Demo Category ${i}`])).rows[0].id;
      const schema = (await client.query('SELECT state FROM catalogue.category_schema_versions WHERE category_id=$1 AND version=1', [category])).rows[0];
      if (!schema) await client.query(`INSERT INTO catalogue.category_schema_versions(id,category_id,version,state,ruleset,ruleset_sha256,validator_version,approved_by,published_at)
        VALUES($1,$2,1,'DRAFT',$3,$4,'ren2-190-demo', NULL, NULL)`,
      [uuid(`category-schema:${i}`), category, json({ attributes: [] }), sha(`${prefix}:category-schema:${i}`)]);
      if (!schema || schema.state !== 'PUBLISHED') await client.query(`UPDATE catalogue.category_schema_versions SET state='PUBLISHED', approved_by=$2, published_at=COALESCE(published_at,now()) WHERE category_id=$1 AND version=1`, [category, admin]);
      await client.query('UPDATE catalogue.categories SET schema_version=1, active=true WHERE id=$1', [category]);
      categories.push(category);
    }

    const brands = [];
    for (let i = 1; i <= 8; i += 1) {
      const slug = `${prefix}-brand-${i}`;
      const brand = (await client.query(`INSERT INTO brands.brands(id,slug,legal_name,display_name,onboarding_state,country_code)
        VALUES($1,$2,$3,$4,'approved','IN') ON CONFLICT(slug) DO UPDATE SET onboarding_state='approved' RETURNING id`, [uuid(`brand:${i}`), slug, `Demo Brand ${i} Private Limited`, `Demo Brand ${i}`])).rows[0].id;
      await ensureRole(client, operations, 'brand_staff', 'brand', brand, admin);
      brands.push(brand);
    }

    const locationByBrand = new Map();
    for (let i = 0; i < brands.length; i += 1) {
      const location = (await client.query(`INSERT INTO inventory.stock_locations(id,brand_id,location_code,name,active)
        VALUES($1,$2,$3,$4,true) ON CONFLICT(brand_id,location_code) DO UPDATE SET active=true RETURNING id`, [uuid(`location:${i + 1}`), brands[i], `${prefix}-warehouse-${i + 1}`, `Demo Warehouse ${i + 1}`])).rows[0].id;
      locationByBrand.set(brands[i], location);
    }

    const variants = [];
    for (let p = 1; p <= 300; p += 1) {
      const brandIndex = (p - 1) % brands.length;
      const brandId = brands[brandIndex];
      const categoryId = categories[(p - 1) % categories.length];
      const productId = uuid(`product:${p}`);
      const style = `${prefix}-product-${String(p).padStart(3, '0')}`;
      const revisionId = uuid(`revision:${p}`);
      const snapshot = { schema: 'renivet.product-revision.v1', product: { id: productId, brandId, categoryId, styleCode: style, title: `Demo Product ${p}`, description: 'Synthetic W1-W3 demo product' }, variants: [] };
      await client.query(`INSERT INTO catalogue.products(id,brand_id,category_id,style_code,title,description,category_schema_version,publication_state,qc_state)
        VALUES($1,$2,$3,$4,$5,$6,1,'PENDING_REVIEW','PENDING') ON CONFLICT(id) DO NOTHING`, [productId, brandId, categoryId, style, `Demo Product ${p}`, 'Synthetic W1–W3 demo product']);
      const productVariants = [];
      for (let v = 1; v <= 4; v += 1) {
        const variantId = uuid(`variant:${p}:${v}`);
        const options = { size: ['S', 'M', 'L', 'XL'][v - 1], colour: ['Black', 'White', 'Navy', 'Rust'][v - 1] };
        await client.query(`INSERT INTO catalogue.product_variants(id,brand_id,product_id,sku,option_signature,options,variant_state)
          VALUES($1,$2,$3,$4,$5,$6,'ACTIVE') ON CONFLICT(id) DO NOTHING`, [variantId, brandId, productId, `${style}-sku-${v}`, `${style}-size-${v}`, json(options)]);
        const priceId = uuid(`price:${p}:${v}`);
        await client.query(`INSERT INTO catalogue.variant_prices(id,brand_id,variant_id,currency,amount_minor,mrp_minor,valid_from,valid_to,price_state,rule_version)
          VALUES($1,$2,$3,'INR',$4,$5,now()-interval '1 day',now()+interval '365 days','APPROVED',1) ON CONFLICT(id) DO NOTHING`, [priceId, brandId, variantId, 19900 + p * 10 + v * 100, 24900 + p * 10 + v * 100]);
        productVariants.push({ id: variantId, sku: `${style}-sku-${v}`, approvedPrice: { id: priceId } });
        await client.query(`INSERT INTO inventory.stock_balances(brand_id,variant_id,location_id,physical_on_hand,quarantined,other_non_sellable,allocated_not_dispatched,safety_buffer)
          VALUES($1,$2,$3,$4,0,0,0,0) ON CONFLICT(brand_id,variant_id,location_id) DO UPDATE SET physical_on_hand=EXCLUDED.physical_on_hand, updated_at=now()`, [brandId, variantId, locationByBrand.get(brandId), v === 4 && p % 10 === 0 ? 0 : 25]);
        variants.push({ variantId, brandId, locationId: locationByBrand.get(brandId), priceId, amount: 19900 + p * 10 + v * 100 });
      }
      const assetId = uuid(`media-asset:${p}`);
      const storageKey = `${prefix}/brand-${brandIndex + 1}/product-${p}.webp`;
      await client.query(`INSERT INTO media.media_assets(id,brand_id,storage_key,sha256,mime_type,width,height,scan_state,rights_state,file_name,byte_length,derivative_state,rights_attested_by,rights_attested_at)
        VALUES($1,$2,$3,$4,'image/webp',1200,1200,'PENDING','ATTESTED',$5,1200,'PENDING',$6,now()) ON CONFLICT(id) DO NOTHING`, [assetId, brandId, storageKey, sha(`${prefix}:image:${p}`), `product-${p}.webp`, admin]);
      for (const kind of ['PREVIEW', 'THUMBNAIL']) await client.query(`INSERT INTO media.media_derivatives(id,brand_id,media_asset_id,derivative_kind,storage_key,sha256,mime_type,byte_length,width,height)
        VALUES($1,$2,$3,$4,$5,$6,'image/webp',1200,1200,1200) ON CONFLICT(media_asset_id,derivative_kind) DO NOTHING`, [uuid(`derivative:${p}:${kind}`), brandId, assetId, kind, `${storageKey}.${kind.toLowerCase()}`, sha(`${prefix}:image:${p}:${kind}`)]);
      await client.query(`UPDATE media.media_assets SET scan_state='CLEAN', derivative_state='READY', completed_at=COALESCE(completed_at,now()), row_version=row_version+1 WHERE id=$1`, [assetId]);
      const mediaLinkId = uuid(`media-link:${p}`);
      await client.query(`INSERT INTO media.product_media(id,brand_id,product_id,media_asset_id,display_role,display_order,alt_text)
        VALUES($1,$2,$3,$4,'PRIMARY',0,$5) ON CONFLICT(id) DO NOTHING`, [mediaLinkId, brandId, productId, assetId, `Demo Product ${p}`]);
      const reviewSnapshot = { ...snapshot, product: { ...snapshot.product, contentVersion: 1, categorySchemaVersion: 1 }, variants: productVariants, media: [{ id: mediaLinkId, assetId }], claims: [] };
      await client.query(`INSERT INTO catalogue.product_revisions(id,brand_id,product_id,content_version,content_snapshot,content_sha256,submitted_by,review_state,category_id,category_schema_version)
        VALUES($1,$2,$3,1,$4,$5,$6,'SUBMITTED',$7,1) ON CONFLICT(id) DO NOTHING`, [revisionId, brandId, productId, json(reviewSnapshot), snapshotHash(reviewSnapshot), operations, categoryId]);
      const reviewRepo = new CatalogReviewPostgresRepository({ pool });
      const publicationRepo = new CatalogPublicationPostgresRepository({ pool });
      const review = await reviewRepo.decide(productId, { decision: 'APPROVED', reasonCode: 'DEMO_APPROVED', expectedRevisionId: revisionId, expectedRowVersion: 1 }, { userId: admin, brandId: brandId, idempotencyKey: `${prefix}:review:${p}` });
      const publication = await publicationRepo.publish(productId, { approvedRevisionId: revisionId, approvedReviewId: review.decisionId }, { userId: admin, brandId: brandId, expectedProductVersion: review.rowVersion, idempotencyKey: `${prefix}:publish:${p}` });
      if (publication.status !== 'PUBLISHED') throw new Error(`Demo product ${p} did not publish: ${publication.status}`);
      const event = (await client.query(`SELECT o.id,o.aggregate_type,o.aggregate_id,o.event_type,o.event_version,o.event_payload
        FROM platform.outbox_events o WHERE o.event_type='catalogue.product.published' AND o.aggregate_id=$1 ORDER BY o.created_at DESC LIMIT 1`, [productId])).rows[0];
      if (event && process.env.RENIVET_DEMO_SKIP_SEARCH !== '1') {
        const search = new TypesenseProductSearchClient({ url: process.env.TYPESENSE_URL || 'http://127.0.0.1:8108', apiKey: process.env.TYPESENSE_API_KEY || 'local-typesense-do-not-deploy', collection: process.env.TYPESENSE_COLLECTION || 'products_v1' });
        const consumer = new CatalogSearchProjectionConsumer(search);
        await consumer.handle({ id: event.id, aggregateType: event.aggregate_type, aggregateId: event.aggregate_id,
          eventType: event.event_type, eventVersion: event.event_version, eventPayload: event.event_payload }, client,
        { brandId, sourceEventId: event.id, purpose: 'catalog.search_projection', async authorizeEffect() {} });
      }
    }

    // Demo orders are deliberately persisted through the same quote/admission
    // tables used by checkout; they carry synthetic, clearly labelled snapshots.
    await client.query(`INSERT INTO commerce.admission_counter(singleton,last_sequence) VALUES(true,0) ON CONFLICT(singleton) DO NOTHING`);
    for (let i = 1; i <= 150; i += 1) {
      const customerId = customers[(i - 1) % customers.length];
      const line = variants[(i - 1) % variants.length];
      const quoteId = uuid(`quote:${i}`); const admissionId = uuid(`admission:${i}`); const orderId = uuid(`order:${i}`); const brandOrderId = uuid(`brand-order:${i}`); const quoteLineId = uuid(`quote-line:${i}`); const allocationId = uuid(`allocation:${i}`);
      const hash = sha(`${prefix}:order:${i}`);
      await client.query('BEGIN');
      await client.query(`INSERT INTO commerce.quotes(id,customer_id,address_id,method,currency,amount_minor,expires_at,address_snapshot,rule_snapshot,carrier_snapshot,quote_hash)
        VALUES($1,$2,NULL,'COD','INR',$3,now()+interval '1 day',$4,$5,$6,$7) ON CONFLICT(id) DO NOTHING`, [quoteId, customerId, line.amount, json({ demo: true, pin: '560001' }), json({ demo: true, version: 1 }), json({ demo: true, carrier: 'DELHIVERY' }), hash]);
      await client.query(`INSERT INTO commerce.quote_lines(id,quote_id,brand_id,variant_id,location_id,price_id,publication_version,price_row_version,quantity,unit_minor,tax_minor,shipping_minor,discount_minor,total_minor,snapshot)
        VALUES($1,$2,$3,$4,$5,$6,1,1,1,$7,0,0,0,$7,$8) ON CONFLICT(id) DO NOTHING`, [quoteLineId, quoteId, line.brandId, line.variantId, line.locationId, line.priceId, line.amount, json({ demo: true })]);
      const seq = (await client.query(`UPDATE commerce.admission_counter SET last_sequence=last_sequence+1 WHERE singleton=true RETURNING last_sequence`)).rows[0].last_sequence;
      const canonical = [{ checkoutLineId: quoteLineId, brandId: line.brandId, variantId: line.variantId, locationId: line.locationId, quantity: 1, poolKey: `pool:${line.brandId}:${line.variantId}:${line.locationId}` }];
      await client.query(`INSERT INTO commerce.admission_requests(id,quote_id,method,cod_request_key,acceptance_sequence,command_hash,canonical_lines,pool_keys,state)
        VALUES($1,$2,'COD',$3,$4,$5,$6,$7,'COMMITTED') ON CONFLICT(id) DO NOTHING`, [admissionId, quoteId, `cod:${prefix}:${i}`, seq, hash, json(canonical), canonical.map(item => item.poolKey)]);
      await client.query(`INSERT INTO inventory.stock_allocations(id,brand_id,variant_id,location_id,checkout_id,checkout_line_id,accepted_sequence,quantity,allocation_state)
        VALUES($1,$2,$3,$4,$5,$6,$7,1,'ALLOCATED') ON CONFLICT(id) DO NOTHING`, [allocationId, line.brandId, line.variantId, line.locationId, admissionId, quoteLineId, seq]);
      await client.query(`INSERT INTO commerce.parent_orders(id,customer_id,admission_id,amount_minor,currency,method,order_state,idempotency_key,request_hash,address_snapshot,rule_snapshot,carrier_snapshot,policy_snapshot)
        VALUES($1,$2,$3,$4,'INR','COD','CONFIRMED',$5,$6,$7,$8,$9,$10) ON CONFLICT(id) DO NOTHING`, [orderId, customerId, admissionId, line.amount, `${prefix}:order:${i}`, hash, json({ demo: true, pin: '560001' }), json({ demo: true }), json({ demo: true }), json({ demo: true })]);
      await client.query(`INSERT INTO commerce.brand_orders(id,parent_id,brand_id,amount_minor,financial_snapshot) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO NOTHING`, [brandOrderId, orderId, line.brandId, line.amount, json({ demo: true, currency: 'INR' })]);
      await client.query(`INSERT INTO commerce.order_lines(brand_order_id,brand_id,variant_id,location_id,allocation_id,quantity,unit_minor,tax_minor,shipping_minor,discount_minor,total_minor,currency,line_snapshot)
        VALUES($1,$2,$3,$4,$5,1,$6,0,0,0,$6,'INR',$7) ON CONFLICT(allocation_id) DO NOTHING`, [brandOrderId, line.brandId, line.variantId, line.locationId, allocationId, line.amount, json({ demo: true, quoteLineId })]);
      await client.query('COMMIT');
    }
    const counts = await Promise.all([
      client.query(`SELECT count(*)::int AS count FROM brands.brands WHERE slug LIKE '${prefix}-brand-%'`),
      client.query(`SELECT count(*)::int AS count FROM catalogue.products WHERE style_code LIKE '${prefix}-product-%'`),
      client.query(`SELECT count(*)::int AS count FROM catalogue.product_variants WHERE sku LIKE '${prefix}-product-%'`),
      client.query(`SELECT count(*)::int AS count FROM commerce.parent_orders WHERE id IN (SELECT id FROM commerce.parent_orders)`),
    ]);
    console.log(JSON.stringify({ status: 'seeded', database, brands: counts[0].rows[0].count, products: counts[1].rows[0].count, variants: counts[2].rows[0].count, orders: counts[3].rows[0].count, accounts: { admin: 'demo.superadmin@renivet.local', operations: 'demo.operations@renivet.local', customer: 'demo.customer01@renivet.local' } }));
  } catch (error) {
    throw error;
  } finally { client.release(); await pool.end(); }
}

main().catch(error => { console.error(`Demo seed failed: ${error.stack || error.message}`); process.exitCode = 1; });
