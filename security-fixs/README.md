# Security Fixes Package (`security-fixs/`)

This folder contains the complete, drop-in security-hardened implementation addressing all **48 security threats (`CT-01` – `LO-05`)** documented in [../SECURITY_AUDIT.md](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/SECURITY_AUDIT.md), while leaving every original file in the parent repository completely untouched.

---

## 1. New, Removed & Hardened Files Summary

### Newly Added Files (3)
- `src/utils/password.js` — Off-event-loop password hashing & verification (`bcrypt` / `worker_threads`), startup-generated valid **60-character** dummy hash (fixing `HI-01` timing enumeration & CPU blocking), and centralized 8–72 UTF-8 byte password validation (`HI-04`, `CT-08`).
- `src/utils/spreadsheetParser.js` — ZIP central-directory decompression-bomb inspection, magic-byte validation, worker-thread `.xlsx` parsing via `exceljs` (replacing vulnerable `xlsx@0.18.5`), RFC-4180 bounded `.csv` parsing, 2,000-row hard cap, and null-prototype row maps (`HI-10`, `MD-05`).
- `migrations/1000000000006_security-and-schema-hardening.js` — Idempotent schema hardening migration consolidating all runtime tables/columns (`MD-15`, `HI-19`), `NaN` check constraints (`CT-05`), `session_storm_entries.original_amount` (`HI-15`), `register_expenses.is_system_sweep` (`HI-14`), typed `global_pool_state` columns (`HI-15`, `MD-02`), `ussd_audit_logs` (`CT-02`), `fn_guard_closed_session` insert triggers (`HI-12`), `BEFORE TRUNCATE` immutability triggers (`LO-05`), subquery-isolated `v_session_live_totals` (`HI-19`, `MD-15`), and hardened RLS policies (`HI-19`).

### Files Omitted / Removed From `security-fixs/` (2)
- `src/logs/ooredoo-api-log.md` — Removed live 2.16 MB telecom USSD log file (`HI-19`) and ignored `src/logs/` in `.gitignore` and `.dockerignore`.
- `src/routes/script.js` — Removed invalid-syntax stray file (`LO-04`).

---

## 2. Complete Mapping of All 48 Security Fixes

### Critical (`CT-01` – `CT-08`)
| ID | Remediated File(s) in `security-fixs/` | Summary of Fix |
| :--- | :--- | :--- |
| **CT-01** | `src/controllers/salesController.js`, `src/routes/salesRoutes.js` | Enforced admin-only voiding on customer debts/repayments and closed sessions, strict session ownership + same-store + open-status checks for cashiers, card-vs-remaining-cash invariant check, `rebuildSessionCollection` on closed-session admin voids, and transactional `auditWithin`. |
| **CT-02** | `src/services/ooredooService.js`, `src/controllers/salesController.js`, `migrations/1000000000006_security-and-schema-hardening.js` | Enforced cashier USSD service-code allowlist (blocking `*BalancePDV`, `*582#`, etc.), active shift check, server-side-only `AHLA_CODE_PIN` injection (`__SERVER_PIN__`), strict input validation, and mandatory `ussd_audit_logs` database audit trail. |
| **CT-03** | `src/utils/logger.js`, `src/server.js` | Configured Pino `redact` paths and minimal `pino-http` serializers to scrub `authorization`, `cookie`, `set-cookie`, passwords, PINs, OTPs, and tokens before logging. |
| **CT-04** | `src/server.js`, `src/middleware/authenticate.js`, `src/utils/audit.js`, `src/controllers/authController.js`, `src/controllers/expensesController.js`, `docker-compose.yml`, `package.json` | Derived `req.clientIp` strictly from Express `req.ip` validated with `net.isIP()` (never raw leftmost `X-Forwarded-For`), prevented `::inet` cast 500 crashes and silent audit-log drops, bound Docker port `3001` to `127.0.0.1`, and upgraded `proxy-addr` via `overrides`. |
| **CT-05** | `src/utils/validators.js`, `src/config/db.js`, `src/controllers/salesController.js`, `src/controllers/productsController.js`, `src/controllers/offersController.js`, `database/schema.sql`, `migrations/1000000000006_security-and-schema-hardening.js` | Blocked `NaN` and `Infinity` across all sales discounts/points, product edits/uploads, and offer edits; rejected non-finite `NUMERIC` reads in `db.js`; and added `CHECK (col <> 'NaN'::numeric)` database constraints. |
| **CT-06** | `src/controllers/inventoryController.js`, `src/services/inventoryService.js`, `migrations/1000000000006_security-and-schema-hardening.js` | Ignored client-supplied `refund_session_id` for cashiers, row-locked and verified store/cashier/open status on refund sessions, rebuilt closed-session collections for admin cross-session refunds, and added `'rejected'` return disposition reversing drawer/report/loyalty impacts. |
| **CT-07** | `src/controllers/expensesController.js` | Replaced duplicate manual `'in'` refund insertion on closed-session expense voids with `rebuildSessionCollection(client, expense.session_id)`. |
| **CT-08** | `scripts/reset-database.js`, `scripts/clear-keep-admin.js`, `scripts/load-test.js`, `scripts/seed-admin.js`, `scripts/test-add-products.js`, `Dockerfile`, `.dockerignore` | Excluded `scripts/` and `tests/` from production Docker images; added strict `NODE_ENV` + DB name + explicit CLI flag guards; stopped `load-test.js` from overriding shell env vars with `.env`; and removed all hardcoded weak passwords. |

