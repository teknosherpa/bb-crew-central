'use strict';
// Employee experience (spec Part Six §30): My Work, Contact Management, app install help and the in-app guides.
const express = require('express');
const fs = require('fs');
const path = require('path');
const { rich, html, raw, esc, fmtDate, fmtDateTime, pacificToday, displayName, HttpError } = require('../util');
const { empty, pill, avatar } = require('../ui');
const { icon } = require('../layout');
const ops = require('../ops');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);

// Everything assigned to this person today and coming up, plus the things waiting on them.
function workday(req) {
  const { db } = req.app.locals; const u = req.user; const today = pacificToday();
  const J = require('./jobs');
  const jobs = db.prepare(`SELECT j.*, c.role my_role, c.ack_at, v.unit_number, v.name vehicle_name, l.name location_name FROM job_crew c JOIN jobs j ON j.id = c.job_id
    LEFT JOIN vehicles v ON v.id = j.vehicle_id LEFT JOIN locations l ON l.id = j.location_id
    WHERE c.user_id = ? AND c.removed_at IS NULL AND j.status = 'scheduled' AND j.job_date >= ? AND j.job_date <= ? ORDER BY j.job_date, j.report_time`).all(u.id, today, ops.addDays(today, 7));
  for (const j of jobs) {
    j.crew = J.crewOf(db, j.id);
    j.lead = j.crew.find((c) => c.role === 'lead');
    if (j.job_date === today && j.vehicle_id && ['lead', 'driver'].includes(j.my_role)) {
      j.preDone = !!db.prepare(`SELECT 1 FROM inspections WHERE vehicle_id = ? AND kind = 'pre' AND inspection_date = ? AND ${require('../pretrip').ALL_CHECKED}`).get(j.vehicle_id, today);
      j.equipDone = !!db.prepare('SELECT 1 FROM equipment_checks WHERE vehicle_id = ? AND submitted_at >= ?').get(j.vehicle_id, require('../util').pacificDayStartUtc(today));
    }
  }
  const T = require('../training');
  const training = T.myEnrollments(db, u.id).filter((e) => !e.st.done && e.st.state !== 'Awaiting verification');
  const forms = require('./forms').myForms(req).filter((f) => f.doneThisPeriod === false);
  const docAcks = db.prepare(`SELECT d.id, d.title FROM documents d JOIN document_recipients rc ON rc.document_id = d.id AND rc.user_id = ?
    WHERE d.status = 'active' AND d.requires_ack = 1 AND NOT EXISTS (SELECT 1 FROM document_acks k WHERE k.document_id = d.id AND k.user_id = ? AND k.version = d.ack_version)`).all(u.id, u.id);
  const procAcks = require('./emergency').pendingProcedureAcks(db, u.id);
  const discipline = db.prepare("SELECT id, number, title FROM disciplinary_actions WHERE user_id = ? AND status = 'issued'").all(u.id);
  const tasks = [
    ...require('./tasks').assignedOpen(db, u.id).map((t) => ({ href: '/tasks', text: `Task: ${t.title}${t.due_date ? ` (due ${fmtDate(t.due_date)})` : ''}` })),
    ...db.prepare("SELECT id, number, issue FROM corrective_actions WHERE responsible_id = ? AND status NOT IN ('Completed','Verified','Closed','Awaiting Verification')").all(u.id).map((a) => ({ href: `/compliance/corrective/${a.id}`, text: `Corrective action ${a.number}: ${a.issue}` })),
    ...db.prepare("SELECT t.case_id, t.description, c.number FROM audit_case_tasks t JOIN audit_cases c ON c.id = t.case_id WHERE t.assigned_to = ? AND t.status = 'Requested' AND c.status <> 'Closed'").all(u.id).map((t) => ({ href: `/compliance/audits/${t.case_id}`, text: `Find records for ${t.number}: ${t.description}` })),
    ...db.prepare("SELECT id, number, title FROM feedback_items WHERE assigned_to = ? AND status NOT IN ('Implemented','Closed')").all(u.id).map((f) => ({ href: `/admin/suggestions/${f.id}`, text: `Follow up on ${f.number}: ${f.title}` })),
    ...db.prepare("SELECT id, number, title FROM requests WHERE assigned_to = ? AND status NOT IN ('Approved','Denied','Resolved','Closed')").all(u.id).map((q) => ({ href: `/requests/${q.id}`, text: `Request ${q.number}: ${q.title}` })),
  ];
  return { jobs, training, forms, docAcks, procAcks, discipline, tasks, today };
}
// Lightweight count for the navigation badge (no syncing work on every page).
function attentionCount(db, uid) {
  const today = pacificToday();
  return db.prepare(`SELECT
    (SELECT COUNT(*) FROM job_crew c JOIN jobs j ON j.id = c.job_id WHERE c.user_id = ? AND c.removed_at IS NULL AND c.ack_at IS NULL AND j.status = 'scheduled' AND j.job_date >= ?)
    + (SELECT COUNT(*) FROM document_recipients rc JOIN documents d ON d.id = rc.document_id WHERE rc.user_id = ? AND d.status = 'active' AND d.requires_ack = 1 AND NOT EXISTS (SELECT 1 FROM document_acks k WHERE k.document_id = d.id AND k.user_id = rc.user_id AND k.version = d.ack_version))
    + (SELECT COUNT(*) FROM disciplinary_actions WHERE user_id = ? AND status = 'issued')
    + (SELECT COUNT(*) FROM admin_tasks WHERE user_id = ? AND done_at IS NULL AND assigned_by <> user_id) n`).get(uid, today, uid, uid, uid).n;
}

