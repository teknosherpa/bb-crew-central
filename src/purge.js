'use strict';
// Permanent deletion of an employee, for Owners while the company is testing Crew Central (it can be switched off in
// Company Settings and Launch readiness flags it while it is on).
//
// What happens, in one database transaction:
//  - Things that exist only for the person are removed: sign-ins, invitation links, notifications, queued email,
//    location and department memberships, calendar links, correction requests, management notes, status and
//    permission-level history, and files attached to their employee record (photo, uploads).
//  - Everywhere else they appear (jobs, incidents, inspections, training, time off, acknowledgments, approvals and so
//    on) the reference is moved to a single "Deleted employee" placeholder, so company records stay consistent.
//  - The permanent audit log is not changed (it is tamper-evident); a final entry records the deletion.
// The database's protective triggers are lifted only inside this transaction and restored before it commits.
const fs = require('fs');
const path = require('path');
const { nowIso } = require('./util');

const PLACEHOLDER_EMAIL = 'deleted-employee@invalid';
const PERSONAL = ['sessions', 'trusted_devices', 'pretrip_drafts', 'auth_tokens', 'notifications', 'email_outbox', 'user_locations', 'user_departments', 'calendar_feeds', 'company_calendar_feeds',
  'correction_requests', 'management_notes', 'employee_status_history', 'role_history', 'announcement_recipients', 'admin_tasks', 'push_subscriptions'];

function placeholderId(db) {
  const hit = db.prepare('SELECT id FROM users WHERE email = ?').get(PLACEHOLDER_EMAIL);
  if (hit) return hit.id;
  const role = db.prepare("SELECT id FROM roles WHERE key = 'crew'").get() || db.prepare('SELECT id FROM roles ORDER BY rank LIMIT 1').get();
  const now = nowIso();
  return Number(db.prepare(`INSERT INTO users (employee_number, legal_name, email, role_id, status, created_at, updated_at)
    VALUES ('DELETED', 'Deleted employee', ?, ?, 'deactivated', ?, ?)`).run(PLACEHOLDER_EMAIL, role.id, now, now).lastInsertRowid);
}

function purgeEmployee(db, userId, { uploadDir } = {}) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((x) => x.name);
  const cols = (t) => db.prepare(`PRAGMA table_info("${t}")`).all().map((c) => c.name);
  const removedFiles = [];
  let moved = 0; let removed = 0;
  db.transaction(() => {
    const ph = placeholderId(db);
    if (ph === userId) throw new Error('The placeholder cannot be deleted.');
    const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name <> 'audit_log' AND sql IS NOT NULL").all();
    triggers.forEach((tr) => db.exec(`DROP TRIGGER "${tr.name}"`));
    try {
      db.prepare('UPDATE users SET photo_file_id = NULL WHERE id = ?').run(userId);
      if (tables.includes('sm_crew_members')) db.prepare("UPDATE sm_crew_members SET user_id = NULL, matched_by = CASE WHEN matched_by = ? THEN NULL ELSE matched_by END, match_note = 'Employee deleted' WHERE user_id = ? OR matched_by = ?").run(userId, userId, userId);
      for (const t of PERSONAL) if (tables.includes(t) && cols(t).includes('user_id')) removed += db.prepare(`DELETE FROM "${t}" WHERE user_id = ?`).run(userId).changes;
      // Files attached to the employee record itself.
      const files = db.prepare("SELECT id, stored_name FROM files WHERE entity_type = 'user' AND entity_id = ?").all(userId);
      for (const f of files) {
        for (const t of tables) for (const fk of db.prepare(`PRAGMA foreign_key_list("${t}")`).all().filter((k) => k.table === 'files')) {
          const nullable = !db.prepare(`PRAGMA table_info("${t}")`).all().find((c) => c.name === fk.from).notnull;
          if (nullable) db.prepare(`UPDATE "${t}" SET "${fk.from}" = NULL WHERE "${fk.from}" = ?`).run(f.id);
          else db.prepare(`DELETE FROM "${t}" WHERE "${fk.from}" = ?`).run(f.id);
        }
        db.prepare('DELETE FROM files WHERE id = ?').run(f.id);
        removedFiles.push(f.stored_name);
      }
      // Every other reference moves to the placeholder. Rows that would duplicate one the placeholder already has
      // (for example the same acknowledgment) are removed instead.
      for (const t of tables) {
        if (t === 'users') continue;
        for (const fk of db.prepare(`PRAGMA foreign_key_list("${t}")`).all().filter((k) => k.table === 'users')) {
          moved += db.prepare(`UPDATE OR IGNORE "${t}" SET "${fk.from}" = ? WHERE "${fk.from}" = ?`).run(ph, userId).changes;
          removed += db.prepare(`DELETE FROM "${t}" WHERE "${fk.from}" = ?`).run(userId).changes;
        }
      }
      // Self-references on the users table (for example created_by).
      for (const fk of db.prepare('PRAGMA foreign_key_list(users)').all().filter((k) => k.table === 'users')) db.prepare(`UPDATE users SET "${fk.from}" = ? WHERE "${fk.from}" = ?`).run(ph, userId);
      for (const c of ['created_by']) if (cols('users').includes(c)) db.prepare(`UPDATE users SET ${c} = ? WHERE ${c} = ?`).run(ph, userId);
      db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    } finally {
      triggers.forEach((tr) => db.exec(tr.sql));
    }
  })();
  // Remove the stored copies of deleted files from disk (after the database change is safely committed).
  if (uploadDir) for (const name of removedFiles) { try { fs.unlinkSync(path.join(uploadDir, path.basename(name))); } catch { /* already gone */ } }
  return { moved, removed, files: removedFiles.length };
}

module.exports = { purgeEmployee, placeholderId, PLACEHOLDER_EMAIL };
