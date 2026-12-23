'use strict';
// Employee time off (spec Part Four §20). Employees see only their own requests; others see availability, never reasons.
// Nothing is denied automatically. Possibly protected leave carries a warning for reviewers.
const express = require('express');
const { rich, html, str, nowIso, fmtDate, fmtDateTime, displayName, isYmd, randomToken, pacificToday, HttpError } = require('../util');
const { empNo } = require('../util');
const { csrfField, options, field, empty, pill, confirmAttr } = require('../ui');
const ops = require('../ops');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const perm = (...p) => (req, res, next) => req.app.locals.auth.requirePerm(...p)(req, res, next);

const CATEGORIES = ['Vacation', 'Sick leave', 'Personal time', 'Family emergency', 'Medical appointment', 'Bereavement', 'Unpaid time off', 'Other approved leave'];
const STATUSES = ['Submitted', 'Awaiting Information', 'Approved', 'Denied', 'Cancelled'];
const PENDING = ['Submitted', 'Awaiting Information'];
const TONE = { Submitted: 'important', 'Awaiting Information': 'info', Approved: 'ok', Denied: 'muted', Cancelled: 'muted' };
const tpill = (s) => pill(s, TONE[s] || '');
const protectedSet = (settings) => new Set(String(settings().protected_leave_categories || '').split(',').map((x) => x.trim()).filter(Boolean));
const span = (q) => (q.request_type === 'hours' ? `${q.hours} hours on the paycheck for the pay period with ${fmtDate(q.start_date)} (no time off)` : `${fmtDate(q.start_date)}${q.end_date !== q.start_date ? ` – ${fmtDate(q.end_date)}` : ''}${q.partial ? ` (${ops.fmtTime(q.start_time)}–${ops.fmtTime(q.end_time)})` : ' (all day)'}`);
// Paid categories that can be used as hours on a paycheck without taking days off
const HOUR_CATEGORIES = ['Vacation', 'Sick leave', 'Personal time', 'Other approved leave'];

function event(db, id, actor, kind, { from = null, to = null, comment = null, priv = 0 } = {}) {
  db.prepare('INSERT INTO timeoff_events (request_id, actor_id, at, kind, from_status, to_status, comment, private) VALUES (?,?,?,?,?,?,?,?)').run(id, actor, nowIso(), kind, from, to, comment, priv ? 1 : 0);
}
const canReview = (req, q) => req.user.permissions.has('timeoff.review') && q.user_id !== req.user.id && ops.employeeInScope(req.app.locals.db, req.user, q.user_id);
function load(req, id) {
  const q = req.app.locals.db.prepare('SELECT t.*, u.legal_name, u.preferred_name, u.employee_number, u.primary_location_id FROM timeoff_requests t JOIN users u ON u.id = t.user_id WHERE t.id = ?').get(Number(id));
  if (!q || (q.user_id !== req.user.id && !canReview(req, q))) throw new HttpError(404, 'Request not found.');
  return q;
}
// Approved and pending absences overlapping a range, with names only (no reasons) unless the viewer may review.
function absences(db, from, to, { statuses = ['Approved'], scope = null } = {}) {
  return db.prepare(`SELECT t.*, u.legal_name, u.preferred_name, u.primary_location_id FROM timeoff_requests t JOIN users u ON u.id = t.user_id
    WHERE t.request_type = 'days' AND t.status IN (${statuses.map(() => '?').join(',')}) AND t.start_date <= ? AND t.end_date >= ? ORDER BY t.start_date`).all(...statuses, to, from)
    .filter((t) => scope === null || ops.userLocs(db, t.user_id).some((l) => scope.includes(l)));
}
// Jobs a person is assigned to in a range (scheduling conflicts for reviewers).
const jobsFor = (db, uid, from, to) => db.prepare(`SELECT j.id, j.number, j.job_date, j.job_type FROM jobs j JOIN job_crew c ON c.job_id = j.id AND c.removed_at IS NULL
  WHERE c.user_id = ? AND j.status = 'scheduled' AND j.job_date BETWEEN ? AND ? ORDER BY j.job_date`).all(uid, from, to);

