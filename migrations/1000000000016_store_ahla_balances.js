'use strict';

exports.up = pgm => pgm.sql(`
  ALTER TABLE stores ADD COLUMN ahla_revision INTEGER NOT NULL DEFAULT 1;
  CREATE TABLE store_ahla_balances (
    id BIGSERIAL PRIMARY KEY,
    store_id INTEGER NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
    credential_revision INTEGER NOT NULL,
    balance NUMERIC(14,2) NOT NULL CHECK (balance >= 0 AND balance <> 'NaN'::numeric),
    bonus NUMERIC(14,2) NOT NULL CHECK (bonus >= 0 AND bonus <> 'NaN'::numeric),
    points NUMERIC(14,2) NOT NULL CHECK (points >= 0 AND points <> 'NaN'::numeric),
    observed_at TIMESTAMPTZ NOT NULL,
    created_by INTEGER REFERENCES users(id) ON DELETE RESTRICT
  );
  CREATE INDEX store_ahla_balances_history ON store_ahla_balances(store_id,credential_revision,observed_at,id);
  ALTER TABLE store_ahla_balances ENABLE ROW LEVEL SECURITY;
  CREATE POLICY store_ahla_balance_scope ON store_ahla_balances
    USING (app_store_matches(store_id)) WITH CHECK (app_store_matches(store_id));
`);
exports.down = false;
