'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const request = require('supertest');
const express = require('express');
const bcrypt = require('bcryptjs');
const { authenticator } = require('otplib');
const { configure, verify } = require('./test-database');
// The setup connection owns fixtures. Route requests can use the separate application role.
const { Pool } = require('pg');
const fixtures = new Pool(configure());
if (process.env.TEST_RUNTIME_PASSWORD) {
  process.env.DB_USER = 'pos_runtime';
  process.env.DB_PASSWORD = process.env.TEST_RUNTIME_PASSWORD;
}
process.env.REQUIRE_ADMIN_TOTP = 'true';
process.env.POOL_AUTO_RECONCILE = 'false';
const db = require('../src/config/db');
const { signAccessToken } = require('../src/utils/jwt');
const { eventSummary, redact } = require('../src/utils/privacy');
const { errorHandler } = require('../src/middleware/errorHandler');
const inv = require('../src/services/inventoryService');

let charges = 0;
const storeAhla = require('../src/services/storeAhla');
const fake = require('../src/services/syntheticAhla').createSyntheticAhla();
const { encryptSecret } = require('../src/utils/mfa');
storeAhla.prepare = storeAhla.createDispatcher({
  login: fake.login,
  dispatch: (...args) => { charges++; return fake.dispatch(...args); },
});
const app = express();
app.use(express.json());
for (const [route, file] of Object.entries({
  products: 'products', customers: 'customers', sales: 'sales', users: 'users', auth: 'auth', inventory: 'inventory',
  advances: 'advances', reports: 'reports', 'customer-validation': 'customerValidation', stores: 'store', sessions: 'sessions',
  purchases: 'purchases', settings: 'settings', finances:'finances',
  'finances/expenses': 'expenses', 'card-payments': 'cardPayments',
})) app.use('/api/' + route, require('../src/routes/' + file + 'Routes'));
app.use(errorHandler);

let cashier, other, admin, importer, storeAdmin, shift, product;
const tag = randomUUID().slice(0, 8);
const password = randomUUID();
const one = async (sql, args=[]) => (await fixtures.query(sql, args)).rows[0];
const call = (who, method, url) => request(app)[method]('/api' + url).set('Authorization', 'Bearer ' + signAccessToken(who));
async function actor(name, role, store) {
  const user = await one(`INSERT INTO users(username,full_name,password_hash,role,store_id,is_superuser)
    VALUES($1,$2,$3,$4,$5,$6) RETURNING *`, [name+tag, name, await bcrypt.hash(password, 4), role, store, role==='admin' && !store]);
  if (store) await fixtures.query('INSERT INTO user_store_memberships VALUES ($1,$2,$3)', [user.id,store,role]);
  await db.query("INSERT INTO refresh_tokens(user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '1 hour')", [user.id,randomUUID()]);
  return user;
}
before(async () => {
  await verify(fixtures);
  await verify(db.pool);
  if (process.env.TEST_RUNTIME_PASSWORD) {
    const {rows:[login]} = await db.query("SELECT current_user AS name, has_table_privilege('pgmigrations','UPDATE') AS migrator");
    assert.deepEqual(login, { name: 'pos_runtime', migrator: false });
  }
  const store = await one("SELECT id FROM stores WHERE name='Inventory test store'");
  assert.ok(store, 'Run npm run test:db:prepare on an empty database.');
  const second = await one('INSERT INTO stores(name) VALUES($1) RETURNING id', ['Other '+tag]);
  cashier = await actor('first','cashier',store.id);
  other = await actor('second','cashier',second.id);
  admin = await actor('manager','admin',null);
  importer = await actor('importer','admin',null);
  storeAdmin = await actor('store-manager','admin',second.id);
  shift = await one('INSERT INTO cashier_sessions(cashier_id,store_id,opening_cash) VALUES($1,$2,40) RETURNING id',[cashier.id,store.id]);
  product = await one(`INSERT INTO products(name,price,real_price,category_id)
    SELECT $1,150,90,id FROM product_categories WHERE name='Inventory test category' RETURNING id`,['Fixture '+tag]);
  await inv.tx(c => inv.createAdjustment(c,admin.id,{store_id:store.id,adjustment_type:'found',
    reason:'Test opening stock',idempotency_key:randomUUID(),items:[{product_id:product.id,quantity_delta:2}]}));
});
after(async () => { await Promise.all([db.pool.end(),fixtures.end()]); });

