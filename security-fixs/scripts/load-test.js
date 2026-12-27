'use strict';

/**
 * Load / overload test for the Ooredoo POS backend.
 *
 * Safety guards (CT-08):
 *   - .env never overrides pre-existing process.env keys.
 *   - Aborts unless NODE_ENV === 'test' (or NODE_ENV === 'development' with
 *     --confirm-wipe-loadtest-db) AND DB_NAME contains 'test'.
 *   - Never hardcodes passwords or weak bcrypt cost factors: requires
 *     LOADTEST_ADMIN_PASSWORD (or ADMIN_PASSWORD) from env, generates a random
 *     ephemeral password per run for `loadtester` hashed at cost >= 12, and
 *     deactivates / cleans up `loadtester` in a `finally` block.
 *
 * Run with:
 *   NODE_ENV=test node scripts/load-test.js
 */

const crypto   = require('crypto');
const fs       = require('fs');
const http     = require('http');
const bcryptjs = require('bcryptjs');
const { Pool } = require('pg');

// Load .env only in non-production and NEVER override existing process.env vars (CT-08)
if (process.env.NODE_ENV !== 'production') {
  try {
    fs.readFileSync('.env', 'utf8')
      .split(/\r?\n/)
      .filter((l) => l && !l.trim().startsWith('#'))
      .forEach((l) => {
        const [k, ...r] = l.split('=');
        const key = k ? k.trim() : '';
        if (key && r.length && !process.env[key]) {
          process.env[key] = r.join('=').trim();
        }
      });
  } catch { /* .env optional */ }
}

// ─── Strict environment & DB_NAME safety guards (CT-08) ─────────────────────
const NODE_ENV      = (process.env.NODE_ENV || '').trim();
const DB_NAME       = (process.env.DB_NAME || '').trim();
const hasWipeFlag   = process.argv.includes('--confirm-wipe-loadtest-db');
const envAllowed    = NODE_ENV === 'test' || (NODE_ENV === 'development' && hasWipeFlag);
const dbNameAllowed = /test/i.test(DB_NAME);

if (!envAllowed || !dbNameAllowed) {
  console.error(
    `✗ REFUSING TO RUN LOAD TEST (NODE_ENV="${NODE_ENV}", DB_NAME="${DB_NAME}").\n` +
    `  Requirements:\n` +
    `    1. NODE_ENV must be "test" (or "development" with --confirm-wipe-loadtest-db)\n` +
    `    2. DB_NAME must contain "test" (destructive setup wipes session_sim_sales & cashier_sessions)`
  );
  process.exit(1);
}

const ADMIN_USERNAME = (process.env.LOADTEST_ADMIN_USERNAME || process.env.ADMIN_USERNAME || 'admin').trim();
const ADMIN_PASSWORD = process.env.LOADTEST_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD;

if (!ADMIN_PASSWORD) {
  console.error('✗ Missing LOADTEST_ADMIN_PASSWORD (or ADMIN_PASSWORD) environment variable.');
  process.exit(1);
}

// Enforce bcrypt cost >= 12 even under NODE_ENV=test so persistent DB rows never hold weak hashes (CT-08)
const BCRYPT_ROUNDS = Math.max(12, parseInt(process.env.BCRYPT_ROUNDS || '12', 10) || 12);
process.env.BCRYPT_ROUNDS = String(BCRYPT_ROUNDS);

const loadPasswordHelpers = () => {
  try {
    return require('../src/utils/password');
  } catch {
    const validatePasswordPolicy = (password, fieldName = 'password') => {
      if (typeof password !== 'string' || password.length < 8 || Buffer.byteLength(password, 'utf8') > 72) {
        throw new Error(`"${fieldName}" must be 8..72 UTF-8 bytes.`);
      }
      return password;
    };
    const hashPassword = async (password) => {
      validatePasswordPolicy(password);
      return bcryptjs.hash(password, BCRYPT_ROUNDS);
    };
    return { validatePasswordPolicy, hashPassword };
  }
};

const { hashPassword } = loadPasswordHelpers();

const pool = new Pool({
  host:     process.env.DB_HOST,
  port:     parseInt(process.env.DB_PORT || '5432', 10),
  database: DB_NAME,
  user:     process.env.DB_USER,
  password: process.env.DB_PASSWORD,
});

