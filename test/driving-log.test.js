'use strict';
// Driving Log: drivers start and stop driving with one tap; each entry is tied to the truck and the job.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, userId } = require('./helpers');
const { pacificToday, utcToPacificLocal } = require('../src/util');

function setup(t) {
  const loc = t.db.prepare('SELECT id FROM locations LIMIT 1').get().id;
  const v = Number(t.db.prepare("INSERT INTO vehicles (unit_number, name, location_id, qr_token, created_at, updated_at) VALUES ('T-950', 'Drive truck', ?, 'qr-test-950', datetime('now'), datetime('now'))").run(loc).lastInsertRowid);
  const j = Number(t.db.prepare("INSERT INTO jobs (number, job_date, job_type, vehicle_id, created_at, updated_at) VALUES ('JOB-DRV1', ?, 'Local move', ?, datetime('now'), datetime('now'))").run(pacificToday(), v).lastInsertRowid);
  t.db.prepare("INSERT INTO job_crew (job_id, user_id, role, assigned_at) VALUES (?, ?, 'driver', datetime('now'))").run(j, userId(t.db, 'crew'));
  return { v, j };
}

test('a driver starts and stops driving; the truck and job come from today\'s job', async () => {
  const t = await startApp();
  try {
    const { v, j } = setup(t);
    const crew = await as(t.base, 'crew');
    const page = (await crew.get('/driving')).text;
    assert.match(page, /Start Driving/);
    assert.match(page, new RegExp(`<option value="${v}" selected`), 'truck from today\'s job is chosen');
    assert.match(page, new RegExp(`<option value="${j}" selected`), 'today\'s job is chosen');
    assert.match((await crew.get('/my-work')).text, new RegExp(`/driving\\?job=${j}&amp;vehicle=${v}`));
    await crew.post('/driving/start', { vehicle_id: String(v), job_id: String(j), start_odometer: '120,500' });
    const log = t.db.prepare('SELECT * FROM driving_logs').get();
    assert.equal(log.vehicle_id, v); assert.equal(log.job_id, j); assert.equal(log.start_odometer, 120500); assert.equal(log.ended_at, null); assert.equal(log.number, 'DRV-00001');
    // A second start while driving does not create another entry
    await crew.post('/driving/start', { vehicle_id: String(v) });
    assert.equal(t.db.prepare('SELECT COUNT(*) c FROM driving_logs').get().c, 1);
    assert.match((await crew.get('/')).text, /Driving Unit T-950/);
    assert.match((await crew.get('/driving')).text, /Stop driving/);
    // Odometer can't go backwards
    assert.equal((await crew.post(`/driving/${log.id}/stop`, { end_odometer: '100' })).status, 400);
    await crew.post(`/driving/${log.id}/stop`, { end_odometer: '120560' });
    const done = t.db.prepare('SELECT * FROM driving_logs WHERE id = ?').get(log.id);
    assert.ok(done.ended_at); assert.equal(done.end_odometer, 120560);
    assert.doesNotMatch((await crew.get('/')).text, /Driving Unit T-950/);
    // Entries can't be deleted
    assert.throws(() => t.db.prepare('DELETE FROM driving_logs WHERE id = ?').run(log.id), /cannot be deleted/);
    // Someone else's job can't be attached
    const other = Number(t.db.prepare("INSERT INTO jobs (number, job_date, job_type, created_at, updated_at) VALUES ('JOB-DRV2', ?, 'Junk', datetime('now'), datetime('now'))").run(pacificToday()).lastInsertRowid);
    assert.equal((await crew.post('/driving/start', { vehicle_id: String(v), job_id: String(other) })).status, 400);
  } finally { await t.stop(); }
});

