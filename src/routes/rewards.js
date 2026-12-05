'use strict';
// BackBreakersNW Crew Rewards (spec Part Five §26) and the customer service recognition leaderboard (§27).
// Points live in their own ledger, separate from payroll. Nothing here penalizes reporting injuries or safety concerns,
// and nothing rewards speed over safety. Customer feedback is entered by hand with a source reference and verified by management.
const express = require('express');
const { rich, html, str, nowIso, fmtDate, fmtDateTime, displayName, isYmd, pacificToday, randomToken, toArray, HttpError } = require('../util');
const { empNo } = require('../util');
const { csrfField, options, field, empty, pill, confirmAttr, avatar, archivedSection } = require('../ui');
const ops = require('../ops');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const perm = (...p) => (req, res, next) => req.app.locals.auth.requirePerm(...p)(req, res, next);
const has = (req, p) => req.user.permissions.has(p);
const SOURCES = ['Google Business Profile', 'SmartMoving customer feedback', 'Direct customer compliment', 'Approved customer testimonial'];
const PERIODS = [['weekly', 'This week'], ['monthly', 'This month'], ['quarterly', 'This quarter'], ['annual', 'This year']];
const RD_TONE = { Requested: 'important', Approved: 'info', Fulfilled: 'ok', Declined: 'muted', Cancelled: 'muted' };
const SAFETY_NOTE = 'Crew Rewards never take points away for reporting an injury, incident or safety concern, and never reward rushing, skipping breaks or cutting safety corners.';
const PAYROLL_NOTE = 'Points and rewards are separate from payroll and are not wages. Some rewards, such as gift cards, may be taxable income; check with the company accountant.';
const REVIEW_NOTE = 'Never pressure customers, ask for a particular star rating, ask only happy customers, or offer anything in return for a review. Review requests must be neutral and voluntary.';
const money = (c) => (c === null || c === undefined ? '' : `$${(c / 100).toFixed(2)}`);
const cents = (v) => { const n = ops.num(v, 100000); return n === null ? null : Math.round(n * 100); };

const balance = (db, uid) => db.prepare('SELECT COALESCE(SUM(delta),0) b FROM points_ledger WHERE user_id = ?').get(uid).b;
const pendingPts = (db, uid) => db.prepare("SELECT COALESCE(SUM(points),0) p FROM redemptions WHERE user_id = ? AND status = 'Requested'").get(uid).p;
const categories = (db) => db.prepare("SELECT * FROM recognition_categories WHERE status = 'active' ORDER BY sort, name").all();
const activeStaff = (db) => db.prepare("SELECT id, legal_name, preferred_name, employee_number, photo_file_id FROM users WHERE status = 'active' ORDER BY legal_name").all();

