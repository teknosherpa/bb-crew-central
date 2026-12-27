'use strict';
const express = require('express');
const { fmtPhone, plain, html, str, nowIso, fmtDate, fmtDateTime, longPacificDate, pacificToday, firstName, displayName, HttpError } = require('../util');
const { empNo } = require('../util');
const { csrfField, options, field, priorityPill, statusPill, empty, avatar, pill } = require('../ui');
const { icon } = require('../layout');
const { PRIORITY_RANK } = require('../services');
const { newTotpSecret, verifyTotp, TRUST_DAYS } = require('../auth');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);

// Announcements visible to a user right now
function visibleAnnouncements(db, userId, { includePast = false } = {}) {
  const now = nowIso();
  return db.prepare(`SELECT a.*, v.title, v.body,
      (SELECT acknowledged_at FROM announcement_acks k WHERE k.announcement_id = a.id AND k.user_id = ? AND k.version = a.ack_version) acked_at,
      (SELECT first_viewed_at FROM announcement_views w WHERE w.announcement_id = a.id AND w.user_id = ?) viewed_at
    FROM announcements a JOIN announcement_recipients rc ON rc.announcement_id = a.id AND rc.user_id = ?
    JOIN announcement_versions v ON v.announcement_id = a.id AND v.version = a.current_version
    WHERE ${includePast ? "a.status IN ('published','archived')" : "a.status = 'published' AND (a.expires_at IS NULL OR a.expires_at > ?)"}
    ORDER BY a.pinned DESC, a.published_at DESC`).all(userId, userId, userId, ...(includePast ? [] : [now]));
}

function annCard(a, { compact = false } = {}) {
  const needsAck = a.requires_ack && !a.acked_at;
  return html`<a class="ann-card prio-${(a.priority || '').split(' ')[0].toLowerCase()} ${a.viewed_at ? '' : 'unread'}" href="/announcements/${a.id}">
    <div class="ann-top">${priorityPill(a.priority)} <span class="muted small">${a.category}</span>${a.pinned ? html` <span class="pill">Pinned</span>` : ''}</div>
    <div class="ann-title">${a.is_demo ? '[DEMO] ' : ''}${a.title}</div>
    ${compact ? '' : html`<div class="ann-snippet">${plain(a.body).slice(0, 160)}${plain(a.body).length > 160 ? '…' : ''}</div>`}
    <div class="ann-foot muted small">${fmtDateTime(a.published_at)} ${needsAck ? html`<span class="pill important">Acknowledgment required</span>` : a.requires_ack ? html`<span class="pill ok">Acknowledged</span>` : ''}</div>
  </a>`;
}

