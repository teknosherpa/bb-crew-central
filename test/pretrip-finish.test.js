'use strict';
// A pre-trip that was started has to be finished; one that was only opened leaves nothing behind (Kris, 2026-12-29).
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as } = require('./helpers');

let t; let v1; let v2; let crew;
const HTML = { headers: { accept: 'text/html' } };
const go = (c, url) => c.req('GET', url, HTML);
const drafts = () => t.db.prepare('SELECT * FROM pretrip_drafts ORDER BY id').all();
const formOf = (v) => `/inspections/new?vehicle=${v}&kind=pre`;
async function open(c, v) {
  const p = await go(c, formOf(v)); assert.equal(p.status, 200);
  return { text: p.text, cv: p.text.match(/name="checklist_version_id" value="(\d+)"/)[1], token: p.text.match(/name="client_token" value="([^"]+)"/)[1], items: [...new Set(p.text.match(/name="r_\d+"/g))].map((x) => x.slice(6, -1)) };
}
const save = async (c, v, f, answers) => JSON.parse((await c.post('/inspections/draft', { vehicle_id: v, checklist_version_id: f.cv, client_token: f.token, answers: JSON.stringify(answers) })).text);
const full = (v, f, miles) => ({ vehicle_id: v, kind: 'pre', checklist_version_id: f.cv, client_token: f.token, mileage: miles, ack: '1', ...Object.fromEntries(f.items.map((k) => [k, 'Pass'])) });

test.before(async () => {
  t = await startApp();
  const admin = await as(t.base, 'admin');
  for (const n of ['P1', 'P2']) await admin.post('/admin/fleet', { unit_number: n, name: `DEMO ${n}`, kind: 'Box truck' });
  [v1, v2] = ['P1', 'P2'].map((n) => t.db.prepare('SELECT id FROM vehicles WHERE unit_number = ?').get(n).id);
  crew = await as(t.base, 'crew');
});
test.after(async () => { await t.stop(); });
test.beforeEach(() => { t.db.prepare('DELETE FROM pretrip_drafts').run(); });

test('opening a pre-trip and leaving records nothing', async () => {
  const f = await open(crew, v1);
  assert.match(f.text, /data-pretrip-note role="status" hidden/);
  assert.equal((await save(crew, v1, f, {})).id, null);
  assert.equal(drafts().length, 0);
  assert.equal((await go(crew, '/')).status, 200);
});

test('after the first answer, other pages lead back to it until it is submitted', async () => {
  const f = await open(crew, v1);
  assert.equal((await save(crew, v1, f, { mileage: '100', bogus: 'x' })).rev, 1);
  assert.equal(drafts()[0].answers_json, '{"mileage":"100"}');
  for (const p of ['/', '/my-work', '/driving', formOf(v2), `/inspections/new?vehicle=${v1}&kind=post`, '/inspections/new']) assert.equal((await go(crew, p)).location, formOf(v1), p);
  for (const p of ['/emergency', '/incidents/new', '/contact-management']) assert.equal((await go(crew, p)).status, 200, p);
  assert.equal((await save(crew, v2, f, { mileage: '5' })).other, formOf(v1), 'one at a time');
  const back = await open(crew, v1);
  assert.match(back.text, /data-answers="{&quot;mileage&quot;:&quot;100&quot;}"/); assert.doesNotMatch(back.text, /role="status" hidden/);
  assert.equal((await go(await as(t.base, 'junk'), '/')).status, 200, 'nobody else is affected');
  // An incomplete submission does not release it
  await crew.post('/inspections', { ...full(v1, back, 100), ack: '' });
  assert.equal((await go(crew, '/')).location, formOf(v1));
  const r = await crew.post('/inspections', full(v1, back, 100));
  assert.match(r.location, /^\/inspections\/\d+\?done=1/);
  assert.equal(drafts().length, 0); assert.equal((await go(crew, '/')).status, 200);
  assert.match((await save(crew, v1, back, { mileage: '100' })).done, /^\/inspections\/\d+/, 'a late save does not reopen it');
  assert.equal(drafts().length, 0);
});

test('clearing the only answer means it was not started', async () => {
  const f = await open(crew, v1);
  await save(crew, v1, f, { mileage: '1' }); assert.equal(drafts().length, 1);
  await save(crew, v1, f, {}); assert.equal(drafts().length, 0);
});

test('cancelling needs a reason, and management can see it', async () => {
  const f = await open(crew, v1); await save(crew, v1, f, { mileage: '200' });
  assert.equal((await crew.post('/inspections/draft/cancel', { reason: ' ' })).status, 400);
  assert.equal((await go(crew, '/')).location, formOf(v1));
  await crew.post('/inspections/draft/cancel', { reason: 'DEMO wrong truck' });
  assert.equal((await go(crew, '/')).status, 200);
  const page = (await (await as(t.base, 'admin')).get('/admin/inspections')).text;
  assert.match(page, /Pre-Trips Started but Not Submitted[\s\S]*Unit P1[\s\S]*Cancelled[\s\S]*DEMO wrong truck/);
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'inspection.pretrip_cancelled'").get());
});

test('left for 12 hours, it closes as not finished and the next one starts blank', async () => {
  const f = await open(crew, v1); await save(crew, v1, f, { mileage: '300' });
  t.db.prepare('UPDATE pretrip_drafts SET started_at = ?').run(new Date(Date.now() - 13 * 36e5).toISOString());
  assert.equal((await go(crew, '/')).status, 200);
  assert.equal(drafts()[0].status, 'not_finished');
  assert.doesNotMatch((await open(crew, v1)).text, /data-answers/);
  assert.match((await (await as(t.base, 'admin')).get('/admin/inspections')).text, /Not finished/);
});

test('retiring the truck releases the person', async () => {
  const f = await open(crew, v2); await save(crew, v2, f, { mileage: '1' });
  t.db.prepare("UPDATE vehicles SET status = 'retired' WHERE id = ?").run(v2);
  assert.equal((await go(crew, '/')).status, 200);
  t.db.prepare("UPDATE vehicles SET status = 'available' WHERE id = ?").run(v2);
});

test('answers follow their items when the checklist changes', () => {
  const { remap } = require('../src/pretrip');
  assert.deepEqual(remap({ mileage: '1', r_0: 'Pass', r_1: 'Defect Identified', d_1: 'x' }, [{ name: 'Gone' }, { name: 'Tires' }], [{ name: 'New' }, { name: 'Horn' }, { name: 'Tires' }]), { mileage: '1', r_2: 'Defect Identified', d_2: 'x' });
});
