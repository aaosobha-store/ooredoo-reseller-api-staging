'use strict';

const db = require('../config/db');
const AppError = require('../utils/AppError');
const { asyncHandler, sendSuccess, sendCreated } = require('../utils/asyncHandler');
const { audit, auditWithin } = require('../utils/audit');
const { parseId, parsePagination } = require('../utils/validators');
const {
  parseDescription, parseNote, parseSetStatus, buildReviewFilter,
} = require('../utils/customerValidation');

const MAX_PENDING_PER_CASHIER = 5; // per customer, so a cashier can't flood the admin
const LOW_SIM_STOCK_THRESHOLD = 150;

// GET /api/customer-validation/alerts  — admin AND cashier (the payload depends on the role)
//   cashier: customers THEY created that the admin marked invalid + their recent product requests
//            needs_correction = invalid and nothing sent yet · awaiting_admin = invalid and a correction is waiting
//   admin:   pending_corrections / customers_with_pending / unreviewed customers + pending_new_customers + pending_product_requests + low_sim_stock_alerts (< 150 cards)
const getAlerts = asyncHandler(async (req, res) => {
  if (req.user.role === 'admin') {
    const [
      { rows },
      { rows: newCustRows },
      { rows: corrRows },
      { rows: prodReqRows },
      { rows: simStoreRows },
      { rows: simVaultRows },
    ] = await Promise.all([
      db.query(
        `SELECT
           (SELECT COUNT(*) FROM customer_corrections WHERE status = 'pending')::int AS pending_corrections,
           (SELECT COUNT(DISTINCT customer_id) FROM customer_corrections WHERE status = 'pending')::int AS customers_with_pending,
           (SELECT COUNT(*) FROM customers c
             WHERE c.phone_number <> 'LEGACY-UNKNOWN'
               AND NOT EXISTS (SELECT 1 FROM customer_validations v WHERE v.customer_id = c.id))::int AS unreviewed,
           (SELECT COUNT(*) FROM customers c
              JOIN users cu ON cu.id = c.created_by
             WHERE c.phone_number <> 'LEGACY-UNKNOWN'
               AND cu.role = 'cashier'
               AND NOT EXISTS (SELECT 1 FROM customer_validations v WHERE v.customer_id = c.id))::int AS unreviewed_cashier_customers,
           COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'new_client_commission'), 25) AS new_client_commission_rate`
      ),
      db.query(
        `SELECT c.id, c.phone_number, c.first_name, c.last_name, c.address, c.profession,
                c.created_at, c.created_by, cu.full_name AS created_by_name, st.name AS store_name,
                COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'new_client_commission'), 25) AS commission_amount
           FROM customers c
           JOIN users cu ON cu.id = c.created_by
           LEFT JOIN stores st ON st.id = cu.store_id
           LEFT JOIN customer_validations v ON v.customer_id = c.id
          WHERE c.phone_number <> 'LEGACY-UNKNOWN'
            AND cu.role = 'cashier'
            AND v.status IS NULL
          ORDER BY c.created_at DESC NULLS LAST, c.id DESC
          LIMIT 50`
      ),
      db.query(
        `SELECT cc.id, cc.customer_id, cc.description, cc.created_at,
                u.full_name AS submitted_by_name,
                c.first_name, c.last_name, c.phone_number,
                v.review_note
           FROM customer_corrections cc
           JOIN customers c ON c.id = cc.customer_id
           LEFT JOIN users u ON u.id = cc.submitted_by
           LEFT JOIN customer_validations v ON v.customer_id = c.id
          WHERE cc.status = 'pending'
          ORDER BY cc.created_at DESC
          LIMIT 30`
      ),
      db.query(
        `SELECT pr.*, u.full_name AS cashier_name, st.name AS store_name
           FROM cashier_product_requests pr
           LEFT JOIN users u ON u.id = pr.cashier_id
           LEFT JOIN stores st ON st.id = pr.store_id
          WHERE pr.status = 'pending'
          ORDER BY pr.created_at DESC
          LIMIT 30`
      ).catch(() => ({ rows: [] })),
      db.query(
        `SELECT s.id AS store_id, s.name AS store_name, COALESCE(sb.quantity, 0)::int AS quantity
           FROM stores s
           LEFT JOIN sim_balances sb ON sb.owner_type = 'store' AND sb.owner_id = s.id
          WHERE s.is_active = TRUE
          ORDER BY s.id ASC`
      ).catch(() => ({ rows: [] })),
      db.query(
        `SELECT COALESCE(quantity, 0)::int AS quantity
           FROM sim_balances
          WHERE owner_type = 'admin' AND owner_id = 1`
      ).catch(() => ({ rows: [] })),
    ]);

    const adminVaultSims = simVaultRows[0]?.quantity ?? 0;
    const storesTotalSims = simStoreRows.reduce((sum, s) => sum + (Number(s.quantity) || 0), 0);
    const totalPhysicalSims = adminVaultSims + storesTotalSims;

    const lowSimStockAlerts = [];
    for (const s of simStoreRows) {
      if ((Number(s.quantity) || 0) < LOW_SIM_STOCK_THRESHOLD) {
        lowSimStockAlerts.push({
          id: `store-${s.store_id}`,
          scope: 'store',
          store_id: s.store_id,
          name: s.store_name,
          quantity: Number(s.quantity) || 0,
          threshold: LOW_SIM_STOCK_THRESHOLD,
          admin_vault_sims: adminVaultSims,
          total_physical_sims: totalPhysicalSims,
        });
      }
    }
    if (lowSimStockAlerts.length === 0 && totalPhysicalSims < LOW_SIM_STOCK_THRESHOLD) {
      lowSimStockAlerts.push({
        id: 'global-sim-stock',
        scope: 'global',
        store_id: null,
        name: 'Total Physical SIM Stock',
        quantity: totalPhysicalSims,
        threshold: LOW_SIM_STOCK_THRESHOLD,
        admin_vault_sims: adminVaultSims,
        total_physical_sims: totalPhysicalSims,
      });
    }

    return sendSuccess(res, {
      ...rows[0],
      new_client_commission_rate: parseFloat(rows[0]?.new_client_commission_rate) || 25,
      pending_new_customers: newCustRows.map((r) => ({
        ...r,
        commission_amount: parseFloat(r.commission_amount) || 25,
      })),
      pending_corrections_list: corrRows,
      pending_product_requests: prodReqRows,
      low_sim_stock_alerts: lowSimStockAlerts,
      sim_stock_summary: {
        threshold: LOW_SIM_STOCK_THRESHOLD,
        admin_vault_sims: adminVaultSims,
        stores_sims: storesTotalSims,
        total_physical_sims: totalPhysicalSims,
      },
    });
  }

  const [{ rows }, { rows: invalidRows }, { rows: myProdReqs }] = await Promise.all([
    db.query(
      `SELECT
         COUNT(*) FILTER (WHERE NOT EXISTS (
           SELECT 1 FROM customer_corrections cc WHERE cc.customer_id = c.id AND cc.status = 'pending'))::int AS needs_correction,
         COUNT(*) FILTER (WHERE EXISTS (
           SELECT 1 FROM customer_corrections cc WHERE cc.customer_id = c.id AND cc.status = 'pending'))::int AS awaiting_admin
         FROM customers c
         JOIN customer_validations v ON v.customer_id = c.id
        WHERE c.created_by = $1 AND v.status = 'invalid'`,
      [req.user.id]
    ),
    db.query(
      `SELECT c.id, c.phone_number, c.first_name, c.last_name, c.address, c.profession,
              v.review_note, v.reviewed_at, rb.full_name AS reviewed_by_name,
              COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'new_client_commission'), 25) AS commission_amount,
              (SELECT COUNT(*)::int FROM customer_corrections cc WHERE cc.customer_id = c.id AND cc.status = 'pending') AS pending_corrections
         FROM customers c
         JOIN customer_validations v ON v.customer_id = c.id
         LEFT JOIN users rb ON rb.id = v.reviewed_by
        WHERE c.created_by = $1 AND v.status = 'invalid'
        ORDER BY v.reviewed_at DESC NULLS LAST, c.id DESC
        LIMIT 50`,
      [req.user.id]
    ),
    db.query(
      `SELECT pr.*, ru.full_name AS resolved_by_name
         FROM cashier_product_requests pr
         LEFT JOIN users ru ON ru.id = pr.resolved_by
        WHERE pr.cashier_id = $1
          AND pr.created_at >= NOW() - INTERVAL '7 days'
        ORDER BY pr.created_at DESC
        LIMIT 15`,
      [req.user.id]
    ).catch(() => ({ rows: [] })),
  ]);
  sendSuccess(res, {
    ...rows[0],
    invalid_customers: invalidRows.map((r) => ({
      ...r,
      commission_amount: parseFloat(r.commission_amount) || 25,
    })),
    my_product_requests: myProdReqs,
  });
});

