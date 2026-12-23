'use strict';
// Crew schedules and job assignments (spec Part Four §21). SmartMoving stays the primary scheduling system:
// jobs here are entered or imported by management until an authorized integration exists. No billing, estimating or dispatch.
const express = require('express');
const { rich, html, str, nowIso, fmtDate, fmtDateTime, displayName, isYmd, pacificToday, HttpError } = require('../util');
const { empNo } = require('../util');
const { csrfField, options, field, empty, pill, confirmAttr } = require('../ui');
const ops = require('../ops');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const perm = (...p) => (req, res, next) => req.app.locals.auth.requirePerm(...p)(req, res, next);

const JOB_TYPES = ['Local Moving', 'Long-Distance Moving', 'Residential Moving', 'Commercial Moving', 'Packing', 'Labor-Only Moving', 'Junk Removal', 'Warehouse Work', 'Training', 'Fleet Maintenance'];
const ROLE = { lead: 'Crew lead', driver: 'Driver', crew: 'Crew member' };
const DOC_LABELS = ['Job document', 'Bill of lading or inventory', 'Driver duty record', 'Time record', 'Electronic logging record', 'Transportation document', 'Other'];
const STATUS_LBL = { scheduled: 'Scheduled', completed: 'Completed', cancelled: 'Cancelled' };
const spill = (s) => pill(STATUS_LBL[s], { scheduled: 'info', completed: 'ok', cancelled: 'muted' }[s]);

const crewOf = (db, jobId, all = false) => db.prepare(`SELECT c.*, u.legal_name, u.preferred_name, u.employee_number, u.phone FROM job_crew c JOIN users u ON u.id = c.user_id
  WHERE c.job_id = ? ${all ? '' : 'AND c.removed_at IS NULL'} ORDER BY CASE c.role WHEN 'lead' THEN 0 WHEN 'driver' THEN 1 ELSE 2 END, u.legal_name`).all(jobId);
const isAssigned = (db, jobId, uid) => !!db.prepare('SELECT 1 FROM job_crew WHERE job_id = ? AND user_id = ? AND removed_at IS NULL').get(jobId, uid);
const manages = (req, job) => (req.user.permissions.has('schedule.view') || req.user.permissions.has('schedule.manage')) && ops.inLocs(ops.scopeOf(req.app.locals.db, req.user), job.location_id);
const canEdit = (req, job) => req.user.permissions.has('schedule.manage') && ops.inLocs(ops.scopeOf(req.app.locals.db, req.user), job.location_id);
function loadJob(req, id) {
  const { db } = req.app.locals;
  const j = db.prepare('SELECT j.*, l.name location_name, v.unit_number, v.name vehicle_name, v.status vehicle_status FROM jobs j LEFT JOIN locations l ON l.id = j.location_id LEFT JOIN vehicles v ON v.id = j.vehicle_id WHERE j.id = ?').get(Number(id));
  if (!j || !(manages(req, j) || isAssigned(db, j.id, req.user.id))) throw new HttpError(404, 'Job not found.');
  return j;
}
// Customer details: management always; assigned crew only while the job is current (spec: remove unnecessary access afterwards).
function seesCustomer(req, j) {
  if (manages(req, j)) return true;
  if (!isAssigned(req.app.locals.db, j.id, req.user.id)) return false;
  if (j.status === 'scheduled') return true;
  const days = parseInt(req.app.locals.settings().customer_info_days, 10);
  const ended = (j.completed_at || j.updated_at).slice(0, 10);
  return Number.isFinite(days) && ops.addDays(ended, days) >= pacificToday();
}
function change(db, jobId, actor, kind, detail) { db.prepare('INSERT INTO job_changes (job_id, actor_id, at, kind, detail) VALUES (?,?,?,?,?)').run(jobId, actor, nowIso(), kind, detail); }

// Staffing and vehicle conflicts for a job on its date.
function conflicts(db, j) {
  if (j.status !== 'scheduled') return [];
  const out = [];
  for (const c of crewOf(db, j.id)) {
    const other = db.prepare(`SELECT j.number FROM jobs j JOIN job_crew c ON c.job_id = j.id AND c.removed_at IS NULL WHERE c.user_id = ? AND j.job_date = ? AND j.id <> ? AND j.status = 'scheduled'`).all(c.user_id, j.job_date, j.id);
    if (other.length) out.push({ level: 'attention', text: `${displayName(c)} is also on ${other.map((x) => x.number).join(', ')} that day` });
    const off = db.prepare("SELECT status, partial FROM timeoff_requests WHERE request_type = 'days' AND user_id = ? AND status IN ('Approved','Submitted','Awaiting Information') AND start_date <= ? AND end_date >= ?").get(c.user_id, j.job_date, j.job_date);
    if (off) out.push({ level: off.status === 'Approved' ? 'critical' : 'attention', text: `${displayName(c)} has ${off.status === 'Approved' ? 'approved' : 'requested'} time off that day${off.partial ? ' (part day)' : ''}` });
    const st = db.prepare('SELECT status FROM users WHERE id = ?').get(c.user_id).status;
    if (st !== 'active') out.push({ level: 'critical', text: `${displayName(c)} is not an active employee` });
  }
  const crew = crewOf(db, j.id);
  if (!crew.some((c) => c.role === 'lead')) out.push({ level: 'attention', text: 'No crew lead assigned' });
  if (j.vehicle_id) {
    const v = db.prepare('SELECT unit_number, status FROM vehicles WHERE id = ?').get(j.vehicle_id);
    if (['out_of_service', 'retired'].includes(v.status)) out.push({ level: 'critical', text: `Unit ${v.unit_number} is ${v.status === 'retired' ? 'retired' : 'OUT OF SERVICE'}` });
    else if (v.status === 'maintenance_required') out.push({ level: 'attention', text: `Unit ${v.unit_number} needs maintenance` });
    const other = db.prepare("SELECT number FROM jobs WHERE vehicle_id = ? AND job_date = ? AND id <> ? AND status = 'scheduled'").all(j.vehicle_id, j.job_date, j.id);
    if (other.length) out.push({ level: 'attention', text: `Unit ${v.unit_number} is also on ${other.map((x) => x.number).join(', ')}` });
    if (!crew.some((c) => c.role === 'driver')) out.push({ level: 'attention', text: 'Vehicle assigned but no driver' });
  }
  return out;
}
const conflictList = (cs) => (cs.length ? html`<ul class="pending">${cs.map((c) => html`<li class="lvl-${c.level}">${c.text}</li>`)}</ul>` : '');
const mapsLink = (addr) => `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(addr)}`;

