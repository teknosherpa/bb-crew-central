'use strict';
// Driver qualification files and driver authorization records (spec Part Seven §31, §33 and §36).
// Authorization is always a recorded management decision with a reason; the app never authorizes anyone automatically.
const express = require('express');
const { rich, html, str, nowIso, fmtDate, fmtDateTime, displayName, isYmd, pacificToday, HttpError } = require('../util');
const { empNo } = require('../util');
const { csrfField, options, field, empty, pill, confirmAttr, archivedSection } = require('../ui');
const C = require('../compliance');
const ops = require('../ops');
const { head } = require('./compliance');

const r = express.Router();
const perm = (...p) => (req, res, next) => req.app.locals.auth.requirePerm(...p)(req, res, next);
const has = (req, p) => req.user.permissions.has(p);
const VIEW = ['drivers.view', 'drivers.manage'];
const inScope = (req, uid) => has(req, 'drivers.manage') || ops.employeeInScope(req.app.locals.db, req.user, uid);
const dPill = (s) => { const [t, k] = C.DRIVER_STATUS[s] || [s, '']; return pill(t, k); };
const VERIFY = { pending: ['Pending verification', 'important'], verified: ['Verified', 'ok'], rejected: ['Rejected', 'critical'] };

function load(req, uid) {
  const { db } = req.app.locals;
  const u = db.prepare('SELECT u.*, l.name location_name FROM users u LEFT JOIN locations l ON l.id = u.primary_location_id WHERE u.id = ?').get(Number(uid));
  if (!u || !inScope(req, u.id)) throw new HttpError(404, 'Employee not found.');
  return { u, dp: db.prepare('SELECT * FROM driver_profiles WHERE user_id = ?').get(u.id) };
}

r.get('/compliance/drivers', perm(...VIEW), (req, res) => {
  const { db } = req.app.locals;
  const today = pacificToday();
  const list = C.drivers(db, { includeFormer: req.query.former === '1' }).filter((d) => inScope(req, d.user_id));
  const rows = list.map((d) => {
    const file = C.driverFile(db, d.user_id, today);
    const next = db.prepare("SELECT r.expires_date, t.name FROM dq_records r JOIN dq_item_types t ON t.id = r.item_type_id WHERE r.user_id = ? AND r.status = 'active' AND r.expires_date IS NOT NULL ORDER BY r.expires_date LIMIT 1").get(d.user_id);
    return { ...d, concerns: file.filter((x) => x.required && ['Missing', 'Expired', 'Incomplete', 'Pending Verification'].includes(x.state)), next };
  });
  const candidates = has(req, 'drivers.manage') ? db.prepare("SELECT id, legal_name, preferred_name, employee_number FROM users WHERE status IN ('active','invited') AND id NOT IN (SELECT user_id FROM driver_profiles) ORDER BY legal_name").all() : [];
  res.page({
    title: 'Driver Qualification', wide: true,
    body: html`${head(req, 'drivers', 'Driver qualification files', html`${has(req, 'drivers.manage') ? html`<a class="btn" href="/compliance/drivers/items">Qualification items</a>` : ''}<a class="btn" href="/reports/driver-roster?run=1">Driver roster report</a>`)}
    <p class="muted">Each employee who drives for BackBreakersNW has a driver qualification file: their authorization status (a recorded management decision), and dated records such as license and medical certificate copies. Which items are required is set on the <a href="/compliance/requirements">requirements</a> page.</p>
    ${candidates.length ? html`<form method="post" action="/compliance/drivers" class="card row-form">${csrfField(req)}<label class="field"><span class="lbl">Start a driver file for</span><select name="user_id" required>${options(candidates.map((u) => [u.id, `${displayName(u)}${empNo(u.employee_number, ' (', ')')}`]), null, { blank: 'Choose an employee…' })}</select></label><button class="btn btn-primary">Start driver file</button></form>` : ''}
    <section class="card"><h2>Drivers <span class="count">${rows.length}</span></h2>
      ${rows.length ? html`<div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Driver</th><th>Location</th><th>Status</th><th>Vehicle classifications</th><th>Concerns</th><th>Next expiration</th></tr></thead><tbody>
        ${rows.map((d) => html`<tr><td><a href="/compliance/drivers/${d.user_id}">${displayName(d)}</a> ${empNo(d.employee_number) ? html`<span class="muted">${d.employee_number}</span>` : ''}${d.user_status !== 'active' ? html` ${pill(d.user_status === 'deactivated' ? 'Former employee' : d.user_status, 'muted')}` : ''}</td>
          <td>${d.location_name || ''}</td><td>${dPill(d.status)}${d.restrictions ? html`<div class="muted">${d.restrictions}</div>` : ''}</td><td>${d.vehicle_classes || ''}</td>
          <td>${d.concerns.length ? html`<ul class="plain">${d.concerns.map((x) => html`<li>${C.statusPill(x.state)} ${x.item.name}</li>`)}</ul>` : C.CAN_DRIVE.includes(d.status) ? html`<span class="muted">None found</span>` : ''}</td>
          <td class="${d.next && d.next.expires_date < today ? 'txt-critical' : ''}">${d.next ? html`${fmtDate(d.next.expires_date)}<div class="muted">${d.next.name}</div>` : ''}</td></tr>`)}
      </tbody></table></div>` : empty('No driver files yet. Start one for each employee who drives company vehicles.')}
      <p class="small"><a href="?former=${req.query.former === '1' ? '0' : '1'}">${req.query.former === '1' ? 'Hide' : 'Show'} former employees</a> (their files are kept).</p></section>
    ${C.DISCLAIMER ? html`<p class="small muted">Recording a document here does not itself qualify anyone to drive. Management decides authorization based on the applicable requirements.</p>` : ''}`,
  });
});

