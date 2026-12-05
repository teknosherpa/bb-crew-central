'use strict';
// Damage, incident and injury reporting (spec Part Four §22). Reports are confidential: the reporter and incident
// managers for the location see them; injury and medical details need incidents.medical. Submitted reports are
// preserved; corrections are separate records. Nothing assigns fault, liability or discipline.
const express = require('express');
const { rich, html, str, nowIso, fmtDate, fmtDateTime, displayName, isYmd, randomToken, pacificToday, pacificLocalToUtc, utcToPacificLocal, HttpError } = require('../util');
const { empNo } = require('../util');
const { csrfField, options, field, empty, pill, confirmAttr } = require('../ui');
const ops = require('../ops');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const perm = (...p) => (req, res, next) => req.app.locals.auth.requirePerm(...p)(req, res, next);

const CATEGORIES = ['Customer property damage', 'Household goods damage', 'Building damage', 'Vehicle damage', 'Equipment damage', 'Employee injury', 'Customer injury', 'Vehicle accident',
  'Near miss', 'Safety concern', 'Customer complaint', 'Missing property', 'Other operational incident'];
const STATUSES = ['Draft', 'Submitted', 'Under Investigation', 'Resolved', 'Closed'];
const SEVERITIES = ['Minor', 'Moderate', 'Serious', 'Critical'];
const REG_STATUS = ['Not yet reviewed', 'Not required', 'Under review', 'Reported', 'Not applicable'];
const DOC_LABELS = ['Witness statement', 'Accident report', 'Insurance correspondence', 'Claim documentation', 'Customer correspondence', 'Regulatory report', 'Corrective action documentation', 'Photo or video', 'Other'];
const TONE = { Draft: 'muted', Submitted: 'important', 'Under Investigation': 'info', Resolved: 'ok', Closed: 'muted' };
const ipill = (s) => pill(s, TONE[s] || '');
const CORRECTABLE = [['occurred_at', 'Date and time'], ['place', 'Where it happened'], ['description', 'What happened'], ['immediate_actions', 'Immediate actions taken'], ['witnesses', 'Witnesses'],
  ['mgmt_notified', 'Who was notified'], ['followup_needed', 'Follow-up needed'], ['injury_details', 'Injury details'], ['job_ref', 'Job reference']];
const RESTRICTED_FIELDS = new Set(['injury_details']);
const serious = (settings, cat) => String(settings().serious_incident_categories || '').split(',').map((x) => x.trim()).includes(cat);
const isInjury = (cat) => /injury/i.test(cat);

const canManage = (req, i) => req.user.permissions.has('incidents.manage') && ops.inLocs(ops.scopeOf(req.app.locals.db, req.user), i.location_id);
const seesMedical = (req, i) => i.user_id === req.user.id || req.user.permissions.has('incidents.medical');
function load(req, id) {
  const i = req.app.locals.db.prepare(`SELECT i.*, u.legal_name, u.preferred_name, u.employee_number, l.name location_name, v.unit_number, j.number job_number,
      iv.legal_name inv_legal_name, iv.preferred_name inv_preferred_name, fo.legal_name fo_legal_name, fo.preferred_name fo_preferred_name
    FROM incidents i JOIN users u ON u.id = i.user_id LEFT JOIN locations l ON l.id = i.location_id LEFT JOIN vehicles v ON v.id = i.vehicle_id LEFT JOIN jobs j ON j.id = i.job_id
    LEFT JOIN users iv ON iv.id = i.investigator_id LEFT JOIN users fo ON fo.id = i.followup_owner_id WHERE i.id = ?`).get(Number(id));
  if (!i || !(i.user_id === req.user.id || (i.status !== 'Draft' && canManage(req, i)))) throw new HttpError(404, 'Report not found.');
  return i;
}
function event(db, id, actor, kind, { field: f = null, before = null, after = null, comment = null, restricted = 0 } = {}) {
  db.prepare('INSERT INTO incident_events (incident_id, actor_id, at, kind, field, before, after, comment, restricted) VALUES (?,?,?,?,?,?,?,?,?)').run(id, actor, nowIso(), kind, f, before, after, comment, restricted ? 1 : 0);
}
const people = (db, id) => db.prepare('SELECT u.id, u.legal_name, u.preferred_name, u.employee_number FROM incident_people p JOIN users u ON u.id = p.user_id WHERE p.incident_id = ? ORDER BY u.legal_name').all(id);
// Latest correction per field (the original stays in the record).
function corrections(db, id) {
  return db.prepare("SELECT e.*, u.legal_name, u.preferred_name FROM incident_events e LEFT JOIN users u ON u.id = e.actor_id WHERE e.incident_id = ? AND e.kind = 'correction' ORDER BY e.id").all(id);
}
const FACTS = 'Describe only what you saw, heard or did. Stick to facts: no guesses about cause or who is at fault.';
const EMERGENCY = html`<div class="notice crit"><b>Emergency? Get everyone safe and call 911 first.</b> Then tell your crew lead or the office. Report here when it is safe to do so.</div>`;