// ================= Employee =================
r.get('/schedule', login, (req, res) => {
  const { db } = req.app.locals;
  const today = pacificToday();
  const rows = db.prepare(`SELECT j.*, c.role, c.ack_at, c.id crew_id, l.name location_name, v.unit_number FROM job_crew c JOIN jobs j ON j.id = c.job_id LEFT JOIN locations l ON l.id = j.location_id LEFT JOIN vehicles v ON v.id = j.vehicle_id
    WHERE c.user_id = ? AND c.removed_at IS NULL AND j.job_date >= ? ORDER BY j.job_date, j.report_time`).all(req.user.id, ops.addDays(today, -14));
  const upcoming = rows.filter((j) => j.job_date >= today); const past = rows.filter((j) => j.job_date < today).reverse();
  const card = (j) => html`<li class="job-card ${j.status !== 'scheduled' ? 'muted' : ''}"><a href="/jobs/${j.id}"><div class="job-when">${ops.weekdayName(j.job_date)} ${fmtDate(j.job_date)}${j.report_time ? ` · report ${ops.fmtTime(j.report_time)}` : ''}</div>
    <b>${j.job_type}</b> · ${j.number}${j.job_ref ? ` (${j.job_ref})` : ''}<div class="small muted">${ROLE[j.role]}${j.unit_number ? ` · Unit ${j.unit_number}` : ''}${j.report_location || j.location_name ? ` · ${j.report_location || j.location_name}` : ''}</div></a>
    <div class="btn-row">${j.status === 'scheduled' ? (j.ack_at ? pill('Acknowledged', 'ok') : html`<form method="post" action="/jobs/${j.id}/ack" class="inline">${csrfField(req)}<button class="btn btn-sm btn-primary">Acknowledge</button></form>`) : spill(j.status)}
      ${j.status === 'scheduled' && j.job_date === today && j.role === 'lead' ? html`<a class="btn btn-sm btn-danger" href="/scope-changes/new?job=${j.id}">Report scope change</a>` : ''}</div></li>`;
  res.page({
    title: 'My Schedule',
    body: html`<div class="page-head"><h1>My Schedule</h1>${req.user.permissions.has('schedule.view') || req.user.permissions.has('schedule.manage') ? html`<a class="btn" href="/admin/schedule">Crew schedule</a>` : ''}</div>
    <p class="small muted">Assignments entered by the office. SmartMoving remains the official schedule; if something here doesn't match, raise a concern on the job.</p>
    ${require('../integrations').isActive(db, 'google_calendar') ? html`<p><a class="btn btn-sm" href="/calendar">Add my schedule to Google Calendar or my phone</a></p>` : ''}
    <section class="card"><h2>Upcoming</h2>${upcoming.length ? html`<ul class="job-list">${upcoming.map(card)}</ul>` : empty('No upcoming assignments.')}</section>
    ${past.length ? html`<details class="card"><summary>Last two weeks</summary><ul class="job-list">${past.map(card)}</ul></details>` : ''}`,
  });
});