function latestBalances(db, uid) {
  return db.prepare(`SELECT b.* FROM leave_balances b WHERE b.user_id = ? AND b.id = (SELECT MAX(id) FROM leave_balances x WHERE x.user_id = b.user_id AND x.category = b.category) ORDER BY b.category`).all(uid);
}
const balanceTable = (rows) => (rows.length ? html`<table class="tbl small"><thead><tr><th>Category</th><th>Hours</th><th>As of</th><th>Source</th></tr></thead><tbody>
  ${rows.map((b) => html`<tr><td>${b.category}</td><td>${b.hours}</td><td>${fmtDate(b.as_of)}</td><td>${b.source}</td></tr>`)}</tbody></table>
  <p class="small muted">Balances are entered by hand by management for reference. They are not official payroll records; payroll is the official record.</p>` : '');

// ---------- Calendar ----------
function monthGrid(db, month, { scope, detail, link }) {
  const first = `${month}-01`;
  const last = ops.addDays(ops.addDays(first, 32).slice(0, 7) + '-01', -1);
  const lead = new Date(`${first}T12:00:00Z`).getUTCDay();
  const rows = absences(db, first, last, { statuses: detail ? ['Approved', 'Submitted', 'Awaiting Information'] : ['Approved'], scope });
  const cells = [];
  for (let i = 0; i < lead; i++) cells.push(html`<div class="cal-day cal-pad"></div>`);
  for (const d of ops.daysIn(first, last)) {
    const here = rows.filter((t) => t.start_date <= d && t.end_date >= d);
    cells.push(html`<div class="cal-day ${d === pacificToday() ? 'cal-today' : ''}"><div class="cal-n">${Number(d.slice(8))}</div>
      ${here.map((t) => (detail ? html`<a class="cal-item ${t.status === 'Approved' ? 'ok' : 'pending'}" href="${link(t)}" title="${t.status}">${displayName(t)}${t.partial ? ' (part)' : ''}</a>`
        : html`<div class="cal-item ok">${displayName(t)}${t.partial ? ' (part day)' : ''}</div>`))}</div>`);
  }
  const prev = ops.addDays(first, -1).slice(0, 7); const next = ops.addDays(last, 1).slice(0, 7);
  const title = new Date(`${first}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  return { prev, next, title, grid: html`<div class="cal"><div class="cal-head">${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((x) => html`<div>${x}</div>`)}</div><div class="cal-body">${cells}</div></div>` };
}
const monthOf = (q) => (/^\d{4}-\d{2}$/.test(String(q || '')) ? q : pacificToday().slice(0, 7));

// ================= Employee =================
r.get('/time-off', login, (req, res) => {
  const { db } = req.app.locals;
  const mine = db.prepare('SELECT * FROM timeoff_requests WHERE user_id = ? ORDER BY start_date DESC, id DESC').all(req.user.id);
  const bal = latestBalances(db, req.user.id);
  res.page({
    title: 'Time Off',
    body: html`<div class="page-head"><h1>Time Off</h1><div class="btn-row"><a class="btn btn-primary" href="/time-off/new">Request time off</a><a class="btn" href="/time-off/calendar">Who's off</a></div></div>
    <section class="card"><h2>My Requests</h2>${mine.length ? html`<ul class="list">${mine.map((q) => html`<li><a href="/time-off/${q.id}"><b>${q.category}</b> · ${span(q)}</a> ${tpill(q.status)}</li>`)}</ul>` : empty('You have not requested time off yet.')}</section>
    ${bal.length ? html`<section class="card"><h2>My Leave Balances</h2>${balanceTable(bal)}</section>` : ''}`,
  });
});

r.get('/time-off/calendar', login, (req, res) => {
  const { db } = req.app.locals;
  const m = monthGrid(db, monthOf(req.query.month), { scope: ops.userLocs(db, req.user.id), detail: false });
  res.page({
    title: "Who's off", wide: true,
    body: html`<p><a href="/time-off">← Time off</a></p><div class="page-head"><h1>Who's Off: ${m.title}</h1><div class="btn-row"><a class="btn" href="?month=${m.prev}">← Previous</a><a class="btn" href="?month=${m.next}">Next →</a></div></div>
    <p class="muted small">Approved time off for your location. Reasons are private and never shown here.</p>${m.grid}`,
  });
});

r.get('/time-off/new', login, (req, res) => {
  const prot = protectedSet(req.app.locals.settings);
  res.page({
    title: 'Request Time Off',
    body: html`<p><a href="/time-off">← Time off</a></p><h1>Request Time Off</h1>
    <form method="post" action="/time-off" class="card stack form-fill" data-autosave="timeoff-new">${csrfField(req)}<input type="hidden" name="client_token" value="${randomToken(18)}">
      <fieldset class="box"><legend>What are you requesting?</legend>
        <div class="radio-row"><label class="check"><input type="radio" name="request_type" value="days" required> Days off</label>
        <label class="check"><input type="radio" name="request_type" value="hours" required> Use hours on my paycheck (no time off)</label></div>
        <p class="small muted" data-show-field="request_type" data-show-value="hours">Use some of your paid leave hours to add to a paycheck, for example when work is light. You keep working your normal schedule.</p>
      </fieldset>
      <div data-show-field="request_type" data-show-value="days" class="stack">
      ${field('Type of leave', html`<select name="category" required>${options(CATEGORIES, null, { blank: 'Choose…' })}</select>`)}
      <div class="grid-2">${field('First day', html`<input type="date" name="start_date" required>`)}${field('Last day', html`<input type="date" name="end_date" required>`, 'Same as the first day for a single day.')}</div>
      <fieldset class="box"><legend>How much of the day?</legend>
        <div class="radio-row"><label class="check"><input type="radio" name="partial" value="0" required> All day</label>
        <label class="check"><input type="radio" name="partial" value="1" required> Part of the day</label></div>
        <div data-show-field="partial" data-show-value="1"><p class="small muted">Enter the times you need off, for example 9:00 AM to 12:00 PM.</p>
        <div class="grid-2">${field('Off from', html`<input type="time" name="start_time" required>`)}${field('Back at', html`<input type="time" name="end_time" required>`)}</div></div>
      </fieldset></div>
      <div data-show-field="request_type" data-show-value="hours" class="stack">
      ${field('Which leave hours to use', html`<select name="category" required>${options(HOUR_CATEGORIES, null, { blank: 'Choose…' })}</select>`)}
      <div class="grid-2">${field('How many hours', html`<input name="hours" inputmode="decimal" maxlength="6" required placeholder="e.g. 8">`)}${field('Add to the paycheck for the pay period that includes', html`<input type="date" name="pay_date" required value="${pacificToday()}">`)}</div>
      </div>
      ${field('Comments (optional)', html`<textarea data-rich name="comment" rows="3" maxlength="1000"></textarea>`, 'You do not need to give medical or personal details.')}
      ${prot.size ? html`<p class="small muted">${[...prot].join(', ')} may be protected leave under Washington law. These requests are never turned down because of staffing or short notice.</p>` : ''}
      <button class="btn btn-primary btn-lg" data-once>Submit request</button></form>`,
  });
});

r.post('/time-off', login, (req, res, next) => {
  const { db, svc, audit, settings } = req.app.locals;
  const b = req.body;
  const token = str(b.client_token, 40) || null;
  const dup = token && db.prepare('SELECT id FROM timeoff_requests WHERE client_token = ?').get(token);
  if (dup) return res.redirect(`/time-off/${dup.id}?done=1`);
  if (String(b.request_type) === 'hours') {
    // Use leave hours on a paycheck: no days off, so nothing goes on the calendar or blocks scheduling
    const cat = [].concat(b.category).find((c) => HOUR_CATEGORIES.includes(c));
    const hrs = ops.num(b.hours, 200); const pay = isYmd(b.pay_date) ? b.pay_date : null;
    if (!cat || !hrs || hrs <= 0 || !pay) return next(new HttpError(400, 'Choose which leave hours to use, how many hours, and the pay period.'));
    const now = nowIso();
    const id = Number(db.prepare(`INSERT INTO timeoff_requests (number, user_id, category, start_date, end_date, partial, hours, comment, protected, client_token, request_type, created_at, updated_at)
      VALUES (?,?,?,?,?,0,?,?,0,?,'hours',?,?)`).run(svc.nextNumber('timeoff_requests', 'TO-', 5), req.user.id, cat, pay, pay, hrs, str(b.comment, 1000) || null, token, now, now).lastInsertRowid);
    event(db, id, req.user.id, 'submitted', { to: 'Submitted' });
    audit.log(req, 'timeoff.submitted', { entityType: 'timeoff_request', entityId: id, after: { category: cat, request_type: 'hours', hours: hrs, pay_period_date: pay } });
    const reviewers = new Set(); for (const l of ops.userLocs(db, req.user.id)) ops.usersFor(db, 'timeoff.review', l, req.user.id).forEach((x) => reviewers.add(x));
    if (!reviewers.size) ops.usersFor(db, 'timeoff.review', 0, req.user.id).forEach((x) => reviewers.add(x));
    svc.notify([...reviewers], { kind: 'timeoff', title: `Leave hours request from ${displayName(req.user)}`, body: `${cat} · ${hrs} hours on the paycheck (no time off)`, link: `/time-off/${id}` });
    res.flash('ok', 'Request sent. You will be notified of the decision.');
    return res.redirect(`/time-off/${id}?done=1`);
  }
  b.category = [].concat(b.category).find((c) => CATEGORIES.includes(c));
  const category = CATEGORIES.includes(b.category) ? b.category : null;
  const start = isYmd(b.start_date) ? b.start_date : null; const end = isYmd(b.end_date) ? b.end_date : start;
  if (!category || !start || end < start) return next(new HttpError(400, 'Choose the type of leave and valid dates (the last day can’t be before the first).'));
  if (ops.daysIn(start, end, 400).length >= 400) return next(new HttpError(400, 'That range is too long. Split it into separate requests.'));
  const partial = String(b.partial) === '1' ? 1 : 0;
  const st = partial ? ops.hhmm(b.start_time) : null; const et = partial ? ops.hhmm(b.end_time) : null;
  if (partial && (!st || !et || et <= st)) return next(new HttpError(400, 'For part of the day, enter the times you need off (the end time must be after the start time).'));
  // Part of the day: work out the hours from the times (per day, times the number of days)
  const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const hours = partial ? Math.round(((toMin(et) - toMin(st)) / 60) * ops.daysIn(start, end, 400).length * 100) / 100 : ops.num(b.hours, 2000);
  const prot = protectedSet(settings).has(category) ? 1 : 0;
  const now = nowIso();
  const id = Number(db.prepare(`INSERT INTO timeoff_requests (number, user_id, category, start_date, end_date, partial, start_time, end_time, hours, comment, protected, client_token, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(svc.nextNumber('timeoff_requests', 'TO-', 5), req.user.id, category, start, end, partial, st, et, hours, str(b.comment, 1000) || null, prot, token, now, now).lastInsertRowid);
  event(db, id, req.user.id, 'submitted', { to: 'Submitted' });
  audit.log(req, 'timeoff.submitted', { entityType: 'timeoff_request', entityId: id, after: { category, start, end, partial: !!partial } });
  const reviewers = new Set(); for (const l of ops.userLocs(db, req.user.id)) ops.usersFor(db, 'timeoff.review', l, req.user.id).forEach((x) => reviewers.add(x));
  if (!reviewers.size) ops.usersFor(db, 'timeoff.review', 0, req.user.id).forEach((x) => reviewers.add(x));
  svc.notify([...reviewers], { kind: 'timeoff', title: `Time-off request from ${displayName(req.user)}`, body: `${category} · ${start}${end !== start ? ` to ${end}` : ''}`, link: `/time-off/${id}` });
  res.flash('ok', 'Request sent. You will be notified of the decision.');
  res.redirect(`/time-off/${id}?done=1`);
});

