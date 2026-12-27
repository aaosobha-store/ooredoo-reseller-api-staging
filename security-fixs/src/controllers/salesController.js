'use strict';

const db       = require('../config/db');
const AppError = require('../utils/AppError');
const { asyncHandler, sendCreated, sendSuccess } = require('../utils/asyncHandler');
const { audit, auditWithin } = require('../utils/audit');
const {
  requireFields,
  parseId,
  validateAmount,
  validateVoidReason,
  sanitizeFormulaText,
  normalizeCustomerPhone,
} = require('../utils/validators');
const { callOoredooApi } = require('../services/ooredooService');
const inventory = require('../services/inventoryService');
const { lockStore, sessionLiveTakings, rebuildSessionCollection } = require('../utils/registerLedger');
const { consumeApprovedDiscount } = require('./discountController');

const resolveActiveSession = async (sessionId, cashierId, client = db) => {
  const { rows } = await client.query(
    `SELECT cs.*, u.store_id
       FROM cashier_sessions cs
       JOIN users u ON u.id = cs.cashier_id
      WHERE cs.id = $1
      FOR SHARE OF cs`,
    [sessionId]
  );
  if (!rows[0]) throw AppError.notFound('Session not found.');
  if (rows[0].cashier_id !== cashierId) throw AppError.forbidden('You do not own this session.', 'INSUFFICIENT_OWNERSHIP');
  if (rows[0].status !== 'open') throw AppError.conflict('Cannot add sales to a closed session.', 'SESSION_CLOSED');
  return rows[0];
};

const parseOptionalNonNegativeAmount = (val, fieldName) => {
  if (val === undefined || val === null || val === '') return 0;
  return validateAmount(val, { min: 0, max: 9_999_999_999.99, decimals_allowed: 2, fieldName });
};

const loadSafeLoyaltySettings = async (client) => {
  const { rows } = await client.query('SELECT key, value FROM loyalty_settings');
  const map = Object.create(null);
  for (const r of rows) {
    const n = parseFloat(r.value);
    if (Number.isFinite(n) && n >= 0) map[r.key] = n;
  }
  // Never allow ptVal <= 0 to prevent division-by-zero NaN/Infinity corruption (MD-04)
  if (!map.point_to_dzd_value || map.point_to_dzd_value <= 0) {
    map.point_to_dzd_value = 1;
  }
  return map;
};

const applyLoyaltyRules = async (
  client,
  customerId,
  type,
  amountSpent,
  requestedPointsToRedeem = 0,
  options = {}
) => {
  if (!customerId) return { discountValue: 0, pointsEarned: 0, pointsRedeemed: 0, newBalance: 0 };

  const { skipMinRedeemCheck = false, suppressVisitBonus = false } = options;
  const settings = await loadSafeLoyaltySettings(client);

  const { rows: cRows } = await client.query(`SELECT * FROM customers WHERE id = $1 FOR UPDATE`, [customerId]);
  const customer = cRows[0];
  if (!customer) return { discountValue: 0, pointsEarned: 0, pointsRedeemed: 0, newBalance: 0 };

  const ptVal     = settings.point_to_dzd_value;
  const minRedeem = settings.min_points_to_redeem ?? 600;

  let discountValue = 0;
  let actualRedeemed = 0;
  if (requestedPointsToRedeem > 0) {
    if (customer.available_points < requestedPointsToRedeem) {
      throw AppError.badRequest('Customer does not have enough points.', 'INSUFFICIENT_POINTS');
    }
    if (!skipMinRedeemCheck && customer.available_points < minRedeem) {
      throw AppError.badRequest(`Need at least ${minRedeem} points to spend.`, 'MIN_POINTS_NOT_MET');
    }

    actualRedeemed = requestedPointsToRedeem;
    discountValue  = Math.round(actualRedeemed * ptVal * 100) / 100;
    if (discountValue > amountSpent) {
      discountValue  = amountSpent;
      actualRedeemed = Math.round((discountValue / ptVal) * 100) / 100;
    }

    if (actualRedeemed > 0) {
      await client.query(
        `UPDATE customers SET available_points = available_points - $1 WHERE id = $2`,
        [actualRedeemed, customer.id]
      );
      await client.query(
        `INSERT INTO loyalty_ledger (customer_id, points, transaction_type, description)
         VALUES ($1, $2, 'spend', 'Redeemed points')`,
        [customer.id, -actualRedeemed]
      );
    }
  }

  let earned = 0;
  if (type === 'sim') {
    earned = settings.sim_earn_points ?? 100;
  } else if (type === 'accessory') {
    earned = settings.product_earn_points ?? 50;
  } else if (type === 'storm') {
    earned = Math.round(amountSpent * ((settings.storm_earn_percent ?? 1.0) / 100) * 100) / 100;
  }

  const ledgerEntries = [];
  if (earned > 0) ledgerEntries.push([earned, 'earn', `Earned from ${type} purchase`]);

  const isSimOrProduct = type === 'sim' || type === 'accessory';
  const minVisitSpend  = settings.visit_bonus_min_spend ?? 500;
  if (!suppressVisitBonus && isSimOrProduct && amountSpent >= minVisitSpend) {
    const { rows: visitRows } = await client.query(
      `SELECT
         EXISTS (
           SELECT 1 FROM (
             SELECT sold_at FROM session_sim_sales WHERE customer_id = $1 AND is_voided = FALSE
             UNION ALL
             SELECT sold_at FROM session_accessory_sales WHERE customer_id = $1 AND is_voided = FALSE
           ) p
           WHERE date_trunc('month', p.sold_at AT TIME ZONE 'Africa/Algiers') = date_trunc('month', NOW() AT TIME ZONE 'Africa/Algiers')
             AND (p.sold_at AT TIME ZONE 'Africa/Algiers')::date < (NOW() AT TIME ZONE 'Africa/Algiers')::date
         ) AS has_prior_month_visit,
         EXISTS (
           SELECT 1 FROM (
             SELECT sold_at FROM session_sim_sales WHERE customer_id = $1 AND is_voided = FALSE
             UNION ALL
             SELECT sold_at FROM session_accessory_sales WHERE customer_id = $1 AND is_voided = FALSE
           ) p
           WHERE (p.sold_at AT TIME ZONE 'Africa/Algiers')::date = (NOW() AT TIME ZONE 'Africa/Algiers')::date
         ) AS already_visited_today`,
      [customer.id]
    );

    if (visitRows[0]?.has_prior_month_visit && !visitRows[0]?.already_visited_today) {
      const bonus = settings.visit_bonus_points ?? 25;
      if (bonus > 0) {
        earned += bonus;
        ledgerEntries.push([bonus, 'bonus_visit', 'Same month returning visit bonus']);
      }
    }
  }

  if (customer.referred_by && !customer.referral_rewarded && amountSpent > 0) {
    const refBonus = settings.referral_bonus_points ?? 25;
    if (refBonus > 0) {
      await client.query(
        `UPDATE customers SET available_points = available_points + $1, lifetime_points = lifetime_points + $1 WHERE id = $2`,
        [refBonus, customer.referred_by]
      );
      await client.query(
        `INSERT INTO loyalty_ledger (customer_id, points, transaction_type, description)
         VALUES ($1, $2, 'bonus_referral', $3)`,
        [customer.referred_by, refBonus, `Referral bonus (${customer.first_name} ${customer.last_name})`]
      );
      await client.query(`UPDATE customers SET referral_rewarded = TRUE WHERE id = $1`, [customer.id]);
    }
  }

  if (earned > 0) {
    await client.query(
      `UPDATE customers SET available_points = available_points + $1, lifetime_points = lifetime_points + $1 WHERE id = $2`,
      [earned, customer.id]
    );
    for (const [pts, tType, desc] of ledgerEntries) {
      await client.query(
        `INSERT INTO loyalty_ledger (customer_id, points, transaction_type, description) VALUES ($1, $2, $3, $4)`,
        [customer.id, pts, tType, desc]
      );
    }
  }

  if (amountSpent > 0) {
    await client.query(`UPDATE customers SET last_purchase_at = NOW() WHERE id = $1`, [customer.id]);
  }

  const { rows: finalCust } = await client.query(`SELECT available_points FROM customers WHERE id = $1`, [customer.id]);
  const newBalance = finalCust[0] ? Number(finalCust[0].available_points) : 0;

  return { discountValue, pointsEarned: earned, pointsRedeemed: actualRedeemed, newBalance };
};

// ─── POST /api/sales/sim ─────────────────────────────────────────────────────

