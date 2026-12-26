'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');
const { ZipArchive } = require('archiver');
const { fmtPhone, html, str, nowIso, fmtDate, fmtDateTime, pacificToday, displayName, isEmail, HttpError, toArray } = require('../util');
const { csrfField, options, field, statusPill, priorityPill, empty, avatar, confirmAttr, pill, archivedSection } = require('../ui');
const { icon } = require('../layout');
const { PERMISSIONS, OWNER_ONLY } = require('../perms');
const { ackRows } = require('../reports/definitions');
const { runBackup, listBackups } = require('../backup');

const r = express.Router();
const perm = (...p) => (req, res, next) => req.app.locals.auth.requirePerm(...p)(req, res, next);

// ================= Owner / Administrator dashboard =================
r.get('/admin', perm('dashboard.admin'), (req, res) => {
  const { db } = req.app.locals;
  const loc = Number(req.query.location) || null;
  const locSql = loc ? ' AND (u.primary_location_id = ? OR u.id IN (SELECT user_id FROM user_locations WHERE location_id = ?))' : '';
  const lp = loc ? [loc, loc] : [];
  const count = (sql, ...p) => db.prepare(sql).get(...p).c;
  const active = count(`SELECT COUNT(*) c FROM users u WHERE status = 'active'${locSql}`, ...lp);
  const invited = count(`SELECT COUNT(*) c FROM users u WHERE status = 'invited'${locSql}`, ...lp);
  const suspended = count(`SELECT COUNT(*) c FROM users u WHERE status = 'suspended'${locSql}`, ...lp);
  const byLoc = db.prepare(`SELECT l.id, l.name, (SELECT COUNT(*) FROM users u WHERE u.status = 'active' AND (u.primary_location_id = l.id OR u.id IN (SELECT user_id FROM user_locations WHERE location_id = l.id))) c
    FROM locations l WHERE l.status = 'active' ORDER BY l.name`).all();
  const byDept = db.prepare(`SELECT d.name, (SELECT COUNT(*) FROM users u WHERE u.status = 'active' AND (u.primary_department_id = d.id OR u.id IN (SELECT user_id FROM user_departments WHERE department_id = d.id))${locSql}) c
    FROM departments d WHERE d.status = 'active' ORDER BY c DESC, d.name`).all(...lp);
  const acks = ackRows(db, loc ? { location: loc } : {}).filter((x) => x.user_status !== 'deactivated');
  const outstanding = acks.filter((x) => x.ack_status !== 'Acknowledged');
  const overdue = outstanding.filter((x) => x.ack_status === 'Overdue');
  const byAnn = new Map();
  for (const x of acks) { const e = byAnn.get(x.ann_id) || { id: x.ann_id, number: x.number, title: x.title, priority: x.priority, total: 0, done: 0, overdue: 0 }; e.total++; if (x.ack_status === 'Acknowledged') e.done++; if (x.ack_status === 'Overdue') e.overdue++; byAnn.set(x.ann_id, e); }
  const annProgress = [...byAnn.values()].filter((e) => e.done < e.total).slice(0, 8);
  const pendingCorr = count("SELECT COUNT(*) c FROM correction_requests WHERE status = 'pending'");
  const scheduled = db.prepare(`SELECT a.id, a.number, a.publish_at, v.title FROM announcements a JOIN announcement_versions v ON v.announcement_id = a.id AND v.version = a.current_version WHERE a.status = 'scheduled' ORDER BY publish_at LIMIT 5`).all();
  const drafts = count("SELECT COUNT(*) c FROM announcements WHERE status = 'draft'");
  const today = pacificToday(); const in30 = new Date(Date.now() + 30 * 864e5).toISOString().slice(5, 10); const mdToday = today.slice(5);
  const inWindow = (md) => (mdToday <= in30 ? md >= mdToday && md <= in30 : md >= mdToday || md <= in30);
  const annivs = db.prepare("SELECT id, legal_name, preferred_name, hire_date FROM users WHERE status = 'active' AND hire_date IS NOT NULL AND substr(hire_date,1,4) < ?").all(today.slice(0, 4))
    .filter((u) => inWindow(u.hire_date.slice(5))).sort((a, b) => a.hire_date.slice(5).localeCompare(b.hire_date.slice(5)));
  const bdays = db.prepare("SELECT id, legal_name, preferred_name, birth_month_day FROM users WHERE status = 'active' AND share_birthday = 1 AND birth_month_day IS NOT NULL").all()
    .filter((u) => inWindow(u.birth_month_day)).sort((a, b) => a.birth_month_day.localeCompare(b.birth_month_day));
  const recent = req.user.permissions.has('audit.view') ? db.prepare("SELECT * FROM audit_log WHERE action NOT IN ('auth.signed_in','announcement.acknowledged') ORDER BY id DESC LIMIT 8").all() : null;
  const owners = count("SELECT COUNT(*) c FROM users u JOIN roles r ON r.id = u.role_id WHERE r.key = 'owner' AND u.status = 'active'");
  const noMfaAdmins = db.prepare("SELECT COUNT(*) c FROM users u JOIN roles r ON r.id = u.role_id WHERE r.rank >= 80 AND u.status = 'active' AND u.mfa_enabled = 0").get().c;
  const locs = db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all();

  // Phase 2: requests, documents, forms
  const docsLib = require('./documents');
  docsLib.syncAllRecipients(req.app);
  const openReqs = require('./requests').OPEN;
  const reqsOpen = req.user.permissions.has('requests.review') ? db.prepare(`SELECT * FROM requests WHERE status IN (${openReqs.map(() => '?').join(',')})${loc ? ' AND location_id = ?' : ''}`).all(...openReqs, ...(loc ? [loc] : []))
    .filter((q) => require('./requests').canSeeRequest(req, q)) : [];
  const reqsWaiting = reqsOpen.filter((q) => ['Submitted', 'Pending Review'].includes(q.status));
  const canDocs = (d) => docsLib.canManageDoc(req.user, d);
  const docsActive = db.prepare("SELECT * FROM documents WHERE status = 'active'").all().filter(canDocs);
  const docsExpired = docsActive.filter((d) => docsLib.expiryStatus(d) === 'Expired');
  const docsExpiring = docsActive.filter((d) => docsLib.expiryStatus(d) === 'Expiring Soon');
  const docsReview = docsActive.filter((d) => docsLib.reviewStatus(d));
  const docsUnverified = docsActive.filter((d) => d.is_regulatory && d.verification_status === 'pending');
  const docAcks = docsActive.length ? docsLib.docAckRows(db, loc ? { location: loc } : {}).filter((x) => x.user_status !== 'deactivated' && x.ack_status !== 'Acknowledged' && docsActive.some((d) => d.id === x.doc_id)) : [];

  // Phase 3: fleet
  const fl = req.app.locals.fleet; const seeFleet = ['fleet.view', 'fleet.manage', 'maintenance.manage'].some((p) => req.user.permissions.has(p));
  const fv = seeFleet ? db.prepare("SELECT * FROM vehicles WHERE status <> 'retired'").all().filter((v) => fl.inScope(req.user, v.location_id) && (!loc || v.location_id === loc)) : [];
  const fvIds = fv.map((v) => v.id).join(',') || '0';
  const vOos = fv.filter((v) => v.status === 'out_of_service'); const vMaint = fv.filter((v) => v.status === 'maintenance_required');
  const mOpen = seeFleet ? db.prepare(`SELECT COUNT(*) c FROM maintenance_requests WHERE status NOT IN ('Completed','Verified','Closed') AND (vehicle_id IN (${fvIds}) OR (vehicle_id IS NULL${loc ? ' AND location_id = ' + Number(loc) : ''}))`).get().c : 0;
  const pmOver = seeFleet ? db.prepare(`SELECT COUNT(*) c FROM pm_schedules s JOIN vehicles v ON v.id = s.vehicle_id WHERE s.status = 'active' AND s.vehicle_id IN (${fvIds}) AND ((s.next_date IS NOT NULL AND s.next_date < ?) OR (s.next_mileage IS NOT NULL AND v.mileage >= s.next_mileage))`).get(today).c : 0;
  const discOpen = seeFleet ? db.prepare(`SELECT COUNT(*) c FROM equipment_discrepancies WHERE status = 'open' AND vehicle_id IN (${fvIds})`).get().c : 0;
  const unrevDefects = seeFleet ? db.prepare(`SELECT COUNT(*) c FROM inspections WHERE defect_count > 0 AND reviewed_at IS NULL AND vehicle_id IN (${fvIds})`).get().c : 0;
  const in30d = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
  const regSoon = fv.filter((v) => (v.registration_exp && v.registration_exp <= in30d) || (v.annual_inspection_exp && v.annual_inspection_exp <= in30d));

  // Phase 4: daily operations
  const P = (x) => req.user.permissions.has(x);
  const opsLib = require('../ops'); const opScope = opsLib.scopeOf(db, req.user);
  const toWait = P('timeoff.review') ? db.prepare("SELECT * FROM timeoff_requests WHERE status IN ('Submitted','Awaiting Information')").all().filter((q) => require('./timeoff').canReview(req, q)).length : 0;
  const incOpen = P('incidents.manage') ? db.prepare("SELECT * FROM incidents WHERE status IN ('Submitted','Under Investigation')").all().filter((i) => opsLib.inLocs(opScope, i.location_id) && (!loc || i.location_id === loc)) : [];
  const incNew = incOpen.filter((i) => i.status === 'Submitted');
  const scopeOpen = P('scope.manage') ? db.prepare("SELECT s.*, j.location_id FROM scope_changes s LEFT JOIN jobs j ON j.id = s.job_id WHERE s.status IN ('Scope Change Identified','Management Notified','Awaiting Review','Revised Estimate Required','Awaiting Customer Authorization')").all().filter((x) => require('./scope').canManage(req, x)) : [];
  const weekJobs = P('schedule.view') || P('schedule.manage') ? db.prepare("SELECT * FROM jobs WHERE status = 'scheduled' AND job_date BETWEEN ? AND ?").all(today, opsLib.addDays(today, 6)).filter((j) => opsLib.inLocs(opScope, j.location_id) && (!loc || j.location_id === loc)) : [];
  const jobsLib = require('./jobs');
  const unacked = weekJobs.reduce((a, j) => a + jobsLib.crewOf(db, j.id).filter((c) => !c.ack_at).length, 0);
  const conflictJobs = weekJobs.filter((j) => jobsLib.conflicts(db, j).some((c) => c.level === 'critical'));

  // Phase 5: training, onboarding, certifications and Crew Rewards
  let trainOver = 0; let trainExpired = 0; let certExp = 0; let obBehind = 0; let verifyWait = 0;
  if (P('training.manage')) {
    const T = require('../training'); T.syncEnrollments(db);
    const inSc = (uid) => opsLib.employeeInScope(db, req.user, uid) && (!loc || opsLib.userLocs(db, uid).includes(loc));
    for (const e of db.prepare("SELECT e.* FROM training_enrollments e JOIN courses c ON c.id = e.course_id AND c.status = 'published' JOIN users u ON u.id = e.user_id AND u.status = 'active' WHERE e.removed_at IS NULL").all()) {
      if (!inSc(e.user_id)) continue; const st = T.status(db, e.course_id, e.user_id, e); if (st.state === 'Overdue') trainOver++; if (st.state === 'Expired') trainExpired++;
    }
    certExp = db.prepare("SELECT c.user_id FROM certifications c JOIN users u ON u.id = c.user_id AND u.status = 'active' WHERE c.status = 'active' AND c.expires_date IS NOT NULL AND c.expires_date <= ?").all(opsLib.addDays(today, 30)).filter((c) => inSc(c.user_id)).length;
    obBehind = db.prepare('SELECT user_id FROM onboarding WHERE completed_at IS NULL AND due_date < ?').all(today).filter((o) => inSc(o.user_id)).length;
  }
  if (P('training.verify')) verifyWait = require('./training').verifyQueue(req).length;
  const rwNoms = P('rewards.manage') ? db.prepare("SELECT COUNT(*) c FROM nominations WHERE status = 'Submitted'").get().c : 0;
  const rwReds = P('rewards.manage') ? db.prepare("SELECT COUNT(*) c FROM redemptions WHERE status IN ('Requested','Approved')").get().c : 0;
  const fbWait = P('rewards.manage') ? db.prepare("SELECT COUNT(*) c FROM customer_feedback WHERE status = 'Pending verification'").get().c : 0;
  const regApproval = P('training.regulatory') ? db.prepare('SELECT COUNT(*) c FROM courses WHERE regulatory = 1 AND approval_requested_at IS NOT NULL').get().c : 0;

  // Phase 6: UTC Audit & Compliance Center
  const seeComp = P('compliance.view') || P('compliance.manage');
  const cd = seeComp ? require('../compliance').dashboard(db) : null;
  const pending = [];
  if (cd && cd.open.length) pending.push({ level: cd.open.some((g) => g.status === 'Expired' || g.status === 'Missing') ? 'critical' : 'attention', text: `${cd.open.length} compliance documentation gap${cd.open.length > 1 ? 's' : ''} to review`, href: '/compliance/gaps' });
  if (cd && cd.correctiveOverdue) pending.push({ level: 'attention', text: `${cd.correctiveOverdue} corrective action${cd.correctiveOverdue > 1 ? 's are' : ' is'} past the target date`, href: '/compliance/corrective' });
  if (cd && cd.pendingDrivers) pending.push({ level: 'attention', text: `${cd.pendingDrivers} driver file${cd.pendingDrivers > 1 ? 's need' : ' needs'} an authorization decision`, href: '/compliance/drivers' });
  if (trainExpired) pending.push({ level: 'critical', text: `${trainExpired} expired training record${trainExpired > 1 ? 's need' : ' needs'} a refresher`, href: '/reports/expiring-certifications' });
  if (certExp) pending.push({ level: 'attention', text: `${certExp} certification${certExp > 1 ? 's have' : ' has'} expired or expire within 30 days`, href: '/reports/expiring-certifications' });
  if (trainOver) pending.push({ level: 'attention', text: `${trainOver} overdue training assignment${trainOver > 1 ? 's' : ''}`, href: '/reports/outstanding-training' });
  if (obBehind) pending.push({ level: 'attention', text: `${obBehind} new employee${obBehind > 1 ? 's are' : ' is'} behind on onboarding`, href: '/admin/training/onboarding' });
  if (verifyWait) pending.push({ level: 'routine', text: `${verifyWait} employee${verifyWait > 1 ? 's' : ''} waiting for skill verification`, href: '/admin/training/verify' });
  if (regApproval) pending.push({ level: 'attention', text: `${regApproval} regulatory course${regApproval > 1 ? 's need' : ' needs'} your approval`, href: '/admin/training' });
  if (rwNoms + rwReds) pending.push({ level: 'routine', text: `${rwNoms + rwReds} Crew Rewards nomination${rwNoms + rwReds > 1 ? 's or requests' : ' or request'} waiting`, href: '/admin/rewards' });
  if (fbWait) pending.push({ level: 'routine', text: `${fbWait} customer feedback record${fbWait > 1 ? 's' : ''} to verify`, href: '/admin/feedback' });
  if (scopeOpen.length) pending.push({ level: 'critical', text: `${scopeOpen.length} scope change${scopeOpen.length > 1 ? 's' : ''} waiting for review or customer authorization`, href: '/admin/scope-changes' });
  if (incNew.length) pending.push({ level: incNew.some((i) => /injury|accident/i.test(i.category)) ? 'critical' : 'attention', text: `${incNew.length} new incident report${incNew.length > 1 ? 's' : ''} to review`, href: '/admin/incidents' });
  if (conflictJobs.length) pending.push({ level: 'critical', text: `${conflictJobs.length} job${conflictJobs.length > 1 ? 's' : ''} this week with a staffing or vehicle conflict`, href: '/admin/schedule' });
  if (toWait) pending.push({ level: 'attention', text: `${toWait} time-off request${toWait > 1 ? 's' : ''} waiting for a decision`, href: '/admin/time-off' });
  if (unacked) pending.push({ level: 'routine', text: `${unacked} assignment${unacked > 1 ? 's' : ''} this week not yet acknowledged`, href: '/reports/assignment-acks?ackstate=no' });
  if (vOos.length) pending.push({ level: 'critical', text: `${vOos.length} vehicle${vOos.length > 1 ? 's are' : ' is'} out of service: ${vOos.map((v) => `Unit ${v.unit_number}`).join(', ')}`, href: '/admin/fleet' });
  if (vMaint.length) pending.push({ level: 'attention', text: `${vMaint.length} vehicle${vMaint.length > 1 ? 's need' : ' needs'} maintenance`, href: '/admin/maintenance' });
  if (unrevDefects) pending.push({ level: 'attention', text: `${unrevDefects} inspection${unrevDefects > 1 ? 's' : ''} with defects not yet reviewed`, href: '/admin/inspections?unreviewed=1' });
  if (pmOver) pending.push({ level: 'attention', text: `${pmOver} preventative maintenance item${pmOver > 1 ? 's' : ''} overdue`, href: '/reports/pm-schedule?pmstate=overdue' });
  if (regSoon.length) pending.push({ level: regSoon.some((v) => (v.registration_exp && v.registration_exp < today) || (v.annual_inspection_exp && v.annual_inspection_exp < today)) ? 'critical' : 'attention', text: `${regSoon.length} vehicle registration or annual inspection${regSoon.length > 1 ? 's' : ''} expired or due within 30 days`, href: '/reports/vehicle-compliance' });
  if (discOpen) pending.push({ level: 'routine', text: `${discOpen} open equipment discrepanc${discOpen > 1 ? 'ies' : 'y'}`, href: '/admin/equipment' });
  if (docsExpired.length) pending.push({ level: 'critical', text: `${docsExpired.length} document${docsExpired.length > 1 ? 's have' : ' has'} expired`, href: '/reports/expiring-documents' });
  if (reqsOpen.some((q) => q.escalated)) pending.push({ level: 'critical', text: `${reqsOpen.filter((q) => q.escalated).length} escalated request${reqsOpen.filter((q) => q.escalated).length > 1 ? 's' : ''}`, href: '/requests?escalated=1' });
  if (reqsWaiting.length) pending.push({ level: 'attention', text: `${reqsWaiting.length} request${reqsWaiting.length > 1 ? 's' : ''} waiting for review`, href: '/requests' });
  if (docsExpiring.length) pending.push({ level: 'attention', text: `${docsExpiring.length} document${docsExpiring.length > 1 ? 's expire' : ' expires'} within 30 days`, href: '/reports/expiring-documents' });
  if (docsReview.length) pending.push({ level: 'attention', text: `${docsReview.length} document${docsReview.length > 1 ? 's are' : ' is'} past the review date`, href: '/reports/document-inventory' });
  if (docAcks.length) pending.push({ level: 'attention', text: `${docAcks.length} document acknowledgment${docAcks.length > 1 ? 's' : ''} outstanding`, href: '/reports/outstanding-document-acks' });
  if (docsUnverified.length) pending.push({ level: 'routine', text: `${docsUnverified.length} regulatory document${docsUnverified.length > 1 ? 's' : ''} pending verification`, href: '/admin/documents?library=regulatory' });
  if (overdue.length) pending.push({ level: 'critical', text: `${overdue.length} overdue acknowledgment${overdue.length > 1 ? 's' : ''}`, href: '/reports/outstanding-acks' });
  if (pendingCorr) pending.push({ level: 'attention', text: `${pendingCorr} employee correction request${pendingCorr > 1 ? 's' : ''} to review`, href: '/admin/corrections' });
  if (invited) pending.push({ level: 'attention', text: `${invited} invited employee${invited > 1 ? 's have' : ' has'} not signed in yet`, href: '/admin/employees?status=invited' });
  if (outstanding.length - overdue.length) pending.push({ level: 'attention', text: `${outstanding.length - overdue.length} acknowledgment${outstanding.length - overdue.length > 1 ? 's' : ''} outstanding`, href: '/reports/outstanding-acks' });
  if (drafts) pending.push({ level: 'routine', text: `${drafts} announcement draft${drafts > 1 ? 's' : ''} not yet published`, href: '/admin/announcements?status=draft' });
  if (owners < 2) pending.push({ level: 'attention', text: 'Only one active Owner. Consider adding a second Owner so the company is never locked out.', href: '/admin/employees' });
  if (noMfaAdmins) pending.push({ level: 'routine', text: `${noMfaAdmins} Owner/Administrator account${noMfaAdmins > 1 ? 's do' : ' does'} not use two-step sign-in`, href: '/reports/user-permissions' });

  const tile = (label, value, href, level = '') => html`<a class="tile ${level}" href="${href}"><div class="tile-v">${value}</div><div class="tile-l">${label}</div></a>`;
  res.page({
    title: 'Admin Dashboard', wide: true,
    body: html`<div class="page-head"><div><div class="muted small">${fmtDate(new Date().toISOString())}</div><h1>Owner & Administrator Dashboard</h1></div>
      <div class="btn-row">
        ${(() => { const T = require('./tasks'); if (!(req.user.isOwner || req.user.role.key === 'admin')) return ''; const c = T.openCounts(db, req.user.id); return html`<a class="btn" href="/tasks">My Tasks${c.open ? ` (${c.open}${c.overdue ? `, ${c.overdue} overdue` : ''})` : ''}</a>`; })()}
        ${req.user.permissions.has('reports.view') ? html`<a class="btn btn-primary" href="/reports/company-summary">Generate Company Report</a><a class="btn" href="/reports">Reports & Downloads</a>` : ''}
        ${req.user.permissions.has('announcements.manage') ? html`<a class="btn" href="/admin/announcements/new">New announcement</a>` : ''}
        ${seeComp || P('audits.manage') ? html`<a class="btn" href="/compliance">UTC Audit &amp; Compliance Center</a>` : ''}
      </div></div>
    <form class="filters" method="get"><select name="location" aria-label="Location" data-autosubmit>${options(locs.map((l) => [l.id, l.name]), loc, { blank: 'All locations' })}</select><noscript><button class="btn">Apply</button></noscript></form>
    <section class="tiles">
      ${tile('Active employees', active, '/admin/employees')}
      ${tile('Invited, not signed in', invited, '/admin/employees?status=invited', invited ? 'attention' : '')}
      ${tile('Suspended accounts', suspended, '/admin/employees?status=suspended', suspended ? 'attention' : '')}
      ${tile('Acknowledgments outstanding', outstanding.length, '/reports/outstanding-acks', outstanding.length ? 'attention' : '')}
      ${tile('Overdue acknowledgments', overdue.length, '/reports/outstanding-acks', overdue.length ? 'critical' : '')}
      ${tile('Correction requests', pendingCorr, '/admin/corrections', pendingCorr ? 'attention' : '')}
      ${req.user.permissions.has('requests.review') ? tile('Requests waiting', reqsWaiting.length, '/requests', reqsWaiting.length ? 'attention' : '') : ''}
      ${docsActive.length || req.user.permissions.has('documents.manage') ? tile('Document acknowledgments outstanding', docAcks.length, '/reports/outstanding-document-acks', docAcks.length ? 'attention' : '') : ''}
      ${P('schedule.view') || P('schedule.manage') ? tile('Jobs in the next 7 days', weekJobs.length, '/admin/schedule') : ''}
      ${P('timeoff.review') ? tile('Time off waiting', toWait, '/admin/time-off', toWait ? 'attention' : '') : ''}
      ${P('incidents.manage') ? tile('Open incidents', incOpen.length, '/admin/incidents', incNew.length ? 'critical' : incOpen.length ? 'attention' : '') : ''}
      ${P('scope.manage') ? tile('Scope changes open', scopeOpen.length, '/admin/scope-changes', scopeOpen.length ? 'critical' : '') : ''}
      ${P('training.manage') ? tile('Overdue or expired training', trainOver + trainExpired, '/reports/outstanding-training', trainExpired ? 'critical' : trainOver ? 'attention' : '') : ''}
      ${P('training.manage') ? tile('Certifications expiring (30 days)', certExp, '/reports/expiring-certifications', certExp ? 'attention' : '') : ''}
      ${P('rewards.manage') ? tile('Crew Rewards waiting', rwNoms + rwReds + fbWait, '/admin/rewards', rwNoms + rwReds + fbWait ? 'attention' : '') : ''}
      ${seeFleet ? tile('Vehicles out of service', vOos.length, '/admin/fleet', vOos.length ? 'critical' : '') : ''}
      ${seeFleet ? tile('Open maintenance requests', mOpen, '/admin/maintenance', mOpen ? 'attention' : '') : ''}
      ${seeFleet ? tile('PM overdue', pmOver, '/reports/pm-schedule?pmstate=overdue', pmOver ? 'attention' : '') : ''}
      ${seeFleet ? tile('Equipment discrepancies', discOpen, '/admin/equipment', discOpen ? 'attention' : '') : ''}
      ${cd ? tile('Compliance gaps open', cd.open.length, '/compliance/gaps', cd.open.length ? 'attention' : '') : ''}
      ${cd ? tile('Corrective actions open', cd.corrective, '/compliance/corrective', cd.correctiveOverdue ? 'critical' : cd.corrective ? 'attention' : '') : ''}
      ${docsActive.length || req.user.permissions.has('documents.manage') ? tile('Documents expired or expiring', docsExpired.length + docsExpiring.length, '/reports/expiring-documents', docsExpired.length ? 'critical' : docsExpiring.length ? 'attention' : '') : ''}
    </section>
    <div class="cols">
      <section class="card"><h2>Needs Attention</h2>
        ${pending.length ? html`<ul class="pending">${pending.map((p) => html`<li class="lvl-${p.level}"><a href="${p.href}">${p.level === 'critical' ? icon('alert') : ''}${p.text}</a></li>`)}</ul>` : empty('Nothing needs attention right now.')}
      </section>
      <section class="card"><h2>Acknowledgment Progress</h2>
        ${annProgress.length ? html`<ul class="progress-list">${annProgress.map((e) => html`<li><a href="/admin/announcements/${e.id}">${e.number} · ${e.title}</a> ${priorityPill(e.priority)}
          <div class="bar" role="progressbar" aria-valuenow="${e.done}" aria-valuemax="${e.total}"><span style="width:${Math.round((e.done / e.total) * 100)}%"></span></div>
          <div class="small muted">${e.done} of ${e.total} acknowledged${e.overdue ? html` · <b class="txt-critical">${e.overdue} overdue</b>` : ''}</div></li>`)}</ul>` : empty('Every required acknowledgment is complete.')}
      </section>
    </div>
    <div class="cols">
      <section class="card"><h2>Employees by Location</h2><ul class="bars">${byLoc.map((l) => html`<li><span>${l.name}</span><b>${l.c}</b></li>`)}</ul>
        <h2>Employees by Department</h2><ul class="bars">${byDept.map((d) => html`<li><span>${d.name}</span><b>${d.c}</b></li>`)}</ul></section>
      <section class="card"><h2>Upcoming (Next 30 Days)</h2>
        <h3>Work Anniversaries</h3>${annivs.length ? html`<ul class="plain">${annivs.map((u) => html`<li><a href="/admin/employees/${u.id}">${displayName(u)}</a> · ${fmtDate(`${today.slice(0, 4)}-${u.hire_date.slice(5)}`)} · ${Number(today.slice(0, 4)) - Number(u.hire_date.slice(0, 4)) + (u.hire_date.slice(5) < mdToday ? 1 : 0)} years</li>`)}</ul>` : empty('None.')}
        <h3>Birthdays (Shared by the Employee)</h3>${bdays.length ? html`<ul class="plain">${bdays.map((u) => html`<li>${displayName(u)} · ${fmtDate(`2000-${u.birth_month_day}`).replace(', 2000', '')}</li>`)}</ul>` : empty('None shared.')}
        <h3>Scheduled Announcements</h3>${scheduled.length ? html`<ul class="plain">${scheduled.map((a) => html`<li><a href="/admin/announcements/${a.id}">${a.title}</a> · ${fmtDateTime(a.publish_at)}</li>`)}</ul>` : empty('None scheduled.')}
      </section>
    </div>
    ${recent ? html`<section class="card"><h2>Recent Administrative Activity</h2><ul class="plain">${recent.map((e) => html`<li><span class="muted small">${fmtDateTime(e.at)}</span> · ${e.actor_name} · <code>${e.action}</code>${e.entity_type ? ` · ${e.entity_type} ${e.entity_id}` : ''}</li>`)}</ul>
      <a href="/admin/audit-log">Full audit log →</a></section>` : ''}
    <section class="card muted-card"><h2>Coming in the Final Phase</h2>
      <p class="small">Suggestions and confidential feedback, offline emergency procedures, and launch preparation are planned for Phase 7. See the <a href="/admin/roadmap">build roadmap</a>.</p></section>`,
  });
});

