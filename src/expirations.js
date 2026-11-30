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
  // Vehicles: registration, annual inspection and preventative maintenance
  sent += require('./routes/maintenance').fleetReminders(locals, today);
  return sent;
}

module.exports = { checkExpirations, parseThresholds, daysBetween };