const recordSimSale = asyncHandler(async (req, res) => {
  requireFields(req.body, ['session_id', 'offer_id']);
  const sessionId               = parseId(req.body.session_id, 'session_id');
  const offerId                 = parseId(req.body.offer_id, 'offer_id');
  const customerId              = req.body.customer_id ? parseId(req.body.customer_id, 'customer_id') : null;
  // Require linked customer to claim app-install commission (MD-01)
  const appInstalled            = Boolean(customerId) && (req.body.my_ooredoo_app_installed === true || req.body.my_ooredoo_app_installed === 'true');
  const discountAmount          = parseOptionalNonNegativeAmount(req.body.discount_amount, 'discount_amount');
  const requestedPointsToRedeem = parseOptionalNonNegativeAmount(req.body.points_redeemed, 'points_redeemed');
  const discountToken           = typeof req.body.discount_request_id === 'string' ? req.body.discount_request_id : null;

  const result = await db.withTransaction(async (client) => {
    const session = await resolveActiveSession(sessionId, req.user.id, client);

    const { rows: offerRows } = await client.query(
      `SELECT name, real_price, selling_price, commission_points, commission_amount, is_active
         FROM offers WHERE id = $1 FOR SHARE`,
      [offerId]
    );
    if (!offerRows[0]) throw AppError.notFound('Offer not found.');
    const offer = offerRows[0];
    // Enforce is_active check on SIM offers (HI-17)
    if (!offer.is_active) {
      throw AppError.badRequest('This offer is deactivated and cannot be sold.', 'INACTIVE_OFFER');
    }

    const { rows: stockRows } = await client.query(
      `UPDATE sim_balances
          SET quantity = quantity - 1
        WHERE owner_type = 'store' AND owner_id = $1 AND quantity > 0
        RETURNING quantity`,
      [session.store_id]
    );
    if (!stockRows[0]) {
      throw AppError.conflict('Out of stock. You do not have any SIM cards assigned to you.', 'OUT_OF_STOCK');
    }

    let customerName = 'Walk-in Customer';
    if (customerId) {
      const { rows: cRows } = await client.query(`SELECT id, first_name, last_name FROM customers WHERE id = $1`, [customerId]);
      if (!cRows[0]) throw AppError.notFound('Customer not found.');
      customerName = `${cRows[0].first_name} ${cRows[0].last_name}`;
    }

    const maxDiscountAllowed = Math.max(0, Number(offer.selling_price) + Number(offer.commission_points) - Number(offer.real_price));
    if (discountAmount > maxDiscountAllowed) {
      const approved = consumeApprovedDiscount(discountToken, { cashierId: req.user.id, discountAmount });
      if (!approved || discountAmount > Number(offer.selling_price)) {
        throw AppError.badRequest(
          `Discount too large! Maximum manual discount allowed without admin override is ${maxDiscountAllowed} DA.`,
          'EXCESSIVE_DISCOUNT'
        );
      }
    }

    const baseSellingPrice = Math.round((Number(offer.selling_price) - discountAmount) * 100) / 100;
    const { discountValue, pointsEarned, pointsRedeemed, newBalance } = customerId
      ? await applyLoyaltyRules(client, customerId, 'sim', baseSellingPrice, requestedPointsToRedeem)
      : { discountValue: 0, pointsEarned: 0, pointsRedeemed: 0, newBalance: 0 };
    const finalPaidCash = Math.round((baseSellingPrice - discountValue) * 100) / 100;

    let appCommission = 0;
    if (appInstalled) {
      const { rows: pRows } = await client.query(`SELECT value FROM payroll_settings WHERE key = 'app_install_commission'`);
      const parsedComm = pRows[0] ? parseFloat(pRows[0].value) : 0;
      appCommission = Number.isFinite(parsedComm) && parsedComm >= 0 ? parsedComm : 0;
    }

    const { rows } = await client.query(
      `INSERT INTO session_sim_sales
         (session_id, offer_id, customer_id, offer_name_snapshot, real_price_snapshot, selling_price_snapshot,
          discount_snapshot, commission_points_snapshot, commission_snapshot, loyalty_earned_snapshot,
          loyalty_redeemed_snapshot, my_ooredoo_app_installed, app_commission_snapshot)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING *`,
      [sessionId, offerId, customerId, offer.name, offer.real_price, baseSellingPrice,
       discountAmount, offer.commission_points, offer.commission_amount, pointsEarned,
       pointsRedeemed, appInstalled, appCommission]
    );

    const descExtra = pointsRedeemed > 0 ? ' (Loyalty Discount)' : '';
    const out = { ...rows[0] };
    delete out.real_price_snapshot; // Never expose cost snapshot to cashier response (HI-09)

    return {
      ...out,
      type: 'sim',
      description: offer.name + descExtra,
      created_at: rows[0].sold_at,
      amount: finalPaidCash,
      customer_name: customerName,
      points_earned: pointsEarned,
      points_redeemed: pointsRedeemed,
      new_points_balance: newBalance,
    };
  });

  sendCreated(res, result, 'SIM sale recorded successfully.');
});

// ─── Storm Helpers (HI-15 & MD-05: strip spoofed Orig markers & formula prefixes) ───

const formatStormNote = (note, amount, isSimSwap) => {
  // Strip any cashier-injected "(Orig: ...)" markers so reconciliation regexes can never be spoofed (HI-15)
  let clean = note ? sanitizeFormulaText(String(note).replace(/\(?\bOrig\s*:\s*[^)]*\)?/gi, '').trim()) : '';
  if (isSimSwap) {
    if (!clean) clean = 'SIM Swap';
    else if (!/sim\s*swap/i.test(clean)) clean = `[SIM Swap] ${clean}`;
  }
  return clean ? `${clean} (Orig: ${amount})` : `Orig: ${amount}`;
};

// ─── POST /api/sales/storm ───────────────────────────────────────────────────

