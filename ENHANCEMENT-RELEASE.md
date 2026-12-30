# Enhancement release notes

This change targets `render-staging-plan` and the matching client staging `main`. At review time the server branch was 21 commits ahead of `origin/main`, with no divergent commits. No remote merge, push or deployment was performed.

## Release order

1. Rotate the exposed dealer PIN and Ooredoo password, make both staging repositories private and arrange a reviewed Git-history cleanup. The working-tree provider log is replaced with a notice and future logs are ignored; this does not remove historical copies.
2. Take a verified backup. Rehearse migrations and the matching application versions on an isolated restored copy of production. This implementation was tested with synthetic local data, not a production copy.
3. Run `node scripts/check-financial-data.js` using the approved connection configuration. It is read-only and prints counts, never customer details or amounts. Review and repair any historical invalid rows separately. Migration 17 adds `NOT VALID` checks: new writes are protected, old rows are not silently rewritten.
4. Apply migrations 17–20 using the migration role. Reapply `scripts/runtime-grants.sql` so the restricted application role can use `pending_recharges`. Keep the application role without DDL, superuser or RLS-bypass rights.
5. Release the matching backend and frontend together. Money endpoints now require an `Idempotency-Key`; old terminals must refresh. Keep the pending-operation receipts when rolling back. Do not drop pending recharge records or their operation keys.
6. Verify head-office, selected-store administrator and cashier navigation. Store finance, discounts and correction alerts remain restricted; their unsupported controls/polling are hidden. This change does not broaden store permissions.

## Authentication and hosting

Access tokens now stay only in memory, refreshed through the HttpOnly cookie. Shared-terminal operator-version checks and logout revocation are retained.

HTTPS cross-site refresh cookies (`SameSite=None`) use `Partitioned` so modern browsers can retain the session under the frontend's top-level site without enabling third-party tracking cookies. Login/refresh clears the legacy unpartitioned cookie; logout clears both variants. Same-site strict/lax settings and local HTTP development keep their existing policy.

The client emits a blocking `Content-Security-Policy` in `dist/_headers`; configure equivalent headers when using a host that does not read this file. Build with the approved API origin. Checkout, receipt printing and direct Head Office navigation were tested in Chrome with these headers and synthetic APIs.

The server supports `REFRESH_COOKIE_SAME_SITE=none|lax|strict`. It retains `none` for existing cross-site deployments. After the client/API share the same site, set `strict` (or `lax` where a required navigation flow needs it) and verify login/MFA/refresh/logout before release. Do not set this blindly on separate hosting domains. Proxy HTTPS detection uses Express's configured trust setting; Render already specifies one proxy hop. Confirm that value against the actual proxy chain; never use an unrestricted proxy trust setting.

## Money and recharge recovery

The same operation UUID survives uncertain network failures. Recover its status before recording another transaction. A completed recharge is saved server-side and listed for the owning cashier and authorized administrators; checkout consumes it atomically, verifies its amount/store/shift and prevents reuse.

An unconfirmed provider call blocks shift closing and requires operational reconciliation. Do not clear database operation records merely to bypass this block. Confirm the outcome with Ooredoo, then arrange an audited reconciliation. Real Ooredoo traffic was not used during tests.

## Backups and restore

Daily production backups and retention must be configured and verified in the actual database host; local tests cannot establish that they exist. Use the host's backup/snapshot capability or a scheduled `pg_dump --format=custom` with credentials provided through a protected environment or `.pgpass`, never command-line passwords. Encrypt backup storage, restrict access, keep a separate copy and alert on failed/missing daily backups.

Rehearse `pg_restore --exit-on-error --no-owner --no-privileges` into a newly created isolated database. Verify migration history, table counts, store memberships, inventory and financial reconciliation, then exercise login and one synthetic checkout. Never restore over production as a test. Keep an approved recovery procedure identifying the target, backup time, expected data loss and rollback owner.

Reset/clear scripts refuse production, remote hosts, ambiguous `DATABASE_URL` configuration and databases not named `ooredoo_test*`/`ooredoo_dev*`. They require `NODE_ENV=test|development`, `--confirm-reset` and `CONFIRM_DATABASE_RESET` equal to `DB_NAME`. Seed/reset requires an explicit password of at least 12 characters. Destructive scripts and provider logs are excluded from the runtime image.

## Remaining operational validation

- Production backup schedule, restore point and credential rotation.
- History cleanup and repository visibility.
- Production-copy migration rehearsal and the actual branch promotion/deployment.
- Same-site domain rollout and stricter cookie setting.
- Real-provider recharge variants and a 30-minute multi-terminal staging soak.
- Full application-wide visual/accessibility audit and any broader controller decomposition beyond the focused cleanup.
