'use strict';
// Driving Log: drivers record when they drive, which truck and which job, with one tap to start and one to stop.
// Entries are never deleted; corrections keep the original values with who changed them and why.
// Limit warnings are company-set thresholds for awareness only. They never block anyone and never assign fault.
const express = require('express');
const { html, str, nowIso, fmtDate, fmtDateTime, displayName, pacificToday, pacificLocalToUtc, utcToPacificLocal, pacificDayStartUtc, pacificDayEndUtc, isYmd, HttpError, TZ, empNo } = require('../util');
const { csrfField, options, field, empty, pill } = require('../ui');
const ops = require('../ops');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const perm = (...p) => (req, res, next) => req.app.locals.auth.requirePerm(...p)(req, res, next);
const VIEW = ['fleet.view', 'fleet.manage', 'drivers.view', 'drivers.manage'];
const EDIT = ['fleet.manage', 'drivers.manage'];
const LOCAL_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const RULES_NOTE = 'Hours-of-service rules count on-duty time as well as driving, and they have exceptions (such as short-haul). Confirm with the UTC which limits and records apply to BackBreakersNW before relying on these warnings. Crew Central is not an electronic logging device (ELD).';

const odo = (v) => { const n = parseInt(String(v || '').replace(/[^\d]/g, ''), 10); return Number.isFinite(n) && n >= 0 && n < 10000000 ? n : null; };
const hrs = (ms) => ms / 3600000;
const fmtHrs = (h) => { const m = Math.round(h * 60); return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} m`; };
const durMs = (l, now = Date.now()) => Math.max(0, (l.ended_at ? Date.parse(l.ended_at) : now) - Date.parse(l.started_at));
const dayOf = (iso) => pacificToday(new Date(iso));
const timeOnly = (iso) => (iso ? new Date(iso).toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }) : '');

function limits(settings) {
  const s = settings(); const n = (k) => { const v = parseFloat(s[k]); return Number.isFinite(v) && v > 0 ? v : null; };
  return { day: n('drive_limit_day_hours'), window: n('drive_window_hours'), week: n('drive_week_hours'), weekDays: Math.max(1, Math.min(14, parseInt(s.drive_week_days, 10) || 7)), openAlert: n('drive_open_alert_hours') || 12 };
}

const LOG_SELECT = `SELECT l.*, v.unit_number, v.name vehicle_name, j.number job_number, j.job_type, u.legal_name, u.preferred_name, u.employee_number
  FROM driving_logs l JOIN vehicles v ON v.id = l.vehicle_id LEFT JOIN jobs j ON j.id = l.job_id JOIN users u ON u.id = l.user_id`;

// Per driver per day: driving total, first start, last stop and any warnings against the company thresholds.
function dailySummary(db, settings, logs) {
  const L = limits(settings); const byKey = new Map();
  for (const l of logs) {
    const k = `${l.user_id}|${dayOf(l.started_at)}`;
    if (!byKey.has(k)) byKey.set(k, { user_id: l.user_id, name: l.preferred_name || l.legal_name, employee_number: l.employee_number, day: dayOf(l.started_at), ms: 0, first: l.started_at, last: null, open: false, trucks: new Set(), jobs: new Set() });
    const d = byKey.get(k); d.ms += durMs(l);
    if (l.started_at < d.first) d.first = l.started_at;
    if (!l.ended_at) d.open = true; else if (!d.last || l.ended_at > d.last) d.last = l.ended_at;
    d.trucks.add(`Unit ${l.unit_number}`); if (l.job_number) d.jobs.add(l.job_number);
  }
  const rows = [...byKey.values()].sort((a, b) => (b.day.localeCompare(a.day) || a.name.localeCompare(b.name)));
  for (const d of rows) {
    d.hours = hrs(d.ms);
    d.windowHours = hrs((d.open ? Date.now() : Date.parse(d.last || d.first)) - Date.parse(d.first));
    const from = ops.addDays(d.day, -(L.weekDays - 1));
    d.weekHours = hrs(db.prepare("SELECT started_at, ended_at FROM driving_logs WHERE user_id = ? AND status = 'active' AND started_at >= ? AND started_at < ?")
      .all(d.user_id, pacificDayStartUtc(from), pacificDayEndUtc(d.day)).reduce((s, l) => s + durMs(l), 0));
    d.warnings = [
      L.day && d.hours > L.day && `More than ${L.day} h of driving`,
      L.window && d.windowHours > L.window && `First start to last stop longer than ${L.window} h`,
      L.week && d.weekHours > L.week && `More than ${L.week} h of driving in ${L.weekDays} days`,
    ].filter(Boolean);
  }
  return rows;
}

function myJobs(db, uid, today) {
  return db.prepare(`SELECT j.id, j.number, j.job_type, j.job_date, j.vehicle_id, c.role FROM job_crew c JOIN jobs j ON j.id = c.job_id
    WHERE c.user_id = ? AND c.removed_at IS NULL AND j.status <> 'cancelled' AND j.job_date BETWEEN ? AND ? ORDER BY j.job_date DESC, j.report_time`).all(uid, ops.addDays(today, -1), today);
}
const vehiclesFor = (db) => db.prepare("SELECT id, unit_number, name, status FROM vehicles WHERE status <> 'retired' ORDER BY unit_number").all();
const vehicleOpts = (vs) => vs.map((v) => [v.id, `Unit ${v.unit_number} · ${v.name}${v.status === 'out_of_service' ? ' (OUT OF SERVICE)' : ''}`]);
const jobOpts = (js) => js.map((j) => [j.id, `${j.number} · ${j.job_type}${j.job_date !== pacificToday() ? ` (${fmtDate(j.job_date)})` : ''}`]);
const isAuthorized = (db, uid) => !!db.prepare("SELECT 1 FROM driver_profiles WHERE user_id = ? AND status IN ('authorized','restricted')").get(uid);
const openLog = (db, uid) => db.prepare(`${LOG_SELECT} WHERE l.user_id = ? AND l.ended_at IS NULL AND l.status = 'active'`).get(uid);

// Small card for the Home page when someone is driving right now.
function homeBanner(req) {
  const l = openLog(req.app.locals.db, req.user.id);
  if (!l) return '';
  return html`<form method="post" action="/driving/${l.id}/stop" class="drive-now">${csrfField(req)}<div><b>Driving Unit ${l.unit_number}</b>${l.job_number ? ` · ${l.job_number}` : ''}<div class="small">Since ${timeOnly(l.started_at)} (${fmtHrs(hrs(durMs(l)))})</div></div><button class="btn btn-primary">Stop driving</button></form>`;
}

// ================= Driver: start, stop, late entry =================
r.get('/driving', login, (req, res) => {
  const { db, settings } = req.app.locals; const u = req.user; const today = pacificToday();
  const open = openLog(db, u.id);
  const jobs = myJobs(db, u.id, today); const vs = vehiclesFor(db);
  const qJob = jobs.find((j) => j.id === Number(req.query.job));
  const defJob = qJob || jobs.find((j) => j.job_date === today && ['driver', 'lead'].includes(j.role) && j.vehicle_id) || jobs.find((j) => j.job_date === today);
  const defVehicle = Number(req.query.vehicle) || (defJob && defJob.vehicle_id) || null;
  const logs = db.prepare(`${LOG_SELECT} WHERE l.user_id = ? AND l.status = 'active' AND l.started_at >= ? ORDER BY l.started_at DESC`).all(u.id, pacificDayStartUtc(ops.addDays(today, -13)));
  const days = dailySummary(db, settings, logs);
  const todayRow = days.find((d) => d.day === today);
  const L = limits(settings);
  const nearLimit = todayRow && L.day && todayRow.hours >= L.day;
  res.page({
    title: 'Driving Log',
    body: html`<h1>Driving Log</h1>
    ${!isAuthorized(db, u.id) ? html`<div class="flash flash-info">You are not listed as an authorized driver yet. You can still record driving, and management will see it. Talk to your manager before driving a company truck.</div>` : ''}
    ${open ? html`<section class="card stack drive-card"><div class="drive-live"><span class="pulse-dot" aria-hidden="true"></span><div><div class="small muted">Driving now</div><h2>Unit ${open.unit_number}${open.job_number ? html` · ${open.job_number}` : ''}</h2>
        <div>Started ${timeOnly(open.started_at)} · ${fmtHrs(hrs(durMs(open)))} so far</div></div></div>
      <form method="post" action="/driving/${open.id}/stop" class="stack">${csrfField(req)}
        ${field('Ending odometer (optional)', html`<input name="end_odometer" inputmode="numeric" maxlength="8" ${open.start_odometer ? html`min="${open.start_odometer}"` : ''}>`)}
        <button class="btn btn-primary btn-xl" data-once>Stop driving</button></form>
      <p class="small muted">Tap Stop when you park, even for a short stop at a job. Tap Start again when you drive again.</p></section>`
    : html`<form method="post" action="/driving/start" class="card stack">${csrfField(req)}<h2>Start Driving</h2>
      ${nearLimit ? html`<div class="flash flash-error">You've already driven ${fmtHrs(todayRow.hours)} today, over the company limit of ${L.day} h. Check with your manager before driving again.</div>` : ''}
      ${field('Truck', html`<select name="vehicle_id" required>${options(vehicleOpts(vs), defVehicle, { blank: 'Choose the truck…' })}</select>`)}
      ${field('Job', html`<select name="job_id">${options(jobOpts(jobs), defJob ? defJob.id : null, { blank: 'No job (yard move, fuel, shop…)' })}</select>`, jobs.length ? '' : 'You have no jobs today or yesterday, so this can be left as No job.')}
      ${field('Starting odometer (optional)', html`<input name="start_odometer" inputmode="numeric" maxlength="8">`)}
      <button class="btn btn-primary btn-xl" data-once>Start driving</button></form>`}
    <section class="card"><h2>My Driving</h2>
      ${days.length ? html`<div class="tbl-wrap"><table class="tbl small tbl-fixed"><colgroup><col style="width:28%"><col style="width:22%"><col style="width:50%"></colgroup><thead><tr><th>Day</th><th>Driving</th><th>Trucks and jobs</th></tr></thead><tbody>
        ${days.map((d) => html`<tr class="${d.warnings.length ? 'row-warn' : ''}"><td>${d.day === today ? 'Today' : fmtDate(d.day)}</td><td>${fmtHrs(d.hours)}${d.open ? ' (driving)' : ''}</td><td>${[...d.trucks].join(', ')}${d.jobs.size ? ` · ${[...d.jobs].join(', ')}` : ''}${d.warnings.length ? html`<div class="small">${d.warnings.join('. ')}</div>` : ''}</td></tr>`)}</tbody></table></div>
      <details class="cat-group"><summary>Every Entry (Last 14 Days) <span class="cat-count">${logs.length}</span></summary><div class="cat-body"><ul class="list small">
        ${logs.map((l) => html`<li><span><b>${fmtDate(dayOf(l.started_at))}</b> ${timeOnly(l.started_at)}–${l.ended_at ? timeOnly(l.ended_at) : 'now'} · Unit ${l.unit_number}${l.job_number ? ` · ${l.job_number}` : ''} · ${fmtHrs(hrs(durMs(l)))}${l.entry === 'late' ? html` ${pill('Added later', 'muted')}` : ''}</span></li>`)}</ul>
        <p class="small muted">Something wrong? Ask your manager to correct it. Corrections keep the original entry.</p></div></details>` : empty('No driving recorded in the last 14 days.')}
    </section>
    <details class="card cat-group"><summary>Forgot to Start or Stop? Add a Missed Drive</summary><div class="cat-body">
      <form method="post" action="/driving/late" class="stack">${csrfField(req)}
        <div class="grid-2">${field('Started', html`<input type="datetime-local" name="started" required max="${utcToPacificLocal(nowIso())}">`)}${field('Stopped', html`<input type="datetime-local" name="ended" required max="${utcToPacificLocal(nowIso())}">`)}</div>
        <div class="grid-2">${field('Truck', html`<select name="vehicle_id" required>${options(vehicleOpts(vs), defVehicle, { blank: 'Choose…' })}</select>`)}${field('Job', html`<select name="job_id">${options(jobOpts(jobs), null, { blank: 'No job' })}</select>`)}</div>
        <div class="grid-2">${field('Starting odometer (optional)', html`<input name="start_odometer" inputmode="numeric" maxlength="8">`)}${field('Ending odometer (optional)', html`<input name="end_odometer" inputmode="numeric" maxlength="8">`)}</div>
        ${field('Note (optional)', html`<input name="notes" maxlength="300" placeholder="e.g. Phone died, entered after the move">`)}
        <div><button class="btn" data-once>Add drive</button></div>
        <p class="small muted">Drives added later are marked “Added later” so the record is honest about when it was entered.</p></form></div></details>`,
  });
});

