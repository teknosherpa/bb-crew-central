'use strict';
// Kris, 2026-12-07: every employee's phone number shows in the Employee Directory (Owner setting, on by default).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, userId } = require('./helpers');

test('the directory shows every phone number unless the Owner turns it off', async () => {
  const t = await startApp();
  try {
    t.db.prepare('UPDATE users SET phone = ?, directory_show_phone = 0 WHERE id = ?').run('(360) 555-0142', userId(t.db, 'lead'));
    const crew = await as(t.base, 'crew');
    assert.match((await crew.get('/directory')).text, /href="tel:3605550142">\(360\) 555-0142/);
    const owner = await as(t.base, 'owner');
    assert.match((await owner.get('/admin/settings')).text, /Show every employee&#39;s phone number|Show every employee's phone number/);
    await owner.post('/admin/settings/directory-phones', {});
    assert.equal(t.db.prepare("SELECT value FROM settings WHERE key = 'directory_phones_all'").get().value, '0');
    assert.doesNotMatch((await crew.get('/directory')).text, /555-0142/);
    assert.equal((await crew.post('/admin/settings/directory-phones', { directory_phones_all: '1' })).status, 403);
  } finally { await t.stop(); }
});
