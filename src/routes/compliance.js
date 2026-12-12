'use strict';
// UTC Audit and Compliance Center: dashboard, gap analysis, requirements, exceptions, regulatory library overview,
// renewal calendar, preservation holds and disposal authorizations (spec Part Seven).
const express = require('express');
const { rich, html, str, nowIso, fmtDate, fmtDateTime, displayName, isYmd, pacificToday, HttpError } = require('../util');
const { empNo } = require('../util');
const { csrfField, options, field, empty, pill, confirmAttr } = require('../ui');
const C = require('../compliance');
const ops = require('../ops');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const perm = (...p) => (req, res, next) => req.app.locals.auth.requirePerm(...p)(req, res, next);
const has = (req, p) => req.user.permissions.has(p);
const VIEW = ['compliance.view', 'compliance.manage', 'audits.manage', 'drivers.manage', 'holds.manage'];
const staff = (db) => db.prepare("SELECT id, legal_name, preferred_name, employee_number FROM users WHERE status = 'active' ORDER BY legal_name").all().map((u) => [u.id, `${displayName(u)}${empNo(u.employee_number, ' (', ')')}`]);
const admins = (db) => db.prepare(`SELECT DISTINCT u.id, u.legal_name, u.preferred_name, u.employee_number FROM users u JOIN role_permissions rp ON rp.role_id = u.role_id
  WHERE u.status = 'active' AND rp.permission IN ('compliance.manage','audits.manage','drivers.manage','documents.regulatory','fleet.manage') ORDER BY u.legal_name`).all().map((u) => [u.id, `${displayName(u)}${empNo(u.employee_number, ' (', ')')}`]);

// Sub-navigation shared by every Compliance Center page.
function nav(req, active) {
  const items = [['dash', '/compliance', 'Dashboard', 'compliance.view'], ['gaps', '/compliance/gaps', 'Gap analysis', 'compliance.view'], ['reqs', '/compliance/requirements', 'Requirements', 'compliance.view'],
    ['drivers', '/compliance/drivers', 'Driver qualification', ['drivers.view', 'drivers.manage']], ['library', '/compliance/library', 'Regulatory library', 'documents.regulatory'],
    ['renewals', '/compliance/renewals', 'Renewal calendar', 'compliance.view'], ['ca', '/compliance/corrective', 'Corrective actions', ['compliance.view', 'compliance.manage']],
    ['audits', '/compliance/audits', 'Audit cases', 'audits.manage'], ['packages', '/compliance/packages', 'Audit packages', 'audits.manage'],
    ['holds', '/compliance/holds', 'Preservation holds', ['holds.manage', 'retention.manage', 'compliance.view']]];
  return html`<nav class="tabs subnav no-print">${items.filter(([, , , p]) => [].concat(p).some((x) => has(req, x))).map(([k, href, l]) => html`<a class="${k === active ? 'active' : ''}" href="${href}">${l}</a>`)}</nav>`;
}
const head = (req, active, title, actions = '') => html`<div class="page-head"><div><div class="muted small">UTC Audit and Compliance Center</div><h1>${title}</h1></div>${actions ? html`<div class="btn-row">${actions}</div>` : ''}</div>${nav(req, active)}`;
const disclaimer = html`<p class="small muted disclaimer">${C.DISCLAIMER}</p>`;

// ================= Dashboard =================
r.get('/compliance', perm(...VIEW), (req, res) => {
  const { db } = req.app.locals;
  if (!has(req, 'compliance.view')) return res.redirect(has(req, 'audits.manage') ? '/compliance/audits' : has(req, 'drivers.manage') ? '/compliance/drivers' : '/compliance/holds');
  const d = C.dashboard(db);
  const tile = (label, value, href, level = '') => html`<a class="tile ${level}" href="${href}"><div class="tile-v">${value}</div><div class="tile-l">${label}</div></a>`;
  const lvl = (n, crit = false) => (n ? (crit ? 'critical' : 'attention') : '');
  res.page({
    title: 'UTC Audit & Compliance Center', wide: true,
    body: html`${head(req, 'dash', 'UTC Audit & Compliance Center', html`${has(req, 'audits.manage') ? html`<a class="btn btn-primary btn-lg" href="/compliance/packages/new">Generate UTC Audit Package</a><a class="btn" href="/compliance/audits/new">Open audit case</a>` : ''}`)}
    <div class="flash flash-info"><b>Internal documentation tool.</b> ${C.DISCLAIMER}</div>
    ${d.suggested ? html`<div class="flash flash-error"><b>${d.suggested} suggested requirement${d.suggested > 1 ? 's are' : ' is'} switched off until ownership confirms ${d.suggested > 1 ? 'they apply' : 'it applies'}.</b> <a href="/compliance/requirements">Review requirements</a></div>` : ''}
    <section class="card"><h2>Record Status</h2>
      <div class="status-strip">${C.STATUSES.map((s) => html`<a href="/compliance/gaps${['Missing', 'Incomplete', 'Expired', 'Pending Verification'].includes(s) ? `?status=${encodeURIComponent(s)}` : ''}" class="status-cell">${C.statusPill(s)}<b>${d.counts[s]}</b></a>`)}</div>
      <p class="small muted">Counts cover regulatory library documents, driver qualification records and every open gap found by the active requirements. Not Applicable includes switched-off requirements and documented exceptions.</p></section>
    <section class="tiles">
      ${tile('Required records configured', `${d.requirements.active} active`, '/compliance/requirements')}
      ${tile('Regulatory documents on file', d.available, '/compliance/library')}
      ${tile('Missing regulatory documents', d.missingDocs, '/compliance/gaps?type=document', lvl(d.missingDocs, true))}
      ${tile('Expired documents and DQ records', d.expiredDocs, '/compliance/renewals?status=Expired', lvl(d.expiredDocs, true))}
      ${tile('Expiring within 30 days', d.expiringDocs, '/compliance/renewals', lvl(d.expiringDocs))}
      ${tile('Missing vehicle inspections', d.inspections, '/compliance/gaps?type=inspections', lvl(d.inspections))}
      ${tile('Maintenance and vehicle dates', d.maintenance, '/compliance/gaps?type=pm', lvl(d.maintenance))}
      ${tile('Driver qualification concerns', d.drivers + d.pendingDrivers, '/compliance/drivers', lvl(d.drivers, true))}
      ${tile('Outstanding training and certifications', d.training, '/compliance/gaps?type=training', lvl(d.training))}
      ${tile('Overdue policy acknowledgments', d.acks, '/compliance/gaps?type=doc_acks', lvl(d.acks))}
      ${tile('Unresolved vehicle defects', d.defects, '/compliance/gaps?type=defects', lvl(d.defects, true))}
      ${tile('Open corrective actions', d.corrective, '/compliance/corrective', d.correctiveOverdue ? 'critical' : lvl(d.corrective))}
      ${tile('Missing estimate or authorization records', d.estimates, '/compliance/gaps?type=scope_estimate', lvl(d.estimates, true))}
      ${tile('Open regulatory requests', d.cases.length, '/compliance/audits', lvl(d.cases.filter((c) => !c.practice).length))}
      ${tile('Historical audit packages', d.packages, '/compliance/packages')}
      ${tile('Active preservation holds', d.holds, '/compliance/holds')}
    </section>
    <div class="cols">
      <section class="card"><h2>Upcoming Regulatory Deadlines</h2>
        ${d.deadlines.length ? html`<ul class="plain">${d.deadlines.map((x) => html`<li><span class="${x.due < pacificToday() ? 'txt-critical' : ''}">${fmtDate(x.due)}</span> · <a href="${x.link}">${x.label}</a></li>`)}</ul>` : empty('Nothing due in the next 30 days.')}
        <a href="/compliance/renewals">Full renewal calendar →</a></section>
      <section class="card"><h2>Open Audit Cases</h2>
        ${d.cases.length ? html`<ul class="plain">${d.cases.map((c) => html`<li>${c.practice ? pill('PRACTICE', 'muted') : ''} <a href="/compliance/audits/${c.id}">${c.number} ${c.name}</a> · ${c.authority} · ${pill(c.status, 'info')}${c.deadline ? html` · due ${fmtDate(c.deadline)}` : ''}</li>`)}</ul>` : empty('No open regulatory requests.')}
        ${has(req, 'audits.manage') ? html`<a href="/compliance/audits">All audit cases →</a>` : ''}</section>
    </div>
    <section class="card"><h2>Find Any Record</h2>
      <p class="small">Every module can be searched and downloaded without help from a developer. Each report has PDF, Excel and CSV downloads; record files are ZIP packages.</p>
      <ul class="link-grid">
        <li><a href="/reports#employees">Employees and rosters</a></li><li><a href="/compliance/drivers">Driver qualification files</a></li><li><a href="/reports#fleet">Vehicles and retired vehicles</a></li>
        <li><a href="/reports#vehicle-inspections">Inspections and defects</a></li><li><a href="/reports#maintenance">Maintenance and repairs</a></li><li><a href="/reports#equipment">Equipment checklists</a></li>
        <li><a href="/reports#crew-schedules">Jobs and crew assignments</a></li><li><a href="/reports#incidents">Incidents and accidents</a></li><li><a href="/reports#scope-changes">Scope changes and estimates</a></li>
        <li><a href="/reports#training">Training and certifications</a></li><li><a href="/reports#documents">Policies and acknowledgments</a></li><li><a href="/reports#security-audit">Administrative audit trail</a></li>
        <li><a href="/reports#compliance">Compliance reports</a></li><li><a href="/compliance/packages">Historical audit packages</a></li></ul></section>`,
  });
});

