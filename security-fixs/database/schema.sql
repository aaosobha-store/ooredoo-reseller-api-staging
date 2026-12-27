-- =============================================================================
-- OOREDOO RESELLER — INVENTORY & SALES MANAGEMENT SYSTEM
-- Database Schema v2.0 (Security & Schema Hardened)  |  PostgreSQL 15+
-- Stores: AAO Sobha (store 1) | Kiosque Ain Meraine (store 2)
-- All monetary values in Algerian Dinar (DZD)
-- Covers: CT-02, CT-05, CT-06, HI-12, HI-14, HI-15, HI-19, MD-02, MD-15, LO-05
-- =============================================================================

-- =============================================================================
-- EXTENSIONS
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";  -- gen_random_uuid(), crypt()
CREATE EXTENSION IF NOT EXISTS "pg_trgm";   -- trigram indexes for name search

-- =============================================================================
-- ENUM TYPES
-- =============================================================================

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'user_role') THEN
        CREATE TYPE user_role AS ENUM ('admin', 'cashier');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'session_status') THEN
        CREATE TYPE session_status AS ENUM ('open', 'closed');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'sim_card_status') THEN
        CREATE TYPE sim_card_status AS ENUM ('available', 'sold', 'voided');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'audit_action') THEN
        CREATE TYPE audit_action AS ENUM (
            'INSERT',
            'UPDATE',
            'DELETE',
            'LOGIN',
            'LOGOUT',
            'VOID',
            'SESSION_OPEN',
            'SESSION_CLOSE',
            'REPORT_GENERATE',
            'STOCK_ASSIGN',
            'DEBT_REPAYMENT'
        );
    END IF;
END$$;

ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'DEBT_REPAYMENT';

-- =============================================================================
-- SEQUENCES FOR DOCUMENT NUMBERS
-- =============================================================================

CREATE SEQUENCE IF NOT EXISTS adjustment_number_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS customer_return_number_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS goods_receipt_number_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS purchase_number_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS supplier_return_number_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS transfer_number_seq START WITH 1 INCREMENT BY 1;

-- =============================================================================
-- STORES
-- =============================================================================