// ================= Locations & departments =================
r.get('/admin/locations', perm('org.manage'), (req, res) => {
  const { db } = req.app.locals;
  const locs = db.prepare(`SELECT l.*, m.legal_name manager_name, (SELECT COUNT(*) FROM users u WHERE u.status = 'active' AND (u.primary_location_id = l.id OR u.id IN (SELECT user_id FROM user_locations WHERE location_id = l.id))) c FROM locations l LEFT JOIN users m ON m.id = l.manager_user_id ORDER BY l.status, l.name`).all();
  const depts = db.prepare(`SELECT d.*, (SELECT COUNT(*) FROM users u WHERE u.status = 'active' AND (u.primary_department_id = d.id OR u.id IN (SELECT user_id FROM user_departments WHERE department_id = d.id))) c FROM departments d ORDER BY d.status, d.name`).all();
  res.page({
    title: 'Locations & Departments', wide: true,
    body: html`<div class="page-head"><h1>Locations & Departments</h1><div class="btn-row"><a class="btn" href="/reports/location-profiles">Location reports</a><a class="btn" href="/reports/department-rosters">Department rosters</a></div></div>
    <div class="cols">
    <section class="card"><h2>Locations</h2>
      <table class="tbl"><thead><tr><th>Location</th><th>Manager</th><th>Active staff</th><th>Status</th></tr></thead><tbody>
      ${locs.filter((l) => l.status !== 'archived').map((l) => html`<tr><td><a href="/admin/locations/${l.id}">${l.name}</a><div class="muted small">${l.address || ''}</div></td><td>${l.manager_name || ''}</td><td>${l.c}</td><td>${statusPill(l.status === 'active' ? 'active' : 'archived')}</td></tr>`)}</tbody></table>
      ${archivedSection(req, locs.filter((l) => l.status === 'archived').length, html`<table class="tbl"><thead><tr><th>Location</th><th>Manager</th><th>Active staff</th><th>Status</th></tr></thead><tbody>${locs.filter((l) => l.status === 'archived').map((l) => html`<tr><td><a href="/admin/locations/${l.id}">${l.name}</a><div class="muted small">${l.address || ''}</div></td><td>${l.manager_name || ''}</td><td>${l.c}</td><td>${statusPill(l.status === 'active' ? 'active' : 'archived')}</td></tr>`)}</tbody></table>`, 'Archived Locations')}
      <form method="post" action="/admin/locations" class="row-form">${csrfField(req)}<input name="name" required placeholder="New location name" maxlength="100" aria-label="New location name"><button class="btn">Add location</button></form>
    </section>
    <section class="card"><h2>Departments</h2>
      <table class="tbl"><thead><tr><th>Department</th><th>Active staff</th><th>Status</th><th></th></tr></thead><tbody>
      ${depts.filter((d) => d.status === 'active').map((d) => html`<tr><td>${d.name}</td><td>${d.c}</td><td>${statusPill(d.status === 'active' ? 'active' : 'archived')}</td>
        <td><form method="post" action="/admin/departments/${d.id}/status" class="inline">${csrfField(req)}<input type="hidden" name="status" value="${d.status === 'active' ? 'archived' : 'active'}">
        <button class="btn btn-sm btn-quiet" ${confirmAttr(d.status === 'active' ? 'Archive this department? Employees and history are kept.' : 'Restore this department?')}>${d.status === 'active' ? 'Archive' : 'Restore'}</button></form></td></tr>`)}</tbody></table>
      ${archivedSection(req, depts.filter((d) => d.status !== 'active').length, html`<table class="tbl"><thead><tr><th>Department</th><th>Active staff</th><th>Status</th><th></th></tr></thead><tbody>${depts.filter((d) => d.status !== 'active').map((d) => html`<tr><td>${d.name}</td><td>${d.c}</td><td>${statusPill(d.status === 'active' ? 'active' : 'archived')}</td>
        <td><form method="post" action="/admin/departments/${d.id}/status" class="inline">${csrfField(req)}<input type="hidden" name="status" value="${d.status === 'active' ? 'archived' : 'active'}">
        <button class="btn btn-sm btn-quiet" ${confirmAttr(d.status === 'active' ? 'Archive this department? Employees and history are kept.' : 'Restore this department?')}>${d.status === 'active' ? 'Archive' : 'Restore'}</button></form></td></tr>`)}</tbody></table>`, 'Archived Departments')}
      <form method="post" action="/admin/departments" class="row-form">${csrfField(req)}<input name="name" required placeholder="New department name" maxlength="100" aria-label="New department name"><button class="btn">Add department</button></form>
    </section></div>`,
  });
});

