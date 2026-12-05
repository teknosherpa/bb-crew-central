'use strict';
// Maintenance and repair requests, completed service records and preventative maintenance schedules.
const express = require('express');
const { rich, html, str, nowIso, fmtDate, fmtDateTime, isYmd, pacificToday, displayName, randomToken, HttpError } = require('../util');
const { csrfField, options, field, empty, pill } = require('../ui');
const { money, dollars, intOr } = require('../fleet');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const perm = (...p) => (req, res, next) => req.app.locals.auth.requirePerm(...p)(req, res, next);

const PRIORITIES = ['Routine', 'Moderate', 'High', 'Critical Safety Issue'];
const STATUSES = ['Submitted', 'Under Review', 'Scheduled', 'Awaiting Parts', 'In Progress', 'Completed', 'Verified', 'Closed'];
const OPEN = ['Submitted', 'Under Review', 'Scheduled', 'Awaiting Parts', 'In Progress'];
const SUBJECTS = [['vehicle', 'Vehicle or trailer'], ['equipment', 'Moving or junk removal equipment'], ['facility', 'Company facility'], ['property', 'Other company property']];
const CATEGORIES = ['Engine / drivetrain', 'Brakes', 'Tires / wheels', 'Lights / electrical', 'Body / glass', 'Liftgate / ramp', 'Cargo area', 'Heating / AC', 'Inspection defect', 'Equipment repair', 'Building / facility', 'Other'];
const prioPill = (p) => pill(p, { 'Critical Safety Issue': 'critical', High: 'urgent', Moderate: 'important' }[p] || '');

function addEvent(db, id, actor, kind, { from = null, to = null, comment = null } = {}) {
  db.prepare('INSERT INTO maintenance_events (request_id, actor_id, at, kind, from_status, to_status, comment) VALUES (?,?,?,?,?,?,?)').run(id, actor, nowIso(), kind, from, to, comment);
}
function managersFor(req, locationId, vehicle) {
  const { svc } = req.app.locals;
  const ids = new Set(svc.usersWithPermission('maintenance.manage'));
  if (vehicle && vehicle.maint_owner_id) ids.add(vehicle.maint_owner_id);
  ids.delete(req.user.id);
  return [...ids];
}

function createMaintenance(req, { subjectType, vehicleId = null, subjectText = null, locationId = null, category, description, discovered = null, safety = false, priority = 'Routine', sourceType = null, sourceId = null, token = null, notify = true }) {
  const { db, svc, audit, fleet } = req.app.locals;
  const now = nowIso();
  const id = db.transaction(() => {
    const newId = Number(db.prepare(`INSERT INTO maintenance_requests (number, subject_type, vehicle_id, subject_text, location_id, category, description, discovered_date, safety_concern, priority, status, submitted_by, source_type, source_id, client_token, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,'Submitted',?,?,?,?,?,?)`).run(svc.nextNumber('maintenance_requests', 'MR-', 5), subjectType, vehicleId, subjectText, locationId, category, description, discovered || pacificToday(),
      safety ? 1 : 0, priority, req.user.id, sourceType, sourceId, token, now, now).lastInsertRowid);
    addEvent(db, newId, req.user.id, 'created', { to: 'Submitted', comment: sourceType === 'inspection' ? 'Created automatically from an inspection defect.' : null });
    return newId;
  })();
  audit.log(req, 'maintenance.created', { entityType: 'maintenance_request', entityId: id, after: { subjectType, vehicle: vehicleId, category, priority, safety } });
  if (notify) {
    const v = vehicleId && fleet.get(vehicleId);
    svc.notify(managersFor(req, locationId, v), { kind: 'fleet', title: `${priority === 'Critical Safety Issue' ? 'CRITICAL SAFETY ISSUE: ' : ''}Maintenance request${v ? ` for Unit ${v.unit_number}` : ''}`, body: description.slice(0, 200), link: `/maintenance/${id}`, priority: priority === 'Critical Safety Issue' ? 'urgent' : 'normal' });
  }
  return id;
}

function canSee(req, m) {
  if (m.submitted_by === req.user.id) return true;
  const u = req.user;
  return (u.permissions.has('maintenance.manage') || u.permissions.has('fleet.view')) && req.app.locals.fleet.inScope(u, m.location_id);
}
const canManage = (req, m) => req.user.permissions.has('maintenance.manage') && req.app.locals.fleet.inScope(req.user, m.location_id);

// ---------- Employees ----------
r.get('/maintenance', login, (req, res) => {
  const { db } = req.app.locals;
  const rows = db.prepare('SELECT m.*, v.unit_number FROM maintenance_requests m LEFT JOIN vehicles v ON v.id = m.vehicle_id WHERE m.submitted_by = ? ORDER BY m.id DESC LIMIT 50').all(req.user.id);
  res.page({
    title: 'Maintenance Requests',
    body: html`<div class="page-head"><h1>Maintenance Requests</h1><div class="btn-row">${req.user.permissions.has('maintenance.manage') ? html`<a class="btn" href="/admin/maintenance">Maintenance queue</a>` : ''}<a class="btn btn-primary" href="/maintenance/new">Report a problem</a></div></div>
    ${rows.length ? html`<ul class="plain">${rows.map((m) => html`<li><a href="/maintenance/${m.id}">${m.number}</a> ${m.unit_number ? `Unit ${m.unit_number} · ` : m.subject_text ? `${m.subject_text} · ` : ''}${m.category} ${pill(m.status)} ${m.priority !== 'Routine' ? prioPill(m.priority) : ''}<div class="small muted">${fmtDateTime(m.created_at)}</div></li>`)}</ul>` : empty('You have not reported any problems.')}`,
  });
});

