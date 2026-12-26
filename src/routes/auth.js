'use strict';
const express = require('express');
const QRCode = require('qrcode');
const { html, raw, str, isEmail, nowIso, HttpError, displayName } = require('../util');
const { field } = require('../ui');
const { verifyTotp, MIN_PASSWORD, TRUST_DAYS } = require('../auth');

const r = express.Router();

function authCard(req, res, title, inner) {
  const s = req.app.locals.settings();
  res.page({
    title,
    body: html`<section class="auth-wrap">
      <div class="auth-brand">${s.logo_file_id ? html`<img src="/branding/logo" alt="${s.company_name} logo" class="auth-logo">` : html`<div class="wordmark big"><b>BackBreakers</b><i>NW</i></div>`}
        <img class="auth-cc-logo" src="/crew-central-logo.svg" alt="Crew Central" width="240" height="240"></div>
      <div class="card auth-card"><h1>${title}</h1>${inner}</div>
    </section>`,
  });
}

const safeNext = (n) => (typeof n === 'string' && n.startsWith('/') && !n.startsWith('//') ? n : '/');

// ---------- First-run setup: create the first Owner (only when no accounts exist) ----------
r.get('/setup', (req, res) => {
  const { db } = req.app.locals;
  if (db.prepare('SELECT COUNT(*) c FROM users').get().c) return res.redirect('/login');
  authCard(req, res, 'Set up Crew Central', html`
    <p>Create the first Owner account. You can invite everyone else once you are signed in.</p>
    <form method="post" action="/setup" class="stack">
      ${field('Full legal name', html`<input name="legal_name" required autocomplete="name">`)}
      ${field('Preferred name (optional)', html`<input name="preferred_name">`)}
      ${field('Email', html`<input name="email" type="email" required autocomplete="email">`)}
      ${field('Password', html`<input name="password" type="password" required minlength="${MIN_PASSWORD}" autocomplete="new-password">`, `At least ${MIN_PASSWORD} characters.`)}
      <button class="btn btn-primary btn-lg" type="submit">Create Owner account</button>
    </form>`);
});
r.post('/setup', (req, res, next) => {
  const { db, auth, audit, svc } = req.app.locals;
  const create = db.transaction(() => {
    if (db.prepare('SELECT COUNT(*) c FROM users').get().c) throw new HttpError(403, 'Setup has already been completed.');
    const legal = str(req.body.legal_name, 120); const email = str(req.body.email, 200).toLowerCase();
    const pw = String(req.body.password || '');
    if (!legal || !isEmail(email)) throw new HttpError(400, 'Please enter a name and a valid email.');
    const problem = auth.passwordProblem(pw); if (problem) throw new HttpError(400, problem);
    const ownerRole = db.prepare("SELECT id FROM roles WHERE key = 'owner'").get().id;
    const now = nowIso();
    const id = db.prepare(`INSERT INTO users (employee_number, legal_name, preferred_name, email, role_id, status, password_hash, job_title, created_at, updated_at)
      VALUES (?,?,?,?,?, 'active', ?, 'Owner', ?, ?)`).run(svc.nextEmployeeNumber(), legal, str(req.body.preferred_name, 60) || null, email, ownerRole, auth.hashPassword(pw), now, now).lastInsertRowid;
    db.prepare('INSERT INTO employee_status_history (user_id, from_status, to_status, reason, changed_by, changed_at) VALUES (?,?,?,?,?,?)')
      .run(id, null, 'active', 'First Owner account created during setup', id, now);
    audit.log({ ip: req.ip, systemActor: `Setup (${email})` }, 'employee.created', { entityType: 'user', entityId: id, after: { legal_name: legal, email, role: 'owner' }, reason: 'Initial setup' });
    return id;
  });
  try {
    const id = create();
    auth.createSession(res, req, id, false);
    res.flash('ok', 'Welcome to Crew Central. Start by reviewing Company Settings, then add your team.');
    res.redirect('/admin');
  } catch (e) { next(e); }
});

