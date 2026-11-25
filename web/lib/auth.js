'use strict';

// Email magic links and the passkey ceremonies. Everything external (mail,
// WebAuthn verification, the clock) is injectable so tests run without a
// network, a database or a real authenticator.

const crypto = require('crypto');
const session = require('./session');
const mail = require('./mail');

const TOKEN_TTL_MS = 15 * 60 * 1000;
const CHALLENGE_TTL_MS = session.CHALLENGE_TTL_MS;
const EMAIL_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;
const EMAIL_MAX = 254;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;

const RP_NAME = 'Roostr';

function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  if (!text || text.length > EMAIL_MAX) return null;
  if (!EMAIL_RE.test(text)) return null;
  if (/[\u0000-\u001f\u007f]/.test(text)) return null;
  return text;
}

function newToken() {
  const raw = crypto.randomBytes(32).toString('base64url');
  return { raw, hash: hashToken(raw) };
}

function hashToken(raw) {
  return crypto.createHash('sha256').update(raw, 'utf8').digest();
}

function uuidBytes(id) {
  return Uint8Array.from(Buffer.from(id.replace(/-/g, ''), 'hex'));
}

function ceilSeconds(ms) {
  return Math.max(1, Math.ceil(ms / 1000));
}

// Always answers 200, per the brief: a caller cannot enumerate accounts, and a
// throttled or malformed request looks the same as a fresh one.
async function startEmail({
  store,
  email,
  ip = 'unknown',
  origin,
  nowMs = Date.now(),
  mailer,
}) {
  const to = normalizeEmail(email);
  if (!to) return { status: 200, body: { ok: true } };

  const since = new Date(nowMs - HOUR_MS);
  const used = await store.countEmailRequests(ip, since);
  if (used >= EMAIL_PER_HOUR) return { status: 200, body: { ok: true } };
  await store.recordEmailRequest(ip, new Date(nowMs));

  const found = await store.getUserByEmail(to);
  const user = found || (await store.createUser(to));
  // A fresh link is the way back in after a deletion request was recorded.
  if (found && found.delete_requested_at && typeof store.clearDelete === 'function') {
    await store.clearDelete(found.id);
  }
  const token = newToken();
  const expiresAt = new Date(nowMs + TOKEN_TTL_MS);
  await store.createMagicToken({ tokenHash: token.hash, userId: user.id, expiresAt });

  const link = `${origin}/auth/verify?token=${token.raw}`;
  if (mailer) await mailer({ to, link });
  else await mail.sendMagicLink({ apiKey: process.env.BREVO_API_KEY, to, link, nowMs });

  return { status: 200, body: { ok: true } };
}

// Single use and expiry live in the store query (`used_at is null and
// expires_at > now`), so two concurrent reads cannot both win.
async function consumeToken({ store, token, nowMs = Date.now() }) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  const user = await store.consumeMagicToken(hashToken(token), new Date(nowMs));
  return user || null;
}

// The deployed name is ROOSTR_WEB_PUBLIC_HOST and nothing else. RP_ID is the
// legacy fallback so an env rendered before the rename still pins the host.
function pinnedHost(env = process.env) {
  const raw = env.ROOSTR_WEB_PUBLIC_HOST || env.ROOSTR_WEB_RP_ID || '';
  return String(raw).trim();
}

function bareHost(value) {
  const text = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  return text.split('/')[0].split(':')[0];
}

function rpFrom(hostHeader, override, env = process.env) {
  const pinned = pinnedHost(env);
  if (pinned) return bareHost(pinned);
  if (override) return bareHost(override);
  const host = String(hostHeader || '127.0.0.1').split(':')[0].toLowerCase();
  return host || '127.0.0.1';
}

function originFrom(req, env = process.env) {
  const pinned = pinnedHost(env);
  if (pinned) return /^[a-z][a-z0-9+.-]*:\/\//i.test(pinned) ? pinned.replace(/\/$/, '') : `https://${bareHost(pinned)}`;
  if (env.ROOSTR_WEB_ORIGIN) return env.ROOSTR_WEB_ORIGIN.replace(/\/$/, '');
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim().toLowerCase();
  const safeProto = proto === 'https' ? 'https' : 'http';
  const host = String(req.headers.host || '127.0.0.1').trim().toLowerCase();
  if (!/^[a-z0-9.\-:[\]]+$/.test(host)) return null;
  return `${safeProto}://${host}`;
}

async function registrationOptions({
  store,
  user,
  secret,
  rpID,
  nowMs = Date.now(),
  generate,
}) {
  const passkeys = await store.listPasskeys(user.id);
  const generateFn = generate || require('@simplewebauthn/server').generateRegistrationOptions;
  const options = await generateFn({
    rpName: RP_NAME,
    rpID,
    userID: uuidBytes(user.id),
    userName: user.email,
    userDisplayName: user.display_name || user.email,
    timeout: CHALLENGE_TTL_MS,
    excludeCredentials: passkeys.map((p) => ({
      id: p.credential_id,
      transports: p.transports || undefined,
    })),
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
  });
  const expires = nowMs + CHALLENGE_TTL_MS;
  const cookie = session.signChallenge(secret, 'register', user.id, options.challenge, expires);
  return { options, cookie };
}

