'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { InventoryPostgresRepository } = require('../../dist/modules/inventory/inventory.repository.js');

const sourceUrl = process.env.REN2_160_DATABASE_URL;
function guard(value) {
  assert.ok(value, 'REN2_160_DATABASE_URL must point to disposable PostgreSQL');
  const parsed = new URL(value);
  assert.equal(parsed.protocol, 'postgresql:');
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname));
  assert.ok(Number.isInteger(Number(parsed.port)) && Number(parsed.port) > 0 && Number(parsed.port) <= 65535);
  assert.equal(parsed.pathname, '/renivet_ci');
  assert.equal(parsed.username, 'renivet_ci');
}
const uuid = () => crypto.randomUUID();
const poolKey = (brandId, variantId, locationId) => `pool:${brandId}:${variantId}:${locationId}`;

function worker(brandId, sourceEventId, overrides = {}) {
  return {
    principalId: 'renivet.synthetic.batch', jobId: uuid(), sourceEventId, brandId,
    purpose: 'inventory.allocate_batch_v2', effects: ['inventory.allocate'], provenance: 'synthetic.accepted-checkout',
    async authorizeEffect(effect, targetBrandId) {
      if (effect !== 'inventory.allocate' || ![brandId, ...overrides.allowedBrands ?? []].includes(targetBrandId)) {
        throw Object.assign(new Error('worker authorization denied'), { code: 'WORKER_AUTHORIZATION_DENIED' });
      }
    },
    ...overrides,
  };
}