const recordStormEntry = asyncHandler(async (req, res) => {
  requireFields(req.body, ['session_id', 'amount']);
  const sessionId               = parseId(req.body.session_id, 'session_id');
  const amount                  = validateAmount(req.body.amount, { min: 0.01, max: 9_999_999_999.99, decimals_allowed: 2, fieldName: 'amount' });
  const requestedPointsToRedeem = parseOptionalNonNegativeAmount(req.body.points_redeemed, 'points_redeemed');
  const customerId              = req.body.customer_id ? parseId(req.body.customer_id, 'customer_id') : null;
  const note                    = req.body.note
    ? String(req.body.note).trim().slice(0, 500)
    : (req.body.phone_number ? String(req.body.phone_number).trim().slice(0, 30) : null);

  const isPopNumber = req.body.is_pop_number === true || req.body.is_pop_number === 'true';
  const popCycle    = isPopNumber ? parseInt(String(req.body.pop_cycle), 10) : null;
  if (isPopNumber && !customerId) throw AppError.badRequest('A customer phone number is required to flag a POP number.', 'CUSTOMER_REQUIRED');
  if (isPopNumber && ![1, 8, 15, 22].includes(popCycle)) throw AppError.badRequest('Choose a POP cycle (1, 8, 15 or 22).', 'INVALID_POP_CYCLE');

  const clientType = ['regular', 'corporate'].includes(req.body.client_type) ? req.body.client_type : null;
  const custCode   = clientType === 'corporate' ? String(req.body.cust_code || '').trim() : null;
  if (req.body.client_type && !clientType) throw AppError.badRequest('client_type must be "regular" or "corporate".', 'INVALID_CLIENT_TYPE');
  if (clientType && !customerId) throw AppError.badRequest('A customer phone number is required to set the client type.', 'CUSTOMER_REQUIRED');
  if (clientType === 'corporate' && !/^[A-Za-z0-9._\-/]{1,30}$/.test(custCode)) {
    throw AppError.badRequest('Enter the corporate client custcode (letters, digits, - _ . / only, max 30 characters).', 'INVALID_CUST_CODE');
  }

  const discountAmount = parseOptionalNonNegativeAmount(req.body.discount_amount, 'discount_amount');
  const isSimSwap      = req.body.is_sim_swap === true || req.body.is_sim_swap === 'true';

  const result = await db.withTransaction(async (client) => {
    const session = await resolveActiveSession(sessionId, req.user.id, client);

    if (isSimSwap) {
      const { rows: stockRows } = await client.query(
        `UPDATE sim_balances
            SET quantity = quantity - 1
          WHERE owner_type = 'store' AND owner_id = $1 AND quantity > 0
          RETURNING quantity`,
        [session.store_id]
      );
      if (!stockRows[0]) {
        throw AppError.conflict('Out of stock. No SIM cards available in your store for SIM Swap.', 'OUT_OF_STOCK');
      }
    }

    let customerRow = null;
    if (customerId) {
      const { rows: cRows } = await client.query(
        `SELECT id, first_name, last_name, client_type, cust_code FROM customers WHERE id = $1`,
        [customerId]
      );
      if (!cRows[0]) throw AppError.notFound('Customer not found.');
      customerRow = cRows[0];
    }

    const baseSellingPrice = Math.round((amount - discountAmount) * 100) / 100;
    if (baseSellingPrice < 0) throw AppError.badRequest('Discount cannot exceed the storm amount.', 'EXCESSIVE_DISCOUNT');

    const { discountValue, pointsEarned, pointsRedeemed, newBalance } = customerId
      ? await applyLoyaltyRules(client, customerId, 'storm', baseSellingPrice, requestedPointsToRedeem)
      : { discountValue: 0, pointsEarned: 0, pointsRedeemed: 0, newBalance: 0 };

    // Persist dedicated original_amount column for tamper-proof pool reconciliation (HI-15)
    const { rows } = await client.query(
      `INSERT INTO session_storm_entries
         (session_id, customer_id, amount, original_amount, note, loyalty_earned_snapshot, loyalty_redeemed_snapshot,
          is_pop_number, pop_cycle, client_type, cust_code, is_sim_swap)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING *`,
      [sessionId, customerId, baseSellingPrice, amount, formatStormNote(note, amount, isSimSwap),
       pointsEarned, pointsRedeemed, isPopNumber, popCycle, clientType, custCode, isSimSwap]
    );

    const finalPaidCash = Math.round((baseSellingPrice - discountValue) * 100) / 100;

    if (isPopNumber && customerId) {
      await client.query(
        `UPDATE customers
            SET is_pop = TRUE, pop_cycle = $2, pop_marked_at = COALESCE(pop_marked_at, NOW())
          WHERE id = $1`,
        [customerId, popCycle]
      );
    }

    // Never allow a cashier Storm ring-up to downgrade an existing corporate client or wipe cust_code (HI-07)
    if (clientType === 'corporate' && customerId && (!customerRow.cust_code || customerRow.client_type !== 'corporate')) {
      await client.query(
        `UPDATE customers SET client_type = 'corporate', cust_code = $2 WHERE id = $1`,
        [customerId, custCode]
      );
    }

    const baseDesc  = rows[0].note || 'Storm / Bundle';
    const descExtra = pointsRedeemed > 0 ? ' (Loyalty Discount)' : '';

    return {
      ...rows[0],
      type: 'storm',
      description: baseDesc + descExtra,
      created_at: rows[0].entered_at,
      amount: finalPaidCash,
      ...(customerRow ? { customer_name: `${customerRow.first_name} ${customerRow.last_name}` } : {}),
      points_earned: pointsEarned,
      points_redeemed: pointsRedeemed,
      new_points_balance: newBalance,
    };
  });

  sendCreated(res, result, 'Storm entry recorded.');
});

// ─── POST /api/sales/accessory ───────────────────────────────────────────────

const recordAccessorySale = asyncHandler(async (req, res) => {
  requireFields(req.body, ['session_id', 'product_id']);
  const sessionId               = parseId(req.body.session_id, 'session_id');
  const productId               = parseId(req.body.product_id, 'product_id');
  const customerId              = req.body.customer_id ? parseId(req.body.customer_id, 'customer_id') : null;
  const requestedPointsToRedeem = parseOptionalNonNegativeAmount(req.body.points_redeemed, 'points_redeemed');
  const discountAmount          = parseOptionalNonNegativeAmount(req.body.discount_amount, 'discount_amount');
  const discountToken           = typeof req.body.discount_request_id === 'string' ? req.body.discount_request_id : null;

  const result = await db.withTransaction(async (client) => {
    const session = await resolveActiveSession(sessionId, req.user.id, client);
    const storeId = session.store_id;

    let customerName = null;
    if (customerId) {
      const { rows: cRows } = await client.query(`SELECT id, first_name, last_name FROM customers WHERE id = $1`, [customerId]);
      if (!cRows[0]) throw AppError.notFound('Customer not found.');
      customerName = `${cRows[0].first_name} ${cRows[0].last_name}`;
    }

    const { rows: prodRows } = await client.query(
      `SELECT p.name AS product_name, p.price, p.real_price, p.avg_cost, p.commission_amount, p.is_active,
              pc.name AS category_name
         FROM products p
         JOIN product_categories pc ON pc.id = p.category_id
        WHERE p.id = $1`,
      [productId]
    );
    if (!prodRows[0]) throw AppError.notFound('Product not found.');
    const product = prodRows[0];
    // Reject deactivated products (HI-17)
    if (!product.is_active) {
      throw AppError.badRequest('This product is deactivated and cannot be sold.', 'INACTIVE_PRODUCT');
    }

    const stockPlan = await inventory.prepareSaleStock(client, {
      productId,
      storeId,
      serialId: req.body.serial_id,
      serialCode: req.body.serial_code,
    });

    // Enforce anti-loss ceiling against true landed unit_cost / avg_cost rather than stale real_price = 0 (HI-17)
    const landedUnitCost     = stockPlan.unitCostT4 > 0
      ? stockPlan.unitCostT4 / 10000
      : Math.max(Number(product.avg_cost || 0), Number(product.real_price || 0));
    const maxDiscountAllowed = Math.max(0, Math.round((Number(product.price) - landedUnitCost) * 100) / 100);

    if (discountAmount > maxDiscountAllowed) {
      const approved = consumeApprovedDiscount(discountToken, { cashierId: req.user.id, discountAmount });
      if (!approved || discountAmount > Number(product.price)) {
        throw AppError.badRequest(
          `Discount too large! Maximum manual discount allowed without admin override is ${maxDiscountAllowed} DA.`,
          'EXCESSIVE_DISCOUNT'
        );
      }
    }

    const baseSellingPrice = Math.round((Number(product.price) - discountAmount) * 100) / 100;
    const { discountValue, pointsEarned, pointsRedeemed, newBalance } = customerId
      ? await applyLoyaltyRules(client, customerId, 'accessory', baseSellingPrice, requestedPointsToRedeem)
      : { discountValue: 0, pointsEarned: 0, pointsRedeemed: 0, newBalance: 0 };

    const effectiveCostSnapshot = Math.max(landedUnitCost, Number(product.real_price || 0));

    const { rows } = await client.query(
      `INSERT INTO session_accessory_sales
         (session_id, product_id, customer_id, product_name_snapshot, category_name_snapshot,
          price_snapshot, real_price_snapshot, commission_snapshot, loyalty_earned_snapshot,
          loyalty_redeemed_snapshot, serial_id, unit_cost_snapshot)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING *`,
      [
        sessionId,
        productId,
        customerId,
        product.product_name,
        product.category_name,
        baseSellingPrice,
        effectiveCostSnapshot,
        product.commission_amount,
        pointsEarned,
        pointsRedeemed,
        stockPlan.serial ? stockPlan.serial.id : null,
        (stockPlan.unitCostT4 > 0 ? stockPlan.unitCostT4 / 10000 : effectiveCostSnapshot).toFixed(4),
      ]
    );

    await inventory.commitSaleStock(client, {
      saleId: rows[0].id,
      product: stockPlan.product,
      serial: stockPlan.serial,
      storeId,
      unitCostT4: stockPlan.unitCostT4,
      userId: req.user.id,
    });

    const finalPaidCash = Math.round((baseSellingPrice - discountValue) * 100) / 100;
    const descExtra     = pointsRedeemed > 0 ? ' (Loyalty Discount)' : '';
    const out           = { ...rows[0] };
    delete out.real_price_snapshot;
    delete out.unit_cost_snapshot;

    return {
      ...out,
      type: 'accessory',
      description: product.product_name + descExtra,
      created_at: rows[0].sold_at,
      amount: finalPaidCash,
      ...(customerName ? { customer_name: customerName } : {}),
      points_earned: pointsEarned,
      points_redeemed: pointsRedeemed,
      new_points_balance: newBalance,
    };
  });

  sendCreated(res, result, 'Accessory sale recorded.');
});

// ─── POST /api/sales/batch ───────────────────────────────────────────────────

