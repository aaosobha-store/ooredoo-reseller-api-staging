'use strict';

const db = require('../config/db');
const AppError = require('../utils/AppError');
const { asyncHandler, sendSuccess } = require('../utils/asyncHandler');
const { auditWithin } = require('../utils/audit');
const { MAX_INT32, requireFields, parsePositiveInt, parseId, parseString } = require('../utils/validators');

const LOW_SIM_STOCK_THRESHOLD = 150;
const VALID_WALLET_TYPES = ['admin', 'store'];
const MAX_SIM_TRANSFER_QTY = 1_000_000;

const parseOptionalIdempotencyKey = (body) => {
  if (!body || body.idempotency_key === undefined || body.idempotency_key === null || body.idempotency_key === '') {
    return null;
  }
  return parseString(body.idempotency_key, 'idempotency_key', 100);
};

const parseBoundedSignedInt = (value, fieldName, maxAbs = MAX_SIM_TRANSFER_QTY) => {
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw AppError.badRequest(`"${fieldName}" must be a non-zero whole integer.`, 'VALIDATION_ERROR');
  }
  const str = String(value).trim();
  if (!/^-?\d+$/.test(str)) {
    throw AppError.badRequest(`"${fieldName}" must be a non-zero whole integer.`, 'VALIDATION_ERROR');
  }
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n === 0 || Math.abs(n) > maxAbs) {
    throw AppError.badRequest(
      `"${fieldName}" must be a non-zero integer between -${maxAbs} and ${maxAbs}.`,
      'VALIDATION_ERROR'
    );
  }
  return n;
};

// ─── GET /api/stock/balances (Admin Only) ──────────────────────────────────
const getBalances = asyncHandler(async (_req, res) => {
  const { rows: adminRows } = await db.query(
    `SELECT quantity FROM sim_balances WHERE owner_type = 'admin' AND owner_id = 1`
  );
  const adminBalance = adminRows[0] ? adminRows[0].quantity : 0;

  const { rows: stores } = await db.query(`
    SELECT s.id, s.name, COALESCE(sb.quantity, 0) AS quantity
    FROM stores s
    LEFT JOIN sim_balances sb ON sb.owner_type = 'store' AND sb.owner_id = s.id
    WHERE s.is_active = TRUE ORDER BY s.id
  `);

  sendSuccess(res, {
    admin: adminBalance,
    stores,
    low_stock_threshold: LOW_SIM_STOCK_THRESHOLD,
  });
});

