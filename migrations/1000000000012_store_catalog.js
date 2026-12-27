'use strict';

exports.up = pgm => pgm.sql(`
  CREATE TABLE store_products (
    store_id INTEGER NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
    product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    price NUMERIC(12,2) NOT NULL CHECK (price >= 0 AND price <> 'NaN'::numeric),
    real_price NUMERIC(12,2) NOT NULL CHECK (real_price >= 0 AND real_price <> 'NaN'::numeric),
    commission_amount NUMERIC(12,2) NOT NULL CHECK (commission_amount >= 0 AND commission_amount <> 'NaN'::numeric),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    PRIMARY KEY (store_id, product_id)
  );
  INSERT INTO store_products (store_id, product_id, price, real_price, commission_amount, is_active)
    SELECT b.store_id,p.id,p.price,p.real_price,p.commission_amount,p.is_active
    FROM stock_balances b JOIN products p ON p.id=b.product_id;

  ALTER TABLE stock_balances ADD COLUMN avg_cost NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (avg_cost >= 0);
  CREATE FUNCTION recalculate_store_costs() RETURNS void LANGUAGE plpgsql AS $replay$
  DECLARE movement RECORD;
  BEGIN
    CREATE TEMP TABLE store_cost_replay (
      store_id INTEGER, product_id INTEGER, quantity INTEGER NOT NULL, avg_cost NUMERIC(14,4) NOT NULL,
      PRIMARY KEY (store_id, product_id)
    ) ON COMMIT DROP;
    FOR movement IN SELECT m.* FROM stock_movements m JOIN products p ON p.id=m.product_id
                    WHERE NOT p.track_serial ORDER BY m.id LOOP
      IF movement.quantity_in > 0 THEN
        IF movement.unit_cost IS NULL THEN
          RAISE EXCEPTION 'Store valuation requires a cost for inbound movement %', movement.id;
        END IF;
        INSERT INTO store_cost_replay AS replay VALUES
          (movement.store_id, movement.product_id, movement.quantity_in, movement.unit_cost)
        ON CONFLICT (store_id, product_id) DO UPDATE SET
          avg_cost = ROUND((replay.quantity::numeric * replay.avg_cost + EXCLUDED.quantity::numeric * EXCLUDED.avg_cost)
                     / (replay.quantity + EXCLUDED.quantity), 4),
          quantity = replay.quantity + EXCLUDED.quantity;
      ELSE
        UPDATE store_cost_replay SET quantity=quantity-movement.quantity_out
        WHERE store_id=movement.store_id AND product_id=movement.product_id AND quantity>=movement.quantity_out;
        IF NOT FOUND THEN RAISE EXCEPTION 'Store valuation requires reconciliation at movement %', movement.id; END IF;
      END IF;
    END LOOP;
    IF EXISTS (
      SELECT 1 FROM stock_balances b JOIN products p ON p.id=b.product_id
      LEFT JOIN store_cost_replay r USING (store_id, product_id)
      WHERE NOT p.track_serial AND b.quantity<>COALESCE(r.quantity,0)
    ) OR EXISTS (
      SELECT 1 FROM store_cost_replay r LEFT JOIN stock_balances b USING (store_id, product_id)
      WHERE r.quantity<>COALESCE(b.quantity,0)
    ) THEN RAISE EXCEPTION 'Store stock balances do not reconcile with the movement ledger'; END IF;
    UPDATE stock_balances b SET avg_cost=r.avg_cost FROM store_cost_replay r
    WHERE b.store_id=r.store_id AND b.product_id=r.product_id;
  END
  $replay$;
  SELECT recalculate_store_costs();

  CREATE OR REPLACE FUNCTION fn_apply_stock_movement()
  RETURNS TRIGGER LANGUAGE plpgsql AS $movement$
  DECLARE delta INTEGER := NEW.quantity_in - NEW.quantity_out;
  BEGIN
    IF delta > 0 THEN
      IF NEW.serial_id IS NULL AND NEW.unit_cost IS NULL THEN
        RAISE EXCEPTION 'Quantity-based inbound stock requires unit cost'
          USING ERRCODE = 'check_violation';
      END IF;
      INSERT INTO store_products(store_id,product_id,price,real_price,commission_amount,is_active)
        SELECT NEW.store_id,id,price,real_price,commission_amount,is_active
        FROM products WHERE id=NEW.product_id
      ON CONFLICT (store_id,product_id) DO NOTHING;
      INSERT INTO stock_balances AS balance(product_id,store_id,quantity,avg_cost)
      VALUES (NEW.product_id,NEW.store_id,delta,CASE WHEN NEW.serial_id IS NULL THEN NEW.unit_cost ELSE 0 END)
      ON CONFLICT (product_id,store_id) DO UPDATE SET
        avg_cost = CASE WHEN NEW.serial_id IS NOT NULL THEN balance.avg_cost
          ELSE ROUND((balance.quantity::numeric * balance.avg_cost + EXCLUDED.quantity::numeric * EXCLUDED.avg_cost)
                     / (balance.quantity + EXCLUDED.quantity),4) END,
        quantity = balance.quantity + EXCLUDED.quantity, updated_at=NOW();
    ELSE
      UPDATE stock_balances SET quantity=quantity+delta, updated_at=NOW()
      WHERE product_id=NEW.product_id AND store_id=NEW.store_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Insufficient stock for product % in store %', NEW.product_id, NEW.store_id
          USING ERRCODE='check_violation', CONSTRAINT='stock_balances_nonneg';
      END IF;
    END IF;
    RETURN NEW;
  END
  $movement$;

  ALTER TABLE store_products ENABLE ROW LEVEL SECURITY;
  ALTER TABLE stock_balances ENABLE ROW LEVEL SECURITY;
  ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;
  ALTER TABLE product_serials ENABLE ROW LEVEL SECURITY;
  CREATE POLICY store_products_scope ON store_products USING (app_store_matches(store_id));
  CREATE POLICY stock_balances_scope ON stock_balances USING (app_store_matches(store_id));
  CREATE POLICY stock_movements_scope ON stock_movements USING (app_store_matches(store_id));
  CREATE POLICY product_serials_scope ON product_serials USING (app_store_matches(store_id));
`);

exports.down = false;