test('store onboarding and cashier accounts follow the administrative hierarchy', async () => {
  const name = 'Onboarding ' + tag;
  const adminPhone = '+2135' + String(parseInt(tag,16) % 1e8).padStart(8,'0');
  const details = { name, ahla_phone:'+213550000010', ahla_password:'synthetic Ahla password', ahla_pin:'0123',
    admin:{username:'new-admin-'+tag,full_name:'New Admin',phone:adminPhone,password} };
  await call(storeAdmin,'post','/stores/onboard').send(details).expect(403);
  await call(cashier,'post','/stores/onboard').send(details).expect(403);
  await request(app).post('/api/stores/onboard').send(details).expect(401);
  await call(admin,'post','/users').send(details.admin).expect(404);
  const created = await call(admin,'post','/stores/onboard').send(details).expect(201);
  assert.ok(!JSON.stringify(created.body).includes(details.ahla_password));
  assert.ok(!JSON.stringify(created.body).includes(details.ahla_phone));
  const { store, admin:initial } = created.body.data;
  const row = await one('SELECT is_superuser,mfa_totp_required FROM users WHERE id=$1',[initial.id]);
  assert.deepEqual(row,{is_superuser:false,mfa_totp_required:true});
  await call(admin,'post','/stores/onboard').send({...details,name:'Rollback '+tag}).expect(409);
  assert.equal(await one('SELECT id FROM stores WHERE name=$1',['Rollback '+tag]),undefined);
  await call(admin,'get','/stores/overview').expect(400);
  const global = await call(admin,'get','/stores/overview?scope=all').expect(200);
  assert.ok(global.body.data.some(r=>r.id===store.id && r.ahla_configured));
  await call(cashier,'get','/stores/overview').expect(403);
  await call(storeAdmin,'get','/stores/overview').set('X-Store-Id',String(store.id)).expect(403);
  const local = await call(storeAdmin,'get','/stores/overview').expect(200);
  assert.deepEqual(local.body.data.map(r=>r.id),[storeAdmin.store_id]);
  await call(cashier,'get','/stores/staff').expect(403);
  await call(storeAdmin,'patch','/stores/staff/'+cashier.id).send({password}).expect(404);
  const result = await call(storeAdmin,'post','/stores/staff').send({
    username:'new-cashier-'+tag,full_name:'New Cashier',phone:'+2136'+adminPhone.slice(-8),password,
    role:'admin',store_id:store.id,is_superuser:true,
  }).expect(201);
  const membership = await one('SELECT store_id,role FROM user_store_memberships WHERE user_id=$1',[result.body.data.id]);
  assert.deepEqual(membership,{store_id:storeAdmin.store_id,role:'cashier'});
  await call(storeAdmin,'patch','/stores/staff/'+result.body.data.id).send({is_active:false}).expect(200);
  const audits = await call(storeAdmin,'get','/stores/audit').expect(200);
  assert.ok(audits.body.data.some(r=>r.description==='Created cashier'));
  assert.ok(!audits.body.data.some(r=>r.description==='Created initial Store Admin'));
});

test('customers, loyalty rules and linked checkout stay within the selected store', async () => {
  const buyer = await actor('customer-buyer','cashier',cashier.store_id);
  const register = await one('INSERT INTO cashier_sessions(cashier_id,store_id,opening_cash) VALUES($1,$2,0) RETURNING id',[buyer.id,buyer.store_id]);
  const item = await one(`INSERT INTO products(name,price,real_price,category_id)
    SELECT $1,150,90,id FROM product_categories WHERE name='Inventory test category' RETURNING id`,['Loyalty '+tag]);
  await inv.tx(c => inv.createAdjustment(c,admin.id,{store_id:buyer.store_id,adjustment_type:'found',
    reason:'Loyalty test stock',idempotency_key:randomUUID(),items:[{product_id:item.id,quantity_delta:2}]}));
  const form = { phone_number:'0555'+String(buyer.id).padStart(6,'0'), first_name:'Synthetic',
    last_name:'Customer', address:'Test', profession:'Test' };
  const a = await call(buyer,'post','/customers').send(form).expect(201);
  const b = await call(other,'post','/customers').send({...form,first_name:'Other'}).expect(201);
  const originalRules = await call(buyer,'get','/settings/loyalty').expect(200);
  await call(storeAdmin,'patch','/settings/loyalty').send({point_to_dzd_value:2}).expect(200);
  const otherRules = await call(other,'get','/settings/loyalty').expect(200);
  assert.equal(otherRules.body.data.point_to_dzd_value,2);
  assert.equal((await call(buyer,'get','/settings/loyalty').expect(200)).body.data.point_to_dzd_value,
    originalRules.body.data.point_to_dzd_value);
  await call(storeAdmin,'patch','/settings/loyalty').send({point_to_dzd_value:0}).expect(400);
  assert.notEqual(a.body.data.id,b.body.data.id);
  await call(buyer,'post','/customers').send(form).expect(409);
  await call(other,'get','/customers/'+a.body.data.id).expect(404);
  await call(other,'patch','/customers/'+a.body.data.id).send({first_name:'Changed'}).expect(404);
  await call(other,'get','/customers/'+a.body.data.id+'/loyalty-ledger').expect(404);
  const lookup = await call(other,'get','/customers/lookup?phone='+form.phone_number).expect(200);
  assert.equal(lookup.body.data.id,b.body.data.id);
  await call(buyer,'post','/customers/'+a.body.data.id+'/adjust-points').send({points:1000,reason:'test'}).expect(403);
  await call(storeAdmin,'post','/customers/'+a.body.data.id+'/adjust-points').send({points:1000,reason:'test'}).expect(404);
  const checkout = id => call(buyer,'post','/sales/batch').set('Idempotency-Key',randomUUID())
    .send({session_id:register.id,customer_id:id,items:[{type:'accessory',product_id:item.id}]});
  await checkout(b.body.data.id).expect(404);
  const sale = await checkout(a.body.data.id).expect(201);
  assert.ok(sale.body.data.points_earned > 0);
  const balance = await call(buyer,'get','/customers/'+a.body.data.id).expect(200);
  assert.equal(balance.body.data.available_points,sale.body.data.points_earned);
  const ledger = await call(buyer,'get','/customers/'+a.body.data.id+'/loyalty-ledger').expect(200);
  assert.ok(ledger.body.data.some(row=>row.transaction_type==='earn'));
  const line = await one('SELECT id FROM session_accessory_sales WHERE session_id=$1 AND customer_id=$2',[register.id,a.body.data.id]);
  const payload = {accessory_sale_id:line.id,reason:'Synthetic return',idempotency_key:randomUUID()};
  await call(buyer,'post','/inventory/customer-returns').send(payload).expect(201);
  await call(buyer,'post','/inventory/customer-returns').send(payload).expect(200);
  const reversed = await call(buyer,'get','/customers/'+a.body.data.id).expect(200);
  assert.equal(reversed.body.data.available_points,0);
  const foreign = await db.asUser({id:other.id,role:'cashier',storeId:other.store_id,isSuperuser:false},
    ()=>db.query('SELECT id FROM customers WHERE id=$1',[a.body.data.id]));
  assert.equal(foreign.rowCount,0);
});