r.get('/maintenance/new', login, (req, res) => {
  const { db } = req.app.locals;
  const vs = db.prepare("SELECT id, unit_number, name FROM vehicles WHERE status <> 'retired' ORDER BY unit_number").all();
  const locs = db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all();
  const veh = Number(req.query.vehicle) || null;
  res.page({
    title: 'Report a Problem',
    body: html`<h1>Report a Maintenance Problem</h1>
    <form method="post" enctype="multipart/form-data" action="/maintenance" class="card stack form-fill" data-autosave="maint-new">${csrfField(req)}<input type="hidden" name="client_token" value="${randomToken(18)}">
      ${field('What needs attention?', html`<select name="subject_type">${options(SUBJECTS, veh ? 'vehicle' : 'vehicle')}</select>`)}
      <div class="ff" data-show-field="subject_type" data-show-value="vehicle">${field('Vehicle', html`<select name="vehicle_id">${options(vs.map((v) => [v.id, `Unit ${v.unit_number} · ${v.name}`]), veh, { blank: 'Choose…' })}</select>`)}</div>
      ${field('Equipment or place (if not a vehicle)', html`<input name="subject_text" maxlength="200" placeholder="e.g. Appliance dolly #3, Freeland shop door">`)}
      <div class="grid-2">${field('Location', html`<select name="location_id">${options(locs.map((l) => [l.id, l.name]), req.user.primary_location_id, { blank: '—' })}</select>`)}
        ${field('Type of problem', html`<select name="category">${options(CATEGORIES, null, { blank: 'Choose…' })}</select>`)}</div>
      ${field('Describe the problem', html`<textarea data-rich name="description" rows="4" required maxlength="5000"></textarea>`)}
      <div class="grid-2">${field('Date discovered', html`<input type="date" name="discovered_date" value="${pacificToday()}" max="${pacificToday()}">`)}
        ${field('How urgent?', html`<select name="priority">${options(PRIORITIES, 'Routine')}</select>`)}</div>
      <label class="check big danger-check"><input type="checkbox" name="safety" value="1"> This is a safety concern</label>
      ${field('Photos or video', html`<input type="file" name="files" accept="image/*,video/mp4,video/quicktime" multiple>`)}
      <p class="small muted">If a vehicle is unsafe to drive, do the pre-trip inspection and mark it unsafe, or call your manager. Safety first.</p>
      <button class="btn btn-primary btn-lg" data-once>Send</button></form>`,
  });
});

r.post('/maintenance', login, (req, res, next) => {
  const { db, saveUploads, fleet } = req.app.locals;
  const b = req.body;
  const token = str(b.client_token, 40) || null;
  const dup = token && db.prepare('SELECT id FROM maintenance_requests WHERE client_token = ?').get(token);
  if (dup) return res.redirect(`/maintenance/${dup.id}?done=1`);
  const subjectType = SUBJECTS.some(([k]) => k === b.subject_type) ? b.subject_type : 'vehicle';
  const v = subjectType === 'vehicle' ? fleet.get(b.vehicle_id) : null;
  const subjectText = str(b.subject_text, 200) || null;
  const description = str(b.description, 5000);
  if (subjectType === 'vehicle' && !v) return next(new HttpError(400, 'Choose the vehicle.'));
  if (subjectType !== 'vehicle' && !subjectText) return next(new HttpError(400, 'Say which equipment or place.'));
  if (!description) return next(new HttpError(400, 'Describe the problem.'));
  const discovered = isYmd(b.discovered_date) && b.discovered_date <= pacificToday() ? b.discovered_date : pacificToday();
  const safety = !!b.safety;
  let priority = PRIORITIES.includes(b.priority) ? b.priority : 'Routine';
  if (safety && ['Routine', 'Moderate'].includes(priority)) priority = 'High';
  const id = createMaintenance(req, { subjectType, vehicleId: v ? v.id : null, subjectText, locationId: v ? v.location_id : Number(b.location_id) || null,
    category: CATEGORIES.includes(b.category) ? b.category : 'Other', description, discovered, safety, priority, token });
  req.files = (req.files || []).slice(0, 8);
  saveUploads(req, 'maintenance_photo', 'maintenance_request', id);
  if (v && priority === 'Critical Safety Issue' && ['available', 'assigned', 'in_service'].includes(v.status)) fleet.setStatus(req, v, 'maintenance_required', { reason: `Critical safety issue reported on maintenance request`, sourceType: 'maintenance_request', sourceId: id });
  res.flash('ok', 'Sent. Management has been notified.');
  res.redirect(`/maintenance/${id}?done=1`);
});