r.get('/jobs/:id', login, (req, res, next) => {
  const { db } = req.app.locals;
  let j; try { j = loadJob(req, req.params.id); } catch (e) { return next(e); }
  const crew = crewOf(db, j.id); const me = crew.find((c) => c.user_id === req.user.id);
  const showCust = seesCustomer(req, j); const mgr = manages(req, j); const edit = canEdit(req, j);
  const changes = mgr ? db.prepare('SELECT c.*, u.legal_name, u.preferred_name FROM job_changes c LEFT JOIN users u ON u.id = c.actor_id WHERE c.job_id = ? ORDER BY c.id DESC').all(j.id) : [];
  const docs = mgr ? ops.filesFor(db, 'job', j.id) : [];
  const scopes = db.prepare('SELECT id, number, status FROM scope_changes WHERE job_id = ? ORDER BY id').all(j.id);
  const incs = mgr ? db.prepare("SELECT id, number, category, status FROM incidents WHERE job_id = ? AND status <> 'Draft' ORDER BY id").all(j.id) : [];
  const addrs = String(j.addresses || '').split('\n').map((x) => x.trim()).filter(Boolean);
  const cs = mgr ? conflicts(db, j) : [];
  const imported = mgr ? db.prepare("SELECT * FROM imported_records WHERE entity_type = 'job' AND entity_id = ? ORDER BY id LIMIT 1").get(j.id) : null;
  res.page({
    title: `${j.job_type} ${fmtDate(j.job_date)}`, wide: mgr,
    body: html`<p><a href="${mgr ? `/admin/schedule?date=${j.job_date}` : '/schedule'}">← Schedule</a></p>
    <div class="page-head"><div><div class="muted small">${j.number}${j.job_ref ? ` · SmartMoving ${j.job_ref}` : ''} · ${j.source}${j.is_demo ? ' · DEMO' : ''}</div><h1>${j.job_type}: ${ops.weekdayName(j.job_date)} ${fmtDate(j.job_date)}</h1>${spill(j.status)}</div>
      <div class="btn-row">${edit ? html`<a class="btn" href="/admin/jobs/${j.id}/edit">Edit job</a><a class="btn" href="/admin/jobs/${j.id}/file">Download job file</a>` : ''}
        ${j.status === 'scheduled' && (me || mgr) ? html`<a class="btn btn-danger" href="/scope-changes/new?job=${j.id}">Report scope change</a>` : ''}<a class="btn" href="/incidents/new?job=${j.id}">Report an incident</a>${me || mgr ? html`<a class="btn" href="/jobs/${j.id}/chat">Job chat</a>` : ''}</div></div>
    ${conflictList(cs)}
    ${me && j.status === 'scheduled' ? html`<section class="card">${me.ack_at ? html`<p>${pill('Acknowledged', 'ok')} You acknowledged this assignment ${fmtDateTime(me.ack_at)}.</p>` : html`<form method="post" action="/jobs/${j.id}/ack" class="row-form">${csrfField(req)}<span>Please confirm you've seen this assignment.</span><button class="btn btn-primary">Acknowledge assignment</button></form>`}</section>` : ''}
    <div class="cols"><section class="card"><h2>When and Where</h2><dl class="kv">
      <dt>Report time</dt><dd>${j.report_time ? ops.fmtTime(j.report_time) : 'Not set'}</dd>${j.arrival_window ? html`<dt>Customer arrival window</dt><dd>${j.arrival_window} <span class="small muted">(SmartMoving)</span></dd>` : ''}<dt>Report to</dt><dd>${j.report_location || j.location_name || ''}</dd>
      <dt>Estimated duration</dt><dd>${j.est_hours ? `${j.est_hours} hours` : ''}</dd><dt>Vehicle</dt><dd>${j.vehicle_id ? html`<a href="/fleet/${j.vehicle_id}">Unit ${j.unit_number}</a> · ${j.vehicle_name}${['out_of_service', 'retired'].includes(j.vehicle_status) ? html` ${pill('Out of service', 'critical')}` : ''}` : 'None'}</dd></dl></section>
      <section class="card"><h2>Crew</h2><ul class="plain">${crew.map((c) => html`<li><b>${displayName(c)}</b> · ${ROLE[c.role]}${mgr ? html` · ${c.ack_at ? pill('Acknowledged', 'ok') : pill('Not acknowledged', 'important')}` : ''}</li>`)}</ul>${crew.length ? '' : empty('Nobody assigned yet.')}</section></div>
    <section class="card"><h2>Customer and Addresses</h2>${showCust ? html`<dl class="kv"><dt>Customer</dt><dd>${j.customer_name || ''}</dd>
      <dt>Addresses</dt><dd>${addrs.length ? html`<ul class="plain">${addrs.map((a) => html`<li>${a} · <a href="${mapsLink(a)}" target="_blank" rel="noopener">Directions</a></li>`)}</ul>` : ''}</dd>
      ${j.access_instructions ? html`<dt>Customer access</dt><dd class="pre">${rich(j.access_instructions)}</dd>` : ''}</dl>` : empty('Customer details are only shown to the assigned crew while the job is current.')}</section>
    <section class="card"><h2>Instructions</h2><dl class="kv">${j.instructions ? html`<dt>Operational instructions</dt><dd class="pre">${rich(j.instructions)}</dd>` : ''}
      ${j.special_equipment ? html`<dt>Special equipment</dt><dd class="pre">${rich(j.special_equipment)}</dd>` : ''}${j.packing ? html`<dt>Packing</dt><dd class="pre">${rich(j.packing)}</dd>` : ''}</dl>
      ${j.instructions || j.special_equipment || j.packing ? '' : empty('No special instructions.')}</section>
    ${scopes.length ? html`<section class="card"><h2>Scope Changes</h2><ul class="plain">${scopes.map((s) => html`<li><a href="/scope-changes/${s.id}">${s.number}</a> · ${s.status}</li>`)}</ul></section>` : ''}
    ${me && j.status === 'scheduled' ? html`<section class="card"><h2>Scheduling Concern</h2><form method="post" action="/jobs/${j.id}/concern" class="stack">${csrfField(req)}<textarea name="concern" rows="2" required maxlength="1000" placeholder="e.g. I have a conflict, the time looks wrong…" aria-label="Concern"></textarea><div><button class="btn">Tell management</button></div></form></section>` : ''}
    ${mgr ? html`
      ${edit ? html`<section class="card"><h2>Assign Crew</h2>${crewForm(req, j, crew)}</section>
        <section class="card"><h2>Job Status</h2><form method="post" action="/admin/jobs/${j.id}/status" class="row-form">${csrfField(req)}<select name="to" aria-label="Status">${options(Object.entries(STATUS_LBL).filter(([k]) => k !== j.status), j.status === 'scheduled' ? 'completed' : 'scheduled')}</select>
          <input name="reason" maxlength="300" placeholder="Reason (required to cancel)" aria-label="Reason"><button class="btn">Update</button></form></section>` : ''}
      ${incs.length ? html`<section class="card"><h2>Incidents on This Job</h2><ul class="plain">${incs.map((x) => html`<li><a href="/incidents/${x.id}">${x.number}</a> · ${x.category} · ${x.status}</li>`)}</ul></section>` : ''}
      <section class="card"><h2>Job and Driver Documents</h2><p class="small muted">Upload or reference authorized driver duty records, time records, logging records and transportation documents. Scheduled hours shown here are not actual or verified hours worked, and Crew Central is not an electronic logging device or hours-of-service system.</p>
        ${docs.length ? html`<ul class="plain">${docs.map((d) => html`<li><a href="/files/${d.id}" target="_blank" rel="noopener">${d.original_name}</a> · ${d.label || ''} · ${fmtDateTime(d.uploaded_at)}</li>`)}</ul>` : ''}
        ${edit ? html`<form method="post" action="/admin/jobs/${j.id}/files" enctype="multipart/form-data" class="row-form">${csrfField(req)}<select name="label" aria-label="Document type">${options(DOC_LABELS, 'Job document')}</select><input type="file" name="files" multiple required><button class="btn btn-sm">Upload</button></form>` : ''}</section>
      ${require('./integrations').docRefsSection(req, j, edit)}
      ${j.external_id ? html`<p class="small muted">Comes from SmartMoving${j.synced_at ? `, last checked ${fmtDateTime(j.synced_at)}` : ''}. Date, job type, estimated hours, arrival window, SmartMoving crew and status are updated from SmartMoving; change them there. Truck, report time, crew lead and driver are set here.</p>` : ''}
      ${imported ? html`<p class="small muted">Imported ${fmtDateTime(imported.imported_at)} from ${imported.integration_key === 'smartmoving' ? 'a SmartMoving export' : 'a spreadsheet'}${imported.external_ref ? ` (reference ${imported.external_ref})` : ''}.</p>` : ''}
      <section class="card"><h2>Schedule Change History</h2>${changes.length ? html`<ul class="timeline">${changes.map((c) => html`<li><span class="muted small">${fmtDateTime(c.at)} · ${c.legal_name ? displayName(c) : 'System'}</span><div><b>${c.kind}</b> ${c.detail || ''}</div></li>`)}</ul>` : empty('No changes.')}</section>` : ''}`,
  });
});

