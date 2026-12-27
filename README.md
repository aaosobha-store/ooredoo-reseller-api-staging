# Ooredoo Reseller POS & Store API

A full-featured backend API and Point of Sale (POS) management system built for Ooredoo telecom resellers and retail stores. This platform unifies traditional retail inventory, cashier session management, and multi-layered financial ledgers with specialized telecom workflows such as SIM card tracking, USSD/SMS offer activations, and balance pool auto-reconciliation.

---

## Key Features

### 1. Ooredoo Telecom & Reseller Engine
* **USSD & SMS Offer Processing:** Automated parsing of telecom responses (`Ooredooparser.js`), SMS gateway handling (`sms.js`), and concurrency-safe USSD execution via mutex locking (`ussdLock.js`).
* **SIM Card Inventory:** Dedicated lifecycle tracking for both Ooredoo-specific and generic SIM cards, from initial stock reception to customer activation.
* **Pool Auto-Reconciliation:** Automated reconciliation of reseller balance pools against recorded sales and telecom logs (`poolAutoReconcile.js`).
* **Telecom Offers Catalog:** Dynamic management of Ooredoo recharge plans, data bundles, and promotional offers (`offersController.js`).

### 2. Point of Sale (POS) & Retail Operations
* **Cashier Sessions:** Shift opening/closing workflows, starting cash declarations, and end-of-shift variance tracking (`sessionsController.js`).
* **Sales & Checkout:** Multi-item cart processing, profit margin calculation per transaction, customer linking, and promotional discount application (`salesController.js`, `discountController.js`).
* **Barcode & Receipt Printing:** Customizable thermal receipt and barcode label layout configurations (`printSettingsController.js`, `barcodePrintSettings.js`).

### 3. Inventory, Purchasing & Supplier Management
* **Stock & Product Catalog:** Category organization, SKU/barcode tracking, and weighted average cost / profit calculations (`inventoryService.js`, `inventoryMath.js`).
* **Supply Chain & Restocking:** Purchase order recording, supplier account management, and automated stock level adjustments (`purchasesController.js`, `suppliersController.js`, `stockController.js`).

### 4. Financial Tracking Extensions & Ledgers
* **Register & Manual Ledgers:** Granular double-check cash drawer tracking (`registerLedger.js`, `manualLedger.js`) and safe drops / *prélèvements* (`prelevement.js`).
* **Expenses & Employee Advances:** Operational expense logging and staff salary advance tracking (`expensesController.js`, `advancesController.js`).
* **Electronic & Card Payments:** Dedicated reconciliation for TPE/card transactions and digital payments (`cardPaymentsController.js`).
* **Comprehensive Reporting:** Financial summaries, profit-and-loss breakdowns, cashier performance, and inventory valuation reports (`reportsController.js`).

### 5. Customer Management & KYC Validation
* **Customer Profiles:** Purchase history, credit/balance tracking, and linked SIM activations (`customersController.js`).
* **Identity Validation:** Telecom compliance and customer ID verification utilities (`customerValidationController.js`).

### 6. Security, RBAC & Observability
* **Authentication & MFA:** JWT-based stateless authentication (`jwt.js`) paired with Multi-Factor Authentication (`mfa.js`).
* **Role-Based Access Control (RBAC):** Granular route protection separating Admin, Manager, and Cashier permissions (`authenticate.js`, `authorize.js`).
* **Audit Trail & Error Monitoring:** Immutable system audit logs (`audit.js`), structured application logging (`logger.js`), and real-time exception tracking via Sentry (`sentry.js`).

---

## System Architecture

The application follows a layered, modular **Controller-Service-Data** architecture built on Node.js, Express, and PostgreSQL.

