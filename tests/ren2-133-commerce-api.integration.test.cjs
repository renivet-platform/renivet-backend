const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Client } = require('pg');
const CSRF_KEY = crypto.randomBytes(32).toString('base64url');
process.env.AUTH_CSRF_HMAC_KEY = CSRF_KEY;
process.env.AUTH_ALLOWED_ORIGINS = 'http://localhost:3000';
const { NestFactory } = require('@nestjs/core');
const { FastifyAdapter } = require('@nestjs/platform-fastify');
const { AppModule } = require('../dist/app.module');

const databaseUrl = process.env.RENIVET_TEST_DATABASE_URL;
const redisUrl = process.env.RENIVET_TEST_REDIS_URL;
const enabled = process.env.RENIVET_TEST_COMMERCE_API === '1';
function assertDisposableServices() {
  assert.ok(databaseUrl && redisUrl, 'explicit disposable services required');
  const db = new URL(databaseUrl);
  assert.equal(db.protocol, 'postgresql:');
  assert.ok(['127.0.0.1', 'localhost'].includes(db.hostname));
  assert.ok(db.port && Number(db.port) > 0 && Number(db.port) <= 65535);
  assert.equal(db.pathname, '/renivet_commerce_ci');
  assert.equal(decodeURIComponent(db.username), 'renivet_ci');
  assert.equal(db.search, '', 'database URL overrides are forbidden');
  assert.equal(db.hash, '');
  const redis = new URL(redisUrl);
  assert.equal(redis.protocol, 'redis:');
  assert.ok(['127.0.0.1', 'localhost'].includes(redis.hostname));
  assert.ok(redis.port && Number(redis.port) > 0 && Number(redis.port) <= 65535);
  assert.ok(['', '/', '/0'].includes(redis.pathname));
  assert.equal(redis.search, '');
  assert.equal(redis.hash, '');
}
const ORIGIN = 'http://localhost:3000';
const U1 = '10000000-0000-4000-8000-000000000001';
const U2 = '10000000-0000-4000-8000-000000000002';
const BRAND = '20000000-0000-4000-8000-000000000001';
const CAT = '30000000-0000-4000-8000-000000000001';
const SCHEMA = '30000000-0000-4000-8000-000000000002';
const PRODUCT = '40000000-0000-4000-8000-000000000001';
const REVISION = '40000000-0000-4000-8000-000000000002';
const VARIANT = '50000000-0000-4000-8000-000000000001';
const PRICE = '50000000-0000-4000-8000-000000000002';
const LOCATION = '60000000-0000-4000-8000-000000000001';
const TOKEN1 = crypto.randomBytes(32).toString('base64url');
const TOKEN2 = crypto.randomBytes(32).toString('base64url');
const ROLE = '70000000-0000-4000-8000-000000000001';
const PERMISSION = '70000000-0000-4000-8000-000000000002';
const hash = (v) => crypto.createHash('sha256').update(v).digest('hex');
const csrf = (v) => crypto.createHmac('sha256', CSRF_KEY).update(`renivet-csrf-v1\0${v}`).digest('base64url');