function crewForm(req, j, crew) {
  const { db } = req.app.locals;
  const staff = db.prepare("SELECT id, legal_name, preferred_name, employee_number FROM users WHERE status = 'active' ORDER BY legal_name").all();
  const opts = staff.map((u) => [u.id, `${displayName(u)}${empNo(u.employee_number, ' (', ')')}`]);
  const has = (role) => crew.filter((c) => c.role === role).map((c) => c.user_id);
  return html`<form method="post" action="/admin/jobs/${j.id}/crew" class="stack">${csrfField(req)}
    <div class="grid-2">${field('Crew lead', html`<select name="lead">${options(opts, has('lead')[0] || null, { blank: 'None' })}</select>`)}${field('Driver', html`<select name="driver">${options(opts, has('driver')[0] || null, { blank: 'None' })}</select>`)}</div>
    ${field('Crew members', html`<select name="crew" multiple size="8">${staff.map((u) => html`<option value="${u.id}" ${has('crew').includes(u.id) ? 'selected' : ''}>${displayName(u)}${empNo(u.employee_number, ' (', ')')}</option>`)}</select>`, 'Hold Ctrl (or ⌘) to choose several. On a phone, tap each name.')}
    ${field('Reason for change (optional, shown in history)', html`<input name="reason" maxlength="300">`)}
    <label class="check"><input type="checkbox" name="notify" value="1" checked> Notify people who are added or removed</label><div><button class="btn btn-primary">Save crew</button></div></form>`;
}

r.post('/jobs/:id/ack', login, (req, res, next) => {
  const { db, audit } = req.app.locals;
  let j; try { j = loadJob(req, req.params.id); } catch (e) { return next(e); }
  const row = db.prepare('SELECT * FROM job_crew WHERE job_id = ? AND user_id = ? AND removed_at IS NULL').get(j.id, req.user.id);
  if (!row) return next(new HttpError(400, 'You are not assigned to this job.'));
  if (!row.ack_at) {
    db.prepare('UPDATE job_crew SET ack_at = ? WHERE job_id = ? AND user_id = ? AND removed_at IS NULL AND ack_at IS NULL').run(nowIso(), j.id, req.user.id);
    audit.log(req, 'job.acknowledged', { entityType: 'job', entityId: j.id });
  }
  res.flash('ok', 'Assignment acknowledged.');
  res.redirect(req.get('referer') && /\/schedule$/.test(req.get('referer')) ? '/schedule' : `/jobs/${j.id}`);
});
r.post('/jobs/:id/concern', login, (req, res, next) => {
  const { db, svc } = req.app.locals;
  let j; try { j = loadJob(req, req.params.id); } catch (e) { return next(e); }
  const c = str(req.body.concern, 1000);
  if (!c || !isAssigned(db, j.id, req.user.id)) return next(new HttpError(400, 'Describe the concern.'));
  change(db, j.id, req.user.id, 'concern raised', c);
  svc.notify(ops.usersFor(db, 'schedule.manage', j.location_id, req.user.id), { kind: 'schedule', title: `Scheduling concern from ${displayName(req.user)}`, body: `${j.number} ${fmtDate(j.job_date)}: ${c.slice(0, 200)}`, link: `/jobs/${j.id}` });
  res.flash('ok', 'Management has been told.');
  res.redirect(`/jobs/${j.id}`);
});

// ================= Management =================
r.get('/admin/schedule', perm('schedule.view', 'schedule.manage'), (req, res) => {
  const { db } = req.app.locals;
  const scope = ops.scopeOf(db, req.user);
  const start = isYmd(req.query.date) ? req.query.date : pacificToday();
  const days = ops.daysIn(start, ops.addDays(start, 6));
  const jobs = db.prepare(`SELECT j.*, l.name location_name, v.unit_number FROM jobs j LEFT JOIN locations l ON l.id = j.location_id LEFT JOIN vehicles v ON v.id = j.vehicle_id
    WHERE j.job_date BETWEEN ? AND ? ORDER BY j.job_date, j.report_time`).all(days[0], days[6]).filter((j) => ops.inLocs(scope, j.location_id) && (!req.query.location || j.location_id === Number(req.query.location)));
  const offs = require('./timeoff').absences(db, days[0], days[6], { scope });
  res.page({
    title: 'Crew Schedule', wide: true,
    body: html`<div class="page-head"><h1>Crew Schedule</h1><div class="btn-row">${req.user.permissions.has('schedule.manage') ? html`<a class="btn btn-primary" href="/admin/jobs/new?date=${start}">New job</a><a class="btn" href="/admin/jobs/import">Import jobs</a>` : ''}<a class="btn" href="/reports/crew-schedule">Reports</a>${req.user.permissions.has('calendar.company') && require('../integrations').isActive(db, 'google_calendar') ? html`<a class="btn" href="/calendar/company">Company job calendar</a>` : ''}</div></div>
    <form class="filters" method="get"><input type="date" name="date" value="${start}" aria-label="Week starting" data-autosubmit><select name="location" aria-label="Location" data-autosubmit>${options(db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all().filter((l) => ops.inLocs(scope, l.id)).map((l) => [l.id, l.name]), req.query.location, { blank: 'All locations' })}</select>
      <a class="btn btn-sm" href="?date=${ops.addDays(start, -7)}">← Week</a><a class="btn btn-sm" href="?date=${ops.addDays(start, 7)}">Week →</a><noscript><button class="btn">Show</button></noscript></form>
    <p class="small muted">Manually entered until SmartMoving is connected. Scheduled times are not actual or verified hours worked.</p>
    ${days.map((d) => { const dj = jobs.filter((j) => j.job_date === d); const off = offs.filter((t) => t.start_date <= d && t.end_date >= d); return html`<section class="card day-block"><h2>${ops.weekdayName(d)} ${fmtDate(d)}${d === pacificToday() ? html` ${pill('Today', 'info')}` : ''}</h2>
      ${off.length ? html`<p class="small muted">Off: ${off.map((t) => displayName(t) + (t.partial ? ' (part day)' : '')).join(', ')}</p>` : ''}
      ${dj.length ? html`<div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Job</th><th>Report</th><th>Type</th><th>Crew</th><th>Vehicle</th><th>Acks</th><th>Issues</th></tr></thead><tbody>
      ${dj.map((j) => { const crew = crewOf(db, j.id); const cs = conflicts(db, j); return html`<tr class="${j.status === 'cancelled' ? 'muted' : ''}"><td><a href="/jobs/${j.id}">${j.number}</a>${j.job_ref ? html`<div class="muted">${j.job_ref}</div>` : ''}</td><td>${ops.fmtTime(j.report_time)}</td><td>${j.job_type}${j.status !== 'scheduled' ? html` ${spill(j.status)}` : ''}</td>
        <td>${crew.map((c) => `${displayName(c)}${c.role !== 'crew' ? ` (${c.role})` : ''}`).join(', ')}</td><td>${j.unit_number ? `Unit ${j.unit_number}` : ''}</td><td>${crew.filter((c) => c.ack_at).length}/${crew.length}</td>
        <td>${cs.map((c) => html`<div class="${c.level === 'critical' ? 'txt-critical' : ''}">${c.text}</div>`)}</td></tr>`; })}</tbody></table></div>` : html`<p class="muted small">No jobs.</p>`}</section>`; })}`,
  });
});

