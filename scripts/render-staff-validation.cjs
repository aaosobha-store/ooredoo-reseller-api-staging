'use strict';

const assert = require('node:assert/strict');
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
  res.writeHead(state === 'passed' ? 200 : 503, { 'Content-Type': 'application/json' });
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
    const fixture = await one(pg,`SELECT s.id AS store_id,p.id AS product_id,b.quantity,p.price
      FROM stores s JOIN stock_balances b ON b.store_id=s.id JOIN products p ON p.id=b.product_id
      WHERE s.name='Render staging synthetic store' AND p.name='Synthetic cable'`);
    check(fixture?.quantity > 0, 'Synthetic staging stock is unavailable');
    const qty = () => one(pg,'SELECT quantity FROM stock_balances WHERE store_id=$1 AND product_id=$2',[fixture.store_id,fixture.product_id]);
    phase='create synthetic staff';
    const admin = await seed(pg,'stage-synthetic-admin','admin',null);
    actors.push(admin.id);
    const cashier = await seed(pg,'stage-synthetic-cashier','cashier',fixture.store_id);
    actors.push(cashier.id);
    checks.push('two synthetic staff accounts created');

    phase='launch browser';
    browser = await chromium.launch({executablePath:'/usr/bin/chromium',headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
    const adminSession = await browser.newContext();
    const adminPage = await adminSession.newPage();
    adminPage.setDefaultTimeout(45000);
    phase='admin password challenge';
    const first = await login(adminPage,admin);
    expectStatus(first,200);
    const challenge = (await first.json()).data;
    check(challenge?.stage==='totp_enroll' && challenge.mfaRequired && !challenge.accessToken && challenge.totpSetup?.secret,'Expected admin enrollment before any access token');
    await adminPage.locator('bdi').waitFor();
    checks.push('admin password requires authenticator enrollment');

    phase='admin rejects invalid authenticator code';
    const generated = authenticator.generate(challenge.totpSetup.secret);
    const incorrect = generated.slice(0,-1)+((Number(generated.at(-1))+1)%10);
    const denied = await verifyMfa(adminPage,incorrect);
    check(denied.status() >= 400 && (await denied.json()).code==='TOTP_INVALID','Invalid authenticator code did not return TOTP_INVALID');
    checks.push('invalid authenticator code rejected');

    phase='admin enrollment and dashboard';
    if (30000-Date.now()%30000 < 4000) await pause(4200);
    expectStatus(await verifyMfa(adminPage,authenticator.generate(challenge.totpSetup.secret)),200);
    await adminPage.waitForURL('**/admin/dashboard');
    const me = await api(adminPage,'/auth/me');
    check(me.status===200 && me.body.data?.role==='admin','Admin identity after enrollment failed');
    const enabled = await one(pg,"SELECT totp_enabled_at IS NOT NULL AS enabled, totp_last_step::text AS step FROM users WHERE id=$1",[admin.id]);
    check(enabled.enabled,'Authenticator enrollment was not persisted');
    checks.push('valid TOTP enrollment opens admin dashboard');

    phase='returning admin MFA';
    await adminSession.close();
    const returning = await browser.newContext();
    const returningPage = await returning.newPage();
    returningPage.setDefaultTimeout(45000);
    const repeated = await login(returningPage,admin);
    expectStatus(repeated,200);
    const stage = (await repeated.json()).data;
    check(stage?.stage==='totp' && !stage.accessToken && !stage.totpSetup,'Returning admin must complete TOTP');
    const remaining = (Number(enabled.step)+1)*30000 - Date.now();
    if (remaining>0) await pause(remaining+1500);
    if (30000-Date.now()%30000 < 4000) await pause(4200);
    expectStatus(await verifyMfa(returningPage,authenticator.generate(challenge.totpSetup.secret)),200);
    await returningPage.waitForURL('**/admin/dashboard');
    checks.push('returning admin required and completed TOTP');

    phase='cashier sign-in and role separation';
    const cashierSession=await browser.newContext();
    const page=await cashierSession.newPage();
    page.setDefaultTimeout(45000);
    await page.goto(posOrigin+'/login',{waitUntil:'domcontentloaded'});
    expectStatus(await login(page,cashier,'incorrect-fixture-password'),401);
    expectStatus(await login(page,cashier),200);
    await page.waitForURL('**/pos');
    const self=await api(page,'/auth/me');
    check(self.status===200 && self.body.data?.role==='cashier','Cashier identity mismatch');
    const forbidden=await api(page,'/customer-validation');
    check(forbidden.status===403,'Cashier could access admin-only KYC queue');
    checks.push('cashier sign-in, wrong password and admin route restriction');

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

    phase='accessory checkout in POS';
    const priorSale = await one(pg,`SELECT COUNT(*)::int AS count FROM session_accessory_sales sale
      JOIN cashier_sessions shift ON shift.id=sale.session_id
      WHERE shift.cashier_id=$1 AND sale.product_id=$2`,[cashier.id,fixture.product_id]);
    check(priorSale.count===0,'This fixture already recorded its synthetic sale. Refusing another charge.');
    const before = await qty();
    await sell.click();
    await page.getByRole('button',{name:/Synthetic cable/}).click();
    const recorded=apiResponse(page,'/sales/batch');
    await page.getByRole('button',{name:/Confirm & Charge/}).click();
    const response=await recorded;
    expectStatus(response,201);
    const receipt=(await response.json()).data;
    const request=response.request();
    const key=request.headers()['idempotency-key'];
    check(!!key && !!receipt.ticket_id,'Checkout did not return an operation key and receipt');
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

    phase='close synthetic shift and verify admin audit';
    const saleSession=request.postDataJSON().session_id;
    const closed=await api(page,'/sessions/'+saleSession+'/close',{method:'POST',body:{closing_cash:Number(fixture.price)}});
    check(closed.status===200,'Closing the synthetic register failed with HTTP '+closed.status);
    const audit=await one(pg,"SELECT COUNT(*)::int AS n FROM audit_logs WHERE user_id=$1 AND description='Authenticator enrolled'",[admin.id]);
    check(audit.n>0,'No authenticator enrollment audit record');
    checks.push('synthetic register closed and MFA audit recorded');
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

