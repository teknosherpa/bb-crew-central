'use strict';
// Corrective actions, regulatory audit cases and audit packages (spec Part Seven §33-39).
// Nothing is ever sent to a regulator by the app; submissions are recorded by the administrator who made them.
const express = require('express');
const path = require('path');
const fs = require('fs');
const { rich, html, str, nowIso, fmtDate, fmtDateTime, displayName, isYmd, pacificToday, toArray, HttpError } = require('../util');
const { empNo } = require('../util');
const { csrfField, options, field, empty, pill, confirmAttr } = require('../ui');
const C = require('../compliance');
const P = require('../auditpkg');
const ops = require('../ops');
const { head, admins } = require('./compliance');

const r = express.Router();
const perm = (...p) => (req, res, next) => req.app.locals.auth.requirePerm(...p)(req, res, next);
const has = (req, p) => req.user.permissions.has(p);
const ids = (v) => [...new Set(toArray(v).map(Number).filter((n) => n > 0))];

// ================= Corrective actions =================
const CA_SOURCES = ['Internal audit', 'Regulatory audit', 'Vehicle inspection', 'Maintenance review', 'Incident investigation', 'Safety concern', 'Employee feedback', 'Training review', 'Documentation gap analysis', 'Other'];
const CA_STATUS = ['Identified', 'Assigned', 'In Progress', 'Awaiting Verification', 'Completed', 'Verified', 'Closed'];
const CA_TONE = { Identified: 'important', Assigned: 'info', 'In Progress': 'info', 'Awaiting Verification': 'important', Completed: 'ok', Verified: 'ok', Closed: 'muted' };
const caPill = (s) => pill(s, CA_TONE[s]);
const caEvent = (db, id, actor, kind, x = {}) => db.prepare('INSERT INTO corrective_events (action_id, actor_id, at, kind, from_status, to_status, comment) VALUES (?,?,?,?,?,?,?)').run(id, actor, nowIso(), kind, x.from || null, x.to || null, x.comment || null);
function loadCa(req, id) {
  const a = req.app.locals.db.prepare('SELECT * FROM corrective_actions WHERE id = ?').get(Number(id));
  if (!a) throw new HttpError(404, 'Corrective action not found.');
  if (!has(req, 'compliance.view') && !has(req, 'compliance.manage') && a.responsible_id !== req.user.id) throw new HttpError(404, 'Corrective action not found.');
  return a;
}
const canWork = (req, a) => has(req, 'compliance.manage') || a.responsible_id === req.user.id;
const pickLists = (db) => ({
  users: db.prepare("SELECT id, legal_name, employee_number, status FROM users ORDER BY legal_name").all().map((u) => [u.id, `${u.legal_name}${empNo(u.employee_number, ' (', ')')}${u.status === 'deactivated' ? ' – former' : ''}`]),
  vehicles: db.prepare('SELECT id, unit_number, name FROM vehicles ORDER BY unit_number').all().map((v) => [v.id, `Unit ${v.unit_number} · ${v.name}`]),
  jobs: db.prepare('SELECT id, number, job_date FROM jobs ORDER BY job_date DESC LIMIT 400').all().map((j) => [j.id, `${j.number} · ${j.job_date}`]),
  cases: db.prepare("SELECT id, number, name, practice FROM audit_cases ORDER BY id DESC").all().map((c) => [c.id, `${c.practice ? 'PRACTICE · ' : ''}${c.number} ${c.name}`]),
});

r.get('/compliance/corrective', perm('compliance.view', 'compliance.manage'), (req, res) => {
  const { db } = req.app.locals;
  const st = CA_STATUS.includes(req.query.status) ? req.query.status : null;
  const open = req.query.status === 'open' || !req.query.status;
  const rows = db.prepare(`SELECT a.*, u.legal_name, u.preferred_name FROM corrective_actions a LEFT JOIN users u ON u.id = a.responsible_id
    ${st ? 'WHERE a.status = ?' : open ? "WHERE a.status NOT IN ('Verified','Closed')" : ''} ORDER BY COALESCE(a.target_date, '9999'), a.id`).all(...(st ? [st] : []));
  const today = pacificToday();
  res.page({
    title: 'Corrective Actions', wide: true,
    body: html`${head(req, 'ca', 'Corrective actions', html`${has(req, 'compliance.manage') ? html`<a class="btn btn-primary" href="/compliance/corrective/new">New corrective action</a>` : ''}<a class="btn" href="/reports/corrective-action-plan?run=1">Corrective action plan</a>`)}
    <p class="muted">Issues found by internal or regulatory audits, inspections, maintenance reviews, incident investigations, safety concerns, employee feedback, training reviews and gap analysis, and how each one was fixed and checked. A corrective action is about fixing a process or record. It does not assign fault or discipline.</p>
    <form class="filters" method="get"><select name="status" aria-label="Status" data-autosubmit>${options([['open', 'Open (not verified or closed)'], ['all', 'All'], ...CA_STATUS.map((s) => [s, s])], req.query.status || 'open')}</select><noscript><button class="btn">Apply</button></noscript></form>
    <section class="card">${rows.length ? html`<div class="tbl-wrap"><table class="tbl small"><thead><tr><th>ID</th><th>Issue</th><th>Source</th><th>Identified</th><th>Responsible</th><th>Target</th><th>Status</th></tr></thead><tbody>
      ${rows.map((a) => html`<tr><td><a href="/compliance/corrective/${a.id}">${a.number}</a>${a.is_demo ? html` ${pill('DEMO', 'muted')}` : ''}</td><td>${a.issue.slice(0, 140)}</td><td>${a.source}</td><td>${fmtDate(a.identified_date)}</td><td>${a.legal_name ? displayName(a) : html`<span class="muted">Not assigned</span>`}</td>
        <td class="${a.target_date && a.target_date < today && !['Completed', 'Verified', 'Closed'].includes(a.status) ? 'txt-critical' : ''}">${fmtDate(a.target_date)}</td><td>${caPill(a.status)}</td></tr>`)}
    </tbody></table></div>` : empty('No corrective actions match.')}</section>`,
  });
});

