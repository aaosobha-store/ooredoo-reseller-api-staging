'use strict';

const axios = require('axios');
const https = require('node:https');
const { randomUUID } = require('node:crypto');
const db = require('../config/db');
const { decryptSecret } = require('../utils/mfa');
const { parseOoredooResponse, createFlowTracker, flowToTransaction } = require('./Ooredooparser');
const AppError = require('../utils/AppError');

const starts = new Set(['*580#', '*585#']);
const agents = new https.Agent({ family: 4 });
const endpoint = 'https://apps.ooredoo.dz/carrier-prod/api/';
const base = { app_id: 'ussd_app' };
const liveProvider = {
  async login({ phone, password }) {
    const response = await axios.post(endpoint + 'login', {
      ...base, username: phone, password, isdevice: false, device: false, lang: null, app_revision: null,
    }, { httpsAgent: agents, timeout: 15000, maxRedirects: 0 });
    const cookies = response.headers['set-cookie'];
    if (response.data?.code !== 0 || !cookies?.length) throw new Error('Ahla login failed');
    return cookies.map(cookie => cookie.split(';')[0]).join('; ');
  },
  async dispatch(cookie, body) {
    const response = await axios.post(endpoint + 'nbservice', body, {
      httpsAgent: agents, timeout: 30000, maxRedirects: 0, validateStatus: () => true,
      headers: { Cookie: cookie },
    });
    if (response.status < 200 || response.status >= 300 || response.data?.auth === false ||
        response.data?.code === 401) throw new Error('Ahla provider did not confirm the step');
    return response.data;
  },
};

function validate(body) {
  const { service_code = '', session_id = '', msg = '' } = body || {};
  if (typeof service_code !== 'string' || typeof session_id !== 'string' || typeof msg !== 'string' ||
      msg.length > 40 || (session_id ? !/^[a-f0-9-]{36}$/i.test(session_id) || service_code : !starts.has(service_code) || msg !== '1')) {
    throw AppError.badRequest('Invalid or unsupported Ahla request.', 'AHLA_INVALID_STEP');
  }
  return { service_code, session_id, msg };
}

const denied = () => AppError.conflict('Start a new Ahla session in this store.', 'AHLA_SESSION_LOST');
function stepInput(session, msg, pin) {
  if (session.promptType === 'pin') {
    if (msg === '') return pin;
  } else if (session.options.length) {
    if (session.options.some(option => option.id === msg && /^\d{1,5}$/.test(msg))) return msg;
  } else if (session.promptType === 'customer_number' && /^0[567]\d{8}$/.test(msg)) return msg;
  else if (session.promptType === 'amount' && /^\d{1,7}(\.\d{1,2})?$/.test(msg) && Number(msg) > 0) return msg;
  else if (session.promptType === 'confirm' && msg === '1') return msg;
  else if (session.promptType === 'loan_decision' && ['1','2'].includes(msg)) return msg;
  throw AppError.badRequest('This response is unavailable for the current Ahla step.', 'AHLA_INVALID_STEP');
}

function publicReply(reply, handle, credentials, pinStep) {
  if (!reply || typeof reply.code !== 'number') throw new Error('Invalid Ahla reply');
  if (reply.code !== 0) return { code: 1, message: 'Ahla rejected the request.' };
  const parsed = parseOoredooResponse(reply);
  if (parsed.continues && !parsed.sessionId) throw new Error('Ahla reply has no session ID');
  const clean = value => {
    let text = String(value ?? '').slice(0, 2000);
    for (const secret of [credentials.phone, credentials.password]) text = text.split(secret).join('[redacted]');
    if (pinStep) text = text.replaceAll(credentials.pin, '[redacted]');
    return text;
  };
  const entries = Array.isArray(reply.data?.text) ? reply.data.text.slice(0, 80) : [];
  return { code: 0, data: { nb_session_id: handle, session_continue: parsed.continues ? 1 : 0,
    text: entries.map(entry => Array.isArray(entry) ? [clean(entry[0]),clean(entry[1])] : clean(entry)) } };
}