// ─── POST /api/stock/transfer (Admin Only) ─────────────────────────────────
const transferStock = asyncHandler(async (req, res) => {
  requireFields(req.body, ['from_type', 'from_id', 'to_type', 'to_id', 'quantity']);

  const fromType = req.body.from_type;
  const toType = req.body.to_type;
  if (!VALID_WALLET_TYPES.includes(fromType)) {
    throw AppError.badRequest('from_type must be "admin" or "store".', 'VALIDATION_ERROR');
  }
  if (!VALID_WALLET_TYPES.includes(toType)) {
    throw AppError.badRequest('to_type must be "admin" or "store".', 'VALIDATION_ERROR');
  }

  const fromId = parsePositiveInt(req.body.from_id, 'from_id');
  const toId = parsePositiveInt(req.body.to_id, 'to_id');
  const quantity = parsePositiveInt(req.body.quantity, 'quantity', false, MAX_SIM_TRANSFER_QTY);
  const idemKey = parseOptionalIdempotencyKey(req.body);

  if (fromType === 'admin' && fromId !== 1) {
    throw AppError.badRequest('Admin wallet id must be 1.', 'VALIDATION_ERROR');
  }
  if (toType === 'admin' && toId !== 1) {
    throw AppError.badRequest('Admin wallet id must be 1.', 'VALIDATION_ERROR');
  }
  if (fromType === toType && fromId === toId) {
    throw AppError.badRequest('Source and destination SIM wallets must differ.', 'SELF_TRANSFER');
  }

  const outcome = await db.withTransaction(async (client) => {
    if (idemKey) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`sim_transfer:${idemKey}`]);
      const { rows: dup } = await client.query(
        `SELECT new_values
           FROM audit_logs
          WHERE table_name = 'sim_balances'
            AND new_values->>'idempotency_key' = $1
          ORDER BY id DESC
          LIMIT 1`,
        [idemKey]
      );
      if (dup[0]?.new_values) {
        return {
          duplicate: true,
          payload: { transferred: dup[0].new_values.transferred ?? quantity },
        };
      }
    }

    if (fromType === 'store') {
      const { rows: sRows } = await client.query(
        'SELECT id FROM stores WHERE id = $1 AND is_active = TRUE',
        [fromId]
      );
      if (!sRows[0]) throw AppError.notFound('Source store not found or inactive.', 'STORE_NOT_FOUND');
    }
    if (toType === 'store') {
      const { rows: sRows } = await client.query(
        'SELECT id FROM stores WHERE id = $1 AND is_active = TRUE',
        [toId]
      );
      if (!sRows[0]) throw AppError.notFound('Destination store not found or inactive.', 'STORE_NOT_FOUND');
    }

    // MD-13: Ensure both wallet rows exist and lock them in canonical sorted order to prevent deadlocks
    const sortedWallets = [
      { type: fromType, id: fromId },
      { type: toType, id: toId },
    ].sort((a, b) => (a.type < b.type ? -1 : a.type > b.type ? 1 : a.id - b.id));

    for (const w of sortedWallets) {
      await client.query(
        `INSERT INTO sim_balances (owner_type, owner_id, quantity) VALUES ($1, $2, 0)
         ON CONFLICT (owner_type, owner_id) DO NOTHING`,
        [w.type, w.id]
      );
    }

    const lockedBalances = new Map();
    for (const w of sortedWallets) {
      const { rows: lRows } = await client.query(
        `SELECT quantity FROM sim_balances WHERE owner_type = $1 AND owner_id = $2 FOR UPDATE`,
        [w.type, w.id]
      );
      lockedBalances.set(`${w.type}:${w.id}`, Number(lRows[0]?.quantity || 0));
    }

    const fromBefore = lockedBalances.get(`${fromType}:${fromId}`) || 0;
    const toBefore = lockedBalances.get(`${toType}:${toId}`) || 0;
    if (fromBefore < quantity) {
      throw AppError.badRequest('Insufficient SIM cards in the source wallet.', 'INSUFFICIENT_STOCK');
    }
    if (toBefore + quantity > MAX_INT32) {
      throw AppError.badRequest('Destination wallet balance exceeds maximum allowed SIM count.', 'VALIDATION_ERROR');
    }

    const { rows: fromRows } = await client.query(
      `UPDATE sim_balances
          SET quantity = quantity - $1
        WHERE owner_type = $2 AND owner_id = $3 AND quantity >= $1
        RETURNING quantity`,
      [quantity, fromType, fromId]
    );
    if (!fromRows[0]) {
      throw AppError.badRequest('Insufficient SIM cards in the source wallet.', 'INSUFFICIENT_STOCK');
    }

    const { rows: toRows } = await client.query(
      `UPDATE sim_balances
          SET quantity = quantity + $1
        WHERE owner_type = $2 AND owner_id = $3
        RETURNING quantity`,
      [quantity, toType, toId]
    );

    await auditWithin(client, {
      userId: req.user.id,
      action: 'UPDATE',
      table: 'sim_balances',
      recordId: toId,
      oldValues: {
        from_balance: fromBefore,
        to_balance: toBefore,
      },
      newValues: {
        transferred: quantity,
        from_type: fromType,
        from_id: fromId,
        to_type: toType,
        to_id: toId,
        from_balance: fromRows[0].quantity,
        to_balance: toRows[0].quantity,
        ...(idemKey ? { idempotency_key: idemKey } : {}),
      },
      description: `Transferred ${quantity} SIMs from ${fromType} ${fromId} to ${toType} ${toId}`,
      ip: req.clientIp,
    });

    return { duplicate: false, payload: { transferred: quantity } };
  });

  sendSuccess(
    res,
    outcome.payload,
    200,
    outcome.duplicate
      ? 'SIM transfer already processed (retry ignored).'
      : `Successfully transferred ${quantity} SIM cards.`
  );
});

