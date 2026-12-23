'use strict';
// Integrations center (spec Part Two §15, Phase 8): status, Owner authorization and security review for every outside
// connection, permanent sync/import/export history, SmartMoving document references on jobs, and the private
// calendar feed each employee can add to Google Calendar. Nothing is simulated and nothing turns on by itself.
const express = require('express');
const { fmtPhone, rich, html, str, isEmail, nowIso, fmtDate, fmtDateTime, displayName, pacificToday, pacificLocalToUtc, HttpError } = require('../util');
const { empNo } = require('../util');
const { csrfField, options, field, empty, pill, confirmAttr } = require('../ui');
const I = require('../integrations');
const ops = require('../ops');
const EMP = require('./employees');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const perm = (...p) => (req, res, next) => req.app.locals.auth.requirePerm(...p)(req, res, next);
const has = (req, p) => req.user.permissions.has(p);
const VIEW = perm('integrations.view', 'integrations.manage');
const MANAGE = perm('integrations.manage');
const statusPill = (s) => pill(I.STATUS[s][0], I.STATUS[s][1]);
const loadKey = (req) => { const def = I.INTEGRATIONS[req.params.key]; if (!def) throw new HttpError(404, 'Integration not found.'); return def; };
const KIND = { test: 'Connection test', authorized: 'Authorized', security_review: 'Security review recorded', activated: 'Turned on', paused: 'Paused', revoked: 'Authorization withdrawn', import: 'Import', export: 'Export', feed: 'Calendar feed read', sync: 'Sync', error: 'Error', settings: 'Settings changed' };

// ================= Integrations center =================
r.get('/admin/integrations', VIEW, (req, res) => {
  const { db, settings } = req.app.locals;
  const rows = I.KEYS.map((k) => ({ k, def: I.INTEGRATIONS[k], r: I.row(db, k) }));
  const req8 = String(settings().required_job_docs || '').split('|').filter(Boolean);
  res.page({
    title: 'Integrations', wide: true,
    body: html`<div class="page-head"><div><h1>Integrations</h1><p class="muted">Outside systems Crew Central can work with. Every connection stays off until an Owner authorizes it and records a security review. Nothing on this page is simulated: a connection marked "Manual for now" has no live link yet.</p></div>
      <a class="btn" href="/reports#integrations">Integration reports</a></div>
    <div class="int-grid">${rows.map(({ k, def, r: x }) => html`<a class="card int-card" href="/admin/integrations/${k}">
      <h2>${def.name}</h2><p>${statusPill(x.status)} ${def.live ? pill('Live connection available', 'info') : pill('Manual for now', 'muted')}</p>
      <p class="small">${def.purpose}</p>
      <p class="small muted">${x.last_activity_at ? `Last activity ${fmtDateTime(x.last_activity_at)}${x.last_status && x.last_status !== 'ok' ? ` (${x.last_status})` : ''}` : 'No activity yet'}</p></a>`)}</div>
    <section class="card"><h2>Documents Expected on Completed Jobs</h2>
      <p class="small">Choose which SmartMoving or transportation documents every completed job should have, either as a reference or as an uploaded copy. The Missing External Documentation report lists completed jobs without them. Leave all unticked if you keep these only in SmartMoving.</p>
      ${has(req, 'integrations.manage') ? html`<form method="post" action="/admin/integrations/required-docs" class="stack">${csrfField(req)}
        <div class="cols-list">${I.DOC_TYPES.map((d) => html`<label class="check"><input type="checkbox" name="docs" value="${d}" ${req8.includes(d) ? 'checked' : ''}> ${d}</label>`)}</div>
        <div><button class="btn">Save</button></div></form>` : html`<p>${req8.length ? req8.join(', ') : 'None chosen.'}</p>`}</section>`,
  });
});

r.post('/admin/integrations/required-docs', MANAGE, (req, res) => {
  const { db, audit, settings } = req.app.locals;
  const before = settings().required_job_docs || '';
  const v = [].concat(req.body.docs || []).filter((d) => I.DOC_TYPES.includes(d)).join('|');
  db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run('required_job_docs', v, nowIso());
  audit.log(req, 'settings.updated', { entityType: 'settings', entityId: 'required_job_docs', before: { required_job_docs: before }, after: { required_job_docs: v } });
  res.flash('ok', 'Saved.');
  res.redirect('/admin/integrations');
});