function load(req, id) {
  const { db } = req.app.locals;
  const m = db.prepare(`SELECT m.*, v.unit_number, v.name vehicle_name, v.status vehicle_status, v.mileage vehicle_mileage, l.name location_name, s.legal_name sub_legal, s.preferred_name sub_pref,
      a.legal_name asg_legal, a.preferred_name asg_pref FROM maintenance_requests m LEFT JOIN vehicles v ON v.id = m.vehicle_id LEFT JOIN locations l ON l.id = m.location_id
      LEFT JOIN users s ON s.id = m.submitted_by LEFT JOIN users a ON a.id = m.assigned_to WHERE m.id = ?`).get(Number(id));
  if (!m || !canSee(req, m)) throw new HttpError(404, 'Maintenance request not found.');
  return m;
}

r.get('/maintenance/:id', login, (req, res, next) => {
  if (!/^\d+$/.test(req.params.id)) return next('route');
  const { db } = req.app.locals;
  let m; try { m = load(req, req.params.id); } catch (e) { return next(e); }
  const events = db.prepare('SELECT e.*, u.legal_name, u.preferred_name FROM maintenance_events e LEFT JOIN users u ON u.id = e.actor_id WHERE request_id = ? ORDER BY e.id').all(m.id);
  const files = db.prepare("SELECT id, original_name, purpose, mime, uploaded_at FROM files WHERE entity_type = 'maintenance_request' AND entity_id = ? ORDER BY id").all(m.id);
  const records = db.prepare('SELECT * FROM maintenance_records WHERE request_id = ? ORDER BY id').all(m.id);
  const mgr = canManage(req, m);
  const staff = mgr ? db.prepare(`SELECT DISTINCT u.id, u.legal_name, u.preferred_name FROM users u JOIN role_permissions rp ON rp.role_id = u.role_id AND rp.permission = 'maintenance.manage' WHERE u.status = 'active' ORDER BY u.legal_name`).all() : [];
  const kindLabel = { created: 'Submitted', status: 'Status changed', comment: 'Comment', note: 'Management note', assigned: 'Assigned', scheduled: 'Scheduled', costs: 'Costs updated', file: 'File added', record: 'Work recorded' };
  const fileLabel = { maintenance_photo: 'Photo/video', maintenance_estimate: 'Estimate', maintenance_invoice: 'Invoice', maintenance_tech: 'Technician documentation' };
  const today = pacificToday();
  res.page({
    title: m.number, wide: true,
    body: html`<p><a href="${mgr ? '/admin/maintenance' : '/maintenance'}">← Maintenance</a>${m.vehicle_id ? html` · <a href="${req.user.permissions.has('fleet.view') ? `/admin/fleet/${m.vehicle_id}` : `/fleet/${m.vehicle_id}`}">Unit ${m.unit_number}</a>` : ''}</p>
    ${req.query.done ? html`<div data-clear-draft="maint-new"></div>` : ''}
    <div class="page-head"><div><div class="muted small">${m.number} · ${m.category}</div><h1>${m.vehicle_id ? `Unit ${m.unit_number} · ${m.vehicle_name}` : m.subject_text}</h1>
      <div>${pill(m.status)} ${prioPill(m.priority)} ${m.safety_concern ? pill('Safety concern', 'critical') : ''}</div></div></div>
    <div class="cols"><section class="card"><h2>Problem</h2><div class="pre">${rich(m.description)}</div>
      <dl class="kv"><dt>Reported by</dt><dd>${m.sub_legal ? displayName({ legal_name: m.sub_legal, preferred_name: m.sub_pref }) : ''} · ${fmtDateTime(m.created_at)}</dd><dt>Discovered</dt><dd>${fmtDate(m.discovered_date)}</dd><dt>Location</dt><dd>${m.location_name || ''}</dd>
        ${m.source_type === 'inspection' ? html`<dt>From inspection</dt><dd><a href="/inspections/${m.source_id}">View inspection</a></dd>` : ''}</dl>
      ${files.length ? html`<h3>Files</h3><ul class="plain">${files.map((f) => html`<li><a href="/files/${f.id}" target="_blank" rel="noopener">${f.original_name}</a> <span class="muted small">${fileLabel[f.purpose] || ''} · ${fmtDateTime(f.uploaded_at)}</span></li>`)}</ul>` : ''}</section>
      <section class="card"><h2>Repair Details</h2><dl class="kv"><dt>Assigned to</dt><dd>${m.asg_legal ? displayName({ legal_name: m.asg_legal, preferred_name: m.asg_pref }) : 'Unassigned'}</dd>
        <dt>Scheduled</dt><dd>${fmtDate(m.scheduled_date) || '—'}</dd><dt>Vendor</dt><dd>${m.vendor || '—'}</dd>
        ${mgr ? html`<dt>Parts</dt><dd>${dollars(m.parts_cents) || '—'}</dd><dt>Labor</dt><dd>${dollars(m.labor_cents) || '—'}</dd>` : ''}
        <dt>Completed</dt><dd>${fmtDateTime(m.completed_at) || '—'}</dd></dl>
        ${records.length ? html`<h3>Work Recorded</h3><ul class="plain">${records.map((x) => html`<li>${fmtDate(x.performed_date)} · ${x.work}${x.verification ? ` · Verified: ${x.verification}` : ''}</li>`)}</ul>` : ''}</section></div>
    ${mgr ? html`<section class="card stack"><h2>Manage</h2>
      <form method="post" action="/maintenance/${m.id}/update" class="stack">${csrfField(req)}
        <div class="grid-3">${field('Status', html`<select name="status">${options(STATUSES, m.status)}</select>`)}${field('Priority', html`<select name="priority">${options(PRIORITIES, m.priority)}</select>`)}
          ${field('Assigned to', html`<select name="assigned_to">${options(staff.map((u) => [u.id, displayName(u)]), m.assigned_to, { blank: 'Unassigned' })}</select>`)}</div>
        <div class="grid-3">${field('Scheduled date', html`<input type="date" name="scheduled_date" value="${m.scheduled_date || ''}">`)}${field('Repair vendor', html`<input name="vendor" maxlength="200" value="${m.vendor || ''}">`)}
          <div class="grid-2">${field('Parts ($)', html`<input name="parts" inputmode="decimal" maxlength="12" value="${m.parts_cents !== null ? (m.parts_cents / 100).toFixed(2) : ''}">`)}${field('Labor ($)', html`<input name="labor" inputmode="decimal" maxlength="12" value="${m.labor_cents !== null ? (m.labor_cents / 100).toFixed(2) : ''}">`)}</div></div>
        ${field('Note for the record', html`<input name="comment" maxlength="2000">`)}
        <div><button class="btn btn-primary">Save</button></div></form>
      <form method="post" enctype="multipart/form-data" action="/maintenance/${m.id}/files" class="row-form">${csrfField(req)}<select name="kind" aria-label="File type">${options([['maintenance_estimate', 'Estimate'], ['maintenance_invoice', 'Invoice'], ['maintenance_tech', 'Technician documentation'], ['maintenance_photo', 'Photo/video']], 'maintenance_invoice')}</select>
        <input type="file" name="files" multiple required aria-label="Files"><button class="btn">Upload</button></form>
      ${m.vehicle_id && !['Verified', 'Closed'].includes(m.status) ? html`<details><summary><b>Record the completed work</b> (adds to the vehicle's service history)</summary>
        <form method="post" enctype="multipart/form-data" action="/admin/fleet/${m.vehicle_id}/service" class="stack">${csrfField(req)}<input type="hidden" name="request_id" value="${m.id}">
          <div class="grid-3">${field('Date performed', html`<input type="date" name="performed_date" required value="${today}" max="${today}">`)}${field('Mileage', html`<input name="mileage" inputmode="numeric" maxlength="8" value="${m.vehicle_mileage ?? ''}">`)}${field('Vendor or technician', html`<input name="vendor" maxlength="200" value="${m.vendor || ''}">`)}</div>
          ${field('Work performed', html`<textarea name="work" rows="2" required maxlength="2000"></textarea>`)}
          <div class="grid-3">${field('Parts replaced', html`<input name="parts" maxlength="500">`)}${field('Verification / test result', html`<input name="verification" maxlength="300">`)}${field('Invoice or photos', html`<input type="file" name="files" multiple accept="application/pdf,image/*">`)}</div>
          <label class="check"><input type="checkbox" name="mark_completed" value="1" checked> Mark this request Completed</label>
          <div><button class="btn btn-primary" data-once>Save work record</button></div></form></details>` : ''}
    </section>` : ''}
    <section class="card"><h2>History</h2><ol class="timeline">${events.map((e) => html`<li><div class="small muted">${fmtDateTime(e.at)} · ${e.legal_name ? displayName(e) : 'System'}</div><b>${kindLabel[e.kind] || e.kind}</b>${e.to_status && e.kind !== 'created' ? `: ${e.from_status || ''} → ${e.to_status}` : ''}${e.comment ? html`<div class="pre">${rich(e.comment)}</div>` : ''}</li>`)}</ol>
      ${!['Closed'].includes(m.status) ? html`<form method="post" action="/maintenance/${m.id}/comment" class="row-form">${csrfField(req)}<input name="comment" required maxlength="2000" placeholder="Add a comment" aria-label="Comment"><button class="btn">Comment</button></form>` : ''}</section>`,
  });
});