const jobCard = (j, today) => html`<div class="ann-card ${j.job_date === today ? 'prio-important' : ''}">
  <a href="/jobs/${j.id}"><div class="ann-title">${j.job_date === today ? 'Today' : fmtDate(j.job_date)}: ${j.job_type}${j.report_time ? ` · report ${ops.fmtTime(j.report_time)}` : ''}</div></a>
  <div class="small">${j.number} · your role: ${j.my_role === 'lead' ? 'Crew lead' : j.my_role === 'driver' ? 'Driver' : 'Crew'}${j.report_location ? ` · ${j.report_location}` : j.location_name ? ` · ${j.location_name}` : ''}</div>
  <div class="small">Crew lead: ${j.lead ? displayName(j.lead) : 'not assigned'} · Crew: ${j.crew.map((c) => displayName(c)).join(', ')}</div>
  ${j.unit_number ? html`<div class="small">Vehicle: Unit ${j.unit_number}${j.vehicle_name ? ` · ${j.vehicle_name}` : ''}</div>` : ''}
  ${j.instructions ? html`<div class="small pre">${rich(String(j.instructions).slice(0, 300))}</div>` : ''}
  ${!j.ack_at ? html`<div class="small"><b>Please acknowledge this assignment.</b></div>` : ''}
  ${j.preDone === false ? html`<a class="btn btn-danger btn-sm" href="/inspections/new?vehicle=${j.vehicle_id}&kind=pre">Start pre-trip inspection for Unit ${j.unit_number}</a>` : j.preDone ? pill('Pre-trip inspection done', 'ok') : ''}
  ${j.equipDone === false ? html` <a class="btn btn-sm" href="/equipment/check/${j.vehicle_id}">Equipment checklist</a>` : ''}
  ${['driver', 'lead'].includes(j.my_role) && j.job_date === today ? html` <a class="btn btn-sm" href="/driving?job=${j.id}${j.vehicle_id ? `&vehicle=${j.vehicle_id}` : ''}">Start driving</a>` : ''}
</div>`;