// ================= Gap analysis =================
// ---------- Owner only: remove gap lines while testing (Kris, 2026-12-12) ----------
const qsWith = (q, edit) => { const o = Object.fromEntries(Object.entries(q).filter(([k, v]) => k !== 'edit' && typeof v === 'string' && v)); if (edit) o.edit = edit; return new URLSearchParams(o).toString(); };
const ownerOnly = (req, res, next) => (req.user && req.user.isOwner ? next() : next(new HttpError(403, 'Only Owners can remove gap analysis lines.')));
const safeBack = (b) => (typeof b === 'string' && /^\/compliance\/gaps(\?|$)/.test(b) ? b : '/compliance/gaps');
r.post('/compliance/gaps/remove', login, ownerOnly, (req, res) => {
  const { db, audit } = req.app.locals;
  const keys = new Set([].concat(req.body.gap_keys || []).map((k) => String(k).slice(0, 300)));
  if (!keys.size) { res.flash('info', 'Check at least one line first.'); return res.redirect(safeBack(req.body.back)); }
  const byKey = new Map(C.gaps(db).map((g) => [g.rkey, g]));
  const ins = db.prepare('INSERT OR IGNORE INTO gap_removals (gap_key, record, requirement, removed_by, removed_at) VALUES (?,?,?,?,?)');
  let n = 0; const now = nowIso();
  db.transaction(() => { for (const k of keys) { const g = byKey.get(k); if (g && ins.run(k, g.record, `${g.req_number} · ${g.requirement}`, req.user.id, now).changes) n++; } })();
  audit.log(req, 'compliance.gaps_removed', { entityType: 'compliance_gaps', after: { count: n, keys: [...keys].slice(0, 200) }, reason: 'Removed by the Owner while testing' });
  res.flash('ok', `Removed ${n} line${n === 1 ? '' : 's'} from the gap analysis.`);
  res.redirect(safeBack(req.body.back));
});
r.get('/compliance/gaps/removed', login, ownerOnly, (req, res) => {
  const { db } = req.app.locals;
  const rows = db.prepare('SELECT g.*, u.legal_name, u.preferred_name FROM gap_removals g LEFT JOIN users u ON u.id = g.removed_by ORDER BY g.removed_at DESC').all();
  res.page({
    title: 'Removed Gap Lines', wide: true,
    body: html`<p><a href="/compliance/gaps">← Gap analysis</a></p><h1>Removed Gap Lines</h1>
    <p class="muted">These lines are hidden from the gap analysis. Restore them before real records go in, so the gap analysis shows everything again.</p>
    ${rows.length ? html`<form method="post" action="/compliance/gaps/restore" class="card stack">${csrfField(req)}
      <div class="btn-row"><label class="check"><input type="checkbox" data-check-all="gap_keys"> Select all</label><button class="btn btn-sm">Restore checked</button><button class="btn btn-sm btn-primary" name="all" value="1">Restore all</button></div>
      <div class="tbl-wrap"><table class="tbl small"><thead><tr><th></th><th>Line</th><th>Requirement</th><th>Removed</th></tr></thead><tbody>
      ${rows.map((g) => html`<tr><td><input type="checkbox" name="gap_keys" value="${g.gap_key}" aria-label="Select ${g.record}"></td><td>${g.record || g.gap_key}</td><td>${g.requirement || ''}</td><td>${fmtDate(g.removed_at)} · ${g.legal_name ? displayName(g) : ''}</td></tr>`)}</tbody></table></div></form>` : empty('Nothing has been removed.')}`,
  });
});
r.post('/compliance/gaps/restore', login, ownerOnly, (req, res) => {
  const { db, audit } = req.app.locals;
  let n;
  if (req.body.all) n = db.prepare('DELETE FROM gap_removals').run().changes;
  else { const del = db.prepare('DELETE FROM gap_removals WHERE gap_key = ?'); n = 0; for (const k of [].concat(req.body.gap_keys || [])) n += del.run(String(k)).changes; }
  audit.log(req, 'compliance.gaps_restored', { entityType: 'compliance_gaps', after: { count: n } });
  res.flash('ok', `Restored ${n} line${n === 1 ? '' : 's'}.`);
  res.redirect('/compliance/gaps');
});