test('store staff cannot submit an arbitrary provider request and retrying a sale returns one receipt', async () => {
  const key = randomUUID();
  const send = () => call(cashier,'post','/sales/proxy/nbservice').set('Idempotency-Key',key).send({msg:'synthetic'});
  const denied = await send();
  assert.equal(denied.status,400);
  assert.equal(denied.body.code,'AHLA_INVALID_STEP');
  assert.equal(charges,0);

  await db.query("INSERT INTO sim_balances(owner_type,owner_id,quantity) VALUES('store',$1,2) ON CONFLICT (owner_type,owner_id) DO UPDATE SET quantity=sim_balances.quantity+2",[cashier.store_id]);
  const simQty = async () => (await one("SELECT quantity FROM sim_balances WHERE owner_type='store' AND owner_id=$1",[cashier.store_id])).quantity;
  const beforeQty = await simQty();
  const id = randomUUID();
  const body = { session_id:shift.id, items:[{type:'storm',amount:75,is_sim_swap:true}] };
  const checkout = () => call(cashier,'post','/sales/batch').set('Idempotency-Key',id).send(body);
  const [left,right] = await Promise.all([checkout(),checkout()]);
  assert.equal(left.status,201,left.body.message);
  assert.equal(right.status,201,right.body.message);
  assert.deepEqual(left.body.data,right.body.data);
  const check = await call(cashier,'get','/sales/operations/'+id);
  assert.equal(check.body.result.ticket_id,left.body.data.ticket_id);
  await call(other,'get','/sales/operations/'+id).expect(404);
  await call(cashier,'post','/sales/batch').set('Idempotency-Key',id)
    .send({ ...body, items:[{type:'storm',amount:75}] }).expect(409);
  assert.equal(await simQty(),beforeQty-1);
  assert.equal((await one('SELECT count(*)::int n FROM session_storm_entries WHERE session_id=$1',[shift.id])).n,1);
  assert.equal((await one("SELECT count(*)::int n FROM pos_operations WHERE cashier_id=$1 AND kind='batch' AND finished_at IS NOT NULL",[cashier.id])).n,1);
});

test('concurrent accessory checkout has one stock movement and one sale', async () => {
  const key = randomUUID();
  const buy = () => call(cashier,'post','/sales/batch').set('Idempotency-Key',key)
    .send({ session_id:shift.id, items:[{type:'accessory',product_id:product.id}] });
  const results = await Promise.all([buy(),buy()]);
  assert.deepEqual(results.map(r=>r.status),[201,201]);
  assert.deepEqual(results[0].body.data,results[1].body.data);
  assert.equal((await one('SELECT count(*)::int n FROM session_accessory_sales WHERE session_id=$1',[shift.id])).n,1);
  assert.equal((await one('SELECT count(*)::int n FROM stock_movements WHERE product_id=$1 AND quantity_out=1',[product.id])).n,1);
  assert.equal((await one('SELECT stock_quantity FROM products WHERE id=$1',[product.id])).stock_quantity,1);
  const history = await call(cashier,'get','/sales/history/'+shift.id).expect(200);
  assert.ok(history.body.data.some(row=>row.type==='accessory'));
  assert.ok(history.body.data.every(row=>!Object.hasOwn(row,'new_points_balance') && !Object.hasOwn(row,'customer_phone')));
});

test('cashiers can post sales and record returns only against their own store and drawer', async () => {
  const sale = await one('SELECT id FROM session_accessory_sales WHERE session_id=$1',[shift.id]);
  await call(other,'post','/sales/batch').set('Idempotency-Key',randomUUID()).send({session_id:shift.id,items:[{type:'storm',amount:70}]}).expect(404);
  const payload = { accessory_sale_id:sale.id, reason:'Fixture return', idempotency_key:randomUUID() };
  const refundPeer = await actor('refund-peer','cashier',other.store_id);
  const foreignShift = await one('INSERT INTO cashier_sessions(cashier_id,store_id,opening_cash) VALUES($1,$2,0) RETURNING id',[refundPeer.id,refundPeer.store_id]);
  await call(other,'post','/inventory/customer-returns').send(payload).expect(404);
  await call(cashier,'post','/inventory/customer-returns').send({...payload,refund_session_id:foreignShift.id}).expect(404);
  const returned = await call(cashier,'post','/inventory/customer-returns').send(payload).expect(201);
  const repeated = await call(cashier,'post','/inventory/customer-returns').send(payload).expect(200);
  assert.equal(returned.body.data.id,repeated.body.data.id);
  await call(cashier,'get','/inventory/customer-returns').expect(403);
  await call(admin,'get','/inventory/customer-returns').expect(200);
});

