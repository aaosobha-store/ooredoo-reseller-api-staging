'use strict';

// Sentry must be initialised before any other module that we want to instrument.
const Sentry    = require('./config/sentry');
const express   = require('express');
const cors      = require('cors');
const helmet    = require('helmet');
const rateLimit = require('express-rate-limit');
const pinoHttp  = require('pino-http');
const env       = require('./config/env');
const { pool, healthCheck } = require('./config/db');
const { errorHandler, notFoundHandler } = require('./middleware/errorHandler');
const logger    = require('./utils/logger');

// Route imports
const authRoutes               = require('./routes/authRoutes');
const usersRoutes              = require('./routes/usersRoutes');
const offersRoutes             = require('./routes/offersRoutes');
const productsRoutes           = require('./routes/productsRoutes');
const sessionsRoutes           = require('./routes/sessionsRoutes');
const salesRoutes              = require('./routes/salesRoutes');
const reportsRoutes            = require('./routes/reportsRoutes');
const financesRoutes           = require('./routes/financesRoutes');
const stockRoutes              = require('./routes/stockRoutes');
const customersRoutes          = require('./routes/customersRoutes');
const advancesRoutes           = require('./routes/advancesRoutes');
const expensesRoutes           = require('./routes/expensesRoutes');
const settingsRoutes           = require('./routes/settingsRoutes');
const storeRoutes              = require('./routes/storeRoutes');
const discountRoutes           = require('./routes/discountRoutes');
const registerLedgerRoutes     = require('./routes/registerLedgerRoutes');
const customerValidationRoutes = require('./routes/customerValidationRoutes');
const cardPaymentsRoutes       = require('./routes/cardPaymentsRoutes');
const suppliersRoutes          = require('./routes/suppliersRoutes');
const purchasesRoutes          = require('./routes/purchasesRoutes');
const inventoryRoutes          = require('./routes/inventoryRoutes');

const app = express();
const allowedOrigins = [
  ...(env.IS_PROD ? [] : ['http://127.0.0.1:5173', 'http://localhost:5173', 'http://localhost:5174']),
  ...(process.env.CORS_ORIGIN || '').split(',').map((o) => o.trim()),
].filter(Boolean);

// ─── Trust Proxy (required behind Nginx/Cloudflare Tunnel for correct IP) ───
const proxyHops = Number(process.env.TRUST_PROXY_HOPS ?? 0);
if (!Number.isInteger(proxyHops) || proxyHops < 0) throw new Error('Invalid TRUST_PROXY_HOPS');
app.set('trust proxy', proxyHops);

// ─── Request Logging ─────────────────────────────────────────────────────────
app.use(pinoHttp({
  logger, wrapSerializers: false,
  serializers: {
    req: req => ({ id: req.id, method: req.method }),
    res: res => ({ statusCode: res.statusCode }),
    err: err => ({ type: err.name, status: err.statusCode }),
  },
}));

// ─── Security & Utility Middleware ───────────────────────────────────────────
app.use(helmet());
app.use(cors({
  origin: function (origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(null, false);
    }
  },
  credentials: true,
}));
app.use(express.json({ limit: '100kb' }));

// Attach real client IP to EVERY request (including public /auth/login, /mfa/*, /refresh)
app.use((req, _res, next) => {
  req.clientIp = req.ip || req.socket?.remoteAddress || null;
  next();
});

// ─── Rate Limiting ───────────────────────────────────────────────────────────
const globalLimiter = rateLimit({
  keyGenerator: require('./utils/rateLimitKey').rateLimitKey,
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  max: env.RATE_LIMIT_MAX,
  message: {
    success: false,
    code: 'RATE_LIMITED',
    message: 'Too many requests. Please try again later.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api', globalLimiter);

// Stricter rate limiter for auth endpoints (login, MFA verification).
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: env.AUTH_RATE_LIMIT_MAX,
  message: {
    success: false,
    code: 'AUTH_RATE_LIMITED',
    message: 'Too many login attempts. Please try again later.',
  },
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
});
app.use('/api/auth', authLimiter);

// SMS-sending endpoints return 200 OK on success, which `skipSuccessfulRequests`
// would never count, so they get a strict all-requests limiter to protect SMS credits.
const smsResendLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: {
    success: false,
    code: 'SMS_RATE_LIMITED',
    message: 'Too many SMS code requests. Please try again later.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api/auth/mfa/sms/resend', smsResendLimiter);
app.use('/api/auth/password/change/start', smsResendLimiter);

// Dedicated rate limiter for live Ooredoo USSD endpoints (30 requests / minute per IP)
// to protect the dealer PDV line from automated flooding or runaway loops.
const ussdLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  message: {
    success: false,
    code: 'USSD_RATE_LIMITED',
    message: 'Too many USSD requests. Please wait a moment before trying again.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api/sales/proxy/nbservice', ussdLimiter);
