'use strict';
const { readFileSync, writeFileSync } = require('node:fs');
const { resolve } = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const yaml = require('js-yaml');
const root = resolve(__dirname, '..');
const file = (p) => resolve(root, p);
const load = (p) => JSON.parse(readFileSync(file(p), 'utf8'));
const methods = ['get','post','put','patch','delete','head','options','trace'];
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i < 0 ? fallback : process.argv[i + 1]; };
const contract = load(arg('--contract', 'openapi/renivet.openapi.json'));
const inventory = load(arg('--inventory', 'openapi/w3-candidate-inventory.json'));
const collectionPath = arg('--collection', 'postman/collections/renivet-generated-live.postman_collection.json');
const source = readFileSync(file('openapi/w3-candidate-source-v1.0.yaml'));
const sourceHash = createHash('sha256').update(source).digest('hex');
if (sourceHash !== inventory.sourceSha256) throw new Error('Candidate source checksum mismatch');
const candidateSpec = yaml.load(source.toString('utf8'));
const sourceOps = Object.entries(candidateSpec.paths).flatMap(([p, entries]) => Object.entries(entries).filter(([m, op]) => methods.includes(m) && op.operationId).map(([m, op]) => ({ operationId: op.operationId, method: m.toUpperCase(), path: '/api/v1' + p })));
assert.deepEqual(inventory.candidates, sourceOps, 'Candidate inventory differs from versioned source');
function guard(doc, registry) {
  if (registry.candidates.length !== 38 || new Set(registry.candidates.map(x => x.operationId)).size !== 38) throw new Error('W3 candidate inventory must contain 38 unique operation IDs');
  const approvals = registry.approvedLiveOperations;
  for (const c of registry.candidates) {
    const normalized = p => p.replace(/\{[^}]+\}/g, '{}');
    const matchingPaths = Object.keys(doc.paths).filter(p => normalized(p) === normalized(c.path) && doc.paths[p]?.[c.method.toLowerCase()]);
    for (const matchingPath of matchingPaths) {
      const operation = doc.paths[matchingPath][c.method.toLowerCase()];
      const reviewed = approvals.find(x => x.operationId === c.operationId && x.method === c.method && x.path === matchingPath && /^https:\/\/github\.com\/renivet-platform\//.test(x.evidence || ''));
      if (!reviewed || operation.operationId !== c.operationId) throw new Error(`Unreviewed candidate route: ${c.method} ${matchingPath}`);
    }
  }
}
function collection(doc) {
  const item = [];
  for (const [path, operations] of Object.entries(doc.paths).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)) {
    for (const method of methods) {
      const op = operations[method];
      if (!op) continue;
      const url = '{{apiBaseUrl}}' + path.replace(/\{([^}]+)\}/g, '{{$1}}');
      item.push({ name: op.operationId || `${method.toUpperCase()} ${path}`, request: { method: method.toUpperCase(), header: [], url: { raw: url, host: ['{{apiBaseUrl}}'], path: path.slice(1).replace(/\{([^}]+)\}/g, '{{$1}}').split('/') }, description: `Generated from implemented OpenAPI: ${method.toUpperCase()} ${path}. Add synthetic variables, authentication, body and assertions before use; not an executable acceptance test.` }, response: [] });
    }
  }
  return { info: { name: 'Renivet live OpenAPI request index (generated)', description: 'Generated request templates, not proof of runtime behavior. Do not run against production.', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, variable: [{ key:'apiBaseUrl', value:'http://127.0.0.1:4000' }], item };
}
function serialized(doc) { return JSON.stringify(collection(doc), null, 2) + '\n'; }
guard(contract, inventory);
const expected = serialized(contract);
if (process.argv.includes('--write')) writeFileSync(file(collectionPath), expected);
else if (readFileSync(file(collectionPath), 'utf8').replace(/\r\n/g,'\n') !== expected) throw new Error('Generated live Postman collection differs from OpenAPI; run node scripts/w3-contract-pipeline.cjs --write');
console.log(`W3 candidate guard and live Postman collection: PASS (${inventory.candidates.length} candidates, ${collection(contract).item.length} live operations)`);