### High (`HI-01` – `HI-19`)
| ID | Remediated File(s) in `security-fixs/` | Summary of Fix |
| :--- | :--- | :--- |
| **HI-01** | `src/utils/password.js`, `src/controllers/authController.js`, `package.json` | Generated a genuine 60-character bcrypt dummy hash at startup, enforced string & 72-byte UTF-8 bounds, and moved password hashing/verification off the main event loop (`bcrypt` / `worker_threads`). |
| **HI-02** | `src/config/env.js`, `src/utils/jwt.js` | Enforced >= 32 character entropy on `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET`, pinned `HS256` in `jwt.sign`/`jwt.verify`, and switched `hashRefreshToken` to keyed HMAC-SHA-256. |
| **HI-03** | `src/controllers/authController.js`, `src/config/env.js` | Defaulted refresh cookies to `SameSite=Lax` (configurable) and enforced `Origin` / `Sec-Fetch-Site` / `X-Requested-With` CSRF validation on cookie-authenticated `/refresh` and `/logout` requests. |
| **HI-04** | `src/controllers/usersController.js` | Enforced 8–72 byte password validation on admin user creation/updates, blocked self-deactivation and invalid/null cashier `store_id`, and revoked `refresh_tokens` + `auth_challenges` transactionally on security changes. |
| **HI-05** | `src/services/sms.js`, `src/config/env.js` | Disabled plaintext OTP logging everywhere by default (requiring both `NODE_ENV=development` and `SMS_LOG_OTP_IN_DEV=true`), masked phone numbers in logs, and enforced `https://` on non-localhost `SMSGATE_URL`. |
| **HI-06** | `src/controllers/salesController.js` | Validated `sessionId` via `parseId` and enforced session ownership (`cashier_id === req.user.id`) for non-admins in `getSessionHistory`. |
| **HI-07** | `src/routes/customersRoutes.js`, `src/controllers/customersController.js`, `src/controllers/salesController.js` | Restricted direct `PATCH /api/customers/:id` edits to `admin` with 404 checks and `auditWithin` logging, and prevented cashier Storm sales from downgrading corporate customers or wiping `cust_code`. |
| **HI-08** | `src/utils/validators.js`, `src/controllers/customersController.js`, `src/controllers/customerValidationController.js`, `src/utils/customerValidation.js` | Unified customer phone validation (`normalizeCustomerPhone`, requiring 8–15 digits) and removed the `[0-9]{6}` filter from KYC queues so no customer is ever hidden from admin review. |
| **HI-09** | `src/controllers/customersController.js`, `src/routes/customersRoutes.js`, `src/controllers/offersController.js`, `src/controllers/productsController.js`, `src/controllers/reportsController.js`, `src/routes/reportsRoutes.js` | Blocked bulk unsearched CRM scraping by cashiers, restricted retention overview to admins, scoped cashier expense reports strictly to `re.created_by`, and stripped wholesale costs (`real_price`, `unit_cost`) and profit margins from all cashier responses and CSV exports. |
| **HI-10** | `package.json`, `src/utils/spreadsheetParser.js`, `src/routes/customersRoutes.js`, `src/routes/productsRoutes.js`, `src/controllers/customersController.js`, `src/controllers/productsController.js` | Upgraded vulnerable dependencies, replaced `xlsx@0.18.5` with `exceljs` in a bounded worker thread, added pre-decompression ZIP-bomb inspection, magic-byte checks, and a 2,000-row cap. |
| **HI-11** | `src/controllers/cardPaymentsController.js`, `src/utils/registerLedger.js` | Wrapped `createCardPayment` in a transaction locking `cashier_sessions` (`FOR UPDATE`) and `lockStore`, and compared card payments against net non-credit cash sales (`sales - debts - refunds`). |
| **HI-12** | `src/utils/registerLedger.js`, `src/controllers/advancesController.js`, `src/controllers/expensesController.js`, `src/controllers/cardPaymentsController.js`, `database/schema.sql`, `migrations/1000000000006_security-and-schema-hardening.js` | Acquired `lockStore` + `FOR UPDATE` session locks in `closeSessionTx` and all session-linked writes, passed `onlyOpen: true` in `getRegisterCash`, and attached `fn_guard_closed_session` triggers to session child tables. |
| **HI-13** | `src/utils/registerLedger.js`, `src/controllers/registerLedgerController.js`, `src/controllers/financesController.js`, `src/controllers/advancesController.js`, `src/controllers/expensesController.js` | Added `getStoreAvailableCash` subtracting open-session register deficits from `storeBalance` on all admin cash-out operations. |
| **HI-14** | `src/controllers/expensesController.js`, `src/controllers/reportsController.js`, `src/utils/registerLedger.js`, `migrations/1000000000006_security-and-schema-hardening.js` | Rejected user-supplied `'Automatic Daily Cash Collection%'` descriptions and added dedicated `is_system_sweep` boolean column filtering. |
| **HI-15** | `src/controllers/financesController.js`, `src/controllers/salesController.js`, `migrations/1000000000006_security-and-schema-hardening.js` | Added dedicated `session_storm_entries.original_amount` and typed `global_pool_state.action_type` / `manual_amount` columns, stripped spoofed `(Orig: ...)` / `[TAG]` markers, allowlisted `actionType`, and added pool `audit` logs. |
| **HI-16** | `src/services/inventoryService.js`, `src/controllers/customersController.js` | Reversed earned loyalty points and restored unrefunded redeemed points on customer returns; preserved `created_by` and existing loyalty balances during bulk customer imports with `loyalty_ledger` & `auditWithin` tracking. |
| **HI-17** | `src/services/inventoryService.js`, `src/controllers/salesController.js` | Synchronized `products.real_price` on purchase receipt, enforced anti-loss discount ceilings against true landed cost (`unit_cost` / `avg_cost`), and blocked selling inactive offers/products. |
| **HI-18** | `src/controllers/reportsController.js` | Enforced `validateDateRange` bounds across all date-filtered report endpoints and added row limits / pagination to debt and cashier history queries. |
| **HI-19** | `Dockerfile`, `docker-compose.yml`, `.github/workflows/ci.yml`, `src/config/db.js`, `.gitignore`, `database/schema.sql`, `migrations/1000000000006_security-and-schema-hardening.js` | Upgraded to `node:22-alpine` running as non-root `USER node`, bound DB port `5432` to `127.0.0.1` without weak default passwords, added TLS support and parameterized `set_config` RLS in `db.js`, fixed Cartesian `v_session_live_totals`, and removed tracked `ooredoo-api-log.md`. |