const HOST  = process.env.LOADTEST_HOST || 'localhost';
const PORT  = parseInt(process.env.PORT || '3001', 10);
const agent = new http.Agent({ keepAlive: true, maxSockets: 200 });

function request({ method, path, body, token }) {
  return new Promise((resolve) => {
    const data = body ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const start = process.hrtime.bigint();
    const req = http.request({
      host: HOST, port: PORT, path, method, agent,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      },
      timeout: 15_000,
    }, (res) => {
      let chunks = '';
      res.on('data', (c) => (chunks += c));
      res.on('end', () => {
        const ns = Number(process.hrtime.bigint() - start);
        let parsed;
        try { parsed = JSON.parse(chunks); } catch { parsed = chunks; }
        resolve({ status: res.statusCode, body: parsed, ms: ns / 1e6 });
      });
    });
    req.on('error', (err) => resolve({ status: 0, body: { error: err.message }, ms: 0 }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: { error: 'timeout' }, ms: 15000 }); });
    if (data) req.write(data);
    req.end();
  });
}

// ─── tiny stats helper ───────────────────────────────────────────────────────
function summarise(results, label) {
  const lat = results.map((r) => r.ms).filter((n) => n > 0).sort((a, b) => a - b);
  const counts = results.reduce((acc, r) => {
    acc[r.status] = (acc[r.status] || 0) + 1;
    return acc;
  }, {});
  const p = (q) => lat.length ? lat[Math.min(lat.length - 1, Math.floor(lat.length * q))] : 0;
  const fmtMs = (n) => `${n.toFixed(1)}ms`;
  return {
    label,
    total: results.length,
    counts,
    p50: fmtMs(p(0.50)),
    p95: fmtMs(p(0.95)),
    p99: fmtMs(p(0.99)),
    avg: fmtMs(lat.reduce((a, b) => a + b, 0) / Math.max(lat.length, 1)),
    max: fmtMs(lat[lat.length - 1] || 0),
  };
}

function statusBucket(status) {
  if (status === 0)   return 'network';
  if (status < 300)   return '2xx';
  if (status === 401) return '401';
  if (status === 403) return '403';
  if (status === 409) return '409';
  if (status === 413) return '413';
  if (status === 429) return '429';
  if (status < 500)   return `${Math.floor(status / 100)}xx`;
  return '5xx';
}

function bucketCounts(results) {
  return results.reduce((acc, r) => {
    const b = statusBucket(r.status);
    acc[b] = (acc[b] || 0) + 1;
    return acc;
  }, {});
}

// ─── Setup & Teardown ────────────────────────────────────────────────────────

async function cleanupLoadTester(cashierId) {
  try {
    // Rotate password hash to a fresh unguessable cost-12 hash, deactivate user, and revoke tokens
    const retiredSecret = crypto.randomBytes(24).toString('base64url');
    const retiredHash   = await hashPassword(retiredSecret);
    if (cashierId) {
      await pool.query(
        `UPDATE users SET is_active = FALSE, password_hash = $1 WHERE id = $2`,
        [retiredHash, cashierId]
      );
      await pool.query(`DELETE FROM refresh_tokens WHERE user_id = $1`, [cashierId]);
      await pool.query(
        `UPDATE cashier_sessions SET status = 'closed', closed_at = NOW()
          WHERE cashier_id = $1 AND status = 'open'`,
        [cashierId]
      );
    } else {
      await pool.query(
        `UPDATE users SET is_active = FALSE, password_hash = $1 WHERE username = 'loadtester'`,
        [retiredHash]
      );
      await pool.query(
        `DELETE FROM refresh_tokens
          WHERE user_id IN (SELECT id FROM users WHERE username = 'loadtester')`
      );
    }
  } catch (cleanupErr) {
    console.error('Warning: loadtester cleanup encountered an error:', cleanupErr.message);
  }
}

