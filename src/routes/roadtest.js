'use strict';
// Certificate of Driver's Road Test (Kris, 2026-12-07), based on the WA UTC "Achieving a Satisfactory Motor Carrier
// Safety Record" form (page 77, rev. Dec 2020; 49 CFR 391.31). The examiner fills it in and signs on screen; Crew Central
// makes a PDF that goes into the driver's qualification file as a "Road test or driving evaluation" record, and the driver
// is sent a copy. Records cannot be edited afterwards (correct by adding a new certificate and revoking the wrong one).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const PDFDocument = require('pdfkit');
const { html, str, nowIso, fmtDate, fmtDateTime, displayName, isYmd, pacificToday, HttpError } = require('../util');
const { csrfField, field, options } = require('../ui');
const ops = require('../ops');

const r = express.Router();
const perm = (...p) => (req, res, next) => req.app.locals.auth.requirePerm(...p)(req, res, next);
const ITEM = 'Road test or driving evaluation';
const SIG_RE = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/;

function loadDriver(req) {
  const { db } = req.app.locals;
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.uid));
  if (!u || !db.prepare('SELECT 1 FROM driver_profiles WHERE user_id = ?').get(u.id)) throw new HttpError(404, 'This employee has no driver file yet.');
  if (!req.user.permissions.has('drivers.manage') && !ops.employeeInScope(db, req.user, u.id)) throw new HttpError(404, 'Employee not found.');
  return u;
}
function itemType(db) {
  const now = nowIso();
  let t = db.prepare('SELECT * FROM dq_item_types WHERE name = ?').get(ITEM);
  if (!t) { db.prepare('INSERT INTO dq_item_types (name, description, has_expiry, sort, created_at, updated_at) VALUES (?,?,0,3,?,?)').run(ITEM, 'Who evaluated the driver, when, and on which vehicle type.', now, now); t = db.prepare('SELECT * FROM dq_item_types WHERE name = ?').get(ITEM); }
  return t;
}
function splitName(legal) {
  const parts = String(legal || '').trim().split(/\s+/);
  if (parts.length < 2) return { first: parts[0] || '', mi: '', last: '' };
  return { first: parts[0], last: parts[parts.length - 1], mi: parts.length > 2 ? parts[1].charAt(0) : '' };
}