r.post('/maintenance/:id/comment', login, (req, res, next) => {
  const { db, svc } = req.app.locals;
  let m; try { m = load(req, req.params.id); } catch (e) { return next(e); }
  const c = str(req.body.comment, 2000);
  if (!c) return next(new HttpError(400, 'Write a comment.'));
  addEvent(db, m.id, req.user.id, 'comment', { comment: c });
  db.prepare('UPDATE maintenance_requests SET updated_at = ? WHERE id = ?').run(nowIso(), m.id);
  const to = m.submitted_by === req.user.id ? (m.assigned_to ? [m.assigned_to] : managersFor(req, m.location_id, null)) : [m.submitted_by];
  svc.notify(to.filter((x) => x && x !== req.user.id), { kind: 'fleet', title: `Comment on ${m.number}`, body: c.slice(0, 200), link: `/maintenance/${m.id}` });
  res.redirect(`/maintenance/${m.id}`);
});

r.post('/maintenance/:id/update', perm('maintenance.manage'), (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  let m; try { m = load(req, req.params.id); } catch (e) { return next(e); }
  if (!canManage(req, m)) return next(new HttpError(404, 'Maintenance request not found.'));
  const b = req.body;
  let parts; let labor; try { parts = money(b.parts); labor = money(b.labor); } catch (e) { return next(e); }
  const f = {
    status: STATUSES.includes(b.status) ? b.status : m.status, priority: PRIORITIES.includes(b.priority) ? b.priority : m.priority, assigned_to: Number(b.assigned_to) || null,
    scheduled_date: isYmd(b.scheduled_date) ? b.scheduled_date : null, vendor: str(b.vendor, 200) || null, parts_cents: parts, labor_cents: labor,
  };
  if (f.assigned_to && !db.prepare(`SELECT 1 FROM users u JOIN role_permissions rp ON rp.role_id = u.role_id AND rp.permission = 'maintenance.manage' WHERE u.id = ?`).get(f.assigned_to)) return next(new HttpError(400, 'Choose someone who manages maintenance.'));
  if (f.status === 'Verified' && m.submitted_by === req.user.id && m.assigned_to === req.user.id) { /* allowed: small companies may have one person */ }
  const comment = str(b.comment, 2000) || null;
  const { diff } = require('../audit');
  const ch = diff(m, f, Object.keys(f));
  if (!Object.keys(ch.after).length && !comment) { res.flash('ok', 'No changes.'); return res.redirect(`/maintenance/${m.id}`); }
  const now = nowIso();
  db.transaction(() => {
    if (f.status !== m.status) addEvent(db, m.id, req.user.id, 'status', { from: m.status, to: f.status, comment });
    else if (comment) addEvent(db, m.id, req.user.id, 'note', { comment });
    if (f.assigned_to !== m.assigned_to) addEvent(db, m.id, req.user.id, 'assigned', { comment: f.assigned_to ? displayName(db.prepare('SELECT legal_name, preferred_name FROM users WHERE id = ?').get(f.assigned_to)) : 'Unassigned' });
    if (f.scheduled_date !== m.scheduled_date || f.vendor !== m.vendor) addEvent(db, m.id, req.user.id, 'scheduled', { comment: [f.scheduled_date && `Date ${fmtDate(f.scheduled_date)}`, f.vendor && `Vendor ${f.vendor}`].filter(Boolean).join(' · ') || 'Cleared' });
    if (f.parts_cents !== m.parts_cents || f.labor_cents !== m.labor_cents) addEvent(db, m.id, req.user.id, 'costs', { comment: `Parts ${dollars(f.parts_cents) || '—'} · Labor ${dollars(f.labor_cents) || '—'}` });
    db.prepare(`UPDATE maintenance_requests SET status = ?, priority = ?, assigned_to = ?, scheduled_date = ?, vendor = ?, parts_cents = ?, labor_cents = ?, updated_at = ?,
      completed_at = CASE WHEN ? IN ('Completed','Verified','Closed') THEN COALESCE(completed_at, ?) ELSE NULL END, closed_at = CASE WHEN ? = 'Closed' THEN ? ELSE NULL END WHERE id = ?`)
      .run(f.status, f.priority, f.assigned_to, f.scheduled_date, f.vendor, f.parts_cents, f.labor_cents, now, f.status, now, f.status, now, m.id);
  })();
  audit.log(req, 'maintenance.updated', { entityType: 'maintenance_request', entityId: m.id, before: ch.before, after: ch.after, reason: comment });
  if (f.status !== m.status && m.submitted_by && m.submitted_by !== req.user.id) svc.notify([m.submitted_by], { kind: 'fleet', title: `${m.number} is now ${f.status}`, body: comment, link: `/maintenance/${m.id}` });
  if (f.assigned_to && f.assigned_to !== m.assigned_to && f.assigned_to !== req.user.id) svc.notify([f.assigned_to], { kind: 'fleet', title: `Maintenance assigned to you: ${m.number}`, body: m.description.slice(0, 200), link: `/maintenance/${m.id}` });
  if (m.vehicle_id && m.vehicle_status === 'out_of_service' && ['Completed', 'Verified'].includes(f.status)) res.flash('ok', 'Saved. The vehicle is still OUT OF SERVICE until someone authorized returns it to service from the vehicle record.');
  else res.flash('ok', 'Saved.');
  res.redirect(`/maintenance/${m.id}`);
});