async function setup() {
  console.log('━'.repeat(72));
  console.log('  Setup');
  console.log('━'.repeat(72));

  await pool.query(`DELETE FROM session_sim_sales WHERE 1=1`);
  const { rows: simCardReg } = await pool.query(`SELECT to_regclass('public.sim_cards') AS reg`);
  if (simCardReg[0]?.reg) {
    await pool.query(`DELETE FROM sim_cards WHERE 1=1`);
  }
  await pool.query(`DELETE FROM cashier_sessions WHERE 1=1`);
  await pool.query(`DELETE FROM customers WHERE phone_number LIKE '99999%'`);

  // Generate ephemeral random password per run; hash at cost >= 12 (CT-08)
  const ephemeralCashierPassword = crypto.randomBytes(16).toString('base64url');
  const cashierHash = await hashPassword(ephemeralCashierPassword);

  const { rows: existing } = await pool.query(`SELECT id FROM users WHERE username = 'loadtester'`);
  let cashierId;
  if (existing[0]) {
    cashierId = existing[0].id;
    await pool.query(
      `UPDATE users SET password_hash = $1, is_active = TRUE WHERE id = $2`,
      [cashierHash, cashierId]
    );
  } else {
    const { rows: cashierRows } = await pool.query(
      `INSERT INTO users (username, password_hash, full_name, role, store_id)
       VALUES ('loadtester', $1, 'Load Tester', 'cashier', 1) RETURNING id`,
      [cashierHash]
    );
    cashierId = cashierRows[0].id;
  }

  const adminLogin = await request({
    method: 'POST', path: '/api/auth/login',
    body: { username: ADMIN_USERNAME, password: ADMIN_PASSWORD },
  });
  if (!adminLogin.body?.data?.accessToken) {
    throw new Error(`Admin login failed (${adminLogin.status}): ${JSON.stringify(adminLogin.body)}`);
  }
  const adminToken = adminLogin.body.data.accessToken;

  let { rows: offerRows } = await pool.query(`SELECT id FROM offers WHERE is_active = TRUE LIMIT 1`);
  if (!offerRows[0]) {
    const offerCreate = await request({
      method: 'POST', path: '/api/offers',
      body: {
        name: 'Load Test Offer', category_id: 1,
        real_price: 1000, selling_price: 1500, commission_points: 100, points: 100,
        commission_amount: 50, low_stock_threshold: 5,
      },
      token: adminToken,
    });
    if (!offerCreate.body?.data?.id) {
      throw new Error(`Offer create failed (${offerCreate.status}): ${JSON.stringify(offerCreate.body)}`);
    }
    offerRows = [{ id: offerCreate.body.data.id }];
  }
  const offerId = offerRows[0].id;

  // Assign exactly 10 SIMs to the load tester / store
  await request({
    method: 'POST', path: '/api/stock/assign',
    body: { cashier_id: cashierId, first_serial: '8888888888888881', count: 10 },
    token: adminToken,
  });

  const cashierLogin = await request({
    method: 'POST', path: '/api/auth/login',
    body: { username: 'loadtester', password: ephemeralCashierPassword },
  });
  if (!cashierLogin.body?.data?.accessToken) {
    throw new Error(`Cashier login failed (${cashierLogin.status}): ${JSON.stringify(cashierLogin.body)}`);
  }
  const cashierToken = cashierLogin.body.data.accessToken;

  const sessionRes = await request({
    method: 'POST', path: '/api/sessions', body: {}, token: cashierToken,
  });
  if (!sessionRes.body?.data?.id) {
    throw new Error(`Session create failed (${sessionRes.status}): ${JSON.stringify(sessionRes.body)}`);
  }
  const sessionId = sessionRes.body.data.id;

  const customerRes = await request({
    method: 'POST', path: '/api/customers',
    body: {
      phone_number: '999991111111', first_name: 'Load', last_name: 'Tester',
      address: 'Load test', profession: 'Tester',
    },
    token: cashierToken,
  });
  if (!customerRes.body?.data?.id) {
    throw new Error(`Customer create failed (${customerRes.status}): ${JSON.stringify(customerRes.body)}`);
  }
  const customerId = customerRes.body.data.id;

  console.log(`  cashier id  : ${cashierId}`);
  console.log(`  session id  : ${sessionId}`);
  console.log(`  offer id    : ${offerId}`);
  console.log(`  customer id : ${customerId}`);
  console.log(`  SIMs        : 10 cards (8888888888888881 → 8888888888888890)`);

  return { adminToken, cashierToken, cashierId, sessionId, offerId, customerId };
}

// ─── Concurrency primitives ─────────────────────────────────────────────────

async function flood(n, fn) {
  return Promise.all(Array.from({ length: n }, (_, i) => fn(i)));
}