r.post('/admin/locations', perm('org.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const name = str(req.body.name, 100);
  if (!name) return next(new HttpError(400, 'Name required.'));
  if (db.prepare('SELECT 1 FROM locations WHERE name = ?').get(name)) return next(new HttpError(400, 'A location with that name already exists.'));
  const id = db.prepare('INSERT INTO locations (name, created_at, updated_at) VALUES (?,?,?)').run(name, nowIso(), nowIso()).lastInsertRowid;
  audit.log(req, 'location.created', { entityType: 'location', entityId: id, after: { name } });
  res.redirect(`/admin/locations/${id}`);
});

const LOC_FIELDS = ['name', 'address', 'phone', 'email', 'manager_user_id', 'hours', 'instructions', 'status'];
r.get('/admin/locations/:id', perm('org.manage'), (req, res, next) => {
  const { db } = req.app.locals;
  const l = db.prepare('SELECT * FROM locations WHERE id = ?').get(Number(req.params.id));
  if (!l) return next(new HttpError(404, 'Location not found.'));
  const users = db.prepare("SELECT id, legal_name, preferred_name FROM users WHERE status = 'active' ORDER BY legal_name").all();
  const staff = db.prepare(`SELECT u.id, u.legal_name, u.preferred_name, u.job_title, u.photo_file_id, CASE WHEN u.primary_location_id = ? THEN 'Primary' ELSE 'Additional' END a FROM users u
    WHERE u.status = 'active' AND (u.primary_location_id = ? OR u.id IN (SELECT user_id FROM user_locations WHERE location_id = ?)) ORDER BY u.legal_name`).all(l.id, l.id, l.id);
  res.page({
    title: l.name,
    body: html`<p><a href="/admin/locations">← Locations & departments</a></p><h1>${l.name}</h1>
    <div class="cols"><form method="post" action="/admin/locations/${l.id}" class="card stack">${csrfField(req)}
      ${field('Location name', html`<input name="name" required maxlength="100" value="${l.name}">`)}
      ${field('Address', html`<input name="address" maxlength="200" value="${l.address || ''}">`)}
      <div class="grid-2">${field('Office phone', html`<input name="phone" maxlength="40" value="${l.phone || ''}">`)}${field('Office email', html`<input name="email" type="email" maxlength="200" value="${l.email || ''}">`)}</div>
      ${field('Location manager', html`<select name="manager_user_id">${options(users.map((u) => [u.id, displayName(u)]), l.manager_user_id, { blank: '—' })}</select>`)}
      ${field('Operating hours', html`<input name="hours" maxlength="200" value="${l.hours || ''}">`)}
      ${field('Location-specific instructions', html`<textarea name="instructions" rows="4" maxlength="4000">${l.instructions || ''}</textarea>`)}
      ${field('Status', html`<select name="status">${options([['active', 'Active'], ['inactive', 'Inactive'], ['archived', 'Archived']], l.status)}</select>`, 'Archiving hides it from new assignments. Records and history are kept.')}
      <button class="btn btn-primary">Save location</button></form>
    <section class="card"><h2>Assigned Employees (${staff.length})</h2>${staff.length ? html`<ul class="people">${staff.map((u) => html`<li>${avatar(u, 32)} <a href="/admin/employees/${u.id}">${displayName(u)}</a> <span class="muted small">${u.job_title || ''} · ${u.a}</span></li>`)}</ul>` : empty('No active employees assigned.')}
      <p class="muted small">Assigned vehicles, equipment and location compliance documents will appear here in later phases.</p></section></div>`,
  });
});
r.post('/admin/locations/:id', perm('org.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const l = db.prepare('SELECT * FROM locations WHERE id = ?').get(Number(req.params.id));
  if (!l) return next(new HttpError(404, 'Location not found.'));
  const f = Object.fromEntries(LOC_FIELDS.map((k) => [k, str(req.body[k], k === 'instructions' ? 4000 : 200) || null]));
  f.manager_user_id = Number(f.manager_user_id) || null;
  if (f.phone) f.phone = fmtPhone(f.phone);
  if (!f.name) return next(new HttpError(400, 'Name required.'));
  if (!['active', 'inactive', 'archived'].includes(f.status)) f.status = l.status;
  if (f.email && !isEmail(f.email)) return next(new HttpError(400, 'Office email is not valid.'));
  if (db.prepare('SELECT 1 FROM locations WHERE name = ? AND id <> ?').get(f.name, l.id)) return next(new HttpError(400, 'Another location already has that name.'));
  const { diff } = require('../audit');
  const d = diff(l, f, LOC_FIELDS);
  db.prepare(`UPDATE locations SET ${LOC_FIELDS.map((k) => `${k} = @${k}`).join(', ')}, updated_at = @at WHERE id = @id`).run({ ...f, at: nowIso(), id: l.id });
  if (d.changed) audit.log(req, f.status !== l.status && f.status === 'archived' ? 'location.archived' : 'location.updated', { entityType: 'location', entityId: l.id, before: d.before, after: d.after });
  res.flash('ok', 'Location saved.');
  res.redirect(`/admin/locations/${l.id}`);
});
r.post('/admin/departments', perm('org.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const name = str(req.body.name, 100);
  if (!name) return next(new HttpError(400, 'Name required.'));
  if (db.prepare('SELECT 1 FROM departments WHERE name = ?').get(name)) return next(new HttpError(400, 'That department already exists.'));
  const id = db.prepare('INSERT INTO departments (name, created_at, updated_at) VALUES (?,?,?)').run(name, nowIso(), nowIso()).lastInsertRowid;
  audit.log(req, 'department.created', { entityType: 'department', entityId: id, after: { name } });
  res.redirect('/admin/locations');
});
r.post('/admin/departments/:id/status', perm('org.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const d = db.prepare('SELECT * FROM departments WHERE id = ?').get(Number(req.params.id));
  if (!d) return next(new HttpError(404, 'Department not found.'));
  const status = req.body.status === 'active' ? 'active' : 'archived';
  db.prepare('UPDATE departments SET status = ?, updated_at = ? WHERE id = ?').run(status, nowIso(), d.id);
  audit.log(req, status === 'archived' ? 'department.archived' : 'department.restored', { entityType: 'department', entityId: d.id, before: { status: d.status }, after: { status } });
  res.redirect('/admin/locations');
});

