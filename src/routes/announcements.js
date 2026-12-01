'use strict';
const express = require('express');
const { html, str, nowIso, fmtDateTime, pacificLocalToUtc, utcToPacificLocal, toArray, displayName, HttpError } = require('../util');
const { empNo } = require('../util');
const { csrfField, options, field, priorityPill, statusPill, empty, confirmAttr } = require('../ui');
const { ANN_CATEGORIES, ANN_PRIORITIES } = require('../services');
const { ackRows } = require('../reports/definitions');
const { visibleAnnouncements } = require('./home');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const manage = (req, res, next) => req.app.locals.auth.requirePerm('announcements.manage')(req, res, next);

function getAnn(db, id) {
  return db.prepare(`SELECT a.*, v.title, v.body FROM announcements a
    JOIN announcement_versions v ON v.announcement_id = a.id AND v.version = a.current_version WHERE a.id = ?`).get(Number(id));
}
const paragraphs = (t) => String(t).split(/\n{2,}/).map((p) => html`<p>${p.split('\n').map((line, i) => html`${i ? html`<br>` : ''}${line}`)}</p>`);
const attachmentsOf = (db, id) => db.prepare("SELECT * FROM files WHERE purpose = 'announcement_attachment' AND entity_id = ? AND archived_at IS NULL ORDER BY id").all(id);
function attachList(files) {
  if (!files.length) return '';
  return html`<div class="attachments"><h3>Attachments</h3>${files.map((f) => f.mime.startsWith('image/')
    ? html`<a href="/files/${f.id}" target="_blank" rel="noopener"><img class="attach-img" src="/files/${f.id}" alt="${f.original_name}"></a>`
    : html`<a class="attach" href="/files/${f.id}" target="_blank" rel="noopener">📎 ${f.original_name}</a>`)}</div>`;
}

// ================= Employee views =================
r.get('/announcements', login, (req, res) => {
  const { db } = req.app.locals;
  const past = req.query.view === 'past';
  const q = str(req.query.q, 80).toLowerCase();
  let list = visibleAnnouncements(db, req.user.id, { includePast: past });
  if (past) { const now = nowIso(); list = list.filter((a) => a.status === 'archived' || (a.expires_at && a.expires_at <= now)); }
  if (q) list = list.filter((a) => `${a.title} ${a.body} ${a.category}`.toLowerCase().includes(q));
  res.page({
    title: 'Announcements',
    body: html`<div class="page-head"><h1>Announcements</h1>${req.user.permissions.has('announcements.manage') ? html`<a class="btn btn-primary" href="/admin/announcements/new">New announcement</a>` : ''}</div>
    <nav class="tabs"><a class="${past ? '' : 'active'}" href="/announcements">Current</a><a class="${past ? 'active' : ''}" href="/announcements?view=past">Past</a></nav>
    <form class="filters" method="get">${past ? html`<input type="hidden" name="view" value="past">` : ''}<input name="q" value="${req.query.q || ''}" placeholder="Search announcements" aria-label="Search"><button class="btn">Search</button></form>
    ${list.length ? html`<div class="stack-sm">${list.map((a) => html`<a class="ann-card prio-${a.priority.split(' ')[0].toLowerCase()} ${a.viewed_at ? '' : 'unread'}" href="/announcements/${a.id}">
      <div class="ann-top">${priorityPill(a.priority)} <span class="muted small">${a.category}</span>${a.pinned ? html` <span class="pill">Pinned</span>` : ''}</div>
      <div class="ann-title">${a.is_demo ? '[DEMO] ' : ''}${a.title}</div>
      <div class="ann-foot muted small">${fmtDateTime(a.published_at)} ${a.requires_ack ? (a.acked_at ? html`<span class="pill ok">Acknowledged</span>` : html`<span class="pill important">Acknowledgment required</span>`) : ''}</div></a>`)}</div>`
      : empty(past ? 'No past announcements.' : 'No current announcements.')}`,
  });
});

