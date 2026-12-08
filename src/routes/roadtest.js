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
const { fmtPhone, html, str, nowIso, fmtDate, fmtDateTime, displayName, isYmd, pacificToday, HttpError } = require('../util');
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
        ${field('Truck used for the test (optional)', html`<select name="vehicle_id" data-fill-unit>${options(vehicles.map((v) => [v.id, `Unit ${v.unit_number} · ${v.name}`]), Number(req.query.vehicle_id) || null, { blank: 'Choose…' })}</select>`)}
        ${field('Type of power unit', html`<input name="power_unit" required maxlength="120" placeholder="e.g. 26 ft straight box truck" value="${str(req.query.power_unit, 120)}">`)}
        ${field('Type of trailer(s)', html`<input name="trailers" maxlength="120" value="None">`)}
        ${field('If passenger carrier, type of bus', html`<input name="bus" maxlength="120" value="N/A">`)}
        <h2>Road Test</h2>
        <div class="grid-2">${field('Date of road test', html`<input type="date" name="test_date" required max="${pacificToday()}" value="${isYmd(req.query.test_date || '') ? req.query.test_date : pacificToday()}">`)}${field('Approximate miles driven', html`<input name="miles" required inputmode="numeric" maxlength="5">`)}</div>
        <div class="box small">This is to certify that the above-named driver completed a road test under my supervision on the date above, consisting of approximately the miles shown. It is my considered opinion that this driver possesses sufficient driving skill to safely operate the type of commercial motor vehicle listed above.</div>
        <h2>Examiner</h2>
        <div class="grid-2">${field("Examiner's name (print)", html`<input name="examiner" required maxlength="120" value="${me.legal_name}">`)}${field('Title', html`<input name="title" required maxlength="120" value="${me.job_title || me.role.name}">`)}</div>
        ${field('State test site', html`<input name="test_site" maxlength="120" placeholder="e.g. Oak Harbor, WA" value="${str(req.query.test_site, 120)}">`)}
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

// ================= Driver's Road Test Examination (WA UTC form, page 75, rev. Dec 2020; 49 CFR 391.31) =================
// The examiner rates each part of the test. The signed examination is filed in the driver qualification file whether
// the driver passed or not. If they passed, the examiner goes straight on to the Certificate of Driver's Road Test.
const EXAM_ITEM = "Driver's road test examination";
const RATINGS = [['S', 'Satisfactory'], ['N', 'Needs improvement'], ['U', 'Unsatisfactory'], ['NA', 'Not applicable']];
const SKILLS = [
  ['pretrip', 'Pre-trip inspection (as required by Sec. 392.7)'],
  ['coupling', 'Coupling and un-coupling of combination units (if the equipment the driver may drive includes combination units)'],
  ['operation', 'Placing the equipment in operation'],
  ['controls', "Use of the vehicle's controls and emergency equipment"],
  ['traffic', 'Operating the vehicle in traffic and while passing other vehicles'],
  ['turning', 'Turning the vehicle'],
  ['braking', 'Braking, and slowing the vehicle by means other than braking'],
  ['backing', 'Backing, and parking the vehicle'],
  ['other', 'Other, explain'],
];
function examItemType(db) {
  const now = nowIso();
  let t = db.prepare('SELECT * FROM dq_item_types WHERE name = ?').get(EXAM_ITEM);
  if (!t) { db.prepare('INSERT INTO dq_item_types (name, description, has_expiry, sort, created_at, updated_at) VALUES (?,?,0,3,?,?)').run(EXAM_ITEM, 'The rated road test examination, signed by the examiner.', now, now); t = db.prepare('SELECT * FROM dq_item_types WHERE name = ?').get(EXAM_ITEM); }
  return t;
}
function signatureField() {
  return html`<div class="field"><span class="lbl">Examiner's signature</span>
    <div class="sig-wrap"><canvas class="sig-pad" width="600" height="180" data-sign="signature" aria-label="Sign here with your finger or mouse"></canvas>
    <button type="button" class="btn btn-sm btn-quiet sig-clear" data-sign-clear="signature">Clear</button></div>
    <input type="hidden" name="signature" id="signature"><small class="hint">Sign with your finger or mouse.</small></div>`;
}

