'use strict';
exports.up = pgm => pgm.sql(`
  ALTER TABLE pos_operations ADD COLUMN session_id integer REFERENCES cashier_sessions(id);
  CREATE TABLE pending_recharges (
    id uuid PRIMARY KEY,
    store_id integer NOT NULL REFERENCES stores(id),
    cashier_id integer NOT NULL REFERENCES users(id),
    session_id integer NOT NULL REFERENCES cashier_sessions(id),
    amount numeric(12,2) NOT NULL CHECK(amount > 0 AND amount <= 9999999999.99),
    target_number text,
    provider_reference text,
    service_code text NOT NULL,
    confirmed_at timestamptz NOT NULL DEFAULT now(),
    recorded_at timestamptz,
    checkout_operation_id uuid
  );
  CREATE INDEX pending_recharges_session ON pending_recharges(session_id) WHERE recorded_at IS NULL;
  ALTER TABLE pending_recharges ENABLE ROW LEVEL SECURITY;
  ALTER TABLE pending_recharges FORCE ROW LEVEL SECURITY;
  CREATE POLICY pending_recharges_scope ON pending_recharges USING (
    (current_setting('app.store_scope',true)='global' AND current_setting('app.current_user_role',true)='admin') OR
    (store_id=NULLIF(current_setting('app.current_store_id',true),'')::integer AND
     (current_setting('app.current_user_role',true)='admin' OR cashier_id=NULLIF(current_setting('app.current_user_id',true),'')::integer))
  );
`);
exports.down = pgm => pgm.sql('DROP TABLE pending_recharges; ALTER TABLE pos_operations DROP COLUMN session_id;');