// ================= Roles & permissions (Owner only) =================
r.get('/admin/roles', perm('roles.manage'), (req, res) => {
  const { db } = req.app.locals;
  const roles = db.prepare("SELECT r.*, (SELECT COUNT(*) FROM users u WHERE u.role_id = r.id AND u.status <> 'deactivated') n FROM roles r ORDER BY rank DESC").all();
  const permsOf = (id) => new Set(db.prepare('SELECT permission FROM role_permissions WHERE role_id = ?').all(id).map((x) => x.permission));
  res.page({
    title: 'Roles & Permissions', wide: true,
    body: html`<div class="page-head"><h1>Roles & Permissions</h1><div class="btn-row"><a class="btn" href="/reports/user-permissions">User permission report</a><a class="btn" href="/reports/role-history">Change history</a></div></div>
    <p class="muted">Only Owners can change what each level allows. Owners always hold every permission. Administrators can never grant themselves more access, change Owners, or bypass these controls.</p>
    ${roles.map((ro) => { const ps = permsOf(ro.id); const locked = ro.key === 'owner'; return html`<form method="post" action="/admin/roles/${ro.id}" class="card stack">${csrfField(req)}
      <div class="page-head"><h2>${ro.name} <span class="muted small">· ${ro.n} Account${ro.n === 1 ? '' : 's'} · Authority Rank ${ro.rank}${ro.is_system ? ' · built-in' : ''}</span></h2></div>
      ${locked ? '' : html`<div class="grid-2">${field('Name', html`<input name="name" required maxlength="60" value="${ro.name}" ${ro.is_system ? 'readonly' : ''}>`)}
        ${field('Authority rank (1–99)', html`<input name="rank" type="number" min="1" max="99" value="${ro.rank}" ${ro.is_system ? 'readonly' : ''}>`, 'People can only manage accounts with a lower rank than their own.')}</div>`}
      <div class="perm-grid">${Object.entries(PERMISSIONS).map(([k, label]) => html`<label class="check ${OWNER_ONLY.has(k) ? 'owner-only' : ''}"><input type="checkbox" name="perms" value="${k}" ${ps.has(k) || locked ? 'checked' : ''} ${locked || OWNER_ONLY.has(k) ? 'disabled' : ''}> <span><b>${label}</b> <code class="small">${k}</code>${OWNER_ONLY.has(k) ? ' · Owner only' : ''}</span></label>`)}</div>
      ${locked ? html`<p class="muted small">The Owner level cannot be edited.</p>` : html`${field('Reason for change (required)', html`<input name="reason" required maxlength="300">`)}<div><button class="btn btn-primary">Save ${ro.name}</button></div>`}
    </form>`; })}
    <form method="post" action="/admin/roles" class="card stack">${csrfField(req)}<h2>Create a Custom Permission Level</h2>
      <div class="grid-2">${field('Name', html`<input name="name" required maxlength="60" placeholder="e.g. Office Manager">`)}${field('Authority rank (1–99)', html`<input name="rank" type="number" min="1" max="99" value="60" required>`)}</div>
      ${field('Description', html`<input name="description" maxlength="200">`)}
      <button class="btn">Create level</button><p class="muted small">After creating it, choose its permissions above.</p></form>`,
  });
});
r.post('/admin/roles', perm('roles.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  if (!req.user.isOwner) return next(new HttpError(403, 'Owner only.'));
  const name = str(req.body.name, 60); const rank = Math.max(1, Math.min(99, Number(req.body.rank) || 0));
  if (!name || !rank) return next(new HttpError(400, 'Name and rank are required.'));
  const key = `custom_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 30)}_${Date.now().toString(36)}`;
  if (db.prepare('SELECT 1 FROM roles WHERE name = ?').get(name)) return next(new HttpError(400, 'A level with that name exists.'));
  const id = db.prepare('INSERT INTO roles (key, name, description, rank, is_system, created_at, updated_at) VALUES (?,?,?,?,0,?,?)').run(key, name, str(req.body.description, 200) || null, rank, nowIso(), nowIso()).lastInsertRowid;
  audit.log(req, 'role.created', { entityType: 'role', entityId: id, after: { name, rank } });
  res.flash('ok', `${name} created. Choose its permissions below.`);
  res.redirect('/admin/roles');
});
r.post('/admin/roles/:id', perm('roles.manage'), (req, res, next) => {
  const { db, audit, auth } = req.app.locals;
  if (!req.user.isOwner) return next(new HttpError(403, 'Owner only.'));
  const ro = db.prepare('SELECT * FROM roles WHERE id = ?').get(Number(req.params.id));
  if (!ro || ro.key === 'owner') return next(new HttpError(403, 'The Owner level cannot be edited.'));
  const reason = str(req.body.reason, 300);
  if (!reason) return next(new HttpError(400, 'A reason is required.'));
  const wanted = new Set(toArray(req.body.perms).filter((p) => PERMISSIONS[p] && !OWNER_ONLY.has(p)));
  const before = db.prepare('SELECT permission FROM role_permissions WHERE role_id = ? ORDER BY 1').all(ro.id).map((x) => x.permission);
  const name = ro.is_system ? ro.name : (str(req.body.name, 60) || ro.name);
  const rank = ro.is_system ? ro.rank : Math.max(1, Math.min(99, Number(req.body.rank) || ro.rank));
  db.transaction(() => {
    db.prepare('DELETE FROM role_permissions WHERE role_id = ?').run(ro.id);
    wanted.forEach((p) => db.prepare('INSERT INTO role_permissions VALUES (?,?)').run(ro.id, p));
    db.prepare('UPDATE roles SET name = ?, rank = ?, updated_at = ? WHERE id = ?').run(name, rank, nowIso(), ro.id);
  })();
  const after = [...wanted].sort();
  if (before.join() !== after.join() || name !== ro.name || rank !== ro.rank) {
    audit.log(req, 'role.permissions_changed', { entityType: 'role', entityId: ro.id, before: { name: ro.name, rank: ro.rank, permissions: before }, after: { name, rank, permissions: after }, reason });
    db.prepare('SELECT id FROM users WHERE role_id = ?').all(ro.id).forEach((u) => auth.revokeAllForUser(u.id));
  }
  res.flash('ok', `${name} saved. People with this level will sign in again to pick up the change.`);
  res.redirect('/admin/roles');
});