async function verifyRegistration({
  store,
  user,
  secret,
  rpID,
  origin,
  response,
  cookieValue,
  nowMs = Date.now(),
  verify,
}) {
  const held = session.readChallenge(secret, cookieValue, 'register', nowMs);
  if (!held || held.userId !== user.id) return { ok: false, reason: 'challenge' };
  const verifyFn = verify || require('@simplewebauthn/server').verifyRegistrationResponse;
  let result;
  try {
    result = await verifyFn({
      response,
      expectedChallenge: held.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: false,
    });
  } catch (e) {
    return { ok: false, reason: `verification: ${e && e.message ? e.message : 'unknown'}` };
  }
  if (!result || !result.verified || !result.registrationInfo) {
    return { ok: false, reason: 'verification' };
  }
  const info = result.registrationInfo;
  const credential = info.credential || {};
  const credentialId = credential.id || info.credentialID;
  const publicKey = credential.publicKey || info.credentialPublicKey;
  if (!credentialId || !publicKey) return { ok: false, reason: 'credential' };
  await store.insertPasskey({
    credentialId,
    userId: user.id,
    publicKey: Buffer.from(publicKey),
    counter: Number(credential.counter || info.counter || 0),
    transports: response && response.response && response.response.transports
      ? response.response.transports
      : (credential.transports || null),
  });
  return { ok: true, credentialId };
}

async function loginOptions({ store, email, secret, rpID, nowMs = Date.now(), generate }) {
  const user = email ? await store.getUserByEmail(normalizeEmail(email) || '') : null;
  const passkeys = user ? await store.listPasskeys(user.id) : [];
  const generateFn = generate || require('@simplewebauthn/server').generateAuthenticationOptions;
  const options = await generateFn({
    rpID,
    timeout: CHALLENGE_TTL_MS,
    userVerification: 'preferred',
    allowCredentials: passkeys.map((p) => ({ id: p.credential_id, transports: p.transports || undefined })),
  });
  const expires = nowMs + CHALLENGE_TTL_MS;
  const cookie = session.signChallenge(secret, 'login', user ? user.id : null, options.challenge, expires);
  return { options, cookie, known: Boolean(user) };
}

async function verifyLogin({
  store,
  secret,
  rpID,
  origin,
  response,
  cookieValue,
  nowMs = Date.now(),
  verify,
}) {
  const held = session.readChallenge(secret, cookieValue, 'login', nowMs);
  if (!held) return { ok: false, reason: 'challenge' };
  const credentialId = response && response.id;
  if (typeof credentialId !== 'string' || !credentialId) return { ok: false, reason: 'credential' };
  const passkey = await store.getPasskey(credentialId);
  if (!passkey) return { ok: false, reason: 'unknown' };
  if (held.userId && held.userId !== passkey.user_id) return { ok: false, reason: 'mismatch' };

  const verifyFn = verify || require('@simplewebauthn/server').verifyAuthenticationResponse;
  let result;
  try {
    result = await verifyFn({
      response,
      expectedChallenge: held.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential: {
        id: passkey.credential_id,
        publicKey: new Uint8Array(passkey.public_key),
        counter: Number(passkey.counter || 0),
        transports: passkey.transports || undefined,
      },
      requireUserVerification: false,
    });
  } catch (e) {
    return { ok: false, reason: `verification: ${e && e.message ? e.message : 'unknown'}` };
  }
  if (!result || !result.verified) return { ok: false, reason: 'verification' };
  const counter = result.authenticationInfo && Number.isFinite(Number(result.authenticationInfo.newCounter))
    ? Number(result.authenticationInfo.newCounter)
    : Number(passkey.counter || 0) + 1;
  await store.updatePasskeyCounter(passkey.credential_id, counter);
  const user = await store.getUser(passkey.user_id);
  return user ? { ok: true, user } : { ok: false, reason: 'user' };
}

// The gate in front of every user endpoint.
async function sessionUser(req, store, secret, nowMs = Date.now()) {
  const id = session.readSessionId(secret, session.cookiesOf(req)[session.SESSION_COOKIE]);
  if (!id) return null;
  const user = await store.getSessionUser(id, new Date(nowMs));
  return user || null;
}

function pendingUser(req, store, secret, nowMs = Date.now()) {
  const held = session.readPending(
    secret,
    session.cookiesOf(req)[session.PENDING_COOKIE],
    nowMs
  );
  if (!held) return null;
  return { userId: held.userId, challenge: held.challenge, expires: held.expires };
}

module.exports = {
  TOKEN_TTL_MS,
  CHALLENGE_TTL_MS,
  EMAIL_PER_HOUR,
  HOUR_MS,
  RP_NAME,
  normalizeEmail,
  newToken,
  hashToken,
  uuidBytes,
  ceilSeconds,
  startEmail,
  consumeToken,
  rpFrom,
  originFrom,
  registrationOptions,
  verifyRegistration,
  loginOptions,
  verifyLogin,
  sessionUser,
  pendingUser,
};