### Medium (`MD-01` – `MD-16`) & Low (`LO-01` – `LO-05`)
- **MD-01:** Mutual-consent / admin-approved `swap_confirmed` workflow in `sessionsController.js` + customer-linked check for `my_ooredoo_app_installed` in `salesController.js`.
- **MD-02:** Anti-starvation cap and `withExclusiveLine` composite lock in `ussdLock.js`, atomic `autoConvertPoints` lock in `financesController.js`, and unified positive `[REWARD]` point conventions in `poolAutoReconcile.js` and `reportsController.js`.
- **MD-03:** Bounded 500-item `discountController.js` queue with background TTL eviction, UUIDs, ownership check, `audit`, and `consumeApprovedDiscount` token consumption; HTML stripping and `http(s)://` URL validation in `receiptPrintSettings.js` & `barcodePrintSettings.js`.
- **MD-04:** Allowlisted keys and `point_to_dzd_value >= 0.01` in `settingsController.js`, division-by-zero guards in `salesController.js`, and parameterized `$N` `ptVal` queries in `customersController.js`.
- **MD-05:** `csvEscapeCell` and `sanitizeFormulaText` neutralizing `=`, `+`, `-`, `@`, `\t`, `\r` across exports and inputs.
- **MD-06:** `Object.hasOwn` + null-prototype maps in `advancesController.setBonusFlag` and `reportsController.sortCashiers`.
- **MD-07:** Blocked voiding salary-linked repayments in `advancesController.voidAdvance` and blocked direct voiding of expense-linked or `'session'` rows in `registerLedgerController.voidEntry`.
- **MD-08:** Added `FOR NO KEY UPDATE` user lock in `advancesController.createRepayment` and configurable monthly cashier advance ceiling in `createAdvance`.
- **MD-09:** Included inactive cashiers/staff with unsettled balances or period activity in `advancesController.js` and `reportsController.js`.
- **MD-10:** Hardened all type, finite, safe-integer, `INT4`, calendar-date, and pagination checks in `validators.js`.
- **MD-11:** Fixed `.replaceAll('?', ...)` in `inventoryQueries.js`, validated date/ID/enum query params, and escaped `ILIKE` wildcards via `escapeLike`.
- **MD-12:** Enforced PO status checks, supplier return credit deductions, payment-method allowlist, PO cancel/edit payment guards, and idempotency in `suppliersController.js` and `inventoryService.js`.
- **MD-13:** Whitelisted SIM wallet types, verified active stores, canonically ordered row locks, and added idempotency in `stockController.js`.
- **MD-14:** Used `BigInt` intermediate arithmetic in `inventoryMath.js` and safe `NUMERIC`/`INT8` parsers in `db.js`.
- **MD-15:** Removed runtime DDL from request handlers across all controllers/services and moved schema definitions to `migrations/1000000000006_security-and-schema-hardening.js`.
- **MD-16:** Validated `absence_date` within target `month`, gated `top_storm_bonus` until month-end, applied penalties after `extra_amount`, and required valid KYC or a purchase for `new_client_commission`.
- **LO-01 – LO-05:** Masked `23514` check-constraint internals and non-dev stack traces (`errorHandler.js`), cached/throttled `/health` (`server.js`), audited customer creation/deletion and deduplicated check-ins (`customersController.js`, `customerValidationController.js`), preserved 404s and catalog audits (`productsController.js`, `offersController.js`), standardized `Africa/Algiers` date helpers, coalesced `totp_last_step`, aligned `advancesRoutes.js`, and added `BEFORE TRUNCATE` triggers.

