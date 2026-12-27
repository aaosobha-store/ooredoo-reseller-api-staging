'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomBytes, randomUUID } = require('node:crypto');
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

async function adminLogin(page, actor) {
  const response = await login(page,actor);
  expectStatus(response,200);
  const setup = (await response.json()).data?.totpSetup;
  check(setup?.secret,'Expected authenticator enrollment');
  expectStatus(await verifyMfa(page,authenticator.generate(setup.secret)),200);
  await page.waitForURL('**/admin/dashboard');
}

async function kickoff() {
  const pg = new Client({connectionString:url.toString(),connectionTimeoutMillis:8000});
  const actors=[];
  let browser;
  await pg.connect();
  try {
    await pg.query("SET statement_timeout='20s'");
    const lock=await one(pg,"SELECT pg_try_advisory_lock(hashtext('render-staging-staff-validation')) AS acquired");
    check(lock.acquired,'Another staging rehearsal is active');
    phase='migration 015';
    const old=await one(pg,'SELECT name FROM pgmigrations ORDER BY id DESC LIMIT 1');
    if(old.name==='1000000000014_store_customers'){
      try {
        execFileSync(process.execPath,['./node_modules/node-pg-migrate/bin/node-pg-migrate.js','-d','DATABASE_URL','up','1'],
          {env:{...process.env,DATABASE_URL:url.toString()},stdio:'pipe',timeout:60000});
      } catch (error) {
        const code=String(error.stderr||'').match(/\b(?:code|SQLSTATE)\s*:\s*['"]?([0-9A-Z]{5})/i)?.[1];
        throw new Error('Migration 015 failed' + (code ? ' SQLSTATE '+code : ''));
      }
    }
    const version=await one(pg,'SELECT name FROM pgmigrations ORDER BY id DESC LIMIT 1');
    check(version.name==='1000000000015_store_onboarding','Unexpected migration version');
    console.log(JSON.stringify({check:'store-onboarding-migration',version:version.name}));
    await pause(110000);
    phase='prepare synthetic Head Office account';
    const tag=randomBytes(5).toString('hex');
    const syntheticPhone=p=>'+213'+p+String(parseInt(tag,16)%100000000).padStart(8,'0');
    const makeActor=role=>({username:'stage-role-'+role+'-'+tag,password:randomBytes(24).toString('base64url')});
    const head=makeActor('head');
    const headRow=await one(pg,`INSERT INTO users(username,full_name,password_hash,role,is_superuser,mfa_totp_required)
       VALUES($1,'Synthetic Head Office',$2,'admin',TRUE,TRUE) RETURNING id`,[head.username,await bcrypt.hash(head.password,12)]);
    actors.push(headRow.id);
    const storeName='Render staging role rehearsal '+tag;
    const admin=makeActor('admin');
    const cashier=makeActor('cashier');
    browser=await chromium.launch({executablePath:'/usr/bin/chromium',headless:true,timeout:30000,args:['--no-sandbox','--disable-dev-shm-usage']});
    const newPage=async()=>{const page=await (await browser.newContext()).newPage();page.setDefaultTimeout(50000);return page;};
    const headPage=await newPage();
    phase='Head Office sign-in and MFA';
    await adminLogin(headPage,head);
    phase='create store and Store Admin through POS';
    await headPage.goto(posOrigin+'/admin/stores',{waitUntil:'domcontentloaded'});
    const body={name:storeName,ahla_phone:syntheticPhone(7),ahla_password:randomBytes(20).toString('base64url'),ahla_pin:'0123',
      full_name:'Synthetic Store Admin',username:admin.username,phone:syntheticPhone(5),password:admin.password};
    for(const [name,value] of Object.entries(body)) await headPage.locator('input[name="'+name+'"]').fill(value);
    const onboarding=apiResponse(headPage,'/stores/onboard');
    await headPage.getByRole('button',{name:'Create store and administrator'}).click();
    const created=await onboarding;
    expectStatus(created,201);
    const {store,admin:adminRecord}=(await created.json()).data;
    actors.push(adminRecord.id);
    const proof=await one(pg,`SELECT u.is_superuser,u.mfa_totp_required,m.role,st.ahla_credentials_enc IS NOT NULL AS encrypted
      FROM users u JOIN user_store_memberships m ON m.user_id=u.id JOIN stores st ON st.id=m.store_id
      WHERE st.id=$1 AND u.id=$2`,[store.id,adminRecord.id]);
    check(proof?.encrypted && proof.role==='admin' && !proof.is_superuser && proof.mfa_totp_required,'Onboarding data was incomplete');
    checks.push('Head Office created store and Store Admin in POS, with encrypted Ahla configuration');
    phase='Store Admin MFA and create cashier in POS';
    const adminPage=await newPage();
    await adminLogin(adminPage,admin);
    await adminPage.goto(posOrigin+'/admin/staff',{waitUntil:'domcontentloaded'});
    for(const [name,value] of Object.entries({full_name:'Synthetic Checkout Cashier',username:cashier.username,
      phone:syntheticPhone(6),password:cashier.password})) await adminPage.locator('input[name="'+name+'"]').fill(value);
    const createCashier=apiResponse(adminPage,'/stores/staff');
    await adminPage.getByRole('button',{name:'Create cashier',exact:true}).click();
    const createdCashier=await createCashier;
    expectStatus(createdCashier,201);
    cashier.id=(await createdCashier.json()).data.id;
    actors.push(cashier.id);
    phase='verify staff scope and cashier management';
    const storeStaff=await api(adminPage,'/stores/staff');
    check(storeStaff.status===200 && storeStaff.body.data.length===1 && storeStaff.body.data[0].id===cashier.id,'Unexpected staff directory contents');
    const foreign=await one(pg,"SELECT id FROM stores WHERE name='Render staging synthetic store'");
    check((await api(adminPage,'/stores/staff',{headers:{'X-Store-Id':String(foreign.id)}})).status===403,'Foreign staff scope was not denied');
    for(const is_active of [false,true]) {
      const changed=await api(adminPage,'/stores/staff/'+cashier.id,{method:'PATCH',body:{is_active}});
      check(changed.status===200 && changed.body.data.is_active===is_active,'Cashier status change failed');
    }
    const audit=await api(adminPage,'/stores/audit');
    check(audit.status===200 && audit.body.data.some(row=>row.description==='Created cashier'),'Store audit entry missing');
    checks.push('Store Admin enrolled MFA, created cashier, deactivated and reactivated cashier, and saw audit entry');
    checks.push('Foreign store staff request was denied');
    phase='seed one synthetic accessory at the new store';
    const fixture=await one(pg,`SELECT id AS product_id FROM products WHERE name='Synthetic cable' AND is_active AND NOT track_serial`);
    check(fixture,'Synthetic accessory fixture missing');
    const adjustment=await api(headPage,'/inventory/adjustments',{method:'POST',body:{
      store_id:store.id,adjustment_type:'found',reason:'Synthetic role workflow stock fixture',
      idempotency_key:randomUUID(),items:[{product_id:fixture.product_id,quantity_delta:1,unit_cost:50}]}});
    check(adjustment.status===201,'Synthetic stock adjustment returned HTTP '+adjustment.status);
    const qty=()=>one(pg,'SELECT quantity FROM stock_balances WHERE store_id=$1 AND product_id=$2',[store.id,fixture.product_id]);
    const before=await qty();
    assert.equal(before.quantity,1);
    phase='new cashier signs in and opens register';
    const page=await newPage();
    expectStatus(await login(page,cashier),200);
    await page.waitForURL('**/pos');
    const me=await api(page,'/auth/me');
    check(me.status===200 && me.body.data.storeId===store.id,'Cashier is in the wrong store');
    check((await api(page,'/stores/staff')).status===403,'Cashier could access the staff directory');
    const opened=apiResponse(page,'/sessions');
    await page.getByRole('button',{name:/open.*register/i}).click();
    expectStatus(await opened,201);
    phase='accessory checkout through POS';
    await page.getByRole('button',{name:/Sell Accessory \/ Phone/}).first().click();
    await page.getByRole('button',{name:/Synthetic cable/}).click();
    const recorded=apiResponse(page,'/sales/batch');
    await page.getByRole('button',{name:/Confirm & Charge/}).click();
    const response=await recorded;
    expectStatus(response,201);
    const receipt=(await response.json()).data;
    await page.locator('#print-section').getByText('Synthetic cable',{exact:false}).first().waitFor();
    const request=response.request();
    const key=request.headers()['idempotency-key'];
    check(key && receipt.ticket_id,'Missing operation key or receipt');
    const replay=await api(page,'/sales/batch',{method:'POST',body:request.postDataJSON(),headers:{'Idempotency-Key':key}});
    check(replay.status===201 && replay.body.data?.ticket_id===receipt.ticket_id,'Replay returned a different receipt');
    const after=await qty();
    assert.equal(after.quantity,0);
    const sale=await one(pg,`SELECT count(*)::int AS n FROM session_accessory_sales sa
      JOIN cashier_sessions cs ON cs.id=sa.session_id WHERE cs.cashier_id=$1 AND cs.store_id=$2 AND sa.product_id=$3`,[cashier.id,store.id,fixture.product_id]);
    assert.equal(sale.n,1);
    checks.push('New cashier completed one new-store checkout, displayed receipt and replayed it with only one stock decrement');
    phase='close register';
    const closed=await api(page,'/sessions/'+request.postDataJSON().session_id+'/close',{method:'POST',body:{closing_cash:receipt.amount}});
    check(closed.status===200,'Closing register returned HTTP '+closed.status);
    checks.push('Synthetic register closed');
    return {store:store.id,stockBefore:before.quantity,stockAfter:after.quantity,saleCount:sale.n};
  } finally {
    if(browser) await browser.close().catch(()=>{});
    if(actors.length){
      await pg.query('UPDATE refresh_tokens SET is_revoked=TRUE,revoked_at=now() WHERE user_id=ANY($1::int[]) AND NOT is_revoked',[actors]);
      await pg.query('UPDATE auth_challenges SET consumed_at=now() WHERE user_id=ANY($1::int[]) AND consumed_at IS NULL',[actors]);
      await pg.query('UPDATE users SET is_active=FALSE WHERE id=ANY($1::int[])',[actors]);
    }
    await pg.end();
  }
}
kickoff().then(result=>{
  state='passed';
  console.log(JSON.stringify({check:'hosted-role-onboarding',status:state,checks,...result,accountsDisabled:true}));
}).catch(error=>{
  state='failed';
  console.log(JSON.stringify({check:'hosted-role-onboarding',status:state,phase,
    error:error.name==='TimeoutError'?'UI or network timeout':String(error.code||error.message).split('\n')[0].slice(0,150),checks}));
});
