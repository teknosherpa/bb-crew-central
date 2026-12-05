'use strict';
// Disciplinary records in the employee file. Written and issued by management only; the app never creates,
// suggests or escalates discipline on its own. Issued records are locked; corrections are added as addenda.
// Employees can see their issued records, sign an acknowledgment of receipt and add their own written response.
const express = require('express');
const { rich, html, str, nowIso, fmtDate, fmtDateTime, displayName, isYmd, HttpError } = require('../util');
const { empNo } = require('../util');
const { csrfField, options, field, empty, pill, confirmAttr } = require('../ui');
const ops = require('../ops');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const DM = (req, res, next) => req.app.locals.auth.requirePerm('discipline.manage')(req, res, next);

const TYPES = ['Documented coaching', 'Verbal warning', 'Written warning', 'Final written warning', 'Suspension', 'Termination', 'Other'];
const STATUS = { draft: ['Draft (not issued)', 'muted'], issued: ['Issued, awaiting acknowledgment', 'important'], acknowledged: ['Acknowledged by employee', 'ok'], refused: ['Employee declined to sign', 'urgent'], void: ['Withdrawn', 'muted'] };
const dPill = (s) => pill(STATUS[s][0], STATUS[s][1]);
const ACK_TEXT = 'I acknowledge that I received this record and had the chance to read it. Signing does not mean I agree with it. I may add my own written response, which will be kept with this record.';
const KIND = { employee_response: 'Employee response', addendum: 'Management addendum', follow_up: 'Follow-up review' };

const load = (db, id) => db.prepare('SELECT d.*, u.legal_name, u.preferred_name, u.employee_number FROM disciplinary_actions d JOIN users u ON u.id = d.user_id WHERE d.id = ?').get(Number(id));
const entries = (db, id) => db.prepare('SELECT e.*, u.legal_name, u.preferred_name FROM disciplinary_entries e JOIN users u ON u.id = e.author_id WHERE e.action_id = ? ORDER BY e.id').all(id);
const nameOf = (db, id) => { const u = id && db.prepare('SELECT legal_name, preferred_name FROM users WHERE id = ?').get(id); return u ? displayName(u) : ''; };
const filesOf = (db, id) => ops.filesFor(db, 'disciplinary_action', id);

function recordView(db, d, { forEmployee = false } = {}) {
  const ent = entries(db, d.id); const files = filesOf(db, d.id);
  return html`<section class="card discipline-record">
    <div class="page-head"><div><div class="muted small">${d.number} · ${d.action_type}</div><h2>${d.title}</h2></div>${dPill(d.status)}</div>
    <dl class="kv"><dt>Employee</dt><dd>${displayName(d)}${empNo(d.employee_number, ' [', ']')}</dd>
      ${d.incident_date ? html`<dt>Date of incident</dt><dd>${fmtDate(d.incident_date)}</dd>` : ''}
      <dt>Issued</dt><dd>${d.issued_at ? `${fmtDateTime(d.issued_at)} by ${nameOf(db, d.issued_by)}` : 'Not issued'}</dd>
      ${d.policy ? html`<dt>Policy or expectation involved</dt><dd>${d.policy}</dd>` : ''}
      ${d.follow_up_date ? html`<dt>Follow-up review</dt><dd>${fmtDate(d.follow_up_date)}</dd>` : ''}</dl>
    <h3>What Happened</h3><div class="pre">${rich(d.description)}</div>
    ${d.prior_steps ? html`<h3>Previous Related Conversations or Actions</h3><div class="pre">${rich(d.prior_steps)}</div>` : ''}
    ${d.expectations ? html`<h3>Expected Improvement and Support Offered</h3><div class="pre">${rich(d.expectations)}</div>` : ''}
    ${d.consequences ? html`<h3>What Happens If It Continues</h3><div class="pre">${rich(d.consequences)}</div>` : ''}
    ${files.length ? html`<h3>Attachments</h3><ul class="plain">${files.map((f) => html`<li><a href="/files/${f.id}">${f.original_name}</a></li>`)}</ul>` : ''}
    <h3>Acknowledgment</h3>
    ${d.ack_at ? html`<p>Signed "${d.ack_name}" on ${fmtDateTime(d.ack_at)}. <span class="small muted">${ACK_TEXT}</span></p>`
      : d.refused_at ? html`<p>Employee declined to sign. Recorded ${fmtDateTime(d.refused_at)} by ${nameOf(db, d.refused_by)}${d.witness ? `, witness: ${d.witness}` : ''}. ${d.refusal_note || ''}</p>`
        : d.status === 'draft' ? html`<p class="muted">Not issued yet. The employee cannot see drafts.</p>` : html`<p class="muted">Not yet acknowledged.</p>`}
    ${d.status === 'void' ? html`<p class="flash flash-info">Withdrawn ${fmtDateTime(d.void_at)} by ${nameOf(db, d.void_by)}: ${d.void_reason}</p>` : ''}
    ${ent.length ? html`<h3>Responses and Addenda</h3><ul class="timeline">${ent.map((e) => html`<li><span class="muted small">${fmtDateTime(e.at)}</span> · <b>${KIND[e.kind]}</b> by ${displayName(e)}<div class="pre">${rich(e.body)}</div></li>`)}</ul>` : ''}
    ${forEmployee ? '' : html`<p class="small muted">Issued records cannot be edited or deleted. Corrections are added as addenda so the original stays visible.</p>`}
  </section>`;
}

