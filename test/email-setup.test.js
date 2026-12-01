'use strict';
// Email setup check and plain-language sending errors. Values (especially the password) are never shown.
const test = require('node:test');
const assert = require('node:assert/strict');
const { setupCheck, explainError } = require('../src/email');
const { startApp, as } = require('./helpers');

test('setup check spots misspelled names, spaces in the app password and a mismatched sender', () => {
  const secret = 'abcd efgh ijkl mnop';
  const r = setupCheck({ SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: '587', SMTP_USER: 'crew@example.test', SMTP_PASS: secret, SMTP_FROM: 'Crew Central <office@example.test>', SMPT_PASS: 'x' });
  const text = r.problems.join(' ');
  assert.match(text, /named "SMPT_PASS".*SMTP_PASS/);
  assert.match(text, /contains spaces/);
  assert.match(text, /different address/);
  assert.match(setupCheck({ SMTP_HOST: 'smtp.gmail.com', '587': '587', 'crew@example.test': 'crew@example.test' }).problems.join(' '), /2 settings have a value/);
  assert.ok(!text.includes(secret) && !text.includes('abcd'), 'never shows the password');
  const good = setupCheck({ SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: '587', SMTP_USER: 'crew@example.test', SMTP_PASS: 'abcdefghijklmnop', SMTP_FROM: 'Crew Central <crew@example.test>', APP_URL: 'https://crew.example.test' });
  assert.deepEqual(good.problems, []);
  assert.ok(good.rows.every(([, ok]) => ok));
});

test('sending errors are explained in plain language', () => {
  assert.match(explainError(Object.assign(new Error('Invalid login: 535-5.7.8 Username and Password not accepted'), { responseCode: 535 })), /16-letter app password/);
  assert.match(explainError(Object.assign(new Error('getaddrinfo ENOTFOUND smtp.gmial.com'), { code: 'EDNS' })), /could not be found/);
  assert.match(explainError(Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT' })), /Could not reach/);
});

test('Company Settings shows the setup check to Owners', async () => {
  const t = await startApp();
  try {
    const owner = await as(t.base, 'owner');
    const page = await owner.get('/admin/settings');
    assert.match(page.text, /Email setup check/);
    assert.match(page.text, /<code>SMTP_PASS<\/code> <span class="pill critical">Missing/);
  } finally { await t.stop(); }
});
