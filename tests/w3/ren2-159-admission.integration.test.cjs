const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Client } = require('pg');

const url = process.env.REN2_159_DATABASE_URL;

function guard(value) {
  assert.ok(value, 'REN2_159_DATABASE_URL must point to disposable PostgreSQL');
  const parsed = new URL(value);
  assert.equal(parsed.protocol, 'postgresql:');
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname));
  assert.ok(Number.isInteger(Number(parsed.port)) && Number(parsed.port) > 0 && Number(parsed.port) <= 65535);
  assert.equal(decodeURIComponent(parsed.pathname), '/renivet_ci');
  assert.equal(decodeURIComponent(parsed.username), 'renivet_ci');
}

const uuid = () => crypto.randomUUID();
const line = (poolKey) => ({ checkoutLineId: uuid(), brandId: uuid(), variantId: uuid(), locationId: uuid(), quantity: 1, poolKey });

test('REN2-159 durable admission sequencing is FIFO per pool and independent across disjoint pools', { skip: !url }, async () => {
  guard(url);
  const client = new Client({ connectionString: url });
  await client.connect();
  const owner = uuid();
  const q1 = uuid();
  const q2 = uuid();
  const q3 = uuid();
  const q4 = uuid();
  const q5 = uuid();
  const q6 = uuid();
  const q7 = uuid();
  const poolA = `pool:${uuid()}`;
  const poolB = `pool:${uuid()}`;
  try {
    await client.query('TRUNCATE commerce.admission_pool_memberships, commerce.admission_requests RESTART IDENTITY CASCADE');
    await client.query('UPDATE commerce.admission_counter SET last_sequence=0 WHERE singleton=true');
    await client.query(`INSERT INTO identity.users(id,state) VALUES ($1,'ACTIVE')`, [owner]);
    for (const quote of [q1, q2, q3, q4, q5]) {
      await client.query(`INSERT INTO commerce.quotes(id,customer_id,method,currency,amount_minor,expires_at,address_snapshot,rule_snapshot,carrier_snapshot,quote_hash)
        VALUES ($1,$2,'COD','INR',100,now()+interval '1 hour','{}','{}','{}',$3)`, [quote, owner, 'a'.repeat(64)]);
    }
    await client.query(`INSERT INTO commerce.quotes(id,customer_id,method,currency,amount_minor,expires_at,address_snapshot,rule_snapshot,carrier_snapshot,quote_hash)
      VALUES ($1,$2,'PREPAID','INR',100,now()+interval '1 hour','{}','{}','{}',$3)`, [q6, owner, 'b'.repeat(64)]);
    await client.query(`INSERT INTO commerce.quotes(id,customer_id,method,currency,amount_minor,created_at,expires_at,address_snapshot,rule_snapshot,carrier_snapshot,quote_hash)
      VALUES ($1,$2,'COD','INR',100,now()-interval '2 hours',now()-interval '1 minute','{}','{}','{}',$3)`, [q7, owner, 'c'.repeat(64)]);
    const firstLine = line(poolA);
    const first = (await client.query(`SELECT * FROM commerce.admit_checkout_v2($1,'COD',NULL,$2,$3::jsonb,$4,$5::text[])`, [q1, `cod:${uuid()}`, JSON.stringify([firstLine]), '1'.repeat(64), [poolA]])).rows[0].admit_checkout_v2;
    assert.equal(first.eventType, 'checkout.accepted');
    assert.equal(first.eventVersion, 2);
    assert.equal(first.acceptedSequence, 1);
    assert.equal((await client.query(`SELECT commerce.admission_is_eligible_v2($1) AS eligible`, [first.admissionId])).rows[0].eligible, true);

    const replay = (await client.query(`SELECT * FROM commerce.admit_checkout_v2($1,'COD',NULL,$2,$3::jsonb,$4,$5::text[])`, [q1, first.codRequestKey, JSON.stringify([firstLine]), '1'.repeat(64), [poolA]])).rows[0].admit_checkout_v2;
    assert.deepEqual(replay, first);
    await assert.rejects(
      client.query(`SELECT commerce.admit_checkout_v2($1,'COD',NULL,$2,$3::jsonb,$4,$5::text[])`, [q1, first.codRequestKey, JSON.stringify([{ ...firstLine, quantity: 2 }]), '2'.repeat(64), [poolA]]),
      /IDEMPOTENCY_PAYLOAD_CONFLICT/,
    );

    const secondLine = line(poolA);
    const second = (await client.query(`SELECT * FROM commerce.admit_checkout_v2($1,'COD',NULL,$2,$3::jsonb,$4,$5::text[])`, [q2, `cod:${uuid()}`, JSON.stringify([secondLine]), '3'.repeat(64), [poolA]])).rows[0].admit_checkout_v2;
    assert.equal(second.acceptedSequence, 2);
    assert.equal((await client.query(`SELECT commerce.admission_is_eligible_v2($1) AS eligible`, [second.admissionId])).rows[0].eligible, false);

    const thirdLine = line(poolB);
    const third = (await client.query(`SELECT * FROM commerce.admit_checkout_v2($1,'COD',NULL,$2,$3::jsonb,$4,$5::text[])`, [q3, `cod:${uuid()}`, JSON.stringify([thirdLine]), '4'.repeat(64), [poolB]])).rows[0].admit_checkout_v2;
    assert.equal(third.acceptedSequence, 3);
    assert.equal((await client.query(`SELECT commerce.admission_is_eligible_v2($1) AS eligible`, [third.admissionId])).rows[0].eligible, true);

    await client.query(`SELECT commerce.complete_admission_v2($1,'COMMITTED')`, [first.admissionId]);
    assert.equal((await client.query(`SELECT commerce.admission_is_eligible_v2($1) AS eligible`, [second.admissionId])).rows[0].eligible, true);

    await client.query('BEGIN');
    const rolled = (await client.query(`SELECT * FROM commerce.admit_checkout_v2($1,'COD',NULL,$2,$3::jsonb,$4,$5::text[])`, [q4, `cod:rollback:${uuid()}`, JSON.stringify([line(poolB)]), '5'.repeat(64), [poolB]])).rows[0].admit_checkout_v2;
    assert.equal(rolled.acceptedSequence, 4);
    await client.query('ROLLBACK');
    const afterRollback = (await client.query(`SELECT * FROM commerce.admit_checkout_v2($1,'COD',NULL,$2,$3::jsonb,$4,$5::text[])`, [q5, `cod:recovery:${uuid()}`, JSON.stringify([line(poolB)]), '6'.repeat(64), [poolB]])).rows[0].admit_checkout_v2;
    assert.equal(afterRollback.acceptedSequence, 4);

    await assert.rejects(
      client.query(`SELECT commerce.admit_checkout_v2($1,'PREPAID',NULL,NULL,$2::jsonb,$3,$4::text[])`, [q6, JSON.stringify([line(poolB)]), '7'.repeat(64), [poolB]]),
      /ELIGIBILITY_NOT_VERIFIED/,
    );
    await assert.rejects(
      client.query(`SELECT commerce.admit_checkout_v2($1,'COD',NULL,$2,$3::jsonb,$4,$5::text[])`, [q7, `cod:expired:${uuid()}`, JSON.stringify([line(poolB)]), '8'.repeat(64), [poolB]]),
      /QUOTE_NOT_ELIGIBLE/,
    );
  } finally {
    await client.query('DELETE FROM identity.users WHERE id=$1', [owner]).catch(() => {});
    await client.end();
  }
});
