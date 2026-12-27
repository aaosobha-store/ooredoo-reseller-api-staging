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
const { sanitizeIp } = require('./utils/audit');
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
  ...(env.IS_DEV ? ['http://localhost:5173', 'http://localhost:5174'] : []),
  ...(env.CORS_ORIGIN || '').split(',').map((o) => o.trim()),
].filter(Boolean);

// ─── Trust Proxy (configured via TRUST_PROXY, never blind raw XFF[0] — CT-04) ─
app.set('trust proxy', env.TRUST_PROXY);

// ─── Request Logging (with sensitive header redaction — CT-03) ───────────────
app.use(pinoHttp({
  logger,
  serializers: {
    req(req) {
      return {
        id:         req.id,
        method:     req.method,
        url:        req.url,
        remoteAddr: req.remoteAddress,
      };
    },
    res(res) {
      return {
        statusCode: res.statusCode,
      };
    },
  },
}));

// ─── Security & Utility Middleware ───────────────────────────────────────────
app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
}));
app.use(express.json({ limit: '100kb' }));

// Derive validated client IP strictly from Express's proxy-aware req.ip (CT-04)
app.use((req, _res, next) => {
  req.clientIp = sanitizeIp(req.ip || req.socket?.remoteAddress || null);
  next();
});

// ─── Rate Limiting ───────────────────────────────────────────────────────────
const keyByClientIp = (req) => req.clientIp || req.ip || 'unknown';

const globalLimiter = rateLimit({
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  max: env.RATE_LIMIT_MAX,
  keyGenerator: keyByClientIp,
  message: {
    success: false,
    code: 'RATE_LIMITED',
    message: 'Too many requests from this IP, please try again later.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api', globalLimiter);

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: env.AUTH_RATE_LIMIT_MAX,
  keyGenerator: keyByClientIp,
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

const smsResendLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: keyByClientIp,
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

const ussdLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  keyGenerator: keyByClientIp,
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

// ─── Throttled & Cached Health Check Route (LO-02) ───────────────────────────
const healthLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  keyGenerator: keyByClientIp,
  standardHeaders: true,
  legacyHeaders: false,
});

let cachedHealthAt = 0;
let cachedHealthOk = false;

app.get('/health', healthLimiter, async (_req, res) => {
  const now = Date.now();
  if (now - cachedHealthAt < 2000 && cachedHealthOk) {
    return res.status(200).json({ status: 'ok' });
  }
  try {
    await healthCheck();
    cachedHealthAt = now;
    cachedHealthOk = true;
    return res.status(200).json({ status: 'ok' });
  } catch {
    cachedHealthOk = false;
    return res.status(503).json({ status: 'error', message: 'Service unavailable' });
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
      `DELETE FROM auth_challenges WHERE expires_at < NOW() - INTERVAL '1 day'`
    );
  } catch (err) {
    logger.error({ err }, 'Refresh token cleanup failed.');
  }
}, CLEANUP_INTERVAL_MS);
cleanupTimer.unref();

process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, '[PROCESS] Unhandled promise rejection.');
});
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, '[PROCESS] Uncaught exception. Exiting.');
  process.exit(1);
});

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

if (require.main === module) {
  startServer().catch((err) => {
    logger.fatal({ err }, '[SERVER] Startup failed.');
    process.exit(1);
  });
}

module.exports = app;