r.get('/compliance/drivers/:uid/road-exam', perm('drivers.manage'), (req, res, next) => {
  try {
    const { db } = req.app.locals; const u = loadDriver(req); const n = splitName(u.legal_name);
    const vehicles = db.prepare("SELECT id, unit_number, name FROM vehicles WHERE status <> 'retired' ORDER BY unit_number").all();
    res.page({
      title: "Driver's Road Test Examination",
      body: html`<p><a href="/compliance/drivers/${u.id}">← Driver file: ${displayName(u)}</a></p>
      <h1>Driver's Road Test Examination</h1>
      <p class="muted">Rate each part of the road test. When you save, Crew Central makes a PDF of the examination and files it in ${displayName(u)}'s driver qualification file. If the driver passed, you go straight on to the Certificate of Driver's Road Test.</p>
      <form method="post" action="/compliance/drivers/${u.id}/road-exam" class="card stack narrow road-test">${csrfField(req)}
        <h2>Driver</h2>
        <div class="grid-3">${field('Last name', html`<input name="last_name" required maxlength="80" value="${n.last}">`)}${field('First name', html`<input name="first_name" required maxlength="80" value="${n.first}">`)}${field('MI', html`<input name="mi" maxlength="3" value="${n.mi}">`)}</div>
        ${field('Maiden name (if applicable)', html`<input name="maiden" maxlength="80">`)}
        ${field('Address', html`<input name="address" maxlength="160" autocomplete="off">`)}
        <div class="grid-3">${field('City', html`<input name="city" maxlength="80">`)}${field('State', html`<input name="state" maxlength="40" value="WA">`)}${field('ZIP', html`<input name="zip" maxlength="10" inputmode="numeric">`)}</div>
        <div class="grid-3">${field('Telephone (home)', html`<input name="phone_home" maxlength="30" inputmode="tel">`)}${field('Telephone (cell)', html`<input name="phone_cell" maxlength="30" inputmode="tel" value="${u.phone || ''}">`)}${field('SPE testing site state', html`<input name="spe_state" maxlength="40">`, 'Only for a Skill Performance Evaluation. Leave blank otherwise.')}</div>
        <div class="box small">The road test shall be given by the motor carrier or a person designated by it. However, a driver who is a motor carrier must be given the test by another person. The test shall be given by a person who is competent to evaluate and determine whether the person who takes the test has demonstrated that he or she is capable of operating the vehicle and associated equipment that the motor carrier intends to assign.</div>
        <h2>Rating of Performance</h2>
        <div class="tbl-wrap"><table class="tbl small tbl-fixed rate-tbl"><colgroup><col style="width:52%"><col style="width:48%"></colgroup><tbody>
          ${SKILLS.map(([k, label]) => html`<tr><td>${label}</td><td><select name="r_${k}" ${k === 'other' ? '' : 'required'} aria-label="${label}">${options(RATINGS, k === 'coupling' || k === 'other' ? 'NA' : null, { blank: 'Rate…' })}</select></td></tr>`)}
        </tbody></table></div>
        ${field('Other, explain', html`<textarea name="other_explain" rows="2" maxlength="600"></textarea>`)}
        <h2>Equipment and Result</h2>
        ${field('Truck used (optional)', html`<select name="vehicle_id" data-fill-unit>${options(vehicles.map((v) => [v.id, `Unit ${v.unit_number} · ${v.name}`]), null, { blank: 'Choose…' })}</select>`)}
        ${field('Type of equipment used in giving test', html`<input name="power_unit" required maxlength="160" placeholder="e.g. 26 ft straight box truck, no trailer">`)}
        <div class="grid-2">${field('Date', html`<input type="date" name="test_date" required max="${pacificToday()}" value="${pacificToday()}">`)}
          ${field('Result', html`<select name="result" required>${options([['passed', 'Passed'], ['failed', 'Did not pass']], null, { blank: 'Choose…' })}</select>`)}</div>
        ${field('Remarks', html`<textarea name="remarks" rows="3" maxlength="1000"></textarea>`)}
        <h2>Examiner</h2>
        ${field("Examiner's name (print)", html`<input name="examiner" required maxlength="120" value="${req.user.legal_name}">`)}
        ${signatureField()}
        <label class="check"><input type="checkbox" name="certify" value="1" required> I gave this road test and the ratings above are accurate. I am signing this examination electronically.</label>
        <div><button class="btn btn-primary btn-lg" data-once>Sign and save to driver file</button></div>
      </form>`,
    });
  } catch (e) { next(e); }
});