---

## 3. How to Apply When Ready

1. Back up your PostgreSQL database.
2. Copy the contents of `security-fixs/` over the repository root, and remove `src/logs/ooredoo-api-log.md` (via `git rm --cached src/logs/ooredoo-api-log.md`) and `src/routes/script.js`.
3. Ensure `.env` has strong 32+ character `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET` values, plus `MFA_SECRET` and `MFA_ENCRYPTION_KEY` (64 hex chars each).
4. Run `npm install` (to install `exceljs`, `bcrypt`, and patched transitive overrides).
5. Run `npm run migrate:up` to apply `1000000000006_security-and-schema-hardening.js`.

---

## 4. How to Run This Server

### Prerequisites
- **Node.js**: `v22.x` or `v24.x` (or `v18+`)
- **PostgreSQL**: `v15+` (e.g., PostgreSQL 18.3 installed locally or via Docker)
- **npm**: `v9+` or `v10+`

---

### Step 1: Environment Setup (`.env`)
In the root of the project (or inside `security-fixs/`), copy `.env.example` to `.env`:
```bash
cp security-fixs/.env.example security-fixs/.env
# On Windows PowerShell:
# Copy-Item security-fixs/.env.example security-fixs/.env
```

Open `.env` and fill in your database credentials and generate secure secrets:
```ini
NODE_ENV=development
PORT=3000

# PostgreSQL credentials
DB_HOST=127.0.0.1
DB_PORT=5432
DB_NAME=postgres
DB_USER=postgres
DB_PASSWORD=your_postgres_password
DATABASE_URL=postgres://postgres:your_postgres_password@127.0.0.1:5432/postgres

# Cryptographic Keys (must be at least 32 characters long)
JWT_ACCESS_SECRET=c2e8a104b281f9b37803a649363821034f828a2a19241b2a95c1a74284b80261
JWT_REFRESH_SECRET=7f55b11158c8a14917d09214d0263fcae0477218683e60126a113945a8019fb4
MFA_ENCRYPTION_KEY=64_character_hex_key_0123456789abcdef0123456789abcdef0123456789abcdef
MFA_SECRET=your_mfa_fallback_secret_key_minimum_32_characters

# CORS
CORS_ORIGIN=http://localhost:5173
```
> **Tip:** You can generate secure random 64-character hex strings by running:
> ```bash
> node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
> ```

