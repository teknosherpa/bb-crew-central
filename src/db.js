'use strict';
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { PERMISSIONS, DEFAULT_ROLES } = require('./perms');
const { makeAudit } = require('./audit');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY, value TEXT, updated_at TEXT, updated_by INTEGER
);

CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY,
  stored_name TEXT NOT NULL UNIQUE,
  original_name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  purpose TEXT NOT NULL,            -- logo | profile_photo | announcement_attachment
  entity_type TEXT, entity_id INTEGER,
  uploaded_by INTEGER, uploaded_at TEXT NOT NULL,
  archived_at TEXT
);

CREATE TABLE IF NOT EXISTS locations (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  address TEXT, phone TEXT, email TEXT, manager_user_id INTEGER,
  hours TEXT, instructions TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','archived')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS departments (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','archived')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS roles (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  rank INTEGER NOT NULL,            -- higher = more authority; owner 100
  is_system INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS role_permissions (
  role_id INTEGER NOT NULL REFERENCES roles(id),
  permission TEXT NOT NULL,
  PRIMARY KEY (role_id, permission)
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  employee_number TEXT NOT NULL UNIQUE,
  legal_name TEXT NOT NULL,
  preferred_name TEXT,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  phone TEXT,
  job_title TEXT,
  role_id INTEGER NOT NULL REFERENCES roles(id),
  primary_location_id INTEGER REFERENCES locations(id),
  primary_department_id INTEGER REFERENCES departments(id),
  hire_date TEXT, separation_date TEXT,
  birth_month_day TEXT,             -- MM-DD only; year never collected
  share_birthday INTEGER NOT NULL DEFAULT 0,
  share_anniversary INTEGER NOT NULL DEFAULT 0,
  directory_show_phone INTEGER NOT NULL DEFAULT 0,
  directory_show_email INTEGER NOT NULL DEFAULT 1,
  emergency_name TEXT, emergency_phone TEXT, emergency_relation TEXT,
  responsibilities TEXT,
  vehicle_classes TEXT,
  photo_file_id INTEGER REFERENCES files(id),
  status TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited','active','suspended','deactivated')),
  password_hash TEXT,
  mfa_secret TEXT, mfa_enabled INTEGER NOT NULL DEFAULT 0,
  is_demo INTEGER NOT NULL DEFAULT 0,
  last_login_at TEXT,
  created_at TEXT NOT NULL, created_by INTEGER, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS user_locations (user_id INTEGER NOT NULL REFERENCES users(id), location_id INTEGER NOT NULL REFERENCES locations(id), PRIMARY KEY (user_id, location_id));
CREATE TABLE IF NOT EXISTS user_departments (user_id INTEGER NOT NULL REFERENCES users(id), department_id INTEGER NOT NULL REFERENCES departments(id), PRIMARY KEY (user_id, department_id));

CREATE TABLE IF NOT EXISTS employee_status_history (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  from_status TEXT, to_status TEXT NOT NULL,
  reason TEXT, changed_by INTEGER, changed_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS role_history (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  from_role_id INTEGER, to_role_id INTEGER NOT NULL,
  reason TEXT, changed_by INTEGER, changed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,              -- sha256 of the cookie token
  user_id INTEGER NOT NULL REFERENCES users(id),
  csrf TEXT NOT NULL,
  mfa_pending INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, expires_at TEXT NOT NULL,
  ip TEXT, user_agent TEXT, revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS auth_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('invite','reset')),
  created_by INTEGER, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT
);
CREATE TABLE IF NOT EXISTS login_attempts (
  id INTEGER PRIMARY KEY, email TEXT, ip TEXT, success INTEGER NOT NULL, at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS management_notes (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  author_id INTEGER NOT NULL, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS correction_requests (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  field TEXT NOT NULL, current_value TEXT, requested_value TEXT NOT NULL, reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied')),
  reviewed_by INTEGER, reviewed_at TEXT, review_note TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS announcements (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  category TEXT NOT NULL,
  priority TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  requires_ack INTEGER NOT NULL DEFAULT 0,
  ack_due_at TEXT,
  audience_type TEXT NOT NULL CHECK (audience_type IN ('all','locations','departments','users')),
  status TEXT NOT NULL CHECK (status IN ('draft','scheduled','published','archived')),
  publish_at TEXT, published_at TEXT, expires_at TEXT, archived_at TEXT,
  current_version INTEGER NOT NULL DEFAULT 1,
  ack_version INTEGER NOT NULL DEFAULT 1,
  is_demo INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS announcement_versions (
  id INTEGER PRIMARY KEY,
  announcement_id INTEGER NOT NULL REFERENCES announcements(id),
  version INTEGER NOT NULL,
  title TEXT NOT NULL, body TEXT NOT NULL,
  change_note TEXT,
  edited_by INTEGER NOT NULL, created_at TEXT NOT NULL,
  UNIQUE (announcement_id, version)
);
CREATE TABLE IF NOT EXISTS announcement_audience (
  announcement_id INTEGER NOT NULL REFERENCES announcements(id),
  kind TEXT NOT NULL, ref_id INTEGER NOT NULL,
  PRIMARY KEY (announcement_id, kind, ref_id)
);
CREATE TABLE IF NOT EXISTS announcement_recipients (
  announcement_id INTEGER NOT NULL REFERENCES announcements(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  added_at TEXT NOT NULL,
  PRIMARY KEY (announcement_id, user_id)
);
CREATE TABLE IF NOT EXISTS announcement_views (
  announcement_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
  first_viewed_at TEXT NOT NULL, last_viewed_at TEXT NOT NULL, view_count INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (announcement_id, user_id)
);
CREATE TABLE IF NOT EXISTS announcement_acks (
  id INTEGER PRIMARY KEY,
  announcement_id INTEGER NOT NULL REFERENCES announcements(id),
  version INTEGER NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  acknowledged_at TEXT NOT NULL, ip TEXT,
  statement TEXT NOT NULL,
  UNIQUE (announcement_id, version, user_id)
);
CREATE TABLE IF NOT EXISTS announcement_reminders (
  id INTEGER PRIMARY KEY, announcement_id INTEGER NOT NULL, sent_by INTEGER NOT NULL,
  sent_at TEXT NOT NULL, recipient_count INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT, link TEXT,
  priority TEXT NOT NULL DEFAULT 'normal',
  created_at TEXT NOT NULL, read_at TEXT
);

CREATE TABLE IF NOT EXISTS report_runs (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  report_key TEXT NOT NULL, title TEXT NOT NULL, format TEXT NOT NULL,
  filters_json TEXT, row_count INTEGER NOT NULL,
  generated_by INTEGER NOT NULL, generated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  actor_id INTEGER, actor_name TEXT,
  action TEXT NOT NULL,
  entity_type TEXT, entity_id TEXT,
  before_json TEXT, after_json TEXT,
  reason TEXT, ip TEXT,
  prev_hash TEXT, hash TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;

-- Original acknowledgment content and records must never be altered.
CREATE TRIGGER IF NOT EXISTS ann_versions_no_update BEFORE UPDATE ON announcement_versions
BEGIN SELECT RAISE(ABORT, 'announcement versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS ann_versions_no_delete BEFORE DELETE ON announcement_versions
BEGIN SELECT RAISE(ABORT, 'announcement versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS ann_acks_no_update BEFORE UPDATE ON announcement_acks
BEGIN SELECT RAISE(ABORT, 'acknowledgments are immutable'); END;
CREATE TRIGGER IF NOT EXISTS ann_acks_no_delete BEFORE DELETE ON announcement_acks
BEGIN SELECT RAISE(ABORT, 'acknowledgments are immutable'); END;
CREATE TRIGGER IF NOT EXISTS status_hist_no_update BEFORE UPDATE ON employee_status_history
BEGIN SELECT RAISE(ABORT, 'status history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS status_hist_no_delete BEFORE DELETE ON employee_status_history
BEGIN SELECT RAISE(ABORT, 'status history is immutable'); END;
-- Employees are never hard-deleted; history must survive separation.
CREATE TRIGGER IF NOT EXISTS users_no_delete BEFORE DELETE ON users
BEGIN SELECT RAISE(ABORT, 'employee records cannot be deleted; deactivate instead'); END;

CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, read_at);
CREATE INDEX IF NOT EXISTS idx_recips_user ON announcement_recipients(user_id);
CREATE INDEX IF NOT EXISTS idx_acks_user ON announcement_acks(user_id);
`;

const INITIAL_LOCATIONS = ['Freeland, Washington', 'Oak Harbor, Washington'];
// Departments requested by ownership (2026-11-29). The spec's original eight are archived, not deleted.
const INITIAL_DEPARTMENTS = ['Admins', 'Managers', 'Team Leads', 'Crew Members'];
const SPEC_DEPARTMENTS = [
  'Moving Operations', 'Junk Removal Operations', 'Packing Services', 'Fleet and Maintenance',
  'Office and Administration', 'Sales and Customer Service', 'Training and Safety', 'Management',
];
const DEFAULT_SETTINGS = {
  company_name: 'BackBreakersNW Moving & Junk Removal',
  app_name: 'BackBreakersNW Crew Central',
  slogan: "We break our backs so you don't have to.",
  company_phone: '',
  company_email: '',
  company_address: '',
  operating_authority: '',
  report_confidentiality: 'CONFIDENTIAL — Internal business record of BackBreakersNW. Do not distribute without authorization.',
  report_footer: 'Generated by BackBreakersNW Crew Central',
  logo_file_id: '',
  emergency_contacts: '',
};

function open(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'uploads'), { recursive: true });
  const db = new Database(path.join(dataDir, 'crew-central.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.exec(SCHEMA);
  seedSystem(db);
  return db;
}

function seedSystem(db) {
  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    const insSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)');
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) insSetting.run(k, v, now);

    const hasLoc = db.prepare('SELECT COUNT(*) c FROM locations').get().c;
    if (!hasLoc) {
      const ins = db.prepare('INSERT INTO locations (name, created_at, updated_at) VALUES (?, ?, ?)');
      INITIAL_LOCATIONS.forEach((n) => ins.run(n, now, now));
    }
    // Migration 1: replace the starting department list with ownership's four departments.
    // Older installs keep their original departments as "archived" so no history is lost.
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 1').get()) {
      const ins = db.prepare("INSERT INTO departments (name, created_at, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET status = 'active', updated_at = excluded.updated_at");
      INITIAL_DEPARTMENTS.forEach((n) => ins.run(n, now, now));
      const arch = db.prepare("UPDATE departments SET status = 'archived', updated_at = ? WHERE name = ? AND status = 'active'");
      const archived = SPEC_DEPARTMENTS.filter((n) => arch.run(now, n).changes);
      if (archived.length) {
        makeAudit(db).log({ systemActor: 'System (update: department list)' }, 'department.list_replaced',
          { entityType: 'department', after: { active: INITIAL_DEPARTMENTS, archived }, reason: 'Ownership requested four departments: Admins, Managers, Team Leads, Crew Members' });
      }
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (1, ?)').run(now);
    }
    // Migration 2: singular department names, plus Office Personnel (ownership request 2026-11-30).
    // Renames keep the same department records, so existing assignments and history carry over.
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 2').get()) {
      const renames = [['Admins', 'Admin'], ['Managers', 'Manager'], ['Team Leads', 'Team Lead'], ['Crew Members', 'Crew Member']];
      const done = [];
      for (const [from, to] of renames) {
        const exists = db.prepare('SELECT 1 FROM departments WHERE name = ?').get(to);
        if (!exists && db.prepare('UPDATE departments SET name = ?, updated_at = ? WHERE name = ?').run(to, now, from).changes) done.push([from, to]);
      }
      const added = db.prepare("INSERT OR IGNORE INTO departments (name, created_at, updated_at) VALUES ('Office Personnel', ?, ?)").run(now, now).changes;
      makeAudit(db).log({ systemActor: 'System (update: department list)' }, 'department.list_updated',
        { entityType: 'department', before: { names: done.map((x) => x[0]) }, after: { names: done.map((x) => x[1]), added: added ? ['Office Personnel'] : [] }, reason: 'Ownership requested singular department names and an Office Personnel department' });
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (2, ?)').run(now);
    }
    const insRole = db.prepare('INSERT OR IGNORE INTO roles (key, name, description, rank, is_system, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)');
    const insPerm = db.prepare('INSERT OR IGNORE INTO role_permissions (role_id, permission) VALUES (?, ?)');
    for (const r of DEFAULT_ROLES) {
      const res = insRole.run(r.key, r.name, r.description, r.rank, now, now);
      if (res.changes) {
        const id = db.prepare('SELECT id FROM roles WHERE key = ?').get(r.key).id;
        const perms = r.key === 'owner' ? Object.keys(PERMISSIONS) : r.permissions;
        perms.forEach((p) => insPerm.run(id, p));
      }
    }
    // Owners always hold every permission, including ones added in later releases.
    const owner = db.prepare("SELECT id FROM roles WHERE key = 'owner'").get();
    Object.keys(PERMISSIONS).forEach((p) => insPerm.run(owner.id, p));
  });
  tx();
}

module.exports = { open, DEFAULT_SETTINGS };