// ================= Employee =================
r.get('/incidents', login, (req, res) => {
  const { db } = req.app.locals;
  const mine = db.prepare('SELECT * FROM incidents WHERE user_id = ? ORDER BY id DESC').all(req.user.id);
  res.page({
    title: 'Incident Reports',
    body: html`<div class="page-head"><h1>Incident Reports</h1><div class="btn-row"><a class="btn btn-primary" href="/incidents/new">Report an incident</a>${req.user.permissions.has('incidents.manage') ? html`<a class="btn" href="/admin/incidents">All incidents</a>` : ''}</div></div>
    ${EMERGENCY}
    <section class="card"><h2>My Reports</h2>${mine.length ? html`<ul class="list">${mine.map((i) => html`<li><a href="/incidents/${i.id}${i.status === 'Draft' ? '/edit' : ''}"><b>${i.category}</b> · ${i.number} · ${i.occurred_at ? fmtDateTime(i.occurred_at) : 'date not set'}</a> ${ipill(i.status)}</li>`)}</ul>` : empty('You have not reported any incidents.')}</section>`,
  });
});

function form(req, i) {
  const { db } = req.app.locals;
  const val = (k) => (i ? i[k] ?? '' : '');
  const myJobs = db.prepare(`SELECT j.id, j.number, j.job_date, j.job_type, j.job_ref FROM jobs j JOIN job_crew c ON c.job_id = j.id AND c.removed_at IS NULL WHERE c.user_id = ? AND j.job_date >= ? ORDER BY j.job_date DESC LIMIT 30`)
    .all(req.user.id, ops.addDays(pacificToday(), -60));
  const presetJob = i ? i.job_id : Number(req.query.job) || null;
  const pj = presetJob && db.prepare('SELECT id, number, job_date, job_type, location_id, vehicle_id FROM jobs WHERE id = ?').get(presetJob);
  if (pj && !myJobs.some((x) => x.id === pj.id)) myJobs.unshift(pj);
  const staff = db.prepare("SELECT id, legal_name, preferred_name FROM users WHERE status = 'active' ORDER BY legal_name").all();
  const involved = new Set(i ? people(db, i.id).map((p) => p.id) : []);
  const locs = db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all();
  const myLoc = (db.prepare('SELECT primary_location_id l FROM users WHERE id = ?').get(req.user.id) || {}).l;
  const vs = db.prepare("SELECT id, unit_number, name FROM vehicles WHERE status <> 'retired' ORDER BY unit_number").all();
  const local = i && i.occurred_at ? utcToPacificLocal(i.occurred_at) : '';
  return html`<form method="post" action="${i ? `/incidents/${i.id}/edit` : '/incidents'}" enctype="multipart/form-data" class="card stack form-fill" ${i ? '' : html`data-autosave="incident-new"`}>${csrfField(req)}
    ${i ? '' : html`<input type="hidden" name="client_token" value="${randomToken(18)}">`}
    <p class="notice info small">${FACTS}</p>
    ${field('What kind of incident?', html`<select name="category" required>${options(CATEGORIES, i ? i.category : null, { blank: 'Choose…' })}</select>`)}
    ${field('When did it happen?', html`<input type="datetime-local" name="occurred_at" value="${local}" max="${utcToPacificLocal(nowIso())}">`)}
    <div class="grid-2">${field('Job', html`<select name="job_id">${options(myJobs.map((j) => [j.id, `${fmtDate(j.job_date)} · ${j.job_type} · ${j.number}`]), presetJob, { blank: 'Not on a listed job' })}</select>`)}
      ${field('Job reference (if not listed)', html`<input name="job_ref" maxlength="60" value="${val('job_ref')}">`)}</div>
    <div class="grid-2">${field('Company location', html`<select name="location_id" required>${options(locs.map((l) => [l.id, l.name]), i ? i.location_id : (pj && pj.location_id) || myLoc, { blank: 'Choose…' })}</select>`)}
      ${field('Where exactly', html`<input name="place" maxlength="300" value="${val('place')}" placeholder="Address, room, road…">`)}</div>
    ${field('Vehicle involved', html`<select name="vehicle_id">${options(vs.map((v) => [v.id, `Unit ${v.unit_number} · ${v.name}`]), i ? i.vehicle_id : pj ? pj.vehicle_id : null, { blank: 'None' })}</select>`)}
    ${field('Employees involved', html`<select name="people" multiple size="6">${staff.map((u) => html`<option value="${u.id}" ${involved.has(u.id) ? 'selected' : ''}>${displayName(u)}</option>`)}</select>`, 'Hold Ctrl (or ⌘) to choose several. On a phone, tap each name.')}
    ${field('What happened', html`<textarea data-rich name="description" rows="5" maxlength="8000">${val('description')}</textarea>`, FACTS)}
    ${field('What was done right away', html`<textarea data-rich name="immediate_actions" rows="3" maxlength="4000">${val('immediate_actions')}</textarea>`)}
    ${field('Witnesses (names and how to reach them)', html`<textarea data-rich name="witnesses" rows="2" maxlength="2000">${val('witnesses')}</textarea>`)}
    ${field('Who in management have you told, and when?', html`<input name="mgmt_notified" maxlength="300" value="${val('mgmt_notified')}">`)}
    ${field('Follow-up needed', html`<textarea data-rich name="followup_needed" rows="2" maxlength="2000">${val('followup_needed')}</textarea>`)}
    ${field('Injury details (only if someone was hurt)', html`<textarea data-rich name="injury_details" rows="3" maxlength="4000">${val('injury_details')}</textarea>`, 'Only management with permission can read this. Describe the injury, not medical history.')}
    ${field('Photos and videos', html`<input type="file" name="files" accept="image/*,video/mp4,video/quicktime" multiple>`, 'Only if it is safe to take them.')}
    <div class="btn-row"><button class="btn btn-primary btn-lg" name="action" value="submit" data-once ${confirmAttr('Submit this report? Once submitted it is preserved as written; later changes are recorded as corrections.')}>Submit report</button>
      <button class="btn btn-lg" name="action" value="draft" formnovalidate>Save draft</button></div></form>`;
}

