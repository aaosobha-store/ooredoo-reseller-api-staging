'use strict';

exports.up = pgm => pgm.sql(`
  ALTER TABLE users ADD COLUMN is_superuser BOOLEAN NOT NULL DEFAULT FALSE;
  ALTER TABLE users ADD COLUMN membership_version INTEGER NOT NULL DEFAULT 1;
  UPDATE users SET is_superuser = TRUE WHERE role = 'admin' AND store_id IS NULL;

  CREATE TABLE user_store_memberships (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    store_id INTEGER NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
    role TEXT NOT NULL CHECK (role IN ('admin', 'cashier')),
    PRIMARY KEY (user_id, store_id)
  );
  CREATE INDEX user_store_memberships_by_store ON user_store_memberships (store_id, user_id);
  INSERT INTO user_store_memberships (user_id, store_id, role)
    SELECT id, store_id, role::text FROM users WHERE store_id IS NOT NULL;
  UPDATE users SET mfa_totp_required = TRUE WHERE role = 'admin';

  ALTER TABLE pos_operations ADD COLUMN store_id INTEGER REFERENCES stores(id) ON DELETE RESTRICT;

  CREATE FUNCTION app_store_matches(candidate integer) RETURNS boolean
  LANGUAGE sql STABLE AS $$
    SELECT COALESCE(current_setting('app.store_scope', TRUE), '') <> 'member'
      OR candidate = NULLIF(current_setting('app.current_store_id', TRUE), '')::integer
  $$;

  CREATE POLICY member_store_sessions ON cashier_sessions AS RESTRICTIVE
    USING (app_store_matches(store_id)) WITH CHECK (app_store_matches(store_id));
  CREATE POLICY member_store_sim_sales ON session_sim_sales AS RESTRICTIVE
    USING (EXISTS (SELECT 1 FROM cashier_sessions s WHERE s.id = session_id AND app_store_matches(s.store_id)));
  CREATE POLICY member_store_storm_sales ON session_storm_entries AS RESTRICTIVE
    USING (EXISTS (SELECT 1 FROM cashier_sessions s WHERE s.id = session_id AND app_store_matches(s.store_id)));
  CREATE POLICY member_store_accessory_sales ON session_accessory_sales AS RESTRICTIVE
    USING (EXISTS (SELECT 1 FROM cashier_sessions s WHERE s.id = session_id AND app_store_matches(s.store_id)));
  CREATE POLICY member_store_debts ON session_debts AS RESTRICTIVE
    USING (EXISTS (SELECT 1 FROM cashier_sessions s WHERE s.id = session_id AND app_store_matches(s.store_id)));
  CREATE POLICY member_store_sim_assignments ON sim_stock_assignments AS RESTRICTIVE
    USING (EXISTS (SELECT 1 FROM cashier_sessions s WHERE s.id = session_id AND app_store_matches(s.store_id)));
`);

exports.down = false;
