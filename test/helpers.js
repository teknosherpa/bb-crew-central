'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createApp } = require('../src/app');

const DEMO_PASSWORD = 'demo-password-123';

async function startApp({ seed = true } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-test-'));
  if (seed) execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'seed-demo.js')], { env: { ...process.env, DATA_DIR: dataDir, DEMO_PASSWORD }, stdio: 'ignore' });
  const app = createApp({ dataDir });
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    app, base, dataDir, db: app.locals.db,
    async stop() { await new Promise((r) => server.close(r)); app.locals.close(); fs.rmSync(dataDir, { recursive: true, force: true }); },
  };
}

// Minimal browser-like client with a cookie jar and CSRF handling.
class Client {
  constructor(base) { this.base = base; this.cookies = {}; this.csrf = null; }
  cookieHeader() { return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; '); }
  store(res) {
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';'); const i = kv.indexOf('=');
      const k = kv.slice(0, i); const v = kv.slice(i + 1);
      if (!v || /expires=Thu, 01 Jan 1970/i.test(c)) delete this.cookies[k]; else this.cookies[k] = v;
    }
  }
  async req(method, url, { form, body, headers = {}, csrf = true } = {}) {
    const h = { cookie: this.cookieHeader(), origin: this.base, ...headers };
    let payload = body;
    if (form) {
      const p = new URLSearchParams();
      if (csrf && this.csrf && !('_csrf' in form)) p.append('_csrf', this.csrf);
      for (const [k, v] of Object.entries(form)) [].concat(v).forEach((x) => p.append(k, String(x)));
      payload = p; h['content-type'] = 'application/x-www-form-urlencoded';
    }
    const res = await fetch(this.base + url, { method, headers: h, body: payload, redirect: 'manual' });
    this.store(res);
    const buf = Buffer.from(await res.arrayBuffer());
    const text = /text|json|html/.test(res.headers.get('content-type') || '') ? buf.toString('utf8') : '';
    const m = text.match(/name="_csrf" value="([^"]+)"/);
    if (m) this.csrf = m[1];
    return { status: res.status, headers: res.headers, text, buf, location: res.headers.get('location') };
  }
  get(url) { return this.req('GET', url); }
  post(url, form, opts = {}) { return this.req('POST', url, { form, ...opts }); }
  async login(email, password = DEMO_PASSWORD) {
    await this.get('/login');
    const r = await this.post('/login', { email, password, next: '/' });
    if (r.status !== 302 || !r.location.endsWith('/')) throw new Error(`login failed for ${email}: ${r.status} ${r.location}`);
    await this.get('/'); // pick up CSRF token
    return this;
  }
}

const EMAILS = {
  owner: 'owner@demo.crewcentral.test', admin: 'admin@demo.crewcentral.test', lead: 'lead@demo.crewcentral.test',
  crew: 'crew@demo.crewcentral.test', junk: 'junk@demo.crewcentral.test',
};
async function as(base, who) { return new Client(base).login(EMAILS[who]); }
const userId = (db, who) => db.prepare('SELECT id FROM users WHERE email = ?').get(EMAILS[who]).id;

module.exports = { startApp, Client, as, userId, EMAILS, DEMO_PASSWORD };
