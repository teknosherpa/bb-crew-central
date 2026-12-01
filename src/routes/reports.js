'use strict';
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { ZipArchive } = require('archiver');
const { html, nowIso, fmtDate, fmtDateTime, pacificToday, displayName, isYmd, str, HttpError } = require('../util');
const { empNo } = require('../util');
const { options, field, empty, csrfField } = require('../ui');
const { REPORTS, FILTER_DEFS, ackRows, STATUS_LABEL, EMP_SELECT } = require('../reports/definitions');
const { toCsv, toXlsx, toPdf } = require('../reports/render');
const { ANN_CATEGORIES, ANN_PRIORITIES } = require('../services');
const { PERMISSIONS } = require('../perms');
const { CORRECTABLE } = require('./home');

const ops = require('../ops');
const r = express.Router();
const SCREEN_LIMIT = 500;

function parseFilters(def, q) {
  const f = {};
  for (const k of def.filters) {
    const v = q[k];
    if (v === undefined || v === '') continue;
    if (k === 'from' || k === 'to') { if (isYmd(v)) f[k] = v; continue; }
    if (['location', 'department', 'employee', 'actor', 'announcement', 'document', 'form', 'vehicle', 'job', 'incident', 'scope', 'course', 'channel', 'competition', 'snapshot', 'case'].includes(k)) { const n = parseInt(v, 10); if (n > 0) f[k] = n; continue; }
    if (k === 'doccategory') { if (require('./documents').CATEGORIES.includes(v)) f[k] = v; continue; }
    if (k === 'reqstatus') { if (v === 'open' || require('./requests').STATUSES.includes(v)) f[k] = v; continue; }
    if (k === 'category' && ANN_CATEGORIES.includes(v)) f[k] = v;
    else if (k === 'priority' && ANN_PRIORITIES.includes(v)) f[k] = v;
    else if (FILTER_DEFS[k].type === 'select' && FILTER_DEFS[k].options.some(([o]) => o === v)) f[k] = v;
    else if (FILTER_DEFS[k].type === 'text') f[k] = str(v, 60);
  }
  if (f.from && f.to && f.from > f.to) [f.from, f.to] = [f.to, f.from];
  return f;
}

function describeFilters(db, f) {
  const parts = [];
  const name = (t, id) => { const row = db.prepare(`SELECT ${t === 'users' ? "legal_name || ' [' || employee_number || ']'" : ['announcements', 'documents', 'forms'].includes(t) ? "number || ' ' || " + (t === 'announcements' ? "''" : 'title') : 'name'} n FROM ${t} WHERE id = ?`).get(id); return row ? row.n : `#${id}`; };
  for (const [k, v] of Object.entries(f)) {
    if (k === 'from' || k === 'to') continue;
    const label = FILTER_DEFS[k].label;
    let val = v;
    if (k === 'location') val = name('locations', v);
    else if (k === 'department') val = name('departments', v);
    else if (k === 'employee' || k === 'actor') val = name('users', v);
    else if (k === 'announcement') val = name('announcements', v);
    else if (k === 'document') val = name('documents', v);
    else if (k === 'form') val = name('forms', v);
    else if (k === 'job' || k === 'incident' || k === 'scope') { const t = { job: 'jobs', incident: 'incidents', scope: 'scope_changes' }[k]; const x = db.prepare(`SELECT number FROM ${t} WHERE id = ?`).get(v); val = x ? x.number : `#${v}`; }
    else if (k === 'course' || k === 'competition') { const x = db.prepare(`SELECT number, ${k === 'course' ? 'title' : 'name'} t FROM ${k === 'course' ? 'courses' : 'competitions'} WHERE id = ?`).get(v); val = x ? `${x.number} ${x.t}` : `#${v}`; }
    else if (k === 'channel') { const x = db.prepare('SELECT * FROM channels WHERE id = ?').get(v); val = x ? (x.kind === 'direct' ? `Private conversation: ${require('./messages').channelName(db, x, 0)}` : x.name) : `#${v}`; }
    else if (k === 'vehicle') { const x = db.prepare('SELECT unit_number, name FROM vehicles WHERE id = ?').get(v); val = x ? `Unit ${x.unit_number} · ${x.name}` : `#${v}`; }
    else if (k === 'snapshot') { const x = db.prepare('SELECT number, created_at FROM gap_snapshots WHERE id = ?').get(v); val = x ? `${x.number} (${fmtDateTime(x.created_at)})` : `#${v}`; }
    else if (k === 'case') { const x = db.prepare('SELECT number, name FROM audit_cases WHERE id = ?').get(v); val = x ? `${x.number} ${x.name}` : `#${v}`; }
    else if (k === 'reqstatus') val = v === 'open' ? 'Open' : v;
    else if (FILTER_DEFS[k].type === 'select') val = (FILTER_DEFS[k].options.find(([o]) => o === v) || [, v])[1];
    parts.push(`${label}: ${val}`);
  }
  return parts.length ? parts.join('; ') : 'None (all authorized records)';
}
const periodText = (f) => (f.from || f.to ? `${f.from ? fmtDate(f.from) : 'Beginning of records'} – ${f.to ? fmtDate(f.to) : 'Today'} (Pacific)` : 'All dates');

