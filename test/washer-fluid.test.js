'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

test('pre-trip checklist has windshield washer fluid on every trip (not weekly)', () => {
  const c = t.db.prepare("SELECT * FROM inspection_checklists WHERE kind = 'pre'").get();
  const items = JSON.parse(t.db.prepare('SELECT items_json FROM inspection_checklist_versions WHERE checklist_id = ? AND version = ?').get(c.id, c.current_version).items_json);
  const i = items.findIndex((it) => it.name === 'Windshield washer fluid');
  assert.ok(i >= 0, 'item added');
  assert.ok(!items[i].weekly, 'checked every time');
  assert.match(items[i - 1].name, /wiper/i, 'placed after the wipers');
  assert.equal(items.filter((it) => /washer/i.test(it.name)).length, 1);
  const post = t.db.prepare("SELECT * FROM inspection_checklists WHERE kind = 'post'").get();
  assert.doesNotMatch(t.db.prepare('SELECT items_json FROM inspection_checklist_versions WHERE checklist_id = ? AND version = ?').get(post.id, post.current_version).items_json, /washer/i);
});