// ---------- Sign in ----------
r.get('/login', (req, res) => {
  const { db } = req.app.locals;
  if (!db.prepare('SELECT COUNT(*) c FROM users').get().c) return res.redirect('/setup');
  if (req.user) return res.redirect(safeNext(req.query.next));
  const err = req.query.e ? html`<div class="flash flash-error">${req.query.e === 'lock' ? 'Too many failed attempts. Please wait 15 minutes or ask an administrator for a reset link.' : 'That email and password combination was not recognized, or the account is not active.'}</div>` : '';
  authCard(req, res, 'Sign in', html`${err}
    <form method="post" action="/login" class="stack">
      <input type="hidden" name="next" value="${safeNext(req.query.next)}">
      ${field('Email', html`<input name="email" type="email" required autocomplete="username" autofocus>`)}
      ${field('Password', html`<input name="password" type="password" required autocomplete="current-password">`)}
      <button class="btn btn-primary btn-lg" type="submit">Sign in</button>
    </form>
    <p class="muted small">Forgot your password? Ask the office or an administrator to send you a reset link.</p>`);
});
r.post('/login', (req, res) => {
  const { auth, db, audit } = req.app.locals;
  const result = auth.checkLogin(req.body.email, req.body.password, req.ip);
  if (result.error) {
    return res.redirect(`/login?e=${result.error.startsWith('Too many') ? 'lock' : '1'}&next=${encodeURIComponent(safeNext(req.body.next))}`);
  }
  const u = result.user;
  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(nowIso(), u.id);
  const remembered = !!u.mfa_enabled && auth.isRememberedDevice(req, u);
  const needsCode = !!u.mfa_enabled && !remembered;
  auth.createSession(res, req, u.id, needsCode);
  if (needsCode) return res.redirect(`/login/mfa?next=${encodeURIComponent(safeNext(req.body.next))}`);
  audit.log({ user: auth.loadUser(u.id), ip: req.ip }, 'auth.signed_in', { entityType: 'user', entityId: u.id, ...(remembered ? { after: { mfa: 'remembered device' } } : {}) });
  res.redirect(safeNext(req.body.next));
});

r.get('/login/mfa', (req, res) => {
  if (!req.pendingMfaUser) return res.redirect('/login');
  authCard(req, res, 'Two-step sign-in', html`
    <p>Enter the 6-digit code from your authenticator app.</p>
    <form method="post" action="/login/mfa" class="stack">
      <input type="hidden" name="_csrf" value="${req.session.csrf}">
      <input type="hidden" name="next" value="${safeNext(req.query.next)}">
      ${field('Code', html`<input name="code" inputmode="numeric" pattern="[0-9 ]{6,7}" required autocomplete="one-time-code" autofocus>`)}
      <label class="check"><input type="checkbox" name="remember" value="1" checked> <span>Remember this device for ${TRUST_DAYS} days. Uncheck this on a shared or public computer.</span></label>
      <button class="btn btn-primary btn-lg" type="submit">Verify</button>
    </form>`);
});
r.post('/login/mfa', (req, res) => {
  const { auth, audit } = req.app.locals;
  const u = req.pendingMfaUser;
  if (!u) return res.redirect('/login');
  if (!verifyTotp(u.mfa_secret, req.body.code)) {
    res.flash('error', 'That code did not match. Codes change every 30 seconds.');
    return res.redirect('/login/mfa');
  }
  auth.completeMfa(req.session.id);
  const remember = req.body.remember === '1';
  if (remember) auth.rememberDevice(res, req, u);
  audit.log({ user: u, ip: req.ip }, 'auth.signed_in', { entityType: 'user', entityId: u.id, after: { mfa: true, device_remembered: remember } });
  res.redirect(safeNext(req.body.next));
});

r.post('/logout', (req, res) => {
  const { auth } = req.app.locals;
  auth.destroySession(req, res);
  res.redirect('/login');
});