r.post('/compliance/drivers', perm('drivers.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const u = db.prepare("SELECT * FROM users WHERE id = ? AND status IN ('active','invited')").get(Number(req.body.user_id));
  if (!u) return next(new HttpError(400, 'Choose an employee.'));
  const now = nowIso();
  db.transaction(() => {
    db.prepare("INSERT OR IGNORE INTO driver_profiles (user_id, status, updated_by, updated_at, created_at) VALUES (?, 'pending', ?, ?, ?)").run(u.id, req.user.id, now, now);
    db.prepare('INSERT INTO driver_status_history (user_id, from_status, to_status, reason, changed_by, changed_at) VALUES (?,?,?,?,?,?)').run(u.id, null, 'pending', 'Driver qualification file started', req.user.id, now);
  })();
  audit.log(req, 'driver.file_started', { entityType: 'user', entityId: u.id });
  res.flash('ok', 'Driver file started. Add the qualification records, then record an authorization decision.');
  res.redirect(`/compliance/drivers/${u.id}`);
});

r.get('/compliance/drivers/items', perm('drivers.manage'), (req, res) => {
  const { db } = req.app.locals;
  const items = db.prepare('SELECT t.*, (SELECT COUNT(*) FROM dq_records r WHERE r.item_type_id = t.id) n FROM dq_item_types t ORDER BY t.status, t.sort, t.id').all();
  res.page({
    title: 'Driver Qualification Items',
    body: html`${head(req, 'drivers', 'Driver qualification items')}
    <p class="muted">The kinds of records kept in each driver's file. Whether an item is required is set on the <a href="/compliance/requirements">requirements</a> page, so ownership can match it to the vehicles and operating authority that apply.</p>
    <section class="card">${items.filter((t) => t.status !== 'archived').map((t) => html`<form method="post" action="/compliance/drivers/items/${t.id}" class="row-form">${csrfField(req)}
      <input name="name" value="${t.name}" maxlength="120" required aria-label="Name"><input name="description" value="${t.description || ''}" maxlength="300" placeholder="Description" aria-label="Description">
      <label class="check"><input type="checkbox" name="has_expiry" value="1" ${t.has_expiry ? 'checked' : ''}> Expires</label>
      <select name="status" aria-label="Status">${options([['active', 'In use'], ['archived', 'Archived']], t.status)}</select>
      <button class="btn btn-sm">Save</button><span class="small muted">${t.n} record${t.n === 1 ? '' : 's'}</span></form>`)}
      ${archivedSection(req, items.filter((t) => t.status === 'archived').length, html`${items.filter((t) => t.status === 'archived').map((t) => html`<form method="post" action="/compliance/drivers/items/${t.id}" class="row-form">${csrfField(req)}
      <input name="name" value="${t.name}" maxlength="120" required aria-label="Name"><input name="description" value="${t.description || ''}" maxlength="300" placeholder="Description" aria-label="Description">
      <label class="check"><input type="checkbox" name="has_expiry" value="1" ${t.has_expiry ? 'checked' : ''}> Expires</label>
      <select name="status" aria-label="Status">${options([['active', 'In use'], ['archived', 'Archived']], t.status)}</select>
      <button class="btn btn-sm">Save</button><span class="small muted">${t.n} record${t.n === 1 ? '' : 's'}</span></form>`)}`, 'Archived Items')}</section>
    <section class="card"><h2>Add an Item</h2><form method="post" action="/compliance/drivers/items" class="row-form">${csrfField(req)}
      <input name="name" required maxlength="120" placeholder="Name"><input name="description" maxlength="300" placeholder="Description"><label class="check"><input type="checkbox" name="has_expiry" value="1" checked> Expires</label><button class="btn">Add</button></form></section>`,
  });
});
r.post('/compliance/drivers/items', perm('drivers.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const name = str(req.body.name, 120); if (!name) return next(new HttpError(400, 'Name is required.'));
  if (db.prepare('SELECT 1 FROM dq_item_types WHERE name = ?').get(name)) return next(new HttpError(400, 'An item with that name already exists.'));
  const id = db.prepare('INSERT INTO dq_item_types (name, description, has_expiry, sort, created_at, updated_at) VALUES (?,?,?,?,?,?)').run(name, str(req.body.description, 300) || null, req.body.has_expiry ? 1 : 0, 100, nowIso(), nowIso()).lastInsertRowid;
  audit.log(req, 'driver.item_type_created', { entityType: 'dq_item_type', entityId: Number(id), after: { name } });
  res.redirect('/compliance/drivers/items');
});
r.post('/compliance/drivers/items/:id', perm('drivers.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const t = db.prepare('SELECT * FROM dq_item_types WHERE id = ?').get(Number(req.params.id));
  const name = str(req.body.name, 120);
  if (!t || !name) return next(new HttpError(400, 'Name is required.'));
  const f = { name, description: str(req.body.description, 300) || null, has_expiry: req.body.has_expiry ? 1 : 0, status: req.body.status === 'archived' ? 'archived' : 'active' };
  try { db.prepare('UPDATE dq_item_types SET name = ?, description = ?, has_expiry = ?, status = ?, updated_at = ? WHERE id = ?').run(f.name, f.description, f.has_expiry, f.status, nowIso(), t.id); } catch { return next(new HttpError(400, 'An item with that name already exists.')); }
  const { diff } = require('../audit'); const ch = diff(t, f, Object.keys(f));
  audit.log(req, 'driver.item_type_updated', { entityType: 'dq_item_type', entityId: t.id, before: ch.before, after: ch.after });
  res.flash('ok', 'Saved.');
  res.redirect('/compliance/drivers/items');
});

