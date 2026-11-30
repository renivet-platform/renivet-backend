'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, writeFileSync, rmSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const run = (...args) => spawnSync(process.execPath, ['scripts/w3-contract-pipeline.cjs', ...args], { cwd: root, encoding: 'utf8' });
test('current live contract and generated collection agree', () => {
  const result = run();
  assert.equal(result.status, 0, result.stderr);
});
test('unreviewed W3 route is rejected even with a renamed path parameter', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ren2-177-'));
  try {
    const doc = JSON.parse(readFileSync(path.join(root, 'openapi/renivet.openapi.json')));
    doc.paths['/api/v1/me/addresses/{differentName}'] = {patch: {operationId:'updateAddress'}};
    const file = path.join(dir, 'contract.json'); writeFileSync(file, JSON.stringify(doc));
    const result = run('--contract', file);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Unreviewed candidate route/);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});
test('modified generated collection is rejected as drift', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ren2-177-'));
  try {
    const file = path.join(dir, 'collection.json'); writeFileSync(file, '{}\n');
    const result = run('--collection', file);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /collection differs from OpenAPI/);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});
