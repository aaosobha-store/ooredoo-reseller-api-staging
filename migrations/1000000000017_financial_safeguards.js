'use strict';

// NOT VALID preserves historical rows for an operator-reviewed repair while
// enforcing these constraints on every new insert/update immediately.
exports.up = pgm => pgm.sql(`
  DO $$ DECLARE c record; BEGIN
    FOR c IN SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema='public' AND data_type IN ('numeric','integer','bigint')
        AND table_name IN ('cashier_sessions','session_sim_sales','session_storm_entries',
          'session_accessory_sales','session_debts','session_debt_repayments',
          'register_expenses','cashier_advances','session_card_payments','supplier_payments')
        AND column_name IN ('amount','opening_cash','closing_cash','discount_snapshot',
          'selling_price_snapshot','real_price_snapshot','price_snapshot',
          'loyalty_earned_snapshot','loyalty_redeemed_snapshot')
    LOOP
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I CHECK (%I >= 0 AND %I <= 9999999999.99) NOT VALID',
        c.table_name, 'finite_' || c.column_name, c.column_name, c.column_name);
    END LOOP;
  END $$;
  ALTER TABLE pos_operations DROP CONSTRAINT pos_operations_kind_check;
  ALTER TABLE pos_operations ADD CONSTRAINT pos_operations_kind_check
    CHECK (kind IN ('batch','ussd','debt','debt-repayment','expense','advance',
                   'advance-repayment','card-payment','supplier-payment','salary-payment'));
`);

exports.down = pgm => pgm.sql(`
  DO $$ DECLARE c record; BEGIN
    FOR c IN SELECT conrelid::regclass AS tbl, conname FROM pg_constraint
      WHERE connamespace='public'::regnamespace AND conname LIKE 'finite_%'
    LOOP EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', c.tbl, c.conname); END LOOP;
  END $$;
  -- Existing operation receipts must remain readable after rollback.
`);