r.get('/admin/integrations/:key', VIEW, (req, res, next) => {
  const { db } = req.app.locals;
  let def; try { def = loadKey(req); } catch (e) { return next(e); }
  const k = req.params.key; const x = I.row(db, k); const sec = I.securityState(x);
  const who = (id) => { const u = id && db.prepare('SELECT legal_name, preferred_name FROM users WHERE id = ?').get(id); return u ? displayName(u) : ''; };
  const events = db.prepare('SELECT e.*, u.legal_name, u.preferred_name FROM integration_events e LEFT JOIN users u ON u.id = e.actor_id WHERE e.integration_key = ? ORDER BY e.id DESC LIMIT 50').all(k);
  const can = has(req, 'integrations.manage');
  const feeds = k === 'google_calendar' ? db.prepare('SELECT COUNT(*) c FROM calendar_feeds').get().c : 0;
  const env = I.envState(def);
  const authorized = !!x.authorized_at && x.status !== 'revoked';
  const envOk = env.every(([, ok]) => ok);
  const ready = authorized && I.securityComplete(x) && envOk;
  res.page({
    title: def.name, wide: true,
    body: html`<p><a href="/admin/integrations">← Integrations</a></p>
    <div class="page-head"><div><h1>${def.name}</h1><p>${statusPill(x.status)} ${def.live ? pill('Live connection available', 'info') : pill('Manual for now', 'muted')}</p></div></div>
    ${x.last_error ? html`<div class="flash flash-error">Last error ${fmtDateTime(x.last_activity_at)}: ${x.last_error}</div>` : ''}
    <div class="cols"><section class="card"><h2>What It Is For</h2><p>${def.purpose}</p><h3>What Is Shared</h3><p class="small">${def.shares}</p>
      <h3>Connection</h3><p class="small">${def.needs}</p>
      ${env.length ? html`<h3>Container Settings</h3><ul class="plain small">${env.map(([n, ok]) => html`<li><code>${n}</code> ${ok ? pill('Set', 'ok') : pill('Not set', 'muted')}</li>`)}</ul><p class="small muted">Values are never shown here or saved in the database.</p>` : ''}
      ${k === 'google_calendar' ? html`<p class="small">${feeds} employee calendar link${feeds === 1 ? '' : 's'} created.</p>` : ''}</section>
    <section class="card"><h2>Works Today Without a Connection</h2><ul>${def.manual.map((m) => html`<li>${m}</li>`)}</ul>
      ${k === 'smartmoving' ? html`<div class="btn-row"><a class="btn" href="/admin/jobs/import">Import jobs</a><a class="btn" href="/reports/imported-records?run=1">Imported records</a></div>` : ''}
      ${k === 'payroll' ? html`<a class="btn" href="/reports/payroll-timeoff-export">Payroll time-off export</a>` : ''}${k === 'accounting' ? html`<a class="btn" href="/reports/accounting-cost-export">Accounting cost export</a>` : ''}</section></div>

    ${k === 'smartmoving' ? smPanel(req, x, authorized, envOk) : ''}
    <section class="card"><h2>1. Owner Authorization</h2>
      ${authorized ? html`<p>${pill('Authorized', 'ok')} by ${who(x.authorized_by)} on ${fmtDateTime(x.authorized_at)}</p><dl class="kv"><dt>Reason</dt><dd class="pre">${rich(x.authorization_note)}</dd><dt>Information it may use</dt><dd class="pre">${rich(x.data_scope)}</dd></dl>`
        : can ? html`<form method="post" action="/admin/integrations/${k}/authorize" class="stack">${csrfField(req)}
          ${field('Why the company wants this connection', html`<textarea name="note" rows="2" required maxlength="1000"></textarea>`)}
          ${field('Information it may use', html`<textarea name="scope" rows="3" required maxlength="2000">${def.shares}</textarea>`, 'Edit to narrow it if you want it to share less.')}
          <label class="check"><input type="checkbox" name="confirm" value="1" required> As an Owner of BackBreakersNW, I authorize this connection for the purpose above.</label>
          <div><button class="btn btn-primary">Record authorization</button></div></form>` : html`<p class="muted">Not authorized. Only an Owner can authorize a connection.</p>`}</section>

    <section class="card"><h2>2. Security Review</h2>
      ${can && authorized ? html`<form method="post" action="/admin/integrations/${k}/security" class="stack">${csrfField(req)}
        ${I.SECURITY_CHECKS.map(([ck, label]) => html`<label class="check"><input type="checkbox" name="checks" value="${ck}" ${sec[ck] ? 'checked' : ''}> ${label}</label>`)}
        <div><button class="btn">Save security review</button></div></form>${x.security_at ? html`<p class="small muted">Last recorded ${fmtDateTime(x.security_at)} by ${who(x.security_by)}.</p>` : ''}`
        : html`<ul class="plain">${I.SECURITY_CHECKS.map(([ck, label]) => html`<li>${sec[ck] ? pill('Done', 'ok') : pill('Open', 'muted')} ${label}</li>`)}</ul>${authorized ? '' : html`<p class="small muted">Recorded after authorization.</p>`}`}</section>

    <section class="card"><h2>3. On or Off</h2>
      ${!def.live ? html`<p>There is no live connection to turn on yet. ${def.needs}</p>`
        : x.status === 'active' ? html`<p>${pill('On', 'ok')} since ${fmtDateTime(x.activated_at)} (${who(x.activated_by)}).</p>`
        : html`<p>${ready ? 'Ready to turn on.' : `Authorization${env.length ? ', the container setting' : ''} and every security review item are needed before this can be turned on.`}</p>`}
      ${can && def.live ? html`<div class="btn-row">
        ${x.status !== 'active' ? html`<form method="post" action="/admin/integrations/${k}/activate">${csrfField(req)}<button class="btn btn-primary" ${ready ? '' : 'disabled'}>Turn on</button></form>` : ''}
        ${x.status === 'active' ? html`<form method="post" action="/admin/integrations/${k}/pause" class="row-form">${csrfField(req)}<input name="reason" required maxlength="300" placeholder="Reason" aria-label="Reason for pausing"><button class="btn">Pause</button></form>` : ''}</div>` : ''}
      ${can && authorized ? html`<form method="post" action="/admin/integrations/${k}/revoke" class="row-form">${csrfField(req)}<input name="reason" required maxlength="300" placeholder="Reason" aria-label="Reason for withdrawing"><button class="btn btn-danger" ${confirmAttr(`Withdraw authorization for ${def.name}? It turns off immediately${k === 'google_calendar' ? ' and every employee calendar link stops working permanently' : ''}.`)}>Withdraw authorization</button></form>` : ''}</section>

    <section class="card"><h2>History</h2>${events.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>When</th><th>What</th><th>Result</th><th>Records</th><th>By</th><th>Details</th></tr></thead><tbody>
      ${events.map((e) => html`<tr><td>${fmtDateTime(e.at)}</td><td>${KIND[e.kind] || e.kind}${e.direction ? html` <span class="muted small">(${e.direction === 'in' ? 'into Crew Central' : 'out of Crew Central'})</span>` : ''}</td><td>${e.status === 'ok' ? pill('OK', 'ok') : pill(e.status === 'partial' ? 'Partly' : 'Error', e.status === 'partial' ? 'important' : 'critical')}</td>
        <td>${e.records}${e.problems ? html` <span class="muted small">(${e.problems} problem${e.problems === 1 ? '' : 's'})</span>` : ''}</td><td>${e.legal_name ? displayName(e) : e.actor_label || ''}</td><td class="small">${e.message || ''}</td></tr>`)}</tbody></table></div>` : empty('No activity yet.')}
      <p class="small"><a href="/reports/integration-activity?run=1">Full integration activity report</a></p></section>`,
  });
});

const ownerAction = (fn) => (req, res, next) => {
  const { db } = req.app.locals;
  let def; try { def = loadKey(req); } catch (e) { return next(e); }
  const x = I.row(db, req.params.key);
  try { fn(req, def, x); } catch (e) { return next(e); }
  res.redirect(`/admin/integrations/${req.params.key}`);
};
r.post('/admin/integrations/:key/authorize', MANAGE, ownerAction((req, def, x) => {
  const { db, audit } = req.app.locals;
  if (!req.user.isOwner) throw new HttpError(403, 'Only an Owner can authorize a connection.');
  const note = str(req.body.note, 1000); const scope = str(req.body.scope, 2000);
  if (!note || !scope || !req.body.confirm) throw new HttpError(400, 'Give the reason, the information it may use, and tick the authorization box.');
  if (x.authorized_at && x.status !== 'revoked') throw new HttpError(400, 'Already authorized.');
  const now = nowIso();
  db.prepare("UPDATE integrations SET status = 'authorized', authorized_by = ?, authorized_at = ?, authorization_note = ?, data_scope = ?, security_json = '{}', security_by = NULL, security_at = NULL, activated_by = NULL, activated_at = NULL, updated_at = ? WHERE key = ?")
    .run(req.user.id, now, note, scope, now, x.key);
  I.logEvent(db, x.key, { kind: 'authorized', user: req.user, message: note });
  audit.log(req, 'integration.authorized', { entityType: 'integration', entityId: x.key, before: { status: x.status }, after: { status: 'authorized', note, scope } });
  req.res.flash('ok', `${def.name} authorized. Record the security review next.`);
}));
r.post('/admin/integrations/:key/security', MANAGE, ownerAction((req, def, x) => {
  const { db, audit } = req.app.locals;
  if (!x.authorized_at || x.status === 'revoked') throw new HttpError(400, 'Authorize the connection first.');
  const picked = new Set([].concat(req.body.checks || []));
  const s = Object.fromEntries(I.SECURITY_CHECKS.map(([k]) => [k, picked.has(k)]));
  db.prepare('UPDATE integrations SET security_json = ?, security_by = ?, security_at = ?, updated_at = ? WHERE key = ?').run(JSON.stringify(s), req.user.id, nowIso(), nowIso(), x.key);
  // Unticking a review item turns a live connection off.
  const complete = I.SECURITY_CHECKS.every(([k]) => s[k]);
  if (!complete && x.status === 'active') db.prepare("UPDATE integrations SET status = 'paused', updated_at = ? WHERE key = ?").run(nowIso(), x.key);
  I.logEvent(db, x.key, { kind: 'security_review', user: req.user, message: `${Object.values(s).filter(Boolean).length} of ${I.SECURITY_CHECKS.length} items confirmed${!complete && x.status === 'active' ? '; connection paused' : ''}` });
  audit.log(req, 'integration.security_review', { entityType: 'integration', entityId: x.key, before: I.securityState(x), after: s });
  req.res.flash('ok', complete ? 'Security review complete.' : 'Saved. Every item must be confirmed before the connection can be turned on.');
}));
r.post('/admin/integrations/:key/activate', MANAGE, ownerAction((req, def, x) => {
  const { db, audit } = req.app.locals;
  if (!def.live) throw new HttpError(400, 'There is no live connection to turn on yet.');
  if (!x.authorized_at || x.status === 'revoked' || !I.securityComplete(x)) throw new HttpError(400, 'Record the authorization and complete the security review first.');
  if (!I.envState(def).every(([, ok]) => ok)) throw new HttpError(400, `Add the ${def.env.join(', ')} container setting first.`);
  db.prepare("UPDATE integrations SET status = 'active', activated_by = ?, activated_at = ?, updated_at = ? WHERE key = ?").run(req.user.id, nowIso(), nowIso(), x.key);
  I.logEvent(db, x.key, { kind: 'activated', user: req.user });
  audit.log(req, 'integration.activated', { entityType: 'integration', entityId: x.key, before: { status: x.status }, after: { status: 'active' } });
  req.res.flash('ok', `${def.name} is on.`);
}));
r.post('/admin/integrations/:key/pause', MANAGE, ownerAction((req, def, x) => {
  const { db, audit } = req.app.locals;
  const reason = str(req.body.reason, 300); if (!reason) throw new HttpError(400, 'Give the reason.');
  if (x.status !== 'active') throw new HttpError(400, 'It is not on.');
  db.prepare("UPDATE integrations SET status = 'paused', updated_at = ? WHERE key = ?").run(nowIso(), x.key);
  I.logEvent(db, x.key, { kind: 'paused', user: req.user, message: reason });
  audit.log(req, 'integration.paused', { entityType: 'integration', entityId: x.key, reason, before: { status: x.status }, after: { status: 'paused' } });
  req.res.flash('ok', 'Paused.');
}));
r.post('/admin/integrations/:key/revoke', MANAGE, ownerAction((req, def, x) => {
  const { db, audit } = req.app.locals;
  const reason = str(req.body.reason, 300); if (!reason) throw new HttpError(400, 'Give the reason.');
  if (!x.authorized_at || x.status === 'revoked') throw new HttpError(400, 'It is not authorized.');
  db.transaction(() => {
    db.prepare("UPDATE integrations SET status = 'revoked', updated_at = ? WHERE key = ?").run(nowIso(), x.key);
    if (x.key === 'google_calendar') { db.prepare('DELETE FROM calendar_feeds').run(); db.prepare('DELETE FROM company_calendar_feeds').run(); }
  })();
  I.logEvent(db, x.key, { kind: 'revoked', user: req.user, message: reason });
  audit.log(req, 'integration.revoked', { entityType: 'integration', entityId: x.key, reason, before: { status: x.status }, after: { status: 'revoked' } });
  req.res.flash('ok', 'Authorization withdrawn. The connection is off.');
}));

// ================= SmartMoving read-only sync =================
const SM = require('../smartmoving');
function smPanel(req, x, authorized, envOk) {
  const { db, settings } = req.app.locals; const s = settings();
  const can = has(req, 'integrations.manage');
  const crew = db.prepare("SELECT COUNT(*) n, SUM(user_id IS NOT NULL) m FROM sm_crew_members WHERE status IS NULL OR lower(status) = 'active'").get();
  const last = db.prepare("SELECT * FROM integration_events WHERE integration_key = 'smartmoving' AND kind IN ('sync','test') ORDER BY id DESC LIMIT 1").get();
  const locs = db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all().map((l) => [l.id, l.name]);
  const canTest = can && authorized && envOk;
  return html`<section class="card"><h2>SmartMoving Sync</h2>
    <dl class="kv"><dt>Requests this month</dt><dd>${SM.usage(db)} of the ${SM.cap(db)} limit set here (SmartMoving's free tier allows 20,000)</dd>
      <dt>Crew members matched</dt><dd>${crew.m || 0} of ${crew.n || 0} active SmartMoving crew members · <a href="/admin/integrations/smartmoving/crew">Match crew members</a></dd>
      <dt>Last run</dt><dd>${last ? html`${fmtDateTime(last.at)} · ${last.status === 'ok' ? pill('OK', 'ok') : pill(last.status === 'partial' ? 'Partly' : 'Error', last.status === 'partial' ? 'important' : 'critical')} <span class="small">${last.message}</span>` : 'Never'}</dd></dl>
    <div class="btn-row">${canTest ? html`<form method="post" action="/admin/integrations/smartmoving/test" data-once>${csrfField(req)}<button class="btn">Test connection</button></form>` : ''}
      ${(can || has(req, 'schedule.manage')) && x.status === 'active' ? html`<form method="post" action="/admin/integrations/smartmoving/sync" data-once>${csrfField(req)}<button class="btn btn-primary">Sync now</button></form>` : ''}</div>
    ${!envOk ? html`<p class="small">Add the key in Unraid: open the crew-central container, add a Variable named <code>SMARTMOVING_API_KEY</code>, paste the key from SmartMoving (Settings > Integrations > Integration Library > SmartMoving API Integration > Manage > API tab) and choose Apply. Never send the key by chat or email.</p>` : ''}
    ${can ? html`<form method="post" action="/admin/integrations/smartmoving/settings" class="stack"><h3>Settings</h3>${csrfField(req)}
      <div class="grid-2">${field('Location for SmartMoving branches with no matching Crew Central location', html`<select name="sm_default_location">${options(locs, Number(s.sm_default_location) || null, { blank: 'None (skip those jobs)' })}</select>`)}
        ${field('Days ahead to bring in', html`<input name="sm_days_ahead" type="number" min="1" max="60" value="${s.sm_days_ahead || 14}">`)}
        ${field('Monthly request limit in Crew Central', html`<input name="sm_monthly_cap" type="number" min="100" max="1000000" value="${s.sm_monthly_cap || 15000}">`, 'Syncing stops for the month at this number, so the SmartMoving allowance is never exceeded.')}</div>
      <label class="check"><input type="checkbox" name="sm_auto_sync" value="1" ${s.sm_auto_sync === '1' ? 'checked' : ''}> Sync automatically every hour from 6 AM to 8 PM Pacific</label>
      <label class="check"><input type="checkbox" name="sm_include_customer" value="1" ${s.sm_include_customer === '1' ? 'checked' : ''}> Bring in customer names and job addresses (shown only to the assigned crew while the job is current, and to schedulers)</label>
      <div><button class="btn">Save settings</button></div></form>` : ''}</section>`;
}
const smGuard = (req) => { const x = I.row(req.app.locals.db, 'smartmoving'); if (!x.authorized_at || x.status === 'revoked') throw new HttpError(400, 'Authorize the SmartMoving connection first.'); if (!SM.hasKey()) throw new HttpError(400, 'Add the SMARTMOVING_API_KEY container setting first.'); return x; };
r.post('/admin/integrations/smartmoving/settings', MANAGE, (req, res) => {
  const { db, audit, settings } = req.app.locals; const before = settings();
  const b = req.body; const locOk = Number(b.sm_default_location) && db.prepare('SELECT 1 FROM locations WHERE id = ?').get(Number(b.sm_default_location));
  const v = { sm_default_location: locOk ? String(Number(b.sm_default_location)) : '', sm_days_ahead: String(Math.min(60, Math.max(1, Number(b.sm_days_ahead) || 14))), sm_monthly_cap: String(Math.min(1000000, Math.max(100, Number(b.sm_monthly_cap) || 15000))), sm_auto_sync: b.sm_auto_sync ? '1' : '0', sm_include_customer: b.sm_include_customer ? '1' : '0' };
  const up = db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at');
  Object.entries(v).forEach(([k, val]) => up.run(k, val, nowIso()));
  audit.log(req, 'integration.settings', { entityType: 'integration', entityId: 'smartmoving', before: Object.fromEntries(Object.keys(v).map((k) => [k, before[k]])), after: v });
  I.logEvent(db, 'smartmoving', { kind: 'settings', user: req.user, message: `Customer details ${v.sm_include_customer === '1' ? 'on' : 'off'}; ${v.sm_days_ahead} days ahead; automatic sync ${v.sm_auto_sync === '1' ? 'on' : 'off'}; limit ${v.sm_monthly_cap}` });
  res.flash('ok', 'Saved.');
  res.redirect('/admin/integrations/smartmoving');
});
r.post('/admin/integrations/smartmoving/test', MANAGE, async (req, res, next) => {
  const { db } = req.app.locals;
  try { smGuard(req); } catch (e) { return next(e); }
  try {
    await SM.ping(db); const c = await SM.syncCrew(db);
    I.logEvent(db, 'smartmoving', { kind: 'test', direction: 'in', records: c.crew, message: `Connected. ${c.crew} crew member(s) found${c.autoMatched ? `, ${c.autoMatched} matched by email` : ''}.`, user: req.user });
    res.flash('ok', `Connected to SmartMoving. ${c.crew} crew member(s) found. Check the crew matches next.`);
  } catch (e) {
    I.logEvent(db, 'smartmoving', { kind: 'test', status: 'error', problems: 1, message: e.message, user: req.user });
    res.flash('error', `Connection test failed: ${e.message}`);
  }
  res.redirect('/admin/integrations/smartmoving');
});
r.post('/admin/integrations/smartmoving/sync', perm('integrations.manage', 'schedule.manage'), async (req, res, next) => {
  try {
    const out = await SM.runSync(req.app.locals, { user: req.user, reason: 'Sync now' });
    res.flash(out.status === 'error' ? 'error' : 'ok', out.message);
  } catch (e) { res.flash('error', e.message); }
  res.redirect(req.get('referer') && /\/admin\/schedule/.test(req.get('referer')) ? '/admin/schedule' : '/admin/integrations/smartmoving');
});
r.get('/admin/integrations/smartmoving/crew', VIEW, (req, res) => {
  const { db } = req.app.locals;
  const all = db.prepare('SELECT s.*, u.legal_name, u.preferred_name, u.employee_number, m.legal_name m_legal_name, m.preferred_name m_preferred_name FROM sm_crew_members s LEFT JOIN users u ON u.id = s.user_id LEFT JOIN users m ON m.id = s.matched_by ORDER BY lower(coalesce(s.status, \'active\')) <> \'active\', s.name').all();
  const staff = db.prepare("SELECT id, legal_name, preferred_name, employee_number, email FROM users WHERE status <> 'deactivated' ORDER BY legal_name").all().map((u) => [u.id, `${displayName(u)}${empNo(u.employee_number, ' (', ')')}`]);
  const can = has(req, 'integrations.manage');
  // Inactive SmartMoving crew members are hidden unless asked for. Hidden rows are left out of the forms, and saving
  // only changes the rows that were shown, so hiding never removes a match.
  const isInactive = (c) => String(c.status || 'active').toLowerCase() !== 'active';
  const showInactive = req.query.inactive === '1';
  const inactiveCount = all.filter(isInactive).length;
  const rows = showInactive ? all : all.filter((c) => !isInactive(c));
  const toggle = inactiveCount ? html`<p class="btn-row">${showInactive
    ? html`<a class="btn btn-quiet" href="/admin/integrations/smartmoving/crew">Hide inactive (${inactiveCount})</a>`
    : html`<a class="btn btn-quiet" href="/admin/integrations/smartmoving/crew?inactive=1">Show inactive (${inactiveCount})</a>`}</p>` : '';
  res.page({
    title: 'Match SmartMoving Crew Members', wide: true,
    body: html`<p><a href="/admin/integrations/smartmoving">← SmartMoving</a></p><h1>Match SmartMoving Crew Members</h1>
    <p class="muted">Jobs are only brought in for crew members matched to a Crew Central employee, and only matched people are added to job crews. Matches by identical email address are made automatically; check each one.</p>
    ${toggle}
    ${rows.length ? html`<form method="post" action="/admin/integrations/smartmoving/crew${showInactive ? '?inactive=1' : ''}" class="card">${csrfField(req)}<div class="tbl-wrap"><table class="tbl"><thead><tr><th>SmartMoving crew member</th><th>Email</th><th>Branch</th><th>Status</th><th>Crew Central employee</th><th>How matched</th></tr></thead><tbody>
      ${rows.map((c) => html`<tr><td><b>${c.name}</b>${c.role ? html`<div class="small muted">${c.role}</div>` : ''}</td><td class="small">${c.email || ''}</td><td>${c.branch || ''}</td><td>${c.status || ''}</td>
        <td>${can ? html`<select name="u_${c.sm_id}" aria-label="Employee for ${c.name}">${options(staff, c.user_id, { blank: 'Not matched' })}</select>` : c.user_id ? `${displayName(c)}${empNo(c.employee_number, ' (', ')')}` : 'Not matched'}</td>
        <td class="small">${c.user_id ? (c.matched_by ? `By ${displayName({ legal_name: c.m_legal_name, preferred_name: c.m_preferred_name })} ${fmtDate(c.matched_at)}` : c.match_note || '') : ''}</td></tr>`)}</tbody></table></div>
      ${can ? html`<div class="btn-row"><button class="btn btn-primary">Save matches</button></div>` : ''}</form>`
      : html`<section class="card">${empty(all.length ? 'Only inactive SmartMoving crew members. Choose Show inactive to see them.' : 'No SmartMoving crew members yet. Run Test connection on the SmartMoving page to load them.')}</section>`}
    ${addNewSection(req, rows)}`,
  });
});
// People in SmartMoving who are not in Crew Central yet can be added as new employees. A person chooses who and at
// what permission level; nobody is added automatically.
function addNewSection(req, rows) {
  if (!has(req, 'employees.manage')) return '';
  const { db, email } = req.app.locals;
  const unmatched = rows.filter((c) => !c.user_id);
  if (!unmatched.length) return '';
  const emails = new Set(db.prepare('SELECT lower(email) e FROM users WHERE email IS NOT NULL').all().map((u) => u.e));
  const roles = EMP.assignableRoles(req); const crewRole = roles.find((x) => x.key === 'crew');
  const roleOpts = roles.map((x) => [x.id, x.name]);
  return html`<form method="post" action="/admin/integrations/smartmoving/crew/add" class="card stack">${csrfField(req)}
    <h2>Add as New Crew Central Employees</h2>
    <p class="muted">Tick the SmartMoving crew members who should get a Crew Central account. Their name, email, mobile number, branch and SmartMoving role (as job title) are copied in. Choose each person's Crew Central permission level. Each gets an invitation to set their own password. Check their full legal name, hire date and emergency contact on their record afterwards.</p>
    <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Add</th><th>SmartMoving crew member</th><th>Email</th><th>Status</th><th>Crew Central permission level</th></tr></thead><tbody>
    ${unmatched.map((c) => { const em = String(c.email || '').trim().toLowerCase(); const why = !em || !isEmail(em) ? 'No usable email in SmartMoving' : emails.has(em) ? 'Already in Crew Central with this email (match them above)' : '';
      const inactive = String(c.status || 'active').toLowerCase() !== 'active';
      return html`<tr><td>${why ? '' : html`<input type="checkbox" name="add" value="${c.sm_id}" aria-label="Add ${c.name}">`}</td><td><b>${c.name}</b>${c.role ? html`<div class="small muted">${c.role}</div>` : ''}</td><td class="small">${c.email || ''}${why ? html`<div class="small muted">${why}</div>` : ''}</td>
        <td>${inactive ? pill(c.status || 'Inactive', 'muted') : c.status || ''}</td><td>${why ? '' : html`<select name="role_${c.sm_id}" aria-label="Permission level for ${c.name}">${options(roleOpts, crewRole ? crewRole.id : null)}</select>`}</td></tr>`; })}
    </tbody></table></div>
    ${email.configured() ? html`<label class="check"><input type="checkbox" name="email_invites" value="1"> Email each person their invitation now</label>` : html`<p class="small muted">Email is not connected, so you will create each person's invitation link from their employee record and send it by text.</p>`}
    <div class="btn-row"><button class="btn btn-primary" data-once>Add selected people</button></div></form>`;
}
r.post('/admin/integrations/smartmoving/crew/add', perm('employees.manage'), VIEW, async (req, res, next) => {
  const { db, auth, audit, email } = req.app.locals;
  const ids = [...new Set([].concat(req.body.add || []).map(String))];
  if (!ids.length) return next(new HttpError(400, 'Tick at least one person to add.'));
  const roles = EMP.assignableRoles(req);
  const added = []; const problems = [];
  for (const smId of ids) {
    const c = db.prepare('SELECT * FROM sm_crew_members WHERE sm_id = ?').get(smId);
    if (!c) { problems.push('A selected person is no longer in the SmartMoving list.'); continue; }
    if (c.user_id) { problems.push(`${c.name}: already matched to an employee.`); continue; }
    const em = String(c.email || '').trim().toLowerCase();
    if (!em || !isEmail(em)) { problems.push(`${c.name}: no usable email address in SmartMoving.`); continue; }
    if (db.prepare('SELECT 1 FROM users WHERE lower(email) = ?').get(em)) { problems.push(`${c.name}: an employee with ${em} already exists (current or former). Match them instead.`); continue; }
    const role = roles.find((x) => x.id === Number(req.body[`role_${smId}`]));
    if (!role) { problems.push(`${c.name}: you cannot assign that permission level.`); continue; }
    const name = str(c.name, 120);
    if (!name) { problems.push('A selected person has no name in SmartMoving.'); continue; }
    const f = { legal_name: name, email: em, phone: fmtPhone(str(c.phone, 40)) || null, job_title: str(c.role, 80) || null, primary_location_id: SM.locationFor(db, c.branch) };
    const id = EMP.createInvitedEmployee(req, f, role, 'Added from SmartMoving', { source: 'SmartMoving', smartmoving_id: smId });
    db.prepare('UPDATE sm_crew_members SET user_id = ?, matched_by = ?, matched_at = ?, match_note = ? WHERE sm_id = ?').run(id, req.user.id, nowIso(), 'Added from SmartMoving as a new employee', smId);
    added.push(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
  }
  let emailed = 0; const failed = [];
  if (added.length && req.body.email_invites && email.configured()) {
    for (const u of added) {
      const token = auth.issueToken(u.id, 'invite', req.user.id, 24 * 14);
      audit.log(req, 'auth.invitation_issued', { entityType: 'user', entityId: u.id });
      try { await EMP.emailLink(req.app, u, 'invite', token, `${req.protocol}://${req.get('host')}`); emailed++; audit.log(req, 'employee.invite_emailed', { entityType: 'user', entityId: u.id, after: { to: u.email } }); } catch { failed.push(u); }
    }
  }
  if (added.length) I.logEvent(db, 'smartmoving', { kind: 'import', direction: 'in', records: added.length, problems: problems.length, status: problems.length ? 'partial' : 'ok', user: req.user, message: `${added.length} employee(s) added from SmartMoving crew members`, detail: problems.join('\n') || null });
  res.page({
    title: 'Employees Added from SmartMoving',
    body: html`<p><a href="/admin/integrations/smartmoving/crew">← Match SmartMoving crew members</a></p><h1>Employees Added from SmartMoving</h1>
    <section class="card stack">
      <p>${added.length ? `${added.length} ${added.length === 1 ? 'person was' : 'people were'} added and matched to SmartMoving.` : 'Nobody was added.'}${emailed ? ` ${emailed} invitation email${emailed === 1 ? ' was' : 's were'} sent.` : ''}</p>
      ${added.length ? html`<ul>${added.map((u) => html`<li><a href="/admin/employees/${u.id}">${displayName(u)}</a>${empNo(u.employee_number, ' (', ')')}${failed.includes(u) ? ' · the invitation email could not be sent; create a link from their record' : ''}</li>`)}</ul>` : ''}
      ${added.length && emailed < added.length ? html`<p class="small">To invite someone without email, open their record and choose <b>Create new invitation link</b>, then text them the link.</p>` : ''}
      ${problems.length ? html`<div class="flash flash-error"><p><b>Not added:</b></p><ul>${problems.map((p) => html`<li>${p}</li>`)}</ul></div>` : ''}
      <p class="small muted">Check each new person's full legal name, hire date and emergency contact on their record. SmartMoving does not provide them.</p></section>`,
  });
});
r.post('/admin/integrations/smartmoving/crew', MANAGE, (req, res, next) => {
  const { db, audit } = req.app.locals;
  const rows = db.prepare('SELECT * FROM sm_crew_members').all();
  const valid = new Set(db.prepare("SELECT id FROM users WHERE status <> 'deactivated'").all().map((u) => u.id));
  const picks = new Map(rows.filter((c) => Object.prototype.hasOwnProperty.call(req.body, `u_${c.sm_id}`)).map((c) => { const v = Number(req.body[`u_${c.sm_id}`]); return [c.sm_id, valid.has(v) ? v : null]; }));
  // Rows not on the form (for example hidden inactive people) keep their current match and still count for uniqueness.
  const used = rows.map((c) => (picks.has(c.sm_id) ? picks.get(c.sm_id) : c.user_id)).filter(Boolean);
  if (new Set(used).size !== used.length) return next(new HttpError(400, 'Each employee can be matched to only one SmartMoving crew member.'));
  let changed = 0; const now = nowIso();
  db.transaction(() => {
    for (const c of rows) {
      if (!picks.has(c.sm_id)) continue;
      const v = picks.get(c.sm_id);
      if ((c.user_id || null) === v) continue;
      db.prepare('UPDATE sm_crew_members SET user_id = ?, matched_by = ?, matched_at = ?, match_note = ? WHERE sm_id = ?').run(v, req.user.id, now, v ? 'Matched by a person' : 'Match removed by a person', c.sm_id);
      changed++;
    }
  })();
  audit.log(req, 'integration.crew_matched', { entityType: 'integration', entityId: 'smartmoving', after: { changed } });
  if (changed) I.logEvent(db, 'smartmoving', { kind: 'settings', user: req.user, message: `${changed} crew member match(es) changed` });
  res.flash('ok', changed ? `${changed} match${changed === 1 ? '' : 'es'} saved.` : 'No changes.');
  res.redirect(`/admin/integrations/smartmoving/crew${req.query.inactive === '1' ? '?inactive=1' : ''}`);
});

