'use strict';
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { ZipArchive } = require('archiver');
const { rich, html, str, nowIso, fmtDate, fmtDateTime, isYmd, pacificToday, displayName, HttpError } = require('../util');
const { empNo } = require('../util');
const { csrfField, options, field, statusPill, empty, confirmAttr, pill, audienceFields, readAudience } = require('../ui');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const manage = (req, res, next) => req.app.locals.auth.requirePerm('documents.manage', 'documents.regulatory')(req, res, next);

const CATEGORIES = [
  'Employee Handbook', 'Standard Operating Procedures', 'Safety Procedures', 'Moving Procedures', 'Packing Procedures', 'Junk Removal Procedures',
  'Driving and Vehicle Policies', 'Customer Service Standards', 'Crew Lead Procedures', 'Training Materials', 'Emergency Procedures', 'Employee Forms',
  'Company Policies', 'UTC and Regulatory Documentation', 'Operating Authority', 'Insurance Documentation', 'Vehicle Registration',
  'Driver Qualification Documentation', 'Regulatory Correspondence', 'Compliance Records', 'Corrective Action Documentation',
  // Regulatory document library categories (spec §32)
  'USDOT and Federal Registration', 'Vehicle Inspection Documentation', 'Annual Vehicle Inspection', 'Driver Training Documentation', 'Driver Duty Documentation',
  'Vehicle Maintenance Documentation', 'Accident and Incident Documentation', 'Household Goods Tariffs', 'Customer Information and Disclosure Documents',
  'Estimate Documentation', 'Revised Estimate Documentation', 'Bills of Lading', 'Customer Authorization Documentation', 'Customer Complaint Records',
  'Claim Documentation', 'Prior Audit Reports', 'Corrective Action Plans', 'Proof of Corrective Action Completion', 'Other Regulatory Documents',
];
const REGULATORY = new Set(CATEGORIES.slice(CATEGORIES.indexOf('UTC and Regulatory Documentation')));
// Annual inspection reports also set the truck's "Annual inspection expires" date (Kris, 2026-12-22).
const ANNUAL = 'Annual Vehicle Inspection';
function syncAnnualInspection(req, doc) {
  if (doc.category !== ANNUAL || !doc.vehicle_id || !doc.expiration_date) return null;
  const { db, audit } = req.app.locals;
  const v = db.prepare('SELECT id, unit_number, annual_inspection_exp FROM vehicles WHERE id = ?').get(doc.vehicle_id);
  if (!v || (v.annual_inspection_exp && v.annual_inspection_exp >= doc.expiration_date)) return null; // never move the date backward
  db.prepare('UPDATE vehicles SET annual_inspection_exp = ?, updated_at = ? WHERE id = ?').run(doc.expiration_date, nowIso(), v.id);
  require('../compliance').noteRenewal(db, { entity_type: 'vehicle', entity_id: v.id, kind: 'annual_inspection', label: `Unit ${v.unit_number} annual inspection`, old_due: v.annual_inspection_exp, new_due: doc.expiration_date, by: req.user.id, note: `From document ${doc.number || ''} ${doc.title || ''}`.trim() });
  audit.log(req, 'vehicle.annual_inspection_from_document', { entityType: 'vehicle', entityId: v.id, before: { annual_inspection_exp: v.annual_inspection_exp }, after: { annual_inspection_exp: doc.expiration_date, document: doc.number || null } });
  return ` Unit ${v.unit_number}'s annual inspection now expires ${fmtDate(doc.expiration_date)}.`;
}
const VERIFY = [['pending', 'Pending Verification'], ['verified', 'Verified'], ['not_applicable', 'Not Applicable']];

// ---------- Status helpers shared with reports ----------
function daysUntil(ymd) {
  if (!ymd) return null;
  const a = new Date(`${pacificToday()}T00:00:00Z`); const b = new Date(`${ymd}T00:00:00Z`);
  return Math.round((b - a) / 864e5);
}
function expiryStatus(d) {
  if (d.status === 'archived') return 'Archived';
  if (!d.expiration_date) return 'No expiration';
  const n = daysUntil(d.expiration_date);
  if (n < 0) return 'Expired';
  if (n <= 30) return 'Expiring Soon';
  return 'Current';
}
function reviewStatus(d) {
  if (!d.review_date || d.status === 'archived') return '';
  return daysUntil(d.review_date) < 0 ? 'Review overdue' : '';
}
const expiryPill = (s) => pill(s, { Expired: 'critical', 'Expiring Soon': 'important', Current: 'ok', Archived: 'muted' }[s] || '');

// ---------- Access ----------
function canManageDoc(user, d) {
  if (!user.permissions.has('documents.manage') && !user.permissions.has('documents.regulatory')) return false;
  if (d.is_regulatory) return user.permissions.has('documents.regulatory');
  return user.permissions.has('documents.manage');
}
function isRecipient(db, docId, userId) {
  return !!db.prepare('SELECT 1 FROM document_recipients WHERE document_id = ? AND user_id = ?').get(docId, userId);
}
function getDoc(db, id) {
  return db.prepare(`SELECT d.*, v.file_id, v.body_text, v.created_at version_at, v.change_note, f.original_name file_name, f.mime file_mime, f.size file_size, f.sha256 file_sha
    FROM documents d JOIN document_versions v ON v.document_id = d.id AND v.version = d.current_version LEFT JOIN files f ON f.id = v.file_id WHERE d.id = ?`).get(Number(id));
}

// Recipients only ever grow, so the record shows everyone a document was assigned to.
function syncRecipients(app, docId) {
  const { svc } = app.locals;
  return svc.addRecipientsFor('document', docId, svc.resolveAudience(docId, 'document'));
}
function syncAllRecipients(app) {
  const { db } = app.locals;
  for (const { id } of db.prepare("SELECT id FROM documents WHERE status = 'active' AND audience_type <> 'none'").all()) syncRecipients(app, id);
}

