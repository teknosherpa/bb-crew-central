'use strict';
const express = require('express');
const { fmtPhone, rich, html, str, nowIso, fmtDate, fmtDateTime, toArray, isEmail, isYmd, displayName, pacificToday, HttpError } = require('../util');
const { empNo } = require('../util');
const { csrfField, options, field, statusPill, empty, avatar, confirmAttr } = require('../ui');
const { diff } = require('../audit');
const { ackRows, STATUS_LABEL } = require('../reports/definitions');
const { CORRECTABLE } = require('./home');

const r = express.Router();
const perm = (...p) => (req, res, next) => req.app.locals.auth.requirePerm(...p)(req, res, next);

const PROFILE_FIELDS = ['legal_name', 'preferred_name', 'email', 'phone', 'job_title', 'primary_location_id', 'primary_department_id', 'hire_date',
  'emergency_name', 'emergency_phone', 'emergency_relation', 'responsibilities', 'vehicle_classes'];

// ---------- Authorization rules that protect ownership ----------
function activeOwnerCount(db) {
  return db.prepare("SELECT COUNT(*) c FROM users u JOIN roles r ON r.id = u.role_id WHERE r.key = 'owner' AND u.status = 'active'").get().c;
}
function targetRole(db, u) { return db.prepare('SELECT * FROM roles WHERE id = ?').get(u.role_id); }
function assertCanManage(req, target) {
  const { db } = req.app.locals;
  const tr = targetRole(db, target);
  if (tr.key === 'owner' && !req.user.isOwner) throw new HttpError(403, 'Only an Owner can change an Owner\'s account.');
  if (!req.user.isOwner && tr.rank >= req.user.role.rank && target.id !== req.user.id) throw new HttpError(403, 'You can only manage accounts below your own permission level.');
}
function assignableRoles(req) {
  const { db } = req.app.locals;
  const all = db.prepare("SELECT * FROM roles WHERE status = 'active' ORDER BY rank DESC").all();
  return req.user.isOwner ? all : all.filter((x) => x.rank < req.user.role.rank);
}

// Which employees can this user see in management screens?
function scopeWhere(req) {
  if (req.user.permissions.has('employees.view')) return { sql: '1=1', params: [] };
  // Managers / Crew Leads: active colleagues sharing a location or department.
  const u = req.user;
  return {
    sql: `u.status = 'active' AND (u.primary_location_id IN (SELECT ? UNION SELECT location_id FROM user_locations WHERE user_id = ?)
      OR u.primary_department_id IN (SELECT ? UNION SELECT department_id FROM user_departments WHERE user_id = ?))`,
    params: [u.primary_location_id, u.id, u.primary_department_id, u.id],
  };
}
function loadTarget(req, id) {
  const { db } = req.app.locals;
  const s = scopeWhere(req);
  const t = db.prepare(`SELECT u.* FROM users u WHERE u.id = ? AND ${s.sql}`).get(Number(id), ...s.params);
  if (!t) throw new HttpError(404, 'Employee not found.');
  return t;
}

