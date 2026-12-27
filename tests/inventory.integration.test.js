'use strict';
// See README.md for the isolated database setup. The full runner also runs
// rollback, retry and concurrent sale cases that commit synthetic records.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const { configure, verify } = require('./test-database');
configure();

const db = require('../src/config/db');
const inv = require('../src/services/inventoryService');
const q = require('../src/services/inventoryQueries');
const M = require('../src/utils/inventoryMath');

const rnd = () => crypto.randomBytes(4).toString('hex');
const luhn = (p14) => { for (let d = 0; d < 10; d += 1) if (M.luhnValid(p14 + d)) return p14 + d; };
let seq = 0;
const newImei = () => luhn(`35${String(Date.now() % 1e6).padStart(6, '0')}${String(seq++).padStart(6, '0')}`.slice(0, 14));

let ctx;
test.before(async () => {
  await verify(db.pool);
  const admin = (await db.query(`SELECT id FROM users WHERE username='inventory_admin' AND role='admin' AND is_active LIMIT 1`)).rows[0];
  const store = (await db.query(`SELECT id FROM stores WHERE name='Inventory test store' AND is_active`)).rows[0];
  const cat = (await db.query(`SELECT id FROM product_categories WHERE name='Inventory test category'`)).rows[0];
  assert.ok(admin && store && cat, 'run npm run test:db:prepare in a fresh ooredoo_test database first');
  ctx = { adminId: admin.id, storeId: store.id, catId: cat.id };
});
test.after(() => db.pool.end());

/** Runs fn(client) in a transaction that is ALWAYS rolled back. */
async function rolledBack(fn) {
  const client = await db.pool.connect();
  try { await client.query('BEGIN'); return await fn(client); } finally { await client.query('ROLLBACK'); client.release(); }
}
const mkSupplier = async (c) => (await c.query(`INSERT INTO suppliers (name) VALUES ($1) RETURNING id`, [`Sup-${rnd()}`])).rows[0].id;
const mkProduct = async (c, { serial = false, price = 40000, warranty = 0 } = {}) =>
  (await c.query(`INSERT INTO products (name, category_id, price, real_price, track_serial, warranty_duration_months)
                  VALUES ($1,$2,$3,0,$4,$5) RETURNING *`, [`P-${rnd()}`, ctx.catId, price, serial, warranty])).rows[0];
const receive = async (c, { supplierId, productId, qty, price, serials, extra = 0, tax = 0, recoverable = true }) => {
  const { purchase } = await inv.createPurchase(c, ctx.adminId, {
    supplier_id: supplierId, store_id: ctx.storeId, status: 'ordered', additional_costs: extra,
    items: [{ product_id: productId, quantity: qty, unit_purchase_price: price, tax_rate: tax, tax_recoverable: recoverable }],
  });
  const { receipt } = await inv.receivePurchase(c, ctx.adminId, purchase.id, {
    idempotency_key: `rcv-${rnd()}-${rnd()}`, items: [{ purchase_item_id: purchase.items[0].id, quantity: qty, serials }],
  });
  return { purchase, receipt };
};
const stockOf = async (c, pid) => Number((await c.query('SELECT COALESCE(SUM(quantity),0) q FROM stock_balances WHERE product_id=$1', [pid])).rows[0].q);
const cacheOf = async (c, pid) => Number((await c.query('SELECT stock_quantity q FROM products WHERE id=$1', [pid])).rows[0].q);
const mkSale = async (c, productId, serialId, costT4, storeId = ctx.storeId) => {
  const cashier = (await c.query(
    "SELECT id FROM users WHERE username='inventory_cashier' AND role='cashier' AND is_active AND store_id=$1",
    [storeId]
  )).rows[0];
  assert.ok(cashier, 'test DB needs an active cashier in the store');
  // All sales by this cashier use the same open shift, including a resale after a return.
  const open = await c.query(
    "SELECT id FROM cashier_sessions WHERE cashier_id = $1 AND store_id = $2 AND status = 'open'",
    [cashier.id, storeId]
  );
  const s = open.rows[0] || (await c.query(
    'INSERT INTO cashier_sessions (cashier_id, store_id, opening_cash) VALUES ($1,$2,0) RETURNING id',
    [cashier.id, storeId]
  )).rows[0];
  return (await c.query(
    `INSERT INTO session_accessory_sales (session_id, product_id, product_name_snapshot, category_name_snapshot, price_snapshot, real_price_snapshot, serial_id, unit_cost_snapshot)
     VALUES ($1,$2,'t','t',40000,0,$3,$4) RETURNING id`, [s.id, productId, serialId, M.t4ToStr(costT4)])).rows[0].id;
};
const sell = async (c, productId, { serialId, serialCode } = {}) => {
  const plan = await inv.prepareSaleStock(c, { productId, storeId: ctx.storeId, serialId, serialCode });
  const saleId = await mkSale(c, productId, plan.serial ? plan.serial.id : null, plan.unitCostT4);
  await inv.commitSaleStock(c, { saleId, product: plan.product, serial: plan.serial, storeId: ctx.storeId, unitCostT4: plan.unitCostT4, userId: ctx.adminId });
  return { saleId, plan };
};

