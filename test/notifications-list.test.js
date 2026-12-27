'use strict';
// Unread notifications are listed first; read ones shrink to one line (Kris, 2026-12-27).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, userId } = require('./helpers');

let t; let id;
test.before(async () => { t = await startApp(); id = userId(t.db, 'crew'); });
test.after(async () => { await t.stop(); });
test.beforeEach(() => { t.db.prepare('DELETE FROM email_outbox').run(); t.db.prepare('DELETE FROM notifications').run(); });

const add = (title, { read = false, link = null, body = `${title} details` } = {}) => Number(t.db.prepare('INSERT INTO notifications (user_id, kind, title, body, link, priority, created_at, read_at) VALUES (?,?,?,?,?,?,?,?)')
  .run(id, 'test', title, body, link, 'normal', '2026-12-20T18:00:00.000Z', read ? '2026-12-21T18:00:00.000Z' : null).lastInsertRowid);
const row = (text, n) => text.split('<li').find((li) => li.includes(n));

test('unread come first, even when older; read ones are one line without the message', async () => {
  add('Older unread'); add('Newer read', { read: true, link: '/requests' }); add('Newest unread');
  const { text } = await (await as(t.base, 'crew')).get('/notifications');
  const at = ['Newest unread', 'Older unread', 'Newer read'].map((x) => text.indexOf(x));
  assert.ok(at[0] > 0 && at[0] < at[1] && at[1] < at[2], at.join());
  assert.match(row(text, 'Older unread'), /Older unread details/);
  assert.match(row(text, 'Newer read'), /notif-line/);
  assert.doesNotMatch(row(text, 'Newer read'), /Newer read details/);
});

test('opening a notification moves it to the read list; with no page to open its message can still be expanded', async () => {
  const n = add('Shop closed Friday'); add('Still unread');
  const c = await as(t.base, 'crew');
  assert.equal((await c.get(`/notifications/${n}`)).location, '/notifications');
  const { text } = await c.get('/notifications');
  assert.ok(text.indexOf('Still unread') < text.indexOf('Shop closed Friday'));
  assert.match(row(text, 'Shop closed Friday'), /<details>[\s\S]*Shop closed Friday details/);
});

test('an old unread notification is not pushed off the list by 100 newer read ones', async () => {
  add('Do not miss this'); for (let i = 0; i < 110; i += 1) add(`Read ${i}`, { read: true });
  assert.match((await (await as(t.base, 'crew')).get('/notifications')).text, /Do not miss this/);
});

test('mark all read leaves only the read list', async () => {
  add('One'); add('Two');
  const c = await as(t.base, 'crew'); await c.get('/notifications'); await c.post('/notifications/read-all', {});
  const { text } = await c.get('/notifications');
  assert.doesNotMatch(text, /class="unread|Mark all read/); assert.match(text, /notif-line/);
});
