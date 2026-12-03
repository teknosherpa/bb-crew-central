'use strict';
const express = require('express');
const { html, raw, esc, str, nowIso, fmtDate, fmtDateTime, isYmd, pacificToday, displayName, randomToken, toArray, HttpError } = require('../util');
const { empNo } = require('../util');
const { csrfField, options, field, statusPill, empty, confirmAttr, pill, audienceFields, readAudience } = require('../ui');
const { createRequest, canSeeRequest } = require('./requests');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const manage = (req, res, next) => req.app.locals.auth.requirePerm('forms.manage')(req, res, next);

const TYPES = [
  ['short_text', 'Short answer'], ['long_text', 'Paragraph'], ['yes_no', 'Yes / No'], ['multiple_choice', 'Multiple choice (pick one)'],
  ['dropdown', 'Dropdown'], ['checkboxes', 'Checkboxes (pick any)'], ['number', 'Number'], ['date', 'Date'], ['time', 'Time'],
  ['photo', 'Photo upload'], ['video', 'Video upload'], ['document', 'Document upload'], ['acknowledgment', 'Acknowledgment checkbox'],
  ['signature', 'Typed-name signature'], ['employee', 'Employee'], ['location', 'Location'], ['job_ref', 'Job reference (SmartMoving job #)'],
  ['instructions', 'Instructions text (no answer)'],
];
const TYPE_LABEL = Object.fromEntries(TYPES);
const CHOICE = new Set(['multiple_choice', 'dropdown', 'checkboxes']);
const FILE = { photo: 'image/*', video: 'video/mp4,video/quicktime', document: 'application/pdf,image/*,.doc,.docx,.xls,.xlsx,.txt' };
const AMENDABLE = new Set(['short_text', 'long_text', 'yes_no', 'multiple_choice', 'dropdown', 'checkboxes', 'number', 'date', 'time', 'job_ref', 'employee', 'location']);
const RECURRENCE = [['none', 'One-time / as needed'], ['daily', 'Daily'], ['weekly', 'Weekly'], ['monthly', 'Monthly']];
const FORM_CATEGORIES = ['Safety', 'Vehicle', 'Equipment', 'Incident', 'Time Off', 'Human Resources', 'Training', 'Operations', 'Customer', 'Other'];
const APPROVAL_LABEL = { not_required: 'No approval needed', pending: 'Pending approval', approved: 'Approved', denied: 'Denied' };

// ---------- Periods for recurring forms (Pacific dates) ----------
function mondayOf(ymd) {
  const d = new Date(`${ymd}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}
function periodKey(ymd, rec) {
  if (rec === 'daily') return ymd;
  if (rec === 'weekly') return `week of ${mondayOf(ymd)}`;
  if (rec === 'monthly') return ymd.slice(0, 7);
  return null;
}
function periodsBetween(from, to, rec) {
  const out = []; const seen = new Set();
  for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`) && out.length < 400; d.setUTCDate(d.getUTCDate() + 1)) {
    const k = periodKey(d.toISOString().slice(0, 10), rec);
    if (k && !seen.has(k)) { seen.add(k); out.push(k); }
  }
  return out;
}

// ---------- Schema helpers ----------
const parse = (j) => { try { const o = JSON.parse(j); return Array.isArray(o.fields) ? o : { fields: [] }; } catch { return { fields: [] }; } };
const answerable = (f) => f.type !== 'instructions';
function visible(f, answers) {
  if (!f.show_if || !f.show_if.field) return true;
  const v = answers[f.show_if.field];
  const want = String(f.show_if.equals || '').toLowerCase();
  return Array.isArray(v) ? v.some((x) => String(x).toLowerCase() === want) : String(v ?? '').toLowerCase() === want;
}
function getForm(db, id) { return db.prepare('SELECT * FROM forms WHERE id = ?').get(Number(id)); }
function currentSchema(db, form) {
  const v = db.prepare('SELECT * FROM form_versions WHERE form_id = ? AND version = ?').get(form.id, form.current_version);
  return v ? { ...parse(v.schema_json), version: v.version, title: v.title } : null;
}
function inAudience(svc, formId, userId) { return svc.resolveAudience(formId, 'form').includes(userId); }

// Answers as they stand after amendments
function effectiveAnswers(db, sub) {
  const a = JSON.parse(sub.answers_json);
  for (const am of db.prepare('SELECT changes_json FROM form_amendments WHERE submission_id = ? ORDER BY id').all(sub.id)) {
    for (const ch of JSON.parse(am.changes_json)) a[ch.field] = ch.after;
  }
  return a;
}
function answerText(f, v, fileNames = {}) {
  if (v === undefined || v === null || v === '') return '';
  if (f.type === 'acknowledgment') return v ? 'Acknowledged' : '';
  if (FILE[f.type]) return toArray(v).map((id) => fileNames[id] || `File #${id}`).join('; ');
  return Array.isArray(v) ? v.join('; ') : String(v);
}

// ================= Employee: forms and checklists =================
function myForms(req) {
  const { db, svc } = req.app.locals;
  const today = pacificToday();
  return db.prepare("SELECT * FROM forms WHERE status = 'active' ORDER BY category, title").all()
    .filter((f) => inAudience(svc, f.id, req.user.id))
    .map((f) => {
      const pk = periodKey(today, f.recurrence);
      f.doneThisPeriod = pk ? !!db.prepare('SELECT 1 FROM form_submissions WHERE form_id = ? AND user_id = ? AND period_key = ?').get(f.id, req.user.id, pk) : null;
      return f;
    });
}