test('missed drives can be added later, with checks, and are marked', async () => {
  const t = await startApp();
  try {
    const { v } = setup(t);
    const crew = await as(t.base, 'crew');
    const ago = (h) => utcToPacificLocal(new Date(Date.now() - h * 3600000).toISOString());
    assert.equal((await crew.post('/driving/late', { started: ago(2), ended: ago(3), vehicle_id: String(v) })).status, 400, 'stop before start');
    assert.equal((await crew.post('/driving/late', { started: ago(2), ended: ago(-2), vehicle_id: String(v) })).status, 400, 'future');
    await crew.post('/driving/late', { started: ago(5), ended: ago(3), vehicle_id: String(v), notes: 'Phone died' });
    const l = t.db.prepare('SELECT * FROM driving_logs').get();
    assert.equal(l.entry, 'late'); assert.equal(l.notes, 'Phone died');
    assert.equal((await crew.post('/driving/late', { started: ago(4), ended: ago(2), vehicle_id: String(v) })).status, 400, 'overlap');
    assert.match((await crew.get('/driving')).text, /Added later/);
  } finally { await t.stop(); }
});

test('management sees totals and warnings, corrects entries with a reason, and downloads the report', async () => {
  const t = await startApp();
  try {
    const { v, j } = setup(t);
    const crew = await as(t.base, 'crew');
    const ago = (h) => utcToPacificLocal(new Date(Date.now() - h * 3600000).toISOString());
    // Keep within today in Pacific time where possible: a short drive just finished.
    await crew.post('/driving/late', { started: ago(0.75), ended: ago(0.25), vehicle_id: String(v), job_id: String(j) });
    const owner = await as(t.base, 'owner');
    let page = (await owner.get('/admin/driving')).text;
    assert.match(page, /Daily Totals/); assert.match(page, /JOB-DRV1/); assert.match(page, /No limit warnings are set yet/);
    await owner.post('/admin/driving/settings', { drive_limit_day_hours: '0.25', drive_window_hours: '', drive_week_hours: '60', drive_week_days: '7', drive_open_alert_hours: '12' });
    assert.equal(t.db.prepare("SELECT value FROM settings WHERE key = 'drive_limit_day_hours'").get().value, '0.25');
    page = (await owner.get('/admin/driving')).text;
    assert.match(page, /More than 0.25 h of driving/);
    const l = t.db.prepare('SELECT * FROM driving_logs').get();
    assert.equal((await owner.post(`/admin/driving/${l.id}/edit`, { started: ago(1), ended: ago(0.5), vehicle_id: String(v), reason: '' })).status, 400, 'reason required');
    await owner.post(`/admin/driving/${l.id}/edit`, { started: ago(1), ended: ago(0.5), vehicle_id: String(v), job_id: String(j), reason: 'Confirmed with driver' });
    const ch = t.db.prepare('SELECT * FROM driving_log_changes').all();
    assert.equal(ch.length, 1); assert.equal(ch[0].reason, 'Confirmed with driver');
    assert.throws(() => t.db.prepare('UPDATE driving_log_changes SET reason = ?').run('x'), /permanent/);
    const rep = (await owner.get(`/reports/driver-hours?run=1&vehicle=${v}`)).text;
    assert.match(rep, /JOB-DRV1/); assert.match(rep, /Unit T-950/);
    await owner.post(`/admin/driving/${l.id}/edit`, { started: ago(1), ended: ago(0.5), vehicle_id: String(v), reason: 'Entered by mistake', void: '1' });
    assert.equal(t.db.prepare('SELECT status FROM driving_logs WHERE id = ?').get(l.id).status, 'voided');
    assert.doesNotMatch((await owner.get(`/reports/driver-hours?run=1&vehicle=${v}`)).text, /JOB-DRV1/);
    // Crew can't reach management pages
    assert.equal((await crew.get('/admin/driving')).status, 403);
    assert.equal((await crew.post(`/admin/driving/${l.id}/edit`, { reason: 'x' })).status, 403);
    assert.equal((await crew.post('/admin/driving/settings', { drive_limit_day_hours: '1' })).status, 403);
  } finally { await t.stop(); }
});