function jobForm(req, j) {
  const { db } = req.app.locals;
  const val = (k) => (j ? j[k] ?? '' : '');
  const locs = db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all();
  const vs = db.prepare("SELECT id, unit_number, name, status FROM vehicles WHERE status <> 'retired' ORDER BY unit_number").all();
  const { STATUS } = require('../fleet');
  return html`<form method="post" action="${j ? `/admin/jobs/${j.id}/edit` : '/admin/jobs'}" class="card stack">${csrfField(req)}
    <div class="grid-3">${field('Job date', html`<input type="date" name="job_date" required value="${j ? j.job_date : isYmd(req.query.date) ? req.query.date : pacificToday()}">`)}
      ${field('Report time', html`<input type="time" name="report_time" value="${val('report_time')}">`)}${field('Estimated hours', html`<input name="est_hours" inputmode="decimal" maxlength="6" value="${val('est_hours')}">`)}</div>
    <div class="grid-3">${field('Job type', html`<select name="job_type" required>${options(JOB_TYPES, j ? j.job_type : null, { blank: 'Choose…' })}</select>`)}
      ${field('SmartMoving job reference', html`<input name="job_ref" maxlength="60" value="${val('job_ref')}">`)}${field('Location', html`<select name="location_id" required>${options(locs.map((l) => [l.id, l.name]), j ? j.location_id : null, { blank: 'Choose…' })}</select>`)}</div>
    ${field('Reporting location', html`<input name="report_location" maxlength="200" value="${val('report_location')}" placeholder="e.g. Freeland yard">`)}
    ${field('Vehicle', html`<select name="vehicle_id">${options(vs.map((v) => [v.id, `Unit ${v.unit_number} · ${v.name}${v.status !== 'available' && v.status !== 'assigned' ? ` (${STATUS[v.status]})` : ''}`]), j ? j.vehicle_id : null, { blank: 'None' })}</select>`, 'Out-of-service vehicles cannot be put on a job.')}
    <fieldset class="plain"><legend class="lbl">Customer (shown only to the assigned crew while the job is current)</legend>
      ${field('Customer name', html`<input name="customer_name" maxlength="120" value="${val('customer_name')}">`)}
      ${field('Job addresses (one per line)', html`<textarea name="addresses" rows="3" maxlength="2000">${val('addresses')}</textarea>`)}
      ${field('Customer access instructions', html`<textarea data-rich name="access_instructions" rows="2" maxlength="2000">${val('access_instructions')}</textarea>`, 'Gate codes, parking, elevator booking…')}</fieldset>
    ${field('Operational instructions', html`<textarea data-rich name="instructions" rows="3" maxlength="4000">${val('instructions')}</textarea>`)}
    <div class="grid-2">${field('Special equipment', html`<textarea data-rich name="special_equipment" rows="2" maxlength="1000">${val('special_equipment')}</textarea>`)}${field('Packing requirements', html`<textarea data-rich name="packing" rows="2" maxlength="1000">${val('packing')}</textarea>`)}</div>
    <fieldset class="plain"><legend class="lbl">Original estimate (reference only, from SmartMoving; used for scope-change thresholds)</legend>
      <div class="grid-4">${field('Estimate reference', html`<input name="original_estimate_ref" maxlength="60" value="${val('original_estimate_ref')}">`)}${field('Estimate type', html`<input name="estimate_type" maxlength="60" value="${val('estimate_type')}" placeholder="e.g. Binding, Non-binding">`)}
        ${field('Estimated hours', html`<input name="original_est_hours" inputmode="decimal" value="${val('original_est_hours')}">`)}${field('Estimated charges ($)', html`<input name="original_est" inputmode="decimal" value="${j && j.original_est_cents !== null ? (j.original_est_cents / 100).toFixed(2) : ''}">`)}</div></fieldset>
    ${j ? field('Reason for change (shown in history)', html`<input name="reason" maxlength="300">`) : ''}
    ${j ? html`<label class="check"><input type="checkbox" name="notify" value="1" checked> Notify the crew if the date, time, place or vehicle changes</label>` : ''}
    <div><button class="btn btn-primary">${j ? 'Save changes' : 'Create job'}</button></div></form>`;
}
const JOB_FIELDS = ['job_date', 'report_time', 'est_hours', 'job_type', 'job_ref', 'location_id', 'report_location', 'vehicle_id', 'customer_name', 'addresses', 'access_instructions', 'instructions', 'special_equipment', 'packing', 'original_estimate_ref', 'estimate_type', 'original_est_hours', 'original_est_cents'];
const LBL = { job_date: 'Date', report_time: 'Report time', est_hours: 'Estimated hours', job_type: 'Job type', job_ref: 'SmartMoving ref', location_id: 'Location', report_location: 'Reporting location', vehicle_id: 'Vehicle',
  customer_name: 'Customer name', addresses: 'Addresses', access_instructions: 'Access instructions', instructions: 'Instructions', special_equipment: 'Special equipment', packing: 'Packing', original_estimate_ref: 'Estimate ref', estimate_type: 'Estimate type', original_est_hours: 'Estimated hours (original)', original_est_cents: 'Estimated charges' };