r.get('/incidents/new', login, (req, res) => res.page({ title: 'Report an Incident', body: html`<p><a href="/incidents">← Incident reports</a></p><h1>Report an Incident</h1>${EMERGENCY}${form(req, null)}` }));

function readForm(req, submitting) {
  const { db } = req.app.locals; const b = req.body;
  const cat = CATEGORIES.includes(b.category) ? b.category : null;
  let occurred = null;
  if (b.occurred_at && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(b.occurred_at)) { occurred = pacificLocalToUtc(b.occurred_at); if (occurred > nowIso()) throw new HttpError(400, 'The time can’t be in the future.'); }
  const jobId = Number(b.job_id) || null;
  if (jobId && !db.prepare('SELECT 1 FROM jobs WHERE id = ?').get(jobId)) throw new HttpError(400, 'Choose a job.');
  const f = {
    category: cat, occurred_at: occurred, job_id: jobId, job_ref: str(b.job_ref, 60) || null, location_id: Number(b.location_id) || null, place: str(b.place, 300) || null,
    vehicle_id: Number(b.vehicle_id) || null, description: str(b.description, 8000) || null, immediate_actions: str(b.immediate_actions, 4000) || null, witnesses: str(b.witnesses, 2000) || null,
    mgmt_notified: str(b.mgmt_notified, 300) || null, followup_needed: str(b.followup_needed, 2000) || null, injury_details: str(b.injury_details, 4000) || null,
  };
  if (f.location_id && !db.prepare('SELECT 1 FROM locations WHERE id = ?').get(f.location_id)) f.location_id = null;
  if (f.vehicle_id && !db.prepare('SELECT 1 FROM vehicles WHERE id = ?').get(f.vehicle_id)) f.vehicle_id = null;
  if (!f.category) throw new HttpError(400, 'Choose what kind of incident it was.');
  if (submitting && (!f.occurred_at || !f.location_id || !f.description)) throw new HttpError(400, 'To submit, give the date and time, the location and what happened. You can save a draft instead.');
  const ids = [].concat(b.people || []).map(Number).filter((x) => x && db.prepare('SELECT 1 FROM users WHERE id = ?').get(x));
  return { f, people: [...new Set(ids)] };
}
const FIELDS = ['category', 'occurred_at', 'job_id', 'job_ref', 'location_id', 'place', 'vehicle_id', 'description', 'immediate_actions', 'witnesses', 'mgmt_notified', 'followup_needed', 'injury_details'];