test('stock documents and ledger writes stay within authorized stores', async () => {
  const destination = storeAdmin.store_id;
  const source = cashier.store_id;
  const branch = await actor('documents','admin',source);
  const supplier = await one('INSERT INTO suppliers(name) VALUES($1) RETURNING id',['Stock documents '+tag]);
  const documentProduct = await one(`INSERT INTO products(name,price,real_price,category_id)
    SELECT $1,150,65,id FROM product_categories WHERE name='Inventory test category' RETURNING id`,['Document stock '+tag]);
  const purchaseInput = {supplier_id:supplier.id, idempotency_key:randomUUID(),
    items:[{product_id:documentProduct.id,quantity:4,unit_purchase_price:65}]};
  await call(branch,'post','/purchases').send({...purchaseInput,store_id:destination}).expect(403);
  const created = (await call(branch,'post','/purchases').send(purchaseInput).expect(201)).body.data;
  assert.equal(created.store_id,source);
  const path = '/purchases/'+created.id;
  const otherOrders = (await call(storeAdmin,'get','/purchases').expect(200)).body.data.items;
  assert.ok(!otherOrders.some(order=>order.id===created.id));
  await call(storeAdmin,'get',path).expect(404);
  await call(storeAdmin,'patch',path).send(purchaseInput).expect(404);
  await call(storeAdmin,'post',path+'/confirm').expect(404);
  await call(storeAdmin,'post',path+'/cancel').send({reason:'Foreign order'}).expect(404);
  await call(branch,'post',path+'/confirm').expect(200);
  const receipt = {idempotency_key:randomUUID(),items:[{purchase_item_id:created.items[0].id,quantity:3}]};
  await call(storeAdmin,'post',path+'/receive').send(receipt).expect(404);
  await call(branch,'post',path+'/receive').send(receipt).expect(201);
  await call(branch,'post',path+'/receive').send(receipt).expect(200);

  const supplierReturn = {supplier_id:supplier.id,purchase_id:created.id,idempotency_key:randomUUID(),
    reason:'Return one to supplier',items:[{product_id:documentProduct.id,purchase_item_id:created.items[0].id,quantity:1}]};
  await call(storeAdmin,'post','/inventory/supplier-returns').send(supplierReturn).expect(404);
  const back = (await call(branch,'post','/inventory/supplier-returns').send(supplierReturn).expect(201)).body.data;
  assert.equal(back.store_id,source);
  assert.ok(!(await call(storeAdmin,'get','/inventory/supplier-returns').expect(200)).body.data.some(row=>row.id===back.id));

  const ret = await one('SELECT id FROM customer_returns WHERE store_id=$1 AND created_by=$2',[source,cashier.id]);
  await call(storeAdmin,'post','/inventory/customer-returns/'+ret.id+'/inspect').send({disposition:'restock'}).expect(404);
  await call(branch,'post','/inventory/customer-returns/'+ret.id+'/inspect').send({disposition:'restock'}).expect(200);

  const move = {from_store_id:source,to_store_id:destination,idempotency_key:randomUUID(),items:[{product_id:documentProduct.id,quantity:1}]};
  await call(branch,'post','/inventory/transfers').send(move).expect(403);
  await fixtures.query("INSERT INTO user_store_memberships VALUES ($1,$2,'admin')",[branch.id,destination]);
  const balance = async store => (await one('SELECT quantity FROM stock_balances WHERE store_id=$1 AND product_id=$2',[store,documentProduct.id]))?.quantity ?? 0;
  const before = [await balance(source),await balance(destination)];
  const sent = (await call(branch,'post','/inventory/transfers').send(move).expect(201)).body.data;
  await call(branch,'post','/inventory/transfers').send(move).expect(200);
  assert.deepEqual([await balance(source),await balance(destination)],[before[0]-1,before[1]+1]);
  assert.ok((await call(storeAdmin,'get','/inventory/transfers').expect(200)).body.data.some(row=>row.id===sent.id));
  const unrelated = (await one('INSERT INTO stores(name) VALUES($1) RETURNING id',['Unrelated '+tag])).id;
  const outsider = await actor('unrelated','admin',unrelated);
  assert.ok(!(await call(outsider,'get','/inventory/transfers').expect(200)).body.data.some(row=>row.id===sent.id));
});

for (const path of ['/customer-validation','/advances/salary','/users']) {
  test('staff scope '+path, async () => {
    const self = await call(cashier,'get',path);
    assert.equal(self.status,403);
    const all = await call(admin,'get',path);
    assert.equal(all.status,200,all.body.message);
  });
}

test('legacy CSV export is available only to the global administrator', async () => {
  const today = (await one("SELECT to_char(current_date,'YYYY-MM-DD') AS day")).day;
  const path = '/reports/range/export.csv?from='+today+'&to='+today;
  await call(cashier,'get',path).expect(403);
  await call(storeAdmin,'get',path).expect(403);
  const csv = await call(admin,'get',path).expect(200);
  assert.match(csv.text,/Total Billed Revenue/);
  assert.ok(!csv.text.includes(admin.password_hash));
});

test('admin MFA enrollment and authorized reset are audited', async () => {
  const login = await request(app).post('/api/auth/login').send({username:admin.username,password});
  assert.equal(login.status,200,login.body.message);
  const challenge = login.body.data;
  assert.equal(challenge.stage,'totp_enroll');
  const verifyResponse = await request(app).post('/api/auth/mfa/totp/verify').send({
    challengeToken:challenge.challengeToken, code:authenticator.generate(challenge.totpSetup.secret),
  });
  assert.equal(verifyResponse.status,200,verifyResponse.body.message);
  const route='/users/'+admin.id+'/reset-mfa';
  await call(cashier,'post',route).expect(403);
  await call(admin,'post',route).expect(200);
  const readEvents = () => fixtures.query("SELECT description FROM audit_logs WHERE record_id=$1 AND table_name='users' AND action='UPDATE'",[admin.id]);
  let events = await readEvents();
  const deadline = Date.now() + 2000;
  while (!events.rows.some(r=>r.description.startsWith('Authenticator reset')) && Date.now() < deadline) {
    await delay(25);
    events = await readEvents();
  }
  assert.ok(events.rows.some(r=>r.description==='Authenticator enrolled'));
  assert.ok(events.rows.some(r=>r.description.startsWith('Authenticator reset')));
  assert.ok(!JSON.stringify(events.rows).includes(challenge.totpSetup.secret));
});

test('diagnostic and audit snapshots exclude private fixture fields', () => {
  const raw={role:'cashier',nested:{password:'fixture',identity_document:'fixture',otp:'fixture',phone:'fixture',refreshToken:'fixture'}};
  assert.deepEqual(redact(raw),{role:'cashier',nested:{}});
  assert.doesNotMatch(JSON.stringify(eventSummary({request:raw,extra:raw},{originalException:new Error('fixture')})),/fixture/);
});

