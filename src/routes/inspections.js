'use strict';
// Pre-trip and post-trip vehicle inspections, defects, corrections and management review.
const express = require('express');
const { utcToPacificLocal, rich, html, str, nowIso, fmtDate, fmtDateTime, isYmd, pacificToday, displayName, randomToken, HttpError } = require('../util');
const { empNo } = require('../util');
const { csrfField, options, field, empty, pill, seesArchived, archivedSection, confirmAttr } = require('../ui');
const { STATUS, intOr } = require('../fleet');
const pretrip = require('../pretrip');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const perm = (...p) => (req, res, next) => req.app.locals.auth.requirePerm(...p)(req, res, next);

const KIND = { pre: 'Pre-trip', post: 'Post-trip' };
const RESULTS = ['Pass', 'Defect Identified', 'Not Applicable'];
const FUEL = ['Empty', '1/4', '1/2', '3/4', 'Full'];
const PRE_SECTIONS = [['existing_damage', 'Existing damage (already known)'], ['new_damage', 'Newly discovered damage'], ['mechanical', 'Mechanical concerns'], ['safety', 'Safety concerns'], ['comments', 'Additional driver comments']];
const POST_SECTIONS = [['new_damage', 'Newly discovered damage'], ['mechanical', 'Mechanical concerns'], ['comments', 'Additional comments']];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WEEKLY_DONE = 'Checked earlier this week';
// Weekly items (fluids, Kris 2026-12-10): checked once per week per vehicle. The week starts on the day Owners/Admins choose.
const fluidDay = (db) => { const x = db.prepare("SELECT value FROM settings WHERE key = 'fluid_check_day'").get(); const n = x ? parseInt(x.value, 10) : 1; return n >= 0 && n <= 6 ? n : 1; };
function weekStart(db, today = pacificToday()) {
  const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
  return require('../ops').addDays(today, -((dow - fluidDay(db) + 7) % 7));
}
// For each weekly item name, the pre-trip this week (for this vehicle) that already checked it, if any.
function weeklyDone(db, vehicleId, names, day = pacificToday()) {
  const out = new Map(); if (!names.length) return out;
  const want = new Set(names.map((n) => n.toLowerCase()));
  const rows = db.prepare("SELECT i.id, i.number, i.inspection_date, i.results_json, u.legal_name, u.preferred_name FROM inspections i JOIN users u ON u.id = i.user_id WHERE i.vehicle_id = ? AND i.kind = 'pre' AND i.inspection_date BETWEEN ? AND ? ORDER BY i.id DESC").all(vehicleId, weekStart(db, day), day);
  for (const row of rows) {
    for (const x of JSON.parse(row.results_json)) {
      const k = String(x.item).toLowerCase();
      if (want.has(k) && !out.has(k) && ['Pass', 'Defect Identified'].includes(x.result)) out.set(k, { id: row.id, number: row.number, date: row.inspection_date, by: displayName(row), result: x.result });
    }
  }
  return out;
}
const ACK = 'I completed this inspection personally and accurately, and the results above are true to the best of my knowledge.';

function checklistFor(db, kind, classification) {
  const c = db.prepare('SELECT * FROM inspection_checklists WHERE kind = ? AND classification = ?').get(kind, classification || '')
    || db.prepare("SELECT * FROM inspection_checklists WHERE kind = ? AND classification = ''").get(kind);
  const v = db.prepare('SELECT * FROM inspection_checklist_versions WHERE checklist_id = ? AND version = ?').get(c.id, c.current_version);
  return { checklist: c, version: v, items: JSON.parse(v.items_json) };
}

function canSee(req, i) {
  if (i.user_id === req.user.id) return true;
  return req.user.permissions.has('fleet.view') && req.app.locals.fleet.inScope(req.user, i.location_id);
}