function makeExamPdf(d, sigBuf) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'LETTER', margin: 54, info: { Title: `Driver's Road Test Examination - ${d.first_name} ${d.last_name}`, Author: d.company } });
    const bufs = []; doc.on('data', (b) => bufs.push(b)); doc.on('end', () => resolve(Buffer.concat(bufs))); doc.on('error', reject);
    const W = doc.page.width - 108; const L = 54;
    doc.font('Times-Bold').fontSize(14).text("DRIVER'S ROAD TEST EXAMINATION", { align: 'center', underline: true }).moveDown(1);
    const line = (label, value, x = L, w = W) => {
      const y = doc.y; doc.font('Times-Roman').fontSize(9.5).fillColor('#000').text(label, x, y);
      const lw = doc.widthOfString(label) + 5; doc.font('Helvetica').fontSize(9.5).text(value || '', x + lw, y, { width: w - lw });
      const yy = Math.max(doc.y, y + 12); doc.moveTo(x + lw, y + 11).lineTo(x + w, y + 11).lineWidth(0.5).stroke('#555'); doc.y = yy + 7;
    };
    line('LAST NAME:', `${d.last_name}      FIRST NAME: ${d.first_name}      MI: ${d.mi || ''}      (MAIDEN NAME IF APPLICABLE): ${d.maiden || ''}`);
    line('ADDRESS:', d.address);
    line('CITY:', `${d.city || ''}      STATE: ${d.state || ''}      ZIP: ${d.zip || ''}`);
    line('TELEPHONE: (H):', `${d.phone_home || ''}      (CELL): ${d.phone_cell || ''}      SPE TESTING SITE STATE: ${d.spe_state || ''}`);
    doc.moveDown(0.3);
    doc.font('Times-Roman').fontSize(9.5).text('The road test shall be given by the motor carrier or a person designated by it. However, a driver who is a motor carrier must be given the test by another person. The test shall be given by a person who is competent to evaluate and determine whether the person who takes the test has demonstrated that he or she is capable of operating the vehicle and associated equipment that the motor carrier intends to assign.', L + 8, doc.y, { width: W - 16, align: 'justify' }).moveDown(0.7);
    doc.text('Rating of Performance:', L).moveDown(0.4);
    for (const [k, label] of SKILLS) {
      const y = doc.y; const v = d.ratings[k];
      doc.font('Helvetica-Bold').fontSize(9).text(v ? RATINGS.find(([c]) => c === v)[1] : '', L + 2, y, { width: 96, align: 'center' });
      doc.moveTo(L, y + 11).lineTo(L + 100, y + 11).lineWidth(0.5).stroke('#555');
      doc.font('Times-Roman').fontSize(9.5).text(label, L + 108, y, { width: W - 108 }); doc.y = Math.max(doc.y, y + 12) + 5;
    }
    if (d.other_explain) { doc.font('Helvetica').fontSize(9.5).text(d.other_explain, L + 8, doc.y, { width: W - 16 }); }
    doc.moveDown(0.6);
    line('Type of equipment used in giving test:', d.power_unit);
    line('Date:', d.dateLong, L, 200);
    line("EXAMINER'S NAME (PRINT):", d.examiner);
    const sy = doc.y; doc.font('Times-Roman').fontSize(9.5).text("EXAMINER'S NAME (SIGNATURE):", L, sy + 20);
    if (sigBuf) { try { doc.image(sigBuf, L + 170, sy - 4, { fit: [190, 40] }); } catch { /* optional */ } }
    doc.moveTo(L + 160, sy + 31).lineTo(L + W, sy + 31).lineWidth(0.5).stroke('#555'); doc.y = sy + 40;
    doc.font('Times-Bold').fontSize(10).text(`Result: ${d.result === 'passed' ? 'PASSED' : 'DID NOT PASS'}`, L).moveDown(0.4);
    doc.font('Times-Roman').fontSize(9.5).text("If the road test is successfully completed, the person who administered the test will complete a certificate of driver's road test.", L).moveDown(0.6);
    line('Remarks:', d.remarks);
    doc.moveDown(0.6);
    doc.font('Helvetica').fontSize(7.5).fillColor('#555').text(`Completed and signed electronically in Crew Central by ${d.signedBy} on ${d.signedAt}. Record ${d.number}. Ratings: S = Satisfactory, N = Needs improvement, U = Unsatisfactory, N/A = Not applicable. Based on the WA UTC form (Achieving a Satisfactory Motor Carrier Safety Record, p. 75, rev. Dec 2020).`, L, doc.y, { width: W, align: 'center' });
    doc.end();
  });
}

