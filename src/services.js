'use strict';
const { nowIso, pad } = require('./util');

function makeServices(db, audit) {
  const getSettingsStmt = db.prepare('SELECT key, value FROM settings');
  function settings() {
    const o = {};
    for (const r of getSettingsStmt.all()) o[r.key] = r.value ?? '';
    return o;
  }

  const insNotif = db.prepare('INSERT INTO notifications (user_id, kind, title, body, link, priority, created_at) VALUES (?,?,?,?,?,?,?)');
  function notify(userIds, { kind, title, body = null, link = null, priority = 'normal' }) {
    const at = nowIso();
    const tx = db.transaction((ids) => { for (const id of ids) insNotif.run(id, kind, title, body, link, priority, at); });
    tx([...new Set(userIds)]);
  }
  const unreadStmt = db.prepare('SELECT COUNT(*) c FROM notifications WHERE user_id = ? AND read_at IS NULL');
  const unreadCount = (userId) => unreadStmt.get(userId).c;

  function usersWithPermission(perm) {
    return db.prepare(`SELECT u.id FROM users u JOIN role_permissions rp ON rp.role_id = u.role_id
      WHERE rp.permission = ? AND u.status = 'active'`).all(perm).map((r) => r.id);
  }

  const hasDemoStmt = db.prepare('SELECT EXISTS(SELECT 1 FROM users WHERE is_demo = 1) OR EXISTS(SELECT 1 FROM announcements WHERE is_demo = 1) d');
  const hasDemoData = () => !!hasDemoStmt.get().d;

  function nextNumber(table, prefix, width = 4) {
    const row = db.prepare(`SELECT number FROM ${table} WHERE number LIKE ? ORDER BY id DESC LIMIT 1`).get(`${prefix}%`);
    const n = row ? parseInt(row.number.slice(prefix.length), 10) + 1 : 1;
    return `${prefix}${pad(n, width)}`;
  }
  function nextEmployeeNumber() {
    const row = db.prepare("SELECT employee_number FROM users ORDER BY id DESC LIMIT 1").get();
    const n = row ? parseInt(row.employee_number.replace(/\D/g, ''), 10) + 1 : 1;
    return `EMP-${pad(n)}`;
  }

  // ----- Announcement audience -----
  function resolveAudience(annId) {
    const a = db.prepare('SELECT audience_type FROM announcements WHERE id = ?').get(annId);
    const refs = db.prepare('SELECT kind, ref_id FROM announcement_audience WHERE announcement_id = ?').all(annId);
    const ids = (k) => refs.filter((r) => r.kind === k).map((r) => r.ref_id);
    let rows;
    if (a.audience_type === 'all') {
      rows = db.prepare("SELECT id FROM users WHERE status IN ('active','invited')").all();
    } else if (a.audience_type === 'locations') {
      const l = ids('location'); if (!l.length) return [];
      const ph = l.map(() => '?').join(',');
      rows = db.prepare(`SELECT id FROM users WHERE status IN ('active','invited') AND (primary_location_id IN (${ph})
        OR id IN (SELECT user_id FROM user_locations WHERE location_id IN (${ph})))`).all(...l, ...l);
    } else if (a.audience_type === 'departments') {
      const d = ids('department'); if (!d.length) return [];
      const ph = d.map(() => '?').join(',');
      rows = db.prepare(`SELECT id FROM users WHERE status IN ('active','invited') AND (primary_department_id IN (${ph})
        OR id IN (SELECT user_id FROM user_departments WHERE department_id IN (${ph})))`).all(...d, ...d);
    } else {
      const u = ids('user'); if (!u.length) return [];
      rows = db.prepare(`SELECT id FROM users WHERE status IN ('active','invited') AND id IN (${u.map(() => '?').join(',')})`).all(...u);
    }
    return rows.map((r) => r.id);
  }

  // Snapshot recipients at publication so acknowledgment reports show exactly who was required.
  function addRecipients(annId, userIds) {
    const ins = db.prepare('INSERT OR IGNORE INTO announcement_recipients (announcement_id, user_id, added_at) VALUES (?,?,?)');
    const at = nowIso(); let added = [];
    db.transaction(() => { for (const id of userIds) if (ins.run(annId, id, at).changes) added.push(id); })();
    return added;
  }

  function publishNow(annId, req) {
    const at = nowIso();
    db.prepare("UPDATE announcements SET status = 'published', published_at = ?, updated_at = ? WHERE id = ?").run(at, at, annId);
    const recips = addRecipients(annId, resolveAudience(annId));
    const a = db.prepare(`SELECT a.*, v.title FROM announcements a JOIN announcement_versions v
      ON v.announcement_id = a.id AND v.version = a.current_version WHERE a.id = ?`).get(annId);
    const urgent = ['Urgent', 'Critical Safety Alert'].includes(a.priority);
    notify(recips, {
      kind: 'announcement',
      title: `${a.priority === 'Critical Safety Alert' ? 'CRITICAL SAFETY ALERT: ' : ''}${a.title}`,
      body: a.requires_ack ? 'Your acknowledgment is required.' : null,
      link: `/announcements/${annId}`,
      priority: urgent ? 'urgent' : 'normal',
    });
    audit.log(req, 'announcement.published', { entityType: 'announcement', entityId: annId, after: { number: a.number, title: a.title, recipients: recips.length } });
    return recips.length;
  }

  function publishDue() {
    const due = db.prepare("SELECT id FROM announcements WHERE status = 'scheduled' AND publish_at <= ?").all(nowIso());
    for (const { id } of due) publishNow(id, { systemActor: 'System (scheduled publication)' });
    return due.length;
  }

  return { settings, notify, unreadCount, usersWithPermission, hasDemoData, nextNumber, nextEmployeeNumber, resolveAudience, addRecipients, publishNow, publishDue };
}

const ANN_CATEGORIES = ['General Company News', 'Operational Updates', 'Safety Alerts', 'Policy Updates', 'Regulatory Updates',
  'Training Updates', 'Employee Recognition', 'Company Events', 'Urgent Notifications'];
const ANN_PRIORITIES = ['Informational', 'Important', 'Urgent', 'Critical Safety Alert'];
const PRIORITY_RANK = { 'Critical Safety Alert': 4, Urgent: 3, Important: 2, Informational: 1 };

module.exports = { makeServices, ANN_CATEGORIES, ANN_PRIORITIES, PRIORITY_RANK };