r.get('/forms', login, (req, res) => {
  const { db } = req.app.locals;
  const forms = myForms(req);
  const due = forms.filter((f) => f.doneThisPeriod === false);
  const mine = db.prepare(`SELECT s.*, f.title FROM form_submissions s JOIN forms f ON f.id = s.form_id WHERE s.user_id = ? ORDER BY s.id DESC LIMIT 30`).all(req.user.id);
  const recLabel = { daily: 'today', weekly: 'this week', monthly: 'this month' };
  res.page({
    title: 'Forms and Checklists',
    body: html`<div class="page-head"><h1>Forms and Checklists</h1>${req.user.permissions.has('forms.manage') ? html`<a class="btn" href="/admin/forms">Manage forms</a>` : ''}</div>
    ${due.length ? html`<section class="card"><h2>Due ${due.length === 1 ? '' : ''}<span class="count">${due.length}</span></h2><div class="stack-sm">${due.map((f) => html`<a class="ann-card prio-important" href="/forms/${f.id}"><div class="ann-title">${f.title}</div><div class="muted small">Not yet submitted ${recLabel[f.recurrence]}</div></a>`)}</div></section>` : ''}
    <section class="card"><h2>Available Forms</h2>${forms.length ? html`<ul class="plain">${forms.map((f) => html`<li><a href="/forms/${f.id}"><b>${f.title}</b></a>
      ${f.recurrence !== 'none' ? html` <span class="pill">${RECURRENCE.find((x) => x[0] === f.recurrence)[1]}</span>` : ''}${f.doneThisPeriod ? html` <span class="pill ok">Done ${recLabel[f.recurrence]}</span>` : ''}
      ${f.requires_approval ? html` <span class="pill">Needs approval</span>` : ''}${f.description ? html`<div class="small muted">${f.description}</div>` : ''}</li>`)}</ul>` : empty('No forms have been assigned to you yet.')}</section>
    <section class="card"><h2>My Recent Submissions</h2>${mine.length ? html`<ul class="plain">${mine.map((s) => html`<li><a href="/forms/submissions/${s.id}">${s.title}</a> <span class="muted small">${s.number} · ${fmtDateTime(s.submitted_at)}</span> ${s.approval_status !== 'not_required' ? statusPill(APPROVAL_LABEL[s.approval_status]) : ''}</li>`)}</ul>` : empty('Nothing submitted yet.')}</section>`,
  });
});

const showAttr = (f) => raw(`data-show-field="a_${esc(f.show_if.field)}" data-show-value="${esc(f.show_if.equals)}"`);
function renderField(req, f, schema) {
  const { db } = req.app.locals;
  const n = `a_${f.id}`;
  const cond = f.show_if && f.show_if.field;
  const req1 = f.required && !cond ? raw(' required') : '';
  const label = html`${f.label}${f.required ? html` <span class="req" aria-hidden="true">*</span>` : ''}`;
  let input;
  switch (f.type) {
    case 'instructions': return html`<div class="ff instructions" ${cond ? showAttr(f) : ''}><h3>${f.label}</h3>${f.help ? html`<p>${f.help}</p>` : ''}</div>`;
    case 'short_text': input = html`<input name="${n}" maxlength="500"${req1}>`; break;
    case 'job_ref': input = html`<input name="${n}" maxlength="60" placeholder="SmartMoving job number"${req1}>`; break;
    case 'long_text': input = html`<textarea name="${n}" rows="4" maxlength="5000"${req1}></textarea>`; break;
    case 'number': input = html`<input type="number" step="any" name="${n}" inputmode="decimal"${req1}>`; break;
    case 'date': input = html`<input type="date" name="${n}"${req1}>`; break;
    case 'time': input = html`<input type="time" name="${n}"${req1}>`; break;
    case 'yes_no': input = html`<div class="choice-row">${['Yes', 'No'].map((o) => html`<label class="check big"><input type="radio" name="${n}" value="${o}"${req1}> ${o}</label>`)}</div>`; break;
    case 'multiple_choice': input = html`<div class="stack-sm">${(f.options || []).map((o) => html`<label class="check big"><input type="radio" name="${n}" value="${o}"${req1}> ${o}</label>`)}</div>`; break;
    case 'checkboxes': input = html`<div class="stack-sm">${(f.options || []).map((o) => html`<label class="check big"><input type="checkbox" name="${n}" value="${o}"> ${o}</label>`)}</div>`; break;
    case 'dropdown': input = html`<select name="${n}"${req1}>${options(f.options || [], null, { blank: 'Choose…' })}</select>`; break;
    case 'acknowledgment': input = html`<label class="check big"><input type="checkbox" name="${n}" value="1"${req1}> ${f.ack_text || 'I acknowledge and agree.'}</label>`; break;
    case 'signature': input = html`<input name="${n}" maxlength="120" autocomplete="name" placeholder="Type your full legal name"${req1}><div class="small muted">Typing your name here is your signature on this form.</div>`; break;
    case 'employee': input = html`<select name="${n}"${req1}>${options(db.prepare("SELECT legal_name, preferred_name, employee_number FROM users WHERE status = 'active' ORDER BY legal_name").all().map((u) => `${displayName(u)}${empNo(u.employee_number, ' (', ')')}`), null, { blank: 'Choose…' })}</select>`; break;
    case 'location': input = html`<select name="${n}"${req1}>${options(db.prepare("SELECT name FROM locations WHERE status = 'active' ORDER BY name").all().map((l) => l.name), null, { blank: 'Choose…' })}</select>`; break;
    default: input = html`<input type="file" name="file_${f.id}" accept="${FILE[f.type]}" ${f.type === 'photo' ? raw('capture="environment"') : ''} ${f.multiple ? raw('multiple') : ''}${req1}>`;
  }
  return html`<div class="ff field" ${cond ? showAttr(f) : ''}>
    ${['yes_no', 'multiple_choice', 'checkboxes', 'acknowledgment'].includes(f.type) ? html`<fieldset class="plain"><legend class="lbl">${label}</legend>${input}</fieldset>` : html`<label><span class="lbl">${label}</span>${input}</label>`}
    ${f.help ? html`<div class="small muted">${f.help}</div>` : ''}</div>`;
}

