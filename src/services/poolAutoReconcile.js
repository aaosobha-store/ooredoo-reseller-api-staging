'use strict';

const cron = require('node-cron');
const db = require('../config/db');
const logger = require('../utils/logger');
const balances = require('./storeAhlaBalances');

let running = false;
let tasks = [];
async function runCheck() {
  if (running) return;
  running = true;
  try {
    const { rows } = await db.query('SELECT id FROM stores WHERE is_active AND ahla_credentials_enc IS NOT NULL ORDER BY id');
    for (const { id } of rows) {
      try {
        await balances.sync(id);
        const result = await balances.reconcile(id);
        logger.info({ storeId:id, status:result.status, difference:result.difference },'Scheduled store Ahla reconciliation');
      } catch (error) {
        logger.warn({ storeId:id, code:error.code || 'SYNC_FAILED' },'Scheduled store Ahla sync skipped');
      }
    }
  } catch {
    logger.error('Could not load stores for scheduled Ahla reconciliation');
  } finally {
    running = false;
  }
}

function start() {
  if (process.env.POOL_AUTO_RECONCILE !== 'true' || tasks.length) return;
  // Take a fresh daily baseline after the 06:00 Algeria business-day boundary.
  tasks = ['0 6 * * *','20,40 6 * * *','0 7 * * *'].map(
    expression => cron.schedule(expression,runCheck,{timezone:'Africa/Algiers'}));
}
module.exports = { start,runCheck };