// The application parses NUMERIC into numbers. Compare values exactly at the recorded scale.
test('S1: same product from two suppliers = ONE product, 8 units, both prices kept', () => rolledBack(async (c) => {
  const p = await mkProduct(c);
  const [a, b] = [await mkSupplier(c), await mkSupplier(c)];
  const r1 = await receive(c, { supplierId: a, productId: p.id, qty: 5, price: 32000 });
  const r2 = await receive(c, { supplierId: b, productId: p.id, qty: 3, price: 34000 });
  assert.equal((await c.query('SELECT COUNT(*)::int n FROM products WHERE id=$1', [p.id])).rows[0].n, 1);
  assert.equal(await stockOf(c, p.id), 8);
  assert.equal(await cacheOf(c, p.id), 8);
  assert.equal(r1.purchase.items[0].unit_purchase_price, 32000.00);
  assert.equal((await inv.getPurchase(c, r2.purchase.id)).items[0].unit_purchase_price, 34000.00);
  assert.equal((await c.query('SELECT avg_cost FROM products WHERE id=$1', [p.id])).rows[0].avg_cost, 32750.0000);
  assert.equal((await q.reconcile(c)).problems.filter((x) => x.product_id === p.id).length, 0);
}));

test('S2: phone serials — traceability, duplicates rejected, dual IMEI = one unit', () => rolledBack(async (c) => {
  const p = await mkProduct(c, { serial: true });
  const s = await mkSupplier(c);
  const dual = { imei_1: newImei(), imei_2: newImei() };
  const single = { imei_1: newImei() };
  const { purchase } = await receive(c, { supplierId: s, productId: p.id, qty: 2, price: 30000, serials: [dual, single] });
  assert.equal(await stockOf(c, p.id), 2);                                   // 3 IMEIs, 2 phones
  const rows = (await c.query('SELECT * FROM product_serials WHERE product_id=$1 ORDER BY id', [p.id])).rows;
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.purchase_item_id, purchase.items[0].id);
    assert.equal(row.unit_cost, 30000.0000);
  }
  // duplicate: same IMEI as another device's imei_2 (cross-column uniqueness)
  await assert.rejects(receive(c, { supplierId: s, productId: p.id, qty: 1, price: 1, serials: [{ imei_1: dual.imei_2 }] }), /already registered|DUPLICATE/i);
}));

test('S2b: identifiers are required for serial products, forbidden for others', () => rolledBack(async (c) => {
  const s = await mkSupplier(c);
  const ph = await mkProduct(c, { serial: true });
  await assert.rejects(receive(c, { supplierId: s, productId: ph.id, qty: 1, price: 1, serials: [] }), /exactly 1/);
  const cable = await mkProduct(c);
  await assert.rejects(receive(c, { supplierId: s, productId: cable.id, qty: 1, price: 1, serials: [{ imei_1: newImei() }] }), /not serial-tracked/);
}));

// (kept simple: real flow below)

