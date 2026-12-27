'use strict';

// Dependencies of the staff, KYC, cashier export and payroll route tests.
// Keep this migration additive for existing installations.
exports.up = pgm => pgm.sql(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS work_start_time               VARCHAR(5)    DEFAULT '08:00',
      ADD COLUMN IF NOT EXISTS work_end_time                 VARCHAR(5)    DEFAULT '15:00',
      ADD COLUMN IF NOT EXISTS days_off                      VARCHAR(32)   NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS schedule_effective_from       DATE          DEFAULT (date_trunc('month', (NOW() AT TIME ZONE 'Africa/Algiers')))::DATE,
      ADD COLUMN IF NOT EXISTS app_commission_enabled        BOOLEAN       NOT NULL DEFAULT TRUE,
      ADD COLUMN IF NOT EXISTS looks_bonus_enabled           BOOLEAN       NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS hours_bonus_enabled           BOOLEAN       NOT NULL DEFAULT TRUE,
      ADD COLUMN IF NOT EXISTS insurance_enabled             BOOLEAN       NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS new_client_commission_enabled BOOLEAN       NOT NULL DEFAULT TRUE,
      ADD COLUMN IF NOT EXISTS daily_storm_bonus_enabled     BOOLEAN       NOT NULL DEFAULT TRUE,
      ADD COLUMN IF NOT EXISTS bonus_punctuality             BOOLEAN       NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS bonus_zero_voids              BOOLEAN       NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS bonus_clean_drawer            BOOLEAN       NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS base_salary                   NUMERIC(12,2) NOT NULL DEFAULT 0;

    ALTER TABLE customers
      ADD COLUMN IF NOT EXISTS available_points  NUMERIC(12,2) DEFAULT 0,
      ADD COLUMN IF NOT EXISTS lifetime_points   NUMERIC(12,2) DEFAULT 0,
      ADD COLUMN IF NOT EXISTS referred_by       INT           REFERENCES customers(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS referral_rewarded BOOLEAN       DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS last_purchase_at  TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS is_pop            BOOLEAN       NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS pop_marked_at     TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS pop_cycle         SMALLINT,
      ADD COLUMN IF NOT EXISTS client_type       VARCHAR(10),
      ADD COLUMN IF NOT EXISTS cust_code         VARCHAR(30),
      ADD COLUMN IF NOT EXISTS email             VARCHAR(150),
      ADD COLUMN IF NOT EXISTS status_tier       VARCHAR(20)   NOT NULL DEFAULT 'Regular',
      ADD COLUMN IF NOT EXISTS lifetime_spend    NUMERIC(14,2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS visit_count       INT           NOT NULL DEFAULT 0;


    ALTER TABLE session_sim_sales
      ADD COLUMN IF NOT EXISTS commission_points_snapshot INT           NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS customer_id                INT           REFERENCES customers(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS discount_snapshot          NUMERIC(12,2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS loyalty_earned_snapshot    NUMERIC(10,2) DEFAULT 0,
      ADD COLUMN IF NOT EXISTS loyalty_redeemed_snapshot  NUMERIC(10,2) DEFAULT 0,
      ADD COLUMN IF NOT EXISTS my_ooredoo_app_installed   BOOLEAN       NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS app_commission_snapshot    NUMERIC(12,2) NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS offline_sync_id            VARCHAR(100);

    ALTER TABLE global_pool_state
      ADD COLUMN IF NOT EXISTS action_type   VARCHAR(30),
      ADD COLUMN IF NOT EXISTS manual_amount NUMERIC(12,2),
      ADD COLUMN IF NOT EXISTS is_voided     BOOLEAN     NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS voided_at     TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS voided_by     INT         REFERENCES users(id) ON DELETE SET NULL;

    CREATE TABLE IF NOT EXISTS loyalty_ledger (
      id               SERIAL        PRIMARY KEY,
      customer_id      INT           REFERENCES customers(id) ON DELETE CASCADE,
      points           NUMERIC(12,2) NOT NULL CHECK (points <> 'NaN'::numeric),
      transaction_type VARCHAR(50)   NOT NULL,
      description      TEXT,
      created_at       TIMESTAMPTZ   DEFAULT NOW(),
      store_id         INT           REFERENCES stores(id) ON DELETE SET NULL,
      session_id       INT           REFERENCES cashier_sessions(id) ON DELETE SET NULL,
      reference_type   VARCHAR(30),
      reference_id     INT,
      reward_code      VARCHAR(50),
      created_by       INT           REFERENCES users(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_loyalty_ledger_customer ON loyalty_ledger (customer_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_loyalty_ledger_session  ON loyalty_ledger (session_id);

    CREATE TABLE IF NOT EXISTS customer_visit_checkins (
      id          SERIAL      PRIMARY KEY,
      customer_id INT         NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      store_id    INT         REFERENCES stores(id) ON DELETE SET NULL,
      cashier_id  INT         REFERENCES users(id) ON DELETE SET NULL,
      purpose     VARCHAR(60) NOT NULL DEFAULT 'inquiry',
      note        TEXT,
      visited_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_visit_checkins_customer ON customer_visit_checkins (customer_id, visited_at DESC);

    CREATE TABLE IF NOT EXISTS customer_validations (
      customer_id INT         PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
      status      VARCHAR(10) NOT NULL CHECK (status IN ('valid', 'invalid')),
      review_note TEXT        CHECK (review_note IS NULL OR (length(btrim(review_note)) BETWEEN 1 AND 500)),
      reviewed_by INT         REFERENCES users(id) ON DELETE SET NULL,
      reviewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT validation_note_only_if_invalid CHECK (status = 'invalid' OR review_note IS NULL)
    );

    CREATE TABLE IF NOT EXISTS customer_corrections (
      id           SERIAL      PRIMARY KEY,
      customer_id  INT         NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      submitted_by INT         REFERENCES users(id) ON DELETE SET NULL,
      description  TEXT        NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 1000),
      status       VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied', 'dismissed')),
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      resolved_by  INT         REFERENCES users(id) ON DELETE SET NULL,
      resolved_at  TIMESTAMPTZ,
      CONSTRAINT correction_resolved_fields CHECK (
        (status = 'pending' AND resolved_at IS NULL) OR
        (status <> 'pending' AND resolved_at IS NOT NULL)
      )
    );
    CREATE INDEX IF NOT EXISTS idx_customer_corrections_status ON customer_corrections (status, created_at DESC);

    CREATE TABLE IF NOT EXISTS staff_members (
      id                SERIAL       PRIMARY KEY,
      full_name         VARCHAR(100) NOT NULL,
      phone             VARCHAR(30),
      notes             TEXT,
      is_active         BOOLEAN      NOT NULL DEFAULT TRUE,
      insurance_enabled BOOLEAN      NOT NULL DEFAULT FALSE,
      created_by        INT          REFERENCES users(id) ON DELETE SET NULL,
      created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
      updated_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW()
    );

    ALTER TABLE cashier_advances
      ADD COLUMN IF NOT EXISTS staff_id INT        REFERENCES staff_members(id) ON DELETE RESTRICT,
      ADD COLUMN IF NOT EXISTS month    VARCHAR(7) NOT NULL DEFAULT to_char((NOW() AT TIME ZONE 'Africa/Algiers'), 'YYYY-MM');

    CREATE TABLE IF NOT EXISTS payroll_settings (
      key        VARCHAR(60)   PRIMARY KEY,
      value      NUMERIC(12,2) NOT NULL CHECK (value >= 0 AND value <> 'NaN'::numeric),
      updated_at TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
      updated_by INT           REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS payroll_settings_history (
      id                        SERIAL        PRIMARY KEY,
      effective_from            DATE          NOT NULL,
      sim_commission            NUMERIC(12,2) NOT NULL DEFAULT 50 CHECK (sim_commission >= 0 AND sim_commission <> 'NaN'::numeric),
      app_install_commission    NUMERIC(12,2) NOT NULL DEFAULT 25 CHECK (app_install_commission >= 0 AND app_install_commission <> 'NaN'::numeric),
      new_client_commission     NUMERIC(12,2) NOT NULL DEFAULT 25 CHECK (new_client_commission >= 0 AND new_client_commission <> 'NaN'::numeric),
      daily_storm_threshold     NUMERIC(12,2) NOT NULL DEFAULT 25000 CHECK (daily_storm_threshold >= 0 AND daily_storm_threshold <> 'NaN'::numeric),
      daily_storm_bonus         NUMERIC(12,2) NOT NULL DEFAULT 100 CHECK (daily_storm_bonus >= 0 AND daily_storm_bonus <> 'NaN'::numeric),
      punctuality_daily_bonus   NUMERIC(12,2) NOT NULL DEFAULT 35 CHECK (punctuality_daily_bonus >= 0 AND punctuality_daily_bonus <> 'NaN'::numeric),
      punctuality_grace_minutes NUMERIC(12,2) NOT NULL DEFAULT 15 CHECK (punctuality_grace_minutes >= 0 AND punctuality_grace_minutes <> 'NaN'::numeric),
      looks_bonus               NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (looks_bonus >= 0 AND looks_bonus <> 'NaN'::numeric),
      top_storm_bonus           NUMERIC(12,2) NOT NULL DEFAULT 1000 CHECK (top_storm_bonus >= 0 AND top_storm_bonus <> 'NaN'::numeric),
      absence_day_penalty       NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (absence_day_penalty >= 0 AND absence_day_penalty <> 'NaN'::numeric),
      insurance_amount          NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (insurance_amount >= 0 AND insurance_amount <> 'NaN'::numeric),
      created_by                INT           REFERENCES users(id) ON DELETE SET NULL,
      created_at                TIMESTAMPTZ   NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_payroll_settings_history_eff
      ON payroll_settings_history (effective_from DESC, id DESC);

    CREATE TABLE IF NOT EXISTS cashier_salary_history (
      id             SERIAL        PRIMARY KEY,
      cashier_id     INT           REFERENCES users(id) ON DELETE CASCADE,
      staff_id       INT           REFERENCES staff_members(id) ON DELETE CASCADE,
      base_salary    NUMERIC(12,2) NOT NULL CHECK (base_salary >= 0 AND base_salary <> 'NaN'::numeric),
      effective_from DATE          NOT NULL,
      created_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
      created_by     INT           REFERENCES users(id) ON DELETE SET NULL,
      CONSTRAINT csh_one_payee CHECK (num_nonnulls(cashier_id, staff_id) = 1)
    );
    CREATE INDEX IF NOT EXISTS idx_csh_cashier_eff ON cashier_salary_history (cashier_id, effective_from DESC);
    CREATE INDEX IF NOT EXISTS idx_csh_staff_eff   ON cashier_salary_history (staff_id, effective_from DESC);

    CREATE TABLE IF NOT EXISTS salary_adjustments (
      id           SERIAL        PRIMARY KEY,
      cashier_id   INT           REFERENCES users(id) ON DELETE CASCADE,
      staff_id     INT           REFERENCES staff_members(id) ON DELETE CASCADE,
      month        VARCHAR(7)    NOT NULL CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
      kind         VARCHAR(20)   NOT NULL CHECK (kind IN ('absence', 'bonus', 'penalty', 'day_off')),
      days         NUMERIC(5,2)  NOT NULL DEFAULT 0 CHECK (days >= 0 AND days <= 31 AND days <> 'NaN'::numeric),
      absence_date DATE,
      amount       NUMERIC(12,2) NOT NULL CHECK (amount >= 0 AND amount <> 'NaN'::numeric),
      note         VARCHAR(500),
      is_voided    BOOLEAN       NOT NULL DEFAULT FALSE,
      voided_at    TIMESTAMPTZ,
      voided_by    INT           REFERENCES users(id) ON DELETE SET NULL,
      void_reason  VARCHAR(500),
      created_by   INT           NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      created_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
      CONSTRAINT sa_one_payee CHECK (num_nonnulls(cashier_id, staff_id) = 1)
    );
    CREATE INDEX IF NOT EXISTS idx_salary_adjustments_month ON salary_adjustments (month) WHERE is_voided = FALSE;

    CREATE TABLE IF NOT EXISTS salary_payments (
      id               SERIAL        PRIMARY KEY,
      cashier_id       INT           REFERENCES users(id) ON DELETE RESTRICT,
      staff_id         INT           REFERENCES staff_members(id) ON DELETE RESTRICT,
      store_id         INT           REFERENCES stores(id) ON DELETE RESTRICT,
      month            VARCHAR(7)    NOT NULL CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
      amount           NUMERIC(12,2) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'::numeric),
      advance_deducted NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (advance_deducted >= 0 AND advance_deducted <> 'NaN'::numeric),
      extra_amount     NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (extra_amount >= 0 AND extra_amount <> 'NaN'::numeric),
      insurance_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (insurance_amount >= 0 AND insurance_amount <> 'NaN'::numeric),
      note             VARCHAR(500),
      ledger_id        INT           REFERENCES register_ledger(id) ON DELETE RESTRICT,
      repayment_id     INT           REFERENCES cashier_advances(id) ON DELETE RESTRICT,
      is_voided        BOOLEAN       NOT NULL DEFAULT FALSE,
      voided_at        TIMESTAMPTZ,
      voided_by        INT           REFERENCES users(id) ON DELETE RESTRICT,
      void_reason      VARCHAR(500),
      created_by       INT           NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      created_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
      CONSTRAINT sp_one_payee CHECK (num_nonnulls(cashier_id, staff_id) = 1)
    );
    CREATE INDEX IF NOT EXISTS idx_salary_payments_month ON salary_payments (month) WHERE is_voided = FALSE;

    -- 4h. session_card_payments & session_debt_repayments
    CREATE TABLE IF NOT EXISTS session_card_payments (
      id          SERIAL        PRIMARY KEY,
      session_id  INT           NOT NULL REFERENCES cashier_sessions(id) ON DELETE RESTRICT,
      amount      NUMERIC(12,2) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'::numeric),
      note        TEXT,
      is_voided   BOOLEAN       NOT NULL DEFAULT FALSE,
      voided_at   TIMESTAMPTZ,
      voided_by   INT           REFERENCES users(id) ON DELETE SET NULL,
      void_reason TEXT,
      entered_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
      created_by  INT           NOT NULL REFERENCES users(id) ON DELETE RESTRICT
    );
    CREATE INDEX IF NOT EXISTS idx_card_payments_session ON session_card_payments (session_id) WHERE is_voided = FALSE;

    CREATE TABLE IF NOT EXISTS session_debt_repayments (
      id          BIGSERIAL     PRIMARY KEY,
      session_id  INT           NOT NULL REFERENCES cashier_sessions(id) ON DELETE RESTRICT,
      customer_id INT           NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
      amount      NUMERIC(12,2) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'::numeric),
      description TEXT,
      entered_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
      is_voided   BOOLEAN       NOT NULL DEFAULT FALSE,
      voided_at   TIMESTAMPTZ,
      voided_by   INT           REFERENCES users(id) ON DELETE SET NULL,
      void_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_debt_repayments_session  ON session_debt_repayments (session_id) WHERE is_voided = FALSE;
    CREATE INDEX IF NOT EXISTS idx_debt_repayments_customer ON session_debt_repayments (customer_id) WHERE is_voided = FALSE;
`);
exports.down = () => { throw new Error('Restore a verified backup to revert staff reporting data.'); };
