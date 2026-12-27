'use strict';

const express = require('express');
const authController = require('../controllers/authController');
const { authenticate } = require('../middleware/authenticate');

const router = express.Router();

// ─── Public Routes ───────────────────────────────────────────────────────────
// These endpoints do not require a valid access token.

router.post('/login', authController.login);                       // step 1: password -> sends SMS
router.post('/mfa/sms/verify', authController.verifySms);          // step 2: SMS code
router.post('/mfa/sms/resend', authController.resendSms);
router.post('/mfa/totp/verify', authController.verifyTotp);        // step 3: authenticator code -> tokens
router.post('/refresh', authController.refresh);

// ─── Protected Routes ────────────────────────────────────────────────────────
// All routes below this line require the Authorization: Bearer <token> header.
router.use(authenticate);

router.post('/logout', authController.logout);
router.get('/me', authController.me);

// Change own password: current+new -> SMS code (public mfa/sms routes above) -> authenticator code
router.post('/password/change/start', authController.startPasswordChange);
router.post('/password/change/confirm', authController.confirmPasswordChange);

module.exports = router;