```text
+-----------------------------------------------------------------------+
|                        Client Applications                            |
|             (POS Web Frontend / Mobile App / Admin Portal)            |
+-----------------------------------+-----------------------------------+
                                    | HTTPS / Cloudflare Tunnel
                                    v
+-----------------------------------------------------------------------+
|                        API Gateway & Middleware                       |
|   [Sentry] -> [Logger] -> [Authenticate (JWT/MFA)] -> [Authorize]     |
+-----------------------------------+-----------------------------------+
                                    |
                                    v
+-----------------------------------------------------------------------+
|                         Routing & Controllers                         |
|  +-----------------+  +-----------------+  +-----------------------+  |
|  | POS & Retail    |  | Telecom / SIMs  |  | Financial Extensions  |  |
|  | - sales         |  | - offers        |  | - finances / ledger   |  |
|  | - sessions      |  | - custValidation|  | - expenses / advances |  |
|  | - discounts     |  | - sim inventory |  | - cardPayments        |  |
|  +-----------------+  +-----------------+  +-----------------------+  |
+-----------------+------------------+------------------+---------------+
                  |                  |                  |
                  v                  v                  v
+-----------------------------------------------------------------------+
|                       Business Services & Utils                       |
|  +----------------------+  +-------------------+  +----------------+  |
|  | Inventory Service    |  | Ooredoo Service   |  | Ledger & Audit |  |
|  | - inventoryMath.js   |  | - Ooredooparser.js|  | - registerLedg |  |
|  | - inventoryQueries.js|  | - ussdLock.js     |  | - prelevement  |  |
|  | - barcodePrint.js    |  | - poolReconcile.js|  | - audit.js     |  |
|  +----------------------+  +-------------------+  +----------------+  |
+-----------------------------------+-----------------------------------+
                                    |
                                    v
+-----------------------------------------------------------------------+
|                         Data Persistence Layer                        |
|                    PostgreSQL Database (`src/config/db.js`)           |
+-----------------------------------------------------------------------+
```

---

## Complete Repository File Structure

