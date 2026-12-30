'use strict';

const db = require('../config/db');
const AppError = require('../utils/AppError');
const { asyncHandler, sendCreated, sendSuccess } = require('../utils/asyncHandler');
const { audit } = require('../utils/audit');
const { rebuildSessionCollection } = require('../utils/registerLedger');
const { requireFields, parseId, parsePositiveNumber, validateAmount, validateVoidReason } = require('../utils/validators');
const storeAhla = require('../services/storeAhla');
const operations = require('../services/operations');
const inventory = require('../services/inventoryService');

async function getStoreSaleProduct(client, productId, storeId) {
  await client.query('SELECT id FROM products WHERE id=$1 FOR UPDATE', [productId]);
  const { rows: [product] } = await client.query(
    `SELECT p.name AS product_name, sp.price, sp.real_price, sp.commission_amount, pc.name AS category_name
       FROM products p JOIN store_products sp ON sp.product_id=p.id AND sp.store_id=$2
       JOIN product_categories pc ON pc.id=p.category_id
      WHERE p.id=$1 AND p.is_active AND sp.is_active FOR SHARE OF sp`, [productId, storeId]
  );
  if (!product) throw AppError.notFound('Product is not listed for sale at this store.');
  return product;
}

const resolveActiveSession = async (sessionId, cashierId, client = db, storeId = null) => {
  const { rows } = await client.query(`SELECT cs.* FROM cashier_sessions cs WHERE cs.id = $1 AND cs.cashier_id = $2
    AND ($3::int IS NULL OR cs.store_id=$3) FOR UPDATE`, [sessionId, cashierId, storeId]);
  if (!rows[0]) throw AppError.notFound('Session not found.');
  if (rows[0].status !== 'open') throw AppError.conflict('Cannot add sales to a closed session.', 'SESSION_CLOSED');
  return rows[0];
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

  const { skipMinRedeemCheck = false, suppressVisitBonus = false, storeId } = options;
  if (!storeId) throw AppError.badRequest('Select a store for loyalty.', 'STORE_REQUIRED');
  const { rows: sRows } = await client.query('SELECT key, value FROM store_loyalty_settings WHERE store_id=$1', [storeId]);
  const settings = sRows.reduce((acc, row) => ({ ...acc, [row.key]: parseFloat(row.value) }), {});
  const { rows: cRows } = await client.query(`SELECT * FROM customers WHERE id = $1 AND store_id=$2 FOR UPDATE`, [customerId, storeId]);
  const customer = cRows[0];
  if (!customer) throw AppError.notFound('Customer not found in this store.');

  const ptVal = settings.point_to_dzd_value ?? 1;
  const minRedeem = settings.min_points_to_redeem ?? 600;

  let discountValue = 0;
  let actualRedeemed = 0;
  if (requestedPointsToRedeem > 0) {
    if (customer.available_points < requestedPointsToRedeem) throw AppError.badRequest('Customer does not have enough points.');
    if (!skipMinRedeemCheck && customer.available_points < minRedeem) {
      throw AppError.badRequest(`Need at least ${minRedeem} points to spend.`);
    }

    actualRedeemed = requestedPointsToRedeem;
    discountValue = actualRedeemed * ptVal;
    if (discountValue > amountSpent) {
      discountValue = amountSpent;
      actualRedeemed = discountValue / ptVal;
    }

    if (actualRedeemed > 0) {
      await client.query(`UPDATE customers SET available_points = available_points - $1 WHERE id = $2`, [actualRedeemed, customer.id]);
      await client.query(`INSERT INTO loyalty_ledger (customer_id, points, transaction_type, description) VALUES ($1, $2, 'spend', 'Redeemed points')`, [customer.id, -actualRedeemed]);
    }
  }

  // Centralized earning rules from loyalty_settings
  let earned = 0;
  if (type === 'sim') {
    earned = settings.sim_earn_points ?? 100;
  } else if (type === 'accessory') {
    earned = settings.product_earn_points ?? 50;
  } else if (type === 'storm') {
    earned = amountSpent * ((settings.storm_earn_percent ?? 1.0) / 100);
  }

  const ledgerEntries = [];
  if (earned > 0) ledgerEntries.push([earned, 'earn', `Earned from ${type} purchase`]);

  // Returning visit bonus: ONLY triggers on SIM cards and Products (never Storm)
  const isSimOrProduct = type === 'sim' || type === 'accessory';
  const minVisitSpend = settings.visit_bonus_min_spend ?? 500;
  if (!suppressVisitBonus && isSimOrProduct && amountSpent >= minVisitSpend) {
    const { rows: visitRows } = await client.query(
      `SELECT 
         EXISTS (
           SELECT 1 FROM (
             SELECT sold_at FROM session_sim_sales WHERE customer_id = $1 AND is_voided = FALSE
             UNION ALL
             SELECT sold_at FROM session_accessory_sales WHERE customer_id = $1 AND is_voided = FALSE
           ) p
           WHERE date_trunc('month', p.sold_at) = date_trunc('month', NOW())
             AND p.sold_at::date < CURRENT_DATE
         ) AS has_prior_month_visit,
         EXISTS (
           SELECT 1 FROM (
             SELECT sold_at FROM session_sim_sales WHERE customer_id = $1 AND is_voided = FALSE
             UNION ALL
             SELECT sold_at FROM session_accessory_sales WHERE customer_id = $1 AND is_voided = FALSE
           ) p
           WHERE p.sold_at::date = CURRENT_DATE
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

  // One-time referral bonus on first valid purchase
  if (customer.referred_by && !customer.referral_rewarded && amountSpent > 0) {
    const refBonus = settings.referral_bonus_points ?? 25;
    if (refBonus > 0) {
      const referral = await client.query(`UPDATE customers SET available_points = available_points + $1, lifetime_points = lifetime_points + $1 WHERE id = $2 AND store_id=$3`, [refBonus, customer.referred_by, storeId]);
      if (!referral.rowCount) throw AppError.conflict('Referral requires store reconciliation.', 'REFERRAL_RECONCILIATION');
      await client.query(`INSERT INTO loyalty_ledger (customer_id, points, transaction_type, description) VALUES ($1, $2, 'bonus_referral', $3)`, [customer.referred_by, refBonus, `Referral bonus (${customer.first_name} ${customer.last_name})`]);
      await client.query(`UPDATE customers SET referral_rewarded = TRUE WHERE id = $1`, [customer.id]);
    }
  }

  if (earned > 0) {
    await client.query(`UPDATE customers SET available_points = available_points + $1, lifetime_points = lifetime_points + $1 WHERE id = $2`, [earned, customer.id]);
    for (const [pts, tType, desc] of ledgerEntries) {
      await client.query(`INSERT INTO loyalty_ledger (customer_id, points, transaction_type, description) VALUES ($1, $2, $3, $4)`, [customer.id, pts, tType, desc]);
    }
  }

  if (amountSpent > 0) {
    await client.query(`UPDATE customers SET last_purchase_at = NOW() WHERE id = $1`, [customer.id]);
  }

  const { rows: finalCust } = await client.query(`SELECT available_points FROM customers WHERE id = $1`, [customer.id]);
  const newBalance = finalCust[0] ? parseFloat(finalCust[0].available_points) : 0;

  return { discountValue, pointsEarned: earned, pointsRedeemed: actualRedeemed, newBalance };
};

const recordSimSale = asyncHandler(async (req, res) => {
  requireFields(req.body, ['session_id', 'offer_id']);
  const sessionId = parseId(req.body.session_id, 'session_id');
  const offerId = parseId(req.body.offer_id, 'offer_id');
  const appInstalled = req.body.my_ooredoo_app_installed === true || req.body.my_ooredoo_app_installed === 'true';
  const customerId = req.body.customer_id ? parseId(req.body.customer_id, 'customer_id') : null;
  const discountAmount = validateAmount(req.body.discount_amount === undefined ? 0 : req.body.discount_amount, { fieldName: 'discount_amount' });
  const requestedPointsToRedeem = validateAmount(req.body.points_redeemed === undefined ? 0 : req.body.points_redeemed, { fieldName: 'points_redeemed' });

  if (discountAmount < 0) throw AppError.badRequest('Discount cannot be negative.');

  const result = await db.withTransaction(async (client) => {
    const session = await resolveActiveSession(sessionId, req.user.id, client);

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

    const { rows: offerRows } = await client.query(`SELECT name, real_price, selling_price, commission_points, commission_amount, is_active FROM offers WHERE id = $1 FOR SHARE`, [offerId]);
    if (!offerRows[0]) throw AppError.notFound('Offer not found.');

    const offer = offerRows[0];
    const maxDiscountAllowed = Number(offer.selling_price) + Number(offer.commission_points) - Number(offer.real_price);

    if (discountAmount > maxDiscountAllowed) {
      throw AppError.badRequest(`Discount too large! The maximum manual discount allowed is ${maxDiscountAllowed} DA to avoid selling at a loss.`, 'EXCESSIVE_DISCOUNT');
    }

    const baseSellingPrice = offer.selling_price - discountAmount;
    const { discountValue, pointsEarned, pointsRedeemed, newBalance } = customerId
      ? await applyLoyaltyRules(client, customerId, 'sim', baseSellingPrice, requestedPointsToRedeem)
      : { discountValue: 0, pointsEarned: 0, pointsRedeemed: 0, newBalance: 0 };
    const finalPaidCash = baseSellingPrice - discountValue;

    let appCommission = 0;
    if (appInstalled) {
      const { rows: pRows } = await client.query(`SELECT value FROM payroll_settings WHERE key = 'app_install_commission'`);
      appCommission = pRows[0] ? parseFloat(pRows[0].value) || 0 : 0;
    }

    const { rows } = await client.query(
      `INSERT INTO session_sim_sales (session_id, offer_id, customer_id, offer_name_snapshot, real_price_snapshot, selling_price_snapshot, discount_snapshot, commission_points_snapshot, commission_snapshot, loyalty_earned_snapshot, loyalty_redeemed_snapshot, my_ooredoo_app_installed, app_commission_snapshot) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
      [sessionId, offerId, customerId, offer.name, offer.real_price, baseSellingPrice, discountAmount, offer.commission_points, offer.commission_amount, pointsEarned, pointsRedeemed, appInstalled, appCommission]
    );

    const descExtra = pointsRedeemed > 0 ? ' (Loyalty Discount)' : '';

    return {
      ...rows[0],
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

const formatStormNote = (note, amount, isSimSwap) => {
  let clean = note ? String(note).trim() : '';
  if (isSimSwap) {
    if (!clean) clean = 'SIM Swap';
    else if (!/sim\s*swap/i.test(clean)) clean = `[SIM Swap] ${clean}`;
  }
  return clean ? `${clean} (Orig: ${amount})` : `Orig: ${amount}`;
};

const recordStormEntry = asyncHandler(async (req, res) => {
  requireFields(req.body, ['session_id', 'amount']);
  const sessionId = parseId(req.body.session_id, 'session_id');
  const amount = parsePositiveNumber(req.body.amount, 'amount');
  const requestedPointsToRedeem = validateAmount(req.body.points_redeemed === undefined ? 0 : req.body.points_redeemed, { fieldName: 'points_redeemed' });
  const customerId = req.body.customer_id ? parseId(req.body.customer_id, 'customer_id') : null;
  const note = req.body.note ? String(req.body.note).trim().slice(0, 500) : (req.body.phone_number ? req.body.phone_number : null);
  const isPopNumber = req.body.is_pop_number === true || req.body.is_pop_number === 'true';
  const popCycle = isPopNumber ? parseInt(req.body.pop_cycle, 10) : null;
  if (isPopNumber && !customerId) throw AppError.badRequest('A customer phone number is required to flag a POP number.', 'CUSTOMER_REQUIRED');
  if (isPopNumber && ![1, 8, 15, 22].includes(popCycle)) throw AppError.badRequest('Choose a POP cycle (1, 8, 15 or 22).', 'INVALID_POP_CYCLE');

  const clientType = ['regular', 'corporate'].includes(req.body.client_type) ? req.body.client_type : null;
  const custCode = clientType === 'corporate' ? String(req.body.cust_code || '').trim() : null;
  if (req.body.client_type && !clientType) throw AppError.badRequest('client_type must be "regular" or "corporate".', 'INVALID_CLIENT_TYPE');
  if (clientType && !customerId) throw AppError.badRequest('A customer phone number is required to set the client type.', 'CUSTOMER_REQUIRED');
  if (clientType === 'corporate' && !/^[A-Za-z0-9._\-\/]{1,30}$/.test(custCode)) throw AppError.badRequest('Enter the corporate client custcode (letters, digits, - _ . / only, max 30 characters).', 'INVALID_CUST_CODE');

  const discountAmount = validateAmount(req.body.discount_amount === undefined ? 0 : req.body.discount_amount, { fieldName: 'discount_amount' });
  if (discountAmount < 0) throw AppError.badRequest('Discount cannot be negative.');
  const isSimSwap = req.body.is_sim_swap === true || req.body.is_sim_swap === 'true';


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

    let customerName = null;
    if (customerId) {
      const { rows: cRows } = await client.query(`SELECT id, first_name, last_name FROM customers WHERE id = $1`, [customerId]);
      if (!cRows[0]) throw AppError.notFound('Customer not found.');
      customerName = `${cRows[0].first_name} ${cRows[0].last_name}`;
    }

    const baseSellingPrice = amount - discountAmount;
    if (baseSellingPrice < 0) throw AppError.badRequest('Discount cannot exceed the storm amount.');

    const { discountValue, pointsEarned, pointsRedeemed, newBalance } = customerId
      ? await applyLoyaltyRules(client, customerId, 'storm', baseSellingPrice, requestedPointsToRedeem)
      : { discountValue: 0, pointsEarned: 0, pointsRedeemed: 0, newBalance: 0 };

    const { rows } = await client.query(
      `INSERT INTO session_storm_entries (session_id, customer_id, amount, note, loyalty_earned_snapshot, loyalty_redeemed_snapshot, is_pop_number, pop_cycle, client_type, cust_code, is_sim_swap) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [sessionId, customerId, baseSellingPrice, formatStormNote(note, amount, isSimSwap), pointsEarned, pointsRedeemed, isPopNumber, popCycle, clientType, custCode, isSimSwap]
    );

    const finalPaidCash = baseSellingPrice - discountValue;

    if (isPopNumber) {
      await client.query(
        `UPDATE customers
            SET is_pop = TRUE, pop_cycle = $2, pop_marked_at = COALESCE(pop_marked_at, NOW())
          WHERE id = $1`,
        [customerId, popCycle]
      );
    }

    if (clientType) {
      await client.query(
        `UPDATE customers SET client_type = $2, cust_code = $3 WHERE id = $1`,
        [customerId, clientType, custCode]
      );
    }

    const baseDesc = rows[0].note || 'Storm / Bundle';
    const descExtra = pointsRedeemed > 0 ? ' (Loyalty Discount)' : '';

    return {
      ...rows[0],
      type: 'storm',
      description: baseDesc + descExtra,
      created_at: rows[0].entered_at,
      amount: finalPaidCash,
      ...(customerName ? { customer_name: customerName } : {}),
      points_earned: pointsEarned,
      points_redeemed: pointsRedeemed,
      new_points_balance: newBalance,
    };
  });

  sendCreated(res, result, 'Storm entry recorded.');
});

const recordAccessorySale = asyncHandler(async (req, res) => {
  requireFields(req.body, ['session_id', 'product_id']);
  const sessionId = parseId(req.body.session_id, 'session_id');
  const productId = parseId(req.body.product_id, 'product_id');
  const customerId = req.body.customer_id ? parseId(req.body.customer_id, 'customer_id') : null;
  const requestedPointsToRedeem = validateAmount(req.body.points_redeemed === undefined ? 0 : req.body.points_redeemed, { fieldName: 'points_redeemed' });

  const discountAmount = validateAmount(req.body.discount_amount === undefined ? 0 : req.body.discount_amount, { fieldName: 'discount_amount' });
  if (discountAmount < 0) throw AppError.badRequest('Discount cannot be negative.');

  const result = await db.withTransaction(async (client) => {
    await resolveActiveSession(sessionId, req.user.id, client);
    const { rows: storeRows } = await client.query('SELECT store_id FROM cashier_sessions WHERE id = $1', [sessionId]);
    const storeId = storeRows[0].store_id;

    let customerName = null;
    if (customerId) {
      const { rows: cRows } = await client.query(`SELECT id, first_name, last_name FROM customers WHERE id = $1`, [customerId]);
      if (!cRows[0]) throw AppError.notFound('Customer not found.');
      customerName = `${cRows[0].first_name} ${cRows[0].last_name}`;
    }

    const product = await getStoreSaleProduct(client, productId, storeId);
    const maxDiscountAllowed = Number(product.price) - Number(product.real_price);

    if (discountAmount > maxDiscountAllowed) {
      throw AppError.badRequest(`Discount too large! The maximum manual discount allowed is ${maxDiscountAllowed} DA to avoid selling at a loss.`, 'EXCESSIVE_DISCOUNT');
    }

    const baseSellingPrice = product.price - discountAmount;
    const stockPlan = await inventory.prepareSaleStock(client, { productId, storeId, serialId: req.body.serial_id, serialCode: req.body.serial_code });

    const { discountValue, pointsEarned, pointsRedeemed, newBalance } = customerId
      ? await applyLoyaltyRules(client, customerId, 'accessory', baseSellingPrice, requestedPointsToRedeem)
      : { discountValue: 0, pointsEarned: 0, pointsRedeemed: 0, newBalance: 0 };

    const { rows } = await client.query(
      `INSERT INTO session_accessory_sales (session_id, product_id, customer_id, product_name_snapshot, category_name_snapshot, price_snapshot, real_price_snapshot, commission_snapshot, loyalty_earned_snapshot, loyalty_redeemed_snapshot, serial_id, unit_cost_snapshot) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
      [sessionId, productId, customerId, product.product_name, product.category_name, baseSellingPrice, product.real_price, product.commission_amount, pointsEarned, pointsRedeemed, stockPlan.serial ? stockPlan.serial.id : null, (stockPlan.unitCostT4 / 10000).toFixed(4)]
    );

    await inventory.commitSaleStock(client, { saleId: rows[0].id, product: stockPlan.product, serial: stockPlan.serial, storeId, unitCostT4: stockPlan.unitCostT4, userId: req.user.id });

    const finalPaidCash = baseSellingPrice - discountValue;
    const descExtra = pointsRedeemed > 0 ? ' (Loyalty Discount)' : '';

    return {
      ...rows[0],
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

/**
 * POST /api/sales/batch
 * Records a multi-item purchase (any combination of SIM cards, Storm/Bundles, and Products/Phones)
 * for a single client within one atomic PostgreSQL transaction and returns a unified receipt payload.
 */
const recordBatchSale = asyncHandler(async (req, res) => {
  requireFields(req.body, ['session_id', 'items']);
  const sessionId = parseId(req.body.session_id, 'session_id');
  const rawItems = req.body.items;

  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw AppError.badRequest('At least one item is required in items[].', 'VALIDATION_ERROR');
  }
  if (rawItems.length > 50) {
    throw AppError.badRequest('Cannot process more than 50 items in a single checkout.', 'VALIDATION_ERROR');
  }

  const customerId = req.body.customer_id ? parseId(req.body.customer_id, 'customer_id') : null;
  const totalRequestedPoints = validateAmount(req.body.points_redeemed === undefined ? 0 : req.body.points_redeemed, { fieldName: 'points_redeemed' });
  if ((customerId || totalRequestedPoints) && !req.user.storeId) {
    throw AppError.badRequest('Select the checkout store for customer-linked sales.', 'STORE_REQUIRED');
  }
  if (totalRequestedPoints && !customerId) throw AppError.badRequest('Select a customer to redeem points.');


  const result = await db.withTransaction(async (client) => {
    const operation = await operations.claim(client, req, 'batch');
    if (operation.replay) return operation.replay;
    const session = await resolveActiveSession(sessionId, req.user.id, client, req.user.storeId);
    const storeId = session.store_id;
    await require('../services/pendingRecharges').consume(client, req, session, rawItems);

    const { rows: sRows } = await client.query('SELECT key, value FROM store_loyalty_settings WHERE store_id=$1', [storeId]);
    const loyaltySettings = sRows.reduce((acc, row) => ({ ...acc, [row.key]: parseFloat(row.value) }), {});
    const ptVal = loyaltySettings.point_to_dzd_value ?? 1;
    const minRedeem = loyaltySettings.min_points_to_redeem ?? 600;
    const minVisitSpend = loyaltySettings.visit_bonus_min_spend ?? 500;
    const visitBonusPoints = loyaltySettings.visit_bonus_points ?? 25;

    let customer = null;
    let customerName = null;
    let hadPriorMonthVisit = false;
    let alreadyVisitedToday = false;

    if (customerId) {
      const { rows: cRows } = await client.query(`SELECT * FROM customers WHERE id = $1 AND store_id=$2 FOR UPDATE`, [customerId, storeId]);
      if (!cRows[0]) throw AppError.notFound('Customer not found.');
      customer = cRows[0];
      customerName = `${customer.first_name} ${customer.last_name}`;

      if (totalRequestedPoints > 0) {
        if (parseFloat(customer.available_points || 0) < totalRequestedPoints) {
          throw AppError.badRequest('Customer does not have enough points.');
        }
        if (parseFloat(customer.available_points || 0) < minRedeem) {
          throw AppError.badRequest(`Need at least ${minRedeem} points to spend.`);
        }
      }

      const { rows: visitRows } = await client.query(
        `SELECT date_trunc('month',last_qualifying_visit_at)=date_trunc('month',now())
                  AND last_qualifying_visit_at::date < current_date AS has_prior_month_visit,
                last_qualifying_visit_at::date=current_date AS already_visited_today
           FROM customers WHERE id=$1 AND store_id=$2`, [customer.id,storeId]);
      hadPriorMonthVisit = Boolean(visitRows[0]?.has_prior_month_visit);
      alreadyVisitedToday = Boolean(visitRows[0]?.already_visited_today);
    }

    let remainingPointsToRedeem = totalRequestedPoints;
    const recordedItems = [];
    let totalSubtotal = 0;
    let totalManualDiscount = 0;
    let totalLoyaltyDiscount = 0;
    let totalPaidCash = 0;
    let totalPointsEarned = 0;
    let totalPointsRedeemed = 0;
    let simAndProductSpend = 0;
    let firstSimOrAccessoryRecord = null;
    let newBalance = customer ? parseFloat(customer.available_points || 0) : 0;

    for (let idx = 0; idx < rawItems.length; idx++) {
      const item = rawItems[idx];
      const itemType = item && item.type;

      if (!['sim', 'storm', 'accessory'].includes(itemType)) {
        throw AppError.badRequest(`items[${idx}].type must be "sim", "storm", or "accessory".`, 'VALIDATION_ERROR');
      }

      const discountAmount = validateAmount(item.discount_amount === undefined ? 0 : item.discount_amount, { fieldName: 'discount_amount' });
      if (discountAmount < 0 || Number.isNaN(discountAmount)) {
        throw AppError.badRequest('Discount cannot be negative.');
      }

      if (itemType === 'sim') {
        const offerId = parseId(item.offer_id, `items[${idx}].offer_id`);
        const appInstalled = item.my_ooredoo_app_installed === true || item.my_ooredoo_app_installed === 'true';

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

        const { rows: offerRows } = await client.query(
          `SELECT name, real_price, selling_price, commission_points, commission_amount, is_active FROM offers WHERE id = $1 FOR SHARE`,
          [offerId]
        );
        if (!offerRows[0]) throw AppError.notFound('Offer not found.');
        const offer = offerRows[0];

        const maxDiscountAllowed = Number(offer.selling_price) + Number(offer.commission_points) - Number(offer.real_price);
        if (discountAmount > maxDiscountAllowed) {
          throw AppError.badRequest(
            `Discount too large on "${offer.name}"! Maximum manual discount allowed is ${maxDiscountAllowed} DA.`,
            'EXCESSIVE_DISCOUNT'
          );
        }

        const originalPrice = Number(offer.selling_price);
        const baseSellingPrice = originalPrice - discountAmount;
        const maxPtsForLine = ptVal > 0 ? baseSellingPrice / ptVal : 0;
        const ptsForLine = customerId ? Math.min(remainingPointsToRedeem, maxPtsForLine) : 0;

        const loyaltyRes = customerId
          ? await applyLoyaltyRules(client, customerId, 'sim', baseSellingPrice, ptsForLine, {
              storeId,
              skipMinRedeemCheck: true,
              suppressVisitBonus: true,
            })
          : { discountValue: 0, pointsEarned: 0, pointsRedeemed: 0, newBalance: 0 };

        remainingPointsToRedeem = Math.max(0, remainingPointsToRedeem - loyaltyRes.pointsRedeemed);
        const finalPaidCash = baseSellingPrice - loyaltyRes.discountValue;

        let appCommission = 0;
        if (appInstalled) {
          const { rows: pRows } = await client.query(`SELECT value FROM payroll_settings WHERE key = 'app_install_commission'`);
          appCommission = pRows[0] ? parseFloat(pRows[0].value) || 0 : 0;
        }

        const { rows } = await client.query(
          `INSERT INTO session_sim_sales (session_id, offer_id, customer_id, offer_name_snapshot, real_price_snapshot, selling_price_snapshot, discount_snapshot, commission_points_snapshot, commission_snapshot, loyalty_earned_snapshot, loyalty_redeemed_snapshot, my_ooredoo_app_installed, app_commission_snapshot) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
          [
            sessionId,
            offerId,
            customerId,
            offer.name,
            offer.real_price,
            baseSellingPrice,
            discountAmount,
            offer.commission_points,
            offer.commission_amount,
            loyaltyRes.pointsEarned,
            loyaltyRes.pointsRedeemed,
            appInstalled,
            appCommission,
          ]
        );

        const descExtra = loyaltyRes.pointsRedeemed > 0 ? ' (Loyalty Discount)' : '';
        const itemRecord = {
          ...rows[0],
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
        if (!firstSimOrAccessoryRecord) firstSimOrAccessoryRecord = { table: 'session_sim_sales', id: rows[0].id, index: recordedItems.length - 1 };

        totalSubtotal += originalPrice;
        totalManualDiscount += discountAmount;
        totalLoyaltyDiscount += loyaltyRes.discountValue;
        totalPaidCash += finalPaidCash;
        totalPointsEarned += loyaltyRes.pointsEarned;
        totalPointsRedeemed += loyaltyRes.pointsRedeemed;
        simAndProductSpend += baseSellingPrice;
        newBalance = loyaltyRes.newBalance;
      } else if (itemType === 'storm') {
        const amount = parsePositiveNumber(item.amount, `items[${idx}].amount`);
        const note = item.note ? String(item.note).trim().slice(0, 500) : (item.phone_number ? String(item.phone_number).trim() : null);
        const isPopNumber = item.is_pop_number === true || item.is_pop_number === 'true';
        const popCycle = isPopNumber ? parseInt(item.pop_cycle, 10) : null;

        if (isPopNumber && !customerId) {
          throw AppError.badRequest('A customer phone number is required to flag a POP number.', 'CUSTOMER_REQUIRED');
        }
        if (isPopNumber && ![1, 8, 15, 22].includes(popCycle)) {
          throw AppError.badRequest('Choose a POP cycle (1, 8, 15 or 22).', 'INVALID_POP_CYCLE');
        }

        const clientType = ['regular', 'corporate'].includes(item.client_type) ? item.client_type : null;
        const custCode = clientType === 'corporate' ? String(item.cust_code || '').trim() : null;
        if (item.client_type && !clientType) {
          throw AppError.badRequest('client_type must be "regular" or "corporate".', 'INVALID_CLIENT_TYPE');
        }
        if (clientType && !customerId) {
          throw AppError.badRequest('A customer phone number is required to set the client type.', 'CUSTOMER_REQUIRED');
        }
        if (clientType === 'corporate' && !/^[A-Za-z0-9._\-\/]{1,30}$/.test(custCode)) {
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

        const baseSellingPrice = amount - discountAmount;
        if (baseSellingPrice < 0) {
          throw AppError.badRequest('Discount cannot exceed the storm amount.');
        }

        const maxPtsForLine = ptVal > 0 ? baseSellingPrice / ptVal : 0;
        const ptsForLine = customerId ? Math.min(remainingPointsToRedeem, maxPtsForLine) : 0;

        const loyaltyRes = customerId
          ? await applyLoyaltyRules(client, customerId, 'storm', baseSellingPrice, ptsForLine, {
              storeId,
              skipMinRedeemCheck: true,
              suppressVisitBonus: true,
            })
          : { discountValue: 0, pointsEarned: 0, pointsRedeemed: 0, newBalance: 0 };

        remainingPointsToRedeem = Math.max(0, remainingPointsToRedeem - loyaltyRes.pointsRedeemed);
        const finalPaidCash = baseSellingPrice - loyaltyRes.discountValue;

        const { rows } = await client.query(
          `INSERT INTO session_storm_entries (session_id, customer_id, amount, note, loyalty_earned_snapshot, loyalty_redeemed_snapshot, is_pop_number, pop_cycle, client_type, cust_code, is_sim_swap) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
          [
            sessionId,
            customerId,
            baseSellingPrice,
            formatStormNote(note, amount, isSimSwap),
            loyaltyRes.pointsEarned,
            loyaltyRes.pointsRedeemed,
            isPopNumber,
            popCycle,
            clientType,
            custCode,
            isSimSwap,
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

        if (clientType && customerId) {
          await client.query(
            `UPDATE customers SET client_type = $2, cust_code = $3 WHERE id = $1`,
            [customerId, clientType, custCode]
          );
        }

        const baseDesc = rows[0].note || 'Storm / Bundle';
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

        totalSubtotal += amount;
        totalManualDiscount += discountAmount;
        totalLoyaltyDiscount += loyaltyRes.discountValue;
        totalPaidCash += finalPaidCash;
        totalPointsEarned += loyaltyRes.pointsEarned;
        totalPointsRedeemed += loyaltyRes.pointsRedeemed;
        newBalance = loyaltyRes.newBalance;
      } else if (itemType === 'accessory') {
        const productId = parseId(item.product_id, `items[${idx}].product_id`);
        const product = await getStoreSaleProduct(client, productId, storeId);
        const maxDiscountAllowed = Number(product.price) - Number(product.real_price);
        if (discountAmount > maxDiscountAllowed) {
          throw AppError.badRequest(
            `Discount too large on "${product.product_name}"! Maximum manual discount allowed is ${maxDiscountAllowed} DA.`,
            'EXCESSIVE_DISCOUNT'
          );
        }

        const originalPrice = Number(product.price);
        const baseSellingPrice = originalPrice - discountAmount;
        const stockPlan = await inventory.prepareSaleStock(client, {
          productId,
          storeId,
          serialId: item.serial_id,
          serialCode: item.serial_code,
        });

        const maxPtsForLine = ptVal > 0 ? baseSellingPrice / ptVal : 0;
        const ptsForLine = customerId ? Math.min(remainingPointsToRedeem, maxPtsForLine) : 0;

        const loyaltyRes = customerId
          ? await applyLoyaltyRules(client, customerId, 'accessory', baseSellingPrice, ptsForLine, {
              storeId,
              skipMinRedeemCheck: true,
              suppressVisitBonus: true,
            })
          : { discountValue: 0, pointsEarned: 0, pointsRedeemed: 0, newBalance: 0 };

        remainingPointsToRedeem = Math.max(0, remainingPointsToRedeem - loyaltyRes.pointsRedeemed);
        const finalPaidCash = baseSellingPrice - loyaltyRes.discountValue;

        const { rows } = await client.query(
          `INSERT INTO session_accessory_sales (session_id, product_id, customer_id, product_name_snapshot, category_name_snapshot, price_snapshot, real_price_snapshot, commission_snapshot, loyalty_earned_snapshot, loyalty_redeemed_snapshot, serial_id, unit_cost_snapshot) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
          [
            sessionId,
            productId,
            customerId,
            product.product_name,
            product.category_name,
            baseSellingPrice,
            product.real_price,
            product.commission_amount,
            loyaltyRes.pointsEarned,
            loyaltyRes.pointsRedeemed,
            stockPlan.serial ? stockPlan.serial.id : null,
            (stockPlan.unitCostT4 / 10000).toFixed(4),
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

        const descExtra = loyaltyRes.pointsRedeemed > 0 ? ' (Loyalty Discount)' : '';
        const serialLabel = stockPlan.serial ? ` [${stockPlan.serial.imei_1 || stockPlan.serial.serial_number}]` : '';
        recordedItems.push({
          ...rows[0],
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

        totalSubtotal += originalPrice;
        totalManualDiscount += discountAmount;
        totalLoyaltyDiscount += loyaltyRes.discountValue;
        totalPaidCash += finalPaidCash;
        totalPointsEarned += loyaltyRes.pointsEarned;
        totalPointsRedeemed += loyaltyRes.pointsRedeemed;
        simAndProductSpend += baseSellingPrice;
        newBalance = loyaltyRes.newBalance;
      }
    }

    if (customerId && firstSimOrAccessoryRecord) {
      await client.query('UPDATE customers SET last_qualifying_visit_at=now() WHERE id=$1 AND store_id=$2', [customerId,storeId]);
    }
    // Apply same-month returning visit bonus once across the combined SIM + Product spend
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
        `INSERT INTO loyalty_ledger (customer_id, points, transaction_type, description) VALUES ($1, $2, 'bonus_visit', 'Same month returning visit bonus')`,
        [customerId, visitBonusPoints]
      );
      await client.query(
        `UPDATE ${firstSimOrAccessoryRecord.table} SET loyalty_earned_snapshot = COALESCE(loyalty_earned_snapshot, 0) + $1 WHERE id = $2`,
        [visitBonusPoints, firstSimOrAccessoryRecord.id]
      );
      recordedItems[firstSimOrAccessoryRecord.index].points_earned += visitBonusPoints;
      totalPointsEarned += visitBonusPoints;
      newBalance += visitBonusPoints;
    }

    const firstId = recordedItems[0]?.id || Math.floor(Math.random() * 10000);
    const ticketId = recordedItems.length > 1 ? `${firstId}-${recordedItems.length}` : String(firstId);

    return operations.finish(client, operation, {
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
      subtotal: totalSubtotal,
      discount_total: totalManualDiscount,
      loyalty_discount_total: totalLoyaltyDiscount,
      amount: totalPaidCash,
      ...(customerName ? { customer_name: customerName } : {}),
      ...(customer?.phone_number ? { customer_phone: customer.phone_number } : {}),
      points_earned: totalPointsEarned,
      points_redeemed: totalPointsRedeemed,
      new_points_balance: newBalance,
    });
  });

  sendCreated(res, result, 'Batch sale recorded successfully.');
});

const recordDebt = asyncHandler(async (req, res) => {
  requireFields(req.body, ['session_id', 'amount']);
  const sessionId = parseId(req.body.session_id, 'session_id');
  const rawCustomerId = req.body.customer_id;
  const rawPhoneNumber = req.body.phone_number;

  if (!rawCustomerId && !rawPhoneNumber) throw AppError.badRequest('A linked customer is required for every debt.', 'CUSTOMER_REQUIRED');
  const amount = validateAmount(req.body.amount, { min: 0.01, max: 9999999999.99, decimals_allowed: 2, fieldName: 'amount' });
  const description = req.body.description ? String(req.body.description).trim().slice(0, 1000) : null;

  const result = await operations.transact(req, 'debt', async (client) => {
    const session = await resolveActiveSession(sessionId, req.user.id, client);
    let customer = null;
    if (rawCustomerId) {
      const { rows } = await client.query(`SELECT id, first_name, last_name FROM customers WHERE id = $1`, [parseId(rawCustomerId, 'customer_id')]);
      customer = rows[0] || null;
    } else {
      const { rows } = await client.query(`SELECT id, first_name, last_name FROM customers WHERE phone_number = $1`, [rawPhoneNumber.trim()]);
      customer = rows[0] || null;
    }
    if (!customer) throw AppError.notFound('Customer not found.', 'CUSTOMER_NOT_FOUND');

    const { rows: insertRows } = await client.query(`INSERT INTO session_debts (session_id, customer_id, amount, description) VALUES ($1, $2, $3, $4) RETURNING *`, [session.id, customer.id, amount, description]);
    return { ...insertRows[0], type: 'debt', description: insertRows[0].description || 'Client Debt', created_at: insertRows[0].entered_at, customer_name: `${customer.first_name} ${customer.last_name}` };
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
  const totalDebt = parseFloat(rows[0].total_debt);
  const totalRepaid = parseFloat(rows[0].total_repaid);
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
  const sessionId = parseId(req.body.session_id, 'session_id');
  const customerId = parseId(req.body.customer_id, 'customer_id');
  const amount = validateAmount(req.body.amount, { min: 0.01, max: 9999999999.99, decimals_allowed: 2, fieldName: 'amount' });
  const description = req.body.description ? String(req.body.description).trim().slice(0, 1000) : null;

  const result = await operations.transact(req, 'debt-repayment', async (client) => {
    const session = await resolveActiveSession(sessionId, req.user.id, client);

    const { rows: cRows } = await client.query(
      `SELECT id, first_name, last_name FROM customers WHERE id = $1 FOR UPDATE`, [customerId]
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
    return {
      ...rows[0], type: 'debt_repayment',
      description: rows[0].description || 'Debt Repayment',
      created_at: rows[0].entered_at,
      customer_name: `${cRows[0].first_name} ${cRows[0].last_name}`,
      remaining_debt: Math.round((outstanding - Number(amount)) * 100) / 100,
    };
  });

  audit({ userId: req.user.id, action: 'DEBT_REPAYMENT', table: 'session_debt_repayments', recordId: result.id, newValues: { customer_id: customerId, amount, session_id: sessionId }, ip: req.clientIp });
  sendCreated(res, result, 'Debt repayment recorded.');
});

const getSessionHistory = asyncHandler(async (req, res) => {
  const sessionId = parseId(req.params.sessionId);
  if (req.user.storeId) {
    const { rows } = await db.query(
      'SELECT id FROM cashier_sessions WHERE id=$1 AND store_id=$2 AND ($3 OR cashier_id=$4)',
      [sessionId, req.user.storeId, req.user.role === 'admin', req.user.id]
    );
    if (!rows.length) throw AppError.notFound('Session not found.');
  }

  const { rows: sRows } = await db.query("SELECT value FROM loyalty_settings WHERE key = 'point_to_dzd_value'");
  const ptVal = sRows[0] ? parseFloat(sRows[0].value) : 1;

  const { rows } = await db.query(`
    SELECT 'sim' as type, s.id, 
           s.offer_name_snapshot as description, 
           (s.selling_price_snapshot - (COALESCE(s.loyalty_redeemed_snapshot, 0) * $2)) as amount,
           COALESCE(s.loyalty_earned_snapshot, 0) as points_earned,
           COALESCE(s.loyalty_redeemed_snapshot, 0) as points_redeemed, 
           s.sold_at AS created_at, s.is_voided, NULL::timestamptz AS returned_at,
           s.customer_id,
           CASE WHEN c.id IS NOT NULL THEN (c.first_name || ' ' || c.last_name) ELSE NULL END AS customer_name,
           c.phone_number AS customer_phone,
           COALESCE(c.available_points, 0) AS new_points_balance
    FROM session_sim_sales s
    LEFT JOIN customers c ON c.id = s.customer_id
    WHERE s.session_id = $1
    
    UNION ALL 
    
    SELECT 'storm' as type, e.id, 
           COALESCE(e.note, 'Storm / Bundle') as description, 
           (e.amount - (COALESCE(e.loyalty_redeemed_snapshot, 0) * $2)) as amount,
           COALESCE(e.loyalty_earned_snapshot, 0) as points_earned,
           COALESCE(e.loyalty_redeemed_snapshot, 0) as points_redeemed, 
           e.entered_at AS created_at, e.is_voided, NULL::timestamptz AS returned_at,
           e.customer_id,
           CASE WHEN c.id IS NOT NULL THEN (c.first_name || ' ' || c.last_name) ELSE NULL END AS customer_name,
           c.phone_number AS customer_phone,
           COALESCE(c.available_points, 0) AS new_points_balance
    FROM session_storm_entries e
    LEFT JOIN customers c ON c.id = e.customer_id
    WHERE e.session_id = $1
    
    UNION ALL 
    
    SELECT 'accessory' as type, a.id, 
           a.product_name_snapshot as description, 
           (a.price_snapshot - (COALESCE(a.loyalty_redeemed_snapshot, 0) * $2)) as amount,
           COALESCE(a.loyalty_earned_snapshot, 0) as points_earned,
           COALESCE(a.loyalty_redeemed_snapshot, 0) as points_redeemed, 
           a.sold_at AS created_at, a.is_voided, a.returned_at,
           a.customer_id,
           CASE WHEN c.id IS NOT NULL THEN (c.first_name || ' ' || c.last_name) ELSE NULL END AS customer_name,
           c.phone_number AS customer_phone,
           COALESCE(c.available_points, 0) AS new_points_balance
    FROM session_accessory_sales a
    LEFT JOIN customers c ON c.id = a.customer_id
    WHERE a.session_id = $1
    
    UNION ALL 
    
    SELECT 'debt' as type, d.id, COALESCE(d.description, 'Client Debt') as description, d.amount, 0 as points_earned, 0 as points_redeemed, d.entered_at AS created_at, d.is_voided, NULL::timestamptz AS returned_at,
           d.customer_id,
           CASE WHEN c.id IS NOT NULL THEN (c.first_name || ' ' || c.last_name) ELSE NULL END AS customer_name,
           c.phone_number AS customer_phone,
           COALESCE(c.available_points, 0) AS new_points_balance
    FROM session_debts d
    LEFT JOIN customers c ON c.id = d.customer_id
    WHERE d.session_id = $1

    UNION ALL

    SELECT 'debt_repayment' as type, r.id, COALESCE(r.description, 'Debt Repayment') as description, r.amount, 0 as points_earned, 0 as points_redeemed, r.entered_at AS created_at, r.is_voided, NULL::timestamptz AS returned_at,
           r.customer_id,
           CASE WHEN c.id IS NOT NULL THEN (c.first_name || ' ' || c.last_name) ELSE NULL END AS customer_name,
           c.phone_number AS customer_phone,
           COALESCE(c.available_points, 0) AS new_points_balance
    FROM session_debt_repayments r
    LEFT JOIN customers c ON c.id = r.customer_id
    WHERE r.session_id = $1
    ORDER BY created_at DESC
  `, [sessionId, ptVal]);
  if (req.user.storeId) {
    for (const row of rows) {
      delete row.customer_id;
      delete row.customer_name;
      delete row.customer_phone;
      delete row.new_points_balance;
    }
  }
  res.json({ success: true, data: rows });
});

const voidTransaction = asyncHandler(async (req, res) => {
  const { type, id } = req.params;
  const tableMap = { sim: 'session_sim_sales', storm: 'session_storm_entries', accessory: 'session_accessory_sales', debt: 'session_debts', debt_repayment: 'session_debt_repayments' };
  const table = tableMap[type];
  if (!table) throw AppError.badRequest('Invalid transaction type.', 'VALIDATION_ERROR');
  const transactionId = parseId(id, 'id');
  const reason = validateVoidReason(req.body && req.body.reason);


  await db.withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT t.*, cs.cashier_id, cs.store_id, cs.status AS session_status
       FROM ${table} t 
       JOIN cashier_sessions cs ON cs.id = t.session_id 
       JOIN users u ON u.id = cs.cashier_id 
       WHERE t.id = $1 FOR UPDATE`,
      [transactionId]
    );
    const row = rows[0];
    if (!row) throw AppError.notFound('Transaction not found.');
    if ((req.user.storeId && row.store_id !== req.user.storeId) ||
        (req.user.role !== 'admin' && (row.cashier_id !== req.user.id || row.session_status !== 'open'))) {
      throw AppError.forbidden('Only your own open shift can be changed.');
    }
    if (row.is_voided) throw AppError.conflict('Transaction is already voided.', 'ALREADY_VOIDED');

    await client.query(`UPDATE ${table} SET is_voided = TRUE, voided_at = NOW(), voided_by = $1, void_reason = $2 WHERE id = $3`, [req.user.id, reason, transactionId]);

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
      const earned = parseFloat(row.loyalty_earned_snapshot || 0);
      const redeemed = parseFloat(row.loyalty_redeemed_snapshot || 0);
      if (earned > 0 || redeemed > 0) {
        await client.query(`UPDATE customers SET available_points = GREATEST(available_points - $1 + $2, 0) WHERE id = $3`, [earned, redeemed, row.customer_id]);
        if (earned > 0) {
          await client.query(`UPDATE customers SET lifetime_points = GREATEST(lifetime_points - $1, 0) WHERE id = $2`, [earned, row.customer_id]);
        }
        await client.query(`INSERT INTO loyalty_ledger (customer_id, points, transaction_type, description) VALUES ($1, $2, 'void_reversal', 'Reversal for voided transaction')`, [row.customer_id, redeemed - earned]);
      }

      // If this customer was referred and now has 0 active purchases left, claw back the referral bonus
      const { rows: custRows } = await client.query(`SELECT id, first_name, last_name, referred_by, referral_rewarded FROM customers WHERE id = $1 FOR UPDATE`, [row.customer_id]);
      const cust = custRows[0];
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
          const refBonus = refRows[0] ? parseFloat(refRows[0].value) : 25;
          await client.query(
            `UPDATE customers SET available_points = GREATEST(available_points - $1, 0), lifetime_points = GREATEST(lifetime_points - $1, 0) WHERE id = $2`,
            [refBonus, cust.referred_by]
          );
          await client.query(
            `INSERT INTO loyalty_ledger (customer_id, points, transaction_type, description) VALUES ($1, $2, 'referral_reversal', $3)`,
            [cust.referred_by, -refBonus, `Referral bonus reversed (voided purchase for ${cust.first_name} ${cust.last_name})`]
          );
          await client.query(`UPDATE customers SET referral_rewarded = FALSE WHERE id = $1`, [cust.id]);
        }
      }
    }
    await rebuildSessionCollection(client, row.session_id);
    await client.query(
      `INSERT INTO audit_logs(user_id, action, table_name, record_id, new_values, ip_address)
       VALUES ($1,'VOID',$2,$3,$4::jsonb,$5::inet)`,
      [req.user.id, table, transactionId, JSON.stringify({is_voided:true,reason,session_id:row.session_id}), req.clientIp || null]);
  });

  sendSuccess(res, null, 200, 'Transaction voided.');
});

const proxyNbservice = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const dispatch = await storeAhla.prepare(req.user, req.body, req.get('Idempotency-Key'));
  req.operationSessionId = dispatch.sessionId;
  const operation = await db.withTransaction(client => operations.claim(client, req, 'ussd'));
  if (operation?.replay) return res.status(operation.replay.status).json(operation.replay.data);
  let response;
  try {
    response = await dispatch();
  } catch (error) {
    if (error.isOperational) {
      // Validation and line ownership failed before a provider call.
      await db.query('DELETE FROM pos_operations WHERE cashier_id=$1 AND operation_id=$2', operation.ids);
      throw error;
    }
    throw AppError.conflict('Provider confirmation pending.', 'OPERATION_PENDING');
  }
  const { status, data } = response;
  if (status >= 500) throw AppError.conflict('Provider confirmation pending.', 'OPERATION_PENDING');
  await operations.finish(db, operation, { status, data });
  res.status(status).json(data);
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
