-- Inventory and return dependencies from the companion schema, kept local to this migration.

CREATE SEQUENCE IF NOT EXISTS adjustment_number_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS customer_return_number_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS goods_receipt_number_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS purchase_number_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS supplier_return_number_seq START WITH 1 INCREMENT BY 1;
CREATE SEQUENCE IF NOT EXISTS transfer_number_seq START WITH 1 INCREMENT BY 1;

-- Product catalog
ALTER TABLE product_categories
  ADD COLUMN IF NOT EXISTS parent_id INT     REFERENCES product_categories(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;

CREATE TABLE IF NOT EXISTS brands (
  id         SERIAL       PRIMARY KEY,
  name       VARCHAR(100) NOT NULL UNIQUE CHECK (length(btrim(name)) > 0),
  is_active  BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

ALTER TABLE products
  ADD COLUMN IF NOT EXISTS real_price               NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS barcode                  VARCHAR(100),
  ADD COLUMN IF NOT EXISTS low_stock_threshold      INT           DEFAULT 5,
  ADD COLUMN IF NOT EXISTS loyalty_points           NUMERIC(10,2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS stock_quantity           INT           DEFAULT 0,
  ADD COLUMN IF NOT EXISTS sku                      VARCHAR(64),
  ADD COLUMN IF NOT EXISTS description              TEXT,
  ADD COLUMN IF NOT EXISTS brand_id                 INT           REFERENCES brands(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS model                    VARCHAR(100),
  ADD COLUMN IF NOT EXISTS unit                     VARCHAR(20)   NOT NULL DEFAULT 'piece',
  ADD COLUMN IF NOT EXISTS tax_rate                 NUMERIC(5,2)  NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS track_serial             BOOLEAN       NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS reorder_level            INT,
  ADD COLUMN IF NOT EXISTS warranty_duration_months INT           NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS parent_product_id        INT           REFERENCES products(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS variant_attributes       JSONB         NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS avg_cost                 NUMERIC(14,4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_purchase_price      NUMERIC(14,2);

UPDATE products SET real_price = price WHERE real_price IS NULL;
ALTER TABLE products ALTER COLUMN real_price SET NOT NULL;

UPDATE products SET sku = 'SKU-' || lpad(id::text, greatest(6, length(id::text)), '0') WHERE sku IS NULL OR btrim(sku) = '';
ALTER TABLE products ALTER COLUMN sku SET NOT NULL;


CREATE UNIQUE INDEX IF NOT EXISTS uq_products_barcode ON products (barcode) WHERE barcode IS NOT NULL;

ALTER TABLE cashier_sessions
  ADD COLUMN IF NOT EXISTS closing_cash         NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS cash_discrepancy     NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS shift_mode           VARCHAR(20) NOT NULL DEFAULT 'regular',
  ADD COLUMN IF NOT EXISTS covered_cashier_id   INT         REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS shift_start_override VARCHAR(5),
  ADD COLUMN IF NOT EXISTS swap_confirmed       BOOLEAN     NOT NULL DEFAULT FALSE;

CREATE UNIQUE INDEX IF NOT EXISTS uq_cashier_sessions_one_open
  ON cashier_sessions (cashier_id) WHERE status = 'open';

-- Sale snapshots and returns
ALTER TABLE session_accessory_sales
  ADD COLUMN IF NOT EXISTS real_price_snapshot       NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS customer_id               INT           REFERENCES customers(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS loyalty_earned_snapshot   NUMERIC(10,2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS loyalty_redeemed_snapshot NUMERIC(10,2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS serial_id                 INT,
  ADD COLUMN IF NOT EXISTS unit_cost_snapshot        NUMERIC(14,4),
  ADD COLUMN IF NOT EXISTS returned_at               TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS offline_sync_id           VARCHAR(100);

UPDATE session_accessory_sales SET real_price_snapshot = price_snapshot WHERE real_price_snapshot IS NULL;
ALTER TABLE session_accessory_sales ALTER COLUMN real_price_snapshot SET NOT NULL;

ALTER TABLE daily_reports
  ADD COLUMN IF NOT EXISTS loyalty_points_redeemed NUMERIC(12,2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS loyalty_driven_revenue  NUMERIC(12,2) DEFAULT 0;

CREATE TABLE IF NOT EXISTS app_settings (
  key        VARCHAR(80) PRIMARY KEY,
  value      JSONB       NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by INT         REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS loyalty_settings (
  key         VARCHAR(50) PRIMARY KEY,
  value       NUMERIC     NOT NULL CHECK (value <> 'NaN'::numeric),
  description TEXT
);

CREATE TABLE IF NOT EXISTS register_ledger (
  id              SERIAL        PRIMARY KEY,
  store_id        INT           NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  user_id         INT           NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  session_id      INT           REFERENCES cashier_sessions(id) ON DELETE RESTRICT,
  source          VARCHAR(10)   NOT NULL CHECK (source IN ('session', 'manual')),
  direction       VARCHAR(3)    NOT NULL CHECK (direction IN ('in', 'out')),
  entry_date      DATE          NOT NULL,
  description     TEXT          NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 500),
  total_amount    NUMERIC(14,2) NOT NULL CHECK (total_amount <> 'NaN'::numeric),
  sim_amount      NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (sim_amount <> 'NaN'::numeric),
  storm_amount    NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (storm_amount <> 'NaN'::numeric),
  product_amount  NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (product_amount <> 'NaN'::numeric),
  debts_amount    NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (debts_amount <> 'NaN'::numeric),
  expenses_amount NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (expenses_amount <> 'NaN'::numeric),
  advances_amount NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (advances_amount <> 'NaN'::numeric),
  card_amount     NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (card_amount <> 'NaN'::numeric),
  expense_id      INT           REFERENCES register_expenses(id) ON DELETE SET NULL,
  is_voided       BOOLEAN       NOT NULL DEFAULT FALSE,
  voided_at       TIMESTAMPTZ,
  voided_by       INT           REFERENCES users(id) ON DELETE SET NULL,
  void_reason     TEXT          CHECK (void_reason IS NULL OR (length(btrim(void_reason)) BETWEEN 1 AND 500)),
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  created_by      INT           NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  CONSTRAINT ledger_source_rules CHECK (
    (source = 'session' AND session_id IS NOT NULL AND direction = 'in') OR
    (source = 'manual'  AND session_id IS NULL     AND total_amount > 0)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_session_active
  ON register_ledger (session_id)
  WHERE source = 'session' AND is_voided = FALSE;
CREATE INDEX IF NOT EXISTS idx_register_ledger_store_created
  ON register_ledger (store_id, created_at DESC);

CREATE TABLE IF NOT EXISTS suppliers (
  id            SERIAL       PRIMARY KEY,
  name          VARCHAR(150) NOT NULL CHECK (length(btrim(name)) > 0),
  phone         VARCHAR(30),
  email         VARCHAR(150),
  address       TEXT,
  tax_id        VARCHAR(50),
  payment_terms VARCHAR(100),
  is_active     BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS product_suppliers (
  id                    SERIAL        PRIMARY KEY,
  product_id            INT           NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  supplier_id           INT           NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
  supplier_product_code VARCHAR(100),
  last_quoted_price     NUMERIC(14,2) CHECK (last_quoted_price IS NULL OR (last_quoted_price >= 0 AND last_quoted_price <> 'NaN'::numeric)),
  quoted_at             TIMESTAMPTZ,
  last_purchase_price   NUMERIC(14,2) CHECK (last_purchase_price IS NULL OR (last_purchase_price >= 0 AND last_purchase_price <> 'NaN'::numeric)),
  last_purchase_at      TIMESTAMPTZ,
  minimum_order_qty     INT           NOT NULL DEFAULT 1 CHECK (minimum_order_qty >= 1),
  lead_time_days        INT           CHECK (lead_time_days IS NULL OR lead_time_days >= 0),
  is_preferred          BOOLEAN       NOT NULL DEFAULT FALSE,
  created_at            TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_product_supplier UNIQUE (product_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS purchases (
  id                         SERIAL        PRIMARY KEY,
  purchase_number            VARCHAR(30)   NOT NULL UNIQUE DEFAULT ('PUR-' || lpad(nextval('purchase_number_seq')::text, 6, '0')),
  supplier_id                INT           NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  supplier_invoice_number    VARCHAR(100),
  purchase_date              DATE          NOT NULL DEFAULT CURRENT_DATE,
  store_id                   INT           NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  status                     VARCHAR(20)   NOT NULL DEFAULT 'draft'
                               CHECK (status IN ('draft', 'ordered', 'partially_received', 'received', 'cancelled')),
  subtotal                   NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (subtotal >= 0 AND subtotal <> 'NaN'::numeric),
  discount_total             NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (discount_total >= 0 AND discount_total <> 'NaN'::numeric),
  tax_total                  NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (tax_total >= 0 AND tax_total <> 'NaN'::numeric),
  additional_costs           NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (additional_costs >= 0 AND additional_costs <> 'NaN'::numeric),
  additional_cost_allocation VARCHAR(10)   NOT NULL DEFAULT 'by_value' CHECK (additional_cost_allocation IN ('by_value', 'by_quantity')),
  grand_total                NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (grand_total >= 0 AND grand_total <> 'NaN'::numeric),
  notes                      TEXT,
  created_by                 INT           REFERENCES users(id) ON DELETE SET NULL,
  cancelled_at               TIMESTAMPTZ,
  cancelled_by               INT           REFERENCES users(id) ON DELETE SET NULL,
  cancel_reason              TEXT,
  idempotency_key            VARCHAR(100)  UNIQUE,
  created_at                 TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at                 TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS purchase_items (
  id                        SERIAL        PRIMARY KEY,
  purchase_id               INT           NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
  product_id                INT           NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  quantity_ordered          INT           NOT NULL CHECK (quantity_ordered > 0),
  quantity_received         INT           NOT NULL DEFAULT 0 CHECK (quantity_received >= 0 AND quantity_received <= quantity_ordered),
  unit_purchase_price       NUMERIC(14,2) NOT NULL CHECK (unit_purchase_price >= 0 AND unit_purchase_price <> 'NaN'::numeric),
  discount_amount           NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0 AND discount_amount <> 'NaN'::numeric),
  tax_rate                  NUMERIC(5,2)  NOT NULL DEFAULT 0 CHECK (tax_rate >= 0 AND tax_rate <= 100 AND tax_rate <> 'NaN'::numeric),
  tax_recoverable           BOOLEAN       NOT NULL DEFAULT TRUE,
  tax_amount                NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (tax_amount >= 0 AND tax_amount <> 'NaN'::numeric),
  allocated_additional_cost NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (allocated_additional_cost >= 0 AND allocated_additional_cost <> 'NaN'::numeric),
  unit_landed_cost          NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (unit_landed_cost >= 0 AND unit_landed_cost <> 'NaN'::numeric),
  line_total                NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (line_total >= 0 AND line_total <> 'NaN'::numeric),
  created_at                TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at                TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS goods_receipts (
  id              SERIAL       PRIMARY KEY,
  receipt_number  VARCHAR(30)  NOT NULL UNIQUE DEFAULT ('GRN-' || lpad(nextval('goods_receipt_number_seq')::text, 6, '0')),
  purchase_id     INT          NOT NULL REFERENCES purchases(id) ON DELETE RESTRICT,
  store_id        INT          NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  received_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  received_by     INT          REFERENCES users(id) ON DELETE SET NULL,
  notes           TEXT,
  idempotency_key VARCHAR(100) UNIQUE,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS goods_receipt_items (
  id               SERIAL        PRIMARY KEY,
  receipt_id       INT           NOT NULL REFERENCES goods_receipts(id) ON DELETE CASCADE,
  purchase_item_id INT           NOT NULL REFERENCES purchase_items(id) ON DELETE RESTRICT,
  product_id       INT           NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  quantity         INT           NOT NULL CHECK (quantity > 0),
  unit_cost        NUMERIC(14,4) NOT NULL CHECK (unit_cost >= 0 AND unit_cost <> 'NaN'::numeric)
);

CREATE TABLE IF NOT EXISTS product_serials (
  id                  SERIAL        PRIMARY KEY,
  product_id          INT           NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  imei_1              VARCHAR(15)   CHECK (imei_1 IS NULL OR imei_1 ~ '^[0-9]{15}$'),
  imei_2              VARCHAR(15)   CHECK (imei_2 IS NULL OR imei_2 ~ '^[0-9]{15}$'),
  serial_number       VARCHAR(64)   CHECK (serial_number IS NULL OR serial_number ~ '^[A-Z0-9][A-Z0-9._/-]{2,63}$'),
  purchase_item_id    INT           REFERENCES purchase_items(id) ON DELETE SET NULL,
  receipt_item_id     INT           REFERENCES goods_receipt_items(id) ON DELETE SET NULL,
  unit_cost           NUMERIC(14,4) NOT NULL CHECK (unit_cost >= 0 AND unit_cost <> 'NaN'::numeric),
  store_id            INT           NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  status              VARCHAR(20)   NOT NULL DEFAULT 'in_stock'
                        CHECK (status IN ('in_stock', 'reserved', 'sold', 'returned', 'repair', 'damaged', 'supplier_returned', 'written_off')),
  purchase_date       DATE,
  sale_item_id        INT           REFERENCES session_accessory_sales(id) ON DELETE SET NULL,
  warranty_start_date DATE,
  warranty_end_date   DATE,
  notes               TEXT,
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CONSTRAINT product_serials_has_identifier CHECK (imei_1 IS NOT NULL OR imei_2 IS NOT NULL OR serial_number IS NOT NULL),
  CONSTRAINT product_serials_imei2_needs_imei1 CHECK (imei_2 IS NULL OR imei_1 IS NOT NULL),
  CONSTRAINT product_serials_imei_distinct CHECK (imei_1 IS NULL OR imei_2 IS NULL OR imei_1 <> imei_2),
  CONSTRAINT product_serials_sold_has_sale CHECK (status <> 'sold' OR sale_item_id IS NOT NULL),
  CONSTRAINT product_serials_warranty_chk CHECK (warranty_end_date IS NULL OR warranty_start_date IS NULL OR warranty_end_date >= warranty_start_date)
);

CREATE TABLE IF NOT EXISTS serial_identifiers (
  identifier VARCHAR(64) PRIMARY KEY,
  serial_id  INT         NOT NULL REFERENCES product_serials(id) ON DELETE CASCADE,
  kind       VARCHAR(10) NOT NULL CHECK (kind IN ('imei_1', 'imei_2', 'serial'))
);

CREATE TABLE IF NOT EXISTS stock_balances (
  product_id INT         NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  store_id   INT         NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  quantity   INT         NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (product_id, store_id),
  CONSTRAINT stock_balances_nonneg CHECK (quantity >= 0)
);

CREATE TABLE IF NOT EXISTS stock_movements (
  id                   BIGSERIAL     PRIMARY KEY,
  product_id           INT           NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  store_id             INT           NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  serial_id            INT           REFERENCES product_serials(id) ON DELETE RESTRICT,
  movement_type        VARCHAR(30)   NOT NULL,
  quantity_in          INT           NOT NULL DEFAULT 0 CHECK (quantity_in >= 0),
  quantity_out         INT           NOT NULL DEFAULT 0 CHECK (quantity_out >= 0),
  unit_cost            NUMERIC(14,4) CHECK (unit_cost IS NULL OR (unit_cost >= 0 AND unit_cost <> 'NaN'::numeric)),
  reference_type       VARCHAR(30)   NOT NULL,
  reference_id         INT           NOT NULL,
  movement_date        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  reason               TEXT,
  created_by           INT           REFERENCES users(id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  idempotency_key      VARCHAR(150)  NOT NULL UNIQUE,
  reverses_movement_id BIGINT        REFERENCES stock_movements(id) ON DELETE RESTRICT,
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
  created_by        INT          NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  approved_by       INT          NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  posted_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  idempotency_key   VARCHAR(100) UNIQUE
);

CREATE TABLE IF NOT EXISTS inventory_adjustment_items (
  id              SERIAL        PRIMARY KEY,
  adjustment_id   INT           NOT NULL REFERENCES inventory_adjustments(id) ON DELETE CASCADE,
  product_id      INT           NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  serial_id       INT           REFERENCES product_serials(id) ON DELETE RESTRICT,
  quantity_before INT           NOT NULL,
  quantity_after  INT           NOT NULL,
  quantity_delta  INT           NOT NULL CHECK (quantity_delta <> 0),
  unit_cost       NUMERIC(14,4) NOT NULL CHECK (unit_cost >= 0 AND unit_cost <> 'NaN'::numeric)
);

CREATE TABLE IF NOT EXISTS customer_returns (
  id                SERIAL        PRIMARY KEY,
  return_number     VARCHAR(30)   NOT NULL UNIQUE DEFAULT ('CRT-' || lpad(nextval('customer_return_number_seq')::text, 6, '0')),
  accessory_sale_id INT           REFERENCES session_accessory_sales(id) ON DELETE SET NULL,
  product_id        INT           NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  serial_id         INT           REFERENCES product_serials(id) ON DELETE RESTRICT,
  store_id          INT           NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  quantity          INT           NOT NULL DEFAULT 1 CHECK (quantity > 0),
  reason            TEXT          NOT NULL,
  status            VARCHAR(20)   NOT NULL DEFAULT 'pending_inspection',
  disposition       VARCHAR(20),
  inspection_notes  TEXT,
  inspected_by      INT           REFERENCES users(id) ON DELETE SET NULL,
  inspected_at      TIMESTAMPTZ,
  created_by        INT           REFERENCES users(id) ON DELETE SET NULL,
  idempotency_key   VARCHAR(100)  UNIQUE,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  refund_session_id INT           REFERENCES cashier_sessions(id) ON DELETE SET NULL,
  refund_amount     NUMERIC(12,2) NOT NULL DEFAULT 0,
  CONSTRAINT customer_returns_serial_qty CHECK (serial_id IS NULL OR quantity = 1)
);

-- Ensure refund columns and disposition/status constraints exist on pre-existing customer_returns
ALTER TABLE customer_returns
  ADD COLUMN IF NOT EXISTS refund_session_id INT           REFERENCES cashier_sessions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS refund_amount     NUMERIC(12,2) NOT NULL DEFAULT 0;

ALTER TABLE customer_returns DROP CONSTRAINT IF EXISTS customer_returns_disposition_chk;
ALTER TABLE customer_returns DROP CONSTRAINT IF EXISTS customer_returns_status_chk;
ALTER TABLE customer_returns DROP CONSTRAINT IF EXISTS customer_returns_inspected_chk;

ALTER TABLE customer_returns
  ADD CONSTRAINT customer_returns_disposition_chk CHECK (
    disposition IS NULL OR disposition IN ('pending', 'restock', 'repair', 'damaged', 'rejected')
  ),
  ADD CONSTRAINT customer_returns_status_chk CHECK (
    status IN ('pending_inspection', 'inspected', 'rejected')
  ),
  ADD CONSTRAINT customer_returns_inspected_chk CHECK (
    (status = 'pending_inspection' AND (disposition IS NULL OR disposition = 'pending')) OR
    (status IN ('inspected', 'rejected') AND disposition IN ('restock', 'repair', 'damaged', 'rejected'))
  );

CREATE INDEX IF NOT EXISTS idx_customer_returns_refund_session
  ON customer_returns (refund_session_id) WHERE refund_session_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS supplier_returns (
  id              SERIAL        PRIMARY KEY,
  return_number   VARCHAR(30)   NOT NULL UNIQUE DEFAULT ('SRT-' || lpad(nextval('supplier_return_number_seq')::text, 6, '0')),
  supplier_id     INT           NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  purchase_id     INT           REFERENCES purchases(id) ON DELETE SET NULL,
  store_id        INT           NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  return_date     DATE          NOT NULL DEFAULT CURRENT_DATE,
  reason          TEXT          NOT NULL,
  credit_total    NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (credit_total >= 0 AND credit_total <> 'NaN'::numeric),
  notes           TEXT,
  created_by      INT           REFERENCES users(id) ON DELETE SET NULL,
  idempotency_key VARCHAR(100)  UNIQUE,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS supplier_return_items (
  id                 SERIAL        PRIMARY KEY,
  supplier_return_id INT           NOT NULL REFERENCES supplier_returns(id) ON DELETE CASCADE,
  purchase_item_id   INT           REFERENCES purchase_items(id) ON DELETE SET NULL,
  product_id         INT           NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  serial_id          INT           REFERENCES product_serials(id) ON DELETE RESTRICT,
  quantity           INT           NOT NULL CHECK (quantity > 0),
  unit_cost          NUMERIC(14,4) NOT NULL CHECK (unit_cost >= 0 AND unit_cost <> 'NaN'::numeric),
  credit_amount      NUMERIC(14,2) NOT NULL CHECK (credit_amount >= 0 AND credit_amount <> 'NaN'::numeric)
);

CREATE TABLE IF NOT EXISTS supplier_payments (
  id          SERIAL        PRIMARY KEY,
  supplier_id INT           NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  purchase_id INT           REFERENCES purchases(id) ON DELETE SET NULL,
  amount      NUMERIC(14,2) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'::numeric),
  paid_at     DATE          NOT NULL DEFAULT CURRENT_DATE,
  method      VARCHAR(20)   NOT NULL DEFAULT 'cash',
  reference   VARCHAR(100),
  notes       TEXT,
  created_by  INT           REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS stock_transfers (
  id              SERIAL       PRIMARY KEY,
  transfer_number VARCHAR(30)  NOT NULL UNIQUE DEFAULT ('TRF-' || lpad(nextval('transfer_number_seq')::text, 6, '0')),
  from_store_id   INT          NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  to_store_id     INT          NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  notes           TEXT,
  created_by      INT          NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  idempotency_key VARCHAR(100) UNIQUE,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT stock_transfers_distinct CHECK (from_store_id <> to_store_id)
);

CREATE TABLE IF NOT EXISTS stock_transfer_items (
  id          SERIAL PRIMARY KEY,
  transfer_id INT    NOT NULL REFERENCES stock_transfers(id) ON DELETE CASCADE,
  product_id  INT    NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  serial_id   INT    REFERENCES product_serials(id) ON DELETE RESTRICT,
  quantity    INT    NOT NULL CHECK (quantity > 0),
  CONSTRAINT stock_transfer_items_serial_qty CHECK (serial_id IS NULL OR quantity = 1)
);

CREATE INDEX IF NOT EXISTS idx_customer_returns_status ON customer_returns USING btree (status);
CREATE INDEX IF NOT EXISTS idx_goods_receipt_items_pi ON goods_receipt_items USING btree (purchase_item_id);
CREATE INDEX IF NOT EXISTS idx_goods_receipt_items_receipt ON goods_receipt_items USING btree (receipt_id);
CREATE INDEX IF NOT EXISTS idx_goods_receipts_purchase ON goods_receipts USING btree (purchase_id);
CREATE INDEX IF NOT EXISTS idx_inventory_adjustment_items_adj ON inventory_adjustment_items USING btree (adjustment_id);
CREATE INDEX IF NOT EXISTS idx_product_serials_imei1 ON product_serials USING btree (imei_1) WHERE (imei_1 IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_product_serials_imei2 ON product_serials USING btree (imei_2) WHERE (imei_2 IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_product_serials_product_status ON product_serials USING btree (product_id, status);
CREATE INDEX IF NOT EXISTS idx_product_serials_purchase_item ON product_serials USING btree (purchase_item_id);
CREATE INDEX IF NOT EXISTS idx_product_serials_sale_item ON product_serials USING btree (sale_item_id) WHERE (sale_item_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_product_serials_serial ON product_serials USING btree (serial_number) WHERE (serial_number IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_product_serials_store_status ON product_serials USING btree (store_id, status);
CREATE INDEX IF NOT EXISTS idx_product_suppliers_supplier ON product_suppliers USING btree (supplier_id);
CREATE INDEX IF NOT EXISTS idx_purchase_items_product ON purchase_items USING btree (product_id);
CREATE INDEX IF NOT EXISTS idx_purchase_items_purchase ON purchase_items USING btree (purchase_id);
CREATE INDEX IF NOT EXISTS idx_purchases_status ON purchases USING btree (status);
CREATE INDEX IF NOT EXISTS idx_purchases_supplier ON purchases USING btree (supplier_id, purchase_date DESC);
CREATE INDEX IF NOT EXISTS idx_serial_identifiers_serial ON serial_identifiers USING btree (serial_id);
CREATE INDEX IF NOT EXISTS idx_stock_balances_store ON stock_balances USING btree (store_id);
CREATE INDEX IF NOT EXISTS idx_stock_movements_date ON stock_movements USING btree (movement_date DESC);
CREATE INDEX IF NOT EXISTS idx_stock_movements_product ON stock_movements USING btree (product_id, store_id, movement_date DESC);
CREATE INDEX IF NOT EXISTS idx_stock_movements_ref ON stock_movements USING btree (reference_type, reference_id);
CREATE INDEX IF NOT EXISTS idx_stock_movements_serial ON stock_movements USING btree (serial_id) WHERE (serial_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_stock_transfer_items_transfer ON stock_transfer_items USING btree (transfer_id);
CREATE INDEX IF NOT EXISTS idx_supplier_payments_purchase ON supplier_payments USING btree (purchase_id) WHERE (purchase_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_supplier_payments_supplier ON supplier_payments USING btree (supplier_id, paid_at DESC);
CREATE INDEX IF NOT EXISTS idx_supplier_return_items_pi ON supplier_return_items USING btree (purchase_item_id) WHERE (purchase_item_id IS NOT NULL);
CREATE INDEX IF NOT EXISTS idx_supplier_return_items_return ON supplier_return_items USING btree (supplier_return_id);
CREATE INDEX IF NOT EXISTS idx_supplier_returns_supplier ON supplier_returns USING btree (supplier_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_acc_sales_serial_active ON session_accessory_sales USING btree (serial_id) WHERE ((serial_id IS NOT NULL) AND (is_voided = false) AND (returned_at IS NULL));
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_returns_idempotency ON supplier_returns USING btree (idempotency_key) WHERE (idempotency_key IS NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS uq_suppliers_name ON suppliers USING btree (lower(btrim((name)::text)));
CREATE UNIQUE INDEX IF NOT EXISTS uq_suppliers_tax_id ON suppliers USING btree (lower(btrim((tax_id)::text))) WHERE ((tax_id IS NOT NULL) AND (btrim((tax_id)::text) <> ''::text));

CREATE OR REPLACE FUNCTION fn_products_default_sku()
RETURNS TRIGGER LANGUAGE plpgsql AS $fn$
BEGIN
  IF NEW.sku IS NULL OR btrim(NEW.sku) = '' THEN
    NEW.sku := 'SKU-' || lpad(NEW.id::text, greatest(6, length(NEW.id::text)), '0');
  END IF;
  RETURN NEW;
END
$fn$;

CREATE OR REPLACE FUNCTION fn_apply_stock_movement()
RETURNS TRIGGER LANGUAGE plpgsql AS $fn$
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
END
$fn$;

CREATE OR REPLACE FUNCTION fn_sync_product_stock()
RETURNS TRIGGER LANGUAGE plpgsql AS $fn$
DECLARE
  d integer;
BEGIN
  IF TG_OP = 'INSERT' THEN d := NEW.quantity; ELSE d := NEW.quantity - OLD.quantity; END IF;
  IF d <> 0 THEN
    UPDATE products SET stock_quantity = COALESCE(stock_quantity, 0) + d WHERE id = NEW.product_id;
  END IF;
  RETURN NEW;
END
$fn$;

CREATE OR REPLACE FUNCTION fn_sync_serial_identifiers()
RETURNS TRIGGER LANGUAGE plpgsql AS $fn$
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
END
$fn$;

CREATE OR REPLACE FUNCTION fn_stock_movements_append_only()
RETURNS TRIGGER LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'stock_movements is an append-only ledger: post a reversal or adjustment instead'
    USING ERRCODE = 'integrity_constraint_violation';
END
$fn$;

DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_products_default_sku') THEN
    CREATE TRIGGER trg_products_default_sku
      BEFORE INSERT ON products FOR EACH ROW EXECUTE FUNCTION fn_products_default_sku();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_stock_movements_apply') THEN
    CREATE TRIGGER trg_stock_movements_apply
      AFTER INSERT ON stock_movements FOR EACH ROW EXECUTE FUNCTION fn_apply_stock_movement();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_stock_balances_sync_product') THEN
    CREATE TRIGGER trg_stock_balances_sync_product
      AFTER INSERT OR UPDATE ON stock_balances FOR EACH ROW EXECUTE FUNCTION fn_sync_product_stock();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_product_serials_identifiers') THEN
    CREATE TRIGGER trg_product_serials_identifiers
      AFTER INSERT OR UPDATE ON product_serials FOR EACH ROW EXECUTE FUNCTION fn_sync_serial_identifiers();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_stock_movements_no_update') THEN
    CREATE TRIGGER trg_stock_movements_no_update
      BEFORE UPDATE OR DELETE ON stock_movements FOR EACH ROW EXECUTE FUNCTION fn_stock_movements_append_only();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_stock_movements_no_truncate') THEN
    CREATE TRIGGER trg_stock_movements_no_truncate
      BEFORE TRUNCATE ON stock_movements FOR EACH STATEMENT EXECUTE FUNCTION fn_stock_movements_append_only();
  END IF;
END
$do$;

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

-- A legacy installation may have a product count but no per-store ledger.
-- Never guess which shop owns it. Preserve populated ledgers and check totals.
DO $upgrade$
DECLARE
  legacy_store integer;
  item record;
BEGIN
  FOR item IN
    SELECT id, stock_quantity, track_serial, avg_cost FROM products p
    WHERE stock_quantity <> 0
      AND NOT EXISTS (SELECT 1 FROM stock_movements m WHERE m.product_id = p.id)
      AND NOT EXISTS (SELECT 1 FROM stock_balances b WHERE b.product_id = p.id)
    FOR UPDATE
  LOOP
    legacy_store := NULLIF(current_setting('ooredoo.legacy_store_id', true), '')::integer;
    IF item.track_serial OR item.stock_quantity < 0 OR NOT EXISTS (
      SELECT 1 FROM stores WHERE id = legacy_store AND is_active
    ) THEN
      RAISE EXCEPTION 'Cannot allocate legacy stock for product %. Reconcile per store and serial or specify ooredoo.legacy_store_id for single-store quantities.', item.id;
    END IF;
    -- The movement trigger adds the opening quantity back to the cache.
    UPDATE products SET stock_quantity = 0 WHERE id = item.id;
    INSERT INTO stock_movements (product_id, store_id, movement_type, quantity_in,
      unit_cost, reference_type, reference_id, reason, idempotency_key)
    VALUES (item.id, legacy_store, 'opening_balance', item.stock_quantity,
      item.avg_cost, 'product', item.id, 'Legacy product quantity', 'migration:opening:' || item.id);
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM products p
    LEFT JOIN (SELECT product_id, sum(quantity) qty FROM stock_balances GROUP BY product_id) b
      ON b.product_id = p.id
    WHERE p.stock_quantity IS DISTINCT FROM coalesce(b.qty, 0)
  ) OR EXISTS (
    SELECT 1 FROM stock_balances b
    FULL JOIN (
      SELECT product_id, store_id, sum(quantity_in - quantity_out) qty FROM stock_movements
      GROUP BY product_id, store_id
    ) m USING (product_id, store_id)
    WHERE coalesce(b.quantity, 0) <> coalesce(m.qty, 0)
  ) THEN
    RAISE EXCEPTION 'Inventory ledger, store balances and product totals disagree. Reconcile before upgrading.';
  END IF;
END
$upgrade$;