CREATE TABLE IF NOT EXISTS stores (
    id          SERIAL          PRIMARY KEY,
    name        VARCHAR(100)    NOT NULL UNIQUE,
    location    VARCHAR(200),
    is_active   BOOLEAN         NOT NULL DEFAULT TRUE,
    created_at  TIMESTAMPTZ     NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE  stores      IS 'Physical store locations.';
COMMENT ON COLUMN stores.name IS 'Display name, e.g. "AAO Sobha", "Kiosque Ain Meraine".';

INSERT INTO stores (name, location) VALUES
    ('AAO Sobha',           'Sobha, Algeria'),
    ('Kiosque Ain Meraine', 'Ain Meraine, Algeria')
ON CONFLICT (name) DO NOTHING;

-- =============================================================================
-- USERS  (cashiers + admin, including MFA, schedule & payroll columns)
-- =============================================================================

CREATE TABLE IF NOT EXISTS users (
    id                            SERIAL          PRIMARY KEY,
    username                      VARCHAR(50)     NOT NULL UNIQUE,
    password_hash                 VARCHAR(255)    NOT NULL,   -- bcrypt, cost factor >= 12
    full_name                     VARCHAR(100)    NOT NULL,
    role                          user_role       NOT NULL DEFAULT 'cashier',
    store_id                      INT             REFERENCES stores(id) ON DELETE RESTRICT,
    is_active                     BOOLEAN         NOT NULL DEFAULT TRUE,

    -- Phone & Multi-Factor Authentication
    phone                         VARCHAR(20),
    phone_verified_at             TIMESTAMPTZ,
    mfa_sms_required              BOOLEAN         NOT NULL DEFAULT FALSE,
    mfa_totp_required             BOOLEAN         NOT NULL DEFAULT FALSE,
    totp_secret_enc               TEXT,
    totp_enabled_at               TIMESTAMPTZ,
    totp_last_step                BIGINT          NOT NULL DEFAULT 0,

    -- Shift schedule & compensation / bonus flags
    work_start_time               VARCHAR(5)      DEFAULT '08:00',
    work_end_time                 VARCHAR(5)      DEFAULT '15:00',
    days_off                      VARCHAR(32)     NOT NULL DEFAULT '',
    schedule_effective_from       DATE            DEFAULT (date_trunc('month', (NOW() AT TIME ZONE 'Africa/Algiers')))::DATE,
    app_commission_enabled        BOOLEAN         NOT NULL DEFAULT TRUE,
    looks_bonus_enabled           BOOLEAN         NOT NULL DEFAULT FALSE,
    hours_bonus_enabled           BOOLEAN         NOT NULL DEFAULT TRUE,
    insurance_enabled             BOOLEAN         NOT NULL DEFAULT FALSE,
    new_client_commission_enabled BOOLEAN         NOT NULL DEFAULT TRUE,
    daily_storm_bonus_enabled     BOOLEAN         NOT NULL DEFAULT TRUE,
    bonus_punctuality             BOOLEAN         NOT NULL DEFAULT FALSE,
    bonus_zero_voids              BOOLEAN         NOT NULL DEFAULT FALSE,
    bonus_clean_drawer            BOOLEAN         NOT NULL DEFAULT FALSE,
    base_salary                   NUMERIC(12, 2)  NOT NULL DEFAULT 0,

    created_at                    TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    updated_at                    TIMESTAMPTZ     NOT NULL DEFAULT NOW(),

    CONSTRAINT cashier_requires_store CHECK (role = 'admin' OR store_id IS NOT NULL),
    CONSTRAINT chk_users_base_salary_not_nan CHECK (base_salary >= 0 AND base_salary <> 'NaN'::numeric)
);

COMMENT ON TABLE  users               IS 'System users: admin(s) + store cashiers.';
COMMENT ON COLUMN users.password_hash IS 'bcrypt hash (cost >= 12). Never store plaintext.';
COMMENT ON COLUMN users.store_id      IS 'NULL for admin. Required for cashiers.';

CREATE UNIQUE INDEX IF NOT EXISTS users_phone_unique ON users (phone) WHERE phone IS NOT NULL;

-- =============================================================================
-- REFRESH TOKENS & MFA AUTH CHALLENGES & APP SETTINGS
-- =============================================================================

CREATE TABLE IF NOT EXISTS refresh_tokens (
    id          SERIAL          PRIMARY KEY,
    user_id     INT             NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash  VARCHAR(255)    NOT NULL UNIQUE,   -- SHA-256 of the raw token
    issued_at   TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    expires_at  TIMESTAMPTZ     NOT NULL,
    is_revoked  BOOLEAN         NOT NULL DEFAULT FALSE,
    revoked_at  TIMESTAMPTZ,
    ip_address  INET
);

CREATE TABLE IF NOT EXISTS auth_challenges (
    id                BIGSERIAL     PRIMARY KEY,
    token_hash        CHAR(64)      NOT NULL UNIQUE,
    user_id           BIGINT        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    purpose           VARCHAR(20)   NOT NULL CHECK (purpose IN ('login', 'password_change')),
    stage             VARCHAR(20)   NOT NULL DEFAULT 'sms' CHECK (stage IN ('sms', 'totp', 'totp_enroll', 'ready')),
    sms_code_hash     CHAR(64),
    sms_expires_at    TIMESTAMPTZ,
    sms_sent_at       TIMESTAMPTZ,
    sms_send_count    SMALLINT      NOT NULL DEFAULT 0,
    sms_attempts      SMALLINT      NOT NULL DEFAULT 0,
    totp_attempts     SMALLINT      NOT NULL DEFAULT 0,
    pending_totp_enc  TEXT,
    new_password_hash TEXT,
    ip_address        INET,
    expires_at        TIMESTAMPTZ   NOT NULL,
    consumed_at       TIMESTAMPTZ,
    created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    need_sms          BOOLEAN       NOT NULL DEFAULT TRUE,
    need_totp         BOOLEAN       NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS app_settings (
    key         VARCHAR(80)     PRIMARY KEY,
    value       JSONB           NOT NULL,
    updated_at  TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    updated_by  INT             REFERENCES users(id) ON DELETE SET NULL
);

-- =============================================================================
-- OFFER CATEGORIES & OFFERS (CT-05 NaN checks)
-- =============================================================================

CREATE TABLE IF NOT EXISTS offer_categories (
    id          SERIAL          PRIMARY KEY,
    name        VARCHAR(50)     NOT NULL UNIQUE,
    sort_order  INT             NOT NULL DEFAULT 0,
    is_active   BOOLEAN         NOT NULL DEFAULT TRUE,
    created_at  TIMESTAMPTZ     NOT NULL DEFAULT NOW()
);

INSERT INTO offer_categories (name, sort_order) VALUES
    ('Gold',             1),
    ('N''yooz',          2),
    ('Dima Ooredoo',     3),
    ('Ooredoo',          4),
    ('Ooredoo POP',      5),
    ('Ooredoo Internet', 6)
ON CONFLICT (name) DO NOTHING;

CREATE TABLE IF NOT EXISTS offers (
    id                  SERIAL          PRIMARY KEY,
    name                VARCHAR(100)    NOT NULL,
    category_id         INT             NOT NULL REFERENCES offer_categories(id) ON DELETE RESTRICT,
    real_price          NUMERIC(12, 2)  NOT NULL CHECK (real_price >= 0),
    selling_price       NUMERIC(12, 2)  NOT NULL CHECK (selling_price >= 0),
    commission_points   INT             NOT NULL DEFAULT 0 CHECK (commission_points >= 0),
    loyalty_points      NUMERIC(10, 2)  DEFAULT 0 CHECK (loyalty_points IS NULL OR (loyalty_points >= 0 AND loyalty_points <> 'NaN'::numeric)),
    commission_amount   NUMERIC(12, 2)  NOT NULL DEFAULT 0 CHECK (commission_amount >= 0),
    low_stock_threshold INT             NOT NULL DEFAULT 5 CHECK (low_stock_threshold >= 0),
    is_active           BOOLEAN         NOT NULL DEFAULT TRUE,
    sort_order          INT             NOT NULL DEFAULT 0,
    created_at          TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ     NOT NULL DEFAULT NOW(),

    CONSTRAINT chk_offers_real_price_not_nan        CHECK (real_price <> 'NaN'::numeric),
    CONSTRAINT chk_offers_selling_price_not_nan     CHECK (selling_price <> 'NaN'::numeric),
    CONSTRAINT chk_offers_commission_points_not_nan CHECK (commission_points::numeric <> 'NaN'::numeric),
    CONSTRAINT chk_offers_commission_amount_not_nan CHECK (commission_amount <> 'NaN'::numeric)
);

-- =============================================================================
-- PRODUCT CATEGORIES, BRANDS & PRODUCTS (CT-05 NaN checks)
-- =============================================================================

CREATE TABLE IF NOT EXISTS product_categories (
    id          SERIAL          PRIMARY KEY,
    name        VARCHAR(50)     NOT NULL UNIQUE,
    sort_order  INT             NOT NULL DEFAULT 0,
    parent_id   INT             REFERENCES product_categories(id) ON DELETE RESTRICT,
    is_active   BOOLEAN         NOT NULL DEFAULT TRUE,
    created_at  TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    CONSTRAINT product_categories_not_self_parent CHECK (parent_id IS NULL OR parent_id <> id)
);

INSERT INTO product_categories (name, sort_order) VALUES
    ('Phones',       1),
    ('PC Laptops',   2),
    ('PC Desktops',  3),
    ('Accessories',  4)
ON CONFLICT (name) DO NOTHING;

CREATE TABLE IF NOT EXISTS brands (
    id          SERIAL          PRIMARY KEY,
    name        VARCHAR(100)    NOT NULL UNIQUE CHECK (length(btrim(name)) > 0),
    is_active   BOOLEAN         NOT NULL DEFAULT TRUE,
    created_at  TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ     NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS products (
    id                       SERIAL          PRIMARY KEY,
    name                     VARCHAR(200)    NOT NULL,
    sku                      VARCHAR(64)     NOT NULL UNIQUE CHECK (length(btrim(sku)) > 0),
    barcode                  VARCHAR(100),
    description              TEXT,
    category_id              INT             NOT NULL REFERENCES product_categories(id) ON DELETE RESTRICT,
    brand_id                 INT             REFERENCES brands(id) ON DELETE SET NULL,
    model                    VARCHAR(100),
    unit                     VARCHAR(20)     NOT NULL DEFAULT 'piece',
    price                    NUMERIC(12, 2)  NOT NULL CHECK (price >= 0),
    real_price               NUMERIC(12, 2)  NOT NULL CHECK (real_price >= 0),
    commission_amount        NUMERIC(12, 2)  NOT NULL DEFAULT 0 CHECK (commission_amount >= 0),
    loyalty_points           NUMERIC(10, 2)  DEFAULT 0 CHECK (loyalty_points IS NULL OR (loyalty_points >= 0 AND loyalty_points <> 'NaN'::numeric)),
    tax_rate                 NUMERIC(5, 2)   NOT NULL DEFAULT 0 CHECK (tax_rate >= 0 AND tax_rate <= 100 AND tax_rate <> 'NaN'::numeric),
    low_stock_threshold      INT             DEFAULT 5,
    reorder_level            INT             CHECK (reorder_level IS NULL OR reorder_level >= 0),
    stock_quantity           INT             DEFAULT 0,
    track_serial             BOOLEAN         NOT NULL DEFAULT FALSE,
    warranty_duration_months INT             NOT NULL DEFAULT 0 CHECK (warranty_duration_months >= 0 AND warranty_duration_months <= 120),
    parent_product_id        INT             REFERENCES products(id) ON DELETE SET NULL,
    variant_attributes       JSONB           NOT NULL DEFAULT '{}'::jsonb,
    avg_cost                 NUMERIC(14, 4)  NOT NULL DEFAULT 0 CHECK (avg_cost >= 0),
    last_purchase_price      NUMERIC(14, 2)  CHECK (last_purchase_price IS NULL OR (last_purchase_price >= 0 AND last_purchase_price <> 'NaN'::numeric)),
    is_active                BOOLEAN         NOT NULL DEFAULT TRUE,
    sort_order               INT             NOT NULL DEFAULT 0,
    created_at               TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    updated_at               TIMESTAMPTZ     NOT NULL DEFAULT NOW(),

    CONSTRAINT products_not_own_parent                  CHECK (parent_product_id IS NULL OR parent_product_id <> id),
    CONSTRAINT chk_products_price_not_nan               CHECK (price <> 'NaN'::numeric),
    CONSTRAINT chk_products_real_price_not_nan          CHECK (real_price <> 'NaN'::numeric),
    CONSTRAINT chk_products_commission_amount_not_nan   CHECK (commission_amount <> 'NaN'::numeric),
    CONSTRAINT chk_products_avg_cost_not_nan            CHECK (avg_cost <> 'NaN'::numeric)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_products_barcode ON products (barcode) WHERE barcode IS NOT NULL;

-- =============================================================================
-- CUSTOMERS, LOYALTY & CRM TABLES
-- =============================================================================

CREATE TABLE IF NOT EXISTS customers (
    id                SERIAL          PRIMARY KEY,
    phone_number      VARCHAR(20)     NOT NULL UNIQUE,
    first_name        VARCHAR(100)    NOT NULL,
    last_name         VARCHAR(100)    NOT NULL DEFAULT '',
    address           TEXT            NOT NULL DEFAULT 'Walk-in',
    profession        VARCHAR(100)    NOT NULL DEFAULT 'Client',
    notes             TEXT,
    email             VARCHAR(150),
    status_tier       VARCHAR(20)     NOT NULL DEFAULT 'Regular',
    available_points  NUMERIC(12, 2)  DEFAULT 0 CHECK (available_points IS NULL OR available_points <> 'NaN'::numeric),
    lifetime_points   NUMERIC(12, 2)  DEFAULT 0 CHECK (lifetime_points IS NULL OR lifetime_points <> 'NaN'::numeric),
    lifetime_spend    NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (lifetime_spend <> 'NaN'::numeric),
    visit_count       INT             NOT NULL DEFAULT 0,
    referred_by       INT             REFERENCES customers(id) ON DELETE SET NULL,
    referral_rewarded BOOLEAN         DEFAULT FALSE,
    last_purchase_at  TIMESTAMPTZ,
    is_pop            BOOLEAN         NOT NULL DEFAULT FALSE,
    pop_marked_at     TIMESTAMPTZ,
    pop_cycle         SMALLINT        CHECK (pop_cycle IS NULL OR pop_cycle IN (1, 8, 15, 22)),
    client_type       VARCHAR(10),
    cust_code         VARCHAR(30),
    custom_metafields JSONB           NOT NULL DEFAULT '{}'::jsonb,
    marketing_opt_in  JSONB           NOT NULL DEFAULT '{"sms": true, "email": false}'::jsonb,
    created_by        INT             REFERENCES users(id) ON DELETE SET NULL,
    created_at        TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ     NOT NULL DEFAULT NOW(),

    CONSTRAINT customers_client_type_chk CHECK (
        (client_type = 'corporate' AND cust_code IS NOT NULL AND btrim(cust_code) <> '') OR
        (client_type = 'regular' AND cust_code IS NULL) OR
        (client_type IS NULL AND cust_code IS NULL)
    )
);

INSERT INTO customers (phone_number, first_name, last_name, address, profession, notes)
VALUES ('LEGACY-UNKNOWN', 'Unknown', 'Customer (legacy)', '—', '—',
        'Auto-created placeholder for pre-customer-link debts.')
ON CONFLICT (phone_number) DO NOTHING;

CREATE TABLE IF NOT EXISTS loyalty_settings (
    key         VARCHAR(50)     PRIMARY KEY,
    value       NUMERIC         NOT NULL CHECK (value <> 'NaN'::numeric),
    description TEXT
);

-- =============================================================================
-- CASHIER SESSIONS & SIM INVENTORY
-- =============================================================================

CREATE TABLE IF NOT EXISTS cashier_sessions (
    id                   SERIAL          PRIMARY KEY,
    cashier_id           INT             NOT NULL REFERENCES users(id)  ON DELETE RESTRICT,
    store_id             INT             NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
    session_date         DATE            NOT NULL DEFAULT CURRENT_DATE,
    status               session_status  NOT NULL DEFAULT 'open',
    opening_cash         NUMERIC(12, 2)  NOT NULL DEFAULT 0,
    closing_cash         NUMERIC(12, 2),
    cash_discrepancy     NUMERIC(12, 2),
    shift_mode           VARCHAR(20)     NOT NULL DEFAULT 'regular',
    covered_cashier_id   INT             REFERENCES users(id) ON DELETE SET NULL,
    shift_start_override VARCHAR(5),
    swap_confirmed       BOOLEAN         NOT NULL DEFAULT FALSE,
    closed_at            TIMESTAMPTZ,
    created_at           TIMESTAMPTZ     NOT NULL DEFAULT NOW(),

    CONSTRAINT chk_sessions_opening_cash_not_nan CHECK (opening_cash <> 'NaN'::numeric),
    CONSTRAINT chk_sessions_closing_cash_not_nan CHECK (closing_cash IS NULL OR closing_cash <> 'NaN'::numeric)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_cashier_sessions_one_open
    ON cashier_sessions (cashier_id) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS sim_cards (
    id            SERIAL          PRIMARY KEY,
    serial_number VARCHAR(32)     NOT NULL UNIQUE,
    cashier_id    INT             NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    status        sim_card_status NOT NULL DEFAULT 'available',
    assigned_by   INT             NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    assigned_at   TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    sold_at       TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS sim_balances (
    id         SERIAL      PRIMARY KEY,
    owner_type VARCHAR(20) NOT NULL CHECK (owner_type IN ('store', 'cashier', 'admin')),
    owner_id   INT         NOT NULL,
    quantity   INT         NOT NULL DEFAULT 0 CHECK (quantity >= 0),
    CONSTRAINT uq_sim_balances_owner UNIQUE (owner_type, owner_id)
);

CREATE TABLE IF NOT EXISTS loyalty_ledger (
    id               SERIAL          PRIMARY KEY,
    customer_id      INT             REFERENCES customers(id) ON DELETE CASCADE,
    points           NUMERIC(12, 2)  NOT NULL CHECK (points <> 'NaN'::numeric),
    transaction_type VARCHAR(50)     NOT NULL,
    description      TEXT,
    store_id         INT             REFERENCES stores(id) ON DELETE SET NULL,
    session_id       INT             REFERENCES cashier_sessions(id) ON DELETE SET NULL,
    reference_type   VARCHAR(30),
    reference_id     INT,
    reward_code      VARCHAR(50),
    created_by       INT             REFERENCES users(id) ON DELETE SET NULL,
    created_at       TIMESTAMPTZ     DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS customer_visit_checkins (
    id          SERIAL      PRIMARY KEY,
    customer_id INT         NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    store_id    INT         REFERENCES stores(id) ON DELETE SET NULL,
    cashier_id  INT         REFERENCES users(id) ON DELETE SET NULL,
    purpose     VARCHAR(60) NOT NULL DEFAULT 'inquiry',
    note        TEXT,
    visited_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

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

CREATE TABLE IF NOT EXISTS customer_feedback (
    id              SERIAL      PRIMARY KEY,
    session_id      INT         REFERENCES cashier_sessions(id) ON DELETE SET NULL,
    customer_id     INT         REFERENCES customers(id) ON DELETE SET NULL,
    sale_type       VARCHAR(20) NOT NULL,
    sale_id         INT         NOT NULL,
    rating          SMALLINT    NOT NULL CHECK (rating BETWEEN 1 AND 5),
    comment         TEXT,
    resolved_status VARCHAR(20) NOT NULL DEFAULT 'open' CHECK (resolved_status IN ('open', 'resolved')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- =============================================================================
-- SESSION SALES, STORM, DEBTS, REPAYMENTS & CARD PAYMENTS (CT-05, HI-15)
-- =============================================================================

CREATE TABLE IF NOT EXISTS session_sim_sales (
    id                         SERIAL          PRIMARY KEY,
    session_id                 INT             NOT NULL REFERENCES cashier_sessions(id) ON DELETE CASCADE,
    offer_id                   INT             NOT NULL REFERENCES offers(id)           ON DELETE RESTRICT,
    sim_card_id                INT             REFERENCES sim_cards(id)                 ON DELETE SET NULL,
    serial_number_snapshot     VARCHAR(32),
    customer_id                INT             REFERENCES customers(id)                 ON DELETE SET NULL,

    offer_name_snapshot        VARCHAR(100)    NOT NULL,
    real_price_snapshot        NUMERIC(12, 2)  NOT NULL,
    selling_price_snapshot     NUMERIC(12, 2)  NOT NULL,
    discount_snapshot          NUMERIC(12, 2)  NOT NULL DEFAULT 0 CHECK (discount_snapshot >= 0),
    commission_points_snapshot INT             NOT NULL DEFAULT 0,
    commission_snapshot        NUMERIC(12, 2)  NOT NULL,
    my_ooredoo_app_installed   BOOLEAN         NOT NULL DEFAULT FALSE,
    app_commission_snapshot    NUMERIC(12, 2)  NOT NULL DEFAULT 0 CHECK (app_commission_snapshot >= 0),
    loyalty_earned_snapshot    NUMERIC(10, 2)  DEFAULT 0 CHECK (loyalty_earned_snapshot IS NULL OR loyalty_earned_snapshot <> 'NaN'::numeric),
    loyalty_redeemed_snapshot  NUMERIC(10, 2)  DEFAULT 0 CHECK (loyalty_redeemed_snapshot IS NULL OR loyalty_redeemed_snapshot <> 'NaN'::numeric),
    offline_sync_id            VARCHAR(100),

    is_voided                  BOOLEAN         NOT NULL DEFAULT FALSE,
    voided_at                  TIMESTAMPTZ,
    voided_by                  INT             REFERENCES users(id) ON DELETE SET NULL,
    void_reason                TEXT,
    sold_at                    TIMESTAMPTZ     NOT NULL DEFAULT NOW(),

    CONSTRAINT chk_sim_sales_real_price_not_nan     CHECK (real_price_snapshot <> 'NaN'::numeric),
    CONSTRAINT chk_sim_sales_selling_price_not_nan  CHECK (selling_price_snapshot <> 'NaN'::numeric),
    CONSTRAINT chk_sim_sales_discount_not_nan       CHECK (discount_snapshot <> 'NaN'::numeric),
    CONSTRAINT chk_sim_sales_commission_not_nan     CHECK (commission_snapshot <> 'NaN'::numeric),
    CONSTRAINT chk_sim_sales_app_commission_not_nan CHECK (app_commission_snapshot <> 'NaN'::numeric)
);

CREATE TABLE IF NOT EXISTS session_storm_entries (
    id                        SERIAL          PRIMARY KEY,
    session_id                INT             NOT NULL REFERENCES cashier_sessions(id) ON DELETE CASCADE,
    customer_id               INT             REFERENCES customers(id)                 ON DELETE SET NULL,
    amount                    NUMERIC(12, 2)  NOT NULL CHECK (amount > 0),
    original_amount           NUMERIC(12, 2)  CHECK (original_amount IS NULL OR original_amount >= 0),
    is_sim_swap               BOOLEAN         NOT NULL DEFAULT FALSE,
    note                      TEXT,
    loyalty_earned_snapshot   NUMERIC(10, 2)  DEFAULT 0 CHECK (loyalty_earned_snapshot IS NULL OR loyalty_earned_snapshot <> 'NaN'::numeric),
    loyalty_redeemed_snapshot NUMERIC(10, 2)  DEFAULT 0 CHECK (loyalty_redeemed_snapshot IS NULL OR loyalty_redeemed_snapshot <> 'NaN'::numeric),
    is_pop_number             BOOLEAN         NOT NULL DEFAULT FALSE,
    pop_cycle                 SMALLINT        CHECK (pop_cycle IS NULL OR pop_cycle IN (1, 8, 15, 22)),
    client_type               VARCHAR(10),
    cust_code                 VARCHAR(30),
    offline_sync_id           VARCHAR(100),

    is_voided                 BOOLEAN         NOT NULL DEFAULT FALSE,
    voided_at                 TIMESTAMPTZ,
    voided_by                 INT             REFERENCES users(id) ON DELETE SET NULL,
    void_reason               TEXT,
    entered_at                TIMESTAMPTZ     NOT NULL DEFAULT NOW(),

    CONSTRAINT storm_client_type_chk CHECK (
        (client_type = 'corporate' AND cust_code IS NOT NULL AND btrim(cust_code) <> '') OR
        (client_type = 'regular' AND cust_code IS NULL) OR
        (client_type IS NULL AND cust_code IS NULL)
    ),
    CONSTRAINT chk_storm_amount_not_nan          CHECK (amount <> 'NaN'::numeric),
    CONSTRAINT chk_storm_original_amount_not_nan CHECK (original_amount IS NULL OR original_amount <> 'NaN'::numeric)
);

CREATE TABLE IF NOT EXISTS session_accessory_sales (
    id                        SERIAL          PRIMARY KEY,
    session_id                INT             NOT NULL REFERENCES cashier_sessions(id) ON DELETE CASCADE,
    product_id                INT             REFERENCES products(id)                  ON DELETE SET NULL,
    customer_id               INT             REFERENCES customers(id)                 ON DELETE SET NULL,
    serial_id                 INT,

    product_name_snapshot     VARCHAR(200)    NOT NULL,
    category_name_snapshot    VARCHAR(50)     NOT NULL,
    price_snapshot            NUMERIC(12, 2)  NOT NULL,
    real_price_snapshot       NUMERIC(12, 2)  NOT NULL,
    unit_cost_snapshot        NUMERIC(14, 4),
    commission_snapshot       NUMERIC(12, 2)  NOT NULL DEFAULT 0,
    loyalty_earned_snapshot   NUMERIC(10, 2)  DEFAULT 0 CHECK (loyalty_earned_snapshot IS NULL OR loyalty_earned_snapshot <> 'NaN'::numeric),
    loyalty_redeemed_snapshot NUMERIC(10, 2)  DEFAULT 0 CHECK (loyalty_redeemed_snapshot IS NULL OR loyalty_redeemed_snapshot <> 'NaN'::numeric),
    returned_at               TIMESTAMPTZ,
    offline_sync_id           VARCHAR(100),

    is_voided                 BOOLEAN         NOT NULL DEFAULT FALSE,
    voided_at                 TIMESTAMPTZ,
    voided_by                 INT             REFERENCES users(id) ON DELETE SET NULL,
    void_reason               TEXT,
    sold_at                   TIMESTAMPTZ     NOT NULL DEFAULT NOW(),

    CONSTRAINT chk_acc_sales_price_not_nan      CHECK (price_snapshot <> 'NaN'::numeric),
    CONSTRAINT chk_acc_sales_real_price_not_nan CHECK (real_price_snapshot <> 'NaN'::numeric),
    CONSTRAINT chk_acc_sales_commission_not_nan CHECK (commission_snapshot <> 'NaN'::numeric),
    CONSTRAINT chk_acc_sales_unit_cost_not_nan  CHECK (unit_cost_snapshot IS NULL OR unit_cost_snapshot <> 'NaN'::numeric)
);

CREATE TABLE IF NOT EXISTS session_debts (
    id          SERIAL          PRIMARY KEY,
    session_id  INT             NOT NULL REFERENCES cashier_sessions(id) ON DELETE CASCADE,
    customer_id INT             NOT NULL REFERENCES customers(id)        ON DELETE RESTRICT,
    amount      NUMERIC(12, 2)  NOT NULL CHECK (amount > 0),
    description TEXT,

    is_voided   BOOLEAN         NOT NULL DEFAULT FALSE,
    voided_at   TIMESTAMPTZ,
    voided_by   INT             REFERENCES users(id) ON DELETE SET NULL,
    void_reason TEXT,
    entered_at  TIMESTAMPTZ     NOT NULL DEFAULT NOW(),

    CONSTRAINT chk_debts_amount_not_nan CHECK (amount <> 'NaN'::numeric)
);

CREATE TABLE IF NOT EXISTS session_debt_repayments (
    id          BIGSERIAL       PRIMARY KEY,
    session_id  INT             NOT NULL REFERENCES cashier_sessions(id) ON DELETE RESTRICT,
    customer_id INT             NOT NULL REFERENCES customers(id)        ON DELETE RESTRICT,
    amount      NUMERIC(12, 2)  NOT NULL CHECK (amount > 0),
    description TEXT,
    entered_at  TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    is_voided   BOOLEAN         NOT NULL DEFAULT FALSE,
    voided_at   TIMESTAMPTZ,
    voided_by   INT             REFERENCES users(id) ON DELETE SET NULL,
    void_reason TEXT,

    CONSTRAINT chk_debt_repayments_amount_not_nan CHECK (amount <> 'NaN'::numeric)
);

CREATE TABLE IF NOT EXISTS session_card_payments (
    id          SERIAL          PRIMARY KEY,
    session_id  INT             NOT NULL REFERENCES cashier_sessions(id) ON DELETE RESTRICT,
    amount      NUMERIC(12, 2)  NOT NULL CHECK (amount > 0),
    note        TEXT,
    is_voided   BOOLEAN         NOT NULL DEFAULT FALSE,
    voided_at   TIMESTAMPTZ,
    voided_by   INT             REFERENCES users(id) ON DELETE SET NULL,
    void_reason TEXT,
    entered_at  TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    created_by  INT             NOT NULL REFERENCES users(id) ON DELETE RESTRICT,

    CONSTRAINT chk_session_card_payments_amount_not_nan CHECK (amount <> 'NaN'::numeric)
);

-- =============================================================================
-- STAFF, ADVANCES, EXPENSES, REGISTER LEDGER & PAYROLL (HI-14, HI-19, CT-05)
-- =============================================================================

CREATE TABLE IF NOT EXISTS staff_members (
    id                SERIAL          PRIMARY KEY,
    full_name         VARCHAR(100)    NOT NULL,
    phone             VARCHAR(30),
    notes             TEXT,
    is_active         BOOLEAN         NOT NULL DEFAULT TRUE,
    insurance_enabled BOOLEAN         NOT NULL DEFAULT FALSE,
    created_by        INT             REFERENCES users(id) ON DELETE SET NULL,
    created_at        TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ     NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS cashier_advances (
    id          SERIAL          PRIMARY KEY,
    cashier_id  INT             REFERENCES users(id)             ON DELETE RESTRICT,
    staff_id    INT             REFERENCES staff_members(id)     ON DELETE RESTRICT,
    session_id  INT             REFERENCES cashier_sessions(id)  ON DELETE RESTRICT,
    month       VARCHAR(7)      NOT NULL DEFAULT to_char((NOW() AT TIME ZONE 'Africa/Algiers'), 'YYYY-MM'),
    direction   VARCHAR(20)     NOT NULL CHECK (direction IN ('advance', 'repayment')),
    amount      NUMERIC(12, 2)  NOT NULL CHECK (amount > 0 AND amount <= 9999999999.99),
    note        VARCHAR(1000),
    is_voided   BOOLEAN         NOT NULL DEFAULT FALSE,
    voided_at   TIMESTAMPTZ,
    voided_by   INT             REFERENCES users(id) ON DELETE SET NULL,
    void_reason VARCHAR(500)    CHECK (void_reason IS NULL OR (length(btrim(void_reason)) BETWEEN 1 AND 500)),
    created_at  TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    created_by  INT             NOT NULL REFERENCES users(id) ON DELETE RESTRICT,

    CONSTRAINT ca_one_payee CHECK (num_nonnulls(cashier_id, staff_id) = 1),
    CONSTRAINT ca_session_scope CHECK (
        (direction = 'repayment' AND session_id IS NULL) OR
        (direction = 'advance'   AND (staff_id IS NULL OR session_id IS NULL))
    ),
    CONSTRAINT chk_cashier_advances_amount_not_nan CHECK (amount <> 'NaN'::numeric)
);

CREATE TABLE IF NOT EXISTS register_expenses (
    id              SERIAL          PRIMARY KEY,
    store_id        INT             NOT NULL REFERENCES stores(id)           ON DELETE RESTRICT,
    session_id      INT             REFERENCES cashier_sessions(id)          ON DELETE RESTRICT,
    amount          NUMERIC(12, 2)  NOT NULL CHECK (amount > 0 AND amount <= 9999999.99),
    expense_date    DATE            NOT NULL DEFAULT CURRENT_DATE,
    description     VARCHAR(1000)   NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 1000),
    category        VARCHAR(50)     NOT NULL CHECK (category IN ('utility', 'inventory', 'other')),
    is_system_sweep BOOLEAN         NOT NULL DEFAULT FALSE,
    is_voided       BOOLEAN         NOT NULL DEFAULT FALSE,
    voided_at       TIMESTAMPTZ,
    voided_by       INT             REFERENCES users(id) ON DELETE SET NULL,
    void_reason     VARCHAR(500)    CHECK (void_reason IS NULL OR (length(btrim(void_reason)) BETWEEN 1 AND 500)),
    created_at      TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    created_by      INT             NOT NULL REFERENCES users(id) ON DELETE RESTRICT,

    CONSTRAINT chk_register_expenses_amount_not_nan CHECK (amount <> 'NaN'::numeric)
);

CREATE TABLE IF NOT EXISTS register_ledger (
    id              SERIAL          PRIMARY KEY,
    store_id        INT             NOT NULL REFERENCES stores(id)           ON DELETE RESTRICT,
    user_id         INT             NOT NULL REFERENCES users(id)            ON DELETE RESTRICT,
    session_id      INT             REFERENCES cashier_sessions(id)          ON DELETE RESTRICT,
    source          VARCHAR(10)     NOT NULL CHECK (source IN ('session', 'manual')),
    direction       VARCHAR(3)      NOT NULL CHECK (direction IN ('in', 'out')),
    entry_date      DATE            NOT NULL,
    description     TEXT            NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 500),
    total_amount    NUMERIC(14, 2)  NOT NULL,
    sim_amount      NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (sim_amount <> 'NaN'::numeric),
    storm_amount    NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (storm_amount <> 'NaN'::numeric),
    product_amount  NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (product_amount <> 'NaN'::numeric),
    debts_amount    NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (debts_amount <> 'NaN'::numeric),
    expenses_amount NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (expenses_amount <> 'NaN'::numeric),
    advances_amount NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (advances_amount <> 'NaN'::numeric),
    card_amount     NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (card_amount <> 'NaN'::numeric),
    expense_id      INT             REFERENCES register_expenses(id)         ON DELETE SET NULL,
    is_voided       BOOLEAN         NOT NULL DEFAULT FALSE,
    voided_at       TIMESTAMPTZ,
    voided_by       INT             REFERENCES users(id) ON DELETE SET NULL,
    void_reason     TEXT            CHECK (void_reason IS NULL OR (length(btrim(void_reason)) BETWEEN 1 AND 500)),
    created_at      TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    created_by      INT             NOT NULL REFERENCES users(id) ON DELETE RESTRICT,

    CONSTRAINT ledger_source_rules CHECK (
        (source = 'session' AND session_id IS NOT NULL AND direction = 'in') OR
        (source = 'manual'  AND session_id IS NULL     AND total_amount > 0)
    ),
    CONSTRAINT chk_register_ledger_total_amount_not_nan CHECK (total_amount <> 'NaN'::numeric)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_session_active
    ON register_ledger (session_id)
    WHERE source = 'session' AND is_voided = FALSE;

CREATE TABLE IF NOT EXISTS payroll_settings (
    key         VARCHAR(60)     PRIMARY KEY,
    value       NUMERIC(12, 2)  NOT NULL CHECK (value >= 0 AND value <> 'NaN'::numeric),
    updated_at  TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    updated_by  INT             REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS payroll_settings_history (
    id                        SERIAL          PRIMARY KEY,
    effective_from            DATE            NOT NULL,
    sim_commission            NUMERIC(12, 2)  NOT NULL DEFAULT 50 CHECK (sim_commission >= 0 AND sim_commission <> 'NaN'::numeric),
    app_install_commission    NUMERIC(12, 2)  NOT NULL DEFAULT 25 CHECK (app_install_commission >= 0 AND app_install_commission <> 'NaN'::numeric),
    new_client_commission     NUMERIC(12, 2)  NOT NULL DEFAULT 25 CHECK (new_client_commission >= 0 AND new_client_commission <> 'NaN'::numeric),
    daily_storm_threshold     NUMERIC(12, 2)  NOT NULL DEFAULT 25000 CHECK (daily_storm_threshold >= 0 AND daily_storm_threshold <> 'NaN'::numeric),
    daily_storm_bonus         NUMERIC(12, 2)  NOT NULL DEFAULT 100 CHECK (daily_storm_bonus >= 0 AND daily_storm_bonus <> 'NaN'::numeric),
    punctuality_daily_bonus   NUMERIC(12, 2)  NOT NULL DEFAULT 35 CHECK (punctuality_daily_bonus >= 0 AND punctuality_daily_bonus <> 'NaN'::numeric),
    punctuality_grace_minutes NUMERIC(12, 2)  NOT NULL DEFAULT 15 CHECK (punctuality_grace_minutes >= 0 AND punctuality_grace_minutes <> 'NaN'::numeric),
    looks_bonus               NUMERIC(12, 2)  NOT NULL DEFAULT 0 CHECK (looks_bonus >= 0 AND looks_bonus <> 'NaN'::numeric),
    top_storm_bonus           NUMERIC(12, 2)  NOT NULL DEFAULT 1000 CHECK (top_storm_bonus >= 0 AND top_storm_bonus <> 'NaN'::numeric),
    absence_day_penalty       NUMERIC(12, 2)  NOT NULL DEFAULT 0 CHECK (absence_day_penalty >= 0 AND absence_day_penalty <> 'NaN'::numeric),
    insurance_amount          NUMERIC(12, 2)  NOT NULL DEFAULT 0 CHECK (insurance_amount >= 0 AND insurance_amount <> 'NaN'::numeric),
    created_by                INT             REFERENCES users(id) ON DELETE SET NULL,
    created_at                TIMESTAMPTZ     NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS cashier_salary_history (
    id             SERIAL          PRIMARY KEY,
    cashier_id     INT             REFERENCES users(id)         ON DELETE CASCADE,
    staff_id       INT             REFERENCES staff_members(id) ON DELETE CASCADE,
    base_salary    NUMERIC(12, 2)  NOT NULL CHECK (base_salary >= 0 AND base_salary <> 'NaN'::numeric),
    effective_from DATE            NOT NULL,
    created_at     TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    created_by     INT             REFERENCES users(id)         ON DELETE SET NULL,
    CONSTRAINT csh_one_payee CHECK (num_nonnulls(cashier_id, staff_id) = 1)
);

CREATE TABLE IF NOT EXISTS salary_adjustments (
    id           SERIAL          PRIMARY KEY,
    cashier_id   INT             REFERENCES users(id)         ON DELETE CASCADE,
    staff_id     INT             REFERENCES staff_members(id) ON DELETE CASCADE,
    month        VARCHAR(7)      NOT NULL CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    kind         VARCHAR(20)     NOT NULL CHECK (kind IN ('absence', 'bonus', 'penalty', 'day_off')),
    days         NUMERIC(5, 2)   NOT NULL DEFAULT 0 CHECK (days >= 0 AND days <= 31 AND days <> 'NaN'::numeric),
    absence_date DATE,
    amount       NUMERIC(12, 2)  NOT NULL CHECK (amount >= 0 AND amount <> 'NaN'::numeric),
    note         VARCHAR(500),
    is_voided    BOOLEAN         NOT NULL DEFAULT FALSE,
    voided_at    TIMESTAMPTZ,
    voided_by    INT             REFERENCES users(id) ON DELETE SET NULL,
    void_reason  VARCHAR(500),
    created_by   INT             NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    created_at   TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    CONSTRAINT sa_one_payee CHECK (num_nonnulls(cashier_id, staff_id) = 1)
);

CREATE TABLE IF NOT EXISTS salary_payments (
    id               SERIAL          PRIMARY KEY,
    cashier_id       INT             REFERENCES users(id)            ON DELETE RESTRICT,
    staff_id         INT             REFERENCES staff_members(id)    ON DELETE RESTRICT,
    store_id         INT             REFERENCES stores(id)           ON DELETE RESTRICT,
    month            VARCHAR(7)      NOT NULL CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
    amount           NUMERIC(12, 2)  NOT NULL CHECK (amount > 0 AND amount <> 'NaN'::numeric),
    advance_deducted NUMERIC(12, 2)  NOT NULL DEFAULT 0 CHECK (advance_deducted >= 0 AND advance_deducted <> 'NaN'::numeric),
    extra_amount     NUMERIC(12, 2)  NOT NULL DEFAULT 0 CHECK (extra_amount >= 0 AND extra_amount <> 'NaN'::numeric),
    insurance_amount NUMERIC(12, 2)  NOT NULL DEFAULT 0 CHECK (insurance_amount >= 0 AND insurance_amount <> 'NaN'::numeric),
    note             VARCHAR(500),
    ledger_id        INT             REFERENCES register_ledger(id)  ON DELETE RESTRICT,
    repayment_id     INT             REFERENCES cashier_advances(id) ON DELETE RESTRICT,
    is_voided        BOOLEAN         NOT NULL DEFAULT FALSE,
    voided_at        TIMESTAMPTZ,
    voided_by        INT             REFERENCES users(id) ON DELETE RESTRICT,
    void_reason      VARCHAR(500),
    created_by       INT             NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    created_at       TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    CONSTRAINT sp_one_payee CHECK (num_nonnulls(cashier_id, staff_id) = 1)
);

CREATE TABLE IF NOT EXISTS cashier_product_requests (
    id             SERIAL          PRIMARY KEY,
    cashier_id     INT             NOT NULL REFERENCES users(id)            ON DELETE CASCADE,
    store_id       INT             REFERENCES stores(id)                    ON DELETE SET NULL,
    session_id     INT             REFERENCES cashier_sessions(id)          ON DELETE SET NULL,
    product_type   VARCHAR(30)     NOT NULL DEFAULT 'product',
    product_id     INT,
    offer_id       INT,
    product_name   VARCHAR(200)    NOT NULL,
    quantity       INT             NOT NULL DEFAULT 1 CHECK (quantity > 0),
    customer_name  VARCHAR(150),
    customer_phone VARCHAR(30),
    urgency        VARCHAR(20)     NOT NULL DEFAULT 'normal',
    note           VARCHAR(500),
    status         VARCHAR(20)     NOT NULL DEFAULT 'pending',
    admin_note     VARCHAR(500),
    resolved_by    INT             REFERENCES users(id) ON DELETE SET NULL,
    resolved_at    TIMESTAMPTZ,
    created_at     TIMESTAMPTZ     NOT NULL DEFAULT NOW()
);

-- =============================================================================
-- INVENTORY, PROCUREMENT, SERIALS & RETURNS (CT-06)
-- =============================================================================

CREATE TABLE IF NOT EXISTS suppliers (
    id            SERIAL          PRIMARY KEY,
    name          VARCHAR(150)    NOT NULL CHECK (length(btrim(name)) > 0),
    phone         VARCHAR(30),
    email         VARCHAR(150),
    address       TEXT,
    tax_id        VARCHAR(50),
    payment_terms VARCHAR(100),
    is_active     BOOLEAN         NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ     NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS product_suppliers (
    id                    SERIAL          PRIMARY KEY,
    product_id            INT             NOT NULL REFERENCES products(id)  ON DELETE CASCADE,
    supplier_id           INT             NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
    supplier_product_code VARCHAR(100),
    last_quoted_price     NUMERIC(14, 2)  CHECK (last_quoted_price IS NULL OR (last_quoted_price >= 0 AND last_quoted_price <> 'NaN'::numeric)),
    quoted_at             TIMESTAMPTZ,
    last_purchase_price   NUMERIC(14, 2)  CHECK (last_purchase_price IS NULL OR (last_purchase_price >= 0 AND last_purchase_price <> 'NaN'::numeric)),
    last_purchase_at      TIMESTAMPTZ,
    minimum_order_qty     INT             NOT NULL DEFAULT 1 CHECK (minimum_order_qty >= 1),
    lead_time_days        INT             CHECK (lead_time_days IS NULL OR lead_time_days >= 0),
    is_preferred          BOOLEAN         NOT NULL DEFAULT FALSE,
    created_at            TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    updated_at            TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_product_supplier UNIQUE (product_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS purchases (
    id                         SERIAL          PRIMARY KEY,
    purchase_number            VARCHAR(30)     NOT NULL UNIQUE DEFAULT ('PUR-' || lpad(nextval('purchase_number_seq')::text, 6, '0')),
    supplier_id                INT             NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
    supplier_invoice_number    VARCHAR(100),
    purchase_date              DATE            NOT NULL DEFAULT CURRENT_DATE,
    store_id                   INT             NOT NULL REFERENCES stores(id)    ON DELETE RESTRICT,
    status                     VARCHAR(20)     NOT NULL DEFAULT 'draft'
                                   CHECK (status IN ('draft', 'ordered', 'partially_received', 'received', 'cancelled')),
    subtotal                   NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (subtotal >= 0 AND subtotal <> 'NaN'::numeric),
    discount_total             NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (discount_total >= 0 AND discount_total <> 'NaN'::numeric),
    tax_total                  NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (tax_total >= 0 AND tax_total <> 'NaN'::numeric),
    additional_costs           NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (additional_costs >= 0 AND additional_costs <> 'NaN'::numeric),
    additional_cost_allocation VARCHAR(10)     NOT NULL DEFAULT 'by_value' CHECK (additional_cost_allocation IN ('by_value', 'by_quantity')),
    grand_total                NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (grand_total >= 0 AND grand_total <> 'NaN'::numeric),
    notes                      TEXT,
    created_by                 INT             REFERENCES users(id) ON DELETE SET NULL,
    cancelled_at               TIMESTAMPTZ,
    cancelled_by               INT             REFERENCES users(id) ON DELETE SET NULL,
    cancel_reason              TEXT,
    idempotency_key            VARCHAR(100)    UNIQUE,
    created_at                 TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    updated_at                 TIMESTAMPTZ     NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS purchase_items (
    id                        SERIAL          PRIMARY KEY,
    purchase_id               INT             NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
    product_id                INT             NOT NULL REFERENCES products(id)  ON DELETE RESTRICT,
    quantity_ordered          INT             NOT NULL CHECK (quantity_ordered > 0),
    quantity_received         INT             NOT NULL DEFAULT 0 CHECK (quantity_received >= 0 AND quantity_received <= quantity_ordered),
    unit_purchase_price       NUMERIC(14, 2)  NOT NULL CHECK (unit_purchase_price >= 0 AND unit_purchase_price <> 'NaN'::numeric),
    discount_amount           NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (discount_amount >= 0 AND discount_amount <> 'NaN'::numeric),
    tax_rate                  NUMERIC(5, 2)   NOT NULL DEFAULT 0 CHECK (tax_rate >= 0 AND tax_rate <= 100 AND tax_rate <> 'NaN'::numeric),
    tax_recoverable           BOOLEAN         NOT NULL DEFAULT TRUE,
    tax_amount                NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (tax_amount >= 0 AND tax_amount <> 'NaN'::numeric),
    allocated_additional_cost NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (allocated_additional_cost >= 0 AND allocated_additional_cost <> 'NaN'::numeric),
    unit_landed_cost          NUMERIC(14, 4)  NOT NULL DEFAULT 0 CHECK (unit_landed_cost >= 0 AND unit_landed_cost <> 'NaN'::numeric),
    line_total                NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (line_total >= 0 AND line_total <> 'NaN'::numeric),
    created_at                TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    updated_at                TIMESTAMPTZ     NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS goods_receipts (
    id              SERIAL          PRIMARY KEY,
    receipt_number  VARCHAR(30)     NOT NULL UNIQUE DEFAULT ('GRN-' || lpad(nextval('goods_receipt_number_seq')::text, 6, '0')),
    purchase_id     INT             NOT NULL REFERENCES purchases(id) ON DELETE RESTRICT,
    store_id        INT             NOT NULL REFERENCES stores(id)    ON DELETE RESTRICT,
    received_at     TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    received_by     INT             REFERENCES users(id) ON DELETE SET NULL,
    notes           TEXT,
    idempotency_key VARCHAR(100)    UNIQUE,
    created_at      TIMESTAMPTZ     NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS goods_receipt_items (
    id               SERIAL          PRIMARY KEY,
    receipt_id       INT             NOT NULL REFERENCES goods_receipts(id) ON DELETE CASCADE,
    purchase_item_id INT             NOT NULL REFERENCES purchase_items(id) ON DELETE RESTRICT,
    product_id       INT             NOT NULL REFERENCES products(id)       ON DELETE RESTRICT,
    quantity         INT             NOT NULL CHECK (quantity > 0),
    unit_cost        NUMERIC(14, 4)  NOT NULL CHECK (unit_cost >= 0 AND unit_cost <> 'NaN'::numeric)
);

CREATE TABLE IF NOT EXISTS product_serials (
    id                  SERIAL          PRIMARY KEY,
    product_id          INT             NOT NULL REFERENCES products(id)            ON DELETE RESTRICT,
    imei_1              VARCHAR(15)     CHECK (imei_1 IS NULL OR imei_1 ~ '^[0-9]{15}$'),
    imei_2              VARCHAR(15)     CHECK (imei_2 IS NULL OR imei_2 ~ '^[0-9]{15}$'),
    serial_number       VARCHAR(64)     CHECK (serial_number IS NULL OR serial_number ~ '^[A-Z0-9][A-Z0-9._/-]{2,63}$'),
    purchase_item_id    INT             REFERENCES purchase_items(id)               ON DELETE SET NULL,
    receipt_item_id     INT             REFERENCES goods_receipt_items(id)          ON DELETE SET NULL,
    unit_cost           NUMERIC(14, 4)  NOT NULL CHECK (unit_cost >= 0 AND unit_cost <> 'NaN'::numeric),
    store_id            INT             NOT NULL REFERENCES stores(id)              ON DELETE RESTRICT,
    status              VARCHAR(20)     NOT NULL DEFAULT 'in_stock'
                            CHECK (status IN ('in_stock', 'reserved', 'sold', 'returned', 'repair', 'damaged', 'supplier_returned', 'written_off')),
    purchase_date       DATE,
    sale_item_id        INT             REFERENCES session_accessory_sales(id)      ON DELETE SET NULL,
    warranty_start_date DATE,
    warranty_end_date   DATE,
    notes               TEXT,
    created_at          TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ     NOT NULL DEFAULT NOW(),

    CONSTRAINT product_serials_has_identifier    CHECK (imei_1 IS NOT NULL OR imei_2 IS NOT NULL OR serial_number IS NOT NULL),
    CONSTRAINT product_serials_imei2_needs_imei1 CHECK (imei_2 IS NULL OR imei_1 IS NOT NULL),
    CONSTRAINT product_serials_imei_distinct     CHECK (imei_1 IS NULL OR imei_2 IS NULL OR imei_1 <> imei_2),
    CONSTRAINT product_serials_sold_has_sale     CHECK (status <> 'sold' OR sale_item_id IS NOT NULL),
    CONSTRAINT product_serials_warranty_chk      CHECK (warranty_end_date IS NULL OR warranty_start_date IS NULL OR warranty_end_date >= warranty_start_date)
);

CREATE TABLE IF NOT EXISTS serial_identifiers (
    identifier VARCHAR(64) PRIMARY KEY,
    serial_id  INT         NOT NULL REFERENCES product_serials(id) ON DELETE CASCADE,
    kind       VARCHAR(10) NOT NULL CHECK (kind IN ('imei_1', 'imei_2', 'serial'))
);

CREATE TABLE IF NOT EXISTS stock_balances (
    product_id INT         NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    store_id   INT         NOT NULL REFERENCES stores(id)   ON DELETE CASCADE,
    quantity   INT         NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (product_id, store_id),
    CONSTRAINT stock_balances_nonneg CHECK (quantity >= 0)
);

CREATE TABLE IF NOT EXISTS stock_movements (
    id                   BIGSERIAL       PRIMARY KEY,
    product_id           INT             NOT NULL REFERENCES products(id)        ON DELETE RESTRICT,
    store_id             INT             NOT NULL REFERENCES stores(id)          ON DELETE RESTRICT,
    serial_id            INT             REFERENCES product_serials(id)          ON DELETE RESTRICT,
    movement_type        VARCHAR(30)     NOT NULL,
    quantity_in          INT             NOT NULL DEFAULT 0 CHECK (quantity_in >= 0),
    quantity_out         INT             NOT NULL DEFAULT 0 CHECK (quantity_out >= 0),
    unit_cost            NUMERIC(14, 4)  CHECK (unit_cost IS NULL OR (unit_cost >= 0 AND unit_cost <> 'NaN'::numeric)),
    reference_type       VARCHAR(30)     NOT NULL,
    reference_id         INT             NOT NULL,
    movement_date        TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    reason               TEXT,
    created_by           INT             REFERENCES users(id) ON DELETE SET NULL,
    created_at           TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    idempotency_key      VARCHAR(150)    NOT NULL UNIQUE,
    reverses_movement_id BIGINT          REFERENCES stock_movements(id)          ON DELETE RESTRICT,

    CONSTRAINT stock_movements_serial_qty CHECK (serial_id IS NULL OR (quantity_in + quantity_out) = 1),
    CONSTRAINT stock_movements_type_direction CHECK (
        (movement_type IN ('opening_balance', 'purchase_receipt', 'sale_reversal', 'customer_return', 'transfer_in', 'adjustment_in') AND quantity_in > 0 AND quantity_out = 0) OR
        (movement_type IN ('sale', 'supplier_return', 'transfer_out', 'adjustment_out', 'damage') AND quantity_out > 0 AND quantity_in = 0)
    )
);

CREATE TABLE IF NOT EXISTS inventory_adjustments (
    id                SERIAL       PRIMARY KEY,
    adjustment_number VARCHAR(30)  NOT NULL UNIQUE DEFAULT ('ADJ-' || lpad(nextval('adjustment_number_seq')::text, 6, '0')),
    store_id          INT          NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
    adjustment_type   VARCHAR(20)  NOT NULL CHECK (adjustment_type IN ('count', 'correction', 'damage', 'found', 'loss')),
    reason            TEXT         NOT NULL CHECK (length(btrim(reason)) >= 3),
    notes             TEXT,
    created_by        INT          NOT NULL REFERENCES users(id)  ON DELETE RESTRICT,
    approved_by       INT          NOT NULL REFERENCES users(id)  ON DELETE RESTRICT,
    posted_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    idempotency_key   VARCHAR(100) UNIQUE
);

CREATE TABLE IF NOT EXISTS inventory_adjustment_items (
    id              SERIAL          PRIMARY KEY,
    adjustment_id   INT             NOT NULL REFERENCES inventory_adjustments(id) ON DELETE CASCADE,
    product_id      INT             NOT NULL REFERENCES products(id)              ON DELETE RESTRICT,
    serial_id       INT             REFERENCES product_serials(id)                ON DELETE RESTRICT,
    quantity_before INT             NOT NULL,
    quantity_after  INT             NOT NULL,
    quantity_delta  INT             NOT NULL CHECK (quantity_delta <> 0),
    unit_cost       NUMERIC(14, 4)  NOT NULL CHECK (unit_cost >= 0 AND unit_cost <> 'NaN'::numeric)
);

CREATE TABLE IF NOT EXISTS customer_returns (
    id                SERIAL          PRIMARY KEY,
    return_number     VARCHAR(30)     NOT NULL UNIQUE DEFAULT ('CRT-' || lpad(nextval('customer_return_number_seq')::text, 6, '0')),
    accessory_sale_id INT             REFERENCES session_accessory_sales(id) ON DELETE SET NULL,
    product_id        INT             NOT NULL REFERENCES products(id)       ON DELETE RESTRICT,
    serial_id         INT             REFERENCES product_serials(id)         ON DELETE RESTRICT,
    store_id          INT             NOT NULL REFERENCES stores(id)         ON DELETE RESTRICT,
    quantity          INT             NOT NULL DEFAULT 1 CHECK (quantity > 0),
    reason            TEXT            NOT NULL,
    status            VARCHAR(20)     NOT NULL DEFAULT 'pending_inspection',
    disposition       VARCHAR(20),
    inspection_notes  TEXT,
    inspected_by      INT             REFERENCES users(id)                   ON DELETE SET NULL,
    inspected_at      TIMESTAMPTZ,
    created_by        INT             REFERENCES users(id)                   ON DELETE SET NULL,
    idempotency_key   VARCHAR(100)    UNIQUE,
    created_at        TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    refund_session_id INT             REFERENCES cashier_sessions(id)        ON DELETE SET NULL,
    refund_amount     NUMERIC(12, 2)  NOT NULL DEFAULT 0,

    CONSTRAINT customer_returns_serial_qty CHECK (serial_id IS NULL OR quantity = 1),
    CONSTRAINT customer_returns_disposition_chk CHECK (
        disposition IS NULL OR disposition IN ('pending', 'restock', 'repair', 'damaged', 'rejected')
    ),
    CONSTRAINT customer_returns_status_chk CHECK (
        status IN ('pending_inspection', 'inspected', 'rejected')
    ),
    CONSTRAINT customer_returns_inspected_chk CHECK (
        (status = 'pending_inspection' AND (disposition IS NULL OR disposition = 'pending')) OR
        (status IN ('inspected', 'rejected') AND disposition IN ('restock', 'repair', 'damaged', 'rejected'))
    ),
    CONSTRAINT chk_customer_returns_refund_amount_not_nan CHECK (refund_amount >= 0 AND refund_amount <> 'NaN'::numeric)
);

CREATE TABLE IF NOT EXISTS supplier_returns (
    id              SERIAL          PRIMARY KEY,
    return_number   VARCHAR(30)     NOT NULL UNIQUE DEFAULT ('SRT-' || lpad(nextval('supplier_return_number_seq')::text, 6, '0')),
    supplier_id     INT             NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
    purchase_id     INT             REFERENCES purchases(id)          ON DELETE SET NULL,
    store_id        INT             NOT NULL REFERENCES stores(id)    ON DELETE RESTRICT,
    return_date     DATE            NOT NULL DEFAULT CURRENT_DATE,
    reason          TEXT            NOT NULL,
    credit_total    NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (credit_total >= 0 AND credit_total <> 'NaN'::numeric),
    notes           TEXT,
    created_by      INT             REFERENCES users(id)              ON DELETE SET NULL,
    idempotency_key VARCHAR(100)    UNIQUE,
    created_at      TIMESTAMPTZ     NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS supplier_return_items (
    id                 SERIAL          PRIMARY KEY,
    supplier_return_id INT             NOT NULL REFERENCES supplier_returns(id) ON DELETE CASCADE,
    purchase_item_id   INT             REFERENCES purchase_items(id)            ON DELETE SET NULL,
    product_id         INT             NOT NULL REFERENCES products(id)         ON DELETE RESTRICT,
    serial_id          INT             REFERENCES product_serials(id)           ON DELETE RESTRICT,
    quantity           INT             NOT NULL CHECK (quantity > 0),
    unit_cost          NUMERIC(14, 4)  NOT NULL CHECK (unit_cost >= 0 AND unit_cost <> 'NaN'::numeric),
    credit_amount      NUMERIC(14, 2)  NOT NULL CHECK (credit_amount >= 0 AND credit_amount <> 'NaN'::numeric)
);

CREATE TABLE IF NOT EXISTS supplier_payments (
    id          SERIAL          PRIMARY KEY,
    supplier_id INT             NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
    purchase_id INT             REFERENCES purchases(id)          ON DELETE SET NULL,
    amount      NUMERIC(14, 2)  NOT NULL CHECK (amount > 0 AND amount <> 'NaN'::numeric),
    paid_at     DATE            NOT NULL DEFAULT CURRENT_DATE,
    method      VARCHAR(20)     NOT NULL DEFAULT 'cash',
    reference   VARCHAR(100),
    notes       TEXT,
    created_by  INT             REFERENCES users(id)              ON DELETE SET NULL,
    created_at  TIMESTAMPTZ     NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS stock_transfers (
    id              SERIAL       PRIMARY KEY,
    transfer_number VARCHAR(30)  NOT NULL UNIQUE DEFAULT ('TRF-' || lpad(nextval('transfer_number_seq')::text, 6, '0')),
    from_store_id   INT          NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
    to_store_id     INT          NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
    notes           TEXT,
    created_by      INT          NOT NULL REFERENCES users(id)  ON DELETE RESTRICT,
    idempotency_key VARCHAR(100) UNIQUE,
    created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    CONSTRAINT stock_transfers_distinct CHECK (from_store_id <> to_store_id)
);

CREATE TABLE IF NOT EXISTS stock_transfer_items (
    id          SERIAL PRIMARY KEY,
    transfer_id INT    NOT NULL REFERENCES stock_transfers(id) ON DELETE CASCADE,
    product_id  INT    NOT NULL REFERENCES products(id)        ON DELETE RESTRICT,
    serial_id   INT    REFERENCES product_serials(id)          ON DELETE RESTRICT,
    quantity    INT    NOT NULL CHECK (quantity > 0),
    CONSTRAINT stock_transfer_items_serial_qty CHECK (serial_id IS NULL OR quantity = 1)
);

-- =============================================================================
-- GLOBAL POOL STATE, STORE REGISTER STATE, DAILY REPORTS & AUDIT LOGS
-- =============================================================================

CREATE TABLE IF NOT EXISTS global_pool_state (
    id                SERIAL          PRIMARY KEY,
    available_balance NUMERIC(14, 2)  NOT NULL CHECK (available_balance >= 0),
    available_bonus   NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (available_bonus >= 0),
    available_points  NUMERIC(12, 2)  NOT NULL DEFAULT 0 CHECK (available_points >= 0),
    action_type       VARCHAR(30),
    manual_amount     NUMERIC(12, 2),
    is_voided         BOOLEAN         NOT NULL DEFAULT FALSE,
    voided_at         TIMESTAMPTZ,
    voided_by         INT             REFERENCES users(id) ON DELETE SET NULL,
    updated_at        TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    updated_by        INT             REFERENCES users(id) ON DELETE RESTRICT,
    notes             TEXT,

    CONSTRAINT chk_pool_balance_not_nan       CHECK (available_balance <> 'NaN'::numeric),
    CONSTRAINT chk_pool_bonus_not_nan         CHECK (available_bonus <> 'NaN'::numeric),
    CONSTRAINT chk_pool_points_not_nan        CHECK (available_points <> 'NaN'::numeric),
    CONSTRAINT chk_pool_manual_amount_not_nan CHECK (manual_amount IS NULL OR manual_amount <> 'NaN'::numeric)
);

CREATE TABLE IF NOT EXISTS store_register_state (
    id          SERIAL          PRIMARY KEY,
    store_id    INT             NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    cash_amount NUMERIC(12, 2)  NOT NULL DEFAULT 0 CHECK (cash_amount >= 0 AND cash_amount <> 'NaN'::numeric),
    updated_at  TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
    updated_by  INT             NOT NULL REFERENCES users(id)  ON DELETE RESTRICT,
    notes       TEXT
);

CREATE TABLE IF NOT EXISTS daily_reports (
    id                      SERIAL          PRIMARY KEY,
    report_date             DATE            NOT NULL,
    store_id                INT             NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
    created_by              INT             NOT NULL REFERENCES users(id)  ON DELETE RESTRICT,
    created_at              TIMESTAMPTZ     NOT NULL DEFAULT NOW(),

    total_sim_units         INT             NOT NULL DEFAULT 0,
    total_real_price        NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (total_real_price <> 'NaN'::numeric),
    total_selling_price     NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (total_selling_price <> 'NaN'::numeric),
    total_points            INT             NOT NULL DEFAULT 0,
    total_storm             NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (total_storm <> 'NaN'::numeric),
    total_accessories       NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (total_accessories <> 'NaN'::numeric),
    total_debts             NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (total_debts <> 'NaN'::numeric),
    total_commissions       NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (total_commissions <> 'NaN'::numeric),
    gross_profit            NUMERIC(14, 2)  NOT NULL DEFAULT 0 CHECK (gross_profit <> 'NaN'::numeric),
    loyalty_points_redeemed NUMERIC(12, 2)  DEFAULT 0 CHECK (loyalty_points_redeemed IS NULL OR loyalty_points_redeemed <> 'NaN'::numeric),
    loyalty_driven_revenue  NUMERIC(12, 2)  DEFAULT 0 CHECK (loyalty_driven_revenue IS NULL OR loyalty_driven_revenue <> 'NaN'::numeric),

    snapshot                JSONB           NOT NULL,

    CONSTRAINT one_report_per_store_per_day UNIQUE (report_date, store_id)
);

CREATE TABLE IF NOT EXISTS audit_logs (
    id          BIGSERIAL       PRIMARY KEY,
    user_id     INT             REFERENCES users(id) ON DELETE RESTRICT,
    action      audit_action    NOT NULL,
    table_name  VARCHAR(100),
    record_id   INT,
    old_values  JSONB,
    new_values  JSONB,
    description TEXT,
    ip_address  INET,
    created_at  TIMESTAMPTZ     NOT NULL DEFAULT NOW()
);

-- Dedicated USSD gateway audit trail (CT-02)
CREATE TABLE IF NOT EXISTS ussd_audit_logs (
    id           BIGSERIAL       PRIMARY KEY,
    user_id      INT             REFERENCES users(id)  ON DELETE SET NULL,
    store_id     INT             REFERENCES stores(id) ON DELETE SET NULL,
    session_id   VARCHAR(64),
    service_code VARCHAR(32),
    prompt_type  VARCHAR(32),
    status       VARCHAR(32)     NOT NULL,
    debit_amount NUMERIC(12, 2)  CHECK (debit_amount IS NULL OR (debit_amount >= 0 AND debit_amount <> 'NaN'::numeric)),
    subscriber   VARCHAR(64),
    operation_id VARCHAR(64),
    created_at   TIMESTAMPTZ     NOT NULL DEFAULT NOW()
);

-- =============================================================================
-- INDEXES
-- =============================================================================

CREATE INDEX IF NOT EXISTS idx_users_store            ON users (store_id);
CREATE INDEX IF NOT EXISTS idx_users_role             ON users (role);
CREATE INDEX IF NOT EXISTS idx_users_active           ON users (is_active) WHERE is_active = TRUE;

CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user    ON refresh_tokens (user_id);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_expires ON refresh_tokens (expires_at);
CREATE INDEX IF NOT EXISTS idx_auth_challenges_user   ON auth_challenges (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_auth_challenges_exp    ON auth_challenges (expires_at);

CREATE INDEX IF NOT EXISTS idx_offers_category        ON offers (category_id);
CREATE INDEX IF NOT EXISTS idx_offers_active          ON offers (is_active) WHERE is_active = TRUE;
CREATE INDEX IF NOT EXISTS idx_offers_sort            ON offers (sort_order);
CREATE INDEX IF NOT EXISTS idx_offers_name_trgm       ON offers USING GIN (name gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_products_category      ON products (category_id);
CREATE INDEX IF NOT EXISTS idx_products_active        ON products (is_active) WHERE is_active = TRUE;
CREATE INDEX IF NOT EXISTS idx_products_sort          ON products (category_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_products_name_trgm     ON products USING GIN (name gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_customers_phone        ON customers (phone_number);
CREATE INDEX IF NOT EXISTS idx_customers_name_trgm    ON customers USING GIN ((first_name || ' ' || last_name) gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_sessions_cashier       ON cashier_sessions (cashier_id);
CREATE INDEX IF NOT EXISTS idx_sessions_store         ON cashier_sessions (store_id);
CREATE INDEX IF NOT EXISTS idx_sessions_date          ON cashier_sessions (session_date);
CREATE INDEX IF NOT EXISTS idx_sessions_status        ON cashier_sessions (status) WHERE status = 'open';

CREATE INDEX IF NOT EXISTS idx_sim_cards_cashier      ON sim_cards (cashier_id);
CREATE INDEX IF NOT EXISTS idx_sim_cards_status       ON sim_cards (status);
CREATE INDEX IF NOT EXISTS idx_sim_cards_available    ON sim_cards (cashier_id, serial_number) WHERE status = 'available';

CREATE INDEX IF NOT EXISTS idx_sim_sales_session      ON session_sim_sales (session_id);
CREATE INDEX IF NOT EXISTS idx_sim_sales_offer        ON session_sim_sales (offer_id);
CREATE INDEX IF NOT EXISTS idx_sim_sales_customer     ON session_sim_sales (customer_id);
CREATE INDEX IF NOT EXISTS idx_sim_sales_voided       ON session_sim_sales (session_id) WHERE is_voided = FALSE;
CREATE UNIQUE INDEX IF NOT EXISTS uq_sim_sales_offline_sync ON session_sim_sales (offline_sync_id) WHERE offline_sync_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_storm_session          ON session_storm_entries (session_id);
CREATE INDEX IF NOT EXISTS idx_storm_customer         ON session_storm_entries (customer_id);
CREATE INDEX IF NOT EXISTS idx_storm_voided           ON session_storm_entries (session_id) WHERE is_voided = FALSE;
CREATE UNIQUE INDEX IF NOT EXISTS uq_storm_offline_sync ON session_storm_entries (offline_sync_id) WHERE offline_sync_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_acc_session            ON session_accessory_sales (session_id);
CREATE INDEX IF NOT EXISTS idx_acc_product            ON session_accessory_sales (product_id);
CREATE INDEX IF NOT EXISTS idx_acc_sales_customer     ON session_accessory_sales (customer_id);
CREATE INDEX IF NOT EXISTS idx_acc_voided             ON session_accessory_sales (session_id) WHERE is_voided = FALSE;
CREATE UNIQUE INDEX IF NOT EXISTS uq_acc_sales_offline_sync ON session_accessory_sales (offline_sync_id) WHERE offline_sync_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_debts_session          ON session_debts (session_id);
CREATE INDEX IF NOT EXISTS idx_debts_customer         ON session_debts (customer_id);
CREATE INDEX IF NOT EXISTS idx_debts_voided           ON session_debts (session_id) WHERE is_voided = FALSE;

CREATE INDEX IF NOT EXISTS idx_debt_repayments_session  ON session_debt_repayments (session_id) WHERE is_voided = FALSE;
CREATE INDEX IF NOT EXISTS idx_debt_repayments_customer ON session_debt_repayments (customer_id) WHERE is_voided = FALSE;
CREATE INDEX IF NOT EXISTS idx_card_payments_session    ON session_card_payments (session_id) WHERE is_voided = FALSE;

CREATE INDEX IF NOT EXISTS idx_advances_cashier       ON cashier_advances (cashier_id);
CREATE INDEX IF NOT EXISTS idx_advances_staff         ON cashier_advances (staff_id) WHERE staff_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_advances_session       ON cashier_advances (session_id);
CREATE INDEX IF NOT EXISTS idx_advances_month         ON cashier_advances (month);
CREATE INDEX IF NOT EXISTS idx_advances_active        ON cashier_advances (cashier_id) WHERE is_voided = FALSE;

CREATE INDEX IF NOT EXISTS idx_expenses_store_date    ON register_expenses (store_id, expense_date DESC);
CREATE INDEX IF NOT EXISTS idx_expenses_session       ON register_expenses (session_id);
CREATE INDEX IF NOT EXISTS idx_expenses_active        ON register_expenses (store_id) WHERE is_voided = FALSE;
CREATE INDEX IF NOT EXISTS idx_expenses_non_sweep     ON register_expenses (session_id) WHERE is_voided = FALSE AND is_system_sweep = FALSE;
CREATE INDEX IF NOT EXISTS idx_expenses_category      ON register_expenses (category);

CREATE INDEX IF NOT EXISTS idx_register_ledger_store_created ON register_ledger (store_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payroll_settings_history_eff  ON payroll_settings_history (effective_from DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_customer_returns_refund_sess  ON customer_returns (refund_session_id) WHERE refund_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pool_updated           ON global_pool_state (updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_register_store         ON store_register_state (store_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_reports_date           ON daily_reports (report_date DESC);
CREATE INDEX IF NOT EXISTS idx_reports_store          ON daily_reports (store_id);

CREATE INDEX IF NOT EXISTS idx_audit_user             ON audit_logs (user_id);
CREATE INDEX IF NOT EXISTS idx_audit_table            ON audit_logs (table_name, record_id);
CREATE INDEX IF NOT EXISTS idx_audit_created          ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ussd_audit_user_created ON ussd_audit_logs (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ussd_audit_created     ON ussd_audit_logs (created_at DESC);

-- =============================================================================
-- PRODUCTION PERFORMANCE & INTEGRITY INDEXES (from Database Dump)
-- =============================================================================
CREATE INDEX IF NOT EXISTS idx_cashier_advances_cashier_id ON cashier_advances USING btree (cashier_id);
CREATE INDEX IF NOT EXISTS idx_cashier_advances_cashier_month ON cashier_advances USING btree (cashier_id, month);
CREATE INDEX IF NOT EXISTS idx_cashier_advances_created_at ON cashier_advances USING btree (created_at);
CREATE INDEX IF NOT EXISTS idx_cashier_advances_staff_month ON cashier_advances USING btree (staff_id, month);
CREATE INDEX IF NOT EXISTS idx_cashier_product_requests_cashier ON cashier_product_requests USING btree (cashier_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cashier_product_requests_status ON cashier_product_requests USING btree (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_customer_corrections_pending ON customer_corrections USING btree (customer_id) WHERE ((status)::text = 'pending'::text);
CREATE INDEX IF NOT EXISTS idx_customer_corrections_status ON customer_corrections USING btree (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_customer_feedback_created ON customer_feedback USING btree (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_customer_feedback_customer ON customer_feedback USING btree (customer_id);
CREATE INDEX IF NOT EXISTS idx_customer_returns_status ON customer_returns USING btree (status);
CREATE INDEX IF NOT EXISTS idx_customer_validations_status ON customer_validations USING btree (status);
CREATE INDEX IF NOT EXISTS idx_customers_cust_code ON customers USING btree (cust_code) WHERE (cust_code IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_customers_last_purchase ON customers USING btree (last_purchase_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_customers_pop ON customers USING btree (is_pop) WHERE (is_pop = true);
CREATE INDEX IF NOT EXISTS idx_customers_status_tier ON customers USING btree (status_tier);
CREATE INDEX IF NOT EXISTS idx_goods_receipt_items_pi ON goods_receipt_items USING btree (purchase_item_id);
CREATE INDEX IF NOT EXISTS idx_goods_receipt_items_receipt ON goods_receipt_items USING btree (receipt_id);
CREATE INDEX IF NOT EXISTS idx_goods_receipts_purchase ON goods_receipts USING btree (purchase_id);
CREATE INDEX IF NOT EXISTS idx_inventory_adjustment_items_adj ON inventory_adjustment_items USING btree (adjustment_id);
CREATE INDEX IF NOT EXISTS idx_ledger_created ON register_ledger USING btree (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_expense ON register_ledger USING btree (expense_id) WHERE (expense_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_ledger_store_date ON register_ledger USING btree (store_id, entry_date DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_user ON register_ledger USING btree (user_id);
CREATE INDEX IF NOT EXISTS idx_loyalty_ledger_customer_created ON loyalty_ledger USING btree (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_loyalty_ledger_ref ON loyalty_ledger USING btree (reference_type, reference_id);
CREATE INDEX IF NOT EXISTS idx_product_categories_parent ON product_categories USING btree (parent_id);
CREATE INDEX IF NOT EXISTS idx_product_serials_imei1 ON product_serials USING btree (imei_1) WHERE (imei_1 IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_product_serials_imei2 ON product_serials USING btree (imei_2) WHERE (imei_2 IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_product_serials_product_status ON product_serials USING btree (product_id, status);
CREATE INDEX IF NOT EXISTS idx_product_serials_purchase_item ON product_serials USING btree (purchase_item_id);
CREATE INDEX IF NOT EXISTS idx_product_serials_sale_item ON product_serials USING btree (sale_item_id) WHERE (sale_item_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_product_serials_serial ON product_serials USING btree (serial_number) WHERE (serial_number IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_product_serials_store_status ON product_serials USING btree (store_id, status);
CREATE INDEX IF NOT EXISTS idx_product_suppliers_supplier ON product_suppliers USING btree (supplier_id);
CREATE INDEX IF NOT EXISTS idx_products_barcode ON products USING btree (barcode) WHERE (barcode IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_products_brand ON products USING btree (brand_id);
CREATE INDEX IF NOT EXISTS idx_products_parent ON products USING btree (parent_product_id) WHERE (parent_product_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_purchase_items_product ON purchase_items USING btree (product_id);
CREATE INDEX IF NOT EXISTS idx_purchase_items_purchase ON purchase_items USING btree (purchase_id);
CREATE INDEX IF NOT EXISTS idx_purchases_status ON purchases USING btree (status);
CREATE INDEX IF NOT EXISTS idx_purchases_supplier ON purchases USING btree (supplier_id, purchase_date DESC);
CREATE INDEX IF NOT EXISTS idx_register_expenses_date ON register_expenses USING btree (expense_date);
CREATE INDEX IF NOT EXISTS idx_register_expenses_store_id ON register_expenses USING btree (store_id);
CREATE INDEX IF NOT EXISTS idx_salary_adjustments_cashier_month ON salary_adjustments USING btree (cashier_id, month);
CREATE INDEX IF NOT EXISTS idx_salary_adjustments_staff_month ON salary_adjustments USING btree (staff_id, month);
CREATE INDEX IF NOT EXISTS idx_salary_history ON cashier_salary_history USING btree (cashier_id, effective_from DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_salary_payments_cashier_month ON salary_payments USING btree (cashier_id, month);
CREATE INDEX IF NOT EXISTS idx_salary_payments_ledger ON salary_payments USING btree (ledger_id);
CREATE INDEX IF NOT EXISTS idx_salary_payments_staff_month ON salary_payments USING btree (staff_id, month);
CREATE INDEX IF NOT EXISTS idx_serial_identifiers_serial ON serial_identifiers USING btree (serial_id);
CREATE INDEX IF NOT EXISTS idx_session_debts_customer_id ON session_debts USING btree (customer_id);
CREATE INDEX IF NOT EXISTS idx_stock_balances_store ON stock_balances USING btree (store_id);
CREATE INDEX IF NOT EXISTS idx_stock_movements_date ON stock_movements USING btree (movement_date DESC);
CREATE INDEX IF NOT EXISTS idx_stock_movements_product ON stock_movements USING btree (product_id, store_id, movement_date DESC);
CREATE INDEX IF NOT EXISTS idx_stock_movements_ref ON stock_movements USING btree (reference_type, reference_id);
CREATE INDEX IF NOT EXISTS idx_stock_movements_serial ON stock_movements USING btree (serial_id) WHERE (serial_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_stock_transfer_items_transfer ON stock_transfer_items USING btree (transfer_id);
CREATE INDEX IF NOT EXISTS idx_storm_pop_active ON session_storm_entries USING btree (entered_at) WHERE ((is_pop_number = true) AND (is_voided = false));
CREATE INDEX IF NOT EXISTS idx_storm_pop_customer ON session_storm_entries USING btree (customer_id, entered_at DESC) WHERE ((is_pop_number = true) AND (is_voided = false));
CREATE INDEX IF NOT EXISTS idx_supplier_payments_purchase ON supplier_payments USING btree (purchase_id) WHERE (purchase_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_supplier_payments_supplier ON supplier_payments USING btree (supplier_id, paid_at DESC);
CREATE INDEX IF NOT EXISTS idx_supplier_return_items_pi ON supplier_return_items USING btree (purchase_item_id) WHERE (purchase_item_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_supplier_return_items_return ON supplier_return_items USING btree (supplier_return_id);
CREATE INDEX IF NOT EXISTS idx_supplier_returns_supplier ON supplier_returns USING btree (supplier_id);
CREATE INDEX IF NOT EXISTS idx_visit_checkins_customer ON customer_visit_checkins USING btree (customer_id, visited_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_acc_sales_serial_active ON session_accessory_sales USING btree (serial_id) WHERE ((serial_id IS NOT NULL) AND (is_voided = false) AND (returned_at IS NULL));
CREATE UNIQUE INDEX IF NOT EXISTS uq_accessory_sales_offline_sync ON session_accessory_sales USING btree (offline_sync_id) WHERE (offline_sync_id IS NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS uq_brands_name ON brands USING btree (lower(btrim((name)::text)));
CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_returns_idempotency ON customer_returns USING btree (idempotency_key) WHERE (idempotency_key IS NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_returns_sale ON customer_returns USING btree (accessory_sale_id) WHERE (accessory_sale_id IS NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS uq_goods_receipts_idempotency ON goods_receipts USING btree (idempotency_key) WHERE (idempotency_key IS NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_adjustments_idempotency ON inventory_adjustments USING btree (idempotency_key) WHERE (idempotency_key IS NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS uq_product_suppliers_code ON product_suppliers USING btree (supplier_id, lower(btrim((supplier_product_code)::text))) WHERE ((supplier_product_code IS NOT NULL) AND (btrim((supplier_product_code)::text) <> ''::text));
CREATE UNIQUE INDEX IF NOT EXISTS uq_product_suppliers_preferred ON product_suppliers USING btree (product_id) WHERE is_preferred;
CREATE UNIQUE INDEX IF NOT EXISTS uq_products_sku ON products USING btree (lower(btrim((sku)::text)));
CREATE UNIQUE INDEX IF NOT EXISTS uq_purchases_idempotency ON purchases USING btree (idempotency_key) WHERE (idempotency_key IS NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS uq_purchases_supplier_invoice ON purchases USING btree (supplier_id, lower(btrim((supplier_invoice_number)::text))) WHERE ((supplier_invoice_number IS NOT NULL) AND (btrim((supplier_invoice_number)::text) <> ''::text) AND ((status)::text <> 'cancelled'::text));
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_movements_reversal ON stock_movements USING btree (reverses_movement_id) WHERE (reverses_movement_id IS NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_transfers_idempotency ON stock_transfers USING btree (idempotency_key) WHERE (idempotency_key IS NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS uq_storm_entries_offline_sync ON session_storm_entries USING btree (offline_sync_id) WHERE (offline_sync_id IS NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_returns_idempotency ON supplier_returns USING btree (idempotency_key) WHERE (idempotency_key IS NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS uq_suppliers_name ON suppliers USING btree (lower(btrim((name)::text)));
CREATE UNIQUE INDEX IF NOT EXISTS uq_suppliers_tax_id ON suppliers USING btree (lower(btrim((tax_id)::text))) WHERE ((tax_id IS NOT NULL) AND (btrim((tax_id)::text) <> ''::text));

-- =============================================================================
-- VIEWS  (HI-19 & MD-15: Subquery-isolated, zero Cartesian multiplication)
-- =============================================================================

CREATE OR REPLACE VIEW product_requests AS
SELECT * FROM cashier_product_requests;

-- Real-time session totals per cashier (subquery-isolated; matches registerLedger.js)
CREATE OR REPLACE VIEW v_session_live_totals AS
WITH pt AS (
    SELECT COALESCE(
        (SELECT value::numeric FROM loyalty_settings WHERE key = 'point_to_dzd_value' LIMIT 1),
        1::numeric
    ) AS v
)
SELECT
    cs.id                                                           AS session_id,
    cs.cashier_id,
    u.full_name                                                     AS cashier_name,
    cs.store_id,
    s.name                                                          AS store_name,
    cs.session_date,
    cs.opening_cash,

    COALESCE(sim.sim_units_sold, 0)::bigint                         AS sim_units_sold,
    COALESCE(sim.sim_total_real_price, 0)::numeric                  AS sim_total_real_price,
    COALESCE(sim.sim_total_selling_price, 0)::numeric               AS sim_total_selling_price,
    COALESCE(sim.sim_total_points, 0)::bigint                       AS sim_total_points,
    COALESCE(sim.sim_total_commission, 0)::numeric                  AS sim_total_commission,
    COALESCE(sim.sim_total_profit, 0)::numeric                      AS sim_total_profit,

    COALESCE(storm.storm_total, 0)::numeric                         AS storm_total,

    COALESCE(acc.accessories_total, 0)::numeric                     AS accessories_total,
    COALESCE(acc.accessories_total_real_price, 0)::numeric          AS accessories_total_real_price,
    COALESCE(acc.accessories_total_commission, 0)::numeric          AS accessories_total_commission,
    COALESCE(acc.accessories_total_profit, 0)::numeric              AS accessories_total_profit,

    COALESCE(debt.debt_total, 0)::numeric                           AS debt_total,
    COALESCE(dr.debt_repayment_total, 0)::numeric                   AS debt_repayment_total,
    COALESCE(exp.expense_total, 0)::numeric                         AS register_expense_total,
    COALESCE(exp.expense_total, 0)::numeric                         AS expense_total,
    COALESCE(adv.advance_total, 0)::numeric                         AS advance_total,
    COALESCE(card.card_total, 0)::numeric                           AS card_total,
    COALESCE(ret.refund_total, 0)::numeric                          AS refund_total,

    (COALESCE(sim.sim_total_commission, 0)
     + COALESCE(acc.accessories_total_commission, 0))::numeric      AS total_cashier_benefit,

    (COALESCE(sim.loyalty_points_redeemed, 0)
     + COALESCE(storm.loyalty_points_redeemed, 0)
     + COALESCE(acc.loyalty_points_redeemed, 0))::numeric           AS loyalty_points_redeemed,

    (COALESCE(sim.loyalty_driven_revenue, 0)
     + COALESCE(storm.loyalty_driven_revenue, 0)
     + COALESCE(acc.loyalty_driven_revenue, 0))::numeric            AS loyalty_driven_revenue,

    -- Expected register cash matches registerLedger.js:
    --   opening_cash + sales_net_of_loyalty + debt_repayments
    --   - debts - card_payments - non_sweep_expenses - cashier_advances - customer_return_refunds
    ROUND(
        COALESCE(cs.opening_cash, 0)
        + (COALESCE(sim.sim_total_selling_price, 0) - COALESCE(sim.loyalty_points_redeemed, 0) * pt.v)
        + (COALESCE(storm.storm_total, 0) - COALESCE(storm.loyalty_points_redeemed, 0) * pt.v)
        + (COALESCE(acc.accessories_total, 0) - COALESCE(acc.loyalty_points_redeemed, 0) * pt.v)
        + COALESCE(dr.debt_repayment_total, 0)
        - COALESCE(debt.debt_total, 0)
        - COALESCE(card.card_total, 0)
        - COALESCE(exp.expense_total, 0)
        - COALESCE(adv.advance_total, 0)
        - COALESCE(ret.refund_total, 0),
        2
    )                                                               AS expected_register_cash
FROM cashier_sessions cs
JOIN users  u ON u.id = cs.cashier_id
JOIN stores s ON s.id = cs.store_id
CROSS JOIN pt
LEFT JOIN (
    SELECT
        session_id,
        COUNT(id)                                                                              AS sim_units_sold,
        SUM(real_price_snapshot)                                                               AS sim_total_real_price,
        SUM(selling_price_snapshot)                                                            AS sim_total_selling_price,
        SUM(commission_points_snapshot)                                                        AS sim_total_points,
        SUM(commission_snapshot)                                                               AS sim_total_commission,
        SUM(commission_points_snapshot::numeric + selling_price_snapshot - real_price_snapshot) AS sim_total_profit,
        SUM(COALESCE(loyalty_redeemed_snapshot, 0))                                            AS loyalty_points_redeemed,
        SUM(selling_price_snapshot) FILTER (WHERE customer_id IS NOT NULL)                     AS loyalty_driven_revenue
    FROM session_sim_sales
    WHERE is_voided = FALSE
    GROUP BY session_id
) sim ON sim.session_id = cs.id
LEFT JOIN (
    SELECT
        session_id,
        SUM(amount)                                                        AS storm_total,
        SUM(COALESCE(loyalty_redeemed_snapshot, 0))                        AS loyalty_points_redeemed,
        SUM(amount) FILTER (WHERE customer_id IS NOT NULL)                 AS loyalty_driven_revenue
    FROM session_storm_entries
    WHERE is_voided = FALSE
    GROUP BY session_id
) storm ON storm.session_id = cs.id
LEFT JOIN (
    SELECT
        session_id,
        SUM(price_snapshot)                                                           AS accessories_total,
        SUM(COALESCE(unit_cost_snapshot, real_price_snapshot, 0))                     AS accessories_total_real_price,
        SUM(commission_snapshot)                                                      AS accessories_total_commission,
        SUM(price_snapshot - COALESCE(unit_cost_snapshot, real_price_snapshot, 0))    AS accessories_total_profit,
        SUM(COALESCE(loyalty_redeemed_snapshot, 0))                                   AS loyalty_points_redeemed,
        SUM(price_snapshot) FILTER (WHERE customer_id IS NOT NULL)                    AS loyalty_driven_revenue
    FROM session_accessory_sales
    WHERE is_voided = FALSE AND returned_at IS NULL
    GROUP BY session_id
) acc ON acc.session_id = cs.id
LEFT JOIN (
    SELECT session_id, SUM(amount) AS debt_total
      FROM session_debts
     WHERE is_voided = FALSE
     GROUP BY session_id
) debt ON debt.session_id = cs.id
LEFT JOIN (
    SELECT session_id, SUM(amount) AS debt_repayment_total
      FROM session_debt_repayments
     WHERE is_voided = FALSE
     GROUP BY session_id
) dr ON dr.session_id = cs.id
LEFT JOIN (
    SELECT session_id, SUM(amount) AS expense_total
      FROM register_expenses
     WHERE session_id IS NOT NULL
       AND is_voided = FALSE
       AND COALESCE(is_system_sweep, FALSE) = FALSE
       AND COALESCE(description, '') NOT LIKE 'Automatic Daily Cash Collection%'
     GROUP BY session_id
) exp ON exp.session_id = cs.id
LEFT JOIN (
    SELECT session_id, SUM(amount) AS advance_total
      FROM cashier_advances
     WHERE session_id IS NOT NULL
       AND direction = 'advance'
       AND is_voided = FALSE
     GROUP BY session_id
) adv ON adv.session_id = cs.id
LEFT JOIN (
    SELECT session_id, SUM(amount) AS card_total
      FROM session_card_payments
     WHERE is_voided = FALSE
     GROUP BY session_id
) card ON card.session_id = cs.id
LEFT JOIN (
    SELECT refund_session_id AS session_id, SUM(refund_amount) AS refund_total
      FROM customer_returns
     WHERE refund_session_id IS NOT NULL
       AND COALESCE(disposition, '') <> 'rejected'
     GROUP BY refund_session_id
) ret ON ret.session_id = cs.id;

COMMENT ON VIEW v_session_live_totals IS
    'Subquery-isolated real-time totals per cashier session (zero Cartesian join multiplication). '
    'expected_register_cash matches registerLedger.js.';

CREATE OR REPLACE VIEW v_cashier_sim_inventory AS
SELECT
    sc.cashier_id,
    u.full_name                                                  AS cashier_name,
    u.store_id,
    s.name                                                       AS store_name,
    COUNT(*) FILTER (WHERE sc.status = 'available')              AS available_count,
    COUNT(*) FILTER (WHERE sc.status = 'sold')                   AS sold_count,
    COUNT(*) FILTER (WHERE sc.status = 'voided')                 AS voided_count,
    MIN(sc.serial_number) FILTER (WHERE sc.status = 'available') AS next_serial,
    MAX(sc.serial_number) FILTER (WHERE sc.status = 'available') AS last_serial,
    COUNT(*) FILTER (WHERE sc.status = 'available') <= 5         AS is_low_stock
FROM sim_cards sc
JOIN users  u ON u.id = sc.cashier_id
JOIN stores s ON s.id = u.store_id
GROUP BY sc.cashier_id, u.full_name, u.store_id, s.name;

CREATE OR REPLACE VIEW v_current_pool AS
SELECT id, available_balance, available_bonus, available_points, updated_at, updated_by, notes
FROM global_pool_state
WHERE is_voided = FALSE
ORDER BY id DESC
LIMIT 1;

CREATE OR REPLACE VIEW v_current_register AS
SELECT DISTINCT ON (store_id)
    store_id, cash_amount, updated_at, updated_by
FROM store_register_state
ORDER BY store_id, id DESC;

CREATE OR REPLACE VIEW v_monthly_summary AS
SELECT
    date_trunc('month', cs.session_date::timestamptz)::date AS month,
    cs.store_id,
    COUNT(DISTINCT cs.session_date)                         AS days_with_activity,
    SUM(v.sim_units_sold)                                   AS total_sim_units,
    SUM(v.sim_total_selling_price)                          AS total_selling_price,
    SUM(v.sim_total_real_price)                             AS total_real_price,
    SUM(v.storm_total)                                      AS total_storm,
    SUM(v.accessories_total)                                AS total_accessories,
    SUM(v.total_cashier_benefit)                            AS total_commissions,
    SUM(v.debt_total)                                       AS total_debts,
    SUM(v.sim_total_profit + v.accessories_total_profit)    AS gross_profit,
    SUM(v.loyalty_points_redeemed)                          AS loyalty_points_redeemed,
    SUM(v.loyalty_driven_revenue)                           AS loyalty_driven_revenue
FROM v_session_live_totals v
JOIN cashier_sessions cs ON cs.id = v.session_id
GROUP BY date_trunc('month', cs.session_date::timestamptz)::date, cs.store_id;

CREATE OR REPLACE VIEW v_supplier_balances AS
SELECT
    s.id AS supplier_id,
    COALESCE(p.invoiced, 0)::numeric AS invoiced_total,
    COALESCE(pay.paid, 0)::numeric   AS paid_total,
    COALESCE(r.credits, 0)::numeric  AS credit_total,
    (COALESCE(p.invoiced, 0) - COALESCE(pay.paid, 0) - COALESCE(r.credits, 0))::numeric AS balance_due
FROM suppliers s
LEFT JOIN (
    SELECT supplier_id, SUM(grand_total) AS invoiced
      FROM purchases
     WHERE status IN ('partially_received', 'received')
     GROUP BY supplier_id
) p ON p.supplier_id = s.id
LEFT JOIN (
    SELECT supplier_id, SUM(amount) AS paid
      FROM supplier_payments
     GROUP BY supplier_id
) pay ON pay.supplier_id = s.id
LEFT JOIN (
    SELECT supplier_id, SUM(credit_total) AS credits
      FROM supplier_returns
     GROUP BY supplier_id
) r ON r.supplier_id = s.id;

-- =============================================================================
-- UPDATED_AT & INVENTORY TRIGGER FUNCTIONS
-- =============================================================================

CREATE OR REPLACE FUNCTION fn_set_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_users_updated_at     ON users;
DROP TRIGGER IF EXISTS trg_offers_updated_at    ON offers;
DROP TRIGGER IF EXISTS trg_products_updated_at  ON products;
DROP TRIGGER IF EXISTS trg_customers_updated_at ON customers;

CREATE TRIGGER trg_users_updated_at
    BEFORE UPDATE ON users
    FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

CREATE TRIGGER trg_offers_updated_at
    BEFORE UPDATE ON offers
    FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

CREATE TRIGGER trg_products_updated_at
    BEFORE UPDATE ON products
    FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

CREATE TRIGGER trg_customers_updated_at
    BEFORE UPDATE ON customers
    FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

CREATE OR REPLACE FUNCTION fn_products_default_sku()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.sku IS NULL OR btrim(NEW.sku) = '' THEN
        NEW.sku := 'SKU-' || lpad(NEW.id::text, 6, '0');
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fn_apply_stock_movement()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
    delta integer := NEW.quantity_in - NEW.quantity_out;
BEGIN
    IF delta >= 0 THEN
        INSERT INTO stock_balances (product_id, store_id, quantity)
        VALUES (NEW.product_id, NEW.store_id, delta)
        ON CONFLICT (product_id, store_id) DO UPDATE
            SET quantity = stock_balances.quantity + EXCLUDED.quantity, updated_at = NOW();
    ELSE
        UPDATE stock_balances
           SET quantity = quantity + delta, updated_at = NOW()
         WHERE product_id = NEW.product_id AND store_id = NEW.store_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'insufficient stock: no balance for product % in store %', NEW.product_id, NEW.store_id
                USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_balances_nonneg';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fn_sync_product_stock()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
    d integer;
BEGIN
    IF TG_OP = 'INSERT' THEN d := NEW.quantity; ELSE d := NEW.quantity - OLD.quantity; END IF;
    IF d <> 0 THEN
        UPDATE products SET stock_quantity = COALESCE(stock_quantity, 0) + d WHERE id = NEW.product_id;
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fn_sync_serial_identifiers()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW.imei_1 IS NOT DISTINCT FROM OLD.imei_1
           AND NEW.imei_2 IS NOT DISTINCT FROM OLD.imei_2
           AND NEW.serial_number IS NOT DISTINCT FROM OLD.serial_number THEN
            RETURN NEW;
        END IF;
        DELETE FROM serial_identifiers WHERE serial_id = NEW.id;
    END IF;
    IF NEW.imei_1 IS NOT NULL THEN
        INSERT INTO serial_identifiers (identifier, serial_id, kind) VALUES (NEW.imei_1, NEW.id, 'imei_1');
    END IF;
    IF NEW.imei_2 IS NOT NULL THEN
        INSERT INTO serial_identifiers (identifier, serial_id, kind) VALUES (NEW.imei_2, NEW.id, 'imei_2');
    END IF;
    IF NEW.serial_number IS NOT NULL THEN
        INSERT INTO serial_identifiers (identifier, serial_id, kind) VALUES (NEW.serial_number, NEW.id, 'serial');
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fn_stock_movements_append_only()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'stock_movements is an append-only ledger: post a reversal or adjustment instead'
        USING ERRCODE = 'integrity_constraint_violation';
END;
$$;

DROP TRIGGER IF EXISTS trg_products_default_sku        ON products;
DROP TRIGGER IF EXISTS trg_stock_movements_apply       ON stock_movements;
DROP TRIGGER IF EXISTS trg_stock_balances_sync_product ON stock_balances;
DROP TRIGGER IF EXISTS trg_product_serials_identifiers ON product_serials;
DROP TRIGGER IF EXISTS trg_stock_movements_no_update   ON stock_movements;
DROP TRIGGER IF EXISTS trg_stock_movements_no_truncate ON stock_movements;

CREATE TRIGGER trg_products_default_sku
    BEFORE INSERT ON products FOR EACH ROW EXECUTE FUNCTION fn_products_default_sku();
CREATE TRIGGER trg_stock_movements_apply
    AFTER INSERT ON stock_movements FOR EACH ROW EXECUTE FUNCTION fn_apply_stock_movement();
CREATE TRIGGER trg_stock_balances_sync_product
    AFTER INSERT OR UPDATE ON stock_balances FOR EACH ROW EXECUTE FUNCTION fn_sync_product_stock();
CREATE TRIGGER trg_product_serials_identifiers
    AFTER INSERT OR UPDATE ON product_serials FOR EACH ROW EXECUTE FUNCTION fn_sync_serial_identifiers();
CREATE TRIGGER trg_stock_movements_no_update
    BEFORE UPDATE OR DELETE ON stock_movements FOR EACH ROW EXECUTE FUNCTION fn_stock_movements_append_only();
CREATE TRIGGER trg_stock_movements_no_truncate
    BEFORE TRUNCATE ON stock_movements FOR EACH STATEMENT EXECUTE FUNCTION fn_stock_movements_append_only();

-- =============================================================================
-- ENFORCE IMMUTABILITY ON DAILY REPORTS & AUDIT LOGS (LO-05: includes TRUNCATE)
-- =============================================================================

CREATE OR REPLACE FUNCTION fn_protect_daily_reports()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'TRUNCATE' THEN
        RAISE EXCEPTION 'daily_reports rows are immutable. TRUNCATE is forbidden.';
    END IF;
    RAISE EXCEPTION
        'daily_reports rows are immutable. % operation on id=% is forbidden.',
        TG_OP, OLD.id;
END;
$$;

CREATE OR REPLACE FUNCTION fn_protect_daily_reports_update()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION
        'daily_reports rows are immutable. Update operation on id=% is forbidden.',
        OLD.id;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_daily_reports_delete   ON daily_reports;
DROP TRIGGER IF EXISTS trg_protect_daily_reports_update   ON daily_reports;
DROP TRIGGER IF EXISTS trg_protect_daily_reports_truncate ON daily_reports;

CREATE TRIGGER trg_protect_daily_reports_delete
    BEFORE DELETE ON daily_reports
    FOR EACH ROW EXECUTE FUNCTION fn_protect_daily_reports();

CREATE TRIGGER trg_protect_daily_reports_update
    BEFORE UPDATE ON daily_reports
    FOR EACH ROW EXECUTE FUNCTION fn_protect_daily_reports_update();

CREATE TRIGGER trg_protect_daily_reports_truncate
    BEFORE TRUNCATE ON daily_reports
    FOR EACH STATEMENT EXECUTE FUNCTION fn_protect_daily_reports();

CREATE OR REPLACE FUNCTION fn_protect_audit_logs()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'TRUNCATE' THEN
        RAISE EXCEPTION 'audit_logs is append-only. TRUNCATE is forbidden.';
    END IF;
    RAISE EXCEPTION 'audit_logs is append-only. Mutation forbidden on id=%', OLD.id;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_audit_logs          ON audit_logs;
DROP TRIGGER IF EXISTS trg_protect_audit_logs_truncate ON audit_logs;

CREATE TRIGGER trg_protect_audit_logs
    BEFORE UPDATE OR DELETE ON audit_logs
    FOR EACH ROW EXECUTE FUNCTION fn_protect_audit_logs();

CREATE TRIGGER trg_protect_audit_logs_truncate
    BEFORE TRUNCATE ON audit_logs
    FOR EACH STATEMENT EXECUTE FUNCTION fn_protect_audit_logs();

-- =============================================================================
-- CLOSED-SESSION INSERT GUARD (HI-12)
-- Prevent inserting new entries into any non-open session across all 8 tables.
-- =============================================================================

CREATE OR REPLACE FUNCTION fn_guard_closed_session()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
    v_status session_status;
BEGIN
    IF NEW.session_id IS NOT NULL THEN
        SELECT status INTO v_status
        FROM cashier_sessions
        WHERE id = NEW.session_id;

        IF v_status IS NULL OR v_status <> 'open' THEN
            RAISE EXCEPTION
                'Cannot add entries to a non-open session (session_id=%, status=%).',
                NEW.session_id, v_status;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_sim_sales_closed_session       ON session_sim_sales;
DROP TRIGGER IF EXISTS trg_guard_storm_closed_session           ON session_storm_entries;
DROP TRIGGER IF EXISTS trg_guard_acc_sales_closed_session       ON session_accessory_sales;
DROP TRIGGER IF EXISTS trg_guard_debts_closed_session           ON session_debts;
DROP TRIGGER IF EXISTS trg_guard_advances_closed_session        ON cashier_advances;
DROP TRIGGER IF EXISTS trg_guard_expenses_closed_session        ON register_expenses;
DROP TRIGGER IF EXISTS trg_guard_card_closed_session            ON session_card_payments;
DROP TRIGGER IF EXISTS trg_guard_debt_repayments_closed_session ON session_debt_repayments;

CREATE TRIGGER trg_guard_sim_sales_closed_session
    BEFORE INSERT ON session_sim_sales
    FOR EACH ROW EXECUTE FUNCTION fn_guard_closed_session();

CREATE TRIGGER trg_guard_storm_closed_session
    BEFORE INSERT ON session_storm_entries
    FOR EACH ROW EXECUTE FUNCTION fn_guard_closed_session();

CREATE TRIGGER trg_guard_acc_sales_closed_session
    BEFORE INSERT ON session_accessory_sales
    FOR EACH ROW EXECUTE FUNCTION fn_guard_closed_session();

CREATE TRIGGER trg_guard_debts_closed_session
    BEFORE INSERT ON session_debts
    FOR EACH ROW EXECUTE FUNCTION fn_guard_closed_session();

CREATE TRIGGER trg_guard_advances_closed_session
    BEFORE INSERT ON cashier_advances
    FOR EACH ROW EXECUTE FUNCTION fn_guard_closed_session();

CREATE TRIGGER trg_guard_expenses_closed_session
    BEFORE INSERT ON register_expenses
    FOR EACH ROW EXECUTE FUNCTION fn_guard_closed_session();

CREATE TRIGGER trg_guard_card_closed_session
    BEFORE INSERT ON session_card_payments
    FOR EACH ROW EXECUTE FUNCTION fn_guard_closed_session();

CREATE TRIGGER trg_guard_debt_repayments_closed_session
    BEFORE INSERT ON session_debt_repayments
    FOR EACH ROW EXECUTE FUNCTION fn_guard_closed_session();

-- =============================================================================
-- ROW-LEVEL SECURITY (RLS) (HI-19, MD-15)
-- Enables cashier data isolation at the database layer.
-- Uses NULLIF(current_setting('app.current_user_id', TRUE), '')::INT so empty
-- session settings never throw integer cast errors, and defines explicit
-- WITH CHECK clauses for INSERT/UPDATE enforcement.
--
-- FORCE ROW LEVEL SECURITY NOTE:
-- Table owners bypass ENABLE ROW LEVEL SECURITY by default in PostgreSQL
-- (and roles with SUPERUSER/BYPASSRLS always bypass RLS). Connect the Node API
-- pool using a dedicated least-privilege non-owner role (NOBYPASSRLS,
-- NOSUPERUSER) or, once all queries execute inside db.withRLS(), enforce RLS
-- on the owner role as well via:
--   ALTER TABLE cashier_sessions        FORCE ROW LEVEL SECURITY;
--   ALTER TABLE session_sim_sales       FORCE ROW LEVEL SECURITY;
--   ALTER TABLE session_storm_entries   FORCE ROW LEVEL SECURITY;
--   ALTER TABLE session_accessory_sales FORCE ROW LEVEL SECURITY;
--   ALTER TABLE session_debts           FORCE ROW LEVEL SECURITY;
--   ALTER TABLE session_debt_repayments FORCE ROW LEVEL SECURITY;
--   ALTER TABLE session_card_payments   FORCE ROW LEVEL SECURITY;
--   ALTER TABLE cashier_advances        FORCE ROW LEVEL SECURITY;
--   ALTER TABLE register_expenses       FORCE ROW LEVEL SECURITY;
--   ALTER TABLE sim_cards               FORCE ROW LEVEL SECURITY;
-- =============================================================================

ALTER TABLE cashier_sessions        ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_sim_sales       ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_storm_entries   ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_accessory_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_debts           ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_debt_repayments ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_card_payments   ENABLE ROW LEVEL SECURITY;
ALTER TABLE cashier_advances        ENABLE ROW LEVEL SECURITY;
ALTER TABLE register_expenses       ENABLE ROW LEVEL SECURITY;
ALTER TABLE sim_cards               ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS policy_sessions_isolation        ON cashier_sessions;
DROP POLICY IF EXISTS policy_sim_sales_isolation       ON session_sim_sales;
DROP POLICY IF EXISTS policy_storm_isolation           ON session_storm_entries;
DROP POLICY IF EXISTS policy_acc_sales_isolation       ON session_accessory_sales;
DROP POLICY IF EXISTS policy_debts_isolation           ON session_debts;
DROP POLICY IF EXISTS policy_debt_repayments_isolation ON session_debt_repayments;
DROP POLICY IF EXISTS policy_card_payments_isolation   ON session_card_payments;
DROP POLICY IF EXISTS policy_advances_isolation        ON cashier_advances;
DROP POLICY IF EXISTS policy_expenses_isolation        ON register_expenses;
DROP POLICY IF EXISTS policy_sim_cards_isolation       ON sim_cards;

CREATE POLICY policy_sessions_isolation ON cashier_sessions
    FOR ALL
    USING (
        current_setting('app.current_user_role', TRUE) = 'admin'
        OR cashier_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::INT
    )
    WITH CHECK (
        current_setting('app.current_user_role', TRUE) = 'admin'
        OR cashier_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::INT
    );

CREATE POLICY policy_sim_sales_isolation ON session_sim_sales
    FOR ALL
    USING (
        current_setting('app.current_user_role', TRUE) = 'admin'
        OR EXISTS (
            SELECT 1 FROM cashier_sessions cs
            WHERE cs.id = session_id
              AND cs.cashier_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::INT
        )
    )
    WITH CHECK (
        current_setting('app.current_user_role', TRUE) = 'admin'
        OR EXISTS (
            SELECT 1 FROM cashier_sessions cs
            WHERE cs.id = session_id
              AND cs.cashier_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::INT
        )
    );

CREATE POLICY policy_storm_isolation ON session_storm_entries
    FOR ALL
    USING (
        current_setting('app.current_user_role', TRUE) = 'admin'
        OR EXISTS (
            SELECT 1 FROM cashier_sessions cs
            WHERE cs.id = session_id
              AND cs.cashier_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::INT
        )
    )
    WITH CHECK (
        current_setting('app.current_user_role', TRUE) = 'admin'
        OR EXISTS (
            SELECT 1 FROM cashier_sessions cs
            WHERE cs.id = session_id
              AND cs.cashier_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::INT
        )
    );

CREATE POLICY policy_acc_sales_isolation ON session_accessory_sales
    FOR ALL
    USING (
        current_setting('app.current_user_role', TRUE) = 'admin'
        OR EXISTS (
            SELECT 1 FROM cashier_sessions cs
            WHERE cs.id = session_id
              AND cs.cashier_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::INT
        )
    )
    WITH CHECK (
        current_setting('app.current_user_role', TRUE) = 'admin'
        OR EXISTS (
            SELECT 1 FROM cashier_sessions cs
            WHERE cs.id = session_id
              AND cs.cashier_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::INT
        )
    );

CREATE POLICY policy_debts_isolation ON session_debts
    FOR ALL
    USING (
        current_setting('app.current_user_role', TRUE) = 'admin'
        OR EXISTS (
            SELECT 1 FROM cashier_sessions cs
            WHERE cs.id = session_id
              AND cs.cashier_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::INT
        )
    )
    WITH CHECK (
        current_setting('app.current_user_role', TRUE) = 'admin'
        OR EXISTS (
            SELECT 1 FROM cashier_sessions cs
            WHERE cs.id = session_id
              AND cs.cashier_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::INT
        )
    );

CREATE POLICY policy_debt_repayments_isolation ON session_debt_repayments
    FOR ALL
    USING (
        current_setting('app.current_user_role', TRUE) = 'admin'
        OR EXISTS (
            SELECT 1 FROM cashier_sessions cs
            WHERE cs.id = session_id
              AND cs.cashier_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::INT
        )
    )
    WITH CHECK (
        current_setting('app.current_user_role', TRUE) = 'admin'
        OR EXISTS (
            SELECT 1 FROM cashier_sessions cs
            WHERE cs.id = session_id
              AND cs.cashier_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::INT
        )
    );

CREATE POLICY policy_card_payments_isolation ON session_card_payments
    FOR ALL
    USING (
        current_setting('app.current_user_role', TRUE) = 'admin'
        OR EXISTS (
            SELECT 1 FROM cashier_sessions cs
            WHERE cs.id = session_id
              AND cs.cashier_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::INT
        )
    )
    WITH CHECK (
        current_setting('app.current_user_role', TRUE) = 'admin'
        OR EXISTS (
            SELECT 1 FROM cashier_sessions cs
            WHERE cs.id = session_id
              AND cs.cashier_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::INT
        )
    );

CREATE POLICY policy_advances_isolation ON cashier_advances
    FOR ALL
    USING (
        current_setting('app.current_user_role', TRUE) = 'admin'
        OR cashier_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::INT
    )
    WITH CHECK (
        current_setting('app.current_user_role', TRUE) = 'admin'
        OR cashier_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::INT
    );

CREATE POLICY policy_expenses_isolation ON register_expenses
    FOR ALL
    USING (
        current_setting('app.current_user_role', TRUE) = 'admin'
        OR (
            session_id IS NOT NULL
            AND EXISTS (
                SELECT 1 FROM cashier_sessions cs
                WHERE cs.id = session_id
                  AND cs.cashier_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::INT
            )
        )
    )
    WITH CHECK (
        current_setting('app.current_user_role', TRUE) = 'admin'
        OR (
            session_id IS NOT NULL
            AND EXISTS (
                SELECT 1 FROM cashier_sessions cs
                WHERE cs.id = session_id
                  AND cs.cashier_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::INT
            )
        )
    );

CREATE POLICY policy_sim_cards_isolation ON sim_cards
    FOR ALL
    USING (
        current_setting('app.current_user_role', TRUE) = 'admin'
        OR cashier_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::INT
    )
    WITH CHECK (
        current_setting('app.current_user_role', TRUE) = 'admin'
        OR cashier_id = NULLIF(current_setting('app.current_user_id', TRUE), '')::INT
    );

-- =============================================================================
-- END OF SCHEMA
-- =============================================================================