function caForm(req, a = {}) {
  const { db } = req.app.locals; const L = pickLists(db);
  return html`<form method="post" action="/compliance/corrective" enctype="multipart/form-data" class="card stack">${csrfField(req)}
    ${field('Issue identified', html`<textarea data-rich name="issue" required rows="3" maxlength="2000">${a.issue || ''}</textarea>`)}
    <div class="grid-3">${field('Source of the issue', html`<select name="source">${options(CA_SOURCES, a.source || 'Internal audit')}</select>`)}${field('Date identified', html`<input type="date" name="identified_date" required value="${a.identified_date || pacificToday()}">`)}
      ${field('Related audit case', html`<select name="audit_case_id">${options(L.cases, a.audit_case_id || req.query.case, { blank: 'None' })}</select>`)}</div>
    <div class="grid-3">${field('Employee (if any)', html`<select name="user_id">${options(L.users, a.user_id, { blank: 'None' })}</select>`)}${field('Vehicle (if any)', html`<select name="vehicle_id">${options(L.vehicles, a.vehicle_id, { blank: 'None' })}</select>`)}${field('Job (if any)', html`<select name="job_id">${options(L.jobs, a.job_id, { blank: 'None' })}</select>`)}</div>
    ${field('Required corrective action', html`<textarea data-rich name="required_action" required rows="3" maxlength="2000">${a.required_action || ''}</textarea>`)}
    <div class="grid-3">${field('Responsible administrator', html`<select name="responsible_id">${options(admins(db), a.responsible_id, { blank: 'Not assigned yet' })}</select>`)}${field('Target completion date', html`<input type="date" name="target_date" value="${a.target_date || ''}">`)}
      ${field('Supporting documents', html`<input type="file" name="files" multiple>`)}</div>
    <div class="btn-row"><button class="btn btn-primary">Save corrective action</button><a class="btn btn-quiet" href="/compliance/corrective">Cancel</a></div></form>`;
}
r.get('/compliance/corrective/new', perm('compliance.manage'), (req, res) => res.page({ title: 'New Corrective Action', body: html`${head(req, 'ca', 'New corrective action')}${caForm(req)}` }));
function createCa(req, f) {
  const { db, audit, svc } = req.app.locals;
  const now = nowIso(); const number = svc.nextNumber('corrective_actions', 'CA-');
  const status = f.responsible_id ? 'Assigned' : 'Identified';
  const id = Number(db.prepare(`INSERT INTO corrective_actions (number, issue, source, source_ref, identified_date, user_id, vehicle_id, job_id, audit_case_id, responsible_id, required_action, target_date, status, created_by, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(number, f.issue, f.source, f.source_ref || null, f.identified_date, f.user_id, f.vehicle_id, f.job_id, f.audit_case_id, f.responsible_id, f.required_action, f.target_date, status, req.user.id, now, now).lastInsertRowid);
  caEvent(db, id, req.user.id, 'created', { to: status, comment: f.source_ref ? `From gap ${f.source_ref}` : null });
  if (f.audit_case_id) db.prepare('INSERT INTO audit_case_events (case_id, actor_id, at, kind, comment) VALUES (?,?,?,?,?)').run(f.audit_case_id, req.user.id, now, 'corrective action', `${number} opened: ${f.issue.slice(0, 200)}`);
  audit.log(req, 'corrective.created', { entityType: 'corrective_action', entityId: id, after: { number, ...f } });
  if (f.responsible_id && f.responsible_id !== req.user.id) svc.notify([f.responsible_id], { kind: 'compliance', title: `Corrective action ${number} assigned to you`, body: f.required_action.slice(0, 200), link: `/compliance/corrective/${id}` });
  return id;
}
const readCa = (b) => {
  const issue = str(b.issue, 2000); const act = str(b.required_action, 2000);
  if (!issue || !act || !isYmd(b.identified_date)) throw new HttpError(400, 'The issue, the date identified and the required action are needed.');
  return { issue, required_action: act, source: CA_SOURCES.includes(b.source) ? b.source : 'Other', identified_date: b.identified_date, user_id: Number(b.user_id) || null, vehicle_id: Number(b.vehicle_id) || null, job_id: Number(b.job_id) || null,
    audit_case_id: Number(b.audit_case_id) || null, responsible_id: Number(b.responsible_id) || null, target_date: isYmd(b.target_date) ? b.target_date : null };
};
r.post('/compliance/corrective', perm('compliance.manage'), (req, res, next) => {
  let f; try { f = readCa(req.body); } catch (e) { return next(e); }
  const id = createCa(req, f);
  req.app.locals.saveUploads(req, 'corrective_evidence', 'corrective_action', id).forEach((fid) => ops.label(req.app.locals.db, fid, 'Supporting document'));
  res.flash('ok', 'Corrective action saved.');
  res.redirect(`/compliance/corrective/${id}`);
});
r.post('/compliance/corrective/from-gap', perm('compliance.manage'), (req, res, next) => {
  const b = req.body;
  const key = str(b.gap_key, 200); if (!key) return next(new HttpError(400, 'Unknown gap.'));
  const existing = req.app.locals.db.prepare("SELECT id FROM corrective_actions WHERE source_ref = ? AND status NOT IN ('Verified','Closed')").get(key);
  if (existing) return res.redirect(`/compliance/corrective/${existing.id}`);
  const q = req.app.locals.db.prepare('SELECT * FROM compliance_requirements WHERE id = ?').get(Number(b.req_id)) || {};
  const id = createCa(req, { issue: str(b.issue, 2000) || 'Documentation gap', required_action: str(b.required_action, 2000) || 'Correct the record.', source: 'Documentation gap analysis', source_ref: key, identified_date: pacificToday(),
    user_id: Number(b.user_id) || null, vehicle_id: Number(b.vehicle_id) || null, job_id: Number(b.job_id) || null, audit_case_id: null, responsible_id: q.responsible_id || null, target_date: null });
  res.flash('ok', 'Corrective action opened. Assign it and set a target date.');
  res.redirect(`/compliance/corrective/${id}`);
});

r.get('/compliance/corrective/:id', perm('compliance.view', 'compliance.manage', 'dashboard.admin'), (req, res, next) => {
  if (!/^\d+$/.test(req.params.id)) return next('route');
  const { db } = req.app.locals;
  let a; try { a = loadCa(req, req.params.id); } catch (e) { return next(e); }
  const ev = db.prepare('SELECT e.*, u.legal_name, u.preferred_name FROM corrective_events e LEFT JOIN users u ON u.id = e.actor_id WHERE e.action_id = ? ORDER BY e.id').all(a.id);
  const files = ops.filesFor(db, 'corrective_action', a.id);
  const who = (id) => C.nameOf(db, id);
  const rel = [a.user_id && html`<a href="/admin/employees/${a.user_id}">${who(a.user_id)}</a>`, a.vehicle_id && html`<a href="/admin/fleet/${a.vehicle_id}">Unit ${(db.prepare('SELECT unit_number FROM vehicles WHERE id = ?').get(a.vehicle_id) || {}).unit_number}</a>`,
    a.job_id && html`<a href="/jobs/${a.job_id}">${(db.prepare('SELECT number FROM jobs WHERE id = ?').get(a.job_id) || {}).number}</a>`].filter(Boolean);
  const cs = a.audit_case_id ? db.prepare('SELECT * FROM audit_cases WHERE id = ?').get(a.audit_case_id) : null;
  const work = canWork(req, a); const done = ['Verified', 'Closed'].includes(a.status);
  const L = pickLists(db);
  res.page({
    title: `${a.number} corrective action`, wide: true,
    body: html`${head(req, 'ca', html`${a.number} · Corrective action`, caPill(a.status))}
    <div class="cols"><section class="card"><h2>Issue</h2><div class="pre">${rich(a.issue)}</div>
      <dl class="kv"><dt>Source</dt><dd>${a.source}${a.source_ref ? html` <span class="muted">(${a.source_ref})</span>` : ''}</dd><dt>Identified</dt><dd>${fmtDate(a.identified_date)}</dd>
        <dt>Applies to</dt><dd>${rel.length ? rel.map((x, i) => html`${i ? ', ' : ''}${x}`) : 'Company-wide'}</dd>${cs ? html`<dt>Audit case</dt><dd><a href="/compliance/audits/${cs.id}">${cs.number} ${cs.name}</a></dd>` : ''}
        <dt>Responsible</dt><dd>${who(a.responsible_id) || 'Not assigned'}</dd><dt>Target date</dt><dd>${fmtDate(a.target_date) || 'Not set'}</dd></dl>
      <h3>Required Corrective Action</h3><div class="pre">${rich(a.required_action)}</div></section>
    <section class="card"><h2>Completion and Verification</h2>
      <dl class="kv"><dt>Completed</dt><dd>${a.completed_at ? `${fmtDateTime(a.completed_at)} by ${who(a.completed_by)}` : 'Not yet'}</dd>${a.completion_note ? html`<dt>What was done</dt><dd class="pre">${rich(a.completion_note)}</dd>` : ''}
        <dt>Verified</dt><dd>${a.verified_at ? `${fmtDateTime(a.verified_at)} by ${who(a.verified_by)}` : 'Not yet'}</dd>${a.verification_note ? html`<dt>Verification</dt><dd class="pre">${rich(a.verification_note)}</dd>` : ''}
        ${a.closed_at ? html`<dt>Closed</dt><dd>${fmtDateTime(a.closed_at)} by ${who(a.closed_by)}</dd>` : ''}</dl>
      ${work && ['Identified', 'Assigned', 'In Progress', 'Completed'].includes(a.status) ? html`<form method="post" action="/compliance/corrective/${a.id}/complete" enctype="multipart/form-data" class="stack box">${csrfField(req)}<h3>Record Completion</h3>
        ${field('What was done', html`<textarea name="note" required rows="3" maxlength="2000">${a.completion_note || ''}</textarea>`)}${field('Proof of completion (photos, documents)', html`<input type="file" name="files" multiple>`)}
        <label class="check"><input type="checkbox" name="ready" value="1" checked> Ready for verification now</label><div><button class="btn btn-primary">Save completion</button></div></form>` : ''}
      ${has(req, 'compliance.manage') && a.status === 'Awaiting Verification' ? (a.completed_by === req.user.id ? html`<p class="small muted">Someone other than the person who completed it must verify it.</p>`
        : html`<form method="post" action="/compliance/corrective/${a.id}/verify" class="stack box">${csrfField(req)}<h3>Verify</h3>
          ${field('Result', html`<select name="result">${options([['verified', 'Verified: the issue is corrected'], ['reopen', 'Not effective: reopen']], 'verified')}</select>`)}
          ${field('Verification notes (what you checked)', html`<textarea name="note" required rows="2" maxlength="1000"></textarea>`)}<div><button class="btn btn-primary">Save verification</button></div></form>`) : ''}
      ${has(req, 'compliance.manage') && a.status === 'Verified' ? html`<form method="post" action="/compliance/corrective/${a.id}/close" class="inline">${csrfField(req)}<button class="btn">Close corrective action</button></form>` : ''}
    </section></div>
    ${has(req, 'compliance.manage') && !done ? html`<section class="card"><h2>Update</h2><form method="post" action="/compliance/corrective/${a.id}/update" class="stack">${csrfField(req)}
      <div class="grid-3">${field('Responsible administrator', html`<select name="responsible_id">${options(admins(db), a.responsible_id, { blank: 'Not assigned' })}</select>`)}${field('Target date', html`<input type="date" name="target_date" value="${a.target_date || ''}">`)}
        ${field('Status', html`<select name="status">${options(['Identified', 'Assigned', 'In Progress'].concat(['Identified', 'Assigned', 'In Progress'].includes(a.status) ? [] : [a.status]), a.status)}</select>`)}</div>
      <div class="grid-3">${field('Employee', html`<select name="user_id">${options(L.users, a.user_id, { blank: 'None' })}</select>`)}${field('Vehicle', html`<select name="vehicle_id">${options(L.vehicles, a.vehicle_id, { blank: 'None' })}</select>`)}${field('Job', html`<select name="job_id">${options(L.jobs, a.job_id, { blank: 'None' })}</select>`)}</div>
      ${field('Required corrective action', html`<textarea data-rich name="required_action" rows="2" maxlength="2000">${a.required_action}</textarea>`)}
      ${field('Comment or reason for the change (kept in the history)', html`<input name="comment" maxlength="500">`)}<div><button class="btn">Save changes</button></div></form></section>` : ''}
    <section class="card"><h2>Supporting Documentation</h2>${files.length ? html`<ul class="plain">${files.map((f) => html`<li><a href="/files/${f.id}">${f.original_name}</a> · ${f.label || ''} · ${fmtDateTime(f.uploaded_at)}</li>`)}</ul>` : empty('None uploaded.')}
      ${work && !done ? html`<form method="post" action="/compliance/corrective/${a.id}/files" enctype="multipart/form-data" class="row-form">${csrfField(req)}<input type="file" name="files" multiple required><button class="btn btn-sm">Upload</button></form>` : ''}</section>
    <section class="card"><h2>History</h2><ul class="plain">${ev.map((e) => html`<li><span class="muted small">${fmtDateTime(e.at)}</span> · ${e.legal_name ? displayName(e) : 'System'} · ${e.kind}${e.to_status && e.to_status !== e.from_status ? ` · ${e.from_status ? `${e.from_status} → ` : ''}${e.to_status}` : ''}${e.comment ? html` · ${e.comment}` : ''}</li>`)}</ul></section>`,
  });
});
r.post('/compliance/corrective/:id/update', perm('compliance.manage'), (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  let a; try { a = loadCa(req, req.params.id); } catch (e) { return next(e); }
  if (['Verified', 'Closed'].includes(a.status)) return next(new HttpError(400, 'This corrective action is finished.'));
  const b = req.body;
  const f = { responsible_id: Number(b.responsible_id) || null, target_date: isYmd(b.target_date) ? b.target_date : null, user_id: Number(b.user_id) || null, vehicle_id: Number(b.vehicle_id) || null, job_id: Number(b.job_id) || null,
    required_action: str(b.required_action, 2000) || a.required_action, status: ['Identified', 'Assigned', 'In Progress'].includes(b.status) ? b.status : a.status };
  if (f.status === 'Identified' && f.responsible_id && a.status === 'Identified') f.status = 'Assigned';
  const comment = str(b.comment, 500);
  if (a.target_date && f.target_date !== a.target_date && !comment) return next(new HttpError(400, 'Give a reason when changing the target date.'));
  const { diff } = require('../audit'); const ch = diff(a, f, Object.keys(f));
  if (!Object.keys(ch.after).length && !comment) { res.flash('ok', 'Nothing changed.'); return res.redirect(`/compliance/corrective/${a.id}`); }
  db.transaction(() => {
    db.prepare('UPDATE corrective_actions SET responsible_id = ?, target_date = ?, user_id = ?, vehicle_id = ?, job_id = ?, required_action = ?, status = ?, updated_at = ? WHERE id = ?').run(f.responsible_id, f.target_date, f.user_id, f.vehicle_id, f.job_id, f.required_action, f.status, nowIso(), a.id);
    caEvent(db, a.id, req.user.id, 'updated', { from: a.status, to: f.status, comment: [Object.keys(ch.after).length ? `Changed: ${Object.keys(ch.after).join(', ')}` : '', a.target_date !== f.target_date ? `target ${a.target_date || 'none'} → ${f.target_date || 'none'}` : '', comment].filter(Boolean).join('. ') });
  })();
  audit.log(req, 'corrective.updated', { entityType: 'corrective_action', entityId: a.id, before: ch.before, after: ch.after, reason: comment || null });
  if (f.responsible_id && f.responsible_id !== a.responsible_id && f.responsible_id !== req.user.id) svc.notify([f.responsible_id], { kind: 'compliance', title: `Corrective action ${a.number} assigned to you`, link: `/compliance/corrective/${a.id}` });
  res.flash('ok', 'Saved.');
  res.redirect(`/compliance/corrective/${a.id}`);
});
r.post('/compliance/corrective/:id/files', perm('compliance.view', 'compliance.manage', 'dashboard.admin'), (req, res, next) => {
  const { db, saveUploads } = req.app.locals;
  let a; try { a = loadCa(req, req.params.id); } catch (e) { return next(e); }
  if (!canWork(req, a) || ['Verified', 'Closed'].includes(a.status)) return next(new HttpError(403, 'Not allowed.'));
  const fids = saveUploads(req, 'corrective_evidence', 'corrective_action', a.id);
  fids.forEach((fid) => ops.label(db, fid, 'Supporting document'));
  if (fids.length) caEvent(db, a.id, req.user.id, 'files added', { comment: `${fids.length} file(s)` });
  res.redirect(`/compliance/corrective/${a.id}`);
});
r.post('/compliance/corrective/:id/complete', perm('compliance.view', 'compliance.manage', 'dashboard.admin'), (req, res, next) => {
  const { db, audit, saveUploads, svc } = req.app.locals;
  let a; try { a = loadCa(req, req.params.id); } catch (e) { return next(e); }
  if (!canWork(req, a) || !['Identified', 'Assigned', 'In Progress', 'Completed'].includes(a.status)) return next(new HttpError(403, 'Not allowed.'));
  const note = str(req.body.note, 2000); if (!note) return next(new HttpError(400, 'Describe what was done.'));
  const to = req.body.ready ? 'Awaiting Verification' : 'Completed';
  db.transaction(() => {
    db.prepare('UPDATE corrective_actions SET status = ?, completed_at = ?, completed_by = ?, completion_note = ?, updated_at = ? WHERE id = ?').run(to, nowIso(), req.user.id, note, nowIso(), a.id);
    caEvent(db, a.id, req.user.id, 'completion recorded', { from: a.status, to, comment: note.slice(0, 300) });
  })();
  saveUploads(req, 'corrective_evidence', 'corrective_action', a.id).forEach((fid) => ops.label(db, fid, 'Proof of completion'));
  audit.log(req, 'corrective.completed', { entityType: 'corrective_action', entityId: a.id, after: { status: to } });
  if (to === 'Awaiting Verification') svc.notify(svc.usersWithPermission('compliance.manage').filter((x) => x !== req.user.id), { kind: 'compliance', title: `${a.number} is ready for verification`, link: `/compliance/corrective/${a.id}` });
  res.flash('ok', to === 'Completed' ? 'Completion saved. Mark it ready for verification when the evidence is complete.' : 'Completion recorded and sent for verification.');
  res.redirect(`/compliance/corrective/${a.id}`);
});
r.post('/compliance/corrective/:id/verify', perm('compliance.manage'), (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  let a; try { a = loadCa(req, req.params.id); } catch (e) { return next(e); }
  if (a.status !== 'Awaiting Verification') return next(new HttpError(400, 'Nothing to verify.'));
  if (a.completed_by === req.user.id) return next(new HttpError(403, 'Someone other than the person who completed the action must verify it.'));
  const note = str(req.body.note, 1000); if (!note) return next(new HttpError(400, 'Describe what you checked.'));
  const ok = req.body.result !== 'reopen'; const to = ok ? 'Verified' : 'In Progress';
  db.transaction(() => {
    if (ok) db.prepare("UPDATE corrective_actions SET status = 'Verified', verified_at = ?, verified_by = ?, verification_note = ?, updated_at = ? WHERE id = ?").run(nowIso(), req.user.id, note, nowIso(), a.id);
    else db.prepare("UPDATE corrective_actions SET status = 'In Progress', updated_at = ? WHERE id = ?").run(nowIso(), a.id);
    caEvent(db, a.id, req.user.id, ok ? 'verified' : 'verification failed: reopened', { from: a.status, to, comment: note });
  })();
  audit.log(req, ok ? 'corrective.verified' : 'corrective.reopened', { entityType: 'corrective_action', entityId: a.id, reason: note });
  if (a.responsible_id && a.responsible_id !== req.user.id) svc.notify([a.responsible_id], { kind: 'compliance', title: `${a.number} ${ok ? 'verified' : 'was reopened'}`, body: note.slice(0, 200), link: `/compliance/corrective/${a.id}` });
  res.flash('ok', ok ? 'Verified.' : 'Reopened.');
  res.redirect(`/compliance/corrective/${a.id}`);
});
r.post('/compliance/corrective/:id/close', perm('compliance.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  let a; try { a = loadCa(req, req.params.id); } catch (e) { return next(e); }
  if (a.status !== 'Verified') return next(new HttpError(400, 'Only verified corrective actions can be closed.'));
  db.prepare("UPDATE corrective_actions SET status = 'Closed', closed_at = ?, closed_by = ?, updated_at = ? WHERE id = ?").run(nowIso(), req.user.id, nowIso(), a.id);
  caEvent(db, a.id, req.user.id, 'closed', { from: 'Verified', to: 'Closed' });
  audit.log(req, 'corrective.closed', { entityType: 'corrective_action', entityId: a.id });
  res.redirect(`/compliance/corrective/${a.id}`);
});

// ================= Audit cases =================
const CASE_STATUS = ['Request Received', 'Under Review', 'Gathering Documentation', 'Awaiting External Records', 'Internal Review', 'Ready for Submission', 'Submitted', 'Additional Information Requested', 'Corrective Action Required', 'Closed'];
const TASK_STATUS = ['Requested', 'Located', 'Verified', 'Included', 'External records', 'Not available'];
const AUD = perm('audits.manage');
const casePill = (s) => pill(s, s === 'Closed' ? 'muted' : ['Submitted'].includes(s) ? 'ok' : ['Additional Information Requested', 'Corrective Action Required'].includes(s) ? 'critical' : 'info');
const caseEvent = (db, id, actor, kind, x = {}) => db.prepare('INSERT INTO audit_case_events (case_id, actor_id, at, kind, from_status, to_status, comment, direction, corr_date) VALUES (?,?,?,?,?,?,?,?,?)').run(id, actor, nowIso(), kind, x.from || null, x.to || null, x.comment || null, x.direction || null, x.corr_date || null);
function loadCase(req, id) { const c = req.app.locals.db.prepare('SELECT * FROM audit_cases WHERE id = ?').get(Number(id)); if (!c) throw new HttpError(404, 'Audit case not found.'); return c; }
const practiceBanner = html`<div class="practice-banner">PRACTICE / SIMULATED INTERNAL AUDIT. Clearly labeled test records. This case and its packages can never be marked as submitted to a regulator.</div>`;

r.get('/compliance/audits', AUD, (req, res) => {
  const { db } = req.app.locals;
  const rows = db.prepare('SELECT c.*, u.legal_name, u.preferred_name, (SELECT COUNT(*) FROM audit_packages p WHERE p.case_id = c.id AND p.status <> \'Draft\') pkgs FROM audit_cases c LEFT JOIN users u ON u.id = c.assigned_to ORDER BY c.status = \'Closed\', COALESCE(c.deadline, \'9999\'), c.id DESC').all();
  const today = pacificToday();
  res.page({
    title: 'Audit Cases', wide: true,
    body: html`${head(req, 'audits', 'Regulatory audit cases', html`<a class="btn btn-primary" href="/compliance/audits/new">Open audit case</a><a class="btn" href="/compliance/audits/new?practice=1">Start a practice audit</a>`)}
    <p class="muted">Track each audit, investigation, compliance review or records request from the day it arrives until it is closed: deadlines, requested records, who is collecting what, correspondence, the package produced and when it was submitted. Crew Central never sends anything to a regulator; you record what you sent.</p>
    <section class="card">${rows.length ? html`<div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Case</th><th>Authority</th><th>Reference</th><th>Received</th><th>Response due</th><th>Assigned</th><th>Packages</th><th>Status</th></tr></thead><tbody>
      ${rows.map((c) => html`<tr><td>${c.practice ? html`${pill('PRACTICE', 'muted')} ` : ''}<a href="/compliance/audits/${c.id}">${c.number} ${c.name}</a></td><td>${c.authority}</td><td>${c.reference || ''}</td><td>${fmtDate(c.received_date)}</td>
        <td class="${c.deadline && c.deadline < today && c.status !== 'Closed' ? 'txt-critical' : ''}">${fmtDate(c.deadline)}</td><td>${c.legal_name ? displayName(c) : ''}</td><td>${c.pkgs}</td><td>${casePill(c.status)}</td></tr>`)}
    </tbody></table></div>` : empty('No audit cases yet. Open one when a regulatory request arrives, or start a practice audit to rehearse.')}</section>`,
  });
});
function caseForm(req, c = {}) {
  const { db } = req.app.locals; const practice = c.id ? c.practice : req.query.practice === '1';
  return html`<form method="post" action="${c.id ? `/compliance/audits/${c.id}/edit` : '/compliance/audits'}" enctype="multipart/form-data" class="card stack">${csrfField(req)}
    ${practice ? practiceBanner : ''}${!c.id ? html`<input type="hidden" name="practice" value="${practice ? '1' : ''}">` : ''}
    ${field('Audit name', html`<input name="name" required maxlength="200" value="${c.name || (practice ? 'PRACTICE: simulated internal audit' : '')}" placeholder="e.g. 2027 UTC household goods compliance review">`)}
    <div class="grid-3">${field('Regulatory authority', html`<input name="authority" required maxlength="200" value="${c.authority || (practice ? 'Internal (simulated)' : 'Washington Utilities and Transportation Commission')}">`)}
      ${field('Regulatory contact', html`<input name="contact" maxlength="200" value="${c.contact || ''}" placeholder="Name, phone, email">`)}${field('Request reference number', html`<input name="reference" maxlength="100" value="${c.reference || ''}">`)}</div>
    <div class="grid-4">${field('Date received', html`<input type="date" name="received_date" required value="${c.received_date || pacificToday()}">`)}${field('Response deadline', html`<input type="date" name="deadline" value="${c.deadline || ''}">`)}
      ${field('Requested period from', html`<input type="date" name="period_from" value="${c.period_from || ''}">`)}${field('Requested period to', html`<input type="date" name="period_to" value="${c.period_to || ''}">`)}</div>
    ${field('Assigned administrator', html`<select name="assigned_to">${options(admins(db), c.assigned_to || req.user.id, { blank: 'Not assigned' })}</select>`)}
    ${field('Requested documentation (one item per line; each line becomes a collection task)', html`<textarea name="requested_docs" rows="5" maxlength="5000">${c.requested_docs || ''}</textarea>`)}
    ${field('Internal notes', html`<textarea name="notes" rows="3" maxlength="5000">${c.notes || ''}</textarea>`)}
    ${!c.id ? field('The request letter and any attachments', html`<input type="file" name="files" multiple>`) : ''}
    ${c.id ? field('Reason for the change (kept in the history)', html`<input name="reason" maxlength="300">`) : ''}
    <div class="btn-row"><button class="btn btn-primary">${c.id ? 'Save changes' : 'Open audit case'}</button><a class="btn btn-quiet" href="${c.id ? `/compliance/audits/${c.id}` : '/compliance/audits'}">Cancel</a></div></form>`;
}
const readCase = (b) => {
  const name = str(b.name, 200); const authority = str(b.authority, 200);
  if (!name || !authority || !isYmd(b.received_date)) throw new HttpError(400, 'Name, authority and date received are required.');
  const f = { name, authority, contact: str(b.contact, 200) || null, reference: str(b.reference, 100) || null, received_date: b.received_date, deadline: isYmd(b.deadline) ? b.deadline : null,
    period_from: isYmd(b.period_from) ? b.period_from : null, period_to: isYmd(b.period_to) ? b.period_to : null, assigned_to: Number(b.assigned_to) || null, requested_docs: str(b.requested_docs, 5000) || null, notes: str(b.notes, 5000) || null };
  if (f.period_from && f.period_to && f.period_from > f.period_to) [f.period_from, f.period_to] = [f.period_to, f.period_from];
  return f;
};
r.get('/compliance/audits/new', AUD, (req, res) => res.page({ title: 'Open Audit Case', body: html`${head(req, 'audits', req.query.practice === '1' ? 'Start a practice audit' : 'Open an audit case')}${caseForm(req)}` }));
r.post('/compliance/audits', AUD, (req, res, next) => {
  const { db, audit, svc, saveUploads } = req.app.locals;
  let f; try { f = readCase(req.body); } catch (e) { return next(e); }
  const practice = req.body.practice ? 1 : 0;
  if (practice && !/practice/i.test(f.name)) f.name = `PRACTICE: ${f.name}`;
  const now = nowIso(); const number = svc.nextNumber('audit_cases', practice ? 'AUD-P' : 'AUD-');
  let id;
  db.transaction(() => {
    id = Number(db.prepare(`INSERT INTO audit_cases (number, name, authority, contact, reference, received_date, deadline, period_from, period_to, assigned_to, requested_docs, notes, practice, created_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(number, f.name, f.authority, f.contact, f.reference, f.received_date, f.deadline, f.period_from, f.period_to, f.assigned_to, f.requested_docs, f.notes, practice, req.user.id, now, now).lastInsertRowid);
    caseEvent(db, id, req.user.id, 'opened', { to: 'Request Received', comment: practice ? 'Practice audit (simulated, clearly labeled test records)' : null });
    for (const line of String(f.requested_docs || '').split('\n').map((x) => x.trim()).filter(Boolean).slice(0, 100)) {
      db.prepare('INSERT INTO audit_case_tasks (case_id, description, assigned_to, due_date, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?)').run(id, line.slice(0, 500), f.assigned_to, f.deadline, req.user.id, now, now);
    }
  })();
  saveUploads(req, 'audit_case_doc', 'audit_case', id).forEach((fid) => ops.label(db, fid, 'Request letter / attachment'));
  audit.log(req, 'audit_case.opened', { entityType: 'audit_case', entityId: id, after: { number, ...f, practice } });
  if (f.assigned_to && f.assigned_to !== req.user.id) svc.notify([f.assigned_to], { kind: 'compliance', title: `${practice ? 'Practice audit' : 'Audit case'} ${number} assigned to you`, body: f.deadline ? `Response due ${fmtDate(f.deadline)}` : null, link: `/compliance/audits/${id}`, priority: practice ? 'normal' : 'important' });
  res.flash('ok', `${number} opened.`);
  res.redirect(`/compliance/audits/${id}`);
});
r.get('/compliance/audits/:id', AUD, (req, res, next) => {
  if (!/^\d+$/.test(req.params.id)) return next('route');
  const { db } = req.app.locals;
  let c; try { c = loadCase(req, req.params.id); } catch (e) { return next(e); }
  const tasks = db.prepare('SELECT t.*, u.legal_name, u.preferred_name FROM audit_case_tasks t LEFT JOIN users u ON u.id = t.assigned_to WHERE t.case_id = ? ORDER BY t.id').all(c.id);
  const ev = db.prepare('SELECT e.*, u.legal_name, u.preferred_name FROM audit_case_events e LEFT JOIN users u ON u.id = e.actor_id WHERE e.case_id = ? ORDER BY e.id DESC').all(c.id);
  const files = ops.filesFor(db, 'audit_case', c.id);
  const pkgs = db.prepare('SELECT p.*, u.legal_name, u.preferred_name FROM audit_packages p LEFT JOIN users u ON u.id = p.generated_by WHERE p.case_id = ? ORDER BY p.id DESC').all(c.id);
  const cas = db.prepare('SELECT * FROM corrective_actions WHERE audit_case_id = ? ORDER BY id').all(c.id);
  const who = (id) => C.nameOf(db, id); const people = admins(db);
  const counts = TASK_STATUS.map((s) => [s, tasks.filter((t) => t.status === s).length]).filter(([, n]) => n);
  const closed = c.status === 'Closed';
  res.page({
    title: `${c.number} ${c.name}`, wide: true,
    body: html`${head(req, 'audits', html`${c.number} · ${c.name}`, html`${casePill(c.status)}<a class="btn btn-primary" href="/compliance/packages/new?case=${c.id}">Generate audit package</a>`)}
    ${c.practice ? practiceBanner : ''}${C.holdBanner(db, { audit_case: c.id })}
    <div class="cols"><section class="card"><h2>Request</h2><dl class="kv"><dt>Authority</dt><dd>${c.authority}</dd><dt>Contact</dt><dd>${c.contact || ''}</dd><dt>Reference</dt><dd>${c.reference || ''}</dd>
        <dt>Received</dt><dd>${fmtDate(c.received_date)}</dd><dt>Response due</dt><dd class="${c.deadline && c.deadline < pacificToday() && !closed ? 'txt-critical' : ''}">${fmtDate(c.deadline) || 'Not set'}</dd>
        <dt>Requested period</dt><dd>${c.period_from || c.period_to ? `${fmtDate(c.period_from) || 'start'} – ${fmtDate(c.period_to) || 'today'}` : 'Not set'}</dd><dt>Assigned</dt><dd>${who(c.assigned_to) || 'Not assigned'}</dd>
        ${c.notes ? html`<dt>Internal notes</dt><dd class="pre">${rich(c.notes)}</dd>` : ''}
        ${c.submitted_at ? html`<dt>Submitted</dt><dd>${fmtDateTime(c.submitted_at)} by ${who(c.submitted_by)} · ${c.submission_method || ''}${c.submission_note ? html`<div class="pre">${rich(c.submission_note)}</div>` : ''}</dd>` : ''}</dl>
        <p><a href="/compliance/audits/${c.id}/edit">Edit details</a>${has(req, 'holds.manage') ? html` · <a href="/compliance/holds">Place a preservation hold</a>` : ''}</p></section>
      <section class="card"><h2>Status</h2>${!closed || true ? html`<form method="post" action="/compliance/audits/${c.id}/status" class="stack">${csrfField(req)}
        ${field('Status', html`<select name="status">${options(CASE_STATUS.filter((s) => s !== 'Submitted' || c.submitted_at), c.status)}</select>`)}${field('Comment', html`<input name="comment" maxlength="500">`)}<div><button class="btn">Update status</button></div></form>` : ''}
        ${!c.practice && !c.submitted_at ? html`<form method="post" action="/compliance/audits/${c.id}/submitted" class="stack box">${csrfField(req)}<h3>Record Submission</h3>
          <p class="small muted">Record what you sent, after you send it. Crew Central does not transmit anything to the regulator.</p>
          <div class="grid-2">${field('Date and time sent', html`<input type="datetime-local" name="submitted_at" required>`)}${field('How it was sent', html`<input name="method" required maxlength="120" placeholder="e.g. Secure upload portal, email to auditor">`)}</div>
          ${field('Package', html`<select name="package_id">${options(pkgs.filter((p) => ['Generated', 'Finalized'].includes(p.status)).map((p) => [p.id, `${p.number} v${p.version} (${p.status})`]), null, { blank: 'No package / sent separately' })}</select>`)}
          ${field('What was sent', html`<textarea name="note" rows="2" maxlength="1000" required></textarea>`)}
          <label class="check"><input type="checkbox" name="confirm" value="1" required> I personally sent (or confirmed the sending of) these records to the regulator.</label><div><button class="btn btn-primary">Record submission</button></div></form>` : ''}</section></div>
    <section class="card"><h2>Requested Records <span class="count">${tasks.length}</span></h2>
      ${counts.length ? html`<p class="small">${counts.map(([s, n]) => `${s}: ${n}`).join(' · ')}</p>` : ''}
      ${tasks.length ? html`<div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Requested record</th><th>Assigned</th><th>Due</th><th>Status</th><th>Located / verified</th><th>Update</th></tr></thead><tbody>
        ${tasks.map((t) => html`<tr><td>${t.description}${t.note ? html`<div class="muted">${t.note}</div>` : ''}</td><td>${t.legal_name ? displayName(t) : ''}</td><td>${fmtDate(t.due_date)}</td><td>${pill(t.status, t.status === 'Included' || t.status === 'Verified' ? 'ok' : t.status === 'Not available' ? 'critical' : t.status === 'External records' ? 'important' : 'info')}</td>
          <td class="muted">${t.located_at ? `Located ${fmtDate(t.located_at)} by ${who(t.located_by)}` : ''}${t.verified_at ? html`<br>Verified ${fmtDate(t.verified_at)} by ${who(t.verified_by)}` : ''}</td>
          <td><form method="post" action="/compliance/audits/${c.id}/tasks/${t.id}" class="row-form">${csrfField(req)}<select name="status" aria-label="Status">${options(TASK_STATUS, t.status)}</select><select name="assigned_to" aria-label="Assigned">${options(people, t.assigned_to, { blank: 'Unassigned' })}</select>
            <input name="note" maxlength="300" placeholder="Where it is / note" value="${t.note || ''}"><button class="btn btn-sm">Save</button></form></td></tr>`)}
      </tbody></table></div>` : empty('No requested records listed yet.')}
      <form method="post" action="/compliance/audits/${c.id}/tasks" class="row-form">${csrfField(req)}<input name="description" required maxlength="500" placeholder="Add a requested record, e.g. Pre-trip inspections for Unit 2, March–May"><select name="assigned_to" aria-label="Assigned">${options(people, c.assigned_to, { blank: 'Unassigned' })}</select><input type="date" name="due_date" value="${c.deadline || ''}" aria-label="Due"><button class="btn">Add</button></form></section>
    <div class="cols"><section class="card"><h2>Audit Packages</h2>${pkgs.length ? html`<ul class="plain">${pkgs.map((p) => html`<li><a href="/compliance/packages/${p.id}">${p.number} v${p.version}</a> · ${pill(p.status, p.status === 'Submitted' ? 'ok' : p.status === 'Draft' ? 'muted' : 'info')} ${p.generated_at ? `· ${fmtDateTime(p.generated_at)}` : ''}</li>`)}</ul>` : empty('No packages yet.')}
        <a class="btn" href="/compliance/packages/new?case=${c.id}">Generate audit package</a></section>
      <section class="card"><h2>Corrective Actions</h2>${cas.length ? html`<ul class="plain">${cas.map((a) => html`<li><a href="/compliance/corrective/${a.id}">${a.number}</a> · ${a.issue.slice(0, 80)} · ${caPill(a.status)}</li>`)}</ul>` : empty('None linked.')}
        ${has(req, 'compliance.manage') ? html`<a class="btn" href="/compliance/corrective/new?case=${c.id}">New corrective action</a>` : ''}</section></div>
    <section class="card"><h2>Correspondence and Attachments</h2>
      <form method="post" action="/compliance/audits/${c.id}/correspondence" enctype="multipart/form-data" class="stack">${csrfField(req)}
        <div class="grid-3">${field('Direction', html`<select name="direction">${options([['received', 'Received from the regulator'], ['sent', 'Sent to the regulator'], ['internal', 'Internal note or call']], 'received')}</select>`)}${field('Date', html`<input type="date" name="corr_date" value="${pacificToday()}">`)}${field('Files (letters, emails saved as PDF)', html`<input type="file" name="files" multiple>`)}</div>
        ${field('Summary', html`<textarea name="summary" required rows="2" maxlength="2000"></textarea>`)}<div><button class="btn">Add to the record</button></div></form>
      ${files.length ? html`<h3>Files</h3><ul class="plain">${files.map((f) => html`<li><a href="/files/${f.id}">${f.original_name}</a> · ${f.label || ''} · ${fmtDateTime(f.uploaded_at)}</li>`)}</ul>` : ''}</section>
    <section class="card"><h2>Complete Case History</h2><ul class="plain">${ev.map((e) => html`<li><span class="muted small">${fmtDateTime(e.at)}</span> · ${e.legal_name ? displayName(e) : 'System'} · <b>${e.kind}</b>${e.direction ? ` (${e.direction}${e.corr_date ? `, ${fmtDate(e.corr_date)}` : ''})` : ''}${e.to_status && e.to_status !== e.from_status ? ` · ${e.from_status ? `${e.from_status} → ` : ''}${e.to_status}` : ''}${e.comment ? html` · <div class="pre">${rich(e.comment)}</div>` : ''}</li>`)}</ul>
      <a href="/reports/audit-case-history?case=${c.id}&run=1">Download case history</a></section>`,
  });
});
r.get('/compliance/audits/:id/edit', AUD, (req, res, next) => {
  let c; try { c = loadCase(req, req.params.id); } catch (e) { return next(e); }
  res.page({ title: 'Edit Audit Case', body: html`${head(req, 'audits', `Edit ${c.number}`)}${caseForm(req, c)}` });
});
r.post('/compliance/audits/:id/edit', AUD, (req, res, next) => {
  const { db, audit } = req.app.locals;
  let c; let f; try { c = loadCase(req, req.params.id); f = readCase(req.body); } catch (e) { return next(e); }
  if (c.practice && !/practice/i.test(f.name)) f.name = `PRACTICE: ${f.name}`;
  const { diff } = require('../audit'); const ch = diff(c, f, Object.keys(f));
  db.transaction(() => {
    db.prepare(`UPDATE audit_cases SET ${Object.keys(f).map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...Object.values(f), nowIso(), c.id);
    caseEvent(db, c.id, req.user.id, 'details changed', { comment: `Changed: ${Object.keys(ch.after).join(', ') || 'nothing'}${str(req.body.reason, 300) ? `. ${str(req.body.reason, 300)}` : ''}` });
  })();
  audit.log(req, 'audit_case.updated', { entityType: 'audit_case', entityId: c.id, before: ch.before, after: ch.after, reason: str(req.body.reason, 300) || null });
  res.redirect(`/compliance/audits/${c.id}`);
});
r.post('/compliance/audits/:id/status', AUD, (req, res, next) => {
  const { db, audit } = req.app.locals;
  let c; try { c = loadCase(req, req.params.id); } catch (e) { return next(e); }
  const to = CASE_STATUS.includes(req.body.status) ? req.body.status : null; const comment = str(req.body.comment, 500);
  if (!to) return next(new HttpError(400, 'Choose a status.'));
  if (to === 'Submitted' && !c.submitted_at) return next(new HttpError(400, 'Use "Record submission" to mark the case submitted.'));
  if (to === c.status && !comment) return res.redirect(`/compliance/audits/${c.id}`);
  db.transaction(() => {
    db.prepare('UPDATE audit_cases SET status = ?, closed_at = ?, updated_at = ? WHERE id = ?').run(to, to === 'Closed' ? nowIso() : null, nowIso(), c.id);
    caseEvent(db, c.id, req.user.id, to === c.status ? 'note' : 'status changed', { from: c.status, to, comment });
  })();
  audit.log(req, 'audit_case.status', { entityType: 'audit_case', entityId: c.id, before: { status: c.status }, after: { status: to }, reason: comment || null });
  res.redirect(`/compliance/audits/${c.id}`);
});
r.post('/compliance/audits/:id/tasks', AUD, (req, res, next) => {
  const { db, audit } = req.app.locals;
  let c; try { c = loadCase(req, req.params.id); } catch (e) { return next(e); }
  const d = str(req.body.description, 500); if (!d) return next(new HttpError(400, 'Describe the requested record.'));
  const id = db.prepare('INSERT INTO audit_case_tasks (case_id, description, assigned_to, due_date, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?)').run(c.id, d, Number(req.body.assigned_to) || null, isYmd(req.body.due_date) ? req.body.due_date : null, req.user.id, nowIso(), nowIso()).lastInsertRowid;
  caseEvent(db, c.id, req.user.id, 'requested record added', { comment: d });
  audit.log(req, 'audit_case.task_added', { entityType: 'audit_case', entityId: c.id, after: { task: Number(id), description: d } });
  res.redirect(`/compliance/audits/${c.id}`);
});
r.post('/compliance/audits/:id/tasks/:tid', AUD, (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  let c; try { c = loadCase(req, req.params.id); } catch (e) { return next(e); }
  const t = db.prepare('SELECT * FROM audit_case_tasks WHERE id = ? AND case_id = ?').get(Number(req.params.tid), c.id);
  if (!t) return next(new HttpError(404, 'Task not found.'));
  const to = TASK_STATUS.includes(req.body.status) ? req.body.status : t.status; const note = str(req.body.note, 300) || null; const asg = Number(req.body.assigned_to) || null;
  const now = nowIso();
  db.prepare(`UPDATE audit_case_tasks SET status = ?, note = ?, assigned_to = ?, located_by = CASE WHEN ? IN ('Located','Verified','Included') AND located_at IS NULL THEN ? ELSE located_by END,
    located_at = CASE WHEN ? IN ('Located','Verified','Included') AND located_at IS NULL THEN ? ELSE located_at END,
    verified_by = CASE WHEN ? IN ('Verified','Included') AND verified_at IS NULL THEN ? ELSE verified_by END, verified_at = CASE WHEN ? IN ('Verified','Included') AND verified_at IS NULL THEN ? ELSE verified_at END, updated_at = ? WHERE id = ?`)
    .run(to, note, asg, to, req.user.id, to, now, to, req.user.id, to, now, now, t.id);
  if (to !== t.status || note !== t.note || asg !== t.assigned_to) caseEvent(db, c.id, req.user.id, 'requested record updated', { comment: `${t.description}: ${t.status !== to ? `${t.status} → ${to}` : to}${note ? ` (${note})` : ''}` });
  audit.log(req, 'audit_case.task_updated', { entityType: 'audit_case', entityId: c.id, before: { status: t.status }, after: { task: t.id, status: to, assigned_to: asg } });
  if (asg && asg !== t.assigned_to && asg !== req.user.id) svc.notify([asg], { kind: 'compliance', title: `Collect records for ${c.number}`, body: t.description, link: `/compliance/audits/${c.id}` });
  res.redirect(`/compliance/audits/${c.id}`);
});
r.post('/compliance/audits/:id/correspondence', AUD, (req, res, next) => {
  const { db, audit, saveUploads } = req.app.locals;
  let c; try { c = loadCase(req, req.params.id); } catch (e) { return next(e); }
  const summary = str(req.body.summary, 2000); if (!summary) return next(new HttpError(400, 'Summarize the correspondence.'));
  const dir = ['received', 'sent', 'internal'].includes(req.body.direction) ? req.body.direction : 'internal';
  const fids = saveUploads(req, 'audit_case_doc', 'audit_case', c.id);
  fids.forEach((fid) => ops.label(db, fid, dir === 'internal' ? 'Internal note' : `Correspondence ${dir}`));
  caseEvent(db, c.id, req.user.id, 'correspondence', { comment: `${summary}${fids.length ? ` [${fids.length} file(s)]` : ''}`, direction: dir, corr_date: isYmd(req.body.corr_date) ? req.body.corr_date : null });
  audit.log(req, 'audit_case.correspondence', { entityType: 'audit_case', entityId: c.id, after: { direction: dir, files: fids.length } });
  res.redirect(`/compliance/audits/${c.id}`);
});
r.post('/compliance/audits/:id/submitted', AUD, (req, res, next) => {
  const { db, audit } = req.app.locals;
  let c; try { c = loadCase(req, req.params.id); } catch (e) { return next(e); }
  if (c.practice) return next(new HttpError(400, 'A practice audit cannot be marked as submitted.'));
  const at = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(req.body.submitted_at || '') ? new Date(`${req.body.submitted_at}:00`).toISOString() : null;
  const method = str(req.body.method, 120); const note = str(req.body.note, 1000);
  if (!at || !method || !note || !req.body.confirm) return next(new HttpError(400, 'Enter when and how it was sent, what was sent, and confirm.'));
  const pkg = Number(req.body.package_id) ? db.prepare("SELECT * FROM audit_packages WHERE id = ? AND case_id = ? AND status IN ('Generated','Finalized')").get(Number(req.body.package_id), c.id) : null;
  db.transaction(() => {
    db.prepare("UPDATE audit_cases SET status = 'Submitted', submitted_at = ?, submitted_by = ?, submission_method = ?, submission_note = ?, updated_at = ? WHERE id = ?").run(at, req.user.id, method, note, nowIso(), c.id);
    if (pkg) db.prepare("UPDATE audit_packages SET status = 'Submitted', finalized_at = COALESCE(finalized_at, ?), finalized_by = COALESCE(finalized_by, ?), submitted_at = ?, submitted_by = ?, submission_note = ?, updated_at = ? WHERE id = ?").run(nowIso(), req.user.id, at, req.user.id, `${method}: ${note}`, nowIso(), pkg.id);
    caseEvent(db, c.id, req.user.id, 'submission recorded', { from: c.status, to: 'Submitted', comment: `${method}. ${note}${pkg ? ` Package ${pkg.number} v${pkg.version} (SHA-256 ${pkg.zip_sha256}).` : ''}` });
  })();
  audit.log(req, 'audit_case.submitted', { entityType: 'audit_case', entityId: c.id, after: { submitted_at: at, method, package: pkg ? pkg.number : null }, reason: note });
  res.flash('ok', 'Submission recorded.');
  res.redirect(`/compliance/audits/${c.id}`);
});

// ================= Audit packages =================
r.get('/compliance/packages', AUD, (req, res) => {
  const { db } = req.app.locals;
  const rows = db.prepare('SELECT p.*, u.legal_name, u.preferred_name, c.number case_number FROM audit_packages p LEFT JOIN users u ON u.id = p.generated_by LEFT JOIN audit_cases c ON c.id = p.case_id ORDER BY p.id DESC').all();
  res.page({
    title: 'Audit Packages', wide: true,
    body: html`${head(req, 'packages', 'Audit packages', html`<a class="btn btn-primary btn-lg" href="/compliance/packages/new">Generate UTC Audit Package</a>`)}
    <p class="muted">Every generated package is kept exactly as it was produced: the stored ZIP, its checksum, the master index, what was included, excluded and missing. Downloading an archived package always returns that original file; it is never rebuilt from today's records. To change a package, create a new version.</p>
    <section class="card">${rows.length ? html`<div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Package</th><th>Audit</th><th>Case</th><th>Period</th><th>Generated</th><th>Files</th><th>Status</th></tr></thead><tbody>
      ${rows.map((p) => { const ct = C.json(p.counts_json, {}); return html`<tr><td>${p.practice ? html`${pill('PRACTICE', 'muted')} ` : ''}<a href="/compliance/packages/${p.id}">${p.number}</a> v${p.version}</td><td>${p.name}<div class="muted">${p.authority || ''}${p.reference ? ` · ${p.reference}` : ''}</div></td>
        <td>${p.case_number ? html`<a href="/compliance/audits/${p.case_id}">${p.case_number}</a>` : ''}</td><td>${fmtDate(p.period_from) || 'start'} – ${fmtDate(p.period_to) || 'today'}</td>
        <td>${p.generated_at ? html`${fmtDateTime(p.generated_at)}<div class="muted">${displayName(p)}</div>` : html`<span class="muted">Not generated</span>`}</td><td>${ct.files || ''}</td><td>${pill(p.status, p.status === 'Submitted' ? 'ok' : p.status === 'Draft' ? 'muted' : p.status === 'Superseded' ? 'muted' : 'info')}</td></tr>`; })}
    </tbody></table></div>` : empty('No audit packages yet.')}</section>`,
  });
});

function pkgForm(req, pkg, cs) {
  const { db } = req.app.locals;
  const pc = pkg ? C.json(pkg.config_json, {}) : { categories: P.CATEGORIES.map((c) => c.key).filter((k) => k !== 'audit_trail'), formats: ['pdf', 'xlsx'] };
  const v = (k) => (pkg ? pkg[k] : cs ? { name: cs.name, authority: cs.authority, reference: cs.reference, period_from: cs.period_from, period_to: cs.period_to }[k] : '') || '';
  const { REPORTS } = require('../reports/definitions'); const { canRun } = require('./reports');
  const L = pickLists(db);
  const drivers = db.prepare('SELECT d.user_id id, u.legal_name, u.employee_number FROM driver_profiles d JOIN users u ON u.id = d.user_id ORDER BY u.legal_name').all().map((d) => [d.id, `${d.legal_name}${empNo(d.employee_number, ' (', ')')}`]);
  const folders = [...new Set(P.CATEGORIES.map((c) => c.folder))];
  const practice = pkg ? pkg.practice : cs ? cs.practice : req.query.practice === '1';
  return html`<form method="post" action="${pkg ? `/compliance/packages/${pkg.id}/config` : '/compliance/packages'}" class="card stack">${csrfField(req)}
    ${practice ? practiceBanner : ''}<input type="hidden" name="case_id" value="${cs ? cs.id : ''}"><input type="hidden" name="practice" value="${practice ? '1' : ''}">
    ${cs ? html`<p>For audit case <a href="/compliance/audits/${cs.id}">${cs.number} ${cs.name}</a>.</p>` : ''}
    <div class="grid-3">${field('Audit name', html`<input name="name" required maxlength="200" value="${v('name')}">`)}${field('Requesting regulatory authority', html`<input name="authority" maxlength="200" value="${v('authority') || 'Washington Utilities and Transportation Commission'}">`)}${field('Regulatory request reference number', html`<input name="reference" maxlength="100" value="${v('reference')}">`)}</div>
    <div class="grid-2">${field('Audit start date', html`<input type="date" name="period_from" value="${v('period_from')}">`)}${field('Audit end date', html`<input type="date" name="period_to" value="${v('period_to')}">`)}</div>
    <h3>Limit to (Leave Empty to Include Every Authorized Record)</h3>
    <div class="grid-3">${field('Company locations', html`<select name="locations" multiple size="3">${options(db.prepare('SELECT id, name FROM locations ORDER BY name').all().map((l) => [l.id, l.name]), pc.locations || [])}</select>`)}
      ${field('Employees', html`<select name="employees" multiple size="6">${options(L.users, pc.employees || [])}</select>`)}
      ${field('Drivers', html`<select name="drivers" multiple size="6">${options(drivers, pc.drivers || [])}</select>`)}</div>
    <div class="grid-2">${field('Vehicles', html`<select name="vehicles" multiple size="5">${options(L.vehicles, pc.vehicles || [])}</select>`)}
      ${field('Job reference numbers (one per line: Crew Central job numbers or SmartMoving references)', html`<textarea name="job_refs" rows="4" maxlength="4000">${pc.job_refs || ''}</textarea>`)}</div>
    <p class="small muted">Hold Ctrl (Windows) or ⌘ (Mac) to choose several.</p>
    <h3>Package Categories</h3>
    <div class="btn-row small"><label class="check"><input type="checkbox" name="categories" value="__all"> Select all authorized records</label></div>
    <ul class="pkg-tree">${folders.map((fd) => html`<li><b>${P.folderName(fd)}</b><ul>${P.CATEGORIES.filter((c) => c.folder === fd).map((c) => html`<li><label class="check"><input type="checkbox" name="categories" value="${c.key}" ${(pc.categories || []).includes(c.key) ? 'checked' : ''}> ${c.label}</label></li>`)}</ul></li>`)}
      <li><b>${P.folderName('17')}</b><div class="small muted">Always included: missing and outstanding documentation, exceptions, external records, exclusions and export failures.</div></li></ul>
    ${field('Additional requested records (folder 18)', html`<select name="extra_reports" multiple size="8">${options(REPORTS.filter((x) => !x.hidden && canRun(req.user, x)).map((x) => [x.key, `${x.group}: ${x.title}`]), pc.extra_reports || [])}</select>`)}
    ${field('Requested supporting records (notes copied from the request)', html`<textarea name="requested" rows="3" maxlength="4000">${pc.requested || ''}</textarea>`)}
    <div class="grid-2">${field('Report formats', html`<div>${P.FORMATS.map(([k, l]) => html`<label class="check"><input type="checkbox" name="formats" value="${k}" ${(pc.formats || ['pdf']).includes(k) ? 'checked' : ''}> ${l}</label> `)}</div>`)}
      ${has(req, 'incidents.medical') ? field('Restricted information', html`<label class="check"><input type="checkbox" name="include_medical" value="1" ${pc.include_medical ? 'checked' : ''}> Include injury and medical details (only if this request specifically requires them)</label>`) : ''}</div>
    <p class="small muted">Employee messages, confidential management notes and unrelated personnel records are never added automatically.</p>
    <div class="btn-row"><button class="btn btn-primary btn-lg">Preview package contents</button><a class="btn btn-quiet" href="${cs ? `/compliance/audits/${cs.id}` : '/compliance/packages'}">Cancel</a></div></form>`;
}
function readPkg(req) {
  const { db } = req.app.locals; const b = req.body;
  const name = str(b.name, 200); if (!name) throw new HttpError(400, 'Give the audit a name.');
  let cats = toArray(b.categories);
  if (cats.includes('__all')) cats = P.CATEGORIES.map((c) => c.key);
  cats = cats.filter((k) => P.CATEGORIES.some((c) => c.key === k));
  const jobRefs = String(b.job_refs || '').split(/[\n,]+/).map((x) => x.trim()).filter(Boolean).slice(0, 300);
  const jobs = []; const unknown = [];
  for (const ref of jobRefs) { const j = db.prepare('SELECT id FROM jobs WHERE number = ? OR job_ref = ?').get(ref, ref); if (j) jobs.push(j.id); else unknown.push(ref); }
  const { REPORTS } = require('../reports/definitions');
  const pc = { locations: ids(b.locations), employees: ids(b.employees), drivers: ids(b.drivers), vehicles: ids(b.vehicles), jobs: [...new Set(jobs)], job_refs: jobRefs.join('\n'), unknown_jobs: unknown,
    categories: cats, extra_reports: toArray(b.extra_reports).filter((k) => REPORTS.some((x) => x.key === k && !x.hidden)), requested: str(b.requested, 4000) || null,
    formats: toArray(b.formats).filter((f) => P.FORMATS.some(([k]) => k === f)), include_medical: !!(b.include_medical && has(req, 'incidents.medical')) };
  if (!pc.formats.length) pc.formats = ['pdf'];
  if (!pc.categories.length && !pc.extra_reports.length) throw new HttpError(400, 'Choose at least one package category.');
  let pf = isYmd(b.period_from) ? b.period_from : null; let pt = isYmd(b.period_to) ? b.period_to : null;
  if (pf && pt && pf > pt) [pf, pt] = [pt, pf];
  return { name, authority: str(b.authority, 200) || null, reference: str(b.reference, 100) || null, period_from: pf, period_to: pt, config_json: JSON.stringify(pc) };
}
r.get('/compliance/packages/new', AUD, (req, res) => {
  const cs = Number(req.query.case) ? req.app.locals.db.prepare('SELECT * FROM audit_cases WHERE id = ?').get(Number(req.query.case)) : null;
  res.page({ title: 'Generate UTC Audit Package', wide: true, body: html`${head(req, 'packages', 'Generate UTC Audit Package')}<p class="muted">Step 1 of 3: choose what the request covers. Next you will preview exactly what the package will contain, remove anything unnecessary, and then generate it.</p>${pkgForm(req, null, cs)}` });
});
r.post('/compliance/packages', AUD, (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  let f; try { f = readPkg(req); } catch (e) { return next(e); }
  const cs = Number(req.body.case_id) ? db.prepare('SELECT * FROM audit_cases WHERE id = ?').get(Number(req.body.case_id)) : null;
  const practice = cs ? cs.practice : req.body.practice ? 1 : 0;
  if (practice && !/practice/i.test(f.name)) f.name = `PRACTICE: ${f.name}`;
  const number = svc.nextNumber('audit_packages', practice ? 'PKG-P' : 'PKG-');
  const id = db.prepare(`INSERT INTO audit_packages (number, case_id, version, name, authority, reference, period_from, period_to, config_json, practice, created_by, created_at, updated_at) VALUES (?,?,1,?,?,?,?,?,?,?,?,?,?)`)
    .run(number, cs ? cs.id : null, f.name, f.authority, f.reference, f.period_from, f.period_to, f.config_json, practice, req.user.id, nowIso(), nowIso()).lastInsertRowid;
  audit.log(req, 'audit_package.drafted', { entityType: 'audit_package', entityId: Number(id), after: { number, ...f } });
  res.redirect(`/compliance/packages/${id}`);
});
function loadPkg(req, id) { const p = req.app.locals.db.prepare('SELECT * FROM audit_packages WHERE id = ?').get(Number(id)); if (!p) throw new HttpError(404, 'Package not found.'); return p; }
r.get('/compliance/packages/:id/edit', AUD, (req, res, next) => {
  let p; try { p = loadPkg(req, req.params.id); } catch (e) { return next(e); }
  if (p.status !== 'Draft') return res.redirect(`/compliance/packages/${p.id}`);
  const cs = p.case_id ? req.app.locals.db.prepare('SELECT * FROM audit_cases WHERE id = ?').get(p.case_id) : null;
  res.page({ title: 'Edit Package', wide: true, body: html`${head(req, 'packages', `Edit ${p.number}`)}${pkgForm(req, p, cs)}` });
});
r.post('/compliance/packages/:id/config', AUD, (req, res, next) => {
  const { db, audit } = req.app.locals;
  let p; let f; try { p = loadPkg(req, req.params.id); f = readPkg(req); } catch (e) { return next(e); }
  if (p.status !== 'Draft') return next(new HttpError(400, 'A generated package cannot be changed. Create a new version.'));
  if (p.practice && !/practice/i.test(f.name)) f.name = `PRACTICE: ${f.name}`;
  db.prepare("UPDATE audit_packages SET name = ?, authority = ?, reference = ?, period_from = ?, period_to = ?, config_json = ?, exclusions_json = '{}', updated_at = ? WHERE id = ?").run(f.name, f.authority, f.reference, f.period_from, f.period_to, f.config_json, nowIso(), p.id);
  audit.log(req, 'audit_package.configured', { entityType: 'audit_package', entityId: p.id, after: f });
  res.redirect(`/compliance/packages/${p.id}`);
});

r.get('/compliance/packages/:id', AUD, (req, res, next) => {
  if (!/^\d+$/.test(req.params.id)) return next('route');
  const { db } = req.app.locals;
  let p; try { p = loadPkg(req, req.params.id); } catch (e) { return next(e); }
  const cs = p.case_id ? db.prepare('SELECT * FROM audit_cases WHERE id = ?').get(p.case_id) : null;
  const pc = C.json(p.config_json, {}); const who = (id) => C.nameOf(db, id);
  const versions = db.prepare('SELECT id, number, version, status FROM audit_packages WHERE number = ? OR id = ? OR parent_id = ? ORDER BY version').all(p.number, p.parent_id || 0, p.id);
  const scope = html`<dl class="kv small"><dt>Audit</dt><dd>${p.name}</dd><dt>Authority</dt><dd>${p.authority || ''}</dd><dt>Reference</dt><dd>${p.reference || ''}</dd><dt>Period</dt><dd>${fmtDate(p.period_from) || 'Beginning of records'} – ${fmtDate(p.period_to) || 'date generated'}</dd>
    ${cs ? html`<dt>Audit case</dt><dd><a href="/compliance/audits/${cs.id}">${cs.number} ${cs.name}</a></dd>` : ''}<dt>Categories</dt><dd>${(pc.categories || []).map((k) => (P.CATEGORIES.find((c) => c.key === k) || {}).label).filter(Boolean).join(', ')}${(pc.extra_reports || []).length ? ` + ${pc.extra_reports.length} additional reports` : ''}</dd>
    <dt>Limited to</dt><dd>${[pc.locations && pc.locations.length && `${pc.locations.length} location(s)`, pc.employees && pc.employees.length && `${pc.employees.length} employee(s)`, pc.drivers && pc.drivers.length && `${pc.drivers.length} driver(s)`, pc.vehicles && pc.vehicles.length && `${pc.vehicles.length} vehicle(s)`, pc.jobs && pc.jobs.length && `${pc.jobs.length} job(s)`].filter(Boolean).join(', ') || 'All authorized records'}</dd>
    <dt>Formats</dt><dd>${(pc.formats || []).map((f) => f.toUpperCase()).join(', ')}</dd>${pc.requested ? html`<dt>Requested</dt><dd class="pre">${rich(pc.requested)}</dd>` : ''}
    ${(pc.unknown_jobs || []).length ? html`<dt>Job references not found</dt><dd class="txt-critical">${pc.unknown_jobs.join(', ')} (listed in folder 17 as external records to retrieve)</dd>` : ''}</dl>`;
  if (p.status === 'Draft') {
    let pl; try { pl = P.plan(req, p); } catch (e) { return next(e); }
    const t = pl.totals;
    const byFolder = [...new Set([...pl.reports.map((x) => x.folder), ...pl.files.map((x) => x.folder)])].sort();
    return res.page({
      title: `Preview ${p.number}`, wide: true,
      body: html`${head(req, 'packages', html`Preview: ${p.number}`, html`<a class="btn" href="/compliance/packages/${p.id}/edit">Change selections</a>`)}
      ${p.practice ? practiceBanner : ''}<p class="muted">Step 2 of 3: review what will be included. Untick anything that is not needed for this request (a reason is recorded), then generate the package.</p>
      <section class="card">${scope}</section>
      <section class="tiles">
        <div class="tile"><div class="tile-v">${t.records}</div><div class="tile-l">Records selected (in ${t.reports} reports)</div></div>
        <div class="tile"><div class="tile-v">${t.documents}</div><div class="tile-l">Supporting documents</div></div>
        <div class="tile"><div class="tile-v">${t.photos}</div><div class="tile-l">Photographs</div></div>
        <div class="tile ${t.missing ? 'critical' : ''}"><div class="tile-v">${t.missing}</div><div class="tile-l">Missing documentation</div></div>
        <div class="tile ${t.incomplete ? 'attention' : ''}"><div class="tile-v">${t.incomplete}</div><div class="tile-l">Incomplete or outstanding</div></div>
        <div class="tile"><div class="tile-v">${t.restricted}</div><div class="tile-l">Restricted record types excluded</div></div>
        <div class="tile ${t.external ? 'attention' : ''}"><div class="tile-v">${t.external + (pc.unknown_jobs || []).length}</div><div class="tile-l">External records requiring retrieval</div></div>
      </section>
      <form method="post" action="/compliance/packages/${p.id}/generate" class="stack">${csrfField(req)}
        ${byFolder.map((fd) => html`<section class="card"><h2>${P.folderName(fd)}</h2>
          ${pl.reports.filter((x) => x.folder === fd).length ? html`<h3>Generated Reports</h3><ul class="plain">${pl.reports.filter((x) => x.folder === fd).map((x) => html`<li><label class="check"><input type="checkbox" name="keep" value="${x.id}" checked> ${x.title} <span class="muted">· ${x.error ? html`<b class="txt-critical">error: ${x.error}</b>` : `${x.count} record${x.count === 1 ? '' : 's'}`}</span></label></li>`)}</ul>` : ''}
          ${pl.files.filter((x) => x.folder === fd).length ? html`<h3>Original Supporting Documents</h3><ul class="plain small">${pl.files.filter((x) => x.folder === fd).map((x) => html`<li><label class="check"><input type="checkbox" name="keep" value="${x.id}" checked> ${x.title} <span class="muted">· ${x.related || ''} · ${x.date || ''} · ${x.row.original_name}${x.image ? ' · photo' : ''}</span></label></li>`)}</ul>` : ''}</section>`)}
        <section class="card"><h2>${P.folderName('17')}</h2>
          ${pl.gaps.length ? html`<ul class="plain small">${pl.gaps.slice(0, 60).map((g) => html`<li>${g.exception ? pill(g.shown, 'muted') : C.statusPill(g.status)} ${g.record} ${g.employee ? `· ${g.employee}` : ''} ${g.vehicle ? `· ${g.vehicle}` : ''} · ${g.reason}</li>`)}</ul>${pl.gaps.length > 60 ? html`<p class="small">…and ${pl.gaps.length - 60} more in the package.</p>` : ''}` : empty('No missing or outstanding documentation found by the active requirements for these records.')}
          ${pl.external.length ? html`<h3>Records Kept Outside Crew Central</h3><ul class="plain small">${pl.external.map((x) => html`<li>${x}</li>`)}</ul>` : ''}
          <h3>Restricted Records Not Included Automatically</h3><ul class="plain small">${pl.restricted.map((x) => html`<li>${x}</li>`)}</ul>
          ${pl.skipped.length ? html`<h3>Not Included (Permission)</h3><ul class="plain small">${pl.skipped.map((x) => html`<li>${x}</li>`)}</ul>` : ''}</section>
        <input type="hidden" name="all_ids" value="${[...pl.reports.map((x) => x.id), ...pl.files.map((x) => x.id)].join('|')}">
        <section class="card">${field('Reason for anything you unticked (recorded in the package)', html`<input name="exclusion_reason" maxlength="500" placeholder="e.g. Outside the scope of the regulator's request">`)}
          <p class="small">Step 3 of 3: generating creates the ZIP once and stores it permanently with its checksum. Large packages can take a minute.</p>
          <div class="btn-row"><button class="btn btn-primary btn-lg" data-once>Generate package</button></div></section>
      </form>`,
    });
  }
  const ct = C.json(p.counts_json, {}); const failures = C.json(p.failures_json, []); const ex = C.json(p.excluded_json, {});
  const items = db.prepare('SELECT * FROM audit_package_items WHERE package_id = ? ORDER BY id').all(p.id);
  const zipOk = p.file_id && (() => { const f = db.prepare('SELECT * FROM files WHERE id = ?').get(p.file_id); return f && fs.existsSync(path.join(req.app.locals.uploadDir, path.basename(f.stored_name))); })();
  res.page({
    title: `${p.number} audit package`, wide: true,
    body: html`${head(req, 'packages', html`${p.number} · version ${p.version}`, pill(p.status, p.status === 'Submitted' ? 'ok' : 'info'))}
    ${p.practice ? practiceBanner : ''}${C.holdBanner(db, { audit_case: p.case_id || -1, category: 'audit_packages' })}
    <div class="cols"><section class="card"><h2>Package</h2>${scope}
      <dl class="kv small"><dt>Generated</dt><dd>${fmtDateTime(p.generated_at)} by ${who(p.generated_by)}</dd><dt>ZIP checksum (SHA-256)</dt><dd><code class="wrap">${p.zip_sha256}</code></dd><dt>Size</dt><dd>${Math.round((p.zip_bytes || 0) / 1024).toLocaleString()} KB</dd>
        ${p.finalized_at ? html`<dt>Finalized</dt><dd>${fmtDateTime(p.finalized_at)} by ${who(p.finalized_by)}</dd>` : ''}${p.submitted_at ? html`<dt>Submitted</dt><dd>${fmtDateTime(p.submitted_at)} by ${who(p.submitted_by)}${p.submission_note ? ` · ${p.submission_note}` : ''}</dd>` : ''}</dl>
      <div class="btn-row">${zipOk ? html`<a class="btn btn-primary btn-lg" href="/compliance/packages/${p.id}/download">Download original package (ZIP)</a>` : html`<span class="txt-critical">The stored ZIP file is missing from storage. Restore it from backup.</span>`}
        <a class="btn" href="/compliance/packages/${p.id}/index.xlsx">Master index (Excel)</a><a class="btn" href="/compliance/packages/${p.id}/index.pdf">Master index (PDF)</a></div></section>
    <section class="card"><h2>Contents</h2><ul class="summary"><li><span>Files in package</span><b>${ct.files}</b></li><li><span>Generated reports</span><b>${ct.reports}</b></li><li><span>Records in reports</span><b>${ct.records}</b></li><li><span>Supporting documents</span><b>${ct.documents}</b></li><li><span>Photographs</span><b>${ct.photos}</b></li>
      <li><span>Missing documentation</span><b>${ct.missing}</b></li><li><span>Incomplete or outstanding</span><b>${ct.incomplete}</b></li><li><span>Removed by administrator</span><b>${(ex.removed || []).length}</b></li><li><span>External records to retrieve</span><b>${(ex.external || []).length}</b></li><li><span>Export failures</span><b class="${failures.length ? 'txt-critical' : ''}">${failures.length}</b></li></ul>
      ${failures.length ? html`<div class="flash flash-error"><b>Export failures (listed in folder 17):</b><ul>${failures.map((x) => html`<li>${x}</li>`)}</ul>Fix the cause, then create a new version to retry. This version is kept as generated.</div>` : ''}
      ${(ex.removed || []).length ? html`<details><summary>Removed by the preparing administrator (${ex.removed.length})</summary><ul class="small">${ex.removed.map((x) => html`<li>${x}</li>`)}</ul>${ex.reason ? html`<p class="small">Reason: ${ex.reason}</p>` : ''}</details>` : ''}</section></div>
    <section class="card"><h2>Actions</h2><div class="btn-row">
      ${p.status === 'Generated' ? html`<form method="post" action="/compliance/packages/${p.id}/finalize" class="inline">${csrfField(req)}<button class="btn" ${confirmAttr('Finalize this package? It is already preserved exactly; finalizing marks it as the version you intend to submit.')}>Finalize</button></form>` : ''}
      ${['Generated', 'Finalized'].includes(p.status) && !p.practice && !cs ? html`<form method="post" action="/compliance/packages/${p.id}/submitted" class="row-form">${csrfField(req)}<input type="date" name="date" required aria-label="Date sent"><input name="note" required maxlength="300" placeholder="How and to whom it was sent"><label class="check small"><input type="checkbox" name="confirm" value="1" required> I sent it</label><button class="btn">Record submission</button></form>` : ''}
      ${['Generated', 'Finalized', 'Submitted'].includes(p.status) ? html`<form method="post" action="/compliance/packages/${p.id}/new-version" class="inline">${csrfField(req)}<button class="btn" ${confirmAttr('Create a new version with the same selections? This version stays preserved exactly as it is.')}>Create new version</button></form>` : ''}
    </div>${cs && !p.practice && ['Generated', 'Finalized'].includes(p.status) ? html`<p class="small">Record the submission on the <a href="/compliance/audits/${cs.id}">audit case</a>.</p>` : ''}
      ${versions.length > 1 ? html`<p class="small">Versions: ${versions.map((x, i) => html`${i ? ' · ' : ''}<a href="/compliance/packages/${x.id}">v${x.version}</a> (${x.status})`)}</p>` : ''}</section>
    <section class="card"><h2>Master Document Index <span class="count">${items.length}</span></h2><div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Document ID</th><th>Title</th><th>Category</th><th>Employee, vehicle or job</th><th>Record date</th><th>Folder / filename</th><th>Status</th></tr></thead><tbody>
      ${items.slice(0, 300).map((i) => html`<tr><td>${i.doc_number}</td><td>${i.title}</td><td>${i.category}</td><td>${i.related || ''}</td><td>${i.record_date || ''}</td><td class="muted">${i.folder}/<br>${i.filename}</td><td>${i.record_status || ''}</td></tr>`)}
    </tbody></table></div>${items.length > 300 ? html`<p class="small">Showing 300 of ${items.length}. The index downloads list every file.</p>` : ''}</section>`,
  });
});
r.post('/compliance/packages/:id/generate', AUD, async (req, res, next) => {
  const { db, audit } = req.app.locals;
  let p; try { p = loadPkg(req, req.params.id); } catch (e) { return next(e); }
  if (p.status !== 'Draft') return res.redirect(`/compliance/packages/${p.id}`);
  const all = String(req.body.all_ids || '').split('|').filter(Boolean); const keep = new Set(toArray(req.body.keep));
  const removed = all.filter((x) => !keep.has(x));
  const reason = str(req.body.exclusion_reason, 500);
  if (removed.length && !reason) return next(new HttpError(400, 'You unticked some items. Give a reason so the package records why they were left out.'));
  db.prepare('UPDATE audit_packages SET exclusions_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify({ reports: removed.filter((x) => x.startsWith('r:')), files: removed.filter((x) => x.startsWith('f:')), reason: reason || null }), nowIso(), p.id);
  p = loadPkg(req, p.id);
  try {
    const out = await P.generate(req, p);
    audit.log(req, 'audit_package.generated', { entityType: 'audit_package', entityId: p.id, after: { number: p.number, version: p.version, files: out.items, failures: out.failures.length, sha256: out.sha, removed: removed.length }, reason: reason || null });
    res.flash(out.failures.length ? 'error' : 'ok', out.failures.length ? `Package generated with ${out.failures.length} export failure(s). They are listed below and in folder 17.` : `Package generated: ${out.items} files.`);
    res.redirect(`/compliance/packages/${p.id}`);
  } catch (e) { next(e); }
});
r.get('/compliance/packages/:id/download', AUD, (req, res, next) => {
  const { db, audit, uploadDir } = req.app.locals;
  let p; try { p = loadPkg(req, req.params.id); } catch (e) { return next(e); }
  const f = p.file_id && db.prepare('SELECT * FROM files WHERE id = ?').get(p.file_id);
  const full = f && path.join(uploadDir, path.basename(f.stored_name));
  if (!f || !fs.existsSync(full)) return next(new HttpError(404, 'The stored package file is missing. Restore it from backup.'));
  audit.log(req, 'audit_package.downloaded', { entityType: 'audit_package', entityId: p.id, after: { number: p.number, version: p.version, sha256: p.zip_sha256 } });
  res.set('Cache-Control', 'private, no-store');
  res.download(full, f.original_name);
});
r.get('/compliance/packages/:id/index.:fmt', AUD, async (req, res, next) => {
  const { db, audit, settings } = req.app.locals;
  let p; try { p = loadPkg(req, req.params.id); } catch (e) { return next(e); }
  if (!['xlsx', 'pdf'].includes(req.params.fmt) || p.status === 'Draft') return next(new HttpError(404, 'Not found.'));
  const { toPdf, toXlsx } = require('../reports/render');
  const items = db.prepare('SELECT * FROM audit_package_items WHERE package_id = ? ORDER BY id').all(p.id);
  const result = { columns: [{ key: 'doc_number', label: 'Document ID', w: 1 }, { key: 'title', label: 'Document title', w: 2 }, { key: 'category', label: 'Category', w: 1.2 }, { key: 'related', label: 'Employee, vehicle or job', w: 1.1 }, { key: 'record_date', label: 'Record date', w: 0.8 }, { key: 'filename', label: 'Filename', w: 1.8 }, { key: 'folder', label: 'Folder', w: 1.4 }, { key: 'record_status', label: 'Record status', w: 1.1 }, { key: 'sha256', label: 'SHA-256', w: 1.2 }], rows: items };
  const s = settings();
  const m = { companyName: s.company_name, title: `Master Document Index – ${p.number} v${p.version}${p.practice ? ' (PRACTICE)' : ''}`, number: p.number, period: `${p.period_from || 'Beginning of records'} to ${p.period_to || 'date generated'}`, filtersText: `${p.name}; ${p.authority || ''}; ${p.reference || ''}`, generatedAt: fmtDateTime(p.generated_at), generatedBy: C.nameOf(db, p.generated_by), confidentiality: s.report_confidentiality, confidentialityShort: 'CONFIDENTIAL', footer: s.report_footer, logoPath: null };
  audit.log(req, 'audit_package.index_downloaded', { entityType: 'audit_package', entityId: p.id, after: { format: req.params.fmt } });
  res.set('Cache-Control', 'private, no-store');
  if (req.params.fmt === 'xlsx') return res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').attachment(`${p.number}_v${p.version}_Master_Index.xlsx`).send(Buffer.from(await toXlsx(result, m)));
  res.type('application/pdf').attachment(`${p.number}_v${p.version}_Master_Index.pdf`).send(await toPdf(result, m));
});
r.post('/compliance/packages/:id/finalize', AUD, (req, res, next) => {
  const { db, audit } = req.app.locals;
  let p; try { p = loadPkg(req, req.params.id); } catch (e) { return next(e); }
  if (p.status !== 'Generated') return next(new HttpError(400, 'Only a generated package can be finalized.'));
  db.prepare("UPDATE audit_packages SET status = 'Finalized', finalized_at = ?, finalized_by = ?, updated_at = ? WHERE id = ?").run(nowIso(), req.user.id, nowIso(), p.id);
  if (p.case_id) caseEvent(db, p.case_id, req.user.id, 'package finalized', { comment: `${p.number} v${p.version}` });
  audit.log(req, 'audit_package.finalized', { entityType: 'audit_package', entityId: p.id });
  res.redirect(`/compliance/packages/${p.id}`);
});
r.post('/compliance/packages/:id/submitted', AUD, (req, res, next) => {
  const { db, audit } = req.app.locals;
  let p; try { p = loadPkg(req, req.params.id); } catch (e) { return next(e); }
  if (p.practice) return next(new HttpError(400, 'A practice package cannot be marked as submitted.'));
  if (!['Generated', 'Finalized'].includes(p.status) || p.case_id) return next(new HttpError(400, 'Record the submission on the audit case.'));
  const note = str(req.body.note, 300);
  if (!isYmd(req.body.date) || !note || !req.body.confirm) return next(new HttpError(400, 'Enter the date, how it was sent, and confirm.'));
  db.prepare("UPDATE audit_packages SET status = 'Submitted', finalized_at = COALESCE(finalized_at, ?), finalized_by = COALESCE(finalized_by, ?), submitted_at = ?, submitted_by = ?, submission_note = ?, updated_at = ? WHERE id = ?").run(nowIso(), req.user.id, `${req.body.date}T12:00:00.000Z`, req.user.id, note, nowIso(), p.id);
  audit.log(req, 'audit_package.submitted', { entityType: 'audit_package', entityId: p.id, reason: note });
  res.redirect(`/compliance/packages/${p.id}`);
});
r.post('/compliance/packages/:id/new-version', AUD, (req, res, next) => {
  const { db, audit } = req.app.locals;
  let p; try { p = loadPkg(req, req.params.id); } catch (e) { return next(e); }
  if (p.status === 'Draft') return res.redirect(`/compliance/packages/${p.id}`);
  const v = db.prepare('SELECT MAX(version) v FROM audit_packages WHERE number LIKE ?').get(`${p.number.replace(/-V\d+$/, '')}%`).v + 1;
  const number = `${p.number.replace(/-V\d+$/, '')}-V${v}`;
  let id;
  db.transaction(() => {
    id = Number(db.prepare(`INSERT INTO audit_packages (number, case_id, version, parent_id, name, authority, reference, period_from, period_to, config_json, practice, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(number, p.case_id, v, p.id, p.name, p.authority, p.reference, p.period_from, p.period_to, p.config_json, p.practice, req.user.id, nowIso(), nowIso()).lastInsertRowid);
    if (['Generated', 'Finalized'].includes(p.status)) db.prepare("UPDATE audit_packages SET status = 'Superseded', updated_at = ? WHERE id = ?").run(nowIso(), p.id);
  })();
  audit.log(req, 'audit_package.new_version', { entityType: 'audit_package', entityId: id, after: { number, version: v, from: p.number } });
  res.flash('ok', `Version ${v} created. Version ${p.version} is preserved exactly as generated.`);
  res.redirect(`/compliance/packages/${id}`);
});

module.exports = Object.assign(r, { CA_SOURCES, CA_STATUS, CASE_STATUS, TASK_STATUS, createCa });