// Document acknowledgment rows: assigned people + anyone who ever acknowledged
function docAckRows(db, f = {}) {
  const w = ['d.requires_ack = 1']; const p = [];
  if (f.document) { w.push('d.id = ?'); p.push(f.document); }
  if (f.employee) { w.push('u.id = ?'); p.push(f.employee); }
  if (f.location) { w.push('(u.primary_location_id = ? OR u.id IN (SELECT user_id FROM user_locations WHERE location_id = ?))'); p.push(f.location, f.location); }
  if (f.department) { w.push('(u.primary_department_id = ? OR u.id IN (SELECT user_id FROM user_departments WHERE department_id = ?))'); p.push(f.department, f.department); }
  if (f.category) { w.push('d.category = ?'); p.push(f.category); }
  if (!f.includeArchived) w.push("d.status = 'active'");
  const rows = db.prepare(`SELECT d.id doc_id, d.number, d.title, d.category, d.ack_version, d.ack_due_days, u.id user_id, u.employee_number, u.legal_name, u.preferred_name, u.status user_status,
      l.name location_name, rc.added_at,
      (SELECT acknowledged_at FROM document_acks k WHERE k.document_id = d.id AND k.user_id = u.id AND k.version = d.ack_version) ack_current,
      (SELECT MAX(version) FROM document_acks k WHERE k.document_id = d.id AND k.user_id = u.id AND k.version < d.ack_version) ack_prior_version,
      (SELECT MIN(first_viewed_at) FROM document_views w WHERE w.document_id = d.id AND w.user_id = u.id AND w.version = d.ack_version) viewed_at,
      (SELECT created_at FROM document_versions v WHERE v.document_id = d.id AND v.version = d.ack_version) version_at
    FROM document_recipients rc JOIN documents d ON d.id = rc.document_id JOIN users u ON u.id = rc.user_id LEFT JOIN locations l ON l.id = u.primary_location_id
    WHERE ${w.join(' AND ')} ORDER BY d.number, u.legal_name`).all(...p);
  const now = Date.now();
  rows.forEach((x) => {
    const start = Math.max(new Date(x.version_at).getTime(), new Date(x.added_at).getTime());
    const due = x.ack_due_days ? start + x.ack_due_days * 864e5 : null;
    x.due_at = due ? new Date(due).toISOString() : null;
    x.ack_status = x.ack_current ? 'Acknowledged' : x.ack_prior_version ? `Re-acknowledgment required (acknowledged v${x.ack_prior_version})` : due && due < now ? 'Overdue' : 'Outstanding';
  });
  return rows;
}