```text
aaosobha-store-ooredoo-reseller-api/
├── .github/
│   └── workflows/
│       └── ci.yml                                      # GitHub Actions CI pipeline for linting & test suites
├── .kiro/
│   └── specs/
│       └── pos-financial-tracking-extensions/          # Architecture & feature specifications
│           ├── .config.kiro                            # Spec metadata configuration
│           ├── design.md                               # Technical design for financial tracking extensions
│           ├── requirements.md                         # Functional requirements and acceptance criteria
│           └── tasks.md                                # Implementation task breakdown
├── .vscode/
│   └── settings.json                                   # Workspace editor settings
├── database/
│   └── schema.sql                                      # Baseline loaded by the first migration
├── migrations/                                         # Sequential database schema migrations
│   ├── 1000000000000_baseline-schema.js                # Initial POS tables (users, products, sales, sessions)
│   ├── 1000000000001_sim-cards-inventory.js            # Ooredoo SIM card tracking tables
│   ├── 1000000000002_sim-cards-generic.js              # Multi-operator / generic SIM card support
│   ├── 1000000000003_categories-customers.js           # Product categories & customer directory tables
│   ├── 1000000000004_profit-and-customer-link.js       # Sale profit calculation & customer foreign keys
│   └── 1000000000005_financial-extensions.js           # Ledgers, advances, card payments & expenses tables
├── scripts/                                            # CLI maintenance, migration & benchmarking utilities
│   ├── apply-categories-customers-migration.js         # Runner for categories & customers schema update
│   ├── apply-generic-sim-migration.js                  # Runner for generic SIM inventory migration
│   ├── apply-profit-customer-link-migration.js         # Runner for profit & customer relational links
│   ├── apply-sim-migration.js                          # Runner for SIM card inventory schema
│   ├── clear-keep-admin.js                             # Purges transactional data while preserving admin accounts
│   ├── load-test.js                                    # Concurrency and performance load testing script
│   ├── reset-database.js                               # Drops and rebuilds database tables from scratch
│   ├── seed-admin.js                                   # Seeds default administrator credentials
│   └── test-add-products.js                            # Populates database with sample product catalog
├── src/                                                # Primary application source code
│   ├── __tests__/                                      # Unit tests for core internal modules
│   │   ├── parser.test.js                              # Unit tests for Ooredoo USSD/SMS response parser
│   │   └── rbac.test.js                                # Unit tests for Role-Based Access Control middleware
│   ├── config/                                         # Environment & third-party service configurations
│   │   ├── db.js                                       # PostgreSQL connection pool setup
│   │   ├── env.js                                      # Environment variable validation and exports
│   │   └── sentry.js                                   # Sentry error tracking initialization
│   ├── controllers/                                    # Express request handlers & HTTP response logic
│   │   ├── advancesController.js                       # Staff salary advances endpoints
│   │   ├── authController.js                           # Login, token refresh, MFA & logout handlers
│   │   ├── cardPaymentsController.js                   # TPE/card payment recording & reconciliation
│   │   ├── customerValidationController.js             # Telecom KYC and customer validation handlers
│   │   ├── customersController.js                      # Customer CRUD and transaction history
│   │   ├── discountController.js                       # Promotional rules and cart discount handlers
│   │   ├── expensesController.js                       # Store operational expense endpoints
│   │   ├── financesController.js                       # Global financial overview & cashflow aggregation
│   │   ├── inventoryController.js                      # General & SIM inventory management handlers
│   │   ├── offersController.js                         # Ooredoo plans, recharges & bundle activations
│   │   ├── printSettingsController.js                  # Receipt and barcode printer configuration
│   │   ├── productsController.js                       # Retail product catalog CRUD operations
│   │   ├── purchasesController.js                      # Supplier purchase orders and stock-in handlers
│   │   ├── registerLedgerController.js                 # Cash register ledger entries and balance checks
│   │   ├── reportsController.js                        # Sales, profit, shift & stock analytical reports
│   │   ├── salesController.js                          # POS checkout, invoicing & refund handlers
│   │   ├── sessionsController.js                       # Cashier shift open/close & reconciliation
│   │   ├── settingsController.js                       # Global application settings endpoints
│   │   ├── stockController.js                          # Stock adjustments, audits & low-stock alerts
│   │   ├── storeController.js                          # Store metadata and branch configuration
│   │   ├── suppliersController.js                      # Vendor/supplier directory & balance tracking
│   │   └── usersController.js                          # Staff accounts, roles & permission management
│   ├── logs/
│   │   └── ooredoo-api-log.md                          # Telecom API interaction & parser log documentation
│   ├── middleware/                                     # Express request pipeline middleware
│   │   ├── authenticate.js                             # JWT verification & session attachment
│   │   ├── authorize.js                                # Role-based access guard (Admin, Manager, Cashier)
│   │   └── errorHandler.js                             # Centralized error formatting & Sentry reporting
│   ├── routes/                                         # Express REST API route definitions
│   │   ├── advancesRoutes.js                           # Routes for `/api/advances`
│   │   ├── authRoutes.js                               # Routes for `/api/auth`
│   │   ├── cardPaymentsRoutes.js                       # Routes for `/api/card-payments`
│   │   ├── customerValidationRoutes.js                 # Routes for `/api/customer-validation`
│   │   ├── customersRoutes.js                          # Routes for `/api/customers`
│   │   ├── discountRoutes.js                           # Routes for `/api/discounts`
│   │   ├── expensesRoutes.js                           # Routes for `/api/expenses`
│   │   ├── financesRoutes.js                           # Routes for `/api/finances`
│   │   ├── inventoryRoutes.js                          # Routes for `/api/inventory`
│   │   ├── offersRoutes.js                             # Routes for `/api/offers`
│   │   ├── productsRoutes.js                           # Routes for `/api/products`
│   │   ├── purchasesRoutes.js                          # Routes for `/api/purchases`
│   │   ├── registerLedgerRoutes.js                     # Routes for `/api/register-ledger`
│   │   ├── reportsRoutes.js                            # Routes for `/api/reports`
│   │   ├── salesRoutes.js                              # Routes for `/api/sales`
│   │   ├── script.js                                   # Auxiliary route utility script
│   │   ├── sessionsRoutes.js                           # Routes for `/api/sessions`
│   │   ├── settingsRoutes.js                           # Routes for `/api/settings`
│   │   ├── stockRoutes.js                              # Routes for `/api/stock`
│   │   ├── storeRoutes.js                              # Routes for `/api/store`
│   │   ├── suppliersRoutes.js                          # Routes for `/api/suppliers`
│   │   └── usersRoutes.js                              # Routes for `/api/users`
│   ├── services/                                       # Core domain logic & external integrations
│   │   ├── Ooredooparser.js                            # Regex/text parser for USSD and SMS telecom payloads
│   │   ├── inventoryQueries.js                         # Complex SQL queries for stock & SIM aggregation
│   │   ├── inventoryService.js                         # Transactional inventory movements & cost updates
│   │   ├── ooredooService.js                           # Core telecom reseller operations & balance checks
│   │   ├── poolAutoReconcile.js                        # Automated Ooredoo balance pool reconciliation engine
│   │   ├── sms.js                                      # SMS gateway dispatch and webhook listener service
│   │   └── ussdLock.js                                 # Mutex lock manager preventing concurrent USSD collisions
│   ├── utils/                                          # Shared helper modules & mathematical utilities
│   │   ├── AppError.js                                 # Custom operational error class with HTTP status codes
│   │   ├── asyncHandler.js                             # Promise wrapper to catch async controller errors
│   │   ├── audit.js                                    # Database audit trail writer for sensitive actions
│   │   ├── barcodePrintSettings.js                     # Formatter for barcode label dimensions & ZPL/ESC-POS
│   │   ├── customerValidation.js                       # National ID, phone number & KYC format validators
│   │   ├── inventoryMath.js                            # Margin, markup, tax & weighted-average cost formulas
│   │   ├── jwt.js                                      # Access & refresh token signing and verification
│   │   ├── logger.js                                   # Structured console and file logger
│   │   ├── manualLedger.js                             # Helper functions for manual back-office ledger entries
│   │   ├── mfa.js                                      # TOTP Multi-Factor Authentication generator & verifier
│   │   ├── prelevement.js                              # Cash drawer safe-drop (prélèvement) calculations
│   │   ├── registerLedger.js                           # Automated cash register running balance calculator
│   │   └── validators.js                               # Request payload sanitization & schema validation
│   └── server.js                                       # Express app bootstrap, middleware mounting & HTTP server
├── tests/                                              # System & integration test suites
│   ├── integration/
│   │   ├── setup.js                                    # Test database provisioning and teardown hooks
│   │   └── setup.smoke.test.js                         # Environment & database connectivity smoke tests
│   ├── inventory.integration.test.js                   # End-to-end inventory & stock movement tests
│   └── inventoryMath.test.js                           # Unit tests for financial and inventory math formulas
├── .dockerignore                                       # Files excluded from Docker build context
├── .env.example                                        # Template for required environment variables
├── .gitignore                                          # Git tracked file exclusions
├── Dockerfile                                          # Production Node.js container image definition
├── Ooredoo-pos-application-database.sql                # Base SQL database dump
├── Ooredoo-pos-application-database1.sql               # Database snapshot backup 1
├── Ooredoo-pos-application-database-2.sql              # Database snapshot backup 2
├── Ooredoo-pos-application-database-3.sql              # Database snapshot backup 3
├── Ooredoo-pos-application-database-4.sql              # Database snapshot backup 4
├── Ooredoo-pos-application-database-5.sql              # Database snapshot backup 5
├── Ooredoo-pos-application-database-6.sql              # Database snapshot backup 6
├── Ooredoo-pos-application-database-7.sql              # Database snapshot backup 7
├── Ooredoo-pos-application-database-8.sql              # Database snapshot backup 8
├── README.md                                           # Project documentation
├── cloudflare-development.md                           # Guide for exposing local API via Cloudflare Tunnels
├── config.yml                                          # Cloudflare tunnel / local service routing configuration
├── docker-compose.yml                                  # Multi-container orchestration (API + PostgreSQL)
├── favicon.svg                                         # Application vector icon
├── ooredoo_erd.html                                    # Interactive HTML Entity-Relationship Diagram (ERD)
├── package-lock.json                                   # Locked npm dependency tree
├── package.json                                        # Project metadata, scripts, and dependencies
├── prompts.md                                          # AI/LLM development prompts & context notes
├── reports.md                                          # Specification and documentation of reporting queries
├── s.sql                                               # Scratchpad SQL query file
├── ss.sql                                              # Cashier sessions inspection query (`cashier_sessions`)
├── sss.sql                                             # Auxiliary SQL query script
└── vitest.config.js                                    # Vitest test runner configuration
```

