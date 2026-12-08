'use strict';
// Emergency Center (spec Part Six §29): approved emergency contacts with one-touch calling, management-approved
// procedure guides with versions and acknowledgments, an offline copy, and safety status check-ins.
// No location tracking of any kind.
const express = require('express');
const { fmtPhone, rich, html, str, nowIso, fmtDate, fmtDateTime, displayName, HttpError } = require('../util');
const { csrfField, options, field, empty, pill, confirmAttr, archivedSection } = require('../ui');
const { icon } = require('../layout');
const ops = require('../ops');
const T = require('../training');

// An icon for each emergency procedure, chosen from its title (custom titles get the general alert icon).
const PROC_ICONS = [[/customer injur/i, 'bandage'], [/injur|first aid/i, 'medkit'], [/accident|crash|collision/i, 'crash'], [/breakdown|flat|tow/i, 'breakdown'], [/fire|smoke/i, 'flame'],
  [/weather|storm|wind|snow|ice/i, 'storm'], [/hazard|chemical|spill|asbestos/i, 'hazmat'], [/jobsite|unsafe|site condition/i, 'cone'], [/threat|violence|weapon/i, 'threat'],
  [/aggress|behavio/i, 'hand'], [/medical|heart|cardiac/i, 'pulse'], [/natural|disaster|earthquake|flood|tsunami/i, 'quake']];
const procIcon = (title) => (PROC_ICONS.find(([re]) => re.test(title || '')) || [null, 'alert'])[1];
const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const perm = (...p) => (req, res, next) => req.app.locals.auth.requirePerm(...p)(req, res, next);
const has = (req, p) => req.user.permissions.has(p);

const CONTACT_CATEGORIES = ['Emergency services', 'Company ownership', 'Office management', 'Dispatch', 'Fleet maintenance', 'Safety personnel', 'Roadside assistance', 'Insurance claims', 'Other company contact'];
const SAFETY = { safe: ['I am safe', 'ok'], need_help: ['I need help', 'critical'], not_affected: ['Not affected / not working', 'muted'] };
const FIRST = 'If there is an immediate threat to life, health or safety, contact emergency services first. Do not delay emergency assistance to complete an application form.';
const tel = (p) => `tel:${String(p || '').replace(/[^\d+]/g, '')}`;

// Users an emergency check-in applies to.
const affected = (db, e) => db.prepare("SELECT id, legal_name, preferred_name, employee_number, phone FROM users WHERE status = 'active' ORDER BY legal_name").all()
  .filter((u) => !e.location_id || ops.userLocs(db, u.id).includes(e.location_id));
const latestStatus = (db, eventId, userId) => db.prepare('SELECT * FROM safety_status_reports WHERE event_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1').get(eventId, userId);
function activeEventsFor(db, user) {
  return db.prepare('SELECT * FROM emergency_events WHERE ended_at IS NULL ORDER BY id DESC').all().filter((e) => !e.location_id || ops.userLocs(db, user.id).includes(e.location_id));
}
const published = (db) => db.prepare(`SELECT p.*, v.body, v.approved_at, v.version v_version FROM emergency_procedures p JOIN emergency_procedure_versions v ON v.procedure_id = p.id AND v.version = p.current_version
  WHERE p.status = 'published' ORDER BY p.sort, p.title`).all();
const acked = (db, pid, uid, v) => !!db.prepare('SELECT 1 FROM emergency_procedure_acks WHERE procedure_id = ? AND user_id = ? AND version = ?').get(pid, uid, v);
const pendingProcedureAcks = (db, uid) => published(db).filter((p) => p.requires_ack && !acked(db, p.id, uid, p.current_version));