function readJob(db, uid, v) {
  if (!v) return null;
  const j = myJobs(db, uid, pacificToday()).find((x) => x.id === Number(v));
  if (!j) throw new HttpError(400, 'Choose one of your jobs, or No job.');
  return j.id;
}
function readVehicle(db, v) {
  const veh = db.prepare("SELECT id, unit_number, status FROM vehicles WHERE id = ? AND status <> 'retired'").get(Number(v));
  if (!veh) throw new HttpError(400, 'Choose the truck you are driving.');
  return veh;
}
function overlaps(db, uid, start, end, exceptId = 0) {
  return db.prepare("SELECT number FROM driving_logs WHERE user_id = ? AND status = 'active' AND id <> ? AND started_at < ? AND COALESCE(ended_at, ?) > ?").get(uid, exceptId, end, nowIso(), start);
}
function flagUnauthorized(req, logId, veh) {
  const { db, svc } = req.app.locals;
  if (isAuthorized(db, req.user.id)) return;
  svc.notify(svc.usersWithPermission('drivers.manage').filter((x) => x !== req.user.id), { kind: 'fleet', title: `${displayName(req.user)} recorded driving but is not an authorized driver`, body: `Unit ${veh.unit_number}`, link: '/admin/driving', priority: 'high' });
}