test('S3: serialized sale — exact device + cost, sold once, ledger consistent, void restores', () => rolledBack(async (c) => {
  const p = await mkProduct(c, { serial: true, warranty: 12 });
  const s = await mkSupplier(c);
  const d = { imei_1: newImei() };
  await receive(c, { supplierId: s, productId: p.id, qty: 1, price: 30000, serials: [d] });
  const { saleId, plan } = await sell(c, p.id, { serialCode: d.imei_1 });
  const dev = (await c.query('SELECT * FROM product_serials WHERE id=$1', [plan.serial.id])).rows[0];
  assert.equal(dev.status, 'sold');
  assert.equal(dev.sale_item_id, saleId);
  assert.ok(dev.warranty_end_date);
  assert.equal((await c.query('SELECT unit_cost_snapshot u FROM session_accessory_sales WHERE id=$1', [saleId])).rows[0].u, 30000.0000);
  assert.equal(await stockOf(c, p.id), 0);
  await assert.rejects(inv.prepareSaleStock(c, { productId: p.id, storeId: ctx.storeId, serialCode: d.imei_1 }), /not available/);
  assert.equal((await q.reconcile(c)).problems.filter((x) => x.product_id === p.id).length, 0);
  await inv.reverseSaleStock(c, { saleId, userId: ctx.adminId, reason: 'test' });
  assert.equal(await stockOf(c, p.id), 1);
  assert.equal((await c.query('SELECT status FROM product_serials WHERE id=$1', [dev.id])).rows[0].status, 'in_stock');
}));

test('S4: accessories — 20 received, 4 sold => 16, no serial rows; cannot oversell', () => rolledBack(async (c) => {
  const p = await mkProduct(c);
  await receive(c, { supplierId: await mkSupplier(c), productId: p.id, qty: 20, price: 500 });
  for (let i = 0; i < 4; i += 1) await sell(c, p.id);
  assert.equal(await stockOf(c, p.id), 16);
  assert.equal(await cacheOf(c, p.id), 16);
  assert.equal((await c.query('SELECT COUNT(*)::int n FROM product_serials WHERE product_id=$1', [p.id])).rows[0].n, 0);
  await assert.rejects(inv.createAdjustment(c, ctx.adminId, { store_id: ctx.storeId, idempotency_key: `k-${rnd()}-x`, adjustment_type: 'loss', reason: 'too many', items: [{ product_id: p.id, quantity_delta: -17 }] }), /below zero|INSUFFICIENT/i);
}));

test('S5: order 10, receive 6 => stock +6, remaining 4; over-receipt rejected', () => rolledBack(async (c) => {
  const p = await mkProduct(c);
  const s = await mkSupplier(c);
  const { purchase } = await inv.createPurchase(c, ctx.adminId, { supplier_id: s, store_id: ctx.storeId, status: 'ordered', items: [{ product_id: p.id, quantity: 10, unit_purchase_price: 100 }] });
  assert.equal(await stockOf(c, p.id), 0);                                    // ordering moves NO stock
  await inv.receivePurchase(c, ctx.adminId, purchase.id, { idempotency_key: `r1-${rnd()}-${rnd()}`, items: [{ purchase_item_id: purchase.items[0].id, quantity: 6 }] });
  assert.equal(await stockOf(c, p.id), 6);
  const mid = await inv.getPurchase(c, purchase.id);
  assert.equal(mid.status, 'partially_received');
  assert.equal(mid.items[0].quantity_remaining, 4);
  await assert.rejects(inv.receivePurchase(c, ctx.adminId, purchase.id, { idempotency_key: `r2-${rnd()}-${rnd()}`, items: [{ purchase_item_id: purchase.items[0].id, quantity: 5 }] }), /only 4 still expected/);
  await inv.receivePurchase(c, ctx.adminId, purchase.id, { idempotency_key: `r3-${rnd()}-${rnd()}`, items: [{ purchase_item_id: purchase.items[0].id, quantity: 4 }] });
  assert.equal((await inv.getPurchase(c, purchase.id)).status, 'received');
  assert.equal(await stockOf(c, p.id), 10);
}));

test('S6: costing — landed cost, WAC, COGS frozen against later purchases and price changes', () => rolledBack(async (c) => {
  const p = await mkProduct(c);
  const s = await mkSupplier(c);
  await receive(c, { supplierId: s, productId: p.id, qty: 10, price: 1000, extra: 500, tax: 19, recoverable: false });   // landed (10000+1900+500)/10 = 1240
  assert.equal((await c.query('SELECT avg_cost FROM products WHERE id=$1', [p.id])).rows[0].avg_cost, 1240.0000);
  const { saleId } = await sell(c, p.id);
  await receive(c, { supplierId: s, productId: p.id, qty: 10, price: 2000 });
  await c.query('UPDATE products SET price = 99999 WHERE id=$1', [p.id]);
  assert.equal((await c.query('SELECT unit_cost_snapshot u FROM session_accessory_sales WHERE id=$1', [saleId])).rows[0].u, 1240.0000);
  assert.equal((await c.query('SELECT unit_landed_cost u FROM purchase_items WHERE product_id=$1 ORDER BY id LIMIT 1', [p.id])).rows[0].u, 1240.0000);
  // 9 left @1240 + 10 @2000 => (11160 + 20000)/19 = 1640
  assert.equal((await c.query('SELECT avg_cost FROM products WHERE id=$1', [p.id])).rows[0].avg_cost, 1640.0000);
}));