function save(req, res, next, existing) {
  const { db, svc, audit, saveUploads, settings } = req.app.locals;
  const submitting = req.body.action !== 'draft';
  let data; try { data = readForm(req, submitting); } catch (e) { return next(e); }
  const now = nowIso();
  let id;
  try {
    id = db.transaction(() => {
      let iid;
      if (existing) {
        db.prepare(`UPDATE incidents SET ${FIELDS.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ? AND status = 'Draft'`).run(...FIELDS.map((k) => data.f[k]), now, existing.id);
        db.prepare('DELETE FROM incident_people WHERE incident_id = ?').run(existing.id);
        iid = existing.id;
      } else {
        const token = str(req.body.client_token, 40) || null;
        const dup = token && db.prepare('SELECT id FROM incidents WHERE client_token = ?').get(token);
        if (dup) return dup.id;
        iid = Number(db.prepare(`INSERT INTO incidents (number, user_id, ${FIELDS.join(', ')}, client_token, created_at, updated_at) VALUES (?, ?, ${FIELDS.map(() => '?').join(', ')}, ?, ?, ?)`)
          .run(svc.nextNumber('incidents', 'INC-', 5), req.user.id, ...FIELDS.map((k) => data.f[k]), token, now, now).lastInsertRowid);
        event(db, iid, req.user.id, 'draft started');
      }
      const ins = db.prepare('INSERT OR IGNORE INTO incident_people (incident_id, user_id) VALUES (?, ?)');
      data.people.forEach((u) => ins.run(iid, u));
      if (submitting) {
        db.prepare("UPDATE incidents SET status = 'Submitted', submitted_at = ?, updated_at = ? WHERE id = ?").run(now, now, iid);
        event(db, iid, req.user.id, 'submitted', { after: 'Submitted' });
      }
      return iid;
    })();
  } catch (e) { return next(e); }
  req.files = (req.files || []).slice(0, 15);
  const fids = saveUploads(req, 'incident_photo', 'incident', id);
  fids.forEach((x) => ops.label(db, x, 'Photo or video (reporter)'));
  if (submitting) {
    const i = db.prepare('SELECT * FROM incidents WHERE id = ?').get(id);
    audit.log(req, 'incident.submitted', { entityType: 'incident', entityId: id, after: { number: i.number, category: i.category } });
    const urgent = serious(settings, i.category);
    svc.notify(ops.usersFor(db, 'incidents.manage', i.location_id, req.user.id), { kind: 'incident', priority: urgent ? 'urgent' : 'normal', link: `/incidents/${id}`,
      title: `${urgent ? 'SERIOUS INCIDENT: ' : 'Incident reported: '}${i.category}`, body: `${i.number} by ${displayName(req.user)}${i.place ? ` at ${i.place}` : ''}` });
    res.flash('ok', 'Report submitted. Management has been notified. Thank you for reporting it.');
    return res.redirect(`/incidents/${id}?done=1`);
  }
  res.flash('ok', 'Draft saved. Only you can see it until you submit it.');
  res.redirect(`/incidents/${id}/edit`);
}
r.post('/incidents', login, (req, res, next) => save(req, res, next, null));
r.get('/incidents/:id/edit', login, (req, res, next) => {
  let i; try { i = load(req, req.params.id); } catch (e) { return next(e); }
  if (i.status !== 'Draft' || i.user_id !== req.user.id) return res.redirect(`/incidents/${i.id}`);
  const files = ops.filesFor(req.app.locals.db, 'incident', i.id);
  res.page({ title: `Draft ${i.number}`, body: html`<p><a href="/incidents">← Incident reports</a></p><h1>Draft Report ${i.number}</h1>${EMERGENCY}
    ${files.length ? html`<p class="small">Attached so far: ${files.map((f) => f.original_name).join(', ')}</p>` : ''}${form(req, i)}
    <form method="post" action="/incidents/${i.id}/discard" class="inline">${csrfField(req)}<button class="btn btn-quiet btn-sm" ${confirmAttr('Discard this draft? It has not been submitted.')}>Discard draft</button></form>` });
});
r.post('/incidents/:id/edit', login, (req, res, next) => {
  let i; try { i = load(req, req.params.id); } catch (e) { return next(e); }
  if (i.status !== 'Draft' || i.user_id !== req.user.id) return next(new HttpError(400, 'This report has been submitted. Add a correction instead.'));
  save(req, res, next, i);
});
r.post('/incidents/:id/discard', login, (req, res, next) => {
  const { db } = req.app.locals;
  let i; try { i = load(req, req.params.id); } catch (e) { return next(e); }
  if (i.status !== 'Draft' || i.user_id !== req.user.id) return next(new HttpError(400, 'Only drafts can be discarded.'));
  if (ops.filesFor(db, 'incident', i.id).length || db.prepare("SELECT COUNT(*) c FROM incident_events WHERE incident_id = ? AND kind <> 'draft started'").get(i.id).c) return next(new HttpError(400, 'This draft has attachments and is kept. Submit it or leave it as a draft.'));
  db.transaction(() => {
    db.prepare('DELETE FROM incident_people WHERE incident_id = ?').run(i.id);
    // A never-submitted draft (seen by nobody else) is removed with its draft-only history.
    db.prepare('DELETE FROM incident_events WHERE incident_id = ?').run(i.id);
    db.prepare('DELETE FROM incidents WHERE id = ?').run(i.id);
  })();
  res.flash('ok', 'Draft discarded.');
  res.redirect('/incidents');
});

