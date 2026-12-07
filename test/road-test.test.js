'use strict';
// Certificate of Driver's Road Test: filled in on screen, saved as a PDF in the driver qualification file, copy to the driver.
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const { startApp, as, userId } = require('./helpers');
const { pacificToday } = require('../src/util');

// A tiny valid PNG (a few dark pixels) standing in for a drawn signature.
function png() {
  const crc = (b) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (t, d) => { const len = Buffer.alloc(4); len.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const w = 120; const h = 40; const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0;
  const raw = Buffer.alloc((w + 1) * h, 255); for (let y = 0; y < h; y++) { raw[y * (w + 1)] = 0; for (let x = 10; x < 110; x++) if (Math.abs(y - 20 - Math.round(10 * Math.sin(x / 8))) < 2) raw[y * (w + 1) + 1 + x] = 0; }
  return 'data:image/png;base64,' + Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

test('the examiner completes and signs the road test; it is filed in the DQ file and the driver gets a copy', async () => {
  const t = await startApp();
  try {
    const crewId = userId(t.db, 'crew'); const now = new Date().toISOString();
    t.db.prepare("INSERT OR IGNORE INTO driver_profiles (user_id, status, updated_at, created_at) VALUES (?, 'pending', ?, ?)").run(crewId, now, now);
    const owner = await as(t.base, 'owner');
    assert.match((await owner.get(`/compliance/drivers/${crewId}`)).text, /road-test">Road Test Certificate/);
    const form = (await owner.get(`/compliance/drivers/${crewId}/road-test`)).text;
    assert.match(form, /Certificate of Driver&#39;s Road Test|Certificate of Driver's Road Test/); assert.match(form, /canvas class="sig-pad"/);
    const good = { last_name: 'Crew', first_name: 'Demo', mi: '', ssn4: '1234', license_no: 'WDL123456', license_state: 'Washington', power_unit: '26 ft box truck', trailers: 'None', bus: 'N/A',
      test_date: pacificToday(), miles: '25', examiner: 'Kris Owner', title: 'Owner', test_site: 'Oak Harbor, WA', org: 'BackBreakersNW', certify: '1', signature: png() };
    assert.equal((await owner.post(`/compliance/drivers/${crewId}/road-test`, { ...good, signature: '' })).status, 400, 'signature required');
    assert.equal((await owner.post(`/compliance/drivers/${crewId}/road-test`, { ...good, certify: '' })).status, 400, 'certification required');
    assert.equal((await owner.post(`/compliance/drivers/${crewId}/road-test`, { ...good, ssn4: '123-45-6789' })).status, 400, 'full SSN refused');
    const r = await owner.post(`/compliance/drivers/${crewId}/road-test`, good);
    assert.equal(r.status, 302);
    const rec = t.db.prepare("SELECT r.*, t.name item FROM dq_records r JOIN dq_item_types t ON t.id = r.item_type_id WHERE r.user_id = ? AND t.name = 'Road test or driving evaluation'").get(crewId);
    assert.ok(rec); assert.equal(rec.issued_date, pacificToday()); assert.equal(rec.status, 'active');
    const f = t.db.prepare("SELECT * FROM files WHERE entity_type = 'dq_record' AND entity_id = ?").get(rec.id);
    assert.equal(f.mime, 'application/pdf');
    const pdf = await owner.req('GET', `/files/${f.id}`);
    assert.equal(pdf.status, 200);
    assert.ok(t.db.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND link = ?").get(crewId, `/files/${f.id}`), 'driver notified with a copy');
    const crew = await as(t.base, 'crew');
    assert.equal((await crew.req('GET', `/files/${f.id}`)).status, 200, 'driver can open their copy');
    assert.equal((await crew.get(`/compliance/drivers/${crewId}/road-test`)).status, 403);
    assert.equal((await crew.post(`/compliance/drivers/${crewId}/road-test`, good)).status, 403);
    // A second certificate supersedes the first; nothing is deleted
    await owner.post(`/compliance/drivers/${crewId}/road-test`, good);
    assert.equal(t.db.prepare("SELECT COUNT(*) c FROM dq_records WHERE user_id = ? AND item_type_id = ?").get(crewId, rec.item_type_id).c, 2);
    assert.equal(t.db.prepare('SELECT status FROM dq_records WHERE id = ?').get(rec.id).status, 'superseded');
  } finally { await t.stop(); }
});

test('the road test examination is rated, signed and filed; a pass leads to the certificate', async () => {
  const t = await startApp();
  try {
    const crewId = userId(t.db, 'crew'); const now = new Date().toISOString();
    t.db.prepare("INSERT OR IGNORE INTO driver_profiles (user_id, status, updated_at, created_at) VALUES (?, 'pending', ?, ?)").run(crewId, now, now);
    const owner = await as(t.base, 'owner');
    assert.match((await owner.get(`/compliance/drivers/${crewId}`)).text, /road-exam">Road Test Examination/);
    assert.match((await owner.get(`/compliance/drivers/${crewId}/road-exam`)).text, /Rating of Performance/);
    const rates = Object.fromEntries(['pretrip', 'operation', 'controls', 'traffic', 'turning', 'braking', 'backing'].map((k) => [`r_${k}`, 'S']));
    const good = { last_name: 'Crew', first_name: 'Demo', ...rates, r_coupling: 'NA', r_other: 'NA', power_unit: '26 ft box truck', test_date: pacificToday(), result: 'passed', examiner: 'Kris Owner', certify: '1', signature: png() };
    assert.equal((await owner.post(`/compliance/drivers/${crewId}/road-exam`, { ...good, r_backing: '' })).status, 400, 'every item rated');
    assert.equal((await owner.post(`/compliance/drivers/${crewId}/road-exam`, { ...good, signature: '' })).status, 400, 'signature required');
    const r = await owner.post(`/compliance/drivers/${crewId}/road-exam`, good);
    assert.equal(r.status, 302); assert.match(r.location, /\/road-test\?test_date=/);
    assert.match((await owner.get(r.location)).text, /value="26 ft box truck"/);
    const rec = t.db.prepare("SELECT r.* FROM dq_records r JOIN dq_item_types t ON t.id = r.item_type_id WHERE r.user_id = ? AND t.name = ?").get(crewId, "Driver's road test examination");
    assert.ok(rec); assert.match(rec.reference, /passed/);
    assert.equal(t.db.prepare("SELECT mime FROM files WHERE entity_type = 'dq_record' AND entity_id = ?").get(rec.id).mime, 'application/pdf');
    const fail = await owner.post(`/compliance/drivers/${crewId}/road-exam`, { ...good, result: 'failed', r_backing: 'U', remarks: 'Practice backing' });
    assert.equal(fail.location, `/compliance/drivers/${crewId}`);
    const crew = await as(t.base, 'crew');
    assert.equal((await crew.get(`/compliance/drivers/${crewId}/road-exam`)).status, 403);
    const fid = t.db.prepare("SELECT id FROM files WHERE entity_type = 'dq_record' AND entity_id = ?").get(rec.id).id;
    assert.equal((await crew.get(`/files/${fid}`)).status, 403, 'the examination stays in the restricted file');
  } finally { await t.stop(); }
});