// GET /api/customer-validation?q&validation=all|valid|invalid|unreviewed|pending&limit&offset   (admin)
const listForReview = asyncHandler(async (req, res) => {
  const { limit, offset } = parsePagination(req.query);
  const { params, where } = buildReviewFilter(req.query);

  const base = `FROM customers c LEFT JOIN customer_validations v ON v.customer_id = c.id`;

  const [{ rows }, { rows: totalRows }, { rows: countRows }] = await Promise.all([
    db.query(
      `SELECT c.id, c.phone_number, c.first_name, c.last_name, c.address, c.profession,
              c.created_at, c.created_by, cu.full_name AS created_by_name, cu.role AS created_by_role,
              st.name AS store_name,
              COALESCE((SELECT value::numeric FROM payroll_settings WHERE key = 'new_client_commission'), 25) AS commission_amount,
              v.status AS validation_status, v.review_note, v.reviewed_at, rb.full_name AS reviewed_by_name,
              COALESCE((
                SELECT json_agg(json_build_object(
                         'id', cc.id, 'description', cc.description,
                         'submitted_by', u.full_name, 'created_at', cc.created_at
                       ) ORDER BY cc.created_at DESC)
                  FROM customer_corrections cc
                  LEFT JOIN users u ON u.id = cc.submitted_by
                 WHERE cc.customer_id = c.id AND cc.status = 'pending'
              ), '[]'::json) AS pending_corrections
         ${base}
         LEFT JOIN users cu ON cu.id = c.created_by
         LEFT JOIN stores st ON st.id = cu.store_id
         LEFT JOIN users rb ON rb.id = v.reviewed_by
         ${where}
        ORDER BY (v.status IS NULL) DESC,
                 EXISTS (SELECT 1 FROM customer_corrections cp WHERE cp.customer_id = c.id AND cp.status = 'pending') DESC,
                 c.created_at DESC NULLS LAST,
                 c.id DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    ),
    db.query(`SELECT COUNT(*)::int AS total ${base} ${where}`, params),
    // Header counters: always the whole customer base (ignores the search and the filter)
    db.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE v.status = 'valid')::int   AS valid,
              COUNT(*) FILTER (WHERE v.status = 'invalid')::int AS invalid,
              COUNT(*) FILTER (WHERE v.status IS NULL)::int     AS unreviewed,
              (SELECT COUNT(DISTINCT customer_id) FROM customer_corrections WHERE status = 'pending')::int AS customers_with_pending,
              (SELECT COUNT(*) FROM customer_corrections WHERE status = 'pending')::int AS pending_corrections
         ${base}
        WHERE c.phone_number <> 'LEGACY-UNKNOWN'`
    ),
  ]);

  sendSuccess(res, {
    items: rows.map((r) => ({ ...r, commission_amount: parseFloat(r.commission_amount) || 25 })),
    total: totalRows[0].total,
    limit,
    offset,
    counts: countRows[0],
  });
});

