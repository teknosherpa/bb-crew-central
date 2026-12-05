'use strict';
// Moving scope changes and revised estimate authorization (spec Part Four §23).
// Crews document changed circumstances; management reviews, records revised estimates and customer authorization.
// Crew members can never set prices or create estimates. This does not replace legally required documents or signatures.
const express = require('express');
const { rich, html, str, nowIso, fmtDate, fmtDateTime, displayName, randomToken, pacificToday, pacificLocalToUtc, utcToPacificLocal, HttpError } = require('../util');
const { empNo } = require('../util');
const { csrfField, options, field, empty, pill, confirmAttr } = require('../ui');
const ops = require('../ops');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const perm = (...p) => (req, res, next) => req.app.locals.auth.requirePerm(...p)(req, res, next);

const REASONS = ['Additional household goods', 'Additional rooms', 'Additional storage areas', 'Additional stops', 'Unexpected packing requirements', 'Unexpected disassembly', 'Unexpected reassembly',
  'Difficult access conditions', 'Excessive walking distances', 'Additional stairs', 'Elevator restrictions', 'Heavy or specialty items', 'Customer-requested additional services',
  'Significant increase in estimated labor hours', 'Other circumstances affecting the original estimate'];
const STATUSES = ['Scope Change Identified', 'Management Notified', 'Awaiting Review', 'Revised Estimate Required', 'Awaiting Customer Authorization', 'Authorized to Proceed', 'Resolved'];
const OPEN = STATUSES.slice(0, 5);
const AUTH_METHODS = ['Signed revised estimate', 'Written authorization recorded in SmartMoving', 'Other written authorization'];
const DOC_LABELS = ['Signed revised estimate', 'Customer authorization', 'Original estimate', 'SmartMoving reference', 'Management approval', 'Photo', 'Other'];
const TONE = { 'Scope Change Identified': 'important', 'Management Notified': 'important', 'Awaiting Review': 'important', 'Revised Estimate Required': 'critical', 'Awaiting Customer Authorization': 'critical', 'Authorized to Proceed': 'ok', Resolved: 'muted' };
const spill = (s) => pill(s, TONE[s] || '');
const STEPS = ['Identify and document the changed circumstances.', 'Notify the office or designated manager immediately (submitting this report does that).', 'Pause the affected additional work when company policy or the regulations require it.',
  'Explain the changed circumstances to the customer professionally. Do not quote prices.', 'Wait for management review.', 'Management prepares the revised estimate through the authorized estimating process.',
  'Management obtains the customer’s required authorization before affected additional services go ahead.', 'Resume the affected work only when told it is authorized.'];
