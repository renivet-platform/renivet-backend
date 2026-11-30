'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const money = require('../dist/common/money/inr-money');

test('REN2-38 exact INR conversion and bounds', () => {
  assert.equal(money.rupeesToPaise('12.3'), 1230n);
  assert.equal(money.paiseToRupees(1230n), '12.30');
  assert.equal(money.parsePaise('9223372036854775807'), 9223372036854775807n);
  for (const value of ['1.001', '-1', '1e2', '01', 'NaN']) assert.throws(() => money.rupeesToPaise(value));
  for (const value of ['1.00', '-1', '9223372036854775808']) assert.throws(() => money.parsePaise(value));
  assert.throws(() => money.sumPaise([9223372036854775807n, 1n]));
});

test('REN2-38 parsers reject non-string values without coercion', () => {
  let coerced = false;
  const object = { toString() { coerced = true; return '12'; } };
  for (const value of [0, 12, Number.MAX_SAFE_INTEGER + 1, 12n, null, undefined, true, object, ['12'], new String('12')]) {
    assert.throws(() => money.parsePaise(value), TypeError);
    assert.throws(() => money.rupeesToPaise(value), TypeError);
  }
  assert.equal(coerced, false, 'input objects must not be coerced');
});

test('REN2-38 deterministic exact allocation and conservation', () => {
  const result = money.allocatePaise(100n, ['c', 'a', 'b'].map(id => ({ id, weight: 1n })));
  assert.deepEqual(Object.fromEntries(result.map(x => [x.id, x.amount])), { c: 33n, a: 34n, b: 33n });
  assert.equal(money.sumPaise(result.map(x => x.amount)), 100n);
  assert.throws(() => money.allocatePaise(1n, [{ id: 'a', weight: 0n }]));
  assert.throws(() => money.allocatePaise(1n, [{ id: 'a', weight: 1n }, { id: 'a', weight: 1n }]));
});

test('REN2-38 refund limits and journal balance', () => {
  money.assertRefundWithinCapture(100n, 40n, 60n);
  assert.throws(() => money.assertRefundWithinCapture(100n, 40n, 61n));
  money.assertBalancedJournal([{ currency: 'INR', debit: 100n, credit: 0n }, { currency: 'INR', debit: 0n, credit: 100n }]);
  assert.throws(() => money.assertBalancedJournal([{ currency: 'USD', debit: 1n, credit: 1n }]));
  assert.throws(() => money.assertBalancedJournal([{ currency: 'INR', debit: 1n, credit: 0n }]));
});