// PUT /api/customer-validation/:customerId  { status: 'valid'|'invalid'|'unreviewed', note? }   (admin)
//   valid      → cashier keeps the new customer commission; also closes pending cashier corrections as 'applied'
//   invalid    → deducts the new customer commission from the cashier who created this customer
//   unreviewed → removes the review (back to "not reviewed yet")
const setStatus = asyncHandler(async (req, res) => {
  const customerId = parseId(req.params.customerId, 'customerId');
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const status = parseSetStatus(body.status);
  const note = status === 'invalid' ? parseNote(body.note) : null;

  const closed = await db.withTransaction(async (client) => {
    const { rows } = await client.query(`SELECT id, phone_number FROM customers WHERE id = $1 FOR UPDATE`, [customerId]);
    if (!rows[0] || rows[0].phone_number === 'LEGACY-UNKNOWN') {
      throw AppError.notFound('Customer not found.', 'CUSTOMER_NOT_FOUND');
    }

    let closedCount = 0;
    if (status === 'unreviewed') {
      await client.query(`DELETE FROM customer_validations WHERE customer_id = $1`, [customerId]);
    } else {
      await client.query(
        `INSERT INTO customer_validations (customer_id, status, review_note, reviewed_by, reviewed_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (customer_id) DO UPDATE
           SET status = EXCLUDED.status, review_note = EXCLUDED.review_note,
               reviewed_by = EXCLUDED.reviewed_by, reviewed_at = NOW()`,
        [customerId, status, note, req.user.id]
      );

      if (status === 'valid') {
        const r = await client.query(
          `UPDATE customer_corrections
              SET status = 'applied', resolved_by = $2, resolved_at = NOW()
            WHERE customer_id = $1 AND status = 'pending'`,
          [customerId, req.user.id]
        );
        closedCount = r.rowCount || 0;
      }
    }

    await auditWithin(client, {
      userId: req.user.id,
      action: 'UPDATE',
      table: 'customer_validations',
      recordId: customerId,
      newValues: { status, note, closed_corrections: closedCount },
      description: `Customer #${customerId} marked ${status}`,
      ip: req.clientIp,
    });

    return closedCount;
  });

  sendSuccess(res, { customer_id: customerId, status, closed_corrections: closed }, 200, 'Validation updated.');
});

