'use strict';

/** Additive synthetic catalogue fixtures for the isolated REN2-117 database. */
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');

const databaseUrl = process.env.RENIVET_TEST_DATABASE_URL;
if (process.env.RENIVET_ALLOW_DISPOSABLE_SEED !== '1'
  || process.env.NODE_ENV === 'production'
  || !databaseUrl
  || !/^postgresql:\/\/renivet_ci:[^@]+@127\.0\.0\.1:15437\/renivet_ren2_117_parity$/.test(databaseUrl)) {
  throw new Error('Disposable REN2-117 database opt-in and exact loopback connection are required.');
}

const pool = new Pool({ connectionString: databaseUrl, max: 4, connectionTimeoutMillis: 5000 });

(async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const brand = (await client.query("SELECT id FROM brands.brands WHERE slug='ren2-117-demo-approved' AND onboarding_state='approved'")).rows[0];
    const category = (await client.query("SELECT id FROM catalogue.categories WHERE code='ren2_117_demo_clothing'")).rows[0];
    if (!brand || !category) throw new Error('Base REN2-117 disposable seed must run first.');
    const location = (await client.query(
      "INSERT INTO inventory.stock_locations(brand_id,location_code,name,active) VALUES($1,'ren2-117-demo-warehouse','REN2-117 synthetic warehouse',true) ON CONFLICT (brand_id,location_code) DO UPDATE SET active=true RETURNING id",
      [brand.id],
    )).rows[0].id;
    const existing = Number((await client.query('SELECT count(*)::int AS count FROM catalogue.products WHERE brand_id=$1', [brand.id])).rows[0].count);
    const target = 24;
    for (let index = existing; index < target; index += 1) {
      const productId = randomUUID();
      const variantId = randomUUID();
      const status = index % 5 === 0 ? 'PENDING_REVIEW' : index % 3 === 0 ? 'DRAFT' : 'APPROVED';
      const style = `synthetic_catalogue_${String(index + 1).padStart(2, '0')}`;
      await client.query(
        "INSERT INTO catalogue.products(id,brand_id,category_id,style_code,title,category_schema_version,publication_state,qc_state) VALUES($1,$2,$3,$4,$5,1,$6,'PENDING')",
        [productId, brand.id, category.id, style, `REN2-117 Synthetic ${String(index + 1).padStart(2, '0')}`, status],
      );
      await client.query(
        "INSERT INTO catalogue.product_variants(id,brand_id,product_id,sku,option_signature,options,variant_state) VALUES($1,$2,$3,$4,$5,'{}'::jsonb,'ACTIVE')",
        [variantId, brand.id, productId, `${style}-sku`, `${style}-signature`],
      );
      await client.query(
        "INSERT INTO catalogue.variant_prices(id,brand_id,variant_id,currency,amount_minor,mrp_minor,valid_from,valid_to,price_state,rule_version) VALUES($1,$2,$3,'INR',$4,$5,now()-interval '1 day',now()+interval '30 days','APPROVED',1)",
        [randomUUID(), brand.id, variantId, 2500 + index * 100, 4000 + index * 100],
      );
      await client.query(
        "INSERT INTO inventory.stock_balances(brand_id,variant_id,location_id,physical_on_hand,quarantined,other_non_sellable,allocated_not_dispatched,safety_buffer) VALUES($1,$2,$3,$4,$5,0,$6,$7)",
        [brand.id, variantId, location, 12 + index, index % 4 === 0 ? 1 : 0, index % 3, 1],
      );
    }
    await client.query('COMMIT');
    console.log(`Synthetic catalogue now contains ${Math.max(existing, target)} products.`);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
})().catch((error) => {
  console.error('Synthetic catalogue add failed:', error?.message ?? 'unknown');
  process.exitCode = 1;
});
