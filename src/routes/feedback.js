'use strict';
// Help Us Get Better (spec Part Six §28): suggestions, confidential and anonymous feedback, and a separate
// pathway for serious workplace concerns. Submissions are never used for automated discipline.
// Anonymous submissions keep no link to the employee: no submitter id, no IP and no actor in the audit log.
const express = require('express');
const crypto = require('crypto');
const { rich, html, str, nowIso, fmtDate, fmtDateTime, displayName, HttpError } = require('../util');
const { empNo } = require('../util');
const { csrfField, options, field, empty, pill } = require('../ui');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const has = (req, p) => req.user.permissions.has(p);

const CATEGORIES = ['Operational improvement idea', 'Equipment recommendation', 'Safety concern', 'Training suggestion', 'Customer service improvement', 'Workplace concern',
  'Company culture suggestion', 'Cost-saving idea', 'Compliance concern', 'General feedback'];
const SERIOUS = ['Harassment or discrimination', 'Retaliation', 'Threats or violence', 'Serious safety violation', 'Illegal or unethical conduct', 'Concern about a manager or owner', 'Other serious concern'];
const STATUSES = ['Submitted', 'Under Review', 'Additional Information Needed', 'Approved', 'Planned', 'Implemented', 'Closed'];
const TONE = { Submitted: 'important', 'Under Review': 'info', 'Additional Information Needed': 'urgent', Approved: 'ok', Planned: 'info', Implemented: 'ok', Closed: 'muted' };
const sPill = (s) => pill(s, TONE[s]);
const PRIVACY = {
  identified: ['Identified', 'Your name is shown to the managers who review it.'],
  confidential: ['Confidential', 'Only the people ownership has designated can see your name. Others reviewing it see "Confidential".'],
  anonymous: ['Anonymous', 'Crew Central does not store who sent it.'],
};
const ANON_LIMITS = 'Crew Central does not record your name, account or device address with an anonymous submission, and the audit log records it as "Anonymous submitter". Limits you should know: the company network, the server and the secure tunnel may keep their own connection logs with times and device addresses; what you write, when you send it, and photos (which can contain the location where they were taken) could identify you. You will get a private receipt code to check for replies; keep it safe, because nobody can look it up for you.';
const NOT_DISCIPLINE = 'Suggestions, safety reports and concerns are never used for automatic disciplinary action.';

const canSeeItem = (req, it) => (it.pathway === 'serious' ? has(req, 'feedback.sensitive') : has(req, 'feedback.manage') || has(req, 'feedback.sensitive'));
function submitterLabel(req, db, it) {
  if (it.privacy === 'anonymous') return 'Anonymous';
  const u = it.submitter_id && db.prepare('SELECT legal_name, preferred_name, employee_number FROM users WHERE id = ?').get(it.submitter_id);
  if (!u) return 'Unknown';
  if (it.privacy === 'confidential' && !has(req, 'feedback.sensitive')) return 'Confidential (name visible to designated management)';
  return `${displayName(u)}${empNo(u.employee_number, ' [', ']')}${it.privacy === 'confidential' ? ' (confidential)' : ''}`;
}
// Audit log actor that does not reveal a confidential or anonymous submitter to people who read the audit log.
const actorFor = (req, privacy) => (privacy === 'identified' ? req : { systemActor: privacy === 'anonymous' ? 'Anonymous submitter' : 'Confidential submitter (identity held in the submission)' });
const receiptHash = (code) => crypto.createHash('sha256').update(String(code).toUpperCase().replace(/[^A-Z0-9]/g, '')).digest('hex');
const newReceipt = () => { const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; const b = crypto.randomBytes(16); let s = ''; for (let i = 0; i < 16; i++) s += a[b[i] % a.length]; return s.match(/.{4}/g).join('-'); };
const ev = (db, itemId, actor, kind, x = {}) => db.prepare('INSERT INTO feedback_events (item_id, at, actor_id, actor_label, kind, from_status, to_status, body, shared) VALUES (?,?,?,?,?,?,?,?,?)')
  .run(itemId, nowIso(), actor ? actor.id : null, x.label || (actor ? `${displayName(actor)} [${actor.employee_number}]` : null), kind, x.from || null, x.to || null, x.body || null, x.shared ? 1 : 0);

