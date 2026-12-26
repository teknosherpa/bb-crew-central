'use strict';
// A two-step code can be remembered for 90 days per device (Kris, 2026-12-26).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, Client, userId, EMAILS, DEMO_PASSWORD } = require('./helpers');
const { totp } = require('../src/auth');

const SECRET = 'JBSWY3DPEHPK3PXP';
let t; let id;
test.before(async () => { t = await startApp(); id = userId(t.db, 'owner'); });
test.after(async () => { await t.stop(); });
test.beforeEach(() => {
  t.db.prepare('DELETE FROM trusted_devices').run();
  t.db.prepare('UPDATE users SET mfa_enabled = 1, mfa_secret = ? WHERE id = ?').run(SECRET, id);
});

async function password(c, who = 'owner', pw = DEMO_PASSWORD) { await c.get('/login'); c.csrf = null; return c.post('/login', { email: EMAILS[who], password: pw, next: '/' }); }
async function code(c, remember) {
  await c.get('/login/mfa');
  return c.post('/login/mfa', { code: totp(SECRET), next: '/', ...(remember ? { remember: '1' } : {}) });
}
const signOut = async (c) => { await c.get('/'); await c.post('/logout', {}); };
const asksForCode = (r) => /^\/login\/mfa/.test(r.location);
async function remembered() { const c = new Client(t.base); assert.ok(asksForCode(await password(c))); assert.equal((await code(c, true)).location, '/'); return c; }

test('a remembered device skips the code but not the password; other devices still need it', async () => {
  const c = await remembered();
  const d = t.db.prepare('SELECT * FROM trusted_devices WHERE user_id = ?').get(id);
  assert.equal(Math.round((new Date(d.expires_at) - new Date(d.created_at)) / 864e5), 90);
  assert.notEqual(d.token_hash, c.cookies[`cc_device_${id}`], 'only a hash is stored');
  await signOut(c);
  assert.equal((await c.get('/admin')).status, 302, 'signed out');
  assert.match((await password(c, 'owner', 'wrong-password')).location, /\/login\?e=/);
  assert.equal((await password(c)).location, '/');
  assert.equal((await c.get('/admin')).status, 200);
  assert.match((await c.get('/profile')).text, /Forget all remembered devices/);
  assert.ok(asksForCode(await password(new Client(t.base))), 'a different device still asks');
});

test('unchecked: the device is not remembered', async () => {
  const c = new Client(t.base); await password(c); await code(c, false);
  await signOut(c);
  assert.ok(asksForCode(await password(c)));
});

test('a wrong code never remembers the device', async () => {
  const c = new Client(t.base); await password(c); await c.get('/login/mfa');
  await c.post('/login/mfa', { code: 'abc', remember: '1' });
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM trusted_devices').get().c, 0);
});

test('expired, forgotten, or reset: the code is asked for again', async () => {
  let c = await remembered(); await signOut(c);
  t.db.prepare("UPDATE trusted_devices SET expires_at = '2020-01-01T00:00:00.000Z'").run();
  assert.ok(asksForCode(await password(c)), 'after 90 days');

  c = await remembered(); await c.get('/profile'); await c.post('/profile/mfa/forget-devices', {}); await signOut(c);
  assert.ok(asksForCode(await password(c)), 'after forgetting devices');

  c = await remembered(); await signOut(c);
  t.db.prepare("UPDATE users SET mfa_secret = 'KRSXG5CTMVRXEZLU' WHERE id = ?").run(id);
  assert.ok(asksForCode(await password(c)), 'after setting up a new authenticator');
});

test("one person's remembered device does not work for someone else", async () => {
  const c = await remembered(); await signOut(c);
  const other = userId(t.db, 'admin');
  t.db.prepare('UPDATE users SET mfa_enabled = 1, mfa_secret = ? WHERE id = ?').run(SECRET, other);
  c.cookies[`cc_device_${other}`] = c.cookies[`cc_device_${id}`];
  assert.ok(asksForCode(await password(c, 'admin')));
});

test('changing the password makes every device ask again', async () => {
  const c = await remembered(); await c.get('/profile');
  await c.post('/profile/password', { current: DEMO_PASSWORD, password: 'another-password-456' });
  await signOut(c);
  assert.ok(asksForCode(await password(c, 'owner', 'another-password-456')));
});
