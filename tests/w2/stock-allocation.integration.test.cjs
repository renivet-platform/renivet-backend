'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createHash, randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const { InventoryPostgresRepository } = require('../../dist/modules/inventory/inventory.repository.js');
const { DurableWorker } = require('../../dist/workers/durable-worker.js');
const { CheckoutAdmissionEventHandler } = require('../../dist/workers/checkout-admission-event.handler.js');
const { OrderCancellationEventHandler } = require('../../dist/workers/order-cancellation-event.handler.js');

const sourceUrl = process.env.RENIVET_TEST_DATABASE_URL;
function disposableUrl(value) {
  assert.ok(value, 'RENIVET_TEST_DATABASE_URL is required for REN2-90/93 PostgreSQL acceptance');
  const url = new URL(value);
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/renivet_ci');
  assert.equal(url.username, 'renivet_ci');
  return url;
}
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
function workerAuthorization(brandId, sourceEventId, purpose = 'inventory.allocate', effect = 'inventory.allocate', principalId = 'renivet.synthetic.w3') {
  return {
    principalId, jobId: randomUUID(), sourceEventId, brandId,
    purpose, effects: [effect], provenance: 'synthetic.accepted-checkout',
    async authorizeEffect(effect, targetBrandId) {
      if (effect !== this.effects[0] || targetBrandId !== brandId) {
        throw Object.assign(new Error('worker authorization denied'), { code: 'WORKER_AUTHORIZATION_DENIED' });
      }
    },
  };
}

