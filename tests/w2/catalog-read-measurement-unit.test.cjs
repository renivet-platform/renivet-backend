const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const dto = fs.readFileSync('src/modules/catalog/catalog-read.dto.ts', 'utf8');
const repository = fs.readFileSync('src/modules/catalog/catalog-read.repository.ts', 'utf8');
const contract = JSON.parse(fs.readFileSync('openapi/renivet.openapi.json', 'utf8'));

test('category read contracts expose canonical measurement units from the pinned schema', () => {
  assert.match(dto, /unitCode\?: string/);
  assert.match(repository, /readonly unit_code: string \| null/);
  assert.equal((repository.match(/r\.unit_code/g) ?? []).length, 2);
  assert.equal((repository.match(/unitCode: row\.unit_code/g) ?? []).length, 1);
  assert.match(repository, /unitCode: row\.unit_code/);
  assert.ok(contract.components.schemas.AttributeDefinitionDto.properties.unitCode);
});