const CREW_VISIBLE = new Set(['job_date', 'report_time', 'location_id', 'report_location', 'vehicle_id', 'addresses']);
function readJob(req) {
  const { db } = req.app.locals; const b = req.body;
  const cents = ops.num(b.original_est, 10000000);
  const f = {
    job_date: isYmd(b.job_date) ? b.job_date : null, report_time: ops.hhmm(b.report_time), est_hours: ops.num(b.est_hours, 200), job_type: JOB_TYPES.includes(b.job_type) ? b.job_type : null,
    job_ref: str(b.job_ref, 60) || null, location_id: Number(b.location_id) || null, report_location: str(b.report_location, 200) || null, vehicle_id: Number(b.vehicle_id) || null,
    customer_name: str(b.customer_name, 120) || null, addresses: str(b.addresses, 2000) || null, access_instructions: str(b.access_instructions, 2000) || null,
    instructions: str(b.instructions, 4000) || null, special_equipment: str(b.special_equipment, 1000) || null, packing: str(b.packing, 1000) || null,
    original_estimate_ref: str(b.original_estimate_ref, 60) || null, estimate_type: str(b.estimate_type, 60) || null, original_est_hours: ops.num(b.original_est_hours, 1000), original_est_cents: cents === null ? null : Math.round(cents * 100),
  };
  if (!f.job_date || !f.job_type || !f.location_id) throw new HttpError(400, 'Enter the date, job type and location.');
  if (!db.prepare('SELECT 1 FROM locations WHERE id = ?').get(f.location_id) || !ops.inLocs(ops.scopeOf(db, req.user), f.location_id)) throw new HttpError(400, 'Choose one of your locations.');
  if (f.vehicle_id) {
    const v = db.prepare('SELECT unit_number, status FROM vehicles WHERE id = ?').get(f.vehicle_id);
    if (!v) throw new HttpError(400, 'Choose a vehicle.');
    if (['out_of_service', 'retired'].includes(v.status)) throw new HttpError(400, `Unit ${v.unit_number} is ${v.status === 'retired' ? 'retired' : 'out of service'} and cannot be put on a job.`);
  }
  return f;
}

r.get('/admin/jobs/new', perm('schedule.manage'), (req, res) => res.page({ title: 'New Job', body: html`<p><a href="/admin/schedule">← Schedule</a></p><h1>New Job</h1>${jobForm(req, null)}` }));
r.post('/admin/jobs', perm('schedule.manage'), (req, res, next) => {
  const { db, svc, audit } = req.app.locals;
  let f; try { f = readJob(req); } catch (e) { return next(e); }
  const now = nowIso();
  const id = Number(db.prepare(`INSERT INTO jobs (number, ${JOB_FIELDS.join(', ')}, created_by, created_at, updated_at) VALUES (?, ${JOB_FIELDS.map(() => '?').join(', ')}, ?, ?, ?)`)
    .run(svc.nextNumber('jobs', 'JOB-', 6), ...JOB_FIELDS.map((k) => f[k]), req.user.id, now, now).lastInsertRowid);
  change(db, id, req.user.id, 'created', `${f.job_type} on ${f.job_date}`);
  audit.log(req, 'job.created', { entityType: 'job', entityId: id, after: { date: f.job_date, type: f.job_type, ref: f.job_ref } });
  res.flash('ok', 'Job created. Now assign the crew.');
  res.redirect(`/jobs/${id}`);
});
r.get('/admin/jobs/import', perm('schedule.manage'), (req, res) => {
  res.page({
    title: 'Import Jobs',
    body: html`<p><a href="/admin/schedule">← Schedule</a></p><h1>Import Jobs</h1>
    <p class="muted">Paste rows exported from SmartMoving or a spreadsheet, one job per line, with these columns separated by commas or tabs. The first line can be a header.</p>
    <pre class="small">job_ref, job_date (YYYY-MM-DD), report_time (HH:MM), job_type, location, est_hours, customer_name, address, instructions</pre>
    <p class="small muted">Job type must match one of: ${JOB_TYPES.join(', ')}. Location must match a location name. Crew is assigned afterwards. Jobs with a SmartMoving reference that already exists are skipped.</p>
    <form method="post" action="/admin/jobs/import" class="card stack">${csrfField(req)}
      ${field('Where the rows came from', html`<select name="system"><option value="smartmoving">SmartMoving export</option><option value="spreadsheet">Another spreadsheet</option></select>`)}
      <textarea name="rows" rows="10" required maxlength="200000" aria-label="Rows to import"></textarea><div><button class="btn btn-primary">Import</button></div></form>
    <p class="small muted">Every import is recorded under Integrations with what was created and any problems.</p>`,
  });
});
function splitRow(line) {
  if (line.includes('\t')) return line.split('\t').map((x) => x.trim());
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; } else if (ch === ',' && !q) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}
r.post('/admin/jobs/import', perm('schedule.manage'), (req, res) => {
  const { db, svc, audit } = req.app.locals;
  const locs = db.prepare('SELECT id, name FROM locations').all(); const scope = ops.scopeOf(db, req.user);
  const lines = String(req.body.rows || '').split(/\r?\n/).filter((l) => l.trim()).slice(0, 500);
  const made = []; const errs = [];
  const system = req.body.system === 'spreadsheet' ? 'spreadsheet' : 'smartmoving';
  const I = require('../integrations');
  db.transaction(() => {
    lines.forEach((line, i) => {
      const [ref, date, time, type, loc, hours, cust, addr, instr] = splitRow(line);
      if (i === 0 && /job_?ref/i.test(ref || '')) return;
      const l = locs.find((x) => x.name.toLowerCase().startsWith(String(loc || '').toLowerCase()) && loc);
      const jt = JOB_TYPES.find((t) => t.toLowerCase() === String(type || '').toLowerCase());
      if (!isYmd(date) || !jt || !l || !ops.inLocs(scope, l.id)) { errs.push(`Line ${i + 1}: check the date, job type and location`); return; }
      if (ref && db.prepare('SELECT 1 FROM jobs WHERE job_ref = ?').get(ref)) { errs.push(`Line ${i + 1}: ${ref} already exists (skipped)`); return; }
      const now = nowIso();
      const id = Number(db.prepare(`INSERT INTO jobs (number, job_ref, job_date, report_time, job_type, location_id, est_hours, customer_name, addresses, instructions, source, created_by, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,'Imported',?,?,?)`).run(svc.nextNumber('jobs', 'JOB-', 6), ref || null, date, ops.hhmm(time), jt, l.id, ops.num(hours, 200), cust || null, addr || null, instr || null, req.user.id, now, now).lastInsertRowid);
      change(db, id, req.user.id, 'created', 'Imported');
      made.push([id, ref]);
    });
    const ev = I.logEvent(db, 'smartmoving', { kind: 'import', direction: 'in', status: errs.length ? (made.length ? 'partial' : 'error') : 'ok', records: made.length, problems: errs.length,
      message: `Jobs imported from ${system === 'smartmoving' ? 'a SmartMoving export' : 'a spreadsheet'} (manual, no live connection)`, detail: errs.join('\n'), user: req.user });
    made.forEach(([id, ref]) => I.recordImported(db, ev, system === 'smartmoving' ? 'smartmoving' : 'spreadsheet', 'job', id, ref, req.user.id));
  })();
  audit.log(req, 'job.imported', { entityType: 'job', after: { created: made.length, problems: errs.length, system } });
  res.flash(errs.length ? 'error' : 'ok', `Imported ${made.length} job${made.length === 1 ? '' : 's'}.${errs.length ? ` ${errs.slice(0, 6).join('. ')}${errs.length > 6 ? '…' : ''}` : ''}`);
  res.redirect('/admin/schedule');
});