r.get('/time-off/:id', login, (req, res, next) => {
  const { db } = req.app.locals;
  if (!/^\d+$/.test(req.params.id)) return next('route');
  let q; try { q = load(req, req.params.id); } catch (e) { return next(e); }
  const reviewer = canReview(req, q); const own = q.user_id === req.user.id;
  const events = db.prepare('SELECT e.*, u.legal_name, u.preferred_name FROM timeoff_events e LEFT JOIN users u ON u.id = e.actor_id WHERE e.request_id = ? ORDER BY e.id').all(q.id).filter((e) => reviewer || !e.private);
  const overlaps = reviewer ? absences(db, q.start_date, q.end_date, { statuses: ['Approved', 'Submitted', 'Awaiting Information'], scope: ops.scopeOf(db, req.user) }).filter((t) => t.id !== q.id) : [];
  const jobs = reviewer && q.request_type !== 'hours' ? jobsFor(db, q.user_id, q.start_date, q.end_date) : [];
  const bal = reviewer ? latestBalances(db, q.user_id) : [];
  const canCancel = own && (PENDING.includes(q.status) || (q.status === 'Approved' && q.start_date > pacificToday()));
  res.page({
    title: q.number,
    body: html`<p><a href="${reviewer && !own ? '/admin/time-off' : '/time-off'}">← Time off</a></p>${req.query.done ? html`<div data-clear-draft="timeoff-new"></div>` : ''}
    <article class="card"><div class="muted small">${q.number}</div><h1>${q.category}: ${span(q)}</h1>
      <dl class="kv"><dt>Employee</dt><dd>${displayName(q)}${empNo(q.employee_number, ' [', ']')}</dd><dt>Status</dt><dd>${tpill(q.status)}</dd>
        ${q.hours !== null ? html`<dt>Hours requested</dt><dd>${q.hours}</dd>` : ''}<dt>Submitted</dt><dd>${fmtDateTime(q.created_at)}</dd>
        ${q.comment ? html`<dt>Comments</dt><dd class="pre">${rich(q.comment)}</dd>` : ''}
        ${q.decided_at ? html`<dt>Decision</dt><dd>${q.status} · ${fmtDateTime(q.decided_at)}${q.decision_note ? html`<div class="pre">${rich(q.decision_note)}</div>` : ''}</dd>` : ''}</dl>
      ${q.protected && reviewer ? html`<div class="notice warn"><b>This may be protected leave</b> (for example Washington paid sick leave). Do not deny it because of staffing shortages, scheduling conflicts or advance-notice rules. Do not ask for medical details beyond what the law allows.</div>` : ''}
    </article>
    ${reviewer && q.request_type === 'hours' ? html`<div class="notice info">This is a request to use leave hours on a paycheck. No days off are involved, so it doesn't affect the schedule. Check the employee's balance with payroll before approving.</div>${bal.length ? html`<section class="card"><h2>Leave Balances (Manual)</h2>${balanceTable(bal)}</section>` : ''}` : ''}
    ${reviewer && q.request_type !== 'hours' ? html`<div class="cols"><section class="card"><h2>Scheduling Conflicts</h2>${jobs.length ? html`<ul class="plain">${jobs.map((j) => html`<li><a href="/jobs/${j.id}">${j.number}</a> · ${fmtDate(j.job_date)} · ${j.job_type}</li>`)}</ul>` : empty('Not assigned to any jobs on these dates.')}</section>
      <section class="card"><h2>Others Off on These Dates</h2>${overlaps.length ? html`<ul class="plain">${overlaps.map((t) => html`<li>${displayName(t)} · ${span(t)} ${tpill(t.status)}</li>`)}</ul>` : empty('Nobody else.')}</section></div>
      ${bal.length ? html`<section class="card"><h2>Leave Balances (Manual)</h2>${balanceTable(bal)}</section>` : ''}` : ''}
    ${reviewer && PENDING.includes(q.status) ? html`<section class="card"><h2>Decision</h2>
      <form method="post" action="/time-off/${q.id}/decide" class="stack">${csrfField(req)}
        ${field('Message to the employee', html`<textarea name="note" rows="2" maxlength="1000"></textarea>`, 'Required to deny or to ask for more information.')}
        ${q.protected ? html`<label class="check"><input type="checkbox" name="protected_ok" value="1"> If denying: the reason is not staffing, scheduling conflicts or advance notice</label>` : ''}
        <div class="btn-row"><button class="btn btn-primary" name="action" value="approve">Approve</button><button class="btn" name="action" value="info">Ask for more information</button>
          <button class="btn btn-danger" name="action" value="deny" ${confirmAttr('Deny this request? The employee will be notified.')}>Deny</button></div></form>
      <form method="post" action="/time-off/${q.id}/note" class="row-form">${csrfField(req)}<input name="note" required maxlength="1000" placeholder="Private management note (not shown to the employee)" aria-label="Private note"><button class="btn btn-sm">Add note</button></form></section>`
    : reviewer ? html`<section class="card"><form method="post" action="/time-off/${q.id}/note" class="row-form">${csrfField(req)}<input name="note" required maxlength="1000" placeholder="Private management note" aria-label="Private note"><button class="btn btn-sm">Add note</button></form></section>` : ''}
    ${own && q.status === 'Awaiting Information' ? html`<section class="card"><h2>Reply</h2><form method="post" action="/time-off/${q.id}/reply" class="stack">${csrfField(req)}<textarea data-rich name="comment" rows="3" required maxlength="1000"></textarea><div><button class="btn btn-primary">Send reply</button></div></form></section>` : ''}
    ${canCancel ? html`<form method="post" action="/time-off/${q.id}/cancel" class="row-form">${csrfField(req)}<input name="comment" maxlength="300" placeholder="Reason (optional)" aria-label="Reason"><button class="btn btn-quiet" ${confirmAttr('Cancel this request?')}>Cancel request</button></form>` : ''}
    <section class="card"><h2>History</h2><ul class="timeline">${events.map((e) => html`<li><span class="muted small">${fmtDateTime(e.at)} · ${e.legal_name ? displayName(e) : 'System'}</span><div>${e.private ? html`${pill('Private', 'muted')} ` : ''}${e.to_status && e.to_status !== e.from_status ? html`<b>${e.to_status}</b> ` : html`<b>${e.kind}</b> `}${e.comment || ''}</div></li>`)}</ul></section>`,
  });
});