// ---------- Employee: start and submit ----------
r.get('/inspections/new', login, (req, res) => {
  const { db, fleet } = req.app.locals;
  const kind = KIND[req.query.kind] ? req.query.kind : 'pre';
  const v = req.query.vehicle && fleet.get(req.query.vehicle);
  const draft = pretrip.openFor(db, req.user.id);
  if (draft && (!v || v.id !== draft.vehicle_id || kind !== 'pre')) return res.redirect(pretrip.formUrl(draft.vehicle_id));
  if (!v || v.status === 'retired') {
    const vs = db.prepare("SELECT v.*, l.name location_name FROM vehicles v LEFT JOIN locations l ON l.id = v.location_id WHERE v.status <> 'retired' ORDER BY (v.location_id = ?) DESC, v.unit_number").all(req.user.primary_location_id || 0);
    return res.page({
      title: `${KIND[kind]} inspection`,
      body: html`<h1>${KIND[kind]} Inspection</h1><p>Which vehicle? You can also scan the QR code inside the truck.</p>
      ${vs.length ? html`<div class="stack-sm">${vs.map((x) => html`<a class="ann-card" href="/inspections/new?vehicle=${x.id}&kind=${kind}"><div class="ann-title">Unit ${x.unit_number} · ${x.name}</div><div class="muted small">${x.location_name || ''} · ${STATUS[x.status]}</div></a>`)}</div>` : empty('No vehicles have been added yet.')}`,
    });
  }
  const { version, items } = checklistFor(db, kind, v.classification);
  const sections = kind === 'pre' ? PRE_SECTIONS : POST_SECTIONS;
  const name = `insp-${v.id}-${kind}-v${version.id}`;
  const done = kind === 'pre' ? weeklyDone(db, v.id, items.filter((it) => it.weekly).map((it) => it.name)) : new Map();
  const prior = (it) => it.weekly && done.get(it.name.toLowerCase());
  let saved = null;
  if (draft) {
    const oldItems = JSON.parse(db.prepare('SELECT items_json FROM inspection_checklist_versions WHERE id = ?').get(draft.checklist_version_id).items_json);
    saved = JSON.parse(draft.answers_json);
    if (draft.checklist_version_id !== version.id) saved = pretrip.remap(saved, oldItems, items);
  }
  res.set('Cache-Control', 'private, no-store'); // going Back after submitting must not show the old answers
  // Post-trips keep an unfinished copy on the device only; pre-trips are saved once started and must be finished.
  const keep = kind === 'pre'
    ? html`autocomplete="off" data-pretrip="${v.id}" data-version="${version.id}" data-allow="${pretrip.ALLOWED.join(',')}" ${draft ? html`data-draft="${draft.id}" data-rev="${draft.rev}" data-answers="${JSON.stringify(saved)}"` : ''}`
    : html`data-autosave="${name}"`;
  res.page({
    title: `${KIND[kind]}: Unit ${v.unit_number}`,
    body: html`<p><a href="/fleet/${v.id}">← Unit ${v.unit_number}</a></p>${require('./fleet').banner(v)}
    ${kind === 'pre' ? html`<div class="notice warn pretrip-note" data-pretrip-note role="status" ${draft ? '' : 'hidden'}><b>Finish this pre-trip.</b> ${draft ? `You started it ${pretrip.startedText(draft)}. ` : ''}Once a pre-trip is started, it has to be submitted before you can use other pages. Your answers are saved as you go; add photos last.
      <div class="btn-row"><button type="button" class="btn btn-sm" data-pretrip-next>Show what's left</button><a class="btn btn-sm" href="/contact-management">Call management</a><a class="btn btn-sm" href="/emergency">Emergency</a></div></div>` : ''}
    <form method="post" enctype="multipart/form-data" action="/inspections" class="card stack form-fill" ${keep}>${csrfField(req)}
      <input type="hidden" name="vehicle_id" value="${v.id}"><input type="hidden" name="kind" value="${kind}"><input type="hidden" name="checklist_version_id" value="${version.id}"><input type="hidden" name="client_token" value="${randomToken(18)}">
      <div class="muted small">${displayName(req.user)} · ${fmtDate(pacificToday())}</div><h1>${KIND[kind]} Inspection: Unit ${v.unit_number}</h1>
      ${field(kind === 'pre' ? 'Starting mileage (odometer)' : 'Ending mileage (odometer)', html`<input name="mileage" inputmode="numeric" maxlength="8" required>`, v.mileage !== null ? `Last recorded: ${v.mileage.toLocaleString()}` : null)}
      ${kind === 'post' ? field('Fuel level', html`<select name="fuel" required>${options(FUEL, null, { blank: 'Choose…' })}</select>`) : ''}
      <h2>Checklist</h2><p class="small muted">Mark each item. Items marked <span class="pill critical">Critical</span> put the vehicle out of service if a defect is found.</p>
      ${items.map((it, i) => { const p = kind === 'pre' && prior(it); return html`<fieldset class="plain insp-item"><legend class="lbl">${it.critical ? html`${pill('Critical', 'critical')} ` : ''}${it.weekly && kind === 'pre' ? html`${pill(p ? 'Weekly · done' : 'Weekly · due', p ? 'ok' : 'important')} ` : ''}${it.name}</legend>
        ${p ? html`<p class="small muted">Already checked this week: ${fmtDate(p.date)} by ${p.by} (<a href="/inspections/${p.id}">${p.number}</a>). Not required today. Mark it only if you checked it again.</p>` : it.weekly && kind === 'pre' ? html`<p class="small muted">Not checked yet this week. Required today.</p>` : ''}
        <div class="choice-row">${RESULTS.map((o) => html`<label class="check big result-opt ${o === 'Pass' ? 'opt-pass' : o === 'Defect Identified' ? 'opt-defect' : 'opt-na'}"><input type="radio" name="r_${i}" value="${o}"${p ? '' : ' required'}> ${o === 'Defect Identified' ? 'Defect' : o === 'Not Applicable' ? 'N/A' : o}</label>`)}</div>
        <div class="ff" data-show-field="r_${i}" data-show-value="Defect Identified">
          ${field('Describe the defect', html`<textarea name="d_${i}" rows="2" maxlength="1000"></textarea>`)}
          ${field('Photo (if safe)', html`<input type="file" name="file_f${i}" accept="image/*" capture="environment">`)}</div></fieldset>`; })}
      <h2>Notes</h2>${sections.map(([k, l]) => field(l, html`<textarea name="x_${k}" rows="2" maxlength="2000"></textarea>`))}
      ${field('Photos of damage or concerns (optional)', html`<input type="file" name="files" accept="image/*,video/mp4,video/quicktime" multiple>`)}
      <label class="check big danger-check"><input type="checkbox" name="unsafe" value="1"> This vehicle is NOT safe to drive</label>
      <label class="check big"><input type="checkbox" name="ack" value="1" required> ${ACK}</label>
      <button class="btn btn-primary btn-lg" data-once>Submit inspection</button></form>
    ${kind === 'pre' ? html`<details class="card" data-pretrip-cancel ${draft ? '' : 'hidden'}><summary>Wrong truck, or can't finish?</summary>
      <form method="post" action="/inspections/draft/cancel" class="stack">${csrfField(req)}<p class="small">Management can see that this pre-trip was started and cancelled, and why.</p>
        ${field('Why are you cancelling?', html`<input name="reason" required maxlength="300" placeholder="Example: I picked the wrong truck">`)}<div><button class="btn btn-danger">Cancel this pre-trip</button></div></form></details><script src="/pretrip.js?v=2" defer></script>` : ''}`,
  });
});

// Saves a pre-trip as it is filled in. The first answer starts it; clearing every answer means it was never started.
r.post('/inspections/draft', login, (req, res) => {
  const { db, fleet, audit } = req.app.locals;
  const v = fleet.get(req.body.vehicle_id);
  const cv = db.prepare('SELECT * FROM inspection_checklist_versions WHERE id = ?').get(Number(req.body.checklist_version_id));
  if (!v || v.status === 'retired' || !cv) return res.status(400).json({ error: 'Choose a vehicle in use.' });
  const token = str(req.body.client_token, 40);
  const sent = token && db.prepare('SELECT id FROM inspections WHERE client_token = ? AND user_id = ?').get(token, req.user.id);
  if (sent) return res.json({ done: `/inspections/${sent.id}?done=1` });
  const d = pretrip.openFor(db, req.user.id);
  const gone = !d && Number(req.body.draft_id) && db.prepare('SELECT * FROM pretrip_drafts WHERE id = ? AND user_id = ? AND resolved_at IS NOT NULL').get(Number(req.body.draft_id), req.user.id);
  if (gone) { res.flash('info', gone.resolution === 'completed' ? 'Management completed this pre-trip.' : 'Management closed this pre-trip.'); return res.json({ done: gone.inspection_id ? `/inspections/${gone.inspection_id}?done=1` : '/' }); }
  if (d && d.vehicle_id !== v.id) return res.json({ other: pretrip.formUrl(d.vehicle_id) });
  const answers = pretrip.cleanAnswers(req.body.answers, JSON.parse(cv.items_json), PRE_SECTIONS.map(([k]) => k));
  if (!answers) { if (d) db.prepare('DELETE FROM pretrip_drafts WHERE id = ?').run(d.id); return res.json({ id: null, rev: 0 }); }
  const now = nowIso();
  if (d) {
    db.prepare('UPDATE pretrip_drafts SET answers_json = ?, checklist_version_id = ?, rev = rev + 1, updated_at = ? WHERE id = ?').run(JSON.stringify(answers), cv.id, now, d.id);
    return res.json({ id: d.id, rev: d.rev + 1 });
  }
  const id = Number(db.prepare('INSERT INTO pretrip_drafts (user_id, vehicle_id, checklist_version_id, answers_json, started_at, updated_at) VALUES (?,?,?,?,?,?)').run(req.user.id, v.id, cv.id, JSON.stringify(answers), now, now).lastInsertRowid);
  audit.log(req, 'inspection.pretrip_started', { entityType: 'vehicle', entityId: v.id, after: { vehicle: v.unit_number } });
  res.json({ id, rev: 1 });
});
r.post('/inspections/draft/cancel', login, (req, res, next) => {
  const { db, audit } = req.app.locals;
  const d = pretrip.openFor(db, req.user.id);
  if (!d) { res.flash('ok', 'There is no unfinished pre-trip to cancel.'); return res.redirect('/'); }
  const reason = str(req.body.reason, 300);
  if (!reason) return next(new HttpError(400, 'Say why you are cancelling.'));
  db.prepare("UPDATE pretrip_drafts SET status = 'cancelled', cancel_reason = ?, closed_at = ? WHERE id = ?").run(reason, nowIso(), d.id);
  audit.log(req, 'inspection.pretrip_cancelled', { entityType: 'vehicle', entityId: d.vehicle_id, after: { vehicle: d.unit_number }, reason });
  res.flash('ok', `Pre-trip for Unit ${d.unit_number} cancelled. The truck still needs a pre-trip before it is driven.`);
  res.redirect('/');
});

// Defects open a maintenance request, change the truck's status and alert fleet managers.
function reportDefects(req, v, insp, { defects, unsafe, critical }) {
  const { db, fleet, svc } = req.app.locals;
  if (defects.length || unsafe) {
    const ids = db.prepare('SELECT id FROM inspection_defects WHERE inspection_id = ?').all(insp.id).map((x) => x.id);
    const mr = require('./maintenance').createMaintenance(req, {
      subjectType: 'vehicle', vehicleId: v.id, locationId: v.location_id, category: 'Inspection defect',
      description: db.prepare('SELECT item, description FROM inspection_defects WHERE inspection_id = ?').all(insp.id).map((d) => `${d.item}: ${d.description}`).join('\n'),
      safety: critical, priority: critical ? 'Critical Safety Issue' : 'Moderate', sourceType: 'inspection', sourceId: insp.id, notify: false,
    });
    db.prepare(`UPDATE inspection_defects SET maintenance_request_id = ? WHERE id IN (${ids.map(() => '?').join(',')})`).run(mr, ...ids);
    if (critical && !['out_of_service', 'retired'].includes(v.status)) fleet.setStatus(req, v, 'out_of_service', { kind: 'out_of_service', reason: `Critical defect reported on ${insp.number}`, sourceType: 'inspection', sourceId: insp.id });
    else if (!critical && ['available', 'assigned', 'in_service'].includes(v.status)) fleet.setStatus(req, v, 'maintenance_required', { reason: `Defect reported on ${insp.number}`, sourceType: 'inspection', sourceId: insp.id });
    const managers = [...new Set([...svc.usersWithPermission('fleet.manage'), ...(v.maint_owner_id ? [v.maint_owner_id] : [])])].filter((x) => x !== req.user.id);
    svc.notify(managers, {
      kind: 'fleet', priority: critical ? 'urgent' : 'normal',
      title: critical ? `CRITICAL defect: Unit ${v.unit_number} placed OUT OF SERVICE` : `Defect reported on Unit ${v.unit_number}`,
      body: `${insp.number} by ${displayName(req.user)}: ${defects.map((d) => d.item).join(', ') || 'unsafe to drive'}`, link: `/inspections/${insp.id}`,
    });
  }
}

r.post('/inspections', login, (req, res, next) => {
  const { db, fleet, svc, audit, saveUploads } = req.app.locals;
  const v = fleet.get(req.body.vehicle_id);
  const kind = KIND[req.body.kind] ? req.body.kind : null;
  if (!v || !kind || v.status === 'retired') return next(new HttpError(400, 'Choose a vehicle in use.'));
  const token = str(req.body.client_token, 40) || null;
  const dup = token && db.prepare('SELECT id FROM inspections WHERE client_token = ?').get(token);
  const finishDraft = () => { if (kind === 'pre') db.prepare("DELETE FROM pretrip_drafts WHERE user_id = ? AND vehicle_id = ? AND status = 'open'").run(req.user.id, v.id); };
  if (dup) { finishDraft(); return res.redirect(`/inspections/${dup.id}?done=1`); }
  const cv = db.prepare('SELECT * FROM inspection_checklist_versions WHERE id = ?').get(Number(req.body.checklist_version_id));
  if (!cv || cv.id !== checklistFor(db, kind, v.classification).version.id) { res.flash('error', 'The checklist was updated while you were filling it in. Please check the items and submit again.'); return res.redirect(`/inspections/new?vehicle=${v.id}&kind=${kind}`); }
  const items = JSON.parse(cv.items_json);
  const errs = [];
  const done = kind === 'pre' ? weeklyDone(db, v.id, items.filter((it) => it.weekly).map((it) => it.name)) : new Map();
  const results = items.map((it, i) => {
    let res1 = RESULTS.includes(req.body[`r_${i}`]) ? req.body[`r_${i}`] : null;
    const desc = str(req.body[`d_${i}`], 1000);
    const p = kind === 'pre' && it.weekly && done.get(it.name.toLowerCase());
    if (!res1 && p) return { item: it.name, critical: !!it.critical, weekly: true, result: WEEKLY_DONE, note: `${p.number} on ${fmtDate(p.date)} by ${p.by}`, idx: i };
    if (!res1) errs.push(`Mark “${it.name}”.`);
    if (res1 === 'Defect Identified' && !desc) errs.push(`Describe the defect for “${it.name}”.`);
    return { item: it.name, critical: !!it.critical, ...(it.weekly ? { weekly: true } : {}), result: res1, note: res1 === 'Defect Identified' ? desc : null, idx: i };
  });
  const miles = intOr(req.body.mileage);
  if (miles === null) errs.push('Enter the odometer reading.');
  if (!req.body.ack) errs.push('Confirm the inspection statement.');
  if (kind === 'post' && !FUEL.includes(req.body.fuel)) errs.push('Choose the fuel level.');
  if (!errs.length && v.mileage !== null && miles < v.mileage) errs.push(`Mileage ${miles.toLocaleString()} is lower than the last recorded ${v.mileage.toLocaleString()}. Check the odometer.`);
  if (errs.length) {
    (req.files || []).forEach((x) => { try { require('fs').unlinkSync(x.path); } catch { /* ignore */ } });
    res.flash('error', errs.slice(0, 4).join(' '));
    return res.redirect(`/inspections/new?vehicle=${v.id}&kind=${kind}`);
  }
  const extra = {};
  for (const [k] of kind === 'pre' ? PRE_SECTIONS : POST_SECTIONS) { const t = str(req.body[`x_${k}`], 2000); if (t) extra[k] = t; }
  if (kind === 'post') extra.fuel = req.body.fuel;
  const unsafe = !!req.body.unsafe;
  if (unsafe) extra.unsafe = true;
  const defects = results.filter((x) => x.result === 'Defect Identified');
  const critical = unsafe || defects.some((d) => d.critical);
  const files = req.files || [];
  const now = nowIso();
  let id;
  try {
    id = db.transaction(() => {
      const statusBefore = v.status;
      const newId = Number(db.prepare(`INSERT INTO inspections (number, vehicle_id, user_id, location_id, kind, checklist_version_id, mileage, results_json, extra_json, defect_count, critical, vehicle_status_at, ack_statement, client_token, inspection_date, submitted_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(svc.nextNumber('inspections', 'INSP-', 6), v.id, req.user.id, v.location_id, kind, cv.id, miles, JSON.stringify(results.map(({ idx, ...x }) => x)),
        JSON.stringify(extra), defects.length + (unsafe && !defects.length ? 1 : 0), critical ? 1 : 0, statusBefore, ACK, token, pacificToday(), now).lastInsertRowid);
      finishDraft();
      fleet.recordMileage(req, v, miles, `${KIND[kind]} inspection`, newId);
      const insD = db.prepare('INSERT INTO inspection_defects (inspection_id, vehicle_id, item, description, critical, created_at) VALUES (?,?,?,?,?,?)');
      for (const d of defects) insD.run(newId, v.id, d.item, d.note, d.critical ? 1 : 0, now);
      if (unsafe) insD.run(newId, v.id, 'Driver reported vehicle unsafe to drive', extra.safety || extra.mechanical || extra.comments || 'Driver marked the vehicle unsafe to drive.', 1, now);
      return newId;
    })();
  } catch (e) { return next(e); }
  // Photos: per-item photos are labeled with the item name, general photos as "general"
  for (const it of results) {
    req.files = files.filter((x) => x.fieldname === `file_f${it.idx}`);
    if (req.files.length) saveUploads(req, 'inspection_photo', 'inspection', id);
  }
  req.files = files.filter((x) => x.fieldname === 'files').slice(0, 8);
  saveUploads(req, 'inspection_photo', 'inspection', id);
  req.files = files;
  const insp = db.prepare('SELECT * FROM inspections WHERE id = ?').get(id);
  audit.log(req, 'inspection.submitted', { entityType: 'inspection', entityId: id, after: { number: insp.number, vehicle: v.unit_number, kind, mileage: miles, defects: insp.defect_count, critical } });
  reportDefects(req, v, insp, { defects, unsafe, critical });
  res.flash(critical ? 'error' : 'ok', critical ? 'Inspection saved. A critical defect was reported, so this vehicle is now OUT OF SERVICE. Do not drive it. Management has been notified.' : defects.length ? 'Inspection saved. Management has been notified of the defects.' : 'Inspection saved. Thank you.');
  res.redirect(`/inspections/${id}?done=1`);
});