// ---------- List ----------
r.get('/admin/employees', perm('employees.view', 'team.view'), (req, res) => {
  const { db } = req.app.locals;
  const full = req.user.permissions.has('employees.view');
  const q = str(req.query.q, 80); const st = str(req.query.status, 20); const loc = Number(req.query.location) || null;
  const dept = Number(req.query.department) || null; const role = Number(req.query.role) || null;
  const s = scopeWhere(req);
  const w = [s.sql]; const p = [...s.params];
  if (q) { w.push('(u.legal_name LIKE ? OR u.preferred_name LIKE ? OR u.email LIKE ? OR u.employee_number LIKE ? OR u.job_title LIKE ?)'); p.push(...Array(5).fill(`%${q}%`)); }
  if (st) { w.push('u.status = ?'); p.push(st); } else if (!req.query.all) w.push("u.status <> 'deactivated'");
  w.push("u.email <> 'deleted-employee@invalid'");
  if (loc) { w.push('(u.primary_location_id = ? OR u.id IN (SELECT user_id FROM user_locations WHERE location_id = ?))'); p.push(loc, loc); }
  if (dept) { w.push('(u.primary_department_id = ? OR u.id IN (SELECT user_id FROM user_departments WHERE department_id = ?))'); p.push(dept, dept); }
  if (role && full) { w.push('u.role_id = ?'); p.push(role); }
  const list = db.prepare(`SELECT u.id, u.employee_number, u.legal_name, u.preferred_name, u.job_title, u.status, u.photo_file_id, u.is_demo, u.hire_date, u.last_login_at,
      r.name role_name, l.name location_name, d.name department_name
    FROM users u JOIN roles r ON r.id = u.role_id LEFT JOIN locations l ON l.id = u.primary_location_id LEFT JOIN departments d ON d.id = u.primary_department_id
    WHERE ${w.join(' AND ')} ORDER BY u.legal_name`).all(...p);
  const locs = db.prepare('SELECT id, name FROM locations ORDER BY name').all();
  const depts = db.prepare('SELECT id, name FROM departments ORDER BY name').all();
  const roles = db.prepare('SELECT id, name FROM roles ORDER BY rank DESC').all();
  res.page({
    title: full ? 'Employees' : 'My team', wide: true,
    body: html`<div class="page-head"><h1>${full ? 'Employees' : 'My team'}</h1>
      <div class="btn-row">${req.user.permissions.has('reports.view') ? html`<a class="btn" href="/reports">Reports</a>` : ''}
      ${req.user.permissions.has('employees.manage') ? html`<a class="btn btn-primary" href="/admin/employees/new">Add employee</a>` : ''}</div></div>
    ${full ? '' : html`<p class="muted small">You can see active employees who share your location or department. Confidential records are not shown.</p>`}
    <form class="filters" method="get">
      <input name="q" value="${q}" placeholder="Name, email, ID or title" aria-label="Search">
      ${full ? html`<select name="status" aria-label="Status">${options(Object.entries(STATUS_LABEL), st, { blank: 'Current employees' })}</select>` : ''}
      <select name="location" aria-label="Location">${options(locs.map((l) => [l.id, l.name]), loc, { blank: 'All locations' })}</select>
      <select name="department" aria-label="Department">${options(depts.map((d) => [d.id, d.name]), dept, { blank: 'All departments' })}</select>
      ${full ? html`<select name="role" aria-label="Permission level">${options(roles.map((x) => [x.id, x.name]), role, { blank: 'All levels' })}</select>` : ''}
      <button class="btn">Filter</button>${full ? html` <a class="small" href="/admin/employees?all=1">Include former employees</a>` : ''}
    </form>
    <p class="muted small">${list.length} ${list.length === 1 ? 'person' : 'people'}</p>
    ${list.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Employee</th><th>Title</th><th>Location</th><th>Department</th>${full ? html`<th>Level</th><th>Status</th>` : ''}</tr></thead><tbody>
    ${list.map((u) => html`<tr><td class="who"><a href="/admin/employees/${u.id}">${avatar(u, 32)} <span>${displayName(u)}${empNo(u.employee_number) ? html`<span class="muted small"> ${u.employee_number}</span>` : ''}</span></a>${u.is_demo ? html` <span class="pill muted">DEMO</span>` : ''}</td>
      <td>${u.job_title || ''}</td><td>${u.location_name || ''}</td><td>${u.department_name || ''}</td>${full ? html`<td>${u.role_name}</td><td>${statusPill(u.status)}</td>` : ''}</tr>`)}
    </tbody></table></div>` : empty('No employees match.')}`,
  });
});

// ---------- Form ----------
function empForm(req, u) {
  const { db } = req.app.locals;
  const locs = db.prepare("SELECT id, name FROM locations WHERE status = 'active' OR id = ? ORDER BY name").all(u ? u.primary_location_id : 0);
  const depts = db.prepare("SELECT id, name FROM departments WHERE status = 'active' OR id = ? ORDER BY name").all(u ? u.primary_department_id : 0);
  const extraL = u ? db.prepare('SELECT location_id id FROM user_locations WHERE user_id = ?').all(u.id).map((x) => x.id) : [];
  const extraD = u ? db.prepare('SELECT department_id id FROM user_departments WHERE user_id = ?').all(u.id).map((x) => x.id) : [];
  const roles = assignableRoles(req);
  const v = (k) => (u ? u[k] ?? '' : '');
  return html`<form method="post" enctype="multipart/form-data" class="stack card" action="${u ? `/admin/employees/${u.id}/edit` : '/admin/employees'}">
    ${csrfField(req)}
    <div class="grid-2">
      ${field('Full legal name', html`<input name="legal_name" required maxlength="120" value="${v('legal_name')}">`)}
      ${field('Preferred name', html`<input name="preferred_name" maxlength="60" value="${v('preferred_name')}">`)}
      ${field('Email (used to sign in)', html`<input name="email" type="email" required maxlength="200" value="${v('email')}">`)}
      ${field('Phone', html`<input name="phone" type="tel" maxlength="40" value="${v('phone')}">`)}
      ${field('Job title', html`<input name="job_title" maxlength="80" value="${v('job_title')}">`)}
      ${field('Hire date', html`<input name="hire_date" type="date" value="${v('hire_date')}">`)}
      ${field('Primary location', html`<select name="primary_location_id">${options(locs.map((l) => [l.id, l.name]), v('primary_location_id'), { blank: '—' })}</select>`)}
      ${field('Primary department', html`<select name="primary_department_id">${options(depts.map((d) => [d.id, d.name]), v('primary_department_id'), { blank: '—' })}</select>`)}
      ${field('Additional locations', html`<select name="extra_locations" multiple size="2">${options(locs.map((l) => [l.id, l.name]), extraL)}</select>`)}
      ${field('Additional departments', html`<select name="extra_departments" multiple size="4">${options(depts.map((d) => [d.id, d.name]), extraD)}</select>`)}
    </div>
    ${u ? '' : field('Permission level', html`<select name="role_id" required>${options(roles.map((x) => [x.id, x.name]), roles.find((x) => x.key === 'crew') ? roles.find((x) => x.key === 'crew').id : null)}</select>`, 'You can only assign levels below your own. Owners can assign any level.')}
    <fieldset class="box"><legend>Emergency Contact</legend><div class="grid-3">
      ${field('Name', html`<input name="emergency_name" maxlength="120" value="${v('emergency_name')}">`)}
      ${field('Relationship', html`<input name="emergency_relation" maxlength="60" value="${v('emergency_relation')}">`)}
      ${field('Phone', html`<input name="emergency_phone" type="tel" maxlength="40" value="${v('emergency_phone')}">`)}
    </div></fieldset>
    ${field('Assigned responsibilities', html`<textarea name="responsibilities" rows="2" maxlength="1000">${v('responsibilities')}</textarea>`)}
    ${field('Authorized vehicle classifications', html`<input name="vehicle_classes" maxlength="300" value="${v('vehicle_classes')}">`, 'As authorized by management. Formal driver qualification files come in a later phase.')}
    ${field('Profile photo', html`<input type="file" name="files" accept="image/jpeg,image/png,image/webp">`)}
    ${u ? field('Reason for change (optional)', html`<input name="reason" maxlength="300">`, 'Saved in the audit log with the before and after values.') : ''}
    <div class="btn-row"><button class="btn btn-primary btn-lg" data-once>${u ? 'Save changes' : 'Add employee and create invitation'}</button><a class="btn" href="${u ? `/admin/employees/${u.id}` : '/admin/employees'}">Cancel</a></div>
  </form>`;
}

function readEmp(req) {
  const b = req.body;
  const out = {};
  for (const k of PROFILE_FIELDS) out[k] = str(b[k], k === 'responsibilities' ? 1000 : 300) || null;
  out.phone = fmtPhone(out.phone); out.emergency_phone = fmtPhone(out.emergency_phone);
  if (!out.legal_name) throw new HttpError(400, 'Full legal name is required.');
  if (!out.email || !isEmail(out.email)) throw new HttpError(400, 'A valid email address is required.');
  out.email = out.email.toLowerCase();
  if (out.hire_date && !isYmd(out.hire_date)) throw new HttpError(400, 'Hire date is not a valid date.');
  out.primary_location_id = Number(out.primary_location_id) || null;
  out.primary_department_id = Number(out.primary_department_id) || null;
  out.extra_locations = toArray(b.extra_locations).map(Number).filter((x) => x && x !== out.primary_location_id);
  out.extra_departments = toArray(b.extra_departments).map(Number).filter((x) => x && x !== out.primary_department_id);
  return out;
}
function saveMemberships(db, id, f) {
  db.prepare('DELETE FROM user_locations WHERE user_id = ?').run(id);
  db.prepare('DELETE FROM user_departments WHERE user_id = ?').run(id);
  f.extra_locations.forEach((x) => db.prepare('INSERT OR IGNORE INTO user_locations VALUES (?,?)').run(id, x));
  f.extra_departments.forEach((x) => db.prepare('INSERT OR IGNORE INTO user_departments VALUES (?,?)').run(id, x));
}
function savePhoto(req, id) {
  const { db, saveUploads } = req.app.locals;
  const photos = (req.files || []).filter((f) => /^image\/(jpeg|png|webp)$/.test(f.mimetype));
  req.files = photos.slice(0, 1);
  const [fid] = saveUploads(req, 'profile_photo', 'user', id);
  if (fid) db.prepare('UPDATE users SET photo_file_id = ? WHERE id = ?').run(fid, id);
}

// Creates an employee in "invited" status (no password yet) with status and permission-level history and an audit entry.
// Also used when adding people from SmartMoving.
function createInvitedEmployee(req, f, role, reason, extraAudit = {}) {
  const { db, audit, svc } = req.app.locals;
  const now = nowIso();
  const id = db.transaction(() => {
    const newId = Number(db.prepare(`INSERT INTO users (employee_number, legal_name, preferred_name, email, phone, job_title, role_id, primary_location_id, primary_department_id,
      hire_date, emergency_name, emergency_phone, emergency_relation, responsibilities, vehicle_classes, status, created_at, created_by, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'invited', ?,?,?)`).run(svc.nextEmployeeNumber(), f.legal_name, f.preferred_name || null, f.email, f.phone || null, f.job_title || null, role.id,
      f.primary_location_id || null, f.primary_department_id || null, f.hire_date || null, f.emergency_name || null, f.emergency_phone || null, f.emergency_relation || null, f.responsibilities || null, f.vehicle_classes || null,
      now, req.user.id, now).lastInsertRowid);
    saveMemberships(db, newId, { extra_locations: f.extra_locations || [], extra_departments: f.extra_departments || [] });
    db.prepare('INSERT INTO employee_status_history (user_id, from_status, to_status, reason, changed_by, changed_at) VALUES (?,?,?,?,?,?)').run(newId, null, 'invited', reason, req.user.id, now);
    db.prepare('INSERT INTO role_history (user_id, from_role_id, to_role_id, reason, changed_by, changed_at) VALUES (?,?,?,?,?,?)').run(newId, null, role.id, reason, req.user.id, now);
    return newId;
  })();
  audit.log(req, 'employee.created', { entityType: 'user', entityId: id, after: { legal_name: f.legal_name, email: f.email, role: role.key, location: f.primary_location_id || null, department: f.primary_department_id || null, ...extraAudit } });
  return id;
}
// Emails a one-time invitation or reset link. Throws if the email cannot be sent.
async function emailLink(app, u, kind, token, fallbackBase, note) {
  const { email, settings } = app.locals;
  const base = (process.env.APP_URL || settings().app_url || fallbackBase).replace(/\/$/, '');
  const url = `${base}/${kind}/${token}`;
  const company = settings().company_name;
  const msg = kind === 'invite' ? String(note === undefined ? settings().invite_message || '' : note).trim().slice(0, 2000) : '';
  await email.sendNow({
    to: u.email,
    subject: kind === 'invite' ? `Your ${company} Crew Central invitation` : 'Reset your Crew Central password',
    body: kind === 'invite'
      ? `Hi ${displayName(u)},\n\n${msg ? `${msg}\n\n` : ''}You've been invited to Crew Central, ${company}'s employee app. Open this link to set your password:\n\n${url}\n\nThe link works once and expires in 14 days. If you weren't expecting this, you can ignore it.`
      : `Hi ${displayName(u)},\n\nUse this link to set a new Crew Central password:\n\n${url}\n\nThe link works once and expires in 24 hours. If you didn't ask for this, tell your manager.`,
  });
}

