'use strict';

const parents = [
  ['purchase_items', 'purchases', 'purchase_id'],
  ['goods_receipt_items', 'goods_receipts', 'receipt_id'],
  ['supplier_return_items', 'supplier_returns', 'supplier_return_id'],
];

exports.up = pgm => pgm.sql(`
  CREATE OR REPLACE FUNCTION app_store_matches(candidate integer) RETURNS boolean
  LANGUAGE sql STABLE AS $$
    SELECT COALESCE(current_setting('app.store_scope', TRUE), '') <> 'member'
      OR candidate = NULLIF(current_setting('app.current_store_id', TRUE), '')::integer
      OR candidate = NULLIF(current_setting('app.transfer_destination', TRUE), '')::integer
  $$;

  ${['purchases', 'goods_receipts', 'customer_returns', 'supplier_returns'].map(table => `
    ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
    CREATE POLICY store_document_scope ON ${table} USING (app_store_matches(store_id));
    CREATE INDEX ${table}_store_document ON ${table} (store_id, id);
  `).join('')}

  ALTER TABLE supplier_payments ENABLE ROW LEVEL SECURITY;
  CREATE POLICY store_document_scope ON supplier_payments USING (
    COALESCE(current_setting('app.store_scope', TRUE), '') <> 'member'
    OR EXISTS (SELECT 1 FROM purchases p WHERE p.id=purchase_id)
  );

  ALTER TABLE stock_transfers ENABLE ROW LEVEL SECURITY;
  CREATE POLICY store_transfer_read ON stock_transfers FOR SELECT
    USING (app_store_matches(from_store_id) OR app_store_matches(to_store_id));
  CREATE POLICY store_transfer_insert ON stock_transfers FOR INSERT
    WITH CHECK (app_store_matches(from_store_id) AND app_store_matches(to_store_id));
  ALTER TABLE stock_transfer_items ENABLE ROW LEVEL SECURITY;
  CREATE POLICY store_transfer_item_read ON stock_transfer_items FOR SELECT
    USING (EXISTS (SELECT 1 FROM stock_transfers t WHERE t.id=transfer_id));
  CREATE POLICY store_transfer_item_insert ON stock_transfer_items FOR INSERT
    WITH CHECK (EXISTS (SELECT 1 FROM stock_transfers t WHERE t.id=transfer_id
      AND app_store_matches(t.from_store_id) AND app_store_matches(t.to_store_id)));

  ${parents.map(([table, parent, key]) => `
    ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
    CREATE POLICY store_document_scope ON ${table}
      USING (EXISTS (SELECT 1 FROM ${parent} p WHERE p.id=${table}.${key}));
  `).join('')}
`);

exports.down = false;
