'use strict';
// Phone alerts: people turn alerts on for a phone; every notification (such as a new message) is pushed to it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, userId } = require('./helpers');

test('a phone that turned alerts on is buzzed when a message arrives; gone phones are forgotten', async () => {
  const t = await startApp();
  try {
    const push = t.app.locals.push; const sent = [];
    push.sender = async (sub, payload, opts) => { sent.push({ sub, payload: JSON.parse(payload), opts }); if (sub.endpoint.includes('gone')) { const e = new Error('gone'); e.statusCode = 410; throw e; } };
    const crew = await as(t.base, 'crew'); const crewId = userId(t.db, 'crew');
    assert.match((await crew.get('/profile')).text, /Phone Alerts[\s\S]*data-push-key="[\w-]{40,}"/);
    const sub = { endpoint: 'https://push.example.test/abc123456789', p256dh: 'B'.repeat(65), auth: 'a'.repeat(16) };
    const r = await crew.req('POST', '/push/subscribe', { form: sub, headers: { 'x-csrf-token': crew.csrf } });
    assert.equal(r.status, 200);
    assert.equal((await crew.req('POST', '/push/subscribe', { form: { ...sub, endpoint: 'http://insecure' }, headers: { 'x-csrf-token': crew.csrf } })).status, 400);
    push.subscribe(crewId, { ...sub, endpoint: 'https://push.example.test/gone-phone-1' });
    // A direct message to the crew member
    const owner = await as(t.base, 'owner');
    const dm = await owner.post('/messages/direct', { user_id: String(crewId) });
    const ch = Number((dm.location || '').match(/\/messages\/(\d+)/)[1]);
    await owner.post(`/messages/${ch}`, { body: 'Can you **cover** Saturday?' });
    await new Promise((res) => setTimeout(res, 50));
    const mine = sent.filter((x) => x.sub.endpoint === sub.endpoint);
    assert.equal(mine.length, 1);
    assert.match(mine[0].payload.title, /Message from/); assert.equal(mine[0].payload.body, 'Can you cover Saturday?');
    assert.match(mine[0].payload.link, new RegExp(`/messages/${ch}`)); assert.equal(mine[0].opts.urgency, 'normal');
    assert.equal(t.db.prepare("SELECT COUNT(*) c FROM push_subscriptions WHERE endpoint LIKE '%gone%'").get().c, 0, 'gone phone removed');
    await crew.req('POST', '/push/unsubscribe', { form: { endpoint: sub.endpoint }, headers: { 'x-csrf-token': crew.csrf } });
    assert.equal(push.count(crewId), 0);
  } finally { await t.stop(); }
});