r.post('/maintenance/:id/files', perm('maintenance.manage'), (req, res, next) => {
  const { db, saveUploads } = req.app.locals;
  let m; try { m = load(req, req.params.id); } catch (e) { return next(e); }
  if (!canManage(req, m)) return next(new HttpError(404, 'Maintenance request not found.'));
  const kind = ['maintenance_estimate', 'maintenance_invoice', 'maintenance_tech', 'maintenance_photo'].includes(req.body.kind) ? req.body.kind : 'maintenance_photo';
  req.files = (req.files || []).slice(0, 10);
  const ids = saveUploads(req, kind, 'maintenance_request', m.id);
  if (!ids.length) return next(new HttpError(400, 'Choose a file (PDF, photo, video, Word or Excel).'));
  addEvent(db, m.id, req.user.id, 'file', { comment: `${ids.length} ${kind.replace('maintenance_', '')} file${ids.length > 1 ? 's' : ''}` });
  res.flash('ok', 'Uploaded.');
  res.redirect(`/maintenance/${m.id}`);
});

// ---------- Management queue ----------
r.get('/admin/maintenance', perm('maintenance.manage', 'fleet.view'), (req, res) => {
  const { db, fleet } = req.app.locals;
  const sc = fleet.scope(req.user);
  const st = req.query.status || 'open';
  const w = []; const p = [];
  if (st === 'open') { w.push(`m.status IN (${OPEN.map(() => '?').join(',')})`); p.push(...OPEN); } else if (STATUSES.includes(st)) { w.push('m.status = ?'); p.push(st); }
  if (req.query.mine === '1') { w.push('m.assigned_to = ?'); p.push(req.user.id); }
  if (sc) { w.push(`(m.location_id IN (${sc.map(() => '?').join(',') || 0}) OR m.submitted_by = ?)`); p.push(...sc, req.user.id); }
  const rows = db.prepare(`SELECT m.*, v.unit_number, u.legal_name, u.preferred_name, a.legal_name asg FROM maintenance_requests m LEFT JOIN vehicles v ON v.id = m.vehicle_id
    LEFT JOIN users u ON u.id = m.submitted_by LEFT JOIN users a ON a.id = m.assigned_to ${w.length ? `WHERE ${w.join(' AND ')}` : ''}
    ORDER BY CASE m.priority WHEN 'Critical Safety Issue' THEN 0 WHEN 'High' THEN 1 WHEN 'Moderate' THEN 2 ELSE 3 END, m.id DESC LIMIT 500`).all(...p);
  const today = pacificToday();
  const pm = db.prepare(`SELECT p.*, v.unit_number, v.mileage FROM pm_schedules p JOIN vehicles v ON v.id = p.vehicle_id WHERE p.status = 'active' AND v.status <> 'retired'
    AND ((p.next_date IS NOT NULL AND p.next_date <= ?) OR (p.next_mileage IS NOT NULL AND v.mileage IS NOT NULL AND v.mileage >= p.next_mileage - 500)) ORDER BY p.next_date`).all(new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10))
    .filter((x) => fleet.inScope(req.user, db.prepare('SELECT location_id FROM vehicles WHERE id = ?').get(x.vehicle_id).location_id));
  res.page({
    title: 'Maintenance', wide: true,
    body: html`<p><a href="/admin/fleet">← Fleet</a></p><div class="page-head"><h1>Maintenance</h1><div class="btn-row"><a class="btn" href="/reports/maintenance-requests">Reports</a><a class="btn btn-primary" href="/maintenance/new">New request</a></div></div>
    ${pm.length ? html`<section class="card"><h2>Preventative Maintenance Due Soon or Overdue</h2><ul class="plain">${pm.map((x) => { const od = (x.next_date && x.next_date < today) || (x.next_mileage && x.mileage >= x.next_mileage); return html`<li>${od ? pill('Overdue', 'critical') : pill('Due soon', 'important')} <a href="/admin/fleet/${x.vehicle_id}">Unit ${x.unit_number}</a>: ${x.name} · ${[x.next_date && fmtDate(x.next_date), x.next_mileage && `${x.next_mileage.toLocaleString()} mi (now ${x.mileage !== null ? x.mileage.toLocaleString() : '?'})`].filter(Boolean).join(' or ')}</li>`; })}</ul></section>` : ''}
    <form class="filters" method="get"><select name="status" aria-label="Status">${options([['open', 'Open'], ['all', 'All'], ...STATUSES], st)}</select>
      <label class="check"><input type="checkbox" name="mine" value="1" ${req.query.mine === '1' ? 'checked' : ''}> Assigned to me</label><button class="btn">Filter</button></form>
    ${rows.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Request</th><th>What</th><th>Priority</th><th>Status</th><th>Reported by</th><th>Assigned</th><th>Opened</th></tr></thead><tbody>
    ${rows.map((m) => html`<tr><td><a href="/maintenance/${m.id}">${m.number}</a><div class="muted small">${m.category}</div></td><td>${m.unit_number ? `Unit ${m.unit_number}` : m.subject_text}<div class="small muted">${m.description.slice(0, 80)}</div></td>
      <td>${prioPill(m.priority)}${m.safety_concern ? html` ${pill('Safety', 'critical')}` : ''}</td><td>${pill(m.status)}</td><td>${m.legal_name ? displayName(m) : ''}</td><td>${m.asg || ''}</td><td>${fmtDateTime(m.created_at)}</td></tr>`)}</tbody></table></div>` : empty('Nothing here.')}`,
  });
});

// ---------- Completed service records and preventative maintenance (from the vehicle record) ----------
function advanceSchedule(db, s, date, miles) {
  const nextDate = s.interval_days ? new Date(new Date(`${date}T00:00:00Z`).getTime() + s.interval_days * 864e5).toISOString().slice(0, 10) : null;
  const nextMiles = s.interval_miles && miles !== null ? miles + s.interval_miles : null;
  db.prepare('UPDATE pm_schedules SET last_date = ?, last_mileage = ?, next_date = ?, next_mileage = ?, updated_at = ? WHERE id = ?').run(date, miles, nextDate, nextMiles, nowIso(), s.id);
  return { nextDate, nextMiles };
}

r.post('/admin/fleet/:id/service', perm('maintenance.manage', 'fleet.manage'), (req, res, next) => {
  const { db, fleet, audit, svc, saveUploads } = req.app.locals;
  const v = fleet.get(req.params.id);
  if (!v || !fleet.inScope(req.user, v.location_id)) return next(new HttpError(404, 'Vehicle not found.'));
  const b = req.body;
  const date = str(b.performed_date, 10); const work = str(b.work, 2000);
  if (!isYmd(date) || date > pacificToday() || !work) return next(new HttpError(400, 'Enter the date (not in the future) and the work performed.'));
  let parts; let labor; try { parts = money(b.parts_cost); labor = money(b.labor_cost); } catch (e) { return next(e); }
  const miles = intOr(b.mileage);
  const schedule = Number(b.schedule_id) ? db.prepare("SELECT * FROM pm_schedules WHERE id = ? AND vehicle_id = ? AND status = 'active'").get(Number(b.schedule_id), v.id) : null;
  const request = Number(b.request_id) ? db.prepare('SELECT * FROM maintenance_requests WHERE id = ? AND vehicle_id = ?').get(Number(b.request_id), v.id) : null;
  let nextDate = isYmd(b.next_due_date) ? b.next_due_date : null; let nextMiles = intOr(b.next_due_mileage);
  let id;
  try {
    id = db.transaction(() => {
      if (miles !== null && (v.mileage === null || miles >= v.mileage)) fleet.recordMileage(req, v, miles, 'Service record');
      if (schedule) { const n = advanceSchedule(db, schedule, date, miles); nextDate = nextDate || n.nextDate; nextMiles = nextMiles ?? n.nextMiles; if (b.next_due_date || b.next_due_mileage) db.prepare('UPDATE pm_schedules SET next_date = ?, next_mileage = ? WHERE id = ?').run(nextDate, nextMiles, schedule.id); }
      const newId = Number(db.prepare(`INSERT INTO maintenance_records (number, vehicle_id, request_id, schedule_id, performed_date, mileage, work, parts, vendor, parts_cents, labor_cents, verification, next_due_date, next_due_mileage, recorded_by, recorded_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(svc.nextNumber('maintenance_records', 'SVC-', 5), v.id, request ? request.id : null, schedule ? schedule.id : null, date, miles, work, str(b.parts, 500) || null,
        str(b.vendor, 200) || null, request ? null : parts, request ? null : labor, str(b.verification, 300) || null, nextDate, nextMiles, req.user.id, nowIso()).lastInsertRowid);
      if (request) {
        addEvent(db, request.id, req.user.id, 'record', { comment: work });
        if (b.mark_completed && !['Completed', 'Verified', 'Closed'].includes(request.status)) {
          addEvent(db, request.id, req.user.id, 'status', { from: request.status, to: 'Completed' });
          db.prepare("UPDATE maintenance_requests SET status = 'Completed', completed_at = ?, updated_at = ? WHERE id = ?").run(nowIso(), nowIso(), request.id);
        }
      }
      return newId;
    })();
  } catch (e) { return next(e); }
  req.files = (req.files || []).slice(0, 10);
  saveUploads(req, 'maintenance_invoice', 'maintenance_record', id);
  audit.log(req, 'maintenance.service_recorded', { entityType: 'vehicle', entityId: v.id, after: { record: id, date, work, mileage: miles, schedule: schedule ? schedule.name : null, request: request ? request.number : null, next_due: nextDate } });
  res.flash('ok', v.status === 'out_of_service' ? 'Service recorded. The vehicle is still OUT OF SERVICE until someone authorized returns it to service.' : 'Service recorded.');
  res.redirect(request ? `/maintenance/${request.id}` : `/admin/fleet/${v.id}`);
});