// ================= Employee page (also saved for offline use by the service worker) =================
r.get('/emergency', login, (req, res) => {
  const { db } = req.app.locals; const u = req.user;
  const myLocs = ops.userLocs(db, u.id);
  const contacts = db.prepare("SELECT c.*, l.name location_name FROM emergency_contacts c LEFT JOIN locations l ON l.id = c.location_id WHERE c.status = 'active' ORDER BY c.sort, c.name").all()
    .filter((c) => !c.location_id || myLocs.includes(c.location_id));
  const events = activeEventsFor(db, u);
  const procs = published(db);
  res.set('Cache-Control', 'private, no-cache');
  res.page({
    title: 'Emergency Resources',
    body: html`<h1>Emergency Resources</h1>
    <section class="card emergency-card">
      <p class="emergency-lead">${FIRST}</p>
      <a class="btn btn-danger btn-xl" href="tel:911">${icon('phone')} Call 911</a>
    </section>
    ${events.map((e) => { const st = latestStatus(db, e.id, u.id); return html`<section class="card emergency-checkin">
      <h2>${e.is_drill ? 'DRILL: ' : ''}${e.title}</h2>${e.message ? html`<div class="pre">${rich(e.message)}</div>` : ''}
      <p>${st ? html`Your status: ${pill(SAFETY[st.status][0], SAFETY[st.status][1])} <span class="muted small">${fmtDateTime(st.reported_at)}</span>` : html`<b>Please tell us you are safe.</b>`}</p>
      <form method="post" action="/emergency/events/${e.id}/status" class="stack">${csrfField(req)}
        <div class="btn-row">${Object.entries(SAFETY).map(([k, [l]]) => html`<button class="btn ${k === 'need_help' ? 'btn-danger' : k === 'safe' ? 'btn-primary' : ''} btn-lg" name="status" value="${k}">${l}</button>`)}</div>
        ${field('Note (optional: where you are, who is with you, what you need)', html`<input name="note" maxlength="500">`)}</form>
      <p class="small muted">Crew Central does not track your location. Only what you type here is shared with management.</p></section>`; })}
    <section class="card">
      <h2>Company Emergency Contacts</h2>
      ${contacts.length ? html`<div class="stack-sm">${contacts.filter((c) => c.status !== 'archived').map((c) => html`<div class="contact-row">${icon('phone')}<span><b>${c.name}</b> <span class="muted small">${c.category}${c.location_name ? ` · ${c.location_name}` : ''}</span>
        ${c.notes ? html`<span class="small">${c.notes}</span>` : ''}
        <span class="btn-row">${c.phone ? html`<a class="btn btn-sm" href="${tel(c.phone)}">Call ${c.phone}</a>` : ''}${c.alt_phone ? html`<a class="btn btn-sm" href="${tel(c.alt_phone)}">Call ${c.alt_phone}</a>` : ''}</span></span></div>`)}</div>`
        : empty('Company emergency contacts have not been entered yet. Management adds them in the Emergency Center.')}
    </section>
    <section class="card">
      <h2>Emergency Procedures</h2>
      ${procs.length ? procs.map((p) => html`<details class="procedure"><summary>${icon(procIcon(p.title), 'ico proc-ico')}<b>${p.title}</b> ${p.requires_ack && !acked(db, p.id, u.id, p.current_version) ? pill('Please read and acknowledge', 'important') : ''}</summary>
        <p class="emergency-lead small">${FIRST}</p>${T.renderContent(p.body)}
        <p class="small muted">Version ${p.current_version}, approved ${fmtDate(p.approved_at)}.</p>
        ${p.requires_ack && !acked(db, p.id, u.id, p.current_version) ? html`<form method="post" action="/emergency/procedures/${p.id}/ack">${csrfField(req)}<button class="btn btn-primary">I have read and understand this procedure</button></form>` : ''}</details>`)
        : empty('Management has not published emergency procedures yet.')}
    </section>
    <p class="small muted">This page is saved on your phone the last time you open it with a connection, so the contacts and procedures are still there if you lose signal. Crew Central is not an emergency dispatch service.</p>`,
  });
});
r.post('/emergency/procedures/:id/ack', login, (req, res, next) => {
  const { db, audit } = req.app.locals;
  const p = db.prepare("SELECT * FROM emergency_procedures WHERE id = ? AND status = 'published'").get(Number(req.params.id));
  if (!p) return next(new HttpError(404, 'Procedure not found.'));
  db.prepare('INSERT OR IGNORE INTO emergency_procedure_acks (procedure_id, user_id, version, acknowledged_at) VALUES (?,?,?,?)').run(p.id, req.user.id, p.current_version, nowIso());
  audit.log(req, 'emergency.procedure_acknowledged', { entityType: 'emergency_procedure', entityId: p.id, after: { version: p.current_version } });
  res.flash('ok', `Thank you. "${p.title}" acknowledged.`);
  res.redirect('/emergency');
});
r.post('/emergency/events/:id/status', login, (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  const e = db.prepare('SELECT * FROM emergency_events WHERE id = ? AND ended_at IS NULL').get(Number(req.params.id));
  if (!e || !activeEventsFor(db, req.user).some((x) => x.id === e.id)) return next(new HttpError(404, 'This check-in has ended.'));
  const st = SAFETY[req.body.status] ? req.body.status : null; if (!st) return next(new HttpError(400, 'Choose your status.'));
  const note = str(req.body.note, 500) || null;
  db.prepare('INSERT INTO safety_status_reports (event_id, user_id, status, note, reported_by, reported_at) VALUES (?,?,?,?,?,?)').run(e.id, req.user.id, st, note, req.user.id, nowIso());
  audit.log(req, 'emergency.status_reported', { entityType: 'emergency_event', entityId: e.id, after: { status: st } });
  if (st === 'need_help') svc.notify([...new Set([e.started_by, ...svc.usersWithPermission('emergency.manage')])], { kind: 'emergency', title: `${e.is_drill ? 'DRILL: ' : ''}${displayName(req.user)} needs help`, body: note || `${e.title}. Call them now.`, link: `/admin/emergency/events/${e.id}`, priority: 'urgent' });
  res.flash(st === 'need_help' ? 'error' : 'ok', st === 'need_help' ? 'Management has been alerted. If anyone is in danger, call 911 now.' : 'Thank you. Your status was recorded.');
  res.redirect('/emergency');
});