r.post('/driving/start', login, (req, res, next) => {
  const { db, svc, audit } = req.app.locals; const u = req.user;
  try {
    if (openLog(db, u.id)) return res.redirect('/driving');
    const veh = readVehicle(db, req.body.vehicle_id); const jobId = readJob(db, u.id, req.body.job_id);
    const now = nowIso();
    const id = Number(db.prepare(`INSERT INTO driving_logs (number, user_id, vehicle_id, job_id, started_at, start_odometer, entry, created_at, updated_at) VALUES (?,?,?,?,?,?, 'live', ?, ?)`)
      .run(svc.nextNumber('driving_logs', 'DRV-', 5), u.id, veh.id, jobId, now, odo(req.body.start_odometer), now, now).lastInsertRowid);
    audit.log(req, 'driving.started', { entityType: 'driving_log', entityId: id, after: { vehicle: veh.unit_number, job: jobId } });
    flagUnauthorized(req, id, veh);
    if (veh.status === 'out_of_service') res.flash('error', `Unit ${veh.unit_number} is marked OUT OF SERVICE. Do not drive it until management returns it to service.`);
    else res.flash('ok', `Driving Unit ${veh.unit_number}. Tap Stop driving when you park.`);
    res.redirect(req.body.back === 'home' ? '/' : '/driving');
  } catch (e) { next(e); }
});