const editGuard = (req, next) => { try { const j = loadJob(req, req.params.id); if (!canEdit(req, j)) throw new HttpError(403, 'You cannot change this job.'); return j; } catch (e) { next(e); return null; } };
r.get('/admin/jobs/:id/edit', perm('schedule.manage'), (req, res, next) => {
  const j = editGuard(req, next); if (!j) return;
  res.page({ title: `Edit ${j.number}`, body: html`<p><a href="/jobs/${j.id}">← ${j.number}</a></p><h1>Edit ${j.number}</h1>${j.external_id ? html`<div class="flash flash-info">This job comes from SmartMoving. The next sync replaces the date, job type, estimated hours and status with SmartMoving's, so change those in SmartMoving.</div>` : ''}${jobForm(req, j)}` });
});
r.post('/admin/jobs/:id/edit', perm('schedule.manage'), (req, res, next) => {
  const { db, svc, audit } = req.app.locals;
  const j = editGuard(req, next); if (!j) return;
  let f; try { f = readJob(req); } catch (e) { return next(e); }
  const diff = JOB_FIELDS.filter((k) => (f[k] ?? null) !== (j[k] ?? null));
  if (!diff.length) { res.flash('ok', 'No changes.'); return res.redirect(`/jobs/${j.id}`); }
  const reason = str(req.body.reason, 300);
  const show = (k, v) => (v === null || v === undefined || v === '' ? '—' : k === 'location_id' ? (db.prepare('SELECT name FROM locations WHERE id = ?').get(v) || {}).name : k === 'vehicle_id' ? `Unit ${(db.prepare('SELECT unit_number FROM vehicles WHERE id = ?').get(v) || {}).unit_number}` : k === 'original_est_cents' ? `$${(v / 100).toFixed(2)}` : ['addresses', 'access_instructions', 'instructions', 'customer_name'].includes(k) ? '(changed)' : String(v));
  const detail = diff.map((k) => `${LBL[k]}: ${show(k, j[k])} → ${show(k, f[k])}`).join('; ');
  db.transaction(() => {
    db.prepare(`UPDATE jobs SET ${JOB_FIELDS.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...JOB_FIELDS.map((k) => f[k]), nowIso(), j.id);
    change(db, j.id, req.user.id, 'changed', `${detail}${reason ? ` (Reason: ${reason})` : ''}`);
  })();
  audit.log(req, 'job.changed', { entityType: 'job', entityId: j.id, after: { fields: diff }, reason: reason || null });
  if (req.body.notify && diff.some((k) => CREW_VISIBLE.has(k)) && j.status === 'scheduled') {
    svc.notify(crewOf(db, j.id).map((c) => c.user_id), { kind: 'schedule', priority: 'urgent', title: `Schedule change: ${f.job_type} ${fmtDate(f.job_date)}`, body: diff.filter((k) => CREW_VISIBLE.has(k)).map((k) => `${LBL[k]}: ${show(k, f[k])}`).join('; '), link: `/jobs/${j.id}` });
    db.prepare('UPDATE job_crew SET ack_at = NULL WHERE job_id = ? AND removed_at IS NULL').run(j.id);
    change(db, j.id, req.user.id, 'crew notified', 'Acknowledgments reset after schedule change');
  }
  res.flash('ok', 'Job updated.');
  res.redirect(`/jobs/${j.id}`);
});

r.post('/admin/jobs/:id/crew', perm('schedule.manage'), (req, res, next) => {
  const { db, svc, audit } = req.app.locals;
  const j = editGuard(req, next); if (!j) return;
  const active = new Set(db.prepare("SELECT id FROM users WHERE status = 'active'").all().map((u) => u.id));
  const want = [];
  const lead = Number(req.body.lead) || null; const driver = Number(req.body.driver) || null;
  if (lead) want.push([lead, 'lead']);
  if (driver) want.push([driver, 'driver']);
  for (const id of [].concat(req.body.crew || []).map(Number)) if (id && id !== lead && id !== driver) want.push([id, 'crew']);
  if (want.some(([id]) => !active.has(id))) return next(new HttpError(400, 'Choose active employees only.'));
  const cur = crewOf(db, j.id);
  const key = (u, r2) => `${u}:${r2}`;
  const curK = new Set(cur.map((c) => key(c.user_id, c.role))); const wantK = new Set(want.map(([u, r2]) => key(u, r2)));
  const removed = cur.filter((c) => !wantK.has(key(c.user_id, c.role))); const added = want.filter(([u, r2]) => !curK.has(key(u, r2)));
  if (!removed.length && !added.length) { res.flash('ok', 'No changes.'); return res.redirect(`/jobs/${j.id}`); }
  const name = (id) => displayName(db.prepare('SELECT legal_name, preferred_name FROM users WHERE id = ?').get(id));
  const reason = str(req.body.reason, 300);
  const now = nowIso();
  db.transaction(() => {
    for (const c of removed) db.prepare('UPDATE job_crew SET removed_at = ?, removed_by = ? WHERE id = ?').run(now, req.user.id, c.id);
    for (const [u, r2] of added) db.prepare('INSERT INTO job_crew (job_id, user_id, role, assigned_by, assigned_at) VALUES (?,?,?,?,?)').run(j.id, u, r2, req.user.id, now);
    change(db, j.id, req.user.id, 'crew changed', [...added.map(([u, r2]) => `+ ${name(u)} (${ROLE[r2]})`), ...removed.map((c) => `− ${displayName(c)} (${ROLE[c.role]})`)].join('; ') + (reason ? ` (Reason: ${reason})` : ''));
  })();
  audit.log(req, 'job.crew_changed', { entityType: 'job', entityId: j.id, after: { added: added.map(([u, r2]) => `${u}:${r2}`), removed: removed.map((c) => `${c.user_id}:${c.role}`) }, reason: reason || null });
  if (req.body.notify && j.status === 'scheduled') {
    const addIds = [...new Set(added.map(([u]) => u))]; const stillOn = new Set(want.map(([u]) => u));
    if (addIds.length) svc.notify(addIds, { kind: 'schedule', title: `New assignment: ${j.job_type} ${fmtDate(j.job_date)}`, body: `${j.report_time ? `Report ${ops.fmtTime(j.report_time)}. ` : ''}Please acknowledge.`, link: `/jobs/${j.id}` });
    const gone = [...new Set(removed.map((c) => c.user_id))].filter((u) => !stillOn.has(u));
    if (gone.length) svc.notify(gone, { kind: 'schedule', title: `You were removed from ${j.number} on ${fmtDate(j.job_date)}`, body: reason || null, link: '/schedule' });
  }
  const cs = conflicts(db, j);
  res.flash(cs.length ? 'error' : 'ok', cs.length ? `Crew saved. Check: ${cs.map((c) => c.text).join('; ')}.` : 'Crew saved.');
  res.redirect(`/jobs/${j.id}`);
});
r.post('/admin/jobs/:id/status', perm('schedule.manage'), (req, res, next) => {
  const { db, svc, audit } = req.app.locals;
  const j = editGuard(req, next); if (!j) return;
  const to = STATUS_LBL[req.body.to] ? req.body.to : null; const reason = str(req.body.reason, 300);
  if (!to || to === j.status) return next(new HttpError(400, 'Choose a new status.'));
  if (to === 'cancelled' && !reason) return next(new HttpError(400, 'Give a reason for cancelling.'));
  db.prepare('UPDATE jobs SET status = ?, completed_at = ?, updated_at = ? WHERE id = ?').run(to, to === 'completed' ? nowIso() : null, nowIso(), j.id);
  change(db, j.id, req.user.id, 'status', `${STATUS_LBL[j.status]} → ${STATUS_LBL[to]}${reason ? ` (${reason})` : ''}`);
  audit.log(req, 'job.status_changed', { entityType: 'job', entityId: j.id, before: { status: j.status }, after: { status: to }, reason: reason || null });
  if (to === 'cancelled') svc.notify(crewOf(db, j.id).map((c) => c.user_id), { kind: 'schedule', priority: 'urgent', title: `Cancelled: ${j.job_type} ${fmtDate(j.job_date)}`, body: reason, link: '/schedule' });
  res.flash('ok', `Job ${STATUS_LBL[to].toLowerCase()}.`);
  res.redirect(`/jobs/${j.id}`);
});
r.post('/admin/jobs/:id/files', perm('schedule.manage'), (req, res, next) => {
  const { db, saveUploads } = req.app.locals;
  const j = editGuard(req, next); if (!j) return;
  const lbl = DOC_LABELS.includes(req.body.label) ? req.body.label : 'Job document';
  req.files = (req.files || []).slice(0, 10);
  const ids = saveUploads(req, lbl === 'Job document' || lbl === 'Bill of lading or inventory' || lbl === 'Transportation document' || lbl === 'Other' ? 'job_document' : 'duty_record', 'job', j.id);
  if (!ids.length) return next(new HttpError(400, 'Choose a file.'));
  ids.forEach((id) => ops.label(db, id, lbl));
  change(db, j.id, req.user.id, 'document added', `${ids.length} × ${lbl}`);
  res.flash('ok', 'Uploaded.');
  res.redirect(`/jobs/${j.id}`);
});

r.get('/admin/jobs/:id/file', perm('schedule.view', 'schedule.manage'), async (req, res, next) => {
  const { db } = req.app.locals;
  let j; try { j = loadJob(req, req.params.id); if (!manages(req, j)) throw new HttpError(404, 'Job not found.'); } catch (e) { return next(e); }
  const purpose = str(req.query.purpose, 200);
  if (!purpose) {
    return res.page({ title: `Job file ${j.number}`, body: html`<p><a href="/jobs/${j.id}">← ${j.number}</a></p><h1>Download Job File: ${j.number}</h1>
      <p class="muted">A ZIP with the job record, crew and acknowledgment history, schedule changes, related scope changes and incidents you are allowed to see, and job and driver documents.</p>
      <form method="get" class="card stack">${field('Purpose (recorded in the audit log)', html`<input name="purpose" required maxlength="200" placeholder="e.g. customer claim, UTC audit">`)}<div><button class="btn btn-primary btn-lg">Download ZIP</button></div></form>` });
  }
  try {
    const { canRun } = require('./reports'); const { REPORTS } = require('../reports/definitions');
    const reports = []; const skipped = [];
    for (const [title, key, f] of [['Job record and crew', 'job-crew', { job: j.id }], ['Assignment acknowledgments', 'assignment-acks', { job: j.id }], ['Schedule changes', 'schedule-changes', { job: j.id }],
      ['Scope changes', 'scope-changes', { job: j.id }], ['Incidents', 'incident-register', { job: j.id }]]) {
      const def = REPORTS.find((x) => x.key === key);
      if (def && canRun(req.user, def)) reports.push([title, key, f]); else skipped.push(title);
    }
    const files = ops.filesFor(db, 'job', j.id).map((row) => ({ folder: `Documents/${ops.safeName(row.label || 'Job document')}`, row }));
    const number = ops.recordPackage(req, { prefix: 'JOBF', key: 'job.file', title: `Job file ${j.number}`, f: { job: j.id }, count: reports.length + files.length, purpose, entityType: 'job', entityId: j.id });
    await ops.sendRecordZip(req, res, { number, filename: `BackBreakersNW_Job_${j.number}_${number}.zip`, heading: 'Job file', lines: [`Job: ${j.number}${j.job_ref ? ` (SmartMoving ${j.job_ref})` : ''}, ${j.job_type}, ${j.job_date}`, `Purpose: ${purpose}`], reports, files, skipped });
  } catch (e) { next(e); }
});

module.exports = Object.assign(r, { JOB_TYPES, ROLE, crewOf, conflicts, isAssigned, manages, seesCustomer });
