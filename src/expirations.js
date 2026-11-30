'use strict';
// Hourly check of document expiration and review dates against each document's reminder schedule.
// Each (document, date, threshold) notice is sent once, recorded in expiration_notices.
const { nowIso, pacificToday } = require('./util');

function daysBetween(fromYmd, toYmd) {
  return Math.round((new Date(`${toYmd}T00:00:00Z`) - new Date(`${fromYmd}T00:00:00Z`)) / 864e5);
}
function parseThresholds(s) {
  return [...new Set(String(s || '').split(',').map((x) => parseInt(x, 10)).filter(Number.isFinite))].sort((a, b) => b - a);
}

function checkExpirations(locals, today = pacificToday()) {
  const { db, svc } = locals;
  const defaults = svc.settings().default_reminder_days;
  const docs = db.prepare("SELECT * FROM documents WHERE status = 'active' AND (expiration_date IS NOT NULL OR review_date IS NOT NULL)").all();
  const seen = db.prepare('SELECT 1 FROM expiration_notices WHERE entity_type = ? AND entity_id = ? AND kind = ? AND due_date = ? AND threshold = ?');
  const mark = db.prepare('INSERT OR IGNORE INTO expiration_notices (entity_type, entity_id, kind, due_date, threshold, sent_at) VALUES (?,?,?,?,?,?)');
  let sent = 0;
  for (const d of docs) {
    const thresholds = parseThresholds(d.reminder_days || defaults);
    for (const [kind, date] of [['expiration', d.expiration_date], ['review', d.review_date]]) {
      if (!date) continue;
      const left = daysBetween(today, date);
      // The most urgent threshold already reached (e.g. 12 days left -> the 14-day notice).
      const hit = thresholds.filter((t) => left <= t).pop();
      if (hit === undefined || seen.get('document', d.id, kind, date, hit)) continue;
      // Skip stale earlier thresholds: only the current one is sent.
      const recipients = d.renewal_owner_id && db.prepare("SELECT 1 FROM users WHERE id = ? AND status = 'active'").get(d.renewal_owner_id)
        ? [d.renewal_owner_id]
        : svc.usersWithPermission(d.is_regulatory ? 'documents.regulatory' : 'documents.manage');
      const what = kind === 'expiration' ? 'expires' : 'is due for review';
      const when = left > 0 ? `in ${left} day${left === 1 ? '' : 's'} (${date})` : left === 0 ? `today (${date})` : `${-left} day${left === -1 ? '' : 's'} ago (${date})`;
      const verb = left < 0 ? (kind === 'expiration' ? 'expired' : 'was due for review') : what;
      svc.notify(recipients, {
        kind: 'expiration',
        title: `${d.title} ${verb} ${when}`,
        body: `${d.number} · ${d.category}. ${kind === 'expiration' ? 'Upload the renewed document as a new version when it arrives.' : 'Review it and publish a new version or update the review date.'}`,
        link: `/admin/documents/${d.id}`,
        priority: left <= 0 && kind === 'expiration' ? 'urgent' : 'normal',
      });
      for (const t of thresholds.filter((x) => left <= x)) mark.run('document', d.id, kind, date, t, nowIso());
      sent++;
    }
  }
  // Certifications and refresher training: the employee and training managers at their locations.
  const certDays = parseThresholds(svc.settings().cert_reminder_days || '60,30,14,0');
  const ops = require('./ops');
  const managersFor = (uid) => { const s = new Set(); for (const l of ops.userLocs(db, uid)) ops.usersFor(db, 'training.manage', l, uid).forEach((x) => s.add(x)); return [...s]; };
  const due = [
    ...db.prepare("SELECT c.id, c.user_id, c.name, c.expires_date due FROM certifications c JOIN users u ON u.id = c.user_id AND u.status = 'active' WHERE c.status = 'active' AND c.expires_date IS NOT NULL").all().map((x) => ({ ...x, type: 'certification', link: '/training', what: `Certification ${x.name}` })),
    ...db.prepare(`SELECT t.id, t.user_id, c.title name, t.expires_on due, t.course_id FROM training_completions t JOIN courses c ON c.id = t.course_id AND c.status = 'published' JOIN users u ON u.id = t.user_id AND u.status = 'active'
      WHERE t.expires_on IS NOT NULL AND t.id = (SELECT MAX(id) FROM training_completions y WHERE y.course_id = t.course_id AND y.user_id = t.user_id)`).all().map((x) => ({ ...x, type: 'training', link: `/training/courses/${x.course_id}`, what: `Refresher training: ${x.name}` })),
  ];
  for (const x of due) {
    const left = daysBetween(today, x.due);
    const hit = certDays.filter((t) => left <= t).pop();
    if (hit === undefined || seen.get(x.type, x.id, 'expiration', x.due, hit)) continue;
    const when = left > 0 ? `expires in ${left} day${left === 1 ? '' : 's'} (${x.due})` : left === 0 ? `expires today (${x.due})` : `expired ${-left} day${left === -1 ? '' : 's'} ago (${x.due})`;
    svc.notify([x.user_id, ...managersFor(x.user_id)], { kind: 'expiration', title: `${x.what} ${when}`, link: x.link, priority: left < 0 ? 'urgent' : 'normal' });
    for (const t of certDays.filter((y) => left <= y)) mark.run(x.type, x.id, 'expiration', x.due, t, nowIso());
    sent++;
  }
  // Driver qualification records and custom renewal items (UTC Audit & Compliance Center).
  const compDays = parseThresholds(svc.settings().compliance_reminder_days || '90,60,30,14,7,0,-7');
  for (const x of require('./compliance').renewals(db, { includeAll: true }).filter((y) => y.entity_type === 'dq_record' || y.entity_type === 'renewal_item')) {
    const left = daysBetween(today, x.due);
    const hit = compDays.filter((t) => left <= t).pop();
    if (hit === undefined || seen.get(x.entity_type, x.entity_id, x.kind, x.due, hit)) continue;
    const resp = x.responsible_id && db.prepare("SELECT 1 FROM users WHERE id = ? AND status = 'active'").get(x.responsible_id) ? [x.responsible_id] : [];
    const recipients = resp.length ? resp : svc.usersWithPermission(x.entity_type === 'dq_record' ? 'drivers.manage' : 'compliance.manage');
    const when = left > 0 ? `due in ${left} day${left === 1 ? '' : 's'} (${x.due})` : left === 0 ? `due today (${x.due})` : `overdue by ${-left} day${left === -1 ? '' : 's'} (${x.due})`;
    svc.notify(recipients, { kind: 'expiration', title: `${x.label} ${when}`, body: `${x.type} · ${x.category}. Record the renewal in the Audit & Compliance Center when it is done.`, link: x.link, priority: left < 0 ? 'urgent' : 'normal' });
    for (const t of compDays.filter((y) => left <= y)) mark.run(x.entity_type, x.entity_id, x.kind, x.due, t, nowIso());
    sent++;
  }
  // Vehicles: registration, annual inspection and preventative maintenance
  sent += require('./routes/maintenance').fleetReminders(locals, today);
  return sent;
}

module.exports = { checkExpirations, parseThresholds, daysBetween };
