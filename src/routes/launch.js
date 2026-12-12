'use strict';
// Launch Readiness (spec Phase 7): one page that shows what still has to be done before real employee information
// goes into Crew Central. Automatic checks read the live setup; manual checks are recorded by a named administrator.
// Nothing here changes company records, and nothing is marked done on anyone's behalf.
const express = require('express');
const path = require('path');
const { html, str, nowIso, fmtDateTime, displayName } = require('../util');
const { csrfField, field, pill } = require('../ui');
const { listBackups, verifyBackup, runBackup } = require('../backup');
const T = require('../training');

const r = express.Router();
const perm = (...p) => (req, res, next) => req.app.locals.auth.requirePerm(...p)(req, res, next);

const MANUAL = [
  ['final_testing', 'Final testing finished with the DEMO accounts', 'Sign in as the DEMO owner, administrator, crew lead and crew member and try every screen you plan to use. Only then enter real employee information.'],
  ['role_review', 'Role permissions reviewed', 'Open Roles & Permissions and confirm what each role can see and do, especially confidential employee records, disciplinary records, serious workplace concerns and medical incident details.'],
  ['sensitive_people', 'Decided who handles serious concerns and discipline', 'Choose the people who receive serious workplace concerns (feedback.sensitive) and who can write disciplinary records (discipline.manage). Keep both lists short.'],
  ['phone_test', 'Installed and tested on an iPhone and an Android phone', 'Install Crew Central on both kinds of phone (Install the app page), open Emergency resources once, then turn on airplane mode and confirm the saved copy opens.'],
  ['offsite_backup', 'Backups copied somewhere other than the server', 'Set up a second copy of the backups folder (for example an Unraid backup plugin to a USB drive or cloud storage). See the Backup and restore guide.'],
  ['admin_training', 'Administrators trained', 'Each administrator has read the Administrator guide and practiced: adding an employee, publishing an announcement, reviewing a suggestion, running a report and starting a safety check-in drill.'],
  ['employee_onboarding', 'Employee welcome plan ready', 'Decide how each employee gets their invitation, installs the app and reads the Employee guide (for example during a crew meeting).'],
];