const recordBatchSale = asyncHandler(async (req, res) => {
  requireFields(req.body, ['session_id', 'items']);
  const sessionId = parseId(req.body.session_id, 'session_id');
  const rawItems  = req.body.items;

  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw AppError.badRequest('At least one item is required in items[].', 'VALIDATION_ERROR');
  }
  if (rawItems.length > 50) {
    throw AppError.badRequest('Cannot process more than 50 items in a single checkout.', 'VALIDATION_ERROR');
  }

  const customerId           = req.body.customer_id ? parseId(req.body.customer_id, 'customer_id') : null;
  const totalRequestedPoints = parseOptionalNonNegativeAmount(req.body.points_redeemed, 'points_redeemed');

  const result = await db.withTransaction(async (client) => {
    const session = await resolveActiveSession(sessionId, req.user.id, client);
    const storeId = session.store_id;

    const loyaltySettings  = await loadSafeLoyaltySettings(client);
    const ptVal            = loyaltySettings.point_to_dzd_value;
    const minRedeem        = loyaltySettings.min_points_to_redeem ?? 600;
    const minVisitSpend    = loyaltySettings.visit_bonus_min_spend ?? 500;
    const visitBonusPoints = loyaltySettings.visit_bonus_points ?? 25;

    let customer = null;
    let customerName = null;
    let hadPriorMonthVisit = false;
    let alreadyVisitedToday = false;

    if (customerId) {
      const { rows: cRows } = await client.query(`SELECT * FROM customers WHERE id = $1 FOR UPDATE`, [customerId]);
      if (!cRows[0]) throw AppError.notFound('Customer not found.');
      customer = cRows[0];
      customerName = `${customer.first_name} ${customer.last_name}`;

      if (totalRequestedPoints > 0) {
        if (Number(customer.available_points || 0) < totalRequestedPoints) {
          throw AppError.badRequest('Customer does not have enough points.', 'INSUFFICIENT_POINTS');
        }
        if (Number(customer.available_points || 0) < minRedeem) {
          throw AppError.badRequest(`Need at least ${minRedeem} points to spend.`, 'MIN_POINTS_NOT_MET');
        }
      }

      const { rows: visitRows } = await client.query(
        `SELECT
           EXISTS (
             SELECT 1 FROM (
               SELECT sold_at FROM session_sim_sales WHERE customer_id = $1 AND is_voided = FALSE
               UNION ALL
               SELECT sold_at FROM session_accessory_sales WHERE customer_id = $1 AND is_voided = FALSE
             ) p
             WHERE date_trunc('month', p.sold_at AT TIME ZONE 'Africa/Algiers') = date_trunc('month', NOW() AT TIME ZONE 'Africa/Algiers')
               AND (p.sold_at AT TIME ZONE 'Africa/Algiers')::date < (NOW() AT TIME ZONE 'Africa/Algiers')::date
           ) AS has_prior_month_visit,
           EXISTS (
             SELECT 1 FROM (
               SELECT sold_at FROM session_sim_sales WHERE customer_id = $1 AND is_voided = FALSE
               UNION ALL
               SELECT sold_at FROM session_accessory_sales WHERE customer_id = $1 AND is_voided = FALSE
             ) p
             WHERE (p.sold_at AT TIME ZONE 'Africa/Algiers')::date = (NOW() AT TIME ZONE 'Africa/Algiers')::date
           ) AS already_visited_today`,
        [customer.id]
      );
      hadPriorMonthVisit  = Boolean(visitRows[0]?.has_prior_month_visit);
      alreadyVisitedToday = Boolean(visitRows[0]?.already_visited_today);
    }

    let remainingPointsToRedeem  = totalRequestedPoints;
    const recordedItems          = [];
    let totalSubtotal            = 0;
    let totalManualDiscount      = 0;
    let totalLoyaltyDiscount     = 0;
    let totalPaidCash            = 0;
    let totalPointsEarned        = 0;
    let totalPointsRedeemed      = 0;
    let simAndProductSpend       = 0;
    let firstSimOrAccessoryRecord = null;
    let newBalance               = customer ? Number(customer.available_points || 0) : 0;

    for (let idx = 0; idx < rawItems.length; idx++) {
      const item = rawItems[idx];
      if (!item || typeof item !== 'object') {
        throw AppError.badRequest(`items[${idx}] must be an object.`, 'VALIDATION_ERROR');
      }
      const itemType = item.type;
      if (!['sim', 'storm', 'accessory'].includes(itemType)) {
        throw AppError.badRequest(`items[${idx}].type must be "sim", "storm", or "accessory".`, 'VALIDATION_ERROR');
      }

      const discountAmount = parseOptionalNonNegativeAmount(item.discount_amount, `items[${idx}].discount_amount`);
      const discountToken  = typeof item.discount_request_id === 'string' ? item.discount_request_id : null;

      if (itemType === 'sim') {
        const offerId      = parseId(item.offer_id, `items[${idx}].offer_id`);
        const appInstalled = Boolean(customerId) && (item.my_ooredoo_app_installed === true || item.my_ooredoo_app_installed === 'true');

        const { rows: offerRows } = await client.query(
          `SELECT name, real_price, selling_price, commission_points, commission_amount, is_active
             FROM offers WHERE id = $1 FOR SHARE`,
          [offerId]
        );
        if (!offerRows[0]) throw AppError.notFound('Offer not found.');
        const offer = offerRows[0];
        if (!offer.is_active) {
          throw AppError.badRequest(`Offer "${offer.name}" is deactivated and cannot be sold.`, 'INACTIVE_OFFER');
        }

        const { rows: stockRows } = await client.query(
          `UPDATE sim_balances
              SET quantity = quantity - 1
            WHERE owner_type = 'store' AND owner_id = $1 AND quantity > 0
            RETURNING quantity`,
          [storeId]
        );
        if (!stockRows[0]) {
          throw AppError.conflict('Out of stock. You do not have enough SIM cards assigned to you.', 'OUT_OF_STOCK');
        }

        const maxDiscountAllowed = Math.max(0, Number(offer.selling_price) + Number(offer.commission_points) - Number(offer.real_price));
        if (discountAmount > maxDiscountAllowed) {
          const approved = consumeApprovedDiscount(discountToken, { cashierId: req.user.id, discountAmount });
          if (!approved || discountAmount > Number(offer.selling_price)) {
            throw AppError.badRequest(
              `Discount too large on "${offer.name}"! Maximum manual discount allowed is ${maxDiscountAllowed} DA.`,
              'EXCESSIVE_DISCOUNT'
            );
          }
        }

        const originalPrice    = Number(offer.selling_price);
        const baseSellingPrice = Math.round((originalPrice - discountAmount) * 100) / 100;
        const maxPtsForLine    = Math.round((baseSellingPrice / ptVal) * 100) / 100;
        const ptsForLine       = customerId ? Math.min(remainingPointsToRedeem, maxPtsForLine) : 0;

        const loyaltyRes = customerId
          ? await applyLoyaltyRules(client, customerId, 'sim', baseSellingPrice, ptsForLine, {
              skipMinRedeemCheck: true,
              suppressVisitBonus: true,
            })
          : { discountValue: 0, pointsEarned: 0, pointsRedeemed: 0, newBalance: 0 };

        remainingPointsToRedeem = Math.max(0, remainingPointsToRedeem - loyaltyRes.pointsRedeemed);
        const finalPaidCash     = Math.round((baseSellingPrice - loyaltyRes.discountValue) * 100) / 100;

        let appCommission = 0;
        if (appInstalled) {
          const { rows: pRows } = await client.query(`SELECT value FROM payroll_settings WHERE key = 'app_install_commission'`);
          const parsedComm = pRows[0] ? parseFloat(pRows[0].value) : 0;
          appCommission = Number.isFinite(parsedComm) && parsedComm >= 0 ? parsedComm : 0;
        }

        const { rows } = await client.query(
          `INSERT INTO session_sim_sales
             (session_id, offer_id, customer_id, offer_name_snapshot, real_price_snapshot, selling_price_snapshot,
              discount_snapshot, commission_points_snapshot, commission_snapshot, loyalty_earned_snapshot,
              loyalty_redeemed_snapshot, my_ooredoo_app_installed, app_commission_snapshot)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           RETURNING *`,
          [
            sessionId, offerId, customerId, offer.name, offer.real_price, baseSellingPrice,
            discountAmount, offer.commission_points, offer.commission_amount, loyaltyRes.pointsEarned,
            loyaltyRes.pointsRedeemed, appInstalled, appCommission,
          ]
        );

        const descExtra = loyaltyRes.pointsRedeemed > 0 ? ' (Loyalty Discount)' : '';
        const cleanRow  = { ...rows[0] };
        delete cleanRow.real_price_snapshot;

        const itemRecord = {
          ...cleanRow,
          type: 'sim',
          description: offer.name + descExtra,
          original_price: originalPrice,
          discount_amount: discountAmount,
          base_price: baseSellingPrice,
          loyalty_discount: loyaltyRes.discountValue,
          amount: finalPaidCash,
          points_earned: loyaltyRes.pointsEarned,
          points_redeemed: loyaltyRes.pointsRedeemed,
          created_at: rows[0].sold_at,
        };

        recordedItems.push(itemRecord);
        if (!firstSimOrAccessoryRecord) {
          firstSimOrAccessoryRecord = { table: 'session_sim_sales', id: rows[0].id, index: recordedItems.length - 1 };
        }

        totalSubtotal        += originalPrice;
        totalManualDiscount  += discountAmount;
        totalLoyaltyDiscount += loyaltyRes.discountValue;
        totalPaidCash        += finalPaidCash;
        totalPointsEarned    += loyaltyRes.pointsEarned;
        totalPointsRedeemed  += loyaltyRes.pointsRedeemed;
        simAndProductSpend   += baseSellingPrice;
        newBalance            = loyaltyRes.newBalance;
      } else if (itemType === 'storm') {
        const amount      = validateAmount(item.amount, { min: 0.01, max: 9_999_999_999.99, decimals_allowed: 2, fieldName: `items[${idx}].amount` });
        const note        = item.note ? String(item.note).trim().slice(0, 500) : (item.phone_number ? String(item.phone_number).trim().slice(0, 30) : null);
        const isPopNumber = item.is_pop_number === true || item.is_pop_number === 'true';
        const popCycle    = isPopNumber ? parseInt(String(item.pop_cycle), 10) : null;

        if (isPopNumber && !customerId) {
          throw AppError.badRequest('A customer phone number is required to flag a POP number.', 'CUSTOMER_REQUIRED');
        }
        if (isPopNumber && ![1, 8, 15, 22].includes(popCycle)) {
          throw AppError.badRequest('Choose a POP cycle (1, 8, 15 or 22).', 'INVALID_POP_CYCLE');
        }

        const clientType = ['regular', 'corporate'].includes(item.client_type) ? item.client_type : null;
        const custCode   = clientType === 'corporate' ? String(item.cust_code || '').trim() : null;
        if (item.client_type && !clientType) {
          throw AppError.badRequest('client_type must be "regular" or "corporate".', 'INVALID_CLIENT_TYPE');
        }
        if (clientType && !customerId) {
          throw AppError.badRequest('A customer phone number is required to set the client type.', 'CUSTOMER_REQUIRED');
        }
        if (clientType === 'corporate' && !/^[A-Za-z0-9._\-/]{1,30}$/.test(custCode)) {
          throw AppError.badRequest('Enter the corporate client custcode (letters, digits, - _ . / only, max 30 characters).', 'INVALID_CUST_CODE');
        }

        const isSimSwap = item.is_sim_swap === true || item.is_sim_swap === 'true';

        if (isSimSwap) {
          const { rows: stockRows } = await client.query(
            `UPDATE sim_balances
                SET quantity = quantity - 1
              WHERE owner_type = 'store' AND owner_id = $1 AND quantity > 0
              RETURNING quantity`,
            [storeId]
          );
          if (!stockRows[0]) {
            throw AppError.conflict('Out of stock. No SIM cards available in your store for SIM Swap.', 'OUT_OF_STOCK');
          }
        }

        const baseSellingPrice = Math.round((amount - discountAmount) * 100) / 100;
        if (baseSellingPrice < 0) {
          throw AppError.badRequest('Discount cannot exceed the storm amount.', 'EXCESSIVE_DISCOUNT');
        }

        const maxPtsForLine = Math.round((baseSellingPrice / ptVal) * 100) / 100;
        const ptsForLine    = customerId ? Math.min(remainingPointsToRedeem, maxPtsForLine) : 0;

        const loyaltyRes = customerId
          ? await applyLoyaltyRules(client, customerId, 'storm', baseSellingPrice, ptsForLine, {
              skipMinRedeemCheck: true,
              suppressVisitBonus: true,
            })
          : { discountValue: 0, pointsEarned: 0, pointsRedeemed: 0, newBalance: 0 };

        remainingPointsToRedeem = Math.max(0, remainingPointsToRedeem - loyaltyRes.pointsRedeemed);
        const finalPaidCash     = Math.round((baseSellingPrice - loyaltyRes.discountValue) * 100) / 100;

        const { rows } = await client.query(
          `INSERT INTO session_storm_entries
             (session_id, customer_id, amount, original_amount, note, loyalty_earned_snapshot, loyalty_redeemed_snapshot,
              is_pop_number, pop_cycle, client_type, cust_code, is_sim_swap)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           RETURNING *`,
          [
            sessionId, customerId, baseSellingPrice, amount, formatStormNote(note, amount, isSimSwap),
            loyaltyRes.pointsEarned, loyaltyRes.pointsRedeemed, isPopNumber, popCycle, clientType, custCode, isSimSwap,
          ]
        );

        if (isPopNumber && customerId) {
          await client.query(
            `UPDATE customers
                SET is_pop = TRUE, pop_cycle = $2, pop_marked_at = COALESCE(pop_marked_at, NOW())
              WHERE id = $1`,
            [customerId, popCycle]
          );
        }

        if (clientType === 'corporate' && customer && (!customer.cust_code || customer.client_type !== 'corporate')) {
          await client.query(
            `UPDATE customers SET client_type = 'corporate', cust_code = $2 WHERE id = $1`,
            [customerId, custCode]
          );
          customer.client_type = 'corporate';
          customer.cust_code   = custCode;
        }

        const baseDesc  = rows[0].note || 'Storm / Bundle';
        const descExtra = loyaltyRes.pointsRedeemed > 0 ? ' (Loyalty Discount)' : '';
        recordedItems.push({
          ...rows[0],
          type: 'storm',
          description: baseDesc + descExtra,
          original_price: amount,
          discount_amount: discountAmount,
          base_price: baseSellingPrice,
          loyalty_discount: loyaltyRes.discountValue,
          amount: finalPaidCash,
          points_earned: loyaltyRes.pointsEarned,
          points_redeemed: loyaltyRes.pointsRedeemed,
          created_at: rows[0].entered_at,
        });

        totalSubtotal        += amount;
        totalManualDiscount  += discountAmount;
        totalLoyaltyDiscount += loyaltyRes.discountValue;
        totalPaidCash        += finalPaidCash;
        totalPointsEarned    += loyaltyRes.pointsEarned;
        totalPointsRedeemed  += loyaltyRes.pointsRedeemed;
        newBalance            = loyaltyRes.newBalance;
      } else if (itemType === 'accessory') {
        const productId = parseId(item.product_id, `items[${idx}].product_id`);
        const { rows: prodRows } = await client.query(
          `SELECT p.name AS product_name, p.price, p.real_price, p.avg_cost, p.commission_amount, p.is_active,
                  pc.name AS category_name
             FROM products p
             JOIN product_categories pc ON pc.id = p.category_id
            WHERE p.id = $1`,
          [productId]
        );
        if (!prodRows[0]) throw AppError.notFound('Product not found.');
        const product = prodRows[0];
        if (!product.is_active) {
          throw AppError.badRequest(`Product "${product.product_name}" is deactivated and cannot be sold.`, 'INACTIVE_PRODUCT');
        }

        const stockPlan = await inventory.prepareSaleStock(client, {
          productId,
          storeId,
          serialId: item.serial_id,
          serialCode: item.serial_code,
        });

        const landedUnitCost     = stockPlan.unitCostT4 > 0
          ? stockPlan.unitCostT4 / 10000
          : Math.max(Number(product.avg_cost || 0), Number(product.real_price || 0));
        const maxDiscountAllowed = Math.max(0, Math.round((Number(product.price) - landedUnitCost) * 100) / 100);

        if (discountAmount > maxDiscountAllowed) {
          const approved = consumeApprovedDiscount(discountToken, { cashierId: req.user.id, discountAmount });
          if (!approved || discountAmount > Number(product.price)) {
            throw AppError.badRequest(
              `Discount too large on "${product.product_name}"! Maximum manual discount allowed is ${maxDiscountAllowed} DA.`,
              'EXCESSIVE_DISCOUNT'
            );
          }
        }

        const originalPrice         = Number(product.price);
        const baseSellingPrice      = Math.round((originalPrice - discountAmount) * 100) / 100;
        const maxPtsForLine         = Math.round((baseSellingPrice / ptVal) * 100) / 100;
        const ptsForLine            = customerId ? Math.min(remainingPointsToRedeem, maxPtsForLine) : 0;
        const effectiveCostSnapshot = Math.max(landedUnitCost, Number(product.real_price || 0));

        const loyaltyRes = customerId
          ? await applyLoyaltyRules(client, customerId, 'accessory', baseSellingPrice, ptsForLine, {
              skipMinRedeemCheck: true,
              suppressVisitBonus: true,
            })
          : { discountValue: 0, pointsEarned: 0, pointsRedeemed: 0, newBalance: 0 };

        remainingPointsToRedeem = Math.max(0, remainingPointsToRedeem - loyaltyRes.pointsRedeemed);
        const finalPaidCash     = Math.round((baseSellingPrice - loyaltyRes.discountValue) * 100) / 100;

        const { rows } = await client.query(
          `INSERT INTO session_accessory_sales
             (session_id, product_id, customer_id, product_name_snapshot, category_name_snapshot,
              price_snapshot, real_price_snapshot, commission_snapshot, loyalty_earned_snapshot,
              loyalty_redeemed_snapshot, serial_id, unit_cost_snapshot)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           RETURNING *`,
          [
            sessionId,
            productId,
            customerId,
            product.product_name,
            product.category_name,
            baseSellingPrice,
            effectiveCostSnapshot,
            product.commission_amount,
            loyaltyRes.pointsEarned,
            loyaltyRes.pointsRedeemed,
            stockPlan.serial ? stockPlan.serial.id : null,
            (stockPlan.unitCostT4 > 0 ? stockPlan.unitCostT4 / 10000 : effectiveCostSnapshot).toFixed(4),
          ]
        );

        await inventory.commitSaleStock(client, {
          saleId: rows[0].id,
          product: stockPlan.product,
          serial: stockPlan.serial,
          storeId,
          unitCostT4: stockPlan.unitCostT4,
          userId: req.user.id,
        });

        const descExtra   = loyaltyRes.pointsRedeemed > 0 ? ' (Loyalty Discount)' : '';
        const serialLabel = stockPlan.serial ? ` [${stockPlan.serial.imei_1 || stockPlan.serial.serial_number}]` : '';
        const cleanRow    = { ...rows[0] };
        delete cleanRow.real_price_snapshot;
        delete cleanRow.unit_cost_snapshot;

        recordedItems.push({
          ...cleanRow,
          type: 'accessory',
          description: product.product_name + serialLabel + descExtra,
          original_price: originalPrice,
          discount_amount: discountAmount,
          base_price: baseSellingPrice,
          loyalty_discount: loyaltyRes.discountValue,
          amount: finalPaidCash,
          points_earned: loyaltyRes.pointsEarned,
          points_redeemed: loyaltyRes.pointsRedeemed,
          created_at: rows[0].sold_at,
        });

        if (!firstSimOrAccessoryRecord) {
          firstSimOrAccessoryRecord = { table: 'session_accessory_sales', id: rows[0].id, index: recordedItems.length - 1 };
        }

        totalSubtotal        += originalPrice;
        totalManualDiscount  += discountAmount;
        totalLoyaltyDiscount += loyaltyRes.discountValue;
        totalPaidCash        += finalPaidCash;
        totalPointsEarned    += loyaltyRes.pointsEarned;
        totalPointsRedeemed  += loyaltyRes.pointsRedeemed;
        simAndProductSpend   += baseSellingPrice;
        newBalance            = loyaltyRes.newBalance;
      }
    }

    if (
      customerId &&
      firstSimOrAccessoryRecord &&
      simAndProductSpend >= minVisitSpend &&
      hadPriorMonthVisit &&
      !alreadyVisitedToday &&
      visitBonusPoints > 0
    ) {
      await client.query(
        `UPDATE customers SET available_points = available_points + $1, lifetime_points = lifetime_points + $1 WHERE id = $2`,
        [visitBonusPoints, customerId]
      );
      await client.query(
        `INSERT INTO loyalty_ledger (customer_id, points, transaction_type, description)
         VALUES ($1, $2, 'bonus_visit', 'Same month returning visit bonus')`,
        [customerId, visitBonusPoints]
      );
      const targetTable = firstSimOrAccessoryRecord.table === 'session_sim_sales'
        ? 'session_sim_sales'
        : 'session_accessory_sales';
      await client.query(
        `UPDATE ${targetTable} SET loyalty_earned_snapshot = COALESCE(loyalty_earned_snapshot, 0) + $1 WHERE id = $2`,
        [visitBonusPoints, firstSimOrAccessoryRecord.id]
      );
      recordedItems[firstSimOrAccessoryRecord.index].points_earned += visitBonusPoints;
      totalPointsEarned += visitBonusPoints;
      newBalance        += visitBonusPoints;
    }

    const firstId  = recordedItems[0]?.id || 0;
    const ticketId = recordedItems.length > 1 ? `${firstId}-${recordedItems.length}` : String(firstId);

    return {
      id: firstId,
      ticket_id: ticketId,
      type: recordedItems.length === 1 ? recordedItems[0].type : 'multi',
      is_batch: recordedItems.length > 1,
      items: recordedItems,
      description:
        recordedItems.length === 1
          ? recordedItems[0].description
          : recordedItems.map((i) => i.description).join(' + '),
      created_at: recordedItems[0]?.created_at || new Date().toISOString(),
      subtotal: Math.round(totalSubtotal * 100) / 100,
      discount_total: Math.round(totalManualDiscount * 100) / 100,
      loyalty_discount_total: Math.round(totalLoyaltyDiscount * 100) / 100,
      amount: Math.round(totalPaidCash * 100) / 100,
      ...(customerName ? { customer_name: customerName } : {}),
      ...(customer?.phone_number ? { customer_phone: customer.phone_number } : {}),
      points_earned: totalPointsEarned,
      points_redeemed: totalPointsRedeemed,
      new_points_balance: newBalance,
    };
  });

  sendCreated(res, result, 'Batch sale recorded successfully.');
});