// ---------- View, correct defects, review ----------
// Says which answers management entered when it completed an unfinished inspection, and what the driver had put.
const mgmtNote = (x) => (x.mgmt ? `Entered by management${x.was ? ` (driver had marked ${x.was === 'Defect Identified' ? 'Defect' : x.was}${x.was_note ? `: ${x.was_note}` : ''})` : ''}` : '');
function loadInspection(req, id) {
  const { db } = req.app.locals;
  const i = db.prepare(`SELECT i.*, v.unit_number, v.name vehicle_name, v.status vehicle_status, u.legal_name, u.preferred_name, u.employee_number, l.name location_name, cv.version checklist_version,
      rv.legal_name reviewer FROM inspections i JOIN vehicles v ON v.id = i.vehicle_id JOIN users u ON u.id = i.user_id LEFT JOIN locations l ON l.id = i.location_id
      JOIN inspection_checklist_versions cv ON cv.id = i.checklist_version_id LEFT JOIN users rv ON rv.id = i.reviewed_by WHERE i.id = ?`).get(Number(id));
  if (!i || !canSee(req, i)) throw new HttpError(404, 'Inspection not found.');
  return i;
}

r.get('/inspections/:id', login, (req, res, next) => {
  if (!/^\d+$/.test(req.params.id)) return next('route');
  const { db } = req.app.locals;
  let i; try { i = loadInspection(req, req.params.id); } catch (e) { return next(e); }
  const results = JSON.parse(i.results_json); const extra = JSON.parse(i.extra_json);
  const defects = db.prepare('SELECT d.*, u.legal_name resolver FROM inspection_defects d LEFT JOIN users u ON u.id = d.resolved_by WHERE inspection_id = ? ORDER BY d.id').all(i.id);
  const photos = db.prepare("SELECT id, original_name FROM files WHERE entity_type = 'inspection' AND entity_id = ?").all(i.id);
  const canFix = req.user.permissions.has('maintenance.manage') || req.user.permissions.has('fleet.manage');
  const labels = Object.fromEntries([...PRE_SECTIONS, ...POST_SECTIONS]);
  const amends = db.prepare('SELECT a.*, u.legal_name, u.preferred_name FROM inspection_amendments a JOIN users u ON u.id = a.amended_by WHERE a.inspection_id = ? ORDER BY a.id').all(i.id);
  res.page({
    title: i.number,
    body: html`<p class="no-print"><a href="/fleet/${i.vehicle_id}">← Unit ${i.unit_number}</a>${req.user.permissions.has('fleet.view') ? html` · <a href="/admin/inspections">All inspections</a>` : ''}</p>
    ${req.query.done ? html`<div data-clear-draft="insp-${i.vehicle_id}-${i.kind}-v${i.checklist_version_id}" ${i.kind === 'pre' ? html`data-clear-pretrip="${i.vehicle_id}"` : ''}></div>` : ''}
    <article class="card"><div class="muted small">${i.number} · checklist version ${i.checklist_version}</div><h1>${KIND[i.kind]} Inspection: Unit ${i.unit_number}</h1>
      <div class="btn-row no-print"><button class="btn btn-sm" type="button" data-print>Print</button><a class="btn btn-sm" href="/inspections/${i.id}/pdf">Download PDF</a>${seesArchived(req) ? html`<a class="btn btn-sm" href="/inspections/${i.id}/edit">Edit</a>` : ''}</div>
      ${amends.length ? html`<div class="notice info">Edited by management ${amends.length === 1 ? 'once' : `${amends.length} times`}. The driver's original answers are kept in the edit history below.</div>` : ''}
      ${extra.management ? html`<div class="notice warn"><b>Completed by management.</b> ${displayName(i)} started this inspection but didn't submit it.${results.some((x) => x.result === pretrip.NOT_CHECKED) ? ' Some items were not checked, so it does not count as a finished pre-trip for that day.' : ''}</div>` : ''}
      <dl class="kv"><dt>${extra.management ? 'Started by' : 'Driver'}</dt><dd>${displayName(i)}${empNo(i.employee_number, ' (', ')')}</dd><dt>Date and time</dt><dd>${fmtDateTime(i.submitted_at)}</dd><dt>Location</dt><dd>${i.location_name || ''}</dd>
        <dt>${i.kind === 'pre' ? 'Starting' : 'Ending'} mileage</dt><dd>${i.mileage !== null ? i.mileage.toLocaleString() : ''}</dd>${extra.fuel ? html`<dt>Fuel level</dt><dd>${extra.fuel}</dd>` : ''}
        <dt>Result</dt><dd>${i.critical ? pill('Critical defect', 'critical') : i.defect_count ? pill(`${i.defect_count} defect${i.defect_count > 1 ? 's' : ''}`, 'important') : results.some((x) => x.result === pretrip.NOT_CHECKED) ? pill('Some items not checked', 'important') : pill('No defects', 'ok')}${extra.unsafe ? html` ${pill('Driver marked unsafe to drive', 'critical')}` : ''}</dd>
        <dt>${extra.management ? 'Statement' : 'Driver statement'}</dt><dd>${i.ack_statement}</dd></dl>
      <div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Item</th><th>Result</th><th>Details</th></tr></thead><tbody>
        ${results.map((x) => html`<tr><td>${x.item}${x.critical ? ' *' : ''}</td><td>${x.result === 'Defect Identified' ? pill('Defect', x.critical ? 'critical' : 'important') : x.result === pretrip.NOT_CHECKED ? pill('Not Checked', 'important') : x.result}</td><td>${x.note || ''}${mgmtNote(x) ? html`<div class="small muted">${mgmtNote(x)}</div>` : ''}</td></tr>`)}</tbody></table></div>
      <p class="small muted">* Critical item</p>
      ${Object.entries(extra).filter(([k]) => labels[k]).map(([k, t]) => html`<h3>${labels[k]}</h3><div class="pre">${rich(t)}</div>`)}
      ${photos.length ? html`<h3>Photos</h3><div class="attach-row">${photos.map((p) => html`<a href="/files/${p.id}" target="_blank" rel="noopener"><img src="/files/${p.id}" alt="${p.original_name}" class="attach-img"></a>`)}</div>` : ''}
    </article>
    ${defects.length ? html`<section class="card" id="defects"><h2>Defects and Corrections</h2>${defects.map((d) => html`<div class="box stack-sm">
      <div>${d.critical ? pill('Critical', 'critical') : pill('Defect', 'important')} <b>${d.item}</b>: ${d.description}</div>
      ${d.maintenance_request_id ? html`<div class="small"><a href="/maintenance/${d.maintenance_request_id}">Maintenance request</a></div>` : ''}
      ${d.status === 'open' ? (canFix ? html`<form method="post" action="/inspections/defects/${d.id}/resolve" class="stack-sm">${csrfField(req)}
          <div class="grid-2"><select name="status" aria-label="Outcome">${options([['corrected', 'Corrected'], ['no_repair_needed', 'Checked: no repair needed']], 'corrected')}</select><input name="resolution" required maxlength="1000" placeholder="What was done?" aria-label="Resolution"></div>
          <input name="certification" maxlength="300" placeholder="Mechanic or driver certification, if applicable (name, date)" aria-label="Certification"><div><button class="btn btn-sm">Record correction</button></div></form>` : html`<div class="small">${pill('Open', 'important')} Waiting for correction.</div>`)
        : html`<div class="small">${pill(d.status === 'corrected' ? 'Corrected' : 'No repair needed', 'ok')} ${fmtDateTime(d.resolved_at)} by ${d.resolver || ''}: ${d.resolution}${d.certification ? html`<div>Certification: ${d.certification}</div>` : ''}</div>`}
      </div>`)}${i.vehicle_status === 'out_of_service' ? html`<p class="small">The vehicle stays out of service until someone authorized returns it to service from the <a href="/admin/fleet/${i.vehicle_id}">vehicle record</a>.</p>` : ''}</section>` : ''}
    ${amends.length ? html`<section class="card" id="edits"><h2>Edit History</h2><ol class="timeline">${amends.map((a) => html`<li><div class="small muted">${fmtDateTime(a.amended_at)} · ${displayName(a)}</div><div><b>Reason:</b> ${a.reason}</div>
      <div class="small">${amendDiff(a).map((d) => html`<div>${d}</div>`)}</div></li>`)}</ol></section>` : ''}
    <section class="card"><h2>Management Review</h2>${i.reviewed_at ? html`<p>Reviewed by ${i.reviewer} on ${fmtDateTime(i.reviewed_at)}${i.review_note ? html`: ${i.review_note}` : ''}</p>`
      : req.user.permissions.has('fleet.manage') ? html`<form method="post" action="/inspections/${i.id}/review" class="row-form">${csrfField(req)}<input name="note" maxlength="500" placeholder="Review note (optional)" aria-label="Review note"><button class="btn">Mark reviewed</button></form>` : html`<p class="muted">Not reviewed yet.</p>`}</section>`,
  });
});

// ---------- Unfinished pre-trips: Owners and Admins complete or close them (Kris, 2026-12-31) ----------
const draftPill = (d) => (d.status === 'open' ? pill('In progress', 'info') : d.status === 'cancelled' ? pill('Cancelled', 'muted') : pill('Not finished', 'important'));
function loadDraft(req, id) {
  const { db, fleet } = req.app.locals;
  if (!seesArchived(req)) throw new HttpError(403, 'Only Owners and Admins can correct unfinished inspections.');
  pretrip.closeOld(db);
  const d = db.prepare('SELECT d.*, u.legal_name, u.preferred_name, u.status user_status, cv.items_json FROM pretrip_drafts d JOIN users u ON u.id = d.user_id JOIN inspection_checklist_versions cv ON cv.id = d.checklist_version_id WHERE d.id = ?').get(Number(id));
  if (!d) throw new HttpError(404, 'That pre-trip is no longer unfinished. The employee may have just submitted it.');
  if (d.resolved_at) throw new HttpError(400, 'This one was already corrected.');
  const day = utcToPacificLocal(d.started_at).slice(0, 10); const items = JSON.parse(d.items_json);
  return { d, v: fleet.get(d.vehicle_id), day, items, answers: JSON.parse(d.answers_json), done: weeklyDone(db, d.vehicle_id, items.filter((it) => it.weekly).map((it) => it.name), day) };
}
r.get('/inspections/unfinished/:id', login, (req, res, next) => {
  const { db } = req.app.locals;
  let x; try { x = loadDraft(req, req.params.id); } catch (e) { return next(e); }
  const { d, v, day, items, answers, done } = x;
  const other = db.prepare(`SELECT i.id, i.number, i.submitted_at, u.legal_name, u.preferred_name FROM inspections i JOIN users u ON u.id = i.user_id WHERE i.vehicle_id = ? AND i.kind = 'pre' AND i.inspection_date = ? AND ${pretrip.ALL_CHECKED} ORDER BY i.id DESC`).get(v.id, day);
  res.set('Cache-Control', 'private, no-store');
  res.page({
    title: `Correct Pre-Trip: Unit ${v.unit_number}`,
    body: html`<p><a href="/admin/inspections">← Inspections</a></p><h1>Correct Unfinished Pre-Trip: Unit ${v.unit_number}</h1>
    <p>${displayName(d)} started this ${fmtDateTime(d.started_at)}. Last answer saved ${fmtDateTime(d.updated_at)}. ${draftPill(d)}${d.cancel_reason ? html` <span class="muted">“${d.cancel_reason}”</span>` : ''}</p>
    ${d.status === 'open' ? html`<div class="notice warn">${displayName(d)} may still be working on this. Check with them first; saving or closing it here ends it on their phone.</div>` : ''}
    ${other ? html`<div class="notice info">Unit ${v.unit_number} already has a pre-trip for ${fmtDate(day)}: <a href="/inspections/${other.id}">${other.number}</a> by ${displayName(other)}, ${fmtDateTime(other.submitted_at)}. You probably only need to close this one.</div>` : ''}
    <form method="post" action="/inspections/unfinished/${d.id}/complete" class="card stack">${csrfField(req)}<h2>Complete It</h2>
      <p class="small">The record will say that you completed it, and which answers you entered. ${displayName(d)}'s own answers are kept, and they are not shown as having signed it. Leave anything nobody checked as “Not checked.”</p>
      ${field('Starting mileage', html`<input name="mileage" inputmode="numeric" maxlength="8" value="${answers.mileage || ''}">`, `${answers.mileage ? `Entered by ${displayName(d)}. ` : 'Not entered by the employee. '}Leave blank if you don't know it.`)}
      <div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Item</th><th>Result</th><th>Details</th></tr></thead><tbody>
      ${items.map((it, k) => { const a = answers[`r_${k}`]; const p = it.weekly && done.get(it.name.toLowerCase()); return html`<tr class="${a || p ? '' : 'row-warn'}"><td>${it.name}${it.critical ? ' *' : ''}${a ? '' : html`<div class="small muted">${p ? 'Checked earlier that week' : 'Not answered'}</div>`}</td>
        <td><select name="r_${k}" aria-label="${it.name} result">${options([['', p ? WEEKLY_DONE : 'Not checked'], ...RESULTS.map((o) => [o, o === 'Defect Identified' ? 'Defect' : o])], a || '')}</select></td>
        <td><input name="d_${k}" maxlength="1000" value="${answers[`d_${k}`] || ''}" aria-label="${it.name} details"></td></tr>`; })}</tbody></table></div>
      ${PRE_SECTIONS.map(([k, l]) => field(l, html`<textarea name="x_${k}" rows="2" maxlength="2000">${answers[`x_${k}`] || ''}</textarea>`))}
      <label class="check"><input type="checkbox" name="unsafe" value="1" ${answers.unsafe ? 'checked' : ''}> This vehicle is NOT safe to drive</label>
      ${field('Reason, and how you confirmed the answers (required)', html`<input name="reason" required maxlength="500" placeholder="e.g. Phone died; went over each item with the driver by phone">`)}
      <p class="small muted">* Critical item. A defect on a critical item puts the vehicle out of service now. If any item is left “Not checked,” that day still shows as missing a finished pre-trip.</p>
      <div><button class="btn btn-primary" data-once>Save as completed by management</button></div></form>
    <form method="post" action="/inspections/unfinished/${d.id}/close" class="card stack">${csrfField(req)}<h2>Or Close It Without Completing</h2>
      <p class="small">For a wrong truck, a duplicate, or a truck that wasn't driven. No inspection is recorded.</p>
      ${field('Reason (required)', html`<input name="reason" required maxlength="500" placeholder="e.g. Picked the wrong truck">`)}
      <div><button class="btn" ${confirmAttr('Close this pre-trip without recording an inspection?')}>Close it</button></div></form>`,
  });
});
r.post('/inspections/unfinished/:id/complete', login, (req, res, next) => {
  const { db, svc, audit, fleet } = req.app.locals;
  try {
    const { d, v, day, items, answers, done } = loadDraft(req, req.params.id); const b = req.body;
    const reason = str(b.reason, 500);
    if (!reason) throw new HttpError(400, 'Give the reason, and how you confirmed the answers.');
    const errs = [];
    const results = items.map((it, k) => {
      const base = { item: it.name, critical: !!it.critical, ...(it.weekly ? { weekly: true } : {}) };
      const had = RESULTS.includes(answers[`r_${k}`]) ? answers[`r_${k}`] : null; const hadNote = str(answers[`d_${k}`], 1000) || null;
      const p = it.weekly && done.get(it.name.toLowerCase());
      const result = RESULTS.includes(b[`r_${k}`]) ? b[`r_${k}`] : p ? WEEKLY_DONE : pretrip.NOT_CHECKED;
      const note = result === WEEKLY_DONE ? `${p.number} on ${fmtDate(p.date)} by ${p.by}` : str(b[`d_${k}`], 1000) || null;
      if (result === 'Defect Identified' && !note) errs.push(`Describe the defect for “${it.name}”.`);
      const same = had === result && (had !== 'Defect Identified' || hadNote === note);
      const entered = !same && (had || RESULTS.includes(result));
      return { ...base, result, note, ...(entered ? { mgmt: true, ...(had ? { was: had, ...(hadNote ? { was_note: hadNote } : {}) } : {}) } : {}) };
    });
    const raw = String(b.mileage ?? '').trim(); const miles = raw === '' ? null : intOr(raw);
    if (raw !== '' && (miles === null || miles > 3000000)) errs.push('Enter a valid mileage, or leave it blank.');
    if (!results.some((x) => RESULTS.includes(x.result))) errs.push('Nothing on the checklist was checked. Close it instead of completing it.');
    if (errs.length) throw new HttpError(400, errs.slice(0, 3).join(' '));
    const extra = { management: true };
    for (const [k] of PRE_SECTIONS) { const t = str(b[`x_${k}`], 2000); if (t) extra[k] = t; }
    const unsafe = !!b.unsafe; if (unsafe) extra.unsafe = true;
    const defects = results.filter((x) => x.result === 'Defect Identified'); const critical = unsafe || defects.some((x) => x.critical);
    const now = nowIso();
    const statement = `Completed by management. ${displayName(d)} started this inspection ${fmtDateTime(d.started_at)} but did not submit it or sign the driver statement. ${displayName(req.user)} completed it ${fmtDateTime(now)}. Reason: ${reason}`;
    const id = db.transaction(() => {
      const newId = Number(db.prepare(`INSERT INTO inspections (number, vehicle_id, user_id, location_id, kind, checklist_version_id, mileage, results_json, extra_json, defect_count, critical, vehicle_status_at, ack_statement, inspection_date, submitted_at)
        VALUES (?,?,?,?,'pre',?,?,?,?,?,?,?,?,?,?)`).run(svc.nextNumber('inspections', 'INSP-', 6), v.id, d.user_id, v.location_id, d.checklist_version_id, miles, JSON.stringify(results), JSON.stringify(extra),
        defects.length + (unsafe && !defects.length ? 1 : 0), critical ? 1 : 0, fleet.statusOn(v.id, day, v.status), statement, day, now).lastInsertRowid);
      // The truck's mileage only moves forward; later readings stay in charge.
      if (miles !== null && (v.mileage === null || miles > v.mileage)) fleet.recordMileage(req, v, miles, 'Pre-trip inspection', newId);
      const insD = db.prepare('INSERT INTO inspection_defects (inspection_id, vehicle_id, item, description, critical, created_at) VALUES (?,?,?,?,?,?)');
      for (const x of defects) insD.run(newId, v.id, x.item, x.note, x.critical ? 1 : 0, now);
      if (unsafe) insD.run(newId, v.id, 'Vehicle reported unsafe to drive', extra.safety || extra.mechanical || extra.comments || 'Marked unsafe to drive.', 1, now);
      db.prepare("UPDATE pretrip_drafts SET status = CASE status WHEN 'open' THEN 'not_finished' ELSE status END, closed_at = COALESCE(closed_at, ?), resolution = 'completed', resolved_by = ?, resolved_at = ?, resolve_reason = ?, inspection_id = ? WHERE id = ?").run(now, req.user.id, now, reason, newId, d.id);
      return newId;
    })();
    const insp = db.prepare('SELECT * FROM inspections WHERE id = ?').get(id);
    audit.log(req, 'inspection.completed_by_management', { entityType: 'inspection', entityId: id, before: { started_by: d.user_id, answers }, after: { number: insp.number, vehicle: v.unit_number, mileage: miles, results, defects: insp.defect_count, critical }, reason });
    reportDefects(req, v, insp, { defects, unsafe, critical });
    if (d.user_id !== req.user.id && d.user_status === 'active') svc.notify([d.user_id], { kind: 'fleet', title: `Management completed your unfinished pre-trip for Unit ${v.unit_number}`, body: 'Tap to see what was recorded.', link: `/inspections/${id}` });
    res.flash(critical ? 'error' : 'ok', critical ? `Saved. A critical defect was recorded, so Unit ${v.unit_number} is now OUT OF SERVICE.` : `Saved as ${insp.number}.`);
    res.redirect(`/inspections/${id}`);
  } catch (e) { next(e); }
});
r.post('/inspections/unfinished/:id/close', login, (req, res, next) => {
  const { db, audit } = req.app.locals;
  try {
    const { d, v } = loadDraft(req, req.params.id);
    const reason = str(req.body.reason, 500);
    if (!reason) throw new HttpError(400, 'Give a reason for closing it.');
    const now = nowIso();
    db.prepare("UPDATE pretrip_drafts SET status = CASE status WHEN 'open' THEN 'not_finished' ELSE status END, closed_at = COALESCE(closed_at, ?), resolution = 'closed', resolved_by = ?, resolved_at = ?, resolve_reason = ? WHERE id = ?").run(now, req.user.id, now, reason, d.id);
    audit.log(req, 'inspection.pretrip_closed', { entityType: 'vehicle', entityId: v.id, before: { started_by: d.user_id, status: d.status, answers: JSON.parse(d.answers_json) }, after: { vehicle: v.unit_number }, reason });
    res.flash('ok', `Closed. No inspection was recorded for Unit ${v.unit_number}.`);
    res.redirect('/admin/inspections');
  } catch (e) { next(e); }
});

// ---------- Owner/Admin edits (Kris, 2026-12-11). Every edit keeps the earlier values and a reason. ----------
function amendDiff(a) {
  const out = []; const lab = Object.fromEntries([...PRE_SECTIONS, ...POST_SECTIONS, ['fuel', 'Fuel level']]);
  if (a.before_mileage !== a.after_mileage) out.push(`Mileage: ${a.before_mileage ?? '—'} → ${a.after_mileage ?? '—'}`);
  const b = JSON.parse(a.before_results_json); const n = JSON.parse(a.after_results_json);
  n.forEach((x, k) => { const o = b[k] || {}; if (o.result !== x.result || (o.note || '') !== (x.note || '')) out.push(`${x.item}: ${o.result || '—'}${o.note ? ` (${o.note})` : ''} → ${x.result}${x.note ? ` (${x.note})` : ''}`); });
  const be = JSON.parse(a.before_extra_json); const ne = JSON.parse(a.after_extra_json);
  for (const k of new Set([...Object.keys(be), ...Object.keys(ne)])) if (lab[k] && (be[k] || '') !== (ne[k] || '')) out.push(`${lab[k]}: “${be[k] || ''}” → “${ne[k] || ''}”`);
  return out;
}
// When an edit changes an inspection's mileage and that reading is still the truck's latest, the truck's mileage follows the edit
// (Kris, 2026-12-11: a wrong odometer entry blocked the next pre-trip). Later readings stay in charge if there are any.
function syncVehicleMileage(req, inspectionId, reason) {
  const { db, fleet } = req.app.locals;
  const i = db.prepare('SELECT id, vehicle_id, mileage FROM inspections WHERE id = ?').get(inspectionId);
  if (!i || i.mileage === null) return false;
  const v = fleet.get(i.vehicle_id);
  const last = db.prepare('SELECT * FROM vehicle_mileage WHERE vehicle_id = ? ORDER BY id DESC LIMIT 1').get(v.id);
  const latestIsThis = last && last.source_id === i.id && / inspection/.test(last.source);
  const latestIsEdit = last && last.source === 'Inspection edit' && last.source_id === i.id;
  if (!(latestIsThis || latestIsEdit) || v.mileage === i.mileage) return false;
  fleet.recordMileage(req, v, i.mileage, 'Inspection edit', i.id, { allowLower: true, reason });
  return true;
}
function editable(req, id) {
  if (!seesArchived(req)) throw new HttpError(403, 'Only Owners and Admins can edit inspections.');
  return loadInspection(req, id);
}
r.get('/inspections/:id/edit', login, (req, res, next) => {
  let i; try { i = editable(req, req.params.id); } catch (e) { return next(e); }
  const results = JSON.parse(i.results_json); const extra = JSON.parse(i.extra_json);
  const sections = i.kind === 'pre' ? PRE_SECTIONS : POST_SECTIONS;
  const opts = (x) => [...RESULTS, ...([WEEKLY_DONE, pretrip.NOT_CHECKED].includes(x.result) ? [x.result] : [])];
  res.page({
    title: `Edit ${i.number}`,
    body: html`<p><a href="/inspections/${i.id}">← ${i.number}</a></p>
    <form method="post" action="/inspections/${i.id}/edit" class="card stack">${csrfField(req)}
      <div class="muted small">${i.number} · ${displayName(i)} · ${fmtDateTime(i.submitted_at)}</div><h1>Edit ${KIND[i.kind]} Inspection: Unit ${i.unit_number}</h1>
      <div class="banner warn">The driver's original answers are kept permanently and shown in the edit history, with your name and reason. The driver, vehicle, date and driver statement can't be changed.</div>
      ${field(i.kind === 'pre' ? 'Starting mileage' : 'Ending mileage', html`<input name="mileage" inputmode="numeric" maxlength="8" value="${i.mileage ?? ''}">`)}
      ${i.kind === 'post' ? field('Fuel level', html`<select name="fuel">${options(FUEL, extra.fuel || null, { blank: '—' })}</select>`) : ''}
      <div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Item</th><th>Result</th><th>Details</th></tr></thead><tbody>
      ${results.map((x, k) => html`<tr><td>${x.item}${x.critical ? ' *' : ''}</td><td><select name="r_${k}" aria-label="${x.item} result">${options(opts(x), x.result)}</select></td>
        <td><input name="d_${k}" maxlength="1000" value="${x.note || ''}" aria-label="${x.item} details"></td></tr>`)}</tbody></table></div>
      ${sections.map(([k, l]) => field(l, html`<textarea name="x_${k}" rows="2" maxlength="2000">${extra[k] || ''}</textarea>`))}
      ${field('Reason for the edit (required)', html`<input name="reason" required maxlength="500" placeholder="e.g. Driver tapped the wrong answer; confirmed with them by phone">`)}
      <p class="small muted">Changing an item to Defect adds it to the defects list. Changing a defect to Pass doesn't close it; record the correction on the inspection page.</p>
      <div class="btn-row"><button class="btn btn-primary" data-once>Save edits</button><a class="btn" href="/inspections/${i.id}">Cancel</a></div></form>`,
  });
});
r.post('/inspections/:id/edit', login, (req, res, next) => {
  const { db, audit } = req.app.locals;
  let i; try { i = editable(req, req.params.id); } catch (e) { return next(e); }
  const reason = str(req.body.reason, 500);
  if (!reason) return next(new HttpError(400, 'Give a reason for the edit.'));
  const before = JSON.parse(i.results_json); const extraB = JSON.parse(i.extra_json);
  const errs = [];
  const after = before.map((x, k) => {
    const allowed = [...RESULTS, ...([WEEKLY_DONE, pretrip.NOT_CHECKED].includes(x.result) ? [x.result] : [])];
    const result = allowed.includes(req.body[`r_${k}`]) ? req.body[`r_${k}`] : x.result;
    const note = str(req.body[`d_${k}`], 1000) || null;
    if (result === 'Defect Identified' && !note) errs.push(`Describe the defect for “${x.item}”.`);
    return { ...x, result, note: result === 'Defect Identified' || result === WEEKLY_DONE ? note : (note || null) };
  });
  const extraA = { ...extraB };
  for (const [k] of i.kind === 'pre' ? PRE_SECTIONS : POST_SECTIONS) { const t = str(req.body[`x_${k}`], 2000); if (t) extraA[k] = t; else delete extraA[k]; }
  if (i.kind === 'post' && FUEL.includes(req.body.fuel)) extraA.fuel = req.body.fuel;
  const raw = String(req.body.mileage ?? '').trim(); const miles = raw === '' ? null : intOr(raw);
  if (raw !== '' && miles === null) errs.push('Enter a valid mileage.');
  if (errs.length) return next(new HttpError(400, errs.slice(0, 3).join(' ')));
  const bR = i.results_json; const aR = JSON.stringify(after); const aE = JSON.stringify(extraA);
  if (bR === aR && i.extra_json === aE && i.mileage === miles) { res.flash('info', 'Nothing changed.'); return res.redirect(`/inspections/${i.id}`); }
  const defects = after.filter((x) => x.result === 'Defect Identified');
  const critical = !!extraA.unsafe || defects.some((d) => d.critical);
  const now = nowIso();
  db.transaction(() => {
    db.prepare('INSERT INTO inspection_amendments (inspection_id, before_mileage, before_results_json, before_extra_json, after_mileage, after_results_json, after_extra_json, reason, amended_by, amended_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(i.id, i.mileage, bR, i.extra_json, miles, aR, aE, reason, req.user.id, now);
    db.prepare('UPDATE inspections SET mileage = ?, results_json = ?, extra_json = ?, defect_count = ?, critical = ? WHERE id = ?').run(miles, aR, aE, defects.length + (extraA.unsafe && !defects.length ? 1 : 0), critical ? 1 : 0, i.id);
    const have = new Set(db.prepare('SELECT item FROM inspection_defects WHERE inspection_id = ?').all(i.id).map((d) => d.item));
    for (const d of defects) if (!have.has(d.item)) db.prepare('INSERT INTO inspection_defects (inspection_id, vehicle_id, item, description, critical, created_at) VALUES (?,?,?,?,?,?)').run(i.id, i.vehicle_id, d.item, `${d.note} (added by management edit)`, d.critical ? 1 : 0, now);
  })();
  let truckUpdated = false;
  if (i.mileage !== miles) { try { truckUpdated = syncVehicleMileage(req, i.id, `Corrected on ${i.number}: ${reason}`); } catch (e) { return next(e); } }
  audit.log(req, 'inspection.edited', { entityType: 'inspection', entityId: i.id, before: { mileage: i.mileage, results: before, extra: extraB }, after: { mileage: miles, results: after, extra: extraA }, reason });
  res.flash('ok', `Inspection updated.${truckUpdated ? ` Unit ${i.unit_number}'s mileage is now ${miles.toLocaleString()}.` : ''} The original answers are kept in the edit history.`);
  res.redirect(`/inspections/${i.id}#edits`);
});

r.post('/inspections/defects/:id/resolve', perm('maintenance.manage', 'fleet.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const d = db.prepare('SELECT * FROM inspection_defects WHERE id = ?').get(Number(req.params.id));
  if (!d) return next(new HttpError(404, 'Defect not found.'));
  let i; try { i = loadInspection(req, d.inspection_id); } catch (e) { return next(e); }
  if (d.status !== 'open') return next(new HttpError(400, 'Already resolved.'));
  const st = ['corrected', 'no_repair_needed'].includes(req.body.status) ? req.body.status : null;
  const resolution = str(req.body.resolution, 1000);
  if (!st || !resolution) return next(new HttpError(400, 'Say what was done.'));
  db.prepare('UPDATE inspection_defects SET status = ?, resolved_by = ?, resolved_at = ?, resolution = ?, certification = ? WHERE id = ?').run(st, req.user.id, nowIso(), resolution, str(req.body.certification, 300) || null, d.id);
  audit.log(req, 'inspection.defect_resolved', { entityType: 'inspection', entityId: i.id, after: { defect: d.item, outcome: st, certification: str(req.body.certification, 300) || null }, reason: resolution });
  res.flash('ok', i.vehicle_status === 'out_of_service' && d.critical ? 'Correction recorded. The vehicle is still out of service until someone authorized returns it to service.' : 'Correction recorded.');
  res.redirect(`/inspections/${i.id}#defects`);
});

r.post('/inspections/:id/review', perm('fleet.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  let i; try { i = loadInspection(req, req.params.id); } catch (e) { return next(e); }
  if (i.reviewed_at) return next(new HttpError(400, 'Already reviewed.'));
  db.prepare('UPDATE inspections SET reviewed_by = ?, reviewed_at = ?, review_note = ? WHERE id = ?').run(req.user.id, nowIso(), str(req.body.note, 500) || null, i.id);
  audit.log(req, 'inspection.reviewed', { entityType: 'inspection', entityId: i.id, after: { note: str(req.body.note, 500) || null } });
  res.flash('ok', 'Marked reviewed.');
  res.redirect(`/inspections/${i.id}`);
});

r.get('/inspections/:id/pdf', login, async (req, res, next) => {
  const { db, settings, audit } = req.app.locals;
  let i; try { i = loadInspection(req, req.params.id); } catch (e) { return next(e); }
  const extra = JSON.parse(i.extra_json); const s = settings();
  const labels = Object.fromEntries([...PRE_SECTIONS, ...POST_SECTIONS]);
  const rows = JSON.parse(i.results_json).map((x) => ({ item: x.item + (x.critical ? ' *' : ''), result: x.result, note: [x.note, mgmtNote(x)].filter(Boolean).join(' · ') }));
  for (const [k, t] of Object.entries(extra)) if (labels[k]) rows.push({ item: labels[k], result: '', note: t });
  for (const d of db.prepare('SELECT d.*, u.legal_name FROM inspection_defects d LEFT JOIN users u ON u.id = d.resolved_by WHERE inspection_id = ?').all(i.id)) {
    rows.push({ item: `Correction: ${d.item}`, result: d.status === 'open' ? 'OPEN' : d.status === 'corrected' ? 'Corrected' : 'No repair needed', note: d.status === 'open' ? '' : `${fmtDateTime(d.resolved_at)} ${d.legal_name}: ${d.resolution}${d.certification ? ` (Certification: ${d.certification})` : ''}` });
  }
  const { toPdf } = require('../reports/render');
  const pdf = await toPdf({
    columns: [{ key: 'item', label: 'Item', w: 1.4 }, { key: 'result', label: 'Result', w: 0.9 }, { key: 'note', label: 'Details', w: 2.6 }], rows,
    summary: [['Vehicle', `Unit ${i.unit_number} · ${i.vehicle_name}`], [extra.management ? 'Started by' : 'Driver', `${displayName(i)}${empNo(i.employee_number, ' [', ']')}`], ['Submitted', fmtDateTime(i.submitted_at)], ['Location', i.location_name || ''],
      ['Mileage', i.mileage !== null ? i.mileage.toLocaleString() : ''], ...(extra.fuel ? [['Fuel level', extra.fuel]] : []), ['Checklist version', String(i.checklist_version)], [extra.management ? 'Statement' : 'Driver statement', i.ack_statement],
      ['Management review', i.reviewed_at ? `${i.reviewer}, ${fmtDateTime(i.reviewed_at)}${i.review_note ? `: ${i.review_note}` : ''}` : 'Not reviewed']],
  }, { companyName: s.company_name, title: `${KIND[i.kind]} Inspection ${i.number}`, number: i.number, period: fmtDate(i.inspection_date), filtersText: '* = critical item',
    generatedAt: fmtDateTime(nowIso()), generatedBy: `${displayName(req.user)} [${req.user.employee_number}]`, confidentiality: s.report_confidentiality, confidentialityShort: 'CONFIDENTIAL', footer: s.report_footer, logoPath: null });
  audit.log(req, 'inspection.downloaded', { entityType: 'inspection', entityId: i.id });
  res.set('Cache-Control', 'private, no-store').type('application/pdf').attachment(`${i.number}_Unit_${i.unit_number}.pdf`).send(pdf);
});

// ---------- Management list and checklist settings ----------
r.get('/admin/inspections', perm('fleet.view'), (req, res) => {
  const { db, fleet } = req.app.locals;
  const sc = fleet.scope(req.user);
  const w = []; const p = [];
  const veh = Number(req.query.vehicle) || null; const kind = KIND[req.query.kind] ? req.query.kind : null;
  if (veh) { w.push('i.vehicle_id = ?'); p.push(veh); }
  if (kind) { w.push('i.kind = ?'); p.push(kind); }
  if (req.query.defects === '1') w.push('i.defect_count > 0');
  if (req.query.unreviewed === '1') w.push('i.reviewed_at IS NULL');
  if (sc) { w.push(`i.location_id IN (${sc.map(() => '?').join(',') || 0})`); p.push(...sc); }
  const rows = db.prepare(`SELECT i.*, v.unit_number, u.legal_name, u.preferred_name FROM inspections i JOIN vehicles v ON v.id = i.vehicle_id JOIN users u ON u.id = i.user_id
    ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ORDER BY i.id DESC LIMIT 300`).all(...p);
  const vs = db.prepare('SELECT id, unit_number, name FROM vehicles ORDER BY unit_number').all();
  pretrip.closeOld(db);
  const since = new Date(Date.now() - 14 * 864e5).toISOString();
  const drafts = db.prepare(`SELECT d.*, v.unit_number, v.location_id, u.legal_name, u.preferred_name, m.legal_name by_name FROM pretrip_drafts d JOIN vehicles v ON v.id = d.vehicle_id JOIN users u ON u.id = d.user_id LEFT JOIN users m ON m.id = d.resolved_by
    WHERE (d.resolved_at IS NULL AND (d.status <> 'cancelled' OR d.closed_at >= ?)) OR (d.resolution = 'closed' AND d.resolved_at >= ?) ORDER BY d.status = 'open' DESC, d.id DESC`).all(since, since).filter((d) => (!sc || sc.includes(d.location_id)) && (!veh || d.vehicle_id === veh));
  const unfinished = drafts.filter((d) => !d.resolved_at); const closed = drafts.filter((d) => d.resolved_at);
  const fix = seesArchived(req);
  res.page({
    title: 'Inspections', wide: true,
    body: html`<p><a href="/admin/fleet">← Fleet</a></p><div class="page-head"><h1>Inspections</h1><div class="btn-row"><a class="btn" href="/reports/missing-inspections">Missing inspections</a><a class="btn" href="/reports/inspection-log">Reports</a>
      ${req.user.permissions.has('fleet.manage') ? html`<a class="btn" href="/admin/inspection-checklists">Checklist items</a>` : ''}</div></div>
    ${unfinished.length ? html`<section class="card"><h2>Pre-Trips Started but Not Submitted</h2><p class="small muted">A pre-trip left for ${pretrip.HOURS} hours is closed as not finished. ${fix ? 'Choose Correct to complete one or close it.' : 'An Owner or Admin can correct these.'} Cancelled ones leave this list after 14 days.</p>
      <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Vehicle</th><th>Employee</th><th>Started</th><th>Status</th><th>Reason</th>${fix ? html`<th></th>` : ''}</tr></thead><tbody>
      ${unfinished.map((d) => html`<tr><td>Unit ${d.unit_number}</td><td>${displayName(d)}</td><td>${fmtDateTime(d.started_at)}</td><td>${draftPill(d)}</td><td>${d.cancel_reason || ''}</td>${fix ? html`<td><a class="btn btn-sm" href="/inspections/unfinished/${d.id}">Correct</a></td>` : ''}</tr>`)}</tbody></table></div></section>` : ''}
    ${archivedSection(req, closed.length, html`<ul class="plain small">${closed.map((d) => html`<li>Unit ${d.unit_number} · ${displayName(d)} · started ${fmtDateTime(d.started_at)} · closed by ${d.by_name}: ${d.resolve_reason}</li>`)}</ul>`, 'Pre-Trips Closed by Management')}
    <form class="filters" method="get"><select name="vehicle" aria-label="Vehicle">${options(vs.map((x) => [x.id, `Unit ${x.unit_number} · ${x.name}`]), veh, { blank: 'All vehicles' })}</select>
      <select name="kind" aria-label="Type">${options(Object.entries(KIND), kind, { blank: 'Pre and post' })}</select>
      <label class="check"><input type="checkbox" name="defects" value="1" ${req.query.defects === '1' ? 'checked' : ''}> With defects</label>
      <label class="check"><input type="checkbox" name="unreviewed" value="1" ${req.query.unreviewed === '1' ? 'checked' : ''}> Not reviewed</label><button class="btn">Filter</button></form>
    ${rows.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Inspection</th><th>Vehicle</th><th>Type</th><th>Driver</th><th>Submitted</th><th>Mileage</th><th>Result</th><th>Reviewed</th></tr></thead><tbody>
    ${rows.map((i) => html`<tr><td><a href="/inspections/${i.id}">${i.number}</a></td><td>Unit ${i.unit_number}</td><td>${KIND[i.kind]}</td><td>${displayName(i)}</td><td>${fmtDateTime(i.submitted_at)}</td><td>${i.mileage !== null ? i.mileage.toLocaleString() : ''}</td>
      <td>${i.critical ? pill('Critical', 'critical') : i.defect_count ? pill(`${i.defect_count} defect${i.defect_count > 1 ? 's' : ''}`, 'important') : i.results_json.includes(`"result":"${pretrip.NOT_CHECKED}"`) ? pill('Items not checked', 'important') : pill('Pass', 'ok')}${i.extra_json.includes('"management":true') ? html` ${pill('Completed by management', 'muted')}` : ''}</td><td>${i.reviewed_at ? '✓' : ''}</td></tr>`)}</tbody></table></div>` : empty('No inspections match.')}`,
  });
});

r.get('/admin/inspection-checklists', perm('fleet.manage'), (req, res) => {
  const { db } = req.app.locals;
  const lists = db.prepare('SELECT c.*, v.items_json, v.created_at ver_at, v.change_note FROM inspection_checklists c JOIN inspection_checklist_versions v ON v.checklist_id = c.id AND v.version = c.current_version ORDER BY c.classification, c.kind').all();
  const classes = db.prepare("SELECT DISTINCT classification FROM vehicles WHERE classification IS NOT NULL AND classification <> '' ORDER BY 1").all().map((x) => x.classification);
  res.page({
    title: 'Inspection Checklists', wide: true,
    body: html`<p><a href="/admin/inspections">← Inspections</a></p><h1>Inspection Checklist Items</h1>
    <div class="banner warn">The starting items come from the Crew Central specification. Review them against your vehicles and your regulatory obligations. Put <b>*</b> in front of an item to make it <b>critical</b>: a defect on a critical item puts the vehicle out of service automatically. Put <b>~</b> in front of a pre-trip item to make it <b>weekly</b>, such as fluids: it is required on the first pre-trip of each week for that vehicle, then optional for the rest of that week. Use <b>*~</b> for both.</div>
    <form method="post" action="/admin/inspection-checklists/weekly-day" class="card row-form">${csrfField(req)}<b>Weekly items (fluids) are due starting each</b>
      <select name="day" aria-label="Day of the week">${options(DAYS.map((d, i) => [i, d]), fluidDay(db))}</select><button class="btn">Save day</button>
      <span class="small muted">The first pre-trip on or after this day must check them. Later pre-trips that week can skip them.</span></form>
    ${lists.map((c) => html`<form method="post" action="/admin/inspection-checklists/${c.id}" class="card stack">${csrfField(req)}
      <h2>${KIND[c.kind]} ${c.classification ? html`for “${c.classification}”` : '(all vehicles)'} <span class="muted small">Version ${c.current_version}</span></h2>
      ${field('Items (one per line; * = critical)', html`<textarea name="items" rows="12" maxlength="6000">${JSON.parse(c.items_json).map((it) => `${it.critical ? '*' : ''}${it.weekly ? '~' : ''}${it.critical || it.weekly ? ' ' : ''}${it.name}`).join('\n')}</textarea>`)}
      ${field('What changed? (required)', html`<input name="change_note" required maxlength="300">`)}
      <div><button class="btn">Publish new version</button></div><p class="small muted">Inspections already submitted keep the exact version they used.</p></form>`)}
    ${classes.length ? html`<form method="post" action="/admin/inspection-checklists" class="card row-form">${csrfField(req)}<b>Separate checklist for a classification:</b>
      <select name="kind" aria-label="Type">${options(Object.entries(KIND), 'pre')}</select><select name="classification" aria-label="Classification">${options(classes, null)}</select><button class="btn">Create (starts as a copy)</button></form>` : ''}`,
  });
});
r.post('/admin/inspection-checklists', perm('fleet.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const kind = KIND[req.body.kind] ? req.body.kind : null; const cls = str(req.body.classification, 80);
  if (!kind || !cls) return next(new HttpError(400, 'Choose a type and classification.'));
  if (db.prepare('SELECT 1 FROM inspection_checklists WHERE kind = ? AND classification = ?').get(kind, cls)) return next(new HttpError(400, 'That checklist already exists.'));
  const base = checklistFor(db, kind, '');
  const now = nowIso();
  const id = db.transaction(() => {
    const cid = Number(db.prepare('INSERT INTO inspection_checklists (kind, classification, current_version, updated_at) VALUES (?,?,1,?)').run(kind, cls, now).lastInsertRowid);
    db.prepare('INSERT INTO inspection_checklist_versions (checklist_id, version, items_json, change_note, created_by, created_at) VALUES (?,1,?,?,?,?)').run(cid, base.version.items_json, `Copied from the all-vehicles ${KIND[kind]} list`, req.user.id, now);
    return cid;
  })();
  audit.log(req, 'inspection_checklist.created', { entityType: 'inspection_checklist', entityId: id, after: { kind, classification: cls } });
  res.redirect('/admin/inspection-checklists');
});
r.post('/admin/inspection-checklists/weekly-day', perm('fleet.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const d = parseInt(req.body.day, 10);
  if (!(d >= 0 && d <= 6)) return next(new HttpError(400, 'Choose a day of the week.'));
  const before = fluidDay(db);
  db.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('fluid_check_day', ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by").run(String(d), nowIso(), req.user.id);
  audit.log(req, 'settings.fluid_check_day', { entityType: 'setting', before: { day: DAYS[before] }, after: { day: DAYS[d] } });
  res.flash('ok', `Weekly items are now due starting each ${DAYS[d]}.`);
  res.redirect('/admin/inspection-checklists');
});
r.post('/admin/inspection-checklists/:id', perm('fleet.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const c = db.prepare('SELECT * FROM inspection_checklists WHERE id = ?').get(Number(req.params.id));
  if (!c) return next(new HttpError(404, 'Checklist not found.'));
  const note = str(req.body.change_note, 300);
  const items0 = [...new Map(str(req.body.items, 6000).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
    const flags = (l.match(/^[*~\s]+/) || [''])[0]; const critical = flags.includes('*'); const weekly = c.kind === 'pre' && flags.includes('~');
    const name = l.slice(flags.length).trim().slice(0, 120); return [name, weekly ? { name, critical, weekly } : { name, critical }];
  })).values()];
  const items = items0.filter((x) => x.name);
  if (!items.length || !note) return next(new HttpError(400, 'Enter at least one item and what changed.'));
  if (items.length > 80) return next(new HttpError(400, 'Up to 80 items.'));
  const before = JSON.parse(db.prepare('SELECT items_json FROM inspection_checklist_versions WHERE checklist_id = ? AND version = ?').get(c.id, c.current_version).items_json);
  const v = c.current_version + 1;
  db.transaction(() => {
    db.prepare('INSERT INTO inspection_checklist_versions (checklist_id, version, items_json, change_note, created_by, created_at) VALUES (?,?,?,?,?,?)').run(c.id, v, JSON.stringify(items), note, req.user.id, nowIso());
    db.prepare('UPDATE inspection_checklists SET current_version = ?, updated_at = ? WHERE id = ?').run(v, nowIso(), c.id);
  })();
  audit.log(req, 'inspection_checklist.revised', { entityType: 'inspection_checklist', entityId: c.id, before: { version: c.current_version, items: before.length, critical: before.filter((x) => x.critical).map((x) => x.name) }, after: { version: v, items: items.length, critical: items.filter((x) => x.critical).map((x) => x.name) }, reason: note });
  res.flash('ok', `Version ${v} published.`);
  res.redirect('/admin/inspection-checklists');
});

// One-time repair for edits made before the truck's mileage followed them.
function repairEditedMileage(locals) {
  const { db } = locals;
  if (db.prepare("SELECT 1 FROM settings WHERE key = 'inspection_mileage_repaired'").get()) return 0;
  const req = { app: { locals }, user: null, systemActor: 'Mileage repair after inspection edits' };
  let n = 0;
  for (const a of db.prepare('SELECT inspection_id, MAX(id) id FROM inspection_amendments GROUP BY inspection_id').all()) {
    const am = db.prepare('SELECT * FROM inspection_amendments WHERE id = ?').get(a.id);
    if (am.before_mileage !== am.after_mileage) { try { if (syncVehicleMileage(req, am.inspection_id, `Corrected by an earlier inspection edit: ${am.reason}`)) n++; } catch (e) { console.error('mileage repair', e.message); } }
  }
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('inspection_mileage_repaired', ?)").run(nowIso());
  return n;
}

module.exports = Object.assign(r, { repairEditedMileage, syncVehicleMileage, KIND, checklistFor, weeklyDone, weekStart, WEEKLY_DONE });
