'use strict';

// The receipt commits with the stock ledger. Retain it across retries and restarts.
exports.up = pgm => pgm.sql(`
  CREATE TABLE product_imports (
    batch_key TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    created_by INTEGER NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
`);