test('S7: customer return is quarantined until inspected; supplier return + adjustment leave ledger entries', () => rolledBack(async (c) => {
  const p = await mkProduct(c, { serial: true });
  const s = await mkSupplier(c);
  const [d1, d2] = [{ imei_1: newImei() }, { imei_1: newImei() }];
  await receive(c, { supplierId: s, productId: p.id, qty: 2, price: 30000, serials: [d1, d2] });
  const { saleId, plan } = await sell(c, p.id, { serialCode: d1.imei_1 });
  const { customerReturn } = await inv.createCustomerReturn(c, ctx.adminId, { idempotency_key: `cr-${rnd()}-${rnd()}`, accessory_sale_id: saleId, reason: 'screen flicker' });
  assert.equal((await c.query('SELECT status FROM product_serials WHERE id=$1', [plan.serial.id])).rows[0].status, 'returned');
  assert.equal(await stockOf(c, p.id), 1);                                           // NOT sellable yet
  await assert.rejects(inv.prepareSaleStock(c, { productId: p.id, storeId: ctx.storeId, serialId: plan.serial.id }), /not available/);
  await inv.inspectCustomerReturn(c, ctx.adminId, customerReturn.id, { disposition: 'restock', notes: 'ok' });
  assert.equal(await stockOf(c, p.id), 2);
  const resold = await sell(c, p.id, { serialId: plan.serial.id });                  // device can be sold again
  assert.ok(resold.saleId);
  // supplier return of the other device
  const { supplierReturn } = await inv.createSupplierReturn(c, ctx.adminId, { store_id: ctx.storeId, idempotency_key: `sr-${rnd()}-${rnd()}`, supplier_id: s, reason: 'defective batch', items: [{ serial_code: d2.imei_1 }] });
  assert.equal(supplierReturn.credit_total, 30000.00);
  assert.equal(await stockOf(c, p.id), 0);
  const types = (await c.query(`SELECT movement_type FROM stock_movements WHERE product_id=$1 ORDER BY id`, [p.id])).rows.map((r) => r.movement_type);
  assert.deepEqual(types, ['purchase_receipt', 'purchase_receipt', 'sale', 'customer_return', 'sale', 'supplier_return']);
  // quantity adjustment is documented
  const acc = await mkProduct(c);
  await receive(c, { supplierId: s, productId: acc.id, qty: 10, price: 100 });
  const { adjustment } = await inv.createAdjustment(c, ctx.adminId, { store_id: ctx.storeId, idempotency_key: `ad-${rnd()}-${rnd()}`, adjustment_type: 'count', reason: 'monthly count', items: [{ product_id: acc.id, counted_quantity: 7 }] });
  assert.equal(adjustment.items[0].quantity_delta, -3);
  assert.equal(await stockOf(c, acc.id), 7);
  assert.equal(await stockOf(c, acc.id), 7);
  assert.equal((await q.reconcile(c)).problems.filter((x) => [p.id, acc.id].includes(x.product_id)).length, 0);
}));

test('S8a: ledger is append-only', () => rolledBack(async (c) => {
  const p = await mkProduct(c);
  await receive(c, { supplierId: await mkSupplier(c), productId: p.id, qty: 1, price: 1 });
  await c.query('SAVEPOINT a');
  await assert.rejects(c.query(`UPDATE stock_movements SET quantity_in = 99 WHERE product_id=$1`, [p.id]), /append-only/);
  await c.query('ROLLBACK TO a');
  await assert.rejects(c.query(`DELETE FROM stock_movements WHERE product_id=$1`, [p.id]), /append-only/);
}));

