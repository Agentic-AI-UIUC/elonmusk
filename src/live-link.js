import crypto from 'node:crypto';

// Signed links to a browser run's live page (browser.js makes them; the Worker in deploy/live-worker and the older
// Lambda in deploy/live-view check them). No imports beyond node:crypto, because both bundle this file as is.
//
//   <session id>.<expiry, unix seconds in base 36>.<kind>.<signature>
//
// kind w = watch (any number of people, the screen feed and the step log), c = take over (the real interactive
// stream, one person at a time, for a login or CAPTCHA), p = push (the bot's own side, never posted). The signature
// is an HMAC-SHA256 over the first three parts with LIVE_VIEW_SECRET (LIVE_SHARE_SECRET for the Worker), cut to 22
// base64url characters (132 bits).

const KINDS = new Set(['w', 'c', 'p']);
const SID = /^[A-Za-z0-9_-]{8,64}$/;

const sig = (secret, payload) => crypto.createHmac('sha256', String(secret)).update(payload).digest('base64url').slice(0, 22);

export function makeToken(secret, { sessionId, kind = 'w', ttlSec = 14 * 86400, now = Date.now() } = {}) {
  if (!secret) throw new Error('no live-view secret');
  if (!SID.test(String(sessionId || ''))) throw new Error('bad session id');
  if (!KINDS.has(kind)) throw new Error('bad link kind');
  const payload = `${sessionId}.${Math.floor(now / 1000 + ttlSec).toString(36)}.${kind}`;
  return `${payload}.${sig(secret, payload)}`;
}

// Returns { sessionId, kind, exp } or null (malformed, wrong signature, expired).
export function readToken(secret, token, { now = Date.now() } = {}) {
  if (!secret || typeof token !== 'string' || token.length > 200) return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const [sessionId, exp36, kind, got] = parts;
  if (!SID.test(sessionId) || !KINDS.has(kind) || !/^[0-9a-z]{1,10}$/.test(exp36)) return null;
  const want = sig(secret, `${sessionId}.${exp36}.${kind}`);
  const a = Buffer.from(String(got)), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const exp = parseInt(exp36, 36);
  if (!Number.isFinite(exp) || exp * 1000 < now) return null;
  return { sessionId, kind, exp };
}

export const liveUrl = (base, token) => `${String(base).replace(/\/+$/, '')}/${token.split('.')[2]}/${token}`;