r.get('/compliance/drivers/:uid', perm(...VIEW), (req, res, next) => {
  if (!/^\d+$/.test(req.params.uid)) return next('route');
  const { db } = req.app.locals;
  let u; let dp; try { ({ u, dp } = load(req, req.params.uid)); } catch (e) { return next(e); }
  if (!dp) return next(new HttpError(404, 'This employee has no driver file yet.'));
  const manage = has(req, 'drivers.manage');
  const file = C.driverFile(db, u.id);
  const concerns = file.filter((x) => x.required && ['Missing', 'Expired', 'Incomplete', 'Pending Verification'].includes(x.state));
  const records = db.prepare(`SELECT r.*, t.name item, c.legal_name c_legal, c.preferred_name c_pref, v.legal_name v_legal, v.preferred_name v_pref FROM dq_records r JOIN dq_item_types t ON t.id = r.item_type_id
    LEFT JOIN users c ON c.id = r.created_by LEFT JOIN users v ON v.id = r.verified_by WHERE r.user_id = ? ORDER BY r.status, t.sort, r.id DESC`).all(u.id);
  const hist = db.prepare('SELECT h.*, x.legal_name, x.preferred_name FROM driver_status_history h LEFT JOIN users x ON x.id = h.changed_by WHERE h.user_id = ? ORDER BY h.id DESC').all(u.id);
  const jobs = db.prepare("SELECT j.id, j.number, j.job_date, j.job_type FROM job_crew c JOIN jobs j ON j.id = c.job_id WHERE c.user_id = ? AND c.role = 'driver' AND c.removed_at IS NULL ORDER BY j.job_date DESC LIMIT 8").all(u.id);
  const files = (rid) => ops.filesFor(db, 'dq_record', rid);
  const items = db.prepare("SELECT id, name, has_expiry FROM dq_item_types WHERE status = 'active' ORDER BY sort, id").all();
  res.page({
    title: `Driver file: ${displayName(u)}`, wide: true,
    body: html`${head(req, 'drivers', `Driver file: ${displayName(u)}`, html`${manage ? html`<a class="btn btn-primary" href="/compliance/drivers/${u.id}/road-exam">Road Test Examination</a><a class="btn" href="/compliance/drivers/${u.id}/road-test">Road Test Certificate</a><a class="btn" href="/compliance/drivers/${u.id}/file">Download driver file (ZIP)</a>` : ''}<a class="btn btn-quiet" href="/compliance/drivers">All drivers</a>`)}
    ${C.holdBanner(db, { employee: u.id, category: 'driver_qualification' })}
    <div class="cols">
      <section class="card"><h2>Authorization</h2>
        <dl class="kv"><dt>Employee</dt><dd><a href="/admin/employees/${u.id}">${u.legal_name}</a>${empNo(u.employee_number, ' (', ')')}${u.status === 'deactivated' ? ' · former employee' : ''}</dd><dt>Location</dt><dd>${u.location_name || ''}</dd>
          <dt>Status</dt><dd>${dPill(dp.status)}</dd>${dp.restrictions ? html`<dt>Restrictions</dt><dd>${dp.restrictions}</dd>` : ''}<dt>Authorized vehicle classifications</dt><dd>${u.vehicle_classes || html`<span class="muted">Not recorded (edit the employee profile)</span>`}</dd>
          ${dp.notes ? html`<dt>Notes</dt><dd class="pre">${rich(dp.notes)}</dd>` : ''}</dl>
        ${concerns.length ? html`<div class="flash flash-error"><b>Qualification concerns:</b> ${concerns.map((x) => `${x.item.name} (${x.state})`).join(', ')}</div>` : ''}
        ${manage ? html`<form method="post" action="/compliance/drivers/${u.id}/status" class="stack box">${csrfField(req)}
          <div class="grid-2">${field('Decision', html`<select name="status">${options(Object.entries(C.DRIVER_STATUS).map(([k, v]) => [k, v[0]]), dp.status)}</select>`)}
            ${field('Restrictions (if any)', html`<input name="restrictions" maxlength="300" value="${dp.restrictions || ''}" placeholder="e.g. Box trucks only, daylight only">`)}</div>
          ${field('Reason for this decision (required, kept in the history)', html`<input name="reason" required maxlength="500">`)}
          ${concerns.length ? html`<label class="check"><input type="checkbox" name="override" value="1"> I have reviewed the concerns above. Record this decision anyway.</label>` : ''}
          <div><button class="btn btn-primary">Record decision</button></div></form>` : ''}</section>
      <section class="card"><h2>Qualification Checklist</h2><table class="tbl small dq-grid"><tbody>
        ${file.map((x) => html`<tr><td>${x.item.name}${x.required ? html` ${pill('Required', 'info')}` : ''}</td><td>${C.statusPill(x.state)}</td>
          <td>${x.rec ? html`${x.rec.number}${x.rec.expires_date ? html` · expires ${fmtDate(x.rec.expires_date)}` : ''}` : html`<span class="muted">Nothing on file</span>`}</td></tr>`)}
      </tbody></table>
      ${jobs.length ? html`<h3>Recent Driving Assignments</h3><ul class="plain small">${jobs.map((j) => html`<li><a href="/jobs/${j.id}">${j.number}</a> · ${fmtDate(j.job_date)} · ${j.job_type}</li>`)}</ul>` : ''}</section>
    </div>
    ${manage ? html`<section class="card"><h2>Add a Qualification Record</h2>
      <form method="post" action="/compliance/drivers/${u.id}/records" enctype="multipart/form-data" class="stack">${csrfField(req)}
        <div class="grid-3">${field('Item', html`<select name="item_type_id" required>${options(items.map((t) => [t.id, t.name]), null, { blank: 'Choose…' })}</select>`)}
          ${field('Reference (e.g. license number)', html`<input name="reference" maxlength="80" autocomplete="off">`, 'Visible only to people with driver qualification access.')}
          ${field('Issued by', html`<input name="issuer" maxlength="120" placeholder="e.g. Washington State DOL">`)}</div>
        <div class="grid-3">${field('Issued or reviewed on', html`<input type="date" name="issued_date">`)}${field('Expires', html`<input type="date" name="expires_date">`)}${field('Copy of the document (photo or PDF)', html`<input type="file" name="files" accept="image/*,application/pdf" multiple>`)}</div>
        ${field('Notes (class, endorsements, restrictions, who reviewed it)', html`<input name="notes" maxlength="500">`)}
        <p class="small muted">Adding a record of the same item replaces the current one as "superseded"; the earlier record is kept. Records cannot be edited after saving. To correct a mistake, add a corrected record and revoke the wrong one.</p>
        <div><button class="btn btn-primary">Save record</button></div></form></section>` : ''}
    <section class="card"><h2>All Records <span class="count">${records.length}</span></h2>
      ${records.length ? html`<div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Record</th><th>Item</th><th>Reference</th><th>Issued</th><th>Expires</th><th>Status</th><th>Verification</th><th>Files</th><th></th></tr></thead><tbody>
        ${records.map((x) => html`<tr class="${x.status !== 'active' ? 'muted-row' : ''}"><td>${x.number}<div class="muted">${fmtDateTime(x.created_at)} · ${displayName({ legal_name: x.c_legal, preferred_name: x.c_pref })}</div></td><td>${x.item}${x.issuer ? html`<div class="muted">${x.issuer}</div>` : ''}</td>
          <td>${x.reference || ''}</td><td>${fmtDate(x.issued_date)}</td><td>${fmtDate(x.expires_date)}</td>
          <td>${x.status === 'active' ? pill('Current', 'ok') : pill(x.status === 'superseded' ? 'Superseded' : 'Revoked', 'muted')}${x.status_reason ? html`<div class="muted">${x.status_reason}</div>` : ''}</td>
          <td>${pill(VERIFY[x.verification_status][0], VERIFY[x.verification_status][1])}${x.verified_at ? html`<div class="muted">${displayName({ legal_name: x.v_legal, preferred_name: x.v_pref })} ${fmtDate(x.verified_at)}${x.verification_note ? `: ${x.verification_note}` : ''}</div>` : ''}</td>
          <td>${files(x.id).map((f) => html`<a href="/files/${f.id}">${f.original_name}</a><br>`)}${x.notes ? html`<div class="muted">${x.notes}</div>` : ''}</td>
          <td>${manage && x.status === 'active' ? html`${x.verification_status === 'pending' ? html`<form method="post" action="/compliance/dq/${x.id}/verify" class="stack">${csrfField(req)}<select name="result" aria-label="Result">${options([['verified', 'Verified: matches the original'], ['rejected', 'Rejected']], 'verified')}</select><input name="note" maxlength="200" placeholder="Note (required if rejected)"><button class="btn btn-sm">Save verification</button></form>` : ''}
            <form method="post" action="/compliance/dq/${x.id}/revoke" class="stack">${csrfField(req)}<input name="reason" required maxlength="200" placeholder="Why revoke?"><button class="btn btn-sm btn-quiet" ${confirmAttr('Revoke this record? It stays in the file marked revoked.')}>Revoke</button></form>` : ''}</td></tr>`)}
      </tbody></table></div>` : empty('No qualification records yet.')}</section>
    <section class="card"><h2>Authorization History</h2>${hist.length ? html`<ul class="plain">${hist.map((h) => html`<li>${fmtDateTime(h.changed_at)} · ${h.from_status ? html`${C.DRIVER_STATUS[h.from_status][0]} → ` : ''}<b>${C.DRIVER_STATUS[h.to_status][0]}</b>${h.restrictions ? ` (${h.restrictions})` : ''} · ${h.reason} · ${h.legal_name ? displayName(h) : 'System'}</li>`)}</ul>` : empty('No decisions recorded yet.')}</section>`,
  });
});