function mutate(req, res, next, fn) {
  let q; try { q = load(req, req.params.id); fn(q); } catch (e) { return next(e); }
  res.redirect(`/time-off/${q.id}`);
}
r.post('/time-off/:id/decide', perm('timeoff.review'), (req, res, next) => mutate(req, res, next, (q) => {
  const { db, svc, audit } = req.app.locals;
  if (!canReview(req, q)) throw new HttpError(403, 'You cannot review this request.');
  if (!PENDING.includes(q.status)) throw new HttpError(400, 'This request has already been decided.');
  const action = req.body.action; const note = str(req.body.note, 1000) || null;
  const to = { approve: 'Approved', deny: 'Denied', info: 'Awaiting Information' }[action];
  if (!to) throw new HttpError(400, 'Choose a decision.');
  if (to !== 'Approved' && !note) throw new HttpError(400, 'Add a message for the employee.');
  if (to === 'Denied' && q.protected && !req.body.protected_ok) throw new HttpError(400, 'This may be protected leave. Confirm the reason is not staffing, scheduling conflicts or notice, or approve it.');
  db.transaction(() => {
    if (to === 'Awaiting Information') db.prepare('UPDATE timeoff_requests SET status = ?, updated_at = ? WHERE id = ?').run(to, nowIso(), q.id);
    else db.prepare('UPDATE timeoff_requests SET status = ?, decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ? WHERE id = ?').run(to, req.user.id, nowIso(), note, nowIso(), q.id);
    event(db, q.id, req.user.id, 'decision', { from: q.status, to, comment: note });
  })();
  audit.log(req, 'timeoff.decided', { entityType: 'timeoff_request', entityId: q.id, before: { status: q.status }, after: { status: to }, reason: note });
  svc.notify([q.user_id], { kind: 'timeoff', title: to === 'Awaiting Information' ? 'Your time-off request needs more information' : `Your time-off request was ${to.toLowerCase()}`, body: `${q.category} · ${span(q)}${note ? `. ${note}` : ''}`, link: `/time-off/${q.id}` });
  res.flash('ok', `Marked ${to}. The employee has been notified.`);
}));
r.post('/time-off/:id/note', perm('timeoff.review'), (req, res, next) => mutate(req, res, next, (q) => {
  if (!canReview(req, q)) throw new HttpError(403, 'You cannot review this request.');
  const note = str(req.body.note, 1000);
  if (!note) throw new HttpError(400, 'Write a note.');
  event(req.app.locals.db, q.id, req.user.id, 'private note', { comment: note, priv: 1 });
}));
r.post('/time-off/:id/reply', login, (req, res, next) => mutate(req, res, next, (q) => {
  const { db, svc } = req.app.locals;
  const c = str(req.body.comment, 1000);
  if (q.user_id !== req.user.id || q.status !== 'Awaiting Information' || !c) throw new HttpError(400, 'Write your reply.');
  db.prepare("UPDATE timeoff_requests SET status = 'Submitted', updated_at = ? WHERE id = ?").run(nowIso(), q.id);
  event(db, q.id, req.user.id, 'reply', { from: q.status, to: 'Submitted', comment: c });
  const last = db.prepare("SELECT actor_id FROM timeoff_events WHERE request_id = ? AND to_status = 'Awaiting Information' ORDER BY id DESC").get(q.id);
  if (last) svc.notify([last.actor_id], { kind: 'timeoff', title: `${displayName(req.user)} replied about time off`, body: c.slice(0, 200), link: `/time-off/${q.id}` });
}));
r.post('/time-off/:id/cancel', login, (req, res, next) => mutate(req, res, next, (q) => {
  const { db, svc, audit } = req.app.locals;
  if (q.user_id !== req.user.id || !(PENDING.includes(q.status) || (q.status === 'Approved' && q.start_date > pacificToday()))) throw new HttpError(400, 'This request can no longer be cancelled here. Contact your manager.');
  db.prepare("UPDATE timeoff_requests SET status = 'Cancelled', updated_at = ? WHERE id = ?").run(nowIso(), q.id);
  event(db, q.id, req.user.id, 'cancelled', { from: q.status, to: 'Cancelled', comment: str(req.body.comment, 300) || null });
  audit.log(req, 'timeoff.cancelled', { entityType: 'timeoff_request', entityId: q.id, before: { status: q.status } });
  if (q.decided_by) svc.notify([q.decided_by], { kind: 'timeoff', title: `${displayName(req.user)} cancelled approved time off`, body: span(q), link: `/time-off/${q.id}` });
}));