function award(req, { userIds, category, points, reason, nominationId = null, feedbackId = null, share = false }) {
  const { db, svc, audit } = req.app.locals;
  const group = userIds.length > 1 ? randomToken(6) : null; const now = nowIso(); const ids = [];
  db.transaction(() => {
    for (const uid of userIds) {
      const id = Number(db.prepare('INSERT INTO recognitions (number, user_id, category, points, reason, awarded_by, awarded_at, nomination_id, feedback_id, group_ref) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(svc.nextNumber('recognitions', 'REC-', 5), uid, category, points, reason, req.user.id, now, nominationId, feedbackId, group).lastInsertRowid);
      if (points) db.prepare("INSERT INTO points_ledger (user_id, delta, kind, ref_type, ref_id, reason, by_id, at) VALUES (?,?, 'award', 'recognition', ?,?,?,?)").run(uid, points, id, category, req.user.id, now);
      ids.push(id);
    }
  })();
  ids.forEach((id, i) => audit.log(req, 'recognition.awarded', { entityType: 'recognition', entityId: id, after: { user: userIds[i], category, points } }));
  svc.notify(userIds, { kind: 'recognition', title: `You were recognized: ${category}${points ? ` (+${points} points)` : ''}`, body: reason.slice(0, 200), link: '/rewards' });
  if (share) {
    const ch = db.prepare("SELECT id FROM channels WHERE name = 'Employee Recognition' AND archived_at IS NULL").get();
    if (ch) {
      const names = db.prepare(`SELECT legal_name, preferred_name FROM users WHERE id IN (${userIds.map(() => '?').join(',')})`).all(...userIds).map(displayName).join(', ');
      db.prepare('INSERT INTO messages (channel_id, user_id, body, created_at) VALUES (?,?,?,?)').run(ch.id, req.user.id, `🎉 ${names}: ${category}. ${reason}`.slice(0, 4000), now);
    }
  }
  return ids;
}

// ---------- Leaderboard helpers ----------
function periodRange(kind, today = pacificToday(), back = 0) {
  const [y, m] = today.split('-').map(Number);
  if (kind === 'weekly') { const dow = (new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7; const start = ops.addDays(today, -dow - 7 * back); return [start, ops.addDays(start, 6), `Week of ${fmtDate(start)}`]; }
  if (kind === 'quarterly') { let q = Math.floor((m - 1) / 3) - back; let yy = y; while (q < 0) { q += 4; yy--; } const s = `${yy}-${String(q * 3 + 1).padStart(2, '0')}-01`; const e = ops.addDays(`${q === 3 ? yy + 1 : yy}-${String(q === 3 ? 1 : q * 3 + 4).padStart(2, '0')}-01`, -1); return [s, e, `Q${q + 1} ${yy}`]; }
  if (kind === 'annual') { const yy = y - back; return [`${yy}-01-01`, `${yy}-12-31`, String(yy)]; }
  let mm = m - back; let yy = y; while (mm < 1) { mm += 12; yy--; }
  const s = `${yy}-${String(mm).padStart(2, '0')}-01`; const e = ops.addDays(ops.addDays(s, 32).slice(0, 7) + '-01', -1);
  return [s, e, new Date(`${s}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })];
}
function standings(db, from, to, locIds = []) {
  const rows = db.prepare(`SELECT p.user_id, COUNT(*) n FROM feedback_people p JOIN customer_feedback f ON f.id = p.feedback_id AND f.status = 'Verified' AND f.received_date BETWEEN ? AND ?
    JOIN users u ON u.id = p.user_id GROUP BY p.user_id`).all(from, to);
  return rows.map((x) => {
    const u = db.prepare('SELECT id, legal_name, preferred_name, photo_file_id, primary_location_id FROM users WHERE id = ?').get(x.user_id);
    const jobs = db.prepare("SELECT COUNT(DISTINCT j.id) c FROM job_crew c JOIN jobs j ON j.id = c.job_id WHERE c.user_id = ? AND c.removed_at IS NULL AND j.status <> 'cancelled' AND j.job_date BETWEEN ? AND ?").get(x.user_id, from, to).c;
    return { ...u, n: x.n, jobs, rate: jobs ? Math.round((x.n / jobs) * 100) / 10 : null };
  }).filter((u) => !locIds.length || ops.userLocs(db, u.id).some((l) => locIds.includes(l))).sort((a, b) => b.n - a.n || (b.rate || 0) - (a.rate || 0) || a.legal_name.localeCompare(b.legal_name));
}
function crewTotals(db, from, to) {
  return db.prepare(`SELECT l.name, COUNT(DISTINCT f.id) n FROM customer_feedback f LEFT JOIN jobs j ON j.id = f.job_id JOIN locations l ON l.id = COALESCE(f.location_id, j.location_id)
    WHERE f.status = 'Verified' AND f.received_date BETWEEN ? AND ? GROUP BY l.id ORDER BY n DESC, l.name`).all(from, to);
}
const daysLeft = (to) => Math.max(0, Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${pacificToday()}T12:00:00Z`)) / 864e5) + 1);

// ================= Employee =================
r.get('/rewards', login, (req, res) => {
  const { db } = req.app.locals;
  const uid = req.user.id; const bal = balance(db, uid); const pend = pendingPts(db, uid);
  const recs = db.prepare('SELECT r.*, a.legal_name a_legal_name, a.preferred_name a_preferred_name FROM recognitions r JOIN users a ON a.id = r.awarded_by WHERE r.user_id = ? ORDER BY r.id DESC LIMIT 50').all(uid);
  const badges = db.prepare("SELECT b.*, w.awarded_at, w.reason FROM badges b LEFT JOIN badge_awards w ON w.badge_id = b.id AND w.user_id = ? WHERE b.status = 'active' OR w.id IS NOT NULL ORDER BY w.awarded_at IS NULL, b.sort").all(uid);
  const catalog = db.prepare("SELECT * FROM rewards WHERE status = 'active' ORDER BY points, name").all();
  const reds = db.prepare('SELECT * FROM redemptions WHERE user_id = ? ORDER BY id DESC LIMIT 30').all(uid);
  const ledger = db.prepare('SELECT * FROM points_ledger WHERE user_id = ? ORDER BY id DESC LIMIT 30').all(uid);
  res.page({
    title: 'Crew Rewards',
    body: html`<div class="page-head"><div><div class="muted small">BackBreakersNW</div><h1>Crew Rewards</h1></div><div class="btn-row"><a class="btn" href="/rewards/nominate">Nominate a coworker</a><a class="btn" href="/recognition">Customer service leaderboard</a></div></div>
    <section class="tiles"><div class="tile"><div class="tile-v">${bal}</div><div class="tile-l">Points available${pend ? ` (${pend} on hold for requests)` : ''}</div></div>
      <div class="tile"><div class="tile-v">${recs.length}</div><div class="tile-l">Recognitions</div></div><div class="tile"><div class="tile-v">${badges.filter((b) => b.awarded_at).length}</div><div class="tile-l">Badges earned</div></div></section>
    <section class="card"><h2>My Badges</h2><div class="badge-grid">${badges.map((b) => html`<div class="badge-tile ${b.awarded_at ? 'earned' : ''}" title="${b.description || ''}"><span class="badge-medal">${b.name.split(' ').map((w) => w[0]).join('').slice(0, 3)}</span><b>${b.name}</b><span class="small muted">${b.awarded_at ? `Earned ${fmtDate(b.awarded_at)}` : 'Not yet'}</span></div>`)}</div></section>
    <section class="card"><h2>Rewards Catalog</h2>${catalog.length ? html`<div class="reward-grid">${catalog.map((x) => html`<div class="reward">${x.photo_file_id ? html`<img src="/files/${x.photo_file_id}" alt="" loading="lazy">` : ''}<b>${x.name}</b><span class="small muted">${x.description || ''}</span>
        <span><b>${x.points}</b> points${x.quantity !== null ? html` · ${x.quantity} left` : ''}</span>${x.requirements ? html`<span class="small muted">${x.requirements}</span>` : ''}
        <form method="post" action="/rewards/redeem/${x.id}" class="stack-sm">${csrfField(req)}<input type="hidden" name="client_token" value="${randomToken(18)}"><input name="note" maxlength="200" placeholder="Size, color or note (optional)" aria-label="Note">
          <button class="btn btn-sm btn-primary" ${bal - pend < x.points || x.quantity === 0 ? 'disabled' : ''} ${confirmAttr(`Request ${x.name} for ${x.points} points?`)}>Request this reward</button></form></div>`)}</div>` : empty('The rewards catalog is being set up.')}</section>
    ${reds.length ? html`<section class="card"><h2>My Reward Requests</h2><ul class="list">${reds.map((d) => html`<li><b>${d.reward_name}</b> · ${d.points} points · ${fmtDate(d.requested_at)} ${pill(d.status, RD_TONE[d.status])}${d.decision_note ? html` <span class="small muted">${d.decision_note}</span>` : ''}
      ${d.status === 'Requested' ? html`<form method="post" action="/rewards/redemptions/${d.id}/cancel" class="inline">${csrfField(req)}<button class="btn btn-sm btn-quiet">Cancel</button></form>` : ''}</li>`)}</ul></section>` : ''}
    <section class="card"><h2>My Recognition</h2>${recs.length ? html`<ul class="timeline">${recs.map((x) => html`<li><span class="muted small">${fmtDate(x.awarded_at)} · from ${displayName({ legal_name: x.a_legal_name, preferred_name: x.a_preferred_name })}</span><div><b>${x.category}</b>${x.points ? ` · +${x.points}` : ''}<div>${x.reason}</div></div></li>`)}</ul>` : empty('No recognition yet. Keep it up!')}</section>
    ${ledger.length ? html`<section class="card"><h2>Points History</h2><table class="tbl small"><tbody>${ledger.map((l) => html`<tr><td>${fmtDate(l.at)}</td><td>${l.kind}</td><td>${l.reason || ''}</td><td class="num">${l.delta > 0 ? `+${l.delta}` : l.delta}</td></tr>`)}</tbody></table></section>` : ''}
    <p class="small muted">${SAFETY_NOTE} ${PAYROLL_NOTE}</p>`,
  });
});

r.post('/rewards/redeem/:rid', login, (req, res, next) => {
  const { db, svc, audit } = req.app.locals;
  const x = db.prepare("SELECT * FROM rewards WHERE id = ? AND status = 'active'").get(Number(req.params.rid));
  if (!x) return next(new HttpError(404, 'That reward is not available.'));
  const token = str(req.body.client_token, 40) || null;
  if (token && db.prepare('SELECT 1 FROM redemptions WHERE client_token = ?').get(token)) return res.redirect('/rewards');
  if (x.quantity === 0) return next(new HttpError(400, 'That reward is out of stock.'));
  if (balance(db, req.user.id) - pendingPts(db, req.user.id) < x.points) return next(new HttpError(400, 'You don’t have enough points for that reward yet.'));
  const id = Number(db.prepare('INSERT INTO redemptions (number, user_id, reward_id, reward_name, points, note, requested_at, client_token) VALUES (?,?,?,?,?,?,?,?)').run(svc.nextNumber('redemptions', 'RDM-'), req.user.id, x.id, x.name, x.points, str(req.body.note, 200) || null, nowIso(), token).lastInsertRowid);
  audit.log(req, 'reward.requested', { entityType: 'redemption', entityId: id, after: { reward: x.name, points: x.points } });
  svc.notify(svc.usersWithPermission('rewards.manage').filter((u) => u !== req.user.id), { kind: 'rewards', title: `Reward request from ${displayName(req.user)}`, body: `${x.name} · ${x.points} points`, link: '/admin/rewards' });
  res.flash('ok', 'Request sent. Your points are held until management decides.');
  res.redirect('/rewards');
});
r.post('/rewards/redemptions/:id/cancel', login, (req, res, next) => {
  const { db, audit } = req.app.locals;
  const d = db.prepare("SELECT * FROM redemptions WHERE id = ? AND user_id = ? AND status = 'Requested'").get(Number(req.params.id), req.user.id);
  if (!d) return next(new HttpError(400, 'This request can no longer be cancelled.'));
  db.prepare("UPDATE redemptions SET status = 'Cancelled', decided_at = ? WHERE id = ?").run(nowIso(), d.id);
  audit.log(req, 'reward.cancelled', { entityType: 'redemption', entityId: d.id });
  res.redirect('/rewards');
});

r.get('/rewards/nominate', login, (req, res) => {
  const { db } = req.app.locals;
  const people = activeStaff(db).filter((u) => u.id !== req.user.id);
  const mine = db.prepare('SELECT n.*, u.legal_name, u.preferred_name FROM nominations n JOIN users u ON u.id = n.nominee_id WHERE n.nominator_id = ? ORDER BY n.id DESC LIMIT 20').all(req.user.id);
  res.page({
    title: 'Nominate a Coworker',
    body: html`<p><a href="/rewards">← Crew Rewards</a></p><h1>Nominate a Coworker</h1><p class="muted">Tell management about something great a coworker did. Management reviews every nomination.</p>
    <form method="post" action="/rewards/nominate" class="card stack">${csrfField(req)}<input type="hidden" name="client_token" value="${randomToken(18)}">
      ${field('Who', html`<select name="nominee_id" required>${options(people.map((u) => [u.id, displayName(u)]), null, { blank: 'Choose…' })}</select>`)}
      ${field('For', html`<select name="category" required>${options(categories(db).map((c) => c.name), null, { blank: 'Choose…' })}</select>`)}
      ${field('What happened', html`<textarea name="reason" rows="4" required maxlength="1000"></textarea>`)}
      <div><button class="btn btn-primary" data-once>Send nomination</button></div></form>
    ${mine.length ? html`<section class="card"><h2>My Nominations</h2><ul class="list">${mine.map((n) => html`<li>${displayName(n)} · ${n.category} · ${fmtDate(n.created_at)} ${pill(n.status, n.status === 'Approved' ? 'ok' : n.status === 'Declined' ? 'muted' : 'important')}</li>`)}</ul></section>` : ''}`,
  });
});
r.post('/rewards/nominate', login, (req, res, next) => {
  const { db, svc, audit } = req.app.locals;
  const token = str(req.body.client_token, 40) || null;
  if (token && db.prepare('SELECT 1 FROM nominations WHERE client_token = ?').get(token)) return res.redirect('/rewards/nominate');
  const nominee = db.prepare("SELECT id FROM users WHERE id = ? AND status = 'active'").get(Number(req.body.nominee_id));
  const cat = categories(db).find((c) => c.name === req.body.category); const reason = str(req.body.reason, 1000);
  if (!nominee || nominee.id === req.user.id || !cat || !reason) return next(new HttpError(400, 'Choose a coworker and category, and say what they did.'));
  const id = Number(db.prepare('INSERT INTO nominations (number, nominee_id, nominator_id, category, reason, client_token, created_at) VALUES (?,?,?,?,?,?,?)').run(svc.nextNumber('nominations', 'NOM-'), nominee.id, req.user.id, cat.name, reason, token, nowIso()).lastInsertRowid);
  audit.log(req, 'nomination.submitted', { entityType: 'nomination', entityId: id, after: { nominee: nominee.id, category: cat.name } });
  svc.notify(svc.usersWithPermission('rewards.manage').filter((u) => u !== req.user.id), { kind: 'rewards', title: `New Crew Rewards nomination from ${displayName(req.user)}`, body: cat.name, link: '/admin/rewards' });
  res.flash('ok', 'Thanks! Your nomination was sent to management.');
  res.redirect('/rewards/nominate');
});

// ================= Leaderboard =================
r.get('/recognition', login, (req, res) => {
  const { db, settings } = req.app.locals;
  const kind = PERIODS.some(([k]) => k === req.query.period) ? req.query.period : (settings().recognition_period || 'monthly');
  const [from, to, label] = periodRange(kind);
  const board = standings(db, from, to);
  const crews = crewTotals(db, from, to);
  const recent = db.prepare("SELECT f.* FROM customer_feedback f WHERE f.status = 'Verified' ORDER BY f.received_date DESC, f.id DESC LIMIT 8").all()
    .map((f) => ({ ...f, people: db.prepare('SELECT u.legal_name, u.preferred_name FROM feedback_people p JOIN users u ON u.id = p.user_id WHERE p.feedback_id = ?').all(f.id) }));
  const history = [1, 2, 3, 4, 5, 6].map((b) => { const [f, t, l] = periodRange(kind, pacificToday(), b); const s = standings(db, f, t); return { l, top: s.filter((x) => x.n === (s[0] || {}).n).slice(0, 3), n: (s[0] || {}).n || 0 }; }).filter((h) => h.n);
  const comps = db.prepare("SELECT * FROM competitions WHERE status = 'active' AND end_date >= ? ORDER BY end_date").all(pacificToday());
  const closed = db.prepare("SELECT * FROM competitions WHERE status = 'closed' ORDER BY end_date DESC LIMIT 6").all();
  res.page({
    title: 'Customer Service Leaderboard',
    body: html`<div class="page-head"><div><div class="muted small">Crew Rewards</div><h1>Customer Service Leaderboard</h1></div><div class="btn-row">${PERIODS.map(([k, l]) => html`<a class="btn btn-sm ${k === kind ? 'btn-primary' : ''}" href="?period=${k}">${l}</a>`)}</div></div>
    <section class="card leader-hero"><div><div class="muted small">${label}</div><div class="hero-n">${daysLeft(to)}</div><div class="small">day${daysLeft(to) === 1 ? '' : 's'} left in this period</div></div>
      <div><div class="hero-n">${board.reduce((a, x) => a + x.n, 0)}</div><div class="small">verified compliments for employees</div></div></section>
    <div class="cols"><section class="card"><h2>Employees</h2>${board.length ? html`<ol class="leader">${board.slice(0, 15).map((u, i) => html`<li class="${i < 3 ? `top top${i + 1}` : ''}">${avatar(u, 36)}<span><b>${displayName(u)}</b><span class="small muted">${u.jobs ? `${u.jobs} job${u.jobs === 1 ? '' : 's'} worked · ${u.rate} per 10 jobs` : 'No scheduled jobs recorded'}</span></span><b class="leader-n">${u.n}</b></li>`)}</ol>` : empty('No verified compliments yet this period.')}
        <p class="small muted">Counts only verified customer compliments. Jobs worked are shown so people with fewer customer-facing jobs are compared fairly.</p></section>
      <section class="card"><h2>Crews</h2>${crews.length ? html`<ul class="bars">${crews.map((c) => html`<li><span>${c.name}</span><b>${c.n}</b></li>`)}</ul>` : empty('No verified compliments yet this period.')}
        ${comps.length ? html`<h2>Competitions</h2>${comps.map((c) => { const locs = JSON.parse(c.locations_json || '[]'); const s = standings(db, c.start_date, c.end_date, locs).slice(0, 5); return html`<div class="box"><b>${c.name}</b> <span class="small muted">${fmtDate(c.start_date)} – ${fmtDate(c.end_date)} · ${daysLeft(c.end_date)} days left</span>
          ${c.criteria ? html`<div class="small">${c.criteria}</div>` : ''}${c.rewards_text ? html`<div class="small">Rewards: ${c.rewards_text}</div>` : ''}${s.length ? html`<ol class="small">${s.map((u) => html`<li>${displayName(u)}: ${u.n}</li>`)}</ol>` : html`<p class="small muted">No verified compliments yet.</p>`}</div>`; })}` : ''}</section></div>
    <section class="card"><h2>Recent Customer Feedback</h2>${recent.length ? html`<div class="stack-sm">${recent.map((f) => html`<blockquote class="quote">“${f.excerpt}”<footer class="small muted">${f.customer_label || 'A customer'} · ${f.source} · ${fmtDate(f.received_date)}${f.people.length ? ` · ${f.people.map(displayName).join(', ')}` : ''} · ${f.entry_method}</footer></blockquote>`)}</div>` : empty('No verified feedback yet.')}</section>
    <section class="card"><h2>Past Winners</h2>${closed.length ? html`<ul class="plain">${closed.map((c) => html`<li><b>${c.name}</b> (${fmtDate(c.start_date)} – ${fmtDate(c.end_date)}): ${c.winners_text || 'Results recorded'}</li>`)}</ul>` : ''}
      ${history.length ? html`<ul class="plain small">${history.map((h) => html`<li>${h.l}: most verified compliments: ${h.top.map(displayName).join(', ')} (${h.n})</li>`)}</ul>` : ''}${!closed.length && !history.length ? empty('No past periods yet.') : ''}</section>
    <p class="small muted">${REVIEW_NOTE}</p>`,
  });
});

// ================= Management =================
r.get('/admin/rewards', perm('rewards.manage'), (req, res) => {
  const { db } = req.app.locals;
  const staff = activeStaff(db).filter((u) => u.id !== req.user.id);
  const cats = categories(db);
  const noms = db.prepare("SELECT n.*, u.legal_name, u.preferred_name, b.legal_name b_legal_name, b.preferred_name b_preferred_name FROM nominations n JOIN users u ON u.id = n.nominee_id JOIN users b ON b.id = n.nominator_id WHERE n.status = 'Submitted' ORDER BY n.id").all();
  const reds = db.prepare("SELECT d.*, u.legal_name, u.preferred_name FROM redemptions d JOIN users u ON u.id = d.user_id WHERE d.status IN ('Requested','Approved') ORDER BY d.id").all();
  const recent = db.prepare('SELECT r.*, u.legal_name, u.preferred_name FROM recognitions r JOIN users u ON u.id = r.user_id ORDER BY r.id DESC LIMIT 15').all();
  const badges = db.prepare("SELECT * FROM badges WHERE status = 'active' ORDER BY sort").all();
  const pendingFb = db.prepare("SELECT COUNT(*) c FROM customer_feedback WHERE status = 'Pending verification'").get().c;
  res.page({
    title: 'Crew Rewards', wide: true,
    body: html`<div class="page-head"><h1>Crew Rewards</h1><div class="btn-row"><a class="btn" href="/admin/feedback">Customer feedback${pendingFb ? html` <span class="count">${pendingFb}</span>` : ''}</a><a class="btn" href="/admin/competitions">Competitions</a><a class="btn" href="/admin/rewards/catalog">Rewards catalog</a><a class="btn" href="/admin/rewards/settings">Categories and badges</a><a class="btn" href="/reports#rewards">Reports</a></div></div>
    <div class="notice info small">${SAFETY_NOTE} ${PAYROLL_NOTE}</div>
    <div class="cols"><section class="card"><h2>Recognize Someone</h2>
      <form method="post" action="/admin/rewards/award" enctype="multipart/form-data" class="stack">${csrfField(req)}
        ${field('Employees (choose several for a whole crew)', html`<select name="user_ids" multiple size="6" required>${options(staff.map((u) => [u.id, `${displayName(u)}${empNo(u.employee_number, ' (', ')')}`]))}</select>`)}
        <div class="grid-2">${field('Category', html`<select name="category" required>${options(cats.map((c) => [c.name, `${c.name} (${c.default_points} pts)`]), null, { blank: 'Choose…' })}</select>`)}
          ${field('Points (each)', html`<input type="number" name="points" min="0" max="1000" placeholder="Category default">`)}</div>
        ${field('Reason', html`<textarea name="reason" rows="3" required maxlength="1000"></textarea>`, 'Say what they did. This is shown to the employee.')}
        ${field('Supporting documents (optional)', html`<input type="file" name="files" multiple accept="image/*,application/pdf">`)}
        <label class="check"><input type="checkbox" name="share" value="1" checked> Share in the Employee Recognition channel</label>
        <div><button class="btn btn-primary">Award recognition</button></div></form></section>
    <div><section class="card"><h2>Nominations ${noms.length ? html`<span class="count">${noms.length}</span>` : ''}</h2>${noms.length ? noms.map((n) => html`<div class="box"><b>${displayName(n)}</b> · ${n.category}<div class="small muted">Nominated by ${displayName({ legal_name: n.b_legal_name, preferred_name: n.b_preferred_name })} · ${fmtDate(n.created_at)}</div><div class="pre">${rich(n.reason)}</div>
        <form method="post" action="/admin/rewards/nominations/${n.id}/decide" class="row-form">${csrfField(req)}<input type="number" name="points" min="0" max="1000" placeholder="Points" aria-label="Points" style="width:7em"><input name="note" maxlength="300" placeholder="Note (required to decline)" aria-label="Note">
          <button class="btn btn-sm btn-primary" name="action" value="approve">Approve and recognize</button><button class="btn btn-sm" name="action" value="decline">Decline</button></form></div>`) : empty('No nominations waiting.')}</section>
      <section class="card"><h2>Reward Requests ${reds.length ? html`<span class="count">${reds.length}</span>` : ''}</h2>${reds.length ? reds.map((d) => html`<div class="box"><b>${displayName(d)}</b> · ${d.reward_name} · ${d.points} pts ${pill(d.status, RD_TONE[d.status])}${d.note ? html`<div class="small">${d.note}</div>` : ''}<div class="small muted">Balance: ${balance(db, d.user_id)} points</div>
        <form method="post" action="/admin/rewards/redemptions/${d.id}/decide" class="row-form">${csrfField(req)}${d.status === 'Approved' ? html`<input name="cost" inputmode="decimal" placeholder="Cost $" aria-label="Cost" style="width:7em">` : ''}<input name="note" maxlength="300" placeholder="Note" aria-label="Note">
          ${d.status === 'Requested' ? html`<button class="btn btn-sm btn-primary" name="action" value="approve">Approve</button>` : html`<button class="btn btn-sm btn-primary" name="action" value="fulfill">Mark given</button>`}<button class="btn btn-sm" name="action" value="decline">Decline${d.status === 'Approved' ? ' and refund' : ''}</button></form></div>`) : empty('No requests waiting.')}</section></div></div>
    <div class="cols"><section class="card"><h2>Award a Badge</h2><form method="post" action="/admin/rewards/badges/award" class="stack">${csrfField(req)}
        <div class="grid-2">${field('Employee', html`<select name="user_id" required>${options(staff.map((u) => [u.id, displayName(u)]), null, { blank: 'Choose…' })}</select>`)}${field('Badge', html`<select name="badge_id" required>${options(badges.map((b) => [b.id, b.name]))}</select>`)}</div>
        ${field('Reason', html`<input name="reason" required maxlength="300">`)}<div><button class="btn">Award badge</button></div></form></section>
      <section class="card"><h2>Adjust Points</h2><p class="small muted">For corrections only. Every adjustment needs a reason and is permanent in the history. Never take points away for reporting an injury or safety concern.</p>
        <form method="post" action="/admin/rewards/adjust" class="stack">${csrfField(req)}<div class="grid-2">${field('Employee', html`<select name="user_id" required>${options(staff.map((u) => [u.id, displayName(u)]), null, { blank: 'Choose…' })}</select>`)}${field('Points (+ or −)', html`<input type="number" name="delta" required min="-1000" max="1000">`)}</div>
        ${field('Reason', html`<input name="reason" required maxlength="300">`)}<div><button class="btn" ${confirmAttr('Record this points adjustment?')}>Record adjustment</button></div></form></section></div>
    <section class="card"><h2>Recent Recognition</h2>${recent.length ? html`<ul class="plain">${recent.map((x) => html`<li>${fmtDate(x.awarded_at)} · <b>${displayName(x)}</b> · ${x.category}${x.points ? ` · +${x.points}` : ''} · <span class="muted">${x.reason.slice(0, 120)}</span></li>`)}</ul>` : empty('None yet.')}</section>`,
  });
});
r.post('/admin/rewards/award', perm('rewards.manage'), (req, res, next) => {
  const { db, saveUploads } = req.app.locals;
  const ids = [...new Set(toArray(req.body.user_ids).map(Number))].filter((x) => x !== req.user.id && db.prepare("SELECT 1 FROM users WHERE id = ? AND status = 'active'").get(x));
  const cat = categories(db).find((c) => c.name === req.body.category); const reason = str(req.body.reason, 1000);
  if (!ids.length || !cat || !reason) return next(new HttpError(400, 'Choose employees (not yourself), a category and a reason.'));
  const p = req.body.points === '' || req.body.points === undefined ? cat.default_points : parseInt(req.body.points, 10);
  if (!Number.isInteger(p) || p < 0 || p > 1000) return next(new HttpError(400, 'Points must be between 0 and 1000.'));
  const recIds = award(req, { userIds: ids, category: cat.name, points: p, reason, share: !!req.body.share });
  if ((req.files || []).length) saveUploads(req, 'recognition_doc', 'recognition', recIds[0]);
  res.flash('ok', `Recognition awarded to ${ids.length} employee${ids.length > 1 ? 's' : ''}.`);
  res.redirect('/admin/rewards');
});
r.post('/admin/rewards/nominations/:id/decide', perm('rewards.manage'), (req, res, next) => {
  const { db, svc, audit } = req.app.locals;
  const n = db.prepare("SELECT * FROM nominations WHERE id = ? AND status = 'Submitted'").get(Number(req.params.id));
  if (!n) return next(new HttpError(404, 'Nomination not found.'));
  if (n.nominee_id === req.user.id) return next(new HttpError(403, 'Someone else must decide a nomination about you.'));
  const note = str(req.body.note, 300) || null;
  if (req.body.action === 'decline') {
    if (!note) return next(new HttpError(400, 'Add a short note when declining.'));
    db.prepare("UPDATE nominations SET status = 'Declined', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?").run(req.user.id, nowIso(), note, n.id);
    svc.notify([n.nominator_id], { kind: 'rewards', title: 'Your nomination was reviewed', body: note, link: '/rewards/nominate' });
  } else {
    const cat = db.prepare('SELECT * FROM recognition_categories WHERE name = ?').get(n.category);
    const p = req.body.points === '' || req.body.points === undefined ? (cat ? cat.default_points : 0) : parseInt(req.body.points, 10);
    if (!Number.isInteger(p) || p < 0 || p > 1000) return next(new HttpError(400, 'Points must be between 0 and 1000.'));
    const [rid] = award(req, { userIds: [n.nominee_id], category: n.category, points: p, reason: `Nominated by a coworker: ${n.reason}`, nominationId: n.id });
    db.prepare("UPDATE nominations SET status = 'Approved', decided_by = ?, decided_at = ?, decision_note = ?, recognition_id = ? WHERE id = ?").run(req.user.id, nowIso(), note, rid, n.id);
    svc.notify([n.nominator_id], { kind: 'rewards', title: 'Your nomination was approved. Thank you!', link: '/rewards/nominate' });
  }
  audit.log(req, 'nomination.decided', { entityType: 'nomination', entityId: n.id, after: { action: req.body.action === 'decline' ? 'declined' : 'approved' }, reason: note });
  res.redirect('/admin/rewards');
});
r.post('/admin/rewards/redemptions/:id/decide', perm('rewards.manage'), (req, res, next) => {
  const { db, svc, audit } = req.app.locals;
  const d = db.prepare("SELECT * FROM redemptions WHERE id = ? AND status IN ('Requested','Approved')").get(Number(req.params.id));
  if (!d) return next(new HttpError(404, 'Request not found.'));
  if (d.user_id === req.user.id) return next(new HttpError(403, 'Someone else must decide your own reward request.'));
  const note = str(req.body.note, 300) || null; const now = nowIso(); const a = req.body.action;
  let to;
  db.transaction(() => {
    if (a === 'approve' && d.status === 'Requested') {
      if (balance(db, d.user_id) < d.points) throw new HttpError(400, 'The employee no longer has enough points.');
      const rw = db.prepare('SELECT quantity FROM rewards WHERE id = ?').get(d.reward_id);
      if (rw && rw.quantity === 0) throw new HttpError(400, 'That reward is out of stock. Decline the request or add stock.');
      if (rw && rw.quantity !== null) db.prepare('UPDATE rewards SET quantity = quantity - 1, updated_at = ? WHERE id = ?').run(now, d.reward_id);
      db.prepare("INSERT INTO points_ledger (user_id, delta, kind, ref_type, ref_id, reason, by_id, at) VALUES (?,?, 'redemption', 'redemption', ?,?,?,?)").run(d.user_id, -d.points, d.id, d.reward_name, req.user.id, now);
      db.prepare("UPDATE redemptions SET status = 'Approved', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?").run(req.user.id, now, note, d.id); to = 'Approved';
    } else if (a === 'fulfill' && d.status === 'Approved') {
      db.prepare("UPDATE redemptions SET status = 'Fulfilled', fulfilled_by = ?, fulfilled_at = ?, cost_cents = ?, decision_note = COALESCE(?, decision_note) WHERE id = ?").run(req.user.id, now, cents(req.body.cost), note, d.id); to = 'Fulfilled';
    } else if (a === 'decline') {
      if (!note) throw new HttpError(400, 'Add a short note when declining.');
      if (d.status === 'Approved') {
        db.prepare("INSERT INTO points_ledger (user_id, delta, kind, ref_type, ref_id, reason, by_id, at) VALUES (?,?, 'refund', 'redemption', ?,?,?,?)").run(d.user_id, d.points, d.id, `Refund: ${d.reward_name}`, req.user.id, now);
        db.prepare('UPDATE rewards SET quantity = quantity + 1, updated_at = ? WHERE id = ? AND quantity IS NOT NULL').run(now, d.reward_id);
      }
      db.prepare("UPDATE redemptions SET status = 'Declined', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?").run(req.user.id, now, note, d.id); to = 'Declined';
    } else throw new HttpError(400, 'Choose an action.');
  })();
  audit.log(req, 'reward.decided', { entityType: 'redemption', entityId: d.id, before: { status: d.status }, after: { status: to }, reason: note });
  svc.notify([d.user_id], { kind: 'rewards', title: `Reward request ${to.toLowerCase()}: ${d.reward_name}`, body: note, link: '/rewards' });
  res.redirect('/admin/rewards');
});
r.post('/admin/rewards/badges/award', perm('rewards.manage'), (req, res, next) => {
  const { db, svc, audit } = req.app.locals;
  const uid = Number(req.body.user_id); const b = db.prepare("SELECT * FROM badges WHERE id = ? AND status = 'active'").get(Number(req.body.badge_id)); const reason = str(req.body.reason, 300);
  if (!b || !reason || uid === req.user.id || !db.prepare("SELECT 1 FROM users WHERE id = ? AND status = 'active'").get(uid)) return next(new HttpError(400, 'Choose an employee (not yourself), a badge and a reason.'));
  if (db.prepare('SELECT 1 FROM badge_awards WHERE badge_id = ? AND user_id = ?').get(b.id, uid)) return next(new HttpError(400, 'They already have this badge.'));
  const id = db.prepare('INSERT INTO badge_awards (badge_id, user_id, reason, awarded_by, awarded_at) VALUES (?,?,?,?,?)').run(b.id, uid, reason, req.user.id, nowIso()).lastInsertRowid;
  audit.log(req, 'badge.awarded', { entityType: 'badge_award', entityId: Number(id), after: { badge: b.name, user: uid } });
  svc.notify([uid], { kind: 'recognition', title: `You earned the ${b.name} badge!`, body: reason, link: '/rewards' });
  res.flash('ok', 'Badge awarded.');
  res.redirect('/admin/rewards');
});
r.post('/admin/rewards/adjust', perm('rewards.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const uid = Number(req.body.user_id); const delta = parseInt(req.body.delta, 10); const reason = str(req.body.reason, 300);
  if (!uid || uid === req.user.id || !Number.isInteger(delta) || !delta || Math.abs(delta) > 1000 || !reason) return next(new HttpError(400, 'Choose an employee (not yourself), a non-zero amount and a reason.'));
  if (balance(db, uid) + delta < 0) return next(new HttpError(400, 'An adjustment can’t make the balance negative.'));
  const id = db.prepare("INSERT INTO points_ledger (user_id, delta, kind, reason, by_id, at) VALUES (?,?, 'adjustment', ?,?,?)").run(uid, delta, reason, req.user.id, nowIso()).lastInsertRowid;
  audit.log(req, 'points.adjusted', { entityType: 'user', entityId: uid, after: { entry: Number(id), delta }, reason });
  res.flash('ok', 'Adjustment recorded.');
  res.redirect('/admin/rewards');
});

// ---------- Catalog ----------
r.get('/admin/rewards/catalog', perm('rewards.manage'), (req, res) => {
  const { db } = req.app.locals;
  const items = db.prepare("SELECT * FROM rewards ORDER BY status = 'archived', points").all();
  const form = (x = {}) => html`<div class="grid-3">${field('Name', html`<input name="name" required maxlength="100" value="${x.name || ''}">`)}${field('Points', html`<input type="number" name="points" required min="1" max="100000" value="${x.points || ''}">`)}
      ${field('Cost to company ($, for the expense report)', html`<input name="cost" inputmode="decimal" value="${x.cost_cents !== null && x.cost_cents !== undefined ? (x.cost_cents / 100).toFixed(2) : ''}">`)}
      ${field('Description', html`<input name="description" maxlength="300" value="${x.description || ''}">`)}${field('How many available (blank = no limit)', html`<input type="number" name="quantity" min="0" value="${x.quantity ?? ''}">`)}
      ${field('Requirements', html`<input name="requirements" maxlength="200" value="${x.requirements || ''}" placeholder="e.g. after 90 days employment">`)}
      ${field('Photo', html`<input type="file" name="files" accept="image/*">`)}${x.id ? field('Status', html`<select name="status">${options([['active', 'Available'], ['unavailable', 'Temporarily unavailable'], ['archived', 'Removed from catalog']], x.status)}</select>`) : ''}</div>`;
  res.page({
    title: 'Rewards Catalog', wide: true,
    body: html`<p><a href="/admin/rewards">← Crew Rewards</a></p><h1>Rewards Catalog</h1><p class="muted small">Ideas: company apparel, BackBreakersNW merchandise, gift cards, meals, approved experiences. ${PAYROLL_NOTE}</p>
    <section class="card"><h2>Add a Reward</h2><form method="post" action="/admin/rewards/catalog" enctype="multipart/form-data" class="stack">${csrfField(req)}${form()}<div><button class="btn btn-primary">Add reward</button></div></form></section>
    ${items.filter((x) => x.status !== 'archived').map((x) => html`<section class="card"><form method="post" action="/admin/rewards/catalog/${x.id}" enctype="multipart/form-data" class="stack">${csrfField(req)}${x.photo_file_id ? html`<img class="thumb" src="/files/${x.photo_file_id}" alt="">` : ''}${form(x)}<div><button class="btn">Save</button></div></form></section>`)}
      ${archivedSection(req, items.filter((x) => x.status === 'archived').length, html`${items.filter((x) => x.status === 'archived').map((x) => html`<section class="card"><form method="post" action="/admin/rewards/catalog/${x.id}" enctype="multipart/form-data" class="stack">${csrfField(req)}${x.photo_file_id ? html`<img class="thumb" src="/files/${x.photo_file_id}" alt="">` : ''}${form(x)}<div><button class="btn">Save</button></div></form></section>`)}`, 'Removed from Catalog')}`,
  });
});
function readReward(req) {
  const b = req.body; const name = str(b.name, 100); const points = parseInt(b.points, 10);
  if (!name || !Number.isInteger(points) || points < 1) throw new HttpError(400, 'Give the reward a name and a point value.');
  const q = b.quantity === '' || b.quantity === undefined ? null : Math.max(0, parseInt(b.quantity, 10) || 0);
  return { name, points, cost_cents: cents(b.cost), description: str(b.description, 300) || null, quantity: q, requirements: str(b.requirements, 200) || null };
}
r.post('/admin/rewards/catalog', perm('rewards.manage'), (req, res, next) => {
  const { db, audit, saveUploads } = req.app.locals;
  let v; try { v = readReward(req); } catch (e) { return next(e); }
  const id = Number(db.prepare('INSERT INTO rewards (name, description, points, cost_cents, quantity, requirements, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run(v.name, v.description, v.points, v.cost_cents, v.quantity, v.requirements, req.user.id, nowIso(), nowIso()).lastInsertRowid);
  const [photo] = saveUploads(req, 'reward_photo', 'reward', id);
  if (photo) db.prepare('UPDATE rewards SET photo_file_id = ? WHERE id = ?').run(photo, id);
  audit.log(req, 'reward.created', { entityType: 'reward', entityId: id, after: v });
  res.redirect('/admin/rewards/catalog');
});
r.post('/admin/rewards/catalog/:id', perm('rewards.manage'), (req, res, next) => {
  const { db, audit, saveUploads } = req.app.locals;
  const x = db.prepare('SELECT * FROM rewards WHERE id = ?').get(Number(req.params.id));
  if (!x) return next(new HttpError(404, 'Reward not found.'));
  let v; try { v = readReward(req); } catch (e) { return next(e); }
  const status = ['active', 'unavailable', 'archived'].includes(req.body.status) ? req.body.status : x.status;
  const [photo] = saveUploads(req, 'reward_photo', 'reward', x.id);
  db.prepare('UPDATE rewards SET name = ?, description = ?, points = ?, cost_cents = ?, quantity = ?, requirements = ?, status = ?, photo_file_id = COALESCE(?, photo_file_id), updated_at = ? WHERE id = ?').run(v.name, v.description, v.points, v.cost_cents, v.quantity, v.requirements, status, photo || null, nowIso(), x.id);
  audit.log(req, 'reward.updated', { entityType: 'reward', entityId: x.id, before: { name: x.name, points: x.points, status: x.status }, after: { ...v, status } });
  res.redirect('/admin/rewards/catalog');
});

// ---------- Categories and badges ----------
r.get('/admin/rewards/settings', perm('rewards.manage'), (req, res) => {
  const { db, settings } = req.app.locals;
  const cats = db.prepare('SELECT * FROM recognition_categories ORDER BY status, sort, name').all();
  const badges = db.prepare('SELECT b.*, (SELECT COUNT(*) FROM badge_awards w WHERE w.badge_id = b.id) n FROM badges b ORDER BY b.status, b.sort').all();
  res.page({
    title: 'Categories and Badges',
    body: html`<p><a href="/admin/rewards">← Crew Rewards</a></p><h1>Recognition Categories and Badges</h1>
    <section class="card"><h2>Points by Category</h2><p class="small muted">Starting values only. Set them to what makes sense for your rewards budget.</p>
      ${cats.filter((c) => c.status !== 'archived').map((c) => html`<form method="post" action="/admin/rewards/categories/${c.id}" class="row-form">${csrfField(req)}<span style="min-width:14em">${c.name}${c.status === 'archived' ? ' (removed)' : ''}</span><input type="number" name="default_points" min="0" max="1000" value="${c.default_points}" aria-label="Points" style="width:7em">
        <label class="check"><input type="checkbox" name="safety" value="1" ${c.safety ? 'checked' : ''}> Safety</label><select name="status" aria-label="Status">${options([['active', 'In use'], ['archived', 'Removed']], c.status)}</select><button class="btn btn-sm">Save</button></form>`)}
      ${archivedSection(req, cats.filter((c) => c.status === 'archived').length, html`${cats.filter((c) => c.status === 'archived').map((c) => html`<form method="post" action="/admin/rewards/categories/${c.id}" class="row-form">${csrfField(req)}<span style="min-width:14em">${c.name}${c.status === 'archived' ? ' (removed)' : ''}</span><input type="number" name="default_points" min="0" max="1000" value="${c.default_points}" aria-label="Points" style="width:7em">
        <label class="check"><input type="checkbox" name="safety" value="1" ${c.safety ? 'checked' : ''}> Safety</label><select name="status" aria-label="Status">${options([['active', 'In use'], ['archived', 'Removed']], c.status)}</select><button class="btn btn-sm">Save</button></form>`)}`, 'Removed Categories')}
      <form method="post" action="/admin/rewards/categories" class="row-form">${csrfField(req)}<input name="name" required maxlength="80" placeholder="New category" aria-label="New category"><input type="number" name="default_points" min="0" max="1000" value="25" aria-label="Points" style="width:7em"><button class="btn btn-sm">Add</button></form></section>
    <section class="card"><h2>Leaderboard Period</h2><form method="post" action="/admin/rewards/period" class="row-form">${csrfField(req)}<select name="recognition_period" aria-label="Period">${options(PERIODS.map(([k, l]) => [k, l.replace('This ', '').replace(/^./, (m) => m.toUpperCase())]), settings().recognition_period)}</select><button class="btn btn-sm">Save</button></form></section>
    <section class="card"><h2>Badges</h2><ul class="plain">${badges.filter((b) => b.status !== 'archived').map((b) => html`<li><form method="post" action="/admin/rewards/badges/${b.id}" class="row-form">${csrfField(req)}<b style="min-width:14em">${b.name}</b><input name="description" maxlength="200" value="${b.description || ''}" placeholder="How to earn it" aria-label="Description"><span class="small muted">${b.n} awarded</span>
      <select name="status" aria-label="Status">${options([['active', 'In use'], ['archived', 'Retired']], b.status)}</select><button class="btn btn-sm">Save</button></form></li>`)}</ul>
      ${archivedSection(req, badges.filter((b) => b.status === 'archived').length, html`<ul class="plain">${badges.filter((b) => b.status === 'archived').map((b) => html`<li><form method="post" action="/admin/rewards/badges/${b.id}" class="row-form">${csrfField(req)}<b style="min-width:14em">${b.name}</b><input name="description" maxlength="200" value="${b.description || ''}" placeholder="How to earn it" aria-label="Description"><span class="small muted">${b.n} awarded</span>
      <select name="status" aria-label="Status">${options([['active', 'In use'], ['archived', 'Retired']], b.status)}</select><button class="btn btn-sm">Save</button></form></li>`)}</ul>`, 'Retired Badges')}
      <form method="post" action="/admin/rewards/badges" class="row-form">${csrfField(req)}<input name="name" required maxlength="60" placeholder="New badge" aria-label="New badge"><button class="btn btn-sm">Add badge</button></form></section>`,
  });
});
r.post('/admin/rewards/categories', perm('rewards.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals; const name = str(req.body.name, 80);
  if (!name) return next(new HttpError(400, 'Name the category.'));
  db.prepare('INSERT OR IGNORE INTO recognition_categories (name, default_points, sort) VALUES (?,?, 99)').run(name, Math.min(1000, Math.max(0, parseInt(req.body.default_points, 10) || 0)));
  audit.log(req, 'recognition.category_added', { entityType: 'recognition_category', after: { name } });
  res.redirect('/admin/rewards/settings');
});
r.post('/admin/rewards/categories/:id', perm('rewards.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const c = db.prepare('SELECT * FROM recognition_categories WHERE id = ?').get(Number(req.params.id));
  if (!c) return next(new HttpError(404, 'Not found.'));
  const pts = Math.min(1000, Math.max(0, parseInt(req.body.default_points, 10) || 0));
  db.prepare('UPDATE recognition_categories SET default_points = ?, safety = ?, status = ? WHERE id = ?').run(pts, req.body.safety ? 1 : 0, req.body.status === 'archived' ? 'archived' : 'active', c.id);
  audit.log(req, 'recognition.category_changed', { entityType: 'recognition_category', entityId: c.id, before: { points: c.default_points, status: c.status }, after: { points: pts, status: req.body.status } });
  res.redirect('/admin/rewards/settings');
});
r.post('/admin/rewards/period', perm('rewards.manage'), (req, res) => {
  const { db, audit } = req.app.locals;
  const v = PERIODS.some(([k]) => k === req.body.recognition_period) ? req.body.recognition_period : 'monthly';
  db.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('recognition_period', ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by").run(v, nowIso(), req.user.id);
  audit.log(req, 'settings.changed', { entityType: 'settings', after: { recognition_period: v } });
  res.redirect('/admin/rewards/settings');
});
r.post('/admin/rewards/badges', perm('rewards.manage'), (req, res, next) => {
  const { db } = req.app.locals; const name = str(req.body.name, 60);
  if (!name) return next(new HttpError(400, 'Name the badge.'));
  db.prepare('INSERT OR IGNORE INTO badges (name, sort) VALUES (?, 99)').run(name);
  res.redirect('/admin/rewards/settings');
});
r.post('/admin/rewards/badges/:id', perm('rewards.manage'), (req, res) => {
  const { db } = req.app.locals;
  db.prepare('UPDATE badges SET description = ?, status = ? WHERE id = ?').run(str(req.body.description, 200) || null, req.body.status === 'archived' ? 'archived' : 'active', Number(req.params.id));
  res.redirect('/admin/rewards/settings');
});

// ================= Customer feedback =================
r.get('/admin/feedback', perm('rewards.manage'), (req, res) => {
  const { db } = req.app.locals;
  const rows = db.prepare('SELECT f.*, j.number job_number, e.legal_name e_name, v.legal_name v_name FROM customer_feedback f LEFT JOIN jobs j ON j.id = f.job_id JOIN users e ON e.id = f.entered_by LEFT JOIN users v ON v.id = f.verified_by ORDER BY f.status <> \'Pending verification\', f.received_date DESC LIMIT 200').all()
    .map((f) => ({ ...f, people: db.prepare('SELECT u.id, u.legal_name, u.preferred_name FROM feedback_people p JOIN users u ON u.id = p.user_id WHERE p.feedback_id = ?').all(f.id) }));
  const staff = activeStaff(db);
  const jobs = db.prepare("SELECT id, number, job_date, job_type FROM jobs WHERE job_date >= ? ORDER BY job_date DESC LIMIT 200").all(ops.addDays(pacificToday(), -120));
  const locs = db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all();
  const cat = db.prepare("SELECT default_points FROM recognition_categories WHERE name = 'Positive customer feedback'").get();
  res.page({
    title: 'Customer Feedback', wide: true,
    body: html`<p><a href="/admin/rewards">← Crew Rewards</a></p><h1>Verified Customer Feedback</h1>
    <div class="notice info small">Until Google Business Profile and SmartMoving are connected, feedback is entered by hand with a link or reference to where it came from, and is labelled "Manually entered". Never create or reword reviews. ${REVIEW_NOTE}</div>
    <section class="card"><h2>Enter Feedback</h2><form method="post" action="/admin/feedback" class="stack">${csrfField(req)}
      <div class="grid-3">${field('Source', html`<select name="source" required>${options(SOURCES, null, { blank: 'Choose…' })}</select>`)}${field('Link or reference', html`<input name="source_ref" required maxlength="300" placeholder="Review link, SmartMoving job #, email date">`)}
        ${field('Date received', html`<input type="date" name="received_date" required max="${pacificToday()}" value="${pacificToday()}">`)}</div>
      ${field('What the customer said (copy exactly)', html`<textarea name="excerpt" rows="3" required maxlength="2000"></textarea>`)}
      <div class="grid-3">${field('Customer (first name or initials only)', html`<input name="customer_label" maxlength="60">`)}${field('Job (fills in the crew)', html`<select name="job_id">${options(jobs.map((j) => [j.id, `${j.number} · ${j.job_date} · ${j.job_type}`]), null, { blank: 'None' })}</select>`)}
        ${field('Location', html`<select name="location_id">${options(locs.map((l) => [l.id, l.name]), null, { blank: 'From the job' })}</select>`)}</div>
      ${field('Employees mentioned or on the crew', html`<select name="user_ids" multiple size="5">${options(staff.map((u) => [u.id, displayName(u)]))}</select>`, 'Leave empty to use the crew on the job.')}
      <div><button class="btn btn-primary">Save for verification</button></div></form></section>
    <section class="card"><h2>Feedback</h2>${rows.length ? html`<div class="stack-sm">${rows.map((f) => html`<div class="box"><div class="small muted">${f.number} · ${f.source} · ${fmtDate(f.received_date)} · ${f.entry_method}${f.job_number ? ` · job ${f.job_number}` : ''} · entered by ${f.e_name}</div>
      <blockquote class="quote">“${f.excerpt}”${f.customer_label ? html`<footer class="small muted">${f.customer_label}</footer>` : ''}</blockquote><div class="small">Reference: ${/^https?:\/\//.test(f.source_ref || '') ? html`<a href="${f.source_ref}" rel="noopener noreferrer" target="_blank">${f.source_ref}</a>` : f.source_ref}</div>
      <div class="small">Employees: ${f.people.length ? f.people.map(displayName).join(', ') : 'none'}</div>
      ${f.status === 'Pending verification' ? html`<form method="post" action="/admin/feedback/${f.id}/verify" class="row-form">${csrfField(req)}<input name="note" maxlength="300" placeholder="How you checked it" aria-label="Verification note">
        ${f.people.length ? html`<label class="check"><input type="checkbox" name="award" value="1"> Also recognize them (${cat ? cat.default_points : 0} pts each)</label>` : ''}
        <button class="btn btn-sm btn-primary" name="result" value="Verified">Verified</button><button class="btn btn-sm" name="result" value="Not verified">Couldn't verify</button></form>`
      : html`<div class="small">${pill(f.status, f.status === 'Verified' ? 'ok' : 'muted')} by ${f.v_name} ${fmtDateTime(f.verified_at)}${f.verification_note ? ` · ${f.verification_note}` : ''}</div>`}</div>`)}</div>` : empty('No feedback entered yet.')}</section>`,
  });
});
r.post('/admin/feedback', perm('rewards.manage'), (req, res, next) => {
  const { db, svc, audit } = req.app.locals;
  const b = req.body; const source = SOURCES.includes(b.source) ? b.source : null; const ref = str(b.source_ref, 300); const excerpt = str(b.excerpt, 2000);
  const date = isYmd(b.received_date) && b.received_date <= pacificToday() ? b.received_date : null;
  if (!source || !ref || !excerpt || !date) return next(new HttpError(400, 'Give the source, a link or reference, the date and the customer’s words.'));
  const job = Number(b.job_id) ? db.prepare('SELECT * FROM jobs WHERE id = ?').get(Number(b.job_id)) : null;
  let people = toArray(b.user_ids).map(Number).filter(Boolean);
  if (!people.length && job) people = db.prepare('SELECT DISTINCT user_id FROM job_crew WHERE job_id = ? AND removed_at IS NULL').all(job.id).map((x) => x.user_id);
  const loc = Number(b.location_id) || (job ? job.location_id : null);
  const id = Number(db.prepare('INSERT INTO customer_feedback (number, source, source_ref, received_date, customer_label, excerpt, job_id, location_id, entered_by, entered_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(svc.nextNumber('customer_feedback', 'FB-'), source, ref, date, str(b.customer_label, 60) || null, excerpt, job ? job.id : null, loc, req.user.id, nowIso()).lastInsertRowid);
  people.forEach((u) => db.prepare('INSERT OR IGNORE INTO feedback_people (feedback_id, user_id) VALUES (?,?)').run(id, u));
  audit.log(req, 'feedback.entered', { entityType: 'customer_feedback', entityId: id, after: { source, ref, people: people.length } });
  res.flash('ok', 'Saved. It counts on the leaderboard once verified.');
  res.redirect('/admin/feedback');
});
r.post('/admin/feedback/:id/verify', perm('rewards.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const f = db.prepare("SELECT * FROM customer_feedback WHERE id = ? AND status = 'Pending verification'").get(Number(req.params.id));
  const result = ['Verified', 'Not verified'].includes(req.body.result) ? req.body.result : null;
  if (!f || !result) return next(new HttpError(400, 'Choose a result.'));
  db.prepare('UPDATE customer_feedback SET status = ?, verified_by = ?, verified_at = ?, verification_note = ? WHERE id = ?').run(result, req.user.id, nowIso(), str(req.body.note, 300) || null, f.id);
  audit.log(req, 'feedback.verified', { entityType: 'customer_feedback', entityId: f.id, after: { result } });
  if (result === 'Verified' && req.body.award) {
    const people = db.prepare('SELECT user_id FROM feedback_people WHERE feedback_id = ?').all(f.id).map((x) => x.user_id).filter((x) => x !== req.user.id);
    const cat = db.prepare("SELECT * FROM recognition_categories WHERE name = 'Positive customer feedback'").get();
    if (people.length) award(req, { userIds: people, category: 'Positive customer feedback', points: cat ? cat.default_points : 0, reason: `Customer feedback (${f.source}, ${fmtDate(f.received_date)}): “${f.excerpt.slice(0, 300)}”`, feedbackId: f.id });
  }
  res.redirect('/admin/feedback');
});

// ================= Competitions =================
r.get('/admin/competitions', perm('rewards.manage'), (req, res) => {
  const { db } = req.app.locals;
  const comps = db.prepare('SELECT * FROM competitions ORDER BY status = \'active\' DESC, end_date DESC').all();
  const locs = db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all();
  res.page({
    title: 'Competitions', wide: true,
    body: html`<p><a href="/admin/rewards">← Crew Rewards</a></p><h1>Customer Service Competitions</h1>
    <div class="notice info small">Base competitions on verified compliments and fair criteria, not on getting a number of Google reviews. ${REVIEW_NOTE}</div>
    <section class="card"><h2>New Competition</h2><form method="post" action="/admin/competitions" class="stack">${csrfField(req)}
      <div class="grid-3">${field('Name', html`<input name="name" required maxlength="100">`)}${field('Starts', html`<input type="date" name="start_date" required>`)}${field('Ends', html`<input type="date" name="end_date" required>`)}</div>
      ${field('Who can take part', html`<input name="eligibility" maxlength="300" placeholder="e.g. all active crew members">`)}
      ${field('How winners are chosen', html`<input name="criteria" maxlength="300" placeholder="e.g. most verified compliments per 10 jobs worked">`)}
      ${field('Rewards', html`<input name="rewards_text" maxlength="300">`)}
      ${field('Locations (none = all)', html`<select name="locations" multiple size="3">${options(locs.map((l) => [l.id, l.name]))}</select>`)}
      <div><button class="btn btn-primary">Create</button></div></form></section>
    ${comps.map((c) => { const s = c.status === 'closed' ? JSON.parse(c.results_json || '[]') : standings(db, c.start_date, c.end_date, JSON.parse(c.locations_json || '[]'));
      return html`<section class="card"><h2>${c.name} ${pill(c.status === 'active' ? 'Running' : c.status === 'closed' ? 'Closed' : 'Cancelled', c.status === 'active' ? 'info' : 'muted')}</h2>
      <p class="small muted">${c.number} · ${fmtDate(c.start_date)} – ${fmtDate(c.end_date)}${c.eligibility ? ` · ${c.eligibility}` : ''}${c.criteria ? ` · ${c.criteria}` : ''}${c.rewards_text ? ` · Rewards: ${c.rewards_text}` : ''}</p>
      ${s.length ? html`<table class="tbl small"><thead><tr><th>Employee</th><th>Verified compliments</th><th>Jobs worked</th><th>Per 10 jobs</th></tr></thead><tbody>${s.map((u) => html`<tr><td>${u.name || displayName(u)}</td><td>${u.n}</td><td>${u.jobs}</td><td>${u.rate ?? ''}</td></tr>`)}</tbody></table>` : empty('No verified compliments in this competition yet.')}
      ${c.status === 'closed' ? html`<p><b>Winners:</b> ${c.winners_text}</p><p class="small muted">Closed ${fmtDateTime(c.closed_at)}. Results are preserved as they were at closing.</p>` : c.status === 'active' ? html`<form method="post" action="/admin/competitions/${c.id}/close" class="row-form">${csrfField(req)}<input name="winners_text" required maxlength="300" placeholder="Winners and what they receive" aria-label="Winners"><button class="btn btn-sm btn-primary" ${confirmAttr('Close the competition and record the winners? Results are then locked.')}>Close and record winners</button><button class="btn btn-sm btn-quiet" name="cancel" value="1">Cancel competition</button></form>` : ''}</section>`; })}`,
  });
});
r.post('/admin/competitions', perm('rewards.manage'), (req, res, next) => {
  const { db, svc, audit } = req.app.locals;
  const b = req.body; const name = str(b.name, 100);
  if (!name || !isYmd(b.start_date) || !isYmd(b.end_date) || b.end_date < b.start_date) return next(new HttpError(400, 'Give the competition a name and valid start and end dates.'));
  const locs = toArray(b.locations).map(Number).filter(Boolean);
  const id = Number(db.prepare('INSERT INTO competitions (number, name, start_date, end_date, eligibility, criteria, rewards_text, locations_json, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(svc.nextNumber('competitions', 'CMP-'), name, b.start_date, b.end_date, str(b.eligibility, 300) || null, str(b.criteria, 300) || null, str(b.rewards_text, 300) || null, JSON.stringify(locs), req.user.id, nowIso()).lastInsertRowid);
  audit.log(req, 'competition.created', { entityType: 'competition', entityId: id, after: { name, start: b.start_date, end: b.end_date } });
  res.redirect('/admin/competitions');
});
r.post('/admin/competitions/:id/close', perm('rewards.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const c = db.prepare("SELECT * FROM competitions WHERE id = ? AND status = 'active'").get(Number(req.params.id));
  if (!c) return next(new HttpError(404, 'Competition not found.'));
  if (req.body.cancel) {
    db.prepare("UPDATE competitions SET status = 'cancelled', closed_by = ?, closed_at = ? WHERE id = ?").run(req.user.id, nowIso(), c.id);
    audit.log(req, 'competition.cancelled', { entityType: 'competition', entityId: c.id });
    return res.redirect('/admin/competitions');
  }
  const winners = str(req.body.winners_text, 300);
  if (!winners) return next(new HttpError(400, 'Record the winners.'));
  const s = standings(db, c.start_date, c.end_date, JSON.parse(c.locations_json || '[]')).map((u) => ({ user_id: u.id, name: displayName(u), n: u.n, jobs: u.jobs, rate: u.rate }));
  db.prepare("UPDATE competitions SET status = 'closed', closed_by = ?, closed_at = ?, results_json = ?, winners_text = ? WHERE id = ?").run(req.user.id, nowIso(), JSON.stringify(s), winners, c.id);
  audit.log(req, 'competition.closed', { entityType: 'competition', entityId: c.id, after: { winners, entries: s.length } });
  res.redirect('/admin/competitions');
});

module.exports = Object.assign(r, { balance, standings, periodRange, SOURCES });
