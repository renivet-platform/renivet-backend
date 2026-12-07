'use strict';

// Deletes only rows tagged by the REN2-190 deterministic demo namespace.
// It refuses every non-loopback/non-demo database.
const { Pool } = require('pg');
const url = process.env.RENIVET_DEMO_DATABASE_URL;
if (process.env.RENIVET_ALLOW_DEMO_RESET !== '1' || process.env.NODE_ENV === 'production') throw new Error('Set RENIVET_ALLOW_DEMO_RESET=1 for demo reset only.');
if (!url) throw new Error('RENIVET_DEMO_DATABASE_URL is required.');
const parsed = new URL(url); const db = decodeURIComponent(parsed.pathname.slice(1));
if (parsed.protocol !== 'postgresql:' || !['127.0.0.1','localhost','::1'].includes(parsed.hostname) || parsed.username !== 'renivet_ci' || !/^renivet_(demo|w13_demo|ren2_117_parity)/.test(db)) throw new Error('Refusing non-disposable database.');
const pool = new Pool({ connectionString: url, max: 2 });
(async () => {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query("DELETE FROM commerce.order_lines WHERE line_snapshot->>'demo'='true'");
    await c.query("DELETE FROM commerce.brand_orders WHERE financial_snapshot->>'demo'='true'");
    await c.query("DELETE FROM commerce.parent_orders WHERE address_snapshot->>'demo'='true'");
    await c.query("DELETE FROM inventory.stock_allocations WHERE checkout_id IN (SELECT id FROM commerce.admission_requests WHERE command_hash IN (SELECT quote_hash FROM commerce.quotes WHERE rule_snapshot->>'demo'='true'))");
    await c.query("DELETE FROM commerce.admission_requests WHERE quote_id IN (SELECT id FROM commerce.quotes WHERE rule_snapshot->>'demo'='true')");
    await c.query("DELETE FROM commerce.quote_lines WHERE quote_id IN (SELECT id FROM commerce.quotes WHERE rule_snapshot->>'demo'='true')");
    await c.query("DELETE FROM commerce.quotes WHERE rule_snapshot->>'demo'='true'");
    await c.query("DELETE FROM media.product_media WHERE product_id IN (SELECT id FROM catalogue.products WHERE style_code LIKE 'ren2-190-demo-product-%')");
    await c.query("DELETE FROM media.media_assets WHERE storage_key LIKE 'ren2-190-demo/%'");
    await c.query("DELETE FROM inventory.stock_balances WHERE brand_id IN (SELECT id FROM brands.brands WHERE slug LIKE 'ren2-190-demo-brand-%')");
    await c.query("DELETE FROM catalogue.variant_prices WHERE brand_id IN (SELECT id FROM brands.brands WHERE slug LIKE 'ren2-190-demo-brand-%')");
    await c.query("DELETE FROM catalogue.search_projection_state WHERE product_id IN (SELECT id FROM catalogue.products WHERE style_code LIKE 'ren2-190-demo-product-%')");
    await c.query("DELETE FROM catalogue.publication_command_receipts WHERE product_id IN (SELECT id FROM catalogue.products WHERE style_code LIKE 'ren2-190-demo-product-%')");
    await c.query("DELETE FROM catalogue.publication_events WHERE product_id IN (SELECT id FROM catalogue.products WHERE style_code LIKE 'ren2-190-demo-product-%')");
    await c.query("DELETE FROM platform.outbox_events WHERE aggregate_id IN (SELECT id FROM catalogue.products WHERE style_code LIKE 'ren2-190-demo-product-%')");
    await c.query("DELETE FROM catalogue.product_review_decision_receipts WHERE product_id IN (SELECT id FROM catalogue.products WHERE style_code LIKE 'ren2-190-demo-product-%')");
    await c.query("DELETE FROM catalogue.product_qc_review_events WHERE product_id IN (SELECT id FROM catalogue.products WHERE style_code LIKE 'ren2-190-demo-product-%')");
    await c.query("DELETE FROM catalogue.product_qc_reviews WHERE product_id IN (SELECT id FROM catalogue.products WHERE style_code LIKE 'ren2-190-demo-product-%')");
    await c.query("DELETE FROM catalogue.product_variants WHERE product_id IN (SELECT id FROM catalogue.products WHERE style_code LIKE 'ren2-190-demo-product-%')");
    await c.query("DELETE FROM catalogue.product_revisions WHERE product_id IN (SELECT id FROM catalogue.products WHERE style_code LIKE 'ren2-190-demo-product-%')");
    await c.query("DELETE FROM catalogue.products WHERE style_code LIKE 'ren2-190-demo-product-%'");
    await c.query("DELETE FROM inventory.stock_locations WHERE location_code LIKE 'ren2-190-demo-warehouse-%'");
    await c.query("DELETE FROM brands.brand_memberships WHERE brand_id IN (SELECT id FROM brands.brands WHERE slug LIKE 'ren2-190-demo-brand-%')");
    await c.query("DELETE FROM brands.brands WHERE slug LIKE 'ren2-190-demo-brand-%'");
    await c.query("DELETE FROM identity.users WHERE email LIKE 'demo.customer%@renivet.local' OR email IN ('demo.superadmin@renivet.local','demo.operations@renivet.local')");
    await c.query('COMMIT'); console.log(JSON.stringify({ status: 'reset', database: db, namespace: 'ren2-190-demo' }));
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); await pool.end(); }
})().catch(e => { console.error(`Demo reset failed: ${e.message}`); process.exitCode = 1; });