r.get('/admin/employees/new', perm('employees.manage'), (req, res) => {
  res.page({ title: 'Add Employee', body: html`<h1>Add Employee</h1><p class="muted">The employee gets a one-time invitation link to set their own password. Only collect what the business needs.</p>${empForm(req, null)}` });
});

r.post('/admin/employees', perm('employees.manage'), (req, res, next) => {
  const { db, audit, svc, auth } = req.app.locals;
  let f;
  try { f = readEmp(req); } catch (e) { return next(e); }
  const role = assignableRoles(req).find((x) => x.id === Number(req.body.role_id));
  if (!role) return next(new HttpError(403, 'You cannot assign that permission level.'));
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(f.email)) return next(new HttpError(400, 'An employee with that email already exists (current or former). Reactivate the existing record instead of creating a duplicate.'));
  const id = createInvitedEmployee(req, f, role, 'Account created');
  savePhoto(req, id);
  const token = auth.issueToken(id, 'invite', req.user.id, 24 * 14);
  audit.log(req, 'auth.invitation_issued', { entityType: 'user', entityId: id });
  showLink(req, res, id, 'invite', token);
});

function showLink(req, res, id, kind, token) {
  const { db } = req.app.locals;
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  const url = `${req.protocol}://${req.get('host')}/${kind === 'invite' ? 'invite' : 'reset'}/${token}`;
  res.set('Cache-Control', 'no-store');
  res.page({
    title: kind === 'invite' ? 'Invitation link' : 'Password reset link',
    body: html`<section class="card narrow"><h1>${kind === 'invite' ? 'Invitation ready' : 'Reset link ready'}</h1>
      <p>Send this one-time link to <b>${displayName(u)}</b> by text message or email. It works once and expires in ${kind === 'invite' ? '14 days' : '24 hours'}.</p>
      <div class="copy-box"><input readonly value="${url}" id="link" aria-label="Link"><button class="btn" type="button" data-copy="#link">Copy</button></div>
      ${(() => { const note = kind === 'invite' ? String(req.app.locals.settings().invite_message || '').trim() : '';
        const text = kind === 'invite' ? `Hi ${u.preferred_name || u.legal_name.split(' ')[0]}, ${note ? `${note}\n\n` : 'you\'re invited to Crew Central, our team app. '}Tap this link to set your password (works once, expires in 14 days):\n${url}` : `Use this link to set a new Crew Central password (works once, expires in 24 hours):\n${url}`;
        const to = String(u.phone || '').replace(/[^\d+]/g, '');
        return html`<p><a class="btn btn-primary" href="${`sms:${to}?&body=${encodeURIComponent(text)}`}">Text it${u.phone ? ` to ${u.phone}` : ''}</a></p><p class="muted small">On your phone this opens Messages with the ${kind === 'invite' ? 'invitation' : 'link'} filled in${u.phone ? '' : '; choose who to send it to'}. It's sent from your own number.</p>`; })()}
      <p class="muted small">For security this link is shown only now. If it is lost, create a new one from the employee's page; the old link stops working.</p>
      ${req.app.locals.email.configured() && u.email ? html`<form method="post" action="/admin/employees/${u.id}/send-link" class="stack">${csrfField(req)}<input type="hidden" name="token" value="${token}"><input type="hidden" name="kind" value="${kind}">
        ${kind === 'invite' ? field('Your message (optional)', html`<textarea name="note" rows="4" maxlength="2000">${req.app.locals.settings().invite_message || ''}</textarea>`, 'Shown at the top of the invitation email. The starting text comes from Company Settings → Invitation Message; changes here are for this email only.') : ''}
        <div><button class="btn">Email it to ${u.email}</button></div></form>` : html`<p class="muted small">Email is not connected, so send the link yourself.</p>`}
      <p><a class="btn btn-primary" href="/admin/employees/${u.id}">Go to ${u.preferred_name || u.legal_name.split(' ')[0]}'s record</a></p></section>`,
  });
}

r.post('/admin/employees/:id/send-link', perm('employees.manage'), async (req, res, next) => {
  const { db, auth, audit } = req.app.locals;
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
  const kind = req.body.kind === 'invite' ? 'invite' : 'reset';
  const t = auth.peekToken(str(req.body.token, 100));
  if (!u || !t || t.user_id !== u.id || t.kind !== kind) return next(new HttpError(400, 'That link is no longer valid. Create a new one.'));
  try {
    await emailLink(req.app, u, kind, req.body.token, `${req.protocol}://${req.get('host')}`, kind === 'invite' ? str(req.body.note, 2000) || '' : undefined);
  } catch (e) {
    res.flash('error', `The email could not be sent: ${String(e.message).slice(0, 200)}. Create a new link and send it by text instead.`);
    return res.redirect(`/admin/employees/${u.id}`);
  }
  audit.log(req, kind === 'invite' ? 'employee.invite_emailed' : 'employee.reset_emailed', { entityType: 'user', entityId: u.id, after: { to: u.email } });
  res.flash('ok', `Link emailed to ${u.email}.`);
  res.redirect(`/admin/employees/${u.id}`);
});