// Files uploaded with a confidential or anonymous submission are stored without the uploader's id.
function saveFiles(req, itemId, privacy) {
  const { db, audit } = req.app.locals;
  const fs = require('fs');
  const ins = db.prepare('INSERT INTO files (stored_name, original_name, mime, size, sha256, purpose, entity_type, entity_id, uploaded_by, uploaded_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
  return (req.files || []).slice(0, 8).map((f) => {
    const sum = crypto.createHash('sha256').update(fs.readFileSync(f.path)).digest('hex');
    const id = Number(ins.run(f.filename, f.originalname.slice(0, 200), f.mimetype, f.size, sum, 'feedback_attachment', 'feedback', itemId, privacy === 'identified' ? req.user.id : null, nowIso()).lastInsertRowid);
    audit.log(actorFor(req, privacy), 'file.uploaded', { entityType: 'file', entityId: id, after: { purpose: 'feedback_attachment', entityId: itemId, sha256: sum } });
    return id;
  });
}
const filesOf = (db, id) => db.prepare("SELECT * FROM files WHERE purpose = 'feedback_attachment' AND entity_id = ? ORDER BY id").all(id);
const fileList = (files) => (files.length ? html`<ul class="plain">${files.map((f) => html`<li><a href="/files/${f.id}">${f.original_name}</a></li>`)}</ul>` : '');
const sharedTimeline = (events) => html`<ul class="timeline">${events.map((e) => html`<li><span class="muted small">${fmtDateTime(e.at)}</span> · <b>${e.kind === 'submitter_reply' ? 'You' : e.kind === 'submitted' ? 'Submitted' : 'Management'}</b>${e.to_status && e.to_status !== e.from_status ? html` · ${sPill(e.to_status)}` : ''}${e.body ? html`<div class="pre">${rich(e.body)}</div>` : ''}</li>`)}</ul>`;

// ================= Employee side =================
r.get('/feedback', login, (req, res) => {
  const { db } = req.app.locals;
  const mine = db.prepare("SELECT * FROM feedback_items WHERE submitter_id = ? ORDER BY id DESC").all(req.user.id);
  const mgr = has(req, 'feedback.manage') || has(req, 'feedback.sensitive');
  res.page({
    title: 'Help Us Get Better',
    body: html`<div class="page-head"><div><h1>Help Us Get Better</h1><p class="muted">Ideas, equipment needs, safety and workplace concerns: management reads every one.</p></div>${mgr ? html`<a class="btn" href="/admin/suggestions">Review submissions</a>` : ''}</div>
    <div class="quick-grid">
      <a class="quick" href="/feedback/new"><b>Share an idea or concern</b><span class="small muted">Improvements, equipment, training, safety, customer service, culture, cost savings</span></a>
      <a class="quick" href="/feedback/new?serious=1"><b>Report a serious workplace concern</b><span class="small muted">Harassment, discrimination, retaliation, threats, serious safety or legal problems. Seen only by designated management.</span></a>
      <a class="quick" href="/feedback/check"><b>Check an anonymous submission</b><span class="small muted">Use your receipt code</span></a>
    </div>
    <p class="small muted">${NOT_DISCIPLINE} If anyone is in immediate danger, call 911 first.</p>
    <section class="card"><h2>My Submissions</h2>
      ${mine.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>ID</th><th>Title</th><th>Category</th><th>Sent</th><th>Status</th></tr></thead><tbody>
        ${mine.map((x) => html`<tr><td>${x.number}</td><td><a href="/feedback/${x.id}">${x.title}</a></td><td>${x.category}</td><td>${fmtDate(x.created_at)}</td><td>${sPill(x.status)}</td></tr>`)}</tbody></table></div>`
        : empty('Nothing yet. Anonymous submissions are not listed here, because they are not linked to you.')}</section>`,
  });
});

r.get('/feedback/new', login, (req, res) => {
  const { db, settings } = req.app.locals; const s = settings();
  const serious = req.query.serious === '1';
  const locs = db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all().map((l) => [l.id, l.name]);
  const priv = Object.entries(PRIVACY).filter(([k]) => k !== 'anonymous' || s.feedback_anonymous === '1');
  const dflt = serious ? 'confidential' : 'identified';
  res.page({
    title: serious ? 'Serious workplace concern' : 'Share an idea or concern',
    body: html`<p><a href="/feedback">← Help Us Get Better</a></p><h1>${serious ? 'Report a serious workplace concern' : 'Share an idea or concern'}</h1>
    ${serious ? html`<div class="flash flash-info">${s.serious_concern_note}</div>` : ''}
    <form method="post" action="/feedback" enctype="multipart/form-data" class="card stack">${csrfField(req)}
      <input type="hidden" name="pathway" value="${serious ? 'serious' : 'standard'}">
      ${field('What is it about?', html`<select name="category" required>${options((serious ? SERIOUS : CATEGORIES).map((c) => [c, c]), (serious ? SERIOUS : CATEGORIES).includes(req.query.category) ? req.query.category : '', { blank: 'Choose…' })}</select>`)}
      ${field('Short title', html`<input name="title" required maxlength="150" value="${str(req.query.title, 150) || ''}">`)}
      ${field('Describe it', html`<textarea data-rich name="description" rows="6" required maxlength="8000"></textarea>`)}
      ${serious ? '' : field('Your suggested solution (optional)', html`<textarea data-rich name="proposed_solution" rows="3" maxlength="4000"></textarea>`)}
      ${field('Location', html`<select name="location_id">${options(locs, req.user.primary_location_id, { blank: 'Not location specific' })}</select>`)}
      ${field('Photos or documents (optional)', html`<input type="file" name="files" multiple accept="image/*,application/pdf">`)}
      <fieldset class="box"><legend>Who Can See That It Came from You?</legend>
        ${priv.map(([k, [l, d]]) => html`<label class="check"><input type="radio" name="privacy" value="${k}" ${k === dflt ? 'checked' : ''}> <b>${l}</b> – ${d}</label>`)}
        ${s.feedback_anonymous === '1' ? html`<p class="small muted">${ANON_LIMITS}</p>` : html`<p class="small muted">Anonymous submissions are turned off. Choose Confidential to limit who sees your name.</p>`}
      </fieldset>
      <p class="small muted">${NOT_DISCIPLINE}</p>
      <div><button class="btn btn-primary btn-lg" data-once>Send</button></div></form>`,
  });
});

r.post('/feedback', login, (req, res, next) => {
  const { db, svc, settings } = req.app.locals; const s = settings(); const b = req.body;
  const pathway = b.pathway === 'serious' ? 'serious' : 'standard';
  const cat = (pathway === 'serious' ? SERIOUS : CATEGORIES).includes(b.category) ? b.category : null;
  const title = str(b.title, 150); const desc = str(b.description, 8000);
  let privacy = PRIVACY[b.privacy] ? b.privacy : 'identified';
  if (privacy === 'anonymous' && s.feedback_anonymous !== '1') privacy = 'confidential';
  if (!cat || !title || !desc) return next(new HttpError(400, 'Choose a category and fill in the title and description.'));
  const loc = Number(b.location_id) && db.prepare('SELECT 1 FROM locations WHERE id = ?').get(Number(b.location_id)) ? Number(b.location_id) : null;
  const now = nowIso(); const number = svc.nextNumber('feedback_items', pathway === 'serious' ? 'SC-' : 'FB-');
  const code = privacy === 'anonymous' ? newReceipt() : null;
  let id;
  db.transaction(() => {
    id = Number(db.prepare(`INSERT INTO feedback_items (number, pathway, category, privacy, submitter_id, location_id, title, description, proposed_solution, receipt_hash, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(number, pathway, cat, privacy, privacy === 'anonymous' ? null : req.user.id, loc, title, desc, pathway === 'serious' ? null : str(b.proposed_solution, 4000) || null, code ? receiptHash(code) : null, now, now).lastInsertRowid);
    ev(db, id, null, 'submitted', { label: PRIVACY[privacy][0] === 'Identified' ? null : `${PRIVACY[privacy][0]} submitter`, to: 'Submitted', shared: 1 });
  })();
  const files = saveFiles(req, id, privacy);
  req.app.locals.audit.log(actorFor(req, privacy), 'feedback.submitted', { entityType: 'feedback', entityId: id, after: { number, pathway, category: cat, privacy, files: files.length } });
  const to = svc.usersWithPermission(pathway === 'serious' ? 'feedback.sensitive' : 'feedback.manage').filter((x) => privacy === 'anonymous' || x !== req.user.id);
  svc.notify(to, { kind: 'feedback', title: pathway === 'serious' ? `Serious workplace concern ${number} received` : `New ${cat.toLowerCase()}: ${title}`, body: `${PRIVACY[privacy][0]} submission`, link: `/admin/suggestions/${id}`, priority: pathway === 'serious' || cat === 'Safety concern' ? 'important' : 'normal' });
  if (code) {
    return res.page({ title: 'Submitted Anonymously', body: html`<h1>Thank you. Your submission was sent anonymously.</h1>
      <section class="card stack"><p>Your private receipt code:</p><p class="receipt-code">${code}</p>
      <p>Write it down or take a screenshot now. It is shown only once and is not stored anywhere in a readable form. Use it on <a href="/feedback/check">Check an anonymous submission</a> to see replies or answer questions.</p>
      <p class="small muted">${ANON_LIMITS}</p><a class="btn" href="/feedback">Done</a></section>` });
  }
  res.flash('ok', `Sent as ${number}. You will be notified when management replies.`);
  res.redirect(`/feedback/${id}`);
});