function createDispatcher(provider = liveProvider) {
  const lines = new Map();
  function expireLines() {
    const now = Date.now();
    for (const [phone, state] of lines) if (!state.inFlight && state.expires <= now) lines.delete(phone);
  }
  async function prepare(user, body, operationKey = null) {
    if (!user.storeId || user.role !== 'cashier') throw AppError.forbidden('An active cashier store is required.');
    const payload = validate(body);
    const { rows: [row] } = await db.query('SELECT ahla_credentials_enc FROM stores WHERE id=$1 AND is_active', [user.storeId]);
    const encrypted = row?.ahla_credentials_enc;
    if (!encrypted) throw AppError.conflict('Ahla is not configured for this store.', 'AHLA_NOT_CONFIGURED');
    const credentials = JSON.parse(decryptSecret(encrypted));
    const key = credentials.phone;

    const { rows: [shift] } = await db.query("SELECT id FROM cashier_sessions WHERE cashier_id=$1 AND store_id=$2 AND status='open'", [user.id,user.storeId]);
    if (!shift) throw AppError.conflict('Open a shift before using Ahla.', 'NO_OPEN_SESSION');
    const execute = async () => {
      const now = Date.now();
      expireLines();
      const prior = lines.get(key);
      if (prior?.inFlight) throw AppError.conflict('An Ahla step is in progress.', 'AHLA_BUSY');
      const continuing = Boolean(payload.session_id);
      if (continuing && (!prior || prior.handle !== payload.session_id || prior.userId !== user.id ||
          prior.storeId !== user.storeId || prior.encrypted !== encrypted)) throw denied();
      if (!continuing && prior && (prior.storeId !== user.storeId || prior.userId !== user.id)) {
        throw AppError.conflict('The Ahla line is busy.', 'AHLA_BUSY');
      }
      const msg = continuing ? stepInput(prior, payload.msg, credentials.pin) : payload.msg;
      const state = continuing ? prior : {
        tracker: createFlowTracker(), handle: randomUUID(), userId: user.id, storeId: user.storeId, encrypted, expires: now + 65000,
      };
      state.inFlight = true;
      lines.set(key,state);
      try {
        if (!continuing) state.cookie = await provider.login(credentials);
        const reply = await provider.dispatch(state.cookie, {
          ...base, service_code: payload.service_code, session_id: continuing ? state.providerSession : '',
          msg, session_continue: '1', cache_enable: false,
        });
        const data = publicReply(reply,state.handle,credentials,continuing && state.promptType === 'pin');
        const parsed = parseOoredooResponse(reply);
        const flow = state.tracker.record({request: { ...payload, msg: continuing && state.promptType === 'pin' ? '' : payload.msg }, response: data,
          choice: continuing ? state.options?.find(option => option.id === payload.msg) : undefined });
        const transaction = parsed.ended && parsed.ok ? flowToTransaction(flow) : null;
        if (transaction && transaction.amount != null && Number(transaction.amount) > 0) {
          data.pending_recharge_id = state.handle;
          await require('./pendingRecharges').record(user, shift.id, state.handle, transaction, operationKey, {status:200,data});
        }
        if (parsed.ok && parsed.continues) Object.assign(state,{
          providerSession: parsed.sessionId, promptType: parsed.promptType, options: parsed.options,
          expires: Date.now() + 65000, inFlight: false,
        });
        else lines.delete(key);
        return { status: 200, data };
      } catch {
        lines.delete(key);
        throw new Error('Ahla provider confirmation pending');
      }
    };
    execute.sessionId = shift.id;
    return execute;
  }

  prepare.readBalance = async storeId => {
    const { rows: [store] } = await db.query(
      'SELECT ahla_credentials_enc,ahla_revision FROM stores WHERE id=$1 AND is_active', [storeId]);
    if (!store?.ahla_credentials_enc) throw AppError.conflict('Ahla is not configured for this store.', 'AHLA_NOT_CONFIGURED');
    const credentials = JSON.parse(decryptSecret(store.ahla_credentials_enc));
    const key = credentials.phone;
    expireLines();
    if (lines.has(key)) throw AppError.conflict('The Ahla line is busy.', 'AHLA_BUSY');
    lines.set(key,{inFlight:true});
    try {
      const cookie = await provider.login(credentials);
      const send = (code,sessionId,msg) => provider.dispatch(cookie,{
        ...base,service_code:code,session_id:sessionId,msg,session_continue:'1',cache_enable:false,
      });
      const started = parseOoredooResponse(await send('*BalancePDV','',''));
      if (!started.ok || !started.continues || !started.sessionId || started.promptType !== 'pin') throw new Error('Invalid balance prompt');
      const { rows:[{ observed_at }] } = await db.query('SELECT clock_timestamp() AS observed_at');
      const result = parseOoredooResponse(await send('',started.sessionId,credentials.pin));
      const { storm:balance, loyalty:bonus, bonus:points } = result.balance || {};
      if (!result.ok || ![balance,bonus,points].every(n=>Number.isFinite(n) && n>=0 && n<1e12)) throw new Error('Invalid balance');
      return {balance,bonus,points,observed_at,revision:store.ahla_revision};
    } catch {
      throw AppError.conflict('Ahla did not return a complete balance. The previous snapshot was kept.', 'AHLA_BALANCE_UNAVAILABLE');
    } finally {
      lines.delete(key);
    }
  };
  return prepare;
}

module.exports = {
  createDispatcher, prepare:createDispatcher(),
  readBalance: storeId => module.exports.prepare.readBalance(storeId),
};