async function seed() {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
  const check = (await client.query("SELECT current_database() AS db, current_user AS role, current_setting('server_version_num')::int AS version")).rows[0];
  assert.equal(check.db, 'renivet_commerce_ci');
  assert.equal(check.role, 'renivet_ci');
  assert.ok(check.version >= 160000 && check.version < 170000, 'requires PostgreSQL 16');
  // This reset is limited to the dedicated commerce fixture database.
  await client.query('TRUNCATE commerce.customer_command_receipts, commerce.cart_line_commands, commerce.buy_now_intents, commerce.cart_lines, commerce.carts, commerce.addresses RESTART IDENTITY CASCADE');
  await client.query('TRUNCATE catalogue.variant_prices, catalogue.product_variants, catalogue.products, catalogue.category_schema_versions, catalogue.categories, inventory.stock_balances, inventory.stock_locations, brands.brands, identity.user_sessions, identity.users RESTART IDENTITY CASCADE');
  await client.query('DELETE FROM access.role_assignments WHERE user_id=$1', [U2]);
  await client.query('DELETE FROM access.role_permissions WHERE role_id=$1', [ROLE]);
  await client.query('DELETE FROM access.roles WHERE id=$1', [ROLE]);
  await client.query(`INSERT INTO identity.users(id,email,display_name,state,email_verified_at) VALUES ($1,'a@example.test','A','active',now()),($2,'b@example.test','B','active',now())`, [U1,U2]);
  await client.query(`INSERT INTO identity.user_sessions(user_id,token_hash,expires_at,absolute_expires_at) VALUES ($1,$2,now()+interval '1 hour',now()+interval '2 hours'),($3,$4,now()+interval '1 hour',now()+interval '2 hours')`, [U1,hash(TOKEN1),U2,hash(TOKEN2)]);
  await client.query(`INSERT INTO access.roles(id,role_code,scope_kind,description,is_system) VALUES ($1,'fixture_reviewer','global','fixture',true)`, [ROLE]);
  const permission = await client.query(`INSERT INTO access.permissions(id,permission_code,resource,action,description) VALUES ($1,'catalog.review','catalog','review','fixture') ON CONFLICT(permission_code) DO UPDATE SET updated_at=now() RETURNING id`, [PERMISSION]);
  await client.query(`INSERT INTO access.role_permissions(role_id,permission_id) VALUES ($1,$2)`, [ROLE,permission.rows[0].id]);
  await client.query(`INSERT INTO access.role_assignments(user_id,role_id,scope_type,granted_by_id) VALUES ($1,$2,'global',$3)`, [U2,ROLE,U1]);
  await client.query(`INSERT INTO brands.brands(id,slug,legal_name,display_name,onboarding_state,country_code) VALUES ($1,'fixture-brand','Fixture Brand','Fixture Brand','approved','IN')`, [BRAND]);
  await client.query(`INSERT INTO catalogue.categories(id,code,name,active,schema_version) VALUES ($1,'fixture','Fixture',false,NULL)`, [CAT]);
  await client.query(`INSERT INTO catalogue.category_schema_versions(id,category_id,version,state,ruleset,ruleset_sha256,validator_version) VALUES ($1,$2,1,'DRAFT','{}',repeat('a',64),'v1')`, [SCHEMA,CAT]);
  await client.query(`UPDATE catalogue.category_schema_versions SET state='PUBLISHED',approved_by=$2,published_at=now() WHERE id=$1`, [SCHEMA,U1]);
  await client.query(`UPDATE catalogue.categories SET schema_version=1 WHERE id=$1`, [CAT]);
  await client.query(`INSERT INTO catalogue.products(id,brand_id,category_id,style_code,title,description,category_schema_version,publication_state,qc_state) VALUES ($1,$2,$3,'FIX-001','Fixture Product','Fixture',1,'DRAFT','NOT_SUBMITTED')`, [PRODUCT,BRAND,CAT]);
  await client.query(`INSERT INTO catalogue.product_revisions(id,brand_id,product_id,content_version,content_snapshot,content_sha256,submitted_by,review_state,category_id,category_schema_version) VALUES ($1,$2,$3,1,'{}',repeat('b',64),$4,'APPROVED',$5,1)`, [REVISION,BRAND,PRODUCT,U1,CAT]);
  await client.query(`INSERT INTO catalogue.product_qc_reviews(id,brand_id,product_id,revision_id,reviewer_user_id,decision,reason_code,comment,reviewed_at) VALUES ($1,$2,$3,$4,$5,'APPROVED','FIXTURE_APPROVED','fixture',now())`, [U2,BRAND,PRODUCT,REVISION,U2]);
  await client.query(`UPDATE catalogue.products SET publication_state='PUBLISHED',qc_state='APPROVED',published_revision_id=$2,published_approval_id=$3,published_approval_decision='APPROVED' WHERE id=$1`, [PRODUCT,REVISION,U2]);
  await client.query(`INSERT INTO catalogue.product_variants(id,brand_id,product_id,sku,option_signature,options,variant_state) VALUES ($1,$2,$3,'FIX-SKU','size:M|colour:Blue','{"size":"M","colour":"Blue"}','ACTIVE')`, [VARIANT,BRAND,PRODUCT]);
  await client.query(`INSERT INTO catalogue.variant_prices(id,brand_id,variant_id,amount_minor,mrp_minor,valid_from,price_state,rule_version) VALUES ($1,$2,$3,1000,1200,now(),'APPROVED',1)`, [PRICE,BRAND,VARIANT]);
  await client.query(`INSERT INTO inventory.stock_locations(id,brand_id,location_code,name) VALUES ($1,$2,'FIX-LOC','Fixture')`, [LOCATION,BRAND]);
  await client.query(`INSERT INTO inventory.stock_balances(brand_id,variant_id,location_id,physical_on_hand) VALUES ($1,$2,$3,5)`, [BRAND,VARIANT,LOCATION]);
  } finally { await client.end(); }
}

