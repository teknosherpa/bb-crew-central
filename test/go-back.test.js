'use strict';
// Error pages lead back to the page the person came from, so they can fix the entry (Kris, 2026-12-30).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as } = require('./helpers');

let t; let c;
test.before(async () => { t = await startApp(); c = await as(t.base, 'crew'); });
test.after(async () => { await t.stop(); });

test('a wrong entry offers the form again instead of Home', async () => {
  const r = await c.post('/time-off', { request_type: 'hours' }, { headers: { referer: `${t.base}/time-off/new?x=1` } });
  assert.equal(r.status, 400);
  assert.match(r.text, /href="\/time-off\/new\?x=1" data-go-back="[^"]+" data-status="400">Go back and fix it</);
  assert.doesNotMatch(r.text, /Back to home/);
});
test('not allowed and not found pages say Go back', async () => {
  assert.match((await c.req('GET', '/nope', { headers: { referer: `${t.base}/fleet` } })).text, /href="\/fleet"[^>]*>Go back</);
  assert.match((await c.req('GET', '/admin/roles', { headers: { referer: `${t.base}/fleet` } })).text, /href="\/fleet"[^>]*>Go back</);
});
test('with no earlier page, or one on another site, Home is offered', async () => {
  for (const headers of [{}, { referer: 'https://example.com/x' }, { referer: `${t.base}/nope` }, { referer: 'javascript:alert(1)' }]) assert.match((await c.req('GET', '/nope', { headers })).text, /href="\/">Back to home</);
});