// ─── POST /api/stock/admin/adjust (Admin Only) ─────────────────────────────
const adjustAdminStock = asyncHandler(async (req, res) => {
  requireFields(req.body, ['quantity']);
  const quantity = parseBoundedSignedInt(req.body.quantity, 'quantity', MAX_SIM_TRANSFER_QTY);
  const idemKey = parseOptionalIdempotencyKey(req.body);

  const outcome = await db.withTransaction(async (client) => {
    if (idemKey) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`sim_adjust:${idemKey}`]);
      const { rows: dup } = await client.query(
        `SELECT new_values
           FROM audit_logs
          WHERE table_name = 'sim_balances'
            AND new_values->>'idempotency_key' = $1
          ORDER BY id DESC
          LIMIT 1`,
        [idemKey]
      );
      if (dup[0]?.new_values) {
        return {
          duplicate: true,
          payload: {
            new_balance: dup[0].new_values.new_balance,
            adjustment: dup[0].new_values.adjustment,
          },
        };
      }
    }

    await client.query(
      `INSERT INTO sim_balances (owner_type, owner_id, quantity) VALUES ('admin', 1, 0)
       ON CONFLICT (owner_type, owner_id) DO NOTHING`
    );

    const { rows: current } = await client.query(
      `SELECT quantity FROM sim_balances WHERE owner_type = 'admin' AND owner_id = 1 FOR UPDATE`
    );
    const oldBalance = Number(current[0]?.quantity || 0);

    if (quantity < 0 && Math.abs(quantity) > oldBalance) {
      throw AppError.badRequest(
        `Cannot deduct more SIMs than the Admin Vault holds (${oldBalance}).`,
        'INSUFFICIENT_STOCK'
      );
    }
    if (oldBalance + quantity > MAX_INT32) {
      throw AppError.badRequest('Admin Vault balance exceeds maximum allowed SIM count.', 'VALIDATION_ERROR');
    }

    const { rows } = await client.query(
      `UPDATE sim_balances
          SET quantity = quantity + $1
        WHERE owner_type = 'admin' AND owner_id = 1
        RETURNING quantity`,
      [quantity]
    );
    const newBalance = rows[0].quantity;

    await auditWithin(client, {
      userId: req.user.id,
      action: 'UPDATE',
      table: 'sim_balances',
      recordId: 1,
      oldValues: { balance: oldBalance },
      newValues: {
        new_balance: newBalance,
        adjustment: quantity,
        ...(idemKey ? { idempotency_key: idemKey } : {}),
      },
      description: `Admin vault adjusted by ${quantity} SIMs`,
      ip: req.clientIp,
    });

    return { duplicate: false, payload: { new_balance: newBalance, adjustment: quantity } };
  });

  sendSuccess(
    res,
    outcome.payload,
    200,
    outcome.duplicate
      ? 'Admin Vault adjustment already processed (retry ignored).'
      : `Admin Vault successfully updated by ${quantity} SIMs.`
  );
});

// ─── GET /api/stock/my (Cashier) ───────────────────────────────────────────
const getMyInventory = asyncHandler(async (req, res) => {
  const cashierId =
    req.user.role === 'admin' && req.query.cashier_id
      ? parseId(req.query.cashier_id, 'cashier_id')
      : req.user.id;

  const { rows: userRows } = await db.query(`SELECT store_id FROM users WHERE id = $1`, [cashierId]);
  const storeId = userRows[0] ? userRows[0].store_id : null;

  let available_count = 0;
  if (storeId) {
    const { rows } = await db.query(
      `SELECT quantity FROM sim_balances WHERE owner_type = 'store' AND owner_id = $1`,
      [storeId]
    );
    available_count = rows[0] ? rows[0].quantity : 0;
  }

  sendSuccess(res, {
    available_count,
    sold_count: 0,
    voided_count: 0,
    low_stock_threshold: LOW_SIM_STOCK_THRESHOLD,
    is_low_stock: available_count < LOW_SIM_STOCK_THRESHOLD,
  });
});

module.exports = { getBalances, transferStock, getMyInventory, adjustAdminStock };