function headers(token, key, mutating = true) {
  return { cookie: `__Host-renivet_session=${token}`, origin: ORIGIN, 'sec-fetch-site': 'same-origin', ...(mutating ? { 'x-csrf-token': csrf(token), 'idempotency-key': key } : {}) };
}

async function run() {
  assertDisposableServices();
  await seed();
  process.env.DATABASE_URL = databaseUrl;
  process.env.REDIS_URL = redisUrl;
  process.env.AUTH_CSRF_HMAC_KEY = CSRF_KEY;
  process.env.AUTH_ALLOWED_ORIGINS = ORIGIN;
  process.env.NODE_ENV = 'test';
  const app = await NestFactory.create(AppModule, new FastifyAdapter(), { logger: ['error'] });
  app.setGlobalPrefix('api/v1');
  await app.init();
  const fastify = app.getHttpAdapter().getInstance();
  const request = (opts) => fastify.inject(opts);
  try {
    const a = await request({ method: 'POST', url: '/api/v1/me/addresses', headers: headers(TOKEN1, 'addr-a'), payload: { name:'A',line1:'A street',city:'Pune',state:'MH',pin:'411001',phone:'9876543210',isDefault:true } });
    assert.equal(a.statusCode, 201);
    const address = a.json();
    const b = await request({ method: 'GET', url: '/api/v1/me/addresses', headers: headers(TOKEN2, undefined, false) });
    assert.equal(b.statusCode, 200);
    assert.equal(b.json().addresses.length, 0, 'customer B cannot read customer A addresses');
    const foreign = await request({ method: 'PATCH', url: `/api/v1/me/addresses/${address.id}`, headers: { ...headers(TOKEN2, 'foreign'), 'if-match': String(address.rowVersion) }, payload: { name:'B',line1:'B street',city:'Pune',state:'MH',pin:'411001',phone:'9876543210' } });
    assert.notEqual(foreign.statusCode, 200, 'customer B cannot mutate customer A address');
    const replay1 = await request({ method: 'POST', url: '/api/v1/me/addresses', headers: headers(TOKEN1, 'addr-replay'), payload: { name:'Replay',line1:'R street',city:'Pune',state:'MH',pin:'411001',phone:'9876543210' } });
    const replay2 = await request({ method: 'POST', url: '/api/v1/me/addresses', headers: headers(TOKEN1, 'addr-replay'), payload: { name:'Replay',line1:'R street',city:'Pune',state:'MH',pin:'411001',phone:'9876543210' } });
    assert.equal(replay1.statusCode, 201); assert.equal(replay2.statusCode, 201); assert.equal(replay1.json().id, replay2.json().id);
    const changed = await request({ method: 'POST', url: '/api/v1/me/addresses', headers: headers(TOKEN1, 'addr-replay'), payload: { name:'Changed',line1:'R street',city:'Pune',state:'MH',pin:'411001',phone:'9876543210' } });
    assert.equal(changed.statusCode, 409);
    const addr2 = await request({ method: 'POST', url: '/api/v1/me/addresses', headers: headers(TOKEN1, 'addr-2'), payload: { name:'A2',line1:'A2 street',city:'Pune',state:'MH',pin:'411001',phone:'9876543210' } });
    const addr3 = await request({ method: 'POST', url: '/api/v1/me/addresses', headers: headers(TOKEN1, 'addr-3'), payload: { name:'A3',line1:'A3 street',city:'Pune',state:'MH',pin:'411001',phone:'9876543210' } });
    const defaults = await Promise.all([addr2, addr3].map((r, i) => request({ method:'POST', url:`/api/v1/me/addresses/${r.json().id}/default`, headers:{...headers(TOKEN1,`default-${i}`),'if-match':String(r.json().rowVersion)} })));
    assert.ok(defaults.every((r) => [201, 409].includes(r.statusCode)), 'concurrent default mutations are serialized');
    const addresses = await request({ method:'GET',url:'/api/v1/me/addresses',headers:headers(TOKEN1,undefined,false) });
    assert.equal(addresses.json().addresses.filter((x) => x.isDefault).length, 1, 'one active default remains after concurrent selection');
    const stale = await request({ method:'PATCH',url:`/api/v1/me/addresses/${address.id}`,headers:{...headers(TOKEN1,'stale-address'),'if-match':'1'},payload:{name:'Stale',line1:'S street',city:'Pune',state:'MH',pin:'411001',phone:'9876543210'} });
    assert.equal(stale.statusCode,409,'stale address version is rejected');
    const add1 = await request({ method:'POST',url:'/api/v1/me/cart/lines',headers:headers(TOKEN1,'cart-add'),payload:{variantId:VARIANT,quantity:3} });
    assert.equal(add1.statusCode,201);
    const addReplay = await request({ method:'POST',url:'/api/v1/me/cart/lines',headers:headers(TOKEN1,'cart-add'),payload:{variantId:VARIANT,quantity:3} });
    assert.equal(addReplay.statusCode,201); assert.deepEqual(addReplay.json(),add1.json());
    const over = await request({ method:'POST',url:'/api/v1/me/cart/lines',headers:headers(TOKEN1,'cart-over'),payload:{variantId:VARIANT,quantity:3} });
    assert.equal(over.statusCode,409,'cumulative cart quantity cannot exceed ATP');
    const line = add1.json().line;
    const update1 = await request({ method:'PATCH',url:`/api/v1/me/cart/lines/${line.id}`,headers:{...headers(TOKEN1,'cart-update'),'if-match':String(line.rowVersion)},payload:{quantity:2} });
    assert.equal(update1.statusCode,200);
    const updateReplay = await request({ method:'PATCH',url:`/api/v1/me/cart/lines/${line.id}`,headers:{...headers(TOKEN1,'cart-update'),'if-match':String(line.rowVersion)},payload:{quantity:2} });
    assert.equal(updateReplay.statusCode,200); assert.deepEqual(updateReplay.json(),update1.json());
    const updateConflict = await request({ method:'PATCH',url:`/api/v1/me/cart/lines/${line.id}`,headers:{...headers(TOKEN1,'cart-update'),'if-match':String(line.rowVersion)},payload:{quantity:1} });
    assert.equal(updateConflict.statusCode,409);
    const remove1 = await request({ method:'DELETE',url:`/api/v1/me/cart/lines/${line.id}`,headers:{...headers(TOKEN1,'cart-remove'),'if-match':String(update1.json().line.rowVersion)} });
    assert.equal(remove1.statusCode,200);
    const removeReplay = await request({ method:'DELETE',url:`/api/v1/me/cart/lines/${line.id}`,headers:{...headers(TOKEN1,'cart-remove'),'if-match':String(update1.json().line.rowVersion)} });
    assert.equal(removeReplay.statusCode,200); assert.deepEqual(removeReplay.json(),remove1.json());
    const addAgain = await request({ method:'POST',url:'/api/v1/me/cart/lines',headers:headers(TOKEN1,'cart-add-again'),payload:{variantId:VARIANT,quantity:1} });
    assert.equal(addAgain.statusCode,201);
    const buy = await request({ method:'POST',url:'/api/v1/checkout/buy-now',headers:headers(TOKEN1,'buy-1'),payload:{variantId:VARIANT,quantity:1} });
    assert.equal(buy.statusCode,201);
    const foreignQuote = await request({ method:'POST',url:'/api/v1/checkout/quotes',headers:headers(TOKEN2,'quote-foreign'),payload:{source:'BUY_NOW',buyNowIntentId:buy.json().intentId} });
    assert.equal(foreignQuote.statusCode,404,'Buy Now intent is customer-owned');
    const cart = await request({ method:'GET',url:'/api/v1/me/cart',headers:headers(TOKEN1,undefined,false) });
    assert.equal(cart.json().lines.length,1,'Buy Now leaves bag unchanged');
  } finally { await app.close(); }
}

test('REN2-133 authenticated commerce API acceptance', { skip: !enabled, timeout: 120_000 }, run);
