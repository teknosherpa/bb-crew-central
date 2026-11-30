'use strict';
// Phase 7 security testing: every route is checked for sign-in and role restrictions, plus CSRF, cross-origin
// requests, security headers, cookie flags, HTML escaping and hostile search input.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, Client, userId } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

function routes(method) {
  const out = [];
  const walk = (stack) => { for (const l of stack) { if (l.route) { if (l.route.methods[method]) out.push(l.route.path); } else if (l.handle && l.handle.stack) walk(l.handle.stack); } };
  walk(t.app.router.stack);
  return [...new Set(out)].filter((p) => typeof p === 'string');
}
const concrete = (p) => p.replace(/:fmt/g, 'csv').replace(/:key/g, 'employee-directory').replace(/:guide/g, 'admin').replace(/:[a-zA-Z]+/g, '1');
// Pages that are deliberately reachable without signing in.
const PUBLIC = new Set(['/healthz', '/setup', '/login', '/login/mfa', '/invite/:token', '/reset/:token', '/v/:token', '/branding/logo']);

test('every page requires sign-in except the deliberate public pages', async () => {
  const anon = new Client(t.base);
  const gets = routes('get');
  assert.ok(gets.length > 150, 'route list was collected');
  for (const p of gets) {
    if (PUBLIC.has(p)) continue;
    const r = await anon.get(concrete(p));
    assert.ok((r.status === 302 && /\/login/.test(r.location || '')) || [401, 403, 404].includes(r.status), `${p} answered ${r.status} without sign-in`);
    assert.doesNotMatch(r.text, /DEMO (Crew|Lead|Owner|Admin)/, `${p} leaked a name without sign-in`);
  }
  for (const p of routes('post')) {
    if (['/login', '/login/mfa', '/setup', '/invite/:token', '/reset/:token', '/forgot', '/logout'].includes(p)) continue;
    const r = await anon.post(concrete(p), {}, { csrf: false });
    assert.ok([302, 401, 403].includes(r.status) && (r.status !== 302 || /\/login/.test(r.location || '')), `POST ${p} answered ${r.status} without sign-in`);
  }
});

test('crew members cannot open any management, compliance or confidential page', async () => {
  const crew = await as(t.base, 'crew');
  const mgmt = routes('get').filter((p) => /^\/(admin|compliance)\b/.test(p));
  assert.ok(mgmt.length > 50);
  for (const p of mgmt) {
    const r = await crew.get(concrete(p));
    assert.ok([403, 404].includes(r.status), `crew opened ${p} (${r.status})`);
  }
  const { REPORTS } = require('../src/reports/definitions');
  for (const d of REPORTS) {
    if ([].concat(d.perm).some((p) => ['reports.view'].includes(p))) continue;
    const r = await crew.get(`/reports/${d.key}?run=1`);
    assert.ok([403, 404].includes(r.status), `crew ran report ${d.key} (${r.status})`);
  }
  // Crew can never post management actions.
  for (const p of routes('post').filter((x) => /^\/(admin|compliance)\b/.test(x))) {
    const r = await crew.post(concrete(p), {});
    assert.ok([400, 403, 404].includes(r.status), `crew POST ${p} answered ${r.status}`);
  }
});

test('one employee cannot read another employee\'s private records', async () => {
  const lead = await as(t.base, 'lead');
  const crew = await as(t.base, 'crew');
  const r = await crew.post('/feedback', { pathway: 'standard', category: 'General feedback', title: 'Private idea', description: 'Mine only', privacy: 'identified' });
  const id = Number(r.location.match(/(\d+)$/)[1]);
  assert.equal((await lead.get(`/feedback/${id}`)).status, 404);
  const junk = await as(t.base, 'junk');
  assert.equal((await junk.get(`/admin/employees/${userId(t.db, 'crew')}`)).status, 403);
});

test('forms are protected against cross-site request forgery', async () => {
  const crew = await as(t.base, 'crew');
  const noToken = await crew.post('/feedback', { pathway: 'standard', category: 'General feedback', title: 'x', description: 'x', privacy: 'identified' }, { csrf: false });
  assert.equal(noToken.status, 403);
  const badToken = await crew.post('/feedback', { _csrf: 'forged', pathway: 'standard', category: 'General feedback', title: 'x', description: 'x', privacy: 'identified' });
  assert.equal(badToken.status, 403);
  const cross = await crew.req('POST', '/feedback', { form: { pathway: 'standard', category: 'General feedback', title: 'x', description: 'x', privacy: 'identified' }, headers: { origin: 'https://evil.example' } });
  assert.equal(cross.status, 403);
  assert.equal(t.db.prepare("SELECT COUNT(*) c FROM feedback_items WHERE title = 'x'").get().c, 0);
});

test('security headers and cookie flags', async () => {
  const anon = new Client(t.base);
  const r = await anon.get('/login');
  const csp = r.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'self'/);
  assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/, 'no inline scripts allowed');
  assert.match(csp, /frame-ancestors 'none'|frame-ancestors 'self'/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(r.headers.get('referrer-policy'));
  assert.equal(r.headers.get('x-powered-by'), null);
  const login = await anon.post('/login', { email: 'owner@demo.crewcentral.test', password: 'demo-password-123', next: '/' });
  const cookie = login.headers.getSetCookie().find((c) => /^cc_|session|sid/i.test(c)) || login.headers.getSetCookie()[0];
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=(Lax|Strict)/i);
  // Wrong passwords never reveal whether the account exists.
  const bad1 = await new Client(t.base).post('/login', { email: 'owner@demo.crewcentral.test', password: 'nope-nope-nope' }, { csrf: false });
  const bad2 = await new Client(t.base).post('/login', { email: 'nobody@demo.crewcentral.test', password: 'nope-nope-nope' }, { csrf: false });
  assert.equal(bad1.status, bad2.status);
});

test('user-entered text is escaped everywhere it is shown', async () => {
  const crew = await as(t.base, 'crew');
  const evil = '<script>alert("x")</script><img src=x onerror=alert(1)>';
  const r = await crew.post('/feedback', { pathway: 'standard', category: 'General feedback', title: evil, description: evil, privacy: 'identified' });
  const id = Number(r.location.match(/(\d+)$/)[1]);
  for (const page of [await crew.get(`/feedback/${id}`), await (await as(t.base, 'owner')).get(`/admin/suggestions/${id}`)]) {
    assert.doesNotMatch(page.text, /<script>alert/);
    assert.doesNotMatch(page.text, /<img src=x/);
    assert.match(page.text, /&lt;script&gt;/);
  }
});

test('hostile search and filter input is handled safely', async () => {
  const owner = await as(t.base, 'owner');
  for (const u of ["/directory?q=' OR 1=1 --", '/messages/search?q=%22%3B DROP TABLE users%3B --', "/admin/employees?q=') UNION SELECT email FROM sessions --", '/reports/employee-activity?run=1&employee=1 OR 1=1&from=not-a-date', '/admin/suggestions?status=<x>&pathway=../../etc']) {
    const r = await owner.get(encodeURI(u).replace(/%25/g, '%'));
    assert.ok([200, 400].includes(r.status), `${u} answered ${r.status}`);
    assert.doesNotMatch(r.text, /SqliteError|SQLITE_|Internal error/, u);
  }
  assert.ok(t.db.prepare('SELECT COUNT(*) c FROM users').get().c > 0);
  // Path traversal on file downloads.
  assert.ok([400, 403, 404].includes((await owner.get('/files/..%2F..%2Fcrew-central.db')).status));
  assert.equal((await owner.get('/help/..%2F..%2Fpackage.json')).status, 404);
});
