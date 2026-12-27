'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { createServer } = require('node:http');
const { setTimeout: pause } = require('node:timers/promises');
const bcrypt = require('bcryptjs');
const { Client } = require('pg');
const { authenticator } = require('otplib');
const { chromium } = require('/opt/staging-browser/node_modules/playwright-core');

const posOrigin = 'https://ooredoo-staging-pos.onrender.com';
const apiOrigin = 'https://ooredoo-staging-api.onrender.com';
const url = new URL(process.env.STAGING_ADMIN_DATABASE_URL);
if (process.env.RENDER !== 'true' || process.env.RENDER_SERVICE_NAME !== 'ooredoo-staging-rehearsal' ||
    url.pathname !== '/ooredoo_staging_db' || !/^dpg-/.test(url.hostname)) {
  throw new Error('This runner requires the isolated Render staging database.');
}

let state = 'running';
let phase = 'connect staging database';
const checks = [];
const server = createServer((req, res) => {
  if (req.url !== '/health') return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: state }));
});
server.listen(Number(process.env.PORT || 10000), '0.0.0.0');

function check(value, message) {
  if (!value) throw new Error(message);
}
async function one(pg, query, args = []) {
  return (await pg.query(query, args)).rows[0];
}

async function seed(pg, username, role, store) {
  const password = randomBytes(32).toString('base64url');
  const hash = await bcrypt.hash(password, 12);
  const { id } = await one(pg, 'INSERT INTO users(username,full_name,role,password_hash,store_id,mfa_sms_required,mfa_totp_required) VALUES($1,$2,$3,$4,$5,false,$6) ON CONFLICT(username) DO UPDATE SET password_hash=EXCLUDED.password_hash, is_active=true, mfa_sms_required=false, mfa_totp_required=EXCLUDED.mfa_totp_required, totp_secret_enc=NULL, totp_enabled_at=NULL, totp_last_step=0 WHERE users.role=EXCLUDED.role AND users.full_name=EXCLUDED.full_name RETURNING id',
    [username, role === 'admin' ? 'Synthetic Staging Administrator' : 'Synthetic Staging Cashier', role, hash, store, role === 'admin']);
  await pg.query('UPDATE refresh_tokens SET is_revoked=true WHERE user_id=$1 AND NOT is_revoked',[id]);
  return { id, username, password };
}
const apiResponse = (page, path, method='POST') =>
  page.waitForResponse(response => response.url() === apiOrigin+'/api'+path && response.request().method() === method);

async function login(page, actor, password = actor.password) {
  await page.goto(posOrigin+'/login', { waitUntil:'domcontentloaded' });
  await page.locator('#username').fill(actor.username);
  await page.locator('#password').fill(password);
  const response = apiResponse(page, '/auth/login');
  await page.getByRole('button',{name:'Sign in',exact:true}).click();
  return response;
}
async function verifyMfa(page, code) {
  await page.getByRole('textbox', {name:'6-digit code'}).fill(code);
  const response = apiResponse(page,'/auth/mfa/totp/verify');
  await page.getByRole('button',{name:'Verify',exact:true}).click();
  return response;
}
function expectStatus(response, status) {
  check(response.status() === status, 'Expected HTTP ' + status + ', received ' + response.status());
}

async function api(page, path, options = {}) {
  return page.evaluate(async ({apiOrigin,path,options}) => {
    const token = localStorage.getItem('accessToken');
    const headers = {...options.headers};
    if (token) headers.Authorization = 'Bearer '+token;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(apiOrigin+'/api'+path, { method:options.method??'GET', headers,
      credentials:'include', body:options.body === undefined ? undefined : JSON.stringify(options.body) });
    return { status:r.status, body:await r.json() };
  }, {apiOrigin,path,options});
}