// ================= Employee view =================
r.get('/documents', login, (req, res) => {
  const { db } = req.app.locals;
  syncAllRecipients(req.app);
  const q = str(req.query.q, 80); const cat = str(req.query.category, 80);
  const w = ["d.status = 'active'", 'rc.user_id = ?']; const p = [req.user.id];
  if (q) { w.push('(d.title LIKE ? OR d.description LIKE ? OR d.number LIKE ?)'); p.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  if (cat) { w.push('d.category = ?'); p.push(cat); }
  const docs = db.prepare(`SELECT d.*, (SELECT acknowledged_at FROM document_acks k WHERE k.document_id = d.id AND k.user_id = ? AND k.version = d.ack_version) acked
    FROM documents d JOIN document_recipients rc ON rc.document_id = d.id WHERE ${w.join(' AND ')} ORDER BY d.category, d.title`).all(req.user.id, ...p);
  const cats = [...new Set(docs.map((d) => d.category))];
  const needAck = docs.filter((d) => d.requires_ack && !d.acked);
  res.page({
    title: 'Company Documents',
    body: html`<div class="page-head"><h1>Company Documents</h1>${req.user.permissions.has('documents.manage') || req.user.permissions.has('documents.regulatory') ? html`<a class="btn" href="/admin/documents">Manage documents</a>` : ''}</div>
    ${needAck.length ? html`<section class="card"><h2>Needs Your Acknowledgment <span class="count">${needAck.length}</span></h2><div class="stack-sm">${needAck.map((d) => html`<a class="ann-card prio-important" href="/documents/${d.id}"><div class="ann-title">${d.title}</div><div class="muted small">${d.category} · version ${d.ack_version}</div></a>`)}</div></section>` : ''}
    <form class="filters" method="get"><input name="q" value="${q}" placeholder="Search documents" aria-label="Search"><button class="btn">Search</button>${cat ? html` <a href="/documents">Show all</a>` : ''}</form>
    ${cats.length ? cats.map((c) => html`<section class="card"><h2>${c}</h2><ul class="plain">${docs.filter((d) => d.category === c).map((d) => html`<li><a href="/documents/${d.id}"><b>${d.title}</b></a> <span class="muted small">v${d.current_version}</span>
      ${d.requires_ack ? (d.acked ? html` <span class="pill ok">Acknowledged</span>` : html` <span class="pill important">Acknowledgment required</span>`) : ''}${d.description ? html`<div class="small muted">${d.description}</div>` : ''}</li>`)}</ul></section>`)
      : empty('No documents have been assigned to you yet.')}`,
  });
});

r.get('/documents/:id', login, (req, res, next) => {
  const { db } = req.app.locals;
  const d = getDoc(db, req.params.id);
  if (!d) return next(new HttpError(404, 'Document not found.'));
  const manager = canManageDoc(req.user, d);
  const recipient = d.status === 'active' && isRecipient(db, d.id, req.user.id);
  if (!manager && !recipient) return next(new HttpError(404, 'Document not found.'));
  if (recipient) db.prepare('INSERT OR IGNORE INTO document_views (document_id, user_id, version, first_viewed_at) VALUES (?,?,?,?)').run(d.id, req.user.id, d.current_version, nowIso());
  const ack = db.prepare('SELECT * FROM document_acks WHERE document_id = ? AND user_id = ? AND version = ?').get(d.id, req.user.id, d.ack_version);
  const prior = db.prepare('SELECT MAX(version) v FROM document_acks WHERE document_id = ? AND user_id = ? AND version < ?').get(d.id, req.user.id, d.ack_version).v;
  res.page({
    title: d.title,
    body: html`<p><a href="/documents">← Company documents</a>${manager ? html` · <a href="/admin/documents/${d.id}">Manage</a>` : ''}</p>
    <article class="card">
      <div class="muted small">${d.category} · ${d.number} · version ${d.current_version}${d.effective_date ? ` · effective ${fmtDate(d.effective_date)}` : ''}</div>
      <h1>${d.title}</h1>
      ${d.description ? html`<p>${d.description}</p>` : ''}
      ${d.file_id ? html`<p><a class="btn btn-primary btn-lg" href="/files/${d.file_id}" target="_blank" rel="noopener">Open ${d.file_name}</a> <a class="btn" href="/files/${d.file_id}?download=1">Download</a></p>
        ${d.file_mime && d.file_mime.startsWith('image/') ? html`<img class="attach-img" style="max-width:100%;max-height:none" src="/files/${d.file_id}" alt="${d.title}">` : ''}` : ''}
      ${d.body_text ? html`<div class="ann-body">${rich(d.body_text)}</div>` : ''}
      ${d.requires_ack && recipient ? (ack ? html`<div class="ack-done">✓ You acknowledged version ${ack.version} on ${fmtDateTime(ack.acknowledged_at)}.</div>`
        : html`<form method="post" action="/documents/${d.id}/ack" class="ack-box">${csrfField(req)}<input type="hidden" name="version" value="${d.ack_version}">
          ${prior ? html`<p class="small"><b>This document was revised</b> after you acknowledged version ${prior}. Please review the new version.</p>` : ''}
          <label class="check big"><input type="checkbox" name="confirm" value="1" required> I have received, read and understand this document (version ${d.ack_version}).</label>
          <button class="btn btn-primary btn-lg">Acknowledge</button></form>`) : ''}
    </article>`,
  });
});

r.post('/documents/:id/ack', login, (req, res, next) => {
  const { db, audit } = req.app.locals;
  const d = getDoc(db, req.params.id);
  if (!d || d.status !== 'active' || !d.requires_ack || !isRecipient(db, d.id, req.user.id)) return next(new HttpError(400, 'This document cannot be acknowledged.'));
  if (!req.body.confirm) { res.flash('error', 'Please tick the box to confirm.'); return res.redirect(`/documents/${d.id}`); }
  if (Number(req.body.version) !== d.ack_version) { res.flash('error', 'A newer version was published while you were reading. Please review it.'); return res.redirect(`/documents/${d.id}`); }
  const ok = db.prepare('INSERT OR IGNORE INTO document_acks (document_id, version, user_id, acknowledged_at, ip, statement) VALUES (?,?,?,?,?,?)')
    .run(d.id, d.ack_version, req.user.id, nowIso(), String(req.ip || ''), `I have received, read and understand this document. (${d.number} v${d.ack_version}: "${d.title}")`);
  if (ok.changes) audit.log(req, 'document.acknowledged', { entityType: 'document', entityId: d.id, after: { version: d.ack_version } });
  res.flash('ok', 'Thank you. Your acknowledgment has been recorded.');
  res.redirect(`/documents/${d.id}`);
});

// ================= Management =================
function visibleCats(user) {
  return CATEGORIES.filter((c) => (REGULATORY.has(c) ? user.permissions.has('documents.regulatory') : user.permissions.has('documents.manage')));
}

r.get('/admin/documents', manage, (req, res) => {
  const { db } = req.app.locals;
  const cats = visibleCats(req.user);
  const cat = cats.includes(req.query.category) ? req.query.category : ''; const q = str(req.query.q, 80);
  const st = ['active', 'archived'].includes(req.query.status) ? req.query.status : 'active';
  const lib = req.query.library === 'regulatory' ? 'regulatory' : req.query.library === 'company' ? 'company' : '';
  const w = ['d.status = ?', `d.category IN (${cats.map(() => '?').join(',') || "''"})`]; const p = [st, ...cats];
  if (cat) { w.push('d.category = ?'); p.push(cat); }
  if (lib) { w.push('d.is_regulatory = ?'); p.push(lib === 'regulatory' ? 1 : 0); }
  if (q) { w.push('(d.title LIKE ? OR d.number LIKE ? OR d.reference_number LIKE ? OR d.issuing_org LIKE ?)'); p.push(...Array(4).fill(`%${q}%`)); }
  const docs = db.prepare(`SELECT d.*, (SELECT COUNT(*) FROM document_recipients x WHERE x.document_id = d.id) recips,
      (SELECT COUNT(*) FROM document_acks k WHERE k.document_id = d.id AND k.version = d.ack_version) acks
    FROM documents d WHERE ${w.join(' AND ')} ORDER BY d.category, d.title`).all(...p);
  const qs = new URLSearchParams({ ...(cat ? { category: cat } : {}), ...(lib ? { library: lib } : {}) }).toString();
  res.page({
    title: 'Document Library', wide: true,
    body: html`<div class="page-head"><h1>Document Library</h1><div class="btn-row">
      <a class="btn" href="/admin/documents/download?${qs}">Download ${cat || 'all'} (ZIP)</a>
      <a class="btn" href="/reports/document-inventory">Reports</a><a class="btn btn-primary" href="/admin/documents/new">Add document</a></div></div>
    <nav class="tabs"><a class="${!lib ? 'active' : ''}" href="/admin/documents">All</a><a class="${lib === 'company' ? 'active' : ''}" href="/admin/documents?library=company">Company documents</a>
      ${req.user.permissions.has('documents.regulatory') ? html`<a class="${lib === 'regulatory' ? 'active' : ''}" href="/admin/documents?library=regulatory">Regulatory library</a>` : ''}</nav>
    <form class="filters" method="get">${lib ? html`<input type="hidden" name="library" value="${lib}">` : ''}
      <input name="q" value="${q}" placeholder="Title, ID, reference number, issuer" aria-label="Search">
      <select name="category" aria-label="Category">${options(cats, cat, { blank: 'All categories' })}</select>
      <select name="status" aria-label="Status">${options([['active', 'Active'], ['archived', 'Archived']], st)}</select><button class="btn">Filter</button></form>
    ${docs.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Document</th><th>Category</th><th>Version</th><th>Expiration</th><th>Verification</th><th>Acknowledged</th></tr></thead><tbody>
    ${docs.map((d) => html`<tr><td><a href="/admin/documents/${d.id}">${d.title}</a><div class="muted small">${d.number}${d.reference_number ? ` · Ref ${d.reference_number}` : ''}</div></td>
      <td>${d.category}${d.is_regulatory ? html` <span class="pill">Regulatory</span>` : ''}</td><td>v${d.current_version}</td>
      <td>${expiryPill(expiryStatus(d))}${d.expiration_date ? html`<div class="small muted">${fmtDate(d.expiration_date)}</div>` : ''}${reviewStatus(d) ? html`<div class="small txt-critical">${reviewStatus(d)}</div>` : ''}</td>
      <td>${d.is_regulatory ? pill((VERIFY.find((v) => v[0] === d.verification_status) || [])[1], d.verification_status === 'verified' ? 'ok' : d.verification_status === 'pending' ? 'important' : '') : ''}</td>
      <td>${d.requires_ack ? `${d.acks} / ${d.recips}` : html`<span class="muted">Not required</span>`}</td></tr>`)}</tbody></table></div>` : empty('No documents match.')}`,
  });
});

function docForm(req, d, aud) {
  const { db } = req.app.locals;
  const cats = visibleCats(req.user);
  const locs = db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all();
  const users = db.prepare("SELECT id, legal_name, preferred_name, employee_number, status FROM users ORDER BY legal_name").all();
  const managers = users.filter((u) => u.status === 'active');
  const s = req.app.locals.settings();
  const v = (k) => (d ? d[k] ?? '' : '');
  return html`<form method="post" enctype="multipart/form-data" action="${d ? `/admin/documents/${d.id}/edit` : '/admin/documents'}" class="card stack">${csrfField(req)}
    ${field('Title', html`<input name="title" required maxlength="200" value="${v('title')}">`)}
    <div class="grid-2">${field('Category', html`<select name="category" required>${options(cats, v('category') || (!d && cats.includes(req.query.category) ? req.query.category : null), { blank: 'Choose…' })}</select>`, 'Regulatory categories are restricted to people with regulatory-library access.')}
      <p class="small notice info" data-show-field="category" data-show-value="${ANNUAL}">For an annual inspection, choose the truck under "Applies to vehicle" and enter the expiration date. Saving it updates that truck's "Annual inspection expires" date.</p>
      ${field('Effective date', html`<input type="date" name="effective_date" value="${v('effective_date')}">`)}</div>
    ${field('Short description (optional)', html`<input name="description" maxlength="400" value="${v('description')}">`)}
    ${d ? '' : html`<fieldset class="box"><legend>Content</legend>
      ${field('Upload the file (PDF, photo, video, Word or Excel)', html`<input type="file" name="files" accept="application/pdf,image/*,video/mp4,video/quicktime,.doc,.docx,.xls,.xlsx,.txt">`)}
      ${field('…or written instructions', html`<textarea data-rich name="body_text" rows="6" maxlength="50000"></textarea>`)}</fieldset>`}
    <fieldset class="box"><legend>Regulatory Details (If Applicable)</legend><div class="grid-2">
      ${field('Issuing organization', html`<input name="issuing_org" maxlength="200" value="${v('issuing_org')}" placeholder="e.g. Washington UTC">`)}
      ${field('Document reference number', html`<input name="reference_number" maxlength="100" value="${v('reference_number')}">`)}
      ${field('Applies to location', html`<select name="location_id">${options(locs.map((l) => [l.id, l.name]), v('location_id'), { blank: 'Company-wide' })}</select>`)}
      ${field('Applies to employee', html`<select name="subject_user_id">${options(users.map((u) => [u.id, `${displayName(u)}${empNo(u.employee_number, ' (', ')')}${u.status === 'deactivated' ? ' – former' : ''}`]), v('subject_user_id'), { blank: '—' })}</select>`)}
      ${field('Applies to vehicle', html`<select name="vehicle_id">${options(db.prepare('SELECT id, unit_number, name, status FROM vehicles ORDER BY unit_number').all().map((x) => [x.id, `Unit ${x.unit_number} · ${x.name}${x.status === 'retired' ? ' (retired)' : ''}`]), d ? v('vehicle_id') : Number(req.query.vehicle) || null, { blank: '—' })}</select>`)}
    </div></fieldset>
    <fieldset class="box"><legend>Review, Expiration and Renewal</legend><div class="grid-3">
      ${field('Review date', html`<input type="date" name="review_date" value="${v('review_date')}">`)}
      ${field('Expiration date', html`<input type="date" name="expiration_date" value="${v('expiration_date')}">`)}
      ${field('Renewal responsibility', html`<select name="renewal_owner_id">${options(managers.map((u) => [u.id, displayName(u)]), v('renewal_owner_id'), { blank: 'Document managers' })}</select>`)}</div>
      ${field('Reminder schedule (days before expiration; 0 = on the day; negative = after)', html`<input name="reminder_days" maxlength="60" value="${v('reminder_days') || s.default_reminder_days}">`)}
    </fieldset>
    <fieldset class="box"><legend>Who Should Receive It?</legend>
      ${audienceFields(req, { type: d ? d.audience_type : 'none', selected: aud || [], allowNone: true, noneLabel: 'Nobody (management records only)' })}
      <label class="check"><input type="checkbox" name="requires_ack" value="1" ${d && d.requires_ack ? 'checked' : ''}> Require each recipient to acknowledge it</label>
      ${field('Acknowledge within (days, optional)', html`<input type="number" name="ack_due_days" min="1" max="365" value="${v('ack_due_days')}">`)}
    </fieldset>
    ${d ? field('Reason for change (optional)', html`<input name="reason" maxlength="300">`) : ''}
    <div class="btn-row"><button class="btn btn-primary btn-lg" data-once>${d ? 'Save details' : 'Add document'}</button><a class="btn" href="${d ? `/admin/documents/${d.id}` : '/admin/documents'}">Cancel</a></div>
  </form>`;
}

const DOC_FIELDS = ['title', 'category', 'description', 'issuing_org', 'reference_number', 'location_id', 'subject_user_id', 'vehicle_id', 'effective_date', 'review_date', 'expiration_date', 'reminder_days', 'renewal_owner_id', 'requires_ack', 'ack_due_days', 'audience_type'];
function readDoc(req) {
  const b = req.body;
  const f = {
    title: str(b.title, 200), category: str(b.category, 80), description: str(b.description, 400) || null, issuing_org: str(b.issuing_org, 200) || null,
    reference_number: str(b.reference_number, 100) || null, location_id: Number(b.location_id) || null, subject_user_id: Number(b.subject_user_id) || null, vehicle_id: Number(b.vehicle_id) || null,
    effective_date: str(b.effective_date, 10) || null, review_date: str(b.review_date, 10) || null, expiration_date: str(b.expiration_date, 10) || null,
    reminder_days: str(b.reminder_days, 60).replace(/[^\d,-]/g, '') || null, renewal_owner_id: Number(b.renewal_owner_id) || null,
    requires_ack: b.requires_ack ? 1 : 0, ack_due_days: Math.min(365, Number(b.ack_due_days) || 0) || null,
  };
  if (!f.title) throw new HttpError(400, 'Title is required.');
  if (!visibleCats(req.user).includes(f.category)) throw new HttpError(403, 'Choose a category you are authorized to manage.');
  if (f.category === ANNUAL && (!f.vehicle_id || !f.expiration_date)) throw new HttpError(400, 'For an annual vehicle inspection, choose the truck it applies to and enter the expiration date.');
  for (const k of ['effective_date', 'review_date', 'expiration_date']) if (f[k] && !isYmd(f[k])) throw new HttpError(400, `${k.replace('_', ' ')} is not a valid date.`);
  const aud = readAudience(b, { allowNone: true });
  if (aud.type !== 'none' && aud.type !== 'all' && !aud.refs.length) throw new HttpError(400, 'Choose at least one recipient group.');
  if (f.requires_ack && aud.type === 'none') throw new HttpError(400, 'To require acknowledgment, choose who should receive the document.');
  f.audience_type = aud.type; f.is_regulatory = REGULATORY.has(f.category) ? 1 : 0;
  return { f, aud };
}

r.get('/admin/documents/new', manage, (req, res) => res.page({ title: 'Add Document', body: html`<h1>Add Document</h1>${docForm(req, null, null)}` }));

r.post('/admin/documents', manage, (req, res, next) => {
  const { db, audit, svc, saveUploads } = req.app.locals;
  let f; let aud;
  try { ({ f, aud } = readDoc(req)); } catch (e) { return next(e); }
  const bodyText = str(req.body.body_text, 50000) || null;
  if (!(req.files || []).length && !bodyText) return next(new HttpError(400, 'Upload a file or enter written instructions.'));
  const now = nowIso();
  const id = db.transaction(() => {
    const newId = Number(db.prepare(`INSERT INTO documents (number, ${DOC_FIELDS.join(', ')}, is_regulatory, created_by, created_at, updated_at)
      VALUES (?, ${DOC_FIELDS.map(() => '?').join(', ')}, ?, ?, ?, ?)`).run(svc.nextNumber('documents', 'DOC-'), ...DOC_FIELDS.map((k) => f[k]), f.is_regulatory, req.user.id, now, now).lastInsertRowid);
    svc.saveAudience('document', newId, aud.type, aud.refs);
    return newId;
  })();
  req.files = (req.files || []).slice(0, 1);
  const [fileId] = saveUploads(req, 'document_version', 'document', id);
  db.prepare('INSERT INTO document_versions (document_id, version, file_id, body_text, effective_date, change_note, uploaded_by, created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, 1, fileId || null, bodyText, f.effective_date, 'Original', req.user.id, now);
  const added = syncRecipients(req.app, id);
  audit.log(req, 'document.created', { entityType: 'document', entityId: id, after: { title: f.title, category: f.category, audience: f.audience_type, requires_ack: f.requires_ack } });
  if (added.length) svc.notify(added, { kind: 'document', title: `New document: ${f.title}`, body: f.requires_ack ? 'Please read and acknowledge it.' : null, link: `/documents/${id}` });
  const annual = syncAnnualInspection(req, { ...f, number: db.prepare('SELECT number FROM documents WHERE id = ?').get(id).number });
  res.flash('ok', `Document saved${added.length ? ` and assigned to ${added.length} ${added.length === 1 ? 'person' : 'people'}` : ''}.${annual || ''}`);
  res.redirect(`/admin/documents/${id}`);
});

function loadManaged(req, id) {
  const d = getDoc(req.app.locals.db, id);
  if (!d) throw new HttpError(404, 'Document not found.');
  if (!canManageDoc(req.user, d)) throw new HttpError(403, 'You are not authorized to manage this document.');
  return d;
}

r.get('/admin/documents/:id', manage, (req, res, next) => {
  if (!/^\d+$/.test(req.params.id)) return next('route');
  const { db, svc } = req.app.locals;
  let d; try { d = loadManaged(req, req.params.id); } catch (e) { return next(e); }
  const versions = db.prepare(`SELECT v.*, f.original_name, f.size, f.sha256, u.legal_name FROM document_versions v LEFT JOIN files f ON f.id = v.file_id
    LEFT JOIN users u ON u.id = v.uploaded_by WHERE v.document_id = ? ORDER BY v.version DESC`).all(d.id);
  const acks = d.requires_ack ? docAckRows(db, { document: d.id, includeArchived: true }) : [];
  const recips = db.prepare(`SELECT u.id, u.legal_name, u.preferred_name, u.employee_number, u.status, (SELECT MIN(first_viewed_at) FROM document_views w WHERE w.document_id = ? AND w.user_id = u.id AND w.version = ?) viewed
    FROM document_recipients rc JOIN users u ON u.id = rc.user_id WHERE rc.document_id = ? ORDER BY u.legal_name`).all(d.id, d.current_version, d.id);
  const ackBy = new Map(acks.map((x) => [x.user_id, x]));
  const owner = d.renewal_owner_id && db.prepare('SELECT legal_name, preferred_name FROM users WHERE id = ?').get(d.renewal_owner_id);
  const loc = d.location_id && db.prepare('SELECT name FROM locations WHERE id = ?').get(d.location_id);
  const subj = d.subject_user_id && db.prepare('SELECT legal_name, employee_number FROM users WHERE id = ?').get(d.subject_user_id);
  const veh = d.vehicle_id && db.prepare('SELECT unit_number, name FROM vehicles WHERE id = ?').get(d.vehicle_id);
  const verifier = d.verified_by && db.prepare('SELECT legal_name FROM users WHERE id = ?').get(d.verified_by);
  const outstanding = acks.filter((x) => x.ack_status !== 'Acknowledged' && x.user_status !== 'deactivated').length;
  const active = d.status === 'active';
  res.page({
    title: d.title, wide: true,
    body: html`<p><a href="/admin/documents">← Document library</a></p>
    <div class="page-head"><div><div class="muted small">${d.number} · ${d.category} · version ${d.current_version}</div><h1>${d.title}</h1>
      <div>${expiryPill(expiryStatus(d))} ${reviewStatus(d) ? pill(reviewStatus(d), 'critical') : ''} ${d.is_regulatory ? pill('Regulatory') : ''}</div></div>
      <div class="btn-row">${active ? html`<a class="btn" href="/admin/documents/${d.id}/edit">Edit details</a><a class="btn btn-primary" href="#new-version">Upload new version</a>` : ''}
        <a class="btn" href="/admin/documents/${d.id}/download">Download all versions (ZIP)</a>
        ${active && d.requires_ack && outstanding ? html`<form method="post" action="/admin/documents/${d.id}/remind" class="inline">${csrfField(req)}<button class="btn" ${confirmAttr(`Remind ${outstanding} people to acknowledge?`)}>Send reminder (${outstanding})</button></form>` : ''}
        ${active ? html`<form method="post" action="/admin/documents/${d.id}/archive" class="inline">${csrfField(req)}<button class="btn btn-quiet" ${confirmAttr('Archive this document? It stays in the record and in reports.')}>Archive</button></form>` : ''}</div></div>
    <div class="cols">
      <section class="card"><h2>Details</h2><dl class="kv">
        <dt>Current file</dt><dd>${d.file_id ? html`<a href="/files/${d.file_id}" target="_blank" rel="noopener">${d.file_name}</a> <span class="muted small">${Math.round((d.file_size || 0) / 1024)} KB</span>` : d.body_text ? 'Written instructions' : ''}</dd>
        <dt>Effective</dt><dd>${fmtDate(d.effective_date)}</dd><dt>Published</dt><dd>${fmtDateTime(d.version_at)}</dd>
        <dt>Review date</dt><dd>${fmtDate(d.review_date)}</dd><dt>Expiration</dt><dd>${fmtDate(d.expiration_date) || 'None'}</dd>
        <dt>Reminders</dt><dd>${d.expiration_date ? `${d.reminder_days || req.app.locals.settings().default_reminder_days} days` : '—'}</dd>
        <dt>Renewal responsibility</dt><dd>${owner ? displayName(owner) : 'Document managers'}</dd>
        <dt>Assigned to</dt><dd>${svc.audienceText('document', d.id, d.audience_type)}</dd>
        <dt>Acknowledgment</dt><dd>${d.requires_ack ? `Required (version ${d.ack_version})${d.ack_due_days ? `, within ${d.ack_due_days} days` : ''}` : 'Not required'}</dd>
        ${d.issuing_org || d.reference_number || loc || subj || veh ? html`<dt>Issuing organization</dt><dd>${d.issuing_org || ''}</dd><dt>Reference number</dt><dd>${d.reference_number || ''}</dd>
          <dt>Applies to</dt><dd>${[loc && loc.name, subj && `${subj.legal_name}${empNo(subj.employee_number, ' (', ')')}`].filter(Boolean).join(' · ') || 'Company-wide'}${veh ? html` · <a href="/admin/fleet/${d.vehicle_id}">Unit ${veh.unit_number} ${veh.name}</a>` : ''}</dd>` : ''}
        ${d.is_regulatory ? html`<dt>Verification</dt><dd>${(VERIFY.find((x) => x[0] === d.verification_status) || [])[1]}${verifier ? ` by ${verifier.legal_name}, ${fmtDateTime(d.verified_at)}` : ''}</dd>` : ''}
      </dl>
      ${d.is_regulatory && active ? html`<form method="post" action="/admin/documents/${d.id}/verify" class="row-form">${csrfField(req)}
        <select name="verification_status" aria-label="Verification status">${options(VERIFY, d.verification_status)}</select>
        <input name="note" maxlength="300" placeholder="Verification note (required)" required aria-label="Verification note"><button class="btn">Record verification</button></form>
        <p class="small muted">Verified means someone checked the original document is authentic and current. It is not a statement of legal compliance.</p>` : ''}
      </section>
      ${active ? html`<form id="new-version" method="post" enctype="multipart/form-data" action="/admin/documents/${d.id}/version" class="card stack">${csrfField(req)}
        <h2>Publish a New Version</h2><p class="small muted">The current version is kept exactly as it is. Old acknowledgments stay tied to the version people actually read.</p>
        ${field('New file', html`<input type="file" name="files" accept="application/pdf,image/*,video/mp4,video/quicktime,.doc,.docx,.xls,.xlsx,.txt">`)}
        ${field('…or updated written instructions', html`<textarea data-rich name="body_text" rows="4" maxlength="50000">${d.file_id ? '' : d.body_text || ''}</textarea>`)}
        <div class="grid-2">${field('Effective date', html`<input type="date" name="effective_date">`)}${field('New expiration date (if renewed)', html`<input type="date" name="expiration_date">`)}</div>
        ${field('What changed? (required)', html`<input name="change_note" required maxlength="300">`)}
        ${d.requires_ack ? html`<label class="check"><input type="checkbox" name="reack" value="1" checked> Everyone must acknowledge the new version</label>` : ''}
        <button class="btn btn-primary" data-once>Publish version ${d.current_version + 1}</button></form>` : html`<section class="card"><p>This document is archived. It is kept for the record.</p></section>`}
    </div>
    <section class="card"><h2>Recipients ${recips.length ? html`<span class="muted small">(${recips.length})</span>` : ''}</h2>
      ${recips.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Employee</th><th>Viewed current version</th>${d.requires_ack ? html`<th>Acknowledgment</th>` : ''}</tr></thead><tbody>
      ${recips.map((u) => { const k = ackBy.get(u.id); return html`<tr><td>${displayName(u)} ${empNo(u.employee_number) ? html`<span class="muted small">${u.employee_number}</span>` : ''}${u.status === 'deactivated' ? html` <span class="pill muted">Former</span>` : ''}</td>
        <td>${u.viewed ? fmtDateTime(u.viewed) : html`<span class="muted">Not viewed</span>`}</td>${d.requires_ack ? html`<td>${k ? html`${statusPill(k.ack_status)} ${k.ack_current ? html`<span class="small muted">${fmtDateTime(k.ack_current)}</span>` : ''}` : ''}</td>` : ''}</tr>`; })}</tbody></table></div>`
        : empty('Not assigned to anyone. This is a management record.')}
      ${d.requires_ack ? html`<div class="btn-row"><a class="btn btn-sm" href="/reports/document-acks?document=${d.id}">Acknowledgment report</a><a class="btn btn-sm" href="/reports/document-acks/download?format=pdf&document=${d.id}">Download PDF</a></div>` : ''}
    </section>
    <section class="card"><h2>Version History</h2><div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Version</th><th>Published</th><th>By</th><th>File</th><th>SHA-256</th><th>Change note</th></tr></thead><tbody>
      ${versions.map((x) => html`<tr><td>v${x.version}</td><td>${fmtDateTime(x.created_at)}</td><td>${x.legal_name}</td><td>${x.file_id ? html`<a href="/files/${x.file_id}?download=1">${x.original_name}</a>` : 'Written instructions'}</td><td class="json">${x.sha256 ? x.sha256.slice(0, 16) + '…' : ''}</td><td>${x.change_note || ''}</td></tr>`)}</tbody></table></div></section>`,
  });
});

r.get('/admin/documents/:id/edit', manage, (req, res, next) => {
  let d; try { d = loadManaged(req, req.params.id); } catch (e) { return next(e); }
  if (d.status !== 'active') return next(new HttpError(400, 'Archived documents cannot be edited.'));
  const aud = req.app.locals.db.prepare('SELECT * FROM document_audience WHERE document_id = ?').all(d.id);
  res.page({ title: 'Edit Document', body: html`<h1>Edit ${d.number}</h1><p class="muted">To change the file or text itself, publish a new version instead. That keeps the original.</p>${docForm(req, d, aud)}` });
});
r.post('/admin/documents/:id/edit', manage, (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  let d; let f; let aud;
  try { d = loadManaged(req, req.params.id); ({ f, aud } = readDoc(req)); } catch (e) { return next(e); }
  if (d.status !== 'active') return next(new HttpError(400, 'Archived documents cannot be edited.'));
  if (d.requires_ack && !f.requires_ack && db.prepare('SELECT COUNT(*) c FROM document_acks WHERE document_id = ?').get(d.id).c) f.requires_ack = 1;
  const { diff } = require('../audit');
  const ch = diff(d, f, [...DOC_FIELDS, 'is_regulatory']);
  db.transaction(() => {
    db.prepare(`UPDATE documents SET ${DOC_FIELDS.map((k) => `${k} = ?`).join(', ')}, is_regulatory = ?, updated_at = ? WHERE id = ?`).run(...DOC_FIELDS.map((k) => f[k]), f.is_regulatory, nowIso(), d.id);
    svc.saveAudience('document', d.id, aud.type, aud.refs);
    if (f.expiration_date) require('../compliance').noteRenewal(db, { entity_type: 'document', entity_id: d.id, kind: 'expiration', label: `${d.number} ${f.title}`, old_due: d.expiration_date, new_due: f.expiration_date, by: req.user.id, note: str(req.body.reason, 300) || 'Expiration date updated' });
  })();
  const added = syncRecipients(req.app, d.id);
  if (added.length) svc.notify(added, { kind: 'document', title: `New document: ${f.title}`, body: f.requires_ack ? 'Please read and acknowledge it.' : null, link: `/documents/${d.id}` });
  audit.log(req, 'document.updated', { entityType: 'document', entityId: d.id, before: ch.before, after: { ...ch.after, recipients_added: added.length }, reason: str(req.body.reason, 300) || null });
  const annual = syncAnnualInspection(req, { ...f, number: d.number });
  res.flash('ok', `Details saved.${annual || ''}`);
  res.redirect(`/admin/documents/${d.id}`);
});

r.post('/admin/documents/:id/version', manage, (req, res, next) => {
  const { db, audit, svc, saveUploads } = req.app.locals;
  let d; try { d = loadManaged(req, req.params.id); } catch (e) { return next(e); }
  if (d.status !== 'active') return next(new HttpError(400, 'Archived documents cannot be revised.'));
  const note = str(req.body.change_note, 300); const bodyText = str(req.body.body_text, 50000) || null;
  if (!note) return next(new HttpError(400, 'Describe what changed.'));
  if (!(req.files || []).length && !bodyText) return next(new HttpError(400, 'Upload a file or enter the updated text.'));
  const eff = str(req.body.effective_date, 10); const exp = str(req.body.expiration_date, 10);
  if ((eff && !isYmd(eff)) || (exp && !isYmd(exp))) return next(new HttpError(400, 'Dates are not valid.'));
  req.files = (req.files || []).slice(0, 1);
  const [fileId] = saveUploads(req, 'document_version', 'document', d.id);
  const v = d.current_version + 1; const now = nowIso();
  const reack = d.requires_ack && req.body.reack;
  db.transaction(() => {
    db.prepare('INSERT INTO document_versions (document_id, version, file_id, body_text, effective_date, change_note, uploaded_by, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(d.id, v, fileId || null, bodyText, eff || null, note, req.user.id, now);
    db.prepare(`UPDATE documents SET current_version = ?, ack_version = ?, effective_date = COALESCE(?, effective_date), expiration_date = COALESCE(?, expiration_date),
      verification_status = CASE WHEN is_regulatory = 1 THEN 'pending' ELSE verification_status END, verified_by = CASE WHEN is_regulatory = 1 THEN NULL ELSE verified_by END,
      verified_at = CASE WHEN is_regulatory = 1 THEN NULL ELSE verified_at END, updated_at = ? WHERE id = ?`)
      .run(v, reack ? v : d.ack_version, eff || null, exp || null, now, d.id);
    if (exp) require('../compliance').noteRenewal(db, { entity_type: 'document', entity_id: d.id, kind: 'expiration', label: `${d.number} ${d.title}`, old_due: d.expiration_date, new_due: exp, by: req.user.id, note: `Version ${v}: ${note}` });
  })();
  audit.log(req, 'document.revised', { entityType: 'document', entityId: d.id, before: { version: d.current_version, expiration_date: d.expiration_date }, after: { version: v, reack: !!reack, expiration_date: exp || d.expiration_date }, reason: note });
  const ids = db.prepare('SELECT user_id FROM document_recipients WHERE document_id = ?').all(d.id).map((x) => x.user_id);
  if (ids.length) svc.notify(ids, { kind: 'document', title: `Updated: ${d.title}`, body: reack ? 'Please review and acknowledge the new version.' : note, link: `/documents/${d.id}` });
  const annual = syncAnnualInspection(req, { category: d.category, vehicle_id: d.vehicle_id, expiration_date: exp || d.expiration_date, number: d.number, title: d.title });
  res.flash('ok', `Version ${v} published. Version ${d.current_version} is preserved.${annual || ''}`);
  res.redirect(`/admin/documents/${d.id}`);
});

r.post('/admin/documents/:id/verify', manage, (req, res, next) => {
  const { db, audit } = req.app.locals;
  let d; try { d = loadManaged(req, req.params.id); } catch (e) { return next(e); }
  const st = VERIFY.some((x) => x[0] === req.body.verification_status) ? req.body.verification_status : null;
  const note = str(req.body.note, 300);
  if (!st || !note) return next(new HttpError(400, 'Choose a status and add a note.'));
  db.prepare('UPDATE documents SET verification_status = ?, verified_by = ?, verified_at = ?, updated_at = ? WHERE id = ?').run(st, st === 'pending' ? null : req.user.id, st === 'pending' ? null : nowIso(), nowIso(), d.id);
  audit.log(req, 'document.verification_changed', { entityType: 'document', entityId: d.id, before: { verification_status: d.verification_status }, after: { verification_status: st, version: d.current_version }, reason: note });
  res.flash('ok', 'Verification recorded.');
  res.redirect(`/admin/documents/${d.id}`);
});

r.post('/admin/documents/:id/archive', manage, (req, res, next) => {
  const { db, audit } = req.app.locals;
  let d; try { d = loadManaged(req, req.params.id); } catch (e) { return next(e); }
  db.prepare("UPDATE documents SET status = 'archived', archived_at = ?, updated_at = ? WHERE id = ?").run(nowIso(), nowIso(), d.id);
  audit.log(req, 'document.archived', { entityType: 'document', entityId: d.id, before: { status: d.status }, after: { status: 'archived' } });
  res.flash('ok', 'Archived. Every version and acknowledgment is kept.');
  res.redirect(`/admin/documents/${d.id}`);
});

r.post('/admin/documents/:id/remind', manage, (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  let d; try { d = loadManaged(req, req.params.id); } catch (e) { return next(e); }
  const ids = docAckRows(db, { document: d.id }).filter((x) => x.ack_status !== 'Acknowledged' && x.user_status !== 'deactivated').map((x) => x.user_id);
  if (ids.length) svc.notify(ids, { kind: 'reminder', title: `Reminder: please acknowledge “${d.title}”`, link: `/documents/${d.id}` });
  audit.log(req, 'document.reminder_sent', { entityType: 'document', entityId: d.id, after: { recipients: ids.length } });
  res.flash('ok', `Reminder sent to ${ids.length} ${ids.length === 1 ? 'person' : 'people'}.`);
  res.redirect(`/admin/documents/${d.id}`);
});

// ---------- Bulk download: original filenames in clearly labeled folders ----------
async function zipDocuments(req, res, docs, { allVersions, label }) {
  const { db, uploadDir, audit, svc } = req.app.locals;
  const number = svc.nextNumber('report_runs', `DOCS-${pacificToday().replace(/-/g, '')}-`, 3);
  const safe = (s) => String(s).replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 90);
  const entries = []; const failures = [];
  for (const d of docs) {
    const vs = db.prepare(`SELECT v.*, f.stored_name, f.original_name, f.sha256 FROM document_versions v LEFT JOIN files f ON f.id = v.file_id WHERE v.document_id = ? ${allVersions ? '' : 'AND v.version = ?'} ORDER BY v.version`)
      .all(...(allVersions ? [d.id] : [d.id, d.current_version]));
    for (const v of vs) {
      const folder = `${safe(d.category)}/${d.number} ${safe(d.title)}${d.status === 'archived' ? ' (ARCHIVED)' : ''}`;
      const prefix = `v${v.version}${v.version === d.current_version ? ' (current)' : ''} - `;
      if (v.stored_name) {
        const full = path.join(uploadDir, path.basename(v.stored_name));
        if (fs.existsSync(full)) entries.push({ name: `${folder}/${prefix}${safe(v.original_name)}`, file: full, sha: v.sha256, doc: d, v });
        else failures.push(`${d.number} v${v.version}: file "${v.original_name}" is missing from storage`);
      }
      if (v.body_text) entries.push({ name: `${folder}/${prefix}written-instructions.txt`, text: v.body_text, doc: d, v });
    }
  }
  db.prepare('INSERT INTO report_runs (number, report_key, title, format, filters_json, row_count, generated_by, generated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(number, 'document-bundle', `Document download: ${label}`, 'zip', JSON.stringify({ label, allVersions }), entries.length, req.user.id, nowIso());
  audit.log(req, 'document.bulk_download', { entityType: 'report', entityId: number, after: { label, documents: docs.length, files: entries.length, failures: failures.length } });
  res.set('Cache-Control', 'private, no-store');
  res.attachment(`BackBreakersNW_Documents_${safe(label).replace(/\s/g, '_')}_${number}.zip`);
  const zip = new ZipArchive({ zlib: { level: 6 } });
  zip.on('error', (e) => res.destroy(e));
  zip.pipe(res);
  const index = ['document_id,title,category,version,current,published,effective_date,expiration_date,file_in_zip,original_sha256,change_note'];
  const q = (x) => `"${String(x ?? '').replace(/"/g, '""')}"`;
  for (const e of entries) {
    if (e.file) zip.file(e.file, { name: e.name }); else zip.append(e.text, { name: e.name });
    index.push([e.doc.number, e.doc.title, e.doc.category, e.v.version, e.v.version === e.doc.current_version ? 'yes' : 'no', fmtDateTime(e.v.created_at), e.v.effective_date || '', e.doc.expiration_date || '', e.name, e.sha || '', e.v.change_note || ''].map(q).join(','));
  }
  zip.append(index.join('\r\n'), { name: '00_Document_Index.csv' });
  zip.append(`${req.app.locals.settings().company_name}\nDocument download ${number}: ${label}\nGenerated ${fmtDateTime(nowIso())} by ${displayName(req.user)}\nFiles: ${entries.length}\n${failures.length ? `\nEXPORT FAILURES (not silently omitted):\n- ${failures.join('\n- ')}\n` : ''}\nOriginal filenames are preserved after the version prefix. 00_Document_Index.csv lists the SHA-256 checksum recorded when each file was uploaded.\n`, { name: '00_README.txt' });
  await zip.finalize();
}

r.get('/admin/documents/download', manage, async (req, res, next) => {
  const { db } = req.app.locals;
  const cats = visibleCats(req.user);
  const cat = cats.includes(req.query.category) ? req.query.category : null;
  const lib = req.query.library;
  const w = [`category IN (${cats.map(() => '?').join(',') || "''"})`]; const p = [...cats];
  if (cat) { w.push('category = ?'); p.push(cat); }
  if (lib === 'regulatory' || lib === 'company') { w.push('is_regulatory = ?'); p.push(lib === 'regulatory' ? 1 : 0); }
  if (req.query.archived !== '1') w.push("status = 'active'");
  const docs = db.prepare(`SELECT * FROM documents WHERE ${w.join(' AND ')} ORDER BY category, title`).all(...p);
  try { await zipDocuments(req, res, docs, { allVersions: req.query.versions === 'all', label: cat || (lib === 'regulatory' ? 'Regulatory library' : 'All documents') }); } catch (e) { next(e); }
});
r.get('/admin/documents/:id/download', manage, async (req, res, next) => {
  let d; try { d = loadManaged(req, req.params.id); } catch (e) { return next(e); }
  try { await zipDocuments(req, res, [d], { allVersions: true, label: d.number }); } catch (e) { next(e); }
});

module.exports = r;
Object.assign(module.exports, { CATEGORIES, REGULATORY, expiryStatus, reviewStatus, docAckRows, syncAllRecipients, canManageDoc, daysUntil, isRecipient });