r.post('/driving/:id/stop', login, (req, res, next) => {
  const { db, audit } = req.app.locals;
  const l = db.prepare("SELECT * FROM driving_logs WHERE id = ? AND user_id = ? AND ended_at IS NULL AND status = 'active'").get(Number(req.params.id), req.user.id);
  if (!l) return res.redirect('/driving');
  const end = odo(req.body.end_odometer);
  if (end !== null && l.start_odometer !== null && end < l.start_odometer) return next(new HttpError(400, `The ending odometer can't be less than the starting odometer (${l.start_odometer}).`));
  db.prepare('UPDATE driving_logs SET ended_at = ?, end_odometer = ?, updated_at = ? WHERE id = ?').run(nowIso(), end, nowIso(), l.id);
  audit.log(req, 'driving.stopped', { entityType: 'driving_log', entityId: l.id });
  res.flash('ok', `Stopped. You drove ${fmtHrs(hrs(Date.now() - Date.parse(l.started_at)))}.`);
  res.redirect('/driving');
});

r.post('/driving/late', login, (req, res, next) => {
  const { db, svc, audit } = req.app.locals; const u = req.user; const b = req.body;
  try {
    if (!LOCAL_RE.test(b.started || '') || !LOCAL_RE.test(b.ended || '')) throw new HttpError(400, 'Enter when you started and stopped.');
    const start = pacificLocalToUtc(b.started); const end = pacificLocalToUtc(b.ended);
    if (end <= start) throw new HttpError(400, 'The stop time must be after the start time.');
    if (end > nowIso()) throw new HttpError(400, "Times can't be in the future.");
    if (Date.parse(end) - Date.parse(start) > 24 * 3600000) throw new HttpError(400, 'One entry can be at most 24 hours. Add separate entries.');
    const ov = overlaps(db, u.id, start, end); if (ov) throw new HttpError(400, `That time overlaps your entry ${ov.number}.`);
    const veh = readVehicle(db, b.vehicle_id);
    const jobId = b.job_id ? (db.prepare('SELECT j.id FROM job_crew c JOIN jobs j ON j.id = c.job_id WHERE c.user_id = ? AND j.id = ? AND c.removed_at IS NULL').get(u.id, Number(b.job_id)) || {}).id : null;
    if (b.job_id && !jobId) throw new HttpError(400, 'Choose one of your jobs, or No job.');
    const so = odo(b.start_odometer); const eo = odo(b.end_odometer);
    if (so !== null && eo !== null && eo < so) throw new HttpError(400, "The ending odometer can't be less than the starting odometer.");
    const id = Number(db.prepare(`INSERT INTO driving_logs (number, user_id, vehicle_id, job_id, started_at, ended_at, start_odometer, end_odometer, notes, entry, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?, 'late', ?, ?)`)
      .run(svc.nextNumber('driving_logs', 'DRV-', 5), u.id, veh.id, jobId, start, end, so, eo, str(b.notes, 300) || null, nowIso(), nowIso()).lastInsertRowid);
    audit.log(req, 'driving.added_late', { entityType: 'driving_log', entityId: id, after: { vehicle: veh.unit_number, started: start, ended: end } });
    flagUnauthorized(req, id, veh);
    res.flash('ok', 'Drive added.');
    res.redirect('/driving');
  } catch (e) { next(e); }
});