test('REN2-90/93 serializes checkout allocation and lifecycle effects exactly once', {
  timeout: 120_000,
  skip: !sourceUrl && 'requires a fresh disposable PostgreSQL 16 service',
}, async (t) => {
  const baseUrl = disposableUrl(sourceUrl);
  const database = `allocation_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: baseUrl.toString(), max: 1 });
  let pool;
  let created = false;
  try {
    await admin.query(`CREATE DATABASE "${database}" TEMPLATE renivet_ci`);
    created = true;
    const databaseUrl = new URL(baseUrl);
    databaseUrl.pathname = `/${database}`;
    pool = new Pool({ connectionString: databaseUrl.toString(), max: 64, connectionTimeoutMillis: 15_000 });
    const version = await pool.query('SHOW server_version_num');
    assert.ok(Number(version.rows[0].server_version_num) >= 160000 && Number(version.rows[0].server_version_num) < 170000);

    const suffix = randomUUID().replaceAll('-', '');
    const ownerId = (await pool.query(`INSERT INTO identity.users(email,state) VALUES($1,'active') RETURNING id`, [`allocator-${suffix}@example.invalid`])).rows[0].id;
    const grantorId = (await pool.query(`INSERT INTO identity.users(email,state) VALUES($1,'active') RETURNING id`, [`allocator-grantor-${suffix}@example.invalid`])).rows[0].id;
    const brandId = (await pool.query(`INSERT INTO brands.brands(slug,legal_name,display_name,onboarding_state)
      VALUES($1,'Allocator test','Allocator test','approved') RETURNING id`, [`allocator-${suffix}`])).rows[0].id;
    const foreignBrandId = (await pool.query(`INSERT INTO brands.brands(slug,legal_name,display_name,onboarding_state)
      VALUES($1,'Foreign test','Foreign test','approved') RETURNING id`, [`allocator-foreign-${suffix}`])).rows[0].id;
    await pool.query(`INSERT INTO brands.brand_memberships(brand_id,user_id,membership_state,invited_by_id,joined_at)
      VALUES($1,$2,'active',$3,now())`, [brandId, ownerId, grantorId]);
    const roleId = (await pool.query(`INSERT INTO access.roles(role_code,scope_kind,description,is_system)
      VALUES($1,'brand','REN2-90 disposable role',false) RETURNING id`, [`allocator_${suffix}`])).rows[0].id;
    const permissionId = (await pool.query(`INSERT INTO access.permissions(permission_code,resource,action,description)
      VALUES('inventory.submit','inventory','submit','REN2-90 stock allocation fixture permission')
      ON CONFLICT(permission_code) DO UPDATE SET permission_code=EXCLUDED.permission_code RETURNING id`)).rows[0].id;
    await pool.query('INSERT INTO access.role_permissions(role_id,permission_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [roleId, permissionId]);
    await pool.query(`INSERT INTO access.role_assignments(user_id,role_id,brand_id,scope_type,active_from,granted_by_id)
      VALUES($1,$2,$3,'brand',now(),$4)`, [ownerId, roleId, brandId, grantorId]);

    const categoryId = (await pool.query(`INSERT INTO catalogue.categories(code,name) VALUES($1,'Allocator test') RETURNING id`, [`alloc-${suffix}`])).rows[0].id;
    await pool.query(`INSERT INTO catalogue.category_schema_versions(category_id,version,ruleset_sha256,validator_version)
      VALUES($1,1,repeat('a',64),'ren2-90-fixture')`, [categoryId]);
    const productId = (await pool.query(`INSERT INTO catalogue.products(brand_id,category_id,style_code,title,category_schema_version)
      VALUES($1,$2,$3,'Allocator product',1) RETURNING id`, [brandId, categoryId, `ALLOC-${suffix}`])).rows[0].id;
    const variantId = (await pool.query(`INSERT INTO catalogue.product_variants(brand_id,product_id,sku,option_signature,options)
      VALUES($1,$2,$3,'default','{}'::jsonb) RETURNING id`, [brandId, productId, `ALLOC-${suffix}`])).rows[0].id;
    const foreignCategoryId = (await pool.query(`INSERT INTO catalogue.categories(code,name) VALUES($1,'Foreign test') RETURNING id`, [`alloc-foreign-${suffix}`])).rows[0].id;
    await pool.query(`INSERT INTO catalogue.category_schema_versions(category_id,version,ruleset_sha256,validator_version)
      VALUES($1,1,repeat('b',64),'ren2-90-fixture')`, [foreignCategoryId]);
    const foreignProductId = (await pool.query(`INSERT INTO catalogue.products(brand_id,category_id,style_code,title,category_schema_version)
      VALUES($1,$2,$3,'Foreign product',1) RETURNING id`, [foreignBrandId, foreignCategoryId, `FOREIGN-${suffix}`])).rows[0].id;
    const foreignVariantId = (await pool.query(`INSERT INTO catalogue.product_variants(brand_id,product_id,sku,option_signature,options)
      VALUES($1,$2,$3,'default','{}'::jsonb) RETURNING id`, [foreignBrandId, foreignProductId, `FOREIGN-${suffix}`])).rows[0].id;
    const locationId = (await pool.query(`INSERT INTO inventory.stock_locations(brand_id,location_code,name)
      VALUES($1,$2,'Allocator test') RETURNING id`, [brandId, `A-${suffix}`])).rows[0].id;
    const foreignLocationId = (await pool.query(`INSERT INTO inventory.stock_locations(brand_id,location_code,name)
      VALUES($1,$2,'Foreign allocator test') RETURNING id`, [foreignBrandId, `F-${suffix}`])).rows[0].id;
    const acceptedEvent = async (checkoutId, key, acceptedSequence = 1, lines = [], eventType = 'checkout.accepted') => (await pool.query(`INSERT INTO platform.outbox_events
      (aggregate_type,aggregate_id,event_type,event_version,event_payload,event_key)
      VALUES('checkout.order',$1,$3,1,$2::jsonb,$4) RETURNING id`,
    [checkoutId, JSON.stringify({ brandId, acceptedSequence, lines,
      requestHash: createHash('sha256').update(stable({ brandId, checkoutId, acceptedSequence, lines })).digest('hex') }), eventType, key])).rows[0].id;
    const eligibleEvent = async (checkoutId, key, acceptedSequence, eligibilitySequence, line,
      eventType = 'checkout.allocation_eligible', acceptedType = 'checkout.accepted') => {
      const lines = Array.isArray(line) ? line : [line];
      const acceptedEventId = await acceptedEvent(checkoutId, `${key}:accepted`, acceptedSequence, lines, acceptedType);
      return (await pool.query(`INSERT INTO platform.outbox_events(aggregate_type,aggregate_id,event_type,event_version,event_payload,event_key)
        VALUES('checkout.order',$1,$3,1,$2::jsonb,$4) RETURNING id`,
      [checkoutId, JSON.stringify({ brandId, acceptedEventId, acceptedSequence,
        requestHash: createHash('sha256').update(stable({ brandId, checkoutId, acceptedSequence, lines })).digest('hex'),
        eligibilitySequence, line: lines.length === 1 ? lines[0] : null }), eventType, key])).rows[0].id;
    };

    const repository = new InventoryPostgresRepository({ pool });
    const userContext = { userId: ownerId, brandId, permission: 'inventory.submit' };
    await repository.openingReceipt(userContext, { variantId, locationId, quantity: 3, unit: 'EACH',
      sourceType: 'SYNTHETIC', sourceReference: `three-units-${suffix}` }, `opening-${suffix}`);

    const foreignAuthCheckout = randomUUID();
    const foreignAuthLine = randomUUID();
    const foreignAuthEvent = await acceptedEvent(foreignAuthCheckout, `ren2-90-auth-denial-${suffix}`, 1,
      [{ checkoutLineId: foreignAuthLine, variantId, locationId, quantity: 1 }]);
    await assert.rejects(repository.allocateTrusted(workerAuthorization(foreignBrandId, foreignAuthEvent), {
      brandId, checkoutId: foreignAuthCheckout, checkoutLineId: foreignAuthLine, acceptedSequence: 1, variantId, locationId,
      quantity: 1, idempotencyKey: `foreign-${suffix}`,
    }), (error) => error?.response?.code === 'WORKER_AUTHORIZATION_DENIED' || error?.code === 'WORKER_AUTHORIZATION_DENIED',
    'a different brand principal cannot allocate this stock');
    const foreignSkuCheckout = randomUUID();
    const foreignSkuLine = randomUUID();
    const foreignSkuEvent = await eligibleEvent(foreignSkuCheckout, `ren2-90-foreign-sku-${suffix}`, 1, 1,
      { checkoutLineId: foreignSkuLine, variantId: foreignVariantId, locationId, quantity: 1 });
    await assert.rejects(repository.allocateTrusted(workerAuthorization(brandId, foreignSkuEvent), {
      brandId, checkoutId: foreignSkuCheckout, checkoutLineId: foreignSkuLine, acceptedSequence: 1, variantId: foreignVariantId, locationId,
      quantity: 1, idempotencyKey: `foreign-variant-${suffix}`,
    }), (error) => error?.response?.code === 'STOCK_TARGET_NOT_FOUND', 'a guessed foreign SKU is non-disclosing');
    const foreignLocationCheckout = randomUUID();
    const foreignLocationLine = randomUUID();
    const foreignLocationEvent = await eligibleEvent(foreignLocationCheckout, `ren2-90-foreign-location-${suffix}`, 1, 1,
      { checkoutLineId: foreignLocationLine, variantId, locationId: foreignLocationId, quantity: 1 });
    await assert.rejects(repository.allocateTrusted(workerAuthorization(brandId, foreignLocationEvent), {
      brandId, checkoutId: foreignLocationCheckout, checkoutLineId: foreignLocationLine, acceptedSequence: 1, variantId, locationId: foreignLocationId,
      quantity: 1, idempotencyKey: `foreign-location-${suffix}`,
    }), (error) => error?.response?.code === 'STOCK_TARGET_NOT_FOUND', 'a guessed foreign warehouse is non-disclosing');
    await assert.rejects(pool.query(`INSERT INTO inventory.stock_allocations(brand_id,variant_id,location_id,checkout_id,
      checkout_line_id,accepted_sequence,quantity,allocation_state)
      VALUES($1,$2,$3,$4,$5,1,1,'ALLOCATED')`,
    [brandId, variantId, foreignLocationId, randomUUID(), randomUUID()]),
    (error) => error?.code === '23503', 'the database composite pool foreign key rejects a cross-brand location');
    const unverifiedCheckout = randomUUID();
    const unverifiedLine = randomUUID();
    const unverifiedEvent = await eligibleEvent(unverifiedCheckout, `ren2-90-unverified-${suffix}`, 1, 1,
      { checkoutLineId: unverifiedLine, variantId, locationId, quantity: 1 }, 'checkout.allocation_eligible', 'checkout.payment_pending');
    await assert.rejects(repository.allocateTrusted(workerAuthorization(brandId, unverifiedEvent), {
      brandId, checkoutId: unverifiedCheckout, checkoutLineId: unverifiedLine, acceptedSequence: 1,
      variantId, locationId, quantity: 1, idempotencyKey: `unverified-${suffix}`,
    }), (error) => error?.response?.code === 'WORKER_SOURCE_NOT_VERIFIED',
    'unverified and COD-like checkout events cannot consume authoritative stock');
    const multiLineCheckout = randomUUID();
    const firstLine = { checkoutLineId: randomUUID(), variantId, locationId, quantity: 1 };
    const secondLine = { checkoutLineId: randomUUID(), variantId, locationId, quantity: 1 };
    const multiLineEvent = await eligibleEvent(multiLineCheckout, `ren2-90-multiline-${suffix}`, 1, 1, [firstLine, secondLine]);
    await assert.rejects(repository.allocateTrusted(workerAuthorization(brandId, multiLineEvent), {
      brandId, checkoutId: multiLineCheckout, ...firstLine, acceptedSequence: 1, idempotencyKey: `multiline-${suffix}`,
    }), (error) => error?.response?.code === 'CHECKOUT_MULTI_LINE_POLICY_UNRESOLVED',
    'a multi-line accepted order cannot be partially allocated while all-or-none policy is open');

    const requests = await Promise.all(Array.from({ length: 100 }, async (_, index) => {
      const checkoutId = randomUUID();
      const command = { brandId, checkoutId, checkoutLineId: randomUUID(), acceptedSequence: index + 1,
        variantId, locationId, quantity: 1, idempotencyKey: `race-${suffix}-${index}` };
      const sourceEventId = await eligibleEvent(checkoutId, `ren2-90-race-${suffix}-${index}`, index + 1, index + 1,
        { checkoutLineId: command.checkoutLineId, variantId, locationId, quantity: command.quantity });
      return { command, authorization: workerAuthorization(brandId, sourceEventId, 'inventory.allocate',
        'inventory.allocate', index === 0 ? randomUUID() : 'renivet.synthetic.w3') };
    }));
    const firstWave = await Promise.all(requests.map(async ({ command, authorization }) => repository.allocateTrusted(authorization, command)
      .then((result) => ({ command, authorization, result }), (error) => ({ command, authorization, error }))));
    const completedFirstWave = firstWave.filter((item) => item.result).map((item) => item.result);
    const waiting = firstWave.filter((item) => item.error?.response?.code === 'CHECKOUT_ELIGIBLE_HEAD_NOT_READY');
    assert.ok(waiting.length > 0, 'contending successors wait when they arrive before the current W3 eligible head');
    assert.equal(firstWave.length, completedFirstWave.length + waiting.length, 'the race yields only committed results or retryable head waits');
    const tailResults = [];
    for (const { command, authorization } of waiting.sort((left, right) => left.command.acceptedSequence - right.command.acceptedSequence)) {
      tailResults.push(await repository.allocateTrusted(authorization, command));
    }
    const allResults = [...completedFirstWave, ...tailResults];
    const winners = allResults.filter((result) => result.state === 'ALLOCATED');
    const rejected = allResults.filter((result) => result.state === 'PAID_STOCK_UNAVAILABLE');
    assert.equal(winners.length, 3, '100 ordered completions against three units produce exactly three allocations');
    assert.equal(rejected.length, 97);
    assert.equal(new Set(winners.map((result) => result.allocationId)).size, 3);

    const lateCheckout = randomUUID();
    const lateLine = { checkoutLineId: randomUUID(), variantId, locationId, quantity: 1 };
    const lateEvent = await eligibleEvent(lateCheckout, `ren2-91-late-${suffix}`, 102, 102, lateLine);
    await assert.rejects(repository.allocateTrusted(workerAuthorization(brandId, lateEvent), {
      brandId, checkoutId: lateCheckout, ...lateLine, acceptedSequence: 102,
      idempotencyKey: `late-${suffix}`,
    }), (error) => error?.response?.code === 'CHECKOUT_ELIGIBLE_HEAD_NOT_READY',
    'a later W3 eligibility proof cannot overtake the pool head');
    const headCheckout = randomUUID();
    const headLine = { checkoutLineId: randomUUID(), variantId, locationId, quantity: 1 };
    const headEvent = await eligibleEvent(headCheckout, `ren2-91-head-${suffix}`, 101, 101, headLine);
    assert.equal((await repository.allocateTrusted(workerAuthorization(brandId, headEvent), {
      brandId, checkoutId: headCheckout, ...headLine, acceptedSequence: 101,
      idempotencyKey: `head-${suffix}`,
    })).state, 'PAID_STOCK_UNAVAILABLE');
    assert.equal((await repository.allocateTrusted(workerAuthorization(brandId, lateEvent), {
      brandId, checkoutId: lateCheckout, ...lateLine, acceptedSequence: 102,
      idempotencyKey: `late-${suffix}`,
    })).state, 'PAID_STOCK_UNAVAILABLE', 'the later proof proceeds only after the W3 head has a durable outcome');

    const skippedCheckout = randomUUID();
    const skippedLine = { checkoutLineId: randomUUID(), variantId, locationId, quantity: 1 };
    const skippedAcceptedEventId = await acceptedEvent(skippedCheckout, `ren2-91-skipped-accepted-${suffix}`, 103,
      [skippedLine]);
    const skippedRequestHash = createHash('sha256').update(stable({ brandId, checkoutId: skippedCheckout,
      acceptedSequence: 103, lines: [skippedLine] })).digest('hex');
    const skippedEventId = (await pool.query(`INSERT INTO platform.outbox_events
      (aggregate_type,aggregate_id,event_type,event_version,event_payload,event_key)
      VALUES('checkout.order',$1,'checkout.allocation_skipped',1,$2::jsonb,$3) RETURNING id`,
    [skippedCheckout, JSON.stringify({ brandId, acceptedEventId: skippedAcceptedEventId,
      acceptedSequence: 103, eligibilitySequence: 103, requestHash: skippedRequestHash,
      line: skippedLine, reasonCode: 'PREDECESSOR_CANCELLED' }), `ren2-91-skip-${suffix}`])).rows[0].id;
    const skipAuthorization = workerAuthorization(brandId, skippedEventId, 'inventory.admission.skip', 'inventory.admission.skip');
    const skipped = await repository.skipCheckoutAdmission(skipAuthorization, {
      brandId, checkoutId: skippedCheckout, acceptedSequence: 103, acceptedEventId: skippedAcceptedEventId,
      variantId, locationId, eligibilitySequence: 103, reasonCode: 'PREDECESSOR_CANCELLED',
      idempotencyKey: `skip-${suffix}`,
    });
    assert.equal(skipped.state, 'SKIPPED');
    assert.equal((await repository.skipCheckoutAdmission(skipAuthorization, {
      brandId, checkoutId: skippedCheckout, acceptedSequence: 103, acceptedEventId: skippedAcceptedEventId,
      variantId, locationId, eligibilitySequence: 103, reasonCode: 'PREDECESSOR_CANCELLED',
      idempotencyKey: `skip-${suffix}`,
    })).replayed, true, 'duplicate explicit skip proof is idempotent');
    const contradictingAllocationEvent = (await pool.query(`INSERT INTO platform.outbox_events
      (aggregate_type,aggregate_id,event_type,event_version,event_payload,event_key)
      VALUES('checkout.order',$1,'checkout.allocation_eligible',1,$2::jsonb,$3) RETURNING id`,
    [skippedCheckout, JSON.stringify({ brandId, acceptedEventId: skippedAcceptedEventId,
      acceptedSequence: 103, eligibilitySequence: 104, requestHash: skippedRequestHash,
      line: skippedLine }), `ren2-91-contradictory-${suffix}`])).rows[0].id;
    await assert.rejects(repository.allocateTrusted(workerAuthorization(brandId, contradictingAllocationEvent), {
      brandId, checkoutId: skippedCheckout, ...skippedLine, acceptedSequence: 103,
      idempotencyKey: `contradictory-allocation-${suffix}`,
    }), (error) => error?.response?.code === 'CHECKOUT_ADMISSION_OUTCOME_ALREADY_RECORDED',
    'one accepted order cannot be both skipped and allocated under a later pool token');
    await assert.rejects(repository.skipCheckoutAdmission(workerAuthorization(brandId, skippedEventId,
      'inventory.admission.skip', 'inventory.admission.skip'), {
      brandId, checkoutId: randomUUID(), acceptedSequence: 103, acceptedEventId: skippedAcceptedEventId,
      variantId, locationId, eligibilitySequence: 104, reasonCode: 'UNAPPROVED_TIMEOUT',
      idempotencyKey: `invalid-skip-${suffix}`,
    }), (error) => error?.response?.code === 'CHECKOUT_ADMISSION_SKIP_INVALID',
    'W2 cannot create its own timeout/skip policy');
    const independentLocation = (await pool.query(`INSERT INTO inventory.stock_locations(brand_id,location_code,name)
      VALUES($1,$2,'Independent allocator pool') RETURNING id`, [brandId, `I-${suffix}`])).rows[0].id;
    const independentCheckout = randomUUID();
    const independentLine = { checkoutLineId: randomUUID(), variantId, locationId: independentLocation, quantity: 1 };
    const independentEvent = await eligibleEvent(independentCheckout, `ren2-94-independent-pool-${suffix}`, 105, 1,
      independentLine);
    assert.equal((await repository.allocateTrusted(workerAuthorization(brandId, independentEvent), {
      brandId, checkoutId: independentCheckout, ...independentLine, acceptedSequence: 105,
      idempotencyKey: `independent-${suffix}`,
    })).state, 'PAID_STOCK_UNAVAILABLE', 'an independent pool starts at its own eligibility sequence and is not blocked by another pool cursor');

    const winningIndex = requests.findIndex((_, index) => index < 3);
    const replay = await repository.allocateTrusted(requests[winningIndex].authorization, requests[winningIndex].command);
    assert.equal(replay.state, 'ALLOCATED');
    assert.equal(replay.allocationId, winners[0].allocationId);
    assert.equal(replay.replayed, true, 'the same accepted command returns its recorded allocation');
    const changedPrincipal = { ...requests[winningIndex].authorization, principalId: 'renivet.synthetic.other-worker' };
    await assert.rejects(repository.allocateTrusted(changedPrincipal, requests[winningIndex].command),
      (error) => error?.response?.code === 'IDEMPOTENCY_KEY_REUSED',
      'reusing a command key under a different authorized principal is rejected');
    const naturalDuplicate = await repository.allocateTrusted(requests[winningIndex].authorization, {
      ...requests[winningIndex].command, idempotencyKey: `duplicate-${suffix}`,
    });
    assert.equal(naturalDuplicate.allocationId, winners[0].allocationId);
    assert.equal(naturalDuplicate.replayed, true, 'a second delivery key for the accepted line cannot allocate twice');
    const unavailable = await pool.query(`SELECT count(*)::integer AS cases FROM inventory.stock_paid_unavailable_cases
      WHERE brand_id=$1 AND variant_id=$2 AND location_id=$3`, [brandId, variantId, locationId]);
    assert.equal(unavailable.rows[0].cases, 99, 'each paid checkout that lost the last-unit race leaves a recovery obligation');
    const recoveryEvents = await pool.query(`SELECT count(*)::integer AS count FROM platform.outbox_events
      WHERE event_type='inventory.paid_stock_unavailable'`);
    assert.equal(recoveryEvents.rows[0].count, 100, 'paid-no-stock is durably published without claiming a refund, including the independent pool proof');
    const balance = (await pool.query(`SELECT physical_on_hand,allocated_not_dispatched,safety_buffer,quarantined,other_non_sellable
      FROM inventory.stock_balances WHERE brand_id=$1 AND variant_id=$2 AND location_id=$3`, [brandId, variantId, locationId])).rows[0];
    assert.equal(Number(balance.physical_on_hand), 3);
    assert.equal(Number(balance.allocated_not_dispatched), 3, 'A is deducted exactly once');
    assert.equal(Math.max(0, Number(balance.physical_on_hand) - Number(balance.quarantined) - Number(balance.other_non_sellable)
      - Number(balance.allocated_not_dispatched) - Number(balance.safety_buffer)), 0);
    const journal = await pool.query(`SELECT count(*)::integer AS events, count(DISTINCT allocation_id)::integer AS allocations
      FROM inventory.stock_commitment_events WHERE brand_id=$1 AND variant_id=$2 AND location_id=$3`, [brandId, variantId, locationId]);
    assert.deepEqual(journal.rows[0], { events: 3, allocations: 3 });
    const records = await pool.query(`SELECT accepted_sequence::integer FROM inventory.stock_allocations
      WHERE brand_id=$1 AND variant_id=$2 AND location_id=$3 ORDER BY accepted_sequence`, [brandId, variantId, locationId]);
    assert.deepEqual(records.rows.map((row) => row.accepted_sequence).sort((a, b) => a - b),
      winners.map((result) => result.acceptedSequence).sort((a, b) => a - b), 'the durable allocation keeps the supplied accepted order');
    const events = await pool.query(`SELECT count(*)::integer AS total,
        count(*) FILTER (WHERE event_payload->>'eventKind'='COMMITMENT' AND event_version=1)::integer AS allocation_events
      FROM platform.outbox_events WHERE aggregate_id=$1 AND event_type='inventory.stock.changed'`, [variantId]);
    assert.deepEqual(events.rows[0], { total: 5, allocation_events: 3 },
      'genesis, opening receipt and three version-1 allocation events are emitted');

    await repository.movement(userContext, { variantId, locationId, effectKey: `restock-${suffix}`,
      reason: 'SYNTHETIC_RESTOCK', sourceType: 'TEST', sourceReference: `restock-${suffix}`, deltaPhysical: 2 });
    const lifecycleCheckout = randomUUID();
    const lifecycleCommand = { brandId, checkoutId: lifecycleCheckout, checkoutLineId: randomUUID(), acceptedSequence: 106,
      variantId, locationId, quantity: 2, idempotencyKey: `lifecycle-allocate-${suffix}` };
    const lifecycleSourceEvent = await eligibleEvent(lifecycleCheckout, `ren2-93-accepted-${suffix}`, 106, 104,
      { checkoutLineId: lifecycleCommand.checkoutLineId, variantId, locationId, quantity: lifecycleCommand.quantity });
    const lifecycleAllocation = await repository.allocateTrusted(workerAuthorization(brandId, lifecycleSourceEvent), lifecycleCommand);
    assert.equal(lifecycleAllocation.state, 'ALLOCATED');
    const dispatchEventId = (await pool.query(`INSERT INTO platform.outbox_events(aggregate_type,aggregate_id,event_type,event_version,event_payload,event_key)
      VALUES('checkout.order',$1,'checkout.shipment_confirmed',1,$2::jsonb,$3) RETURNING id`,
    [lifecycleCheckout, JSON.stringify({ brandId }), `ren2-93-dispatch-${suffix}`])).rows[0].id;
    const wrongDispatchSource = await acceptedEvent(lifecycleCheckout, `ren2-93-wrong-dispatch-source-${suffix}`, 106,
      [], 'checkout.accepted');
    const dispatchInput = { brandId, allocationId: lifecycleAllocation.allocationId, quantity: 1,
      expectedBalanceVersion: lifecycleAllocation.balanceVersion, idempotencyKey: `dispatch-${suffix}` };
    await assert.rejects(repository.dispatchTrusted(workerAuthorization(brandId, wrongDispatchSource,
      'inventory.dispatch', 'inventory.dispatch'), { ...dispatchInput, idempotencyKey: `wrong-source-${suffix}` }),
    (error) => error?.response?.code === 'WORKER_SOURCE_NOT_VERIFIED', 'dispatch requires a shipment-confirmed source event');
    const dispatched = await repository.dispatchTrusted(workerAuthorization(brandId, dispatchEventId,
      'inventory.dispatch', 'inventory.dispatch'), dispatchInput);
    assert.equal(dispatched.state, 'PARTIALLY_SHIPPED');
    assert.equal(dispatched.dispatchedQuantity, 1);
    const dispatchReplay = await repository.dispatchTrusted(workerAuthorization(brandId, dispatchEventId,
      'inventory.dispatch', 'inventory.dispatch'), dispatchInput);
    assert.equal(dispatchReplay.replayed, true);
    await assert.rejects(repository.dispatchTrusted(workerAuthorization(brandId, dispatchEventId,
      'inventory.dispatch', 'inventory.dispatch'), { ...dispatchInput, idempotencyKey: `stale-dispatch-${suffix}` }),
    (error) => error?.response?.code === 'STOCK_VERSION_CONFLICT', 'dispatch requires the current pool version');
    const dispatchJournal = await pool.query(`SELECT count(*)::integer AS count,
        bool_and(actor_service_principal='renivet.synthetic.w3' AND source_event_id=$2) AS provenance_recorded
      FROM inventory.stock_events WHERE brand_id=$1 AND business_effect_key LIKE $3`,
    [brandId, dispatchEventId, `dispatch.${lifecycleAllocation.allocationId}.%`]);
    assert.equal(dispatchJournal.rows[0].count, 2, 'dispatch journals A release and physical decrement separately');
    assert.equal(dispatchJournal.rows[0].provenance_recorded, true);

    const cancelEventId = (await pool.query(`INSERT INTO platform.outbox_events(aggregate_type,aggregate_id,event_type,event_version,event_payload,event_key)
      VALUES('checkout.order',$1,'checkout.cancelled',1,$2::jsonb,$3) RETURNING id`,
    [lifecycleCheckout, JSON.stringify({ brandId }), `ren2-93-cancel-${suffix}`])).rows[0].id;
    const cancelInput = { brandId, allocationId: lifecycleAllocation.allocationId,
      expectedBalanceVersion: dispatched.balanceVersion, idempotencyKey: `cancel-${suffix}` };
    const cancelled = await repository.releaseTrusted(workerAuthorization(brandId, cancelEventId,
      'inventory.release', 'inventory.release'), cancelInput);
    assert.equal(cancelled.state, 'CANCELLED');
    assert.equal(cancelled.releasedQuantity, 1);
    assert.equal(cancelled.dispatchedQuantity, 1);
    const cancelReplay = await repository.releaseTrusted(workerAuthorization(brandId, cancelEventId,
      'inventory.release', 'inventory.release'), cancelInput);
    assert.equal(cancelReplay.replayed, true, 'a duplicate cancellation cannot release A twice');
    await assert.rejects(repository.releaseTrusted(workerAuthorization(brandId, cancelEventId,
      'inventory.release', 'inventory.release'), { ...cancelInput, expectedBalanceVersion: dispatched.balanceVersion + 1 }),
    (error) => error?.response?.code === 'IDEMPOTENCY_KEY_REUSED', 'a changed cancellation retry cannot reuse its receipt key');
    const lifecycleBalance = (await pool.query(`SELECT physical_on_hand,allocated_not_dispatched,row_version FROM inventory.stock_balances
      WHERE brand_id=$1 AND variant_id=$2 AND location_id=$3`, [brandId, variantId, locationId])).rows[0];
    assert.equal(Number(lifecycleBalance.physical_on_hand), 4, 'shipping decreases P only for dispatched units');
    assert.equal(Number(lifecycleBalance.allocated_not_dispatched), 3, 'dispatch releases shipped A and cancellation releases only unshipped A');

    // REN2-164: cancellation event is registered with the durable worker and
    // releases the remaining allocation through the trusted W2 contract.
    // Keep this proof on the independent pool. The main pool's accepted
    // sequence is intentionally still exercising the 107/108 head ordering
    // below; using sequence 109 there would be an invalid fixture gap.
    const workerLocation = (await pool.query(`INSERT INTO inventory.stock_locations(brand_id,location_code,name)
      VALUES($1,$2,'Cancellation worker pool') RETURNING id`, [brandId, `C-${suffix}`])).rows[0].id;
    await repository.openingReceipt(userContext, { variantId, locationId: workerLocation, quantity: 1, unit: 'EACH',
      sourceType: 'SYNTHETIC', sourceReference: `cancel-restock-${suffix}` }, `cancel-restock-${suffix}`);
    const workerCancelCheckout = randomUUID();
    const workerCancelLine = { checkoutLineId: randomUUID(), variantId, locationId: workerLocation, quantity: 1 };
    const workerCancelEvent = await eligibleEvent(workerCancelCheckout, `ren2-164-accepted-${suffix}`, 200, 1, workerCancelLine);
    const workerCancelAllocation = await repository.allocateTrusted(workerAuthorization(brandId, workerCancelEvent), {
      brandId, checkoutId: workerCancelCheckout, checkoutLineId: workerCancelLine.checkoutLineId,
      acceptedSequence: 200, variantId, locationId: workerLocation, quantity: 1, idempotencyKey: `ren2-164-allocation-${suffix}`,
    });
    const cancelQuote = randomUUID();
    const cancelAdmission = randomUUID();
    // The shared disposable template may be provisioned before REN2-137/138;
    // keep this isolated fixture self-contained while CI migrations remain the
    // authoritative schema path.
    await pool.query(`ALTER TABLE commerce.parent_orders
      ADD COLUMN IF NOT EXISTS order_state text NOT NULL DEFAULT 'CONFIRMED',
      ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
      ADD COLUMN IF NOT EXISTS cancellation_reason text`);
    await pool.query(`CREATE OR REPLACE FUNCTION commerce.reject_order_snapshot_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_TABLE_NAME = 'parent_orders' AND (
          to_jsonb(NEW)->>'customer_id' IS DISTINCT FROM to_jsonb(OLD)->>'customer_id' OR
          to_jsonb(NEW)->>'admission_id' IS DISTINCT FROM to_jsonb(OLD)->>'admission_id' OR
          to_jsonb(NEW)->>'amount_minor' IS DISTINCT FROM to_jsonb(OLD)->>'amount_minor' OR
          to_jsonb(NEW)->>'currency' IS DISTINCT FROM to_jsonb(OLD)->>'currency' OR
          to_jsonb(NEW)->>'method' IS DISTINCT FROM to_jsonb(OLD)->>'method' OR
          to_jsonb(NEW)->>'idempotency_key' IS DISTINCT FROM to_jsonb(OLD)->>'idempotency_key' OR
          to_jsonb(NEW)->>'request_hash' IS DISTINCT FROM to_jsonb(OLD)->>'request_hash') THEN
          RAISE EXCEPTION 'order financial snapshot is immutable';
        END IF;
        RETURN NEW;
      END $$`);
    await pool.query(`INSERT INTO commerce.quotes(id,customer_id,method,currency,amount_minor,expires_at,address_snapshot,rule_snapshot,carrier_snapshot,quote_hash)
      VALUES($1,$2,'COD','INR',0,now()+interval '1 hour','{}'::jsonb,'{}'::jsonb,'{}'::jsonb,repeat('a',64))`, [cancelQuote, ownerId]);
    await pool.query(`INSERT INTO commerce.admission_requests(id,quote_id,method,cod_request_key,acceptance_sequence,command_hash,canonical_lines,pool_keys,state)
      VALUES($1,$2,'COD',$3,201,repeat('b',64),$4::jsonb,$5::text[],'COMMITTED')`,
    [cancelAdmission, cancelQuote, `cancel-cod-${suffix}`, JSON.stringify([{ checkoutLineId: workerCancelLine.checkoutLineId,
      variantId, locationId: workerLocation, quantity: 1, poolKey: `pool:${brandId}:${variantId}:${workerLocation}` }]),
      [`pool:${brandId}:${variantId}:${workerLocation}`]]);
    const cancelBrandOrder = randomUUID();
    await pool.query(`INSERT INTO commerce.parent_orders(id,customer_id,admission_id,amount_minor,currency,method,order_state,idempotency_key,request_hash)
      VALUES($1,$2,$3,0,'INR','COD','CANCEL_REQUESTED',$4,repeat('c',64))`, [workerCancelCheckout, ownerId, cancelAdmission, `cancel-parent-${suffix}`]);
    await pool.query(`INSERT INTO commerce.brand_orders(id,parent_id,brand_id,amount_minor,financial_snapshot)
      VALUES($1,$2,$3,0,'{}'::jsonb)`, [cancelBrandOrder, workerCancelCheckout, brandId]);
    await pool.query(`INSERT INTO commerce.order_lines(brand_order_id,brand_id,variant_id,location_id,allocation_id,quantity,unit_minor,tax_minor,shipping_minor,discount_minor,total_minor,currency,line_snapshot)
      VALUES($1,$2,$3,$4,$5,1,0,0,0,0,0,'INR','{}'::jsonb)`,
    [cancelBrandOrder, brandId, variantId, workerLocation, workerCancelAllocation.allocationId]);
    const cancellationEvent = (await pool.query(`INSERT INTO platform.outbox_events
      (aggregate_type,aggregate_id,event_type,event_version,event_payload,event_key)
      VALUES('checkout.order',$1,'order.cancellation.requested',1,$2::jsonb,$3) RETURNING id`,
    [workerCancelCheckout, JSON.stringify({ brandId, lines: [{ allocationId: workerCancelAllocation.allocationId,
      brandId, expectedBalanceVersion: workerCancelAllocation.balanceVersion }] }), `ren2-164-cancel-${suffix}`])).rows[0].id;
    const cancellationWorker = new DurableWorker(pool, [new OrderCancellationEventHandler(repository)], {
      maxAttempts: 1,
      workerAuthorization: {
        async bindJob() {},
        async authorize({ job, event, policy }) {
          return { principalId: 'renivet.synthetic.w3', jobId: job.id, sourceEventId: event.id,
            brandId, purpose: policy.purpose, effects: [...policy.effects], provenance: 'synthetic.cancellation',
            async authorizeEffect(effect, targetBrandId) {
              if (!policy.effects.includes(effect) || targetBrandId !== brandId) throw Object.assign(new Error('denied'), { code: 'WORKER_AUTHORIZATION_DENIED' });
            } };
        },
      },
    });
    assert.equal(await cancellationWorker.enqueueOutboxBatch(), 1,
      'cancellation outbox event is registered with the durable worker before execution');
    const cancellationRun = await cancellationWorker.runOnce('orders.cancellation', `ren2-164-worker-${suffix}`, 1);
    const cancellationJob = await pool.query(`SELECT state,last_error_code FROM platform.durable_jobs WHERE job_kind='orders.cancellation' AND business_key=$1`, [cancellationEvent]);
    assert.equal(cancellationRun.processed, 1, `${JSON.stringify(cancellationRun)} ${JSON.stringify(cancellationJob.rows[0])}`);
    const released = (await pool.query(`SELECT allocation_state,released_quantity FROM inventory.stock_allocations WHERE id=$1`, [workerCancelAllocation.allocationId])).rows[0];
    assert.equal(released.allocation_state, 'CANCELLED');
    assert.equal(Number(released.released_quantity), 1);
    assert.equal((await cancellationWorker.runOnce('orders.cancellation', `ren2-164-worker-replay-${suffix}`, 1)).claimed, 0,
      'completed cancellation event is not replayed');
    const postCancellationDispatchEvent = (await pool.query(`INSERT INTO platform.outbox_events
      (aggregate_type,aggregate_id,event_type,event_version,event_payload,event_key)
      VALUES('checkout.order',$1,'checkout.shipment_confirmed',1,$2::jsonb,$3) RETURNING id`,
    [workerCancelCheckout, JSON.stringify({ brandId }), `ren2-164-dispatch-race-${suffix}`])).rows[0].id;
    await assert.rejects(repository.dispatchTrusted(workerAuthorization(brandId, postCancellationDispatchEvent,
      'inventory.dispatch', 'inventory.dispatch'), { brandId, allocationId: workerCancelAllocation.allocationId,
      quantity: 1, expectedBalanceVersion: workerCancelAllocation.balanceVersion, idempotencyKey: `ren2-164-race-${suffix}` }),
    (error) => error?.response?.code === 'STOCK_ALLOCATION_NOT_DISPATCHABLE', 'dispatch after cancellation is rejected');

    await pool.query(`UPDATE platform.outbox_events SET delivered_at=now(),updated_at=now()
      WHERE event_type IN ('checkout.allocation_eligible','checkout.allocation_skipped') AND delivered_at IS NULL`);
    const admissionWorker = new DurableWorker(pool, [new CheckoutAdmissionEventHandler(repository)], {
      maxAttempts: 2, baseRetryDelayMs: 2_000, maxRetryDelayMs: 2_000, jitterMs: 0, random: () => 0,
      workerAuthorization: {
        async bindJob() {},
        async authorize({ job, event, policy }) {
          return { principalId: 'renivet.synthetic.w3', jobId: job.id, sourceEventId: event.id,
            brandId, purpose: policy.purpose, effects: [...policy.effects], provenance: 'synthetic.accepted-checkout',
            async authorizeEffect(effect, targetBrandId) {
              if (!policy.effects.includes(effect) || targetBrandId !== brandId) throw Object.assign(new Error('denied'), { code: 'WORKER_AUTHORIZATION_DENIED' });
            } };
        },
      },
    });
    const workerSuccessorCheckout = randomUUID();
    const workerSuccessorLine = { checkoutLineId: randomUUID(), variantId, locationId, quantity: 1 };
    const workerSuccessorEvent = await eligibleEvent(workerSuccessorCheckout, `ren2-92-successor-${suffix}`, 108, 106,
      workerSuccessorLine);
    const successorRetry = await admissionWorker.runOnce('inventory.checkout_admission', `ren2-92-worker-${suffix}`, 1);
    assert.equal(successorRetry.retry, 1, 'a W3 proof ahead of the per-pool head receives a durable retry');
    const workerHeadCheckout = randomUUID();
    const workerHeadLine = { checkoutLineId: randomUUID(), variantId, locationId, quantity: 1 };
    const workerHeadEvent = await eligibleEvent(workerHeadCheckout, `ren2-92-head-${suffix}`, 107, 105,
      workerHeadLine);
    assert.equal((await admissionWorker.runOnce('inventory.checkout_admission', `ren2-92-worker-${suffix}`, 1)).processed, 1,
      'the current W3 head commits through the registered worker handler');
    await new Promise((resolve) => setTimeout(resolve, 2_050));
    assert.equal((await admissionWorker.runOnce('inventory.checkout_admission', `ren2-92-worker-${suffix}`, 1)).processed, 1,
      'the retried successor resumes after the head has a durable outcome');
    const workerJobs = await pool.query(`SELECT business_key,state,attempt_count,last_error_code
      FROM platform.durable_jobs WHERE job_kind='inventory.checkout_admission' AND business_key = ANY($1::text[])`,
    [[workerSuccessorEvent, workerHeadEvent]]);
    assert.equal(workerJobs.rowCount, 2);
    assert.ok(workerJobs.rows.every((row) => row.state === 'succeeded'));
    assert.equal(Number(workerJobs.rows.find((row) => row.business_key === workerSuccessorEvent).attempt_count), 2);
    assert.equal(workerJobs.rows.find((row) => row.business_key === workerSuccessorEvent).last_error_code,
      'CHECKOUT_ELIGIBLE_HEAD_NOT_READY', 'only a safe, allowlisted head-wait code is persisted for retry');

    await assert.rejects(pool.query(`UPDATE inventory.stock_allocations SET quantity=quantity+1 WHERE id=$1`,
      [lifecycleAllocation.allocationId]), /STOCK_ALLOCATION_IDENTITY_IMMUTABLE/);
    await assert.rejects(pool.query(`UPDATE inventory.stock_allocations SET allocation_state='DISPATCHED' WHERE id=$1`,
      [lifecycleAllocation.allocationId]), /STOCK_ALLOCATION_LIFECYCLE_STATE_INVALID/);
    const caseId = (await pool.query(`SELECT id FROM inventory.stock_paid_unavailable_cases
      WHERE brand_id=$1 AND variant_id=$2 AND location_id=$3 LIMIT 1`, [brandId, variantId, locationId])).rows[0].id;
    await assert.rejects(pool.query(`UPDATE inventory.stock_paid_unavailable_cases SET reason_code='NO_STOCK_POOL' WHERE id=$1`,
      [caseId]), /STOCK_LEDGER_APPEND_ONLY/);

  } finally {
    await pool?.end();
    if (created) await admin.query(`DROP DATABASE "${database}"`);
    await admin.end();
  }
});