// ─── POST /api/sales/debt ────────────────────────────────────────────────────

const recordDebt = asyncHandler(async (req, res) => {
  requireFields(req.body, ['session_id', 'amount']);
  const sessionId      = parseId(req.body.session_id, 'session_id');
  const rawCustomerId  = req.body.customer_id;
  const rawPhoneNumber = req.body.phone_number;

  if (!rawCustomerId && !rawPhoneNumber) {
    throw AppError.badRequest('A linked customer is required for every debt.', 'CUSTOMER_REQUIRED');
  }
  const amount      = validateAmount(req.body.amount, { min: 0.01, max: 9_999_999_999.99, decimals_allowed: 2, fieldName: 'amount' });
  const description = req.body.description ? sanitizeFormulaText(String(req.body.description).trim().slice(0, 1000)) : null;

  const result = await db.withTransaction(async (client) => {
    const session = await resolveActiveSession(sessionId, req.user.id, client);
    let customer = null;
    if (rawCustomerId) {
      const { rows } = await client.query(`SELECT id, first_name, last_name FROM customers WHERE id = $1`, [parseId(rawCustomerId, 'customer_id')]);
      customer = rows[0] || null;
    } else {
      const safePhone = normalizeCustomerPhone(rawPhoneNumber, 'phone_number');
      const { rows } = await client.query(`SELECT id, first_name, last_name FROM customers WHERE phone_number = $1`, [safePhone]);
      customer = rows[0] || null;
    }
    if (!customer) throw AppError.notFound('Customer not found.', 'CUSTOMER_NOT_FOUND');

    const { rows: insertRows } = await client.query(
      `INSERT INTO session_debts (session_id, customer_id, amount, description) VALUES ($1, $2, $3, $4) RETURNING *`,
      [session.id, customer.id, amount, description]
    );
    await auditWithin(client, {
      userId:    req.user.id,
      action:    'INSERT',
      table:     'session_debts',
      recordId:  insertRows[0].id,
      newValues: { session_id: session.id, customer_id: customer.id, amount, description },
      ip:        req.clientIp,
    });
    return {
      ...insertRows[0],
      type: 'debt',
      description: insertRows[0].description || 'Client Debt',
      created_at: insertRows[0].entered_at,
      customer_name: `${customer.first_name} ${customer.last_name}`,
    };
  });

  sendCreated(res, result, 'Debt recorded.');
});