const canRun = (user, def) => [].concat(def.perm).some((p) => user.permissions.has(p));
const REPORT_PERMS = ['reports.view', 'reports.confidential', 'documents.manage', 'documents.regulatory', 'forms.manage', 'retention.manage', 'fleet.view', 'fleet.manage', 'maintenance.manage', 'timeoff.review', 'schedule.view', 'schedule.manage', 'incidents.manage', 'scope.manage', 'training.manage', 'training.verify', 'rewards.manage', 'compliance.view', 'compliance.manage', 'audits.manage', 'drivers.view', 'drivers.manage', 'holds.manage'];
function findReport(req, key, internal = false) {
  const def = REPORTS.find((x) => x.key === key);
  if (!def) throw new HttpError(404, 'Report not found.');
  if (def.hidden && !internal) throw new HttpError(404, 'Report not found.');
  if (!canRun(req.user, def)) throw new HttpError(403, 'You are not authorized to run this report.');
  return def;
}

function runReport(req, def, f) {
  const { db } = req.app.locals;
  return def.run({ db, f, user: req.user, PERMISSIONS, svc: req.app.locals.svc });
}

function recordRun(req, def, format, f, rowCount) {
  const { db, audit, svc } = req.app.locals;
  const number = svc.nextNumber('report_runs', `RPT-${pacificToday().replace(/-/g, '')}-`, 3);
  db.prepare('INSERT INTO report_runs (number, report_key, title, format, filters_json, row_count, generated_by, generated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(number, def.key, def.title, format, JSON.stringify(f), rowCount, req.user.id, nowIso());
  audit.log(req, format === 'screen' ? 'report.viewed' : 'report.downloaded', { entityType: 'report', entityId: number, after: { report: def.key, format, filters: f, records: rowCount } });
  return number;
}

function meta(req, def, f, number) {
  const { db, settings, uploadDir } = req.app.locals;
  const s = settings();
  let logoPath = null;
  if (s.logo_file_id) { const lf = db.prepare('SELECT stored_name FROM files WHERE id = ?').get(Number(s.logo_file_id)); if (lf) logoPath = path.join(uploadDir, lf.stored_name); }
  return {
    companyName: s.company_name, title: def.title, number, period: periodText(f), filtersText: describeFilters(db, f),
    generatedAt: fmtDateTime(nowIso()), generatedBy: `${displayName(req.user)} [${req.user.employee_number}]`,
    confidentiality: s.report_confidentiality, confidentialityShort: 'CONFIDENTIAL', footer: s.report_footer, logoPath,
  };
}

const fileBase = (title, number) => `BackBreakersNW_${title.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '')}_${number}`;

// ---------- Index ----------
r.get('/reports', (req, res, next) => req.app.locals.auth.requirePerm(...REPORT_PERMS)(req, res, next), (req, res) => {
  const mine = REPORTS.filter((x) => !x.hidden && canRun(req.user, x));
  const groups = [...new Set(mine.map((x) => x.group))];
  res.page({
    title: 'Reports & Downloads', wide: true,
    body: html`<h1>Reports & Downloads</h1>
    <p class="muted">Every report pulls directly from the live records, includes former employees and archived items, and can be viewed, printed, or downloaded as PDF, Excel or CSV. Every download is logged.</p>
    ${groups.map((g) => html`<section class="card" id="${g.toLowerCase().replace(/[^a-z]+/g, '-').replace(/-$/, '').replace('crew-rewards', 'rewards')}"><h2>${g}</h2><div class="report-list">${mine.filter((x) => x.group === g).map((x) => html`<a class="report-item" href="/reports/${x.key}"><b>${x.title}</b><span class="small muted">${x.description}</span></a>`)}</div></section>`)}
    ${req.user.permissions.has('reports.confidential') ? html`<section class="card"><h2>Individual employee files</h2><p class="small">Open any employee's record and choose <b>Download employee file</b> to build a ZIP package with only the record categories you select.</p><a class="btn" href="/admin/employees?all=1">Choose an employee</a></section>` : ''}
    ${req.user.permissions.has('audits.manage') ? html`<section class="card"><h2>Audit packages</h2><p class="small">Build a complete, indexed ZIP package for an audit or records request in the <a href="/compliance">UTC Audit &amp; Compliance Center</a>.</p><a class="btn" href="/compliance/packages/new">New audit package</a></section>` : ''}`,
  });
});

// ---------- Report page ----------
function filterForm(req, def, f) {
  const { db } = req.app.locals;
  const ctl = (k) => {
    const d = FILTER_DEFS[k]; const v = f[k] ?? '';
    switch (d.type) {
      case 'date': return field(d.label, html`<input type="date" name="${k}" value="${v}">`);
      case 'location': return field(d.label, html`<select name="${k}">${options(db.prepare('SELECT id, name FROM locations ORDER BY name').all().map((x) => [x.id, x.name]), v, { blank: 'All' })}</select>`);
      case 'department': return field(d.label, html`<select name="${k}">${options(db.prepare('SELECT id, name FROM departments ORDER BY name').all().map((x) => [x.id, x.name]), v, { blank: 'All' })}</select>`);
      case 'employee': return field(d.label, html`<select name="${k}">${options(db.prepare('SELECT id, legal_name, employee_number, status FROM users ORDER BY legal_name').all().map((x) => [x.id, `${x.legal_name}${empNo(x.employee_number, ' (', ')')}${x.status === 'deactivated' ? ' – former' : ''}`]), v, { blank: 'All' })}</select>`);
      case 'announcement': return field(d.label, html`<select name="${k}">${options(db.prepare('SELECT a.id, a.number, v.title FROM announcements a JOIN announcement_versions v ON v.announcement_id = a.id AND v.version = a.current_version ORDER BY a.id DESC').all().map((x) => [x.id, `${x.number} · ${x.title}`]), v, { blank: 'All' })}</select>`);
      case 'category': return field(d.label, html`<select name="${k}">${options(ANN_CATEGORIES, v, { blank: 'All' })}</select>`);
      case 'priority': return field(d.label, html`<select name="${k}">${options(ANN_PRIORITIES, v, { blank: 'All' })}</select>`);
      case 'select': return field(d.label, html`<select name="${k}">${options(d.options, v, { blank: 'All' })}</select>`);
      case 'document': { const D = require('./documents'); return field(d.label, html`<select name="${k}">${options(db.prepare('SELECT * FROM documents ORDER BY number DESC').all().filter((x) => D.canManageDoc(req.user, x)).map((x) => [x.id, `${x.number} · ${x.title}`]), v, { blank: 'All' })}</select>`); }
      case 'form': return field(d.label, html`<select name="${k}">${options(db.prepare("SELECT id, number, title FROM forms WHERE status <> 'draft' ORDER BY title").all().map((x) => [x.id, `${x.number} · ${x.title}`]), v, { blank: 'All' })}</select>`);
      case 'doccategory': { const D = require('./documents'); return field(d.label, html`<select name="${k}">${options(D.CATEGORIES.filter((c) => (D.REGULATORY.has(c) ? req.user.permissions.has('documents.regulatory') : req.user.permissions.has('documents.manage'))), v, { blank: 'All' })}</select>`); }
      case 'vehicle': { const fl = req.app.locals.fleet; return field(d.label, html`<select name="${k}">${options(db.prepare('SELECT id, unit_number, name, location_id, status FROM vehicles ORDER BY unit_number').all().filter((x) => fl.inScope(req.user, x.location_id)).map((x) => [x.id, `Unit ${x.unit_number} · ${x.name}${x.status === 'retired' ? ' (retired)' : ''}`]), v, { blank: 'All' })}</select>`); }
      case 'job': { const sc = require('../ops').scopeOf(db, req.user); return field(d.label, html`<select name="${k}">${options(db.prepare('SELECT id, number, job_date, job_type, location_id FROM jobs ORDER BY job_date DESC, id DESC LIMIT 400').all().filter((x) => require('../ops').inLocs(sc, x.location_id)).map((x) => [x.id, `${x.number} · ${x.job_date} · ${x.job_type}`]), v, { blank: 'All' })}</select>`); }
      case 'incident': return field(d.label, html`<select name="${k}">${options(db.prepare("SELECT id, number, category FROM incidents WHERE status <> 'Draft' ORDER BY id DESC LIMIT 400").all().filter((x) => require('./incidents').canManage(req, db.prepare('SELECT * FROM incidents WHERE id = ?').get(x.id))).map((x) => [x.id, `${x.number} · ${x.category}`]), v, { blank: 'All' })}</select>`);
      case 'scope': return field(d.label, html`<select name="${k}">${options(db.prepare('SELECT s.id, s.number, s.reported_by, s.customer_name, j.location_id FROM scope_changes s LEFT JOIN jobs j ON j.id = s.job_id ORDER BY s.id DESC LIMIT 400').all().filter((x) => require('./scope').canManage(req, x)).map((x) => [x.id, `${x.number}${x.customer_name ? ` · ${x.customer_name}` : ''}`]), v, { blank: 'All' })}</select>`);
      case 'course': return field(d.label, html`<select name="${k}">${options(db.prepare('SELECT id, number, title FROM courses ORDER BY title').all().map((x) => [x.id, `${x.title} (${x.number})`]), v, { blank: 'All' })}</select>`);
      case 'competition': return field(d.label, html`<select name="${k}">${options(db.prepare('SELECT id, number, name FROM competitions ORDER BY id DESC').all().map((x) => [x.id, `${x.number} · ${x.name}`]), v, { blank: 'All' })}</select>`);
      case 'channel': return field(d.label, html`<select name="${k}">${options(db.prepare("SELECT * FROM channels WHERE kind <> 'direct' ORDER BY name").all().map((x) => [x.id, x.name]), v, { blank: 'Choose…' })}</select>`);
      case 'snapshot': return field(d.label, html`<select name="${k}">${options(db.prepare('SELECT id, number, created_at, open_count FROM gap_snapshots ORDER BY id DESC LIMIT 200').all().map((x) => [x.id, `${x.number} · ${fmtDateTime(x.created_at)} · ${x.open_count} open`]), v, { blank: 'Choose…' })}</select>`);
      case 'case': return field(d.label, html`<select name="${k}">${options(db.prepare('SELECT id, number, name FROM audit_cases ORDER BY id DESC').all().map((x) => [x.id, `${x.number} · ${x.name}`]), v, { blank: 'All' })}</select>`);
      case 'reqstatus': return field(d.label, html`<select name="${k}">${options([['open', 'Open'], ...require('./requests').STATUSES], v, { blank: 'All' })}</select>`);
      default: return field(d.label, html`<input name="${k}" value="${v}" maxlength="60">`);
    }
  };
  return def.filters.length ? html`<form method="get" action="/reports/${def.key}" class="card filter-card no-print">
    <div class="grid-4">${def.filters.map(ctl)}</div>
    ${def.period ? html`<p class="small muted">Dates filter by: ${def.period}. Days are Pacific time.</p>` : ''}
    <input type="hidden" name="run" value="1"><div class="btn-row"><button class="btn btn-primary">View report</button><a class="btn btn-quiet" href="/reports/${def.key}">Clear filters</a></div></form>` : '';
}

r.get('/reports/:key', (req, res, next) => {
  if (!req.user) return req.app.locals.auth.requireLogin(req, res, next);
  let def; try { def = findReport(req, req.params.key); } catch (e) { return next(e); }
  const f = parseFilters(def, req.query);
  const shouldRun = req.query.run || !def.filters.length || Object.keys(f).length;
  let result = null; let number = null;
  if (shouldRun) { result = runReport(req, def, f); number = recordRun(req, def, 'screen', f, result.rows.length); }
  const qs = new URLSearchParams(Object.entries(f).map(([k, v]) => [k, String(v)])).toString();
  const shown = result ? result.rows.slice(0, SCREEN_LIMIT) : [];
  res.page({
    title: def.title, wide: true,
    body: html`<p class="no-print"><a href="/reports">← Reports & Downloads</a></p>
    <div class="page-head"><div><h1>${def.title}</h1><p class="muted small">${def.description}</p></div></div>
    ${filterForm(req, def, f)}
    ${result ? html`<section class="card report-out">
      <div class="report-meta print-only"><b>${req.app.locals.settings().company_name}</b></div>
      <div class="btn-row no-print">
        <a class="btn" href="/reports/${def.key}/download?format=pdf&${qs}">Download PDF</a>
        <a class="btn" href="/reports/${def.key}/download?format=xlsx&${qs}">Export Excel</a>
        <a class="btn" href="/reports/${def.key}/download?format=csv&${qs}">Export CSV</a>
        <button class="btn" type="button" data-print>Print report</button>
      </div>
      <dl class="kv small"><dt>Report ID</dt><dd>${number}</dd><dt>Period</dt><dd>${periodText(f)}</dd><dt>Filters</dt><dd>${describeFilters(req.app.locals.db, f)}</dd>
        <dt>Generated</dt><dd>${fmtDateTime(nowIso())} by ${displayName(req.user)}</dd><dt>Records</dt><dd><b>${result.rows.length}</b></dd></dl>
      ${result.summary ? html`<ul class="summary">${result.summary.map(([k, v]) => html`<li><span>${k}</span><b>${v}</b></li>`)}</ul>` : ''}
      ${result.rows.length > SCREEN_LIMIT ? html`<div class="flash flash-info">Showing the first ${SCREEN_LIMIT} of ${result.rows.length} records on screen. Downloads always include all ${result.rows.length}.</div>` : ''}
      ${shown.length ? html`<div class="tbl-wrap"><table class="tbl small"><thead><tr>${result.columns.map((c) => html`<th>${c.label}</th>`)}</tr></thead><tbody>
        ${shown.map((row) => html`<tr>${result.columns.map((c) => html`<td>${row[c.key] ?? ''}</td>`)}</tr>`)}</tbody></table></div>`
        : empty('No records match the selected filters. This is a true empty result; nothing has been omitted or created.')}
      <p class="small muted">${req.app.locals.settings().report_confidentiality}</p>
    </section>` : html`<p class="muted">Choose filters and select View report.</p>`}`,
  });
});

r.get('/reports/:key/download', async (req, res, next) => {
  if (!req.user) return req.app.locals.auth.requireLogin(req, res, next);
  let def; try { def = findReport(req, req.params.key); } catch (e) { return next(e); }
  const format = ['pdf', 'xlsx', 'csv'].includes(req.query.format) ? req.query.format : null;
  if (!format) return next(new HttpError(400, 'Unknown format.'));
  try {
    const f = parseFilters(def, req.query);
    const result = runReport(req, def, f);
    const number = recordRun(req, def, format, f, result.rows.length);
    if (def.integration) require('../integrations').logEvent(req.app.locals.db, def.integration, { kind: 'export', direction: 'out', records: result.rows.length, message: `${def.title} downloaded (${format.toUpperCase()}, ${number})`, user: req.user });
    const m = meta(req, def, f, number);
    const base = fileBase(def.title, number);
    res.set('Cache-Control', 'private, no-store');
    if (format === 'csv') { res.type('text/csv').attachment(`${base}.csv`).send(toCsv(result)); return; }
    if (format === 'xlsx') { const buf = await toXlsx(result, m); res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').attachment(`${base}.xlsx`).send(Buffer.from(buf)); return; }
    const pdf = await toPdf(result, m);
    res.type('application/pdf').attachment(`${base}.pdf`).send(pdf);
  } catch (e) { next(e); }
});

// ---------- Individual employee documentation package ----------
const PKG_PARTS = [
  ['profile', 'Employee profile', true], ['status', 'Account status history', true], ['roles', 'Permission level history', true],
  ['acks', 'Announcement acknowledgments', true], ['corrections', 'Correction requests', false], ['photo', 'Profile photo', false],
  ['notes', 'Confidential management notes', false], ['discipline', 'Disciplinary records, acknowledgments and employee responses', false],
];
const confidential = (req, res, next) => req.app.locals.auth.requirePerm('reports.confidential')(req, res, next);

r.get('/admin/employees/:id/package', confidential, (req, res, next) => {
  const { db } = req.app.locals;
  const t = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
  if (!t) return next(new HttpError(404, 'Employee not found.'));
  const canNotes = req.user.permissions.has('employees.confidential'); const canDisc = req.user.permissions.has('discipline.manage');
  res.page({
    title: 'Employee file',
    body: html`<p><a href="/admin/employees/${t.id}">← ${displayName(t)}</a></p><h1>Download employee file</h1>
    <form method="post" action="/admin/employees/${t.id}/package" class="card stack">${csrfField(req)}
      <p>Choose only what is needed for this request. Unrelated confidential personnel information is not included unless you select it.</p>
      ${PKG_PARTS.filter(([k]) => (k !== 'notes' || canNotes) && (k !== 'discipline' || canDisc)).map(([k, l, on]) => html`<label class="check"><input type="checkbox" name="parts" value="${k}" ${on ? 'checked' : ''}> ${l}${k === 'notes' || k === 'discipline' ? html` <span class="pill critical">Confidential</span>` : ''}</label>`)}
      ${field('Purpose of this package (required)', html`<input name="purpose" required maxlength="300" placeholder="e.g. UTC records request #1234">`, 'Saved in the audit log.')}
      <button class="btn btn-primary btn-lg" data-once>Build ZIP package</button></form>`,
  });
});

r.post('/admin/employees/:id/package', confidential, async (req, res, next) => {
  const { db, audit, svc, uploadDir } = req.app.locals;
  const t = db.prepare(`${EMP_SELECT} WHERE u.id = ?`).get(Number(req.params.id));
  if (!t) return next(new HttpError(404, 'Employee not found.'));
  const parts = new Set([].concat(req.body.parts || []).filter((p) => PKG_PARTS.some(([k]) => k === p)));
  if (parts.has('notes') && !req.user.permissions.has('employees.confidential')) parts.delete('notes');
  if (parts.has('discipline') && !req.user.permissions.has('discipline.manage')) parts.delete('discipline');
  const purpose = str(req.body.purpose, 300);
  if (!purpose) return next(new HttpError(400, 'Please state the purpose of this package.'));
  if (!parts.size) return next(new HttpError(400, 'Choose at least one record category.'));
  try {
    const number = svc.nextNumber('report_runs', `PKG-${pacificToday().replace(/-/g, '')}-`, 3);
    const def = { key: 'employee-package', title: `Employee File – ${t.legal_name} (${t.employee_number})` };
    const m = meta(req, def, { employee: t.id }, number);
    m.period = 'Complete record history'; m.filtersText = `Employee: ${t.legal_name} [${t.employee_number}]; Purpose: ${purpose}`;
    const files = []; // { name, buffer }
    const addReport = async (folder, title, result) => {
      const mm = { ...m, title: `${title} – ${t.legal_name}` };
      const base = `${folder}/${t.employee_number}_${title.replace(/[^A-Za-z0-9]+/g, '_')}`;
      files.push({ name: `${base}.pdf`, buffer: await toPdf(result, mm) });
      files.push({ name: `${base}.csv`, buffer: Buffer.from(toCsv(result)) });
    };
    if (parts.has('profile')) {
      const rows = [['Employee ID', t.employee_number], ['Full legal name', t.legal_name], ['Preferred name', t.preferred_name], ['Job title', t.job_title],
        ['Permission level', t.role_name], ['Primary location', t.location_name], ['Primary department', t.department_name], ['Hire date', fmtDate(t.hire_date)],
        ['Separation date', fmtDate(t.separation_date)], ['Account status', STATUS_LABEL[t.status]], ['Email', t.email], ['Phone', t.phone],
        ['Emergency contact', [t.emergency_name, t.emergency_relation, t.emergency_phone].filter(Boolean).join(' · ')],
        ['Assigned responsibilities', t.responsibilities], ['Authorized vehicle classifications', t.vehicle_classes],
        ['Record created', fmtDateTime(t.created_at)], ['Record last modified', fmtDateTime(t.updated_at)]].map(([k, v]) => ({ k, v: v || '(not recorded)' }));
      await addReport('01_Profile', 'Employee Profile', { columns: [{ key: 'k', label: 'Field', w: 1 }, { key: 'v', label: 'Value', w: 2 }], rows });
    }
    if (parts.has('status')) {
      const rows = db.prepare('SELECT h.*, u.legal_name by_name FROM employee_status_history h LEFT JOIN users u ON u.id = h.changed_by WHERE h.user_id = ? ORDER BY h.id').all(t.id)
        .map((h) => ({ at: fmtDateTime(h.changed_at), from: STATUS_LABEL[h.from_status] || '(new record)', to: STATUS_LABEL[h.to_status], reason: h.reason, by: h.by_name || 'System' }));
      await addReport('02_Account_History', 'Account Status History', { columns: [{ key: 'at', label: 'Date & time' }, { key: 'from', label: 'From' }, { key: 'to', label: 'To' }, { key: 'reason', label: 'Reason', w: 2 }, { key: 'by', label: 'Changed by' }], rows });
    }
    if (parts.has('roles')) {
      const rows = db.prepare('SELECT h.*, a.name f, b.name tt, u.legal_name by_name FROM role_history h LEFT JOIN roles a ON a.id = h.from_role_id JOIN roles b ON b.id = h.to_role_id LEFT JOIN users u ON u.id = h.changed_by WHERE h.user_id = ? ORDER BY h.id').all(t.id)
        .map((h) => ({ at: fmtDateTime(h.changed_at), from: h.f || '(new record)', to: h.tt, reason: h.reason, by: h.by_name || 'System' }));
      await addReport('02_Account_History', 'Permission Level History', { columns: [{ key: 'at', label: 'Date & time' }, { key: 'from', label: 'From' }, { key: 'to', label: 'To' }, { key: 'reason', label: 'Reason', w: 2 }, { key: 'by', label: 'Changed by' }], rows });
    }
    if (parts.has('acks')) {
      const rows = ackRows(db, { employee: t.id }).map((k) => ({ number: k.number, title: k.title, version: `v${k.ack_version}`, published: fmtDateTime(k.published_at), viewed: fmtDateTime(k.first_viewed_at) || 'Not viewed', acked: fmtDateTime(k.ack_current), status: k.ack_status }));
      await addReport('03_Acknowledgments', 'Announcement Acknowledgments', { columns: [{ key: 'number', label: 'Ann. ID', w: 0.6 }, { key: 'title', label: 'Announcement', w: 2 }, { key: 'version', label: 'Ver.', w: 0.4 }, { key: 'published', label: 'Published' }, { key: 'viewed', label: 'First viewed' }, { key: 'acked', label: 'Acknowledged' }, { key: 'status', label: 'Status' }], rows });
    }
    if (parts.has('corrections')) {
      const rows = db.prepare('SELECT c.*, u.legal_name reviewer FROM correction_requests c LEFT JOIN users u ON u.id = c.reviewed_by WHERE c.user_id = ? ORDER BY c.id').all(t.id)
        .map((c) => ({ at: fmtDateTime(c.created_at), field: (CORRECTABLE.find((x) => x[0] === c.field) || [, c.field])[1], from: c.current_value, to: c.requested_value, status: c.status, reviewer: c.reviewer, reviewed: fmtDateTime(c.reviewed_at), note: c.review_note }));
      await addReport('04_Corrections', 'Correction Requests', { columns: [{ key: 'at', label: 'Requested' }, { key: 'field', label: 'Field' }, { key: 'from', label: 'Previous' }, { key: 'to', label: 'Requested' }, { key: 'status', label: 'Status', w: 0.6 }, { key: 'reviewer', label: 'Reviewed by' }, { key: 'reviewed', label: 'Reviewed' }, { key: 'note', label: 'Note' }], rows });
    }
    if (parts.has('notes')) {
      const rows = db.prepare('SELECT n.*, u.legal_name author FROM management_notes n JOIN users u ON u.id = n.author_id WHERE n.user_id = ? ORDER BY n.id').all(t.id).map((n) => ({ at: fmtDateTime(n.created_at), author: n.author, body: n.body }));
      await addReport('05_CONFIDENTIAL_Management_Notes', 'Confidential Management Notes', { columns: [{ key: 'at', label: 'Date' }, { key: 'author', label: 'Author' }, { key: 'body', label: 'Note', w: 4 }], rows });
    }
    const failures = [];
    if (parts.has('discipline')) {
      const D = require('./discipline');
      const recs = db.prepare("SELECT * FROM disciplinary_actions WHERE user_id = ? AND status <> 'draft' ORDER BY id").all(t.id);
      const who = (id) => { const x = id && db.prepare('SELECT legal_name FROM users WHERE id = ?').get(id); return x ? x.legal_name : ''; };
      const rows = [];
      for (const d of recs) {
        rows.push({ number: d.number, kind: d.action_type, at: fmtDateTime(d.issued_at), by: who(d.issued_by), text: `${d.title}\n${d.incident_date ? `Incident date: ${d.incident_date}\n` : ''}${d.description}${d.policy ? `\nPolicy: ${d.policy}` : ''}${d.expectations ? `\nExpectations: ${d.expectations}` : ''}${d.consequences ? `\nIf it continues: ${d.consequences}` : ''}`,
          status: `${D.STATUS[d.status][0]}${d.ack_at ? ` (signed "${d.ack_name}" ${fmtDateTime(d.ack_at)})` : ''}${d.refused_at ? ` (refusal recorded ${fmtDateTime(d.refused_at)}${d.witness ? `, witness ${d.witness}` : ''})` : ''}${d.void_at ? ` (withdrawn: ${d.void_reason})` : ''}` });
        for (const e of D.entries(db, d.id)) rows.push({ number: d.number, kind: D.KIND[e.kind], at: fmtDateTime(e.at), by: e.legal_name, text: e.body, status: '' });
        for (const fl of ops.filesFor(db, 'disciplinary_action', d.id)) {
          try { files.push({ name: `07_CONFIDENTIAL_Disciplinary_Records/${d.number}_${ops.safeName(fl.original_name)}`, buffer: fs.readFileSync(path.join(uploadDir, path.basename(fl.stored_name))), original: fl }); }
          catch { failures.push(`${d.number} attachment "${fl.original_name}" could not be read from storage.`); }
        }
      }
      await addReport('07_CONFIDENTIAL_Disciplinary_Records', 'Disciplinary Records', { columns: [{ key: 'number', label: 'Record', w: 0.6 }, { key: 'kind', label: 'Entry', w: 0.9 }, { key: 'at', label: 'Date', w: 0.9 }, { key: 'by', label: 'By', w: 0.9 }, { key: 'text', label: 'Text', w: 4 }, { key: 'status', label: 'Status', w: 1.3 }], rows });
    }
    if (parts.has('photo') && t.photo_file_id) {
      const pf = db.prepare('SELECT * FROM files WHERE id = ?').get(t.photo_file_id);
      try { files.push({ name: `06_Photo/${t.employee_number}_profile_photo${path.extname(pf.stored_name)}`, buffer: fs.readFileSync(path.join(uploadDir, pf.stored_name)), original: pf }); }
      catch { failures.push(`Profile photo (file id ${t.photo_file_id}) could not be read from storage.`); }
    }
    // Integrity manifest + index
    const sumOf = (b) => crypto.createHash('sha256').update(b).digest('hex');
    const index = files.map((x) => ({ file: x.name, bytes: x.buffer.length, sha256: sumOf(x.buffer), note: x.original ? `Original upload "${x.original.original_name}", stored checksum ${x.original.sha256}` : 'Generated from Crew Central records' }));
    const readme = `${m.companyName}\nEmployee documentation package\n\nPackage ID: ${number}\nEmployee: ${t.legal_name} [${t.employee_number}]\nPurpose: ${purpose}\nGenerated: ${m.generatedAt} by ${m.generatedBy}\n\nIncluded categories: ${[...parts].map((p) => PKG_PARTS.find(([k]) => k === p)[1]).join(', ')}\nNot included: ${PKG_PARTS.filter(([k]) => !parts.has(k)).map(([, l]) => l).join(', ') || 'none'}\n${failures.length ? `\nEXPORT FAILURES (not silently omitted):\n- ${failures.join('\n- ')}\n` : ''}\nSHA256SUMS.txt lists a checksum for every file so recipients can verify nothing changed after export.\n\n${m.confidentiality}\n`;
    db.prepare('INSERT INTO report_runs (number, report_key, title, format, filters_json, row_count, generated_by, generated_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(number, 'employee-package', def.title, 'zip', JSON.stringify({ employee: t.id, parts: [...parts], purpose }), files.length, req.user.id, nowIso());
    audit.log(req, 'report.employee_package', { entityType: 'user', entityId: t.id, after: { package: number, parts: [...parts], files: files.length, failures: failures.length }, reason: purpose });
    res.set('Cache-Control', 'private, no-store');
    res.attachment(`BackBreakersNW_EmployeeFile_${t.employee_number}_${number}.zip`);
    const zip = new ZipArchive({ zlib: { level: 6 } });
    zip.on('error', (e) => res.destroy(e));
    zip.pipe(res);
    zip.append(readme, { name: '00_README.txt' });
    zip.append(['file,bytes,sha256,note', ...index.map((i) => `"${i.file}",${i.bytes},${i.sha256},"${i.note.replace(/"/g, '""')}"`)].join('\r\n'), { name: '00_Document_Index.csv' });
    zip.append(index.map((i) => `${i.sha256}  ${i.file}`).join('\n') + '\n', { name: 'SHA256SUMS.txt' });
    files.forEach((x) => zip.append(x.buffer, { name: x.name }));
    await zip.finalize();
  } catch (e) { next(e); }
});

// Build one report as a file (used by packaged downloads such as the vehicle file). Recorded like any download.
async function reportFile(req, key, f, format = 'pdf') {
  const def = findReport(req, key, true);
  const result = runReport(req, def, f);
  const number = recordRun(req, def, format, f, result.rows.length);
  const m = meta(req, def, f, number);
  const buf = format === 'csv' ? Buffer.from(toCsv(result)) : format === 'xlsx' ? Buffer.from(await toXlsx(result, m)) : await toPdf(result, m);
  return { buf, number, title: def.title, rows: result.rows.length };
}

module.exports = Object.assign(r, { reportFile, canRun });