// ================= Audit log viewer =================
r.get('/admin/audit-log', perm('audit.view'), (req, res) => {
  const { db, audit } = req.app.locals;
  const action = str(req.query.action, 60); const page = Math.max(1, Number(req.query.page) || 1);
  const w = []; const p = [];
  if (action) { w.push('action LIKE ?'); p.push(`${action}%`); }
  if (req.query.entity_type) { w.push('entity_type = ?'); p.push(str(req.query.entity_type, 40)); }
  if (req.query.entity_id) { w.push('entity_id = ?'); p.push(str(req.query.entity_id, 40)); }
  const total = db.prepare(`SELECT COUNT(*) c FROM audit_log ${w.length ? 'WHERE ' + w.join(' AND ') : ''}`).get(...p).c;
  const rows = db.prepare(`SELECT * FROM audit_log ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY id DESC LIMIT 100 OFFSET ?`).all(...p, (page - 1) * 100);
  const chain = req.query.verify ? audit.verifyChain() : null;
  const qs = (n) => `?${new URLSearchParams({ ...req.query, page: String(n) })}`;
  res.page({
    title: 'Audit Log', wide: true,
    body: html`<div class="page-head"><h1>Administrative Audit Log</h1><div class="btn-row"><a class="btn" href="/admin/audit-log?verify=1">Verify integrity</a>
      ${req.user.permissions.has('reports.confidential') ? html`<a class="btn" href="/reports/audit-log">Export</a>` : ''}</div></div>
    <p class="muted small">Every entry is permanent. The database rejects any attempt to edit or delete entries, and each entry is chained to the previous one so tampering outside the app can be detected.</p>
    ${chain ? html`<div class="flash ${chain.ok ? 'flash-ok' : 'flash-error'}">${chain.ok ? `Integrity verified: all ${chain.count} entries are intact and in order.` : `Integrity check FAILED at entry #${chain.brokenAt}. Contact your system administrator.`}</div>` : ''}
    <form class="filters" method="get"><input name="action" value="${action}" placeholder="Action starts with… (e.g. employee.)" aria-label="Action"><button class="btn">Filter</button></form>
    <p class="muted small">${total} entries</p>
    <div class="tbl-wrap"><table class="tbl small"><thead><tr><th>#</th><th>When (Pacific)</th><th>Who</th><th>Action</th><th>Record</th><th>Change</th><th>Reason</th></tr></thead><tbody>
    ${rows.map((e) => html`<tr><td>${e.id}</td><td>${fmtDateTime(e.at)}</td><td>${e.actor_name}</td><td><code>${e.action}</code></td><td>${e.entity_type || ''} ${e.entity_id || ''}</td>
      <td class="json">${e.before_json ? html`<div><span class="muted">before</span> ${e.before_json}</div>` : ''}${e.after_json ? html`<div><span class="muted">after</span> ${e.after_json}</div>` : ''}</td><td>${e.reason || ''}</td></tr>`)}</tbody></table></div>
    <div class="btn-row">${page > 1 ? html`<a class="btn" href="${qs(page - 1)}">← Newer</a>` : ''}${page * 100 < total ? html`<a class="btn" href="${qs(page + 1)}">Older →</a>` : ''}</div>`,
  });
});