---

### Step 2: Install Dependencies
Inside `security-fixs/` (or project root after applying):
```bash
npm install
```

---

### Step 3: Database Initialization

You have two options depending on whether you are restoring from the existing dump file or starting fresh:

#### Option A: Restoring from the provided Database Dump (`Ooredoo-pos-application-database-19.sql`)
If you want to restore the existing production data from the provided dump:
1. Ensure the PostgreSQL service is running and create the database if needed:
   ```bash
   "C:\Program Files\PostgreSQL\18\bin\createdb.exe" -U postgres -h 127.0.0.1 ooredoo_pos
   ```
2. Restore the custom-format dump archive using `pg_restore`:
   ```bash
   "C:\Program Files\PostgreSQL\18\bin\pg_restore.exe" -U postgres -h 127.0.0.1 -d ooredoo_pos --clean --if-exists "Ooredoo-pos-application-database-19.sql"
   ```
3. Run the security hardening migration to bring the restored database up to the hardened schema:
   ```bash
   npm run migrate:up
   ```

#### Option B: Fresh Database Setup via Migrations
If you are initializing a clean database:
1. Create the database:
   ```bash
   createdb -U postgres -h 127.0.0.1 ooredoo_pos
   ```
2. Run all migrations (runs 000 baseline through 006 hardening):
   ```bash
   npm run migrate:up
   ```
3. Seed the initial Administrator account:
   ```bash
   # On Linux / macOS / Git Bash:
   ADMIN_PASSWORD="MySuperSecurePassword123!" npm run seed:admin

   # On Windows PowerShell:
   $env:ADMIN_PASSWORD="MySuperSecurePassword123!"; npm run seed:admin
   ```

---

### Step 4: Start the Server

#### Method 1: Local Development (Hot-Reload)
```bash
npm run dev
```

#### Method 2: Local Production Mode
```bash
npm start
```

#### Method 3: Using Docker Compose
If you prefer running everything (Node API + PostgreSQL 15) in isolated Docker containers:
```bash
docker compose up --build
```

---

### Step 5: Verification & Health Check
Once started, test the server health endpoint:
```bash
curl http://localhost:3000/health
```
Expected response:
```json
{"status":"ok","timestamp":"2026-11-24T...","uptime":5.2}
```

Authenticate as Admin:
```bash
curl -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d "{\"username\":\"admin\",\"password\":\"MySuperSecurePassword123!\"}"
```

