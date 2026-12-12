'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

test('compliance: Owners can remove gap lines in edit mode and restore them; others cannot', async () => {
  const owner = await as(t.base, 'owner'); const admin = await as(t.base, 'admin');
  const C = require('../src/compliance');
  t.db.prepare("UPDATE compliance_requirements SET status = 'active'").run();
  const before = C.gaps(t.db).filter((g) => !g.exception);
  assert.ok(before.length >= 2, `need gaps to test (have ${before.length})`);
  const page = await owner.get('/compliance/gaps');
  assert.match(page.text, /Edit \(remove lines\)/);
  assert.doesNotMatch((await admin.get('/compliance/gaps')).text, /Edit \(remove lines\)/);
  const edit = await owner.get('/compliance/gaps?edit=1');
  assert.match(edit.text, /name="gap_keys"/); assert.match(edit.text, /Remove checked/);
  const keys = before.slice(0, 2).map((g) => g.rkey);
  assert.equal((await admin.post('/compliance/gaps/remove', { gap_keys: keys })).status, 403);
  const r = await owner.post('/compliance/gaps/remove', { gap_keys: keys, back: '/compliance/gaps?edit=1' });
  assert.equal(r.status, 302); assert.equal(r.location, '/compliance/gaps?edit=1');
  assert.equal(C.gaps(t.db).filter((g) => !g.exception).length, before.length - 2);
  assert.match((await owner.get('/compliance/gaps')).text, /2 gap lines are removed/);
  assert.match((await owner.get('/admin/launch')).text, /2 gap analysis lines are removed/);
  assert.equal((await admin.get('/compliance/gaps/removed')).status, 403);
  assert.match((await owner.get('/compliance/gaps/removed')).text, /Restore all/);
  await owner.post('/compliance/gaps/restore', { gap_keys: keys[0] });
  assert.equal(C.gaps(t.db).filter((g) => !g.exception).length, before.length - 1);
  await owner.post('/compliance/gaps/restore', { all: 1 });
  assert.equal(C.gaps(t.db).filter((g) => !g.exception).length, before.length);
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'compliance.gaps_removed'").get());
});