r.post('/compliance/drivers/:uid/road-exam', perm('drivers.manage'), async (req, res, next) => {
  const { db, svc, audit, uploadDir, settings } = req.app.locals; const b = req.body;
  try {
    const u = loadDriver(req);
    const need = (k, label, max = 120) => { const v = str(b[k], max); if (!v) throw new HttpError(400, `Enter ${label}.`); return v; };
    if (!b.certify) throw new HttpError(400, 'Tick the box to certify the examination.');
    const m = SIG_RE.exec(b.signature || ''); if (!m) throw new HttpError(400, 'Sign the examination in the signature box.');
    const sigBuf = Buffer.from(m[1], 'base64'); if (sigBuf.length < 200 || sigBuf.length > 600000) throw new HttpError(400, 'Sign the examination in the signature box.');
    if (!isYmd(b.test_date || '') || b.test_date > pacificToday()) throw new HttpError(400, 'Enter the date of the road test (not in the future).');
    const result = b.result === 'passed' ? 'passed' : b.result === 'failed' ? 'failed' : null; if (!result) throw new HttpError(400, 'Choose whether the driver passed.');
    const ratings = {};
    for (const [k, label] of SKILLS) { const v = RATINGS.some(([c]) => c === b[`r_${k}`]) ? b[`r_${k}`] : null; if (!v && k !== 'other') throw new HttpError(400, `Rate: ${label}.`); ratings[k] = v; }
    if (ratings.other && ratings.other !== 'NA' && !str(b.other_explain, 600)) throw new HttpError(400, 'Explain the "Other" rating.');
    const veh = b.vehicle_id ? db.prepare('SELECT id, unit_number FROM vehicles WHERE id = ?').get(Number(b.vehicle_id)) : null;
    const s = settings(); const now = nowIso(); const t = examItemType(db); const number = svc.nextNumber('dq_records', 'DQ-');
    const d = { last_name: need('last_name', "the driver's last name", 80), first_name: need('first_name', "the driver's first name", 80), mi: str(b.mi, 3), maiden: str(b.maiden, 80),
      address: str(b.address, 160), city: str(b.city, 80), state: str(b.state, 40), zip: str(b.zip, 10), phone_home: fmtPhone(str(b.phone_home, 30)), phone_cell: fmtPhone(str(b.phone_cell, 30)), spe_state: str(b.spe_state, 40),
      ratings, other_explain: str(b.other_explain, 600), power_unit: need('power_unit', 'the type of equipment used', 160), dateLong: fmtDate(b.test_date), result, remarks: str(b.remarks, 1000),
      examiner: need('examiner', "the examiner's name"), company: s.company_name, signedBy: displayName(req.user), signedAt: fmtDateTime(now), number };
    const pdf = await makeExamPdf(d, sigBuf);
    const stored = `${crypto.randomBytes(16).toString('hex')}.pdf`; fs.writeFileSync(path.join(uploadDir, stored), pdf);
    const sum = crypto.createHash('sha256').update(pdf).digest('hex');
    const prev = db.prepare("SELECT * FROM dq_records WHERE user_id = ? AND item_type_id = ? AND status = 'active'").all(u.id, t.id);
    const low = SKILLS.filter(([k]) => ['N', 'U'].includes(ratings[k])).map(([, l]) => l.split(' (')[0]);
    let id; let fid;
    db.transaction(() => {
      id = Number(db.prepare(`INSERT INTO dq_records (number, user_id, item_type_id, reference, issuer, issued_date, expires_date, notes, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,NULL,?,?,?,?)`)
        .run(number, u.id, t.id, `Road test examination: ${result === 'passed' ? 'passed' : 'did not pass'}`, d.examiner, b.test_date,
          `${d.power_unit}${veh ? ` (Unit ${veh.unit_number})` : ''}.${low.length ? ` Needs work: ${low.join(', ')}.` : ''} Signed electronically.`.slice(0, 500), req.user.id, now, now).lastInsertRowid);
      for (const p of prev) db.prepare("UPDATE dq_records SET status = 'superseded', status_reason = ?, superseded_by = ?, updated_at = ? WHERE id = ?").run(`Replaced by ${number}`, id, now, p.id);
      fid = Number(db.prepare(`INSERT INTO files (stored_name, original_name, mime, size, sha256, purpose, entity_type, entity_id, uploaded_by, uploaded_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(stored, `Road test examination ${d.last_name} ${b.test_date} ${number}.pdf`.replace(/[^\w .-]/g, ''), 'application/pdf', pdf.length, sum, 'dq_record', 'dq_record', id, req.user.id, now).lastInsertRowid);
    })();
    ops.label(db, fid, EXAM_ITEM);
    audit.log(req, 'driver.road_test_examined', { entityType: 'dq_record', entityId: id, after: { number, user_id: u.id, test_date: b.test_date, result, ratings, vehicle: veh ? veh.unit_number : null, file_id: fid, sha256: sum, superseded: prev.map((p) => p.number) } });
    if (result === 'passed') {
      res.flash('ok', `Examination saved to the driver file as ${number}. Now complete the Certificate of Driver's Road Test.`);
      const q = new URLSearchParams({ test_date: b.test_date, power_unit: d.power_unit.slice(0, 120), ...(veh ? { vehicle_id: String(veh.id) } : {}), ...(d.spe_state ? { test_site: d.spe_state } : {}) });
      return res.redirect(`/compliance/drivers/${u.id}/road-test?${q}`);
    }
    res.flash('ok', `Examination saved to the driver file as ${number}. The driver did not pass, so no certificate is made.`);
    res.redirect(`/compliance/drivers/${u.id}`);
  } catch (e) { next(e); }
});

module.exports = r;