// ================= Management =================
r.get('/admin/discipline', DM, (req, res) => {
  const { db } = req.app.locals;
  const rows = db.prepare('SELECT d.*, u.legal_name, u.preferred_name, u.employee_number FROM disciplinary_actions d JOIN users u ON u.id = d.user_id ORDER BY d.id DESC LIMIT 500').all();
  res.page({ title: 'Disciplinary Records', wide: true, body: html`<div class="page-head"><div><h1>Disciplinary Records</h1><p class="muted">Open an employee's record and choose "Disciplinary records" to write a new one.</p></div><a class="btn" href="/reports/disciplinary-records">Report</a></div>
    <section class="card">${rows.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>ID</th><th>Employee</th><th>Type</th><th>Title</th><th>Issued</th><th>Status</th></tr></thead><tbody>
    ${rows.map((d) => html`<tr><td><a href="/admin/discipline/${d.id}">${d.number}</a></td><td>${displayName(d)}</td><td>${d.action_type}</td><td>${d.title}</td><td>${fmtDate(d.issued_at)}</td><td>${dPill(d.status)}</td></tr>`)}</tbody></table></div>` : empty('No disciplinary records.')}</section>` });
});
r.get('/admin/employees/:id/discipline', DM, (req, res, next) => {
  const { db } = req.app.locals;
  const t = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
  if (!t) return next(new HttpError(404, 'Employee not found.'));
  if (t.id === req.user.id) return next(new HttpError(403, 'You cannot write a disciplinary record about yourself.'));
  const list = db.prepare('SELECT * FROM disciplinary_actions WHERE user_id = ? ORDER BY id DESC').all(t.id);
  res.page({ title: `Disciplinary records: ${displayName(t)}`, wide: true, body: html`<p><a href="/admin/employees/${t.id}">← ${displayName(t)}</a></p><h1>Disciplinary Records: ${displayName(t)}</h1>
    <section class="card">${list.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>ID</th><th>Type</th><th>Title</th><th>Issued</th><th>Status</th></tr></thead><tbody>
      ${list.map((d) => html`<tr><td><a href="/admin/discipline/${d.id}">${d.number}</a></td><td>${d.action_type}</td><td>${d.title}</td><td>${fmtDate(d.issued_at)}</td><td>${dPill(d.status)}</td></tr>`)}</tbody></table></div>` : empty('No disciplinary records for this employee.')}</section>
    <section class="card"><h2>Write a New Record</h2>
      <p class="small muted">Write facts: what happened, when, and which policy or expectation it relates to. It stays a private draft until you issue it. Crew Central never creates discipline automatically, and safety reports, injury reports, protected leave and complaints must never be the basis for one.</p>
      ${form(req, t, null)}</section>` });
});
function form(req, t, d) {
  d = d || {};
  return html`<form method="post" action="${d.id ? `/admin/discipline/${d.id}` : `/admin/employees/${t.id}/discipline`}" enctype="multipart/form-data" class="stack">${csrfField(req)}
    <div class="grid-2">${field('Type', html`<select name="action_type" required>${options(TYPES.map((x) => [x, x]), d.action_type || '', { blank: 'Choose…' })}</select>`)}${field('Date of incident', html`<input type="date" name="incident_date" value="${d.incident_date || ''}">`)}</div>
    ${field('Title', html`<input name="title" required maxlength="150" value="${d.title || ''}" placeholder="e.g. Late arrival to assigned jobs">`)}
    ${field('What happened (facts)', html`<textarea data-rich name="description" rows="6" required maxlength="8000">${d.description || ''}</textarea>`)}
    ${field('Policy or expectation involved', html`<input name="policy" maxlength="300" value="${d.policy || ''}">`)}
    ${field('Previous related conversations or actions (optional)', html`<textarea data-rich name="prior_steps" rows="2" maxlength="3000">${d.prior_steps || ''}</textarea>`)}
    ${field('Expected improvement and support offered', html`<textarea data-rich name="expectations" rows="3" maxlength="3000">${d.expectations || ''}</textarea>`)}
    ${field('What happens if it continues (optional)', html`<textarea data-rich name="consequences" rows="2" maxlength="2000">${d.consequences || ''}</textarea>`)}
    ${field('Follow-up review date (optional)', html`<input type="date" name="follow_up_date" value="${d.follow_up_date || ''}">`)}
    ${field('Attachments (optional)', html`<input type="file" name="files" multiple>`)}
    <div><button class="btn btn-primary">Save draft</button></div></form>`;
}
function read(b) {
  const f = { action_type: TYPES.includes(b.action_type) ? b.action_type : null, title: str(b.title, 150), incident_date: isYmd(b.incident_date) ? b.incident_date : null, description: str(b.description, 8000),
    policy: str(b.policy, 300) || null, prior_steps: str(b.prior_steps, 3000) || null, expectations: str(b.expectations, 3000) || null, consequences: str(b.consequences, 2000) || null, follow_up_date: isYmd(b.follow_up_date) ? b.follow_up_date : null };
  if (!f.action_type || !f.title || !f.description) throw new HttpError(400, 'Choose the type and fill in the title and what happened.');
  return f;
}
const COLS = ['action_type', 'title', 'incident_date', 'description', 'policy', 'prior_steps', 'expectations', 'consequences', 'follow_up_date'];
r.post('/admin/employees/:id/discipline', DM, (req, res, next) => {
  const { db, audit, svc, saveUploads } = req.app.locals;
  const t = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
  if (!t) return next(new HttpError(404, 'Employee not found.'));
  if (t.id === req.user.id) return next(new HttpError(403, 'You cannot write a disciplinary record about yourself.'));
  let f; try { f = read(req.body); } catch (e) { return next(e); }
  const number = svc.nextNumber('disciplinary_actions', 'DA-');
  const id = Number(db.prepare(`INSERT INTO disciplinary_actions (number, user_id, ${COLS.join(', ')}, created_by, created_at, updated_at) VALUES (?,?,${COLS.map(() => '?').join(',')},?,?,?)`)
    .run(number, t.id, ...COLS.map((k) => f[k]), req.user.id, nowIso(), nowIso()).lastInsertRowid);
  saveUploads(req, 'discipline_doc', 'disciplinary_action', id).forEach((fid) => ops.label(db, fid, 'Supporting document'));
  audit.log(req, 'discipline.drafted', { entityType: 'disciplinary_action', entityId: id, after: { number, user_id: t.id, type: f.action_type } }); // record text is not copied into the audit log
  res.flash('ok', `${number} saved as a draft. The employee cannot see it until you issue it.`);
  res.redirect(`/admin/discipline/${id}`);
});
r.get('/admin/discipline/:id', DM, (req, res, next) => {
  const { db } = req.app.locals;
  const d = load(db, req.params.id); if (!d) return next(new HttpError(404, 'Record not found.'));
  const open = !['draft', 'void'].includes(d.status);
  res.page({ title: d.number, wide: true, body: html`<p><a href="/admin/employees/${d.user_id}/discipline">← ${displayName(d)}'s disciplinary records</a></p>
    <div class="btn-row no-print"><button class="btn" data-print>Print</button></div>
    ${recordView(db, d)}
    ${d.status === 'draft' ? html`<section class="card no-print"><h2>Edit Draft</h2>${form(req, d, d)}</section>
      <section class="card no-print stack"><h2>Issue to the Employee</h2><p>Once issued, the record is locked. The employee is notified and can read it, sign an acknowledgment of receipt, and add a response.</p>
        <form method="post" action="/admin/discipline/${d.id}/issue">${csrfField(req)}<label class="check"><input type="checkbox" name="confirm" value="1" required> I have reviewed this record for accuracy.</label><button class="btn btn-primary" ${confirmAttr('Issue this record? It cannot be edited afterwards.')}>Issue record</button></form>
        <form method="post" action="/admin/discipline/${d.id}/void" class="row-form">${csrfField(req)}<input name="reason" required maxlength="300" placeholder="Reason for discarding the draft" aria-label="Reason"><button class="btn btn-sm">Discard draft</button></form></section>` : ''}
    ${d.status === 'issued' ? html`<section class="card no-print"><h2>Employee Declined to Sign</h2><form method="post" action="/admin/discipline/${d.id}/refused" class="stack">${csrfField(req)}
      ${field('What happened', html`<input name="note" required maxlength="500" placeholder="e.g. Reviewed in person on Dec 2; employee declined to sign">`)}${field('Witness (optional)', html`<input name="witness" maxlength="120">`)}<div><button class="btn">Record refusal</button></div></form></section>` : ''}
    ${open ? html`<section class="card no-print"><h2>Add an Addendum or Follow-Up</h2><form method="post" action="/admin/discipline/${d.id}/entries" enctype="multipart/form-data" class="stack">${csrfField(req)}
      ${field('Kind', html`<select name="kind">${options([['addendum', 'Addendum or correction'], ['follow_up', 'Follow-up review']], 'addendum')}</select>`)}
      ${field('Text', html`<textarea data-rich name="body" rows="3" required maxlength="4000"></textarea>`)}${field('Attachments (optional)', html`<input type="file" name="files" multiple>`)}<div><button class="btn">Add</button></div></form>
      <details><summary>Withdraw this record</summary><form method="post" action="/admin/discipline/${d.id}/void" class="stack">${csrfField(req)}<p class="small">The record stays in the file, marked withdrawn, with your reason.</p>${field('Reason', html`<input name="reason" required maxlength="300">`)}<div><button class="btn btn-danger" ${confirmAttr('Withdraw this record?')}>Withdraw</button></div></form></details></section>` : ''}` });
});
r.post('/admin/discipline/:id', DM, (req, res, next) => {
  const { db, audit, saveUploads } = req.app.locals;
  const d = load(db, req.params.id); if (!d) return next(new HttpError(404, 'Record not found.'));
  if (d.status !== 'draft') return next(new HttpError(400, 'An issued record cannot be edited. Add an addendum instead.'));
  let f; try { f = read(req.body); } catch (e) { return next(e); }
  db.prepare(`UPDATE disciplinary_actions SET ${COLS.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...COLS.map((k) => f[k]), nowIso(), d.id);
  saveUploads(req, 'discipline_doc', 'disciplinary_action', d.id).forEach((fid) => ops.label(db, fid, 'Supporting document'));
  audit.log(req, 'discipline.draft_edited', { entityType: 'disciplinary_action', entityId: d.id });
  res.flash('ok', 'Draft saved.'); res.redirect(`/admin/discipline/${d.id}`);
});
r.post('/admin/discipline/:id/issue', DM, (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  const d = load(db, req.params.id); if (!d) return next(new HttpError(404, 'Record not found.'));
  if (d.status !== 'draft' || !req.body.confirm) return next(new HttpError(400, 'Confirm you reviewed the record.'));
  if (d.user_id === req.user.id) return next(new HttpError(403, 'Not allowed.'));
  db.prepare("UPDATE disciplinary_actions SET status = 'issued', issued_by = ?, issued_at = ?, updated_at = ? WHERE id = ?").run(req.user.id, nowIso(), nowIso(), d.id);
  audit.log(req, 'discipline.issued', { entityType: 'disciplinary_action', entityId: d.id, after: { number: d.number, user_id: d.user_id, type: d.action_type } });
  svc.notify([d.user_id], { kind: 'personnel', title: 'A record was added to your employee file', body: 'Please read it and sign that you received it. You can add your own response.', link: `/my-records/discipline/${d.id}`, priority: 'important' });
  res.flash('ok', `${d.number} issued. The employee has been notified.`); res.redirect(`/admin/discipline/${d.id}`);
});
r.post('/admin/discipline/:id/refused', DM, (req, res, next) => {
  const { db, audit } = req.app.locals;
  const d = load(db, req.params.id); if (!d) return next(new HttpError(404, 'Record not found.'));
  const note = str(req.body.note, 500);
  if (d.status !== 'issued' || !note) return next(new HttpError(400, 'Describe what happened.'));
  db.prepare("UPDATE disciplinary_actions SET status = 'refused', refused_by = ?, refused_at = ?, refusal_note = ?, witness = ?, updated_at = ? WHERE id = ?").run(req.user.id, nowIso(), note, str(req.body.witness, 120) || null, nowIso(), d.id);
  audit.log(req, 'discipline.refusal_recorded', { entityType: 'disciplinary_action', entityId: d.id, reason: note });
  res.redirect(`/admin/discipline/${d.id}`);
});
r.post('/admin/discipline/:id/entries', DM, (req, res, next) => {
  const { db, audit, svc, saveUploads } = req.app.locals;
  const d = load(db, req.params.id); if (!d) return next(new HttpError(404, 'Record not found.'));
  const body = str(req.body.body, 4000); const kind = req.body.kind === 'follow_up' ? 'follow_up' : 'addendum';
  if (['draft', 'void'].includes(d.status) || !body) return next(new HttpError(400, 'Write the addendum.'));
  const files = saveUploads(req, 'discipline_doc', 'disciplinary_action', d.id); files.forEach((fid) => ops.label(db, fid, KIND[kind]));
  db.prepare('INSERT INTO disciplinary_entries (action_id, kind, body, author_id, at) VALUES (?,?,?,?,?)').run(d.id, kind, `${body}${files.length ? ` [${files.length} attachment(s)]` : ''}`, req.user.id, nowIso());
  audit.log(req, `discipline.${kind}`, { entityType: 'disciplinary_action', entityId: d.id });
  svc.notify([d.user_id], { kind: 'personnel', title: `An update was added to record ${d.number} in your employee file`, link: `/my-records/discipline/${d.id}` });
  res.redirect(`/admin/discipline/${d.id}`);
});
r.post('/admin/discipline/:id/void', DM, (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  const d = load(db, req.params.id); if (!d) return next(new HttpError(404, 'Record not found.'));
  const reason = str(req.body.reason, 300);
  if (d.status === 'void' || !reason) return next(new HttpError(400, 'Give the reason.'));
  db.prepare("UPDATE disciplinary_actions SET status = 'void', void_by = ?, void_at = ?, void_reason = ?, updated_at = ? WHERE id = ?").run(req.user.id, nowIso(), reason, nowIso(), d.id);
  audit.log(req, 'discipline.withdrawn', { entityType: 'disciplinary_action', entityId: d.id, before: { status: d.status }, reason });
  if (d.status !== 'draft') svc.notify([d.user_id], { kind: 'personnel', title: `Record ${d.number} in your employee file was withdrawn`, link: `/my-records/discipline/${d.id}` });
  res.redirect(`/admin/discipline/${d.id}`);
});

// ================= Employee =================
function mine(req, id) {
  const d = load(req.app.locals.db, id);
  if (!d || d.user_id !== req.user.id || d.status === 'draft' || (d.status === 'void' && !d.issued_at)) throw new HttpError(404, 'Record not found.');
  return d;
}
const myRecords = (db, uid) => db.prepare("SELECT * FROM disciplinary_actions WHERE user_id = ? AND status <> 'draft' AND issued_at IS NOT NULL ORDER BY id DESC").all(uid);
r.get('/my-records/discipline/:id', login, (req, res, next) => {
  const { db } = req.app.locals;
  let d; try { d = mine(req, req.params.id); } catch (e) { return next(e); }
  res.page({ title: d.number, body: html`<p><a href="/profile#records">← My employee records</a></p>
    ${recordView(db, d, { forEmployee: true })}
    ${d.status === 'issued' ? html`<section class="card stack"><h2>Acknowledge Receipt</h2><p>${ACK_TEXT}</p>
      <form method="post" action="/my-records/discipline/${d.id}/ack" class="stack">${csrfField(req)}${field('Type your full name as your signature', html`<input name="ack_name" required maxlength="120" autocomplete="name">`)}
      <label class="check"><input type="checkbox" name="confirm" value="1" required> I understand that signing confirms I received this record and does not mean I agree.</label><div><button class="btn btn-primary">Sign</button></div></form></section>` : ''}
    ${d.status !== 'void' ? html`<section class="card stack"><h2>Add Your Response</h2><p class="small">Your response is added to your employee file next to this record and cannot be changed by management. You can add more than one.</p>
      <form method="post" action="/my-records/discipline/${d.id}/response" class="stack">${csrfField(req)}<textarea data-rich name="body" rows="5" required maxlength="8000" aria-label="Your response"></textarea><div><button class="btn">Add my response</button></div></form></section>` : ''}` });
});
r.post('/my-records/discipline/:id/ack', login, (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  let d; try { d = mine(req, req.params.id); } catch (e) { return next(e); }
  const name = str(req.body.ack_name, 120);
  if (d.status !== 'issued') return next(new HttpError(400, 'This record is not waiting for a signature.'));
  if (!name || !req.body.confirm) return next(new HttpError(400, 'Type your name and tick the box.'));
  db.prepare("UPDATE disciplinary_actions SET status = 'acknowledged', ack_name = ?, ack_at = ?, updated_at = ? WHERE id = ?").run(name, nowIso(), nowIso(), d.id);
  audit.log(req, 'discipline.acknowledged', { entityType: 'disciplinary_action', entityId: d.id });
  if (d.issued_by) svc.notify([d.issued_by], { kind: 'personnel', title: `${displayName(req.user)} acknowledged ${d.number}`, link: `/admin/discipline/${d.id}` });
  res.flash('ok', 'Signed. You can still add a response at any time.'); res.redirect(`/my-records/discipline/${d.id}`);
});
r.post('/my-records/discipline/:id/response', login, (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  let d; try { d = mine(req, req.params.id); } catch (e) { return next(e); }
  const body = str(req.body.body, 8000);
  if (d.status === 'void' || !body) return next(new HttpError(400, 'Write your response.'));
  db.prepare("INSERT INTO disciplinary_entries (action_id, kind, body, author_id, at) VALUES (?, 'employee_response', ?, ?, ?)").run(d.id, body, req.user.id, nowIso());
  audit.log(req, 'discipline.employee_response', { entityType: 'disciplinary_action', entityId: d.id });
  svc.notify([...new Set([d.issued_by, ...svc.usersWithPermission('discipline.manage')].filter((x) => x && x !== req.user.id))], { kind: 'personnel', title: `${displayName(req.user)} added a response to ${d.number}`, link: `/admin/discipline/${d.id}` });
  res.flash('ok', 'Your response was added to your file.'); res.redirect(`/my-records/discipline/${d.id}`);
});

module.exports = Object.assign(r, { TYPES, STATUS, myRecords, entries, ACK_TEXT, KIND });