// ─── Scenarios ──────────────────────────────────────────────────────────────

async function scenarioHealth() {
  const N = 500;
  const BATCH = 100;
  const results = [];
  for (let i = 0; i < N; i += BATCH) {
    const batch = await flood(BATCH, () => request({ method: 'GET', path: '/health' }));
    results.push(...batch);
  }
  return { ...summarise(results, '1. /health x 500 (5 batches of 100)'), buckets: bucketCounts(results) };
}

async function scenarioAuthedRead(adminToken) {
  const N = 600;
  const results = await flood(N, () =>
    request({ method: 'GET', path: '/api/customers?limit=10', token: adminToken })
  );
  return { ...summarise(results, '2. GET /api/customers x 600 (rate limit 500)'), buckets: bucketCounts(results) };
}

async function scenarioBruteForce() {
  const N = 80;
  const results = await flood(N, (i) =>
    request({
      method: 'POST', path: '/api/auth/login',
      body: { username: ADMIN_USERNAME, password: `wrong-attempt-${i}` },
    })
  );
  return { ...summarise(results, '3. Auth brute-force x 80 (limit 50)'), buckets: bucketCounts(results) };
}

async function scenarioSimRace({ cashierToken, sessionId, offerId, customerId }) {
  const N = 50;
  const results = await flood(N, () =>
    request({
      method: 'POST', path: '/api/sales/sim',
      body: { session_id: sessionId, offer_id: offerId, customer_id: customerId },
      token: cashierToken,
    })
  );

  const success = results.filter((r) => r.status === 201);
  const outOfStock = results.filter(
    (r) => r.status === 409 && r.body?.code === 'OUT_OF_STOCK'
  );
  const serials = success.map((r) => r.body?.data?.serial_number_snapshot);
  const uniqueSerials = new Set(serials);

  let cardsMarkedSold = 0;
  const { rows: simCardReg } = await pool.query(`SELECT to_regclass('public.sim_cards') AS reg`);
  if (simCardReg[0]?.reg) {
    const { rows } = await pool.query(`SELECT COUNT(*) AS sold FROM sim_cards WHERE status = 'sold'`);
    cardsMarkedSold = parseInt(rows[0].sold, 10);
  }

  return {
    ...summarise(results, '4. SIM sale concurrency x 50 (only 10 cards)'),
    buckets: bucketCounts(results),
    extras: {
      successful_sales:     success.length,
      out_of_stock_replies: outOfStock.length,
      unique_serials_sold:  uniqueSerials.size,
      duplicates_detected:  success.length - uniqueSerials.size,
      cards_marked_sold:    cardsMarkedSold,
    },
  };
}