r.get('/forms/:id', login, (req, res, next) => {
  const { db, svc } = req.app.locals;
  const form = getForm(db, req.params.id);
  const canManage = req.user.permissions.has('forms.manage');
  if (!form || (!canManage && (form.status !== 'active' || !inAudience(svc, form.id, req.user.id)))) return next(new HttpError(404, 'Form not found.'));
  const schema = currentSchema(db, form);
  if (!schema) return next(new HttpError(404, 'This form has not been published yet.'));
  const preview = form.status !== 'active' || !inAudience(svc, form.id, req.user.id);
  res.page({
    title: form.title,
    body: html`<p><a href="/forms">← Forms</a>${canManage ? html` · <a href="/admin/forms/${form.id}">Manage</a>` : ''}</p>
    ${preview ? html`<div class="banner warn">Preview only. You are not assigned this form${form.status !== 'active' ? ' and it is not active' : ''}, so it cannot be submitted here.</div>` : ''}
    <form method="post" enctype="multipart/form-data" action="/forms/${form.id}" class="card stack form-fill" data-autosave="form-${form.id}-v${schema.version}">${csrfField(req)}
      <input type="hidden" name="client_token" value="${randomToken(18)}"><input type="hidden" name="version" value="${schema.version}">
      <div class="muted small">${form.number} · version ${schema.version}</div><h1>${schema.title}</h1>${form.description ? html`<p>${form.description}</p>` : ''}
      ${form.recurrence !== 'none' ? field('Date this is for', html`<input type="date" name="event_date" value="${pacificToday()}" max="${pacificToday()}" required>`) : ''}
      ${schema.fields.map((f) => renderField(req, f, schema))}
      ${form.requires_approval ? html`<p class="small muted">After you submit, this goes to management for approval. You'll be notified of the decision.</p>` : ''}
      <p class="small muted">Your answers are saved on this device as you type, in case you lose signal. Photos and files must be re-attached.</p>
      ${preview ? '' : html`<button class="btn btn-primary btn-lg" data-once>Submit</button>`}
    </form>`,
  });
});

r.post('/forms/:id', login, (req, res, next) => {
  const { db, svc, audit, saveUploads } = req.app.locals;
  const form = getForm(db, req.params.id);
  if (!form || form.status !== 'active' || !inAudience(svc, form.id, req.user.id)) return next(new HttpError(404, 'Form not found.'));
  const token = str(req.body.client_token, 40);
  const dup = token && db.prepare('SELECT id FROM form_submissions WHERE client_token = ?').get(token);
  if (dup) { res.flash('ok', 'This was already submitted. Here is your copy.'); return res.redirect(`/forms/submissions/${dup.id}?done=1`); }
  const schema = currentSchema(db, form);
  if (Number(req.body.version) !== schema.version) { res.flash('error', 'This form was updated while you were filling it in. Please check the questions and submit again.'); return res.redirect(`/forms/${form.id}`); }
  const answers = {}; const errors = [];
  const files = req.files || [];
  for (const f of schema.fields.filter(answerable)) {
    const v = req.body[`a_${f.id}`];
    if (FILE[f.type]) { answers[f.id] = files.filter((x) => x.fieldname === `file_${f.id}`).length ? '__pending__' : ''; continue; }
    if (f.type === 'checkboxes') answers[f.id] = toArray(v).map((x) => str(x, 200)).filter((x) => (f.options || []).includes(x));
    else if (f.type === 'acknowledgment') answers[f.id] = v ? true : '';
    else answers[f.id] = str(Array.isArray(v) ? v[0] : v, f.type === 'long_text' ? 5000 : 500);
  }
  for (const f of schema.fields.filter(answerable)) {
    if (!visible(f, answers)) { delete answers[f.id]; continue; }
    const v = answers[f.id];
    const emptyV = v === '' || v === undefined || (Array.isArray(v) && !v.length);
    if (f.required && emptyV) { errors.push(`“${f.label}” is required.`); continue; }
    if (emptyV) continue;
    if (f.type === 'number' && !Number.isFinite(Number(v))) errors.push(`“${f.label}” must be a number.`);
    if (f.type === 'date' && !isYmd(v)) errors.push(`“${f.label}” must be a date.`);
    if (f.type === 'time' && !/^\d{2}:\d{2}$/.test(v)) errors.push(`“${f.label}” must be a time.`);
    if (['multiple_choice', 'dropdown'].includes(f.type) && !(f.options || []).includes(v)) errors.push(`Choose one of the listed options for “${f.label}”.`);
    if (f.type === 'yes_no' && !['Yes', 'No'].includes(v)) errors.push(`Answer yes or no for “${f.label}”.`);
  }
  let eventDate = null;
  if (form.recurrence !== 'none') {
    eventDate = str(req.body.event_date, 10);
    if (!isYmd(eventDate) || eventDate > pacificToday()) errors.push('Choose the date this is for (today or earlier).');
  }
  if (errors.length) {
    files.forEach((x) => { try { require('fs').unlinkSync(x.path); } catch { /* ignore */ } });
    res.flash('error', errors.join(' '));
    return res.redirect(`/forms/${form.id}`);
  }
  const loc = req.user.primary_location_id || null;
  const now = nowIso();
  let subId;
  try {
    subId = db.transaction(() => Number(db.prepare(`INSERT INTO form_submissions (number, form_id, form_version, user_id, location_id, answers_json, event_date, period_key, client_token, submitted_at, approval_status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(svc.nextNumber('form_submissions', 'SUB-', 5), form.id, schema.version, req.user.id, loc, '{}', eventDate,
      eventDate ? periodKey(eventDate, form.recurrence) : null, token || null, now, form.requires_approval ? 'pending' : 'not_required').lastInsertRowid))();
  } catch (e) {
    if (/UNIQUE/.test(e.message) && token) { const d = db.prepare('SELECT id FROM form_submissions WHERE client_token = ?').get(token); if (d) return res.redirect(`/forms/submissions/${d.id}?done=1`); }
    return next(e);
  }
  // Attach uploads per field (files are checksummed and private)
  for (const f of schema.fields.filter((x) => FILE[x.type] && answers[x.id] === '__pending__')) {
    req.files = files.filter((x) => x.fieldname === `file_${f.id}`);
    answers[f.id] = saveUploads(req, 'form_upload', 'form_submission', subId);
  }
  req.files = files;
  // answers_json is written once here; the immutability trigger only fires once a real answer set exists (see db.js).
  db.prepare("UPDATE form_submissions SET answers_json = ? WHERE id = ? AND answers_json = '{}'").run(JSON.stringify(answers), subId);
  audit.log(req, 'form.submitted', { entityType: 'form_submission', entityId: subId, after: { form: form.number, version: schema.version, period: eventDate ? periodKey(eventDate, form.recurrence) : null } });
  if (form.requires_approval) {
    const reqId = createRequest(req, { category: `Form: ${form.category || 'General'}`, title: `${form.title} from ${displayName(req.user)}`, sourceType: 'form_submission', sourceId: subId, locationId: loc });
    db.prepare('UPDATE form_submissions SET request_id = ? WHERE id = ?').run(reqId, subId);
  }
  res.flash('ok', form.requires_approval ? 'Submitted. It has been sent for approval.' : 'Submitted. Thank you.');
  res.redirect(`/forms/submissions/${subId}?done=1`);
});