// ================= Management =================
function readFilters(req) {
  const today = pacificToday(); const q = req.query;
  const from = isYmd(q.from || '') ? q.from : ops.addDays(today, -6); const to = isYmd(q.to || '') ? q.to : today;
  return { from, to, driver: Number(q.driver) || null, vehicle: Number(q.vehicle) || null };
}
function logsFor(db, f) {
  const w = ["l.status = 'active'", 'l.started_at >= ?', 'l.started_at < ?']; const p = [pacificDayStartUtc(f.from), pacificDayEndUtc(f.to)];
  if (f.driver) { w.push('l.user_id = ?'); p.push(f.driver); }
  if (f.vehicle) { w.push('l.vehicle_id = ?'); p.push(f.vehicle); }
  return db.prepare(`${LOG_SELECT} WHERE ${w.join(' AND ')} ORDER BY l.started_at DESC`).all(...p);
}

r.get('/admin/driving', perm(...VIEW), (req, res) => {
  const { db, settings } = req.app.locals; const f = readFilters(req); const L = limits(settings);
  const canEdit = EDIT.some((p) => req.user.permissions.has(p));
  const logs = logsFor(db, f);
  const days = dailySummary(db, settings, logs);
  const now = db.prepare(`${LOG_SELECT} WHERE l.ended_at IS NULL AND l.status = 'active' ORDER BY l.started_at`).all();
  const drivers = db.prepare("SELECT DISTINCT u.id, u.legal_name, u.preferred_name FROM driving_logs l JOIN users u ON u.id = l.user_id ORDER BY u.legal_name").all();
  const qs = `from=${f.from}&to=${f.to}${f.driver ? `&employee=${f.driver}` : ''}${f.vehicle ? `&vehicle=${f.vehicle}` : ''}`;
  res.page({
    title: 'Driving Log', wide: true,
    body: html`<h1>Driving Log</h1>
    <p class="muted">Drivers tap Start and Stop on their phone. Each entry records the driver, the truck and the job.</p>
    <p class="btn-row"><a class="btn" href="/reports/driver-hours?run=1&${qs}">Download Driver Hours Report</a>${canEdit ? html`<a class="btn" href="/admin/driving/settings">Limit Warnings</a>` : ''}</p>
    ${!L.day && !L.window && !L.week ? html`<div class="flash flash-info">No limit warnings are set yet. ${canEdit ? html`<a href="/admin/driving/settings">Set them</a> once you've confirmed with the UTC which limits apply.` : 'Management can set them.'}</div>` : ''}
    ${now.length ? html`<section class="card"><h2>Driving Now</h2><ul class="list">${now.map((l) => { const h = hrs(durMs(l)); return html`<li class="${h > L.openAlert ? 'row-warn' : ''}"><span><b>${l.preferred_name || l.legal_name}</b> · Unit ${l.unit_number}${l.job_number ? ` · ${l.job_number}` : ''} · since ${fmtDateTime(l.started_at)} (${fmtHrs(h)})${h > L.openAlert ? html` ${pill('Probably forgot to stop', 'important')}` : ''}</span>${canEdit ? html`<a class="btn btn-sm" href="/admin/driving/${l.id}/edit">Correct</a>` : ''}</li>`; })}</ul></section>` : ''}
    <form class="filters" method="get">${field('From', html`<input type="date" name="from" value="${f.from}">`)}${field('To', html`<input type="date" name="to" value="${f.to}">`)}
      ${field('Driver', html`<select name="driver">${options(drivers.map((d) => [d.id, d.preferred_name || d.legal_name]), f.driver, { blank: 'All drivers' })}</select>`)}
      ${field('Truck', html`<select name="vehicle">${options(vehicleOpts(vehiclesFor(db)), f.vehicle, { blank: 'All trucks' })}</select>`)}<div><button class="btn">Show</button></div></form>
    <section class="card"><h2>Daily Totals</h2>
      ${days.length ? html`<div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Day</th><th>Driver</th><th>Driving</th><th>First start</th><th>Last stop</th><th>Last ${L.weekDays} days</th><th>Trucks · Jobs</th><th>Warnings</th></tr></thead><tbody>
        ${days.map((d) => html`<tr class="${d.warnings.length ? 'row-warn' : ''}"><td>${fmtDate(d.day)}</td><td>${d.name}${empNo(d.employee_number, ' [', ']')}</td><td>${fmtHrs(d.hours)}</td><td>${timeOnly(d.first)}</td><td>${d.open ? 'Still driving' : timeOnly(d.last)}</td><td>${fmtHrs(d.weekHours)}</td>
          <td>${[...d.trucks].join(', ')}${d.jobs.size ? ` · ${[...d.jobs].join(', ')}` : ''}</td><td>${d.warnings.join('. ')}</td></tr>`)}</tbody></table></div>` : empty('No driving recorded for these dates.')}
    </section>
    <section class="card"><h2>Entries</h2>
      ${logs.length ? html`<div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Entry</th><th>Driver</th><th>Truck</th><th>Job</th><th>Start</th><th>Stop</th><th>Time</th><th>Miles</th><th></th></tr></thead><tbody>
        ${logs.map((l) => html`<tr><td>${l.number}${l.entry === 'late' ? html` ${pill('Added later', 'muted')}` : ''}</td><td>${l.preferred_name || l.legal_name}</td><td>Unit ${l.unit_number}</td><td>${l.job_number || '–'}</td><td>${fmtDateTime(l.started_at)}</td><td>${l.ended_at ? fmtDateTime(l.ended_at) : 'Driving'}</td><td>${fmtHrs(hrs(durMs(l)))}</td>
          <td>${l.start_odometer !== null && l.end_odometer !== null ? l.end_odometer - l.start_odometer : ''}</td><td>${canEdit ? html`<a class="btn btn-sm btn-quiet" href="/admin/driving/${l.id}/edit">Correct</a>` : ''}</td></tr>`)}</tbody></table></div>` : empty('No entries.')}
    </section>
    <p class="small muted">${RULES_NOTE}</p>`,
  });
});