function autoChecks(req) {
  const { db, settings } = req.app.locals;
  const s = settings();
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  const n = (sql, ...p) => one(sql, ...p).c;
  const out = [];
  const add = (key, title, ok, detail, link, warn = false) => out.push({ key, title, ok, warn, detail, link });

  // Demo records in any table that has an is_demo flag.
  const demoTables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((t) => t.name)
    .filter((t) => db.prepare(`PRAGMA table_info("${t}")`).all().some((c) => c.name === 'is_demo'));
  const activeDemoUsers = n("SELECT COUNT(*) c FROM users WHERE is_demo = 1 AND status <> 'deactivated'");
  const demoOther = demoTables.filter((t) => t !== 'users').reduce((x, t) => x + n(`SELECT COUNT(*) c FROM "${t}" WHERE is_demo = 1`), 0);
  add('demo', 'DEMO accounts deactivated after testing', activeDemoUsers === 0,
    activeDemoUsers ? `${activeDemoUsers} DEMO account(s) can still sign in. Deactivate them once final testing is finished (their history is kept and stays labeled DEMO).` : `No DEMO account can sign in.${demoOther ? ` ${demoOther} DEMO-labeled record(s) remain for history; they are clearly marked and can be archived.` : ''}`,
    '/admin/employees?all=1');
  { const n = db.prepare('SELECT COUNT(*) c FROM gap_removals').get().c;
    add('gaps', 'No gap analysis lines hidden from testing', n === 0, n ? `${n} gap analysis line${n === 1 ? ' is' : 's are'} removed from view. Restore them before real records go in so the gap analysis is complete.` : 'Every gap shows in the gap analysis.', '/compliance/gaps/removed'); }
  add('purge', 'Permanent employee delete turned off', s.allow_employee_delete !== '1', s.allow_employee_delete === '1' ? 'Owners can still permanently delete employees (meant for testing). Turn it off in Company Settings before real employees start, so personnel history is kept.' : 'Employee records are protected; people who leave are deactivated.', '/admin/settings');
  add('logo', 'Company logo uploaded', !!s.logo_file_id, s.logo_file_id ? 'Logo is set.' : 'Upload the BackBreakersNW logo in Company Settings.', '/admin/settings');
  const url = process.env.APP_URL || s.app_url || '';
  add('url', 'Web address set (https)', /^https:\/\//.test(url), url ? `People open Crew Central at ${url}.` : 'Set the web address in Company Settings (or APP_URL) so email links work.', '/admin/settings');
  const smtp = !!(process.env.SMTP_HOST && process.env.SMTP_FROM);
  add('email', 'Email delivery configured', smtp, smtp ? 'Notifications and invitations can be emailed.' : 'SMTP settings are not set, so nothing can be emailed (invitations must be copied by hand). See the Unraid guide.', null, true);
  const owners = n("SELECT COUNT(*) c FROM users u JOIN roles r ON r.id = u.role_id WHERE r.key = 'owner' AND u.status = 'active' AND u.is_demo = 0");
  add('owners', 'At least two real Owner accounts', owners >= 2, `${owners} active Owner account(s), not counting DEMO. Two owners means the company is never locked out.`, '/admin/employees?all=1');
  const admins = db.prepare(`SELECT u.legal_name, u.preferred_name, u.mfa_enabled FROM users u WHERE u.status = 'active' AND u.is_demo = 0
    AND u.role_id IN (SELECT role_id FROM role_permissions WHERE permission = 'dashboard.admin') ORDER BY u.legal_name`).all();
  const noMfa = admins.filter((u) => !u.mfa_enabled);
  add('mfa', 'Two-step sign-in on for every administrator', admins.length > 0 && noMfa.length === 0,
    noMfa.length ? `Not yet turned on for: ${noMfa.map(displayName).join(', ')}. Each person turns it on from their Profile.` : admins.length ? 'Every administrator uses two-step sign-in.' : 'No real administrator accounts yet.', '/profile');
  const contacts = n("SELECT COUNT(*) c FROM emergency_contacts WHERE status = 'active'");
  add('em_contacts', 'Emergency contacts entered', contacts > 0, contacts ? `${contacts} active emergency contact(s).` : 'Add company emergency contacts in the Emergency Center.', '/admin/emergency');
  const procs = db.prepare("SELECT status, COUNT(*) c FROM emergency_procedures WHERE status <> 'archived' GROUP BY status").all();
  const pub = (procs.find((x) => x.status === 'published') || { c: 0 }).c; const drafts = (procs.find((x) => x.status === 'draft') || { c: 0 }).c;
  add('em_procs', 'Emergency procedures written and approved', pub > 0 && drafts === 0,
    `${pub} published, ${drafts} still in draft. Management must write each guide; Crew Central does not supply emergency instructions. Archive any you will not use.`, '/admin/emergency');
  const ret = n('SELECT COUNT(*) c FROM retention_policies WHERE period_unit IS NULL');
  add('retention', 'Record retention periods set', ret === 0, ret ? `${ret} record category(ies) have no retention period yet. Set them with your advisor.` : 'Every record category has a retention period.', '/admin/retention');
  const sugg = n("SELECT COUNT(*) c FROM compliance_requirements WHERE is_suggested = 1 AND confirmed_at IS NULL AND status = 'inactive'");
  add('requirements', 'Suggested compliance requirements reviewed', sugg === 0, sugg ? `${sugg} suggested requirement(s) are still waiting for a decision.` : 'Every suggested requirement has been reviewed.', '/compliance/requirements');
  const pendingDrivers = n("SELECT COUNT(*) c FROM driver_profiles d JOIN users u ON u.id = d.user_id WHERE d.status = 'pending' AND u.status = 'active'");
  add('drivers', 'Driver authorization decisions recorded', pendingDrivers === 0, pendingDrivers ? `${pendingDrivers} driver(s) still pending a decision.` : 'No driver decisions pending.', '/compliance/drivers');
  const starter = db.prepare("SELECT title, draft_content FROM courses WHERE is_starter = 1 AND status = 'draft'").all();
  const placeholder = starter.filter((c) => T.PLACEHOLDER.test(c.draft_content || ''));
  add('courses', 'Starter training courses reviewed', placeholder.length === 0,
    placeholder.length ? `${placeholder.length} starter course(s) still contain placeholder text. Write, publish or archive each one.` : 'No starter course has placeholder text left.', '/admin/training', true);
  const backups = listBackups(req.app.locals.backupDir);
  const newest = backups[0];
  const ageH = newest ? (Date.now() - Date.parse(newest.name.replace('crew-central-', '').replace(/T(\d\d)-(\d\d)-(\d\d)-(\d+)Z/, 'T$1:$2:$3.$4Z'))) / 3600e3 : null;
  add('backup', 'Recent verified backup', !!newest && newest.ok && ageH !== null && ageH < 48,
    newest ? `Newest backup ${newest.name.replace('crew-central-', '')} (${newest.ok ? 'verified' : 'FAILED its check'}${ageH !== null ? `, ${Math.round(ageH)} hours ago` : ''}).` : 'No backup yet. Use Back up now in Company Settings.', '/admin/settings');
  const rt = one("SELECT l.*, u.legal_name, u.preferred_name FROM launch_checks l JOIN users u ON u.id = l.done_by WHERE l.key = 'restore_test'");
  const rtAge = rt ? (Date.now() - Date.parse(rt.done_at)) / 86400e3 : null;
  add('restore', 'Restore test passed in the last 90 days', !!rt && rtAge < 90,
    rt ? `Last restore test ${fmtDateTime(rt.done_at)} by ${displayName(rt)}: ${rt.note}` : 'Run the restore test below. It proves a backup can actually be brought back.', null);
  return out;
}

r.get('/admin/launch', perm('dashboard.admin'), (req, res) => {
  const { db } = req.app.locals;
  const checks = autoChecks(req);
  const manual = MANUAL.map(([key, title, help]) => ({ key, title, help, done: db.prepare('SELECT l.*, u.legal_name, u.preferred_name FROM launch_checks l JOIN users u ON u.id = l.done_by WHERE l.key = ?').get(key) }));
  const can = req.user.permissions.has('settings.manage');
  const total = checks.length + manual.length; const done = checks.filter((c) => c.ok).length + manual.filter((m) => m.done).length;
  const backups = listBackups(req.app.locals.backupDir);
  res.page({
    title: 'Launch Readiness',
    body: html`<h1>Launch Readiness</h1>
    <p class="lead">${done} of ${total} items ready. Complete final testing before entering real employee information.</p>
    <p class="small muted">This checklist only reports on setup. It does not mean the company is legally compliant; confirm requirements with your own advisors.</p>
    <section class="card"><h2>Checked Automatically</h2>
      <ul class="launch-list">${checks.map((c) => html`<li class="${c.ok ? 'is-ok' : ''}">${c.ok ? pill('Ready', 'ok') : pill(c.warn ? 'Recommended' : 'To do', c.warn ? 'warn' : 'critical')}
        <span><b>${c.title}</b><br><span class="small">${c.detail}</span>${c.link && !c.ok ? html` <a class="small" href="${c.link}">Open</a>` : ''}</span></li>`)}</ul>
    </section>
    <section class="card"><h2>Restore Test</h2>
      <p class="small">Opens the newest backup in a separate scratch copy with this version of Crew Central, checks it for damage, compares record counts with the live system and re-checks a sample of uploaded files. Your live records are not touched.</p>
      ${req.user.permissions.has('data.export') ? html`<form method="post" action="/admin/launch/restore-test" data-once>${csrfField(req)}<button class="btn">${backups.length ? 'Test the newest backup' : 'Back up now and test it'}</button></form>` : html`<p class="small muted">Requires the data export permission.</p>`}
    </section>
    <section class="card"><h2>Confirmed by an Administrator</h2>
      <ul class="launch-list">${manual.map((m) => html`<li class="${m.done ? 'is-ok' : ''}">${m.done ? pill('Done', 'ok') : pill('To do', 'critical')}
        <span><b>${m.title}</b><br><span class="small">${m.help}</span>
        ${m.done ? html`<br><span class="small muted">Recorded ${fmtDateTime(m.done.done_at)} by ${displayName(m.done)}${m.done.note ? `: ${m.done.note}` : ''}</span>` : ''}
        ${can ? html`<form method="post" action="/admin/launch/checks/${m.key}" class="inline-form">${csrfField(req)}
          ${m.done ? html`<button class="btn btn-quiet btn-sm" name="undo" value="1">Mark not done</button>` : html`<input name="note" maxlength="300" placeholder="Note (optional)" aria-label="Note for ${m.title}"><button class="btn btn-sm">Mark done</button>`}</form>` : ''}</span></li>`)}</ul>
    </section>
    <section class="card"><h2>Guides</h2><ul class="link-list">
      <li><a href="/help/admin">Administrator guide</a></li><li><a href="/help/employee">Employee guide</a></li><li><a href="/help/backup">Backup and restore guide</a></li><li><a href="/install">Install the app (share with employees)</a></li></ul></section>`,
  });
});

r.post('/admin/launch/checks/:key', perm('settings.manage'), (req, res) => {
  const { db, audit } = req.app.locals;
  const m = MANUAL.find(([k]) => k === req.params.key);
  if (!m) return res.status(404).send('Not found');
  const before = db.prepare('SELECT * FROM launch_checks WHERE key = ?').get(m[0]);
  if (req.body.undo) {
    db.prepare('DELETE FROM launch_checks WHERE key = ?').run(m[0]);
    audit.log(req, 'launch.check_cleared', { entityType: 'launch_check', entityId: m[0], before });
  } else {
    const note = str(req.body.note, 300) || null;
    db.prepare('INSERT OR REPLACE INTO launch_checks (key, done_by, done_at, note) VALUES (?,?,?,?)').run(m[0], req.user.id, nowIso(), note);
    audit.log(req, 'launch.check_done', { entityType: 'launch_check', entityId: m[0], before, after: { note } });
  }
  res.redirect('/admin/launch');
});

r.post('/admin/launch/restore-test', perm('data.export'), async (req, res, next) => {
  const { db, audit, dataDir, backupDir } = req.app.locals;
  try {
    let list = listBackups(backupDir);
    if (!list.length) {
      const out = await runBackup({ dataDir, backupDir, keep: Number(process.env.BACKUP_KEEP) || 30 });
      audit.log(req, 'backup.completed', { entityType: 'backup', entityId: path.basename(out.dest), after: { integrity: out.integrity, manual: true } });
      list = listBackups(backupDir);
    }
    const v = verifyBackup(path.join(backupDir, list[0].name), { liveDb: db });
    const grew = v.tables.filter((t) => t.live !== null && t.backup > t.live).map((t) => t.table);
    const note = `${v.backup.replace('crew-central-', '')}: integrity ${v.integrity || 'unknown'}, ${v.records || 0} records in ${v.tables.length} tables, ${v.filesChecked} of ${v.totalFiles || 0} uploaded files spot-checked${v.problems.length ? `; problems: ${v.problems.slice(0, 3).join('; ')}` : ''}.`;
    audit.log(req, v.ok ? 'backup.restore_test_passed' : 'backup.restore_test_failed', { entityType: 'backup', entityId: v.backup, after: { note, tablesWithMoreRowsThanLive: grew } });
    if (v.ok) db.prepare('INSERT OR REPLACE INTO launch_checks (key, done_by, done_at, note) VALUES (?,?,?,?)').run('restore_test', req.user.id, nowIso(), note);
    res.flash(v.ok ? 'ok' : 'error', v.ok ? `Restore test passed. ${note}` : `Restore test FAILED. ${note}`);
    res.redirect('/admin/launch');
  } catch (e) { next(e); }
});

module.exports = r;
module.exports.autoChecks = autoChecks;
module.exports.MANUAL = MANUAL;