r.get('/announcements/:id', login, (req, res, next) => {
  const { db } = req.app.locals;
  const a = getAnn(db, req.params.id);
  const isRecipient = a && db.prepare('SELECT 1 FROM announcement_recipients WHERE announcement_id = ? AND user_id = ?').get(a.id, req.user.id);
  const manager = req.user.permissions.has('announcements.manage');
  if (!a || (!manager && (!isRecipient || !['published', 'archived'].includes(a.status)))) return next(new HttpError(404, 'Announcement not found.'));
  if (isRecipient && ['published', 'archived'].includes(a.status)) {
    const now = nowIso();
    db.prepare(`INSERT INTO announcement_views (announcement_id, user_id, first_viewed_at, last_viewed_at) VALUES (?,?,?,?)
      ON CONFLICT(announcement_id, user_id) DO UPDATE SET last_viewed_at = excluded.last_viewed_at, view_count = view_count + 1`).run(a.id, req.user.id, now, now);
  }
  const ack = db.prepare('SELECT * FROM announcement_acks WHERE announcement_id = ? AND user_id = ? AND version = ?').get(a.id, req.user.id, a.ack_version);
  const prior = db.prepare('SELECT MAX(version) v FROM announcement_acks WHERE announcement_id = ? AND user_id = ? AND version < ?').get(a.id, req.user.id, a.ack_version).v;
  const author = db.prepare('SELECT legal_name, preferred_name FROM users WHERE id = ?').get(a.created_by);
  res.page({
    title: a.title,
    body: html`<p><a href="/announcements">← All announcements</a>${manager ? html` · <a href="/admin/announcements/${a.id}">Manage this announcement</a>` : ''}</p>
    <article class="card announcement prio-${a.priority.split(' ')[0].toLowerCase()}">
      <div class="ann-top">${priorityPill(a.priority)} <span class="muted small">${a.category} · ${a.number} · v${a.current_version}</span></div>
      <h1>${a.is_demo ? '[DEMO] ' : ''}${a.title}</h1>
      <div class="muted small">${a.published_at ? `Published ${fmtDateTime(a.published_at)}` : `Not yet published (${a.status})`} · From ${displayName(author)}</div>
      ${a.status === 'archived' ? html`<div class="flash flash-info">This announcement has been archived. It is kept for the record.</div>` : ''}
      <div class="ann-body">${paragraphs(a.body)}</div>
      ${attachList(attachmentsOf(db, a.id))}
      ${a.requires_ack && isRecipient ? (ack
        ? html`<div class="ack-done">✓ You acknowledged version ${ack.version} on ${fmtDateTime(ack.acknowledged_at)}.</div>`
        : a.status === 'published' ? html`<form method="post" action="/announcements/${a.id}/ack" class="ack-box">
          ${csrfField(req)}<input type="hidden" name="version" value="${a.ack_version}">
          ${prior ? html`<p class="small"><b>This announcement was updated</b> after you acknowledged version ${prior}. Please review it again.</p>` : ''}
          ${a.ack_due_at ? html`<p class="small">Please acknowledge by <b>${fmtDateTime(a.ack_due_at)}</b>.</p>` : ''}
          <label class="check big"><input type="checkbox" name="confirm" value="1" required> I have read and understand this announcement.</label>
          <button class="btn btn-primary btn-lg" type="submit">Acknowledge</button></form>` : '') : ''}
    </article>`,
  });
});

r.post('/announcements/:id/ack', login, (req, res, next) => {
  const { db, audit } = req.app.locals;
  const a = getAnn(db, req.params.id);
  if (!a || a.status !== 'published' || !a.requires_ack) return next(new HttpError(400, 'This announcement cannot be acknowledged.'));
  if (!db.prepare('SELECT 1 FROM announcement_recipients WHERE announcement_id = ? AND user_id = ?').get(a.id, req.user.id)) return next(new HttpError(403, 'This announcement was not sent to you.'));
  if (!req.body.confirm) { res.flash('error', 'Please tick the box to confirm you have read it.'); return res.redirect(`/announcements/${a.id}`); }
  if (Number(req.body.version) !== a.ack_version) { res.flash('error', 'This announcement changed while you were reading it. Please review the latest version.'); return res.redirect(`/announcements/${a.id}`); }
  const statement = `I have read and understand this announcement. (${a.number} v${a.ack_version}: "${a.title}")`;
  const result = db.prepare('INSERT OR IGNORE INTO announcement_acks (announcement_id, version, user_id, acknowledged_at, ip, statement) VALUES (?,?,?,?,?,?)')
    .run(a.id, a.ack_version, req.user.id, nowIso(), String(req.ip || ''), statement);
  if (result.changes) audit.log(req, 'announcement.acknowledged', { entityType: 'announcement', entityId: a.id, after: { version: a.ack_version } });
  res.flash('ok', 'Thank you. Your acknowledgment has been recorded.');
  res.redirect(`/announcements/${a.id}`);
});

