'use strict';
// Notification and approval center: employee requests and approvals (e.g. forms that need sign-off).
const express = require('express');
const { rich, html, str, nowIso, fmtDateTime, displayName, HttpError } = require('../util');
const { csrfField, options, field, statusPill, empty, pill } = require('../ui');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const review = (req, res, next) => req.app.locals.auth.requirePerm('requests.review')(req, res, next);

const STATUSES = ['Submitted', 'Pending Review', 'Approved', 'Denied', 'Assigned', 'In Progress', 'Awaiting Information', 'Resolved', 'Closed'];
const OPEN = ['Submitted', 'Pending Review', 'Assigned', 'In Progress', 'Awaiting Information'];
const PRIORITIES = ['Routine', 'Important', 'Urgent'];
const CATEGORIES = ['General Request', 'Equipment or Supplies', 'Schedule Question', 'Safety Concern', 'Facility or Vehicle Issue', 'Personnel Question', 'Other'];

// Who can see a request: the person who submitted it; reviewers with company-wide employee access;
// other reviewers (Managers / Crew Leads) only when it is assigned to them or comes from one of their locations.
function userLocations(db, userId) {
  return db.prepare('SELECT primary_location_id id FROM users WHERE id = ? UNION SELECT location_id FROM user_locations WHERE user_id = ?').all(userId, userId).map((x) => x.id).filter(Boolean);
}
function canSeeRequest(req, rq) {
  if (!rq || !req.user) return false;
  const u = req.user;
  if (rq.submitted_by === u.id) return true;
  if (!u.permissions.has('requests.review')) return false;
  if (u.permissions.has('employees.view')) return true;
  return rq.assigned_to === u.id || (rq.location_id && userLocations(req.app.locals.db, u.id).includes(rq.location_id));
}
function canAct(req, rq) {
  return req.user.permissions.has('requests.review') && rq.submitted_by !== req.user.id && canSeeRequest(req, rq);
}
function reviewersFor(db, locationId, excludeId) {
  return db.prepare(`SELECT DISTINCT u.id FROM users u JOIN role_permissions rp ON rp.role_id = u.role_id AND rp.permission = 'requests.review'
    WHERE u.status = 'active' AND u.id <> ? AND (u.role_id IN (SELECT role_id FROM role_permissions WHERE permission = 'employees.view')
      OR u.primary_location_id = ? OR u.id IN (SELECT user_id FROM user_locations WHERE location_id = ?))`).all(excludeId || 0, locationId || 0, locationId || 0).map((x) => x.id);
}

function addEvent(db, rqId, actorId, kind, { from = null, to = null, comment = null } = {}) {
  db.prepare('INSERT INTO request_events (request_id, actor_id, at, kind, from_status, to_status, comment) VALUES (?,?,?,?,?,?,?)').run(rqId, actorId, nowIso(), kind, from, to, comment);
}

