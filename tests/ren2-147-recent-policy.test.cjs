'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_RECENT_PRODUCTS,
  MAX_RECENT_SEARCHES,
  RETENTION_DAYS,
  normalizeSearchQuery,
  pruneRecent,
  isPolicyPubliclyEffective,
} = require('../dist/modules/storefront/recent-policy');

test('recent limits and rolling retention are deterministic', () => {
  assert.equal(MAX_RECENT_PRODUCTS, 20);
  assert.equal(MAX_RECENT_SEARCHES, 10);
  assert.equal(RETENTION_DAYS, 90);
  const now = new Date('2026-11-30T00:00:00Z');
  const items = Array.from({ length: 25 }, (_, index) => ({ key: `k${index}`, occurredAt: new Date(now.getTime() - index * 86_400_000).toISOString() }));
  items.push({ key: 'old', occurredAt: '2026-08-31T23:59:59Z' });
  assert.equal(pruneRecent(items, MAX_RECENT_PRODUCTS, now).length, 20);
  assert.equal(pruneRecent(items, MAX_RECENT_PRODUCTS, now).some((item) => item.key === 'old'), false);
});

test('search queries normalize safely and reject empty or oversized values', () => {
  assert.equal(normalizeSearchQuery('  Handloom   cotton '), 'handloom cotton');
  assert.equal(normalizeSearchQuery(''), null);
  assert.equal(normalizeSearchQuery('x'.repeat(201)), null);
  assert.equal(normalizeSearchQuery(12), null);
});

test('only approved, effective policy versions are public', () => {
  const now = new Date('2026-11-30T00:00:00Z');
  const policy = { state: 'PUBLISHED', approved: true, validFrom: '2026-11-01T00:00:00Z', validTo: '2026-12-01T00:00:00Z' };
  assert.equal(isPolicyPubliclyEffective(policy, now), true);
  assert.equal(isPolicyPubliclyEffective({ ...policy, state: 'DRAFT' }, now), false);
  assert.equal(isPolicyPubliclyEffective({ ...policy, approved: false }, now), false);
  assert.equal(isPolicyPubliclyEffective({ ...policy, validTo: '2026-11-30T00:00:00Z' }, now), false);
});
