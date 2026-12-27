# Ooredoo Reseller API — Project Overview

## 1. What This Project Is

**`ooredoo-reseller-api`** is a Node.js + Express + PostgreSQL REST API built for an **Ooredoo authorized telecom reseller & retail Point of Sale (POS)** business.

It combines standard retail store management (inventory, purchasing, suppliers, cashier shifts, sales, discounts, receipts/barcodes, expenses, advances, and financial reporting) with **Ooredoo-specific telecom operations** (live USSD/PDV balance & offer execution, SIM card inventory tracking, customer KYC validation, and automated balance/loyalty-point pool reconciliation).

---

## 2. Tech Stack

| Layer | Technology |
| :--- | :--- |
| **Runtime & Framework** | Node.js (`24.x`), Express 4 |
| **Database** | PostgreSQL (`pg` connection pool) + `node-pg-migrate` |
| **Auth & Security** | JWT (`jsonwebtoken`), `bcryptjs`, TOTP MFA (`otplib`), `helmet`, `cors`, `express-rate-limit` |
| **Scheduling & Telecom** | `node-cron`, `axios`, custom USSD mutex lock & Ooredoo response parser, multi-provider Android SMS gateways (`httpSMS`, `TextBee`, `SMSGate`) |
| **Files & Printing** | `multer` (uploads), `xlsx` (Excel import/export), `jsbarcode` (barcode generation) |
| **Observability** | `pino` / `pino-http` structured logging, `@sentry/node` error tracking |
| **Testing** | Jest + Supertest (unit/RBAC), Vitest + `fast-check` (integration & property-based math tests), Cypress |
| **Deployment** | Docker & Docker Compose (`postgres:15-alpine` + API container), Cloudflare Tunnel support (`config.yml`, `cloudflare-development.md`) |

---

## 3. Directory Structure

```text
ooredoo-reseller-api/
├── src/
│   ├── server.js               # Express app bootstrap, middleware, rate limits, route mounting, cron & graceful shutdown
│   ├── config/
│   │   ├── db.js               # PostgreSQL pool & healthCheck()
│   │   ├── env.js              # Environment variable loading & strict validation
│   │   └── sentry.js           # Sentry initialization
│   ├── middleware/
│   │   ├── authenticate.js     # JWT access token verification
│   │   ├── authorize.js        # Role-based access control (admin, cashier, etc.) & ownership checks
│   │   └── errorHandler.js     # Global error & 404 handlers
│   ├── routes/                 # 21 Express routers mounted under /api/*
│   ├── controllers/            # Request handlers for each domain module
│   ├── services/               # Core business logic & external integrations
│   │   ├── ooredooService.js   # Live Ooredoo/Ahla telecom API integration
│   │   ├── Ooredooparser.js    # Parses Ooredoo USSD/API responses
│   │   ├── ussdLock.js         # Concurrency mutex to serialize USSD calls on the dealer PDV line
│   │   ├── poolAutoReconcile.js# Scheduled cron job reconciling Ooredoo loyalty points & pool state
│   │   ├── sms.js              # Failover SMS delivery (httpSMS -> TextBee -> SMSGate)
│   │   ├── inventoryService.js # Stock & inventory business logic
│   │   └── inventoryQueries.js # Complex SQL queries for inventory
│   ├── utils/                  # Shared helpers (AppError, asyncHandler, audit, jwt, mfa, logger,
│   │                           # validators, inventoryMath, registerLedger, manualLedger,
│   │                           # prelevement, barcodePrintSettings, receiptPrintSettings, customerValidation)
│   └── __tests__/              # Jest unit tests (parser.test.js, rbac.test.js)
├── database/
│   └── schema.sql              # Baseline schema
├── migrations/                 # Incremental node-pg-migrate migrations (baseline -> financial extensions)
├── scripts/                    # Utility scripts (seed-admin, reset-database, clear-keep-admin, load-test, etc.)
├── tests/                      # Vitest integration & math tests
├── docker-compose.yml          # PostgreSQL + API multi-container setup
├── Dockerfile                  # Production container image
└── package.json                # Dependencies & npm scripts
```

---

## 4. API Modules & Routes

All API endpoints are mounted in `src/server.js`. A public health check is available at `GET /health`.