// ---------------- Home dashboard ----------------
r.get('/', login, (req, res) => {
  const { db, settings } = req.app.locals;
  const u = req.user;
  const s = settings();
  const anns = visibleAnnouncements(db, u.id);
  const needAck = anns.filter((a) => a.requires_ack && !a.acked_at).sort((a, b) => PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority]);
  // Urgent items stay at the top until acknowledged (or, if no acknowledgment is required, until opened).
  const alerts = anns.filter((a) => ['Critical Safety Alert', 'Urgent'].includes(a.priority)
    && (a.requires_ack ? !a.acked_at : !a.viewed_at));
  const others = anns.filter((a) => !alerts.includes(a)).slice(0, 6);
  const loc = u.primary_location_id && db.prepare('SELECT name FROM locations WHERE id = ?').get(u.primary_location_id);
  const today = pacificToday(); const md = today.slice(5);
  const monthPrefix = today.slice(5, 7);
  const bdays = db.prepare("SELECT id, legal_name, preferred_name, photo_file_id, birth_month_day FROM users WHERE status = 'active' AND share_birthday = 1 AND birth_month_day LIKE ? ORDER BY birth_month_day").all(`${monthPrefix}-%`);
  const annivs = db.prepare("SELECT id, legal_name, preferred_name, photo_file_id, hire_date FROM users WHERE status = 'active' AND share_anniversary = 1 AND hire_date IS NOT NULL AND substr(hire_date, 6, 2) = ? AND substr(hire_date,1,4) < ?").all(monthPrefix, today.slice(0, 4));
  const pendingCorr = db.prepare("SELECT COUNT(*) c FROM correction_requests WHERE user_id = ? AND status = 'pending'").get(u.id).c;

  // Phase 2 items for this person
  require('./documents').syncAllRecipients(req.app);
  const docsToAck = db.prepare(`SELECT d.id, d.title, d.ack_version FROM documents d JOIN document_recipients rc ON rc.document_id = d.id AND rc.user_id = ?
    WHERE d.status = 'active' AND d.requires_ack = 1 AND NOT EXISTS (SELECT 1 FROM document_acks k WHERE k.document_id = d.id AND k.user_id = ? AND k.version = d.ack_version) ORDER BY d.title`).all(u.id, u.id);
  const formsDue = require('./forms').myForms(req).filter((f) => f.doneThisPeriod === false);
  const needInfo = db.prepare("SELECT id, number, title FROM requests WHERE submitted_by = ? AND status = 'Awaiting Information'").all(u.id);
  const jobsAck = db.prepare(`SELECT j.id, j.number, j.job_date, j.job_type, j.report_time, c.role FROM job_crew c JOIN jobs j ON j.id = c.job_id
    WHERE c.user_id = ? AND c.removed_at IS NULL AND c.ack_at IS NULL AND j.status = 'scheduled' AND j.job_date >= ? ORDER BY j.job_date`).all(u.id, today);
  const jobsToday = db.prepare(`SELECT j.id, j.number, j.job_type, j.report_time, c.role FROM job_crew c JOIN jobs j ON j.id = c.job_id
    WHERE c.user_id = ? AND c.removed_at IS NULL AND j.status = 'scheduled' AND j.job_date = ? ORDER BY j.report_time`).all(u.id, today);
  const T = require('../training'); T.syncEnrollments(db); T.ensureOnboarding(db);
  const trainDue = T.myEnrollments(db, u.id).filter((e) => !e.st.done && e.st.state !== 'Awaiting verification');
  const ob = T.onboardingState(db, u.id);
  const unreadMsgs = require('./messages').unreadTotal(db, u.id);
  const toInfo = db.prepare("SELECT id, number, category FROM timeoff_requests WHERE user_id = ? AND status = 'Awaiting Information'").all(u.id);
  const W = require('./workday').workday(req);
  const E = require('./emergency');
  const checkins = E.activeEventsFor(db, u).filter((e) => !E.latestStatus(db, e.id, u.id));
  const todayJobs = W.jobs.filter((j) => j.job_date === today);
  const firstVehicle = (todayJobs.find((j) => j.vehicle_id) || {}).vehicle_id;
  // Quick actions named in the specification, in its order.
  const quick = [
    ['/driving', 'wheel', 'Log Driving'],
    ['/inspections/new', 'truck', 'Start Truck Inspection'],
    [firstVehicle ? `/equipment/check/${firstVehicle}` : '/fleet', 'check', 'Complete Equipment Checklist'],
    ['/schedule', 'calendar', 'View My Schedule'],
    ['/scope-changes/new', 'edit', 'Report Scope Change'],
    ['/incidents/new', 'alert', 'Report Damage or Incident'],
    ['/maintenance/new', 'wrench', 'Request Maintenance'],
    ['/time-off/new', 'clock', 'Request Time Off'],
    ['/contact-management', 'phone', 'Contact Management'],
    ['/emergency', 'alert', 'Emergency Resources'],
  ];
  if (u.permissions.has('dashboard.admin')) quick.unshift(['/admin', 'grid', 'Admin Dashboard']);
  if (u.isOwner || u.role.key === 'admin' || require('./tasks').openCounts(db, u.id).open) quick.unshift(['/tasks', 'check', 'My Tasks']);
  const bal = require('./rewards').balance(db, u.id);
  const badges = db.prepare('SELECT COUNT(*) c FROM badge_awards WHERE user_id = ?').get(u.id).c;
  const courses = db.prepare('SELECT COUNT(DISTINCT course_id) c FROM training_completions WHERE user_id = ?').get(u.id).c;
  const compliments = db.prepare("SELECT COUNT(*) c FROM customer_feedback f JOIN feedback_people p ON p.feedback_id = f.id AND p.user_id = ? WHERE f.status = 'Verified'").get(u.id).c;
  const recog = db.prepare('SELECT COUNT(*) c FROM recognitions WHERE user_id = ?').get(u.id).c;
  const years = u.hire_date ? Math.floor((Date.parse(today) - Date.parse(u.hire_date)) / (365.25 * 864e5)) : null;
  const rewardsAvail = db.prepare("SELECT COUNT(*) c FROM rewards WHERE status = 'active' AND points <= ?").get(bal).c;
  const handbook = db.prepare("SELECT d.id FROM documents d JOIN document_recipients rc ON rc.document_id = d.id AND rc.user_id = ? WHERE d.status = 'active' AND d.category = 'Employee Handbook' ORDER BY d.id DESC LIMIT 1").get(u.id);
  const s2 = settings();

  res.page({
    title: 'Home',
    body: html`
<section class="welcome">
  ${avatar(u, 64)}
  <div>
    <div class="muted small">${longPacificDate()}</div>
    <h1>Welcome, ${firstName(u)}</h1>
    <div class="muted">${u.job_title || u.role.name}${loc ? ` · ${loc.name}` : ''}</div>
  </div>
  <img class="welcome-logo" src="/crew-central-logo.svg" alt="Crew Central" width="78" height="78">
</section>

${!u.details_confirmed_at ? html`<a class="alert-banner important" href="/profile/details">${icon('id')}<div><b>Add your phone number and emergency contact</b><div class="small">It takes a minute. Tap here.</div></div></a>` : ''}
${require('./driving').homeBanner(req)}${require('./tasks').homeBanner(req)}
<a class="emergency-strip" href="/emergency">${icon('alert')}<span><b>Emergency?</b> Call 911 first. Tap here for company emergency contacts.</span></a>

${checkins.map((e) => html`<a class="alert-banner critical" href="/emergency">${icon('alert')}<div><b>${e.is_drill ? 'DRILL: ' : ''}SAFETY CHECK-IN:</b> ${e.title}<div class="small">Tap to tell us you are safe</div></div></a>`)}

${alerts.length ? html`<section class="alerts">${alerts.map((a) => html`<a class="alert-banner ${a.priority === 'Critical Safety Alert' ? 'critical' : 'urgent'}" href="/announcements/${a.id}">
  ${icon('alert')}<div><b>${a.priority.toUpperCase()}:</b> ${a.title}${a.requires_ack ? html`<div class="small">Read and acknowledge now</div>` : ''}</div></a>`)}</section>` : ''}

<section class="card my-workday"><h2>My Workday</h2>
  ${todayJobs.length ? html`<div class="stack-sm">${todayJobs.map((j) => require('./workday').jobCard(j, today))}</div>` : html`<p class="muted">No jobs assigned to you today.${W.jobs.length ? html` Next: <a href="/jobs/${W.jobs[0].id}">${fmtDate(W.jobs[0].job_date)} · ${W.jobs[0].job_type}</a>` : ''}</p>`}
  ${W.tasks.length ? html`<h3>Assigned Tasks</h3><ul class="plain">${W.tasks.slice(0, 6).map((t) => html`<li><a href="${t.href}">${t.text}</a></li>`)}</ul>` : ''}
  <p><a href="/my-work">Open My Work →</a></p>
</section>

<section class="quick-grid" aria-label="Quick actions">
  ${quick.map(([href, ic, label]) => html`<a class="quick" href="${href}">${icon(ic, 'ico-lg')}<span>${label}</span></a>`)}
</section>

<div class="cols">
  <section class="card">
    ${(() => { const n = needAck.length + docsToAck.length + formsDue.length + needInfo.length + jobsAck.length + toInfo.length + trainDue.length + (ob && !ob.completed_at ? 1 : 0) + W.discipline.length + W.procAcks.length; return html`
    <h2>Needs Your Attention ${n ? html`<span class="count">${n}</span>` : ''}</h2>
    ${jobsToday.length ? html`<div class="stack-sm today-jobs">${jobsToday.map((j) => html`<div class="ann-card"><a href="/jobs/${j.id}"><div class="ann-title">Today: ${j.job_type}${j.report_time ? ` · report ${require('../ops').fmtTime(j.report_time)}` : ''}</div><div class="muted small">${j.number}</div></a>
      ${j.role === 'lead' ? html`<a class="btn btn-danger btn-sm" href="/scope-changes/new?job=${j.id}">Report scope change</a>` : ''}</div>`)}</div>` : ''}
    ${unreadMsgs ? html`<p><a href="/messages">${unreadMsgs} unread message${unreadMsgs === 1 ? '' : 's'} →</a></p>` : ''}
    ${n ? html`<div class="stack-sm">${W.discipline.map((d) => html`<a class="ann-card prio-urgent" href="/my-records/discipline/${d.id}"><div class="ann-title">Read and sign: record ${d.number} in your employee file</div><div class="muted small">You can add your own response</div></a>`)}${W.procAcks.map((p) => html`<a class="ann-card prio-important" href="/emergency"><div class="ann-title">Emergency procedure: ${p.title}</div><div class="muted small">Read and acknowledge</div></a>`)}${ob && !ob.completed_at ? html`<a class="ann-card prio-important" href="/training"><div class="ann-title">Finish your onboarding checklist</div><div class="muted small">${ob.n} of ${ob.total} done</div></a>` : ''}${trainDue.map((e) => html`<a class="ann-card ${e.st.state === 'Overdue' || e.st.state === 'Expired' ? 'prio-urgent' : 'prio-important'}" href="/training/courses/${e.course_id}"><div class="ann-title">Training: ${e.title}</div><div class="muted small">${e.st.state}${e.due_date ? ` · due ${require('../util').fmtDate(e.due_date)}` : ''}</div></a>`)}${jobsAck.map((j) => html`<a class="ann-card prio-important" href="/jobs/${j.id}"><div class="ann-title">Acknowledge assignment: ${j.job_type}</div><div class="muted small">${j.number} · ${require('../util').fmtDate(j.job_date)}</div></a>`)}
      ${toInfo.map((q) => html`<a class="ann-card prio-urgent" href="/time-off/${q.id}"><div class="ann-title">Reply needed: time off (${q.category})</div><div class="muted small">${q.number} · management asked for more information</div></a>`)}${needInfo.map((q) => html`<a class="ann-card prio-urgent" href="/requests/${q.id}"><div class="ann-title">Reply needed: ${q.title}</div><div class="muted small">${q.number} · management asked for more information</div></a>`)}
      ${needAck.map((a) => annCard(a, { compact: true }))}
      ${docsToAck.map((d) => html`<a class="ann-card prio-important" href="/documents/${d.id}"><div class="ann-title">${d.title}</div><div class="muted small">Company document · acknowledgment required</div></a>`)}
      ${formsDue.map((f) => html`<a class="ann-card" href="/forms/${f.id}"><div class="ann-title">${f.title}</div><div class="muted small">${f.recurrence === 'daily' ? 'Due today' : f.recurrence === 'weekly' ? 'Due this week' : 'Due this month'}</div></a>`)}</div>`
      : empty('You are all caught up.')}`; })()}
    ${pendingCorr ? html`<p class="small muted">You have ${pendingCorr} correction request${pendingCorr > 1 ? 's' : ''} waiting for review.</p>` : ''}
  </section>
  <section class="card">
    <h2>Company Announcements</h2>
    ${others.length ? html`<div class="stack-sm">${others.map((a) => annCard(a))}</div>` : empty('No announcements right now.')}
    <p><a href="/announcements">See all announcements →</a></p>
  </section>
</div>

<div class="cols">
  <section class="card"><h2>My Company</h2><ul class="link-list">
    <li><a href="/announcements">Company announcements</a></li><li><a href="/schedule">Company calendar and schedule</a></li><li><a href="/directory">Employee directory</a></li>
    <li><a href="${handbook ? `/documents/${handbook.id}` : '/documents?category=Employee+Handbook'}">Employee handbook</a></li><li><a href="/documents?category=Standard+Operating+Procedures">Standard operating procedures</a></li>
    <li><a href="/training">Training Academy</a></li><li><a href="/messages">Group chats and messages</a></li><li><a href="/documents">Company documents and resources</a></li>
    <li><a href="/forms">Forms and checklists</a></li><li><a href="/feedback">Help Us Get Better</a></li><li><a href="/help">Help and guides</a></li></ul></section>
  <section class="card"><h2>My Achievements</h2>
    <div class="ach-grid"><a href="/rewards"><span class="ach-ico">${icon('star')}</span><b>${bal}</b><span>Crew Rewards points</span></a><a href="/rewards"><span class="ach-ico">${icon('award')}</span><b>${badges}</b><span>Badges</span></a><a href="/training"><span class="ach-ico">${icon('book')}</span><b>${courses}</b><span>Courses completed</span></a>
      <a href="/rewards"><span class="ach-ico">${icon('heart')}</span><b>${compliments}</b><span>Customer compliments</span></a><a href="/rewards"><span class="ach-ico">${icon('thumbs')}</span><b>${recog}</b><span>Recognitions</span></a><a href="/rewards"><span class="ach-ico">${icon('gift')}</span><b>${rewardsAvail}</b><span>Rewards you can get now</span></a></div>
    ${years !== null && years >= 1 ? html`<p class="small">${years} year${years > 1 ? 's' : ''} with BackBreakersNW${u.hire_date ? ` (since ${fmtDate(u.hire_date)})` : ''}.</p>` : ''}</section>
</div>
<section class="card" id="records"><h2>My Employee Records</h2><ul class="link-list cols-list">
  <li><a href="/profile">Personal profile and contact information</a></li><li><a href="/profile">Emergency contact</a></li><li><a href="/documents">Assigned documents</a></li>
  <li><a href="/training">Training records and certifications</a></li><li><a href="/time-off">Time-off request history</a></li><li><a href="/my-work">My inspection history</a></li>
  <li><a href="/announcements">Required acknowledgments</a></li><li><a href="/profile#records">Records in my employee file</a></li><li><a href="/profile#correction">Request a correction</a></li>
  ${s2.payroll_url ? html`<li><a href="${s2.payroll_url}" rel="noopener noreferrer">Payroll (official provider)</a></li>` : ''}</ul></section>

${bdays.length || annivs.length ? html`<section class="card">
  <h2>Celebrations This Month</h2>
  <ul class="people">
    ${bdays.map((b) => html`<li>${avatar(b, 36)} <span><b>${b.preferred_name || b.legal_name}</b> · Birthday ${b.birth_month_day === md ? 'today!' : fmtDate(`2000-${b.birth_month_day}`).replace(', 2000', '')}</span></li>`)}
    ${annivs.map((b) => html`<li>${avatar(b, 36)} <span><b>${b.preferred_name || b.legal_name}</b> · ${Number(today.slice(0, 4)) - Number(b.hire_date.slice(0, 4))} years with BackBreakersNW</span></li>`)}
  </ul>
  <p class="muted small">Only shown for employees who have chosen to share.</p>
</section>` : ''}

<p class="muted small center">${s.slogan}</p>`,
  });
});

