'use strict';

/**
 * Ooredoo nbservice response parser.
 *
 * parseOoredooResponse(input)  -> normalized object for ONE API response
 * parseApiLog(markdownText)    -> every entry of ooredoo-api-log.md, each with its parsed response
 * createFlowTracker()          -> groups calls sharing a session id into one flow (live or from the log)
 * groupFlows(entries)          -> parseApiLog() entries -> flows
 * flowToTransaction(flow)      -> the object UssdTerminalModal uses for the cashier
 *
 * Raw response shape handled:
 *   { code: 0, data: { text: [[id, text], ...], nb_session_id, session_continue } }
 *   - an entry with id "" is message text, any other id is a menu option
 */

// ── helpers ──────────────────────────────────────────────────

// Remove accents so one regex matches "Fidélité" / "Fidelite", "réalisée" / "realisee"...
const strip = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');

const toNumber = (raw) => {
  if (raw == null) return null;
  let s = String(raw).replace(/\s/g, '').replace(/[.,]+$/, '');
  if (s.includes(',') && s.includes('.')) s = s.replace(/,/g, '');
  else s = s.replace(',', '.');
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : null;
};

// 213551655644 -> 0551655644 ; 0551655644 stays as is
const toLocalPhone = (raw) => {
  const d = String(raw ?? '').replace(/\D/g, '');
  if (d.startsWith('213') && d.length === 12) return '0' + d.slice(3);
  return d || null;
};

const grab = (re, text) => {
  const m = re.exec(text);
  return m ? m[1] : null;
};

// ── field extractors ─────────────────────────────────────────

const parseBalance = (t) => {
  const loyalty  = grab(/fidelite\s*:\s*([\d.,]+)/i, t);
  const bonus    = grab(/bonus\s*:\s*([\d.,]+)/i, t);
  const expiry   = grab(/valable au\s*:\s*(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)/i, t);
  const card     = grab(/compte carte de recharge\s*:\s*([\d.,]+)/i, t);
  const storm    = grab(/compte storm\s*:\s*([\d.,]+)/i, t);
  if (loyalty == null && storm == null) return null;
  return {
    loyalty:      toNumber(loyalty),   // "Fidélité"  (loyalty points balance, DA)
    bonus:        toNumber(bonus),     // "Bonus"
    bonusExpiry:  expiry,              // as printed, e.g. "14/12"
    rechargeCard: toNumber(card),      // "Compte carte de recharge"
    storm:        toNumber(storm),     // "Compte Storm"
  };
};

const parseRechargeSuccess = (t) => {
  const m = /recharge de l.abonn\w*\s+(\d+)\s+(?:de\s+)?([\d.,]+)\s*dinar/i.exec(t);
  if (!m) return null;
  return {
    subscriber:  toLocalPhone(m[1]),
    amount:      toNumber(m[2]),       // amount ACTUALLY charged by Ooredoo (includes a paid loan)
    operationId: grab(/operation\s*:?\s*(\d+)/i, t),
  };
};

const parsePointsConverted = (t) => {
  const p = grab(/(\d[\d.,]*)\s*points de fidelite ont ete injectes/i, t);
  return p == null ? null : { points: toNumber(p) };
};

const parseLoan = (t) => {
  const m = /emprunt non-?rembourse de\s*([\d.,]+)\s*da/i.exec(t);
  if (!m) return null;
  const service = grab(/de service\s+([^\n]+)/i, t);
  return { amount: toNumber(m[1]), service: service ? service.trim() : null };
};

const parseTransferConfirm = (t) => {
  const m = /transferer\s+([\d.,]+)\s*da\b.*?vers le numero\s+(\d+)/i.exec(t);
  return m ? { amount: toNumber(m[1]), target: toLocalPhone(m[2]) } : null;
};

// Final texts where Ooredoo refuses the operation (the API call itself still has code 0)
const FAILURE_RE = /ne peut(?:vent)?\b|impossible|echec|erreur|invalide|insuffisan|non autoris|refus|incorrect|pas eligible|desole|veuillez reessayer/i;