async function kickoff() {
  const pg = new Client({connectionString:url.toString(), connectionTimeoutMillis:8000});
  let browser;
  const actors = [];
  await pg.connect();
  try {
    const lock = await one(pg,"SELECT pg_try_advisory_lock(hashtext('render-staging-staff-validation')) AS acquired");
    check(lock.acquired,'Another staff validation is active');
    phase='apply store customer migration';
    const last = await one(pg, 'SELECT name FROM pgmigrations ORDER BY id DESC LIMIT 1');
    if (last.name === '1000000000013_store_stock_documents') {
      try {
        execFileSync(process.execPath, ['./node_modules/node-pg-migrate/bin/node-pg-migrate.js','-d','DATABASE_URL','up','1'],
          {env:{...process.env,DATABASE_URL:url.toString()},stdio:'pipe',timeout:60000});
      } catch (error) {
        const detail=String(error.stderr || '').match(/\b(?:code|SQLSTATE)\s*:\s*['"]?([0-9A-Z]{5})/i);
        throw new Error('Store customer migration failed'+(detail?' SQLSTATE '+detail[1]:''));
      }
    }
    const version=await one(pg,'SELECT name FROM pgmigrations ORDER BY id DESC LIMIT 1');
    check(version.name==='1000000000014_store_customers','Unexpected staging migration version');
    await pg.query('GRANT SELECT, INSERT, UPDATE, DELETE ON store_loyalty_settings TO pos_runtime');
    await pg.query('REVOKE UPDATE, DELETE ON loyalty_ledger FROM pos_runtime');
    console.log(JSON.stringify({check:'store-customer-migration',version:version.name}));
    if (last.name==='1000000000013_store_stock_documents') await pause(120000);
    await pg.query("SET statement_timeout = '20s'");
    const fixture=await one(pg,`SELECT s.id AS store_id,p.id AS product_id,b.quantity,sp.price,sp.real_price,
      sp.commission_amount,b.avg_cost FROM stores s JOIN stock_balances b ON b.store_id=s.id
      JOIN products p ON p.id=b.product_id JOIN store_products sp ON sp.store_id=s.id AND sp.product_id=p.id
      WHERE s.name='Render staging synthetic store' AND p.name='Synthetic cable' AND sp.is_active`);
    check(fixture?.quantity>0,'Synthetic staging stock unavailable');
    const qty=()=>one(pg,'SELECT quantity FROM stock_balances WHERE store_id=$1 AND product_id=$2',[fixture.store_id,fixture.product_id]);
    phase='create synthetic staff and customers';
    const cashier=await seed(pg,'stage-loyalty-cashier','cashier',fixture.store_id);
    actors.push(cashier.id);
    await pg.query("INSERT INTO user_store_memberships(user_id,store_id,role) VALUES($1,$2,'cashier') ON CONFLICT DO NOTHING",[cashier.id,fixture.store_id]);
    const foreignStore=await one(pg,"SELECT id FROM stores WHERE is_active AND name='Render staging alternate catalog fixture'");
    check(foreignStore,'Alternate synthetic store missing');
    const phone='055500008888';
    for (const [sid,name] of [[fixture.store_id,'Synthetic Store Customer'],[foreignStore.id,'Synthetic Foreign Customer']]) {
      await pg.query(`INSERT INTO customers(store_id,phone_number,first_name,last_name,address,profession)
        VALUES($1,$2,$3,'Fixture','Synthetic','Synthetic')
        ON CONFLICT(store_id,phone_number) WHERE store_id IS NOT NULL DO NOTHING`,[sid,phone,name]);
    }
    const customer=await one(pg,'SELECT id,available_points FROM customers WHERE store_id=$1 AND phone_number=$2',[fixture.store_id,phone]);
    const foreign=await one(pg,'SELECT id FROM customers WHERE store_id=$1 AND phone_number=$2',[foreignStore.id,phone]);
    const price=Number(fixture.price);
    phase='start hosted browser';
    console.log(JSON.stringify({check:'checkout-runner',phase}));
    browser = await chromium.launch({executablePath:'/usr/bin/chromium',headless:true,timeout:30000,args:['--no-sandbox','--disable-dev-shm-usage']});

    phase='cashier sign-in and role separation';
    const cashierSession=await browser.newContext();
    const page=await cashierSession.newPage();
    page.setDefaultTimeout(45000);
    expectStatus(await login(page,cashier),200);
    await page.waitForURL('**/pos');
    const self=await api(page,'/auth/me');
    check(self.status===200 && self.body.data?.role==='cashier' && self.body.data?.storeId===fixture.store_id,'Cashier membership mismatch');
    const stores = await api(page,'/stores');
    check(stores.status===200 && stores.body.data?.length===1 && stores.body.data[0].id===fixture.store_id,'Cashier observed stores outside their membership');
    const denied = await api(page,'/sessions',{headers:{'X-Store-Id':String(foreignStore.id)}});
    check(denied.status===403 && denied.body.code==='STORE_ACCESS_DENIED','Foreign store selection was not denied');
    checks.push('membership scoped store list and denied unassigned store');
    const local=await api(page,'/customers/lookup?phone='+phone);
    check(local.status===200 && local.body.data?.id===customer.id,'Local customer lookup failed');
    const blocked=await api(page,'/customers/'+foreign.id);
    check(blocked.status===404,'Foreign customer was visible');
    const ledger=await api(page,'/customers/'+foreign.id+'/loyalty-ledger');
    check(ledger.status===404,'Foreign loyalty ledger was visible');
    checks.push('same-phone lookup isolated and foreign customer and ledger denied');
    const forbidden=await api(page,'/customer-validation');
    check(forbidden.status===403,'Cashier could access admin-only KYC queue');
    checks.push('cashier sign-in and admin route restriction');

    phase='cashier opens shift in POS';
    const sell=page.getByRole('button',{name:/Sell Accessory \/ Phone/}).first();
    const open=page.getByRole('button',{name:/open.*register/i});
    await Promise.race([sell.waitFor(),open.waitFor()]);
    if (await open.isVisible()) {
      const opened=apiResponse(page,'/sessions');
      await open.click();
      expectStatus(await opened,201);
    }
    await sell.waitFor();
    checks.push('cashier opened or resumed a synthetic register');

    phase='select synthetic customer in POS';
    await page.locator('input[autocomplete="off"]').first().fill(phone);
    await page.getByText('Synthetic Store Customer',{exact:false}).first().waitFor();
    checks.push('store customer selected in POS');
    phase='accessory checkout in POS';
    const priorSale = await one(pg,`SELECT COUNT(*)::int AS count FROM session_accessory_sales sale
      JOIN cashier_sessions shift ON shift.id=sale.session_id
      WHERE shift.cashier_id=$1 AND sale.product_id=$2`,[cashier.id,fixture.product_id]);
    console.log(JSON.stringify({check:'checkout-prior-fixture-sales',count:priorSale.count}));
    check(priorSale.count===0,'This fixture already recorded its synthetic sale. Refusing another charge.');
    phase='confirm live catalog responses';
    const paths=['/offers','/offers/categories','/products'];
    const catalog = await Promise.all(paths.map(path=>api(page,path)));
    console.log(JSON.stringify({check:'checkout-catalog',statuses:catalog.map(item=>item.status),fixturePresent:catalog[2].body.data?.some(item=>item.id===fixture.product_id)}));
    check(catalog.every(item=>item.status===200),'Catalog requests failed: '+catalog.map(item=>item.status).join(','));
    const product = catalog[2].body.data?.find(item=>item.id===fixture.product_id);
    check(Number(product?.price)===price && Number(product?.stock_quantity)===fixture.quantity,'POS catalog did not expose the assigned store price and quantity');
    const before = await qty();
    phase='select accessory in POS';
    await sell.click();
    await page.getByRole('button',{name:/Synthetic cable/}).click();
    phase='submit and verify checkout';
    const recorded=apiResponse(page,'/sales/batch');
    await page.getByRole('button',{name:/Confirm & Charge/}).click();
    const response=await recorded;
    expectStatus(response,201);
    const receipt=(await response.json()).data;
    const request=response.request();
    const key=request.headers()['idempotency-key'];
    check(!!key && !!receipt.ticket_id,'Checkout did not return an operation key and receipt');
    const snapshot = await one(pg,`SELECT sa.price_snapshot::float8 AS price, sa.unit_cost_snapshot::float8 AS cost, sa.customer_id
      FROM session_accessory_sales sa JOIN cashier_sessions cs ON cs.id=sa.session_id
      WHERE cs.cashier_id=$1 AND sa.product_id=$2`,[cashier.id,fixture.product_id]);
    check(snapshot?.customer_id===customer.id && receipt.points_earned>0,'Linked sale did not earn points');
    const earned=await one(pg,'SELECT available_points FROM customers WHERE id=$1',[customer.id]);
    check(Number(earned.available_points)===Number(customer.available_points)+Number(receipt.points_earned),'Customer balance did not match earned points');
    checks.push('linked checkout earned points in the selected store');
    check(snapshot?.price===price && snapshot?.cost===Number(fixture.avg_cost),'Checkout did not snapshot store price and average cost');
    console.log(JSON.stringify({check:'store-price-and-cost',catalogPrice:price,otherStorePrice:price+60,recordedPrice:snapshot.price,recordedCost:snapshot.cost}));
    phase='display checkout receipt';
    await page.locator('#print-section').getByText('Synthetic cable',{exact:false}).first().waitFor();
    checks.push('POS confirmed accessory checkout and displayed receipt');

    phase='receipt recovery and stock verification';
    const replay=await api(page,'/sales/batch',{method:'POST',body:request.postDataJSON(),headers:{'Idempotency-Key':key}});
    check(replay.status===201 && replay.body.data?.ticket_id===receipt.ticket_id,'Idempotent replay did not return the same receipt');
    const lookup=await api(page,'/sales/operations/'+key);
    check(lookup.status===200 && lookup.body.result?.ticket_id===receipt.ticket_id,'Operation lookup did not return the receipt');
    const after=await qty();
    assert.equal(after.quantity,before.quantity-1);
    const operation=await one(pg,"SELECT count(*)::int AS n FROM pos_operations WHERE cashier_id=$1 AND operation_id=$2 AND finished_at IS NOT NULL",[cashier.id,key]);
    assert.equal(operation.n,1);
    checks.push('same-key replay and receipt lookup left exactly one stock decrement');

    phase='close synthetic shift';
    const saleSession=request.postDataJSON().session_id;
    const closed=await api(page,'/sessions/'+saleSession+'/close',{method:'POST',body:{closing_cash:price}});
    check(closed.status===200,'Closing the synthetic register failed with HTTP '+closed.status);
    checks.push('synthetic register closed');
    return {stockBefore:before.quantity,stockAfter:after.quantity,saleCount:operation.n};
  } finally {
    if (browser) await browser.close();
    if (actors.length) await pg.query('UPDATE refresh_tokens SET is_revoked=true WHERE user_id=ANY($1::int[]) AND NOT is_revoked',[actors]);
    await pg.end();
  }
}

kickoff().then(result=>{
  state='passed';
  console.log(JSON.stringify({check:'hosted-staff-checkout',status:state,checks,...result,sessionsRevoked:true}));
}).catch(error=>{
  state='failed';
  const safe=error.name==='TimeoutError'?'UI or network timeout':(error.code?String(error.code):error.message.split('\n')[0]);
  console.log(JSON.stringify({check:'hosted-staff-checkout',status:state,phase,error:safe.slice(0,155),checks}));
});
