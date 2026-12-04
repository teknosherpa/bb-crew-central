'use strict';
// Owners can add their own message to employee invitation emails.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as } = require('./helpers');
const EMP = require('../src/routes/employees');

test('the invitation message is saved in settings and placed at the top of invitation emails', async () => {
  const t = await startApp();
  try {
    const owner = await as(t.base, 'owner');
    assert.match((await owner.get('/admin/settings')).text, /Invitation Message/);
    await owner.post('/admin/settings/invite-message', { invite_message: 'Welcome to the team! Call the office with questions.' });
    assert.equal(t.db.prepare("SELECT value FROM settings WHERE key = 'invite_message'").get().value, 'Welcome to the team! Call the office with questions.');
    const sent = [];
    const app = { locals: { email: { sendNow: async (m) => sent.push(m) }, settings: () => ({ company_name: 'BackBreakersNW', app_url: 'https://crew.example.test', invite_message: 'Welcome to the team! Call the office with questions.' }) } };
    const u = { email: 'new@example.test', legal_name: 'Pat New', preferred_name: null };
    await EMP.emailLink(app, u, 'invite', 'tok', 'http://x');
    assert.match(sent[0].body, /^Hi Pat New,\n\nWelcome to the team! Call the office with questions\.\n\nYou've been invited/);
    await EMP.emailLink(app, u, 'invite', 'tok', 'http://x', 'See you Monday.');
    assert.match(sent[1].body, /\n\nSee you Monday\.\n\nYou've been invited/);
    assert.doesNotMatch(sent[1].body, /Welcome to the team/);
    await EMP.emailLink(app, u, 'invite', 'tok', 'http://x', '');
    assert.match(sent[2].body, /^Hi Pat New,\n\nYou've been invited/);
    await EMP.emailLink(app, u, 'reset', 'tok', 'http://x');
    assert.doesNotMatch(sent[3].body, /Welcome to the team/);
    const crew = await as(t.base, 'crew'); await crew.get('/');
    assert.equal((await crew.post('/admin/settings/invite-message', { invite_message: 'x' })).status, 403);
  } finally { await t.stop(); }
});
