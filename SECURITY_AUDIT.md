# Ooredoo Reseller API — Comprehensive Security Threat Audit & Remediation Guide

## Executive Summary

This document presents a full, line-by-line security and financial-integrity audit of the **Ooredoo Reseller POS & Store API** repository, covering all Express routes, controllers, business services, shared utilities, authentication and MFA workflows, PostgreSQL schema and migrations, operational scripts, npm dependencies, and Docker deployment files. No source code has been modified, and this report contains zero code snippets—only architectural explanations, exact file/line references, and plain-English remediation instructions.

In total, **48 distinct security threats** were identified across the codebase:

| Severity | Count | Summary of Primary Risk Areas |
| :--- | :---: | :--- |
| **Critical** | **8** | Unauthorized cross-store transaction and debt voiding by cashiers; unrestricted master Ooredoo dealer USSD proxy; plaintext JWT and refresh cookies written to HTTP logs; client IP spoofing, rate-limit bypass, and audit-log evasion; numeric Not-a-Number ledger poisoning; cross-cashier refund sabotage; double-refund phantom cash creation; and unguarded database wipe scripts inside production containers. |
| **High** | **19** | Broken login timing protection and event-loop CPU starvation; weak JWT secret validation; cross-site cookie exposure; unrevoked sessions after password and user updates; plaintext MFA OTP logging in non-production modes; cross-store session/customer IDORs and KYC bypass; invisible customer commission fraud; PII and wholesale profit leakage; 19 vulnerable npm packages and spreadsheet ZIP-bomb risks; register cash race conditions and double-spends; stealth expense hiding; Ooredoo pool reconciliation spoofing; infinite loyalty-point farming on returns; anti-loss discount bypass; unbounded multi-century report DoS; and root/unencrypted Docker and PostgreSQL setup. |
| **Medium** | **16** | Non-consensual shift-swap late-penalty sabotage; USSD line starvation and conversion races; unbounded in-memory discount store and receipt XSS vectors; loyalty division-by-zero corruption; spreadsheet formula injection; prototype-property SQL sink bypass; cross-table void corruption; advance repayment races; hidden debt on deactivated staff; validator bypasses; broken SQL search placeholders; supplier/stock integrity gaps; floating-point money drift; runtime schema changes inside live requests; and payroll calculation gaming. |
| **Low / Info** | **5** | Check-constraint and non-production stack trace disclosure; unthrottled database health endpoint; unaudited customer deletions and check-in spam; swallowed errors and stray files; and UTC vs. local Algeria timezone drift. |

---

## Part 1 — Critical Threats