r.get('/compliance/drivers/:uid/road-test', perm('drivers.manage'), (req, res, next) => {
  try {
    const { db, settings } = req.app.locals; const s = settings(); const u = loadDriver(req); const n = splitName(u.legal_name);
    const lic = db.prepare("SELECT r.reference, r.issuer FROM dq_records r JOIN dq_item_types t ON t.id = r.item_type_id WHERE r.user_id = ? AND t.name = ? AND r.status = 'active' ORDER BY r.id DESC").get(u.id, "Driver's license") || {};
    const vehicles = db.prepare("SELECT id, unit_number, name FROM vehicles WHERE status <> 'retired' ORDER BY unit_number").all();
    const me = req.user;
    res.page({
      title: 'Certificate of Driver\'s Road Test',
      body: html`<p><a href="/compliance/drivers/${u.id}">← Driver file: ${displayName(u)}</a></p>
      <h1>Certificate of Driver's Road Test</h1>
      <p class="muted">Complete this only if the road test was passed. When you save, Crew Central makes a PDF of the certificate, files it in ${displayName(u)}'s driver qualification file, and sends them a copy (49 CFR 391.31).</p>
      <form method="post" action="/compliance/drivers/${u.id}/road-test" class="card stack narrow road-test">${csrfField(req)}
        <h2>Driver</h2>
        <div class="grid-3">${field("Driver's last name", html`<input name="last_name" required maxlength="80" value="${n.last}">`)}${field('First name', html`<input name="first_name" required maxlength="80" value="${n.first}">`)}${field('MI', html`<input name="mi" maxlength="3" value="${n.mi}">`)}</div>
        ${field('Maiden name (if applicable)', html`<input name="maiden" maxlength="80">`)}
        ${field('Social Security Number (last 4 digits)', html`<input name="ssn4" inputmode="numeric" pattern="\\d{4}" maxlength="4" autocomplete="off">`, 'Only the last 4 digits are kept. The certificate shows XXX-XX-1234.')}
        <div class="grid-2">${field("Operator's or chauffeur's license number", html`<input name="license_no" required maxlength="40" autocomplete="off" value="${lic.reference || ''}">`)}${field('State of issuance', html`<input name="license_state" required maxlength="40" value="${lic.issuer && /washington|\bWA\b/i.test(lic.issuer) ? 'Washington' : ''}" placeholder="e.g. Washington">`)}</div>
        <h2>Vehicle</h2>
        ${field('Truck used for the test (optional)', html`<select name="vehicle_id" data-fill-unit>${options(vehicles.map((v) => [v.id, `Unit ${v.unit_number} · ${v.name}`]), null, { blank: 'Choose…' })}</select>`)}
        ${field('Type of power unit', html`<input name="power_unit" required maxlength="120" placeholder="e.g. 26 ft straight box truck">`)}
        ${field('Type of trailer(s)', html`<input name="trailers" maxlength="120" value="None">`)}
        ${field('If passenger carrier, type of bus', html`<input name="bus" maxlength="120" value="N/A">`)}
        <h2>Road Test</h2>
        <div class="grid-2">${field('Date of road test', html`<input type="date" name="test_date" required max="${pacificToday()}" value="${pacificToday()}">`)}${field('Approximate miles driven', html`<input name="miles" required inputmode="numeric" maxlength="5">`)}</div>
        <div class="box small">This is to certify that the above-named driver completed a road test under my supervision on the date above, consisting of approximately the miles shown. It is my considered opinion that this driver possesses sufficient driving skill to safely operate the type of commercial motor vehicle listed above.</div>
        <h2>Examiner</h2>
        <div class="grid-2">${field("Examiner's name (print)", html`<input name="examiner" required maxlength="120" value="${me.legal_name}">`)}${field('Title', html`<input name="title" required maxlength="120" value="${me.job_title || me.role.name}">`)}</div>
        ${field('State test site', html`<input name="test_site" maxlength="120" placeholder="e.g. Oak Harbor, WA">`)}
        ${field('Organization and address of examiner', html`<textarea name="org" rows="2" maxlength="300">${[s.company_name, s.company_address].filter(Boolean).join('\n')}</textarea>`)}
        <div class="field"><span class="lbl">Examiner's signature</span>
          <div class="sig-wrap"><canvas class="sig-pad" width="600" height="180" data-sign="signature" aria-label="Sign here with your finger or mouse"></canvas>
          <button type="button" class="btn btn-sm btn-quiet sig-clear" data-sign-clear="signature">Clear</button></div>
          <input type="hidden" name="signature" id="signature"><small class="hint">Sign with your finger or mouse.</small></div>
        <label class="check"><input type="checkbox" name="certify" value="1" required> I gave this road test and the driver passed. I am signing this certificate electronically.</label>
        <div><button class="btn btn-primary btn-lg" data-once>Sign and save to driver file</button></div>
      </form>`,
    });
  } catch (e) { next(e); }
});

