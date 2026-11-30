const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { Client } = require('pg');

const url = process.env.REN2_176_DATABASE_URL || process.env.W3_URL;
const migrationPath = require('node:path').resolve(__dirname, '../../drizzle/0055_ren2_176_w3_commerce_foundation.sql');

test('REN2-176 physical schema, constraint negatives, concurrency and recovery', { skip: !url }, async () => {
  assert.match(url, /127\.0\.0\.1|localhost/, 'REN2-176 must use disposable loopback PostgreSQL');
  const schema = `commerce_ren2_176_${crypto.randomBytes(5).toString('hex')}`;
  const source = fs.readFileSync(migrationPath, 'utf8');
  const sql = source.replace(/\bcommerce\b/g, schema);
  const c = () => new Client({ connectionString: url });
  const client = c();
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(sql);
    const tables = await client.query('SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema=$1', [schema]);
    assert.equal(tables.rows[0].n, 18, 'all W3 foundation tables must be physical');
    await client.query('ROLLBACK');
    const rolledBack = await client.query('SELECT count(*)::int AS n FROM information_schema.schemata WHERE schema_name=$1', [schema]);
    assert.equal(rolledBack.rows[0].n, 0, 'migration rollback must remove the candidate schema');

    await client.query('BEGIN');
    await client.query(sql);
    const journal = (await client.query(`INSERT INTO ${schema}.journals(effect_key,currency) VALUES ($1,'INR') RETURNING id`, [`e-${crypto.randomUUID()}`])).rows[0].id;
    await client.query(`INSERT INTO ${schema}.journal_entries(journal_id,account_key,side,amount_minor) VALUES ($1,'cash','DEBIT',100),($1,'revenue','CREDIT',100)`, [journal]);
    await client.query('COMMIT');

    const bad = c();
    await bad.connect();
    await assert.rejects(async () => {
      await bad.query('BEGIN');
      const j = (await bad.query(`INSERT INTO ${schema}.journals(effect_key,currency) VALUES ($1,'INR') RETURNING id`, [`bad-${crypto.randomUUID()}`])).rows[0].id;
      await bad.query(`INSERT INTO ${schema}.journal_entries(journal_id,account_key,side,amount_minor) VALUES ($1,'cash','DEBIT',1)`, [j]);
      await bad.query('COMMIT');
    }, /not balanced/);
    await bad.query('ROLLBACK').catch(() => {});
    await bad.end();

    const receiptKey = `concurrent-${crypto.randomUUID()}`;
    const a = c(); const b = c();
    await Promise.all([a.connect(), b.connect()]);
    await a.query('BEGIN'); await b.query('BEGIN');
    await a.query(`INSERT INTO ${schema}.command_receipts(scope_key,idempotency_key,request_hash) VALUES ('checkout',$1,$2)`, [receiptKey, 'a'.repeat(64)]);
    const second = b.query(`INSERT INTO ${schema}.command_receipts(scope_key,idempotency_key,request_hash) VALUES ('checkout',$1,$2)`, [receiptKey, 'b'.repeat(64)]);
    await a.query('COMMIT');
    await assert.rejects(second, /duplicate key|unique/i);
    await b.query('ROLLBACK');
    await Promise.all([a.end(), b.end()]);

    await client.query(`DROP SCHEMA ${schema} CASCADE`);
  } finally {
    await client.end();
  }
});