const xlsx = require('xlsx');
const { csvRow, csvText } = require('../src/utils/csv');
const { readImport } = require('../src/utils/spreadsheet');

function book(values, bookType='xlsx') {
  const workbook = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(workbook, xlsx.utils.aoa_to_sheet(values), 'Data');
  return xlsx.write(workbook, { type: 'buffer', bookType });
}
function upload(kind, input, name, ref, who=importer) {
  const req = call(who, 'post', '/' + kind + '/bulk-upload');
  if (ref) req.field('delivery_reference', ref);
  return req.attach('file', Buffer.from(input), name);
}

test('product import counts incomplete rows and posts one adjustment across concurrent retries', async () => {
  const name = 'Sheet ' + tag;
  const sheet = book([['Name','Stock','SellingPrice','Category'],
    [name,3,22.50,'Test'], [null,null,null,'Incomplete']]);
  await upload('products',sheet,'test.xlsx',null,cashier).expect(403);
  const both = await Promise.all([upload('products',sheet,'a.xlsx'),upload('products',sheet,'b.xlsx')]);
  for (const response of both) assert.equal(response.status,200,response.body.message);
  assert.deepEqual(both.find(r=>!r.body.data.replayed).body.data,{accepted:1,skipped:1,rejected:0});
  assert.deepEqual(both.find(r=>r.body.data.replayed).body.data,{accepted:0,skipped:2,rejected:0,replayed:true});
  const balance = () => one('SELECT stock_quantity AS units, (SELECT count(*)::int FROM stock_movements WHERE product_id=p.id) AS moves FROM products p WHERE name=$1',[name]);
  assert.deepEqual(await balance(), {units:3,moves:1});

  const ref = 'second-' + tag;
  await upload('products',sheet,'second.xlsx',ref).expect(200);
  const repeated = await upload('products',sheet,'renamed.xlsx',ref).expect(200);
  assert.equal(repeated.body.data.replayed,true);
  await upload('products','Name,Stock\n' + name + ',5','other.csv',ref).expect(409);
  assert.deepEqual(await balance(), {units:6,moves:2});
});

test('invalid stock and late serialized-product errors roll back the file and its receipt', async () => {
  const item = 'Should roll back ' + tag;
  const serial = 'Serial ' + tag;
  await fixtures.query('INSERT INTO products(name,price,real_price,category_id,track_serial) SELECT $1,40,20,category_id,true FROM products WHERE id=$2',[serial,product.id]);
  const snapshot = () => one('SELECT (SELECT COUNT(*)::int FROM product_imports) AS receipts, (SELECT COUNT(*)::int FROM stock_movements) AS moves, (SELECT COUNT(*)::int FROM products WHERE name=$1) AS created',[item]);
  const before = await snapshot();
  for (const amount of ['-1','2.5','5units','2']) {
    const response = await upload('products','Name;Stock\r\n'+item+';4\r\n'+serial+';'+amount,'stock.csv','bad-'+tag);
    assert.equal(response.status,400,response.body.message);
    const { accepted, skipped, rejected } = response.body;
    assert.deepEqual({accepted,skipped,rejected},{accepted:0,skipped:0,rejected:2});
    assert.deepEqual(await snapshot(),before);
  }
});

test('customer CSV keeps leading zeros, quoted separators, Unicode aliases and points across XLS updates', async () => {
  const phone = '00' + parseInt(tag,16).toString().padStart(10,'0');
  const csv = '\ufeffTéléphone;Prénom;Notes;Points\r\n'+phone+';Test;"One; ""two""";9\r\n;Incomplete;;';
  await upload('customers',csv,'contacts.csv',null,cashier).expect(403);
  await upload('customers',csv,'contacts.csv',null,importer).expect(403);
  const first = await upload('customers',csv,'contacts.csv',null,storeAdmin);
  assert.equal(first.status,200,first.body.message);
  assert.deepEqual(first.body.data,{accepted:1,skipped:1,rejected:0});
  const sheet = book([['رقم الهاتف','الاسم'],[phone,'Updated']],'xls');
  await upload('customers',sheet,'updates.xls',null,storeAdmin).expect(200);
  const latest = () => one('SELECT first_name,notes,available_points::int AS points FROM customers WHERE phone_number=$1',[phone]);
  assert.deepEqual(await latest(),{first_name:'Updated',notes:'One; "two"',points:9});
  const bad = await upload('customers','phone,first_name\n'+phone+',Discard\ninvalid,Rejected','invalid.csv',null,storeAdmin).expect(400);
  assert.equal(bad.body.rejected,2);
  assert.equal((await latest()).first_name,'Updated');
});

test('enforces headers, duplicate checks, formulas and 500-row import boundary', () => {
  const parse = body => readImport({originalname:'data.csv',buffer:Buffer.from(body)},'products');
  const rows = Array.from({length:500},(_,i)=>'Product '+i+',1');
  const valid = 'Name,Stock\n'+rows.join('\n');
  assert.equal(parse(valid).counts.accepted,500);
  for (const body of [valid+'\nExtra,1','Other,Stock\nA,1','Name,Name\nA,B','Name,Stock\nA,2\na,3']) {
    assert.throws(()=>parse(body),{code:'INVALID_IMPORT'});
  }
  const formula = book([['Name','Stock'],['Example',{t:'n',v:2,f:'1+1'}]]);
  assert.throws(()=>readImport({originalname:'test.xlsx',buffer:formula},'products'),{code:'INVALID_IMPORT'});
});

test('CSV output keeps text literal, delimiters quoted and signed totals numeric', () => {
  assert.equal(csvRow([csvText('-12.50'), csvText('123456')]), "'-12.50;'123456");
  assert.equal(csvRow(['=1+2','  +123','@alias','-item','00123','A; "B"','-12.50']),
    "'=1+2;'+123;'@alias;'-item;'00123;\"A; \"\"B\"\"\";-12.50");
});

