'use strict';
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { randomToken, sha256, nowIso, HttpError } = require('./util');

const SESSION_COOKIE = 'cc_session';
const SESSION_DAYS = 14;
const IDLE_HOURS = 12;
const MAX_FAILS = 5;
const LOCK_MINUTES = 15;
const MIN_PASSWORD = 10;
const TRUST_DAYS = 90; // how long a browser is remembered after a two-step code

function makeAuth(db) {
  const q = {
    userByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
    userById: db.prepare('SELECT * FROM users WHERE id = ?'),
    perms: db.prepare('SELECT permission FROM role_permissions WHERE role_id = ?'),
    role: db.prepare('SELECT * FROM roles WHERE id = ?'),
    insSession: db.prepare('INSERT INTO sessions (id, user_id, csrf, mfa_pending, created_at, last_seen_at, expires_at, ip, user_agent) VALUES (?,?,?,?,?,?,?,?,?)'),
    session: db.prepare('SELECT * FROM sessions WHERE id = ? AND revoked_at IS NULL'),
    touch: db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?'),
    revoke: db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?'),
    revokeUser: db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL'),
    clearMfa: db.prepare('UPDATE sessions SET mfa_pending = 0 WHERE id = ?'),
    attempt: db.prepare('INSERT INTO login_attempts (email, ip, success, at) VALUES (?,?,?,?)'),
    recentFails: db.prepare('SELECT COUNT(*) c FROM login_attempts WHERE email = ? AND success = 0 AND at > ? AND at > COALESCE((SELECT MAX(at) FROM login_attempts WHERE email = ? AND success = 1), \'\')'),
    insToken: db.prepare('INSERT INTO auth_tokens (token_hash, user_id, kind, created_by, created_at, expires_at) VALUES (?,?,?,?,?,?)'),
    token: db.prepare('SELECT * FROM auth_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?'),
    useToken: db.prepare('UPDATE auth_tokens SET used_at = ? WHERE token_hash = ?'),
    insDevice: db.prepare('INSERT INTO trusted_devices (token_hash, user_id, secret_hash, user_agent, created_at, last_used_at, expires_at) VALUES (?,?,?,?,?,?,?)'),
    device: db.prepare('SELECT * FROM trusted_devices WHERE token_hash = ? AND user_id = ? AND secret_hash = ? AND expires_at > ?'),
    touchDevice: db.prepare('UPDATE trusted_devices SET last_used_at = ? WHERE id = ?'),
    dropDevice: db.prepare('DELETE FROM trusted_devices WHERE token_hash = ?'),
    dropExpiredDevices: db.prepare('DELETE FROM trusted_devices WHERE expires_at <= ?'),
    dropDevices: db.prepare('DELETE FROM trusted_devices WHERE user_id = ?'),
    devices: db.prepare('SELECT * FROM trusted_devices WHERE user_id = ? AND secret_hash = ? AND expires_at > ? ORDER BY last_used_at DESC'),
    voidTokens: db.prepare('UPDATE auth_tokens SET used_at = ? WHERE user_id = ? AND kind = ? AND used_at IS NULL'),
  };

  function loadUser(id) {
    const u = q.userById.get(id);
    if (!u) return null;
    u.role = q.role.get(u.role_id);
    u.permissions = new Set(q.perms.all(u.role_id).map((r) => r.permission));
    u.isOwner = u.role.key === 'owner';
    return u;
  }

  function createSession(res, req, userId, mfaPending) {
    const token = randomToken();
    const now = new Date();
    const expires = new Date(now.getTime() + SESSION_DAYS * 864e5);
    q.insSession.run(sha256(token), userId, randomToken(24), mfaPending ? 1 : 0, now.toISOString(), now.toISOString(),
      expires.toISOString(), String(req.ip || ''), String(req.get('user-agent') || '').slice(0, 300));
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true, sameSite: 'lax', secure: req.secure, expires, path: '/',
    });
  }

  function destroySession(req, res) {
    if (req.session) q.revoke.run(nowIso(), req.session.id);
    res.clearCookie(SESSION_COOKIE, { path: '/' });
  }

  // Remembered devices: skip the two-step code (never the password) for TRUST_DAYS after a code was entered in this browser.
  // One cookie per person, so people sharing a computer each keep their own.
  const deviceCookie = (userId) => `cc_device_${userId}`;
  function rememberDevice(res, req, user) {
    const old = req.cookies && req.cookies[deviceCookie(user.id)];
    if (old) q.dropDevice.run(sha256(old));
    const token = randomToken(); const now = new Date();
    q.dropExpiredDevices.run(now.toISOString());
    const expires = new Date(now.getTime() + TRUST_DAYS * 864e5);
    q.insDevice.run(sha256(token), user.id, sha256(user.mfa_secret), String(req.get('user-agent') || '').slice(0, 300), now.toISOString(), now.toISOString(), expires.toISOString());
    res.cookie(deviceCookie(user.id), token, { httpOnly: true, sameSite: 'lax', secure: req.secure, expires, path: '/' });
  }
  function isRememberedDevice(req, user) {
    const token = req.cookies && req.cookies[deviceCookie(user.id)];
    if (!token || !user.mfa_secret) return false;
    const d = q.device.get(sha256(token), user.id, sha256(user.mfa_secret), nowIso());
    if (!d) return false;
    q.touchDevice.run(nowIso(), d.id);
    return true;
  }

  // Middleware: attach req.user / req.session if a valid session cookie exists
  function sessionMiddleware(req, res, next) {
    const token = req.cookies && req.cookies[SESSION_COOKIE];
    if (!token) return next();
    const s = q.session.get(sha256(token));
    if (!s) return next();
    const now = Date.now();
    const idleExpired = now - new Date(s.last_seen_at).getTime() > IDLE_HOURS * 36e5;
    if (new Date(s.expires_at).getTime() < now || idleExpired) {
      q.revoke.run(nowIso(), s.id);
      return next();
    }
    const u = loadUser(s.user_id);
    if (!u || u.status !== 'active') { q.revoke.run(nowIso(), s.id); return next(); }
    q.touch.run(nowIso(), s.id);
    req.session = s;
    if (s.mfa_pending) { req.pendingMfaUser = u; return next(); }
    req.user = u;
    res.locals.user = u;
    res.locals.csrf = s.csrf;
    next();
  }

  function isLocked(email) {
    const since = new Date(Date.now() - LOCK_MINUTES * 6e4).toISOString();
    return q.recentFails.get(email, since, email).c >= MAX_FAILS;
  }

  function checkLogin(email, password, ip) {
    email = String(email || '').trim().toLowerCase();
    if (isLocked(email)) return { error: `Too many failed attempts. Try again in ${LOCK_MINUTES} minutes or ask an administrator to reset your password.` };
    const u = q.userByEmail.get(email);
    const ok = u && u.password_hash && bcrypt.compareSync(String(password || ''), u.password_hash);
    q.attempt.run(email, String(ip || ''), ok && u.status === 'active' ? 1 : 0, nowIso());
    if (!ok) return { error: 'That email and password combination was not recognized.' };
    if (u.status !== 'active') return { error: 'This account is not active. Please contact the office.' };
    return { user: u };
  }

  function hashPassword(pw) { return bcrypt.hashSync(pw, 12); }
  function passwordProblem(pw) {
    if (!pw || pw.length < MIN_PASSWORD) return `Password must be at least ${MIN_PASSWORD} characters.`;
    if (pw.length > 200) return 'Password is too long.';
    return null;
  }

  // One-time invite / reset links
  function issueToken(userId, kind, createdBy, hours) {
    const token = randomToken();
    const now = new Date();
    q.voidTokens.run(now.toISOString(), userId, kind);
    q.insToken.run(sha256(token), userId, kind, createdBy, now.toISOString(), new Date(now.getTime() + hours * 36e5).toISOString());
    return token;
  }
  function peekToken(token) { return token ? q.token.get(sha256(token), nowIso()) : null; }
  function consumeToken(token) { q.useToken.run(nowIso(), sha256(token)); }

  // Guards
  function requireLogin(req, res, next) {
    if (req.user) return next();
    if (req.pendingMfaUser) return res.redirect('/login/mfa');
    if (req.method === 'GET') return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
    next(new HttpError(401, 'Please sign in.'));
  }
  const requirePerm = (...perms) => (req, res, next) => {
    if (!req.user) return requireLogin(req, res, next);
    if (perms.some((p) => req.user.permissions.has(p))) return next();
    next(new HttpError(403, 'You do not have permission to view this page.'));
  };
  const can = (user, perm) => !!(user && user.permissions.has(perm));

  // CSRF: every state-changing request must carry the session's token
  function csrfCheck(req, res, next) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const token = (req.body && req.body._csrf) || req.get('x-csrf-token');
    const expected = req.session && req.session.csrf;
    if (!expected) return next(); // unauthenticated forms (login/setup/token pages) rely on same-origin check below
    if (!token || token.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected))) {
      return next(new HttpError(403, 'Your form expired. Please go back, refresh the page and try again.'));
    }
    next();
  }
  function sameOrigin(req, res, next) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const origin = req.get('origin') || req.get('referer');
    if (!origin) return next();
    try {
      if (new URL(origin).host !== req.get('host')) return next(new HttpError(403, 'Cross-site request blocked.'));
    } catch { return next(new HttpError(403, 'Cross-site request blocked.')); }
    next();
  }

  return {
    loadUser, createSession, destroySession, sessionMiddleware, checkLogin, hashPassword, passwordProblem,
    issueToken, peekToken, consumeToken, requireLogin, requirePerm, can, csrfCheck, sameOrigin,
    revokeAllForUser: (userId) => q.revokeUser.run(nowIso(), userId),
    rememberDevice, isRememberedDevice,
    rememberedDevices: (user) => (user.mfa_secret ? q.devices.all(user.id, sha256(user.mfa_secret), nowIso()) : []),
    forgetDevices: (userId) => q.dropDevices.run(userId),
    completeMfa: (sessionId) => q.clearMfa.run(sessionId),
  };
}

// ---- TOTP (RFC 6238) for optional multifactor authentication ----
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Encode(buf) {
  let bits = 0; let value = 0; let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function base32Decode(s) {
  s = s.replace(/=+$/, '').replace(/\s/g, '').toUpperCase();
  let bits = 0; let value = 0; const out = [];
  for (const c of s) {
    const i = B32.indexOf(c); if (i < 0) continue;
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
function totp(secret, t = Date.now(), step = 30) {
  const counter = Math.floor(t / 1000 / step);
  const buf = Buffer.alloc(8); buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(buf).digest();
  const o = h[h.length - 1] & 15;
  const code = ((h.readUInt32BE(o) & 0x7fffffff) % 1e6).toString().padStart(6, '0');
  return code;
}
function verifyTotp(secret, code) {
  code = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(code)) return false;
  return [-1, 0, 1].some((w) => totp(secret, Date.now() + w * 30000) === code);
}
const newTotpSecret = () => base32Encode(crypto.randomBytes(20));

module.exports = { makeAuth, totp, verifyTotp, newTotpSecret, MIN_PASSWORD, TRUST_DAYS };
