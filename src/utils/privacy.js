'use strict';

// Keep structured business attributes but never persist authentication or identity fields in snapshots.
const secret = /password|secret|token|auth|cookie|credential|passcode|pin$|otp|code|key$|phone|mobile|identity|document|passport|national|address|email|full_?name|first_?name|last_?name|raw|attachments?|image|kyc|note|description|request|response|headers|body|stack|message/i;
function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value instanceof Date) return value;
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !secret.test(key))
    .map(([key, item]) => [key, redact(item)]));
}

function eventSummary(event, hint) {
  const err = hint?.originalException;
  if (err?.isOperational && err.statusCode < 500) return null;
  // Exclude raw messages, request data, breadcrumbs, user fields and local variables.
  const type = err instanceof TypeError ? 'TypeError' : 'ServerError';
  return { event_id: event.event_id, timestamp: event.timestamp, level: 'error',
    exception: { values: [{ type, value: 'API request failed' }] } };
}

module.exports = { redact, eventSummary };