r.get('/admin/driving/settings', perm(...EDIT), (req, res) => {
  const s = req.app.locals.settings();
  res.page({
    title: 'Driving Limit Warnings',
    body: html`<p><a href="/admin/driving">← Driving Log</a></p><h1>Driving Limit Warnings</h1>
    <form method="post" action="/admin/driving/settings" class="card stack narrow">${csrfField(req)}
      <div class="flash flash-info">${RULES_NOTE}</div>
      ${field('Warn after this many hours of driving in one day', html`<input type="number" step="0.25" min="0" max="24" name="drive_limit_day_hours" value="${s.drive_limit_day_hours || ''}">`, 'Leave blank for no warning.')}
      ${field('Warn when first start to last stop is longer than (hours)', html`<input type="number" step="0.25" min="0" max="24" name="drive_window_hours" value="${s.drive_window_hours || ''}">`, 'Leave blank for no warning.')}
      <div class="grid-2">${field('Warn after this many hours of driving…', html`<input type="number" step="0.5" min="0" max="200" name="drive_week_hours" value="${s.drive_week_hours || ''}">`, 'Leave blank for no warning.')}
        ${field('…in this many days in a row', html`<select name="drive_week_days">${options([['7', '7 days'], ['8', '8 days']], s.drive_week_days || '7')}</select>`)}</div>
      ${field('Flag “probably forgot to stop” after (hours)', html`<input type="number" step="0.5" min="1" max="24" name="drive_open_alert_hours" value="${s.drive_open_alert_hours || '12'}">`)}
      <p class="small muted">Warnings are shown to drivers and management. They never stop anyone from driving or stopping, and they are not used for discipline.</p>
      <div><button class="btn btn-primary">Save</button></div></form>`,
  });
});
r.post('/admin/driving/settings', perm(...EDIT), (req, res) => {
  const { db, audit, settings } = req.app.locals; const before = settings(); const after = {};
  const num = (v, max) => { const n = parseFloat(v); return Number.isFinite(n) && n > 0 && n <= max ? String(n) : ''; };
  after.drive_limit_day_hours = num(req.body.drive_limit_day_hours, 24); after.drive_window_hours = num(req.body.drive_window_hours, 24);
  after.drive_week_hours = num(req.body.drive_week_hours, 200); after.drive_week_days = req.body.drive_week_days === '8' ? '8' : '7';
  after.drive_open_alert_hours = num(req.body.drive_open_alert_hours, 24) || '12';
  const up = db.prepare('INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by');
  for (const [k, v] of Object.entries(after)) up.run(k, v, nowIso(), req.user.id);
  audit.log(req, 'settings.changed', { entityType: 'settings', before: Object.fromEntries(Object.keys(after).map((k) => [k, before[k]])), after });
  res.flash('ok', 'Driving limit warnings saved.');
  res.redirect('/admin/driving');
});