r.get('/my-work', login, (req, res) => {
  const w = workday(req); const { db } = req.app.locals;
  const insp = db.prepare("SELECT i.id, i.number, i.kind, i.inspection_date, i.defect_count, v.unit_number FROM inspections i JOIN vehicles v ON v.id = i.vehicle_id WHERE i.user_id = ? ORDER BY i.id DESC LIMIT 15").all(req.user.id);
  const todayJobs = w.jobs.filter((j) => j.job_date === w.today); const later = w.jobs.filter((j) => j.job_date !== w.today);
  res.page({
    title: 'My Work',
    body: html`<h1>My Work</h1>
    <section class="card"><h2>Today</h2>${todayJobs.length ? html`<div class="stack-sm">${todayJobs.map((j) => jobCard(j, w.today))}</div>` : empty('No jobs assigned to you today.')}
      <div class="btn-row"><a class="btn" href="/inspections/new">Start a truck inspection</a><a class="btn" href="/fleet">Equipment checklist</a><a class="btn" href="/schedule">Full schedule</a></div></section>
    <section class="card"><h2>Waiting on You</h2>
      ${[...w.discipline.map((d) => ({ href: `/my-records/discipline/${d.id}`, text: `Read and sign: record ${d.number} in your employee file`, lvl: 'urgent' })),
        ...w.procAcks.map((p) => ({ href: '/emergency', text: `Read and acknowledge emergency procedure: ${p.title}`, lvl: 'important' })),
        ...w.docAcks.map((d) => ({ href: `/documents/${d.id}`, text: `Acknowledge document: ${d.title}`, lvl: 'important' })),
        ...w.training.map((e) => ({ href: `/training/courses/${e.course_id}`, text: `Training: ${e.title} (${e.st.state})`, lvl: ['Overdue', 'Expired'].includes(e.st.state) ? 'urgent' : '' })),
        ...w.forms.map((f) => ({ href: `/forms/${f.id}`, text: `Checklist: ${f.title}`, lvl: '' })),
        ...w.tasks.map((t) => ({ ...t, lvl: '' }))].map((x) => html`<a class="ann-card ${x.lvl ? `prio-${x.lvl}` : ''}" href="${x.href}"><div class="ann-title">${x.text}</div></a>`)}
      ${!(w.discipline.length + w.procAcks.length + w.docAcks.length + w.training.length + w.forms.length + w.tasks.length) ? empty('You are all caught up.') : ''}</section>
    <section class="card"><h2>Coming Up (Next 7 Days)</h2>${later.length ? html`<div class="stack-sm">${later.map((j) => jobCard(j, w.today))}</div>` : empty('Nothing else scheduled yet.')}</section>
    <section class="card"><h2>My Recent Inspections</h2>${insp.length ? html`<ul class="plain">${insp.map((i) => html`<li><a href="/inspections/${i.id}">${i.number}</a> · ${i.kind === 'pre' ? 'Pre-trip' : 'Post-trip'} · Unit ${i.unit_number} · ${fmtDate(i.inspection_date)}${i.defect_count ? html` · ${pill(`${i.defect_count} defect${i.defect_count > 1 ? 's' : ''}`, 'urgent')}` : ''}</li>`)}</ul>` : empty('None yet.')}</section>`,
  });
});

// Managers and administrators for my locations, with one-tap call and message.
r.get('/contact-management', login, (req, res) => {
  const { db, settings } = req.app.locals; const s = settings();
  const mine = ops.userLocs(db, req.user.id);
  const people = db.prepare(`SELECT u.id, u.legal_name, u.preferred_name, u.job_title, u.photo_file_id, u.phone, u.directory_show_phone, r.name role_name, r.rank FROM users u JOIN roles r ON r.id = u.role_id
    WHERE u.status = 'active' AND r.rank >= 50 AND u.id <> ? ORDER BY r.rank DESC, u.legal_name`).all(req.user.id).filter((p) => p.rank >= 80 || ops.userLocs(db, p.id).some((l) => mine.includes(l)));
  res.page({
    title: 'Contact Management',
    body: html`<h1>Contact Management</h1>
    <a class="emergency-strip" href="/emergency">${icon('alert')}<span><b>Emergency?</b> Call 911 first.</span></a>
    ${s.company_phone ? html`<p><a class="btn btn-lg btn-call" href="tel:${String(s.company_phone).replace(/[^\d+]/g, '')}">${icon('phone')} Call the office: ${s.company_phone}</a></p>` : ''}
    <section class="card"><div class="stack-sm">${people.map((p) => html`<div class="contact-row cm-row">${avatar(p, 40)}<span class="cm-name"><b>${displayName(p)}</b> <span class="muted small">${p.job_title || p.role_name}</span></span>
      <span class="btn-row cm-actions"><form method="post" action="/messages/direct" class="inline"><input type="hidden" name="_csrf" value="${req.session.csrf}"><input type="hidden" name="user_id" value="${p.id}"><button class="btn btn-sm">Message</button></form>
      ${p.phone && (p.directory_show_phone || req.app.locals.settings().directory_phones_all !== '0') ? html`<a class="btn btn-sm btn-call" href="tel:${String(p.phone).replace(/[^\d+]/g, '')}">Call</a>` : ''}</span></div>`)}</div>
      ${people.length ? '' : empty('No managers are listed for your location yet.')}</section>
    <p><a class="btn" href="/requests/new">Make a formal request</a> <a class="btn" href="/feedback">Help Us Get Better</a></p>`,
  });
});

