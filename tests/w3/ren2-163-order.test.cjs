const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const migration = fs.readFileSync(path.resolve(__dirname, '../../drizzle/0060_ren2_163_order_persistence.sql'), 'utf8');

test('REN2-163 migration exposes an atomic order creation boundary and immutable snapshots', () => {
  assert.match(migration, /CREATE OR REPLACE FUNCTION commerce\.create_parent_order_v1/i);
  assert.match(migration, /IDEMPOTENCY_PAYLOAD_CONFLICT/);
  assert.match(migration, /FOREIGN_ORDER_LINE|ORDER_LINE_NOT_ELIGIBLE/);
  assert.match(migration, /parent_orders_snapshot_immutable/i);
  assert.match(migration, /order_lines_snapshot_immutable/i);
  assert.match(migration, /DEFERRABLE INITIALLY DEFERRED/i);
  assert.match(migration, /parent_orders_customer_idempotency_uq/i);
  assert.match(migration, /quote_lines/);
  assert.match(migration, /stock_allocations/);
});

const url = process.env.REN2_163_DATABASE_URL;
function guard(value) {
  assert.ok(value, 'REN2_163_DATABASE_URL must point to disposable PostgreSQL');
  const parsed = new URL(value);
  assert.equal(parsed.protocol, 'postgresql:');
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname));
  assert.ok(Number.isInteger(Number(parsed.port)) && Number(parsed.port) > 0 && Number(parsed.port) <= 65535);
  assert.equal(decodeURIComponent(parsed.pathname), '/renivet_ci');
  assert.equal(decodeURIComponent(parsed.username), 'renivet_ci');
}