r.get('/incidents/:id', login, (req, res, next) => {
  const { db } = req.app.locals;
  if (!/^\d+$/.test(req.params.id)) return next('route');
  let i; try { i = load(req, req.params.id); } catch (e) { return next(e); }
  if (i.status === 'Draft') return res.redirect(`/incidents/${i.id}/edit`);
  const mgr = canManage(req, i); const med = seesMedical(req, i);
  const corr = corrections(db, i.id).filter((c) => med || !c.restricted);
  const events = mgr ? db.prepare("SELECT e.*, u.legal_name, u.preferred_name FROM incident_events e LEFT JOIN users u ON u.id = e.actor_id WHERE e.incident_id = ? AND e.kind <> 'correction' ORDER BY e.id").all(i.id).filter((e) => med || !e.restricted) : [];
  const files = ops.filesFor(db, 'incident', i.id).filter((f) => mgr || f.uploaded_by === req.user.id);
  const ppl = people(db, i.id);
  const staff = mgr ? db.prepare("SELECT id, legal_name, preferred_name FROM users WHERE status = 'active' ORDER BY legal_name").all().map((u) => [u.id, displayName(u)]) : [];
  const row = (label, v, pre = false) => (v ? html`<dt>${label}</dt><dd>${pre ? rich(v) : v}</dd>` : '');
  res.page({
    title: i.number, wide: mgr,
    body: html`<p><a href="${mgr ? '/admin/incidents' : '/incidents'}">← Incidents</a></p>${req.query.done ? html`<div data-clear-draft="incident-new"></div>` : ''}
    <div class="page-head"><div><div class="muted small">${i.number} · CONFIDENTIAL</div><h1>${i.category}</h1>${ipill(i.status)}${i.severity ? html` ${pill(i.severity, ['Serious', 'Critical'].includes(i.severity) ? 'critical' : 'important')}` : ''}</div>
      <div class="btn-row">${mgr ? html`<a class="btn" href="/reports/incident-report/download?format=pdf&incident=${i.id}">PDF</a><a class="btn btn-primary" href="/incidents/${i.id}/file">Download complete incident file</a>` : ''}</div></div>
    <article class="card"><h2>Original Report</h2><p class="small muted">Submitted ${fmtDateTime(i.submitted_at)} by ${displayName(i)}${empNo(i.employee_number, ' [', ']')}. Preserved exactly as submitted; corrections are listed separately.</p>
      <dl class="kv">${row('When', fmtDateTime(i.occurred_at))}${row('Job', i.job_number ? html`<a href="/jobs/${i.job_id}">${i.job_number}</a>` : '')}${row('Job reference', i.job_ref)}${row('Location', [i.location_name, i.place].filter(Boolean).join(' · '))}
        ${row('Vehicle', i.unit_number ? `Unit ${i.unit_number}` : '')}${row('Employees involved', ppl.map((p) => displayName(p)).join(', '))}${row('What happened', i.description, true)}${row('Immediate actions', i.immediate_actions, true)}
        ${row('Witnesses', i.witnesses, true)}${row('Management notified', i.mgmt_notified)}${row('Follow-up needed', i.followup_needed, true)}
        ${i.injury_details ? (med ? row('Injury details (restricted)', i.injury_details, true) : html`<dt>Injury details</dt><dd class="muted">Restricted</dd>`) : ''}</dl></article>
    ${corr.length ? html`<section class="card"><h2>Corrections</h2><ul class="timeline">${corr.map((c) => html`<li><span class="muted small">${fmtDateTime(c.at)} · ${displayName(c)}</span><div><b>${(CORRECTABLE.find(([k]) => k === c.field) || [, c.field])[1]}</b>: ${c.after}<div class="small muted">Before: ${c.before || '(blank)'} · Reason: ${c.comment}</div></div></li>`)}</ul></section>` : ''}
    <section class="card"><h2>Photos and Documents</h2>${files.length ? html`<ul class="plain">${files.map((f) => html`<li><a href="/files/${f.id}" target="_blank" rel="noopener">${f.original_name}</a> · ${f.label || ''} · ${fmtDateTime(f.uploaded_at)}</li>`)}</ul>` : empty('None.')}
      <form method="post" action="/incidents/${i.id}/files" enctype="multipart/form-data" class="row-form">${csrfField(req)}${mgr ? html`<select name="label" aria-label="Document type">${options(DOC_LABELS, 'Witness statement')}</select>` : ''}<input type="file" name="files" multiple required><button class="btn btn-sm">Add</button></form></section>
    <section class="card"><h2>Add a Correction</h2><p class="small muted">The original stays on record. ${FACTS}</p>
      <form method="post" action="/incidents/${i.id}/correct" class="stack">${csrfField(req)}<div class="grid-2">${field('Part to correct', html`<select name="field" required>${options(CORRECTABLE.filter(([k]) => med || !RESTRICTED_FIELDS.has(k)), null, { blank: 'Choose…' })}</select>`)}
        ${field('Reason', html`<input name="reason" required maxlength="300">`)}</div>${field('Corrected text', html`<textarea name="value" rows="3" required maxlength="8000"></textarea>`)}<div><button class="btn">Add correction</button></div></form></section>
    ${mgr ? html`<section class="card"><h2>Investigation</h2><p class="small muted">Record facts, findings and corrective actions. Crew Central does not assign fault, decide legal liability or start discipline.</p>
      <form method="post" action="/incidents/${i.id}/investigate" class="stack">${csrfField(req)}
        <div class="grid-3">${field('Status', html`<select name="status">${options(STATUSES.filter((s) => s !== 'Draft'), i.status)}</select>`)}${field('Severity', html`<select name="severity">${options(SEVERITIES, i.severity, { blank: 'Not set' })}</select>`)}
          ${field('Investigator', html`<select name="investigator_id">${options(staff, i.investigator_id, { blank: 'Not assigned' })}</select>`)}</div>
        ${field('Findings', html`<textarea name="findings" rows="3" maxlength="8000">${i.findings || ''}</textarea>`)}${field('Corrective actions', html`<textarea name="corrective_actions" rows="3" maxlength="4000">${i.corrective_actions || ''}</textarea>`)}
        <div class="grid-3">${field('Insurance claim reference', html`<input name="claim_ref" maxlength="80" value="${i.claim_ref || ''}">`)}${field('Follow-up responsibility', html`<select name="followup_owner_id">${options(staff, i.followup_owner_id, { blank: 'Nobody' })}</select>`)}
          ${field('Resolution date', html`<input type="date" name="resolution_date" value="${i.resolution_date || ''}">`)}</div>
        <div class="grid-2">${field('Follow-up notes', html`<input name="followup_notes" maxlength="1000" value="${i.followup_notes || ''}">`)}${field('Regulatory reporting', html`<select name="regulatory_status">${options(REG_STATUS, i.regulatory_status || 'Not yet reviewed')}</select>`)}</div>
        ${field('Note for the history (optional)', html`<input name="note" maxlength="500">`)}<div><button class="btn btn-primary">Save investigation</button></div></form></section>
      <section class="card"><h2>History</h2><ul class="timeline">${events.map((e) => html`<li><span class="muted small">${fmtDateTime(e.at)} · ${e.legal_name ? displayName(e) : 'System'}</span><div><b>${e.kind}</b> ${e.field ? `${e.field}: ${e.before || '—'} → ${e.after || '—'}` : e.after || ''} ${e.comment || ''}</div></li>`)}</ul></section>` : ''}`,
  });
});

