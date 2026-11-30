const test = require('node:test');
const assert = require('node:assert/strict');
const { StorefrontCatalogService } = require('../dist/modules/storefront/storefront-catalog.service.js');
const uuid = '11111111-1111-4111-8111-111111111111';
const codeIs = code => error => error?.getResponse?.().code === code || error?.response?.code === code;

function service(query = async () => ({ rows: [] })) {
  return new StorefrontCatalogService({ pool: { query } }, { get: () => '' });
}

test('public search validates bounded filters and same-SKU predicates', async () => {
  await assert.rejects(() => service().search({ brandId: 'bad' }), codeIs('SEARCH_FILTER_INVALID'));
  await assert.rejects(() => service().search({ limit: '49' }), codeIs('SEARCH_LIMIT_INVALID'));
  let sql = '';
  const result = service(async statement => { sql = statement; return { rows: [] }; });
  const response = await result.search({ size: 'M', colour: 'Blue', sustainability: 'verified', minPrice: '100', maxPrice: '5000', sort: 'price_asc' });
  assert.deepEqual(response.items, []);
  assert.match(sql, /vf\.options->>'size'/);
  assert.match(sql, /vf\.options->>'colour'/);
  assert.match(sql, /\$4::text IS NULL.*\$5::text IS NULL/s);
  assert.match(sql, /claim_state='VERIFIED'/);
  assert.match(sql, /ORDER BY p\.id,price_minor ASC/);
  assert.match(sql, /SELECT \* FROM listing WHERE .*ORDER BY price_minor ASC/s);
});

test('catalogue outage fails closed and PDP rejects unavailable or malformed products', async () => {
  await assert.rejects(() => new StorefrontCatalogService({ pool: null }, { get: () => '' }).search({}), codeIs('CATALOG_UNAVAILABLE'));
  await assert.rejects(() => service().product('bad'), codeIs('PRODUCT_ID_INVALID'));
  await assert.rejects(() => service(async () => ({ rows: [] })).product(uuid), codeIs('PRODUCT_NOT_FOUND'));
});

test('PDP query is restricted to approved published state and media eligibility', async () => {
  const statements = [];
  const result = service(async statement => { statements.push(statement); if (statements.length === 1) return { rows: [{ id: uuid, brandName: 'Approved', title: 'Piece' }] }; if (statements.length === 2) return { rows: [] }; if (statements.length === 3) return { rows: [] }; return { rows: [] }; });
  const value = await result.product(uuid);
  assert.equal(value.serviceability.state, 'UNAVAILABLE');
  assert.match(statements[0], /onboarding_state='approved'/);
  assert.match(statements[0], /publication_state='PUBLISHED'/);
  assert.match(statements[2], /scan_state='CLEAN'/);
});

test('PDP rejects malformed and foreign variants', async () => {
  await assert.rejects(() => service().product(uuid, 'bad'), codeIs('VARIANT_ID_INVALID'));
  const foreign = '22222222-2222-4222-8222-222222222222';
  const result = service(async (statement) => {
    if (statement.includes('FROM catalogue.products')) return { rows: [{ id: uuid }] };
    if (statement.includes('FROM catalogue.product_variants')) return { rows: [{ id: '33333333-3333-4333-8333-333333333333', sku: 'SKU-1' }] };
    return { rows: [] };
  });
  await assert.rejects(() => result.product(uuid, foreign), codeIs('VARIANT_NOT_BUYABLE'));
});

test('sort-aware cursors are opaque and bound to the selected sort', async () => {
  const cursor = Buffer.from(JSON.stringify({ sort: 'price_asc', value: '1200', id: uuid }), 'utf8').toString('base64url');
  let sql = ''; let values = [];
  await service((statement, params) => { sql = statement; values = params; return { rows: [] }; }).search({ sort: 'price_asc', cursor });
  assert.match(sql, /price_minor > \$9/);
  assert.equal(values[8], '1200');
  assert.equal(values[9], uuid);
  await assert.rejects(() => service().search({ sort: 'title', cursor }), codeIs('SEARCH_CURSOR_INVALID'));
});