test('REN2-163 disposable PostgreSQL order persistence invariants', { skip: !url }, async () => {
  guard(url);
  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  const customer = crypto.randomUUID();
  const brand = crypto.randomUUID();
  const category = crypto.randomUUID();
  const schemaVersion = crypto.randomUUID();
  const product = crypto.randomUUID();
  const variant = crypto.randomUUID();
  const price = crypto.randomUUID();
  const location = crypto.randomUUID();
  const address = crypto.randomUUID();
  const quote = crypto.randomUUID();
  const quoteLine = crypto.randomUUID();
  const admission = crypto.randomUUID();
  const allocation = crypto.randomUUID();
  const key = `order-${crypto.randomUUID()}`;
  const hash = 'a'.repeat(64);
  const acceptanceSequence = 100000 + Math.floor(Math.random() * 10000);
  try {
    await client.query(`INSERT INTO identity.users(id,state) VALUES ($1,'ACTIVE')`, [customer]);
    await client.query(`INSERT INTO brands.brands(id,slug,legal_name,display_name,onboarding_state,country_code) VALUES ($1,$2,'Synthetic','Synthetic','approved','IN')`, [brand, `synthetic-${brand.slice(0,8)}`]);
    await client.query(`INSERT INTO catalogue.categories(id,code,name,active,schema_version) VALUES ($1,$2,'Synthetic',false,NULL)`, [category, `synthetic-${category.slice(0,8)}`]);
    await client.query(`INSERT INTO catalogue.category_schema_versions(id,category_id,version,state,ruleset,ruleset_sha256,validator_version) VALUES ($1,$2,1,'DRAFT','{}',repeat('a',64),'v1')`, [schemaVersion,category]);
    await client.query(`UPDATE catalogue.category_schema_versions SET state='PUBLISHED',approved_by=$2,published_at=now() WHERE id=$1`, [schemaVersion,customer]);
    await client.query(`UPDATE catalogue.categories SET schema_version=1 WHERE id=$1`, [category]);
    await client.query(`INSERT INTO catalogue.products(id,brand_id,category_id,style_code,title,category_schema_version,publication_state,qc_state) VALUES ($1,$2,$3,'SYN-163','Synthetic',1,'DRAFT','NOT_SUBMITTED')`, [product,brand,category]);
    await client.query(`INSERT INTO catalogue.product_variants(id,brand_id,product_id,sku,option_signature,options,variant_state) VALUES ($1,$2,$3,'SYN-163-M','size:M','{"size":"M"}','ACTIVE')`, [variant,brand,product]);
    await client.query(`INSERT INTO catalogue.variant_prices(id,brand_id,variant_id,amount_minor,mrp_minor,valid_from,price_state,rule_version) VALUES ($1,$2,$3,1250,1500,now(),'APPROVED',1)`, [price,brand,variant]);
    await client.query(`INSERT INTO inventory.stock_locations(id,brand_id,location_code,name) VALUES ($1,$2,'SYN-163','Synthetic')`, [location,brand]);
    await client.query(`INSERT INTO inventory.stock_balances(brand_id,variant_id,location_id,physical_on_hand) VALUES ($1,$2,$3,5)`, [brand,variant,location]);
    await client.query(`INSERT INTO commerce.addresses(id,customer_id,address_data,pin) VALUES ($1,$2,'{"city":"Pune"}','411001')`, [address,customer]);
    await client.query(`INSERT INTO commerce.quotes(id,customer_id,address_id,method,currency,amount_minor,expires_at,address_snapshot,rule_snapshot,carrier_snapshot,quote_hash) VALUES ($1,$2,$3,'COD','INR',1250,now()+interval '1 hour','{"city":"Pune"}','{"taxMinor":0}','{"provider":"SYNTHETIC"}',$4)`, [quote,customer,address,'a'.repeat(64)]);
    await client.query(`INSERT INTO commerce.quote_lines(id,quote_id,brand_id,variant_id,location_id,price_id,publication_version,price_row_version,quantity,unit_minor,tax_minor,shipping_minor,discount_minor,total_minor,snapshot) VALUES ($1,$2,$3,$4,$5,$6,1,1,1,1250,0,0,0,1250,'{"title":"Synthetic"}')`, [quoteLine,quote,brand,variant,location,price]);
    const canonical = [{ checkoutLineId: quoteLine, brandId: brand, variantId: variant, locationId: location, quantity: 1, poolKey: `pool:${brand}:${variant}:${location}` }];
    await client.query(`INSERT INTO commerce.admission_requests(id,quote_id,method,cod_request_key,acceptance_sequence,command_hash,canonical_lines,pool_keys,state) VALUES ($1,$2,'COD',$3,$4,$5,$6::jsonb,$7::text[],'COMMITTED')`, [admission,quote,`cod:${key}`,acceptanceSequence,hash,JSON.stringify(canonical),[`pool:${brand}:${variant}:${location}`]]);
    await client.query(`INSERT INTO inventory.stock_allocations(id,brand_id,variant_id,location_id,checkout_id,checkout_line_id,accepted_sequence,quantity,allocation_state) VALUES ($1,$2,$3,$4,$5,$6,$7,1,'ALLOCATED')`, [allocation,brand,variant,location,admission,quoteLine,acceptanceSequence]);
    const lineInput = [{ checkoutLineId: quoteLine, allocationId: allocation, brandId: brand, variantId: variant, locationId: location, quantity: 1 }];
    const fixtureMatch = await client.query(`SELECT ql.id AS quote_line, sa.id AS allocation, sa.checkout_line_id, sa.allocation_state, ql.brand_id, ql.variant_id, ql.location_id, ql.quantity FROM commerce.quote_lines ql LEFT JOIN inventory.stock_allocations sa ON sa.id=$1 WHERE ql.id=$2`, [allocation,quoteLine]);
    assert.equal(fixtureMatch.rows[0].allocation, allocation, JSON.stringify(fixtureMatch.rows[0]));
    const eligibility = await client.query(`SELECT 1 FROM commerce.quote_lines ql JOIN inventory.stock_allocations sa ON sa.id=$1 AND sa.brand_id=ql.brand_id AND sa.variant_id=ql.variant_id AND sa.location_id=ql.location_id AND sa.checkout_line_id=ql.id AND sa.quantity>=ql.quantity AND sa.allocation_state IN ('ALLOCATED','PARTIALLY_SHIPPED','DISPATCHED') WHERE ql.id=$2 AND ql.quote_id=$3`, [allocation,quoteLine,quote]);
    assert.equal(eligibility.rowCount, 1, JSON.stringify({ fixture: fixtureMatch.rows[0], eligibility: eligibility.rowCount }));
    const created = (await client.query(`SELECT commerce.create_parent_order_v1($1,$2,$3,$4::jsonb) AS value`, [admission,key,hash,JSON.stringify(lineInput)])).rows[0].value;
    const replay = (await client.query(`SELECT commerce.create_parent_order_v1($1,$2,$3,$4::jsonb) AS value`, [admission,key,hash,JSON.stringify(lineInput)])).rows[0].value;
    assert.equal(replay.orderId, created.orderId);
    await assert.rejects(client.query(`SELECT commerce.create_parent_order_v1($1,$2,$3,$4::jsonb)`, [admission,key,'b'.repeat(64),JSON.stringify(lineInput)]), /IDEMPOTENCY_PAYLOAD_CONFLICT/);
    const totals = (await client.query(`SELECT p.amount_minor AS parent, sum(b.amount_minor) AS brands, sum(l.total_minor) AS lines FROM commerce.parent_orders p JOIN commerce.brand_orders b ON b.parent_id=p.id JOIN commerce.order_lines l ON l.brand_order_id=b.id WHERE p.id=$1 GROUP BY p.amount_minor`, [created.orderId])).rows[0];
    assert.equal(Number(totals.parent), 1250); assert.equal(Number(totals.brands), 1250); assert.equal(Number(totals.lines), 1250);
    await assert.rejects(client.query(`UPDATE commerce.parent_orders SET amount_minor=1251 WHERE id=$1`, [created.orderId]), /immutable/);
    const second = new Client({ connectionString: url }); await second.connect();
    const concurrent = await Promise.all([
      client.query(`SELECT commerce.create_parent_order_v1($1,$2,$3,$4::jsonb) AS value`, [admission,key,hash,JSON.stringify(lineInput)]),
      second.query(`SELECT commerce.create_parent_order_v1($1,$2,$3,$4::jsonb) AS value`, [admission,key,hash,JSON.stringify(lineInput)]),
    ]);
    assert.equal(concurrent[0].rows[0].value.orderId, concurrent[1].rows[0].value.orderId);
    await second.end();
    await client.query('BEGIN');
    await assert.rejects(client.query(`SELECT commerce.create_parent_order_v1($1,$2,$3,$4::jsonb)`, [admission,`rollback-${key}`,'b'.repeat(64),JSON.stringify(lineInput)]), /IDEMPOTENCY_PAYLOAD_CONFLICT/);
    await client.query('ROLLBACK');
  } catch (error) {
    throw error;
  } finally {
    await client.query('DELETE FROM commerce.parent_orders WHERE customer_id=$1', [customer]).catch(() => {});
    await client.query('DELETE FROM commerce.admission_requests WHERE quote_id=$1', [quote]).catch(() => {});
    await client.query('DELETE FROM commerce.quotes WHERE id=$1', [quote]).catch(() => {});
    await client.query('DELETE FROM commerce.addresses WHERE id=$1', [address]).catch(() => {});
    await client.query('DELETE FROM inventory.stock_balances WHERE brand_id=$1', [brand]).catch(() => {});
    await client.query('DELETE FROM inventory.stock_locations WHERE id=$1', [location]).catch(() => {});
    await client.query('DELETE FROM catalogue.variant_prices WHERE id=$1', [price]).catch(() => {});
    await client.query('DELETE FROM catalogue.product_variants WHERE id=$1', [variant]).catch(() => {});
    await client.query('DELETE FROM catalogue.products WHERE id=$1', [product]).catch(() => {});
    await client.query('DELETE FROM catalogue.category_schema_versions WHERE id=$1', [schemaVersion]).catch(() => {});
    await client.query('DELETE FROM catalogue.categories WHERE id=$1', [category]).catch(() => {});
    await client.query('DELETE FROM brands.brands WHERE id=$1', [brand]).catch(() => {});
    await client.query('DELETE FROM identity.users WHERE id=$1', [customer]).catch(() => {});
    await client.end();
  }
});