const committed = process.env.ALLOW_COMMITTED_TESTS === '1' ? test : (n, f) => test(n, { skip: 'set ALLOW_COMMITTED_TESTS=1 (leaves rows in a disposable DB)' }, f);

committed('S8b: failed multi-step transaction leaves NOTHING behind', async () => {
  const stamp = rnd();
  const p = (await db.query(`INSERT INTO products (name, category_id, price, real_price) VALUES ($1,$2,1,0) RETURNING id`, [`ATOM-${stamp}`, ctx.catId])).rows[0];
  const sup = (await db.query(`INSERT INTO suppliers (name) VALUES ($1) RETURNING id`, [`ATOM-${stamp}`])).rows[0].id;
  await assert.rejects(inv.tx(async (c) => {
    const { purchase } = await inv.createPurchase(c, ctx.adminId, { supplier_id: sup, store_id: ctx.storeId, status: 'ordered', items: [{ product_id: p.id, quantity: 5, unit_purchase_price: 10 }] });
    await inv.receivePurchase(c, ctx.adminId, purchase.id, { idempotency_key: `atom-${stamp}-1234`, items: [{ purchase_item_id: purchase.items[0].id, quantity: 5 }] });
    throw new Error('boom after the receipt was written');
  }), /boom/);
  assert.equal(Number((await db.query('SELECT COUNT(*) n FROM purchases WHERE supplier_id=$1', [sup])).rows[0].n), 0);
  assert.equal(Number((await db.query('SELECT COUNT(*) n FROM stock_movements WHERE product_id=$1', [p.id])).rows[0].n), 0);
  assert.equal(Number((await db.query('SELECT stock_quantity q FROM products WHERE id=$1', [p.id])).rows[0].q), 0);
});

committed('S8c: retried receipt (same idempotency key) creates no duplicate movements', async () => {
  const stamp = rnd();
  const p = (await db.query(`INSERT INTO products (name, category_id, price, real_price) VALUES ($1,$2,1,0) RETURNING id`, [`RETRY-${stamp}`, ctx.catId])).rows[0];
  const sup = (await db.query(`INSERT INTO suppliers (name) VALUES ($1) RETURNING id`, [`RETRY-${stamp}`])).rows[0].id;
  const { purchase } = await inv.tx((c) => inv.createPurchase(c, ctx.adminId, { supplier_id: sup, store_id: ctx.storeId, status: 'ordered', items: [{ product_id: p.id, quantity: 4, unit_purchase_price: 10 }] }));
  const body = { idempotency_key: `retry-${stamp}-abcd`, items: [{ purchase_item_id: purchase.items[0].id, quantity: 4 }] };
  const r1 = await inv.tx((c) => inv.receivePurchase(c, ctx.adminId, purchase.id, body));
  const r2 = await inv.tx((c) => inv.receivePurchase(c, ctx.adminId, purchase.id, body));
  assert.equal(r1.duplicate, false);
  assert.equal(r2.duplicate, true);
  assert.equal(Number((await db.query('SELECT COUNT(*) n FROM stock_movements WHERE product_id=$1', [p.id])).rows[0].n), 1);
  assert.equal(Number((await db.query('SELECT stock_quantity q FROM products WHERE id=$1', [p.id])).rows[0].q), 4);
});

committed('S8d: concurrent sales of the last unit — exactly one wins, stock never negative', async () => {
  const stamp = rnd();
  const p = (await db.query(`INSERT INTO products (name, category_id, price, real_price) VALUES ($1,$2,1,0) RETURNING id`, [`RACE-${stamp}`, ctx.catId])).rows[0];
  const sup = (await db.query(`INSERT INTO suppliers (name) VALUES ($1) RETURNING id`, [`RACE-${stamp}`])).rows[0].id;
  await inv.tx(async (c) => { await receive(c, { supplierId: sup, productId: p.id, qty: 1, price: 10 }); });
  const attempt = () => inv.tx(async (c) => { await sell(c, p.id); });
  const results = await Promise.allSettled([attempt(), attempt(), attempt()]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(Number((await db.query('SELECT stock_quantity q FROM products WHERE id=$1', [p.id])).rows[0].q), 0);
  assert.ok(Number((await db.query('SELECT COALESCE(MIN(quantity),0) m FROM stock_balances WHERE product_id=$1', [p.id])).rows[0].m) >= 0);
});
