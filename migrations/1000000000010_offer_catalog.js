'use strict';

exports.up = pgm => pgm.sql(`
  ALTER TABLE offers
    ADD COLUMN IF NOT EXISTS commission_points INTEGER NOT NULL DEFAULT 0 CHECK (commission_points >= 0);

  DO $migration$
  BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM pg_attribute
      WHERE attrelid = 'offers'::regclass AND attname = 'loyalty_points' AND NOT attisdropped
    ) THEN
      ALTER TABLE offers ADD COLUMN loyalty_points NUMERIC(12, 2) NOT NULL DEFAULT 0
        CHECK (loyalty_points >= 0);
      IF EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid = 'offers'::regclass AND attname = 'points' AND NOT attisdropped
      ) THEN
        UPDATE offers SET loyalty_points = points;
      END IF;
    END IF;
  END
  $migration$;
`);

exports.down = false;