function makePdf(d, sigBuf) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'LETTER', margin: 54, info: { Title: `Certificate of Driver's Road Test - ${d.first_name} ${d.last_name}`, Author: d.company } });
    const bufs = []; doc.on('data', (b) => bufs.push(b)); doc.on('end', () => resolve(Buffer.concat(bufs))); doc.on('error', reject);
    const W = doc.page.width - 108; const L = 54;
    doc.font('Times-Bold').fontSize(15).text("CERTIFICATE OF DRIVER'S ROAD TEST", { align: 'center' }).moveDown(0.6);
    doc.font('Times-Italic').fontSize(10).text('Instructions: ', { continued: true }).font('Times-Roman')
      .text("If the road test is successfully completed, the person who gave it shall complete a Certificate of the driver's road test. The original or copy of the Certificate shall be retained in the employing motor carrier's driver qualification file of the person examined and a copy given to the person who was examined. (49 CFR 391.31(e)(f)(g))", { align: 'justify' });
    doc.moveDown(1);
    const top = doc.y;
    doc.font('Times-Bold').fontSize(13).text('CERTIFICATION OF ROAD TEST', L, top + 6, { align: 'center', width: W }).moveDown(1);
    const line = (label, value) => {
      const y = doc.y; doc.font('Times-Roman').fontSize(10.5).fillColor('#000').text(label, L + 10, y, { continued: false });
      const lw = doc.widthOfString(label) + 6; doc.font('Helvetica').fontSize(10.5).text(value || '', L + 10 + lw, y, { width: W - 20 - lw });
      const yy = Math.max(doc.y, y + 13); doc.moveTo(L + 10 + lw, y + 12).lineTo(L + W - 10, y + 12).lineWidth(0.5).stroke('#555'); doc.y = yy + 9;
    };
    line("DRIVER'S LAST NAME:", `${d.last_name}        FIRST NAME: ${d.first_name}        MI: ${d.mi || ''}`);
    line('(MAIDEN NAME IF APPLICABLE):', d.maiden);
    line('Social Security Number:', d.ssn4 ? `XXX-XX-${d.ssn4}` : '');
    line("Operator's or Chauffeur's License Number:", d.license_no);
    line('State of Issuance:', d.license_state);
    line('Type of Power Unit:', d.power_unit);
    line('Type of Trailer(s):', d.trailers);
    line('If Passenger carrier, type of Bus:', d.bus);
    doc.moveDown(0.4);
    doc.font('Times-Roman').fontSize(10.5).text(`This is to certify that the above-named driver completed a road test under my supervision on ${d.dateLong} consisting of approximately ${d.miles} miles of driving.`, L + 50, doc.y, { width: W - 100 }).moveDown(0.6);
    doc.text('It is my considered opinion that this driver possesses sufficient driving skill to safely operate the type of commercial motor vehicle listed above.', { width: W - 100 }).moveDown(1);
    line("Examiner's Name (Print):", d.examiner);
    const sy = doc.y; doc.font('Times-Roman').fontSize(10.5).text("Examiner's Name (Signature):", L + 10, sy + 22);
    if (sigBuf) { try { doc.image(sigBuf, L + 175, sy - 4, { fit: [200, 46] }); } catch { /* signature image optional */ } }
    doc.moveTo(L + 165, sy + 34).lineTo(L + W - 10, sy + 34).lineWidth(0.5).stroke('#555'); doc.y = sy + 44;
    line('Title:', d.title);
    line('State Test Site:', d.test_site);
    line('Organization and Address of Examiner:', d.org.replace(/\n+/g, ', '));
    const bottom = doc.y + 14; doc.rect(L - 8, top - 6, W + 16, bottom - top + 6).lineWidth(1).stroke('#222'); doc.y = bottom + 16;
    doc.font('Helvetica').fontSize(8).fillColor('#555').text(`Completed and signed electronically in Crew Central by ${d.signedBy} on ${d.signedAt}. Record ${d.number}. Based on the WA UTC form (Achieving a Satisfactory Motor Carrier Safety Record, p. 77, rev. Dec 2020).`, L, doc.y, { width: W, align: 'center' });
    doc.end();
  });
}