r.get('/compliance/gaps', perm('compliance.view'), (req, res) => {
  const { db } = req.app.locals;
  const loc = Number(req.query.location) || null;
  const all = C.gaps(db, { location: loc });
  const types = req.query.type === 'pm' ? ['pm', 'vehicle_date'] : req.query.type === 'training' ? ['training', 'certification'] : req.query.type === 'scope_estimate' ? ['scope_estimate', 'scope_auth'] : req.query.type ? [req.query.type] : null;
  const showExc = req.query.excepted === '1';
  const rows = all.filter((g) => (!types || types.includes(g.type)) && (!req.query.status || g.status === req.query.status) && (showExc ? !!g.exception : !g.exception));
  const snaps = db.prepare('SELECT s.*, u.legal_name, u.preferred_name FROM gap_snapshots s JOIN users u ON u.id = s.created_by ORDER BY s.id DESC LIMIT 5').all();
  const qs = new URLSearchParams(Object.entries({ location: loc || '' }).filter(([, v]) => v)).toString();
  const owner = !!req.user.isOwner; const editMode = owner && req.query.edit === '1' && !showExc;
  const removedN = owner ? db.prepare('SELECT COUNT(*) c FROM gap_removals').get().c : 0;
  res.page({
    title: 'Compliance Gap Analysis', wide: true,
    body: html`${head(req, 'gaps', 'Compliance gap analysis', html`<a class="btn" href="/reports/compliance-gaps?run=1${qs ? `&${qs}` : ''}">Download gap report</a>`)}
    <p class="muted">Each line is an expected record that is missing, expired, incomplete or waiting for verification, based on the <a href="/compliance/requirements">requirements management has switched on</a>. Nothing here creates or back-fills records. Fix the underlying record, open a corrective action, or document why the item does not apply.</p>
    <form class="filters" method="get">
      <select name="type" aria-label="Kind">${options(Object.entries(C.CHECK_TYPES).map(([k, v]) => [k, v.label]), req.query.type, { blank: 'All kinds' })}</select>
      <select name="status" aria-label="Status">${options(['Missing', 'Expired', 'Incomplete', 'Pending Verification'], req.query.status, { blank: 'Any status' })}</select>
      <select name="location" aria-label="Location">${options(db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all().map((l) => [l.id, l.name]), loc, { blank: 'All locations' })}</select>
      <label class="check"><input type="checkbox" name="excepted" value="1" ${showExc ? 'checked' : ''}> Show documented exceptions instead</label>
      <button class="btn">Apply</button></form>
    ${owner && removedN ? html`<div class="banner warn">${removedN} gap line${removedN === 1 ? ' is' : 's are'} removed from this list (testing). <a href="/compliance/gaps/removed">See or restore removed lines</a></div>` : ''}
    <section class="card"><div class="row-between"><h2>${showExc ? 'Documented exceptions' : 'Open gaps'} <span class="count">${rows.length}</span></h2>
      ${owner && rows.length && !showExc ? (editMode ? html`<a class="btn btn-sm" href="?${qsWith(req.query, null)}">Done editing</a>` : html`<a class="btn btn-sm" href="?${qsWith(req.query, '1')}">Edit (remove lines)</a>`) : ''}</div>
      ${editMode ? html`<form method="post" action="/compliance/gaps/remove" id="gap-remove" class="box stack-sm"><div class="btn-row">${csrfField(req)}<input type="hidden" name="back" value="${req.originalUrl}">
        <label class="check" style="white-space:nowrap"><input type="checkbox" data-check-all="gap_keys"> Select all shown</label>
        <button class="btn btn-danger btn-sm" data-confirm="Remove the checked lines from the gap analysis? You can restore them later from the removed list.">Remove checked</button></div>
        <span class="small muted">Owner only. Removing a line hides it from the gap analysis, dashboard counts and reports. It doesn't delete any employee, vehicle or job record.</span></form>` : ''}
      ${rows.length ? html`<div class="tbl-wrap"><table class="tbl small"><thead><tr>${editMode ? html`<th></th>` : ''}<th>Status</th><th>Missing or flagged record</th><th>Employee</th><th>Vehicle</th><th>Job</th><th>Expected by</th><th>Why flagged</th><th>Responsible</th><th>Action</th></tr></thead><tbody>
        ${rows.slice(0, 400).map((g) => html`<tr>${editMode ? html`<td><input type="checkbox" name="gap_keys" value="${g.rkey}" form="gap-remove" aria-label="Select ${g.record}"></td>` : ''}<td>${g.exception ? pill(g.shown, 'muted') : C.statusPill(g.status)}</td>
          <td>${g.link ? html`<a href="${g.link}">${g.record}</a>` : g.record}<div class="muted">${g.req_number} · ${g.requirement}</div></td>
          <td>${g.employee}</td><td>${g.vehicle}</td><td>${g.job}</td><td>${fmtDate(g.expected)}</td>
          <td>${g.exception ? html`${g.exception.reason}${g.exception.external_system ? html`<div class="muted">Kept in: ${g.exception.external_system}${g.exception.external_location ? `, ${g.exception.external_location}` : ''}</div>` : ''}<div class="muted">Recorded by ${displayName(g.exception)} ${fmtDate(g.exception.recorded_at)}</div>` : g.reason}</td>
          <td>${g.assigned}</td>
          <td>${g.ca ? html`<a href="/compliance/corrective/${g.ca.id}">${g.ca.number}</a> ${pill(g.ca.status, 'info')}` : ''}
            ${has(req, 'compliance.manage') && !g.exception ? html`<details class="gap-act"><summary>Act on this</summary>
              ${!g.ca ? html`<form method="post" action="/compliance/corrective/from-gap" class="stack">${csrfField(req)}<input type="hidden" name="gap_key" value="${g.key}"><input type="hidden" name="req_id" value="${g.req_id}">
                <input type="hidden" name="user_id" value="${g.user_id || ''}"><input type="hidden" name="vehicle_id" value="${g.vehicle_id || ''}"><input type="hidden" name="job_id" value="${g.job_id || ''}">
                <input type="hidden" name="issue" value="${`${g.record}: ${g.reason}`}"><input type="hidden" name="required_action" value="${g.action || 'Correct the record.'}">
                <button class="btn btn-sm">Open corrective action</button></form>` : ''}
              <form method="post" action="/compliance/exceptions" class="stack">${csrfField(req)}<input type="hidden" name="gap_key" value="${g.key}"><input type="hidden" name="req_id" value="${g.req_id}"><input type="hidden" name="back" value="${req.originalUrl}">
                <select name="kind" aria-label="Kind">${options(Object.entries(C.EXC_KINDS), 'external')}</select>
                <input name="reason" required maxlength="500" placeholder="Reason (required)">
                <input name="external_system" maxlength="120" placeholder="External system, e.g. SmartMoving (if kept elsewhere)">
                <input name="external_location" maxlength="200" placeholder="Where exactly (optional)">
                <label class="small">Review again by <input type="date" name="expires_on"></label>
                <button class="btn btn-sm">Record exception</button></form></details>` : ''}
            ${has(req, 'compliance.manage') && g.exception ? html`<form method="post" action="/compliance/exceptions/${g.exception.id}/revoke" class="inline">${csrfField(req)}<input type="hidden" name="back" value="${req.originalUrl}"><input name="revoke_reason" required maxlength="300" placeholder="Why revoke?"><button class="btn btn-sm">Revoke</button></form>` : ''}</td></tr>`)}
        </tbody></table></div>${rows.length > 400 ? html`<p class="small">Showing 400 of ${rows.length}. The downloadable gap report has every line.</p>` : ''}` : empty(showExc ? 'No documented exceptions.' : 'No open gaps for the active requirements. This does not by itself mean the company is compliant.')}
    </section>
    ${has(req, 'compliance.manage') ? html`<section class="card"><h2>Save a Snapshot</h2><p class="small">Saves the current list of gaps exactly as shown now, so you can later show what was outstanding on this date.</p>
      <form method="post" action="/compliance/gaps/snapshot" class="row-form">${csrfField(req)}<input name="note" maxlength="200" placeholder="Note (optional), e.g. Quarterly internal review"><button class="btn">Save snapshot</button></form>
      ${snaps.length ? html`<ul class="plain small">${snaps.map((s) => html`<li>${s.number} · ${fmtDateTime(s.created_at)} · ${displayName(s)} · ${s.open_count} open of ${s.total_count}${s.note ? ` · ${s.note}` : ''} · <a href="/reports/gap-snapshot?snapshot=${s.id}&run=1">View</a></li>`)}</ul>` : ''}</section>` : ''}
    ${disclaimer}`,
  });
});

r.post('/compliance/gaps/snapshot', perm('compliance.manage'), (req, res) => {
  const { db, audit, svc } = req.app.locals;
  const rows = C.gaps(db);
  const number = svc.nextNumber('gap_snapshots', 'GAP-');
  const slim = rows.map((g) => ({ key: g.key, req: g.req_number, requirement: g.requirement, record: g.record, employee: g.employee, vehicle: g.vehicle, job: g.job, expected: g.expected, reason: g.reason, status: g.status, exception: g.exception ? C.EXC_KINDS[g.exception.kind] : null, assigned: g.assigned, action: g.action }));
  const id = db.prepare('INSERT INTO gap_snapshots (number, note, rows_json, open_count, total_count, created_by, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(number, str(req.body.note, 200) || null, JSON.stringify(slim), slim.filter((x) => !x.exception).length, slim.length, req.user.id, nowIso()).lastInsertRowid;
  audit.log(req, 'compliance.gap_snapshot', { entityType: 'gap_snapshot', entityId: Number(id), after: { number, open: slim.filter((x) => !x.exception).length, total: slim.length } });
  res.flash('ok', `Snapshot ${number} saved.`);
  res.redirect('/compliance/gaps');
});

// ================= Exceptions =================
const backTo = (b, dflt) => (typeof b === 'string' && /^\/compliance[\w/?=&%.-]*$/.test(b) ? b : dflt);
r.post('/compliance/exceptions', perm('compliance.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const key = str(req.body.gap_key, 200); const reason = str(req.body.reason, 500);
  const kind = Object.keys(C.EXC_KINDS).includes(req.body.kind) ? req.body.kind : null;
  if (!key || !reason || !kind) return next(new HttpError(400, 'Choose the kind of exception and give a reason.'));
  const exp = isYmd(req.body.expires_on) ? req.body.expires_on : null;
  const reqId = Number(req.body.req_id) || null;
  if (db.prepare('SELECT 1 FROM compliance_exceptions WHERE gap_key = ? AND revoked_at IS NULL AND (expires_on IS NULL OR expires_on >= ?)').get(key, pacificToday())) return next(new HttpError(400, 'An exception is already recorded for this item.'));
  const id = db.prepare('INSERT INTO compliance_exceptions (gap_key, requirement_id, kind, reason, external_system, external_location, expires_on, recorded_by, recorded_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(key, reqId, kind, reason, str(req.body.external_system, 120) || null, str(req.body.external_location, 200) || null, exp, req.user.id, nowIso()).lastInsertRowid;
  audit.log(req, 'compliance.exception_recorded', { entityType: 'compliance_exception', entityId: Number(id), after: { gap_key: key, kind, expires_on: exp }, reason });
  res.flash('ok', 'Exception recorded. It stays on the record and appears in the exceptions report.');
  res.redirect(backTo(req.body.back, '/compliance/gaps'));
});
r.post('/compliance/exceptions/:id/revoke', perm('compliance.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const e = db.prepare('SELECT * FROM compliance_exceptions WHERE id = ?').get(Number(req.params.id));
  const why = str(req.body.revoke_reason, 300);
  if (!e || e.revoked_at) return next(new HttpError(404, 'Exception not found.'));
  if (!why) return next(new HttpError(400, 'Give a reason for revoking it.'));
  db.prepare('UPDATE compliance_exceptions SET revoked_by = ?, revoked_at = ?, revoke_reason = ? WHERE id = ?').run(req.user.id, nowIso(), why, e.id);
  audit.log(req, 'compliance.exception_revoked', { entityType: 'compliance_exception', entityId: e.id, reason: why });
  res.flash('ok', 'Exception revoked. The item counts as a gap again.');
  res.redirect(backTo(req.body.back, '/compliance/gaps?excepted=1'));
});

// ================= Requirements =================
function paramFields(req, type, p = {}) {
  const { db } = req.app.locals;
  const D = require('./documents');
  switch (type) {
    case 'document': return html`${field('Document category', html`<select name="p_category" required>${options([...D.REGULATORY], p.category, { blank: 'Choose…' })}</select>`)}
      ${field('Needed', html`<select name="p_per">${options([['', 'Once for the company'], ['location', 'For each location'], ['vehicle', 'For each active vehicle']], p.per || '')}</select>`)}`;
    case 'driver_item': return field('Driver qualification item', html`<select name="p_item_type_id" required>${options(db.prepare("SELECT id, name FROM dq_item_types WHERE status = 'active' ORDER BY sort").all().map((x) => [x.id, x.name]), p.item_type_id, { blank: 'Choose…' })}</select>`);
    case 'vehicle_date': return field('Date on the vehicle record', html`<select name="p_field">${options(Object.entries(C.VEHICLE_DATES), p.field)}</select>`);
    case 'inspections': case 'driver_assignment': return field('Look back (days)', html`<input type="number" name="p_days" min="1" max="366" value="${p.days || 30}">`);
    case 'training': return field('Course (blank = every assigned course)', html`<select name="p_course_id">${options(db.prepare("SELECT id, title FROM courses WHERE status = 'published' ORDER BY title").all().map((x) => [x.id, x.title]), p.course_id, { blank: 'Every assigned course' })}</select>`);
    default: return '';
  }
}
function readParams(type, b) {
  switch (type) {
    case 'document': { const D = require('./documents'); if (!D.REGULATORY.has(b.p_category)) throw new HttpError(400, 'Choose a regulatory document category.'); return { category: b.p_category, ...(['location', 'vehicle'].includes(b.p_per) ? { per: b.p_per } : {}) }; }
    case 'driver_item': { const n = Number(b.p_item_type_id); if (!n) throw new HttpError(400, 'Choose the driver qualification item.'); return { item_type_id: n }; }
    case 'vehicle_date': return { field: C.VEHICLE_DATES[b.p_field] ? b.p_field : 'registration_exp' };
    case 'inspections': case 'driver_assignment': return { days: Math.min(Math.max(Number(b.p_days) || 30, 1), 366) };
    case 'training': return Number(b.p_course_id) ? { course_id: Number(b.p_course_id) } : {};
    default: return {};
  }
}
const paramText = (db, q) => {
  const p = C.json(q.params_json);
  if (q.check_type === 'document') return `${p.category}${p.per ? ` (each ${p.per})` : ''}`;
  if (q.check_type === 'driver_item') return (db.prepare('SELECT name FROM dq_item_types WHERE id = ?').get(p.item_type_id) || {}).name || '';
  if (q.check_type === 'vehicle_date') return C.VEHICLE_DATES[p.field] || '';
  if (p.days) return `Last ${p.days} days`;
  if (p.course_id) return (db.prepare('SELECT title FROM courses WHERE id = ?').get(p.course_id) || {}).title || '';
  return '';
};

r.get('/compliance/requirements', perm('compliance.view'), (req, res) => {
  const { db } = req.app.locals;
  const reqs = db.prepare('SELECT q.*, u.legal_name, u.preferred_name, c.legal_name c_legal, c.preferred_name c_pref FROM compliance_requirements q LEFT JOIN users u ON u.id = q.responsible_id LEFT JOIN users c ON c.id = q.confirmed_by ORDER BY q.status, q.id').all();
  const counts = new Map(); for (const g of C.gaps(db)) if (!g.exception) counts.set(g.req_id, (counts.get(g.req_id) || 0) + 1);
  const manage = has(req, 'compliance.manage');
  res.page({
    title: 'Compliance Requirements', wide: true,
    body: html`${head(req, 'reqs', 'Compliance requirements', manage ? html`<a class="btn btn-primary" href="/compliance/requirements/new">Add requirement</a>` : '')}
    <p class="muted">Requirements tell the gap analysis which records BackBreakersNW expects to have. Ownership decides which ones apply, based on the company's operating authority, vehicles and policies. Suggested requirements stay switched off until someone confirms them; nothing regulatory is assumed.</p>
    <section class="card"><div class="tbl-wrap"><table class="tbl small"><thead><tr><th>ID</th><th>Requirement</th><th>What it checks</th><th>Detail</th><th>Basis</th><th>Responsible</th><th>Status</th><th>Open gaps</th></tr></thead><tbody>
      ${reqs.map((q) => html`<tr class="${q.status === 'inactive' ? 'muted-row' : ''}"><td>${manage ? html`<a href="/compliance/requirements/${q.id}">${q.number}</a>` : q.number}</td><td><b>${q.name}</b></td><td>${(C.CHECK_TYPES[q.check_type] || {}).label}</td>
        <td>${paramText(db, q)}</td><td>${q.basis || html`<span class="muted">Not recorded</span>`}</td><td>${q.legal_name ? displayName(q) : ''}</td>
        <td>${q.status === 'active' ? pill('Active', 'ok') : q.is_suggested && !q.confirmed_at ? pill('Suggested: confirm first', 'important') : pill('Not applicable / off', 'muted')}${q.confirmed_at ? html`<div class="muted">Confirmed by ${displayName({ legal_name: q.c_legal, preferred_name: q.c_pref })} ${fmtDate(q.confirmed_at)}</div>` : ''}</td>
        <td>${q.status === 'active' ? html`<a href="/compliance/gaps?type=${q.check_type}">${counts.get(q.id) || 0}</a>` : ''}</td></tr>`)}
    </tbody></table></div></section>${disclaimer}`,
  });
});
function reqForm(req, q, action) {
  const { db } = req.app.locals;
  const type = q.check_type || req.query.type || '';
  return html`<form method="${type ? 'post' : 'get'}" action="${type ? action : ''}" class="card stack">${type ? csrfField(req) : ''}
    ${field('What should be checked', html`<select name="${type ? 'check_type_view' : 'type'}" ${type ? 'disabled' : ''} required>${options(Object.entries(C.CHECK_TYPES).map(([k, v]) => [k, v.label]), type, { blank: 'Choose…' })}</select>`, type && !q.id ? html`<a href="/compliance/requirements/new">Choose a different kind</a>` : '')}
    ${type ? html`<input type="hidden" name="check_type" value="${type}">
      ${field('Requirement name', html`<input name="name" required maxlength="200" value="${q.name || ''}">`)}
      ${paramFields(req, type, C.json(q.params_json))}
      ${field('Basis (regulation, policy, insurer or legal guidance this comes from)', html`<input name="basis" maxlength="300" value="${q.basis || ''}" placeholder="e.g. WAC section, insurance policy condition, company policy">`, 'Record where the requirement comes from so an auditor can see why it is tracked.')}
      ${field('Corrective action required when a gap is found', html`<input name="corrective_text" maxlength="300" value="${q.corrective_text || ''}">`)}
      ${field('Responsible administrator', html`<select name="responsible_id">${options(admins(db), q.responsible_id, { blank: 'Not assigned' })}</select>`)}
      ${field('Status', html`<select name="status">${options([['active', 'Active: count it in the gap analysis'], ['inactive', 'Off / not applicable to our operations']], q.status || 'active')}</select>`)}
      ${q.is_suggested && !q.confirmed_at ? html`<label class="check"><input type="checkbox" name="confirm" value="1"> I confirm this requirement applies (or does not apply) to BackBreakersNW's operations.</label>` : ''}
      ${q.id ? field('Reason for the change (saved in the audit log)', html`<input name="reason" maxlength="300">`) : ''}
      <div class="btn-row"><button class="btn btn-primary">Save requirement</button><a class="btn btn-quiet" href="/compliance/requirements">Cancel</a></div>` : html`<button class="btn">Continue</button>`}
  </form>`;
}
r.get('/compliance/requirements/new', perm('compliance.manage'), (req, res) => {
  res.page({ title: 'Add Requirement', body: html`${head(req, 'reqs', 'Add a compliance requirement')}${reqForm(req, {}, '/compliance/requirements')}` });
});
r.get('/compliance/requirements/:id', perm('compliance.manage'), (req, res, next) => {
  const q = req.app.locals.db.prepare('SELECT * FROM compliance_requirements WHERE id = ?').get(Number(req.params.id));
  if (!q) return next(new HttpError(404, 'Requirement not found.'));
  res.page({ title: q.name, body: html`${head(req, 'reqs', `${q.number} · ${q.name}`)}${reqForm(req, q, `/compliance/requirements/${q.id}`)}` });
});
function readReq(req) {
  const b = req.body; const type = C.CHECK_TYPES[b.check_type] ? b.check_type : null;
  if (!type) throw new HttpError(400, 'Choose what should be checked.');
  const name = str(b.name, 200); if (!name) throw new HttpError(400, 'Give the requirement a name.');
  return { check_type: type, name, params_json: JSON.stringify(readParams(type, b)), basis: str(b.basis, 300) || null, corrective_text: str(b.corrective_text, 300) || null,
    responsible_id: Number(b.responsible_id) || null, status: b.status === 'inactive' ? 'inactive' : 'active' };
}
r.post('/compliance/requirements', perm('compliance.manage'), (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  let f; try { f = readReq(req); } catch (e) { return next(e); }
  const now = nowIso();
  const id = db.prepare(`INSERT INTO compliance_requirements (number, name, check_type, params_json, basis, corrective_text, responsible_id, status, confirmed_by, confirmed_at, created_by, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(svc.nextNumber('compliance_requirements', 'REQ-'), f.name, f.check_type, f.params_json, f.basis, f.corrective_text, f.responsible_id, f.status, req.user.id, now, req.user.id, now, now).lastInsertRowid;
  audit.log(req, 'compliance.requirement_created', { entityType: 'compliance_requirement', entityId: Number(id), after: f });
  res.flash('ok', 'Requirement added.');
  res.redirect('/compliance/requirements');
});
r.post('/compliance/requirements/:id', perm('compliance.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const q = db.prepare('SELECT * FROM compliance_requirements WHERE id = ?').get(Number(req.params.id));
  if (!q) return next(new HttpError(404, 'Requirement not found.'));
  let f; try { f = readReq({ body: { ...req.body, check_type: q.check_type } }); } catch (e) { return next(e); }
  if (q.is_suggested && !q.confirmed_at && f.status === 'active' && !req.body.confirm) return next(new HttpError(400, 'Tick the confirmation box before switching on a suggested requirement.'));
  const confirm = req.body.confirm || (!q.is_suggested && !q.confirmed_at);
  const { diff } = require('../audit');
  const ch = diff(q, f, Object.keys(f));
  db.prepare(`UPDATE compliance_requirements SET name = ?, params_json = ?, basis = ?, corrective_text = ?, responsible_id = ?, status = ?, confirmed_by = COALESCE(?, confirmed_by), confirmed_at = COALESCE(?, confirmed_at), updated_at = ? WHERE id = ?`)
    .run(f.name, f.params_json, f.basis, f.corrective_text, f.responsible_id, f.status, confirm ? req.user.id : null, confirm ? nowIso() : null, nowIso(), q.id);
  audit.log(req, 'compliance.requirement_updated', { entityType: 'compliance_requirement', entityId: q.id, before: ch.before, after: { ...ch.after, confirmed: !!req.body.confirm }, reason: str(req.body.reason, 300) || null });
  res.flash('ok', 'Requirement saved.');
  res.redirect('/compliance/requirements');
});

// ================= Regulatory library overview =================
r.get('/compliance/library', perm('documents.regulatory'), (req, res) => {
  const { db } = req.app.locals;
  const D = require('./documents');
  const today = pacificToday();
  const reqCats = new Map(db.prepare("SELECT params_json, status FROM compliance_requirements WHERE check_type = 'document'").all().map((q) => [C.json(q.params_json).category, q.status]));
  const rows = [...D.REGULATORY].map((cat) => {
    const docs = db.prepare("SELECT * FROM documents WHERE category = ? AND status = 'active'").all(cat);
    return { cat, n: docs.length, expired: docs.filter((d) => d.expiration_date && d.expiration_date < today).length, soon: docs.filter((d) => D.expiryStatus(d) === 'Expiring Soon').length,
      pending: docs.filter((d) => d.verification_status === 'pending').length, verified: docs.filter((d) => d.verification_status === 'verified').length, req: reqCats.get(cat) };
  });
  res.page({
    title: 'Regulatory Document Library', wide: true,
    body: html`${head(req, 'library', 'Regulatory document library', html`<a class="btn btn-primary" href="/admin/documents/new">Upload document</a><a class="btn" href="/admin/documents/download?library=regulatory&versions=all">Download entire library (ZIP)</a>`)}
    <p class="muted">Each regulatory document keeps its issuing organization, reference number, effective and expiration dates, location, employee or vehicle, verification and every earlier version. Use <a href="/compliance/requirements">requirements</a> to say which categories apply to BackBreakersNW.</p>
    <section class="card"><div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Category</th><th>Required?</th><th>On file</th><th>Verified</th><th>Pending verification</th><th>Expiring soon</th><th>Expired</th><th></th></tr></thead><tbody>
      ${rows.map((x) => html`<tr><td><a href="/admin/documents?library=regulatory&category=${encodeURIComponent(x.cat)}">${x.cat}</a></td>
        <td>${x.req === 'active' ? pill('Required', 'ok') : x.req === 'inactive' ? pill('Off / suggested', 'muted') : html`<span class="muted">Not configured</span>`}</td>
        <td>${x.n}</td><td>${x.verified}</td><td class="${x.pending ? 'txt-important' : ''}">${x.pending}</td><td class="${x.soon ? 'txt-important' : ''}">${x.soon}</td><td class="${x.expired ? 'txt-critical' : ''}">${x.expired}</td>
        <td>${x.n ? html`<a class="btn btn-sm" href="/admin/documents/download?category=${encodeURIComponent(x.cat)}&versions=all">Download</a>` : ''}</td></tr>`)}
    </tbody></table></div></section>${disclaimer}`,
  });
});

// ================= Renewal calendar =================
r.get('/compliance/renewals', perm('compliance.view'), (req, res) => {
  const { db } = req.app.locals;
  const days = req.query.days === 'all' ? null : Number(req.query.days) || 120;
  const rows = C.renewals(db, { days }).filter((x) => !req.query.status || x.status === req.query.status).filter((x) => !req.query.mine || x.responsible_id === req.user.id);
  const manage = has(req, 'compliance.manage');
  const people = admins(db);
  const hist = db.prepare('SELECT h.*, u.legal_name, u.preferred_name FROM renewal_completions h LEFT JOIN users u ON u.id = h.completed_by ORDER BY h.id DESC LIMIT 10').all();
  const months = [...new Set(rows.map((x) => x.due.slice(0, 7)))];
  res.page({
    title: 'Renewal Calendar', wide: true,
    body: html`${head(req, 'renewals', 'Regulatory renewal calendar', html`${manage ? html`<a class="btn btn-primary" href="/compliance/renewals/items/new">Add renewal item</a>` : ''}<a class="btn" href="/reports/renewal-calendar?run=1">Download calendar</a>`)}
    <p class="muted">Operating authority, insurance, registrations, annual inspections, driver licenses and medical certificates, certifications, refresher training and anything else you add. Reminders go to the responsible person on this schedule: <b>${C.settingsOf(db).compliance_reminder_days}</b> days (negative = after expiration). Documents use their own reminder settings.</p>
    <form class="filters" method="get">
      <select name="days" aria-label="Window">${options([['30', 'Next 30 days'], ['60', 'Next 60 days'], ['120', 'Next 120 days'], ['365', 'Next 12 months'], ['all', 'Everything']], String(req.query.days || '120'))}</select>
      <select name="status" aria-label="Status">${options(['Expired', 'Expiring Soon', 'Current'], req.query.status, { blank: 'Any status' })}</select>
      <label class="check"><input type="checkbox" name="mine" value="1" ${req.query.mine ? 'checked' : ''}> Only mine</label><button class="btn">Apply</button></form>
    ${rows.length ? months.map((m) => html`<section class="card"><h2>${new Date(`${m}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })}</h2>
      <div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Due</th><th>Item</th><th>Type</th><th>Status</th><th>Responsible</th></tr></thead><tbody>
      ${rows.filter((x) => x.due.startsWith(m)).map((x) => html`<tr><td class="${x.status === 'Expired' ? 'txt-critical' : ''}">${fmtDate(x.due)}<div class="muted">${x.days_left < 0 ? `${-x.days_left} days ago` : x.days_left === 0 ? 'today' : `in ${x.days_left} days`}</div></td>
        <td><a href="${x.link}">${x.label}</a></td><td>${x.type}<div class="muted">${x.category}</div></td><td>${C.statusPill(x.status)}</td>
        <td>${manage && !x.fixed_resp ? html`<form method="post" action="/compliance/renewals/assign" class="inline">${csrfField(req)}<input type="hidden" name="entity_type" value="${x.entity_type}"><input type="hidden" name="entity_id" value="${x.entity_id}"><input type="hidden" name="kind" value="${x.kind}">
          <select name="user_id" aria-label="Responsible" data-autosubmit>${options(people, x.responsible_id, { blank: 'Not assigned' })}</select><noscript><button class="btn btn-sm">Save</button></noscript></form>` : x.responsible || html`<span class="muted">Not assigned</span>`}</td></tr>`)}
      </tbody></table></div></section>`) : html`<section class="card">${empty('Nothing with an expiration date in this window.')}</section>`}
    <section class="card"><h2>Recent Renewals Completed</h2>${hist.length ? html`<ul class="plain small">${hist.map((h) => html`<li>${fmtDateTime(h.completed_at)} · ${h.label}: ${fmtDate(h.old_due)} → ${fmtDate(h.new_due)}${h.legal_name ? ` · ${displayName(h)}` : ''}${h.note ? ` · ${h.note}` : ''}</li>`)}</ul>` : empty('None recorded yet.')}
      <a href="/reports/renewal-history?run=1">Renewal completion history →</a></section>`,
  });
});
r.post('/compliance/renewals/assign', perm('compliance.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const t = ['vehicle', 'dq_record', 'certification', 'training_completion'].includes(req.body.entity_type) ? req.body.entity_type : null;
  const id = Number(req.body.entity_id); const kind = str(req.body.kind, 40); const uid = Number(req.body.user_id) || null;
  if (!t || !id || !kind) return next(new HttpError(400, 'Unknown renewal item.'));
  if (uid) db.prepare('INSERT INTO renewal_assignments (entity_type, entity_id, kind, user_id, assigned_by, assigned_at) VALUES (?,?,?,?,?,?) ON CONFLICT(entity_type, entity_id, kind) DO UPDATE SET user_id = excluded.user_id, assigned_by = excluded.assigned_by, assigned_at = excluded.assigned_at').run(t, id, kind, uid, req.user.id, nowIso());
  else db.prepare('DELETE FROM renewal_assignments WHERE entity_type = ? AND entity_id = ? AND kind = ?').run(t, id, kind);
  audit.log(req, 'compliance.renewal_assigned', { entityType: t, entityId: id, after: { kind, user_id: uid } });
  if (uid && uid !== req.user.id) req.app.locals.svc.notify([uid], { kind: 'expiration', title: 'You are responsible for a renewal', body: 'See the renewal calendar for the due date.', link: '/compliance/renewals?mine=1' });
  res.flash('ok', 'Responsibility saved.');
  res.redirect('/compliance/renewals');
});

const ITEM_CATS = ['Operating authority', 'Insurance', 'Regulatory filing', 'Vehicle registration', 'Annual vehicle inspection', 'Business license', 'Tariff', 'Other compliance documentation'];
function itemForm(req, it) {
  const { db } = req.app.locals;
  return html`<form method="post" action="${it.id ? `/compliance/renewals/items/${it.id}` : '/compliance/renewals/items'}" class="card stack">${csrfField(req)}
    ${field('Name', html`<input name="name" required maxlength="200" value="${it.name || ''}" placeholder="e.g. UTC annual report and regulatory fee">`)}
    <div class="grid-2">${field('Category', html`<select name="category">${options(ITEM_CATS, it.category)}</select>`)}${field('Next due date', html`<input type="date" name="due_date" required value="${it.due_date || ''}">`)}</div>
    ${field('Details', html`<textarea data-rich name="description" rows="3" maxlength="1000">${it.description || ''}</textarea>`)}
    <div class="grid-2">${field('Responsible administrator', html`<select name="responsible_id">${options(admins(db), it.responsible_id, { blank: 'Not assigned' })}</select>`)}
      ${field('Reminder days (blank = company default)', html`<input name="reminder_days" maxlength="60" value="${it.reminder_days || ''}" placeholder="90,60,30,14,7,0,-7">`)}</div>
    <div class="btn-row"><button class="btn btn-primary">Save</button><a class="btn btn-quiet" href="/compliance/renewals">Cancel</a></div></form>`;
}
r.get('/compliance/renewals/items/new', perm('compliance.manage'), (req, res) => res.page({ title: 'Add Renewal Item', body: html`${head(req, 'renewals', 'Add renewal item')}${itemForm(req, {})}` }));
r.get('/compliance/renewals/items/:id', perm('compliance.view'), (req, res, next) => {
  const { db } = req.app.locals;
  const it = db.prepare('SELECT * FROM renewal_items WHERE id = ?').get(Number(req.params.id));
  if (!it) return next(new HttpError(404, 'Renewal item not found.'));
  const hist = db.prepare("SELECT h.*, u.legal_name, u.preferred_name FROM renewal_completions h LEFT JOIN users u ON u.id = h.completed_by WHERE h.entity_type = 'renewal_item' AND h.entity_id = ? ORDER BY h.id DESC").all(it.id);
  const manage = has(req, 'compliance.manage');
  res.page({
    title: it.name,
    body: html`${head(req, 'renewals', `${it.number} · ${it.name}`)}
    <section class="card"><dl class="kv"><dt>Category</dt><dd>${it.category}</dd><dt>Next due</dt><dd>${fmtDate(it.due_date)}</dd><dt>Responsible</dt><dd>${C.nameOf(db, it.responsible_id) || 'Not assigned'}</dd><dt>Status</dt><dd>${it.status}</dd>${it.description ? html`<dt>Details</dt><dd class="pre">${rich(it.description)}</dd>` : ''}</dl></section>
    ${manage && it.status === 'active' ? html`<section class="card"><h2>Record the Renewal</h2><form method="post" action="/compliance/renewals/items/${it.id}/renew" class="stack">${csrfField(req)}
      <div class="grid-2">${field('New due date', html`<input type="date" name="new_due" required>`)}${field('Note (what was filed or renewed, reference number)', html`<input name="note" maxlength="300" required>`)}</div>
      <p class="small muted">Upload the renewed document to the regulatory library so it is preserved with the record.</p><div><button class="btn btn-primary">Record renewal</button></div></form></section>
      <section class="card"><h2>Edit</h2>${itemForm(req, it)}<form method="post" action="/compliance/renewals/items/${it.id}/archive" class="inline">${csrfField(req)}<button class="btn btn-quiet" ${confirmAttr('Stop tracking this item? Its history is kept.')}>Stop tracking</button></form></section>` : ''}
    <section class="card"><h2>Renewal History</h2>${hist.length ? html`<ul class="plain">${hist.map((h) => html`<li>${fmtDateTime(h.completed_at)} · ${fmtDate(h.old_due)} → ${fmtDate(h.new_due)} · ${displayName(h)}${h.note ? ` · ${h.note}` : ''}</li>`)}</ul>` : empty('No renewals recorded yet.')}</section>`,
  });
});
const readItem = (b) => {
  const name = str(b.name, 200); if (!name || !isYmd(b.due_date)) throw new HttpError(400, 'A name and a due date are required.');
  const rd = str(b.reminder_days, 60);
  if (rd && !/^-?\d+(,\s*-?\d+)*$/.test(rd)) throw new HttpError(400, 'Reminder days should look like 90,60,30,14,7,0,-7');
  return { name, category: ITEM_CATS.includes(b.category) ? b.category : 'Other compliance documentation', due_date: b.due_date, description: str(b.description, 1000) || null, responsible_id: Number(b.responsible_id) || null, reminder_days: rd || null };
};
r.post('/compliance/renewals/items', perm('compliance.manage'), (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  let f; try { f = readItem(req.body); } catch (e) { return next(e); }
  const id = db.prepare('INSERT INTO renewal_items (number, name, category, description, due_date, reminder_days, responsible_id, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(svc.nextNumber('renewal_items', 'REN-'), f.name, f.category, f.description, f.due_date, f.reminder_days, f.responsible_id, req.user.id, nowIso(), nowIso()).lastInsertRowid;
  audit.log(req, 'compliance.renewal_item_created', { entityType: 'renewal_item', entityId: Number(id), after: f });
  res.flash('ok', 'Renewal item added.');
  res.redirect('/compliance/renewals');
});
r.post('/compliance/renewals/items/:id', perm('compliance.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const it = db.prepare('SELECT * FROM renewal_items WHERE id = ?').get(Number(req.params.id));
  if (!it) return next(new HttpError(404, 'Renewal item not found.'));
  let f; try { f = readItem(req.body); } catch (e) { return next(e); }
  const { diff } = require('../audit'); const ch = diff(it, f, Object.keys(f));
  db.prepare('UPDATE renewal_items SET name = ?, category = ?, description = ?, due_date = ?, reminder_days = ?, responsible_id = ?, updated_at = ? WHERE id = ?').run(f.name, f.category, f.description, f.due_date, f.reminder_days, f.responsible_id, nowIso(), it.id);
  audit.log(req, 'compliance.renewal_item_updated', { entityType: 'renewal_item', entityId: it.id, before: ch.before, after: ch.after });
  res.flash('ok', 'Saved.');
  res.redirect(`/compliance/renewals/items/${it.id}`);
});
r.post('/compliance/renewals/items/:id/renew', perm('compliance.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const it = db.prepare("SELECT * FROM renewal_items WHERE id = ? AND status = 'active'").get(Number(req.params.id));
  if (!it) return next(new HttpError(404, 'Renewal item not found.'));
  const nd = isYmd(req.body.new_due) ? req.body.new_due : null; const note = str(req.body.note, 300);
  if (!nd || nd <= it.due_date || !note) return next(new HttpError(400, 'Enter a new due date later than the current one, and a note.'));
  db.transaction(() => {
    db.prepare('INSERT INTO renewal_completions (entity_type, entity_id, kind, label, old_due, new_due, note, completed_by, completed_at) VALUES (?,?,?,?,?,?,?,?,?)').run('renewal_item', it.id, 'due', `${it.number} ${it.name}`, it.due_date, nd, note, req.user.id, nowIso());
    db.prepare('UPDATE renewal_items SET due_date = ?, updated_at = ? WHERE id = ?').run(nd, nowIso(), it.id);
  })();
  audit.log(req, 'compliance.renewal_completed', { entityType: 'renewal_item', entityId: it.id, before: { due_date: it.due_date }, after: { due_date: nd }, reason: note });
  res.flash('ok', 'Renewal recorded.');
  res.redirect(`/compliance/renewals/items/${it.id}`);
});
r.post('/compliance/renewals/items/:id/archive', perm('compliance.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const it = db.prepare('SELECT * FROM renewal_items WHERE id = ?').get(Number(req.params.id));
  if (!it) return next(new HttpError(404, 'Renewal item not found.'));
  db.prepare("UPDATE renewal_items SET status = 'archived', updated_at = ? WHERE id = ?").run(nowIso(), it.id);
  audit.log(req, 'compliance.renewal_item_archived', { entityType: 'renewal_item', entityId: it.id });
  res.flash('ok', 'No longer tracked. History kept.');
  res.redirect('/compliance/renewals');
});

// ================= Preservation holds =================
r.get('/compliance/holds', perm('holds.manage', 'retention.manage', 'compliance.view'), (req, res) => {
  const { db } = req.app.locals;
  const holds = db.prepare('SELECT h.*, p.legal_name p_legal, p.preferred_name p_pref, x.legal_name x_legal, x.preferred_name x_pref FROM preservation_holds h JOIN users p ON p.id = h.placed_by LEFT JOIN users x ON x.id = h.released_by ORDER BY h.status, h.id DESC').all();
  const disp = db.prepare('SELECT d.*, u.legal_name, u.preferred_name FROM disposal_authorizations d JOIN users u ON u.id = d.authorized_by ORDER BY d.id DESC LIMIT 20').all();
  const { RETENTION_CATEGORIES } = require('../db');
  const canHold = has(req, 'holds.manage');
  const pick = (t, sql) => db.prepare(sql).all().map((x) => [x.id, x.n]);
  res.page({
    title: 'Preservation Holds', wide: true,
    body: html`${head(req, 'holds', 'Preservation holds and record disposal')}
    <p class="muted">Crew Central never deletes records automatically. A preservation hold marks records that must be kept for a legal, regulatory or insurance matter: they are flagged on their pages, appear in hold reports, and no disposal can be authorized for them until an Owner releases the hold with a reason.</p>
    <section class="card"><h2>Holds</h2>${holds.length ? html`<div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Hold</th><th>Covers</th><th>Reason</th><th>Placed</th><th>Status</th><th></th></tr></thead><tbody>
      ${holds.map((h) => html`<tr><td><b>${h.number}</b><div>${h.title}</div></td><td>${C.holdLabel(db, h)}</td><td>${h.reason}</td><td>${fmtDateTime(h.placed_at)}<div class="muted">${displayName({ legal_name: h.p_legal, preferred_name: h.p_pref })}</div></td>
        <td>${h.status === 'active' ? pill('Active', 'critical') : html`${pill('Released', 'muted')}<div class="muted">${fmtDateTime(h.released_at)} by ${displayName({ legal_name: h.x_legal, preferred_name: h.x_pref })}: ${h.release_reason}</div>`}</td>
        <td>${canHold && h.status === 'active' ? html`<form method="post" action="/compliance/holds/${h.id}/release" class="stack">${csrfField(req)}<input name="reason" required maxlength="300" placeholder="Reason for release (required)">
          <label class="check small"><input type="checkbox" name="confirm" value="1" required> The matter is concluded and counsel or ownership approved the release.</label><button class="btn btn-sm" ${confirmAttr('Release this preservation hold?')}>Release hold</button></form>` : ''}</td></tr>`)}
    </tbody></table></div>` : empty('No preservation holds have been placed.')}<a href="/reports/preservation-holds?run=1">Preservation hold report →</a></section>
    ${canHold ? html`<section class="card"><h2>Place a Preservation Hold</h2><form method="post" action="/compliance/holds" class="stack">${csrfField(req)}
      ${field('Title', html`<input name="title" required maxlength="200" placeholder="e.g. Insurance claim 2026-114, Unit 3 accident">`)}
      ${field('Reason (legal, regulatory or insurance matter)', html`<textarea name="reason" required rows="2" maxlength="1000"></textarea>`)}
      ${field('What the hold covers', html`<select name="scope_kind">${options(Object.entries(C.HOLD_SCOPES), 'employee')}</select>`)}
      <div class="grid-2">
        <div data-show-field="scope_kind" data-show-value="employee">${field('Employee or former employee', html`<select name="ref_employee">${options(pick('users', "SELECT id, legal_name || ' (' || employee_number || ')' || CASE WHEN status = 'deactivated' THEN ' – former' ELSE '' END n FROM users ORDER BY legal_name"), null, { blank: '—' })}</select>`)}</div>
        <div data-show-field="scope_kind" data-show-value="vehicle">${field('Vehicle', html`<select name="ref_vehicle">${options(pick('vehicles', "SELECT id, 'Unit ' || unit_number || ' · ' || name n FROM vehicles ORDER BY unit_number"), null, { blank: '—' })}</select>`)}</div>
        <div data-show-field="scope_kind" data-show-value="job">${field('Job', html`<select name="ref_job">${options(pick('jobs', "SELECT id, number || ' · ' || job_date || COALESCE(' · ' || customer_name, '') n FROM jobs ORDER BY job_date DESC LIMIT 500"), null, { blank: '—' })}</select>`)}</div>
        <div data-show-field="scope_kind" data-show-value="incident">${field('Incident', html`<select name="ref_incident">${options(pick('incidents', "SELECT id, number || ' · ' || category n FROM incidents WHERE status <> 'Draft' ORDER BY id DESC"), null, { blank: '—' })}</select>`)}</div>
        <div data-show-field="scope_kind" data-show-value="audit_case">${field('Audit case', html`<select name="ref_audit_case">${options(pick('audit_cases', "SELECT id, number || ' · ' || name n FROM audit_cases ORDER BY id DESC"), null, { blank: '—' })}</select>`)}</div>
        <div data-show-field="scope_kind" data-show-value="category">${field('Record category', html`<select name="category">${options(RETENTION_CATEGORIES, null, { blank: '—' })}</select>`)}</div>
      </div>
      <div class="grid-2">${field('Period from (optional)', html`<input type="date" name="period_from">`)}${field('Period to (optional)', html`<input type="date" name="period_to">`)}</div>
      
      <div><button class="btn btn-primary">Place hold</button></div></form></section>` : ''}
    ${has(req, 'retention.manage') ? html`<section class="card"><h2>Record Disposal Authorization</h2>
      <p class="small">When ownership decides records in a category may be disposed of under the <a href="/admin/retention">retention policy</a>, record that decision here. Crew Central does not delete anything itself; this keeps a permanent record of who authorized disposal and why. Authorizations are refused while an active hold covers the category.</p>
      <form method="post" action="/compliance/disposals" class="stack">${csrfField(req)}
        <div class="grid-2">${field('Record category', html`<select name="category" required>${options(RETENTION_CATEGORIES, null, { blank: 'Choose…' })}</select>`)}${field('Records dated before', html`<input type="date" name="records_before" required>`)}</div>
        ${field('Which records', html`<input name="description" required maxlength="500" placeholder="e.g. Paper inspection sheets from 2015–2017 stored at the Freeland office">`)}
        ${field('Reason and retention basis', html`<input name="reason" required maxlength="500">`)}
        <label class="check"><input type="checkbox" name="confirm" value="1" required> I confirm the retention period has ended and no legal, regulatory or insurance matter requires these records.</label>
        <div><button class="btn">Record authorization</button></div></form>
      ${disp.length ? html`<h3>Previous Authorizations</h3><ul class="plain small">${disp.map((d) => html`<li>${d.number} · ${fmtDateTime(d.authorized_at)} · ${displayName(d)} · ${(RETENTION_CATEGORIES.find((c) => c[0] === d.category) || [, d.category])[1]} before ${fmtDate(d.records_before)} · ${d.description}</li>`)}</ul>` : ''}</section>` : ''}`,
  });
});
r.post('/compliance/holds', perm('holds.manage'), (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  const { RETENTION_CATEGORIES } = require('../db');
  const b = req.body; const kind = C.HOLD_SCOPES[b.scope_kind] ? b.scope_kind : null;
  const title = str(b.title, 200); const reason = str(b.reason, 1000);
  if (!kind || !title || !reason) return next(new HttpError(400, 'Title, reason and what the hold covers are required.'));
  let ref = null; let category = null;
  if (kind === 'category') { category = RETENTION_CATEGORIES.some((c) => c[0] === b.category) ? b.category : null; if (!category) return next(new HttpError(400, 'Choose the record category.')); }
  else if (kind !== 'all') { ref = Number(b[`ref_${kind}`]) || null; if (!ref) return next(new HttpError(400, 'Choose the record the hold covers.')); }
  const pf = isYmd(b.period_from) ? b.period_from : null; const pt = isYmd(b.period_to) ? b.period_to : null;
  const number = svc.nextNumber('preservation_holds', 'HOLD-');
  const id = db.prepare('INSERT INTO preservation_holds (number, title, reason, scope_kind, ref_id, category, period_from, period_to, placed_by, placed_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(number, title, reason, kind, ref, category, pf, pt, req.user.id, nowIso()).lastInsertRowid;
  audit.log(req, 'hold.placed', { entityType: 'preservation_hold', entityId: Number(id), after: { number, scope: kind, ref_id: ref, category, period_from: pf, period_to: pt }, reason });
  svc.notify(svc.usersWithPermission('holds.manage').concat(svc.usersWithPermission('retention.manage')).filter((x, i, a) => x !== req.user.id && a.indexOf(x) === i), { kind: 'compliance', title: `Preservation hold ${number} placed`, body: title, link: '/compliance/holds', priority: 'important' });
  res.flash('ok', `Hold ${number} placed.`);
  res.redirect('/compliance/holds');
});
r.post('/compliance/holds/:id/release', perm('holds.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const h = db.prepare("SELECT * FROM preservation_holds WHERE id = ? AND status = 'active'").get(Number(req.params.id));
  const reason = str(req.body.reason, 300);
  if (!h) return next(new HttpError(404, 'Active hold not found.'));
  if (!reason || !req.body.confirm) return next(new HttpError(400, 'Give the reason and confirm the release was approved.'));
  db.prepare("UPDATE preservation_holds SET status = 'released', released_by = ?, released_at = ?, release_reason = ? WHERE id = ?").run(req.user.id, nowIso(), reason, h.id);
  audit.log(req, 'hold.released', { entityType: 'preservation_hold', entityId: h.id, after: { number: h.number }, reason });
  res.flash('ok', `Hold ${h.number} released. The record of the hold is kept.`);
  res.redirect('/compliance/holds');
});
r.post('/compliance/disposals', perm('retention.manage'), (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  const { RETENTION_CATEGORIES } = require('../db');
  const b = req.body; const cat = RETENTION_CATEGORIES.some((c) => c[0] === b.category) ? b.category : null;
  const before = isYmd(b.records_before) ? b.records_before : null; const desc = str(b.description, 500); const reason = str(b.reason, 500);
  if (!cat || !before || !desc || !reason || !b.confirm) return next(new HttpError(400, 'Fill in every field and confirm.'));
  const holds = db.prepare("SELECT * FROM preservation_holds WHERE status = 'active' AND (scope_kind = 'all' OR (scope_kind = 'category' AND category = ?))").all(cat);
  if (holds.length) {
    audit.log(req, 'disposal.refused_hold', { entityType: 'retention_category', entityId: cat, after: { holds: holds.map((h) => h.number) }, reason });
    return next(new HttpError(409, `Disposal cannot be authorized: preservation hold ${holds.map((h) => h.number).join(', ')} covers these records.`));
  }
  const pol = db.prepare('SELECT * FROM retention_policies WHERE category = ?').get(cat);
  if (!pol || !pol.period_unit || pol.period_unit === 'indefinite') return next(new HttpError(400, 'Set a retention period for this category first (Record Retention). Categories kept indefinitely cannot be disposed of.'));
  const number = svc.nextNumber('disposal_authorizations', 'DISP-');
  const id = db.prepare('INSERT INTO disposal_authorizations (number, category, records_before, description, reason, authorized_by, authorized_at) VALUES (?,?,?,?,?,?,?)').run(number, cat, before, desc, reason, req.user.id, nowIso()).lastInsertRowid;
  audit.log(req, 'disposal.authorized', { entityType: 'disposal_authorization', entityId: Number(id), after: { number, category: cat, records_before: before, description: desc }, reason });
  res.flash('ok', `Disposal authorization ${number} recorded.`);
  res.redirect('/compliance/holds');
});

module.exports = Object.assign(r, { nav, head, disclaimer, admins, staff });