test('rejects unkeyed batch and scoped provider requests before creating any operation', async () => {
  const operations = () => one('SELECT count(*)::int AS n FROM pos_operations');
  const before = await operations();
  const providerCalls = charges;
  const response = await call(cashier, 'post', '/sales/batch')
    .send({ session_id: shift.id, items: [{ type: 'storm', amount: 70 }] }).expect(400);
  assert.equal(response.body.code, 'OPERATION_KEY_REQUIRED');
  await call(cashier, 'post', '/sales/proxy/nbservice').send({ msg: 'synthetic' }).expect(400);
  assert.deepEqual(await operations(), before);
  assert.equal(charges, providerCalls);
});

test('Ahla uses each store account and server PIN while keeping sessions and retries scoped', async () => {
  const path = '/sales/proxy/nbservice';
  const send = (user,body,key=randomUUID()) => call(user,'post',path).set('Idempotency-Key',key).send(body);
  const start = {service_code:'*580#',session_id:'',msg:'1'};
  await send(cashier,start).expect(409);
  for (const [user,suffix,pin] of [[cashier,'21','0012'],[other,'22','0098']]) {
    await fixtures.query(`INSERT INTO cashier_sessions(cashier_id,store_id,opening_cash)
      SELECT $1,$2,0 WHERE NOT EXISTS(SELECT 1 FROM cashier_sessions WHERE cashier_id=$1 AND status='open')`, [user.id,user.store_id]);
    await fixtures.query('UPDATE stores SET ahla_credentials_enc=$1 WHERE id=$2',
      [encryptSecret(JSON.stringify({phone:'+2135550000'+suffix,password:'stage-ahla-0123456789abcdef:'+pin,pin})),user.store_id]);
  }
  const previous = charges;
  await send(cashier,{...start,service_code:'*582#'}).expect(400);
  const [a,b] = await Promise.all([send(cashier,start),send(other,start)]);
  assert.equal(a.status,200);
  assert.equal(b.status,200);
  const session = response => ({ service_code:'', session_id:response.body.data.nb_session_id, msg:'' });
  const left = session(a), right = session(b);
  assert.notEqual(left.session_id,right.session_id);
  await send(other,left).expect(409);
  await send(cashier,{...left,msg:'1234'}).expect(400);
  const key = randomUUID();
  const finish = await send(cashier,left,key).expect(200);
  const replay = await send(cashier,left,key).expect(200);
  assert.deepEqual(replay.body,finish.body);
  const finishOther = await send(other,right).expect(200);
  assert.match(JSON.stringify(finish.body),/fixture 21/);
  assert.match(JSON.stringify(finishOther.body),/fixture 22/);
  assert.equal(charges-previous,4);
  const otherShift = await one("SELECT id FROM cashier_sessions WHERE cashier_id=$1 AND status='open'", [other.id]);
  await call(other,'post','/sessions/'+otherShift.id+'/close').send({closing_cash:0}).expect(200);
});

test('Ahla balance sync and daily reconciliation isolate observations and activity by store', async () => {
  const local = await actor('balance-admin','admin',cashier.store_id);
  const head = await actor('balance-head','admin',null);
  const sync = '/finances/pool/sync';
  const report = '/finances/reconciliation/today';
  await call(cashier,'post',sync).expect(403);
  await call(head,'get',report).expect(403);
  await call(local,'post',sync).set('X-Store-Id',String(other.store_id)).expect(403);
  await call(local,'get',report).expect(200).expect(r=>assert.equal(r.body.data.status,'no_snapshot'));
  const before = await call(local,'post',sync).send({store_id:other.store_id}).expect(200);
  const first = await call(storeAdmin,'post',sync).expect(200);
  assert.equal(before.body.data.balance,1021);
  assert.equal(first.body.data.balance,1022);
  await call(local,'get',report).expect(200).expect(r=>assert.equal(r.body.data.status,'awaiting_comparison'));
  await fixtures.query(`INSERT INTO session_storm_entries(session_id,amount,note,entered_at)
    VALUES($1,60,'Fixture (Orig: 75)',clock_timestamp())`,[shift.id]);
  await call(local,'post',sync).expect(200);
  await call(storeAdmin,'post',sync).expect(200);
  const a = (await call(local,'get',report).expect(200)).body.data;
  const b = (await call(storeAdmin,'get',report).expect(200)).body.data;
  assert.equal(a.status,'compared');
  assert.equal(a.activity.stormSold,75);
  assert.deepEqual(a.difference,{balance:75,points:0});
  assert.deepEqual(b.difference,{balance:0,points:0});
  await call(local,'get','/finances/pool/store').expect(200).expect(r=>assert.equal(r.body.data.balance,1021));
  await fixtures.query('UPDATE stores SET ahla_revision=ahla_revision+1 WHERE id=$1',[local.store_id]);
  await call(local,'get',report).expect(200).expect(r=>assert.equal(r.body.data.status,'no_snapshot'));
  if (process.env.TEST_RUNTIME_PASSWORD) {
    const dbActor={id:local.id,role:'admin',storeId:local.store_id,isSuperuser:false};
    await db.asUser(dbActor,async()=>{
      const result=await db.query('SELECT count(*)::int AS n FROM store_ahla_balances WHERE store_id=$1',[other.store_id]);
      assert.equal(result.rows[0].n,0);
      await assert.rejects(db.query('DELETE FROM store_ahla_balances'),{code:'42501'});
    });
  }
});

