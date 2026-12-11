'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as } = require('./helpers');
const { pacificToday } = require('../src/util');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

async function mp(c, url, fields) {
  const fd = new FormData(); fd.append('_csrf', c.csrf);
  for (const [k, v] of Object.entries(fields)) [].concat(v).forEach((x) => fd.append(k, String(x)));
  return c.req('POST', url, { body: fd });
}
async function pretrip(c, vid, { skipFluids = false, mileage }) {
  const page = await c.get(`/inspections/new?vehicle=${vid}&kind=pre`);
  const cv = page.text.match(/name="checklist_version_id" value="(\d+)"/)[1];
  const token = page.text.match(/name="client_token" value="([^"]+)"/)[1];
  const items = JSON.parse(t.db.prepare('SELECT items_json FROM inspection_checklist_versions WHERE id = ?').get(cv).items_json);
  const f = { vehicle_id: vid, kind: 'pre', checklist_version_id: cv, client_token: token, mileage, ack: '1' };
  items.forEach((it, i) => { if (!(skipFluids && it.weekly)) f[`r_${i}`] = 'Pass'; });
  return { page, res: await mp(c, '/inspections', f), items };
}

test('inspections: fluids are weekly, required on the first pre-trip of the week, optional after', async () => {
  const admin = await as(t.base, 'admin');
  // The checklist marks fluid items weekly (Fluid levels), not leaks
  const items = JSON.parse(t.db.prepare("SELECT v.items_json FROM inspection_checklists c JOIN inspection_checklist_versions v ON v.checklist_id = c.id AND v.version = c.current_version WHERE c.kind = 'pre' AND c.classification = ''").get().items_json);
  assert.ok(items.find((x) => x.name === 'Fluid levels').weekly);
  assert.ok(!items.find((x) => x.name === 'Visible leaks').weekly);
  // Admin sets the day: today, so the week starts today
  const dow = new Date(`${pacificToday()}T12:00:00Z`).getUTCDay();
  assert.equal((await admin.post('/admin/inspection-checklists/weekly-day', { day: dow })).status, 302);
  assert.match((await admin.get('/admin/inspection-checklists')).text, /~ Fluid levels/);
  await admin.get('/admin/fleet/new');
  await admin.post('/admin/fleet', { unit_number: 'W1', name: 'DEMO Truck', kind: 'Box truck', mileage: '1000' });
  const vid = t.db.prepare("SELECT id FROM vehicles WHERE unit_number = 'W1'").get().id;
  // First pre-trip: fluids required
  let r = await pretrip(admin, vid, { skipFluids: true, mileage: 1010 });
  assert.match(r.page.text, /Weekly · due/);
  assert.equal(r.res.status, 302); assert.match(r.res.location, /\/inspections\/new/, 'rejected without fluids');
  r = await pretrip(admin, vid, { mileage: 1010 });
  assert.match(r.res.location, /\/inspections\/\d+\?done=1/);
  // Second pre-trip the same week: fluids optional, recorded as checked earlier
  r = await pretrip(admin, vid, { skipFluids: true, mileage: 1020 });
  assert.match(r.page.text, /Weekly · done/); assert.match(r.page.text, /Already checked this week/);
  assert.match(r.res.location, /\/inspections\/\d+\?done=1/);
  const last = JSON.parse(t.db.prepare('SELECT results_json FROM inspections WHERE vehicle_id = ? ORDER BY id DESC').get(vid).results_json);
  assert.equal(last.find((x) => x.item === 'Fluid levels').result, 'Checked earlier this week');
  // Change the week start to tomorrow: last week's check no longer counts... (tomorrow's day means week started 6 days ago, so it still counts)
  await admin.post('/admin/inspection-checklists/weekly-day', { day: (dow + 1) % 7 });
  r = await pretrip(admin, vid, { skipFluids: true, mileage: 1030 });
  assert.match(r.res.location, /\?done=1/);
  // Move all of this week's inspections back 8 days: now fluids are due again
  t.db.exec('DROP TRIGGER IF EXISTS insp_locked_fields');
  t.db.prepare("UPDATE inspections SET inspection_date = date(inspection_date, '-8 day') WHERE vehicle_id = ?").run(vid);
  r = await pretrip(admin, vid, { skipFluids: true, mileage: 1040 });
  assert.match(r.page.text, /Weekly · due/);
  assert.match(r.res.location, /\/inspections\/new/);
});