---

## Core Financial & Inventory Formulas

The API enforces strict mathematical consistency across inventory valuation and register ledgers (`src/utils/inventoryMath.js` & `src/utils/registerLedger.js`):

* **Weighted Average Cost (WAC):**
  $$\text{WAC}_{\text{new}} = \frac{(Q_{\text{current}} \times \text{Cost}_{\text{current}}) + (Q_{\text{incoming}} \times \text{Cost}_{\text{incoming}})}{Q_{\text{current}} + Q_{\text{incoming}}}$$

* **Transaction Net Profit:**
  $$\text{Profit}_{\text{net}} = \sum_{i=1}^{n} \left( P_{\text{sale}, i} - \text{Cost}_{\text{unit}, i} \right) \times Q_i - D_{\text{total}}$$
  where $P_{\text{sale}, i}$ is the unit selling price, $\text{Cost}_{\text{unit}, i}$ is the recorded cost at the time of sale, $Q_i$ is the quantity sold, and $D_{\text{total}}$ is the total cart discount.

* **Expected Register Drawer Balance:**
  $$B_{\text{expected}} = B_{\text{opening}} + S_{\text{cash}} - E_{\text{cash}} - A_{\text{staff}} - P_{\text{prelevement}}$$
  where $B_{\text{opening}}$ is the session opening float, $S_{\text{cash}}$ is net cash sales, $E_{\text{cash}}$ is cash expenses, $A_{\text{staff}}$ is employee advances paid from the drawer, and $P_{\text{prelevement}}$ represents cash safe drops.