test('store membership limits listing, shift access, stock and management', async () => {
  const stores = await call(storeAdmin,'get','/stores').expect(200);
  assert.deepEqual(stores.body.data.map(s => s.id), [other.store_id]);
  await call(storeAdmin,'get','/sessions/'+shift.id).expect(404);
  await call(storeAdmin,'get','/sessions/'+shift.id+'/history').expect(404);
  await call(storeAdmin,'get','/products/'+product.id).set('X-Store-Id',cashier.store_id).expect(403);
  await call(storeAdmin,'get','/products/'+product.id).expect(404);
  const path = '/stores/'+cashier.store_id+'/memberships/'+other.id;
  await call(storeAdmin,'put',path).send({role:'admin'}).expect(403);
  await call(importer,'put',path).send({role:'cashier'}).expect(200);
  await call(other,'get','/stores').expect(401);
  const updated = await one('SELECT * FROM users WHERE id=$1',[other.id]);
  await fixtures.query("INSERT INTO refresh_tokens(user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '1 hour')",[other.id,randomUUID()]);
  await call(other,'get','/stores').expect(401);
  const selected = await call(updated,'get','/auth/me').set('X-Store-Id',cashier.store_id).expect(200);
  assert.equal(selected.body.data.storeId,cashier.store_id);
  const foreignShift = await call(updated,'get','/sessions/'+shift.id).set('X-Store-Id',cashier.store_id);
  assert.ok([403,404].includes(foreignShift.status));
  await call(importer,'delete',path).expect(200);
  await call(updated,'get','/stores').expect(401);
});

test('store listings isolate availability and pricing, and checkout snapshots store cost', async () => {
  const adminA = await actor('catalog-a','admin',cashier.store_id);
  const cashierB = await actor('catalog-b','cashier',storeAdmin.store_id);
  const fixture = await one(`INSERT INTO products(name,price,real_price,category_id)
    SELECT $1,150,40,id FROM product_categories WHERE name='Inventory test category' RETURNING id`, ['Store-priced '+tag]);
  const id = fixture.id;
  const listing = '/products/'+id+'/store-listing';
  const terms = {price:160, real_price:50, commission_amount:5, is_active:true};
  await call(adminA,'put',listing).send({...terms,store_id:storeAdmin.store_id}).expect(403);
  await call(cashierB,'put',listing).send(terms).expect(403);
  await call(adminA,'put',listing).send(terms).expect(200);
  await call(cashierB,'get','/products/'+id).expect(404);
  await call(storeAdmin,'put',listing).send({...terms,price:225,commission_amount:8}).expect(200);
  for (const [storeId, qty, cost] of [[adminA.store_id, 4, 40], [storeAdmin.store_id, 2, 100]]) {
    await inv.tx(c=>inv.createAdjustment(c,importer.id,{
      store_id:storeId, adjustment_type:'found', reason:'Independent store stock', idempotency_key:randomUUID(),
      items:[{product_id:id, quantity_delta:qty, unit_cost:cost}],
    }));
  }
  await inv.tx(c=>inv.createTransfer(c,importer.id,{
    from_store_id:adminA.store_id, to_store_id:storeAdmin.store_id, idempotency_key:randomUUID(),
    items:[{product_id:id,quantity:1}],
  }));
  const left = (await call(adminA,'get','/products/'+id).expect(200)).body.data;
  const right = (await call(storeAdmin,'get','/products/'+id).expect(200)).body.data;
  assert.deepEqual([left.price,left.stock_quantity,left.avg_cost],[160,3,40]);
  assert.deepEqual([right.price,right.stock_quantity,right.avg_cost],[225,3,80]);
  await call(storeAdmin,'put',listing).send({...terms,price:225,commission_amount:8,stock_quantity:4}).expect(200);
  assert.equal((await call(adminA,'get','/products/'+id).expect(200)).body.data.stock_quantity,3);
  await call(storeAdmin,'get','/inventory/stock?store_id='+adminA.store_id).expect(403);
  const stock = (await call(storeAdmin,'get','/inventory/stock?product_id='+id).expect(200)).body.data.items[0];
  assert.deepEqual([stock.on_hand,stock.sale_price,stock.stock_value],[4,225,320]);
  const shiftB = await one('INSERT INTO cashier_sessions(cashier_id,store_id,opening_cash) VALUES($1,$2,0) RETURNING id',[cashierB.id,cashierB.store_id]);
  const buy = () => call(cashierB,'post','/sales/batch').set('Idempotency-Key',randomUUID())
    .send({session_id:shiftB.id,items:[{type:'accessory',product_id:id,price:1}]});
  await buy().expect(201);
  const sale = await one('SELECT price_snapshot::float8,unit_cost_snapshot::float8,commission_snapshot::float8 FROM session_accessory_sales WHERE session_id=$1',[shiftB.id]);
  assert.deepEqual(sale,{price_snapshot:225,unit_cost_snapshot:80,commission_snapshot:8});
  await call(storeAdmin,'put',listing).send({...terms,price:225,is_active:false}).expect(200);
  await buy().expect(404);
  assert.equal((await call(adminA,'get','/products/'+id).expect(200)).body.data.is_active,true);
});


test('malformed financial inputs cannot poison an open shift', async () => {
  for (const value of ['text','Infinity',-1,1e20,true,[],{}]) {
    await call(cashier,'post','/sales/batch').set('Idempotency-Key',randomUUID())
      .send({session_id:shift.id,items:[{type:'storm',amount:50,discount_amount:value}]}).expect(400);
    await call(cashier,'post','/sessions/'+shift.id+'/close').send({closing_cash:value}).expect(400);
  }
  assert.equal((await one('SELECT status FROM cashier_sessions WHERE id=$1',[shift.id])).status,'open');
  await assert.rejects(fixtures.query("UPDATE cashier_sessions SET closing_cash='NaN'::numeric WHERE id=$1",[shift.id]),{code:'23514'});
});