async function scenarioCustomerPhoneRace(cashierToken) {
  const phone = `99999${Date.now().toString().slice(-7)}`;
  const N = 20;
  const results = await flood(N, (i) =>
    request({
      method: 'POST', path: '/api/customers',
      body: {
        phone_number: phone,
        first_name: `Race${i}`, last_name: 'Test',
        address: 'Concurrent', profession: 'tester',
      },
      token: cashierToken,
    })
  );

  const created = results.filter((r) => r.status === 201);
  const conflicts = results.filter((r) => r.body?.code === 'CUSTOMER_PHONE_EXISTS');

  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM customers WHERE phone_number = $1`,
    [phone]
  );

  return {
    ...summarise(results, '5. Customer phone race x 20 (same phone)'),
    buckets: bucketCounts(results),
    extras: {
      successful_creates:  created.length,
      duplicate_responses: conflicts.length,
      rows_actually_in_db: rows[0].n,
    },
  };
}

async function scenarioBodyTooBig(adminToken) {
  const oversized = 'x'.repeat(150 * 1024);
  const result = await request({
    method: 'POST', path: '/api/customers',
    body: { phone_number: '0555-junk', first_name: oversized, last_name: 'X', address: 'X', profession: 'X' },
    token: adminToken,
  });
  return {
    label: '6. Body size guard (~150kb payload, limit 100kb)',
    total: 1,
    counts: { [result.status]: 1 },
    p50: '—', p95: '—', p99: '—', avg: '—', max: '—',
    buckets: { [statusBucket(result.status)]: 1 },
    extras: {
      status: result.status,
      message: typeof result.body === 'object' ? result.body?.message : String(result.body).slice(0, 80),
    },
  };
}

function print(s) {
  console.log('━'.repeat(72));
  console.log(`  ${s.label}`);
  console.log('━'.repeat(72));
  console.log(`  total            : ${s.total}`);
  console.log(`  status buckets   : ${Object.entries(s.buckets).map(([k, v]) => `${k}=${v}`).join('  ')}`);
  if (typeof s.p50 === 'string' && s.p50 !== '—') {
    console.log(`  latency (avg)    : ${s.avg}`);
    console.log(`  latency (p50/95/99/max) : ${s.p50} / ${s.p95} / ${s.p99} / ${s.max}`);
  }
  if (s.extras) {
    console.log('  extras:');
    for (const [k, v] of Object.entries(s.extras)) console.log(`    ${k.padEnd(22)} ${v}`);
  }
}

// ─── Run ────────────────────────────────────────────────────────────────────

(async () => {
  let ctx = null;
  try {
    ctx = await setup();
    const t0 = Date.now();
    const results = [];

    results.push(await scenarioHealth());                             print(results.at(-1));
    results.push(await scenarioBodyTooBig(ctx.adminToken));           print(results.at(-1));
    results.push(await scenarioCustomerPhoneRace(ctx.cashierToken));  print(results.at(-1));
    results.push(await scenarioSimRace(ctx));                         print(results.at(-1));
    results.push(await scenarioAuthedRead(ctx.adminToken));           print(results.at(-1));
    results.push(await scenarioBruteForce());                         print(results.at(-1));

    console.log('━'.repeat(72));
    console.log(`  TOTAL TEST TIME: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    console.log('━'.repeat(72));

    const verdicts = [];
    const r4 = results.find((r) => r.label.startsWith('4.'));
    verdicts.push([
      'FIFO SIM lock prevents over-sell',
      r4.extras.successful_sales === 10 && r4.extras.duplicates_detected === 0
        ? 'PASS' : 'FAIL',
      `${r4.extras.successful_sales} sold, ${r4.extras.duplicates_detected} duplicates`,
    ]);

    const r5 = results.find((r) => r.label.startsWith('5.'));
    verdicts.push([
      'Phone uniqueness under race',
      r5.extras.successful_creates === 1 && r5.extras.rows_actually_in_db === 1
        ? 'PASS' : 'FAIL',
      `${r5.extras.successful_creates} created, ${r5.extras.rows_actually_in_db} in DB`,
    ]);

    const r6 = results.find((r) => r.label.startsWith('6.'));
    verdicts.push([
      'Body size limit',
      r6.extras.status === 413 ? 'PASS' : 'FAIL',
      `status ${r6.extras.status}`,
    ]);

    const r1 = results.find((r) => r.label.startsWith('1.'));
    verdicts.push([
      'Health endpoint stays fast',
      parseFloat(r1.p95) < 500 ? 'PASS' : 'FAIL',
      `p95 ${r1.p95}, p50 ${r1.p50}`,
    ]);

    const r2 = results.find((r) => r.label.startsWith('2.'));
    verdicts.push([
      'Global rate limiter (500/15min)',
      (r2.buckets['429'] || 0) > 0 ? 'PASS' : 'NEUTRAL',
      `${r2.buckets['2xx'] || 0} OK, ${r2.buckets['429'] || 0} rate-limited`,
    ]);

    const r3 = results.find((r) => r.label.startsWith('3.'));
    verdicts.push([
      'Auth rate limiter (50/15min)',
      (r3.buckets['429'] || 0) > 0 ? 'PASS' : 'NEUTRAL',
      `${r3.buckets['401'] || 0} rejected, ${r3.buckets['429'] || 0} rate-limited`,
    ]);

    console.log('  VERDICT');
    console.log('━'.repeat(72));
    for (const [name, status, detail] of verdicts) {
      const tag = status === 'PASS' ? '✓ PASS  '
                : status === 'FAIL' ? '✗ FAIL  '
                : '· NEUT  ';
      console.log(`  ${tag} ${name.padEnd(40)} ${detail}`);
    }
  } finally {
    await cleanupLoadTester(ctx?.cashierId);
    agent.destroy();
    await pool.end().catch(() => {});
  }
})().catch((err) => {
  console.error('✗ Load test aborted:', err.message);
  process.exit(1);
});
