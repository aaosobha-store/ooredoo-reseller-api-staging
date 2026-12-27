'use strict';

exports.up = pgm => pgm.sql(`
  ALTER TABLE customers ADD COLUMN store_id INTEGER REFERENCES stores(id) ON DELETE RESTRICT;
  INSERT INTO loyalty_settings(key,value) VALUES
    ('sim_earn_points',100),('product_earn_points',50),('storm_earn_percent',1),
    ('point_to_dzd_value',1),('min_points_to_redeem',600),('visit_bonus_points',25),
    ('visit_bonus_min_spend',500),('referral_bonus_points',25),('tier_bronze',250),
    ('tier_silver',500),('tier_gold',750),('tier_vip',1000),('tier_vvip',1500)
    ON CONFLICT(key) DO NOTHING;
  CREATE TABLE store_loyalty_settings (
    store_id INTEGER NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
    key TEXT NOT NULL, value NUMERIC NOT NULL CHECK (value >= 0 AND value <> 'NaN'::numeric),
    PRIMARY KEY(store_id,key)
  );
  INSERT INTO store_loyalty_settings SELECT s.id,l.key,l.value FROM stores s CROSS JOIN loyalty_settings l;
  ALTER TABLE store_loyalty_settings ENABLE ROW LEVEL SECURITY;
  CREATE POLICY store_loyalty_rules ON store_loyalty_settings USING (app_store_matches(store_id));
  CREATE FUNCTION seed_store_loyalty() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
    SET search_path=public,pg_temp AS $$
  BEGIN
    INSERT INTO store_loyalty_settings SELECT NEW.id,key,value FROM loyalty_settings;
    RETURN NEW;
  END $$;
  CREATE TRIGGER seed_store_loyalty AFTER INSERT ON stores FOR EACH ROW EXECUTE FUNCTION seed_store_loyalty();
  -- Only attribute a legacy customer when all recorded store evidence agrees.
  WITH evidence AS (
    SELECT s.customer_id, cs.store_id FROM session_sim_sales s JOIN cashier_sessions cs ON cs.id=s.session_id
    UNION ALL SELECT s.customer_id, cs.store_id FROM session_storm_entries s JOIN cashier_sessions cs ON cs.id=s.session_id
    UNION ALL SELECT s.customer_id, cs.store_id FROM session_accessory_sales s JOIN cashier_sessions cs ON cs.id=s.session_id
    UNION ALL SELECT customer_id, store_id FROM customer_visit_checkins WHERE store_id IS NOT NULL
    UNION ALL SELECT customer_id, store_id FROM loyalty_ledger WHERE store_id IS NOT NULL
  ), unique_store AS (
    SELECT customer_id, min(store_id) AS store_id FROM evidence
    WHERE customer_id IS NOT NULL AND store_id IS NOT NULL
    GROUP BY customer_id HAVING count(DISTINCT store_id)=1
  )
  UPDATE customers c SET store_id=e.store_id FROM unique_store e WHERE c.id=e.customer_id;
  ALTER TABLE customers ADD COLUMN last_qualifying_visit_at TIMESTAMPTZ;
  UPDATE customers c SET last_qualifying_visit_at=v.at FROM (
    SELECT customer_id,max(at) AS at FROM (
      SELECT s.customer_id,s.sold_at AS at,cs.store_id FROM session_sim_sales s JOIN cashier_sessions cs ON cs.id=s.session_id WHERE NOT s.is_voided
      UNION ALL SELECT s.customer_id,s.sold_at,cs.store_id FROM session_accessory_sales s JOIN cashier_sessions cs ON cs.id=s.session_id WHERE NOT s.is_voided AND s.returned_at IS NULL
    ) h JOIN customers owner ON owner.id=h.customer_id AND owner.store_id=h.store_id
    GROUP BY customer_id
  ) v WHERE c.id=v.customer_id;
  ALTER TABLE customers DROP CONSTRAINT IF EXISTS customers_phone_number_key;
  CREATE UNIQUE INDEX customers_store_phone_unique ON customers(store_id, phone_number) WHERE store_id IS NOT NULL;
  CREATE UNIQUE INDEX customers_unassigned_phone_unique ON customers(phone_number) WHERE store_id IS NULL;
  -- Unassigned and multi-store records remain quarantined for manual reconciliation.
  UPDATE loyalty_ledger l SET store_id=c.store_id FROM customers c
    WHERE l.customer_id=c.id AND l.store_id IS NULL AND c.store_id IS NOT NULL;
  UPDATE customer_visit_checkins v SET store_id=c.store_id FROM customers c
    WHERE v.customer_id=c.id AND v.store_id IS NULL AND c.store_id IS NOT NULL;
  CREATE INDEX loyalty_ledger_store_customer ON loyalty_ledger(store_id, customer_id, created_at DESC);
  ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
  ALTER TABLE loyalty_ledger ENABLE ROW LEVEL SECURITY;
  ALTER TABLE customer_visit_checkins ENABLE ROW LEVEL SECURITY;
  CREATE POLICY member_customers ON customers
    USING (app_store_matches(store_id)) WITH CHECK (app_store_matches(store_id));
  CREATE POLICY member_loyalty ON loyalty_ledger
    USING (app_store_matches(store_id)) WITH CHECK (app_store_matches(store_id));
  CREATE POLICY member_visits ON customer_visit_checkins
    USING (app_store_matches(store_id)) WITH CHECK (app_store_matches(store_id));
  CREATE FUNCTION enforce_customer_store_link() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE customer_store integer;
  BEGIN
    SELECT store_id INTO customer_store FROM customers WHERE id=NEW.customer_id;
    IF customer_store IS NULL THEN
      RAISE EXCEPTION 'Customer requires a reconciled store' USING ERRCODE='23514';
    END IF;
    IF NEW.store_id IS NULL THEN NEW.store_id := customer_store; END IF;
    IF NEW.store_id <> customer_store THEN
      RAISE EXCEPTION 'Customer belongs to another store' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END $$;
  CREATE TRIGGER loyalty_customer_store BEFORE INSERT OR UPDATE ON loyalty_ledger
    FOR EACH ROW EXECUTE FUNCTION enforce_customer_store_link();
  CREATE TRIGGER visit_customer_store BEFORE INSERT OR UPDATE ON customer_visit_checkins
    FOR EACH ROW EXECUTE FUNCTION enforce_customer_store_link();
  CREATE FUNCTION enforce_sale_customer_store() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF NEW.customer_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM customers c JOIN cashier_sessions s ON s.store_id=c.store_id
      WHERE c.id=NEW.customer_id AND s.id=NEW.session_id
    ) THEN RAISE EXCEPTION 'Customer is not assigned to the sale store' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END $$;
  ${['session_sim_sales','session_storm_entries','session_accessory_sales','session_debts','session_debt_repayments'].map(table => `
    CREATE TRIGGER sale_customer_store BEFORE INSERT OR UPDATE OF customer_id,session_id ON ${table}
      FOR EACH ROW EXECUTE FUNCTION enforce_sale_customer_store();
  `).join('')}
  CREATE FUNCTION enforce_customer_referral_store() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF NEW.referred_by IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM customers c WHERE c.id=NEW.referred_by AND c.store_id=NEW.store_id
    ) THEN RAISE EXCEPTION 'Referral must belong to the same store' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END $$;
  CREATE TRIGGER customer_referral_store BEFORE INSERT OR UPDATE OF referred_by,store_id ON customers
    FOR EACH ROW EXECUTE FUNCTION enforce_customer_referral_store();
  CREATE FUNCTION snapshot_loyalty_value() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    SELECT l.value INTO NEW.point_value_snapshot FROM cashier_sessions s
      JOIN store_loyalty_settings l ON l.store_id=s.store_id AND l.key='point_to_dzd_value'
      WHERE s.id=NEW.session_id;
    IF NEW.point_value_snapshot IS NULL OR NEW.point_value_snapshot <= 0 THEN
      RAISE EXCEPTION 'Invalid store loyalty point value' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END $$;
  ${['session_sim_sales','session_storm_entries','session_accessory_sales'].map(table => `
    ALTER TABLE ${table} ADD COLUMN point_value_snapshot NUMERIC;
    UPDATE ${table} SET point_value_snapshot=COALESCE((SELECT value FROM loyalty_settings WHERE key='point_to_dzd_value'),1);
    CREATE TRIGGER snapshot_loyalty_value BEFORE INSERT ON ${table}
      FOR EACH ROW EXECUTE FUNCTION snapshot_loyalty_value();
  `).join('')}
`);
exports.down = false;
