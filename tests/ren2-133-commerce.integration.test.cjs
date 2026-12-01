const test = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");

const databaseUrl = process.env.RENIVET_TEST_DATABASE_URL;
const guarded = databaseUrl && /127\.0\.0\.1|localhost/.test(databaseUrl);

test("REN2-133 disposable commerce schema exposes ownership and replay invariants", { skip: !guarded }, async () => {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const tables = await client.query("SELECT to_regclass('commerce.addresses') addresses,to_regclass('commerce.carts') carts,to_regclass('commerce.buy_now_intents') intents");
    assert.equal(tables.rows[0].addresses, "commerce.addresses");
    assert.equal(tables.rows[0].carts, "commerce.carts");
    assert.equal(tables.rows[0].intents, "commerce.buy_now_intents");
    const unique = await client.query("SELECT 1 FROM pg_indexes WHERE schemaname='commerce' AND indexname='cart_lines_cart_variant_uq'");
    assert.equal(unique.rowCount, 1);
    const fk = await client.query("SELECT 1 FROM pg_constraint WHERE conname='quotes_address_customer_fk'");
    assert.equal(fk.rowCount, 1);
  } finally {
    await client.end();
  }
});