r.post('/compliance/drivers/:uid/status', perm('drivers.manage'), (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  let u; let dp; try { ({ u, dp } = load(req, req.params.uid)); } catch (e) { return next(e); }
  if (!dp) return next(new HttpError(404, 'No driver file.'));
  const to = C.DRIVER_STATUS[req.body.status] ? req.body.status : null; const reason = str(req.body.reason, 500); const restrictions = str(req.body.restrictions, 300) || null;
  if (!to || !reason) return next(new HttpError(400, 'Choose a decision and give the reason.'));
  const concerns = C.driverConcerns(db, { user_id: u.id });
  if (C.CAN_DRIVE.includes(to) && concerns.length && !req.body.override) return next(new HttpError(400, `This driver's file has open concerns (${concerns.join('; ')}). Tick the review box to record the decision anyway, or add the missing records first.`));
  const now = nowIso();
  db.transaction(() => {
    db.prepare('UPDATE driver_profiles SET status = ?, restrictions = ?, updated_by = ?, updated_at = ? WHERE user_id = ?').run(to, restrictions, req.user.id, now, u.id);
    db.prepare('INSERT INTO driver_status_history (user_id, from_status, to_status, restrictions, reason, changed_by, changed_at) VALUES (?,?,?,?,?,?,?)')
      .run(u.id, dp.status, to, restrictions, concerns.length && C.CAN_DRIVE.includes(to) ? `${reason} [Recorded with open concerns: ${concerns.join('; ')}]` : reason, req.user.id, now);
  })();
  audit.log(req, 'driver.status_changed', { entityType: 'user', entityId: u.id, before: { status: dp.status, restrictions: dp.restrictions }, after: { status: to, restrictions, open_concerns: concerns }, reason });
  if (u.status === 'active') svc.notify([u.id], { kind: 'compliance', title: `Driver status: ${C.DRIVER_STATUS[to][0]}`, body: restrictions ? `Restrictions: ${restrictions}` : null, link: '/profile' });
  res.flash('ok', 'Decision recorded.');
  res.redirect(`/compliance/drivers/${u.id}`);
});