const money = (c) => (c === null || c === undefined ? '' : `$${(c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const thresholds = (settings) => ({ limit: Number(settings().scope_threshold_pct) || 125, warn: Number(settings().scope_warning_pct) || 110 });

// Projected percentage of the original estimate: revised vs original charges when management has both, else hours.
function projection(s) {
  if (s.revised_est_cents && s.original_est_cents) return Math.round((s.revised_est_cents / s.original_est_cents) * 1000) / 10;
  if (s.original_est_hours && (s.elapsed_hours !== null || s.add_labor_hours !== null)) return Math.round((((s.elapsed_hours || 0) + (s.add_labor_hours || 0)) / s.original_est_hours) * 1000) / 10;
  return null;
}
const alertFor = (pct, t) => (pct === null ? null : pct >= t.limit ? `At or above ${t.limit}% of the original estimate` : pct >= t.warn ? `Approaching ${t.limit}% of the original estimate` : null);

function canManage(req, s) {
  if (!req.user.permissions.has('scope.manage')) return false;
  const scope = ops.scopeOf(req.app.locals.db, req.user);
  return scope === null || (s.location_id && scope.includes(s.location_id)) || ops.userLocs(req.app.locals.db, s.reported_by).some((l) => scope.includes(l));
}
function load(req, id) {
  const { db } = req.app.locals;
  const s = db.prepare(`SELECT s.*, j.number job_number, j.job_date, j.location_id, j.job_type, u.legal_name, u.preferred_name, u.employee_number,
      ld.legal_name ld_legal_name, ld.preferred_name ld_preferred_name, ap.legal_name ap_legal_name, ap.preferred_name ap_preferred_name
    FROM scope_changes s LEFT JOIN jobs j ON j.id = s.job_id JOIN users u ON u.id = s.reported_by LEFT JOIN users ld ON ld.id = s.lead_id LEFT JOIN users ap ON ap.id = s.approver_id WHERE s.id = ?`).get(Number(id));
  if (!s) throw new HttpError(404, 'Scope change not found.');
  const crew = s.job_id && require('./jobs').isAssigned(db, s.job_id, req.user.id);
  if (!(s.reported_by === req.user.id || crew || canManage(req, s))) throw new HttpError(404, 'Scope change not found.');
  return s;
}
function event(db, id, actor, kind, { from = null, to = null, comment = null } = {}) {
  db.prepare('INSERT INTO scope_events (scope_id, actor_id, at, kind, from_status, to_status, comment) VALUES (?,?,?,?,?,?,?)').run(id, actor, nowIso(), kind, from, to, comment);
}
const stepsBox = (req) => {
  const custom = String(req.app.locals.settings().scope_instructions || '').trim();
  return html`<section class="card scope-steps"><h2>What to Do</h2><ol>${STEPS.map((x) => html`<li>${x}</li>`)}</ol>${custom ? html`<div class="pre small">${rich(custom)}</div>` : ''}
    <p class="small muted">Crew members never change prices or write estimates. This report does not replace legally required transportation documents, customer signatures or estimating procedures.</p></section>`;
};

// ================= Crew =================
r.get('/scope-changes', login, (req, res) => {
  const { db } = req.app.locals;
  const rows = db.prepare(`SELECT s.* FROM scope_changes s WHERE s.reported_by = ? OR s.lead_id = ? OR s.job_id IN (SELECT job_id FROM job_crew WHERE user_id = ? AND removed_at IS NULL) ORDER BY s.id DESC LIMIT 100`).all(req.user.id, req.user.id, req.user.id);
  res.page({
    title: 'Scope Changes',
    body: html`<div class="page-head"><h1>Scope Changes</h1><div class="btn-row"><a class="btn btn-danger" href="/scope-changes/new">Report scope change</a>${req.user.permissions.has('scope.manage') ? html`<a class="btn" href="/admin/scope-changes">All scope changes</a>` : ''}</div></div>
    <section class="card">${rows.length ? html`<ul class="list">${rows.map((s) => html`<li><a href="/scope-changes/${s.id}"><b>${s.number}</b> · ${s.job_ref || ''} ${s.customer_name || ''} · ${fmtDateTime(s.identified_at)}</a> ${spill(s.status)}</li>`)}</ul>` : empty('No scope changes on your jobs.')}</section>`,
  });
});

r.get('/scope-changes/new', login, (req, res) => {
  const { db } = req.app.locals;
  const t = thresholds(req.app.locals.settings);
  const jobs = db.prepare(`SELECT j.* FROM jobs j JOIN job_crew c ON c.job_id = j.id AND c.removed_at IS NULL WHERE c.user_id = ? AND j.status = 'scheduled' AND j.job_date BETWEEN ? AND ? ORDER BY j.job_date DESC`)
    .all(req.user.id, ops.addDays(pacificToday(), -3), ops.addDays(pacificToday(), 1));
  const pre = Number(req.query.job) || (jobs[0] && jobs[0].id) || null;
  const pj = pre && db.prepare('SELECT * FROM jobs WHERE id = ?').get(pre);
  if (pj && !jobs.some((j) => j.id === pj.id) && require('./jobs').manages(req, pj)) jobs.unshift(pj);
  const j = jobs.find((x) => x.id === pre) || null;
  res.page({
    title: 'Report Scope Change',
    body: html`<p><a href="/scope-changes">← Scope changes</a></p><h1>Report a Scope Change</h1>${stepsBox(req)}
    <form method="post" action="/scope-changes" enctype="multipart/form-data" class="card stack form-fill" data-autosave="scope-new">${csrfField(req)}<input type="hidden" name="client_token" value="${randomToken(18)}">
      ${field('Job', html`<select name="job_id">${options(jobs.map((x) => [x.id, `${fmtDate(x.job_date)} · ${x.job_type} · ${x.number}${x.job_ref ? ` (${x.job_ref})` : ''}`]), pre, { blank: 'Not listed' })}</select>`)}
      <div class="grid-2" data-show-field="job_id" data-show-value="">${field('Job reference', html`<input name="job_ref" maxlength="60">`)}${field('Customer name', html`<input name="customer_name" maxlength="120">`)}</div>
      ${j && (j.original_est_hours || j.original_est_cents) ? html`<div class="notice info small">Original estimate on file: ${j.original_est_hours ? `${j.original_est_hours} hours` : ''}${j.original_est_hours && j.original_est_cents ? ' · ' : ''}${money(j.original_est_cents)}${j.estimate_type ? ` (${j.estimate_type})` : ''}. Alert levels: ${t.warn}% and ${t.limit}%.</div>`
        : field('Original estimated hours (from the paperwork, if known)', html`<input name="original_est_hours" inputmode="decimal" maxlength="6">`)}
      <fieldset class="plain"><legend class="lbl">What changed? (choose all that apply)</legend><div class="check-grid">${REASONS.map((x) => html`<label class="check"><input type="checkbox" name="reasons" value="${x}"> ${x}</label>`)}</div></fieldset>
      ${field('Describe the changed circumstances', html`<textarea data-rich name="description" rows="4" required maxlength="4000"></textarea>`, 'Facts only. Do not discuss price with the customer.')}
      <div class="grid-3">${field('Hours on the job so far', html`<input name="elapsed_hours" inputmode="decimal" maxlength="6">`)}${field('Extra labor hours expected', html`<input name="add_labor_hours" inputmode="decimal" maxlength="6">`)}
        ${field('Extra materials expected', html`<input name="add_materials" maxlength="300" placeholder="e.g. 20 large boxes">`)}</div>
      <label class="check big"><input type="checkbox" name="work_paused" value="1"> The affected additional work is paused until authorized</label>
      ${field('Photos', html`<input type="file" name="files" accept="image/*,video/mp4,video/quicktime" multiple>`)}
      <button class="btn btn-danger btn-lg" data-once>Report scope change and notify management</button></form>`,
  });
});

r.post('/scope-changes', login, (req, res, next) => {
  const { db, svc, audit, saveUploads, settings } = req.app.locals;
  const b = req.body;
  const token = str(b.client_token, 40) || null;
  const dup = token && db.prepare('SELECT id FROM scope_changes WHERE client_token = ?').get(token);
  if (dup) return res.redirect(`/scope-changes/${dup.id}?done=1`);
  const job = Number(b.job_id) ? db.prepare('SELECT * FROM jobs WHERE id = ?').get(Number(b.job_id)) : null;
  if (b.job_id && Number(b.job_id) && (!job || !(require('./jobs').isAssigned(db, job.id, req.user.id) || require('./jobs').manages(req, job)))) return next(new HttpError(400, 'Choose one of your jobs.'));
  const description = str(b.description, 4000);
  if (!description) return next(new HttpError(400, 'Describe what changed.'));
  if (!job && !str(b.job_ref, 60) && !str(b.customer_name, 120)) return next(new HttpError(400, 'Choose the job, or give the job reference or customer name.'));
  const reasons = [].concat(b.reasons || []).filter((x) => REASONS.includes(x));
  const lead = job && db.prepare("SELECT user_id FROM job_crew WHERE job_id = ? AND role = 'lead' AND removed_at IS NULL").get(job.id);
  const t = thresholds(settings);
  const s = { original_est_hours: job && job.original_est_hours !== null ? job.original_est_hours : ops.num(b.original_est_hours, 500), original_est_cents: job ? job.original_est_cents : null,
    elapsed_hours: ops.num(b.elapsed_hours, 500), add_labor_hours: ops.num(b.add_labor_hours, 500), revised_est_cents: null };
  const pct = projection(s); const alert = alertFor(pct, t);
  const now = nowIso();
  const id = db.transaction(() => {
    const sid = Number(db.prepare(`INSERT INTO scope_changes (number, job_id, job_ref, customer_name, reported_by, lead_id, reasons_json, description, original_est_hours, original_est_cents, estimate_type, original_estimate_ref,
      elapsed_hours, add_labor_hours, add_materials, work_paused, projected_pct, threshold_pct, alert, status, identified_at, notified_at, client_token, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'Management Notified',?,?,?,?,?)`)
      .run(svc.nextNumber('scope_changes', 'SC-', 5), job ? job.id : null, job ? job.job_ref : str(b.job_ref, 60) || null, job ? job.customer_name : str(b.customer_name, 120) || null, req.user.id, lead ? lead.user_id : req.user.id,
        JSON.stringify(reasons), description, s.original_est_hours, s.original_est_cents, job ? job.estimate_type : null, job ? job.original_estimate_ref : null, s.elapsed_hours, s.add_labor_hours, str(b.add_materials, 300) || null,
        b.work_paused ? 1 : 0, pct, t.limit, alert, now, now, token, now, now).lastInsertRowid);
    event(db, sid, req.user.id, 'identified', { to: 'Scope Change Identified', comment: reasons.join(', ') || null });
    event(db, sid, null, 'management notified', { from: 'Scope Change Identified', to: 'Management Notified', comment: 'Notified automatically when the report was submitted' });
    if (b.work_paused) event(db, sid, req.user.id, 'work paused');
    if (alert) event(db, sid, null, 'threshold alert', { comment: `${alert} (projected ${pct}%)` });
    return sid;
  })();
  req.files = (req.files || []).slice(0, 15);
  saveUploads(req, 'scope_photo', 'scope_change', id).forEach((x) => ops.label(db, x, 'Photo'));
  audit.log(req, 'scope.reported', { entityType: 'scope_change', entityId: id, after: { job: job ? job.number : null, reasons, projected_pct: pct, alert } });
  const loc = job ? job.location_id : (db.prepare('SELECT primary_location_id l FROM users WHERE id = ?').get(req.user.id) || {}).l;
  const to = new Set([...ops.usersFor(db, 'scope.manage', loc, req.user.id), ...(job ? ops.usersFor(db, 'schedule.manage', loc, req.user.id) : [])]);
  svc.notify([...to], { kind: 'scope', priority: 'urgent', link: `/scope-changes/${id}`, title: `SCOPE CHANGE${alert ? ` (${alert.toLowerCase()})` : ''}: ${job ? `${job.number} ${job.customer_name || ''}` : str(b.customer_name, 120) || str(b.job_ref, 60)}`,
    body: `${displayName(req.user)}: ${description.slice(0, 200)}` });
  res.flash('ok', 'Reported. Management has been notified. Keep affected additional work paused until you are told it is authorized.');
  res.redirect(`/scope-changes/${id}?done=1`);
});

r.get('/scope-changes/:id', login, (req, res, next) => {
  const { db, settings } = req.app.locals;
  if (!/^\d+$/.test(req.params.id)) return next('route');
  let s; try { s = load(req, req.params.id); } catch (e) { return next(e); }
  const mgr = canManage(req, s); const t = thresholds(settings);
  const events = db.prepare('SELECT e.*, u.legal_name, u.preferred_name FROM scope_events e LEFT JOIN users u ON u.id = e.actor_id WHERE e.scope_id = ? ORDER BY e.id').all(s.id);
  const files = ops.filesFor(db, 'scope_change', s.id);
  const canResume = s.status === 'Authorized to Proceed' && !s.resumed_at && (mgr || s.reported_by === req.user.id || s.lead_id === req.user.id);
  const reasons = JSON.parse(s.reasons_json);
  const local = (iso) => (iso ? utcToPacificLocal(iso) : '');
  const row = (l, v) => (v || v === 0 ? html`<dt>${l}</dt><dd>${v}</dd>` : '');
  res.page({
    title: s.number, wide: mgr,
    body: html`<p><a href="${mgr ? '/admin/scope-changes' : '/scope-changes'}">← Scope changes</a></p>${req.query.done ? html`<div data-clear-draft="scope-new"></div>` : ''}
    <div class="page-head"><div><div class="muted small">${s.number}</div><h1>Scope Change${s.job_number ? `: ${s.job_number}` : ''}</h1>${spill(s.status)}${s.alert ? html` ${pill(s.alert, s.projected_pct >= t.limit ? 'critical' : 'important')}` : ''}</div>
      <div class="btn-row">${mgr ? html`<a class="btn" href="/reports/scope-timeline/download?format=pdf&scope=${s.id}">PDF timeline</a><a class="btn btn-primary" href="/scope-changes/${s.id}/file">Download complete scope change file</a>` : ''}</div></div>
    ${OPEN.includes(s.status) && !mgr ? html`<div class="notice warn"><b>Waiting for management.</b> Keep the affected additional work paused until this shows "Authorized to Proceed".</div>` : ''}
    ${s.status === 'Authorized to Proceed' ? html`<div class="notice ok"><b>Authorized to proceed</b> ${s.customer_auth_at ? `(customer authorization ${fmtDateTime(s.customer_auth_at)})` : ''}.</div>` : ''}
    ${canResume ? html`<form method="post" action="/scope-changes/${s.id}/resume" class="row-form card">${csrfField(req)}<span>Record when the affected work resumed:</span><input type="datetime-local" name="at" value="${local(nowIso())}" aria-label="Resumed at"><button class="btn btn-primary">Work resumed</button></form>` : ''}
    <div class="cols"><section class="card"><h2>Report</h2><dl class="kv">${row('Job', s.job_number ? html`<a href="/jobs/${s.job_id}">${s.job_number}</a> · ${fmtDate(s.job_date)} · ${s.job_type}` : '')}${row('Job reference', s.job_ref)}${row('Customer', s.customer_name)}
        ${row('Crew lead', s.ld_legal_name ? displayName({ legal_name: s.ld_legal_name, preferred_name: s.ld_preferred_name }) : '')}${row('Reported by', `${displayName(s)}${empNo(s.employee_number, ' [', ']')}`)}${row('What changed', reasons.join(', '))}
        <dt>Description</dt><dd class="pre">${rich(s.description)}</dd>${row('Hours so far', s.elapsed_hours)}${row('Extra labor expected', s.add_labor_hours !== null ? `${s.add_labor_hours} hours` : '')}${row('Extra materials', s.add_materials)}
        ${row('Affected work paused', s.work_paused ? 'Yes' : 'No')}</dl></section>
      <section class="card"><h2>Estimate and Authorization</h2><dl class="kv">${row('Original estimate', [s.original_estimate_ref, s.estimate_type].filter(Boolean).join(' · '))}${row('Original hours', s.original_est_hours)}${mgr ? row('Original charges', money(s.original_est_cents)) : ''}
        ${row('Projected', s.projected_pct !== null ? `${s.projected_pct}% of original (alert at ${t.warn}%, limit ${s.threshold_pct || t.limit}%)` : '')}${row('Revised estimate', s.revised_estimate_ref)}${mgr ? row('Revised charges', money(s.revised_est_cents)) : ''}
        ${row('Management notified', fmtDateTime(s.notified_at))}${row('Management review', fmtDateTime(s.reviewed_at))}${row('Management approval', s.approved_at ? `${fmtDateTime(s.approved_at)} · ${displayName({ legal_name: s.ap_legal_name, preferred_name: s.ap_preferred_name })}` : '')}
        ${row('Customer authorization', s.customer_auth_at ? `${fmtDateTime(s.customer_auth_at)} · ${s.customer_auth_method || ''}` : '')}${row('Work resumed', fmtDateTime(s.resumed_at))}${row('Resolved', s.resolved_at ? `${fmtDateTime(s.resolved_at)}${s.resolution ? ` · ${s.resolution}` : ''}` : '')}</dl>
        <p class="small muted">Whether a threshold applies depends on the estimate type and current Washington moving rules. Management decides; the app only alerts.</p></section></div>
    ${mgr ? html`<section class="card"><h2>Management Review</h2><form method="post" action="/scope-changes/${s.id}/update" class="stack">${csrfField(req)}
      <div class="grid-3">${field('Status', html`<select name="status">${options(STATUSES, s.status)}</select>`)}${field('Original estimate reference', html`<input name="original_estimate_ref" maxlength="60" value="${s.original_estimate_ref || ''}">`)}
        ${field('Estimate type', html`<input name="estimate_type" maxlength="60" value="${s.estimate_type || ''}">`)}</div>
      <div class="grid-3">${field('Original charges ($)', html`<input name="original_est" inputmode="decimal" value="${s.original_est_cents !== null ? (s.original_est_cents / 100).toFixed(2) : ''}">`)}${field('Original hours', html`<input name="original_est_hours" inputmode="decimal" value="${s.original_est_hours ?? ''}">`)}
        ${field('Revised estimate reference', html`<input name="revised_estimate_ref" maxlength="60" value="${s.revised_estimate_ref || ''}">`, 'Or upload the signed revised estimate below.')}</div>
      <div class="grid-3">${field('Revised charges ($)', html`<input name="revised_est" inputmode="decimal" value="${s.revised_est_cents !== null ? (s.revised_est_cents / 100).toFixed(2) : ''}">`)}
        ${field('Customer authorization (date and time)', html`<input type="datetime-local" name="customer_auth_at" value="${local(s.customer_auth_at)}">`)}${field('How the customer authorized', html`<select name="customer_auth_method">${options(AUTH_METHODS, s.customer_auth_method, { blank: 'Not yet' })}</select>`)}</div>
      ${field('Note for the history', html`<input name="note" maxlength="500">`, 'Required when marking Resolved.')}
      <div><button class="btn btn-primary" ${confirmAttr('Save? Each change is recorded in the permanent history.')}>Save</button></div></form></section>` : ''}
    <section class="card"><h2>Photos and Documents</h2>${files.length ? html`<ul class="plain">${files.map((f) => html`<li><a href="/files/${f.id}" target="_blank" rel="noopener">${f.original_name}</a> · ${f.label || ''} · ${fmtDateTime(f.uploaded_at)}</li>`)}</ul>` : empty('None.')}
      <form method="post" action="/scope-changes/${s.id}/files" enctype="multipart/form-data" class="row-form">${csrfField(req)}${mgr ? html`<select name="label" aria-label="Document type">${options(DOC_LABELS, 'Signed revised estimate')}</select>` : ''}<input type="file" name="files" multiple required><button class="btn btn-sm">Upload</button></form></section>
    <section class="card"><h2>Sequence of Events</h2><ul class="timeline">${events.map((e) => html`<li><span class="muted small">${fmtDateTime(e.at)} · ${e.legal_name ? displayName(e) : 'System'}</span><div><b>${e.kind}</b>${e.to_status && e.to_status !== e.from_status ? ` → ${e.to_status}` : ''} ${e.comment || ''}</div></li>`)}</ul></section>`,
  });
});

r.post('/scope-changes/:id/update', perm('scope.manage'), (req, res, next) => {
  const { db, svc, audit, settings } = req.app.locals;
  let s; try { s = load(req, req.params.id); if (!canManage(req, s)) throw new HttpError(403, 'Not allowed.'); } catch (e) { return next(e); }
  const b = req.body; const now = nowIso();
  const to = STATUSES.includes(b.status) ? b.status : s.status; const note = str(b.note, 500) || null;
  const cents = (v) => { const n = ops.num(v, 10000000); return n === null ? null : Math.round(n * 100); };
  let authAt = null;
  if (b.customer_auth_at && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(b.customer_auth_at)) { authAt = pacificLocalToUtc(b.customer_auth_at); if (authAt > now) return next(new HttpError(400, 'The authorization time can’t be in the future.')); }
  const f = { original_estimate_ref: str(b.original_estimate_ref, 60) || null, estimate_type: str(b.estimate_type, 60) || null, original_est_cents: cents(b.original_est), original_est_hours: ops.num(b.original_est_hours, 500),
    revised_estimate_ref: str(b.revised_estimate_ref, 60) || null, revised_est_cents: cents(b.revised_est), customer_auth_at: authAt, customer_auth_method: AUTH_METHODS.includes(b.customer_auth_method) ? b.customer_auth_method : null };
  // Only fields present in the submitted form change; anything not sent keeps its current value.
  const SRC = { original_est_cents: 'original_est', revised_est_cents: 'revised_est' };
  for (const k of Object.keys(f)) if (b[SRC[k] || k] === undefined) f[k] = s[k];
  const estimateFiles = ops.filesFor(db, 'scope_change', s.id).filter((x) => ['Signed revised estimate', 'Customer authorization'].includes(x.label));
  const everRequired = s.status === 'Revised Estimate Required' || to === 'Revised Estimate Required' || db.prepare("SELECT 1 FROM scope_events WHERE scope_id = ? AND to_status = 'Revised Estimate Required'").get(s.id) || db.prepare("SELECT 1 FROM scope_events WHERE scope_id = ? AND to_status = 'Awaiting Customer Authorization'").get(s.id);
  if (to === 'Authorized to Proceed' && s.status !== to) {
    if (!f.customer_auth_at || !f.customer_auth_method) return next(new HttpError(400, 'Record when and how the customer authorized before marking Authorized to Proceed.'));
    if (everRequired && !f.revised_estimate_ref && !estimateFiles.length) return next(new HttpError(400, 'A revised estimate was required. Enter its reference or upload the signed revised estimate first.'));
  }
  if (to === 'Resolved' && s.status !== to && !note) return next(new HttpError(400, 'Add a note explaining how it was resolved.'));
  const t = thresholds(settings);
  const merged = { ...s, ...f };
  const pct = projection(merged); const alert = alertFor(pct, t);
  const LBL = { original_estimate_ref: 'Original estimate ref', estimate_type: 'Estimate type', original_est_cents: 'Original charges', original_est_hours: 'Original hours', revised_estimate_ref: 'Revised estimate ref', revised_est_cents: 'Revised charges', customer_auth_at: 'Customer authorization', customer_auth_method: 'Authorization method' };
  const show = (k, v) => (v === null ? '—' : k.endsWith('_cents') ? money(v) : k === 'customer_auth_at' ? fmtDateTime(v) : String(v));
  const changed = Object.keys(f).filter((k) => (f[k] ?? null) !== (s[k] ?? null));
  if (!changed.length && to === s.status && !note) { res.flash('ok', 'No changes.'); return res.redirect(`/scope-changes/${s.id}`); }
  db.transaction(() => {
    const extra = {};
    if (to !== s.status) {
      if (!s.reviewed_at && to !== 'Scope Change Identified' && to !== 'Management Notified') extra.reviewed_at = now;
      if (['Revised Estimate Required', 'Awaiting Customer Authorization', 'Authorized to Proceed'].includes(to) && !s.approved_at) { extra.approved_at = now; extra.approver_id = req.user.id; }
      if (to === 'Authorized to Proceed') { extra.approved_at = extra.approved_at || s.approved_at || now; extra.approver_id = req.user.id; }
      if (to === 'Resolved') { extra.resolved_at = now; extra.resolution = note; }
    }
    const all = { ...f, ...extra, status: to, projected_pct: pct, alert, updated_at: now };
    db.prepare(`UPDATE scope_changes SET ${Object.keys(all).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(all), s.id);
    if (changed.length) event(db, s.id, req.user.id, 'details updated', { comment: changed.map((k) => `${LBL[k]}: ${show(k, s[k])} → ${show(k, f[k])}`).join('; ') });
    if (to !== s.status) event(db, s.id, req.user.id, to === 'Authorized to Proceed' ? 'approved and authorized' : 'status', { from: s.status, to, comment: note });
    else if (note) event(db, s.id, req.user.id, 'note', { comment: note });
    if (alert && alert !== s.alert) event(db, s.id, null, 'threshold alert', { comment: `${alert} (projected ${pct}%)` });
  })();
  audit.log(req, 'scope.updated', { entityType: 'scope_change', entityId: s.id, before: { status: s.status }, after: { status: to, fields: changed }, reason: note });
  if (to !== s.status) {
    const crew = s.job_id ? require('./jobs').crewOf(db, s.job_id).map((c) => c.user_id) : [];
    svc.notify([...new Set([s.reported_by, s.lead_id, ...crew])].filter((x) => x && x !== req.user.id), { kind: 'scope', priority: to === 'Authorized to Proceed' ? 'urgent' : 'normal', link: `/scope-changes/${s.id}`,
      title: to === 'Authorized to Proceed' ? `Authorized to proceed: ${s.number}` : `Scope change ${s.number}: ${to}`, body: to === 'Authorized to Proceed' ? 'The affected additional work may resume. Record when it resumes.' : note });
  }
  res.flash('ok', 'Saved.');
  res.redirect(`/scope-changes/${s.id}`);
});
r.post('/scope-changes/:id/resume', login, (req, res, next) => {
  const { db, audit } = req.app.locals;
  let s; try { s = load(req, req.params.id); } catch (e) { return next(e); }
  if (s.status !== 'Authorized to Proceed' || s.resumed_at || !(canManage(req, s) || s.reported_by === req.user.id || s.lead_id === req.user.id)) return next(new HttpError(400, 'Work can be marked resumed only after it is authorized.'));
  let at = nowIso();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(String(req.body.at || ''))) at = pacificLocalToUtc(req.body.at);
  if (at > nowIso() || (s.customer_auth_at && at < s.customer_auth_at)) return next(new HttpError(400, 'The resume time must be after the customer authorization and not in the future.'));
  db.prepare('UPDATE scope_changes SET resumed_at = ?, updated_at = ? WHERE id = ?').run(at, nowIso(), s.id);
  event(db, s.id, req.user.id, 'work resumed', { comment: `Resumed at ${fmtDateTime(at)}` });
  audit.log(req, 'scope.work_resumed', { entityType: 'scope_change', entityId: s.id, after: { resumed_at: at } });
  res.flash('ok', 'Recorded.');
  res.redirect(`/scope-changes/${s.id}`);
});
r.post('/scope-changes/:id/files', login, (req, res, next) => {
  const { db, saveUploads } = req.app.locals;
  let s; try { s = load(req, req.params.id); } catch (e) { return next(e); }
  const mgr = canManage(req, s);
  const lbl = mgr && DOC_LABELS.includes(req.body.label) ? req.body.label : 'Photo';
  req.files = (req.files || []).slice(0, 15);
  const ids = saveUploads(req, mgr && lbl !== 'Photo' ? 'scope_document' : 'scope_photo', 'scope_change', s.id);
  if (!ids.length) return next(new HttpError(400, 'Choose a file.'));
  ids.forEach((x) => ops.label(db, x, lbl));
  event(db, s.id, req.user.id, 'document added', { comment: `${ids.length} × ${lbl}` });
  res.flash('ok', 'Uploaded.');
  res.redirect(`/scope-changes/${s.id}`);
});