r.post('/compliance/drivers/:uid/road-test', perm('drivers.manage'), async (req, res, next) => {
  const { db, svc, audit, uploadDir, settings } = req.app.locals; const b = req.body;
  try {
    const u = loadDriver(req);
    const need = (k, label, max = 120) => { const v = str(b[k], max); if (!v) throw new HttpError(400, `Enter ${label}.`); return v; };
    if (!b.certify) throw new HttpError(400, 'Tick the box to certify the road test.');
    const m = SIG_RE.exec(b.signature || ''); if (!m) throw new HttpError(400, 'Sign the certificate in the signature box.');
    const sigBuf = Buffer.from(m[1], 'base64'); if (sigBuf.length < 200 || sigBuf.length > 600000) throw new HttpError(400, 'Sign the certificate in the signature box.');
    if (!isYmd(b.test_date || '') || b.test_date > pacificToday()) throw new HttpError(400, 'Enter the date of the road test (not in the future).');
    const miles = parseInt(String(b.miles || '').replace(/[^\d]/g, ''), 10); if (!Number.isFinite(miles) || miles < 1 || miles > 99999) throw new HttpError(400, 'Enter the approximate miles driven.');
    const ssn4 = String(b.ssn4 || '').trim(); if (ssn4 && !/^\d{4}$/.test(ssn4)) throw new HttpError(400, 'Enter only the last 4 digits of the Social Security Number.');
    const veh = b.vehicle_id ? db.prepare('SELECT id, unit_number FROM vehicles WHERE id = ?').get(Number(b.vehicle_id)) : null;
    const s = settings(); const now = nowIso(); const t = itemType(db); const number = svc.nextNumber('dq_records', 'DQ-');
    const d = { last_name: need('last_name', "the driver's last name", 80), first_name: need('first_name', "the driver's first name", 80), mi: str(b.mi, 3), maiden: str(b.maiden, 80),
      ssn4, license_no: need('license_no', 'the license number', 40), license_state: need('license_state', 'the state of issuance', 40), power_unit: need('power_unit', 'the type of power unit'),
      trailers: str(b.trailers, 120) || 'None', bus: str(b.bus, 120) || 'N/A', miles, dateLong: fmtDate(b.test_date), examiner: need('examiner', "the examiner's name"), title: need('title', "the examiner's title"),
      test_site: str(b.test_site, 120), org: str(b.org, 300) || s.company_name, company: s.company_name, signedBy: `${displayName(req.user)}`, signedAt: fmtDateTime(now), number };
    const pdf = await makePdf(d, sigBuf);
    const stored = `${crypto.randomBytes(16).toString('hex')}.pdf`; fs.writeFileSync(path.join(uploadDir, stored), pdf);
    const sum = crypto.createHash('sha256').update(pdf).digest('hex');
    const prev = db.prepare("SELECT * FROM dq_records WHERE user_id = ? AND item_type_id = ? AND status = 'active'").all(u.id, t.id);
    let id; let fid;
    db.transaction(() => {
      id = Number(db.prepare(`INSERT INTO dq_records (number, user_id, item_type_id, reference, issuer, issued_date, expires_date, notes, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,NULL,?,?,?,?)`)
        .run(number, u.id, t.id, "Certificate of Driver's Road Test", d.examiner, b.test_date, `${d.power_unit}${veh ? ` (Unit ${veh.unit_number})` : ''}; trailer: ${d.trailers}; about ${miles} miles. Examiner: ${d.examiner}, ${d.title}. Signed electronically.`.slice(0, 500), req.user.id, now, now).lastInsertRowid);
      for (const p of prev) db.prepare("UPDATE dq_records SET status = 'superseded', status_reason = ?, superseded_by = ?, updated_at = ? WHERE id = ?").run(`Replaced by ${number}`, id, now, p.id);
      fid = Number(db.prepare(`INSERT INTO files (stored_name, original_name, mime, size, sha256, purpose, entity_type, entity_id, uploaded_by, uploaded_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(stored, `Road test certificate ${d.last_name} ${b.test_date} ${number}.pdf`.replace(/[^\w .-]/g, ''), 'application/pdf', pdf.length, sum, 'dq_record', 'dq_record', id, req.user.id, now).lastInsertRowid);
    })();
    ops.label(db, fid, ITEM);
    audit.log(req, 'driver.road_test_certified', { entityType: 'dq_record', entityId: id, after: { number, user_id: u.id, test_date: b.test_date, miles, power_unit: d.power_unit, vehicle: veh ? veh.unit_number : null, file_id: fid, sha256: sum, superseded: prev.map((p) => p.number) } });
    if (['active', 'invited'].includes(u.status)) svc.notify([u.id], { kind: 'compliance', title: "Your Certificate of Driver's Road Test", body: `${d.examiner} certified your road test on ${d.dateLong}. Tap to open your copy.`, link: `/files/${fid}` });
    res.flash('ok', `Road test certificate saved to the driver file as ${number}. ${displayName(u)} has been sent a copy.`);
    res.redirect(`/compliance/drivers/${u.id}`);
  } catch (e) { next(e); }
});

module.exports = r;
