'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, userId } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

async function postMultipart(c, url, fields, files = []) {
  const fd = new FormData();
  fd.append('_csrf', c.csrf);
  for (const [k, v] of Object.entries(fields)) [].concat(v).forEach((x) => fd.append(k, String(x)));
  for (const { field = 'files', name, type, content } of files) fd.append(field, new Blob([content], { type }), name);
  return c.req('POST', url, { body: fd });
}
const idFrom = (loc) => Number(loc.match(/\/(\d+)(?:[/?#]|$)/)[1]);
const locId = () => t.db.prepare("SELECT id FROM locations WHERE status = 'active' ORDER BY id").get().id;
let unitSeq = 100;

async function newVehicle(admin, extra = {}) {
  await admin.get('/admin/fleet/new');
  const r = await postMultipart(admin, '/admin/fleet', { unit_number: String(unitSeq++), name: 'DEMO 26ft box truck', kind: 'Box truck', location_id: locId(), mileage: '50000', inspection_days: ['1', '2', '3', '4', '5', '6', '0'], ...extra });
  assert.equal(r.status, 302, r.text);
  return idFrom(r.location);
}
async function inspect(c, vehicleId, kind, { defectOn = null, mileage = 50010, unsafe = false } = {}) {
  const page = await c.get(`/inspections/new?vehicle=${vehicleId}&kind=${kind}`);
  assert.equal(page.status, 200, page.text);
  const cv = page.text.match(/name="checklist_version_id" value="(\d+)"/)[1];
  const token = page.text.match(/name="client_token" value="([^"]+)"/)[1];
  const n = (page.text.match(/name="r_(\d+)"/g) || []).map((x) => Number(x.match(/\d+/)[0])).reduce((a, b) => Math.max(a, b), -1) + 1;
  const fields = { vehicle_id: vehicleId, kind, checklist_version_id: cv, client_token: token, mileage, ack: '1' };
  if (kind === 'post') fields.fuel = page.text.match(/name="fuel"[^>]*>[\s\S]*?<option value="([^"]+)"/)[1];
  for (let i = 0; i < n; i++) fields[`r_${i}`] = 'Pass';
  if (defectOn !== null) { fields[`r_${defectOn}`] = 'Defect Identified'; fields[`d_${defectOn}`] = 'Problem found during DEMO test'; }
  if (unsafe) fields.unsafe = '1';
  return postMultipart(c, '/inspections', fields);
}

test('vehicles: admin creates, crew sees driver page; QR link needs sign-in; crew cannot reach fleet admin', async () => {
  const admin = await as(t.base, 'admin');
  const id = await newVehicle(admin, { vin: '1FTFW1E50NFA00001', plate: 'DEMO123' });
  const v = t.db.prepare('SELECT * FROM vehicles WHERE id = ?').get(id);
  assert.equal(v.mileage, 50000);
  assert.ok(t.db.prepare("SELECT 1 FROM vehicle_status_history WHERE vehicle_id = ? AND kind = 'created'").get(id));
  // VINs are validated
  await admin.get('/admin/fleet/new');
  assert.equal((await postMultipart(admin, '/admin/fleet', { unit_number: '999', name: 'Bad VIN', vin: 'IOQ' })).status, 400);

  const anon = await fetch(`${t.base}/v/${v.qr_token}`, { redirect: 'manual' });
  assert.equal(anon.status, 302);
  assert.match(anon.headers.get('location'), /\/login/);
  const crew = await as(t.base, 'crew');
  const qr = await crew.get(`/v/${v.qr_token}`);
  assert.equal(qr.status, 302);
  assert.equal(qr.location, `/fleet/${id}`);
  assert.equal((await crew.get(`/fleet/${id}`)).status, 200);
  for (const url of ['/admin/fleet', `/admin/fleet/${id}`, '/admin/fleet/new', '/admin/equipment', '/admin/maintenance', '/admin/inspections', '/admin/fleet/labels', '/reports/fleet-inventory', '/reports/vehicle-expenses']) {
    assert.ok([403, 404].includes((await crew.get(url)).status), url);
  }
  // Manager-level (fleet.view) can view but not edit; and can't see costs
  const lead = await as(t.base, 'lead');
  const leadView = await lead.get('/admin/fleet');
  if (leadView.status === 200) {
    assert.ok([403, 404].includes((await lead.get('/admin/fleet/new')).status));
    assert.ok([403, 404].includes((await lead.get('/reports/vehicle-expenses')).status));
  }
  // Labels render QR codes
  const labels = await admin.get('/admin/fleet/labels');
  assert.equal(labels.status, 200);
  assert.match(labels.text, /<svg/);
});

test('inspections: critical defect puts vehicle out of service; only return-to-service clears it; mileage cannot go backward', async () => {
  const admin = await as(t.base, 'admin');
  const id = await newVehicle(admin);
  const crew = await as(t.base, 'crew');
  // Clean pre-trip
  const ok = await inspect(crew, id, 'pre', { mileage: 50010 });
  assert.equal(ok.status, 302, ok.text);
  assert.equal(t.db.prepare('SELECT mileage FROM vehicles WHERE id = ?').get(id).mileage, 50010);
  // Lower mileage is refused (redirect back with error, no inspection saved)
  const before = t.db.prepare('SELECT COUNT(*) c FROM inspections WHERE vehicle_id = ?').get(id).c;
  const low = await inspect(crew, id, 'post', { mileage: 40000 });
  assert.equal(low.status, 302);
  assert.match(low.location, /inspections\/new/);
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM inspections WHERE vehicle_id = ?').get(id).c, before);

  // Critical item (first pre-trip item that is critical)
  const cv = t.db.prepare("SELECT v.items_json FROM inspection_checklists c JOIN inspection_checklist_versions v ON v.checklist_id = c.id AND v.version = c.current_version WHERE c.kind = 'pre' AND c.classification = ''").get();
  const critIdx = JSON.parse(cv.items_json).findIndex((x) => x.critical);
  assert.ok(critIdx >= 0, 'checklist has a critical item');
  const bad = await inspect(crew, id, 'pre', { mileage: 50020, defectOn: critIdx });
  assert.equal(bad.status, 302, bad.text);
  assert.equal(t.db.prepare('SELECT status FROM vehicles WHERE id = ?').get(id).status, 'out_of_service');
  const insp = t.db.prepare('SELECT * FROM inspections WHERE vehicle_id = ? ORDER BY id DESC').get(id);
  assert.equal(insp.critical, 1);
  const defect = t.db.prepare('SELECT * FROM inspection_defects WHERE inspection_id = ?').get(insp.id);
  assert.ok(defect.maintenance_request_id, 'maintenance request created');
  assert.equal(t.db.prepare('SELECT priority FROM maintenance_requests WHERE id = ?').get(defect.maintenance_request_id).priority, 'Critical Safety Issue');
  // Inspection records are immutable
  assert.throws(() => t.db.prepare('UPDATE inspections SET results_json = ? WHERE id = ?').run('[]', insp.id), /immutable|preserved|cannot/);
  assert.throws(() => t.db.prepare('DELETE FROM inspections WHERE id = ?').run(insp.id), /immutable|preserved|cannot/);

  // Can't be assigned or cleared by plain status change
  await admin.get(`/admin/fleet/${id}`);
  assert.equal((await admin.post(`/admin/fleet/${id}/assign`, { location_id: locId(), assigned_user_id: userId(t.db, 'crew') })).status, 400);
  assert.equal((await admin.post(`/admin/fleet/${id}/status`, { to: 'available' })).status, 403);
  // Lead (no RTS permission) can't return it to service
  const lead = await as(t.base, 'lead');
  assert.ok([403, 404].includes((await lead.post(`/admin/fleet/${id}/return-to-service`, { note: 'fixed', confirm_defects: '1' })).status));
  // RTS needs confirmation of the critical defect
  assert.equal((await admin.post(`/admin/fleet/${id}/return-to-service`, { note: 'Brakes replaced' })).status, 400);
  assert.equal((await admin.post(`/admin/fleet/${id}/return-to-service`, { note: 'Brakes replaced', confirm_defects: '1' })).status, 302);
  assert.equal(t.db.prepare('SELECT status FROM vehicles WHERE id = ?').get(id).status, 'available');
  assert.equal(t.db.prepare('SELECT status FROM inspection_defects WHERE id = ?').get(defect.id).status, 'corrected');
  assert.ok(t.db.prepare("SELECT 1 FROM vehicle_status_history WHERE vehicle_id = ? AND kind = 'return_to_service'").get(id));
  assert.throws(() => t.db.prepare('DELETE FROM vehicle_status_history WHERE vehicle_id = ?').run(id), /immutable|preserved|cannot/);
  assert.throws(() => t.db.prepare('DELETE FROM vehicles WHERE id = ?').run(id), /./);
  // Detail page and PDF
  assert.equal((await crew.get(`/inspections/${insp.id}`)).status, 200);
  const pdf = await crew.get(`/inspections/${insp.id}/pdf`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.buf.subarray(0, 4).toString(), '%PDF');
});

test('missing-inspection report lists only days with no inspection, never invents records, and skips out-of-service days', async () => {
  const admin = await as(t.base, 'admin');
  const id = await newVehicle(admin);
  const crew = await as(t.base, 'crew');
  assert.equal((await inspect(crew, id, 'pre', { mileage: 50001 })).status, 302);
  const countBefore = t.db.prepare('SELECT COUNT(*) c FROM inspections').get().c;
  const { REPORTS } = require('../src/reports/definitions');
  const def = REPORTS.find((x) => x.key === 'missing-inspections');
  const user = { id: 0, permissions: new Set(['fleet.manage']) };
  const today = require('../src/util').pacificToday();
  const out = def.run({ db: t.db, f: { vehicle: id, from: today, to: today }, user, svc: t.app.locals.svc });
  assert.deepEqual(out.rows.map((r) => r.kind), ['Post-trip'], 'pre-trip done, post-trip missing');
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM inspections').get().c, countBefore, 'nothing written');
  // Out of service today: nothing is due
  await admin.get(`/admin/fleet/${id}`);
  assert.equal((await admin.post(`/admin/fleet/${id}/status`, { to: 'out_of_service', reason: 'DEMO test' })).status, 302);
  assert.equal(def.run({ db: t.db, f: { vehicle: id, from: today, to: today }, user, svc: t.app.locals.svc }).rows.length, 0);
  // Report page renders for admin
  const page = await admin.get(`/reports/missing-inspections?vehicle=${id}&run=1`);
  assert.equal(page.status, 200);
});

test('equipment: checklist records discrepancies, restocks consumables, transfers are tracked', async () => {
  const admin = await as(t.base, 'admin');
  const items = t.db.prepare("SELECT * FROM equipment_items WHERE status = 'active' ORDER BY id").all();
  assert.ok(items.length >= 30, 'starting equipment list seeded');
  const consumable = items.find((i) => i.consumable); const durable = items.find((i) => !i.consumable);
  await admin.get('/admin/equipment/profiles');
  const p = await admin.post('/admin/equipment/profiles', { name: 'DEMO 26-ft truck' });
  const profileId = Number(p.location.match(/id=(\d+)/)[1]);
  await admin.get(`/admin/equipment/profiles?id=${profileId}`);
  assert.equal((await admin.post(`/admin/equipment/profiles/${profileId}`, { [`q_${consumable.id}`]: '10', [`q_${durable.id}`]: '4' })).status, 302);
  const id = await newVehicle(admin, { equipment_profile_id: profileId });
  const stock = t.db.prepare("SELECT * FROM equipment_stock WHERE holder_type = 'vehicle' AND holder_id = ? AND required_qty > 0").all(id);
  assert.equal(stock.length, 2);

  const crew = await as(t.base, 'crew');
  const page = await crew.get(`/equipment/check/${id}`);
  assert.equal(page.status, 200);
  const token = page.text.match(/name="client_token" value="([^"]+)"/)[1];
  const r = await postMultipart(crew, `/equipment/check/${id}`, { client_token: token, [`a_${consumable.id}`]: '6', [`d_${consumable.id}`]: '0', [`a_${durable.id}`]: '4', [`d_${durable.id}`]: '1' });
  assert.equal(r.status, 302, r.text);
  const disc = t.db.prepare('SELECT * FROM equipment_discrepancies WHERE vehicle_id = ? ORDER BY item_id').all(id);
  assert.equal(disc.length, 2);
  assert.equal(disc.find((d) => d.item_id === consumable.id).missing, 4);
  assert.equal(disc.find((d) => d.item_id === durable.id).damaged, 1);
  const rst = t.db.prepare('SELECT * FROM restock_requests WHERE vehicle_id = ?').get(id);
  assert.ok(rst, 'restock request created for missing consumable');
  assert.deepEqual(JSON.parse(rst.lines_json).map((l) => [l.item_id, l.qty]), [[consumable.id, 4]]);
  // Resubmitting the same form does not duplicate
  await postMultipart(crew, `/equipment/check/${id}`, { client_token: token, [`a_${consumable.id}`]: '6', [`a_${durable.id}`]: '4' });
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM equipment_checks WHERE vehicle_id = ?').get(id).c, 1);

  // Fulfilling the restock adds stock and records the movement
  await admin.get('/admin/equipment');
  assert.equal((await admin.post(`/admin/equipment/restock/${rst.id}`, { status: 'Fulfilled', note: 'DEMO' })).status, 302);
  assert.equal(t.db.prepare("SELECT on_hand FROM equipment_stock WHERE holder_type = 'vehicle' AND holder_id = ? AND item_id = ?").get(id, consumable.id).on_hand, 10);
  assert.ok(t.db.prepare("SELECT 1 FROM equipment_transfers WHERE kind = 'restock' AND to_id = ?").get(id));
  // Transfer to a location; can't move more than on hand
  await admin.get('/admin/equipment/transfer');
  assert.equal((await admin.post('/admin/equipment/transfer', { from: `vehicle:${id}`, to: `location:${locId()}`, item_id: durable.id, qty: '99', reason: 'DEMO' })).status, 400);
  assert.equal((await admin.post('/admin/equipment/transfer', { from: `vehicle:${id}`, to: `location:${locId()}`, item_id: durable.id, qty: '1', reason: 'DEMO swap' })).status, 302);
  assert.equal(t.db.prepare("SELECT on_hand FROM equipment_stock WHERE holder_type = 'location' AND holder_id = ? AND item_id = ?").get(locId(), durable.id).on_hand, 1);
  assert.throws(() => t.db.prepare('DELETE FROM equipment_transfers').run(), /immutable|preserved|cannot/);
  // Resolve discrepancy
  assert.equal((await admin.post(`/admin/equipment/discrepancies/${disc[0].id}/resolve`, { resolution: 'Replaced' })).status, 302);
  assert.equal(t.db.prepare('SELECT status FROM equipment_discrepancies WHERE id = ?').get(disc[0].id).status, 'resolved');
});

test('maintenance: request, service record advances PM schedule; fleet reminders are sent once', async () => {
  const admin = await as(t.base, 'admin');
  const id = await newVehicle(admin, { registration_exp: require('../src/util').pacificToday() });
  const crew = await as(t.base, 'crew');
  await crew.get(`/maintenance/new?vehicle=${id}`);
  const r = await postMultipart(crew, '/maintenance', { subject_type: 'vehicle', vehicle_id: id, category: 'Other', description: 'Liftgate is slow (DEMO)', priority: 'Routine' });
  assert.equal(r.status, 302, r.text);
  const mrId = idFrom(r.location);
  assert.equal((await crew.get(`/maintenance/${mrId}`)).status, 200);
  // Another crew member can't see it
  const junk = await as(t.base, 'junk');
  assert.ok([403, 404].includes((await junk.get(`/maintenance/${mrId}`)).status));

  await admin.get(`/admin/fleet/${id}`);
  assert.equal((await admin.post(`/admin/fleet/${id}/pm`, { name: 'Oil change', interval_days: '90', interval_miles: '5000', last_date: '2026-01-01', last_mileage: '45000' })).status, 302);
  const pm = t.db.prepare('SELECT * FROM pm_schedules WHERE vehicle_id = ?').get(id);
  assert.equal(pm.next_mileage, 50000);
  const today = require('../src/util').pacificToday();
  const svc = await postMultipart(admin, `/admin/fleet/${id}/service`, { performed_date: today, mileage: '50100', work: 'Oil and filter (DEMO)', schedule_id: pm.id, request_id: mrId, mark_completed: '1', parts_cost: '45.50', labor_cost: '60' });
  assert.equal(svc.status, 302, svc.text);
  const pm2 = t.db.prepare('SELECT * FROM pm_schedules WHERE id = ?').get(pm.id);
  assert.equal(pm2.last_date, today);
  assert.equal(pm2.next_mileage, 55100);
  assert.equal(t.db.prepare('SELECT status FROM maintenance_requests WHERE id = ?').get(mrId).status, 'Completed');
  assert.equal(t.db.prepare('SELECT mileage FROM vehicles WHERE id = ?').get(id).mileage, 50100);

  const { checkExpirations } = require('../src/expirations');
  const n1 = checkExpirations(t.app.locals);
  assert.ok(n1 >= 1, 'registration reminder sent');
  assert.ok(t.db.prepare("SELECT 1 FROM expiration_notices WHERE entity_type = 'vehicle' AND entity_id = ? AND kind = 'registration'").get(id));
  assert.equal(checkExpirations(t.app.locals), 0, 'not sent twice');
});

test('vehicle file ZIP and every fleet report renders in PDF, Excel and CSV', async () => {
  const admin = await as(t.base, 'admin');
  const id = await newVehicle(admin);
  const crew = await as(t.base, 'crew');
  await inspect(crew, id, 'pre', { mileage: 50005, defectOn: 0 });
  await admin.get(`/admin/fleet/${id}/file`);
  const parts = ['profile', 'status', 'mileage', 'inspections', 'defects', 'maintenance', 'service', 'pm', 'expenses', 'equipment', 'transfers', 'documents', 'photos'];
  const z = await admin.post(`/admin/fleet/${id}/file`, { parts, purpose: 'DEMO audit test' });
  assert.equal(z.status, 200, z.text);
  assert.equal(z.buf.subarray(0, 2).toString(), 'PK');
  assert.ok(t.db.prepare("SELECT 1 FROM audit_log WHERE action = 'vehicle.file_downloaded' AND entity_id = ?").get(String(id)));
  // Purpose is required
  assert.equal((await admin.post(`/admin/fleet/${id}/file`, { parts })).status, 400);

  const { REPORTS } = require('../src/reports/definitions');
  const fleetKeys = REPORTS.filter((r) => ['Fleet', 'Vehicle Inspections', 'Equipment', 'Maintenance'].includes(r.group)).map((r) => r.key);
  assert.ok(fleetKeys.length >= 18);
  for (const key of fleetKeys) {
    const page = await admin.get(`/reports/${key}?run=1`);
    assert.equal(page.status, 200, `${key}: ${page.text.slice(0, 300)}`);
    for (const fmt of ['pdf', 'xlsx', 'csv']) {
      const dl = await admin.get(`/reports/${key}/download?format=${fmt}&vehicle=${id}`);
      assert.equal(dl.status, 200, `${key} ${fmt}`);
    }
  }
});