function loadMine(req, id) {
  const it = req.app.locals.db.prepare('SELECT * FROM feedback_items WHERE id = ?').get(Number(id));
  if (!it || it.submitter_id !== req.user.id) throw new HttpError(404, 'Submission not found.');
  return it;
}
r.get('/feedback/check', login, (req, res) => res.page({ title: 'Check an Anonymous Submission', body: html`<p><a href="/feedback">← Help Us Get Better</a></p><h1>Check an Anonymous Submission</h1>
  <form method="post" action="/feedback/check" class="card stack">${csrfField(req)}${field('Receipt code', html`<input name="code" required maxlength="30" autocomplete="off" placeholder="XXXX-XXXX-XXXX-XXXX">`)}<div><button class="btn btn-primary">Look up</button></div></form>` }));
function anonView(req, res, it, code) {
  const { db } = req.app.locals;
  const events = db.prepare('SELECT * FROM feedback_events WHERE item_id = ? AND shared = 1 ORDER BY id').all(it.id);
  res.page({ title: it.number, body: html`<p><a href="/feedback">← Help Us Get Better</a></p><h1>${it.title}</h1><p>${sPill(it.status)} <span class="muted">${it.number} · ${it.category} · sent ${fmtDate(it.created_at)}</span></p>
    <section class="card"><h2>What You Sent</h2><div class="pre">${rich(it.description)}</div>${it.proposed_solution ? html`<h3>Suggested Solution</h3><div class="pre">${rich(it.proposed_solution)}</div>` : ''}</section>
    <section class="card"><h2>Replies</h2>${sharedTimeline(events)}
      <form method="post" action="/feedback/check/reply" class="stack">${csrfField(req)}<input type="hidden" name="code" value="${code}">${field('Add more information (still anonymous)', html`<textarea data-rich name="body" rows="3" required maxlength="4000"></textarea>`)}<div><button class="btn">Send</button></div></form></section>` });
}
r.post('/feedback/check', login, (req, res, next) => {
  const code = str(req.body.code, 30);
  const it = code && req.app.locals.db.prepare("SELECT * FROM feedback_items WHERE privacy = 'anonymous' AND receipt_hash = ?").get(receiptHash(code));
  if (!it) return next(new HttpError(404, 'No submission matches that receipt code.'));
  anonView(req, res, it, code);
});
function reply(req, it, body, anon) {
  const { db, svc, audit } = req.app.locals;
  const to = it.status === 'Additional Information Needed' ? 'Under Review' : it.status;
  db.transaction(() => {
    if (to !== it.status) db.prepare('UPDATE feedback_items SET status = ?, updated_at = ? WHERE id = ?').run(to, nowIso(), it.id);
    db.prepare('INSERT INTO feedback_events (item_id, at, actor_id, actor_label, kind, from_status, to_status, body, shared) VALUES (?,?,?,?,?,?,?,?,1)')
      .run(it.id, nowIso(), anon || it.privacy !== 'identified' ? null : req.user.id, anon ? 'Anonymous submitter' : it.privacy === 'confidential' ? 'Confidential submitter' : `${displayName(req.user)} [${req.user.employee_number}]`, 'submitter_reply', it.status, to, body);
  })();
  audit.log(actorFor(req, it.privacy), 'feedback.submitter_reply', { entityType: 'feedback', entityId: it.id });
  const ids = [...new Set([it.assigned_to, ...svc.usersWithPermission(it.pathway === 'serious' ? 'feedback.sensitive' : 'feedback.manage')].filter(Boolean))];
  svc.notify(ids.filter((x) => anon || x !== req.user.id), { kind: 'feedback', title: `New information on ${it.number}`, link: `/admin/suggestions/${it.id}` });
}
r.post('/feedback/check/reply', login, (req, res, next) => {
  const code = str(req.body.code, 30); const body = str(req.body.body, 4000);
  const it = code && req.app.locals.db.prepare("SELECT * FROM feedback_items WHERE privacy = 'anonymous' AND receipt_hash = ?").get(receiptHash(code));
  if (!it) return next(new HttpError(404, 'No submission matches that receipt code.'));
  if (!body) return next(new HttpError(400, 'Write your reply.'));
  reply(req, it, body, true);
  anonView(req, res, req.app.locals.db.prepare('SELECT * FROM feedback_items WHERE id = ?').get(it.id), code);
});
r.get('/feedback/:id', login, (req, res, next) => {
  if (!/^\d+$/.test(req.params.id)) return next('route');
  const { db } = req.app.locals;
  let it; try { it = loadMine(req, req.params.id); } catch (e) { return next(e); }
  const events = db.prepare('SELECT * FROM feedback_events WHERE item_id = ? AND shared = 1 ORDER BY id').all(it.id);
  res.page({ title: it.number, body: html`<p><a href="/feedback">← Help Us Get Better</a></p><h1>${it.title}</h1>
    <p>${sPill(it.status)} <span class="muted">${it.number} · ${it.category} · ${PRIVACY[it.privacy][0]} · sent ${fmtDate(it.created_at)}</span></p>
    <section class="card"><h2>What You Sent</h2><div class="pre">${rich(it.description)}</div>${it.proposed_solution ? html`<h3>Suggested Solution</h3><div class="pre">${rich(it.proposed_solution)}</div>` : ''}${fileList(filesOf(db, it.id))}</section>
    <section class="card"><h2>Replies and Progress</h2>${sharedTimeline(events)}
      ${it.status !== 'Closed' ? html`<form method="post" action="/feedback/${it.id}/reply" class="stack">${csrfField(req)}${field(it.status === 'Additional Information Needed' ? 'Management asked for more information' : 'Add more information', html`<textarea data-rich name="body" rows="3" required maxlength="4000"></textarea>`)}<div><button class="btn">Send</button></div></form>` : ''}</section>` });
});
r.post('/feedback/:id/reply', login, (req, res, next) => {
  let it; try { it = loadMine(req, req.params.id); } catch (e) { return next(e); }
  const body = str(req.body.body, 4000); if (!body) return next(new HttpError(400, 'Write your reply.'));
  reply(req, it, body, false);
  res.flash('ok', 'Sent.');
  res.redirect(`/feedback/${it.id}`);
});