test('expense retries create one row and reject mismatched payloads', async () => {
  const admin = await actor('expense-head','admin',null);
  await fixtures.query("INSERT INTO register_ledger(store_id,user_id,source,direction,entry_date,total_amount,created_by,description) VALUES($1,$2,'manual','in',CURRENT_DATE,1000,$2,'Synthetic opening cash')",[cashier.store_id,admin.id]);
  const key=randomUUID();
  const body={store_id:cashier.store_id,amount:10,category:'other',description:'Synthetic paper'};
  const send=payload=>call(admin,'post','/finances/expenses').set('Idempotency-Key',key).send(payload);
  const results=await Promise.all([send(body),send(body)]);
  assert.deepEqual(results.map(r=>r.status),[201,201]);
  assert.equal(results[0].body.data.id,results[1].body.data.id);
  await send({...body,amount:11}).expect(409);
  await call(storeAdmin,'post','/finances/expenses').set('Idempotency-Key',randomUUID()).send(body).expect(403);
  await call(cashier,'get','/sales/operations/'+key).expect(404);
});

test('voiding a closed-shift sale rebuilds its collection and records an audit', async () => {
  const admin = await actor('void-head','admin',null);
  const employee=await actor('void-case','cashier',cashier.store_id);
  const session=await one('INSERT INTO cashier_sessions(cashier_id,store_id,opening_cash) VALUES($1,$2,0) RETURNING id',[employee.id,employee.store_id]);
  const sale=await one('INSERT INTO session_storm_entries(session_id,amount) VALUES($1,500) RETURNING id',[session.id]);
  await call(employee,'post','/sessions/'+session.id+'/close').send({closing_cash:500}).expect(200);
  await call(employee,'post','/sales/storm/'+sale.id+'/void').send({reason:'Correction'}).expect(403);
  await call(admin,'post','/sales/storm/'+sale.id+'/void').send({reason:'Correction'}).expect(200);
  const row=await one("SELECT total_amount FROM register_ledger WHERE session_id=$1 AND source='session' AND NOT is_voided",[session.id]);
  assert.equal(Number(row.total_amount),0);
  assert.ok(await one("SELECT id FROM audit_logs WHERE table_name='session_storm_entries' AND record_id=$1 AND action='VOID'",[sale.id]));
});

test('closed-shift expense reversal never adds a second cash refund', async () => {
  const admin = await actor('rebuild-head','admin',null);
  const employee=await actor('expense-case','cashier',cashier.store_id);
  const session=await one('INSERT INTO cashier_sessions(cashier_id,store_id,opening_cash) VALUES($1,$2,0) RETURNING id',[employee.id,employee.store_id]);
  await fixtures.query('INSERT INTO session_storm_entries(session_id,amount) VALUES($1,500)',[session.id]);
  const expense=await one("INSERT INTO register_expenses(store_id,session_id,amount,expense_date,description,category,created_by) VALUES($1,$2,50,CURRENT_DATE,'Synthetic expense','other',$3) RETURNING id",[employee.store_id,session.id,employee.id]);
  await call(employee,'post','/sessions/'+session.id+'/close').send({closing_cash:450}).expect(200);
  await call(admin,'post','/finances/expenses/'+expense.id+'/void').send({reason:'Correction'}).expect(200);
  const {rebuildSessionCollection}=require('../src/utils/registerLedger');
  await db.asUser({id:admin.id,role:'admin',isSuperuser:true},()=>db.withTransaction(c=>rebuildSessionCollection(c,session.id)));
  const rows=(await fixtures.query("SELECT total_amount FROM register_ledger WHERE session_id=$1 AND source='session' AND NOT is_voided",[session.id])).rows;
  assert.equal(rows.length,1);assert.equal(Number(rows[0].total_amount),500);
  assert.equal((await one("SELECT count(*)::int AS n FROM register_ledger WHERE expense_id=$1 AND direction='in'",[expense.id])).n,0);
});

test('confirmed recharge survives browser loss and is consumed once with checkout', async () => {
  const employee=await actor('recharge-case','cashier',other.store_id);
  const session=await one('INSERT INTO cashier_sessions(cashier_id,store_id,opening_cash) VALUES($1,$2,0) RETURNING id',[employee.id,employee.store_id]);
  const previous=storeAhla.prepare;
  storeAhla.prepare=storeAhla.createDispatcher({login:async()=>({}),dispatch:async()=>({code:0,data:{nb_session_id:'1',session_continue:0,text:[['','Recharge de l abonne 0555000011 de 100 Dinar operation: 123456']]}})});
  let pending;
  try {
    const result=await call(employee,'post','/sales/proxy/nbservice').set('Idempotency-Key',randomUUID()).send({service_code:'*580#',session_id:'',msg:'1'}).expect(200);
    pending=result.body.pending_recharge_id;assert.ok(pending);
  } finally {storeAhla.prepare=previous;}
  const list=await call(employee,'get','/sales/pending-recharges').expect(200);
  assert.ok(list.body.data.some(row=>row.id===pending));
  const foreign=await call(cashier,'get','/sales/pending-recharges').expect(200);
  assert.ok(!foreign.body.data.some(row=>row.id===pending));
  await call(employee,'post','/sessions/'+session.id+'/close').send({closing_cash:0}).expect(409);
  const body={session_id:session.id,items:[{type:'storm',amount:100,pending_recharge_id:pending}]};
  await call(employee,'post','/sales/batch').set('Idempotency-Key',randomUUID()).send({...body,items:[{...body.items[0],amount:90}]}).expect(400);
  await call(employee,'post','/sales/batch').set('Idempotency-Key',randomUUID()).send(body).expect(201);
  await call(employee,'post','/sales/batch').set('Idempotency-Key',randomUUID()).send(body).expect(409);
  await call(employee,'post','/sessions/'+session.id+'/close').send({closing_cash:100}).expect(200);
});
