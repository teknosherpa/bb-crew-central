'use strict';
const { nowIso, pad } = require('./util');

function makeServices(db, audit, email = null) {
  const getSettingsStmt = db.prepare('SELECT key, value FROM settings');
  function settings() {
    const o = {};
    for (const r of getSettingsStmt.all()) o[r.key] = r.value ?? '';
    return o;
  }

  const insNotif = db.prepare('INSERT INTO notifications (user_id, kind, title, body, link, priority, created_at) VALUES (?,?,?,?,?,?,?)');
  const IMPORTANT_KINDS = new Set(['reminder', 'request', 'document', 'expiration', 'backup', 'form']);
  function wantsEmail(level, kind, priority, body) {
    if (priority === 'urgent') return true;
    if (level === 'urgent_only') return false;
    if (level === 'all') return true;
    return IMPORTANT_KINDS.has(kind) || /acknowledgment is required/i.test(body || '');
  }
  function notify(userIds, { kind, title, body = null, link = null, priority = 'normal' }) {
    const at = nowIso();
    const appUrl = (process.env.APP_URL || settings().app_url || '').replace(/\/$/, '');
    const tx = db.transaction((ids) => {
      for (const id of ids) {
        const nid = insNotif.run(id, kind, title, body, link, priority, at).lastInsertRowid;
        if (!email || !email.configured()) continue;
        const u = db.prepare(`SELECT u.email, u.status, COALESCE(p.email_level, 'important') level FROM users u
          LEFT JOIN notification_prefs p ON p.user_id = u.id WHERE u.id = ?`).get(id);
        if (!u || u.status !== 'active' || !wantsEmail(u.level, kind, priority, body)) continue;
        const text = [title, body, link && appUrl ? `Open in Crew Central: ${appUrl}${link}` : 'Open Crew Central to see the details.', '',
          '— BackBreakersNW Crew Central. This is an automated message; please do not reply.',
          'You are not expected to read or respond to routine work messages outside your working hours.'].filter((x) => x !== null).join('\n');
        email.enqueue({ notificationId: Number(nid), userId: id, to: u.email, subject: `${priority === 'urgent' ? 'URGENT: ' : ''}${title}`, body: text, priority });
      }
    });
    const ids = [...new Set(userIds)];
    tx(ids);
    if (push && ids.length) {
      // Messages from one conversation replace each other on the lock screen instead of piling up.
      const tag = kind === 'message' && link ? link.split('#')[0] : null;
      push.send(ids, { title, body, link, priority, tag }).catch(() => {});
    }
  }
  let push = null;
  const setPush = (p) => { push = p; };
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
    // Next EMP-number after the highest one in use. Numbers an Owner typed in another format are skipped over.
    const nums = db.prepare("SELECT employee_number e FROM users WHERE employee_number LIKE 'EMP-%'").all().map((r) => parseInt(r.e.slice(4), 10)).filter(Number.isFinite);
    let n = (nums.length ? Math.max(...nums) : 0) + 1;
    const taken = db.prepare('SELECT 1 FROM users WHERE lower(employee_number) = lower(?)');
    while (taken.get(`EMP-${pad(n)}`)) n++;
    return `EMP-${pad(n)}`;
  }

  // ----- Audience resolution (announcements, documents, forms) -----
  const AUD = {
    announcement: ['announcements', 'announcement_audience', 'announcement_id'],
    document: ['documents', 'document_audience', 'document_id'],
    form: ['forms', 'form_audience', 'form_id'],
  };
  function resolveAudience(annId, entity = 'announcement') {
    const [table, audTable, col] = AUD[entity];
    const a = db.prepare(`SELECT audience_type FROM ${table} WHERE id = ?`).get(annId);
    if (!a || a.audience_type === 'none') return [];
    const refs = db.prepare(`SELECT kind, ref_id FROM ${audTable} WHERE ${col} = ?`).all(annId);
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

  // Generic recipient snapshot for documents (recipients only ever grow).
  function addRecipientsFor(entity, id, userIds) {
    if (entity === 'announcement') return addRecipients(id, userIds);
    const [table, col] = { document: ['document_recipients', 'document_id'] }[entity];
    const ins = db.prepare(`INSERT OR IGNORE INTO ${table} (${col}, user_id, added_at) VALUES (?,?,?)`);
    const at = nowIso(); const added = [];
    db.transaction(() => { for (const u of userIds) if (ins.run(id, u, at).changes) added.push(u); })();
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

  function saveAudience(entity, id, type, refs) {
    const [, audTable, col] = AUD[entity];
    db.prepare(`DELETE FROM ${audTable} WHERE ${col} = ?`).run(id);
    const kind = { locations: 'location', departments: 'department', users: 'user' }[type];
    if (kind) { const ins = db.prepare(`INSERT INTO ${audTable} (${col}, kind, ref_id) VALUES (?,?,?)`); refs.forEach((x) => ins.run(id, kind, x)); }
  }
  function audienceText(entity, id, type) {
    if (type === 'all') return 'Everyone';
    if (type === 'none') return 'Management only (not assigned)';
    const [, audTable, col] = AUD[entity];
    return db.prepare(`SELECT COALESCE(l.name, d.name, u.legal_name) name FROM ${audTable} x
      LEFT JOIN locations l ON x.kind = 'location' AND l.id = x.ref_id LEFT JOIN departments d ON x.kind = 'department' AND d.id = x.ref_id
      LEFT JOIN users u ON x.kind = 'user' AND u.id = x.ref_id WHERE x.${col} = ?`).all(id).map((r) => r.name).join(', ');
  }

  return { setPush, settings, notify, unreadCount, usersWithPermission, hasDemoData, nextNumber, nextEmployeeNumber, resolveAudience, saveAudience, audienceText, addRecipients, addRecipientsFor, publishNow, publishDue };
}

const ANN_CATEGORIES = ['General Company News', 'Operational Updates', 'Safety Alerts', 'Policy Updates', 'Regulatory Updates',
  'Training Updates', 'Employee Recognition', 'Company Events', 'Urgent Notifications'];
const ANN_PRIORITIES = ['Informational', 'Important', 'Urgent', 'Critical Safety Alert'];
const PRIORITY_RANK = { 'Critical Safety Alert': 4, Urgent: 3, Important: 2, Informational: 1 };

module.exports = { makeServices, ANN_CATEGORIES, ANN_PRIORITIES, PRIORITY_RANK };