---

## Getting Started

### Prerequisites
* **Node.js** (v24.x)
* **PostgreSQL** (v14+) or **Docker & Docker Compose**

### 1. Clone & Install Dependencies
```bash
git clone <repository-url>
cd ooredoo-reseller-api
npm ci
```

### 2. Environment Configuration
Copy the example environment file and configure your database credentials, JWT secrets, and telecom gateway parameters:
```bash
cp .env.example .env
```

### 3. Database Initialization

Use Node 24 and `npm ci`. For an empty application database, set `DATABASE_URL` for the migration CLI. Use a separate login for API traffic against that same database. Run the full chain from this directory.

```bash
npm run migrate:up
node scripts/seed-admin.js
```

The baseline loads `database/schema.sql`. Migration 006 loads `database/inventory.sql`. Do not import either file separately. Before upgrading a populated database, take a verified backup and rehearse the upgrade on a disposable restore. Check migration history first. A database initialized with raw SQL and no migration history needs a separate baseline review.

Migration 006 checks stock movements, balances and product totals in one transaction. A legacy quantity with no store assignment requires an explicit decision. If all such non-serialized stock belongs to one verified store, set the PostgreSQL session option `ooredoo.legacy_store_id` to its ID for that migration connection only. Otherwise reconcile per store and serial before migrating. No shop is selected automatically. Roll back an applied inventory migration by restoring a verified backup.

### 4. Running the Application
```bash
# Development mode (with hot-reload)
npm run dev

# Production mode
npm start
```

### 5. Running with Docker

Supply the database owner settings `DB_USER`, `DB_PASSWORD` and `DB_NAME` to Compose. Set `DATABASE_URL` for the migration command and point the PostgreSQL client's `PG*` variables at that same database as its owner. Role creation requires a database administrator. Keep the owner credentials out of the API container.

```bash
docker compose up -d db
# Once healthy, point DATABASE_URL at this fresh database from the host.
npm run migrate:up
psql -X -v ON_ERROR_STOP=1 -f scripts/runtime-grants.sql
```

The grants script creates `pos_runtime` without login if absent. In a trusted psql session, use `\password pos_runtime` and then `ALTER ROLE pos_runtime LOGIN;`. Keep this account separate from the owner and verify that it has no elevated privileges or RLS bypass. Reapply grants after migrations. Use `APP_DB_USER=pos_runtime` and its separate `APP_DB_PASSWORD` for Compose. Outside Compose use this account directly in the API's `DB_USER` and `DB_PASSWORD`.