// ================= Company settings (Owner) =================
const SETTING_FIELDS = [
  ['company_name', 'Company legal name'], ['app_name', 'Application name'], ['slogan', 'Slogan'], ['company_address', 'Company address'],
  ['company_phone', 'Company phone'], ['company_email', 'Company email'], ['operating_authority', 'Operating authority identifiers (e.g. UTC permit, USDOT)'],
  ['report_confidentiality', 'Report confidentiality notice'], ['report_footer', 'Report footer'],
];
r.get('/admin/settings', perm('settings.manage'), (req, res) => {
  const s = req.app.locals.settings();
  res.page({
    title: 'Company Settings',
    body: html`<h1>Company Settings</h1>
    <form method="post" action="/admin/settings" enctype="multipart/form-data" class="card stack">${csrfField(req)}
      ${SETTING_FIELDS.map(([k, l]) => field(l, k.startsWith('report_') ? html`<textarea name="${k}" rows="2" maxlength="500">${s[k]}</textarea>` : html`<input name="${k}" maxlength="300" value="${s[k]}">`))}
      <p class="small">Emergency contacts and procedure guides are managed in the <a href="/admin/emergency">Emergency Center</a>.</p>
      ${field('Payroll provider link (optional)', html`<input name="payroll_url" type="url" maxlength="300" value="${s.payroll_url}" placeholder="https://">`, 'Shown to employees under My Employee Records. Crew Central links to the official payroll provider instead of storing pay documents.')}
      <fieldset class="box"><legend>Help Us Get Better</legend>
        <label class="check"><input type="checkbox" name="feedback_anonymous" value="1" ${s.feedback_anonymous === '1' ? 'checked' : ''}> Allow anonymous submissions (the privacy limits are explained to employees on the form)</label>
        ${field('Note shown on the serious workplace concern form', html`<textarea name="serious_concern_note" rows="3" maxlength="1000">${s.serious_concern_note}</textarea>`)}
      </fieldset>
      <fieldset class="box"><legend>Official Logo</legend>
        ${s.logo_file_id ? html`<img src="/branding/logo" alt="Current logo" class="logo-preview">` : html`<p class="small">No logo uploaded. The app shows a plain text wordmark until the official logo is added. We will not invent a logo.</p>`}
        ${field('Upload official logo (PNG or JPG; used on screens and reports)', html`<input type="file" name="files" accept="image/png,image/jpeg">`)}
      </fieldset>
      ${field('Reason for change (optional)', html`<input name="reason" maxlength="300">`)}
      <button class="btn btn-primary">Save settings</button></form>
    ${(() => { const em = req.app.locals.email; const st = Object.fromEntries(req.app.locals.db.prepare("SELECT status, COUNT(*) c FROM email_outbox WHERE created_at > ? GROUP BY status").all(new Date(Date.now() - 7 * 864e5).toISOString()).map((x) => [x.status, x.c]));
      return html`<section class="card stack"><h2>Email and Reminders</h2>
      ${em.configured() ? html`<p><span class="pill ok">Connected</span> Sending through ${em.describe()}.</p>
        <p class="small muted">Last 7 days: ${st.sent || 0} sent, ${st.queued || 0} waiting, ${st.failed || 0} failed.</p>
        <form method="post" action="/admin/settings/test-email" class="inline">${csrfField(req)}<button class="btn">Send me a test email</button></form>`
      : html`<p><span class="pill muted">Not connected</span> Notifications appear in the app only. To send email, add the SMTP settings to the container (see the Unraid guide). Passwords are never stored in the app.</p>`}
      ${(() => { const chk = require('../email').setupCheck(); return html`<details class="box" ${chk.problems.length || !em.configured() ? 'open' : ''}><summary>Email setup check</summary>
        <p class="small muted">What Crew Central can see in the container settings. Values are never shown. After changing anything in Unraid, choose Apply so the container restarts, then reload this page.</p>
        <ul class="small">${chk.rows.map(([k, ok]) => html`<li><code>${k}</code> ${ok ? html`<span class="pill ok">Set</span>` : html`<span class="pill ${k === 'APP_URL' ? 'muted' : 'critical'}">Missing</span>`}</li>`)}</ul>
        ${chk.problems.length ? html`<div class="flash flash-error"><p><b>Things to fix:</b></p><ul>${chk.problems.map((p) => html`<li>${p}</li>`)}</ul></div>` : html`<p class="small">${pill('No problems spotted', 'ok')}</p>`}</details>`; })()}
      <form method="post" action="/admin/settings/notifications" class="stack">${csrfField(req)}
        ${field('Web address people use to open Crew Central', html`<input name="app_url" type="url" maxlength="200" value="${process.env.APP_URL || s.app_url}" ${process.env.APP_URL ? 'disabled' : ''} placeholder="https://crew.example.com">`, process.env.APP_URL ? 'Set by the APP_URL container setting.' : 'Used for links in emails.')}
        <div class="grid-2">${field('Quiet hours start (Pacific, 0–23)', html`<input type="number" min="0" max="23" name="quiet_hours_start" value="${s.quiet_hours_start}">`)}
          ${field('Quiet hours end (Pacific, 0–23)', html`<input type="number" min="0" max="23" name="quiet_hours_end" value="${s.quiet_hours_end}">`)}</div>
        <p class="small muted">Non-urgent email waits until quiet hours end. Urgent safety alerts are sent right away.</p>
        ${field('Default document reminder schedule (days before expiration)', html`<input name="default_reminder_days" maxlength="60" value="${s.default_reminder_days}">`, '0 means on the day it expires; negative numbers mean after it expires.')}
        <div><button class="btn">Save email and reminder settings</button></div></form></section>`; })()}
    <section class="card stack"><h2>Invitation Message</h2>
      <form method="post" action="/admin/settings/invite-message" class="stack">${csrfField(req)}
        ${field('Message included in every employee invitation email', html`<textarea name="invite_message" rows="5" maxlength="2000" placeholder="e.g. Welcome to the BackBreakersNW team! Crew Central is where you'll find your schedule, truck checklists and company news. Questions? Call the office.">${s.invite_message || ''}</textarea>`, 'It appears at the top of the email, above the sign-up link. You can still change it for one person when you send their invitation. Leave blank for no message.')}
        <div><button class="btn">Save invitation message</button></div></form></section>
    ${req.user.isOwner ? html`<section class="card stack"><h2>Employee Numbers</h2>
      <form method="post" action="/admin/settings/employee-numbers" class="stack">${csrfField(req)}
        <label class="check"><input type="checkbox" name="show_employee_numbers" value="1" ${s.show_employee_numbers !== '0' ? 'checked' : ''}> Show employee numbers on screens</label>
        <p class="small muted">When this is off, employee numbers are hidden everywhere people look (lists, profiles, choosers). They are still kept on each record and in downloaded reports and record packages, which need a unique ID. Owners can change a person's number on their employee record.</p>
        <div><button class="btn">Save</button></div></form></section>` : ''}
    ${req.user.isOwner ? html`<section class="card stack"><h2>Employee Directory</h2>
      <form method="post" action="/admin/settings/directory-phones" class="stack">${csrfField(req)}
        <label class="check"><input type="checkbox" name="directory_phones_all" value="1" ${s.directory_phones_all !== '0' ? 'checked' : ''}> Show every employee's phone number in the Employee Directory</label>
        <p class="small muted">When this is off, a phone number is shown only if that employee chose to share it under My Profile. Email addresses always follow each employee's own choice.</p>
        <div><button class="btn">Save</button></div></form></section>` : ''}
    ${req.user.isOwner ? html`<section class="card stack"><h2>Crew Games (Hidden)</h2>
      <form method="post" action="/admin/settings/games" class="stack">${csrfField(req)}
        <label class="check"><input type="checkbox" name="games_enabled" value="1" ${s.games_enabled !== '0' ? 'checked' : ''}> Allow the hidden Fleet Battle game</label>
        <p class="small muted">It isn't in any menu. To open it, tap the logo at the top 5 times quickly. Turn this off to hide it completely.</p>
        <div><button class="btn">Save</button></div></form></section>` : ''}
    ${req.user.isOwner ? html`<section class="card stack"><h2>Testing Phase</h2>
      <form method="post" action="/admin/settings/employee-delete" class="stack">${csrfField(req)}
        <label class="check"><input type="checkbox" name="allow_employee_delete" value="1" ${s.allow_employee_delete === '1' ? 'checked' : ''}> Let Owners permanently delete employees</label>
        <p class="small muted">Useful for removing test accounts. Turn it off before real employees start using Crew Central: Washington requires keeping personnel records, and audits rely on job and driver history. Deactivate is always available for people who leave.</p>
        <div><button class="btn">Save</button></div></form></section>` : ''}
    <section class="card"><h2>Daily Operations Policies</h2><p class="small muted">Set these to match current company policy and Washington rules. Crew Central alerts and records; it never decides legal questions.</p>
      <form method="post" action="/admin/settings/operations" class="stack">${csrfField(req)}
        <div class="grid-2">${field('Scope change limit (% of original estimate)', html`<input type="number" min="100" max="300" name="scope_threshold_pct" value="${s.scope_threshold_pct}">`, 'Management is alerted when a job is projected to reach this. The company procedure references 125%.')}
          ${field('Early warning at (% of original estimate)', html`<input type="number" min="100" max="300" name="scope_warning_pct" value="${s.scope_warning_pct}">`)}</div>
        ${field('Extra scope change instructions for crews (optional)', html`<textarea name="scope_instructions" rows="3" maxlength="2000">${s.scope_instructions || ''}</textarea>`, 'Shown under the standard steps on the scope change form.')}
        ${field('Possibly protected leave types (comma separated)', html`<input name="protected_leave_categories" maxlength="300" value="${s.protected_leave_categories}">`, 'Reviewers are warned not to deny these for staffing, scheduling or notice reasons. Example: Sick leave')}
        ${field('Serious incident categories (urgent alerts, comma separated)', html`<input name="serious_incident_categories" maxlength="400" value="${s.serious_incident_categories}">`)}
        ${field('Days after a job that the crew can still see customer details', html`<input type="number" min="0" max="365" name="customer_info_days" value="${s.customer_info_days}">`)}
        <div><button class="btn">Save operations policies</button></div></form></section>
    ${req.user.permissions.has('retention.manage') ? html`<section class="card"><h2>Record Retention</h2><p class="small">Record how long each kind of record must be kept. <a href="/admin/retention">Retention settings</a></p></section>` : ''}
    <section class="card"><h2>Data Ownership</h2>
      <p class="small">Download a complete copy of Crew Central's records: a database snapshot, every uploaded file, and a readable JSON and spreadsheet export of every table. Passwords, sign-in secrets and session tokens are excluded. This is also a backup you can restore from.</p>
      ${req.user.permissions.has('data.export') ? html`<form method="post" action="/admin/data-export">${csrfField(req)}<button class="btn" ${confirmAttr('Generate a full company data export? This download is recorded in the audit log.')}>Download full company data export</button></form>` : ''}
    </section>
    ${req.user.permissions.has('data.export') ? (() => { const list = listBackups(req.app.locals.backupDir); return html`<section class="card"><h2>Backups</h2>
      <p class="small">${req.app.locals.backupHour === null ? 'Automatic nightly backups are turned off.' : `A backup runs automatically every night at ${req.app.locals.backupHour}:00 Pacific time. The newest 30 are kept.`} Backups are saved to the server's backup folder; keep a copy somewhere else too (see the Unraid guide).</p>
      <form method="post" action="/admin/backups">${csrfField(req)}<button class="btn">Back up now</button></form>
      ${list.length ? html`<ul class="plain">${list.slice(0, 10).map((b) => html`<li>${b.ok ? html`<span class="pill ok">Verified</span>` : html`<span class="pill critical">Check failed</span>`} ${b.name.replace('crew-central-', '')}</li>`)}</ul>` : empty('No backups yet.')}
    </section>`; })() : ''}`,
  });
});
r.post('/admin/settings', perm('settings.manage'), (req, res, next) => {
  const { db, audit, saveUploads, settings } = req.app.locals;
  if (!req.user.isOwner) return next(new HttpError(403, 'Owner only.'));
  const before = settings();
  const changes = {};
  const up = db.prepare('UPDATE settings SET value = ?, updated_at = ?, updated_by = ? WHERE key = ?');
  for (const [k] of [...SETTING_FIELDS, ['payroll_url'], ['serious_concern_note'], ['feedback_anonymous']]) {
    let v = str(req.body[k], 3000);
    if (k === 'feedback_anonymous') v = req.body[k] ? '1' : '0';
    if (k === 'company_phone') v = fmtPhone(v);
    if (k === 'payroll_url' && v && !/^https:\/\//i.test(v)) continue;
    if (k === 'company_name' && !v) continue;
    if (v !== before[k]) { changes[k] = v; up.run(v, nowIso(), req.user.id, k); }
  }
  req.files = (req.files || []).filter((f) => /^image\/(png|jpeg)$/.test(f.mimetype)).slice(0, 1);
  const [logo] = saveUploads(req, 'logo', 'settings', null);
  if (logo) { changes.logo_file_id = String(logo); up.run(String(logo), nowIso(), req.user.id, 'logo_file_id'); }
  if (Object.keys(changes).length) {
    audit.log(req, 'settings.changed', { entityType: 'settings', before: Object.fromEntries(Object.keys(changes).map((k) => [k, before[k]])), after: changes, reason: str(req.body.reason, 300) || null });
  }
  res.flash('ok', Object.keys(changes).length ? 'Settings saved.' : 'No changes.');
  res.redirect('/admin/settings');
});

r.post('/admin/settings/notifications', perm('settings.manage'), (req, res, next) => {
  const { db, audit, settings } = req.app.locals;
  if (!req.user.isOwner) return next(new HttpError(403, 'Owner only.'));
  const before = settings(); const changes = {};
  const hour = (v) => { const n = parseInt(v, 10); return Number.isInteger(n) && n >= 0 && n <= 23 ? String(n) : null; };
  const vals = {
    quiet_hours_start: hour(req.body.quiet_hours_start), quiet_hours_end: hour(req.body.quiet_hours_end),
    default_reminder_days: str(req.body.default_reminder_days, 60).replace(/[^\d,-]/g, '') || null,
  };
  if (!process.env.APP_URL && req.body.app_url !== undefined) {
    const u = str(req.body.app_url, 200).replace(/\/$/, '');
    if (u && !/^https?:\/\/[^\s]+$/.test(u)) return next(new HttpError(400, 'Enter a full web address starting with https://'));
    vals.app_url = u;
  }
  const up = db.prepare('UPDATE settings SET value = ?, updated_at = ?, updated_by = ? WHERE key = ?');
  for (const [k, v] of Object.entries(vals)) if (v !== null && v !== before[k]) { changes[k] = v; up.run(v, nowIso(), req.user.id, k); }
  if (Object.keys(changes).length) audit.log(req, 'settings.changed', { entityType: 'settings', before: Object.fromEntries(Object.keys(changes).map((k) => [k, before[k]])), after: changes });
  res.flash('ok', Object.keys(changes).length ? 'Saved.' : 'No changes.');
  res.redirect('/admin/settings');
});


r.post('/admin/settings/invite-message', perm('settings.manage'), (req, res) => {
  const { db, audit, settings } = req.app.locals;
  const before = settings().invite_message || ''; const v = String(req.body.invite_message || '').replace(/\r\n/g, '\n').trim().slice(0, 2000);
  if (v !== before) {
    db.prepare('INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by').run('invite_message', v, nowIso(), req.user.id);
    audit.log(req, 'settings.changed', { entityType: 'settings', before: { invite_message: before }, after: { invite_message: v } });
  }
  res.flash('ok', v ? 'Invitation message saved.' : 'Invitation message removed.');
  res.redirect('/admin/settings');
});
r.post('/admin/settings/employee-numbers', perm('settings.manage'), (req, res, next) => {
  const { db, audit, settings } = req.app.locals;
  if (!req.user.isOwner) return next(new HttpError(403, 'Owner only.'));
  const before = settings().show_employee_numbers; const v = req.body.show_employee_numbers ? '1' : '0';
  if (v !== before) {
    db.prepare('INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by').run('show_employee_numbers', v, nowIso(), req.user.id);
    audit.log(req, 'settings.changed', { entityType: 'settings', before: { show_employee_numbers: before }, after: { show_employee_numbers: v } });
  }
  res.flash('ok', v === '1' ? 'Employee numbers are shown.' : 'Employee numbers are hidden on screens.');
  res.redirect('/admin/settings');
});
r.post('/admin/settings/directory-phones', perm('settings.manage'), (req, res, next) => {
  const { db, audit, settings } = req.app.locals;
  if (!req.user.isOwner) return next(new HttpError(403, 'Owner only.'));
  const before = settings().directory_phones_all; const v = req.body.directory_phones_all ? '1' : '0';
  if (v !== before) {
    db.prepare('INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by').run('directory_phones_all', v, nowIso(), req.user.id);
    audit.log(req, 'settings.changed', { entityType: 'settings', before: { directory_phones_all: before }, after: { directory_phones_all: v } });
  }
  res.flash('ok', v === '1' ? 'Every phone number now shows in the directory.' : 'The directory shows only phone numbers employees chose to share.');
  res.redirect('/admin/settings');
});
r.post('/admin/settings/employee-delete', perm('settings.manage'), (req, res, next) => {
  const { db, audit, settings } = req.app.locals;
  if (!req.user.isOwner) return next(new HttpError(403, 'Owner only.'));
  const before = settings().allow_employee_delete; const v = req.body.allow_employee_delete ? '1' : '0';
  if (v !== before) {
    db.prepare('INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by').run('allow_employee_delete', v, nowIso(), req.user.id);
    audit.log(req, 'settings.changed', { entityType: 'settings', before: { allow_employee_delete: before }, after: { allow_employee_delete: v } });
  }
  res.flash('ok', v === '1' ? 'Owners can permanently delete employees.' : 'Permanent employee delete is turned off.');
  res.redirect('/admin/settings');
});
r.post('/admin/settings/operations', perm('settings.manage'), (req, res, next) => {
  const { db, audit, settings } = req.app.locals;
  if (!req.user.isOwner) return next(new HttpError(403, 'Owner only.'));
  const before = settings(); const changes = {};
  const pct = (v) => { const n = parseInt(v, 10); return Number.isInteger(n) && n >= 100 && n <= 300 ? String(n) : null; };
  const list = (v, max) => str(v, max).split(',').map((x) => x.trim()).filter(Boolean).join(',');
  const vals = { scope_threshold_pct: pct(req.body.scope_threshold_pct), scope_warning_pct: pct(req.body.scope_warning_pct), scope_instructions: str(req.body.scope_instructions, 2000),
    protected_leave_categories: list(req.body.protected_leave_categories, 300), serious_incident_categories: list(req.body.serious_incident_categories, 400),
    customer_info_days: (() => { const n = parseInt(req.body.customer_info_days, 10); return Number.isInteger(n) && n >= 0 && n <= 365 ? String(n) : null; })() };
  if (vals.scope_threshold_pct && vals.scope_warning_pct && Number(vals.scope_warning_pct) > Number(vals.scope_threshold_pct)) return next(new HttpError(400, 'The early warning must be at or below the limit.'));
  const up = db.prepare('INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by');
  for (const [k, v] of Object.entries(vals)) if (v !== null && v !== before[k]) { changes[k] = v; up.run(k, v, nowIso(), req.user.id); }
  if (Object.keys(changes).length) audit.log(req, 'settings.changed', { entityType: 'settings', before: Object.fromEntries(Object.keys(changes).map((k) => [k, before[k]])), after: changes });
  res.flash('ok', Object.keys(changes).length ? 'Saved.' : 'No changes.');
  res.redirect('/admin/settings');
});
r.post('/admin/settings/test-email', perm('settings.manage'), async (req, res) => {
  const { email, audit } = req.app.locals;
  try {
    await email.sendNow({ to: req.user.email, subject: 'Crew Central test email', body: 'This is a test from BackBreakersNW Crew Central. Email delivery is working.' });
    audit.log(req, 'email.test_sent', { entityType: 'settings', after: { to: req.user.email } });
    res.flash('ok', `Test email sent to ${req.user.email}. Check your inbox (and spam folder).`);
  } catch (e) {
    res.flash('error', `The test email could not be sent. ${require('../email').explainError(e)}`);
  }
  res.redirect('/admin/settings');
});

// Record retention: ownership records the periods; the app never deletes records automatically.
r.get('/admin/retention', perm('retention.manage'), (req, res) => {
  const { db } = req.app.locals;
  const rows = db.prepare('SELECT p.*, u.legal_name FROM retention_policies p LEFT JOIN users u ON u.id = p.updated_by ORDER BY p.rowid').all();
  res.page({
    title: 'Record Retention', wide: true,
    body: html`<h1>Record Retention</h1>
    <div class="banner warn"><b>Nothing is ever deleted automatically.</b> These settings record how long ownership has decided each kind of record must be kept, so reports can show it. Periods are not filled in for you: confirm them with your attorney, accountant or the Washington UTC before entering them.</div>
    <form method="post" action="/admin/retention" class="card stack">${csrfField(req)}
      <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Record type</th><th>Keep for</th><th>Counted from</th><th>Source or reference</th><th>Last changed</th></tr></thead><tbody>
      ${rows.map((p) => html`<tr><td><b>${p.label}</b></td>
        <td><div class="row-form"><input type="number" min="1" max="100" name="v_${p.category}" value="${p.period_value || ''}" style="width:5em" aria-label="${p.label} period">
          <select name="u_${p.category}" aria-label="${p.label} unit">${options([['', 'Not set'], ['years', 'years'], ['months', 'months'], ['indefinite', 'Keep indefinitely']], p.period_unit || '')}</select></div></td>
        <td><input name="b_${p.category}" maxlength="200" value="${p.basis || ''}" placeholder="e.g. separation date" aria-label="${p.label} counted from"></td>
        <td><input name="r_${p.category}" maxlength="300" value="${p.reference || ''}" placeholder="e.g. WAC section or advisor" aria-label="${p.label} reference"></td>
        <td class="small muted">${p.updated_at ? html`${fmtDateTime(p.updated_at)}<br>${p.legal_name || ''}` : 'Never'}</td></tr>`)}</tbody></table></div>
      ${field('Reason for change (required)', html`<input name="reason" maxlength="300" required>`)}
      <div class="btn-row"><button class="btn btn-primary">Save retention settings</button><a class="btn" href="/reports/retention-summary">Retention summary report</a></div></form>`,
  });
});
r.post('/admin/retention', perm('retention.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  if (!req.user.isOwner) return next(new HttpError(403, 'Owner only.'));
  const reason = str(req.body.reason, 300);
  if (!reason) return next(new HttpError(400, 'Give a reason for the change.'));
  const rows = db.prepare('SELECT * FROM retention_policies').all();
  const up = db.prepare('UPDATE retention_policies SET period_value = ?, period_unit = ?, basis = ?, reference = ?, updated_by = ?, updated_at = ? WHERE category = ?');
  const before = {}; const after = {};
  for (const p of rows) {
    const k = p.category;
    const unit = ['years', 'months', 'indefinite'].includes(req.body[`u_${k}`]) ? req.body[`u_${k}`] : null;
    const n = parseInt(req.body[`v_${k}`], 10);
    const value = unit && unit !== 'indefinite' && n >= 1 && n <= 100 ? n : null;
    if (unit && unit !== 'indefinite' && !value) return next(new HttpError(400, `Enter how many ${unit} for ${p.label}.`));
    const v = { period_value: value, period_unit: unit, basis: str(req.body[`b_${k}`], 200) || null, reference: str(req.body[`r_${k}`], 300) || null };
    if (Object.keys(v).some((x) => (v[x] ?? null) !== (p[x] ?? null))) {
      before[p.label] = { period_value: p.period_value, period_unit: p.period_unit, basis: p.basis, reference: p.reference };
      after[p.label] = v;
      up.run(v.period_value, v.period_unit, v.basis, v.reference, req.user.id, nowIso(), k);
    }
  }
  if (Object.keys(after).length) audit.log(req, 'retention.changed', { entityType: 'retention', before, after, reason });
  res.flash('ok', Object.keys(after).length ? `Saved ${Object.keys(after).length} change${Object.keys(after).length === 1 ? '' : 's'}.` : 'No changes.');
  res.redirect('/admin/retention');
});

// Full data portability export (Owner): DB snapshot + uploads + JSON/CSV of every table, secrets stripped.
const SECRET_COLUMNS = { users: ['password_hash', 'mfa_secret'], sessions: '*', trusted_devices: '*', auth_tokens: '*', login_attempts: '*' };
r.post('/admin/data-export', perm('data.export'), async (req, res, next) => {
  const { db, audit, dataDir, uploadDir, svc } = req.app.locals;
  if (!req.user.isOwner) return next(new HttpError(403, 'Owner only.'));
  const number = svc.nextNumber('report_runs', `EXP-${pacificToday().replace(/-/g, '')}-`, 3);
  const tmp = path.join(dataDir, `export-${Date.now()}.db`);
  try {
    await db.backup(tmp);
    // Strip secrets from the snapshot copy itself
    const Database = require('better-sqlite3');
    const snap = new Database(tmp);
    snap.exec("UPDATE users SET password_hash = NULL, mfa_secret = NULL; DELETE FROM sessions; DELETE FROM trusted_devices; DELETE FROM auth_tokens; DELETE FROM login_attempts;");
    snap.exec('VACUUM');
    snap.close();
  } catch (e) { return next(e); }
  db.prepare('INSERT INTO report_runs (number, report_key, title, format, filters_json, row_count, generated_by, generated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(number, 'data-export', 'Full company data export', 'zip', '{}', 0, req.user.id, nowIso());
  audit.log(req, 'data.full_export', { entityType: 'export', entityId: number });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((t) => t.name);
  res.attachment(`BackBreakersNW_CrewCentral_FullExport_${number}.zip`);
  const zip = new ZipArchive({ zlib: { level: 6 } });
  zip.on('error', (e) => { console.error(e); res.destroy(e); });
  zip.on('end', () => fs.rm(tmp, { force: true }, () => {}));
  zip.pipe(res);
  zip.append(`BackBreakersNW Crew Central — full company data export
Export ID: ${number}
Generated: ${fmtDateTime(nowIso())} by ${displayName(req.user)} [${req.user.employee_number}]

Contents
  database/crew-central.db   SQLite database snapshot (open with any SQLite tool, or restore by placing it in the data folder)
  tables/*.json              Every table as JSON, including record IDs and relationship IDs
  uploads/                   Every uploaded file, under its stored name (see tables/files.json for original names and SHA-256 checksums)

Excluded for security: password hashes, two-step sign-in secrets, active sessions, one-time links and sign-in attempts.
`, { name: 'README.txt' });
  zip.file(tmp, { name: 'database/crew-central.db' });
  for (const t of tables) {
    const rule = SECRET_COLUMNS[t];
    if (rule === '*') continue;
    const rows = db.prepare(`SELECT * FROM ${t}`).all().map((row) => { if (rule) rule.forEach((c) => delete row[c]); return row; });
    zip.append(JSON.stringify(rows, null, 1), { name: `tables/${t}.json` });
  }
  if (fs.existsSync(uploadDir)) zip.directory(uploadDir, 'uploads');
  zip.finalize();
});

r.post('/admin/backups', perm('data.export'), async (req, res, next) => {
  const { audit, dataDir, backupDir } = req.app.locals;
  try {
    const out = await runBackup({ dataDir, backupDir, keep: Number(process.env.BACKUP_KEEP) || 30 });
    audit.log(req, 'backup.completed', { entityType: 'backup', entityId: path.basename(out.dest), after: { integrity: out.integrity, manual: true } });
    res.flash(out.integrity === 'ok' ? 'ok' : 'error', out.integrity === 'ok' ? `Backup complete and verified (${out.users} employee records).` : 'Backup finished but failed its integrity check.');
    res.redirect('/admin/settings');
  } catch (e) { next(e); }
});

// ================= Build roadmap =================
const ROADMAP = [
  ['Phase 1 · Company Foundation', 'live', ['Secure sign-in with invitations, password reset links and optional two-step sign-in', 'Owner, Administrator, Manager/Crew Lead and Crew Member levels plus custom levels, enforced on the server',
    'Locations and departments', 'Employee records, directory and correction requests', 'Owner/Admin dashboard and personal employee dashboard', 'Announcements with targeting, scheduling, versions and acknowledgments',
    'Tamper-evident audit log', 'Reports & Downloads (PDF, Excel, CSV) and employee file packages (ZIP)', 'Full company data export', 'Installable on phones (home-screen app)']],
  ['Phase 2 · Administrative Infrastructure', 'live', ['Custom form & checklist builder with versions, repeating checklists, approvals and amendments', 'Company document library with versions, acknowledgments, review and expiration reminders', 'Requests & approval center', 'Email notifications through the company email account, with quiet hours and personal preferences', 'Record retention settings (no automatic deletion)', 'Regulatory document library with verification status']],
  ['Phase 3 · Fleet & Equipment', 'live', ['Vehicle profiles and QR codes', 'Pre-trip and post-trip inspections with out-of-service workflow', 'Equipment inventories and discrepancies', 'Maintenance requests and preventative reminders', 'Complete vehicle file downloads']],
  ['Phase 4 · Daily Moving Operations', 'live', ['Time-off requests with absence calendar and manually entered balances', 'Crew schedules and job, driver and vehicle assignments (manual entry or import until SmartMoving is connected)', 'Incident, damage and injury reporting with investigations', 'Scope change and revised estimate authorization', 'Complete job, incident and scope change file downloads']],
  ['Phase 5 · Training & Culture', 'live', ['Training Academy with versioned courses, quizzes, acknowledgments and supervisor verification', 'New employee onboarding checklists', 'Certifications with expiration reminders', 'Company messaging and group chats', 'Crew Rewards: points, badges, rewards catalog, nominations', 'Verified customer feedback leaderboard and competitions', 'Employee training file downloads']],
  ['Phase 6 · UTC Audit & Compliance Center', 'live', ['Compliance dashboard and gap reports', 'Driver qualification files', 'Expiration and renewal monitoring', 'Corrective actions', 'Audit case management and one-click audit packages', 'Preservation holds and disposal authorizations', 'Simulated internal (practice) audits']],
  ['Phase 7 · Employee Experience & Launch', 'live', ['Help Us Get Better: suggestions, confidential and anonymous concerns', 'Emergency Center with approved procedures, offline copy and safety check-ins', 'Disciplinary records in the employee file', 'Final employee dashboard and in-app guides', 'Launch readiness checklist, backup restore test and security testing']],
  ['Phase 8 · Integrations', 'live', ['Integrations center: Owner authorization, security review, on/off and permanent history for every connection', 'Private calendar feed for Google Calendar, Apple Calendar and Outlook', 'SmartMoving job imports with history, and SmartMoving document references on jobs', 'Payroll time-off and accounting cost exports', 'Live SmartMoving, Google Business Profile, payroll and accounting connections: waiting on API access and ownership authorization (nothing simulated)']],
];
r.get('/admin/roadmap', perm('dashboard.admin'), (req, res) => {
  res.page({
    title: 'Build Roadmap',
    body: html`<h1>Crew Central Build Roadmap</h1><p class="muted">Follows the phases in the master specification. Only items marked Live are available; nothing on later phases is simulated.</p>
    ${ROADMAP.map(([t, st, items]) => html`<section class="card roadmap ${st}"><h2>${t} ${st === 'live' ? html`<span class="pill ok">Live</span>` : st === 'next' ? html`<span class="pill info">Next</span>` : html`<span class="pill muted">Planned</span>`}</h2>
      <ul>${items.map((i) => html`<li>${i}</li>`)}</ul></section>`)}`,
  });
});

module.exports = r;