r.post('/compliance/drivers/:uid/records', perm('drivers.manage'), (req, res, next) => {
  const { db, audit, svc, saveUploads } = req.app.locals;
  let u; let dp; try { ({ u, dp } = load(req, req.params.uid)); } catch (e) { return next(e); }
  if (!dp) return next(new HttpError(404, 'No driver file.'));
  const b = req.body;
  const t = db.prepare("SELECT * FROM dq_item_types WHERE id = ? AND status = 'active'").get(Number(b.item_type_id));
  if (!t) return next(new HttpError(400, 'Choose the item.'));
  const issued = isYmd(b.issued_date) ? b.issued_date : null; const exp = isYmd(b.expires_date) ? b.expires_date : null;
  if (t.has_expiry && !exp) return next(new HttpError(400, `${t.name} expires. Enter the expiration date.`));
  if (issued && exp && exp < issued) return next(new HttpError(400, 'The expiration date is before the issue date.'));
  const now = nowIso(); const number = svc.nextNumber('dq_records', 'DQ-');
  const prev = db.prepare("SELECT * FROM dq_records WHERE user_id = ? AND item_type_id = ? AND status = 'active'").all(u.id, t.id);
  let id;
  db.transaction(() => {
    id = Number(db.prepare(`INSERT INTO dq_records (number, user_id, item_type_id, reference, issuer, issued_date, expires_date, notes, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(number, u.id, t.id, str(b.reference, 80) || null, str(b.issuer, 120) || null, issued, exp, str(b.notes, 500) || null, req.user.id, now, now).lastInsertRowid);
    for (const p of prev) {
      db.prepare("UPDATE dq_records SET status = 'superseded', status_reason = ?, superseded_by = ?, updated_at = ? WHERE id = ?").run(`Replaced by ${number}`, id, now, p.id);
      C.noteRenewal(db, { entity_type: 'dq_record', entity_id: p.id, kind: 'expiration', label: `${t.name}: ${u.legal_name} [${u.employee_number}]`, old_due: p.expires_date, new_due: exp, by: req.user.id, note: `Replaced by ${number}` });
    }
  })();
  const fids = saveUploads(req, 'dq_record', 'dq_record', id);
  fids.forEach((fid) => ops.label(db, fid, t.name));
  audit.log(req, 'driver.record_added', { entityType: 'dq_record', entityId: id, after: { number, user_id: u.id, item: t.name, issued_date: issued, expires_date: exp, files: fids.length, superseded: prev.map((p) => p.number) } });
  res.flash('ok', `${t.name} recorded as ${number}. Verify it against the original when you can.`);
  res.redirect(`/compliance/drivers/${u.id}`);
});

r.post('/compliance/dq/:id/verify', perm('drivers.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const x = db.prepare("SELECT * FROM dq_records WHERE id = ? AND status = 'active'").get(Number(req.params.id));
  if (!x || !inScope(req, x.user_id)) return next(new HttpError(404, 'Record not found.'));
  const result = req.body.result === 'rejected' ? 'rejected' : 'verified'; const note = str(req.body.note, 200) || null;
  if (result === 'rejected' && !note) return next(new HttpError(400, 'Say why the record was rejected.'));
  db.prepare('UPDATE dq_records SET verification_status = ?, verified_by = ?, verified_at = ?, verification_note = ?, updated_at = ? WHERE id = ?').run(result, req.user.id, nowIso(), note, nowIso(), x.id);
  audit.log(req, `driver.record_${result}`, { entityType: 'dq_record', entityId: x.id, after: { number: x.number }, reason: note });
  res.flash('ok', result === 'verified' ? 'Verified.' : 'Marked rejected. Add a corrected record.');
  res.redirect(`/compliance/drivers/${x.user_id}`);
});
r.post('/compliance/dq/:id/revoke', perm('drivers.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const x = db.prepare("SELECT * FROM dq_records WHERE id = ? AND status = 'active'").get(Number(req.params.id));
  const reason = str(req.body.reason, 200);
  if (!x || !inScope(req, x.user_id)) return next(new HttpError(404, 'Record not found.'));
  if (!reason) return next(new HttpError(400, 'Give the reason.'));
  db.prepare("UPDATE dq_records SET status = 'revoked', status_reason = ?, updated_at = ? WHERE id = ?").run(reason, nowIso(), x.id);
  audit.log(req, 'driver.record_revoked', { entityType: 'dq_record', entityId: x.id, after: { number: x.number }, reason });
  res.flash('ok', 'Record revoked. It stays in the file.');
  res.redirect(`/compliance/drivers/${x.user_id}`);
});

r.get('/compliance/drivers/:uid/file', perm('drivers.manage'), async (req, res, next) => {
  const { db } = req.app.locals;
  let u; let dp; try { ({ u, dp } = load(req, req.params.uid)); } catch (e) { return next(e); }
  if (!dp) return next(new HttpError(404, 'No driver file.'));
  const purpose = str(req.query.purpose, 200);
  if (!purpose) {
    return res.page({ title: 'Driver File', body: html`<p><a href="/compliance/drivers/${u.id}">← ${displayName(u)}</a></p><h1>Download Driver Qualification File: ${displayName(u)}</h1>
      <p class="muted">A ZIP with the authorization history, every qualification record (current, superseded and revoked) with the original copies, driving assignments, and training and certification records where you have access.</p>
      <form method="get" class="card stack">${field('Purpose (recorded in the audit log)', html`<input name="purpose" required maxlength="200" placeholder="e.g. UTC audit, insurance review">`)}<div><button class="btn btn-primary btn-lg">Download ZIP</button></div></form>` });
  }
  try {
    const f = { employee: u.id };
    const { canRun } = require('./reports'); const { REPORTS } = require('../reports/definitions');
    const want = [['Driver qualification records', 'dq-records'], ['Driver authorization history', 'driver-status-history'], ['Driving assignments', 'employee-assignments'], ['Training history', 'training-history'], ['Certifications', 'certification-records']];
    const reports = []; const skipped = [];
    for (const [t, k] of want) { const def = REPORTS.find((x) => x.key === k); if (def && canRun(req.user, def)) reports.push([t, k, k === 'employee-assignments' ? { ...f, jobrole: 'driver' } : f]); else skipped.push(`${t} (not authorized)`); }
    const files = [];
    for (const x of db.prepare('SELECT r.id, r.number, t.name FROM dq_records r JOIN dq_item_types t ON t.id = r.item_type_id WHERE r.user_id = ?').all(u.id)) ops.filesFor(db, 'dq_record', x.id).forEach((row) => files.push({ folder: `Qualification records/${ops.safeName(x.name)}/${x.number}`, row }));
    const number = ops.recordPackage(req, { prefix: 'DQF', key: 'driver.file', title: `Driver file ${u.employee_number}`, f, count: reports.length + files.length, purpose, entityType: 'user', entityId: u.id });
    await ops.sendRecordZip(req, res, { number, filename: `BackBreakersNW_DriverFile_${u.employee_number}_${number}.zip`, heading: 'Driver qualification file',
      lines: [`Driver: ${u.legal_name} [${u.employee_number}]`, `Current status: ${C.DRIVER_STATUS[dp.status][0]}${dp.restrictions ? ` (${dp.restrictions})` : ''}`, `Purpose: ${purpose}`], reports, files, skipped });
  } catch (e) { next(e); }
});

module.exports = Object.assign(r, { dPill });