const parseRejection = (t) => {
  if (/OK num/i.test(t)) return null;
  const ussdCode = grab(/composer\s+(\*\d+#)/i, t);       // e.g. "*500#"
  if (/ne peut recevoir que du credit/i.test(t)) return { reason: 'credit_only', ussdCode };
  if (FAILURE_RE.test(t))                        return { reason: 'other', ussdCode };
  return null;
};

const parseDebit = (t) => {
  const m = /(\d[\d.,]*)\s*da\b\.?\s*vous seront debites/i.exec(t);
  return m ? { amount: toNumber(m[1]) } : null;   // total Ooredoo will debit (offer + loan if paid)
};

const detectPromptType = (t) => {
  if (/emprunt non-?rembourse/i.test(t))        return 'loan_decision';
  if (/tapez 1 pour confirmer/i.test(t))        return 'confirm';
  if (/code pin/i.test(t))                      return 'pin';
  if (/numero du client/i.test(t))              return 'customer_number';
  if (/somme a recharger|entrez le montant/i.test(t)) return 'amount';
  return null;
};

// ── main parser ──────────────────────────────────────────────

/**
 * @param {object} input  axios response, or the response body ({ code, data })
 * @returns {{
 *   ok: boolean, kind: string, code: number|null, message: string, errorCode: 'session_lost'|'unauthorized'|'other'|null,
 *   sessionId: string|null, continues: boolean, ended: boolean,
 *   mainText: string, options: Array<{id:string,label:string,nav:boolean}>,
 *   hasMore: boolean, hasBack: boolean, promptType: string|null,
 *   balance?: object, transaction?: object, conversion?: object,
 *   loan?: object, transfer?: object
 * }}
 *
 * kind: 'error' | 'rejected' | 'balance' | 'recharge_success' | 'points_converted'
 *     | 'prompt' | 'menu' | 'message'
 *   'rejected' = Ooredoo ended the session with a refusal text (code is still 0); see result.rejection
 */
const parseOoredooResponse = (input) => {
  const body = (input && typeof input.status === 'number' && input.data) ? input.data : input;

  const result = {
    ok: false, kind: 'error', code: null, message: '',
    sessionId: null, continues: false, ended: true,
    mainText: '', options: [], hasMore: false, hasBack: false, promptType: null,
    errorCode: null,
  };

  if (!body || typeof body !== 'object') {
    result.message = 'Empty or invalid response.';
    return result;
  }

  result.code = body.code ?? null;
  const data = body.data || {};

  // Session info (nb_session_id is a number on some replies, a string on others; 0 = no session)
  const sid = data.nb_session_id;
  result.sessionId = (sid === undefined || sid === null || String(sid) === '0' || String(sid) === '') ? null : String(sid);
  result.continues = Number(data.session_continue) === 1;
  result.ended = !result.continues;

  if (body.code !== 0) {
    result.message = String(body.message || data.message || 'Unknown Ooredoo error.');
    const raw = String(body.message || body.error || data.message || '');
    if (/MultipleNBSessions|SESSION_LOST/i.test(raw))        result.errorCode = 'session_lost';   // another session replaced ours
    else if (body.auth === false || /unauthor|401/i.test(raw)) result.errorCode = 'unauthorized';
    else                                                      result.errorCode = 'other';
    return result;
  }

  // Split text array into message lines and menu options
  const entries = Array.isArray(data.text) ? data.text : [];
  const lines = [];
  for (const entry of entries) {
    const [id, text] = Array.isArray(entry) ? entry : ['', entry];
    const label = String(text ?? '');
    if (id === '' || id == null) lines.push(label);
    else result.options.push({ id: String(id), label: label.trim(), nav: id === '0' || id === '00' });
  }
  result.mainText = lines.join('\n').trim();
  // Legacy rule from the modal: an "OK num ..." text with no options is a final reply
  if (/OK num/i.test(result.mainText) && result.options.length === 0) {
    result.continues = false;
    result.ended = true;
  }
  result.hasMore  = result.options.some((o) => o.id === '0');
  result.hasBack  = result.options.some((o) => o.id === '00');
  result.ok       = true;
  result.message  = result.mainText;

  const t = strip(result.mainText);

  const balance = parseBalance(t);
  if (balance) return { ...result, kind: 'balance', balance };

  const transaction = parseRechargeSuccess(t);
  if (transaction) return { ...result, kind: 'recharge_success', transaction };

  const conversion = parsePointsConverted(t);
  if (conversion) return { ...result, kind: 'points_converted', conversion };

  if (result.ended) {
    const rejection = parseRejection(t);
    if (rejection) return { ...result, kind: 'rejected', rejection };
  }

  const promptType = detectPromptType(t);
  if (promptType) {
    const out = { ...result, kind: 'prompt', promptType };
    if (promptType === 'loan_decision') out.loan = parseLoan(t);
    if (promptType === 'confirm')       out.transfer = parseTransferConfirm(t);
    if (promptType === 'pin')           out.debit = parseDebit(t);
    return out;
  }

  if (result.options.length > 0) return { ...result, kind: 'menu' };
  return { ...result, kind: 'message' };
};

// ── markdown log reader ──────────────────────────────────────

const safeJson = (s) => { try { return JSON.parse(s); } catch { return null; } };

/**
 * Reads the content of ooredoo-api-log.md.
 * @returns {Array<{timestamp:string,label:string,request:object|null,response:object|null,error:string|null,parsed:object|null}>}
 */
const parseApiLog = (markdown) => {
  const blocks = String(markdown || '').split(/^(?=## \d{4}-\d{2}-\d{2}T)/m);
  const entries = [];

  for (const block of blocks) {
    const head = /^## (\S+) — (.+)$/m.exec(block);
    if (!head) continue;

    const request  = safeJson(grab(/### Request body\s*```json\s*([\s\S]*?)```/, block) || '');
    const response = safeJson(grab(/### Response body\s*```json\s*([\s\S]*?)```/, block) || '');
    const error    = grab(/\*\*Error\*\*\s*```\s*([\s\S]*?)```/, block);

    entries.push({
      timestamp: head[1],
      label:     head[2].trim(),
      request,
      response,
      error:     error ? error.trim() : null,
      parsed:    response ? parseOoredooResponse(response) : null,
    });
  }
  return entries;
};


// ── USSD flow tracking ───────────────────────────────────────
// Steps that share the same Ooredoo session id belong to ONE flow:
//   start request (session_id "")  ->  response carries nb_session_id
//   next requests send that id back ->  ... ->  final response has nb_session_id 0.

const MASK = '••••';

const newFlow = (request, at) => ({
  id: null,                 // Ooredoo session id
  serviceCode: (request && request.service_code) || null,
  startedAt: at,
  endedAt: null,
  completed: false,         // Ooredoo closed the session (or returned an error)
  failed: false,
  steps: [],                // { at, input, parsed }
  customerNumber: null,     // number typed at the "customer number" prompt
  requestedAmount: null,    // amount typed at the "amount" prompt
  loanPaid: null,           // null = no loan prompt, true/false = cashier's answer
  loanAmount: null,
  debitAmount: null,        // "1098Da. vous seront débités" -> 1098 (read at the PIN prompt)
  choices: [],              // menu options picked, e.g. [{ id: '38', label: 'GOLD 4000' }]
  result: null,             // filled when the flow ends
});

// Uses the PREVIOUS response to know what the new input answers. Returns the input to store
// (PINs are masked, so they never end up in a flow or in a log built from it).
// "GOLD 4000" -> 4000 ; "500 DA: 6Go + coupons" -> 500 ; "Forfait 100 (1jour)" -> 100 ; "TOD" -> null
const priceFromLabel = (label) => {
  const text = strip(label);
  const withUnit = /(\d[\d.,]*)\s*(?:da|dinar|dzd)\b/i.exec(text);
  if (withUnit) return toNumber(withUnit[1]);
  const numbers = text.replace(/\([^)]*\)/g, ' ').split(/\s+/).filter((tok) => /^\d+(?:[.,]\d+)?$/.test(tok));
  return numbers.length ? toNumber(numbers[numbers.length - 1]) : null;
};

const NOISE_CHOICE_RE = /^(oui|non|confirmer|annuler|ok|retour|plus|suivant|precedent)$/i;

const applyInput = (flow, prev, msg, choice) => {
  if (!prev) return msg;
  const value = String(msg ?? '');

  switch (prev.promptType) {
    case 'customer_number': flow.customerNumber = toLocalPhone(value); return msg;
    case 'amount':          flow.requestedAmount = toNumber(value);     return msg;
    case 'pin':             return MASK;
    case 'loan_decision': {
      const opt = prev.options.find((o) => o.id === value);
      flow.loanPaid = !!opt && /^oui$/i.test(strip(opt.label).trim());
      return msg;
    }
    default:
  }

  if (prev.kind === 'menu' && value !== '0' && value !== '00') {
    // `choice` = the option the cashier actually clicked (some menus reuse the same id twice)
    const opt = (choice && String(choice.id) === value ? choice : null) || prev.options.find((o) => o.id === value);
    if (opt && !NOISE_CHOICE_RE.test(strip(opt.label).trim())) {
      flow.choices.push({ id: String(opt.id), label: String(opt.label).trim(), price: priceFromLabel(opt.label) });
    }
  }
  return msg;
};

const buildResult = (flow, parsed) => {
  switch (parsed.kind) {
    case 'recharge_success':
      return {
        type: 'recharge',
        subscriber:  parsed.transaction.subscriber || flow.customerNumber,
        amount:      parsed.transaction.amount,
        operationId: parsed.transaction.operationId,
      };
    case 'balance':          return { type: 'balance', ...parsed.balance };
    case 'points_converted': return { type: 'conversion', points: parsed.conversion.points };
    case 'error':            return { type: 'error', message: parsed.message };
    case 'rejected':         return { type: 'rejected', message: parsed.mainText, ...parsed.rejection };
    default:
      return {
        type: 'message',
        subscriber: toLocalPhone(grab(/OK num\s+(\d+)/i, parsed.mainText)) || null,
        text: parsed.mainText,
        operationId: grab(/operation\s*:?\s*(\d+)/i, strip(parsed.mainText)),
      };
  }
};

const createFlowTracker = () => {
  let flows = [];
  let bySession = new Map();   // open flows, keyed by session id

  const record = ({ request, response, timestamp, choice } = {}) => {
    const at = timestamp || new Date().toISOString();
    const parsed = parseOoredooResponse(response);
    const sentId = request && request.session_id ? String(request.session_id) : '';

    let flow = sentId ? bySession.get(sentId) : null;
    if (!flow) {                       // new flow (or a log that starts mid-flow)
      flow = newFlow(request, at);
      if (sentId) flow.id = sentId;
      flows.push(flow);
    }

    const prev = flow.steps.length ? flow.steps[flow.steps.length - 1].parsed : null;
    const input = applyInput(flow, prev, request ? request.msg : '', choice);
    flow.steps.push({ at, input, parsed });

    if (parsed.sessionId) {
      flow.id = parsed.sessionId;
      bySession.set(parsed.sessionId, flow);
    }
    if (parsed.loan) flow.loanAmount = parsed.loan.amount;
    if (parsed.debit) flow.debitAmount = parsed.debit.amount;

    if (parsed.ended || !parsed.ok) {
      flow.completed = true;
      flow.failed    = !parsed.ok || parsed.kind === 'rejected';
      flow.endedAt   = at;
      flow.result    = buildResult(flow, parsed);
      if (sentId) bySession.delete(sentId);
      if (flow.id) bySession.delete(flow.id);
    }
    return flow;
  };

  return {
    record,
    flows: () => flows.slice(),
    reset: () => { flows = []; bySession = new Map(); },
  };
};

/** Group parseApiLog() entries into flows. */
const groupFlows = (entries) => {
  const tracker = createFlowTracker();
  for (const e of entries || []) {
    if (e.request && e.response) tracker.record({ request: e.request, response: e.response, timestamp: e.timestamp });
  }
  return tracker.flows();
};

/**
 * Flow -> the transaction object the cashier works with in UssdTerminalModal,
 * or null when the flow is not a sale (balance check, points conversion, error, unfinished).
 */
const flowToTransaction = (flow) => {
  const r = flow && flow.result;
  if (!r || (r.type !== 'recharge' && r.type !== 'message')) return null;
  // *585# bundles: the price comes from the offer the cashier picked ("GOLD 4000" -> 4000)
  const priced = [...flow.choices].reverse().find((c) => c.price != null) || null;
  const lastChoice = priced || (flow.choices.length ? flow.choices[flow.choices.length - 1] : null);
  return {
    targetNumber:    r.subscriber || flow.customerNumber || null,
    amount:          r.amount ?? flow.debitAmount ?? flow.requestedAmount ?? (priced ? priced.price : null),   // what Ooredoo really charged/debits, then typed amount, then offer price
    operationId:     r.operationId || 'N/A',
    success:         true,
    requestedAmount: flow.requestedAmount,
    loanPaid:        flow.loanPaid === true,
    loanAmount:      flow.loanPaid === true ? flow.loanAmount : null,
    offerLabel:      lastChoice ? lastChoice.label : null,
    serviceCode:     flow.serviceCode,
  };
};

module.exports = { parseOoredooResponse, parseApiLog, createFlowTracker, groupFlows, flowToTransaction };