app.use('/api/finances/pool/sync', ussdLimiter);
app.use('/api/finances/pool/convert/ussd', ussdLimiter);

// ─── Health Check Route ──────────────────────────────────────────────────────
app.get('/health', async (req, res) => {
  try {
    const dbTime = await healthCheck();
    res.status(200).json({ status: 'ok', databaseTime: dbTime, revision: process.env.RENDER_GIT_COMMIT || null });
  } catch (err) {
    res.status(500).json({ status: 'error', message: 'Database connection failed' });
  }
});

// ─── Mount API Routes ────────────────────────────────────────────────────────
app.use('/api/auth', authRoutes);
app.use('/api/users', usersRoutes);
app.use('/api/offers', offersRoutes);
app.use('/api/products', productsRoutes);
app.use('/api/sessions', sessionsRoutes);
app.use('/api/sales', salesRoutes);
app.use('/api/reports', reportsRoutes);
// IMPORTANT: mount the expenses sub-router BEFORE `/api/finances` so the
// admin-only blanket middleware on `financesRoutes` does not block cashiers
// from `/api/finances/expenses` (cashiers need POST/GET-me/void here).
app.use('/api/finances/expenses', expensesRoutes);
app.use('/api/finances', financesRoutes);
app.use('/api/stock', stockRoutes);
app.use('/api/customers', customersRoutes);
app.use('/api/advances', advancesRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/stores', storeRoutes);
app.use('/api/discounts', discountRoutes);
app.use('/api/register-ledger', registerLedgerRoutes);
app.use('/api/customer-validation', customerValidationRoutes);
app.use('/api/card-payments', cardPaymentsRoutes);
app.use('/api/suppliers', suppliersRoutes);
app.use('/api/purchases', purchasesRoutes);
app.use('/api/inventory', inventoryRoutes);

// ─── 404 & Global Error Handling ─────────────────────────────────────────────
if (Sentry && typeof Sentry.setupExpressErrorHandler === 'function') {
  Sentry.setupExpressErrorHandler(app);
}
app.use(notFoundHandler);
app.use(errorHandler);

// ─── Refresh Token Cleanup (runs every 6 hours) ─────────────────────────────
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const cleanupTimer = setInterval(async () => {
  try {
    const { rowCount } = await pool.query(
      `DELETE FROM refresh_tokens WHERE expires_at < NOW() - INTERVAL '7 days'`
    );
    if (rowCount > 0) {
      logger.info({ deletedTokens: rowCount }, 'Expired refresh tokens cleaned up.');
    }
    await pool.query(
      `UPDATE pos_operations SET response = NULL WHERE response IS NOT NULL AND finished_at < NOW() - INTERVAL '24 hours'`
    );
    await pool.query(
      `DELETE FROM auth_challenges WHERE expires_at < NOW() - INTERVAL '1 day'`
    );
  } catch (err) {
    logger.error({ err }, 'Refresh token cleanup failed.');
  }
}, CLEANUP_INTERVAL_MS);
cleanupTimer.unref();

// ─── Last-resort process handlers ────────────────────────────────────────────
process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, '[PROCESS] Unhandled promise rejection.');
});
process.on('uncaughtException', (err, origin) => {
    console.error('\n========== UNCAUGHT EXCEPTION ==========');
    console.error('Origin:', origin);
    console.error('Error:', err);
    console.error('Message:', err?.message);
    console.error('Stack:', err?.stack);
    console.error('========================================\n');

    process.exit(1);
});

// ─── Server Initialization with DB Retry ─────────────────────────────────────
const startServer = async (retries = 5) => {
  for (let i = 0; i < retries; i++) {
    try {
      await pool.query('SELECT 1');
      logger.info('[DB] Connected to PostgreSQL successfully.');
      break;
    } catch (err) {
      if (i === retries - 1) {
        logger.fatal({ err }, '[SERVER] Failed to connect to database after retries.');
        process.exit(1);
      }
      logger.warn(`[DB] Connection attempt ${i + 1}/${retries} failed. Retrying in 2s...`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  const server = app.listen(env.PORT, () => {
    logger.info(`[SERVER] Running in ${env.NODE_ENV} mode on port ${env.PORT}`);
  });
  require('./services/poolAutoReconcile').start();

  // ─── Graceful Shutdown ───────────────────────────────────────────────────
  const shutdown = (signal) => {
    logger.info(`[SERVER] ${signal} received. Shutting down gracefully...`);
    server.close(() => {
      pool.end().then(() => {
        logger.info('[SERVER] All connections closed. Exiting.');
        process.exit(0);
      });
    });
    setTimeout(() => {
      logger.error('[SERVER] Forced shutdown after timeout.');
      process.exit(1);
    }, 10_000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
};

startServer().catch((err) => {
  logger.fatal({ err }, '[SERVER] Startup failed.');
  process.exit(1);
});