r.post('/incidents/:id/correct', login, (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  let i; try { i = load(req, req.params.id); } catch (e) { return next(e); }
  if (i.status === 'Draft') return next(new HttpError(400, 'Edit the draft instead.'));
  const fld = CORRECTABLE.find(([k]) => k === req.body.field); const value = str(req.body.value, 8000); const reason = str(req.body.reason, 300);
  if (!fld || !value || !reason || (RESTRICTED_FIELDS.has(fld[0]) && !seesMedical(req, i))) return next(new HttpError(400, 'Choose the part, the corrected text and the reason.'));
  const prev = corrections(db, i.id).filter((c) => c.field === fld[0]).pop();
  const before = prev ? prev.after : fld[0] === 'occurred_at' ? fmtDateTime(i.occurred_at) : i[fld[0]];
  event(db, i.id, req.user.id, 'correction', { field: fld[0], before, after: value, comment: reason, restricted: RESTRICTED_FIELDS.has(fld[0]) });
  audit.log(req, 'incident.corrected', { entityType: 'incident', entityId: i.id, after: { field: fld[0] }, reason });
  if (i.user_id === req.user.id) svc.notify(ops.usersFor(db, 'incidents.manage', i.location_id, req.user.id), { kind: 'incident', title: `Correction added to ${i.number}`, body: fld[1], link: `/incidents/${i.id}` });
  res.flash('ok', 'Correction added. The original is preserved.');
  res.redirect(`/incidents/${i.id}`);
});
r.post('/incidents/:id/files', login, (req, res, next) => {
  const { db, saveUploads } = req.app.locals;
  let i; try { i = load(req, req.params.id); } catch (e) { return next(e); }
  const mgr = canManage(req, i);
  const lbl = mgr && DOC_LABELS.includes(req.body.label) ? req.body.label : 'Photo or video (reporter)';
  req.files = (req.files || []).slice(0, 15);
  const ids = saveUploads(req, mgr ? 'incident_doc' : 'incident_photo', 'incident', i.id);
  if (!ids.length) return next(new HttpError(400, 'Choose a file.'));
  ids.forEach((x) => ops.label(db, x, lbl));
  event(db, i.id, req.user.id, 'file added', { after: `${ids.length} × ${lbl}` });
  res.flash('ok', 'Added.');
  res.redirect(`/incidents/${i.id}`);
});
const INV_FIELDS = [['status', 'Status'], ['severity', 'Severity'], ['investigator_id', 'Investigator'], ['findings', 'Findings'], ['corrective_actions', 'Corrective actions'], ['claim_ref', 'Claim reference'],
  ['followup_owner_id', 'Follow-up responsibility'], ['followup_notes', 'Follow-up notes'], ['resolution_date', 'Resolution date'], ['regulatory_status', 'Regulatory reporting']];