const getOutstandingDebt = async (client, customerId) => {
  const { rows } = await client.query(
    `SELECT
       COALESCE((SELECT SUM(amount) FROM session_debts
                 WHERE customer_id = $1 AND COALESCE(is_voided, FALSE) = FALSE), 0) AS total_debt,
       COALESCE((SELECT SUM(amount) FROM session_debt_repayments
                 WHERE customer_id = $1 AND COALESCE(is_voided, FALSE) = FALSE), 0) AS total_repaid`,
    [customerId]
  );
  const totalDebt   = Number(rows[0].total_debt);
  const totalRepaid = Number(rows[0].total_repaid);
  return { total_debt: totalDebt, total_repaid: totalRepaid, outstanding: Math.round((totalDebt - totalRepaid) * 100) / 100 };
};

const getCustomerDebtBalance = asyncHandler(async (req, res) => {
  const customerId = parseId(req.params.customerId, 'customer_id');
  const { rows } = await db.query(`SELECT id FROM customers WHERE id = $1`, [customerId]);
  if (!rows[0]) throw AppError.notFound('Customer not found.', 'CUSTOMER_NOT_FOUND');
  sendSuccess(res, await getOutstandingDebt(db, customerId));
});

const recordDebtRepayment = asyncHandler(async (req, res) => {
  requireFields(req.body, ['session_id', 'customer_id', 'amount']);
  const sessionId   = parseId(req.body.session_id, 'session_id');
  const customerId  = parseId(req.body.customer_id, 'customer_id');
  const amount      = validateAmount(req.body.amount, { min: 0.01, max: 9_999_999_999.99, decimals_allowed: 2, fieldName: 'amount' });
  const description = req.body.description ? sanitizeFormulaText(String(req.body.description).trim().slice(0, 1000)) : null;

  const result = await db.withTransaction(async (client) => {
    const session = await resolveActiveSession(sessionId, req.user.id, client);

    const { rows: cRows } = await client.query(
      `SELECT id, first_name, last_name FROM customers WHERE id = $1 FOR UPDATE`,
      [customerId]
    );
    if (!cRows[0]) throw AppError.notFound('Customer not found.', 'CUSTOMER_NOT_FOUND');

    const { outstanding } = await getOutstandingDebt(client, customerId);
    if (outstanding <= 0) throw AppError.conflict('This customer has no outstanding debt.', 'NO_OUTSTANDING_DEBT');
    if (Number(amount) > outstanding) {
      throw AppError.badRequest(`Repayment exceeds the outstanding debt (${outstanding.toFixed(2)} DZD).`, 'AMOUNT_EXCEEDS_DEBT');
    }

    const { rows } = await client.query(
      `INSERT INTO session_debt_repayments (session_id, customer_id, amount, description)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [session.id, customerId, amount, description]
    );

    await auditWithin(client, {
      userId:    req.user.id,
      action:    'DEBT_REPAYMENT',
      table:     'session_debt_repayments',
      recordId:  rows[0].id,
      newValues: { customer_id: customerId, amount, session_id: sessionId },
      ip:        req.clientIp,
    });

    return {
      ...rows[0],
      type: 'debt_repayment',
      description: rows[0].description || 'Debt Repayment',
      created_at: rows[0].entered_at,
      customer_name: `${cRows[0].first_name} ${cRows[0].last_name}`,
      remaining_debt: Math.round((outstanding - Number(amount)) * 100) / 100,
    };
  });

  sendCreated(res, result, 'Debt repayment recorded.');
});

// ─── GET /api/sales/history/:sessionId (HI-06: parseId + enforce session ownership!) ───

const getSessionHistory = asyncHandler(async (req, res) => {
  const sessionId = parseId(req.params.sessionId, 'sessionId');

  const { rows: sessRows } = await db.query(
    `SELECT id, cashier_id, store_id FROM cashier_sessions WHERE id = $1`,
    [sessionId]
  );
  if (!sessRows[0]) throw AppError.notFound('Session not found.');
  if (req.user.role !== 'admin' && sessRows[0].cashier_id !== req.user.id) {
    throw AppError.forbidden('Access denied to this session history.', 'INSUFFICIENT_OWNERSHIP');
  }

  const loyaltySettings = await loadSafeLoyaltySettings(db);
  const ptVal = loyaltySettings.point_to_dzd_value;

  const { rows } = await db.query(
    `SELECT 'sim' AS type, s.id,
            s.offer_name_snapshot AS description,
            (s.selling_price_snapshot - (COALESCE(s.loyalty_redeemed_snapshot, 0) * $2)) AS amount,
            COALESCE(s.loyalty_earned_snapshot, 0) AS points_earned,
            COALESCE(s.loyalty_redeemed_snapshot, 0) AS points_redeemed,
            s.sold_at AS created_at, s.is_voided, NULL::timestamptz AS returned_at,
            s.customer_id,
            CASE WHEN c.id IS NOT NULL THEN (c.first_name || ' ' || c.last_name) ELSE NULL END AS customer_name,
            c.phone_number AS customer_phone,
            COALESCE(c.available_points, 0) AS new_points_balance
     FROM session_sim_sales s
     LEFT JOIN customers c ON c.id = s.customer_id
     WHERE s.session_id = $1

     UNION ALL

     SELECT 'storm' AS type, e.id,
            COALESCE(e.note, 'Storm / Bundle') AS description,
            (e.amount - (COALESCE(e.loyalty_redeemed_snapshot, 0) * $2)) AS amount,
            COALESCE(e.loyalty_earned_snapshot, 0) AS points_earned,
            COALESCE(e.loyalty_redeemed_snapshot, 0) AS points_redeemed,
            e.entered_at AS created_at, e.is_voided, NULL::timestamptz AS returned_at,
            e.customer_id,
            CASE WHEN c.id IS NOT NULL THEN (c.first_name || ' ' || c.last_name) ELSE NULL END AS customer_name,
            c.phone_number AS customer_phone,
            COALESCE(c.available_points, 0) AS new_points_balance
     FROM session_storm_entries e
     LEFT JOIN customers c ON c.id = e.customer_id
     WHERE e.session_id = $1

     UNION ALL

     SELECT 'accessory' AS type, a.id,
            a.product_name_snapshot AS description,
            (a.price_snapshot - (COALESCE(a.loyalty_redeemed_snapshot, 0) * $2)) AS amount,
            COALESCE(a.loyalty_earned_snapshot, 0) AS points_earned,
            COALESCE(a.loyalty_redeemed_snapshot, 0) AS points_redeemed,
            a.sold_at AS created_at, a.is_voided, a.returned_at,
            a.customer_id,
            CASE WHEN c.id IS NOT NULL THEN (c.first_name || ' ' || c.last_name) ELSE NULL END AS customer_name,
            c.phone_number AS customer_phone,
            COALESCE(c.available_points, 0) AS new_points_balance
     FROM session_accessory_sales a
     LEFT JOIN customers c ON c.id = a.customer_id
     WHERE a.session_id = $1

     UNION ALL

     SELECT 'debt' AS type, d.id, COALESCE(d.description, 'Client Debt') AS description, d.amount,
            0 AS points_earned, 0 AS points_redeemed, d.entered_at AS created_at, d.is_voided, NULL::timestamptz AS returned_at,
            d.customer_id,
            CASE WHEN c.id IS NOT NULL THEN (c.first_name || ' ' || c.last_name) ELSE NULL END AS customer_name,
            c.phone_number AS customer_phone,
            COALESCE(c.available_points, 0) AS new_points_balance
     FROM session_debts d
     LEFT JOIN customers c ON c.id = d.customer_id
     WHERE d.session_id = $1

     UNION ALL

     SELECT 'debt_repayment' AS type, r.id, COALESCE(r.description, 'Debt Repayment') AS description, r.amount,
            0 AS points_earned, 0 AS points_redeemed, r.entered_at AS created_at, r.is_voided, NULL::timestamptz AS returned_at,
            r.customer_id,
            CASE WHEN c.id IS NOT NULL THEN (c.first_name || ' ' || c.last_name) ELSE NULL END AS customer_name,
            c.phone_number AS customer_phone,
            COALESCE(c.available_points, 0) AS new_points_balance
     FROM session_debt_repayments r
     LEFT JOIN customers c ON c.id = r.customer_id
     WHERE r.session_id = $1
     ORDER BY created_at DESC`,
    [sessionId, ptVal]
  );
  res.json({ success: true, data: rows });
});

// ─── POST /api/sales/:type/:id/void (CT-01, HI-11: strict RBAC, ownership, open-session, card invariant, ledger rebuild & audit!) ───

const TABLE_MAP = Object.assign(Object.create(null), {
  sim:            'session_sim_sales',
  storm:          'session_storm_entries',
  accessory:      'session_accessory_sales',
  debt:           'session_debts',
  debt_repayment: 'session_debt_repayments',
});

const voidTransaction = asyncHandler(async (req, res) => {
  const { type, id } = req.params;
  if (!Object.hasOwn(TABLE_MAP, type)) {
    throw AppError.badRequest('Invalid transaction type.', 'VALIDATION_ERROR');
  }
  const table         = TABLE_MAP[type];
  const transactionId = parseId(id, 'id');
  const reason        = validateVoidReason(req.body && req.body.reason);
  const isAdmin       = req.user.role === 'admin';

  // Cashiers can NEVER void customer debts or debt repayments without an admin (CT-01)
  if (!isAdmin && (type === 'debt' || type === 'debt_repayment')) {
    throw AppError.forbidden('Only administrators may void customer debts or debt repayments.', 'INSUFFICIENT_ROLE');
  }

  await db.withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT t.*, cs.cashier_id, cs.status AS session_status, cs.store_id
         FROM ${table} t
         JOIN cashier_sessions cs ON cs.id = t.session_id
        WHERE t.id = $1
        FOR UPDATE OF t, cs`,
      [transactionId]
    );
    const row = rows[0];
    if (!row) throw AppError.notFound('Transaction not found.');

    // Enforce ownership, same-store, and open-session status for non-admins (CT-01)
    if (!isAdmin) {
      if (row.cashier_id !== req.user.id || row.store_id !== req.user.storeId) {
        throw AppError.forbidden('You do not own this transaction.', 'INSUFFICIENT_OWNERSHIP');
      }
      if (row.session_status !== 'open') {
        throw AppError.conflict('Cashiers cannot void transactions in a closed session. Contact an administrator.', 'SESSION_CLOSED');
      }
    }

    if (row.is_voided) throw AppError.conflict('Transaction is already voided.', 'ALREADY_VOIDED');
    if (type === 'accessory' && row.returned_at) {
      throw AppError.conflict('Cannot void an accessory sale that already has a customer return.', 'ALREADY_RETURNED');
    }

    await lockStore(client, row.store_id);

    await client.query(
      `UPDATE ${table} SET is_voided = TRUE, voided_at = NOW(), voided_by = $1, void_reason = $2 WHERE id = $3`,
      [req.user.id, reason, transactionId]
    );

    // Ensure remaining cash sales still cover recorded card payments on this session (HI-11)
    if (type !== 'debt') {
      const live = await sessionLiveTakings(client, row.session_id);
      const netCash = live.netCashSales !== undefined ? live.netCashSales : live.sales;
      if (live.card > netCash + 0.001) {
        throw AppError.conflict(
          'Cannot void this sale while recorded card payments exceed remaining cash sales. Void or adjust the card payment first.',
          'CARD_EXCEEDS_REMAINING_SALES'
        );
      }
    }

    if (type === 'accessory') {
      await inventory.reverseSaleStock(client, { saleId: transactionId, userId: req.user.id, reason });
    }

    if ((type === 'sim' || (type === 'storm' && row.is_sim_swap)) && row.store_id) {
      await client.query(
        `UPDATE sim_balances
            SET quantity = quantity + 1
          WHERE owner_type = 'store' AND owner_id = $1`,
        [row.store_id]
      );
    }

    if (type !== 'debt' && type !== 'debt_repayment' && row.customer_id) {
      const earned   = parseFloat(row.loyalty_earned_snapshot || 0);
      const redeemed = parseFloat(row.loyalty_redeemed_snapshot || 0);
      const { rows: custRows } = await client.query(
        `SELECT id, first_name, last_name, referred_by, referral_rewarded
           FROM customers WHERE id = $1 FOR UPDATE`,
        [row.customer_id]
      );
      const cust = custRows[0];

      if (cust && (earned > 0 || redeemed > 0)) {
        await client.query(
          `UPDATE customers SET available_points = GREATEST(available_points - $1 + $2, 0) WHERE id = $3`,
          [earned, redeemed, row.customer_id]
        );
        if (earned > 0) {
          await client.query(
            `UPDATE customers SET lifetime_points = GREATEST(lifetime_points - $1, 0) WHERE id = $2`,
            [earned, row.customer_id]
          );
        }
        await client.query(
          `INSERT INTO loyalty_ledger (customer_id, points, transaction_type, description)
           VALUES ($1, $2, 'void_reversal', 'Reversal for voided transaction')`,
          [row.customer_id, redeemed - earned]
        );
      }

      if (cust && cust.referred_by && cust.referral_rewarded) {
        const { rows: remSales } = await client.query(
          `SELECT (
             (SELECT COUNT(*) FROM session_sim_sales WHERE customer_id = $1 AND is_voided = FALSE) +
             (SELECT COUNT(*) FROM session_storm_entries WHERE customer_id = $1 AND is_voided = FALSE) +
             (SELECT COUNT(*) FROM session_accessory_sales WHERE customer_id = $1 AND is_voided = FALSE)
           )::int AS total_active`,
          [cust.id]
        );
        if ((remSales[0]?.total_active || 0) === 0) {
          const { rows: refRows } = await client.query(`SELECT value FROM loyalty_settings WHERE key = 'referral_bonus_points'`);
          const refBonus = refRows[0] && Number.isFinite(parseFloat(refRows[0].value)) ? parseFloat(refRows[0].value) : 25;
          await client.query(
            `UPDATE customers
                SET available_points = GREATEST(available_points - $1, 0),
                    lifetime_points  = GREATEST(lifetime_points - $1, 0)
              WHERE id = $2`,
            [refBonus, cust.referred_by]
          );
          await client.query(
            `INSERT INTO loyalty_ledger (customer_id, points, transaction_type, description)
             VALUES ($1, $2, 'referral_reversal', $3)`,
            [cust.referred_by, -refBonus, `Referral bonus reversed (voided purchase for ${cust.first_name} ${cust.last_name})`]
          );
          await client.query(`UPDATE customers SET referral_rewarded = FALSE WHERE id = $1`, [cust.id]);
        }
      }
    }

    // Keep register_ledger in sync when an admin voids a transaction in a closed session (CT-01)
    if (row.session_status === 'closed') {
      await rebuildSessionCollection(client, row.session_id);
    }

    await auditWithin(client, {
      userId:      req.user.id,
      action:      'VOID',
      table,
      recordId:    transactionId,
      oldValues:   { session_id: row.session_id, is_voided: false },
      newValues:   { is_voided: true, void_reason: reason },
      description: `Voided ${type} transaction #${transactionId}`,
      ip:          req.clientIp,
    });
  });

  sendSuccess(res, null, 200, 'Transaction voided.');
});