// ---------------- Notifications ----------------
// Unread ones come first in full; read ones shrink to a single line (Kris, 2026-12-27).
const unreadItem = (n) => html`<li class="unread ${n.priority === 'urgent' ? 'urgent' : ''}">
  <a href="/notifications/${n.id}"><b>${n.title}</b>${n.body ? html`<div class="small">${n.body}</div>` : ''}<div class="muted small">${fmtDateTime(n.created_at)}</div></a></li>`;
function readItem(n) {
  const line = html`<span class="notif-title">${n.title}</span><span class="muted small">${fmtDate(n.created_at)}</span>`;
  // With no page to open, tapping the line shows the full message again.
  return html`<li class="read">${n.link && n.link.startsWith('/')
    ? html`<a class="notif-line" href="/notifications/${n.id}" title="${n.title}">${line}</a>`
    : html`<details><summary class="notif-line" title="${n.title}">${line}</summary><div class="notif-full small">${n.body ? html`<div>${n.body}</div>` : ''}<div class="muted">${fmtDateTime(n.created_at)}</div></div></details>`}</li>`;
}
r.get('/notifications', login, (req, res) => {
  const { db } = req.app.locals;
  const list = db.prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY (read_at IS NOT NULL), id DESC LIMIT 100').all(req.user.id);
  res.set('Cache-Control', 'private, no-store'); // going Back must show what was just read
  const unread = list.filter((n) => !n.read_at); const read = list.filter((n) => n.read_at);
  res.page({
    title: 'Notifications',
    body: html`<div class="page-head"><h1>Notifications</h1>
      ${unread.length ? html`<form method="post" action="/notifications/read-all">${csrfField(req)}<button class="btn">Mark all read</button></form>` : ''}</div>
      ${list.length ? '' : html`<section class="card">${empty('No notifications yet.')}</section>`}
      ${unread.length ? html`<section class="card"><h2>Unread</h2><ul class="notif-list">${unread.map(unreadItem)}</ul></section>` : ''}
      ${read.length ? html`<section class="card"><h2>Read</h2><ul class="notif-list">${read.map(readItem)}</ul></section>` : ''}`,
  });
});
r.get('/notifications/:id', login, (req, res, next) => {
  const { db } = req.app.locals;
  const n = db.prepare('SELECT * FROM notifications WHERE id = ? AND user_id = ?').get(Number(req.params.id), req.user.id);
  if (!n) return next(new HttpError(404, 'Notification not found.'));
  if (!n.read_at) db.prepare('UPDATE notifications SET read_at = ? WHERE id = ?').run(nowIso(), n.id);
  res.redirect(n.link && n.link.startsWith('/') ? n.link : '/notifications');
});
r.post('/notifications/read-all', login, (req, res) => {
  req.app.locals.db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL').run(nowIso(), req.user.id);
  res.redirect('/notifications');
});