// ================= Management =================
const manage = (req, res, next) => req.app.locals.auth.requirePerm('feedback.manage', 'feedback.sensitive')(req, res, next);
function loadItem(req, id) {
  const it = req.app.locals.db.prepare('SELECT * FROM feedback_items WHERE id = ?').get(Number(id));
  if (!it || !canSeeItem(req, it)) throw new HttpError(404, 'Submission not found.');
  return it;
}
const reviewers = (db, pathway) => db.prepare(`SELECT DISTINCT u.id, u.legal_name, u.preferred_name, u.employee_number FROM users u JOIN role_permissions rp ON rp.role_id = u.role_id
  WHERE u.status = 'active' AND rp.permission IN (${pathway === 'serious' ? "'feedback.sensitive'" : "'feedback.manage','feedback.sensitive'"}) ORDER BY u.legal_name`).all().map((u) => [u.id, `${displayName(u)}${empNo(u.employee_number, ' (', ')')}`]);

r.get('/admin/suggestions', manage, (req, res) => {
  const { db } = req.app.locals;
  const st = STATUSES.includes(req.query.status) || req.query.status === 'open' ? req.query.status : 'open';
  const path = ['standard', 'serious'].includes(req.query.pathway) ? req.query.pathway : '';
  const rows = db.prepare('SELECT f.*, l.name location_name FROM feedback_items f LEFT JOIN locations l ON l.id = f.location_id ORDER BY f.id DESC').all()
    .filter((x) => canSeeItem(req, x) && (st === 'open' ? x.status !== 'Closed' : x.status === st) && (!path || x.pathway === path));
  res.page({
    title: 'Help Us Get Better: Review', wide: true,
    body: html`<div class="page-head"><div><h1>Employee Suggestions and Concerns</h1><p class="muted">${NOT_DISCIPLINE}</p></div><a class="btn" href="/reports#employee-feedback">Reports</a></div>
    <form class="filters" method="get"><select name="status" data-autosubmit aria-label="Status">${options([['open', 'All open'], ...STATUSES.map((s) => [s, s])], st)}</select>
      <select name="pathway" data-autosubmit aria-label="Type">${options([['standard', 'Suggestions and concerns'], ...(has(req, 'feedback.sensitive') ? [['serious', 'Serious workplace concerns']] : [])], path, { blank: 'All types' })}</select><noscript><button class="btn">Apply</button></noscript></form>
    <section class="card">${rows.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>ID</th><th>Title</th><th>Category</th><th>From</th><th>Location</th><th>Received</th><th>Status</th></tr></thead><tbody>
      ${rows.slice(0, 300).map((x) => html`<tr><td>${x.number}${x.pathway === 'serious' ? html` <span class="pill critical">Restricted</span>` : ''}</td><td><a href="/admin/suggestions/${x.id}">${x.title}</a></td><td>${x.category}</td><td>${submitterLabel(req, db, x)}</td><td>${x.location_name || ''}</td><td>${fmtDate(x.created_at)}</td><td>${sPill(x.status)}</td></tr>`)}</tbody></table></div>${rows.length > 300 ? html`<p class="small muted">Showing the newest 300 of ${rows.length}. Use the filters or the Employee Suggestion Report to see the rest.</p>` : ''}`
      : empty('Nothing here.')}</section>`,
  });
});

r.get('/admin/suggestions/:id', manage, (req, res, next) => {
  const { db } = req.app.locals;
  let it; try { it = loadItem(req, req.params.id); } catch (e) { return next(e); }
  const events = db.prepare('SELECT * FROM feedback_events WHERE item_id = ? ORDER BY id').all(it.id);
  const loc = it.location_id && db.prepare('SELECT name FROM locations WHERE id = ?').get(it.location_id);
  const ca = db.prepare("SELECT id, number, status FROM corrective_actions WHERE source_ref = ?").all(`feedback:${it.id}`);
  const asg = it.assigned_to && db.prepare('SELECT legal_name, preferred_name FROM users WHERE id = ?').get(it.assigned_to);
  const canReply = it.privacy !== 'identified' || it.submitter_id;
  res.page({
    title: it.number, wide: true,
    body: html`<p><a href="/admin/suggestions">← All submissions</a></p>
    <div class="page-head"><div><div class="muted small">${it.number} · ${it.pathway === 'serious' ? 'Serious workplace concern (restricted)' : 'Help Us Get Better'}</div><h1>${it.title}</h1></div>${sPill(it.status)}</div>
    <div class="cols">
      <section class="card"><h2>Submission</h2>
        <dl class="kv"><dt>Category</dt><dd>${it.category}</dd><dt>From</dt><dd>${submitterLabel(req, db, it)}</dd><dt>Location</dt><dd>${loc ? loc.name : 'Not location specific'}</dd>
          <dt>Received</dt><dd>${fmtDateTime(it.created_at)}</dd><dt>Assigned to</dt><dd>${asg ? displayName(asg) : 'Nobody yet'}</dd>
          ${it.recognized_at ? html`<dt>Recognized</dt><dd>${fmtDate(it.recognized_at)}: ${it.recognition_note}</dd>` : ''}
          ${it.implemented_at ? html`<dt>Implemented</dt><dd>${fmtDate(it.implemented_at)}: ${it.implementation_note}</dd>` : ''}</dl>
        <div class="pre">${rich(it.description)}</div>${it.proposed_solution ? html`<h3>Suggested Solution</h3><div class="pre">${rich(it.proposed_solution)}</div>` : ''}${fileList(filesOf(db, it.id))}
        ${ca.length ? html`<p>Corrective actions: ${ca.map((a) => html`<a href="/compliance/corrective/${a.id}">${a.number}</a> (${a.status}) `)}</p>` : ''}
        <p class="small muted">${NOT_DISCIPLINE}</p></section>
      <section class="card stack"><h2>Respond</h2>
        <form method="post" action="/admin/suggestions/${it.id}/update" class="stack">${csrfField(req)}
          ${field('Status', html`<select name="status">${options(STATUSES.map((s) => [s, s]), it.status)}</select>`)}
          ${field('Assign follow-up to', html`<select name="assigned_to">${options(reviewers(db, it.pathway), it.assigned_to, { blank: 'Nobody' })}</select>`)}
          ${field('Message', html`<textarea data-rich name="body" rows="4" maxlength="4000"></textarea>`)}
          <label class="check"><input type="checkbox" name="shared" value="1" ${canReply ? 'checked' : 'disabled'}> Send this message to the employee (otherwise it is an internal note)</label>
          <div><button class="btn btn-primary">Save</button></div></form>
        <details><summary>Record implementation</summary><form method="post" action="/admin/suggestions/${it.id}/implemented" class="stack">${csrfField(req)}${field('What was done', html`<textarea name="note" rows="3" required maxlength="2000"></textarea>`)}<div><button class="btn">Mark implemented</button></div></form></details>
        ${it.privacy !== 'anonymous' && !it.recognized_at ? html`<details><summary>Recognize this suggestion</summary><form method="post" action="/admin/suggestions/${it.id}/recognize" class="stack">${csrfField(req)}${field('Recognition note (shared with the employee)', html`<textarea name="note" rows="2" required maxlength="1000"></textarea>`)}<div><button class="btn">Record recognition</button></div><p class="small muted">To award Crew Rewards points as well, use <a href="/admin/rewards">Crew Rewards</a>.</p></form></details>` : ''}
        ${has(req, 'compliance.manage') ? html`<form method="post" action="/admin/suggestions/${it.id}/corrective">${csrfField(req)}<button class="btn">Open a corrective action</button></form>` : ''}
      </section>
    </div>
    <section class="card"><h2>History</h2><ul class="timeline">${events.map((e) => html`<li><span class="muted small">${fmtDateTime(e.at)}</span> · <b>${e.kind === 'submitted' ? 'Submitted' : e.kind === 'submitter_reply' ? (it.privacy === 'identified' ? 'Employee' : `${PRIVACY[it.privacy][0]} submitter`) : e.actor_label || 'System'}</b> · ${e.kind.replace(/_/g, ' ')}${e.to_status && e.to_status !== e.from_status ? html` · ${sPill(e.to_status)}` : ''} ${e.shared ? html`<span class="pill info">Shared with employee</span>` : html`<span class="pill muted">Internal</span>`}${e.body ? html`<div class="pre">${rich(e.body)}</div>` : ''}</li>`)}</ul></section>`,
  });
});

function notifySubmitter(req, it, title) {
  if (it.privacy === 'anonymous' || !it.submitter_id) return;
  req.app.locals.svc.notify([it.submitter_id], { kind: 'feedback', title, link: `/feedback/${it.id}` });
}
r.post('/admin/suggestions/:id/update', manage, (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  let it; try { it = loadItem(req, req.params.id); } catch (e) { return next(e); }
  const to = STATUSES.includes(req.body.status) ? req.body.status : it.status;
  const asg = Number(req.body.assigned_to) || null; const body = str(req.body.body, 4000) || null; const shared = !!req.body.shared && (it.privacy === 'anonymous' || !!it.submitter_id);
  if (asg && !reviewers(db, it.pathway).some(([id]) => id === asg)) return next(new HttpError(400, 'That person cannot review this submission.'));
  if (to === 'Additional Information Needed' && !(body && shared)) return next(new HttpError(400, 'Write the question and tick "Send this message to the employee".'));
  db.transaction(() => {
    db.prepare('UPDATE feedback_items SET status = ?, assigned_to = ?, updated_at = ? WHERE id = ?').run(to, asg, nowIso(), it.id);
    if (asg !== it.assigned_to) ev(db, it.id, req.user, 'assigned', { body: asg ? `Assigned to ${reviewers(db, it.pathway).find(([id]) => id === asg)[1]}` : 'Unassigned' });
    if (to !== it.status || body) ev(db, it.id, req.user, body ? (shared ? (to === 'Additional Information Needed' ? 'info_request' : 'response') : 'note') : 'status', { from: it.status, to, body, shared });
  })();
  audit.log(req, 'feedback.updated', { entityType: 'feedback', entityId: it.id, before: { status: it.status, assigned_to: it.assigned_to }, after: { status: to, assigned_to: asg, message: body ? (shared ? 'shared' : 'internal') : null } });
  if (asg && asg !== it.assigned_to && asg !== req.user.id) svc.notify([asg], { kind: 'feedback', title: `Follow up on ${it.number}`, body: it.title, link: `/admin/suggestions/${it.id}` });
  if (shared && body) notifySubmitter(req, it, to === 'Additional Information Needed' ? `Management has a question about your submission ${it.number}` : `Management replied to your submission ${it.number}`);
  else if (to !== it.status) notifySubmitter(req, it, `Your submission ${it.number} is now: ${to}`);
  res.flash('ok', 'Saved.');
  res.redirect(`/admin/suggestions/${it.id}`);
});
r.post('/admin/suggestions/:id/implemented', manage, (req, res, next) => {
  const { db, audit } = req.app.locals;
  let it; try { it = loadItem(req, req.params.id); } catch (e) { return next(e); }
  const note = str(req.body.note, 2000); if (!note) return next(new HttpError(400, 'Describe what was done.'));
  db.transaction(() => {
    db.prepare("UPDATE feedback_items SET status = 'Implemented', implementation_note = ?, implemented_at = ?, updated_at = ? WHERE id = ?").run(note, nowIso(), nowIso(), it.id);
    ev(db, it.id, req.user, 'implementation', { from: it.status, to: 'Implemented', body: note, shared: 1 });
  })();
  audit.log(req, 'feedback.implemented', { entityType: 'feedback', entityId: it.id });
  notifySubmitter(req, it, `Your suggestion ${it.number} was implemented`);
  res.redirect(`/admin/suggestions/${it.id}`);
});
r.post('/admin/suggestions/:id/recognize', manage, (req, res, next) => {
  const { db, audit } = req.app.locals;
  let it; try { it = loadItem(req, req.params.id); } catch (e) { return next(e); }
  const note = str(req.body.note, 1000); if (!note || it.privacy === 'anonymous') return next(new HttpError(400, 'Write the recognition note.'));
  db.transaction(() => {
    db.prepare('UPDATE feedback_items SET recognized_at = ?, recognized_by = ?, recognition_note = ?, updated_at = ? WHERE id = ?').run(nowIso(), req.user.id, note, nowIso(), it.id);
    ev(db, it.id, req.user, 'recognized', { body: note, shared: 1 });
  })();
  audit.log(req, 'feedback.recognized', { entityType: 'feedback', entityId: it.id });
  notifySubmitter(req, it, `Thank you! Your suggestion ${it.number} was recognized`);
  res.redirect(`/admin/suggestions/${it.id}`);
});
r.post('/admin/suggestions/:id/corrective', manage, (req, res, next) => {
  let it; try { it = loadItem(req, req.params.id); } catch (e) { return next(e); }
  if (!has(req, 'compliance.manage')) return next(new HttpError(403, 'Not allowed.'));
  const ex = req.app.locals.db.prepare("SELECT id FROM corrective_actions WHERE source_ref = ? AND status NOT IN ('Verified','Closed')").get(`feedback:${it.id}`);
  if (ex) return res.redirect(`/compliance/corrective/${ex.id}`);
  const id = require('./audits').createCa(req, { issue: `${it.number}: ${it.title}`, required_action: 'Decide and record the corrective action.', source: it.category === 'Safety concern' || it.category === 'Serious safety violation' ? 'Safety concern' : 'Employee feedback',
    source_ref: `feedback:${it.id}`, identified_date: require('../util').pacificToday(), user_id: null, vehicle_id: null, job_id: null, audit_case_id: null, responsible_id: it.assigned_to || null, target_date: null });
  ev(req.app.locals.db, it.id, req.user, 'note', { body: 'Corrective action opened.' });
  res.redirect(`/compliance/corrective/${id}`);
});

module.exports = Object.assign(r, { CATEGORIES, SERIOUS, STATUSES, PRIVACY, submitterLabel, canSeeItem });