// ================= Management =================
r.get('/admin/time-off', perm('timeoff.review'), (req, res) => {
  const { db } = req.app.locals;
  const pending = db.prepare(`SELECT t.*, u.legal_name, u.preferred_name FROM timeoff_requests t JOIN users u ON u.id = t.user_id WHERE t.status IN ('Submitted','Awaiting Information') ORDER BY t.start_date`).all()
    .filter((q) => canReview(req, q));
  const m = monthGrid(db, monthOf(req.query.month), { scope: ops.scopeOf(db, req.user), detail: true, link: (t) => `/time-off/${t.id}` });
  const staff = db.prepare("SELECT id, legal_name, preferred_name, employee_number FROM users WHERE status = 'active' ORDER BY legal_name").all().filter((u) => ops.employeeInScope(db, req.user, u.id));
  res.page({
    title: 'Time-Off Requests', wide: true,
    body: html`<div class="page-head"><h1>Time-Off Requests</h1><div class="btn-row"><a class="btn" href="/reports/timeoff-requests">Reports</a></div></div>
    <section class="card"><h2>Waiting for a Decision</h2>${pending.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Request</th><th>Employee</th><th>Type</th><th>Dates</th><th>Status</th></tr></thead><tbody>
      ${pending.map((q) => html`<tr><td><a href="/time-off/${q.id}">${q.number}</a></td><td>${displayName(q)}</td><td>${q.category}${q.protected ? html` ${pill('Possibly protected', 'info')}` : ''}</td><td>${span(q)}</td><td>${tpill(q.status)}</td></tr>`)}</tbody></table></div>` : empty('Nothing waiting.')}</section>
    <section class="card"><div class="page-head"><h2>Absence Calendar: ${m.title}</h2><div class="btn-row"><a class="btn btn-sm" href="?month=${m.prev}">← Previous</a><a class="btn btn-sm" href="?month=${m.next}">Next →</a></div></div>
      <p class="small muted">Solid: approved. Outlined: waiting for a decision.</p>${m.grid}</section>
    <section class="card"><h2>Enter a Leave Balance</h2><p class="small muted">For reference only. Balances entered here are labelled as manually entered and are not official payroll records.</p>
      <form method="post" action="/admin/time-off/balances" class="grid-4">${csrfField(req)}
        ${field('Employee', html`<select name="user_id" required>${options(staff.map((u) => [u.id, `${displayName(u)}${empNo(u.employee_number, ' (', ')')}`]), null, { blank: 'Choose…' })}</select>`)}
        ${field('Category', html`<select name="category" required>${options(CATEGORIES, 'Sick leave')}</select>`)}
        ${field('Hours available', html`<input name="hours" inputmode="decimal" required maxlength="8">`)}${field('As of', html`<input type="date" name="as_of" required value="${pacificToday()}">`)}
        ${field('Note', html`<input name="note" maxlength="200">`)}<div><button class="btn">Save balance</button></div></form></section>`,
  });
});
r.post('/admin/time-off/balances', perm('timeoff.review'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const uid = Number(req.body.user_id); const hours = ops.num(req.body.hours, 10000);
  if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(uid) || !ops.employeeInScope(db, req.user, uid) || !CATEGORIES.includes(req.body.category) || hours === null || !isYmd(req.body.as_of)) return next(new HttpError(400, 'Choose the employee, category, hours and date.'));
  const id = db.prepare('INSERT INTO leave_balances (user_id, category, hours, as_of, note, entered_by, entered_at) VALUES (?,?,?,?,?,?,?)').run(uid, req.body.category, hours, req.body.as_of, str(req.body.note, 200) || null, req.user.id, nowIso()).lastInsertRowid;
  audit.log(req, 'timeoff.balance_entered', { entityType: 'user', entityId: uid, after: { entry: Number(id), category: req.body.category, hours, as_of: req.body.as_of } });
  res.flash('ok', 'Balance saved.');
  res.redirect('/admin/time-off');
});

module.exports = Object.assign(r, { CATEGORIES, STATUSES, PENDING, absences, canReview, span });