// ---------- Profile ----------
r.get('/admin/employees/:id', perm('employees.view', 'team.view'), (req, res, next) => {
  const { db } = req.app.locals;
  let t; try { t = loadTarget(req, req.params.id); } catch (e) { return next(e); }
  const has = (p) => req.user.permissions.has(p);
  const full = has('employees.view');
  const role = targetRole(db, t);
  const loc = db.prepare('SELECT name FROM locations WHERE id = ?').get(t.primary_location_id);
  const dept = db.prepare('SELECT name FROM departments WHERE id = ?').get(t.primary_department_id);
  const extraL = db.prepare('SELECT l.name FROM user_locations x JOIN locations l ON l.id = x.location_id WHERE x.user_id = ?').all(t.id).map((x) => x.name);
  const extraD = db.prepare('SELECT d.name FROM user_departments x JOIN departments d ON d.id = x.department_id WHERE x.user_id = ?').all(t.id).map((x) => x.name);

  if (!full) {
    return res.page({
      title: displayName(t),
      body: html`<p><a href="/admin/employees">← My team</a></p><section class="welcome">${avatar(t, 64)}<div><h1>${displayName(t)}</h1><div class="muted">${t.job_title || ''}</div></div></section>
      <section class="card"><dl class="kv"><dt>Location</dt><dd>${loc ? loc.name : ''}</dd><dt>Department</dt><dd>${dept ? dept.name : ''}</dd>
      <dt>Phone</dt><dd>${t.phone || ''}</dd><dt>Email</dt><dd>${t.email}</dd><dt>Responsibilities</dt><dd>${t.responsibilities || ''}</dd>
      <dt>Authorized vehicle classifications</dt><dd>${t.vehicle_classes || ''}</dd></dl></section>`,
    });
  }
  const status = db.prepare('SELECT h.*, u.legal_name by_name FROM employee_status_history h LEFT JOIN users u ON u.id = h.changed_by WHERE h.user_id = ? ORDER BY h.id DESC').all(t.id);
  const roles = db.prepare('SELECT h.*, a.name from_name, b.name to_name, u.legal_name by_name FROM role_history h LEFT JOIN roles a ON a.id = h.from_role_id JOIN roles b ON b.id = h.to_role_id LEFT JOIN users u ON u.id = h.changed_by WHERE h.user_id = ? ORDER BY h.id DESC').all(t.id);
  const acks = ackRows(db, { employee: t.id });
  const corr = db.prepare('SELECT * FROM correction_requests WHERE user_id = ? ORDER BY id DESC').all(t.id);
  const notes = has('employees.confidential') ? db.prepare('SELECT n.*, u.legal_name author FROM management_notes n JOIN users u ON u.id = n.author_id WHERE n.user_id = ? ORDER BY n.id DESC').all(t.id) : null;
  let canManage = has('employees.manage');
  try { if (canManage) assertCanManage(req, t); } catch { canManage = false; }
  const self = t.id === req.user.id;
  const statusActions = [];
  if (canManage && !self) {
    if (t.status === 'active') statusActions.push(['suspended', 'Suspend'], ['deactivated', 'Deactivate (employee has left)']);
    if (t.status === 'suspended') statusActions.push(['active', 'Reactivate'], ['deactivated', 'Deactivate (employee has left)']);
    if (t.status === 'invited') statusActions.push(['deactivated', 'Cancel invitation / deactivate']);
    if (t.status === 'deactivated') statusActions.push(['invited', 'Rehire / reactivate (sends new invitation)']);
  }
  const assignable = canManage && !self ? assignableRoles(req) : [];
  res.page({
    title: displayName(t), wide: true,
    body: html`<p><a href="/admin/employees">← Employees</a></p>
    <div class="page-head"><section class="welcome">${avatar(t, 72)}<div><h1>${displayName(t)}${t.is_demo ? html` <span class="pill muted">DEMO</span>` : ''}</h1>
      <div class="muted">${t.job_title || ''}${empNo(t.employee_number, ' · ')} · ${role.name}</div><div>${statusPill(t.status)}</div></div></section>
      <div class="btn-row">
        ${canManage ? html`<a class="btn" href="/admin/employees/${t.id}/edit">Edit profile</a>` : ''}
        ${has('reports.confidential') ? html`<a class="btn" href="/admin/employees/${t.id}/package">Download employee file</a>` : ''}
        ${has('training.manage') ? html`<a class="btn" href="/admin/employees/${t.id}/training-file">Download training file</a>` : ''}
        ${has('discipline.manage') ? html`<a class="btn" href="/admin/employees/${t.id}/discipline">Disciplinary records</a>` : ''}
      </div></div>
    <div class="cols">
      <section class="card"><h2>Profile</h2><dl class="kv">
        <dt>Full legal name</dt><dd>${t.legal_name}</dd><dt>Preferred name</dt><dd>${t.preferred_name || ''}</dd>
        <dt>Email</dt><dd>${t.email}</dd><dt>Phone</dt><dd>${t.phone || ''}</dd>
        <dt>Primary location</dt><dd>${loc ? loc.name : ''}</dd><dt>Additional locations</dt><dd>${extraL.join(', ')}</dd>
        <dt>Primary department</dt><dd>${dept ? dept.name : ''}</dd><dt>Additional departments</dt><dd>${extraD.join(', ')}</dd>
        <dt>Hire date</dt><dd>${fmtDate(t.hire_date)}</dd>${t.separation_date ? html`<dt>Separation date</dt><dd>${fmtDate(t.separation_date)}</dd>` : ''}
        <dt>Emergency contact</dt><dd>${[t.emergency_name, t.emergency_relation, t.emergency_phone].filter(Boolean).join(' · ')}</dd>
        <dt>Responsibilities</dt><dd>${t.responsibilities || ''}</dd><dt>Authorized vehicle classifications</dt><dd>${t.vehicle_classes || ''}</dd>
        <dt>Last sign-in</dt><dd>${fmtDateTime(t.last_login_at) || 'Never'}</dd><dt>Two-step sign-in</dt><dd>${t.mfa_enabled ? 'On' : 'Off'}</dd>
        <dt>Record created</dt><dd>${fmtDateTime(t.created_at)}</dd>
      </dl></section>
      <section class="card"><h2>Account</h2>
        ${canManage && !self ? html`
        ${t.status === 'invited' ? html`<form method="post" action="/admin/employees/${t.id}/invite" class="inline">${csrfField(req)}<button class="btn">Create new invitation link</button></form>` : ''}
        ${deletableInvite(t) && req.user.isOwner ? html`<form method="post" action="/admin/employees/${t.id}/delete-invitation" class="inline">${csrfField(req)}<button class="btn btn-danger" ${confirmAttr(`Delete ${displayName(t)}'s invitation and remove them from Crew Central? Their invitation link stops working. This cannot be undone.`)}>Delete invitation</button></form>` : ''}
        ${t.status === 'active' ? html`<form method="post" action="/admin/employees/${t.id}/reset" class="inline">${csrfField(req)}<button class="btn">Create password reset link</button></form>
          <form method="post" action="/admin/employees/${t.id}/signout" class="inline">${csrfField(req)}<button class="btn" ${confirmAttr('Sign this employee out of every device?')}>Sign out everywhere</button></form>` : ''}
        ${statusActions.length ? html`<form method="post" action="/admin/employees/${t.id}/status" class="stack box">
          ${csrfField(req)}<h3>Change Account Status</h3>
          ${field('New status', html`<select name="to_status" required>${options(statusActions, null, { blank: 'Choose…' })}</select>`)}
          ${field('Separation date (when deactivating)', html`<input type="date" name="separation_date" value="${pacificToday()}">`)}
          ${field('Reason (required)', html`<input name="reason" required maxlength="300">`, 'Recorded permanently in the account history.')}
          <button class="btn" ${confirmAttr('Change this account\'s status?')}>Change status</button></form>` : ''}
        ${assignable.length ? html`<form method="post" action="/admin/employees/${t.id}/role" class="stack box">
          ${csrfField(req)}<h3>Permission Level</h3>
          ${field('Level', html`<select name="role_id">${options(assignable.map((x) => [x.id, x.name]), t.role_id)}</select>`)}
          ${field('Reason (required)', html`<input name="reason" required maxlength="300">`)}
          <button class="btn" ${confirmAttr('Change this employee\'s permission level?')}>Change level</button></form>` : ''}`
        : html`<p class="muted small">${self ? 'You cannot change your own status or permission level. Another authorized person must do it.' : 'You do not have authority to change this account.'}</p>`}
        ${req.user.isOwner && t.mfa_enabled && t.id !== req.user.id ? html`<form method="post" action="/admin/employees/${t.id}/reset-mfa" class="stack box">${csrfField(req)}<h3>Two-Step Sign-In</h3><p class="small">On. If they lost or replaced their phone, reset it and they will set it up again at their next sign-in.</p><div><button class="btn" ${confirmAttr('Reset two-step sign-in for this person? They will be signed out.')}>Reset two-step sign-in</button></div></form>` : ''}
        ${req.user.isOwner && t.email !== 'deleted-employee@invalid' ? html`<form method="post" action="/admin/employees/${t.id}/number" class="stack box">${csrfField(req)}<h3>Employee Number</h3>
          ${field('Employee number', html`<input name="employee_number" required maxlength="20" pattern="[A-Za-z0-9_-]{1,20}" value="${t.employee_number}">`, 'Letters, numbers and dashes, up to 20 characters. Each employee needs a different number.')}
          ${field('Reason (optional)', html`<input name="reason" maxlength="300">`)}
          <div><button class="btn">Save number</button></div></form>` : ''}
        ${req.user.isOwner && !self && req.app.locals.settings().allow_employee_delete === '1' && !deletableInvite(t) && t.email !== 'deleted-employee@invalid' ? html`<details class="box"><summary>Permanently delete this employee</summary>
          <form method="post" action="/admin/employees/${t.id}/purge" class="stack">${csrfField(req)}
            <p class="small">For test accounts and mistakes. This removes ${displayName(t)}'s employee record, sign-in, contact and emergency details, notifications, history and files on their record. Where they appear in company records (jobs, inspections, incidents, training, time off, approvals), they are shown as "Deleted employee". The audit log keeps its existing entries and records this deletion. <b>This cannot be undone.</b> For someone who has left the company, use Deactivate instead so their history is kept.</p>
            ${field(`Type their full legal name to confirm: ${t.legal_name}`, html`<input name="confirm_name" required maxlength="120" autocomplete="off">`)}
            ${field('Reason (required)', html`<input name="reason" required maxlength="300" placeholder="For example: test account">`)}
            <div><button class="btn btn-danger">Permanently delete</button></div></form></details>` : ''}
        <h3>Status History</h3><ul class="plain">${status.map((h) => html`<li>${fmtDateTime(h.changed_at)}: ${STATUS_LABEL[h.from_status] || 'New'} → <b>${STATUS_LABEL[h.to_status]}</b>${h.reason ? ` · “${h.reason}”` : ''} <span class="muted small">by ${h.by_name || 'System'}</span></li>`)}</ul>
        <h3>Permission Level History</h3><ul class="plain">${roles.map((h) => html`<li>${fmtDateTime(h.changed_at)}: ${h.from_name || 'New'} → <b>${h.to_name}</b>${h.reason ? ` · “${h.reason}”` : ''} <span class="muted small">by ${h.by_name || 'System'}</span></li>`)}</ul>
      </section>
    </div>
    ${has('training.manage') ? (() => { const T = require('../training'); const en = T.myEnrollments(req.app.locals.db, t.id); const certs = req.app.locals.db.prepare("SELECT * FROM certifications WHERE user_id = ? AND status = 'active' ORDER BY name").all(t.id); const ob = T.onboardingState(req.app.locals.db, t.id);
      return html`<section class="card"><h2>Training and Certifications</h2>${ob ? html`<p>Onboarding: <a href="/admin/training/onboarding/${t.id}">${ob.n} of ${ob.total} done</a>${ob.completed_at ? ` · completed ${fmtDate(ob.completed_at)}` : ''}</p>` : ''}
        ${en.length ? html`<ul class="list">${en.map((e) => html`<li>${e.title} ${T.pill(e.st)}${e.st.completion ? html` <span class="small muted">${fmtDate(e.st.completion.completed_on)}</span>` : ''}</li>`)}</ul>` : empty('No training assigned.')}
        ${certs.length ? html`<h3>Certifications</h3><ul class="plain">${certs.map((c) => html`<li>${c.name}${c.expires_date ? ` · expires ${fmtDate(c.expires_date)}` : ''}</li>`)}</ul>` : ''}</section>`; })() : ''}
    <section class="card"><h2>Acknowledgments</h2>
      ${acks.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Announcement</th><th>Version</th><th>Viewed</th><th>Acknowledged</th><th>Status</th></tr></thead><tbody>
      ${acks.map((k) => html`<tr><td><a href="/admin/announcements/${k.ann_id}">${k.number} · ${k.title}</a></td><td>v${k.ack_version}</td><td>${fmtDateTime(k.first_viewed_at) || html`<span class="muted">Not viewed</span>`}</td><td>${fmtDateTime(k.ack_current)}</td><td>${statusPill(k.ack_status)}</td></tr>`)}</tbody></table></div>`
        : empty('No announcements have required this employee\'s acknowledgment.')}
    </section>
    <div class="cols">
      <section class="card"><h2>Correction Requests</h2>${corr.length ? html`<ul class="plain">${corr.map((c) => html`<li>${statusPill(c.status)} ${(CORRECTABLE.find((x) => x[0] === c.field) || [, c.field])[1]}: “${c.current_value || ''}” → “${c.requested_value}” <span class="muted small">${fmtDate(c.created_at)}</span></li>`)}</ul>` : empty('None.')}
        ${has('corrections.review') && corr.some((c) => c.status === 'pending') ? html`<a class="btn btn-sm" href="/admin/corrections">Review pending requests</a>` : ''}</section>
      ${notes ? html`<section class="card confidential"><h2>Confidential Management Notes</h2>
        <p class="muted small">Visible only to people with confidential-records permission. Notes cannot be edited or deleted once saved.</p>
        <form method="post" action="/admin/employees/${t.id}/notes" class="stack">${csrfField(req)}<textarea data-rich name="body" rows="3" required maxlength="4000" aria-label="New note"></textarea><button class="btn">Add note</button></form>
        ${notes.length ? html`<ul class="plain">${notes.map((n) => html`<li><div class="muted small">${fmtDateTime(n.created_at)} · ${n.author}</div>${rich(n.body)}</li>`)}</ul>` : ''}
      </section>` : ''}
    </div>`,
  });
});

r.get('/admin/employees/:id/edit', perm('employees.manage'), (req, res, next) => {
  let t; try { t = loadTarget(req, req.params.id); assertCanManage(req, t); } catch (e) { return next(e); }
  res.page({ title: 'Edit Employee', body: html`<h1>Edit ${displayName(t)}</h1>${empForm(req, t)}` });
});

r.post('/admin/employees/:id/edit', perm('employees.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  let t; let f;
  try { t = loadTarget(req, req.params.id); assertCanManage(req, t); f = readEmp(req); } catch (e) { return next(e); }
  const clash = db.prepare('SELECT id FROM users WHERE email = ? AND id <> ?').get(f.email, t.id);
  if (clash) return next(new HttpError(400, 'Another employee record already uses that email.'));
  const d = diff(t, f, PROFILE_FIELDS);
  const beforeL = db.prepare('SELECT location_id FROM user_locations WHERE user_id = ? ORDER BY 1').all(t.id).map((x) => x.location_id).join(',');
  const beforeD = db.prepare('SELECT department_id FROM user_departments WHERE user_id = ? ORDER BY 1').all(t.id).map((x) => x.department_id).join(',');
  db.transaction(() => {
    db.prepare(`UPDATE users SET ${PROFILE_FIELDS.map((k) => `${k} = @${k}`).join(', ')}, updated_at = @at WHERE id = @id`).run({ ...Object.fromEntries(PROFILE_FIELDS.map((k) => [k, f[k]])), at: nowIso(), id: t.id });
    saveMemberships(db, t.id, f);
  })();
  const afterL = [...f.extra_locations].sort((a, b) => a - b).join(','); const afterD = [...f.extra_departments].sort((a, b) => a - b).join(',');
  if (beforeL !== afterL) { d.before.extra_locations = beforeL; d.after.extra_locations = afterL; d.changed = true; }
  if (beforeD !== afterD) { d.before.extra_departments = beforeD; d.after.extra_departments = afterD; d.changed = true; }
  if (d.changed) audit.log(req, 'employee.updated', { entityType: 'user', entityId: t.id, before: d.before, after: d.after, reason: str(req.body.reason, 300) || null });
  savePhoto(req, t.id);
  if (d.before.email !== undefined) { req.app.locals.auth.revokeAllForUser(t.id); req.app.locals.auth.forgetDevices(t.id); }
  res.flash('ok', d.changed ? 'Profile updated. The change is recorded in the audit log.' : 'No changes.');
  res.redirect(`/admin/employees/${t.id}`);
});

r.post('/admin/employees/:id/status', perm('employees.manage'), (req, res, next) => {
  const { db, audit, auth } = req.app.locals;
  let t; try { t = loadTarget(req, req.params.id); assertCanManage(req, t); } catch (e) { return next(e); }
  if (t.id === req.user.id) return next(new HttpError(403, 'You cannot change your own account status.'));
  const to = str(req.body.to_status, 20); const reason = str(req.body.reason, 300);
  const allowed = { active: ['suspended', 'deactivated'], suspended: ['active', 'deactivated'], invited: ['deactivated'], deactivated: ['invited'] }[t.status] || [];
  if (!allowed.includes(to)) return next(new HttpError(400, 'That status change is not allowed.'));
  if (!reason) return next(new HttpError(400, 'A reason is required.'));
  const isOwnerTarget = targetRole(db, t).key === 'owner';
  if (isOwnerTarget && t.status === 'active' && to !== 'active' && activeOwnerCount(db) <= 1) return next(new HttpError(400, 'This is the only active Owner. Add another Owner first.'));
  const sep = str(req.body.separation_date, 10);
  if (to === 'deactivated' && sep && !isYmd(sep)) return next(new HttpError(400, 'Separation date is not valid.'));
  const now = nowIso();
  db.transaction(() => {
    db.prepare('UPDATE users SET status = ?, separation_date = ?, updated_at = ? WHERE id = ?')
      .run(to, to === 'deactivated' ? (sep || pacificToday()) : to === 'invited' ? null : t.separation_date, now, t.id);
    db.prepare('INSERT INTO employee_status_history (user_id, from_status, to_status, reason, changed_by, changed_at) VALUES (?,?,?,?,?,?)').run(t.id, t.status, to, reason, req.user.id, now);
  })();
  if (to !== 'active') { auth.revokeAllForUser(t.id); auth.forgetDevices(t.id); }
  audit.log(req, to === 'deactivated' ? 'employee.deactivated' : to === 'suspended' ? 'employee.suspended' : 'employee.reactivated',
    { entityType: 'user', entityId: t.id, before: { status: t.status }, after: { status: to, separation_date: to === 'deactivated' ? (sep || pacificToday()) : null }, reason });
  if (to === 'invited') {
    const token = auth.issueToken(t.id, 'invite', req.user.id, 24 * 14);
    audit.log(req, 'auth.invitation_issued', { entityType: 'user', entityId: t.id });
    return showLink(req, res, t.id, 'invite', token);
  }
  res.flash('ok', `Status changed to ${STATUS_LABEL[to]}. All history is preserved.`);
  res.redirect(`/admin/employees/${t.id}`);
});

r.post('/admin/employees/:id/role', perm('employees.manage'), (req, res, next) => {
  const { db, audit, auth } = req.app.locals;
  let t; try { t = loadTarget(req, req.params.id); assertCanManage(req, t); } catch (e) { return next(e); }
  if (t.id === req.user.id) return next(new HttpError(403, 'You cannot change your own permission level.'));
  const role = assignableRoles(req).find((x) => x.id === Number(req.body.role_id));
  if (!role) return next(new HttpError(403, 'You cannot assign that permission level.'));
  const reason = str(req.body.reason, 300);
  if (!reason) return next(new HttpError(400, 'A reason is required.'));
  if (role.id === t.role_id) { res.flash('ok', 'No change.'); return res.redirect(`/admin/employees/${t.id}`); }
  const from = targetRole(db, t);
  if (from.key === 'owner' && t.status === 'active' && activeOwnerCount(db) <= 1) return next(new HttpError(400, 'This is the only active Owner. Add another Owner first.'));
  db.transaction(() => {
    db.prepare('UPDATE users SET role_id = ?, updated_at = ? WHERE id = ?').run(role.id, nowIso(), t.id);
    db.prepare('INSERT INTO role_history (user_id, from_role_id, to_role_id, reason, changed_by, changed_at) VALUES (?,?,?,?,?,?)').run(t.id, from.id, role.id, reason, req.user.id, nowIso());
  })();
  auth.revokeAllForUser(t.id); // new permissions apply on next sign-in
  audit.log(req, 'employee.role_changed', { entityType: 'user', entityId: t.id, before: { role: from.key }, after: { role: role.key }, reason });
  res.flash('ok', `Permission level changed to ${role.name}. They will need to sign in again.`);
  res.redirect(`/admin/employees/${t.id}`);
});

r.post('/admin/employees/:id/invite', perm('employees.manage'), (req, res, next) => {
  const { audit, auth } = req.app.locals;
  let t; try { t = loadTarget(req, req.params.id); assertCanManage(req, t); } catch (e) { return next(e); }
  if (t.status !== 'invited') return next(new HttpError(400, 'Invitations are only for accounts that have not been activated yet.'));
  const token = auth.issueToken(t.id, 'invite', req.user.id, 24 * 14);
  audit.log(req, 'auth.invitation_issued', { entityType: 'user', entityId: t.id });
  showLink(req, res, t.id, 'invite', token);
});

// An invitation that was never accepted (no password ever set, never signed in) can be deleted by an Owner, for
// example when it was sent to the wrong person or by mistake. Anyone who has ever signed in is kept and deactivated
// instead, so their history survives. The deletion itself is recorded in the audit log.
const deletableInvite = (t) => t.status === 'invited' && !t.password_hash && !t.last_login_at;
// Rows created automatically for a new invitation that go with it.
const INVITE_ROWS = ['sessions', 'trusted_devices', 'auth_tokens', 'user_locations', 'user_departments', 'employee_status_history', 'role_history', 'notifications', 'email_outbox', 'announcement_recipients', 'calendar_feeds', 'company_calendar_feeds'];
r.post('/admin/employees/:id/delete-invitation', perm('employees.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  if (!req.user.isOwner) return next(new HttpError(403, 'Only an Owner can delete an invitation.'));
  const t = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
  if (!t) return next(new HttpError(404, 'Employee not found.'));
  if (!deletableInvite(t)) return next(new HttpError(400, 'Only invitations that were never accepted can be deleted. This person has signed in, so their record is kept. Deactivate them instead.'));
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((x) => x.name));
  try {
    db.transaction(() => {
      if (tables.has('sm_crew_members')) db.prepare("UPDATE sm_crew_members SET user_id = NULL, match_note = 'Invitation deleted', matched_by = NULL, matched_at = NULL WHERE user_id = ?").run(t.id);
      for (const tb of INVITE_ROWS) if (tables.has(tb)) db.prepare(`DELETE FROM ${tb} WHERE user_id = ?`).run(t.id);
      db.prepare('DELETE FROM users WHERE id = ?').run(t.id);
    })();
  } catch (e) {
    if (/FOREIGN KEY/i.test(e.message)) return next(new HttpError(400, 'This invitation already has records linked to it (for example a job assignment, training or a document), so it cannot be deleted. Use "Cancel invitation / deactivate" instead.'));
    return next(e);
  }
  audit.log(req, 'employee.invitation_deleted', { entityType: 'user', entityId: t.id, before: { employee_number: t.employee_number, legal_name: t.legal_name, email: t.email } });
  res.flash('ok', `${displayName(t)}'s invitation was deleted.`);
  res.redirect('/admin/employees');
});

r.post('/admin/employees/:id/purge', perm('employees.manage'), (req, res, next) => {
  const { db, audit, settings, uploadDir } = req.app.locals;
  if (!req.user.isOwner) return next(new HttpError(403, 'Only an Owner can permanently delete an employee.'));
  if (settings().allow_employee_delete !== '1') return next(new HttpError(403, 'Permanent delete is turned off in Company Settings.'));
  const t = db.prepare('SELECT u.*, r.key role_key FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?').get(Number(req.params.id));
  if (!t || t.email === require('../purge').PLACEHOLDER_EMAIL) return next(new HttpError(404, 'Employee not found.'));
  if (t.id === req.user.id) return next(new HttpError(403, 'You cannot delete your own account.'));
  if (t.role_key === 'owner' && t.status === 'active' && activeOwnerCount(db) <= 1) return next(new HttpError(400, 'This is the only active Owner.'));
  const reason = str(req.body.reason, 300);
  if (!reason) return next(new HttpError(400, 'A reason is required.'));
  if (String(req.body.confirm_name || '').trim().toLowerCase() !== String(t.legal_name).trim().toLowerCase()) return next(new HttpError(400, 'The name you typed does not match. Nothing was deleted.'));
  let out;
  try { out = require('../purge').purgeEmployee(db, t.id, { uploadDir }); } catch (e) { return next(new HttpError(400, `Nothing was deleted: ${e.message}`)); }
  audit.log(req, 'employee.permanently_deleted', { entityType: 'user', entityId: t.id, before: { employee_number: t.employee_number, legal_name: t.legal_name, email: t.email, status: t.status }, after: out, reason });
  res.flash('ok', `${t.legal_name} was permanently deleted.`);
  res.redirect('/admin/employees');
});

// Owner resets another person's two-step sign-in (lost or replaced phone). They set it up again at next sign-in.
r.post('/admin/employees/:id/reset-mfa', perm('employees.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  if (!req.user.isOwner) return next(new HttpError(403, 'Only an Owner can reset two-step sign-in.'));
  const u = db.prepare('SELECT id, mfa_enabled FROM users WHERE id = ?').get(Number(req.params.id));
  if (!u) return next(new HttpError(404, 'Employee not found.'));
  if (u.id === req.user.id) return next(new HttpError(400, 'Another Owner must reset your own two-step sign-in.'));
  db.prepare('UPDATE users SET mfa_enabled = 0, mfa_secret = NULL WHERE id = ?').run(u.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  db.prepare('DELETE FROM trusted_devices WHERE user_id = ?').run(u.id);
  audit.log(req, 'auth.mfa_reset', { entityType: 'user', entityId: u.id, reason: str(req.body.reason, 300) || 'Lost or replaced phone' });
  res.flash('ok', 'Two-step sign-in was reset. They will be asked to set it up again when they sign in.');
  res.redirect(`/admin/employees/${u.id}`);
});
r.post('/admin/employees/:id/number', perm('employees.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  if (!req.user.isOwner) return next(new HttpError(403, 'Only an Owner can change employee numbers.'));
  const t = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
  if (!t || t.email === 'deleted-employee@invalid') return next(new HttpError(404, 'Employee not found.'));
  const num = String(req.body.employee_number || '').trim();
  if (!/^[A-Za-z0-9_-]{1,20}$/.test(num)) return next(new HttpError(400, 'Use letters, numbers and dashes only, up to 20 characters.'));
  if (num === t.employee_number) { res.flash('ok', 'No change.'); return res.redirect(`/admin/employees/${t.id}`); }
  if (db.prepare('SELECT 1 FROM users WHERE lower(employee_number) = lower(?) AND id <> ?').get(num, t.id)) return next(new HttpError(400, `Another employee already has number ${num}.`));
  db.prepare('UPDATE users SET employee_number = ?, updated_at = ? WHERE id = ?').run(num, nowIso(), t.id);
  audit.log(req, 'employee.number_changed', { entityType: 'user', entityId: t.id, before: { employee_number: t.employee_number }, after: { employee_number: num }, reason: str(req.body.reason, 300) || null });
  res.flash('ok', `Employee number changed to ${num}.`);
  res.redirect(`/admin/employees/${t.id}`);
});
r.post('/admin/employees/:id/reset', perm('employees.manage'), (req, res, next) => {
  const { audit, auth } = req.app.locals;
  let t; try { t = loadTarget(req, req.params.id); assertCanManage(req, t); } catch (e) { return next(e); }
  if (t.id === req.user.id) return next(new HttpError(400, 'Change your own password from My Profile.'));
  if (t.status !== 'active') return next(new HttpError(400, 'Only active accounts can be reset.'));
  const token = auth.issueToken(t.id, 'reset', req.user.id, 24);
  audit.log(req, 'auth.password_reset_issued', { entityType: 'user', entityId: t.id });
  showLink(req, res, t.id, 'reset', token);
});
r.post('/admin/employees/:id/signout', perm('employees.manage'), (req, res, next) => {
  const { audit, auth } = req.app.locals;
  let t; try { t = loadTarget(req, req.params.id); assertCanManage(req, t); } catch (e) { return next(e); }
  auth.revokeAllForUser(t.id);
  auth.forgetDevices(t.id);
  audit.log(req, 'auth.sessions_revoked', { entityType: 'user', entityId: t.id });
  res.flash('ok', 'Signed out of all devices.');
  res.redirect(`/admin/employees/${t.id}`);
});
r.post('/admin/employees/:id/notes', perm('employees.confidential'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  let t; try { t = loadTarget(req, req.params.id); } catch (e) { return next(e); }
  const body = str(req.body.body, 4000);
  if (!body) return next(new HttpError(400, 'Note is empty.'));
  const id = db.prepare('INSERT INTO management_notes (user_id, body, author_id, created_at) VALUES (?,?,?,?)').run(t.id, body, req.user.id, nowIso()).lastInsertRowid;
  audit.log(req, 'employee.confidential_note_added', { entityType: 'user', entityId: t.id, after: { note_id: Number(id) } }); // note text is not copied into the audit log
  res.flash('ok', 'Note saved.');
  res.redirect(`/admin/employees/${t.id}`);
});

// ---------- Correction requests ----------
r.get('/admin/corrections', perm('corrections.review'), (req, res) => {
  const { db } = req.app.locals;
  const pending = db.prepare(`SELECT c.*, u.legal_name, u.preferred_name, u.employee_number FROM correction_requests c JOIN users u ON u.id = c.user_id WHERE c.status = 'pending' ORDER BY c.id`).all();
  const done = db.prepare(`SELECT c.*, u.legal_name, u.preferred_name, u.employee_number, rv.legal_name reviewer FROM correction_requests c JOIN users u ON u.id = c.user_id LEFT JOIN users rv ON rv.id = c.reviewed_by WHERE c.status <> 'pending' ORDER BY c.reviewed_at DESC LIMIT 100`).all();
  const label = (f) => (CORRECTABLE.find((x) => x[0] === f) || [, f])[1];
  res.page({
    title: 'Correction Requests', wide: true,
    body: html`<h1>Employee Correction Requests</h1>
    <section class="card"><h2>Waiting for Review</h2>${pending.length ? html`<div class="stack">${pending.map((c) => html`<div class="box">
      <b>${displayName(c)}</b> <span class="muted small">${empNo(c.employee_number, '', ' · ')}${fmtDateTime(c.created_at)}</span>
      <div>${label(c.field)}: <span class="muted">“${c.current_value || 'blank'}”</span> → <b>“${c.requested_value}”</b></div>${c.reason ? html`<div class="small">Note: ${c.reason}</div>` : ''}
      <form method="post" action="/admin/corrections/${c.id}" class="row-form">${csrfField(req)}
        <input name="review_note" placeholder="Note to employee (required if denying)" maxlength="300" aria-label="Review note">
        ${c.field === 'other' ? html`<button class="btn" name="decision" value="approved">Mark resolved</button>` : html`<button class="btn btn-primary" name="decision" value="approved" ${confirmAttr('Apply this change to the employee record?')}>Approve and apply</button>`}
        <button class="btn" name="decision" value="denied">Deny</button></form></div>`)}</div>` : empty('No pending requests.')}</section>
    <section class="card"><h2>Recently Reviewed</h2>${done.length ? html`<ul class="plain">${done.map((c) => html`<li>${statusPill(c.status)} ${displayName(c)}: ${label(c.field)} → “${c.requested_value}” <span class="muted small">by ${c.reviewer} ${fmtDateTime(c.reviewed_at)}</span></li>`)}</ul>` : empty('None yet.')}</section>`,
  });
});

r.post('/admin/corrections/:id', perm('corrections.review'), (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  const c = db.prepare("SELECT * FROM correction_requests WHERE id = ? AND status = 'pending'").get(Number(req.params.id));
  if (!c) return next(new HttpError(404, 'Request not found or already reviewed.'));
  const decision = req.body.decision === 'approved' ? 'approved' : 'denied';
  const note = str(req.body.review_note, 300);
  if (decision === 'denied' && !note) return next(new HttpError(400, 'Please give the employee a short reason when denying.'));
  const t = db.prepare('SELECT * FROM users WHERE id = ?').get(c.user_id);
  if (decision === 'approved' && c.field !== 'other') {
    if (!req.user.permissions.has('employees.manage')) return next(new HttpError(403, 'Applying changes requires employee management permission.'));
    try { assertCanManage(req, t); } catch (e) { return next(e); }
    let value = c.requested_value;
    if (c.field === 'email') { value = value.toLowerCase(); if (!isEmail(value) || db.prepare('SELECT id FROM users WHERE email = ? AND id <> ?').get(value, t.id)) return next(new HttpError(400, 'That email is invalid or already in use.')); }
    if (c.field === 'hire_date' && !isYmd(value)) return next(new HttpError(400, 'Hire date must be written as YYYY-MM-DD to apply automatically. Edit the profile directly instead.'));
    if (c.field === 'legal_name' && !value) return next(new HttpError(400, 'Legal name cannot be blank.'));
    db.prepare(`UPDATE users SET ${c.field} = ?, updated_at = ? WHERE id = ?`).run(value, nowIso(), t.id);
    audit.log(req, 'employee.updated', { entityType: 'user', entityId: t.id, before: { [c.field]: t[c.field] }, after: { [c.field]: value }, reason: `Approved correction request #${c.id}` });
  }
  db.prepare('UPDATE correction_requests SET status = ?, reviewed_by = ?, reviewed_at = ?, review_note = ? WHERE id = ?').run(decision, req.user.id, nowIso(), note || null, c.id);
  audit.log(req, `correction.${decision}`, { entityType: 'correction_request', entityId: c.id, reason: note || null });
  svc.notify([c.user_id], { kind: 'correction', title: `Your correction request was ${decision}`, body: note || null, link: '/profile#correction' });
  res.flash('ok', `Request ${decision}.`);
  res.redirect('/admin/corrections');
});

module.exports = r;
module.exports.assertCanManage = assertCanManage;
module.exports.assignableRoles = assignableRoles;
module.exports.createInvitedEmployee = createInvitedEmployee;
module.exports.emailLink = emailLink;