// ---------- Viewing a submission ----------
function loadSubmission(req, id) {
  const { db } = req.app.locals;
  const s = db.prepare(`SELECT s.*, f.title form_title, f.number form_number, f.recurrence, u.legal_name, u.preferred_name, u.employee_number, l.name location_name
    FROM form_submissions s JOIN forms f ON f.id = s.form_id JOIN users u ON u.id = s.user_id LEFT JOIN locations l ON l.id = s.location_id WHERE s.id = ?`).get(Number(id));
  if (!s) throw new HttpError(404, 'Submission not found.');
  const own = s.user_id === req.user.id;
  const mgr = req.user.permissions.has('forms.manage');
  const reviewer = s.request_id && canSeeRequest(req, db.prepare('SELECT * FROM requests WHERE id = ?').get(s.request_id));
  if (!own && !mgr && !reviewer) throw new HttpError(404, 'Submission not found.');
  s.canAmend = own || mgr;
  return s;
}
function submissionView(db, s) {
  const v = db.prepare('SELECT * FROM form_versions WHERE form_id = ? AND version = ?').get(s.form_id, s.form_version);
  const schema = parse(v.schema_json);
  const original = JSON.parse(s.answers_json);
  const current = effectiveAnswers(db, s);
  const ids = Object.values(original).flatMap((x) => (Array.isArray(x) && x.every(Number.isInteger) ? x : []));
  const fileNames = {};
  if (ids.length) for (const f of db.prepare(`SELECT id, original_name FROM files WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids)) fileNames[f.id] = f.original_name;
  return { schema, original, current, fileNames, versionTitle: v.title };
}

r.get('/forms/submissions/:sid', login, (req, res, next) => {
  const { db } = req.app.locals;
  let s; try { s = loadSubmission(req, req.params.sid); } catch (e) { return next(e); }
  const { schema, original, current, fileNames, versionTitle } = submissionView(db, s);
  const amends = db.prepare('SELECT a.*, u.legal_name FROM form_amendments a JOIN users u ON u.id = a.amended_by WHERE submission_id = ? ORDER BY a.id').all(s.id);
  const amendable = schema.fields.filter((f) => AMENDABLE.has(f.type) && visible(f, current));
  res.page({
    title: s.number,
    body: html`<p><a href="/forms">← Forms</a>${req.user.permissions.has('forms.manage') ? html` · <a href="/admin/forms/${s.form_id}/submissions">All submissions</a>` : ''}${s.request_id ? html` · <a href="/requests/${s.request_id}">Approval request</a>` : ''}</p>
    ${req.query.done ? html`<div data-clear-draft="form-${s.form_id}-v${s.form_version}"></div>` : ''}
    <article class="card"><div class="muted small">${s.number} · ${s.form_number} version ${s.form_version}</div><h1>${versionTitle}</h1>
      <dl class="kv"><dt>Submitted by</dt><dd>${displayName(s)}${empNo(s.employee_number, ' (', ')')}</dd><dt>Submitted</dt><dd>${fmtDateTime(s.submitted_at)}</dd>
        ${s.event_date ? html`<dt>For date</dt><dd>${fmtDate(s.event_date)}</dd>` : ''}<dt>Location</dt><dd>${s.location_name || ''}</dd>
        ${s.approval_status !== 'not_required' ? html`<dt>Approval</dt><dd>${statusPill(APPROVAL_LABEL[s.approval_status])}</dd>` : ''}</dl>
      <div class="tbl-wrap"><table class="tbl"><tbody>${schema.fields.filter(answerable).filter((f) => f.id in original || f.id in current).map((f) => {
        const o = answerText(f, original[f.id], fileNames); const c = answerText(f, current[f.id], fileNames);
        return html`<tr><th style="width:40%">${f.label}</th><td>${FILE[f.type] ? toArray(original[f.id]).map((id) => html`<a href="/files/${id}" target="_blank" rel="noopener">${fileNames[id] || 'File'}</a> `) : c}
          ${o !== c ? html`<div class="small muted">Originally: ${o || '(blank)'}</div>` : ''}</td></tr>`;
      })}</tbody></table></div></article>
    ${amends.length ? html`<section class="card"><h2>Amendments</h2><p class="small muted">The original answers are preserved. Each change below is recorded separately.</p><ul class="plain">${amends.map((a) => html`<li><b>${fmtDateTime(a.amended_at)}</b> by ${a.legal_name}: ${a.reason}
      <ul>${JSON.parse(a.changes_json).map((ch) => html`<li>${ch.label}: “${Array.isArray(ch.before) ? ch.before.join('; ') : ch.before ?? ''}” → “${Array.isArray(ch.after) ? ch.after.join('; ') : ch.after}”</li>`)}</ul></li>`)}</ul></section>` : ''}
    ${s.canAmend && amendable.length ? html`<details class="card"><summary><b>Correct an answer</b></summary>
      <form method="post" action="/forms/submissions/${s.id}/amend" class="stack">${csrfField(req)}<p class="small muted">The original stays on record. Your correction and reason are added as an amendment.</p>
      ${field('Which question?', html`<select name="field" required>${options(amendable.map((f) => [f.id, f.label]), null, { blank: 'Choose…' })}</select>`)}
      ${field('Corrected answer', html`<input name="value" maxlength="2000" required>`, 'For checkboxes, separate choices with a semicolon.')}
      ${field('Reason for correction', html`<input name="reason" maxlength="300" required>`)}<button class="btn" data-once>Record correction</button></form></details>` : ''}`,
  });
});

r.post('/forms/submissions/:sid/amend', login, (req, res, next) => {
  const { db, audit } = req.app.locals;
  let s; try { s = loadSubmission(req, req.params.sid); } catch (e) { return next(e); }
  if (!s.canAmend) return next(new HttpError(403, 'You cannot correct this submission.'));
  const { schema, current } = submissionView(db, s);
  const f = schema.fields.find((x) => x.id === req.body.field && AMENDABLE.has(x.type));
  const reason = str(req.body.reason, 300); let value = str(req.body.value, 2000);
  if (!f || !reason || !value) return next(new HttpError(400, 'Choose a question, the corrected answer, and a reason.'));
  if (f.type === 'checkboxes') { value = value.split(';').map((x) => x.trim()).filter(Boolean); if (value.some((x) => !(f.options || []).includes(x))) return next(new HttpError(400, `Choose from: ${(f.options || []).join('; ')}`)); }
  if (['multiple_choice', 'dropdown'].includes(f.type) && !(f.options || []).includes(value)) return next(new HttpError(400, `Choose from: ${(f.options || []).join('; ')}`));
  if (f.type === 'yes_no' && !['Yes', 'No'].includes(value)) return next(new HttpError(400, 'Answer Yes or No.'));
  if (f.type === 'number' && !Number.isFinite(Number(value))) return next(new HttpError(400, 'Enter a number.'));
  if (f.type === 'date' && !isYmd(value)) return next(new HttpError(400, 'Enter a date as YYYY-MM-DD.'));
  const changes = [{ field: f.id, label: f.label, before: current[f.id] ?? null, after: value }];
  const id = db.prepare('INSERT INTO form_amendments (submission_id, amended_by, amended_at, reason, changes_json) VALUES (?,?,?,?,?)').run(s.id, req.user.id, nowIso(), reason, JSON.stringify(changes)).lastInsertRowid;
  audit.log(req, 'form.amended', { entityType: 'form_submission', entityId: s.id, before: { [f.label]: changes[0].before }, after: { [f.label]: value, amendment: Number(id) }, reason });
  res.flash('ok', 'Correction recorded. The original answer is preserved.');
  res.redirect(`/forms/submissions/${s.id}`);
});

// ================= Management: builder =================
r.get('/admin/forms', manage, (req, res) => {
  const { db } = req.app.locals;
  const st = ['draft', 'active', 'archived'].includes(req.query.status) ? req.query.status : null;
  const forms = db.prepare(`SELECT f.*, (SELECT COUNT(*) FROM form_submissions s WHERE s.form_id = f.id) subs,
      (SELECT COUNT(*) FROM form_submissions s WHERE s.form_id = f.id AND s.approval_status = 'pending') pending
    FROM forms f ${st ? 'WHERE f.status = ?' : "WHERE f.status <> 'archived'"} ORDER BY f.status = 'active' DESC, f.title`).all(...(st ? [st] : []));
  res.page({
    title: 'Forms and Checklists', wide: true,
    body: html`<div class="page-head"><h1>Forms and Checklists</h1><div class="btn-row"><a class="btn" href="/reports/form-completion">Completion report</a></div></div>
    <form method="post" action="/admin/forms" class="card row-form">${csrfField(req)}<input name="title" required maxlength="200" placeholder="New form title, e.g. Daily Vehicle Inspection" aria-label="New form title">
      <button class="btn btn-primary">Create form</button></form>
    <nav class="tabs"><a class="${!st ? 'active' : ''}" href="/admin/forms">Current</a><a class="${st === 'draft' ? 'active' : ''}" href="/admin/forms?status=draft">Drafts</a><a class="${st === 'archived' ? 'active' : ''}" href="/admin/forms?status=archived">Archived</a></nav>
    ${forms.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Form</th><th>Status</th><th>Repeats</th><th>Approval</th><th>Submissions</th></tr></thead><tbody>
    ${forms.map((f) => html`<tr><td><a href="/admin/forms/${f.id}">${f.title}</a><div class="muted small">${f.number}${f.category ? ` · ${f.category}` : ''} · v${f.current_version}</div></td><td>${statusPill(f.status === 'active' ? 'Active' : f.status === 'draft' ? 'Draft' : 'Archived')}</td>
      <td>${RECURRENCE.find((x) => x[0] === f.recurrence)[1]}</td><td>${f.requires_approval ? `Required${f.pending ? ` (${f.pending} pending)` : ''}` : '—'}</td><td><a href="/admin/forms/${f.id}/submissions">${f.subs}</a></td></tr>`)}</tbody></table></div>` : empty('No forms yet. Create one above.')}`,
  });
});

