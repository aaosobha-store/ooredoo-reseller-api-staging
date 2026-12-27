-- Run after migrations. Provision the login and password separately.
DO $roles$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='pos_runtime') THEN
    CREATE ROLE pos_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END
$roles$;
GRANT USAGE ON SCHEMA public TO pos_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO pos_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO pos_runtime;
REVOKE ALL ON pgmigrations FROM pos_runtime;
REVOKE UPDATE, DELETE ON audit_logs, stock_movements, product_imports, loyalty_ledger, store_ahla_balances FROM pos_runtime;