r.get('/install', login, (req, res) => res.page({
  title: 'Install Crew Central',
  body: html`<h1>Put Crew Central on Your Phone</h1>
  <section class="card stack"><p hidden data-installed class="flash flash-ok">Crew Central is already installed on this device.</p>
    <button class="btn btn-primary btn-lg" hidden data-install>Install Crew Central</button>
    <h2>iPhone or iPad (Safari)</h2><ol><li>Open Crew Central in <b>Safari</b>.</li><li>Tap the <b>Share</b> button (the square with an arrow).</li><li>Scroll down and tap <b>Add to Home Screen</b>, then <b>Add</b>.</li></ol>
    <h2>Android (Chrome)</h2><ol><li>Open Crew Central in <b>Chrome</b>.</li><li>Tap the <b>⋮</b> menu.</li><li>Tap <b>Install app</b> or <b>Add to Home screen</b>.</li></ol>
    <h2>After Installing</h2><ul><li>Open it from the new icon. You stay signed in on your own phone.</li><li>Allow notifications if asked, so you see urgent safety alerts.</li><li>The Emergency page is saved on your phone so it works without signal.</li><li>Never install it or stay signed in on a shared or customer device.</li></ul>
  </section>`,
}));

// ---------------- Guides (rendered from docs/*.md, kept in the repository) ----------------
function md(text) {
  const out = []; let list = null;
  const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`(.+?)`/g, '<code>$1</code>').replace(/\[([^\]]+)\]\((\/[^)\s]*)\)/g, '<a href="$2">$1</a>');
  const close = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const line of String(text).replace(/\r/g, '').split('\n')) {
    let m;
    if ((m = line.match(/^(#{1,3})\s+(.*)/))) { close(); const n = Math.min(m[1].length + 1, 4); out.push(`<h${n} id="${m[2].toLowerCase().replace(/[^a-z0-9]+/g, '-')}">${inline(m[2])}</h${n}>`); }
    else if ((m = line.match(/^\s*[-*]\s+(.*)/))) { if (list !== 'ul') { close(); out.push('<ul>'); list = 'ul'; } out.push(`<li>${inline(m[1])}</li>`); }
    else if ((m = line.match(/^\s*\d+\.\s+(.*)/))) { if (list !== 'ol') { close(); out.push('<ol>'); list = 'ol'; } out.push(`<li>${inline(m[1])}</li>`); }
    else if (!line.trim()) close();
    else { close(); out.push(`<p>${inline(line)}</p>`); }
  }
  close();
  return raw(out.join('\n'));
}
const GUIDES = { employee: ['Employee guide', 'EMPLOYEE_GUIDE.md', null], admin: ['Administrator guide', 'ADMIN_GUIDE.md', 'dashboard.admin'], backup: ['Backup and restore', 'BACKUP.md', 'data.export'] };
r.get('/help', login, (req, res) => {
  const mine = Object.entries(GUIDES).filter(([, [, , p]]) => !p || req.user.permissions.has(p));
  res.page({ title: 'Help & Guides', body: html`<h1>Help & Guides</h1><section class="card"><ul class="plain">${mine.map(([k, [t]]) => html`<li><a href="/help/${k}">${t}</a></li>`)}<li><a href="/install">Install Crew Central on your phone</a></li></ul></section>` });
});
r.get('/help/:guide', login, (req, res, next) => {
  const g = GUIDES[req.params.guide];
  if (!g || (g[2] && !req.user.permissions.has(g[2]))) return next(new HttpError(404, 'Guide not found.'));
  let text = ''; try { text = fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'guides', g[1]), 'utf8'); } catch { return next(new HttpError(404, 'Guide not found.')); }
  res.page({ title: g[0], body: html`<p><a href="/help">← Help & guides</a></p><div class="btn-row no-print"><button class="btn" data-print>Print</button></div><article class="card guide">${md(text)}</article>` });
});

module.exports = Object.assign(r, { workday, attentionCount, jobCard, md });
