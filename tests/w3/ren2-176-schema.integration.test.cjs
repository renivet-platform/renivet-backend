const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { Client } = require('pg');

const url = process.env.REN2_176_DATABASE_URL || process.env.W3_URL;
const migrationPath = require('node:path').resolve(__dirname, '../../drizzle/0055_ren2_176_w3_commerce_foundation.sql');
const correctivePath = require('node:path').resolve(__dirname, '../../drizzle/0056_ren2_176_corrective_invariants.sql');

test('REN2-176 physical schema, corrective invariants, concurrency and recovery', async () => {
  assert.ok(url, 'REN2-176_DATABASE_URL/W3_URL must point to disposable PostgreSQL');
  const parsed = new URL(url);
  assert.equal(parsed.protocol, 'postgresql:', 'REN2-176 must use PostgreSQL');
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname), 'REN2-176 must use a loopback host');
  assert.ok(Number.isInteger(Number(parsed.port)) && Number(parsed.port) > 0 && Number(parsed.port) <= 65535, 'REN2-176 must use an explicit TCP port');
  assert.equal(decodeURIComponent(parsed.pathname), '/renivet_ci', 'REN2-176 must use the synthetic renivet_ci database');
  assert.equal(decodeURIComponent(parsed.username), 'renivet_ci', 'REN2-176 must use the disposable database role');
  const schema = `commerce_ren2_176_${crypto.randomBytes(5).toString('hex')}`;
  const source = `${fs.readFileSync(migrationPath, 'utf8')}\n${fs.readFileSync(correctivePath, 'utf8')}`;
  const sql = source.replace(/\bcommerce\b/g, schema);
  const c = () => new Client({ connectionString: url });
  const client = c();
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(sql);
    const rejectsInSavepoint = async (operation, pattern) => {
      await client.query('SAVEPOINT ren2_176_negative');
      await assert.rejects(operation(), pattern);
      await client.query('ROLLBACK TO SAVEPOINT ren2_176_negative');
      await client.query('RELEASE SAVEPOINT ren2_176_negative');
    };
    const tables = await client.query('SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema=$1', [schema]);
    assert.equal(tables.rows[0].n, 18, 'all W3 foundation tables must be physical');
    await client.query('ROLLBACK');
    const rolledBack = await client.query('SELECT count(*)::int AS n FROM information_schema.schemata WHERE schema_name=$1', [schema]);
    assert.equal(rolledBack.rows[0].n, 0, 'migration rollback must remove the candidate schema');

    await client.query('BEGIN');
    await client.query(sql);
    const owner = crypto.randomUUID();
    const otherOwner = crypto.randomUUID();
    await client.query(`INSERT INTO identity.users(id,state) VALUES ($1,'ACTIVE'),($2,'ACTIVE')`, [owner, otherOwner]);
    await client.query(`INSERT INTO ${schema}.addresses(customer_id,address_data,pin) VALUES ($1,'{}','400001'),($2,'{}','500001')`, [owner, otherOwner]);
    const address = (await client.query(`SELECT id FROM ${schema}.addresses WHERE customer_id=$1`, [owner])).rows[0].id;
    const otherAddress = (await client.query(`SELECT id FROM ${schema}.addresses WHERE customer_id=$1`, [otherOwner])).rows[0].id;
    const quote = (await client.query(`INSERT INTO ${schema}.quotes(customer_id,address_id,method,currency,amount_minor,expires_at,address_snapshot,rule_snapshot,carrier_snapshot,quote_hash) VALUES ($1,$2,'PREPAID','INR',100,now()+interval '1 hour','{}','{}','{}',$3) RETURNING id`, [owner, address, 'a'.repeat(64)])).rows[0].id;
    await rejectsInSavepoint(() => client.query(`UPDATE ${schema}.quotes SET amount_minor=101 WHERE id=$1`, [quote]), /immutable/);
    await rejectsInSavepoint(() => client.query(`INSERT INTO ${schema}.quotes(customer_id,address_id,method,currency,amount_minor,expires_at,address_snapshot,rule_snapshot,carrier_snapshot,quote_hash) VALUES ($1,$2,'PREPAID','INR',100,now()+interval '1 hour','{}','{}','{}',$3)`, [owner, otherAddress, 'b'.repeat(64)]), /foreign key|violates/i);
    const quote2 = (await client.query(`INSERT INTO ${schema}.quotes(customer_id,address_id,method,currency,amount_minor,expires_at,address_snapshot,rule_snapshot,carrier_snapshot,quote_hash) VALUES ($1,$2,'PREPAID','INR',100,now()+interval '1 hour','{}','{}','{}',$3) RETURNING id`, [owner, address, 'c'.repeat(64)])).rows[0].id;
    const attempt = (await client.query(`INSERT INTO ${schema}.payment_attempts(quote_id,provider,merchant_scope,amount_minor,currency,state) VALUES ($1,'test','scope',100,'INR','VERIFIED_CAPTURED') RETURNING id`, [quote])).rows[0].id;
    const capture = (await client.query(`INSERT INTO ${schema}.captures(payment_attempt_id,provider,merchant_scope,provider_capture_ref,amount_minor,currency) VALUES ($1,'test','scope','cap-1',100,'INR') RETURNING id`, [attempt])).rows[0].id;
    await rejectsInSavepoint(() => client.query(`INSERT INTO ${schema}.admissions(quote_id,method,capture_id,acceptance_sequence,command_hash,state) VALUES ($1,'PREPAID',$2,1,$3,'ACCEPTED')`, [quote2, capture, 'd'.repeat(64)]), /capture does not belong|admission quote/i);
    await rejectsInSavepoint(() => client.query(`INSERT INTO ${schema}.captures(payment_attempt_id,provider,merchant_scope,provider_capture_ref,amount_minor,currency) VALUES ($1,'test','scope','cap-2',100,'INR')`, [attempt]), /duplicate key|unique/i);

    const journal = (await client.query(`INSERT INTO ${schema}.journals(effect_key,currency) VALUES ($1,'INR') RETURNING id`, [`e-${crypto.randomUUID()}`])).rows[0].id;
    await client.query(`INSERT INTO ${schema}.journal_entries(journal_id,account_key,side,amount_minor) VALUES ($1,'cash','DEBIT',100),($1,'revenue','CREDIT',100)`, [journal]);
    const entry = (await client.query(`SELECT id FROM ${schema}.journal_entries WHERE journal_id=$1 LIMIT 1`, [journal])).rows[0].id;
    await rejectsInSavepoint(() => client.query(`UPDATE ${schema}.journal_entries SET journal_id=$1 WHERE id=$2`, [journal, entry]), /append-only/);
    await rejectsInSavepoint(() => client.query(`DELETE FROM ${schema}.journal_entries WHERE id=$1`, [entry]), /append-only/);
    await rejectsInSavepoint(() => client.query(`DELETE FROM ${schema}.journals WHERE id=$1`, [journal]), /journal with entries|violates foreign key/i);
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
    await client.query('DELETE FROM identity.users WHERE id = ANY($1::uuid[])', [[owner, otherOwner]]);
  } finally {
    await client.end();
  }
});
