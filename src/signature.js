import { createHmac, timingSafeEqual } from 'node:crypto';

export const MAX_AGE_SECONDS = 5 * 60;

// Signs a request body the way Slack does:
// HMAC-SHA256 over "v0:{timestamp}:{raw body}", sent as "v0=<hex>".
// The server's check and the fake-Slack script both use this function.
export function sign({ secret, timestamp, body }) {
  const hex = createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex');
  return `v0=${hex}`;
}

// Checks a request against its signature headers. Pure: the caller passes the time.
// Header names are lowercase, as node:http gives them. The payload's `token` field is never read.
// Returns { valid: true } or { valid: false, reason }.
export function verify({ rawBody, headers, secret, nowMs }) {
  const timestamp = headers['x-slack-request-timestamp'];
  const signature = headers['x-slack-signature'];
  if (!timestamp || !signature) return { valid: false, reason: 'missing_signature' };
  if (!/^\d+$/.test(timestamp)) return { valid: false, reason: 'bad_timestamp' };

  const ageSeconds = Math.abs(Math.floor(nowMs / 1000) - Number(timestamp));
  if (ageSeconds > MAX_AGE_SECONDS) return { valid: false, reason: 'stale_timestamp' };

  const expected = Buffer.from(sign({ secret, timestamp, body: rawBody }));
  const given = Buffer.from(signature);
  // timingSafeEqual needs equal lengths; a length mismatch is already a failure.
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { valid: false, reason: 'bad_signature' };
  }
  return { valid: true };
}