| Base Path | Purpose |
| :--- | :--- |
| `/api/auth` | Login, refresh tokens, logout, TOTP/SMS MFA setup & verification, password changes |
| `/api/users` | Staff account management & role assignment |
| `/api/stores` | Store / branch configuration |
| `/api/settings` | System settings, receipt print settings, and barcode print settings |
| `/api/sessions` | Cashier shift opening, cash declarations, closing, and variance tracking |
| `/api/sales` | POS checkout, transaction history, and live Ooredoo USSD proxy (`/proxy/nbservice`) |
| `/api/offers` | Ooredoo telecom offers, recharge plans, and bundles |
| `/api/products` | Retail product catalog & categories |
| `/api/stock` | Stock movements & SIM card inventory |
| `/api/inventory` | Inventory valuation, adjustments, and queries |
| `/api/suppliers` | Supplier directory & accounts |
| `/api/purchases` | Purchase orders & restocking |
| `/api/discounts` | Promotional & transaction discounts |
| `/api/customers` | Customer profiles, balances, and purchase history |
| `/api/customer-validation` | Telecom customer identity / KYC validation |
| `/api/finances/expenses` | Operational expenses (mounted before `/api/finances` so cashiers can submit/void their own) |
| `/api/finances` | Admin financial controls, Ooredoo balance pool sync, USSD pool conversion, and reconciliation |
| `/api/register-ledger` | Cash register ledger, manual ledger entries, and safe drops (*prélèvements*) |
| `/api/card-payments` | Electronic / TPE card payment tracking and reconciliation |
| `/api/advances` | Employee salary advances |
| `/api/reports` | Sales, profit/loss, cashier performance, and financial reports |

---

## 5. Security, Rate Limiting & Observability

* **Authentication & MFA:** Uses short-lived JWT access tokens (`1h` default) and refresh tokens (`8h` default) backed by PostgreSQL. Supports Multi-Factor Authentication via **Google Authenticator (TOTP)** (encrypted at rest using `MFA_ENCRYPTION_KEY`) and **SMS codes** (hashed with `MFA_SECRET`).
* **RBAC:** `authenticate.js` + `authorize.js` enforce role-based permissions (`admin`, `cashier`, etc.) and resource ownership (`assertOwnerOrAdmin`).
* **Multi-Tier Rate Limiting:**
  * **Global (`/api`):** Configurable window & max requests (default 200 req / 15 min).
  * **Auth (`/api/auth`):** Stricter limiter for failed login/MFA attempts (default 10 / 15 min).
  * **SMS Endpoints:** Hard cap of 10 requests / 15 min on SMS resend & password-change start to protect SMS credits.
  * **Live USSD Endpoints:** Cap of 30 requests / min on `/api/sales/proxy/nbservice`, `/api/finances/pool/sync`, and `/api/finances/pool/convert/ussd` to protect the dealer PDV line.
* **Logging & Monitoring:** Every request is logged with `pino-http` (including real client IP behind Nginx/Cloudflare via `trust proxy`). Unhandled errors are captured by Sentry when `SENTRY_DSN` is configured.

---

## 6. Background Jobs & Telecom Automation

* **Pool Auto-Reconciliation (`src/services/poolAutoReconcile.js`):** Uses `node-cron` to run 4 checks spaced 20 minutes apart before the daily shift starts (default `04:40`, `05:00`, `05:20`, `05:40` for a `06:00` shift). Each check queries Ooredoo `*BalancePDV`, updates `global_pool_state`, and automatically records confirmed loyalty-point gaps as `[REWARD]` ("Ooredoo gift") entries.
* **Token Cleanup (`src/server.js`):** Runs every 6 hours to purge expired `refresh_tokens` (older than 7 days) and `auth_challenges` (older than 1 day).
* **USSD Concurrency Lock (`src/services/ussdLock.js`):** Prevents concurrent USSD requests from colliding on the single dealer PDV line.

---

## 7. Database & Migrations

* **Schema:** `database/schema.sql` defines the base PostgreSQL schema (loaded by migration 000).
* **Migrations (`migrations/`):** Managed with `node-pg-migrate`, covering:
  1. `1000000000000_baseline-schema.js`
  2. `1000000000001_sim-cards-inventory.js`
  3. `1000000000002_sim-cards-generic.js`
  4. `1000000000003_categories-customers.js`
  5. `1000000000004_profit-and-customer-link.js`
  6. `1000000000005_financial-extensions.js`
  7. `1000000000006_inventory.js`

---

## 8. Getting Started

### Prerequisites
* Node.js `24.x`
* PostgreSQL 15+ (or Docker Desktop)

### Environment Variables
Create a `.env` file in the project root with the required variables validated by `src/config/env.js`:
* **Database:** `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, `DATABASE_URL` (for migrations)
* **JWT:** `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`
* **MFA:** `MFA_SECRET` (64 hex chars / 32 bytes), `MFA_ENCRYPTION_KEY` (64 hex chars / 32 bytes)
* **Ooredoo Credentials (optional for live USSD):** `AHLA_PHONE_NUMBER`, `AHLA_PASSWORD`, `AHLA_CODE_PIN`
* **SMS Gateways (optional):** `SMS_PROVIDERS`, `HTTPSMS_*`, `TEXTBEE_*`, `SMSGATE_*`
* **Monitoring (optional):** `SENTRY_DSN`

### Common Commands

```bash
# Install dependencies
npm install

# Run database migrations
npm run migrate:up

# Seed the initial admin user
npm run seed:admin

# Start in development mode (nodemon)
npm run dev

# Start in production mode
npm start

# Run Jest unit tests with coverage
npm test

# In a separate test shell with TEST_DATABASE_URL only, as described in README.md
npm run test:db:prepare
npm run test:inventory
npm run test:integration

# For Docker Compose, follow the database initialization sequence in README.md
```
