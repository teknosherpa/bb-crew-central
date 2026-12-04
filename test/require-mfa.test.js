'use strict';
// Owners and Admins must turn on two-step sign-in (Kris, 2026-12-04). Demo accounts are exempt.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { startApp, as, userId } = require('./helpers');
const { totp } = require('../src/auth');

test('a real Owner is sent to set up two-step sign-in, cannot turn it off, and an Owner can reset someone else', async () => {
  const t = await startApp();
  try {
    t.db.prepare('UPDATE users SET is_demo = 0 WHERE id IN (?, ?)').run(userId(t.db, 'owner'), userId(t.db, 'admin'));
    const owner = await as(t.base, 'owner');
    let r = await owner.get('/admin');
    assert.equal(r.status, 302); assert.equal(r.location, '/profile#two-step');
    assert.equal((await owner.get('/emergency')).status, 200, 'emergency page always reachable');
    const prof = await owner.get('/profile');
    assert.match(prof.text, /Required for Owners and Admins/);
    assert.equal((await owner.post('/admin/settings/invite-message', { invite_message: 'x' })).status, 403);
    await owner.post('/profile/mfa/start', {});
    const secret = t.db.prepare('SELECT mfa_secret FROM users WHERE id = ?').get(userId(t.db, 'owner')).mfa_secret;
    await owner.post('/profile/mfa/enable', { code: totp(secret) });
    assert.equal((await owner.get('/admin')).status, 200, 'works once two-step sign-in is on');
    await owner.post('/profile/mfa/disable', { code: totp(secret) });
    assert.equal(t.db.prepare('SELECT mfa_enabled FROM users WHERE id = ?').get(userId(t.db, 'owner')).mfa_enabled, 1, 'cannot turn it off');
    // Crew members are not affected
    const crew = await as(t.base, 'crew');
    assert.equal((await crew.get('/')).status, 200);
    // Owner resets the admin's two-step sign-in
    t.db.prepare("UPDATE users SET mfa_enabled = 1, mfa_secret = 'JBSWY3DPEHPK3PXP' WHERE id = ?").run(userId(t.db, 'admin'));
    r = await owner.post(`/admin/employees/${userId(t.db, 'admin')}/reset-mfa`, {});
    assert.equal(r.status, 302);
    assert.equal(t.db.prepare('SELECT mfa_enabled FROM users WHERE id = ?').get(userId(t.db, 'admin')).mfa_enabled, 0);
    assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'auth.mfa_reset'").get());
  } finally { await t.stop(); }
});

test('the server console script resets two-step sign-in for a locked-out Owner', async () => {
  const t = await startApp();
  try {
    const id = userId(t.db, 'owner');
    t.db.prepare("UPDATE users SET mfa_enabled = 1, mfa_secret = 'JBSWY3DPEHPK3PXP' WHERE id = ?").run(id);
    const email = t.db.prepare('SELECT email FROM users WHERE id = ?').get(id).email;
    const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'reset-mfa.js'), email], { env: { ...process.env, DATA_DIR: t.dataDir } }).toString();
    assert.match(out, /reset/);
    assert.equal(t.db.prepare('SELECT mfa_enabled FROM users WHERE id = ?').get(id).mfa_enabled, 0);
  } finally { await t.stop(); }
});