// ---------- Invitation and password reset links ----------
function tokenPage(kind) {
  return (req, res) => {
    const { auth } = req.app.locals;
    const t = auth.peekToken(req.params.token);
    if (!t || t.kind !== kind) {
      return authCard(req, res, 'Link expired', html`<p>This link has expired or was already used. Please ask an administrator for a new one.</p>`);
    }
    const u = auth.loadUser(t.user_id);
    if (!u || u.status === 'deactivated' || u.status === 'suspended') return authCard(req, res, 'Account unavailable', html`<p>This account is not active. Please contact the office.</p>`);
    authCard(req, res, kind === 'invite' ? `Welcome, ${u.preferred_name || u.legal_name.split(' ')[0]}` : 'Choose a new password', html`
      <p>${kind === 'invite' ? 'Create a password to activate your Crew Central account.' : 'Enter a new password for your account.'}</p>
      <p class="muted small">Signing in as <b>${u.email}</b></p>
      <form method="post" class="stack">
        ${field('New password', html`<input name="password" type="password" required minlength="${MIN_PASSWORD}" autocomplete="new-password">`, `At least ${MIN_PASSWORD} characters.`)}
        ${field('Confirm password', html`<input name="confirm" type="password" required minlength="${MIN_PASSWORD}" autocomplete="new-password">`)}
        <button class="btn btn-primary btn-lg" type="submit">${kind === 'invite' ? 'Activate my account' : 'Save new password'}</button>
      </form>`);
  };
}
function tokenSubmit(kind) {
  return (req, res, next) => {
    const { auth, db, audit } = req.app.locals;
    const t = auth.peekToken(req.params.token);
    if (!t || t.kind !== kind) return next(new HttpError(400, 'This link has expired or was already used.'));
    const pw = String(req.body.password || '');
    const problem = auth.passwordProblem(pw) || (pw !== req.body.confirm ? 'The two passwords do not match.' : null);
    if (problem) { res.flash('error', problem); return res.redirect(req.originalUrl); }
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(t.user_id);
    if (u.status === 'deactivated' || u.status === 'suspended') return next(new HttpError(403, 'This account is not active.'));
    const now = nowIso();
    db.transaction(() => {
      auth.consumeToken(req.params.token);
      db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(auth.hashPassword(pw), now, u.id);
      if (u.status === 'invited') {
        db.prepare("UPDATE users SET status = 'active' WHERE id = ?").run(u.id);
        db.prepare('INSERT INTO employee_status_history (user_id, from_status, to_status, reason, changed_by, changed_at) VALUES (?,?,?,?,?,?)')
          .run(u.id, 'invited', 'active', 'Employee accepted invitation', u.id, now);
      }
    })();
    auth.revokeAllForUser(u.id);
    auth.forgetDevices(u.id);
    const loaded = auth.loadUser(u.id);
    audit.log({ user: loaded, ip: req.ip }, kind === 'invite' ? 'auth.invitation_accepted' : 'auth.password_reset_completed', { entityType: 'user', entityId: u.id });
    auth.createSession(res, req, u.id, !!u.mfa_enabled);
    res.flash('ok', kind === 'invite' ? `Welcome to Crew Central, ${displayName(u)}.` : 'Your password has been changed.');
    res.redirect(u.mfa_enabled ? '/login/mfa' : (kind === 'invite' && !u.details_confirmed_at ? '/profile/details?welcome=1' : '/'));
  };
}
r.get('/invite/:token', tokenPage('invite'));
r.post('/invite/:token', tokenSubmit('invite'));
r.get('/reset/:token', tokenPage('reset'));
r.post('/reset/:token', tokenSubmit('reset'));

// QR image for MFA setup (only for the signed-in user's own pending secret)
r.get('/profile/mfa/qr.svg', async (req, res, next) => {
  if (!req.user || !req.user.mfa_secret || req.user.mfa_enabled) return next(new HttpError(404, 'Not found'));
  const s = req.app.locals.settings();
  const uri = `otpauth://totp/${encodeURIComponent('Crew Central')}:${encodeURIComponent(req.user.email)}?secret=${req.user.mfa_secret}&issuer=${encodeURIComponent(s.app_name || 'Crew Central')}`;
  res.type('image/svg+xml').set('Cache-Control', 'no-store').send(await QRCode.toString(uri, { type: 'svg', margin: 1 }));
});

module.exports = r;