test('REN2-160 batch allocation is atomic, FIFO-safe, replayable and fail-closed', {
  timeout: 120_000,
  skip: !sourceUrl && 'requires a fresh disposable PostgreSQL 16 service',
}, async () => {
  guard(sourceUrl);
  const admin = new Pool({ connectionString: sourceUrl, max: 2 });
  const database = `batch_${uuid().replaceAll('-', '')}`;
  let pool;
  let created = false;
  try {
    await admin.query(`CREATE DATABASE "${database}" TEMPLATE renivet_ci`);
    created = true;
    const databaseUrl = new URL(sourceUrl);
    databaseUrl.pathname = `/${database}`;
    pool = new Pool({ connectionString: databaseUrl.toString(), max: 16 });
    const suffix = uuid().replaceAll('-', '');
    const sequenceBase = 100000 + Math.floor(Math.random() * 10000);
    const customer = (await pool.query(`INSERT INTO identity.users(email,state) VALUES($1,'active') RETURNING id`, [`batch-${suffix}@example.invalid`])).rows[0].id;
    const reviewer = (await pool.query(`INSERT INTO identity.users(email,state) VALUES($1,'active') RETURNING id`, [`batch-reviewer-${suffix}@example.invalid`])).rows[0].id;
    const reviewRole = (await pool.query(`INSERT INTO access.roles(role_code,scope_kind,description,is_system) VALUES($1,'global','REN2-160 fixture review role',false) RETURNING id`, [`batch_review_${suffix}`])).rows[0].id;
    const reviewPermission = (await pool.query(`INSERT INTO access.permissions(permission_code,resource,action,description) VALUES('catalog.review','catalog','review','REN2-160 fixture review permission') ON CONFLICT(permission_code) DO UPDATE SET permission_code=EXCLUDED.permission_code RETURNING id`)).rows[0].id;
    await pool.query(`INSERT INTO access.role_permissions(role_id,permission_id) VALUES($1,$2) ON CONFLICT DO NOTHING`, [reviewRole, reviewPermission]);
    await pool.query(`INSERT INTO access.role_assignments(user_id,role_id,scope_type,active_from,granted_by_id) VALUES($1,$2,'global',now(),$3)`, [reviewer, reviewRole, reviewer]);

    async function catalog(brandSlug) {
      const brand = (await pool.query(`INSERT INTO brands.brands(slug,legal_name,display_name,onboarding_state) VALUES($1,$2,$2,'approved') RETURNING id`, [brandSlug, brandSlug])).rows[0].id;
      const category = (await pool.query(`INSERT INTO catalogue.categories(code,name) VALUES($1,$2) RETURNING id`, [`cat-${brandSlug}`, brandSlug])).rows[0].id;
      await pool.query(`INSERT INTO catalogue.category_schema_versions(category_id,version,ruleset_sha256,validator_version) VALUES($1,1,repeat('a',64),'ren2-160-fixture')`, [category]);
      const product = (await pool.query(`INSERT INTO catalogue.products(brand_id,category_id,style_code,title,category_schema_version) VALUES($1,$2,$3,$4,1) RETURNING id`, [brand, category, `STYLE-${brandSlug}`, `${brandSlug} product`])).rows[0].id;
      const variant = (await pool.query(`INSERT INTO catalogue.product_variants(brand_id,product_id,sku,option_signature,options,variant_state) VALUES($1,$2,$3,'default','{}','ACTIVE') RETURNING id`, [brand, product, `SKU-${suffix.slice(0, 20)}-${brandSlug.startsWith('first') ? 'A' : 'B'}`])).rows[0].id;
      const revision = (await pool.query(`INSERT INTO catalogue.product_revisions(brand_id,product_id,content_version,content_snapshot,content_sha256,submitted_by,review_state,category_id,category_schema_version) VALUES($1,$2,1,'{}',repeat('b',64),$3,'SUBMITTED',$4,1) RETURNING id`, [brand, product, customer, category])).rows[0].id;
      const review = (await pool.query(`INSERT INTO catalogue.product_qc_reviews(brand_id,product_id,revision_id,reviewer_user_id,decision,reason_code) VALUES($1,$2,$3,$4,'APPROVED','BATCH_FIXTURE') RETURNING id`, [brand, product, revision, reviewer])).rows[0].id;
      await pool.query(`INSERT INTO catalogue.product_qc_review_events(brand_id,product_id,revision_id,decision_id,reviewer_user_id,decision,reason_code,previous_review_state,next_review_state,product_row_version) VALUES($1,$2,$3,$4,$5,'APPROVED','BATCH_FIXTURE','SUBMITTED','APPROVED',1)`, [brand, product, revision, review, reviewer]);
      await pool.query(`INSERT INTO catalogue.product_review_decision_receipts(brand_id,product_id,revision_id,actor_user_id,idempotency_key,request_sha256,decision,decision_id,response_payload) VALUES($1,$2,$3,$4,$5,repeat('c',64),'APPROVED',$6,'{}')`, [brand, product, revision, reviewer, `review-${brandSlug}`, review]);
      await pool.query(`UPDATE catalogue.product_revisions SET review_state='APPROVED' WHERE id=$1`, [revision]);
      await pool.query(`UPDATE catalogue.products SET publication_state='PUBLISHED',published_revision_id=$2,published_approval_id=$3,published_approval_decision='APPROVED' WHERE id=$1`, [product, revision, review]);
      const location = (await pool.query(`INSERT INTO inventory.stock_locations(brand_id,location_code,name) VALUES($1,$2,$3) RETURNING id`, [brand, `LOC-${brandSlug}`, brandSlug])).rows[0].id;
      await pool.query(`INSERT INTO inventory.stock_balances(brand_id,variant_id,location_id,physical_on_hand,row_version) VALUES($1,$2,$3,3,1)`, [brand, variant, location]);
      return { brand, variant, location };
    }
    const first = await catalog(`first-${suffix}`);
    const second = await catalog(`second-${suffix}`);
    const repository = new InventoryPostgresRepository({ pool });

    async function admission(lines, sequence, commandHash = String(sequence).repeat(64).slice(0, 64)) {
      const quote = (await pool.query(`INSERT INTO commerce.quotes(customer_id,method,currency,amount_minor,expires_at,address_snapshot,rule_snapshot,carrier_snapshot,quote_hash) VALUES($1,'COD','INR',100,now()+interval '1 hour','{}','{}','{}',$2) RETURNING id`, [customer, commandHash])).rows[0].id;
      const admissionId = uuid();
      const keys = [...new Set(lines.map((line) => line.poolKey))];
      await pool.query(`INSERT INTO commerce.admission_requests(id,quote_id,method,cod_request_key,acceptance_sequence,command_hash,canonical_lines,pool_keys,state) VALUES($1,$2,'COD',$3,$4,$5,$6::jsonb,$7,'ACCEPTED')`, [admissionId, quote, `cod:batch:${suffix}:${sequence}`, sequence, commandHash, JSON.stringify(lines), keys]);
      const sourceEventId = (await pool.query(`INSERT INTO platform.outbox_events(aggregate_type,aggregate_id,event_type,event_version,event_payload,event_key) VALUES('checkout.order',$1,'checkout.accepted',2,$2::jsonb,$3) RETURNING id`, [admissionId, JSON.stringify({ admissionId, method: 'COD', acceptedSequence: sequence, commandHash }), `batch-accepted-${suffix}-${sequence}`])).rows[0].id;
      return { admissionId, sourceEventId, commandHash };
    }

    const firstPool = poolKey(first.brand, first.variant, first.location);
    const secondPool = poolKey(second.brand, second.variant, second.location);
    const lines = [
      { checkoutLineId: uuid(), brandId: first.brand, variantId: first.variant, locationId: first.location, quantity: 1, poolKey: firstPool },
      { checkoutLineId: uuid(), brandId: first.brand, variantId: first.variant, locationId: first.location, quantity: 2, poolKey: firstPool },
      { checkoutLineId: uuid(), brandId: second.brand, variantId: second.variant, locationId: second.location, quantity: 1, poolKey: secondPool },
    ];
    const firstAdmission = await admission(lines, sequenceBase);
    const auth = worker(first.brand, firstAdmission.sourceEventId, { allowedBrands: [second.brand] });
    const allocated = await repository.allocateBatchTrusted(auth, { admissionId: firstAdmission.admissionId, acceptedSequence: sequenceBase, commandHash: firstAdmission.commandHash, idempotencyKey: `batch:${suffix}:one` });
    assert.equal(allocated.eventVersion, 2);
    assert.equal(allocated.allocations.length, 3);
    assert.equal((await pool.query(`SELECT allocated_not_dispatched FROM inventory.stock_balances WHERE brand_id=$1 AND variant_id=$2 AND location_id=$3`, [first.brand, first.variant, first.location])).rows[0].allocated_not_dispatched, '3');
    assert.equal((await pool.query(`SELECT count(*)::integer AS count FROM inventory.batch_allocation_receipt_lines WHERE receipt_id=(SELECT id FROM inventory.batch_allocation_receipts WHERE admission_id=$1)`, [firstAdmission.admissionId])).rows[0].count, 3);

    const replay = await repository.allocateBatchTrusted(auth, { admissionId: firstAdmission.admissionId, acceptedSequence: sequenceBase, commandHash: firstAdmission.commandHash, idempotencyKey: `batch:${suffix}:one` });
    assert.equal(replay.replayed, true);
    await assert.rejects(repository.allocateBatchTrusted(auth, { admissionId: firstAdmission.admissionId, acceptedSequence: sequenceBase, commandHash: 'f'.repeat(64), idempotencyKey: `batch:${suffix}:one` }), (error) => ['ADMISSION_NOT_ELIGIBLE', 'IDEMPOTENCY_KEY_REUSED'].includes(error?.response?.code));

    const unauthorized = worker(first.brand, firstAdmission.sourceEventId, { purpose: 'inventory.allocate', allowedBrands: [second.brand] });
    await assert.rejects(repository.allocateBatchTrusted(unauthorized, { admissionId: firstAdmission.admissionId, acceptedSequence: sequenceBase, commandHash: firstAdmission.commandHash, idempotencyKey: `batch:${suffix}:forged` }), (error) => error?.response?.code === 'WORKER_AUTHORIZATION_DENIED');

    const shortageLines = [{ checkoutLineId: uuid(), brandId: first.brand, variantId: first.variant, locationId: first.location, quantity: 4, poolKey: firstPool }];
    const shortage = await admission(shortageLines, sequenceBase + 1, '2'.repeat(64));
    await assert.rejects(repository.allocateBatchTrusted(worker(first.brand, shortage.sourceEventId), { admissionId: shortage.admissionId, acceptedSequence: sequenceBase + 1, commandHash: shortage.commandHash, idempotencyKey: `batch:${suffix}:shortage` }), (error) => error?.response?.code === 'BATCH_INSUFFICIENT_STOCK');
    assert.equal((await pool.query(`SELECT allocated_not_dispatched FROM inventory.stock_balances WHERE brand_id=$1 AND variant_id=$2 AND location_id=$3`, [first.brand, first.variant, first.location])).rows[0].allocated_not_dispatched, '3');
    await pool.query(`UPDATE commerce.admission_requests SET state='REJECTED' WHERE id=$1`, [shortage.admissionId]);

    const concurrentLines = [{ checkoutLineId: uuid(), brandId: second.brand, variantId: second.variant, locationId: second.location, quantity: 1, poolKey: secondPool }];
    const concurrent = await admission(concurrentLines, sequenceBase + 2, '3'.repeat(64));
    const concurrentAuth = () => worker(second.brand, concurrent.sourceEventId);
    const command = { admissionId: concurrent.admissionId, acceptedSequence: sequenceBase + 2, commandHash: concurrent.commandHash, idempotencyKey: `batch:${suffix}:race` };
    const race = await Promise.all([repository.allocateBatchTrusted(concurrentAuth(), command), repository.allocateBatchTrusted(concurrentAuth(), command)]);
    assert.equal(new Set(race.map((item) => item.allocations?.[0]?.allocationId)).size, 1);
    assert.equal((await pool.query(`SELECT count(*)::integer AS count FROM inventory.stock_allocations WHERE checkout_id=$1`, [concurrent.admissionId])).rows[0].count, 1);

    const recovery = await admission([{ checkoutLineId: uuid(), brandId: first.brand, variantId: first.variant, locationId: first.location, quantity: 1, poolKey: firstPool }], sequenceBase + 3, '4'.repeat(64));
    await pool.query(`UPDATE inventory.stock_balances SET physical_on_hand=4,row_version=row_version+1 WHERE brand_id=$1 AND variant_id=$2 AND location_id=$3`, [first.brand, first.variant, first.location]);
    const recovered = await repository.allocateBatchTrusted(worker(first.brand, recovery.sourceEventId), { admissionId: recovery.admissionId, acceptedSequence: sequenceBase + 3, commandHash: recovery.commandHash, idempotencyKey: `batch:${suffix}:recovery` });
    assert.equal(recovered.state, 'ALLOCATED');
  } finally {
    await pool?.end();
    if (created) await admin.query(`DROP DATABASE "${database}"`);
    await admin.end();
  }
});