// ================= Calendar feed (Google Calendar, Apple Calendar, Outlook) =================
function calendarPage(req, res, fresh = null) {
  const { db } = req.app.locals;
  const on = I.isActive(db, 'google_calendar');
  const f = db.prepare('SELECT * FROM calendar_feeds WHERE user_id = ?').get(req.user.id);
  res.page({
    title: 'Add My Schedule to My Calendar',
    body: html`<p><a href="/schedule">← My schedule</a></p><h1>Add My Schedule to My Calendar</h1>
    ${!on ? html`<section class="card">${empty('Calendar links are not turned on for the company yet. Your schedule is always in Crew Central.')}</section>` : html`
    <section class="card stack"><p>Get a private link that shows your Crew Central assignments in Google Calendar, Apple Calendar or Outlook. It is read-only: changes always come from the office, and SmartMoving and Crew Central stay the official schedule.</p>
      <p class="small">Your calendar shows the date, report time, job type, where to report, your role and the job number${f && !f.include_timeoff ? '' : ', plus your approved time off'}. Customer names, addresses and phone numbers are never sent to your calendar.</p>
      ${fresh ? html`<div class="flash flash-ok"><p><b>Your private calendar link:</b></p><p class="receipt-code">${fresh}</p><p class="small">Copy it now. For safety it is shown only once. Anyone with this link can see your schedule, so do not share it.</p></div>` : ''}
      ${f ? html`<p>${pill('Link created', 'ok')} ${fmtDateTime(f.created_at)}${f.last_access_at ? ` · last read by your calendar ${fmtDateTime(f.last_access_at)}` : ' · not used yet'}</p>` : ''}
      <form method="post" action="/calendar/link" class="stack">${csrfField(req)}<label class="check"><input type="checkbox" name="include_timeoff" value="1" ${!f || f.include_timeoff ? 'checked' : ''}> Include my approved time off</label>
        <div class="btn-row"><button class="btn btn-primary" ${f ? confirmAttr('Make a new link? The old link stops working and you will need to add the new one to your calendar.') : ''}>${f ? 'Make a new link' : 'Create my calendar link'}</button></div></form>
      ${f ? html`<form method="post" action="/calendar/link/delete">${csrfField(req)}<button class="btn btn-quiet">Turn off my calendar link</button></form>` : ''}</section>
    ${has(req, 'calendar.company') ? html`<section class="card"><h2>Company Job Calendar</h2><p>See every scheduled job, not just yours, in your calendar app. <a class="btn btn-sm" href="/calendar/company">Set up the company job calendar</a></p></section>` : ''}
    <section class="card"><h2>How to Add It</h2>
      <h3>Google Calendar</h3><ol><li>On a computer, open Google Calendar.</li><li>Next to "Other calendars", choose the plus sign, then "From URL".</li><li>Paste your link and choose "Add calendar". It appears on your phone too.</li></ol>
      <h3>iPhone</h3><ol><li>Open Settings, then Calendar, then Accounts, then Add Account, then Other.</li><li>Choose "Add Subscribed Calendar", paste your link and save.</li></ol>
      <p class="small muted">Calendar apps check for changes on their own schedule (Google can take several hours). For last-minute changes, always check Crew Central or messages from the office.</p></section>`}`,
  });
}
r.get('/calendar', login, (req, res) => calendarPage(req, res));
r.post('/calendar/link', login, (req, res, next) => {
  const { db, audit, settings } = req.app.locals;
  if (!I.isActive(db, 'google_calendar')) return next(new HttpError(400, 'Calendar links are not turned on.'));
  const token = I.newFeedToken();
  db.prepare('INSERT INTO calendar_feeds (user_id, token_hash, include_timeoff, created_at) VALUES (?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET token_hash = excluded.token_hash, include_timeoff = excluded.include_timeoff, created_at = excluded.created_at, last_access_at = NULL, access_count = 0')
    .run(req.user.id, I.feedHash(token), req.body.include_timeoff ? 1 : 0, nowIso());
  audit.log(req, 'calendar_feed.created', { entityType: 'user', entityId: req.user.id, after: { include_timeoff: !!req.body.include_timeoff } });
  const base = (process.env.APP_URL || settings().app_url || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  res.set('Cache-Control', 'no-store');
  calendarPage(req, res, `${base}/calendar/feed/${token}.ics`);
});
r.post('/calendar/link/delete', login, (req, res) => {
  const { db, audit } = req.app.locals;
  db.prepare('DELETE FROM calendar_feeds WHERE user_id = ?').run(req.user.id);
  audit.log(req, 'calendar_feed.deleted', { entityType: 'user', entityId: req.user.id });
  res.flash('ok', 'Your calendar link is turned off.');
  res.redirect('/calendar');
});

const icsEsc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const icsTime = (iso) => iso.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const fold = (line) => { const out = []; let s = line; while (Buffer.byteLength(s) > 74) { let n = 74; while (Buffer.byteLength(s.slice(0, n)) > 74) n--; out.push(s.slice(0, n)); s = ` ${s.slice(n)}`; } out.push(s); return out.join('\r\n'); };
function buildIcs(db, user, includeTimeoff, base) {
  const ROLE = { lead: 'Crew lead', driver: 'Driver', crew: 'Crew' };
  const from = ops.addDays(pacificToday(), -30); const to = ops.addDays(pacificToday(), 180);
  const jobs = db.prepare(`SELECT j.id, j.number, j.job_date, j.report_time, j.est_hours, j.job_type, j.report_location, j.arrival_window, j.status, j.updated_at, l.name location_name, c.role
    FROM job_crew c JOIN jobs j ON j.id = c.job_id LEFT JOIN locations l ON l.id = j.location_id WHERE c.user_id = ? AND c.removed_at IS NULL AND j.job_date BETWEEN ? AND ? ORDER BY j.job_date`).all(user.id, from, to);
  const stamp = icsTime(nowIso());
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//BackBreakersNW//Crew Central//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', `X-WR-CALNAME:${icsEsc('BackBreakersNW work schedule')}`, 'X-WR-TIMEZONE:America/Los_Angeles', 'REFRESH-INTERVAL;VALUE=DURATION:PT2H', 'X-PUBLISHED-TTL:PT2H'];
  for (const j of jobs) {
    L.push('BEGIN:VEVENT', `UID:job-${j.id}-user-${user.id}@crew-central`, `DTSTAMP:${stamp}`, `LAST-MODIFIED:${icsTime(j.updated_at)}`);
    if (j.report_time) {
      const start = pacificLocalToUtc(`${j.job_date}T${j.report_time}`);
      const end = new Date(Date.parse(start) + Math.round((j.est_hours || 1) * 3600e3)).toISOString();
      L.push(`DTSTART:${icsTime(start)}`, `DTEND:${icsTime(end)}`);
    } else L.push(`DTSTART;VALUE=DATE:${j.job_date.replace(/-/g, '')}`, `DTEND;VALUE=DATE:${ops.addDays(j.job_date, 1).replace(/-/g, '')}`);
    L.push(`SUMMARY:${icsEsc(`${j.status === 'cancelled' ? 'CANCELLED: ' : ''}${j.job_type} (${ROLE[j.role]})`)}`, `LOCATION:${icsEsc(j.report_location || j.location_name || '')}`,
      `DESCRIPTION:${icsEsc(`${j.number}.${j.report_time ? '' : j.arrival_window ? ` Customer arrival window ${j.arrival_window}.` : ''} Report time and details in Crew Central${base ? `: ${base}/jobs/${j.id}` : ''}. Crew Central is the official schedule.`)}`,
      `STATUS:${j.status === 'cancelled' ? 'CANCELLED' : 'CONFIRMED'}`, 'TRANSP:OPAQUE', 'END:VEVENT');
  }
  if (includeTimeoff) {
    const off = db.prepare("SELECT id, number, category, start_date, end_date, updated_at FROM timeoff_requests WHERE request_type = 'days' AND user_id = ? AND status = 'Approved' AND end_date >= ? AND start_date <= ?").all(user.id, from, to);
    for (const t of off) L.push('BEGIN:VEVENT', `UID:timeoff-${t.id}@crew-central`, `DTSTAMP:${stamp}`, `LAST-MODIFIED:${icsTime(t.updated_at)}`, `DTSTART;VALUE=DATE:${t.start_date.replace(/-/g, '')}`, `DTEND;VALUE=DATE:${ops.addDays(t.end_date, 1).replace(/-/g, '')}`,
      `SUMMARY:${icsEsc(`Time off (${t.category})`)}`, `DESCRIPTION:${icsEsc(`${t.number}, approved in Crew Central.`)}`, 'TRANSP:TRANSPARENT', 'END:VEVENT');
  }
  L.push('END:VCALENDAR');
  return { text: `${L.map(fold).join('\r\n')}\r\n`, count: jobs.length };
}

// ================= Company job calendar (every job; Owners and Administrators by default) =================
const COMPANY = perm('calendar.company');
const roleHas = (db, user, p) => user.role_key === 'owner' || !!db.prepare('SELECT 1 FROM role_permissions WHERE role_id = ? AND permission = ?').get(user.role_id, p);
function companyCalendarPage(req, res, fresh = null) {
  const { db } = req.app.locals;
  const on = I.isActive(db, 'google_calendar');
  const f = db.prepare('SELECT * FROM company_calendar_feeds WHERE user_id = ?').get(req.user.id);
  res.page({
    title: 'Company Job Calendar',
    body: html`<p><a href="/calendar">← My calendar</a></p><h1>Company Job Calendar</h1>
    ${!on ? html`<section class="card">${empty('Calendar links are not turned on yet. An Owner turns them on under Integrations, then Google Calendar.')}</section>` : html`
    <section class="card stack"><p>A private, read-only link that shows <b>every</b> job in the Crew Central schedule (including jobs brought in from SmartMoving) in Google Calendar, Apple Calendar or Outlook. Only people with the company job calendar permission (Owners and Administrators by default) can create one, and it stops working if that permission is removed or the person is no longer active.</p>
      <p class="small">Each job shows its number, SmartMoving job number, job type, status, report time or customer arrival window, estimated hours, location, truck and assigned crew with their roles. Cancelled jobs stay on the calendar marked CANCELLED. Jobs from 30 days ago to 6 months ahead are included.</p>
      ${fresh ? html`<div class="flash flash-ok"><p><b>Your private company calendar link:</b></p><p class="receipt-code">${fresh}</p><p class="small">Copy it now. For safety it is shown only once. Anyone with this link can see the whole company schedule, so never share it.</p></div>` : ''}
      ${f ? html`<p>${pill('Link created', 'ok')} ${fmtDateTime(f.created_at)}${f.include_customer ? ' · includes customer details' : ''}${f.last_access_at ? ` · last read by your calendar ${fmtDateTime(f.last_access_at)}` : ' · not used yet'}</p>` : ''}
      <form method="post" action="/calendar/company/link" class="stack">${csrfField(req)}
        <label class="check"><input type="checkbox" name="include_customer" value="1" ${f && f.include_customer ? 'checked' : ''}> Include customer names and job addresses, where Crew Central has them</label>
        <p class="small muted">Leave this off unless you need it: customer details would then be stored by your calendar provider (for example Google). Customer details are only in Crew Central if they were entered by hand or the SmartMoving setting to bring them in is on.</p>
        <div class="btn-row"><button class="btn btn-primary" ${f ? confirmAttr('Make a new link? The old link stops working and you will need to add the new one to your calendar.') : ''}>${f ? 'Make a new link' : 'Create company calendar link'}</button></div></form>
      ${f ? html`<form method="post" action="/calendar/company/link/delete">${csrfField(req)}<button class="btn btn-quiet">Turn off my company calendar link</button></form>` : ''}</section>
    <section class="card"><h2>How to Add It</h2><p>The same way as a personal schedule link: in Google Calendar on a computer, next to "Other calendars" choose the plus sign, then "From URL", paste the link and choose "Add calendar". On an iPhone: Settings, Calendar, Accounts, Add Account, Other, Add Subscribed Calendar.</p>
      <p class="small muted">Calendar apps check for changes on their own schedule (Google can take several hours). For the latest, use the Schedule page in Crew Central.</p></section>`}`,
  });
}
r.get('/calendar/company', COMPANY, (req, res) => companyCalendarPage(req, res));
r.post('/calendar/company/link', COMPANY, (req, res, next) => {
  const { db, audit, settings } = req.app.locals;
  if (!I.isActive(db, 'google_calendar')) return next(new HttpError(400, 'Calendar links are not turned on.'));
  const token = I.newFeedToken(); const inc = req.body.include_customer ? 1 : 0;
  db.prepare('INSERT INTO company_calendar_feeds (user_id, token_hash, include_customer, created_at) VALUES (?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET token_hash = excluded.token_hash, include_customer = excluded.include_customer, created_at = excluded.created_at, last_access_at = NULL, access_count = 0')
    .run(req.user.id, I.feedHash(token), inc, nowIso());
  audit.log(req, 'company_calendar_feed.created', { entityType: 'user', entityId: req.user.id, after: { include_customer: !!inc } });
  I.logEvent(db, 'google_calendar', { kind: 'settings', user: req.user, message: `Company job calendar link created${inc ? ' (with customer details)' : ''}` });
  const base = (process.env.APP_URL || settings().app_url || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  res.set('Cache-Control', 'no-store');
  companyCalendarPage(req, res, `${base}/calendar/feed/${token}.ics`);
});
r.post('/calendar/company/link/delete', login, (req, res) => {
  const { db, audit } = req.app.locals;
  db.prepare('DELETE FROM company_calendar_feeds WHERE user_id = ?').run(req.user.id);
  audit.log(req, 'company_calendar_feed.deleted', { entityType: 'user', entityId: req.user.id });
  res.flash('ok', 'Your company calendar link is turned off.');
  res.redirect(has(req, 'calendar.company') ? '/calendar/company' : '/calendar');
});
function buildCompanyIcs(db, includeCustomer, base) {
  const ROLE = { lead: 'Crew lead', driver: 'Driver', crew: 'Crew' };
  const from = ops.addDays(pacificToday(), -30); const to = ops.addDays(pacificToday(), 180);
  const jobs = db.prepare(`SELECT j.*, l.name location_name, v.unit_number, v.name vehicle_name FROM jobs j LEFT JOIN locations l ON l.id = j.location_id LEFT JOIN vehicles v ON v.id = j.vehicle_id
    WHERE j.job_date BETWEEN ? AND ? ORDER BY j.job_date, j.report_time`).all(from, to);
  const crewQ = db.prepare(`SELECT c.role, u.legal_name, u.preferred_name FROM job_crew c JOIN users u ON u.id = c.user_id WHERE c.job_id = ? AND c.removed_at IS NULL
    ORDER BY CASE c.role WHEN 'lead' THEN 0 WHEN 'driver' THEN 1 ELSE 2 END, u.legal_name`);
  const stamp = icsTime(nowIso());
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//BackBreakersNW//Crew Central//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', `X-WR-CALNAME:${icsEsc('BackBreakersNW company jobs')}`, 'X-WR-TIMEZONE:America/Los_Angeles', 'REFRESH-INTERVAL;VALUE=DURATION:PT1H', 'X-PUBLISHED-TTL:PT1H'];
  for (const j of jobs) {
    const crew = crewQ.all(j.id);
    L.push('BEGIN:VEVENT', `UID:company-job-${j.id}@crew-central`, `DTSTAMP:${stamp}`, `LAST-MODIFIED:${icsTime(j.updated_at)}`);
    if (j.report_time) {
      const start = pacificLocalToUtc(`${j.job_date}T${j.report_time}`);
      const end = new Date(Date.parse(start) + Math.round((j.est_hours || 1) * 3600e3)).toISOString();
      L.push(`DTSTART:${icsTime(start)}`, `DTEND:${icsTime(end)}`);
    } else L.push(`DTSTART;VALUE=DATE:${j.job_date.replace(/-/g, '')}`, `DTEND;VALUE=DATE:${ops.addDays(j.job_date, 1).replace(/-/g, '')}`);
    const title = `${j.status === 'cancelled' ? 'CANCELLED: ' : j.status === 'completed' ? 'Done: ' : ''}${j.job_type}${j.job_ref ? ` ${j.job_ref}` : ''}${includeCustomer && j.customer_name ? ` · ${j.customer_name}` : ''}${crew.length ? ` (${crew.length} crew)` : ' (no crew yet)'}`;
    const lines = [
      `${j.number}${j.job_ref ? ` · SmartMoving ${j.job_ref}` : ''} · ${j.status === 'scheduled' ? 'Scheduled' : j.status === 'completed' ? 'Completed' : 'Cancelled'}`,
      j.report_time ? `Report time ${j.report_time}` : 'Report time not set yet',
      j.arrival_window ? `Customer arrival window ${j.arrival_window}` : '',
      j.est_hours ? `Estimated ${j.est_hours} hours` : '',
      `Location: ${j.report_location || j.location_name || 'not set'}`,
      `Truck: ${j.unit_number ? `${j.unit_number} ${j.vehicle_name}` : 'not assigned'}`,
      `Crew: ${crew.length ? crew.map((c) => `${displayName(c)} (${ROLE[c.role]})`).join(', ') : 'none assigned'}`,
      includeCustomer && j.customer_name ? `Customer: ${j.customer_name}` : '',
      includeCustomer && j.addresses ? `Addresses: ${j.addresses}` : '',
      base ? `Details: ${base}/jobs/${j.id}` : '',
      'Crew Central is the official schedule.',
    ].filter(Boolean);
    L.push(`SUMMARY:${icsEsc(title)}`, `LOCATION:${icsEsc(includeCustomer && j.addresses ? j.addresses.split(/\r?\n/)[0] : (j.report_location || j.location_name || ''))}`, `DESCRIPTION:${icsEsc(lines.join('\n'))}`,
      `STATUS:${j.status === 'cancelled' ? 'CANCELLED' : 'CONFIRMED'}`, 'TRANSP:TRANSPARENT', 'END:VEVENT');
  }
  L.push('END:VCALENDAR');
  return { text: `${L.map(fold).join('\r\n')}\r\n`, count: jobs.length };
}
// Public by design: calendar apps cannot sign in. The secret link is the only key, and it works only while the
// connection is on and the employee is active.
r.get('/calendar/feed/:file', (req, res) => {
  const { db, settings } = req.app.locals;
  const token = String(req.params.file || '').replace(/\.ics$/, '');
  const notFound = () => res.status(404).type('text').send('Not found');
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return notFound();
  if (!I.isActive(db, 'google_calendar')) return notFound();
  const hash = I.feedHash(token);
  const cf = db.prepare('SELECT * FROM company_calendar_feeds WHERE token_hash = ?').get(hash);
  if (cf) {
    // Checked on every read: the person must still be active and still hold the company calendar permission.
    const u = db.prepare("SELECT u.id, u.legal_name, u.preferred_name, u.role_id, r.key role_key FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ? AND u.status = 'active'").get(cf.user_id);
    if (!u || !roleHas(db, u, 'calendar.company')) return notFound();
    const base = (process.env.APP_URL || settings().app_url || '').replace(/\/$/, '');
    const out = buildCompanyIcs(db, !!cf.include_customer, base);
    const now = nowIso();
    if (!cf.last_access_at || cf.last_access_at.slice(0, 10) !== now.slice(0, 10)) I.logEvent(db, 'google_calendar', { kind: 'feed', direction: 'out', records: out.count, message: `Company job calendar read by ${displayName(u)}'s calendar`, label: 'Calendar app' });
    db.prepare('UPDATE company_calendar_feeds SET last_access_at = ?, access_count = access_count + 1 WHERE user_id = ?').run(now, cf.user_id);
    res.set('Cache-Control', 'private, max-age=900'); res.set('X-Robots-Tag', 'noindex');
    return res.type('text/calendar; charset=utf-8').send(out.text);
  }
  const f = db.prepare('SELECT * FROM calendar_feeds WHERE token_hash = ?').get(hash);
  if (!f) return notFound();
  const user = db.prepare("SELECT id, legal_name, preferred_name FROM users WHERE id = ? AND status = 'active'").get(f.user_id);
  if (!user) return notFound();
  const base = (process.env.APP_URL || settings().app_url || '').replace(/\/$/, '');
  const out = buildIcs(db, user, !!f.include_timeoff, base);
  const now = nowIso();
  // Calendar apps poll often; the permanent history gets at most one entry per employee per day.
  if (!f.last_access_at || f.last_access_at.slice(0, 10) !== now.slice(0, 10)) I.logEvent(db, 'google_calendar', { kind: 'feed', direction: 'out', records: out.count, message: `Schedule read by ${displayName(user)}'s calendar`, label: 'Calendar app' });
  db.prepare('UPDATE calendar_feeds SET last_access_at = ?, access_count = access_count + 1 WHERE user_id = ?').run(now, f.user_id);
  res.set('Cache-Control', 'private, max-age=900');
  res.set('X-Robots-Tag', 'noindex');
  res.type('text/calendar; charset=utf-8').send(out.text);
});

// ================= External document references on jobs =================
function docRefs(db, entityType, id, all = false) {
  return db.prepare(`SELECT d.*, u.legal_name, u.preferred_name, f.original_name FROM external_doc_refs d JOIN users u ON u.id = d.added_by LEFT JOIN files f ON f.id = d.file_id
    WHERE d.entity_type = ? AND d.entity_id = ? ${all ? '' : 'AND d.removed_at IS NULL'} ORDER BY d.id`).all(entityType, id);
}
function docRefsSection(req, j, edit) {
  const { db } = req.app.locals;
  const refs = docRefs(db, 'job', j.id, true);
  return html`<section class="card"><h2>SmartMoving and Transportation Documents</h2>
    <p class="small muted">SmartMoving stays the official record for estimates, bills of lading and customer authorizations. Reference each one here (and attach a copy if useful) so job files and audits can find it.</p>
    ${refs.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Document</th><th>From</th><th>Reference</th><th>Copy or location</th><th>Added</th><th></th></tr></thead><tbody>${refs.map((d) => html`<tr class="${d.removed_at ? 'muted' : ''}">
      <td>${d.doc_type}${d.removed_at ? html` ${pill('Removed', 'muted')}` : ''}${d.note ? html`<div class="small muted">${d.note}</div>` : ''}${d.removed_at ? html`<div class="small muted">Removed ${fmtDate(d.removed_at)}: ${d.removed_reason}</div>` : ''}</td><td>${d.system}</td><td>${d.reference || ''}</td>
      <td>${d.file_id ? html`<a href="/files/${d.file_id}" target="_blank" rel="noopener">${d.original_name}</a> ` : ''}${d.location_url ? html`<a href="${d.location_url}" target="_blank" rel="noopener noreferrer">Open original</a>` : ''}</td>
      <td class="small">${fmtDate(d.added_at)} · ${displayName(d)}</td>
      <td>${edit && !d.removed_at ? html`<form method="post" action="/admin/doc-refs/${d.id}/remove" class="row-form">${csrfField(req)}<input name="reason" required maxlength="200" placeholder="Why remove?" aria-label="Reason"><button class="btn btn-sm btn-quiet">Remove</button></form>` : ''}</td></tr>`)}</tbody></table></div>` : empty('No documents referenced yet.')}
    ${edit ? html`<form method="post" action="/admin/jobs/${j.id}/doc-refs" enctype="multipart/form-data" class="stack">${csrfField(req)}
      <div class="grid-4">${field('Document', html`<select name="doc_type" required>${options(I.DOC_TYPES, '', { blank: 'Choose…' })}</select>`)}${field('From', html`<select name="system">${options(I.SYSTEMS, 'SmartMoving')}</select>`)}
        ${field('Reference number', html`<input name="reference" maxlength="80">`)}${field('Link to the original (optional)', html`<input name="location_url" type="url" maxlength="500" placeholder="https://…">`)}</div>
      <div class="grid-2">${field('Note (optional)', html`<input name="note" maxlength="300">`)}${field('Copy (optional)', html`<input type="file" name="files" accept="image/*,application/pdf">`)}</div>
      <div><button class="btn">Add document reference</button></div></form>` : ''}</section>`;
}
r.post('/admin/jobs/:id/doc-refs', perm('schedule.manage'), (req, res, next) => {
  const { db, audit, saveUploads } = req.app.locals;
  const j = db.prepare('SELECT * FROM jobs WHERE id = ?').get(Number(req.params.id));
  if (!j || !ops.inLocs(ops.scopeOf(db, req.user), j.location_id)) return next(new HttpError(404, 'Job not found.'));
  const type = I.DOC_TYPES.includes(req.body.doc_type) ? req.body.doc_type : null;
  const system = I.SYSTEMS.includes(req.body.system) ? req.body.system : 'Other';
  const ref = str(req.body.reference, 80) || null; const url = str(req.body.location_url, 500) || null;
  if (url && !/^https:\/\/[^\s]+$/i.test(url)) return next(new HttpError(400, 'The link must start with https://'));
  req.files = (req.files || []).slice(0, 1);
  if (!type) return next(new HttpError(400, 'Choose the document type.'));
  if (!ref && !url && !req.files.length) return next(new HttpError(400, 'Give a reference number, a link to the original, or attach a copy.'));
  const [fid] = saveUploads(req, 'job_document', 'job', j.id);
  if (fid) ops.label(db, fid, type);
  const id = db.prepare('INSERT INTO external_doc_refs (entity_type, entity_id, system, doc_type, reference, location_url, note, file_id, added_by, added_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('job', j.id, system, type, ref, url, str(req.body.note, 300) || null, fid || null, req.user.id, nowIso()).lastInsertRowid;
  db.prepare('INSERT INTO job_changes (job_id, actor_id, kind, detail, at) VALUES (?,?,?,?,?)').run(j.id, req.user.id, 'document referenced', `${type}${ref ? ` ${ref}` : ''} (${system})`, nowIso());
  audit.log(req, 'job.document_referenced', { entityType: 'job', entityId: j.id, after: { ref_id: Number(id), doc_type: type, system, reference: ref, link: !!url, copy: !!fid } });
  res.flash('ok', 'Document reference added.');
  res.redirect(`/jobs/${j.id}`);
});
r.post('/admin/doc-refs/:id/remove', perm('schedule.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const d = db.prepare('SELECT * FROM external_doc_refs WHERE id = ?').get(Number(req.params.id));
  const reason = str(req.body.reason, 200);
  if (!d || d.removed_at) return next(new HttpError(404, 'Not found.'));
  if (d.entity_type === 'job') { const j = db.prepare('SELECT location_id FROM jobs WHERE id = ?').get(d.entity_id); if (!j || !ops.inLocs(ops.scopeOf(db, req.user), j.location_id)) return next(new HttpError(404, 'Not found.')); }
  if (!reason) return next(new HttpError(400, 'Give the reason.'));
  db.prepare('UPDATE external_doc_refs SET removed_by = ?, removed_at = ?, removed_reason = ? WHERE id = ?').run(req.user.id, nowIso(), reason, d.id);
  audit.log(req, 'job.document_reference_removed', { entityType: d.entity_type, entityId: d.entity_id, reason, before: { ref_id: d.id, doc_type: d.doc_type } });
  res.flash('ok', 'Removed. It stays in the history.');
  res.redirect(d.entity_type === 'job' ? `/jobs/${d.entity_id}` : '/');
});

module.exports = Object.assign(r, { docRefsSection, docRefs, buildIcs });