function createRequest(req, { category, title, sourceType = null, sourceId = null, locationId = null, priority = 'Routine', comment = null }) {
  const { db, svc, audit } = req.app.locals;
  const now = nowIso();
  const id = db.transaction(() => {
    const newId = Number(db.prepare(`INSERT INTO requests (number, category, title, source_type, source_id, submitted_by, location_id, priority, status, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(svc.nextNumber('requests', 'REQ-', 5), category, title, sourceType, sourceId, req.user.id, locationId, priority, 'Submitted', now, now).lastInsertRowid);
    addEvent(db, newId, req.user.id, 'created', { to: 'Submitted', comment });
    return newId;
  })();
  audit.log(req, 'request.created', { entityType: 'request', entityId: id, after: { category, title, priority, source: sourceType ? `${sourceType} #${sourceId}` : null } });
  svc.notify(reviewersFor(db, locationId, req.user.id), { kind: 'request', title: `New request: ${title}`, body: category, link: `/requests/${id}`, priority: priority === 'Urgent' ? 'urgent' : 'normal' });
  return id;
}

function load(req, id) {
  const { db } = req.app.locals;
  const rq = db.prepare(`SELECT q.*, s.legal_name sub_legal, s.preferred_name sub_pref, s.employee_number sub_emp, a.legal_name asg_legal, a.preferred_name asg_pref, l.name location_name
    FROM requests q LEFT JOIN users s ON s.id = q.submitted_by LEFT JOIN users a ON a.id = q.assigned_to LEFT JOIN locations l ON l.id = q.location_id WHERE q.id = ?`).get(Number(id));
  if (!rq || !canSeeRequest(req, rq)) throw new HttpError(404, 'Request not found.');
  return rq;
}

function listRows(req, { mine, status, assigned, escalated }) {
  const { db } = req.app.locals;
  const w = []; const p = [];
  if (mine) { w.push('q.submitted_by = ?'); p.push(req.user.id); }
  if (status === 'open') w.push(`q.status IN (${OPEN.map(() => '?').join(',')})`), p.push(...OPEN);
  else if (STATUSES.includes(status)) { w.push('q.status = ?'); p.push(status); }
  if (assigned) { w.push('q.assigned_to = ?'); p.push(req.user.id); }
  if (escalated) w.push('q.escalated = 1');
  const rows = db.prepare(`SELECT q.*, s.legal_name, s.preferred_name, a.legal_name asg FROM requests q LEFT JOIN users s ON s.id = q.submitted_by LEFT JOIN users a ON a.id = q.assigned_to
    ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ORDER BY q.escalated DESC, CASE q.priority WHEN 'Urgent' THEN 0 WHEN 'Important' THEN 1 ELSE 2 END, q.id DESC LIMIT 500`).all(...p);
  return mine ? rows : rows.filter((x) => canSeeRequest(req, x));
}
const prioPill = (p) => pill(p, { Urgent: 'critical', Important: 'important' }[p] || '');

r.get('/requests', login, (req, res) => {
  const isReviewer = req.user.permissions.has('requests.review');
  const view = isReviewer && req.query.view !== 'mine' ? 'queue' : 'mine';
  const status = req.query.status || 'open';
  const rows = listRows(req, { mine: view === 'mine', status, assigned: req.query.assigned === '1', escalated: req.query.escalated === '1' });
  res.page({
    title: 'Requests and Approvals', wide: true,
    body: html`<div class="page-head"><h1>Requests and Approvals</h1><a class="btn btn-primary" href="/requests/new">New request</a></div>
    ${isReviewer ? html`<nav class="tabs"><a class="${view === 'queue' ? 'active' : ''}" href="/requests">Review queue</a><a class="${view === 'mine' ? 'active' : ''}" href="/requests?view=mine">My requests</a></nav>` : ''}
    <form class="filters" method="get">${view === 'mine' && isReviewer ? html`<input type="hidden" name="view" value="mine">` : ''}
      <select name="status" aria-label="Status">${options([['open', 'Open'], ['all', 'All'], ...STATUSES], status)}</select>
      ${view === 'queue' ? html`<label class="check"><input type="checkbox" name="assigned" value="1" ${req.query.assigned === '1' ? 'checked' : ''}> Assigned to me</label>
        <label class="check"><input type="checkbox" name="escalated" value="1" ${req.query.escalated === '1' ? 'checked' : ''}> Escalated</label>` : ''}<button class="btn">Filter</button></form>
    ${rows.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Request</th><th>From</th><th>Priority</th><th>Status</th><th>Assigned</th><th>Updated</th></tr></thead><tbody>
      ${rows.map((q) => html`<tr><td><a href="/requests/${q.id}">${q.title}</a><div class="muted small">${q.number} · ${q.category}</div></td><td>${q.legal_name ? displayName(q) : ''}</td>
        <td>${prioPill(q.priority)}${q.escalated ? html` <span class="pill critical">Escalated</span>` : ''}</td><td>${statusPill(q.status)}</td><td>${q.asg || ''}</td><td>${fmtDateTime(q.updated_at)}</td></tr>`)}</tbody></table></div>`
      : empty(view === 'mine' ? 'You have no requests here.' : 'Nothing waiting for review.')}`,
  });
});

r.get('/requests/new', login, (req, res) => res.page({
  title: 'New Request',
  body: html`<h1>New Request</h1><form method="post" action="/requests" class="card stack">${csrfField(req)}
    ${field('What do you need?', html`<input name="title" required maxlength="200">`)}
    <div class="grid-2">${field('Type', html`<select name="category">${options(CATEGORIES, 'General Request')}</select>`)}${field('Priority', html`<select name="priority">${options(PRIORITIES, 'Routine')}</select>`)}</div>
    ${field('Details', html`<textarea data-rich name="comment" rows="5" maxlength="5000"></textarea>`)}
    <p class="small muted">For emergencies, call 911 first. For an injury or safety hazard on a job, tell your crew lead right away.</p>
    <button class="btn btn-primary btn-lg" data-once>Send request</button></form>`,
}));

r.post('/requests', login, (req, res, next) => {
  const title = str(req.body.title, 200);
  if (!title) return next(new HttpError(400, 'Describe what you need.'));
  const id = createRequest(req, {
    category: CATEGORIES.includes(req.body.category) ? req.body.category : 'General Request', title,
    priority: PRIORITIES.includes(req.body.priority) ? req.body.priority : 'Routine', locationId: req.user.primary_location_id || null, comment: str(req.body.comment, 5000) || null,
  });
  res.flash('ok', 'Request sent. You will be notified when it is updated.');
  res.redirect(`/requests/${id}`);
});

r.get('/requests/:id', login, (req, res, next) => {
  const { db } = req.app.locals;
  let rq; try { rq = load(req, req.params.id); } catch (e) { return next(e); }
  const events = db.prepare('SELECT e.*, u.legal_name, u.preferred_name FROM request_events e LEFT JOIN users u ON u.id = e.actor_id WHERE request_id = ? ORDER BY e.id').all(rq.id);
  const act = canAct(req, rq);
  const reviewers = act ? db.prepare(`SELECT DISTINCT u.id, u.legal_name, u.preferred_name FROM users u JOIN role_permissions rp ON rp.role_id = u.role_id AND rp.permission = 'requests.review' WHERE u.status = 'active' ORDER BY u.legal_name`).all() : [];
  let source = '';
  if (rq.source_type === 'form_submission') {
    const forms = require('./forms');
    const s = db.prepare('SELECT * FROM form_submissions WHERE id = ?').get(rq.source_id);
    if (s) {
      const v = forms.submissionView(db, s);
      source = html`<section class="card"><h2>Submitted Form</h2><p><a href="/forms/submissions/${s.id}">${s.number}: ${v.versionTitle}</a> (version ${s.form_version})</p>
        <dl class="kv">${v.schema.fields.filter(forms.answerable).filter((f) => f.id in v.current).map((f) => html`<dt>${f.label}</dt><dd>${forms.answerText(f, v.current[f.id], v.fileNames)}</dd>`)}</dl></section>`;
    }
  }
  const label = { created: 'Submitted', comment: 'Comment', status: 'Status changed', assigned: 'Assigned', info_requested: 'More information requested', escalated: 'Escalated', reply: 'Reply' };
  const closed = ['Approved', 'Denied', 'Resolved', 'Closed'].includes(rq.status);
  res.page({
    title: rq.title,
    body: html`<p><a href="/requests">← Requests</a></p>
    <div class="page-head"><div><div class="muted small">${rq.number} · ${rq.category}</div><h1>${rq.title}</h1>
      <div>${statusPill(rq.status)} ${prioPill(rq.priority)} ${rq.escalated ? pill('Escalated', 'critical') : ''}</div></div></div>
    <section class="card"><dl class="kv"><dt>From</dt><dd>${rq.sub_legal ? `${displayName({ legal_name: rq.sub_legal, preferred_name: rq.sub_pref })} (${rq.sub_emp})` : ''}</dd>
      <dt>Location</dt><dd>${rq.location_name || ''}</dd><dt>Assigned to</dt><dd>${rq.asg_legal ? displayName({ legal_name: rq.asg_legal, preferred_name: rq.asg_pref }) : 'Unassigned'}</dd>
      <dt>Opened</dt><dd>${fmtDateTime(rq.created_at)}</dd>${rq.resolved_at ? html`<dt>Closed out</dt><dd>${fmtDateTime(rq.resolved_at)}</dd>` : ''}</dl></section>
    ${source}
    <section class="card"><h2>History</h2><ol class="timeline">${events.map((e) => html`<li><div class="small muted">${fmtDateTime(e.at)} · ${e.legal_name ? displayName(e) : 'System'}</div>
      <b>${label[e.kind] || e.kind}</b>${e.to_status && e.kind !== 'created' ? html`: ${e.from_status || ''} → ${e.to_status}` : ''}${e.comment ? html`<div class="pre">${rich(e.comment)}</div>` : ''}</li>`)}</ol>
      <p class="small muted">This history cannot be edited or deleted.</p></section>
    ${!act && rq.submitted_by === req.user.id && rq.status !== 'Closed' ? html`<form method="post" action="/requests/${rq.id}/comment" class="card stack">${csrfField(req)}
      ${field(rq.status === 'Awaiting Information' ? 'Your reply (management asked for more information)' : 'Add a comment', html`<textarea data-rich name="comment" rows="3" maxlength="5000" required></textarea>`)}<div><button class="btn btn-primary" data-once>Send</button></div></form>` : ''}
    ${act ? html`<section class="card stack"><h2>Review</h2>
      <form method="post" action="/requests/${rq.id}/status" class="stack">${csrfField(req)}
        <div class="grid-2">${field('Change status to', html`<select name="status">${options(STATUSES.filter((s) => s !== rq.status && s !== 'Submitted'), closed ? 'Closed' : 'Pending Review')}</select>`)}
          ${field('Comment (required to deny or ask for information)', html`<input name="comment" maxlength="5000">`)}</div>
        <div class="btn-row"><button class="btn btn-primary" data-once>Update status</button></div></form>
      <form method="post" action="/requests/${rq.id}/assign" class="row-form">${csrfField(req)}<select name="assigned_to" aria-label="Assign to">${options(reviewers.map((u) => [u.id, displayName(u)]), rq.assigned_to, { blank: 'Unassigned' })}</select><button class="btn">Assign</button></form>
      <form method="post" action="/requests/${rq.id}/comment" class="row-form">${csrfField(req)}<input name="comment" maxlength="5000" required placeholder="Add a comment" aria-label="Comment"><button class="btn">Comment</button></form>
      ${!rq.escalated && !closed ? html`<form method="post" action="/requests/${rq.id}/escalate" class="row-form">${csrfField(req)}<input name="comment" maxlength="1000" required placeholder="Why does this need ownership attention?" aria-label="Escalation reason"><button class="btn btn-quiet">Escalate</button></form>` : ''}
    </section>` : rq.submitted_by === req.user.id && req.user.permissions.has('requests.review') ? html`<p class="small muted">You can't review your own request. Another reviewer will handle it.</p>` : ''}`,
  });
});

function mutate(req, res, next, fn) {
  const { db } = req.app.locals;
  let rq; try { rq = load(req, req.params.id); } catch (e) { return next(e); }
  try { db.transaction(() => fn(rq))(); } catch (e) { return next(e); }
  db.prepare('UPDATE requests SET updated_at = ? WHERE id = ?').run(nowIso(), rq.id);
  res.redirect(`/requests/${rq.id}`);
}
const actOnly = (req, rq) => { if (!canAct(req, rq)) throw new HttpError(403, 'You cannot review this request.'); };

r.post('/requests/:id/comment', login, (req, res, next) => mutate(req, res, next, (rq) => {
  const { db, svc } = req.app.locals;
  const c = str(req.body.comment, 5000);
  if (!c) throw new HttpError(400, 'Write a comment.');
  const mine = rq.submitted_by === req.user.id;
  if (!mine) actOnly(req, rq);
  if (mine && rq.status === 'Awaiting Information') {
    addEvent(db, rq.id, req.user.id, 'reply', { from: rq.status, to: 'Pending Review', comment: c });
    db.prepare("UPDATE requests SET status = 'Pending Review' WHERE id = ?").run(rq.id);
  } else addEvent(db, rq.id, req.user.id, mine ? 'reply' : 'comment', { comment: c });
  const to = mine ? (rq.assigned_to ? [rq.assigned_to] : reviewersFor(db, rq.location_id, req.user.id)) : [rq.submitted_by];
  svc.notify(to.filter(Boolean), { kind: 'request', title: `${mine ? 'Reply' : 'Comment'} on ${rq.number}: ${rq.title}`, body: c.slice(0, 200), link: `/requests/${rq.id}` });
  res.flash('ok', 'Sent.');
}));

r.post('/requests/:id/status', login, review, (req, res, next) => mutate(req, res, next, (rq) => {
  const { db, svc, audit } = req.app.locals;
  actOnly(req, rq);
  const to = req.body.status; const c = str(req.body.comment, 5000) || null;
  if (!STATUSES.includes(to) || to === 'Submitted' || to === rq.status) throw new HttpError(400, 'Choose a new status.');
  if (['Denied', 'Awaiting Information'].includes(to) && !c) throw new HttpError(400, `Add a comment explaining ${to === 'Denied' ? 'why it was denied' : 'what information is needed'}.`);
  const done = ['Approved', 'Denied', 'Resolved', 'Closed'].includes(to);
  addEvent(db, rq.id, req.user.id, to === 'Awaiting Information' ? 'info_requested' : 'status', { from: rq.status, to, comment: c });
  db.prepare('UPDATE requests SET status = ?, resolved_at = ? WHERE id = ?').run(to, done ? rq.resolved_at || nowIso() : null, rq.id);
  if (rq.source_type === 'form_submission' && ['Approved', 'Denied'].includes(to)) {
    db.prepare('UPDATE form_submissions SET approval_status = ? WHERE id = ?').run(to.toLowerCase(), rq.source_id);
  }
  audit.log(req, 'request.status_changed', { entityType: 'request', entityId: rq.id, before: { status: rq.status }, after: { status: to }, reason: c });
  svc.notify([rq.submitted_by].filter(Boolean), { kind: 'request', title: `${rq.number} ${to === 'Awaiting Information' ? 'needs more information from you' : `is now ${to}`}: ${rq.title}`, body: c ? c.slice(0, 200) : null, link: `/requests/${rq.id}` });
  res.flash('ok', `Status changed to ${to}.`);
}));

r.post('/requests/:id/assign', login, review, (req, res, next) => mutate(req, res, next, (rq) => {
  const { db, svc, audit } = req.app.locals;
  actOnly(req, rq);
  const to = Number(req.body.assigned_to) || null;
  if (to && !db.prepare(`SELECT 1 FROM users u JOIN role_permissions rp ON rp.role_id = u.role_id AND rp.permission = 'requests.review' WHERE u.id = ? AND u.status = 'active'`).get(to)) throw new HttpError(400, 'Choose someone who can review requests.');
  if (to === rq.submitted_by) throw new HttpError(400, 'A request cannot be assigned to the person who submitted it.');
  const name = to ? displayName(db.prepare('SELECT legal_name, preferred_name FROM users WHERE id = ?').get(to)) : 'Unassigned';
  const newStatus = to && ['Submitted', 'Pending Review'].includes(rq.status) ? 'Assigned' : rq.status;
  addEvent(db, rq.id, req.user.id, 'assigned', { from: rq.status !== newStatus ? rq.status : null, to: rq.status !== newStatus ? newStatus : null, comment: name });
  db.prepare('UPDATE requests SET assigned_to = ?, status = ? WHERE id = ?').run(to, newStatus, rq.id);
  audit.log(req, 'request.assigned', { entityType: 'request', entityId: rq.id, before: { assigned_to: rq.assigned_to }, after: { assigned_to: to, name } });
  if (to && to !== req.user.id) svc.notify([to], { kind: 'request', title: `Assigned to you: ${rq.title}`, body: rq.number, link: `/requests/${rq.id}` });
  res.flash('ok', `Assigned to ${name}.`);
}));

r.post('/requests/:id/escalate', login, review, (req, res, next) => mutate(req, res, next, (rq) => {
  const { db, svc, audit } = req.app.locals;
  actOnly(req, rq);
  const c = str(req.body.comment, 1000);
  if (!c) throw new HttpError(400, 'Say why it needs escalating.');
  if (rq.escalated) return;
  addEvent(db, rq.id, req.user.id, 'escalated', { comment: c });
  db.prepare("UPDATE requests SET escalated = 1, priority = CASE WHEN priority = 'Routine' THEN 'Important' ELSE priority END WHERE id = ?").run(rq.id);
  audit.log(req, 'request.escalated', { entityType: 'request', entityId: rq.id, after: { escalated: true }, reason: c });
  const owners = db.prepare("SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE r.key = 'owner' AND u.status = 'active'").all().map((x) => x.id);
  svc.notify(owners.filter((x) => x !== req.user.id && x !== rq.submitted_by), { kind: 'request', title: `Escalated: ${rq.title}`, body: c, link: `/requests/${rq.id}` });
  res.flash('ok', 'Escalated to ownership.');
}));

module.exports = Object.assign(r, { createRequest, canSeeRequest, STATUSES, OPEN, PRIORITIES, reviewersFor });