Inject `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `MFA_SECRET` and `MFA_ENCRYPTION_KEY` at runtime. Each MFA key needs its own 32 random bytes encoded as 64 hex characters. Keep the encryption key available for existing enrollments and restores. Supply exact POS origins in `CORS_ORIGIN`. Set `TRUST_PROXY_HOPS` only for a verified, fixed proxy chain. Compose defaults to zero, enables `REQUIRE_ADMIN_TOTP` and sets `POOL_AUTO_RECONCILE=false`. Set these explicitly when running without Compose. Keep external jobs paused during recovery.

```bash
docker compose up -d --build api
```

Deploy migrations through 009 and the API before updating terminals. New clients send a unique `Idempotency-Key` per batch and per provider request. Query `GET /api/sales/operations/:key` as the same operator after an ambiguous response. Never submit a new operation to resolve an unknown charge. Reconcile pending references against the provider, cash and sale records first. A response can be retrieved for 24 hours. Both batch checkout and the USSD proxy require an operation key. Pause checkout during the API and POS cutover, settle any in-flight payments, and reload all POS terminals before resuming. The standalone legacy sales and debt routes are separate from this requirement.

---

### Spreadsheet imports

Use the admin-only `/api/products/bulk-upload` or `/api/customers/bulk-upload` endpoint. Post one multipart `file` up to 5 MiB, in XLSX, XLS or UTF-8 CSV. Use the first sheet, headers on row 1, up to 500 data rows and 64 columns. Format phone numbers and barcodes as text to preserve leading zeros. Use plain values and a decimal point. Only recognized columns are imported.

| File | Required headers | Optional headers |
| --- | --- | --- |
| Products | Name | CategoryName (or Category), Stock, SellingPrice, RealPrice, LoyaltyPoints, Commission, Barcode |
| Customers | Phone, FirstName | LastName, Address, Profession, Notes, Points, Cashier |

Header case and spaces are ignored. PhoneNumber, StockQuantity and PointsBalance are accepted. Product names match without case sensitivity. Customers match by normalized phone, with an optional leading plus and 6–20 digits. Omitted customer points leave existing balances unchanged. Use up to two decimal places for prices, commission and customer points. Stock and product loyalty points require whole numbers. All these values must be nonnegative.

Rows missing a required value and containing no financial values are skipped. If none qualify the import fails. Reject the entire file for a missing required column, a repeated recognized column, duplicate record, invalid value, missing identifier on a financial row, a formula/error in a recognized data cell or a stock addition for a serialized product. Receive serialized devices through purchasing. On a row-level failure every non-skipped row counts as rejected and no rows commit. Structural errors stop before counts can be established.

Stock is **added** at the configured default store, falling back to the first active store. Confirm the destination before submitting. Supply a unique multipart `delivery_reference` for each delivery and reuse it on retry. Use 1–80 letters, digits or `._/-`. It is case-insensitive across admins. The same reference with different rows returns 409. Without a reference, a normalized set of product rows is treated as one batch regardless of file name and row order. Changing a reference, adding or removing it, or changing an unreferenced row creates a different batch. An identical later delivery needs its own new reference.

Migration 009 stores product import receipts in the same transaction as the ledger adjustment. Preserve them through recovery. Success returns `data.accepted`, `data.skipped` and `data.rejected`. Replays return `data.replayed=true` and count all rows as skipped. Row errors include counts at the top level. To check these cases, run the release suite below on a disposable database.

## Testing & Quality Assurance

Use a fresh local PostgreSQL instance with an empty database named `ooredoo_test`. Never use a production dump. The test account must be able to create the schema and the pgcrypto and pg_trgm extensions. Set only `TEST_DATABASE_URL` in a clean shell. An example for a disposable PostgreSQL service listening on loopback is shown below. Substitute its actual user, password and port.

```bash
export TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/ooredoo_test
npm run test:db:prepare
npm run test:inventory
npm run test:integration
npm run test:release
npm test
```

In PowerShell use `$env:TEST_DATABASE_URL = 'postgresql://postgres:postgres@127.0.0.1:5432/ooredoo_test'` instead of `export`. Remove any conflicting application database settings from this test shell. Test credentials and keys are isolated from application configuration.

- Preparation checks the target, rejects existing public tables, runs all migrations and seeds a synthetic store, category, admin and cashier.
- The inventory runner verifies the target before enabling committed tests in its own process. It requires at least seven math cases and twelve database cases with no skips. Three scenarios commit synthetic rows. Discard the test instance after the run.
- Vitest checks the financial test setup and resets financial tables. Jest runs separately. A failing command must be investigated independently.
- The release suite commits synthetic sales and mocks the external provider. To reproduce CI, apply `scripts/runtime-grants.sql` to the isolated test database, enable its `pos_runtime` login as above and set `TEST_RUNTIME_PASSWORD` to its disposable password before `npm run test:release`. With this setting the schema owner creates fixtures and the application role handles requests. Without it the test owner handles both.
- For a new clean run, use a new empty test instance. Never reset an application database to run this suite.


---

## Database Documentation & Tools

* **Interactive ERD:** Open `ooredoo_erd.html` in any web browser to explore the visual Entity-Relationship Diagram of all database tables and foreign key constraints.
* **Cloudflare Tunneling:** Refer to `cloudflare-development.md` and `config.yml` for instructions on securely exposing your local development server to remote POS terminals or SMS webhooks.

## Dependency review

The proposed lockfile reviewer is `@aaosobha-store`, the repository owner. The local CODEOWNERS file covers the manifest, lockfile and workflows. Dependabot configuration requests npm and GitHub Actions updates on Mondays. The first scheduled manual review is **28 December 2026**. For each deferred update, record the package, installed and proposed versions, reason, owner and next review date. No package upgrade was selected for deferral in this pass.

Before publishing, verify that Dependabot alerts reach the designated reviewer and confirm the required checks on `main` in GitHub branch rules. Check account notification preferences separately. After any change to staff workflows, rerun the cashier/admin and cross-store scenarios and have the access matrix reviewed. Require the backend and Docker build jobs.