r.get('/scope-changes/:id/file', perm('scope.manage'), async (req, res, next) => {
  const { db } = req.app.locals;
  let s; try { s = load(req, req.params.id); if (!canManage(req, s)) throw new HttpError(404, 'Scope change not found.'); } catch (e) { return next(e); }
  const purpose = str(req.query.purpose, 200);
  if (!purpose) {
    return res.page({ title: `Scope change file ${s.number}`, body: html`<p><a href="/scope-changes/${s.id}">← ${s.number}</a></p><h1>Download Complete Scope Change File: ${s.number}</h1>
      <p class="muted">A ZIP with the report, the full sequence of events (identified, management notified, approval, customer authorization, work resumed), threshold alerts, revised estimates, authorization documents and photos.</p>
      <form method="get" class="card stack">${field('Purpose (recorded in the audit log)', html`<input name="purpose" required maxlength="200" placeholder="e.g. customer dispute, UTC audit">`)}<div><button class="btn btn-primary btn-lg">Download ZIP</button></div></form>` });
  }
  try {
    const reports = [['Scope change report', 'scope-changes', { scope: s.id }], ['Sequence of events and threshold alerts', 'scope-timeline', { scope: s.id }]];
    const files = ops.filesFor(db, 'scope_change', s.id).map((row) => ({ folder: ops.safeName(row.label || 'Files'), row }));
    const number = ops.recordPackage(req, { prefix: 'SCF', key: 'scope.file', title: `Scope change file ${s.number}`, f: { scope: s.id }, count: reports.length + files.length, purpose, entityType: 'scope_change', entityId: s.id });
    await ops.sendRecordZip(req, res, { number, filename: `BackBreakersNW_ScopeChange_${s.number}_${number}.zip`, heading: 'Complete scope change file', lines: [`Scope change: ${s.number}${s.job_number ? `, job ${s.job_number}` : ''}${s.job_ref ? ` (${s.job_ref})` : ''}`, `Purpose: ${purpose}`], reports, files });
  } catch (e) { next(e); }
});