// ─── POST /api/sales/proxy/nbservice (CT-02: require open cashier shift + allowlisted/audited telecom call) ───

const proxyNbservice = asyncHandler(async (req, res) => {
  const { rows: openRows } = await db.query(
    `SELECT id, store_id FROM cashier_sessions WHERE cashier_id = $1 AND status = 'open' LIMIT 1`,
    [req.user.id]
  );
  if (!openRows[0]) {
    throw AppError.conflict('You must open an active cashier shift before executing USSD operations.', 'NO_OPEN_SESSION');
  }

  let response;
  try {
    response = await callOoredooApi(req.body, {
      owner:   `user:${req.user.id}`,
      userId:  req.user.id,
      storeId: openRows[0].store_id,
      role:    req.user.role,
    });
  } catch (error) {
    if (error.isOperational) throw error;
    if (error.code === 'OOREDOO_LINE_BUSY') throw AppError.conflict(error.message, 'OOREDOO_LINE_BUSY');
    throw AppError.internal('Failed to reach Ooredoo USSD service.');
  }
  res.status(response.status).json(response.data);
});

module.exports = {
  recordSimSale,
  recordStormEntry,
  recordAccessorySale,
  recordBatchSale,
  recordDebt,
  recordDebtRepayment,
  getCustomerDebtBalance,
  getSessionHistory,
  voidTransaction,
  proxyNbservice,
};