r.post('/admin/fleet/:id/pm', perm('fleet.manage'), (req, res, next) => {
  const { db, fleet, audit } = req.app.locals;
  const v = fleet.get(req.params.id);
  if (!v || !fleet.inScope(req.user, v.location_id)) return next(new HttpError(404, 'Vehicle not found.'));
  const b = req.body;
  const name = str(b.name, 120); const days = intOr(b.interval_days); const miles = intOr(b.interval_miles);
  if (!name || (!days && !miles)) return next(new HttpError(400, 'Name the service and give an interval in days, miles, or both.'));
  const lastDate = isYmd(b.last_date) ? b.last_date : null; const lastMiles = intOr(b.last_mileage);
  const nextDate = days ? new Date(new Date(`${lastDate || pacificToday()}T00:00:00Z`).getTime() + days * 864e5).toISOString().slice(0, 10) : null;
  const nextMiles = miles ? (lastMiles ?? v.mileage ?? 0) + miles : null;
  const id = db.prepare(`INSERT INTO pm_schedules (vehicle_id, name, basis, interval_days, interval_miles, last_date, last_mileage, next_date, next_mileage, responsible_id, created_by, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(v.id, name, str(b.basis, 200) || null, days || null, miles || null, lastDate, lastMiles, nextDate, nextMiles, Number(b.responsible_id) || null, req.user.id, nowIso(), nowIso()).lastInsertRowid;
  audit.log(req, 'maintenance.schedule_created', { entityType: 'vehicle', entityId: v.id, after: { schedule: Number(id), name, interval_days: days, interval_miles: miles, next_date: nextDate, next_mileage: nextMiles } });
  res.flash('ok', 'Schedule added.');
  res.redirect(`/admin/fleet/${v.id}`);
});
r.post('/admin/pm/:id/archive', perm('fleet.manage'), (req, res, next) => {
  const { db, audit, fleet } = req.app.locals;
  const s = db.prepare('SELECT * FROM pm_schedules WHERE id = ?').get(Number(req.params.id));
  if (!s || !fleet.inScope(req.user, fleet.get(s.vehicle_id).location_id)) return next(new HttpError(404, 'Schedule not found.'));
  db.prepare("UPDATE pm_schedules SET status = 'archived', updated_at = ? WHERE id = ?").run(nowIso(), s.id);
  audit.log(req, 'maintenance.schedule_archived', { entityType: 'vehicle', entityId: s.vehicle_id, after: { schedule: s.id, name: s.name } });
  res.flash('ok', 'Schedule stopped. Its history is kept.');
  res.redirect(`/admin/fleet/${s.vehicle_id}`);
});

// ---------- Hourly reminders: preventative maintenance, registration and annual inspection ----------
function fleetReminders(locals, today = pacificToday()) {
  const { db, svc } = locals;
  const s = svc.settings();
  const seen = db.prepare('SELECT 1 FROM expiration_notices WHERE entity_type = ? AND entity_id = ? AND kind = ? AND due_date = ? AND threshold = ?');
  const mark = db.prepare('INSERT OR IGNORE INTO expiration_notices (entity_type, entity_id, kind, due_date, threshold, sent_at) VALUES (?,?,?,?,?,?)');
  const parse = (x) => [...new Set(String(x || '').split(',').map((n) => parseInt(n, 10)).filter(Number.isFinite))].sort((a, b) => b - a);
  const dayT = parse(s.pm_reminder_days); const docT = parse(s.default_reminder_days);
  const mileWindow = parseInt(s.pm_reminder_miles, 10) || 500;
  const daysLeft = (d) => Math.round((new Date(`${d}T00:00:00Z`) - new Date(`${today}T00:00:00Z`)) / 864e5);
  const managers = (v) => (v.maint_owner_id && db.prepare("SELECT 1 FROM users WHERE id = ? AND status = 'active'").get(v.maint_owner_id) ? [v.maint_owner_id] : svc.usersWithPermission('fleet.manage'));
  let sent = 0;
  const send = (type, id, kind, due, t, to, msg) => {
    if (seen.get(type, id, kind, due, t)) return;
    svc.notify(to, msg);
    mark.run(type, id, kind, due, t, nowIso());
    sent++;
  };
  for (const v of db.prepare("SELECT * FROM vehicles WHERE status <> 'retired'").all()) {
    for (const [kind, date, label] of [['registration', v.registration_exp, 'registration'], ['annual_inspection', v.annual_inspection_exp, 'annual inspection']]) {
      if (!date) continue;
      const left = daysLeft(date); const hit = docT.filter((x) => left <= x).pop();
      if (hit === undefined) continue;
      send('vehicle', v.id, kind, date, hit, managers(v), { kind: 'expiration', link: `/admin/fleet/${v.id}`, priority: left < 0 ? 'urgent' : 'normal',
        title: `Unit ${v.unit_number} ${label} ${left < 0 ? `expired ${-left} days ago` : left === 0 ? 'expires today' : `expires in ${left} days`} (${date})` });
      docT.filter((x) => left <= x).forEach((x) => mark.run('vehicle', v.id, kind, date, x, nowIso()));
    }
  }
  for (const p of db.prepare("SELECT p.*, v.unit_number, v.mileage, v.maint_owner_id, v.status vstatus FROM pm_schedules p JOIN vehicles v ON v.id = p.vehicle_id WHERE p.status = 'active' AND v.status <> 'retired'").all()) {
    const to = p.responsible_id ? [p.responsible_id] : managers(p);
    if (p.next_date) {
      const left = daysLeft(p.next_date); const hit = dayT.filter((x) => left <= x).pop();
      if (hit !== undefined) {
        send('pm', p.id, 'date', p.next_date, hit, to, { kind: 'expiration', link: `/admin/fleet/${p.vehicle_id}`, title: `Unit ${p.unit_number}: ${p.name} ${left < 0 ? 'is overdue' : left === 0 ? 'is due today' : `is due in ${left} days`} (${p.next_date})` });
        dayT.filter((x) => left <= x).forEach((x) => mark.run('pm', p.id, 'date', p.next_date, x, nowIso()));
      }
    }
    if (p.next_mileage && p.mileage !== null && p.mileage >= p.next_mileage - mileWindow) {
      const over = p.mileage >= p.next_mileage;
      send('pm', p.id, 'miles', `mi:${p.next_mileage}`, over ? 0 : 1, to, { kind: 'expiration', link: `/admin/fleet/${p.vehicle_id}`, title: `Unit ${p.unit_number}: ${p.name} ${over ? 'is overdue' : 'is due soon'} at ${p.next_mileage.toLocaleString()} mi (now ${p.mileage.toLocaleString()})` });
    }
  }
  return sent;
}

module.exports = Object.assign(r, { createMaintenance, fleetReminders, PRIORITIES, STATUSES, OPEN, CATEGORIES });