// ================= Management =================
r.get('/admin/announcements', manage, (req, res) => {
  const { db } = req.app.locals;
  const st = str(req.query.status, 20); const cat = str(req.query.category, 60); const q = str(req.query.q, 80);
  const w = []; const p = [];
  if (st) { w.push('a.status = ?'); p.push(st); }
  if (cat) { w.push('a.category = ?'); p.push(cat); }
  if (q) { w.push('(v.title LIKE ? OR v.body LIKE ? OR a.number LIKE ?)'); p.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  const list = db.prepare(`SELECT a.*, v.title,
      (SELECT COUNT(*) FROM announcement_recipients x WHERE x.announcement_id = a.id) recips,
      (SELECT COUNT(*) FROM announcement_views x WHERE x.announcement_id = a.id) views,
      (SELECT COUNT(*) FROM announcement_acks x WHERE x.announcement_id = a.id AND x.version = a.ack_version) acks
    FROM announcements a JOIN announcement_versions v ON v.announcement_id = a.id AND v.version = a.current_version
    ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY a.id DESC LIMIT 300`).all(...p);
  res.page({
    title: 'Manage announcements', wide: true,
    body: html`<div class="page-head"><h1>Manage announcements</h1><div class="btn-row"><a class="btn" href="/reports/announcement-history">Reports</a><a class="btn btn-primary" href="/admin/announcements/new">New announcement</a></div></div>
    <form class="filters" method="get">
      <input name="q" value="${q}" placeholder="Search title, text or ID" aria-label="Search">
      <select name="status" aria-label="Status">${options([['draft', 'Draft'], ['scheduled', 'Scheduled'], ['published', 'Published'], ['archived', 'Archived']], st, { blank: 'Any status' })}</select>
      <select name="category" aria-label="Category">${options(ANN_CATEGORIES, cat, { blank: 'Any category' })}</select>
      <button class="btn">Filter</button></form>
    ${list.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>ID</th><th>Title</th><th>Priority</th><th>Status</th><th>Published / scheduled</th><th>Viewed</th><th>Acknowledged</th></tr></thead><tbody>
    ${list.map((a) => html`<tr><td>${a.number}</td><td><a href="/admin/announcements/${a.id}">${a.is_demo ? '[DEMO] ' : ''}${a.title}</a>${a.pinned ? html` <span class="pill">Pinned</span>` : ''}<div class="muted small">${a.category}</div></td>
      <td>${priorityPill(a.priority)}</td><td>${statusPill(a.status)}</td><td>${fmtDateTime(a.published_at || a.publish_at)}</td>
      <td>${a.recips ? `${a.views} / ${a.recips}` : '–'}</td><td>${a.requires_ack ? `${a.acks} / ${a.recips}` : html`<span class="muted">Not required</span>`}</td></tr>`)}
    </tbody></table></div>` : empty('No announcements match.')}`,
  });
});

function formData(db) {
  return {
    locs: db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all(),
    depts: db.prepare("SELECT id, name FROM departments WHERE status = 'active' ORDER BY name").all(),
    users: db.prepare("SELECT id, legal_name, preferred_name, employee_number FROM users WHERE status IN ('active','invited') ORDER BY legal_name").all(),
  };
}

function annForm(req, a, aud) {
  const { db } = req.app.locals;
  const { locs, depts, users } = formData(db);
  const editing = !!a;
  const published = editing && ['published', 'archived'].includes(a.status);
  const sel = (k) => (aud || []).filter((x) => x.kind === k).map((x) => x.ref_id);
  return html`<form method="post" enctype="multipart/form-data" action="${editing ? `/admin/announcements/${a.id}/edit` : '/admin/announcements'}" class="stack card">
    ${csrfField(req)}
    ${field('Title', html`<input name="title" required maxlength="200" value="${a ? a.title : ''}">`)}
    ${field('Message', html`<textarea name="body" required rows="10" maxlength="20000">${a ? a.body : ''}</textarea>`, 'Plain text. Leave a blank line between paragraphs.')}
    <div class="grid-2">
      ${field('Category', html`<select name="category" required>${options(ANN_CATEGORIES, a ? a.category : 'General Company News')}</select>`)}
      ${field('Priority', html`<select name="priority" required>${options(ANN_PRIORITIES, a ? a.priority : 'Informational')}</select>`, 'Urgent and Critical Safety Alerts appear at the top of every recipient\'s home screen.')}
    </div>
    <label class="check"><input type="checkbox" name="pinned" value="1" ${a && a.pinned ? 'checked' : ''}> Pin to the top of the announcement list</label>
    <fieldset class="box"><legend>Acknowledgment</legend>
      <label class="check"><input type="checkbox" name="requires_ack" value="1" ${a && a.requires_ack ? 'checked' : ''} ${published && a.requires_ack ? 'disabled' : ''}> Require each recipient to acknowledge they have read this</label>
      ${published && a.requires_ack ? html`<input type="hidden" name="requires_ack" value="1"><small class="hint">Acknowledgment can't be turned off after publication, so the record stays complete.</small>` : ''}
      ${field('Acknowledge by (optional, Pacific time)', html`<input type="datetime-local" name="ack_due" value="${a ? utcToPacificLocal(a.ack_due_at) : ''}">`, 'After this, unacknowledged items show as Overdue.')}
    </fieldset>
    <fieldset class="box"><legend>Who should receive it?</legend>
      ${published ? html`<p class="small">Recipients were fixed when this was published. Use “Add newly matching employees” on the announcement page to include people hired since.</p>` : html`
      <div class="radio-row" data-audience>
        ${[['all', 'Everyone'], ['locations', 'Specific locations'], ['departments', 'Specific departments'], ['users', 'Selected employees']].map(([v, l]) => html`<label class="check"><input type="radio" name="audience_type" value="${v}" ${(a ? a.audience_type : 'all') === v ? 'checked' : ''}> ${l}</label>`)}
      </div>
      <div class="aud-pick" data-for="locations">${field('Locations', html`<select name="locations" multiple size="3">${options(locs.map((l) => [l.id, l.name]), sel('location'))}</select>`)}</div>
      <div class="aud-pick" data-for="departments">${field('Departments', html`<select name="departments" multiple size="6">${options(depts.map((d) => [d.id, d.name]), sel('department'))}</select>`)}</div>
      <div class="aud-pick" data-for="users">${field('Employees', html`<select name="users" multiple size="8">${options(users.map((u) => [u.id, `${displayName(u)}${empNo(u.employee_number, ' (', ')')}`]), sel('user'))}</select>`, 'Hold Ctrl (Windows) or ⌘ (Mac) to choose several.')}</div>`}
    </fieldset>
    ${published ? html`<fieldset class="box"><legend>About this change</legend>
      ${field('What changed and why?', html`<input name="change_note" required maxlength="300">`, 'The original version is kept exactly as it was. This note is saved with the new version.')}
      ${a.requires_ack ? html`<label class="check"><input type="checkbox" name="reack" value="1"> This is a meaningful change. Everyone must acknowledge the new version.</label>
        <small class="hint">Leave unticked for typo fixes. Existing acknowledgments then remain tied to the version people actually read.</small>` : ''}
    </fieldset>` : html`<fieldset class="box"><legend>When</legend>
      ${field('Publish', html`<select name="when">${options([['draft', 'Save as draft'], ['now', 'Publish now'], ['schedule', 'Schedule for later']], a && a.status === 'scheduled' ? 'schedule' : 'draft')}</select>`)}
      ${field('Scheduled publish time (Pacific)', html`<input type="datetime-local" name="publish_at" value="${a ? utcToPacificLocal(a.publish_at) : ''}">`)}
    </fieldset>`}
    ${field('Expires (optional, Pacific time)', html`<input type="datetime-local" name="expires_at" value="${a ? utcToPacificLocal(a.expires_at) : ''}">`, 'After this it moves to Past announcements. It is never deleted.')}
    ${field('Attach photos, videos, PDFs or documents (optional)', html`<input type="file" name="files" multiple accept="image/*,video/mp4,video/quicktime,application/pdf,.doc,.docx,.xls,.xlsx,.txt">`, 'Up to 10 files, 50 MB each.')}
    <div class="btn-row"><button class="btn btn-primary btn-lg" type="submit" data-once>${editing ? 'Save changes' : 'Save announcement'}</button><a class="btn" href="${editing ? `/admin/announcements/${a.id}` : '/admin/announcements'}">Cancel</a></div>
  </form>`;
}

function readForm(req, { requireAudience = true } = {}) {
  const b = req.body;
  const title = str(b.title, 200); const body = str(b.body, 20000);
  if (!title || !body) throw new HttpError(400, 'Title and message are required.');
  const category = ANN_CATEGORIES.includes(b.category) ? b.category : null;
  const priority = ANN_PRIORITIES.includes(b.priority) ? b.priority : null;
  if (!category || !priority) throw new HttpError(400, 'Choose a category and a priority.');
  const audience_type = ['all', 'locations', 'departments', 'users'].includes(b.audience_type) ? b.audience_type : 'all';
  const refs = { locations: toArray(b.locations), departments: toArray(b.departments), users: toArray(b.users) }[audience_type] || [];
  if (requireAudience && audience_type !== 'all' && !refs.length) throw new HttpError(400, 'Choose at least one recipient group, or send it to everyone.');
  return {
    title, body, category, priority, pinned: b.pinned ? 1 : 0, requires_ack: b.requires_ack ? 1 : 0,
    ack_due_at: pacificLocalToUtc(b.ack_due), expires_at: pacificLocalToUtc(b.expires_at), audience_type,
    refs: refs.map(Number).filter(Boolean), when: b.when, publish_at: pacificLocalToUtc(b.publish_at),
  };
}

function saveAudience(db, id, type, refs) {
  db.prepare('DELETE FROM announcement_audience WHERE announcement_id = ?').run(id);
  const kind = { locations: 'location', departments: 'department', users: 'user' }[type];
  if (kind) { const ins = db.prepare('INSERT INTO announcement_audience (announcement_id, kind, ref_id) VALUES (?,?,?)'); refs.forEach((x) => ins.run(id, kind, x)); }
}

r.get('/admin/announcements/new', manage, (req, res) => {
  res.page({ title: 'New announcement', body: html`<h1>New announcement</h1>${annForm(req, null, null)}` });
});

r.post('/admin/announcements', manage, (req, res, next) => {
  const { db, audit, svc, saveUploads } = req.app.locals;
  let f;
  try { f = readForm(req); } catch (e) { return next(e); }
  if (f.when === 'schedule' && (!f.publish_at || f.publish_at <= nowIso())) return next(new HttpError(400, 'Choose a scheduled time in the future.'));
  const now = nowIso();
  const status = f.when === 'schedule' ? 'scheduled' : 'draft';
  const id = db.transaction(() => {
    const newId = db.prepare(`INSERT INTO announcements (number, category, priority, pinned, requires_ack, ack_due_at, audience_type, status, publish_at, expires_at, created_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(svc.nextNumber('announcements', 'ANN-'), f.category, f.priority, f.pinned, f.requires_ack, f.ack_due_at, f.audience_type, status,
      status === 'scheduled' ? f.publish_at : null, f.expires_at, req.user.id, now, now).lastInsertRowid;
    db.prepare('INSERT INTO announcement_versions (announcement_id, version, title, body, change_note, edited_by, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(newId, 1, f.title, f.body, 'Original', req.user.id, now);
    saveAudience(db, newId, f.audience_type, f.refs);
    return Number(newId);
  })();
  saveUploads(req, 'announcement_attachment', 'announcement', id);
  audit.log(req, 'announcement.created', { entityType: 'announcement', entityId: id, after: { title: f.title, category: f.category, priority: f.priority, status, audience: f.audience_type } });
  if (f.when === 'now') {
    const n = svc.publishNow(id, req);
    res.flash('ok', `Published to ${n} ${n === 1 ? 'person' : 'people'}.`);
  } else res.flash('ok', status === 'scheduled' ? `Scheduled for ${fmtDateTime(f.publish_at)}.` : 'Saved as a draft.');
  res.redirect(`/admin/announcements/${id}`);
});

r.get('/admin/announcements/:id', manage, (req, res, next) => {
  const { db } = req.app.locals;
  const a = getAnn(db, req.params.id);
  if (!a) return next(new HttpError(404, 'Announcement not found.'));
  const versions = db.prepare('SELECT v.*, u.legal_name FROM announcement_versions v LEFT JOIN users u ON u.id = v.edited_by WHERE announcement_id = ? ORDER BY version DESC').all(a.id);
  const aud = db.prepare(`SELECT x.kind, COALESCE(l.name, d.name, u.legal_name) name FROM announcement_audience x
    LEFT JOIN locations l ON x.kind = 'location' AND l.id = x.ref_id LEFT JOIN departments d ON x.kind = 'department' AND d.id = x.ref_id
    LEFT JOIN users u ON x.kind = 'user' AND u.id = x.ref_id WHERE announcement_id = ?`).all(a.id);
  const recips = db.prepare(`SELECT u.id, u.legal_name, u.preferred_name, u.employee_number, u.status, l.name location_name, w.first_viewed_at, w.view_count
    FROM announcement_recipients rc JOIN users u ON u.id = rc.user_id LEFT JOIN locations l ON l.id = u.primary_location_id
    LEFT JOIN announcement_views w ON w.announcement_id = rc.announcement_id AND w.user_id = u.id WHERE rc.announcement_id = ? ORDER BY u.legal_name`).all(a.id);
  const acks = a.requires_ack ? ackRows(db, { announcement: a.id }) : [];
  const ackBy = new Map(acks.map((x) => [x.user_id, x]));
  const reminders = db.prepare('SELECT r.*, u.legal_name FROM announcement_reminders r LEFT JOIN users u ON u.id = r.sent_by WHERE announcement_id = ? ORDER BY id DESC').all(a.id);
  const outstanding = acks.filter((x) => x.ack_status !== 'Acknowledged' && x.user_status !== 'deactivated').length;
  const viewed = recips.filter((x) => x.first_viewed_at).length;
  const live = ['published'].includes(a.status);
  const audText = a.audience_type === 'all' ? 'Everyone' : aud.map((x) => x.name).join(', ');
  const btn = (action, label, cls = 'btn', confirmMsg = null) => html`<form method="post" action="/admin/announcements/${a.id}/${action}" class="inline">${csrfField(req)}<button class="${cls}" ${confirmMsg ? confirmAttr(confirmMsg) : ''}>${label}</button></form>`;
  res.page({
    title: a.title, wide: true,
    body: html`<p><a href="/admin/announcements">← Manage announcements</a></p>
    <div class="page-head"><div><div class="muted small">${a.number} · v${a.current_version} · ${a.category}</div><h1>${a.is_demo ? '[DEMO] ' : ''}${a.title}</h1>
      <div>${priorityPill(a.priority)} ${statusPill(a.status)} ${a.pinned ? html`<span class="pill">Pinned</span>` : ''}</div></div>
      <div class="btn-row">
        ${a.status !== 'archived' ? html`<a class="btn" href="/admin/announcements/${a.id}/edit">Edit</a>` : ''}
        ${['draft', 'scheduled'].includes(a.status) ? btn('publish', 'Publish now', 'btn btn-primary', 'Publish this announcement to its recipients now?') : ''}
        ${a.status !== 'archived' ? btn('pin', a.pinned ? 'Unpin' : 'Pin') : ''}
        ${live && a.requires_ack && outstanding ? btn('remind', `Send reminder (${outstanding})`, 'btn', `Send an acknowledgment reminder to ${outstanding} people?`) : ''}
        ${live ? btn('refresh-recipients', 'Add newly matching employees', 'btn', 'Add employees who now match the audience but were not included at publication?') : ''}
        ${a.status !== 'archived' ? btn('archive', 'Archive', 'btn btn-quiet', 'Archive this announcement? It will be kept for the record but removed from current lists.') : ''}
      </div></div>
    <div class="cols">
      <section class="card"><h2>Details</h2><dl class="kv">
        <dt>Audience</dt><dd>${audText || html`<span class="muted">None selected</span>`}</dd>
        <dt>Status</dt><dd>${a.status === 'scheduled' ? `Scheduled for ${fmtDateTime(a.publish_at)}` : a.published_at ? `Published ${fmtDateTime(a.published_at)}` : a.status}</dd>
        <dt>Expires</dt><dd>${a.expires_at ? fmtDateTime(a.expires_at) : 'No expiration'}</dd>
        <dt>Acknowledgment</dt><dd>${a.requires_ack ? `Required (version ${a.ack_version})${a.ack_due_at ? `, due ${fmtDateTime(a.ack_due_at)}` : ''}` : 'Not required'}</dd>
        <dt>Recipients</dt><dd>${recips.length}</dd><dt>Viewed</dt><dd>${viewed} of ${recips.length}</dd>
        ${a.requires_ack ? html`<dt>Acknowledged</dt><dd>${acks.length - acks.filter((x) => x.ack_status !== 'Acknowledged').length} of ${acks.length}</dd>` : ''}
      </dl>
      <div class="btn-row"><a class="btn btn-sm" href="/reports/ack-report?announcement=${a.id}">View acknowledgment report</a>
        <a class="btn btn-sm" href="/reports/ack-report/download?format=pdf&announcement=${a.id}">Download PDF</a>
        <a class="btn btn-sm" href="/reports/ack-report/download?format=xlsx&announcement=${a.id}">Export Excel</a>
        <a class="btn btn-sm" href="/reports/announcement-versions?announcement=${a.id}">Version history report</a></div>
      </section>
      <section class="card"><h2>Current text</h2><div class="ann-body">${paragraphs(a.body)}</div>${attachList(attachmentsOf(db, a.id))}</section>
    </div>
    <section class="card"><h2>Recipients</h2>
      ${recips.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Employee</th><th>Location</th><th>First viewed</th>${a.requires_ack ? html`<th>Acknowledgment</th>` : ''}</tr></thead><tbody>
      ${recips.map((x) => { const k = ackBy.get(x.id); return html`<tr><td>${displayName(x)} ${empNo(x.employee_number) ? html`<span class="muted small">${x.employee_number}</span>` : ''}${x.status === 'deactivated' ? html` <span class="pill muted">Former</span>` : ''}</td><td>${x.location_name || ''}</td>
        <td>${x.first_viewed_at ? fmtDateTime(x.first_viewed_at) : html`<span class="muted">Not viewed</span>`}</td>
        ${a.requires_ack ? html`<td>${k ? html`${statusPill(k.ack_status)} ${k.ack_current ? html`<span class="small muted">${fmtDateTime(k.ack_current)}</span>` : ''}` : ''}</td>` : ''}</tr>`; })}
      </tbody></table></div>` : empty(a.status === 'draft' || a.status === 'scheduled' ? 'Recipients are fixed when the announcement is published.' : 'No recipients matched the audience.')}
    </section>
    <div class="cols">
      <section class="card"><h2>Version history</h2><p class="small muted">Every version is kept exactly as published. Acknowledgments are tied to the version the employee read.</p>
        <ul class="plain">${versions.map((v) => html`<li><b>v${v.version}</b> · ${fmtDateTime(v.created_at)} · ${v.legal_name}${v.change_note ? html` · <i>${v.change_note}</i>` : ''}
          <details><summary>Show text</summary><div class="ann-body"><h3>${v.title}</h3>${paragraphs(v.body)}</div></details></li>`)}</ul></section>
      <section class="card"><h2>Reminders sent</h2>${reminders.length ? html`<ul class="plain">${reminders.map((x) => html`<li>${fmtDateTime(x.sent_at)} · ${x.recipient_count} people · by ${x.legal_name}</li>`)}</ul>` : empty('No reminders sent.')}</section>
    </div>`,
  });
});

r.get('/admin/announcements/:id/edit', manage, (req, res, next) => {
  const { db } = req.app.locals;
  const a = getAnn(db, req.params.id);
  if (!a || a.status === 'archived') return next(new HttpError(404, 'Announcement not found or archived.'));
  const aud = db.prepare('SELECT * FROM announcement_audience WHERE announcement_id = ?').all(a.id);
  res.page({ title: 'Edit announcement', body: html`<h1>Edit ${a.number}</h1>${annForm(req, a, aud)}` });
});

r.post('/admin/announcements/:id/edit', manage, (req, res, next) => {
  const { db, audit, svc, saveUploads } = req.app.locals;
  const a = getAnn(db, req.params.id);
  if (!a || a.status === 'archived') return next(new HttpError(404, 'Announcement not found or archived.'));
  const published = a.status === 'published';
  let f;
  try { f = readForm(req, { requireAudience: !published }); } catch (e) { return next(e); }
  const changeNote = str(req.body.change_note, 300);
  if (published && !changeNote) return next(new HttpError(400, 'Please describe what changed. The original is kept for the record.'));
  if (!published && f.when === 'schedule' && (!f.publish_at || f.publish_at <= nowIso())) return next(new HttpError(400, 'Choose a scheduled time in the future.'));
  const now = nowIso();
  const contentChanged = f.title !== a.title || f.body !== a.body;
  const before = { title: a.title, category: a.category, priority: a.priority, pinned: a.pinned, requires_ack: a.requires_ack, ack_due_at: a.ack_due_at, expires_at: a.expires_at, status: a.status };
  db.transaction(() => {
    let version = a.current_version; let ackVersion = a.ack_version;
    if (contentChanged) {
      if (published || db.prepare('SELECT COUNT(*) c FROM announcement_acks WHERE announcement_id = ?').get(a.id).c) {
        version = a.current_version + 1;
        db.prepare('INSERT INTO announcement_versions (announcement_id, version, title, body, change_note, edited_by, created_at) VALUES (?,?,?,?,?,?,?)')
          .run(a.id, version, f.title, f.body, changeNote || 'Edited before publication', req.user.id, now);
        if (req.body.reack || !a.requires_ack) ackVersion = version;
      } else {
        // Never-published drafts: still keep every saved version for a full history.
        version = a.current_version + 1;
        db.prepare('INSERT INTO announcement_versions (announcement_id, version, title, body, change_note, edited_by, created_at) VALUES (?,?,?,?,?,?,?)')
          .run(a.id, version, f.title, f.body, changeNote || 'Draft edit', req.user.id, now);
        ackVersion = version;
      }
    }
    const newStatus = published ? 'published' : (f.when === 'schedule' ? 'scheduled' : a.status === 'scheduled' && f.when !== 'now' ? 'draft' : a.status);
    db.prepare(`UPDATE announcements SET category=?, priority=?, pinned=?, requires_ack=?, ack_due_at=?, expires_at=?, current_version=?, ack_version=?,
      status=?, publish_at=?, ${published ? '' : 'audience_type=?, '}updated_at=? WHERE id=?`)
      .run(...[f.category, f.priority, f.pinned, published ? Math.max(a.requires_ack, f.requires_ack) : f.requires_ack, f.ack_due_at, f.expires_at, version, ackVersion,
        newStatus, newStatus === 'scheduled' ? f.publish_at : (published ? a.publish_at : null), ...(published ? [] : [f.audience_type]), now, a.id]);
    if (!published) saveAudience(db, a.id, f.audience_type, f.refs);
  })();
  saveUploads(req, 'announcement_attachment', 'announcement', a.id);
  const after = getAnn(db, a.id);
  audit.log(req, 'announcement.edited', { entityType: 'announcement', entityId: a.id, before: { ...before, version: a.current_version },
    after: { title: after.title, category: after.category, priority: after.priority, pinned: after.pinned, requires_ack: after.requires_ack, ack_due_at: after.ack_due_at, expires_at: after.expires_at, status: after.status, version: after.current_version, ack_version: after.ack_version }, reason: changeNote || null });
  if (published && after.ack_version !== a.ack_version) {
    const ids = db.prepare('SELECT user_id FROM announcement_recipients WHERE announcement_id = ?').all(a.id).map((x) => x.user_id);
    svc.notify(ids, { kind: 'announcement', title: `Updated: ${after.title}`, body: 'Please review and acknowledge the updated version.', link: `/announcements/${a.id}`, priority: 'normal' });
  }
  if (!published && f.when === 'now') svc.publishNow(a.id, req);
  res.flash('ok', 'Changes saved.');
  res.redirect(`/admin/announcements/${a.id}`);
});

r.post('/admin/announcements/:id/publish', manage, (req, res, next) => {
  const { db, svc } = req.app.locals;
  const a = getAnn(db, req.params.id);
  if (!a || !['draft', 'scheduled'].includes(a.status)) return next(new HttpError(400, 'Only drafts and scheduled announcements can be published.'));
  if (a.audience_type !== 'all' && !db.prepare('SELECT COUNT(*) c FROM announcement_audience WHERE announcement_id = ?').get(a.id).c) return next(new HttpError(400, 'Choose who should receive it first.'));
  const n = svc.publishNow(a.id, req);
  res.flash('ok', `Published to ${n} ${n === 1 ? 'person' : 'people'}.`);
  res.redirect(`/admin/announcements/${a.id}`);
});

r.post('/admin/announcements/:id/archive', manage, (req, res, next) => {
  const { db, audit } = req.app.locals;
  const a = getAnn(db, req.params.id);
  if (!a || a.status === 'archived') return next(new HttpError(400, 'Already archived.'));
  const now = nowIso();
  db.prepare("UPDATE announcements SET status = 'archived', archived_at = ?, pinned = 0, updated_at = ? WHERE id = ?").run(now, now, a.id);
  audit.log(req, 'announcement.archived', { entityType: 'announcement', entityId: a.id, before: { status: a.status }, after: { status: 'archived' } });
  res.flash('ok', 'Archived. It remains in the record and in reports.');
  res.redirect(`/admin/announcements/${a.id}`);
});

r.post('/admin/announcements/:id/pin', manage, (req, res, next) => {
  const { db, audit } = req.app.locals;
  const a = getAnn(db, req.params.id);
  if (!a || a.status === 'archived') return next(new HttpError(400, 'Cannot pin this announcement.'));
  db.prepare('UPDATE announcements SET pinned = ?, updated_at = ? WHERE id = ?').run(a.pinned ? 0 : 1, nowIso(), a.id);
  audit.log(req, a.pinned ? 'announcement.unpinned' : 'announcement.pinned', { entityType: 'announcement', entityId: a.id });
  res.redirect(`/admin/announcements/${a.id}`);
});

r.post('/admin/announcements/:id/remind', manage, (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  const a = getAnn(db, req.params.id);
  if (!a || a.status !== 'published' || !a.requires_ack) return next(new HttpError(400, 'Reminders are only for published announcements that need acknowledgment.'));
  const ids = ackRows(db, { announcement: a.id }).filter((x) => x.ack_status !== 'Acknowledged' && x.user_status !== 'deactivated').map((x) => x.user_id);
  if (!ids.length) { res.flash('ok', 'Everyone has acknowledged. No reminder needed.'); return res.redirect(`/admin/announcements/${a.id}`); }
  svc.notify(ids, { kind: 'reminder', title: `Reminder: please acknowledge “${a.title}”`, link: `/announcements/${a.id}`, priority: ['Urgent', 'Critical Safety Alert'].includes(a.priority) ? 'urgent' : 'normal' });
  db.prepare('INSERT INTO announcement_reminders (announcement_id, sent_by, sent_at, recipient_count) VALUES (?,?,?,?)').run(a.id, req.user.id, nowIso(), ids.length);
  audit.log(req, 'announcement.reminder_sent', { entityType: 'announcement', entityId: a.id, after: { recipients: ids.length } });
  res.flash('ok', `Reminder sent to ${ids.length} ${ids.length === 1 ? 'person' : 'people'} in Crew Central. Email delivery is not set up yet, so they will see it next time they open the app.`);
  res.redirect(`/admin/announcements/${a.id}`);
});

r.post('/admin/announcements/:id/refresh-recipients', manage, (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  const a = getAnn(db, req.params.id);
  if (!a || a.status !== 'published') return next(new HttpError(400, 'Only published announcements.'));
  const added = svc.addRecipients(a.id, svc.resolveAudience(a.id));
  if (added.length) {
    svc.notify(added, { kind: 'announcement', title: a.title, body: a.requires_ack ? 'Your acknowledgment is required.' : null, link: `/announcements/${a.id}` });
    audit.log(req, 'announcement.recipients_added', { entityType: 'announcement', entityId: a.id, after: { added: added.length } });
  }
  res.flash('ok', added.length ? `Added ${added.length} ${added.length === 1 ? 'person' : 'people'}.` : 'No new matching employees.');
  res.redirect(`/admin/announcements/${a.id}`);
});

module.exports = r;