r.post('/admin/forms', manage, (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  const title = str(req.body.title, 200);
  if (!title) return next(new HttpError(400, 'Enter a title.'));
  const now = nowIso();
  const id = Number(db.prepare('INSERT INTO forms (number, title, created_by, created_at, updated_at) VALUES (?,?,?,?,?)').run(svc.nextNumber('forms', 'FORM-'), title, req.user.id, now, now).lastInsertRowid);
  audit.log(req, 'form.created', { entityType: 'form', entityId: id, after: { title } });
  res.redirect(`/admin/forms/${id}`);
});

function loadForm(req) {
  const f = getForm(req.app.locals.db, req.params.id);
  if (!f) throw new HttpError(404, 'Form not found.');
  f.draft = parse(f.draft_json);
  return f;
}
function saveDraft(db, form) {
  db.prepare('UPDATE forms SET draft_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(form.draft), nowIso(), form.id);
}

function fieldEditor(req, form, f, i) {
  const prior = form.draft.fields.slice(0, i).filter((x) => ['yes_no', 'multiple_choice', 'dropdown', 'checkboxes'].includes(x.type));
  const base = `/admin/forms/${form.id}/fields/${f.id}`;
  return html`<form method="post" action="${base}" class="card field-edit stack-sm">${csrfField(req)}
    <div class="row-between"><b>${i + 1}. ${TYPE_LABEL[f.type]}</b><div class="btn-row">
      <button class="btn btn-sm" formaction="${base}/move?dir=up" ${i === 0 ? 'disabled' : ''} aria-label="Move up">↑</button>
      <button class="btn btn-sm" formaction="${base}/move?dir=down" ${i === form.draft.fields.length - 1 ? 'disabled' : ''} aria-label="Move down">↓</button>
      <button class="btn btn-sm btn-quiet" formaction="${base}/delete" ${confirmAttr('Remove this question from the draft? Published versions are not affected.')}>Remove</button></div></div>
    ${field(f.type === 'instructions' ? 'Heading' : 'Question', html`<input name="label" required maxlength="300" value="${f.label}">`)}
    ${field(f.type === 'instructions' ? 'Instructions' : 'Help text (optional)', html`<textarea name="help" rows="2" maxlength="2000">${f.help || ''}</textarea>`)}
    ${CHOICE.has(f.type) ? field('Choices (one per line)', html`<textarea name="options" rows="3" maxlength="3000">${(f.options || []).join('\n')}</textarea>`) : ''}
    ${f.type === 'acknowledgment' ? field('Statement', html`<input name="ack_text" maxlength="500" value="${f.ack_text || ''}" placeholder="I acknowledge and agree.">`) : ''}
    ${FILE[f.type] ? html`<label class="check"><input type="checkbox" name="multiple" value="1" ${f.multiple ? 'checked' : ''}> Allow more than one file</label>` : ''}
    ${f.type !== 'instructions' ? html`<label class="check"><input type="checkbox" name="required" value="1" ${f.required ? 'checked' : ''}> Required</label>` : ''}
    ${prior.length ? html`<div class="grid-2">${field('Only show if…', html`<select name="show_field">${options(prior.map((p) => [p.id, p.label]), f.show_if && f.show_if.field, { blank: 'Always show' })}</select>`)}
      ${field('…is answered', html`<input name="show_equals" maxlength="200" value="${(f.show_if && f.show_if.equals) || ''}" placeholder="e.g. No">`)}</div>` : ''}
    <div><button class="btn btn-sm">Save question</button></div></form>`;
}

r.get('/admin/forms/:id', manage, (req, res, next) => {
  const { db, svc } = req.app.locals;
  let form; try { form = loadForm(req); } catch (e) { return next(e); }
  const aud = db.prepare('SELECT * FROM form_audience WHERE form_id = ?').all(form.id);
  const versions = db.prepare('SELECT v.*, u.legal_name FROM form_versions v JOIN users u ON u.id = v.created_by WHERE form_id = ? ORDER BY version DESC').all(form.id);
  const cur = versions.find((v) => v.version === form.current_version);
  const changed = !cur || JSON.stringify(parse(cur.schema_json).fields) !== JSON.stringify(form.draft.fields) || cur.title !== form.title;
  const editable = form.status !== 'archived';
  res.page({
    title: form.title, wide: true,
    body: html`<p><a href="/admin/forms">← Forms</a></p>
    <div class="page-head"><div><div class="muted small">${form.number} · ${statusPill(form.status === 'active' ? 'Active' : form.status === 'draft' ? 'Draft' : 'Archived')} ${cur ? `· published version ${form.current_version}` : '· never published'}</div><h1>${form.title}</h1></div>
      <div class="btn-row">${cur ? html`<a class="btn" href="/forms/${form.id}">Preview</a>` : ''}<a class="btn" href="/admin/forms/${form.id}/submissions">Submissions</a>
      ${form.status === 'active' ? html`<form method="post" action="/admin/forms/${form.id}/archive" class="inline">${csrfField(req)}<button class="btn btn-quiet" ${confirmAttr('Archive this form? Nobody can submit it, but every submission is kept.')}>Archive</button></form>` : ''}
      ${form.status === 'archived' ? html`<form method="post" action="/admin/forms/${form.id}/restore" class="inline">${csrfField(req)}<button class="btn">Restore</button></form>` : ''}</div></div>
    ${editable ? html`
    <form method="post" action="/admin/forms/${form.id}/settings" class="card stack">${csrfField(req)}<h2>Settings</h2>
      <div class="grid-2">${field('Title', html`<input name="title" required maxlength="200" value="${form.title}">`)}
        ${field('Category', html`<select name="category">${options(FORM_CATEGORIES, form.category, { blank: '—' })}</select>`)}</div>
      ${field('Description (shown at the top)', html`<input name="description" maxlength="400" value="${form.description || ''}">`)}
      <div class="grid-2">${field('Repeats', html`<select name="recurrence">${options(RECURRENCE, form.recurrence)}</select>`, 'Repeating forms show as due until submitted, and missing submissions appear in the completion report.')}
        <label class="check" style="align-self:end"><input type="checkbox" name="requires_approval" value="1" ${form.requires_approval ? 'checked' : ''}> Each submission needs management approval</label></div>
      <fieldset class="box"><legend>Who Fills It In?</legend>${audienceFields(req, { type: form.audience_type, selected: aud })}</fieldset>
      <div><button class="btn">Save settings</button></div></form>
    <section class="stack"><h2>Questions ${changed && cur ? html`<span class="pill important">Unpublished changes</span>` : ''}</h2>
      ${form.draft.fields.length ? form.draft.fields.map((f, i) => fieldEditor(req, form, f, i)) : empty('No questions yet. Add the first one below.')}
      <form method="post" action="/admin/forms/${form.id}/fields" class="card row-form">${csrfField(req)}
        <select name="type" aria-label="Question type">${options(TYPES, 'short_text')}</select><input name="label" required maxlength="300" placeholder="Question text" aria-label="Question text"><button class="btn btn-primary">Add question</button></form>
    </section>
    <form method="post" action="/admin/forms/${form.id}/publish" class="card stack">${csrfField(req)}<h2>Publish</h2>
      <p class="small muted">${cur ? 'Publishing creates a new version. Earlier submissions stay tied to the exact version they answered.' : 'Publishing makes the form available to the people selected above and notifies them.'}</p>
      ${cur ? field('What changed?', html`<input name="change_note" maxlength="300" required>`) : ''}
      <div><button class="btn btn-primary" ${changed || form.status !== 'active' ? '' : 'disabled'} data-once>${cur ? `Publish version ${form.current_version + 1}` : 'Publish form'}</button></div></form>` : html`<section class="card"><p>This form is archived. Its versions and submissions are kept.</p></section>`}
    <section class="card"><h2>Version History</h2>${versions.length ? html`<ul class="plain">${versions.map((v) => html`<li>v${v.version} · ${fmtDateTime(v.created_at)} · ${v.legal_name}${v.change_note ? ` · ${v.change_note}` : ''} (${parse(v.schema_json).fields.length} items)</li>`)}</ul>` : empty('Not published yet.')}</section>`,
  });
});

r.post('/admin/forms/:id/settings', manage, (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  let form; try { form = loadForm(req); } catch (e) { return next(e); }
  const aud = readAudience(req.body, {});
  if (aud.type !== 'all' && !aud.refs.length) return next(new HttpError(400, 'Choose at least one group to fill in this form.'));
  const f = { title: str(req.body.title, 200) || form.title, category: FORM_CATEGORIES.includes(req.body.category) ? req.body.category : null, description: str(req.body.description, 400) || null,
    recurrence: RECURRENCE.some((x) => x[0] === req.body.recurrence) ? req.body.recurrence : 'none', requires_approval: req.body.requires_approval ? 1 : 0, audience_type: aud.type };
  const { diff } = require('../audit');
  const ch = diff(form, f, Object.keys(f));
  db.transaction(() => {
    db.prepare('UPDATE forms SET title = ?, category = ?, description = ?, recurrence = ?, requires_approval = ?, audience_type = ?, updated_at = ? WHERE id = ?')
      .run(f.title, f.category, f.description, f.recurrence, f.requires_approval, f.audience_type, nowIso(), form.id);
    svc.saveAudience('form', form.id, aud.type, aud.refs);
  })();
  audit.log(req, 'form.settings_changed', { entityType: 'form', entityId: form.id, before: ch.before, after: { ...ch.after, audience: svc.audienceText('form', form.id, aud.type) } });
  res.flash('ok', 'Settings saved.');
  res.redirect(`/admin/forms/${form.id}`);
});

r.post('/admin/forms/:id/fields', manage, (req, res, next) => {
  const { db } = req.app.locals;
  let form; try { form = loadForm(req); } catch (e) { return next(e); }
  if (form.status === 'archived') return next(new HttpError(400, 'Archived forms cannot be edited.'));
  const type = TYPE_LABEL[req.body.type] ? req.body.type : 'short_text';
  const label = str(req.body.label, 300);
  if (!label) return next(new HttpError(400, 'Enter the question text.'));
  if (form.draft.fields.length >= 150) return next(new HttpError(400, 'A form can have up to 150 items.'));
  const next1 = 1 + Math.max(0, ...form.draft.fields.map((f) => Number(f.id.slice(1)) || 0));
  const f = { id: `f${next1}`, type, label, required: false };
  if (CHOICE.has(type)) f.options = ['Option 1', 'Option 2'];
  form.draft.fields.push(f);
  saveDraft(db, form);
  res.redirect(`/admin/forms/${form.id}#f${next1}`);
});

function withField(req, res, next, fn) {
  const { db } = req.app.locals;
  let form; try { form = loadForm(req); } catch (e) { return next(e); }
  if (form.status === 'archived') return next(new HttpError(400, 'Archived forms cannot be edited.'));
  const i = form.draft.fields.findIndex((f) => f.id === req.params.fid);
  if (i < 0) return next(new HttpError(404, 'Question not found.'));
  const err = fn(form, i);
  if (err) return next(new HttpError(400, err));
  saveDraft(db, form);
  res.redirect(`/admin/forms/${form.id}`);
}
r.post('/admin/forms/:id/fields/:fid', manage, (req, res, next) => withField(req, res, next, (form, i) => {
  const f = form.draft.fields[i]; const b = req.body;
  f.label = str(b.label, 300) || f.label; f.help = str(b.help, 2000) || undefined; f.required = !!b.required && f.type !== 'instructions';
  if (CHOICE.has(f.type)) { f.options = [...new Set(str(b.options, 3000).split(/\r?\n/).map((x) => x.trim().slice(0, 200)).filter(Boolean))].slice(0, 50); if (!f.options.length) return 'Add at least one choice.'; }
  if (f.type === 'acknowledgment') f.ack_text = str(b.ack_text, 500) || undefined;
  if (FILE[f.type]) f.multiple = !!b.multiple;
  const sf = str(b.show_field, 10);
  f.show_if = sf && form.draft.fields.slice(0, i).some((x) => x.id === sf) && str(b.show_equals, 200) ? { field: sf, equals: str(b.show_equals, 200) } : undefined;
  return null;
}));
r.post('/admin/forms/:id/fields/:fid/move', manage, (req, res, next) => withField(req, res, next, (form, i) => {
  const j = req.query.dir === 'up' ? i - 1 : i + 1;
  if (j < 0 || j >= form.draft.fields.length) return null;
  const a = form.draft.fields;
  [a[i], a[j]] = [a[j], a[i]];
  // A condition must point to an earlier question; drop any that no longer do.
  a.forEach((f, k) => { if (f.show_if && !a.slice(0, k).some((x) => x.id === f.show_if.field)) delete f.show_if; });
  return null;
}));
r.post('/admin/forms/:id/fields/:fid/delete', manage, (req, res, next) => withField(req, res, next, (form, i) => {
  const [gone] = form.draft.fields.splice(i, 1);
  form.draft.fields.forEach((f) => { if (f.show_if && f.show_if.field === gone.id) delete f.show_if; });
  return null;
}));

r.post('/admin/forms/:id/publish', manage, (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  let form; try { form = loadForm(req); } catch (e) { return next(e); }
  if (form.status === 'archived') return next(new HttpError(400, 'Restore the form first.'));
  if (!form.draft.fields.some(answerable)) return next(new HttpError(400, 'Add at least one question before publishing.'));
  const hasVersion = !!db.prepare('SELECT 1 FROM form_versions WHERE form_id = ?').get(form.id);
  const v = hasVersion ? form.current_version + 1 : 1;
  const note = str(req.body.change_note, 300) || (hasVersion ? null : 'Original');
  if (!note) return next(new HttpError(400, 'Describe what changed.'));
  const wasActive = form.status === 'active';
  const now = nowIso();
  db.transaction(() => {
    db.prepare('INSERT INTO form_versions (form_id, version, title, schema_json, change_note, created_by, created_at) VALUES (?,?,?,?,?,?,?)').run(form.id, v, form.title, JSON.stringify(form.draft), note, req.user.id, now);
    db.prepare("UPDATE forms SET current_version = ?, status = 'active', activated_at = COALESCE(activated_at, ?), updated_at = ? WHERE id = ?").run(v, now, now, form.id);
  })();
  audit.log(req, 'form.published', { entityType: 'form', entityId: form.id, after: { version: v, items: form.draft.fields.length }, reason: note });
  if (!wasActive) svc.notify(svc.resolveAudience(form.id, 'form'), { kind: 'form', title: `New form: ${form.title}`, body: form.recurrence !== 'none' ? `To be completed ${form.recurrence}.` : null, link: `/forms/${form.id}` });
  res.flash('ok', `Version ${v} published.`);
  res.redirect(`/admin/forms/${form.id}`);
});

for (const [action, to, from] of [['archive', 'archived', 'active'], ['restore', 'active', 'archived']]) {
  r.post(`/admin/forms/:id/${action}`, manage, (req, res, next) => {
    const { db, audit } = req.app.locals;
    let form; try { form = loadForm(req); } catch (e) { return next(e); }
    if (form.status !== from) return next(new HttpError(400, 'Nothing to change.'));
    db.prepare('UPDATE forms SET status = ?, archived_at = ?, updated_at = ? WHERE id = ?').run(to, to === 'archived' ? nowIso() : null, nowIso(), form.id);
    audit.log(req, `form.${action}d`, { entityType: 'form', entityId: form.id, before: { status: from }, after: { status: to } });
    res.flash('ok', action === 'archive' ? 'Archived. Every submission is kept.' : 'Restored.');
    res.redirect(`/admin/forms/${form.id}`);
  });
}

r.get('/admin/forms/:id/submissions', manage, (req, res, next) => {
  const { db } = req.app.locals;
  let form; try { form = loadForm(req); } catch (e) { return next(e); }
  const subs = db.prepare(`SELECT s.*, u.legal_name, u.preferred_name, u.employee_number, (SELECT COUNT(*) FROM form_amendments a WHERE a.submission_id = s.id) amends
    FROM form_submissions s JOIN users u ON u.id = s.user_id WHERE s.form_id = ? ORDER BY s.id DESC LIMIT 500`).all(form.id);
  res.page({
    title: `${form.title} submissions`, wide: true,
    body: html`<p><a href="/admin/forms/${form.id}">← ${form.title}</a></p><div class="page-head"><h1>Submissions</h1><div class="btn-row">
      <a class="btn" href="/reports/form-submissions?form=${form.id}">Report and downloads</a>${form.recurrence !== 'none' ? html`<a class="btn" href="/reports/form-completion?form=${form.id}">Missing submissions</a>` : ''}</div></div>
    ${subs.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Submission</th><th>Employee</th><th>Submitted</th><th>For</th><th>Version</th><th>Approval</th></tr></thead><tbody>
    ${subs.map((s) => html`<tr><td><a href="/forms/submissions/${s.id}">${s.number}</a>${s.amends ? html` <span class="pill">Amended</span>` : ''}</td><td>${displayName(s)} ${empNo(s.employee_number) ? html`<span class="muted small">${s.employee_number}</span>` : ''}</td>
      <td>${fmtDateTime(s.submitted_at)}</td><td>${s.period_key || ''}</td><td>v${s.form_version}</td><td>${s.approval_status === 'not_required' ? '—' : statusPill(APPROVAL_LABEL[s.approval_status])}</td></tr>`)}</tbody></table></div>` : empty('No submissions yet.')}`,
  });
});

module.exports = Object.assign(r, { periodKey, periodsBetween, parse, answerable, answerText, effectiveAnswers, submissionView, myForms, inAudience, RECURRENCE, APPROVAL_LABEL, TYPE_LABEL, FILE });
