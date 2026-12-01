const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Client } = require('pg');

const url = process.env.REN2_134_DATABASE_URL;
function guard(value) {
  assert.ok(value, 'REN2_134_DATABASE_URL is required');
  const parsed = new URL(value);
  assert.equal(parsed.protocol, 'postgresql:');
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname));
  assert.ok(Number(parsed.port) > 0 && Number(parsed.port) <= 65535);
  assert.equal(decodeURIComponent(parsed.pathname), '/renivet_ci');
  assert.equal(decodeURIComponent(parsed.username), 'renivet_ci');
}
const id = () => crypto.randomUUID();

test('REN2-134 commercial rules, coupon caps and immutable quotes', { skip: !url }, async () => {
  guard(url);
  const c = new Client({ connectionString: url });
  await c.connect();
  const maker = id(); const checker = id(); const quote = id();
  try {
    await c.query(`INSERT INTO identity.users(id,state,email) VALUES ($1,'ACTIVE',$2),($3,'ACTIVE',$4)`, [maker, `${maker}@test.invalid`, checker, `${checker}@test.invalid`]);
    const scope = `SYNTH-${maker}`;
    const tax = (await c.query(`INSERT INTO commerce.rule_versions(rule_kind,scope_key,version,state,config,valid_from,maker_id) VALUES ('TAX',$1,1,'DRAFT','{"rateBps":500}'::jsonb,now(),$2) RETURNING id`, [scope,maker])).rows[0].id;
    await c.query(`UPDATE commerce.rule_versions SET state='APPROVED',checker_id=$1 WHERE id=$2`, [checker, tax]);
    await assert.rejects(c.query(`UPDATE commerce.rule_versions SET config='{"rateBps":700}'::jsonb WHERE id=$1`, [tax]), /approved rule versions are immutable/);
    await assert.rejects(c.query(`INSERT INTO commerce.rule_versions(rule_kind,scope_key,version,state,config,valid_from,valid_to,maker_id,checker_id) VALUES ('TAX',$1,2,'APPROVED','{"rateBps":600}'::jsonb,now(),now()+interval '1 day',$2,$3)`, [scope,maker, checker]), /conflicting key value violates exclusion constraint/);

    const couponCode=`SYNTHETIC10-${maker.slice(0,8)}`;
    const coupon=(await c.query(`INSERT INTO commerce.coupon_versions(code,version,state,config,max_redemptions,valid_from,maker_id,checker_id) VALUES ($1,1,'APPROVED','{"kind":"FLAT_MINOR","flatMinor":10}'::jsonb,1,now(),$2,$3) RETURNING id`, [couponCode,maker,checker])).rows[0].id;
    await c.query(`INSERT INTO commerce.quotes(id,customer_id,method,currency,amount_minor,expires_at,address_snapshot,rule_snapshot,carrier_snapshot,quote_hash) VALUES($1,$2,'COD','INR',100,now()+interval '1 hour','{}','{"couponId":"${coupon}","discountMinor":"10"}','{}',$3)`, [quote,maker,'a'.repeat(64)]);
    const first=(await c.query(`SELECT commerce.consume_coupon_v2($1,$2,$3,$4,$5) AS value`,[coupon,quote,maker,`coupon:${quote}`,10])).rows[0].value;
    assert.equal(first.state,'CONSUMED');
    const replay=(await c.query(`SELECT commerce.consume_coupon_v2($1,$2,$3,$4,$5) AS value`,[coupon,quote,maker,`coupon:${quote}`,10])).rows[0].value;
    assert.deepEqual(replay,first);
    await assert.rejects(c.query(`SELECT commerce.consume_coupon_v2($1,$2,$3,$4,$5)`,[coupon,id(),maker,`coupon:${id()}`,10]), /COUPON_CAP_EXCEEDED/);
    await assert.rejects(c.query(`UPDATE commerce.quotes SET amount_minor=101 WHERE id=$1`,[quote]), /quote financial and ownership snapshots are immutable/);
  } finally {
    await c.query(`DELETE FROM identity.users WHERE id IN ($1,$2)`, [maker,checker]).catch(()=>{});
    await c.end();
  }
});
