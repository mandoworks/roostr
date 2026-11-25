'use strict';

// Signed cookies. The session id and every challenge value are opaque and only
// trusted after an HMAC check, so a client cannot mint its own.
//
// The secret comes from ROOSTR_WEB_SESSION_SECRET. Without it a random secret is
// minted per process: correct, but every restart signs everyone out.

const crypto = require('crypto');

const SESSION_COOKIE = 'roostr_user';
const CHALLENGE_COOKIE = 'roostr_pk';
const PENDING_COOKIE = 'roostr_pending';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const PENDING_TTL_MS = 15 * 60 * 1000;

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function secretFrom(env = process.env) {
  const value = env.ROOSTR_WEB_SESSION_SECRET;
  if (typeof value === 'string' && value.trim()) return Buffer.from(value.trim(), 'utf8');
  return crypto.randomBytes(32);
}

function parseCookies(header) {
  const jar = Object.create(null);
  if (typeof header !== 'string' || !header) return jar;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name && !(name in jar)) jar[name] = value;
  }
  return jar;
}

function mac(secret, text) {
  return crypto.createHmac('sha256', secret).update(text).digest('base64url');
}

function sameMac(secret, text, expected) {
  const actual = Buffer.from(mac(secret, text));
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && crypto.timingSafeEqual(actual, wanted);
}

function signSessionId(secret, id) {
  return `v1.${id}.${mac(secret, `session.${id}`)}`;
}

function readSessionId(secret, value) {
  if (typeof value !== 'string') return null;
  const parts = value.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const id = parts[1].toLowerCase();
  if (!UUID_V4.test(id)) return null;
  return sameMac(secret, `session.${id}`, parts[2]) ? id : null;
}

function cookie(name, value, maxAgeSeconds) {
  return [
    `${name}=${value}`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ].join('; ');
}

function sessionCookie(secret, id) {
  return cookie(SESSION_COOKIE, signSessionId(secret, id), Math.floor(SESSION_TTL_MS / 1000));
}

function clearSessionCookie() {
  return cookie(SESSION_COOKIE, '', 0);
}

// Challenges and the pending-passkey marker share one value shape:
// v1.<purpose>.<user id or ->.<challenge>.<expires>.<mac>
// They live in different cookies so a registration challenge cannot overwrite
// the marker that says which user is mid sign-in.
function challengeValue(secret, purpose, userId, challenge, expiresAtMs) {
  const user = userId || '-';
  const text = `${purpose}.${user}.${challenge}.${expiresAtMs}`;
  return `v1.${purpose}.${user}.${challenge}.${expiresAtMs}.${mac(secret, text)}`;
}

function signChallenge(secret, purpose, userId, challenge, expiresAtMs) {
  return cookie(
    CHALLENGE_COOKIE,
    challengeValue(secret, purpose, userId, challenge, expiresAtMs),
    Math.ceil((expiresAtMs - Date.now()) / 1000)
  );
}

function readChallenge(secret, value, purpose, nowMs = Date.now()) {
  if (typeof value !== 'string') return null;
  const parts = value.split('.');
  if (parts.length !== 6 || parts[0] !== 'v1' || parts[1] !== purpose) return null;
  const userId = parts[2] === '-' ? null : parts[2];
  const challenge = parts[3];
  const expires = Number(parts[4]);
  if (!challenge || !Number.isFinite(expires) || expires <= nowMs) return null;
  if (!sameMac(secret, `${purpose}.${userId || '-'}.${challenge}.${expires}`, parts[5])) return null;
  return { userId, challenge, expires };
}

function pendingCookie(secret, userId, expiresAtMs) {
  return cookie(
    PENDING_COOKIE,
    challengeValue(secret, 'pending', userId, 'pending', expiresAtMs),
    Math.ceil((expiresAtMs - Date.now()) / 1000)
  );
}

function readPending(secret, value, nowMs = Date.now()) {
  const held = readChallenge(secret, value, 'pending', nowMs);
  return held && held.userId ? held : null;
}

function clearPendingCookie() {
  return cookie(PENDING_COOKIE, '', 0);
}

function clearChallengeCookie() {
  return cookie(CHALLENGE_COOKIE, '', 0);
}

function cookiesOf(req) {
  return parseCookies(req.headers ? req.headers.cookie : '');
}

module.exports = {
  SESSION_COOKIE,
  CHALLENGE_COOKIE,
  PENDING_COOKIE,
  SESSION_TTL_MS,
  CHALLENGE_TTL_MS,
  PENDING_TTL_MS,
  secretFrom,
  parseCookies,
  signSessionId,
  readSessionId,
  sessionCookie,
  clearSessionCookie,
  signChallenge,
  readChallenge,
  pendingCookie,
  readPending,
  clearPendingCookie,
  clearChallengeCookie,
  cookiesOf,
};
