'use strict';

// Keep the original operation key even after replay data expires. A late
// provider retry must never create a second dispatch.
exports.up = pgm => pgm.sql(`
    CREATE TABLE pos_operations (
      cashier_id integer NOT NULL REFERENCES users(id),
      operation_id uuid NOT NULL,
      kind text NOT NULL CHECK (kind IN ('batch', 'ussd')),
      fingerprint text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz,
      response jsonb,
      PRIMARY KEY (cashier_id, operation_id)
    );
    CREATE INDEX pos_operations_cleanup ON pos_operations(finished_at) WHERE response IS NOT NULL;

    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS phone                         VARCHAR(20),
      ADD COLUMN IF NOT EXISTS phone_verified_at             TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS mfa_sms_required              BOOLEAN       NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS mfa_totp_required             BOOLEAN       NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS totp_secret_enc               TEXT,
      ADD COLUMN IF NOT EXISTS totp_enabled_at               TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS totp_last_step                BIGINT        NOT NULL DEFAULT 0;
    CREATE TABLE IF NOT EXISTS auth_challenges (
      id                BIGSERIAL    PRIMARY KEY,
      token_hash        CHAR(64)     NOT NULL UNIQUE,
      user_id           BIGINT       NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      purpose           VARCHAR(20)  NOT NULL CHECK (purpose IN ('login', 'password_change')),
      stage             VARCHAR(20)  NOT NULL DEFAULT 'sms' CHECK (stage IN ('sms', 'totp', 'totp_enroll', 'ready')),
      sms_code_hash     CHAR(64),
      sms_expires_at    TIMESTAMPTZ,
      sms_sent_at       TIMESTAMPTZ,
      sms_send_count    SMALLINT     NOT NULL DEFAULT 0,
      sms_attempts      SMALLINT     NOT NULL DEFAULT 0,
      totp_attempts     SMALLINT     NOT NULL DEFAULT 0,
      pending_totp_enc  TEXT,
      new_password_hash TEXT,
      ip_address        INET,
      expires_at        TIMESTAMPTZ  NOT NULL,
      consumed_at       TIMESTAMPTZ,
      created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
      need_sms          BOOLEAN      NOT NULL DEFAULT TRUE,
      need_totp         BOOLEAN      NOT NULL DEFAULT TRUE
    );
    CREATE INDEX IF NOT EXISTS idx_auth_challenges_user ON auth_challenges (user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_auth_challenges_expires ON auth_challenges (expires_at);
    ALTER TABLE session_storm_entries
      ADD COLUMN IF NOT EXISTS customer_id               INT           REFERENCES customers(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS loyalty_earned_snapshot   NUMERIC(10,2) DEFAULT 0,
      ADD COLUMN IF NOT EXISTS loyalty_redeemed_snapshot NUMERIC(10,2) DEFAULT 0,
      ADD COLUMN IF NOT EXISTS is_pop_number             BOOLEAN       NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS pop_cycle                 SMALLINT,
      ADD COLUMN IF NOT EXISTS client_type               VARCHAR(10),
      ADD COLUMN IF NOT EXISTS cust_code                 VARCHAR(30),
      ADD COLUMN IF NOT EXISTS offline_sync_id           VARCHAR(100),
      ADD COLUMN IF NOT EXISTS is_sim_swap               BOOLEAN       NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS original_amount           NUMERIC(12,2);
    CREATE TABLE IF NOT EXISTS sim_balances (
      id         SERIAL      PRIMARY KEY,
      owner_type VARCHAR(20) NOT NULL CHECK (owner_type IN ('store', 'cashier', 'admin')),
      owner_id   INT         NOT NULL,
      quantity   INT         NOT NULL DEFAULT 0 CHECK (quantity >= 0),
      CONSTRAINT uq_sim_balances_owner UNIQUE (owner_type, owner_id)
    );
`);

exports.down = () => {
  throw new Error('Preserve operation keys and staff enrollment. Restore a verified snapshot to downgrade.');
};