// POST /api/customer-validation/corrections  { customer_id, description }   (cashier)
const createCorrection = asyncHandler(async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const customerId = parseId(body.customer_id, 'customer_id');
  const description = parseDescription(body.description);

  const { rows } = await db.query(
    `SELECT c.id, c.created_by, v.status,
            (SELECT COUNT(*) FROM customer_corrections cc
              WHERE cc.customer_id = c.id AND cc.status = 'pending' AND cc.submitted_by = $2)::int AS my_pending
       FROM customers c
       LEFT JOIN customer_validations v ON v.customer_id = c.id
      WHERE c.id = $1`,
    [customerId, req.user.id]
  );
  const customer = rows[0];
  if (!customer) throw AppError.notFound('Customer not found.', 'CUSTOMER_NOT_FOUND');
  if (customer.created_by !== req.user.id) {
    throw AppError.forbidden('You can only send corrections for your own customers.', 'NOT_YOUR_CUSTOMER');
  }
  if (customer.status !== 'invalid') {
    throw AppError.conflict('This customer does not need a correction.', 'NOT_INVALID');
  }
  if (customer.my_pending >= MAX_PENDING_PER_CASHIER) {
    throw AppError.conflict('You already sent several corrections for this customer. Please wait for the admin.', 'TOO_MANY_PENDING');
  }

  const { rows: created } = await db.query(
    `INSERT INTO customer_corrections (customer_id, submitted_by, description)
     VALUES ($1, $2, $3)
     RETURNING id, customer_id, description, status, created_at`,
    [customerId, req.user.id, description]
  );

  audit({
    userId: req.user.id, action: 'INSERT', table: 'customer_corrections', recordId: created[0].id,
    newValues: { customer_id: customerId }, description: `Correction sent for customer #${customerId}`, ip: req.clientIp,
  });

  sendCreated(res, created[0], 'Sent to the admin.');
});

// POST /api/customer-validation/corrections/:id/resolve  { action: 'applied'|'dismissed' }   (admin)
const resolveCorrection = asyncHandler(async (req, res) => {
  const id = parseId(req.params.id, 'id');
  const action = req.body && req.body.action;
  if (!['applied', 'dismissed'].includes(action)) {
    throw AppError.badRequest('action must be "applied" or "dismissed".', 'VALIDATION_ERROR');
  }

  const resolved = await db.withTransaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE customer_corrections
          SET status = $1, resolved_by = $2, resolved_at = NOW()
        WHERE id = $3 AND status = 'pending'
        RETURNING id, customer_id, status`,
      [action, req.user.id, id]
    );
    if (!rows[0]) {
      const { rows: exists } = await client.query(`SELECT status FROM customer_corrections WHERE id = $1`, [id]);
      if (!exists[0]) throw AppError.notFound('Correction not found.', 'CORRECTION_NOT_FOUND');
      throw AppError.conflict('This correction was already resolved.', 'ALREADY_RESOLVED');
    }

    // LO-03: When admin marks a correction as 'applied', transition customer_validations status to 'valid'
    if (action === 'applied') {
      await client.query(
        `INSERT INTO customer_validations (customer_id, status, review_note, reviewed_by, reviewed_at)
         VALUES ($1, 'valid', NULL, $2, NOW())
         ON CONFLICT (customer_id) DO UPDATE
           SET status = 'valid',
               review_note = NULL,
               reviewed_by = EXCLUDED.reviewed_by,
               reviewed_at = NOW()`,
        [rows[0].customer_id, req.user.id]
      );
    }

    await auditWithin(client, {
      userId: req.user.id,
      action: 'UPDATE',
      table: 'customer_corrections',
      recordId: id,
      newValues: {
        status: action,
        customer_id: rows[0].customer_id,
        ...(action === 'applied' ? { validation_status: 'valid' } : {}),
      },
      description: `Correction #${id} ${action}`,
      ip: req.clientIp,
    });

    return rows[0];
  });

  sendSuccess(res, resolved, 200, action === 'applied' ? 'Marked as applied.' : 'Dismissed.');
});

module.exports = { getAlerts, listForReview, setStatus, createCorrection, resolveCorrection };