r.post('/incidents/:id/investigate', perm('incidents.manage'), (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  let i; try { i = load(req, req.params.id); if (!canManage(req, i)) throw new HttpError(403, 'Not allowed.'); } catch (e) { return next(e); }
  const b = req.body;
  const userOk = (v) => (Number(v) && db.prepare('SELECT 1 FROM users WHERE id = ?').get(Number(v)) ? Number(v) : null);
  const f = { status: STATUSES.includes(b.status) && b.status !== 'Draft' ? b.status : i.status, severity: SEVERITIES.includes(b.severity) ? b.severity : null, investigator_id: userOk(b.investigator_id),
    findings: str(b.findings, 8000) || null, corrective_actions: str(b.corrective_actions, 4000) || null, claim_ref: str(b.claim_ref, 80) || null, followup_owner_id: userOk(b.followup_owner_id),
    followup_notes: str(b.followup_notes, 1000) || null, resolution_date: isYmd(b.resolution_date) ? b.resolution_date : null, regulatory_status: REG_STATUS.includes(b.regulatory_status) ? b.regulatory_status : null };
  if (['Resolved', 'Closed'].includes(f.status) && !f.resolution_date) f.resolution_date = pacificToday();
  const name = (id) => (id ? displayName(db.prepare('SELECT legal_name, preferred_name FROM users WHERE id = ?').get(id)) : null);
  const changed = INV_FIELDS.filter(([k]) => (f[k] ?? null) !== (i[k] ?? null));
  const note = str(b.note, 500);
  if (!changed.length && !note) { res.flash('ok', 'No changes.'); return res.redirect(`/incidents/${i.id}`); }
  db.transaction(() => {
    db.prepare(`UPDATE incidents SET ${INV_FIELDS.map(([k]) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...INV_FIELDS.map(([k]) => f[k]), nowIso(), i.id);
    for (const [k, l] of changed) {
      const show = (v) => (k.endsWith('_id') ? name(v) : v);
      event(db, i.id, req.user.id, 'investigation', { field: l, before: ['findings', 'corrective_actions'].includes(k) && i[k] ? '(previous text)' : show(i[k]), after: show(f[k]) });
    }
    if (note) event(db, i.id, req.user.id, 'note', { comment: note });
  })();
  audit.log(req, 'incident.investigation_updated', { entityType: 'incident', entityId: i.id, after: { fields: changed.map(([k]) => k), status: f.status } });
  const notify = [f.investigator_id !== i.investigator_id && f.investigator_id, f.followup_owner_id !== i.followup_owner_id && f.followup_owner_id].filter((x) => x && x !== req.user.id);
  if (notify.length) svc.notify([...new Set(notify)], { kind: 'incident', title: `You were assigned to ${i.number} (${i.category})`, link: `/incidents/${i.id}` });
  if (f.status !== i.status && ['Resolved', 'Closed'].includes(f.status)) svc.notify([i.user_id], { kind: 'incident', title: `Your report ${i.number} was ${f.status.toLowerCase()}`, body: 'Thank you for reporting it.', link: `/incidents/${i.id}` });
  res.flash('ok', 'Investigation saved.');
  res.redirect(`/incidents/${i.id}`);
});

r.get('/incidents/:id/file', perm('incidents.manage'), async (req, res, next) => {
  const { db } = req.app.locals;
  let i; try { i = load(req, req.params.id); if (!canManage(req, i)) throw new HttpError(404, 'Report not found.'); } catch (e) { return next(e); }
  const purpose = str(req.query.purpose, 200);
  if (!purpose) {
    return res.page({ title: `Incident file ${i.number}`, body: html`<p><a href="/incidents/${i.id}">← ${i.number}</a></p><h1>Download Complete Incident File: ${i.number}</h1>
      <p class="muted">A ZIP with the original report, corrections, investigation and history, and every photo and document.${req.user.permissions.has('incidents.medical') ? '' : ' Injury details are left out because you do not have the medical permission.'}</p>
      <form method="get" class="card stack">${field('Purpose (recorded in the audit log)', html`<input name="purpose" required maxlength="200" placeholder="e.g. insurance claim, UTC audit">`)}<div><button class="btn btn-primary btn-lg">Download ZIP</button></div></form>` });
  }
  try {
    const reports = [['Incident report', 'incident-report', { incident: i.id }], ['Corrections and investigation history', 'incident-history', { incident: i.id }]];
    const files = ops.filesFor(db, 'incident', i.id).map((row) => ({ folder: ops.safeName(row.label || 'Files'), row }));
    const number = ops.recordPackage(req, { prefix: 'INCF', key: 'incident.file', title: `Incident file ${i.number}`, f: { incident: i.id }, count: reports.length + files.length, purpose, entityType: 'incident', entityId: i.id });
    await ops.sendRecordZip(req, res, { number, filename: `BackBreakersNW_Incident_${i.number}_${number}.zip`, heading: 'Complete incident file', lines: [`Incident: ${i.number}, ${i.category}`, `Purpose: ${purpose}`,
      req.user.permissions.has('incidents.medical') ? 'Includes restricted injury details.' : 'Restricted injury and medical details are excluded.'], reports, files });
  } catch (e) { next(e); }
});

// ================= Management list =================
r.get('/admin/incidents', perm('incidents.manage'), (req, res) => {
  const { db } = req.app.locals;
  const scope = ops.scopeOf(db, req.user);
  const st = STATUSES.includes(req.query.status) ? req.query.status : null; const cat = CATEGORIES.includes(req.query.category) ? req.query.category : null;
  const rows = db.prepare(`SELECT i.*, u.legal_name, u.preferred_name, l.name location_name FROM incidents i JOIN users u ON u.id = i.user_id LEFT JOIN locations l ON l.id = i.location_id
    WHERE i.status <> 'Draft' ${st ? 'AND i.status = ?' : req.query.status === 'all' ? '' : "AND i.status IN ('Submitted','Under Investigation')"} ${cat ? 'AND i.category = ?' : ''} ORDER BY i.submitted_at DESC LIMIT 500`)
    .all(...[st, cat].filter(Boolean)).filter((i) => ops.inLocs(scope, i.location_id));
  res.page({
    title: 'Incidents', wide: true,
    body: html`<div class="page-head"><h1>Incidents</h1><div class="btn-row"><a class="btn" href="/incidents/new">Report an incident</a><a class="btn" href="/reports/incident-register">Reports</a></div></div>
    <form class="filters" method="get"><select name="status" aria-label="Status" data-autosubmit>${options([['', 'Open'], ['all', 'All'], ...STATUSES.filter((s) => s !== 'Draft').map((s) => [s, s])], req.query.status || '')}</select>
      <select name="category" aria-label="Category" data-autosubmit>${options(CATEGORIES, cat, { blank: 'All categories' })}</select><noscript><button class="btn">Filter</button></noscript></form>
    ${rows.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Report</th><th>Category</th><th>When</th><th>Location</th><th>Reported by</th><th>Severity</th><th>Status</th></tr></thead><tbody>
      ${rows.map((i) => html`<tr class="${['Serious', 'Critical'].includes(i.severity) || (isInjury(i.category) && i.status === 'Submitted') ? 'row-warn' : ''}"><td><a href="/incidents/${i.id}">${i.number}</a></td><td>${i.category}</td><td>${fmtDateTime(i.occurred_at)}</td>
        <td>${i.location_name || ''}</td><td>${displayName(i)}</td><td>${i.severity || ''}</td><td>${ipill(i.status)}</td></tr>`)}</tbody></table></div>` : empty('No incidents match.')}`,
  });
});

module.exports = Object.assign(r, { CATEGORIES, STATUSES, SEVERITIES, REG_STATUS, CORRECTABLE, canManage, seesMedical, people, corrections });
