'use strict';

exports.up = pgm => pgm.sql(`
  ALTER TABLE stores ADD COLUMN ahla_credentials_enc TEXT;
  ALTER TABLE audit_logs ADD COLUMN store_id INTEGER REFERENCES stores(id) ON DELETE RESTRICT;
  CREATE INDEX audit_logs_store_recent ON audit_logs(store_id, id DESC) WHERE store_id IS NOT NULL;
`);
exports.down = false;