### CT-01: Missing Ownership, Store, Role, and Open-Session Checks When Voiding Sales & Customer Debts
* **Category:** Broken Access Control / Financial Tampering
* **Affected Locations:** [salesRoutes.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/routes/salesRoutes.js#L16), [salesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/salesController.js#L1029-L1108)
* **Threat Explanation & Impact:** Although a comment in the sales route file states that ownership is verified inside the controller, the transaction voiding handler never verifies the caller's role, never checks whether the transaction belongs to the caller's own session or store, and never checks whether the session is still open. It also omits rebuilding the closed-session register ledger and writes no entry to the system audit log. Consequently, any cashier can void sales or debt repayments belonging to other cashiers at other stores, retroactively void sales inside already-closed historical sessions (desynchronizing physical register collections from sales records), or unilaterally erase any customer's recorded debt without administrator approval or an audit trail.
* **How to Fix It:** Restrict voiding on closed sessions and voiding of customer debts or debt repayments strictly to administrators. If cashiers are permitted to void mistakes during an active shift, verify inside the database transaction that the session belongs to the authenticated cashier, belongs to their assigned store, and is currently open, and verify that remaining cash sales still cover any recorded card payments. Whenever an administrator voids a transaction belonging to a closed session, trigger a session register ledger rebuild within the same transaction, and record a transactional audit log entry capturing the user, reason, and original values.

---

### CT-02: Unrestricted Ooredoo Master Dealer Line USSD Proxy & Dealer PIN Exposure
* **Category:** Privilege Escalation / Telecom Fraud / Unauthorized Command Execution
* **Affected Locations:** [salesRoutes.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/routes/salesRoutes.js#L29), [salesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/salesController.js#L1110-L1119), [ooredooService.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/services/ooredooService.js#L164-L223)
* **Threat Explanation & Impact:** The USSD proxy endpoint accepts any arbitrary JSON body from any authenticated cashier and forwards it directly to Ooredoo's production carrier API using the master dealer session cookie. There is no allowlist of permitted USSD service codes, no server-side binding between a completed USSD recharge and a recorded POS Storm sale, and no database audit log when production file logging is off. A malicious cashier or compromised cashier account can execute arbitrary USSD operations (recharging external numbers, converting loyalty points, or querying dealer balances) without ever recording the sale in the POS database, stealing live dealer Storm credit. Furthermore, if cashiers or client browsers supply the dealer PIN during interactive USSD prompts, the master dealer PIN is exposed to frontline terminals.
* **How to Fix It:** Replace the raw passthrough proxy with structured, purpose-specific server-side telecom workflows that enforce an explicit allowlist of cashier-permitted USSD operations and menu transitions, inject the dealer PIN exclusively on the backend from secure environment secrets (never exposing or accepting the dealer PIN from client browsers), log every USSD invocation and response outcome in a dedicated database telecom audit table tied to the cashier and store, and automatically create or reconcile the corresponding POS Storm transaction whenever Ooredoo confirms a debit on the dealer line.

---

### CT-03: Plaintext JWT Access Tokens & Refresh Cookies Written to Application Logs
* **Category:** Sensitive Data Exposure / Session Hijacking
* **Affected Locations:** [server.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/server.js#L49), [logger.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/utils/logger.js#L6-L9)
* **Threat Explanation & Impact:** The Pino HTTP request logger is mounted with default serializer settings and zero header redaction rules. Every authenticated request writes the full Authorization Bearer JWT access token and the raw Cookie header (including the HttpOnly refresh token) into standard output logs, and authentication responses log Set-Cookie headers. Anyone with access to container logs, centralized log aggregation, or developer terminals can hijack active administrator and cashier sessions immediately, bypassing passwords and Multi-Factor Authentication.
* **How to Fix It:** Configure redaction rules on both the base logger and the HTTP logger middleware to scrub request authorization headers, cookie headers, response set-cookie headers, and any sensitive body fields (passwords, PINs, MFA codes, and tokens) before log serialization.

---

### CT-04: Client IP Spoofing, Rate-Limit Bypass, Silent Audit Log Evasion & 500 DoS via Forwarded Headers and Vulnerable Proxy-Addr
* **Category:** Authentication Bypass / Audit Tampering / Denial of Service
* **Affected Locations:** [server.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/server.js#L46-L73), [authenticate.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/middleware/authenticate.js#L69-L75), [audit.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/utils/audit.js#L20-L41), [authController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/authController.js#L115-L217), [expensesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/expensesController.js#L31-L46), [docker-compose.yml](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/docker-compose.yml#L45)
* **Threat Explanation & Impact:** Four issues interact dangerously around client IP handling:
  1. Custom middleware extracts the **first** (leftmost) comma-separated value from the raw forwarded-for header instead of using Express's proxy-evaluated address. Because reverse proxies append the real client IP to the end of client-supplied headers, any caller can supply a fake forwarded-for header and forge arbitrary IP addresses in audit logs and session tables.
  2. Sending a non-IP text string in that header causes PostgreSQL's network address column cast to fail. On fire-and-forget audit writes (used across sales, advances, users, finances, and reports), the primary financial database change **commits successfully while the audit insert silently fails and is discarded**—allowing a malicious insider to erase their tracks from the audit log table on demand! On login, token refresh, and transactional expense mutations, the same malformed header aborts the database transaction with an unhandled HTTP 500 error.
  3. Docker Compose publishes port 3001 on all network interfaces while Express trusts one proxy hop, allowing anyone who reaches port 3001 directly (bypassing Nginx or Cloudflare) to rotate forwarded-for headers on every request and bypass all IP rate limiters (login, MFA, SMS, and USSD).
  4. The locked transitive proxy-addr dependency has a known Critical vulnerability (GHSA-jqcg-44mw-7w3h) allowing IP spoofing via IPv4-mapped IPv6 addresses against subnet trust checks.
* **How to Fix It:** Remove manual forwarded-for header parsing and rely strictly on Express's proxy-validated client IP property (configured specifically for the exact trusted proxy IP or loopback interface, and bind container port 3001 only to localhost or an internal Docker network behind the reverse proxy). Validate the resolved IP string with Node's built-in IP address validator before passing it to PostgreSQL network address columns (falling back to null if invalid), write critical financial audit logs inside the same database transaction as the mutation so an audit failure rolls back the action, and update Express and proxy-addr to patched versions.

---

### CT-05: PostgreSQL Not-a-Number Financial Ledger Poisoning in POS Sales, Products & Offers
* **Category:** Input Validation / Financial Integrity Corruption
* **Affected Locations:** [salesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/salesController.js#L143-L185), [salesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/salesController.js#L253-L292), [salesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/salesController.js#L338-L373), [productsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/productsController.js#L126-L154), [productsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/productsController.js#L232-L260), [offersController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/offersController.js#L88-L103)
* **Threat Explanation & Impact:** In single-item SIM, Storm, and accessory sales, manual discount amounts and redeemed points are parsed with standard floating-point parsing without checking for Not-a-Number or Infinity. In JavaScript, comparing Not-a-Number against zero or maximum allowed discount bounds evaluates to false, bypassing both negative-discount and anti-loss checks and producing Not-a-Number as the sale price. Similarly, product updates, product bulk uploads, and offer updates pass unvalidated request fields directly into database updates. Unlike SQL null, PostgreSQL's numeric column type natively stores Not-a-Number—and in PostgreSQL, Not-a-Number is treated as greater than any number, bypassing positive-price check constraints! Once a single Not-a-Number row enters a session or product table, database sum aggregations across that session, daily report, or financial statement collapse into Not-a-Number, corrupting cash drawer accounting.
* **How to Fix It:** Validate every monetary, discount, point, and quantity input across all sales, product, and offer endpoints using a strict finite-decimal validator that rejects Not-a-Number, Infinity, non-numeric strings, booleans, and arrays, and enforces two-decimal precision and safe upper bounds. In addition, add explicit database check constraints forbidding Not-a-Number values on all numeric financial columns.

---

### CT-06: Cross-Cashier / Cross-Store Refund Sabotage & Premature Drawer Reduction in Customer Returns
* **Category:** Broken Access Control / Financial Manipulation
* **Affected Locations:** [inventoryRoutes.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/routes/inventoryRoutes.js#L15), [inventoryController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/inventoryController.js#L174-L218), [inventoryService.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/services/inventoryService.js#L604-L646)
* **Threat Explanation & Impact:** Cashiers are allowed to create customer returns. The controller only looks up the cashier's own open session if the refund session ID field is omitted from the request body; if a cashier explicitly supplies a refund session ID, the service accepts that integer without verifying that the session exists, is open, belongs to that cashier, or even belongs to the same store. A cashier can attach refunds to a co-worker's open shift at any store (reducing the victim cashier's expected drawer cash) or point the refund session ID at an arbitrary closed session (causing the service to skip rebuilding the original sale's session ledger while leaving the target closed session untouched). Moreover, logging a return immediately deducts expected drawer cash before an admin inspects the physical item, and the admin inspection endpoint supports only restock, repair, or damaged dispositions—with no way to reject or void a fraudulent return.
* **How to Fix It:** Ignore client-supplied refund session IDs completely for non-admin users; always resolve and row-lock the authenticated cashier's own active open session in the same store (rejecting cash refunds if no open session exists). For administrators, verify that any target refund session belongs to the same store and properly rebuild closed-session ledgers when needed. Add a rejection/void return disposition that reverses the return status and restores session and daily report totals.

---

### CT-07: Double-Refund Phantom Cash Creation When Voiding Closed-Session Expenses
* **Category:** Business Logic / Financial Ledger Corruption
* **Affected Locations:** [expensesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/expensesController.js#L479-L503), [registerLedger.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/utils/registerLedger.js#L84-L107), [registerLedger.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/utils/registerLedger.js#L564-L619)
* **Threat Explanation & Impact:** When an administrator voids an expense that was recorded inside a cashier session after that session has already closed, the expense void handler marks the expense voided and inserts a standalone manual cash-in refund row into the register ledger instead of rebuilding the session's collection row. If any other record in that same closed session is later voided (such as an advance, card payment, or sale), the session collection rebuild routine recalculates the session's ledger row from scratch—excluding the now-voided expense and increasing the session row's cash total—while the standalone manual cash-in refund row also stays active. The voided expense is credited twice, creating phantom cash in the register ledger that exceeds actual physical money in the store.
* **How to Fix It:** Update the expense void handler so that voiding any session-linked expense on a closed session invokes the session collection rebuild helper rather than inserting a separate manual cash-in ledger row (matching the pattern already used when voiding advances and card payments), and audit historical register ledger rows to remove duplicate manual expense refunds on rebuilt sessions.

---

### CT-08: Unguarded Database Wipe Scripts, Environment Override in Load Tests & Hardcoded Weak Credentials in Production Images
* **Category:** Destructive Data Loss / Authentication Weakness
* **Affected Locations:** [reset-database.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/scripts/reset-database.js#L33-L135), [clear-keep-admin.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/scripts/clear-keep-admin.js#L44-L94), [load-test.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/scripts/load-test.js#L23-L150), [seed-admin.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/scripts/seed-admin.js#L28-L31), [Dockerfile](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/Dockerfile#L11)
* **Threat Explanation & Impact:** Destructive maintenance and load-testing scripts are copied into the production Docker container image and contain zero environment guards or interactive confirmation checks:
  1. Both database reset scripts drop the immutability triggers protecting audit logs and daily reports and wipe core business tables (while omitting newer payroll and register ledger tables, leaving corrupted partial state).
  2. The load-test script forcibly overwrites shell environment variables with values from the local `.env` file and immediately deletes all SIM sales, SIM cards, and cashier sessions—meaning an operator attempting to point it at a test database via shell variables will wipe the live database configured in `.env`.
  3. The reset and admin-seed scripts fall back to hardcoded weak default admin passwords (printing them to standard output), and the load-test script creates or reactivates an active loadtester cashier user with a weak hardcoded password hashed at a very low cost factor.
* **How to Fix It:** Exclude the scripts and tests directories from production Docker images via `.dockerignore` and `Dockerfile`. Add strict startup guards to all destructive and test scripts that abort immediately if the environment is production or if an explicit confirmation flag is absent, never override existing shell environment variables when reading `.env`, remove all hardcoded default passwords (requiring strong secrets from environment variables), and ensure test accounts are never created in non-ephemeral databases.

---

## Part 2 — High Threats

### HI-01: Broken Login Timing-Attack Mitigation (Dummy Hash Length Bug) & Single-Thread Password Hashing CPU DoS
* **Category:** Authentication / Username Enumeration / Denial of Service
* **Affected Locations:** [authController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/authController.js#L353-L371), [package.json](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/package.json#L24)
* **Threat Explanation & Impact:** To prevent username enumeration via timing side-channels, the login handler compares the supplied password against a hardcoded dummy hash when no matching user is found. However, that dummy string is **59 characters long** instead of a valid 60-character bcrypt hash. The bcryptjs library checks hash length up front and returns false in microseconds without running any rounds—creating an unmistakable ~300 ms vs. under 2 ms timing difference that lets attackers enumerate valid usernames. In addition, the login handler does not verify that username and password inputs are strings bounded to 72 bytes before hashing, and pure-JavaScript bcryptjs runs CPU-heavy rounds on the single Node.js event loop, allowing a small burst of login requests across a few IP addresses to freeze all API traffic for several seconds.
* **How to Fix It:** Generate a genuine, valid 60-character bcrypt hash at startup using the configured round count to serve as the dummy hash for missing users, validate that username and password inputs are strings within length limits (up to 72 UTF-8 bytes) before comparison, and migrate from pure-JavaScript bcryptjs to native asynchronous bcrypt (or Node's built-in worker-pool scrypt implementation) so password verification never blocks the main event loop.

---

### HI-02: Weak JWT Secret Validation, Missing Algorithm Pinning & Unkeyed Refresh Token Hashing
* **Category:** Cryptographic Weakness / Authentication
* **Affected Locations:** [env.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/config/env.js#L50-L54), [jwt.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/utils/jwt.js#L14-L57)
* **Threat Explanation & Impact:** While the MFA secrets enforce 32 random bytes (64 hex characters), the JWT access secret validator only checks that the variable is non-empty—allowing weak human-chosen phrases that can be cracked offline from a single captured JWT to forge administrator tokens. Furthermore, JWT verification does not explicitly pin the allowed signing algorithm list, and the JWT refresh secret is required in environment validation yet never used anywhere in the JWT utility (refresh tokens are hashed with plain unkeyed SHA-256).
* **How to Fix It:** Enforce at least 32 bytes of cryptographic entropy on both JWT secret variables during startup validation, explicitly pin both JWT signing and verification to HS256 only, and hash refresh tokens using HMAC-SHA-256 keyed with the refresh secret so database leaks are protected by a server-held key.

---

### HI-03: Cross-Site Refresh Cookie Exposure (`SameSite=None`) & Missing CSRF Custom-Header Guard
* **Category:** Cross-Site Request Forgery / Session Disruption
* **Affected Locations:** [authController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/authController.js#L67-L87), [authController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/authController.js#L528-L616), [server.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/server.js#L53-L62)
* **Threat Explanation & Impact:** When running over HTTPS, the refresh token cookie is configured with SameSite set to None, instructing browsers to attach the cookie on third-party cross-site requests. Meanwhile, the CORS origin callback unconditionally permits requests with a missing Origin header, and the token refresh and logout endpoints require no custom header or CSRF token. Cross-site requests where Origin is stripped or comes from a permissive tunnel origin can trigger unauthorized token rotation or trip token-reuse detection, forcibly logging out active cashiers mid-shift.
* **How to Fix It:** Host the frontend and API under the same registrable domain (or reverse-proxy API paths under the frontend origin) so SameSite Strict or Lax can be enforced in production. Additionally, require a custom non-simple request header or explicitly verify the Origin and Sec-Fetch-Site headers on cookie-consuming refresh and logout routes.

---

### HI-04: Unrevoked Active Sessions on Admin User Edits, Self-Deactivation Gap & Unvalidated Passwords
* **Category:** Session Management / Broken Access Control
* **Affected Locations:** [usersController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/usersController.js#L134), [usersController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/usersController.js#L160-L247)
* **Threat Explanation & Impact:** When an administrator updates a user via the user update endpoint—changing their password after a suspected compromise, changing their phone number, altering MFA requirements, reassigning their store, or marking them inactive—the controller never revokes existing refresh tokens or open MFA challenges. A compromised user whose password was reset by an admin remains logged in for up to 8 hours! Additionally, user creation and update handlers do not enforce password length or type bounds (allowing 1-character passwords or silent truncation beyond 72 bytes), allow an admin to accidentally deactivate their own account (bypassing the guard present on the delete endpoint), and do not verify that an updated store ID exists and is active.
* **How to Fix It:** Enforce the same 8-to-72 character string password policy on admin user creation and updates as on self-service password changes, block self-deactivation and role-inconsistent store updates (verifying active store existence), and immediately revoke all active refresh tokens and unconsumed MFA challenges inside a transaction whenever a user's password, active status, MFA settings, phone, or store assignment changes.

---

### HI-05: Plaintext MFA SMS OTP Logging in Non-Production Environments & Unencrypted SMS Gateway URLs
* **Category:** Sensitive Data Exposure / MFA Bypass
* **Affected Locations:** [sms.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/services/sms.js#L50-L65), [sms.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/services/sms.js#L108-L112), [env.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/config/env.js#L69-L78)
* **Threat Explanation & Impact:** Whenever the Node environment variable is not set to the exact word production (for example staging, testing, or default startup) and development SMS sending is off, the SMS service logs the full SMS message—including the 6-digit MFA verification code—in plaintext via the application logger. Furthermore, the custom SMSGate URL setting accepts unencrypted HTTP URLs while transmitting HTTP Basic credentials and MFA codes over the network.
* **How to Fix It:** Invert the guard so plaintext OTP logging is disabled by default everywhere and only permitted when the environment is explicitly local development with an opt-in debug flag enabled, and validate at startup that any custom SMS gateway URL uses HTTPS unless pointing to a local loopback interface.

---

### HI-06: Horizontal IDOR & Missing Ownership Check on Session Sales History
* **Category:** Broken Access Control / IDOR
* **Affected Locations:** [salesRoutes.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/routes/salesRoutes.js#L14), [sessionsRoutes.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/routes/sessionsRoutes.js#L41), [salesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/salesController.js#L950-L1027)
* **Threat Explanation & Impact:** The session sales history handler is mounted on two routes accessible to cashiers, yet it neither validates the session ID parameter as a positive integer (causing unhandled 500 database errors on non-numeric strings) nor checks whether the session belongs to the authenticated cashier. Any cashier can iterate sequential session IDs to read every co-worker's and other store's sales, customer names, customer phone numbers, and loyalty balances.
* **How to Fix It:** Validate the session ID parameter with the shared integer ID validator and enforce session ownership for non-admin callers (matching the session controller's ownership helper) before querying session sales history.

---

### HI-07: Missing RBAC, Cross-Store IDOR & KYC Verification Bypass on Customer Edits & Storm Sales
* **Category:** Broken Access Control / Compliance & KYC Tampering
* **Affected Locations:** [customersRoutes.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/routes/customersRoutes.js#L41), [customersController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/customersController.js#L898-L953), [salesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/salesController.js#L296-L310), [salesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/salesController.js#L670-L684)
* **Threat Explanation & Impact:** Although the customer validation module restricts cashiers to submitting pending correction requests for admin review on invalid customers, the customer patch endpoint lets any cashier directly overwrite any customer's name, phone number, address, notes, POP status, and corporate customer code across any store—even after an admin verified the customer's KYC status as valid—without resetting KYC validation status to unreviewed and without writing an audit log. Similarly, ringing up any Storm sale with client type set to regular overwrites an existing corporate customer's client type and wipes their corporate code to null.
* **How to Fix It:** Restrict direct PII and KYC mutations on customer records to administrators (requiring cashiers to use the audited correction-request workflow), prevent Storm ring-ups from silently downgrading existing corporate customers or clearing corporate codes, return 404 when a customer ID does not exist, and log old and new values in the audit log on every customer update.

---

### HI-08: Phone Validation Mismatch Enabling Invisible Customers & Payroll Commission Fraud
* **Category:** Business Logic / Payroll Fraud
* **Affected Locations:** [customersController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/customersController.js#L38-L45), [customerValidationController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/customerValidationController.js#L66-L83), [customerValidation.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/utils/customerValidation.js#L40), [registerLedger.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/utils/registerLedger.js#L389-L394)
* **Threat Explanation & Impact:** The phone normalizer in the customers controller accepts a leading plus sign followed by just 5 digits (total length 6). However, the admin KYC alert badge and KYC review table filter customers using a pattern requiring 6 consecutive digits, while cashier payroll and session commission queries pay new-client commissions on every non-legacy customer created by the cashier that has not been marked invalid. A cashier can register 5-digit plus-prefixed customers that never appear in admin KYC screens yet automatically pay out payroll commissions.
* **How to Fix It:** Enforce one unified, strict phone number validator (requiring valid Algerian or international mobile formats of 8 to 15 digits) across all customer endpoints, and remove the 6-digit pattern filter from the KYC validation queries so every non-legacy customer is visible to administrators.

---

### HI-09: Unrestricted Cross-Store Customer PII Harvesting & Wholesale Cost/Profit Margin Leakage to Cashiers
* **Category:** Sensitive Data Exposure / Broken Access Control
* **Affected Locations:** [customersRoutes.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/routes/customersRoutes.js#L27-L51), [customersController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/customersController.js#L283-L541), [customersController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/customersController.js#L601-L863), [reportsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/reportsController.js#L1147-L1155), [reportsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/reportsController.js#L1353-L1484), [reportsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/reportsController.js#L2071-L2121), [productsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/productsController.js#L50-L70), [offersController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/offersController.js#L26)
* **Threat Explanation & Impact:** Multiple read endpoints expose confidential multi-store PII and wholesale margins to any cashier account:
  1. Cashiers can browse and paginate all customers across every store (via customer list and POP reminder endpoints), harvesting full names, phone numbers, home addresses, internal notes, debts, and purchase histories.
  2. Wholesale cost prices and profit margins are leaked to cashiers in offer listings, product listings and product detail endpoints, customer stats and purchase history endpoints, the cross-store cashier ranking endpoint (which exposes every cashier's exact revenue and profit across all stores), and date-range reports (which also leak store-wide admin-recorded expenses to cashiers).
* **How to Fix It:** Restrict full CRM directory browsing, retention analytics, and cross-store profit leaderboards to administrators (allowing cashiers only targeted phone or name lookups needed during checkout), filter cashier date-range expense queries strictly to the cashier's own user ID, and strip all wholesale cost and profit fields from JSON and CSV responses whenever the caller is not an administrator.

---

### HI-10: Vulnerable Dependencies (`xlsx`, `axios`, `multer`, `body-parser`, `undici`) & Bulk-Import ZIP-Bomb / Event-Loop DoS
* **Category:** Vulnerable Components / File Upload DoS / Prototype Pollution
* **Affected Locations:** [package.json](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/package.json#L23-L37), [customersRoutes.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/routes/customersRoutes.js#L11-L22), [productsRoutes.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/routes/productsRoutes.js#L11-L22), [customersController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/customersController.js#L1154-L1285), [productsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/productsController.js#L173-L272)
* **Threat Explanation & Impact:** Dependency auditing identifies **19 known vulnerabilities** (1 Critical in proxy-addr, 11 High across xlsx, axios, multer, body-parser, follow-redirects, undici, js-yaml, brace-expansion, source-map-js, systeminformation, and vite, plus 7 Moderate in qs, vitest, glob, and minimatch). In particular, SheetJS (`xlsx` 0.18.5) suffers from unpatched Prototype Pollution (CVE-2023-30533) and Regular Expression Denial of Service (CVE-2024-22363). In addition, the upload routes check only filename extensions rather than file magic bytes, parse compressed spreadsheet archives synchronously in memory on the main thread (where a 5 MB ZIP/XML bomb can expand to gigabytes and crash the server with out-of-memory errors), and execute unbounded row counts (tens of thousands of sequential database queries) inside one long-held transaction.
* **How to Fix It:** Upgrade axios, multer, express (including body-parser, qs, and proxy-addr), and development packages to patched releases, and replace the unpatched npm xlsx 0.18.5 package with a maintained streaming spreadsheet parser (or current patched vendor release) running inside a worker thread with strict magic-byte validation, decompressed memory caps, batched writes, and a hard maximum row limit (such as 2,000 rows per upload).

---

### HI-11: Card Payment Race Condition & Gross-Sales Comparison Masking Drawer Cash Shortfalls
* **Category:** Concurrency / Financial Manipulation
* **Affected Locations:** [cardPaymentsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/cardPaymentsController.js#L13-L58), [registerLedger.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/utils/registerLedger.js#L104-L108), [registerLedger.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/utils/registerLedger.js#L537-L553), [registerLedger.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/utils/registerLedger.js#L697-L729)
* **Threat Explanation & Impact:** Recording a card payment executes outside a database transaction without locking the session row, allowing concurrent requests to read the same card total and record card payments exceeding total sales. Worse, the live takings check compares card payments against gross sales without subtracting credit sales (customer debts), customer refunds, expenses, or advances—so a cashier who sold 10,000 DZD on credit (receiving zero cash) can also log a 10,000 DZD card payment, driving session net cash negative upon close and hiding 10,000 DZD of missing cash from other cash sales.
* **How to Fix It:** Wrap card payment creation in a database transaction that locks both the store and the open cashier session row, validate that cumulative card payments never exceed net non-credit sales (gross sales minus debts and cash refunds), re-verify card payment bounds before allowing sales to be voided, and require terminal receipt/reference numbers on card entries.

---

### HI-12: Session-Close TOCTOU Race & Double-Counted Register Cash Allowing Unaccounted Draws
* **Category:** Concurrency / Financial Ledger Integrity
* **Affected Locations:** [registerLedger.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/utils/registerLedger.js#L488-L531), [registerLedger.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/utils/registerLedger.js#L627-L643), [advancesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/advancesController.js#L52-L67), [expensesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/expensesController.js#L95-L118), [schema.sql](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/database/schema.sql#L688-L721)
* **Threat Explanation & Impact:** Closing a session posts its cash into the register ledger without acquiring the store lock, while advance and expense creation read the open session without locking the session row, and the register cash helper queries live session totals without restricting to open sessions. If a cashier submits an expense or advance concurrently with closing their shift, the register cash helper double-counts the newly closed session's cash (summing both store balance and the closed session's cash), and inserts the expense or advance onto the closed session—where it is **never deducted from the register ledger**. In addition, the database closed-session guard trigger was never attached to the advances, expenses, or card payments tables.
* **How to Fix It:** Always acquire the store lock and lock the cashier session row inside session close and inside every session-linked mutation (advances, expenses, card payments, and voids), restrict live session cash addition in the register cash helper strictly to open sessions, and attach the closed-session database guard trigger to all session child tables.

---

### HI-13: Store Register Cash Double-Spend Between Open Cashier Sessions and Admin Withdrawals
* **Category:** Business Logic / Financial Overdraw
* **Affected Locations:** [registerLedger.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/utils/registerLedger.js#L19-L27), [registerLedger.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/utils/registerLedger.js#L488-L553), [registerLedgerController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/registerLedgerController.js#L118-L139), [financesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/financesController.js#L313-L333), [advancesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/advancesController.js#L1919-L1939), [expensesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/expensesController.js#L221-L253)
* **Threat Explanation & Impact:** Cashiers can take advances or log expenses funded out of historical store register cash even when their current session has zero sales, yet that cash is not deducted from the register ledger until the session closes. Meanwhile, admin manual withdrawals, salary payments, and admin expenses check only the historical register ledger balance, ignoring net deficits already drawn in open cashier sessions at the same store—allowing combined withdrawals to spend the same physical cash twice and drive the register ledger negative upon session close.
* **How to Fix It:** Under the store lock, compute available store cash for admin withdrawals by subtracting any net negative expected cash across all currently open sessions of that store from the store ledger balance (or post cashier advances and expenses directly to the register ledger immediately when recorded).

---

### HI-14: Stealth Expense Hiding & P&L Manipulation via Magic Sweep Description Prefix
* **Category:** Audit Evasion / Financial Reporting Manipulation
* **Affected Locations:** [expensesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/expensesController.js#L52-L64), [expensesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/expensesController.js#L366-L367), [reportsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/reportsController.js#L1152), [reportsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/reportsController.js#L2154-L2155), [registerLedger.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/utils/registerLedger.js#L13)
* **Threat Explanation & Impact:** Legacy cash sweeps are excluded from the admin expense audit view and from profit-and-loss expense totals solely by filtering out descriptions beginning with the reserved phrase "Automatic Daily Cash Collection". Because the expense description validator does not block users from entering that phrase, anyone creating an expense starting with that text withdraws money from the register while making the expense completely invisible in the admin expense listing and omitted from profit-and-loss expense totals.
* **How to Fix It:** Reject any user-supplied expense description starting with that reserved sweep phrase (case-insensitively), and replace magic string-prefix filtering with a dedicated boolean system-sweep column in the database that API endpoints never set to true.

---

### HI-15: Ooredoo Pool Reconciliation Spoofing via Storm Note Injection & Unvalidated Side-Ledger Tags
* **Category:** Business Logic / Telecom Balance Theft Masking
* **Affected Locations:** [financesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/financesController.js#L89-L249), [salesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/salesController.js#L226-L233)
* **Threat Explanation & Impact:** Two free-text parsing flaws allow spoofing the Daily Ooredoo Pool Reconciliation:
  1. Reconciliation extracts the original pre-discount Storm amount from the Storm entry note field using a regular expression that matches the **first** occurrence of an original-amount marker. Because the Storm note formatter appends the real marker *after* the cashier's free-text note, a cashier who rings up a 100 DZD Storm sale with a fake 50,000 marker in the note inflates accounted Storm usage by 49,900 DZD—masking 49,900 DZD of stolen USSD balance on the dealer SIM!
  2. The manual pool update endpoint fails to validate the action type against a closed allowlist, uses permissive float parsing on amounts, writes no audit logs (also missing on pool sync and USSD point conversion), and stores tags inside free-text notes parsed with unanchored patterns—allowing injected snapshot, conversion, or recharge tags to corrupt reconciliation and Prélèvement calculations.
* **How to Fix It:** Store the original pre-discount Storm amount in a dedicated numeric column on Storm entries rather than parsing free-text notes; store pool ledger action types and manual amounts in dedicated typed, check-constrained columns; strictly whitelist pool action types and validate amounts; and add audit log calls to all pool sync, conversion, and manual update endpoints.

---

### HI-16: Infinite Loyalty Points Farming on Returns & Silent Loyalty/Ownership Wipes in Bulk Customer Imports
* **Category:** Business Logic / Financial & Loyalty Abuse
* **Affected Locations:** [inventoryService.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/services/inventoryService.js#L553-L673), [customersController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/customersController.js#L1238-L1285)
* **Threat Explanation & Impact:** When a customer-linked accessory sale is returned, customer return creation never claws back the points earned on that sale (or returning-visit and referral bonuses) and never restores points redeemed on that item—enabling unlimited loyalty point farming via repeated sale-and-return cycles, which can then be redeemed as cash discounts on Storm recharges or SIM cards. Conversely, uploading a bulk customer spreadsheet silently resets existing customers' available and lifetime points to zero whenever the file omits a points column, overwrites original cashier creator ownership (altering commissions and KYC ownership), accepts negative or infinite points, and writes zero loyalty ledger or audit log records.
* **How to Fix It:** Reverse earned loyalty points (and restore unrefunded redeemed points) atomically under a customer row lock with corresponding loyalty ledger entries whenever a sale is returned. In bulk customer imports, preserve existing creator IDs and loyalty balances when updating existing phone numbers, strictly bound initial points on new rows, and record loyalty ledger and audit entries.

---

### HI-17: Anti-Loss Discount Guard Bypass After Purchase Receiving (`real_price` Desync) & Inactive Item Sales
* **Category:** Business Logic / Revenue Loss
* **Affected Locations:** [inventoryService.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/services/inventoryService.js#L168-L175), [inventoryService.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/services/inventoryService.js#L439-L442), [salesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/salesController.js#L170), [salesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/salesController.js#L353-L361), [salesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/salesController.js#L515), [salesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/salesController.js#L712-L724)
* **Threat Explanation & Impact:** Products created before their first purchase order (such as serialized phones) often start with a real price of zero. When inventory is later received on a purchase order, the inventory service updates average cost, last purchase price, and per-serial unit cost, **but never updates the product's real price column**. Because POS checkout computes the cashier's maximum allowed manual discount from selling price minus real price, a zero real price lets cashiers apply up to a 100% manual discount and sell expensive phones for zero DZD! Furthermore, single and batch POS sale handlers never verify that the selected SIM offer or retail product is currently active, allowing cashiers to sell discontinued or deactivated items.
* **How to Fix It:** Enforce anti-loss discount ceilings and profit snapshots against actual landed inventory cost (per-serial unit cost for serialized devices, or the greater of weighted average cost and real price for quantity items), keep real price synchronized upon purchase receipt, and reject POS sales whenever an offer or product is marked inactive.

---

### HI-18: Unbounded Multi-Century Date Range Loops & Unpaginated Query Denial of Service in Reports
* **Category:** Denial of Service / Resource Exhaustion
* **Affected Locations:** [reportsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/reportsController.js#L62-L217), [reportsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/reportsController.js#L1156-L1167), [reportsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/reportsController.js#L1577-L1818), [reportsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/reportsController.js#L2071-L2200), [reportsRoutes.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/routes/reportsRoutes.js#L21)
* **Threat Explanation & Impact:** Five report endpoints—including the cashier-accessible cashier ranking endpoint as well as statistics, monthly summary, top rollup, and cashier history—parse start and end dates without calling the date-range span validator (which caps spans to 366 days). Passing an extreme span like year 1000 to year 2999 causes payroll adjustment and monthly summary helpers to loop across 24,000+ months and execute tens of thousands of complex lateral payroll queries in a single HTTP call, while debt and cashier history queries fetch unbounded rows without pagination—exhausting PostgreSQL CPU, connection pools, and Node.js memory.
* **How to Fix It:** Enforce maximum date-range span validation (such as 366 days) on every date-filtered endpoint, replace per-month JavaScript query loops with bounded set-based database queries, and enforce row limits and pagination on debt and cashier history queries.

---

### HI-19: Root Container Execution, EOL Node 18 Image, Exposed Host DB Port, Unencrypted DB Pool, Inactive RLS & Git-Tracked Telecom Logs
* **Category:** Infrastructure / Defense-in-Depth / Data Exposure
* **Affected Locations:** [Dockerfile](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/Dockerfile#L1-L15), [docker-compose.yml](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/docker-compose.yml#L8-L45), [db.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/config/db.js#L8-L25), [schema.sql](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/database/schema.sql#L723-L794), [ooredoo-api-log.md](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/logs/ooredoo-api-log.md), [.gitignore](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/.gitignore#L17)
* **Threat Explanation & Impact:** Multiple infrastructure misconfigurations increase blast radius:
  1. The Dockerfile uses Node.js 18 (which reached End-of-Life in April 2025 and no longer receives security patches) and runs the API process as the root user.
  2. Docker Compose publishes PostgreSQL port 5432 on all host network interfaces with a weak fallback password, connects the application as the PostgreSQL superuser, and omits the required MFA secret variables.
  3. The database pool configures no TLS encryption, and because the application connects as the table owner/superuser without forced row-level security (and almost no controllers use the RLS transaction wrapper), all Row-Level Security policies defined in the schema are completely bypassed. Furthermore, the baseline schema and migrations omit over a dozen newer financial tables and contain a 4-way Cartesian join bug in the initial live-totals view.
  4. A 2.16 MB live Ooredoo USSD log file (`src/logs/ooredoo-api-log.md`) containing real dealer balance amounts and USSD session histories is tracked in Git and copied into Docker images because `.gitignore` only ignores `.log` files rather than Markdown logs.
* **How to Fix It:** Upgrade the Dockerfile and CI pipeline to an active LTS Node runtime (such as Node 22 Alpine) running as the non-root node user, remove host port 5432 exposure in Docker Compose (keeping PostgreSQL on an internal network) and eliminate weak fallback passwords, enable configurable TLS on the database pool, run the API under a dedicated non-superuser DML-only database role, consolidate all missing tables and fixed views into tracked migrations, untrack `src/logs/ooredoo-api-log.md` from Git (and purge it from Git history if shared), and ignore the entire `src/logs/` directory in `.gitignore` and `.dockerignore`.

---

## Part 3 — Medium Threats

### MD-01: Non-Consensual Shift-Swap Late-Penalty Sabotage & Unverified App-Install Commission Farming
* **Category:** Business Logic / Payroll Manipulation
* **Affected Locations:** [sessionsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/sessionsController.js#L77-L114), [salesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/salesController.js#L141), [salesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/salesController.js#L501)
* **Threat Explanation & Impact:** When opening a session, any cashier can declare a shift swap naming any other cashier (even at another store) without peer confirmation or admin approval. A cashier scheduled for 08:00 who arrives late at 11:00 can declare a swap with a 15:00 co-worker—adopting the 15:00 start time to dodge late penalties, while automatically forcing the 15:00 co-worker's later session to inherit the 08:00 start time and suffer a 7-hour late deduction on their salary! Additionally, cashiers can self-report the My Ooredoo app installation flag as true on every SIM sale with zero verification to farm extra payroll commissions.
* **How to Fix It:** Require same-store validation and mutual peer acceptance or administrator approval before activating a shift swap override, and require verifiable proof or an admin review workflow before paying out app-installation commissions.

---

### MD-02: Ooredoo USSD Line Lock Starvation & Point Conversion Race / Sign Contradiction
* **Category:** Denial of Service / Concurrency / Financial Reporting
* **Affected Locations:** [ussdLock.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/services/ussdLock.js#L50-L63), [financesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/financesController.js#L94-L139), [financesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/financesController.js#L255), [poolAutoReconcile.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/services/poolAutoReconcile.js#L91-L118), [reportsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/reportsController.js#L48-L51)
* **Threat Explanation & Impact:** In the USSD lock manager, when the current lock holder starts a new session before the 65-second lease expires, they immediately re-grant themselves the lock ahead of all queued waiters. A single cashier sending one start request per minute can starve every other cashier and background reconciliation job indefinitely. Meanwhile, automated point conversion releases the USSD lock between before/after balance checks and the conversion call (corrupting calculated DZD deltas if a sale runs in between), and reward entries use opposite signs in auto-reconciliation vs. manual updates while being added 1:1 as DZD in profit reports.
* **How to Fix It:** Cap consecutive lock renewals per owner so queued waiters are served fairly in FIFO order, hold a single composite lock across the entire point-conversion sequence (or parse converted amounts directly from Ooredoo's confirmation response), unify reward sign and unit conventions across reconciliation and profit reports, and filter pool history by timestamp rather than a fixed 500-row cap.

---

### MD-03: Unbounded Memory Growth, Unenforced Discount Approval & Stored XSS Vectors in Print/Discount Payloads
* **Category:** Denial of Service / Business Logic / Stored XSS
* **Affected Locations:** [discountController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/discountController.js#L4-L55), [receiptPrintSettings.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/utils/receiptPrintSettings.js#L90-L104)
* **Threat Explanation & Impact:** The discount request controller stores unvalidated request fields in an in-memory map that only purges expired items when an admin polls pending requests—allowing a cashier to exhaust server heap memory when no admin dashboard is open—uses predictable IDs readable by any cashier, accepts arbitrary status strings, writes no audit logs, and is never verified by the sales controller during checkout. Additionally, receipt print settings accept any string up to 300 characters for QR code URLs (including unsafe script or data URI schemes) and unescaped HTML characters in header and footer text that may be rendered in browser print windows.
* **How to Fix It:** Cap the discount store size with periodic TTL eviction, validate field types/lengths and status values, verify ownership on status checks, bind one-time approved discount tokens during POS checkout, and restrict receipt QR URLs strictly to HTTP/HTTPS URLs while ensuring strict HTML escaping in frontend receipt print views.

---

### MD-04: Arbitrary Key Injection, Division-by-Zero Loyalty Corruption & Raw SQL Interpolation of Point Value
* **Category:** Input Validation / Data Corruption / SQL Construction
* **Affected Locations:** [settingsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/settingsController.js#L18-L50), [salesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/salesController.js#L38-L54), [customersController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/customersController.js#L47-L54), [customersController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/customersController.js#L387-L412), [customersController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/customersController.js#L851-L859)
* **Threat Explanation & Impact:** Updating loyalty settings accepts arbitrary unwhitelisted keys from the request body and permits the point-to-DZD conversion value to be set to zero. When that conversion value is zero, redeeming points during POS sales divides the discount value by zero, writing Not-a-Number or Infinity into customer point balances and the loyalty ledger. Furthermore, the customers controller interpolates the point value directly into SQL query text rather than binding it as a query parameter, and accumulates database setting keys onto a standard object prototype.
* **How to Fix It:** Enforce a strict key allowlist and strictly positive bounds (greater than zero with reasonable upper ceilings) on loyalty settings, accumulate settings into a null-prototype object, and bind the point conversion value as a parameterized placeholder in all customer queries.

---

### MD-05: Stored CSV / Spreadsheet Formula Injection (DDE) in Exports
* **Category:** Client-Side Injection (CSV / Excel Formula Execution)
* **Affected Locations:** [reportsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/reportsController.js#L1392-L1400), [reportsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/reportsController.js#L1509-L1563), [customersController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/customersController.js#L865-L953), [productsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/productsController.js#L93-L165)
* **Threat Explanation & Impact:** The CSV cell formatter in the reports controller emits UTF-8 BOM CSV files formatted for direct opening in Microsoft Excel, including cashier-controlled Storm notes, debt descriptions, and void reasons, without neutralizing cells beginning with equals, plus, minus, at-sign, tab, or carriage return characters. Crafted strings entered by a cashier in POS fields can trigger spreadsheet formula evaluation or external data exfiltration when an administrator opens exported CSV reports.
* **How to Fix It:** Escape any non-numeric text cell starting with formula trigger characters (including after leading whitespace) by prepending a single quote on all CSV and spreadsheet exports, and strip or reject leading formula triggers on name fields.

---

### MD-06: Prototype-Property Validation Bypass Reaching Dynamic SQL Column Sink in Bonus Flags & Cashier Sorting
* **Category:** Input Validation / Dynamic SQL Construction
* **Affected Locations:** [advancesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/advancesController.js#L1672-L1685), [advancesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/advancesController.js#L1711-L1717), [reportsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/reportsController.js#L2034-L2068)
* **Threat Explanation & Impact:** The bonus flag setter validates the user-supplied flag name by indexing a plain JavaScript object without checking own-property ownership. Passing inherited prototype property names such as `toString` or `valueOf` resolves to a truthy built-in function and interpolates native function text directly into a dynamic SQL update query string, causing an unhandled 500 database syntax error. The same prototype lookup flaw exists on ranking sort keys in the reports controller.
* **How to Fix It:** Define allowlist dictionaries using null-prototype objects or Maps and verify own-property membership before using any mapped identifier in SQL construction.

---

### MD-07: Cross-Table Accounting Corruption When Voiding Linked Repayments or Register Ledger Entries
* **Category:** Financial Accounting Integrity
* **Affected Locations:** [advancesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/advancesController.js#L368-L431), [registerLedgerController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/registerLedgerController.js#L150-L193)
* **Threat Explanation & Impact:** Voiding an advance repayment row that was automatically created during a salary payout restores the cashier's advance debt while leaving the deduction active on the salary payment record. Similarly, the register ledger void endpoint blocks voiding salary-linked ledger rows, **but permits directly voiding expense-linked rows and closed-session collection rows**—desynchronizing the register ledger from the expenses table or permanently erasing a closed session's cash from the store ledger.
* **How to Fix It:** Block voiding any advance repayment referenced by an active salary payment (require voiding the salary payment instead), and block direct voiding of expense-linked and session-collection rows in the register ledger controller.

---

### MD-08: Advance Repayment Race Condition & Uncapped Cashier Salary Advances
* **Category:** Concurrency / Financial Controls
* **Affected Locations:** [advancesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/advancesController.js#L20), [advancesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/advancesController.js#L102-L205), [advancesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/advancesController.js#L2134-L2154)
* **Threat Explanation & Impact:** Advance repayment creation does not lock the target user row before reading their outstanding advance balance, allowing concurrent repayment or salary-deduction requests to over-repay and drive advance balances negative. In addition, cashiers can withdraw self-service advances up to the entire physical cash balance of the store with no cap tied to their monthly salary, and manual repayments and staff advances do not record cash movements in the register ledger.
* **How to Fix It:** Lock the target user row inside advance repayment transactions, enforce an admin-configurable monthly advance ceiling per cashier, and integrate physical cash repayments and staff advances with the register ledger.

---

### MD-09: Deactivating Staff Hides Unpaid Advances, Blocks Repayments & Inflates Historical Net Profit
* **Category:** Financial Reporting / Debt Recovery
* **Affected Locations:** [advancesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/advancesController.js#L175-L182), [advancesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/advancesController.js#L276-L337), [advancesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/advancesController.js#L1051), [reportsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/reportsController.js#L106-L208)
* **Threat Explanation & Impact:** Advance lists, repayment endpoints, and payroll queries filter strictly by active user status. Deactivating a departing cashier who owes advance money makes their debt vanish from admin dashboards, blocks recording repayments with a 404 error, and drops their historical salary and advance costs to zero in profit-and-loss reports—artificially inflating net profit.
* **How to Fix It:** Include inactive users and staff in advance views, repayment endpoints, and historical payroll calculations whenever they have unsettled advance balances, sessions, adjustments, or payments in the queried period.

---

### MD-10: Shared Input Validator Bypasses (Infinity, Type Coercion, Scientific Notation, Integer Overflow & Pagination NaN)
* **Category:** Input Validation / 500 DoS
* **Affected Locations:** [validators.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/utils/validators.js#L14-L131), [validators.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/utils/validators.js#L222-L278)
* **Threat Explanation & Impact:** Several shared validators have edge-case bypasses: positive-number parsing accepts Infinity, booleans, single-element arrays, and sub-cent decimals; integer and ID parsers silently truncate trailing characters, misparse small floats in scientific notation (turning `5e-7` into `5`), and allow integers above 32-bit PostgreSQL bounds (crashing database queries with 500 errors); pagination parsing propagates Not-a-Number when limit or offset is non-numeric (500 SQL error) and leaves offset unbounded; date parsing accepts rollover calendar dates like February 30 (500 database error); and required-field checks inspect prototype properties and crash if the request body is null.
* **How to Fix It:** Harden shared validators to require strict primitive types, verify finite and safe-integer bounds, cap 32-bit IDs at 2,147,483,647, guard Not-a-Number and maximum offset bounds in pagination, use strict calendar-valid date checks, and verify own-property presence on non-null objects.

---

### MD-11: Broken SQL Placeholder Replacement in Purchase Search, Unhandled Casts & Unescaped Wildcard Scans
* **Category:** Denial of Service / Query Reliability
* **Affected Locations:** [inventoryQueries.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/services/inventoryQueries.js#L113-L114), [inventoryQueries.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/services/inventoryQueries.js#L241-L245), [customersController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/customersController.js#L334-L484), [reportsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/reportsController.js#L1879-L1884)
* **Threat Explanation & Impact:** Purchase listing search uses single-occurrence string replacement on a filter containing two question-mark placeholders, leaving a literal question mark in the generated SQL that guarantees a 500 syntax error whenever purchase search is used. Elsewhere, unvalidated date, integer, and audit-action enum query parameters are cast directly in SQL (causing 500 errors on invalid input), and case-insensitive substring filters never escape percent or underscore wildcards—which, combined with four correlated lateral subqueries in customer listing, enables expensive full-table CPU scans.
* **How to Fix It:** Replace all placeholder occurrences in purchase search helper functions, validate query dates, integer IDs, and enum values before SQL execution, cap search string lengths and escape SQL wildcard characters, and index or denormalize customer summary metrics instead of running per-row lateral union scans.

---

### MD-12: Supplier Payment & Purchase Order Lifecycle Integrity Gaps
* **Category:** Business Logic / Accounts Payable Integrity
* **Affected Locations:** [suppliersController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/suppliersController.js#L108-L129), [inventoryService.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/services/inventoryService.js#L294-L350)
* **Threat Explanation & Impact:** Supplier payment creation selects the purchase order status under lock **but never checks it**, allowing payments against draft or cancelled purchase orders; ignores supplier return credits when checking overpayments; lacks idempotency key deduplication; silently coerces unknown payment methods to cash; and allows draft purchase edits or cancellations to change suppliers, lower totals below already-paid amounts, or cancel orders that already have recorded payments.
* **How to Fix It:** Restrict purchase-linked payments to ordered, partially received, or received purchase orders, subtract supplier return credits when calculating amounts due, block cancelling or reducing purchase orders below paid amounts, validate payment methods strictly, and require idempotency keys on supplier payments.

---

### MD-13: Unvalidated SIM Stock Transfer Wallets, Bidirectional Lock Deadlocks & Missing Idempotency
* **Category:** Business Logic / Concurrency / Stock Loss
* **Affected Locations:** [stockController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/stockController.js#L31-L89)
* **Threat Explanation & Impact:** SIM stock transfer does not whitelist source and destination wallet types against admin and store or verify that a destination store exists and is active. Because the SIM balances table has no foreign key to stores, transferring SIMs to a mistyped store ID or invalid wallet type strands those SIM cards in an invisible phantom row. Opposing concurrent transfers also lock rows in caller-supplied order (risking deadlocks) and lack idempotency keys.
* **How to Fix It:** Strictly whitelist wallet owner types (admin ID 1 or verified active store), reject self-transfers, acquire row locks on wallet pairs in deterministic canonical order, bound integer quantities, and enforce idempotency keys.

---

### MD-14: Safe-Integer Overflow in Inventory Math & Global Float Parser Precision Drift
* **Category:** Financial Precision / Crash Risk
* **Affected Locations:** [db.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/config/db.js#L20-L24), [inventoryMath.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/utils/inventoryMath.js#L12-L136)
* **Threat Explanation & Impact:** The database configuration globally parses all PostgreSQL exact numeric values into IEEE-754 floating-point numbers and 64-bit bigints into JavaScript numbers, introducing binary floating-point rounding drift in currency arithmetic and breaking inventory math string-decimal parsers if extreme numbers serialize in scientific notation. Meanwhile, intermediate products in line-total, cost-allocation, and weighted-average calculations can exceed JavaScript's maximum safe integer and PostgreSQL column precision limits when large quantities and unit prices are combined.
* **How to Fix It:** Use BigInt scaled integer arithmetic for intermediate inventory and financial calculations, cap per-line and per-document totals within database column bounds, and avoid lossy global float parsing on exact decimal ledger columns.

---

### MD-15: Runtime Schema Alterations Inside Live HTTP Requests, Dropped Constraints, Silent Setting Resets & View Formula Drift
* **Category:** Database Security / Concurrency / Accounting Drift
* **Affected Locations:** [advancesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/advancesController.js#L486-L733), [sessionsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/sessionsController.js#L10-L24), [customersController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/customersController.js#L16-L36), [customerValidationController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/customerValidationController.js#L16-L43), [inventoryService.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/services/inventoryService.js#L542-L551), [registerLedger.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/utils/registerLedger.js#L141-L171)
* **Threat Explanation & Impact:** Six modules execute table creation, column addition, constraint removal, and view replacement lazily during live HTTP requests (even inside active lock windows in the inventory service), requiring excessive DDL privileges on the runtime database user and risking exclusive-lock deadlocks at startup. Worse, the payroll schema initializer drops **all** check constraints on payroll settings, overwrites the app-install commission setting from zero back to 25 on every server restart, and recreates the live session totals view with an outdated expected-cash formula (missing debt repayments, customer return refunds, and sweep exclusions) that disagrees with the register ledger module.
* **How to Fix It:** Move every schema change and view definition into versioned deploy-time migration files, remove runtime DDL, constraint-dropping loops, and setting overwrites from request handlers, and unify live session totals around one canonical formula.

---

### MD-16: Payroll Calculation Flaws (Double Absence Penalties, Mid-Month Bonus Payout, Penalty Floor Bypass & Unreviewed Commissions)
* **Category:** Business Logic / Payroll Integrity
* **Affected Locations:** [advancesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/advancesController.js#L853-L867), [advancesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/advancesController.js#L1018-L1120), [advancesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/advancesController.js#L1463-L1513), [advancesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/advancesController.js#L1900-L1911)
* **Threat Explanation & Impact:** Recording an absence on a prior month without specifying an absence date defaults the date to today, charging both the manual penalty and the automatic missed-day penalty twice; the monthly top-Storm bonus is awarded live mid-month and can be permanently cashed out via salary payment even if another cashier wins the month; extra salary amounts are added after net salary is floored at zero (bypassing unpaid penalties); and new-client commissions pay out on unreviewed zero-purchase customer entries.
* **How to Fix It:** Require absence dates to fall within the target payroll month, finalize top-Storm bonuses only after month-end, fold extra salary amounts into gross pay before applying penalties, and require either admin-verified valid KYC status or a completed purchase before crediting new-client commissions.

---

## Part 4 — Low & Informational Threats

### LO-01: Database Check-Constraint & Non-Production Stack Trace Disclosure in Error Handler
* **Affected Locations:** [errorHandler.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/middleware/errorHandler.js#L51-L59), [errorHandler.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/middleware/errorHandler.js#L113-L117)
* **Threat & Fix:** PostgreSQL check-constraint violations (error code 23514) return the raw database error message (exposing internal table and constraint names) even in production, and running with any environment name other than production leaks full server stack traces and SQL constraint details. Return a generic validation message for check-constraint failures in production and only expose stack traces when the environment is explicitly local development.

### LO-02: Unthrottled Public Database Health Endpoint (`/health`)
* **Affected Locations:** [server.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/server.js#L87), [server.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/server.js#L138-L145)
* **Threat & Fix:** Because the global rate limiter is mounted only under `/api`, `/health` is completely unthrottled while executing a live database query and returning the exact database clock on every hit. Apply rate limiting (or short 1–2 second in-memory response caching) to `/health` and omit internal database timestamps from public responses.

### LO-03: Unaudited Customer Creation/Deletion, Unthrottled Walk-In Check-Ins & Unapplied KYC Corrections
* **Affected Locations:** [customersController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/customersController.js#L803-L841), [customersController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/customersController.js#L865-L896), [customersController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/customersController.js#L955-L963), [customerValidationController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/customerValidationController.js#L368-L395)
* **Threat & Fix:** Permanently deleting a customer writes no audit log record (losing prior data permanently), walk-in check-ins can be spammed without daily deduplication to skew retention analytics, and resolving a KYC correction as applied leaves the customer's KYC validation status marked invalid. Prefer soft-deletion with full audit logging, deduplicate customer check-ins per customer/store/day, and update KYC validation status atomically when resolving corrections.

### LO-04: Swallowed 404 Errors, Missing Catalog Audit Logs, Non-Atomic Idempotency & Stray Route File
* **Affected Locations:** [productsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/productsController.js#L18-L47), [offersController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/offersController.js#L105-L154), [inventoryService.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/services/inventoryService.js#L272-L283), [script.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/routes/script.js)
* **Threat & Fix:** Broad catch blocks in category deletion and permanent offer deletion mask 404 and unexpected database errors as 400/422 responses; offer, category, and brand deletions omit audit logs; purchase creation leaves idempotency key length uncapped and uses non-atomic select-before-insert checks; and `src/routes/script.js` is an invalid-syntax promotional text file sitting inside the routes folder. Catch only foreign-key error code 23503, add audit calls to all catalog mutations, validate idempotency key length and handle unique conflicts cleanly, and delete `src/routes/script.js`.

### LO-05: Timezone Bucketing Drift (`UTC` vs `Africa/Algiers`), Missing Truncate Triggers & Null TOTP Step Edge Case
* **Affected Locations:** [reportsController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/reportsController.js#L445-L451), [advancesController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/advancesController.js#L738-L752), [schema.sql](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/database/schema.sql#L651-L681), [authController.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/controllers/authController.js#L333), [advancesRoutes.js](file:///c:/Users/OOREDOO/Documents/ooredoo-reseller-api/src/routes/advancesRoutes.js#L43-L44)
* **Threat & Fix:** Mixing UTC date helpers with Algeria local time (UTC+1) session dates misbuckets 00:00–01:00 local activity; append-only triggers on audit logs and daily reports omit statement-level truncate protection; two advance routes authorize the admin role even though their handlers reject admins; and the TOTP replay comparison fails closed if a user's last TOTP step column is ever null. Standardize all date boundaries on Algeria local time, add before-truncate protection triggers, align route and controller role lists, and coalesce null TOTP step values to zero during replay verification.

---

## Prioritized Remediation Roadmap

1. **Phase 1 — Immediate (Day 1: Stop Active Credential Leaks & Financial Tampering):**
   * Configure header and body redaction in the HTTP logger (`CT-03`) and untrack `src/logs/ooredoo-api-log.md` (`HI-19`).
   * Enforce strict ownership, store, open-session, and admin RBAC checks on transaction voiding (`CT-01`), session history (`HI-06`), customer returns (`CT-06`), and customer edits (`HI-07`).
   * Fix client IP resolution and network-address cast failures (`CT-04`), bind Docker ports 3001 and 5432 away from public interfaces, and remove or guard destructive scripts (`CT-08`).
   * Block Not-a-Number and Infinity inputs across POS sales, products, and offers (`CT-05`), and replace manual refund rows with session ledger rebuilds when voiding closed-session expenses (`CT-07`).

2. **Phase 2 — Short-Term (Week 1: Harden Auth, Telecom & Cash Concurrency):**
   * Replace the raw `/api/sales/proxy/nbservice` passthrough with an allowlisted, backend-PIN-injected, database-audited telecom service (`CT-02`) and eliminate free-text note parsing in Ooredoo pool reconciliation (`HI-15`).
   * Fix the 59-character dummy hash bug and move password hashing off the main event loop (`HI-01`), enforce high-entropy JWT secrets (`HI-02`), switch refresh cookies away from SameSite None (`HI-03`), revoke sessions on admin user edits (`HI-04`), and disable OTP logging outside local dev (`HI-05`).
   * Add store locks and row-level session locks across session close, card payments, advances, and expenses (`HI-11`, `HI-12`, `HI-13`), and block reserved sweep prefixes (`HI-14`).
   * Upgrade all vulnerable npm packages (`HI-10`), enforce row and decompression limits on spreadsheet uploads (`HI-10`), and enforce 366-day limits on all report endpoints (`HI-18`).

3. **Phase 3 — Medium-Term (Architectural Hardening & Compliance):**
   * Strip wholesale costs/profits and cross-store customer PII from cashier responses (`HI-09`), unify phone KYC validation (`HI-08`), reverse loyalty points on returns (`HI-16`), and enforce actual landed inventory cost in POS discount checks (`HI-17`).
   * Move all runtime schema changes out of controllers into versioned migrations (`MD-15`), upgrade Docker to Node 22 Alpine running as a non-root user with a least-privilege TLS-enabled PostgreSQL connection (`HI-19`), and sanitize CSV exports against formula injection (`MD-05`).
