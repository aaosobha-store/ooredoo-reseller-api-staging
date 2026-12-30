'use strict';
exports.up = pgm => pgm.sql(`
  ALTER TABLE cashier_sessions ADD COLUMN IF NOT EXISTS shift_mode VARCHAR(20) NOT NULL DEFAULT 'regular';
  ALTER TABLE cashier_sessions ADD COLUMN IF NOT EXISTS covered_cashier_id INT REFERENCES users(id) ON DELETE SET NULL;
  ALTER TABLE cashier_sessions ADD COLUMN IF NOT EXISTS shift_start_override VARCHAR(5);
  ALTER TABLE cashier_sessions DROP CONSTRAINT IF EXISTS one_session_per_cashier_per_day;
  CREATE UNIQUE INDEX IF NOT EXISTS uq_cashier_sessions_one_open
    ON cashier_sessions(cashier_id) WHERE status='open'::public.session_status;
`);
exports.down = () => {}; // Preserve session history and shift metadata on rollback.
