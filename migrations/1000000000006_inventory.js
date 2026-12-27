'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');

// Run atomically. Reverting the ledger requires restoring the pre-upgrade backup.
exports.up = pgm => {
  pgm.sql(readFileSync(join(__dirname, '..', 'database', 'inventory.sql'), 'utf8'));
};
exports.down = () => {
  throw new Error('Inventory contains permanent stock records. Restore a verified pre-upgrade backup.');
};