r.get('/admin/driving/:id/edit', perm(...EDIT), (req, res, next) => {
  const { db } = req.app.locals;
  const l = db.prepare(`${LOG_SELECT} WHERE l.id = ?`).get(Number(req.params.id));
  if (!l) return next(new HttpError(404, 'Entry not found.'));
  const changes = db.prepare('SELECT c.*, u.legal_name FROM driving_log_changes c LEFT JOIN users u ON u.id = c.changed_by WHERE c.log_id = ? ORDER BY c.id').all(l.id);
  const jobs = db.prepare("SELECT j.id, j.number, j.job_type, j.job_date FROM job_crew c JOIN jobs j ON j.id = c.job_id WHERE c.user_id = ? AND j.job_date BETWEEN ? AND ? ORDER BY j.job_date DESC").all(l.user_id, ops.addDays(dayOf(l.started_at), -1), ops.addDays(dayOf(l.started_at), 1));
  res.page({
    title: `Correct ${l.number}`,
    body: html`<p><a href="/admin/driving">← Driving Log</a></p><h1>Correct ${l.number}</h1><p>${l.preferred_name || l.legal_name} · ${l.status === 'voided' ? pill('Voided', 'muted') : ''}</p>
    <form method="post" action="/admin/driving/${l.id}/edit" class="card stack narrow">${csrfField(req)}
      <div class="grid-2">${field('Started', html`<input type="datetime-local" name="started" required value="${utcToPacificLocal(l.started_at)}">`)}${field('Stopped', html`<input type="datetime-local" name="ended" value="${l.ended_at ? utcToPacificLocal(l.ended_at) : ''}">`, l.ended_at ? '' : 'Still open. Enter when they actually stopped.')}</div>
      <div class="grid-2">${field('Truck', html`<select name="vehicle_id" required>${options(vehicleOpts(vehiclesFor(db)), l.vehicle_id)}</select>`)}${field('Job', html`<select name="job_id">${options(jobOpts(jobs), l.job_id, { blank: 'No job' })}</select>`)}</div>
      <div class="grid-2">${field('Starting odometer', html`<input name="start_odometer" inputmode="numeric" value="${l.start_odometer ?? ''}">`)}${field('Ending odometer', html`<input name="end_odometer" inputmode="numeric" value="${l.end_odometer ?? ''}">`)}</div>
      ${field('Reason for the correction', html`<input name="reason" required maxlength="300" placeholder="e.g. Driver forgot to stop; confirmed with driver">`)}
      <label class="check"><input type="checkbox" name="void" value="1" ${l.status === 'voided' ? 'checked' : ''}> Void this entry (entered by mistake). It stays in the history.</label>
      <div><button class="btn btn-primary">Save correction</button></div></form>
    ${changes.length ? html`<section class="card"><h2>Correction History</h2><ul class="list small">${changes.map((c) => html`<li><span>${fmtDateTime(c.changed_at)} · ${c.legal_name || 'System'} · ${c.reason}<div class="muted">Before: ${c.before_json}</div></span></li>`)}</ul></section>` : ''}`,
  });
});
r.post('/admin/driving/:id/edit', perm(...EDIT), (req, res, next) => {
  const { db, audit } = req.app.locals; const b = req.body;
  try {
    const l = db.prepare('SELECT * FROM driving_logs WHERE id = ?').get(Number(req.params.id));
    if (!l) throw new HttpError(404, 'Entry not found.');
    const reason = str(b.reason, 300); if (!reason) throw new HttpError(400, 'Give a reason for the correction.');
    if (!LOCAL_RE.test(b.started || '')) throw new HttpError(400, 'Enter the start time.');
    const start = pacificLocalToUtc(b.started); const end = LOCAL_RE.test(b.ended || '') ? pacificLocalToUtc(b.ended) : null;
    if (end && end <= start) throw new HttpError(400, 'The stop time must be after the start time.');
    if (end && end > nowIso()) throw new HttpError(400, "Times can't be in the future.");
    const voided = !!b.void;
    if (!voided) { const ov = overlaps(db, l.user_id, start, end || nowIso(), l.id); if (ov) throw new HttpError(400, `That time overlaps entry ${ov.number}.`); }
    const veh = readVehicle(db, b.vehicle_id);
    const so = odo(b.start_odometer); const eo = odo(b.end_odometer);
    if (so !== null && eo !== null && eo < so) throw new HttpError(400, "The ending odometer can't be less than the starting odometer.");
    const after = { started_at: start, ended_at: end, vehicle_id: veh.id, job_id: Number(b.job_id) || null, start_odometer: so, end_odometer: eo, status: voided ? 'voided' : 'active' };
    const before = Object.fromEntries(Object.keys(after).map((k) => [k, l[k]]));
    db.transaction(() => {
      db.prepare('INSERT INTO driving_log_changes (log_id, changed_by, changed_at, before_json, after_json, reason) VALUES (?,?,?,?,?,?)').run(l.id, req.user.id, nowIso(), JSON.stringify(before), JSON.stringify(after), reason);
      db.prepare('UPDATE driving_logs SET started_at = ?, ended_at = ?, vehicle_id = ?, job_id = ?, start_odometer = ?, end_odometer = ?, status = ?, updated_at = ? WHERE id = ?')
        .run(after.started_at, after.ended_at, after.vehicle_id, after.job_id, after.start_odometer, after.end_odometer, after.status, nowIso(), l.id);
    })();
    audit.log(req, voided ? 'driving.voided' : 'driving.corrected', { entityType: 'driving_log', entityId: l.id, before, after, reason });
    res.flash('ok', `${l.number} ${voided ? 'voided' : 'corrected'}.`);
    res.redirect('/admin/driving');
  } catch (e) { next(e); }
});

module.exports = Object.assign(r, { homeBanner, dailySummary, durMs, fmtHrs, hrs, LOG_SELECT, RULES_NOTE, openLog });