// ================= Management =================
const MANAGE = perm('emergency.manage', 'emergency.approve');
const locList = (db) => db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all().map((l) => [l.id, l.name]);
r.get('/admin/emergency', MANAGE, (req, res) => {
  const { db } = req.app.locals;
  const contacts = db.prepare('SELECT c.*, l.name location_name FROM emergency_contacts c LEFT JOIN locations l ON l.id = c.location_id ORDER BY c.status, c.sort, c.name').all();
  const procs = db.prepare('SELECT * FROM emergency_procedures ORDER BY status, sort, title').all();
  const users = db.prepare("SELECT COUNT(*) c FROM users WHERE status = 'active'").get().c;
  const events = db.prepare('SELECT e.*, l.name location_name FROM emergency_events e LEFT JOIN locations l ON l.id = e.location_id ORDER BY e.id DESC LIMIT 20').all();
  const canEdit = has(req, 'emergency.manage');
  res.page({
    title: 'Emergency Center', wide: true,
    body: html`<div class="page-head"><div><h1>Emergency Center</h1><p class="muted">Contacts, procedure guides and safety check-ins. Employees see the published versions on their Emergency page, even offline.</p></div><a class="btn" href="/reports#emergency">Reports</a></div>
    <section class="card"><h2>Safety Check-In</h2>
      ${events.filter((e) => !e.ended_at).map((e) => html`<p>${pill(e.is_drill ? 'Drill in progress' : 'Active', 'critical')} <a href="/admin/emergency/events/${e.id}">${e.number} ${e.title}</a> · started ${fmtDateTime(e.started_at)}</p>`)}
      ${canEdit ? html`<details><summary>Start a company-wide safety check-in</summary><form method="post" action="/admin/emergency/events" class="stack">${csrfField(req)}
        ${field('What is happening', html`<input name="title" required maxlength="150" placeholder="e.g. Windstorm and power outage">`)}
        ${field('Message to employees', html`<textarea data-rich name="message" rows="3" maxlength="2000"></textarea>`)}
        ${field('Who is asked to check in', html`<select name="location_id">${options(locList(db), '', { blank: 'All active employees' })}</select>`)}
        <label class="check"><input type="checkbox" name="is_drill" value="1"> This is a drill</label>
        <p class="small muted">Everyone asked gets an urgent notification and can answer "I am safe", "I need help" or "Not affected". Nobody's location is tracked.</p>
        <div><button class="btn btn-danger" ${confirmAttr('Send an urgent safety check-in to everyone selected?')}>Start check-in</button></div></form></details>` : ''}
      ${events.filter((e) => e.ended_at).length ? html`<h3>Past Check-Ins</h3><ul class="plain small">${events.filter((e) => e.ended_at).map((e) => html`<li><a href="/admin/emergency/events/${e.id}">${e.number} ${e.is_drill ? '(drill) ' : ''}${e.title}</a> · ${fmtDate(e.started_at)}</li>`)}</ul>` : ''}</section>
    <section class="card"><h2>Emergency Procedures</h2>
      <p class="small muted">Each guide must be written and approved by management before employees see it. ${has(req, 'emergency.approve') ? '' : 'An Owner (or someone with approval permission) publishes them.'}</p>
      <div class="tbl-wrap"><table class="tbl"><thead><tr><th>ID</th><th>Procedure</th><th>Status</th><th>Version</th><th>Acknowledged</th></tr></thead><tbody>
      ${procs.filter((p) => p.status !== 'archived').map((p) => html`<tr><td>${p.number}</td><td><a class="proc-link" href="/admin/emergency/procedures/${p.id}">${icon(procIcon(p.title), 'ico proc-ico')}<span>${p.title}</span></a></td><td>${pill(p.status === 'published' ? 'Published' : p.status === 'draft' ? (T.PLACEHOLDER.test(p.draft_body || '') || /^\[Management must/.test(p.draft_body || '') ? 'Needs content' : 'Draft') : 'Archived', p.status === 'published' ? 'ok' : p.status === 'draft' ? 'important' : 'muted')}</td>
        <td>${p.current_version || '–'}</td><td>${p.status === 'published' && p.requires_ack ? `${db.prepare('SELECT COUNT(*) c FROM emergency_procedure_acks k JOIN users u ON u.id = k.user_id AND u.status = \'active\' WHERE k.procedure_id = ? AND k.version = ?').get(p.id, p.current_version).c} of ${users}` : ''}</td></tr>`)}</tbody></table></div>
      ${archivedSection(req, contacts.filter((c) => c.status === 'archived').length, html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Name</th><th>Category</th><th>Phone</th><th>Location</th><th>Status</th><th></th></tr></thead><tbody>${contacts.filter((c) => c.status === 'archived').map((c) => html`<div class="contact-row">${icon('phone')}<span><b>${c.name}</b> <span class="muted small">${c.category}${c.location_name ? ` · ${c.location_name}` : ''}</span>
        ${c.notes ? html`<span class="small">${c.notes}</span>` : ''}
        <span class="btn-row">${c.phone ? html`<a class="btn btn-sm" href="${tel(c.phone)}">Call ${c.phone}</a>` : ''}${c.alt_phone ? html`<a class="btn btn-sm" href="${tel(c.alt_phone)}">Call ${c.alt_phone}</a>` : ''}</span></span></div>`)}</tbody></table></div>`, 'Archived Contacts')}
      ${archivedSection(req, procs.filter((p) => p.status === 'archived').length, html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>ID</th><th>Procedure</th><th>Status</th><th>Version</th><th>Acknowledged</th></tr></thead><tbody>${procs.filter((p) => p.status === 'archived').map((p) => html`<tr><td>${p.number}</td><td><a class="proc-link" href="/admin/emergency/procedures/${p.id}">${icon(procIcon(p.title), 'ico proc-ico')}<span>${p.title}</span></a></td><td>${pill(p.status === 'published' ? 'Published' : p.status === 'draft' ? (T.PLACEHOLDER.test(p.draft_body || '') || /^\[Management must/.test(p.draft_body || '') ? 'Needs content' : 'Draft') : 'Archived', p.status === 'published' ? 'ok' : p.status === 'draft' ? 'important' : 'muted')}</td>
        <td>${p.current_version || '–'}</td><td>${p.status === 'published' && p.requires_ack ? `${db.prepare('SELECT COUNT(*) c FROM emergency_procedure_acks k JOIN users u ON u.id = k.user_id AND u.status = \'active\' WHERE k.procedure_id = ? AND k.version = ?').get(p.id, p.current_version).c} of ${users}` : ''}</td></tr>`)}</tbody></table></div>`, 'Archived Procedures')}
      ${canEdit ? html`<form method="post" action="/admin/emergency/procedures" class="row-form">${csrfField(req)}<input name="title" required maxlength="150" placeholder="New procedure title" aria-label="New procedure title"><button class="btn">Add procedure</button></form>` : ''}</section>
    <section class="card"><h2>Emergency Contacts</h2>
      <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Name</th><th>Category</th><th>Phone</th><th>Location</th><th>Status</th><th></th></tr></thead><tbody>
      ${contacts.map((c) => html`<tr class="${c.status === 'archived' ? 'muted-row' : ''}"><td>${c.name}${c.notes ? html`<div class="small muted">${c.notes}</div>` : ''}</td><td>${c.category}</td><td>${c.phone || ''}${c.alt_phone ? html`<br>${c.alt_phone}` : ''}</td><td>${c.location_name || 'All'}</td><td>${c.status}</td>
        <td>${canEdit ? html`<details><summary>Edit</summary>${contactForm(req, db, c)}</details>` : ''}</td></tr>`)}</tbody></table></div>
      ${canEdit ? html`<details><summary>Add a contact</summary>${contactForm(req, db, null)}</details>` : ''}</section>`,
  });
});
function contactForm(req, db, c) {
  c = c || {};
  return html`<form method="post" action="/admin/emergency/contacts${c.id ? `/${c.id}` : ''}" class="stack">${csrfField(req)}
    ${field('Name', html`<input name="name" required maxlength="120" value="${c.name || ''}">`)}
    ${field('Category', html`<select name="category">${options(CONTACT_CATEGORIES.map((x) => [x, x]), c.category || 'Other company contact')}</select>`)}
    <div class="grid-2">${field('Phone', html`<input name="phone" type="tel" maxlength="40" value="${c.phone || ''}">`)}${field('Second phone', html`<input name="alt_phone" type="tel" maxlength="40" value="${c.alt_phone || ''}">`)}</div>
    ${field('Notes (hours, policy number, what to say)', html`<input name="notes" maxlength="300" value="${c.notes || ''}">`)}
    <div class="grid-2">${field('Show to', html`<select name="location_id">${options(locList(db), c.location_id, { blank: 'All locations' })}</select>`)}${field('Order', html`<input name="sort" type="number" value="${c.sort || 0}">`)}</div>
    ${c.id ? html`<label class="check"><input type="checkbox" name="archived" value="1" ${c.status === 'archived' ? 'checked' : ''}> Archived (hidden from employees)</label>` : ''}
    <div><button class="btn btn-primary">Save contact</button></div></form>`;
}
function readContact(db, b) {
  const name = str(b.name, 120); if (!name) throw new HttpError(400, 'Enter a name.');
  const phone = fmtPhone(str(b.phone, 40)) || null; if (phone && !/\d{3}/.test(phone)) throw new HttpError(400, 'The phone number is not valid.');
  return { name, category: CONTACT_CATEGORIES.includes(b.category) ? b.category : 'Other company contact', phone, alt_phone: fmtPhone(str(b.alt_phone, 40)) || null, notes: str(b.notes, 300) || null,
    location_id: Number(b.location_id) && db.prepare('SELECT 1 FROM locations WHERE id = ?').get(Number(b.location_id)) ? Number(b.location_id) : null, sort: Number(b.sort) || 0, status: b.archived ? 'archived' : 'active' };
}
r.post('/admin/emergency/contacts', perm('emergency.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  let f; try { f = readContact(db, req.body); } catch (e) { return next(e); }
  const id = db.prepare('INSERT INTO emergency_contacts (name, category, phone, alt_phone, notes, location_id, sort, status, updated_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(f.name, f.category, f.phone, f.alt_phone, f.notes, f.location_id, f.sort, 'active', req.user.id, nowIso(), nowIso()).lastInsertRowid;
  audit.log(req, 'emergency.contact_added', { entityType: 'emergency_contact', entityId: Number(id), after: f });
  res.flash('ok', 'Contact added.'); res.redirect('/admin/emergency');
});
r.post('/admin/emergency/contacts/:id', perm('emergency.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const c = db.prepare('SELECT * FROM emergency_contacts WHERE id = ?').get(Number(req.params.id));
  if (!c) return next(new HttpError(404, 'Contact not found.'));
  let f; try { f = readContact(db, req.body); } catch (e) { return next(e); }
  const { diff } = require('../audit'); const ch = diff(c, f, Object.keys(f));
  db.prepare('UPDATE emergency_contacts SET name = ?, category = ?, phone = ?, alt_phone = ?, notes = ?, location_id = ?, sort = ?, status = ?, updated_by = ?, updated_at = ? WHERE id = ?')
    .run(f.name, f.category, f.phone, f.alt_phone, f.notes, f.location_id, f.sort, f.status, req.user.id, nowIso(), c.id);
  audit.log(req, 'emergency.contact_updated', { entityType: 'emergency_contact', entityId: c.id, before: ch.before, after: ch.after });
  res.flash('ok', 'Contact saved.'); res.redirect('/admin/emergency');
});

// ---- procedures ----
const needsContent = (body) => !body || T.PLACEHOLDER.test(body) || /\[Management must/.test(body);
r.post('/admin/emergency/procedures', perm('emergency.manage'), (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  const title = str(req.body.title, 150); if (!title) return next(new HttpError(400, 'Enter a title.'));
  const id = db.prepare('INSERT INTO emergency_procedures (number, title, sort, draft_body, created_at, updated_at) VALUES (?,?,?,?,?,?)').run(svc.nextNumber('emergency_procedures', 'EP-'), title, 100, '', nowIso(), nowIso()).lastInsertRowid;
  audit.log(req, 'emergency.procedure_created', { entityType: 'emergency_procedure', entityId: Number(id), after: { title } });
  res.redirect(`/admin/emergency/procedures/${id}`);
});
r.get('/admin/emergency/procedures/:id', MANAGE, (req, res, next) => {
  const { db } = req.app.locals;
  const p = db.prepare('SELECT * FROM emergency_procedures WHERE id = ?').get(Number(req.params.id));
  if (!p) return next(new HttpError(404, 'Procedure not found.'));
  const versions = db.prepare('SELECT v.*, u.legal_name, u.preferred_name FROM emergency_procedure_versions v JOIN users u ON u.id = v.approved_by WHERE v.procedure_id = ? ORDER BY v.version DESC').all(p.id);
  const draft = p.draft_body ?? (versions[0] ? versions[0].body : '');
  res.page({
    title: p.title, wide: true,
    body: html`<p><a href="/admin/emergency">← Emergency Center</a></p><h1>${p.title} <span class="muted small">${p.number}</span></h1>
    <div class="cols">
      <section class="card stack"><h2>Draft</h2>
        ${has(req, 'emergency.manage') ? html`<form method="post" action="/admin/emergency/procedures/${p.id}" class="stack">${csrfField(req)}
          ${field('Title', html`<input name="title" required maxlength="150" value="${p.title}">`)}
          ${field('Instructions', html`<textarea data-rich name="draft_body" rows="16" maxlength="20000">${draft}</textarea>`, 'Start a new section with a line beginning "## ". Write short, numbered steps. Every published version is kept.')}
          <label class="check"><input type="checkbox" name="requires_ack" value="1" ${p.requires_ack ? 'checked' : ''}> Employees must acknowledge they have read it</label>
          ${field('Order', html`<input name="sort" type="number" value="${p.sort}">`)}
          <div><button class="btn">Save draft</button></div></form>` : html`<div>${T.renderContent(draft)}</div>`}
        ${has(req, 'emergency.approve') ? html`<form method="post" action="/admin/emergency/procedures/${p.id}/publish" class="stack box">${csrfField(req)}
          <h3>Approve and Publish</h3>
          ${needsContent(draft) ? html`<p class="flash flash-error">The draft still contains the starting placeholder. Write the company's instructions first.</p>` : ''}
          ${field('What changed', html`<input name="change_note" required maxlength="300" value="${p.current_version ? '' : 'First published version'}">`)}
          <label class="check"><input type="checkbox" name="approve" value="1" required> I approve these instructions for BackBreakersNW employees.</label>
          <div><button class="btn btn-primary" ${needsContent(draft) ? 'disabled' : ''}>Publish version ${p.current_version + 1}</button></div></form>` : html`<p class="small muted">An Owner reviews and publishes procedure guides.</p>`}
        ${p.status === 'published' && has(req, 'emergency.approve') ? html`<form method="post" action="/admin/emergency/procedures/${p.id}/archive">${csrfField(req)}<button class="btn btn-sm" ${confirmAttr('Hide this procedure from employees? All versions are kept.')}>Archive</button></form>` : ''}
      </section>
      <section class="card"><h2>Published Versions</h2>
        ${versions.length ? versions.map((v) => html`<details ${v.version === p.current_version ? 'open' : ''}><summary>Version ${v.version} · approved ${fmtDate(v.approved_at)} by ${displayName(v)}${v.change_note ? ` · ${v.change_note}` : ''}</summary>${T.renderContent(v.body)}</details>`) : empty('Not published yet.')}
      </section>
    </div>`,
  });
});
r.post('/admin/emergency/procedures/:id', perm('emergency.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const p = db.prepare('SELECT * FROM emergency_procedures WHERE id = ?').get(Number(req.params.id));
  if (!p) return next(new HttpError(404, 'Procedure not found.'));
  const title = str(req.body.title, 150) || p.title;
  db.prepare('UPDATE emergency_procedures SET title = ?, draft_body = ?, requires_ack = ?, sort = ?, updated_at = ? WHERE id = ?').run(title, str(req.body.draft_body, 20000), req.body.requires_ack ? 1 : 0, Number(req.body.sort) || 0, nowIso(), p.id);
  audit.log(req, 'emergency.procedure_draft_saved', { entityType: 'emergency_procedure', entityId: p.id });
  res.flash('ok', 'Draft saved. Employees still see the last published version until it is approved and published.');
  res.redirect(`/admin/emergency/procedures/${p.id}`);
});
r.post('/admin/emergency/procedures/:id/publish', perm('emergency.approve'), (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  const p = db.prepare('SELECT * FROM emergency_procedures WHERE id = ?').get(Number(req.params.id));
  if (!p) return next(new HttpError(404, 'Procedure not found.'));
  const body = String(p.draft_body || '').trim(); const note = str(req.body.change_note, 300);
  if (needsContent(body)) return next(new HttpError(400, 'Write the company\'s instructions before publishing. The starting placeholder cannot be published.'));
  if (!req.body.approve || !note) return next(new HttpError(400, 'Describe what changed and tick the approval box.'));
  const v = p.current_version + 1;
  db.transaction(() => {
    db.prepare('INSERT INTO emergency_procedure_versions (procedure_id, version, title, body, change_note, approved_by, approved_at) VALUES (?,?,?,?,?,?,?)').run(p.id, v, p.title, body, note, req.user.id, nowIso());
    db.prepare("UPDATE emergency_procedures SET status = 'published', current_version = ?, updated_at = ? WHERE id = ?").run(v, nowIso(), p.id);
  })();
  audit.log(req, 'emergency.procedure_published', { entityType: 'emergency_procedure', entityId: p.id, after: { version: v }, reason: note });
  if (p.requires_ack) svc.notify(db.prepare("SELECT id FROM users WHERE status = 'active'").all().map((x) => x.id), { kind: 'emergency', title: `${v === 1 ? 'New' : 'Updated'} emergency procedure: ${p.title}`, body: 'Please read and acknowledge it.', link: '/emergency' });
  res.flash('ok', `Version ${v} published.`);
  res.redirect(`/admin/emergency/procedures/${p.id}`);
});
r.post('/admin/emergency/procedures/:id/archive', perm('emergency.approve'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const p = db.prepare('SELECT * FROM emergency_procedures WHERE id = ?').get(Number(req.params.id));
  if (!p) return next(new HttpError(404, 'Procedure not found.'));
  db.prepare("UPDATE emergency_procedures SET status = 'archived', updated_at = ? WHERE id = ?").run(nowIso(), p.id);
  audit.log(req, 'emergency.procedure_archived', { entityType: 'emergency_procedure', entityId: p.id });
  res.redirect(`/admin/emergency/procedures/${p.id}`);
});

// ---- safety check-ins ----
r.post('/admin/emergency/events', perm('emergency.manage'), (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  const title = str(req.body.title, 150); if (!title) return next(new HttpError(400, 'Say what is happening.'));
  const loc = Number(req.body.location_id) && db.prepare('SELECT 1 FROM locations WHERE id = ?').get(Number(req.body.location_id)) ? Number(req.body.location_id) : null;
  const drill = req.body.is_drill ? 1 : 0;
  const number = svc.nextNumber('emergency_events', 'EM-');
  const id = Number(db.prepare('INSERT INTO emergency_events (number, title, message, location_id, is_drill, started_by, started_at) VALUES (?,?,?,?,?,?,?)').run(number, title, str(req.body.message, 2000) || null, loc, drill, req.user.id, nowIso()).lastInsertRowid);
  const e = db.prepare('SELECT * FROM emergency_events WHERE id = ?').get(id);
  const people = affected(db, e).map((u) => u.id);
  svc.notify(people, { kind: 'emergency', title: `${drill ? 'DRILL: ' : ''}Safety check-in: ${title}`, body: 'Open Crew Central and tell us you are safe. If anyone is in danger, call 911 first.', link: '/emergency', priority: 'urgent' });
  audit.log(req, 'emergency.checkin_started', { entityType: 'emergency_event', entityId: id, after: { number, title, location_id: loc, drill: !!drill, people: people.length } });
  res.redirect(`/admin/emergency/events/${id}`);
});
r.get('/admin/emergency/events/:id', MANAGE, (req, res, next) => {
  const { db } = req.app.locals;
  const e = db.prepare('SELECT * FROM emergency_events WHERE id = ?').get(Number(req.params.id));
  if (!e) return next(new HttpError(404, 'Not found.'));
  const rows = affected(db, e).map((u) => ({ u, st: latestStatus(db, e.id, u.id) }));
  const count = (k) => rows.filter((x) => (k ? x.st && x.st.status === k : !x.st)).length;
  res.page({
    title: e.number, wide: true,
    body: html`<p><a href="/admin/emergency">← Emergency Center</a></p><h1>${e.is_drill ? 'DRILL: ' : ''}${e.title} <span class="muted small">${e.number}</span></h1>
    <p>${e.ended_at ? pill(`Ended ${fmtDateTime(e.ended_at)}`, 'muted') : pill('Active', 'critical')} Started ${fmtDateTime(e.started_at)}</p>
    <section class="tiles">${[['need_help', 'Need help', 'critical'], ['safe', 'Safe', ''], ['not_affected', 'Not affected', ''], [null, 'No answer yet', 'attention']].map(([k, l, lvl]) => html`<div class="tile ${count(k) ? lvl : ''}"><div class="tile-v">${count(k)}</div><div class="tile-l">${l}</div></div>`)}</section>
    <section class="card"><div class="tbl-wrap"><table class="tbl"><thead><tr><th>Employee</th><th>Status</th><th>When</th><th>Note</th><th>Phone</th>${e.ended_at ? '' : html`<th>Record for them</th>`}</tr></thead><tbody>
      ${rows.sort((a, b) => (a.st ? (a.st.status === 'need_help' ? 0 : 2) : 1) - (b.st ? (b.st.status === 'need_help' ? 0 : 2) : 1)).map(({ u, st }) => html`<tr><td>${displayName(u)}</td><td>${st ? pill(SAFETY[st.status][0], SAFETY[st.status][1]) : pill('No answer', 'important')}</td>
        <td>${st ? fmtDateTime(st.reported_at) : ''}</td><td>${st ? `${st.note || ''}${st.reported_by !== u.id ? ' (recorded by management)' : ''}` : ''}</td><td>${u.phone ? html`<a href="${tel(u.phone)}">${u.phone}</a>` : ''}</td>
        ${e.ended_at ? '' : html`<td><form method="post" action="/admin/emergency/events/${e.id}/record" class="row-form">${csrfField(req)}<input type="hidden" name="user_id" value="${u.id}"><select name="status" aria-label="Status">${options(Object.entries(SAFETY).map(([k, [l]]) => [k, l]), '')}</select><input name="note" maxlength="300" placeholder="How you confirmed it" aria-label="Note"><button class="btn btn-sm">Save</button></form></td>`}</tr>`)}</tbody></table></div></section>
    ${e.ended_at ? html`<p>Ended: ${e.end_note || ''}</p>` : has(req, 'emergency.manage') ? html`<form method="post" action="/admin/emergency/events/${e.id}/end" class="card stack">${csrfField(req)}${field('Closing note', html`<input name="note" required maxlength="500">`)}<div><button class="btn">End check-in</button></div></form>` : ''}`,
  });
});
r.post('/admin/emergency/events/:id/record', perm('emergency.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const e = db.prepare('SELECT * FROM emergency_events WHERE id = ? AND ended_at IS NULL').get(Number(req.params.id));
  const uid = Number(req.body.user_id); const st = SAFETY[req.body.status] ? req.body.status : null; const note = str(req.body.note, 300);
  if (!e || !affected(db, e).some((u) => u.id === uid)) return next(new HttpError(404, 'Not found.'));
  if (!st || !note) return next(new HttpError(400, 'Choose the status and say how you confirmed it.'));
  db.prepare('INSERT INTO safety_status_reports (event_id, user_id, status, note, reported_by, reported_at) VALUES (?,?,?,?,?,?)').run(e.id, uid, st, note, req.user.id, nowIso());
  audit.log(req, 'emergency.status_recorded', { entityType: 'emergency_event', entityId: e.id, after: { user_id: uid, status: st }, reason: note });
  res.redirect(`/admin/emergency/events/${e.id}`);
});
r.post('/admin/emergency/events/:id/end', perm('emergency.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const e = db.prepare('SELECT * FROM emergency_events WHERE id = ? AND ended_at IS NULL').get(Number(req.params.id));
  const note = str(req.body.note, 500);
  if (!e) return next(new HttpError(404, 'Not found.'));
  if (!note) return next(new HttpError(400, 'Add a closing note.'));
  db.prepare('UPDATE emergency_events SET ended_by = ?, ended_at = ?, end_note = ? WHERE id = ?').run(req.user.id, nowIso(), note, e.id);
  audit.log(req, 'emergency.checkin_ended', { entityType: 'emergency_event', entityId: e.id, reason: note });
  res.redirect(`/admin/emergency/events/${e.id}`);
});

module.exports = Object.assign(r, { CONTACT_CATEGORIES, SAFETY, activeEventsFor, latestStatus, pendingProcedureAcks, affected, published });