// ---------------- Employee directory (approved information only) ----------------
r.get('/directory', login, (req, res) => {
  const { db } = req.app.locals;
  const q = str(req.query.q, 80); const loc = Number(req.query.location) || null; const dept = Number(req.query.department) || null;
  const w = ["u.status = 'active'"]; const p = [];
  if (q) { w.push('(u.legal_name LIKE ? OR u.preferred_name LIKE ? OR u.job_title LIKE ?)'); p.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  if (loc) { w.push('(u.primary_location_id = ? OR u.id IN (SELECT user_id FROM user_locations WHERE location_id = ?))'); p.push(loc, loc); }
  if (dept) { w.push('(u.primary_department_id = ? OR u.id IN (SELECT user_id FROM user_departments WHERE department_id = ?))'); p.push(dept, dept); }
  // Only approved columns are selected — private fields never leave the database for this page.
  const allPhones = req.app.locals.settings().directory_phones_all !== '0' ? 1 : 0;
  const people = db.prepare(`SELECT u.id, u.legal_name, u.preferred_name, u.job_title, u.photo_file_id, u.is_demo,
      CASE WHEN u.directory_show_phone = 1 OR ${allPhones} = 1 THEN u.phone END phone, CASE WHEN u.directory_show_email = 1 THEN u.email END email,
      l.name location_name, d.name department_name
    FROM users u LEFT JOIN locations l ON l.id = u.primary_location_id LEFT JOIN departments d ON d.id = u.primary_department_id
    WHERE ${w.join(' AND ')} ORDER BY COALESCE(u.preferred_name, u.legal_name)`).all(...p);
  const locs = db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all();
  const depts = db.prepare("SELECT id, name FROM departments WHERE status = 'active' ORDER BY name").all();
  res.page({
    title: 'Directory',
    body: html`<h1>Employee Directory</h1>
    <form class="filters" method="get">
      <input name="q" value="${q}" placeholder="Search name or position" aria-label="Search">
      <select name="location" aria-label="Location">${options(locs.map((l) => [l.id, l.name]), loc, { blank: 'All locations' })}</select>
      <select name="department" aria-label="Department">${options(depts.map((d) => [d.id, d.name]), dept, { blank: 'All departments' })}</select>
      <button class="btn">Filter</button>
    </form>
    ${people.length ? html`<div class="dir-grid">${people.map((x) => html`<div class="dir-card">
      ${avatar(x, 56)}
      <div><b>${x.preferred_name || x.legal_name.split(' ')[0]} ${x.legal_name.split(' ').slice(-1)[0]}</b>${x.is_demo ? html` <span class="pill muted">DEMO</span>` : ''}
        <div class="small">${x.job_title || ''}</div>
        <div class="muted small">${[x.department_name, x.location_name].filter(Boolean).join(' · ')}</div>
        ${x.phone ? html`<div class="small"><a href="tel:${x.phone.replace(/[^\d+]/g, '')}">${x.phone}</a></div>` : ''}
        ${x.email ? html`<div class="small"><a href="mailto:${x.email}">${x.email}</a></div>` : ''}
      </div></div>`)}</div>` : empty('No one matches that search.')}`,
  });
});

// ---------------- My profile ----------------
const CORRECTABLE = [
  ['legal_name', 'Full legal name'], ['preferred_name', 'Preferred name'], ['phone', 'Phone number'], ['email', 'Email address'],
  ['emergency_name', 'Emergency contact name'], ['emergency_phone', 'Emergency contact phone'], ['emergency_relation', 'Emergency contact relationship'],
  ['job_title', 'Job title'], ['hire_date', 'Hire date'], ['other', 'Something else'],
];

// A plain name for a remembered device, such as "Chrome on Windows"
function deviceName(ua) {
  const s = String(ua || '');
  const app = /Edg\//.test(s) ? 'Edge' : /OPR\//.test(s) ? 'Opera' : /Firefox\/|FxiOS/.test(s) ? 'Firefox' : /Chrome\/|CriOS/.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : 'Browser';
  const os = /iPhone/.test(s) ? 'iPhone' : /iPad/.test(s) ? 'iPad' : /Android/.test(s) ? 'Android' : /Windows/.test(s) ? 'Windows' : /Mac OS X|Macintosh/.test(s) ? 'Mac' : /Linux/.test(s) ? 'Linux' : 'unknown device';
  return `${app} on ${os}`;
}
r.get('/profile', login, (req, res) => {
  const { db } = req.app.locals;
  const u = req.user;
  const devices = u.mfa_enabled ? req.app.locals.auth.rememberedDevices(u) : [];
  const loc = db.prepare('SELECT name FROM locations WHERE id = ?').get(u.primary_location_id);
  const dept = db.prepare('SELECT name FROM departments WHERE id = ?').get(u.primary_department_id);
  const extraLocs = db.prepare('SELECT l.name FROM user_locations ul JOIN locations l ON l.id = ul.location_id WHERE ul.user_id = ?').all(u.id).map((x) => x.name);
  const extraDepts = db.prepare('SELECT d.name FROM user_departments ud JOIN departments d ON d.id = ud.department_id WHERE ud.user_id = ?').all(u.id).map((x) => x.name);
  const corr = db.prepare('SELECT * FROM correction_requests WHERE user_id = ? ORDER BY id DESC LIMIT 20').all(u.id);
  const acks = db.prepare(`SELECT k.*, a.number, v.title FROM announcement_acks k JOIN announcements a ON a.id = k.announcement_id
    JOIN announcement_versions v ON v.announcement_id = a.id AND v.version = k.version WHERE k.user_id = ? ORDER BY k.id DESC LIMIT 50`).all(u.id);
  const rows = [
    ...(empNo(u.employee_number) ? [['Employee ID', u.employee_number]] : []), ['Full legal name', u.legal_name], ['Preferred name', u.preferred_name], ['Job title', u.job_title],
    ['Permission level', u.role.name], ['Primary location', loc && loc.name], ['Additional locations', extraLocs.join(', ')],
    ['Department', dept && dept.name], ['Additional departments', extraDepts.join(', ')], ['Hire date', fmtDate(u.hire_date)],
    ['Phone', u.phone], ['Email', u.email], ['Emergency contact', [u.emergency_name, u.emergency_relation, u.emergency_phone].filter(Boolean).join(' · ')],
    ['Assigned responsibilities', u.responsibilities], ['Authorized vehicle classifications', u.vehicle_classes],
  ];
  res.page({
    title: 'My Profile',
    body: html`
<section class="welcome">${avatar(u, 72)}<div><h1>${displayName(u)}</h1><div class="muted">${u.job_title || ''}${empNo(u.employee_number, ' · ')}</div></div></section>
<div class="cols">
<section class="card">
  <h2>My Employee Record</h2>
  <dl class="kv">${rows.map(([k, v]) => html`<dt>${k}</dt><dd>${v || html`<span class="muted">Not recorded</span>`}</dd>`)}</dl>
  <p><a class="btn" href="/profile/details">Update my phone, preferred name and emergency contact</a></p>
  <p class="small"><a href="/training">My training and certifications →</a> · <a href="/time-off">My time off →</a> · <a href="/rewards">My Crew Rewards →</a></p>
</section>
<section class="card" id="correction">
  <h2>Request a Correction</h2>
  <p class="small">Something wrong? Tell us what it should say. An administrator reviews every request; your record is not changed until it is approved. You can change your phone, preferred name and emergency contact yourself with the button on the left.</p>
  <form method="post" action="/profile/corrections" class="stack">
    ${csrfField(req)}
    ${field('What needs to change?', html`<select name="field" required>${options(CORRECTABLE.filter(([k]) => !SELF_EDIT.includes(k)), null, { blank: 'Choose…' })}</select>`)}
    ${field('What it should say', html`<input name="requested_value" required maxlength="300">`)}
    ${field('Anything else we should know? (optional)', html`<textarea name="reason" rows="2" maxlength="500"></textarea>`)}
    <button class="btn btn-primary">Send request</button>
  </form>
  ${corr.length ? html`<h3>My Requests</h3><ul class="plain">${corr.map((c) => html`<li>${statusPill(c.status)} ${(CORRECTABLE.find((x) => x[0] === c.field) || [, c.field])[1]} → “${c.requested_value}” <span class="muted small">${fmtDate(c.created_at)}</span>${c.review_note ? html`<div class="small muted">Reviewer note: ${c.review_note}</div>` : ''}</li>`)}</ul>` : ''}
</section>
</div>
${(() => { const D = require('./discipline'); const recs = D.myRecords(req.app.locals.db, u.id); const pay = req.app.locals.settings().payroll_url; return html`<section class="card" id="records">
  <h2>Records in My Employee File</h2>
  <p class="small">Washington employees may ask to see their personnel file and may submit a written statement if they disagree with something in it. Any response you add is kept with the record.</p>
  ${recs.length ? html`<ul class="plain">${recs.map((d) => html`<li><a href="/my-records/discipline/${d.id}">${d.number} · ${d.action_type}: ${d.title}</a> · ${fmtDate(d.issued_at)} ${pill(D.STATUS[d.status][0], D.STATUS[d.status][1])}</li>`)}</ul>` : html`<p class="muted">No disciplinary records.</p>`}
  <p class="small"><a href="/my-work">My work and inspection history →</a> · <a href="/install">Install the app on your phone →</a>${pay ? html` · <a href="${pay}" rel="noopener noreferrer">Payroll (official provider) →</a>` : ''}</p>
</section>`; })()}
<div class="cols">
<section class="card">
  <h2>Privacy Choices</h2>
  <form method="post" action="/profile/privacy" class="stack">
    ${csrfField(req)}
    ${req.app.locals.settings().directory_phones_all !== '0' ? html`<p class="small muted">Your phone number is shown in the employee directory (company setting).</p>` : html`<label class="check"><input type="checkbox" name="directory_show_phone" value="1" ${u.directory_show_phone ? 'checked' : ''}> Show my phone number in the employee directory</label>`}
    <label class="check"><input type="checkbox" name="directory_show_email" value="1" ${u.directory_show_email ? 'checked' : ''}> Show my email in the employee directory</label>
    <label class="check"><input type="checkbox" name="share_anniversary" value="1" ${u.share_anniversary ? 'checked' : ''}> Celebrate my work anniversary on the dashboard</label>
    <label class="check"><input type="checkbox" name="share_birthday" value="1" ${u.share_birthday ? 'checked' : ''}> Celebrate my birthday on the dashboard</label>
    ${field('Birthday (month and day only, optional)', html`<input name="birth_month_day" placeholder="MM-DD" pattern="(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])" value="${u.birth_month_day || ''}">`, 'We never ask for your birth year.')}
    <button class="btn">Save privacy choices</button>
  </form>
</section>
<section class="card" id="phone-alerts">
  <h2>Phone Alerts</h2>
  <p>Get a buzz or chime on this phone when you get a message or anything else in Crew Central.</p>
  <div class="push-box" data-push-key="${req.app.locals.push.publicKey}">
    <p class="push-status small muted" data-push-status>Checking this phone…</p>
    <div class="btn-row"><button type="button" class="btn btn-primary" data-push-on hidden>Turn on alerts on this phone</button>
      <button type="button" class="btn" data-push-test hidden>Send me a test alert</button>
      <button type="button" class="btn btn-quiet" data-push-off hidden>Turn off on this phone</button></div>
  </div>
  <p class="small muted">On an iPhone, add Crew Central to your Home Screen first (Share button, then Add to Home Screen) and open it from there. Whether it chimes or only buzzes follows your phone's own sound settings. ${req.app.locals.push.count(u.id) ? `Alerts are on for ${req.app.locals.push.count(u.id)} of your devices.` : ''}</p>
</section>
<section class="card">
  <h2>Email Notifications</h2>
  ${(() => { const lvl = (req.app.locals.db.prepare('SELECT email_level FROM notification_prefs WHERE user_id = ?').get(u.id) || {}).email_level || 'important'; return html`
  <form method="post" action="/profile/notifications" class="stack">
    ${csrfField(req)}
    <label class="check"><input type="radio" name="email_level" value="all" ${lvl === 'all' ? 'checked' : ''}> Email me about everything</label>
    <label class="check"><input type="radio" name="email_level" value="important" ${lvl === 'important' ? 'checked' : ''}> Only things I need to act on (recommended)</label>
    <label class="check"><input type="radio" name="email_level" value="urgent_only" ${lvl === 'urgent_only' ? 'checked' : ''}> Only urgent safety alerts</label>
    <p class="small muted">Everything still appears in the app. Urgent safety alerts are always emailed. ${req.app.locals.email.configured() ? '' : 'Company email is not connected yet, so nothing is emailed right now.'} You are not expected to read work messages outside your working hours.</p>
    <button class="btn">Save</button>
  </form>`; })()}
</section>
<section class="card">
  <h2>Sign-In Security</h2>
  <form method="post" action="/profile/password" class="stack">
    ${csrfField(req)}
    ${field('Current password', html`<input type="password" name="current" required autocomplete="current-password">`)}
    ${field('New password', html`<input type="password" name="password" required minlength="10" autocomplete="new-password">`)}
    <button class="btn">Change password</button>
  </form>
  <h3 id="two-step">Two-Step Sign-In</h3>
  ${!u.mfa_enabled && ['owner', 'admin'].includes(u.role.key) ? html`<p class="flash flash-info">Required for Owners and Admins. You'll need an authenticator app on your phone, such as Google Authenticator or Microsoft Authenticator (free in the App Store or Google Play). Then tap “Set up two-step sign-in”, scan the code and type the 6 digits it shows.</p>` : ''}
  ${u.mfa_enabled ? html`<p>${statusPill('active')} Two-step sign-in is on.</p>
    ${devices.length ? html`<p class="small"><b>Remembered devices.</b> These don't ask for a code until the date shown. The password is still required.</p>
      <ul class="plain small">${devices.map((d) => html`<li>${deviceName(d.user_agent)} · last sign-in ${fmtDateTime(d.last_used_at)} · code needed again ${fmtDateTime(d.expires_at)}</li>`)}</ul>
      <form method="post" action="/profile/mfa/forget-devices">${csrfField(req)}<button class="btn btn-sm">Forget all remembered devices</button></form>` : html`<p class="small muted">No remembered devices. When you enter a code, you can have that device remembered for ${TRUST_DAYS} days.</p>`}
    ${['owner', 'admin'].includes(u.role.key) && !u.is_demo ? html`<p class="small muted">Required for Owners and Admins. If you get a new phone, ask another Owner to reset your two-step sign-in from your employee record.</p>` : html`<form method="post" action="/profile/mfa/disable" class="stack">${csrfField(req)}${field('Enter a current code to turn it off', html`<input name="code" inputmode="numeric" required>`)}<button class="btn">Turn off</button></form>`}`
    : u.mfa_secret ? html`<p class="small">Scan this with an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password…), then enter the 6-digit code.</p>
      <img src="/profile/mfa/qr.svg" alt="QR code for authenticator app" class="qr">
      <p class="small muted">Can't scan? Enter this key: <code>${u.mfa_secret}</code></p>
      <form method="post" action="/profile/mfa/enable" class="stack">${csrfField(req)}${field('6-digit code', html`<input name="code" inputmode="numeric" required>`)}<button class="btn btn-primary">Turn on two-step sign-in</button></form>`
      : html`<p class="small">Add a second step when signing in, using a code from your phone. Strongly recommended for Owners and Administrators.</p>
      <form method="post" action="/profile/mfa/start">${csrfField(req)}<button class="btn">Set up two-step sign-in</button></form>`}
</section>
</div>
<section class="card">
  <h2>My Acknowledgments</h2>
  ${acks.length ? html`<table class="tbl"><thead><tr><th>Announcement</th><th>Version</th><th>Acknowledged</th></tr></thead><tbody>
    ${acks.map((k) => html`<tr><td><a href="/announcements/${k.announcement_id}">${k.number} · ${k.title}</a></td><td>v${k.version}</td><td>${fmtDateTime(k.acknowledged_at)}</td></tr>`)}</tbody></table>` : empty('No acknowledgments yet.')}
</section>`,
  });
});


// Employees keep their own phone, preferred name and emergency contact up to date, starting at first sign-in.
// Legal name, email, job title and hire date still go through a correction request. Every change is audited.
const SELF_EDIT = ['preferred_name', 'phone', 'emergency_name', 'emergency_relation', 'emergency_phone'];
const phoneOk = (p) => (String(p).match(/\d/g) || []).length >= 7;
r.get('/profile/details', login, (req, res) => {
  const u = req.user; const welcome = req.query.welcome === '1';
  const v = (k) => u[k] || '';
  res.page({
    title: 'My Details',
    body: html`<section class="card narrow stack"><h1>${welcome ? `Welcome, ${firstName(u)}` : 'My details'}</h1>
      <p>${welcome ? 'Before you start, please add how to reach you and who to call in an emergency.' : 'Keep how to reach you and your emergency contact up to date.'} Only management and people you choose in the directory settings can see these.</p>
      <dl class="kv"><dt>Full legal name</dt><dd>${u.legal_name}</dd><dt>Email</dt><dd>${u.email}</dd></dl>
      <p class="small muted">If your legal name or email is wrong, use <a href="/profile#correction">Request a correction</a> on My Profile.</p>
      <form method="post" action="/profile/details" class="stack">${csrfField(req)}
        ${welcome ? html`<input type="hidden" name="welcome" value="1">` : ''}
        ${field('Preferred name (optional)', html`<input name="preferred_name" maxlength="60" value="${v('preferred_name')}" autocomplete="nickname">`, 'What you like to be called.')}
        ${field('Mobile phone', html`<input name="phone" type="tel" required maxlength="40" value="${v('phone')}" autocomplete="tel">`)}
        <fieldset class="box"><legend>Emergency Contact</legend>
          ${field('Name', html`<input name="emergency_name" required maxlength="120" value="${v('emergency_name')}">`)}
          ${field('Relationship (optional)', html`<input name="emergency_relation" maxlength="60" value="${v('emergency_relation')}" placeholder="For example spouse, parent, friend">`)}
          ${field('Phone', html`<input name="emergency_phone" type="tel" required maxlength="40" value="${v('emergency_phone')}">`)}
        </fieldset>
        <div class="btn-row"><button class="btn btn-primary btn-lg" data-once>Save my details</button><a class="btn btn-quiet" href="${welcome ? '/' : '/profile'}">${welcome ? 'Do this later' : 'Cancel'}</a></div>
      </form></section>`,
  });
});
r.post('/profile/details', login, (req, res, next) => {
  const { db, audit } = req.app.locals;
  const u = req.user; const b = req.body;
  const f = { preferred_name: str(b.preferred_name, 60) || null, phone: str(b.phone, 40), emergency_name: str(b.emergency_name, 120), emergency_relation: str(b.emergency_relation, 60) || null, emergency_phone: str(b.emergency_phone, 40) };
  f.phone = fmtPhone(f.phone); f.emergency_phone = fmtPhone(f.emergency_phone);
  if (!f.phone || !phoneOk(f.phone)) return next(new HttpError(400, 'Please enter your mobile phone number.'));
  if (!f.emergency_name) return next(new HttpError(400, 'Please enter the name of your emergency contact.'));
  if (!f.emergency_phone || !phoneOk(f.emergency_phone)) return next(new HttpError(400, 'Please enter your emergency contact\'s phone number.'));
  const before = Object.fromEntries(SELF_EDIT.map((k) => [k, u[k] || null]));
  const changed = SELF_EDIT.filter((k) => (before[k] || null) !== (f[k] || null));
  const now = nowIso();
  db.prepare('UPDATE users SET preferred_name = ?, phone = ?, emergency_name = ?, emergency_relation = ?, emergency_phone = ?, details_confirmed_at = ?, updated_at = ? WHERE id = ?')
    .run(f.preferred_name, f.phone, f.emergency_name, f.emergency_relation, f.emergency_phone, now, now, u.id);
  if (changed.length) audit.log(req, 'employee.self_updated_details', { entityType: 'user', entityId: u.id, before: Object.fromEntries(changed.map((k) => [k, before[k]])), after: Object.fromEntries(changed.map((k) => [k, f[k] || null])), reason: 'Entered by the employee' });
  res.flash('ok', 'Thanks, your details are saved.');
  res.redirect(b.welcome ? '/' : '/profile');
});
r.post('/profile/corrections', login, (req, res, next) => {
  const { db, audit, svc } = req.app.locals;
  const fieldKey = str(req.body.field, 40);
  if (!CORRECTABLE.some(([k]) => k === fieldKey)) return next(new HttpError(400, 'Please choose what needs to change.'));
  const val = str(req.body.requested_value, 300);
  if (!val) return next(new HttpError(400, 'Please enter what it should say.'));
  const dup = db.prepare("SELECT id FROM correction_requests WHERE user_id = ? AND field = ? AND requested_value = ? AND status = 'pending'").get(req.user.id, fieldKey, val);
  if (dup) { res.flash('ok', 'That request is already waiting for review.'); return res.redirect('/profile#correction'); }
  const current = fieldKey === 'other' ? null : req.user[fieldKey] ?? null;
  const id = db.prepare('INSERT INTO correction_requests (user_id, field, current_value, requested_value, reason, created_at) VALUES (?,?,?,?,?,?)')
    .run(req.user.id, fieldKey, current, val, str(req.body.reason, 500) || null, nowIso()).lastInsertRowid;
  audit.log(req, 'correction.requested', { entityType: 'correction_request', entityId: id, after: { field: fieldKey, requested_value: val } });
  svc.notify(svc.usersWithPermission('corrections.review'), { kind: 'correction', title: `Correction request from ${displayName(req.user)}`, link: '/admin/corrections' });
  res.flash('ok', 'Thanks. Your correction request was sent for review.');
  res.redirect('/profile#correction');
});

r.post('/profile/privacy', login, (req, res) => {
  const { db, audit } = req.app.locals;
  const md = str(req.body.birth_month_day, 5);
  const vals = {
    directory_show_phone: req.body.directory_show_phone ? 1 : 0, directory_show_email: req.body.directory_show_email ? 1 : 0,
    share_anniversary: req.body.share_anniversary ? 1 : 0, share_birthday: req.body.share_birthday ? 1 : 0,
    birth_month_day: /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(md) ? md : null,
  };
  db.prepare(`UPDATE users SET directory_show_phone=@directory_show_phone, directory_show_email=@directory_show_email, share_anniversary=@share_anniversary,
    share_birthday=@share_birthday, birth_month_day=@birth_month_day, updated_at=@at WHERE id=@id`).run({ ...vals, at: nowIso(), id: req.user.id });
  audit.log(req, 'employee.privacy_updated', { entityType: 'user', entityId: req.user.id, after: { ...vals, birth_month_day: vals.birth_month_day ? 'set' : null } });
  res.flash('ok', 'Privacy choices saved.');
  res.redirect('/profile');
});

// Phone alerts: the browser hands over its push address; it's tied to the signed-in person.
r.post('/push/subscribe', login, (req, res) => {
  const ok = req.app.locals.push.subscribe(req.user.id, { endpoint: req.body.endpoint, p256dh: req.body.p256dh, auth: req.body.auth, device: req.get('user-agent') });
  if (!ok) return res.status(400).json({ ok: false });
  req.app.locals.audit.log(req, 'push.enabled', { entityType: 'user', entityId: req.user.id });
  res.json({ ok: true });
});
r.post('/push/unsubscribe', login, (req, res) => { req.app.locals.push.unsubscribe(req.user.id, req.body.endpoint); res.json({ ok: true }); });
r.post('/push/test', login, async (req, res) => {
  await req.app.locals.push.send([req.user.id], { title: 'Crew Central test alert', body: 'Alerts are working on this phone.', link: '/profile#phone-alerts' });
  res.json({ ok: true });
});
r.post('/profile/notifications', login, (req, res) => {
  const { db, audit } = req.app.locals;
  const lvl = ['all', 'important', 'urgent_only'].includes(req.body.email_level) ? req.body.email_level : 'important';
  db.prepare('INSERT INTO notification_prefs (user_id, email_level, updated_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET email_level = excluded.email_level, updated_at = excluded.updated_at').run(req.user.id, lvl, nowIso());
  audit.log(req, 'employee.notification_prefs_updated', { entityType: 'user', entityId: req.user.id, after: { email_level: lvl } });
  res.flash('ok', 'Notification choices saved.');
  res.redirect('/profile');
});

r.post('/profile/password', login, (req, res) => {
  const { db, auth, audit } = req.app.locals;
  const bcrypt = require('bcryptjs');
  if (!bcrypt.compareSync(String(req.body.current || ''), req.user.password_hash || '')) { res.flash('error', 'Your current password was not correct.'); return res.redirect('/profile'); }
  const problem = auth.passwordProblem(String(req.body.password || ''));
  if (problem) { res.flash('error', problem); return res.redirect('/profile'); }
  db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(auth.hashPassword(req.body.password), nowIso(), req.user.id);
  auth.revokeAllForUser(req.user.id);
  auth.forgetDevices(req.user.id);
  auth.createSession(res, req, req.user.id, false);
  audit.log(req, 'auth.password_changed', { entityType: 'user', entityId: req.user.id });
  res.flash('ok', 'Password changed. Other devices have been signed out.');
  res.redirect('/profile');
});

r.post('/profile/mfa/start', login, (req, res) => {
  if (!req.user.mfa_enabled) req.app.locals.db.prepare('UPDATE users SET mfa_secret = ? WHERE id = ?').run(newTotpSecret(), req.user.id);
  res.redirect('/profile');
});
r.post('/profile/mfa/enable', login, (req, res) => {
  const { db, audit } = req.app.locals;
  if (!req.user.mfa_secret || !verifyTotp(req.user.mfa_secret, req.body.code)) { res.flash('error', 'That code did not match. Try the newest code.'); return res.redirect('/profile'); }
  db.prepare('UPDATE users SET mfa_enabled = 1 WHERE id = ?').run(req.user.id);
  audit.log(req, 'auth.mfa_enabled', { entityType: 'user', entityId: req.user.id });
  res.flash('ok', 'Two-step sign-in is on.');
  res.redirect('/profile');
});
r.post('/profile/mfa/forget-devices', login, (req, res) => {
  const { auth, audit } = req.app.locals;
  auth.forgetDevices(req.user.id);
  audit.log(req, 'auth.devices_forgotten', { entityType: 'user', entityId: req.user.id });
  res.flash('ok', 'Done. Every device will ask for a code the next time you sign in.');
  res.redirect('/profile#two-step');
});
r.post('/profile/mfa/disable', login, (req, res) => {
  const { db, audit } = req.app.locals;
  if (['owner', 'admin'].includes(req.user.role.key) && !req.user.is_demo && req.app.locals.settings().require_mfa_admins !== '0') { res.flash('error', 'Two-step sign-in is required for Owners and Admins, so it cannot be turned off.'); return res.redirect('/profile'); }
  if (!verifyTotp(req.user.mfa_secret, req.body.code)) { res.flash('error', 'That code did not match.'); return res.redirect('/profile'); }
  db.prepare('UPDATE users SET mfa_enabled = 0, mfa_secret = NULL WHERE id = ?').run(req.user.id);
  req.app.locals.auth.forgetDevices(req.user.id);
  audit.log(req, 'auth.mfa_disabled', { entityType: 'user', entityId: req.user.id });
  res.flash('ok', 'Two-step sign-in is off.');
  res.redirect('/profile');
});

r.get('/menu', login, (req, res) => res.page({ title: 'Menu', body: require('../layout').menuBody(req) }));

module.exports = r;
module.exports.visibleAnnouncements = visibleAnnouncements;
module.exports.CORRECTABLE = CORRECTABLE;