r.get('/admin/scope-changes', perm('scope.manage'), (req, res) => {
  const { db } = req.app.locals;
  const all = req.query.status === 'all';
  const rows = db.prepare(`SELECT s.*, j.number job_number, j.location_id, u.legal_name, u.preferred_name FROM scope_changes s LEFT JOIN jobs j ON j.id = s.job_id JOIN users u ON u.id = s.reported_by
    ${all ? '' : `WHERE s.status IN (${OPEN.map(() => '?').join(',')})`} ORDER BY s.id DESC LIMIT 500`).all(...(all ? [] : OPEN)).filter((s) => canManage(req, s));
  res.page({
    title: 'Scope Changes', wide: true,
    body: html`<div class="page-head"><h1>Scope Changes</h1><div class="btn-row"><a class="btn" href="?status=${all ? '' : 'all'}">${all ? 'Open only' : 'Show all'}</a><a class="btn" href="/reports/scope-outstanding">Reports</a></div></div>
    ${rows.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Report</th><th>Job</th><th>Customer</th><th>Identified</th><th>Reported by</th><th>Alert</th><th>Status</th></tr></thead><tbody>
      ${rows.map((s) => html`<tr><td><a href="/scope-changes/${s.id}">${s.number}</a></td><td>${s.job_number || s.job_ref || ''}</td><td>${s.customer_name || ''}</td><td>${fmtDateTime(s.identified_at)}</td><td>${displayName(s)}</td><td>${s.alert || ''}</td><td>${spill(s.status)}</td></tr>`)}</tbody></table></div>` : empty('No open scope changes.')}`,
  });
});

module.exports = Object.assign(r, { STATUSES, OPEN, REASONS, canManage, projection, money, load });
