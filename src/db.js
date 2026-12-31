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
WHEN NOT EXISTS (SELECT 1 FROM users WHERE id = OLD.user_id AND status = 'invited' AND password_hash IS NULL AND last_login_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'status history is immutable'); END;
-- Employees are never hard-deleted; history must survive separation. The one exception is an invitation that was
-- never accepted (no password ever set, never signed in), which an Owner may delete.
CREATE TRIGGER IF NOT EXISTS users_no_delete BEFORE DELETE ON users
WHEN NOT (OLD.status = 'invited' AND OLD.password_hash IS NULL AND OLD.last_login_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'employee records cannot be deleted; deactivate instead'); END;

CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, read_at);
CREATE INDEX IF NOT EXISTS idx_recips_user ON announcement_recipients(user_id);
CREATE INDEX IF NOT EXISTS idx_acks_user ON announcement_acks(user_id);

-- ================= Phase 2 =================
CREATE TABLE IF NOT EXISTS documents (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  description TEXT,
  is_regulatory INTEGER NOT NULL DEFAULT 0,
  issuing_org TEXT, reference_number TEXT,
  location_id INTEGER REFERENCES locations(id),
  subject_user_id INTEGER REFERENCES users(id),
  vehicle_id INTEGER,
  verification_status TEXT NOT NULL DEFAULT 'pending' CHECK (verification_status IN ('pending','verified','not_applicable')),
  verified_by INTEGER, verified_at TEXT,
  requires_ack INTEGER NOT NULL DEFAULT 0,
  ack_due_days INTEGER,
  audience_type TEXT NOT NULL DEFAULT 'none' CHECK (audience_type IN ('none','all','locations','departments','users')),
  current_version INTEGER NOT NULL DEFAULT 1,
  ack_version INTEGER NOT NULL DEFAULT 1,
  effective_date TEXT, review_date TEXT, expiration_date TEXT,
  reminder_days TEXT,
  renewal_owner_id INTEGER REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  archived_at TEXT, is_demo INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS document_versions (
  id INTEGER PRIMARY KEY,
  document_id INTEGER NOT NULL REFERENCES documents(id),
  version INTEGER NOT NULL,
  file_id INTEGER REFERENCES files(id),
  body_text TEXT,
  effective_date TEXT,
  change_note TEXT,
  uploaded_by INTEGER NOT NULL, created_at TEXT NOT NULL,
  UNIQUE (document_id, version)
);
CREATE TABLE IF NOT EXISTS document_audience (document_id INTEGER NOT NULL REFERENCES documents(id), kind TEXT NOT NULL, ref_id INTEGER NOT NULL, PRIMARY KEY (document_id, kind, ref_id));
CREATE TABLE IF NOT EXISTS document_recipients (document_id INTEGER NOT NULL REFERENCES documents(id), user_id INTEGER NOT NULL REFERENCES users(id), added_at TEXT NOT NULL, PRIMARY KEY (document_id, user_id));
CREATE TABLE IF NOT EXISTS document_views (document_id INTEGER NOT NULL, user_id INTEGER NOT NULL, version INTEGER NOT NULL, first_viewed_at TEXT NOT NULL, PRIMARY KEY (document_id, user_id, version));
CREATE TABLE IF NOT EXISTS document_acks (
  id INTEGER PRIMARY KEY,
  document_id INTEGER NOT NULL REFERENCES documents(id),
  version INTEGER NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  acknowledged_at TEXT NOT NULL, ip TEXT, statement TEXT NOT NULL,
  UNIQUE (document_id, version, user_id)
);
CREATE TRIGGER IF NOT EXISTS doc_versions_no_update BEFORE UPDATE ON document_versions BEGIN SELECT RAISE(ABORT, 'document versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS doc_versions_no_delete BEFORE DELETE ON document_versions BEGIN SELECT RAISE(ABORT, 'document versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS doc_acks_no_update BEFORE UPDATE ON document_acks BEGIN SELECT RAISE(ABORT, 'acknowledgments are immutable'); END;
CREATE TRIGGER IF NOT EXISTS doc_acks_no_delete BEFORE DELETE ON document_acks BEGIN SELECT RAISE(ABORT, 'acknowledgments are immutable'); END;

CREATE TABLE IF NOT EXISTS forms (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL, description TEXT, category TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','archived')),
  current_version INTEGER NOT NULL DEFAULT 1,
  requires_approval INTEGER NOT NULL DEFAULT 0,
  recurrence TEXT NOT NULL DEFAULT 'none' CHECK (recurrence IN ('none','daily','weekly','monthly')),
  audience_type TEXT NOT NULL DEFAULT 'all' CHECK (audience_type IN ('all','locations','departments','users')),
  draft_json TEXT NOT NULL DEFAULT '{"fields":[]}',
  activated_at TEXT, archived_at TEXT, is_demo INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS form_versions (
  id INTEGER PRIMARY KEY,
  form_id INTEGER NOT NULL REFERENCES forms(id),
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  schema_json TEXT NOT NULL,
  change_note TEXT,
  created_by INTEGER NOT NULL, created_at TEXT NOT NULL,
  UNIQUE (form_id, version)
);
CREATE TABLE IF NOT EXISTS form_audience (form_id INTEGER NOT NULL REFERENCES forms(id), kind TEXT NOT NULL, ref_id INTEGER NOT NULL, PRIMARY KEY (form_id, kind, ref_id));
CREATE TABLE IF NOT EXISTS form_submissions (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  form_id INTEGER NOT NULL REFERENCES forms(id),
  form_version INTEGER NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  location_id INTEGER REFERENCES locations(id),
  answers_json TEXT NOT NULL,
  event_date TEXT,
  period_key TEXT,
  client_token TEXT UNIQUE,
  submitted_at TEXT NOT NULL,
  approval_status TEXT NOT NULL DEFAULT 'not_required' CHECK (approval_status IN ('not_required','pending','approved','denied')),
  request_id INTEGER
);
CREATE TABLE IF NOT EXISTS form_amendments (
  id INTEGER PRIMARY KEY,
  submission_id INTEGER NOT NULL REFERENCES form_submissions(id),
  amended_by INTEGER NOT NULL, amended_at TEXT NOT NULL,
  reason TEXT NOT NULL, changes_json TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS form_versions_no_update BEFORE UPDATE ON form_versions BEGIN SELECT RAISE(ABORT, 'form versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS form_versions_no_delete BEFORE DELETE ON form_versions BEGIN SELECT RAISE(ABORT, 'form versions are immutable'); END;
-- answers_json is written once, right after uploads are stored ('{}' placeholder); afterwards changes go through amendments.
CREATE TRIGGER IF NOT EXISTS form_answers_no_update BEFORE UPDATE OF answers_json ON form_submissions WHEN OLD.answers_json <> '{}' BEGIN SELECT RAISE(ABORT, 'submitted answers are preserved; use an amendment'); END;
CREATE TRIGGER IF NOT EXISTS form_sub_core_no_update BEFORE UPDATE OF submitted_at, user_id, form_id, form_version, event_date, period_key, number ON form_submissions BEGIN SELECT RAISE(ABORT, 'submission details are preserved; use an amendment'); END;
CREATE TRIGGER IF NOT EXISTS form_submissions_no_delete BEFORE DELETE ON form_submissions BEGIN SELECT RAISE(ABORT, 'submissions cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS form_amend_no_update BEFORE UPDATE ON form_amendments BEGIN SELECT RAISE(ABORT, 'amendments are immutable'); END;
CREATE TRIGGER IF NOT EXISTS form_amend_no_delete BEFORE DELETE ON form_amendments BEGIN SELECT RAISE(ABORT, 'amendments are immutable'); END;

CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  source_type TEXT, source_id INTEGER,
  submitted_by INTEGER REFERENCES users(id),
  location_id INTEGER REFERENCES locations(id),
  priority TEXT NOT NULL DEFAULT 'Routine',
  status TEXT NOT NULL DEFAULT 'Submitted',
  assigned_to INTEGER REFERENCES users(id),
  escalated INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, resolved_at TEXT
);
CREATE TABLE IF NOT EXISTS request_events (
  id INTEGER PRIMARY KEY,
  request_id INTEGER NOT NULL REFERENCES requests(id),
  actor_id INTEGER, at TEXT NOT NULL,
  kind TEXT NOT NULL,
  from_status TEXT, to_status TEXT,
  comment TEXT
);
CREATE TRIGGER IF NOT EXISTS req_events_no_update BEFORE UPDATE ON request_events BEGIN SELECT RAISE(ABORT, 'request history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS req_events_no_delete BEFORE DELETE ON request_events BEGIN SELECT RAISE(ABORT, 'request history is immutable'); END;

CREATE TABLE IF NOT EXISTS email_outbox (
  id INTEGER PRIMARY KEY,
  notification_id INTEGER,
  user_id INTEGER, to_address TEXT NOT NULL,
  subject TEXT NOT NULL, body TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'normal',
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed','skipped')),
  attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
  send_after TEXT NOT NULL, created_at TEXT NOT NULL, sent_at TEXT
);
CREATE TABLE IF NOT EXISTS notification_prefs (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  email_level TEXT NOT NULL DEFAULT 'important' CHECK (email_level IN ('all','important','urgent_only')),
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS expiration_notices (
  entity_type TEXT NOT NULL, entity_id INTEGER NOT NULL, kind TEXT NOT NULL, due_date TEXT NOT NULL, threshold INTEGER NOT NULL,
  sent_at TEXT NOT NULL,
  PRIMARY KEY (entity_type, entity_id, kind, due_date, threshold)
);
CREATE TABLE IF NOT EXISTS retention_policies (
  category TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  period_value INTEGER,
  period_unit TEXT CHECK (period_unit IN ('years','months','indefinite')),
  basis TEXT, reference TEXT,
  updated_by INTEGER, updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_docs_cat ON documents(category);
CREATE INDEX IF NOT EXISTS idx_sub_form ON form_submissions(form_id, user_id);
CREATE INDEX IF NOT EXISTS idx_req_status ON requests(status);
CREATE INDEX IF NOT EXISTS idx_outbox ON email_outbox(status, send_after);
-- ================= Phase 3: fleet and equipment =================
CREATE TABLE IF NOT EXISTS vehicles (
  id INTEGER PRIMARY KEY,
  unit_number TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'Truck',
  year INTEGER, make TEXT, model TEXT, vin TEXT, plate TEXT,
  classification TEXT, gvwr INTEGER,
  mileage INTEGER,
  location_id INTEGER REFERENCES locations(id),
  assigned_user_id INTEGER REFERENCES users(id),
  registration_exp TEXT, annual_inspection_exp TEXT,
  insurance_info TEXT, instructions TEXT,
  status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available','assigned','in_service','maintenance_required','out_of_service','retired')),
  photo_file_id INTEGER REFERENCES files(id),
  equipment_profile_id INTEGER,
  inspection_days TEXT,
  maint_owner_id INTEGER REFERENCES users(id),
  acquired_date TEXT, retired_date TEXT,
  qr_token TEXT NOT NULL UNIQUE,
  is_demo INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS vehicle_status_history (
  id INTEGER PRIMARY KEY,
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  kind TEXT NOT NULL,
  from_status TEXT, to_status TEXT,
  detail TEXT, reason TEXT,
  source_type TEXT, source_id INTEGER,
  changed_by INTEGER, changed_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS vehicle_mileage (
  id INTEGER PRIMARY KEY,
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  mileage INTEGER NOT NULL,
  source TEXT NOT NULL, source_id INTEGER,
  recorded_by INTEGER, recorded_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS vehicle_expenses (
  id INTEGER PRIMARY KEY,
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  expense_date TEXT NOT NULL, category TEXT NOT NULL,
  amount_cents INTEGER NOT NULL, vendor TEXT, note TEXT,
  file_id INTEGER REFERENCES files(id),
  maintenance_request_id INTEGER,
  recorded_by INTEGER NOT NULL, recorded_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS veh_hist_no_update BEFORE UPDATE ON vehicle_status_history BEGIN SELECT RAISE(ABORT, 'vehicle history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS veh_hist_no_delete BEFORE DELETE ON vehicle_status_history BEGIN SELECT RAISE(ABORT, 'vehicle history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS veh_miles_no_update BEFORE UPDATE ON vehicle_mileage BEGIN SELECT RAISE(ABORT, 'mileage history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS veh_miles_no_delete BEFORE DELETE ON vehicle_mileage BEGIN SELECT RAISE(ABORT, 'mileage history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS veh_exp_no_update BEFORE UPDATE ON vehicle_expenses BEGIN SELECT RAISE(ABORT, 'expense records are immutable'); END;
CREATE TRIGGER IF NOT EXISTS veh_exp_no_delete BEFORE DELETE ON vehicle_expenses BEGIN SELECT RAISE(ABORT, 'expense records are immutable'); END;
CREATE TRIGGER IF NOT EXISTS vehicles_no_delete BEFORE DELETE ON vehicles BEGIN SELECT RAISE(ABORT, 'vehicles cannot be deleted; retire instead'); END;

CREATE TABLE IF NOT EXISTS inspection_checklists (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('pre','post')),
  classification TEXT NOT NULL DEFAULT '',
  current_version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  UNIQUE (kind, classification)
);
CREATE TABLE IF NOT EXISTS inspection_checklist_versions (
  id INTEGER PRIMARY KEY,
  checklist_id INTEGER NOT NULL REFERENCES inspection_checklists(id),
  version INTEGER NOT NULL,
  items_json TEXT NOT NULL,
  change_note TEXT, created_by INTEGER, created_at TEXT NOT NULL,
  UNIQUE (checklist_id, version)
);
CREATE TABLE IF NOT EXISTS inspections (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  location_id INTEGER REFERENCES locations(id),
  kind TEXT NOT NULL CHECK (kind IN ('pre','post')),
  checklist_version_id INTEGER NOT NULL REFERENCES inspection_checklist_versions(id),
  mileage INTEGER,
  results_json TEXT NOT NULL,
  extra_json TEXT NOT NULL DEFAULT '{}',
  defect_count INTEGER NOT NULL DEFAULT 0,
  critical INTEGER NOT NULL DEFAULT 0,
  vehicle_status_at TEXT,
  ack_statement TEXT NOT NULL,
  client_token TEXT UNIQUE,
  inspection_date TEXT NOT NULL,
  submitted_at TEXT NOT NULL,
  reviewed_by INTEGER, reviewed_at TEXT, review_note TEXT
);
CREATE TABLE IF NOT EXISTS inspection_defects (
  id INTEGER PRIMARY KEY,
  inspection_id INTEGER NOT NULL REFERENCES inspections(id),
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  item TEXT NOT NULL, description TEXT NOT NULL,
  critical INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','corrected','no_repair_needed')),
  maintenance_request_id INTEGER,
  resolved_by INTEGER, resolved_at TEXT, resolution TEXT, certification TEXT,
  created_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS insp_versions_no_update BEFORE UPDATE ON inspection_checklist_versions BEGIN SELECT RAISE(ABORT, 'checklist versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS insp_versions_no_delete BEFORE DELETE ON inspection_checklist_versions BEGIN SELECT RAISE(ABORT, 'checklist versions are immutable'); END;
CREATE TABLE IF NOT EXISTS inspection_amendments (
  id INTEGER PRIMARY KEY,
  inspection_id INTEGER NOT NULL REFERENCES inspections(id),
  before_mileage INTEGER, before_results_json TEXT NOT NULL, before_extra_json TEXT NOT NULL,
  after_mileage INTEGER, after_results_json TEXT NOT NULL, after_extra_json TEXT NOT NULL,
  reason TEXT NOT NULL, amended_by INTEGER NOT NULL REFERENCES users(id), amended_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS insp_amend_no_update BEFORE UPDATE ON inspection_amendments BEGIN SELECT RAISE(ABORT, 'inspection amendments are permanent'); END;
CREATE TRIGGER IF NOT EXISTS insp_amend_no_delete BEFORE DELETE ON inspection_amendments BEGIN SELECT RAISE(ABORT, 'inspection amendments are permanent'); END;
CREATE TRIGGER IF NOT EXISTS insp_locked_fields BEFORE UPDATE OF number, vehicle_id, user_id, kind, checklist_version_id, ack_statement, inspection_date, submitted_at ON inspections BEGIN SELECT RAISE(ABORT, 'inspection records are preserved as submitted'); END;
-- Results, mileage and notes change only together with a permanent amendment record that keeps the earlier values (Kris, 2026-12-11).
CREATE TRIGGER IF NOT EXISTS insp_amend_only BEFORE UPDATE OF mileage, results_json, extra_json, defect_count, critical ON inspections
  WHEN NOT EXISTS (SELECT 1 FROM inspection_amendments a WHERE a.inspection_id = OLD.id AND a.after_results_json = NEW.results_json AND a.after_extra_json = NEW.extra_json AND a.after_mileage IS NEW.mileage
    AND a.before_results_json = OLD.results_json AND a.before_extra_json = OLD.extra_json AND a.before_mileage IS OLD.mileage)
  BEGIN SELECT RAISE(ABORT, 'inspection records cannot change except through a recorded amendment'); END;
CREATE TRIGGER IF NOT EXISTS insp_no_delete BEFORE DELETE ON inspections BEGIN SELECT RAISE(ABORT, 'inspection records cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS defect_no_delete BEFORE DELETE ON inspection_defects BEGIN SELECT RAISE(ABORT, 'defect records cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS defect_core_no_update BEFORE UPDATE OF inspection_id, vehicle_id, item, description, critical, created_at ON inspection_defects BEGIN SELECT RAISE(ABORT, 'defect records are preserved as reported'); END;

CREATE TABLE IF NOT EXISTS equipment_items (
  id INTEGER PRIMARY KEY,
  category TEXT NOT NULL, name TEXT NOT NULL,
  consumable INTEGER NOT NULL DEFAULT 0,
  safety INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (category, name)
);
CREATE TABLE IF NOT EXISTS equipment_profiles (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS equipment_profile_items (profile_id INTEGER NOT NULL REFERENCES equipment_profiles(id), item_id INTEGER NOT NULL REFERENCES equipment_items(id), required_qty INTEGER NOT NULL, PRIMARY KEY (profile_id, item_id));
-- Current stock held by a vehicle or a location (holder_type 'vehicle' | 'location')
CREATE TABLE IF NOT EXISTS equipment_stock (
  holder_type TEXT NOT NULL, holder_id INTEGER NOT NULL, item_id INTEGER NOT NULL REFERENCES equipment_items(id),
  required_qty INTEGER NOT NULL DEFAULT 0, on_hand INTEGER NOT NULL DEFAULT 0, damaged INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (holder_type, holder_id, item_id)
);
CREATE TABLE IF NOT EXISTS equipment_checks (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  lines_json TEXT NOT NULL,
  discrepancy_count INTEGER NOT NULL DEFAULT 0,
  comments TEXT, client_token TEXT UNIQUE,
  submitted_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS equipment_discrepancies (
  id INTEGER PRIMARY KEY,
  check_id INTEGER REFERENCES equipment_checks(id),
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  item_id INTEGER NOT NULL REFERENCES equipment_items(id),
  missing INTEGER NOT NULL DEFAULT 0, damaged INTEGER NOT NULL DEFAULT 0,
  replacement_required INTEGER NOT NULL DEFAULT 0, comment TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  resolved_by INTEGER, resolved_at TEXT, resolution TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS equipment_transfers (
  id INTEGER PRIMARY KEY,
  item_id INTEGER NOT NULL REFERENCES equipment_items(id), qty INTEGER NOT NULL,
  from_type TEXT, from_id INTEGER, to_type TEXT, to_id INTEGER,
  kind TEXT NOT NULL DEFAULT 'transfer',
  reason TEXT, transferred_by INTEGER NOT NULL, transferred_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS restock_requests (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  vehicle_id INTEGER REFERENCES vehicles(id), location_id INTEGER REFERENCES locations(id),
  lines_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Submitted' CHECK (status IN ('Submitted','Ordered','Fulfilled','Cancelled')),
  source_check_id INTEGER, note TEXT,
  requested_by INTEGER, requested_at TEXT NOT NULL,
  handled_by INTEGER, handled_at TEXT, handled_note TEXT
);
CREATE TRIGGER IF NOT EXISTS eq_checks_no_update BEFORE UPDATE ON equipment_checks BEGIN SELECT RAISE(ABORT, 'equipment checklists are preserved as submitted'); END;
CREATE TRIGGER IF NOT EXISTS eq_checks_no_delete BEFORE DELETE ON equipment_checks BEGIN SELECT RAISE(ABORT, 'equipment checklists are preserved as submitted'); END;
CREATE TRIGGER IF NOT EXISTS eq_transfers_no_update BEFORE UPDATE ON equipment_transfers BEGIN SELECT RAISE(ABORT, 'transfer history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS eq_transfers_no_delete BEFORE DELETE ON equipment_transfers BEGIN SELECT RAISE(ABORT, 'transfer history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS eq_disc_no_delete BEFORE DELETE ON equipment_discrepancies BEGIN SELECT RAISE(ABORT, 'discrepancy records cannot be deleted'); END;

CREATE TABLE IF NOT EXISTS maintenance_requests (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('vehicle','equipment','facility','property')),
  vehicle_id INTEGER REFERENCES vehicles(id),
  subject_text TEXT,
  location_id INTEGER REFERENCES locations(id),
  category TEXT NOT NULL, description TEXT NOT NULL,
  discovered_date TEXT, safety_concern INTEGER NOT NULL DEFAULT 0,
  priority TEXT NOT NULL DEFAULT 'Routine',
  status TEXT NOT NULL DEFAULT 'Submitted',
  submitted_by INTEGER REFERENCES users(id),
  assigned_to INTEGER REFERENCES users(id),
  scheduled_date TEXT, vendor TEXT,
  parts_cents INTEGER, labor_cents INTEGER,
  source_type TEXT, source_id INTEGER,
  client_token TEXT UNIQUE,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT, closed_at TEXT
);
CREATE TABLE IF NOT EXISTS maintenance_events (
  id INTEGER PRIMARY KEY,
  request_id INTEGER NOT NULL REFERENCES maintenance_requests(id),
  actor_id INTEGER, at TEXT NOT NULL, kind TEXT NOT NULL,
  from_status TEXT, to_status TEXT, comment TEXT
);
CREATE TABLE IF NOT EXISTS maintenance_records (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  vehicle_id INTEGER REFERENCES vehicles(id),
  request_id INTEGER REFERENCES maintenance_requests(id),
  schedule_id INTEGER,
  performed_date TEXT NOT NULL, mileage INTEGER,
  work TEXT NOT NULL, parts TEXT, vendor TEXT,
  parts_cents INTEGER, labor_cents INTEGER,
  verification TEXT, next_due_date TEXT, next_due_mileage INTEGER,
  recorded_by INTEGER NOT NULL, recorded_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pm_schedules (
  id INTEGER PRIMARY KEY,
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  name TEXT NOT NULL, basis TEXT,
  interval_days INTEGER, interval_miles INTEGER,
  last_date TEXT, last_mileage INTEGER,
  next_date TEXT, next_mileage INTEGER,
  responsible_id INTEGER REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  created_by INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS maint_events_no_update BEFORE UPDATE ON maintenance_events BEGIN SELECT RAISE(ABORT, 'maintenance history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS maint_events_no_delete BEFORE DELETE ON maintenance_events BEGIN SELECT RAISE(ABORT, 'maintenance history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS maint_records_no_update BEFORE UPDATE ON maintenance_records BEGIN SELECT RAISE(ABORT, 'maintenance records are immutable'); END;
CREATE TRIGGER IF NOT EXISTS maint_records_no_delete BEFORE DELETE ON maintenance_records BEGIN SELECT RAISE(ABORT, 'maintenance records are immutable'); END;
CREATE TRIGGER IF NOT EXISTS maint_req_no_delete BEFORE DELETE ON maintenance_requests BEGIN SELECT RAISE(ABORT, 'maintenance requests cannot be deleted'); END;
CREATE INDEX IF NOT EXISTS idx_insp_vehicle ON inspections(vehicle_id, inspection_date);
CREATE INDEX IF NOT EXISTS idx_insp_user ON inspections(user_id);
CREATE INDEX IF NOT EXISTS idx_maint_status ON maintenance_requests(status);

-- ================= Phase 4: daily moving operations =================
-- Labels for supporting files (e.g. "Insurance correspondence"), kept separate from the file record.
CREATE TABLE IF NOT EXISTS file_labels (file_id INTEGER PRIMARY KEY REFERENCES files(id), label TEXT NOT NULL);

-- Time off. Reasons are optional; nothing medical is required.
CREATE TABLE IF NOT EXISTS timeoff_requests (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  category TEXT NOT NULL,
  start_date TEXT NOT NULL, end_date TEXT NOT NULL,
  partial INTEGER NOT NULL DEFAULT 0, start_time TEXT, end_time TEXT,
  hours REAL,
  comment TEXT,
  protected INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'Submitted' CHECK (status IN ('Submitted','Awaiting Information','Approved','Denied','Cancelled')),
  decided_by INTEGER REFERENCES users(id), decided_at TEXT, decision_note TEXT,
  client_token TEXT UNIQUE,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS timeoff_events (
  id INTEGER PRIMARY KEY,
  request_id INTEGER NOT NULL REFERENCES timeoff_requests(id),
  actor_id INTEGER, at TEXT NOT NULL, kind TEXT NOT NULL,
  from_status TEXT, to_status TEXT, comment TEXT,
  private INTEGER NOT NULL DEFAULT 0
);
CREATE TRIGGER IF NOT EXISTS timeoff_events_no_update BEFORE UPDATE ON timeoff_events BEGIN SELECT RAISE(ABORT, 'time-off history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS timeoff_events_no_delete BEFORE DELETE ON timeoff_events BEGIN SELECT RAISE(ABORT, 'time-off history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS timeoff_no_delete BEFORE DELETE ON timeoff_requests BEGIN SELECT RAISE(ABORT, 'time-off requests cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS timeoff_core_no_update BEFORE UPDATE OF user_id, category, start_date, end_date, partial, start_time, end_time, hours, created_at ON timeoff_requests
  BEGIN SELECT RAISE(ABORT, 'time-off requests are preserved as submitted'); END;
-- Leave balances are manually entered snapshots, never official payroll records.
CREATE TABLE IF NOT EXISTS leave_balances (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  category TEXT NOT NULL, hours REAL NOT NULL, as_of TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'Manually entered',
  note TEXT, entered_by INTEGER NOT NULL, entered_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS leave_bal_no_update BEFORE UPDATE ON leave_balances BEGIN SELECT RAISE(ABORT, 'balance entries are immutable; add a new entry'); END;
CREATE TRIGGER IF NOT EXISTS leave_bal_no_delete BEFORE DELETE ON leave_balances BEGIN SELECT RAISE(ABORT, 'balance entries are immutable; add a new entry'); END;

-- Jobs and crew assignments. Entered manually (or imported) until SmartMoving is connected; no billing or estimating here.
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  job_ref TEXT,
  job_date TEXT NOT NULL,
  report_time TEXT,
  est_hours REAL,
  location_id INTEGER REFERENCES locations(id),
  report_location TEXT,
  job_type TEXT NOT NULL,
  customer_name TEXT, addresses TEXT, access_instructions TEXT,
  special_equipment TEXT, packing TEXT, instructions TEXT,
  vehicle_id INTEGER REFERENCES vehicles(id),
  original_estimate_ref TEXT, estimate_type TEXT, original_est_hours REAL, original_est_cents INTEGER,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','completed','cancelled')),
  source TEXT NOT NULL DEFAULT 'Manual entry',
  is_demo INTEGER NOT NULL DEFAULT 0,
  completed_at TEXT,
  created_by INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
-- One row per person per role; removals are recorded, never deleted, so history shows who was on each job.
CREATE TABLE IF NOT EXISTS job_crew (
  id INTEGER PRIMARY KEY,
  job_id INTEGER NOT NULL REFERENCES jobs(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('lead','driver','crew')),
  assigned_by INTEGER, assigned_at TEXT NOT NULL,
  ack_at TEXT,
  removed_by INTEGER, removed_at TEXT
);
CREATE TRIGGER IF NOT EXISTS job_crew_no_delete BEFORE DELETE ON job_crew BEGIN SELECT RAISE(ABORT, 'assignment history cannot be deleted'); END;
CREATE TABLE IF NOT EXISTS job_changes (
  id INTEGER PRIMARY KEY,
  job_id INTEGER NOT NULL REFERENCES jobs(id),
  actor_id INTEGER, at TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT
);
CREATE TRIGGER IF NOT EXISTS job_changes_no_update BEFORE UPDATE ON job_changes BEGIN SELECT RAISE(ABORT, 'schedule history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS job_changes_no_delete BEFORE DELETE ON job_changes BEGIN SELECT RAISE(ABORT, 'schedule history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS jobs_no_delete BEFORE DELETE ON jobs BEGIN SELECT RAISE(ABORT, 'jobs cannot be deleted; cancel instead'); END;
CREATE INDEX IF NOT EXISTS idx_jobs_date ON jobs(job_date);
CREATE INDEX IF NOT EXISTS idx_job_crew_user ON job_crew(user_id);
CREATE INDEX IF NOT EXISTS idx_job_crew_job ON job_crew(job_id);

-- Incidents. The submitted report is preserved; corrections are separate records.
CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft','Submitted','Under Investigation','Resolved','Closed')),
  category TEXT NOT NULL,
  occurred_at TEXT,
  job_id INTEGER REFERENCES jobs(id), job_ref TEXT,
  location_id INTEGER REFERENCES locations(id), place TEXT,
  vehicle_id INTEGER REFERENCES vehicles(id),
  description TEXT, immediate_actions TEXT, witnesses TEXT, mgmt_notified TEXT, followup_needed TEXT,
  injury_details TEXT,
  client_token TEXT UNIQUE,
  created_at TEXT NOT NULL, submitted_at TEXT, updated_at TEXT NOT NULL,
  investigator_id INTEGER REFERENCES users(id), severity TEXT, findings TEXT, corrective_actions TEXT,
  claim_ref TEXT, followup_owner_id INTEGER REFERENCES users(id), followup_notes TEXT, resolution_date TEXT, regulatory_status TEXT
);
CREATE TRIGGER IF NOT EXISTS incidents_no_delete BEFORE DELETE ON incidents WHEN OLD.status <> 'Draft' BEGIN SELECT RAISE(ABORT, 'submitted incident reports cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS incidents_core_locked BEFORE UPDATE OF user_id, category, occurred_at, job_id, job_ref, location_id, place, vehicle_id, description, immediate_actions, witnesses, mgmt_notified, followup_needed, injury_details, submitted_at ON incidents
  WHEN OLD.status <> 'Draft' BEGIN SELECT RAISE(ABORT, 'the submitted report is preserved; add a correction instead'); END;
CREATE TABLE IF NOT EXISTS incident_people (incident_id INTEGER NOT NULL REFERENCES incidents(id), user_id INTEGER NOT NULL REFERENCES users(id), PRIMARY KEY (incident_id, user_id));
CREATE TRIGGER IF NOT EXISTS incident_people_locked BEFORE DELETE ON incident_people WHEN (SELECT status FROM incidents WHERE id = OLD.incident_id) <> 'Draft'
  BEGIN SELECT RAISE(ABORT, 'the submitted report is preserved'); END;
CREATE TABLE IF NOT EXISTS incident_events (
  id INTEGER PRIMARY KEY,
  incident_id INTEGER NOT NULL REFERENCES incidents(id),
  actor_id INTEGER, at TEXT NOT NULL, kind TEXT NOT NULL,
  field TEXT, before TEXT, after TEXT, comment TEXT,
  restricted INTEGER NOT NULL DEFAULT 0
);
CREATE TRIGGER IF NOT EXISTS incident_events_no_update BEFORE UPDATE ON incident_events BEGIN SELECT RAISE(ABORT, 'incident history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS incident_events_no_delete BEFORE DELETE ON incident_events WHEN (SELECT status FROM incidents WHERE id = OLD.incident_id) <> 'Draft' BEGIN SELECT RAISE(ABORT, 'incident history is immutable'); END;
CREATE INDEX IF NOT EXISTS idx_incidents_status ON incidents(status);

-- Scope changes and revised estimate authorization. Crews document; they never set prices.
CREATE TABLE IF NOT EXISTS scope_changes (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  job_id INTEGER REFERENCES jobs(id), job_ref TEXT, customer_name TEXT,
  reported_by INTEGER NOT NULL REFERENCES users(id),
  lead_id INTEGER REFERENCES users(id),
  reasons_json TEXT NOT NULL DEFAULT '[]',
  description TEXT NOT NULL,
  original_est_hours REAL, original_est_cents INTEGER, estimate_type TEXT, original_estimate_ref TEXT,
  elapsed_hours REAL, add_labor_hours REAL, add_materials TEXT,
  work_paused INTEGER NOT NULL DEFAULT 0,
  projected_pct REAL, threshold_pct REAL, alert TEXT,
  status TEXT NOT NULL DEFAULT 'Management Notified',
  identified_at TEXT NOT NULL, notified_at TEXT,
  reviewed_at TEXT, approved_at TEXT, approver_id INTEGER REFERENCES users(id),
  revised_estimate_ref TEXT, revised_est_cents INTEGER,
  customer_auth_at TEXT, customer_auth_method TEXT,
  resumed_at TEXT, resolved_at TEXT, resolution TEXT,
  client_token TEXT UNIQUE,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS scope_no_delete BEFORE DELETE ON scope_changes BEGIN SELECT RAISE(ABORT, 'scope change records cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS scope_core_no_update BEFORE UPDATE OF job_id, job_ref, reported_by, reasons_json, description, elapsed_hours, add_labor_hours, add_materials, identified_at, notified_at, created_at ON scope_changes
  BEGIN SELECT RAISE(ABORT, 'the scope change report is preserved as submitted'); END;
CREATE TABLE IF NOT EXISTS scope_events (
  id INTEGER PRIMARY KEY,
  scope_id INTEGER NOT NULL REFERENCES scope_changes(id),
  actor_id INTEGER, at TEXT NOT NULL, kind TEXT NOT NULL,
  from_status TEXT, to_status TEXT, comment TEXT
);
CREATE TRIGGER IF NOT EXISTS scope_events_no_update BEFORE UPDATE ON scope_events BEGIN SELECT RAISE(ABORT, 'scope change history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS scope_events_no_delete BEFORE DELETE ON scope_events BEGIN SELECT RAISE(ABORT, 'scope change history is immutable'); END;

-- ================= Phase 5: training, messaging and company culture =================
-- Training Academy. A course keeps a working draft; each publication is an immutable version, so the record shows exactly what each employee was given.
CREATE TABLE IF NOT EXISTS courses (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  program TEXT NOT NULL,
  summary TEXT,
  regulatory INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
  current_version INTEGER NOT NULL DEFAULT 0,
  draft_content TEXT, draft_quiz TEXT, draft_ack TEXT,
  draft_files TEXT NOT NULL DEFAULT '[]',
  pass_pct INTEGER NOT NULL DEFAULT 80,
  requires_ack INTEGER NOT NULL DEFAULT 1,
  requires_verification INTEGER NOT NULL DEFAULT 0,
  valid_months INTEGER,
  approval_requested_at TEXT, approval_requested_by INTEGER,
  is_starter INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS course_versions (
  id INTEGER PRIMARY KEY,
  course_id INTEGER NOT NULL REFERENCES courses(id),
  version INTEGER NOT NULL,
  title TEXT NOT NULL, program TEXT NOT NULL, content TEXT NOT NULL,
  quiz_json TEXT NOT NULL DEFAULT '[]', ack_text TEXT, files_json TEXT NOT NULL DEFAULT '[]',
  pass_pct INTEGER NOT NULL, requires_ack INTEGER NOT NULL, requires_verification INTEGER NOT NULL, valid_months INTEGER,
  regulatory INTEGER NOT NULL DEFAULT 0, retrain INTEGER NOT NULL DEFAULT 0,
  change_note TEXT, approved_by INTEGER, approved_at TEXT,
  published_by INTEGER NOT NULL, published_at TEXT NOT NULL,
  UNIQUE (course_id, version)
);
CREATE TRIGGER IF NOT EXISTS course_versions_no_update BEFORE UPDATE ON course_versions BEGIN SELECT RAISE(ABORT, 'course versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS course_versions_no_delete BEFORE DELETE ON course_versions BEGIN SELECT RAISE(ABORT, 'course versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS courses_no_delete BEFORE DELETE ON courses BEGIN SELECT RAISE(ABORT, 'courses cannot be deleted; archive instead'); END;
-- Who a course is assigned to (by employee, permission level, department or location). Removing a rule keeps it with removed_at.
CREATE TABLE IF NOT EXISTS course_rules (
  id INTEGER PRIMARY KEY,
  course_id INTEGER NOT NULL REFERENCES courses(id),
  kind TEXT NOT NULL CHECK (kind IN ('all','user','role','department','location')),
  ref_id INTEGER, due_days INTEGER,
  created_by INTEGER, created_at TEXT NOT NULL, removed_by INTEGER, removed_at TEXT
);
CREATE TABLE IF NOT EXISTS training_enrollments (
  id INTEGER PRIMARY KEY,
  course_id INTEGER NOT NULL REFERENCES courses(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  rule_id INTEGER, assigned_by INTEGER, assigned_at TEXT NOT NULL, due_date TEXT,
  removed_at TEXT,
  UNIQUE (course_id, user_id)
);
CREATE TABLE IF NOT EXISTS training_progress (user_id INTEGER NOT NULL, course_id INTEGER NOT NULL, version INTEGER NOT NULL, started_at TEXT NOT NULL, PRIMARY KEY (user_id, course_id, version));
CREATE TABLE IF NOT EXISTS quiz_attempts (
  id INTEGER PRIMARY KEY,
  course_id INTEGER NOT NULL REFERENCES courses(id), version INTEGER NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  score_pct INTEGER NOT NULL, passed INTEGER NOT NULL, answers_json TEXT NOT NULL, at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS quiz_attempts_no_update BEFORE UPDATE ON quiz_attempts BEGIN SELECT RAISE(ABORT, 'quiz results are immutable'); END;
CREATE TRIGGER IF NOT EXISTS quiz_attempts_no_delete BEFORE DELETE ON quiz_attempts BEGIN SELECT RAISE(ABORT, 'quiz results are immutable'); END;
CREATE TABLE IF NOT EXISTS training_completions (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  course_id INTEGER NOT NULL REFERENCES courses(id), version INTEGER NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  method TEXT NOT NULL DEFAULT 'Online course',
  quiz_attempt_id INTEGER, quiz_score INTEGER,
  ack_text TEXT, ack_at TEXT,
  completed_on TEXT NOT NULL, completed_at TEXT NOT NULL, expires_on TEXT,
  instructor TEXT, recorded_by INTEGER, note TEXT
);
CREATE TRIGGER IF NOT EXISTS training_completions_no_update BEFORE UPDATE ON training_completions BEGIN SELECT RAISE(ABORT, 'training records are immutable'); END;
CREATE TRIGGER IF NOT EXISTS training_completions_no_delete BEFORE DELETE ON training_completions BEGIN SELECT RAISE(ABORT, 'training records are immutable'); END;
CREATE TABLE IF NOT EXISTS training_verifications (
  id INTEGER PRIMARY KEY,
  completion_id INTEGER NOT NULL REFERENCES training_completions(id),
  verifier_id INTEGER NOT NULL REFERENCES users(id),
  result TEXT NOT NULL CHECK (result IN ('Verified','Needs more practice')),
  method TEXT, notes TEXT, verified_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS training_verif_no_update BEFORE UPDATE ON training_verifications BEGIN SELECT RAISE(ABORT, 'verification records are immutable'); END;
CREATE TRIGGER IF NOT EXISTS training_verif_no_delete BEFORE DELETE ON training_verifications BEGIN SELECT RAISE(ABORT, 'verification records are immutable'); END;
CREATE INDEX IF NOT EXISTS idx_completions_user ON training_completions(user_id, course_id);

-- New employee onboarding checklist.
CREATE TABLE IF NOT EXISTS onboarding_items (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL, detail TEXT,
  owner TEXT NOT NULL DEFAULT 'employee' CHECK (owner IN ('employee','manager')),
  course_id INTEGER REFERENCES courses(id),
  sort INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS onboarding (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  started_at TEXT NOT NULL, started_by INTEGER, due_date TEXT,
  completed_at TEXT, completed_by INTEGER
);
CREATE TABLE IF NOT EXISTS onboarding_done (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  item_id INTEGER NOT NULL REFERENCES onboarding_items(id),
  done_at TEXT NOT NULL, done_by INTEGER, note TEXT,
  UNIQUE (user_id, item_id)
);
CREATE TRIGGER IF NOT EXISTS onboarding_done_no_update BEFORE UPDATE ON onboarding_done BEGIN SELECT RAISE(ABORT, 'onboarding records are immutable'); END;
CREATE TRIGGER IF NOT EXISTS onboarding_done_no_delete BEFORE DELETE ON onboarding_done BEGIN SELECT RAISE(ABORT, 'onboarding records are immutable'); END;

-- Certifications held by employees (e.g. first aid, forklift). Recorded and verified by management; never inferred from course completion.
CREATE TABLE IF NOT EXISTS certifications (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL, issuer TEXT, cert_ref TEXT,
  issued_date TEXT, expires_date TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked','superseded')),
  status_reason TEXT,
  verified_by INTEGER, verified_at TEXT,
  created_by INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS certs_no_delete BEFORE DELETE ON certifications BEGIN SELECT RAISE(ABORT, 'certification records cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS certs_core_locked BEFORE UPDATE OF user_id, name, issuer, cert_ref, issued_date, expires_date, created_at ON certifications
  BEGIN SELECT RAISE(ABORT, 'certification details are preserved; add a new record for a renewal'); END;

-- Company messaging. Messages are never deleted; removal by a moderator hides the text from members but keeps it for authorized review.
CREATE TABLE IF NOT EXISTS channels (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('company','location','department','leads','topic','job','direct')),
  description TEXT,
  membership TEXT NOT NULL DEFAULT 'everyone' CHECK (membership IN ('everyone','location','department','leads','members')),
  location_id INTEGER REFERENCES locations(id), department_id INTEGER REFERENCES departments(id), job_id INTEGER REFERENCES jobs(id),
  post_policy TEXT NOT NULL DEFAULT 'everyone' CHECK (post_policy IN ('everyone','managers')),
  archived_at TEXT, created_by INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS channel_members (
  channel_id INTEGER NOT NULL REFERENCES channels(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  added_at TEXT NOT NULL, added_by INTEGER,
  removed_at TEXT, removed_by INTEGER,
  last_read_id INTEGER NOT NULL DEFAULT 0,
  notify TEXT NOT NULL DEFAULT 'mentions' CHECK (notify IN ('all','mentions','none')),
  PRIMARY KEY (channel_id, user_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  channel_id INTEGER NOT NULL REFERENCES channels(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  reply_to INTEGER REFERENCES messages(id),
  urgent INTEGER NOT NULL DEFAULT 0,
  pinned_at TEXT, pinned_by INTEGER,
  removed_at TEXT, removed_by INTEGER, removed_reason TEXT,
  client_token TEXT UNIQUE,
  created_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS messages_no_delete BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT, 'messages are company records and cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS messages_core_locked BEFORE UPDATE OF channel_id, user_id, body, reply_to, urgent, created_at ON messages BEGIN SELECT RAISE(ABORT, 'messages are preserved as sent'); END;
CREATE TABLE IF NOT EXISTS message_mentions (message_id INTEGER NOT NULL REFERENCES messages(id), user_id INTEGER NOT NULL REFERENCES users(id), PRIMARY KEY (message_id, user_id));
CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel_id, id);

-- Crew Rewards. Points live in their own ledger, separate from payroll; every change is a new entry.
CREATE TABLE IF NOT EXISTS recognition_categories (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, default_points INTEGER NOT NULL DEFAULT 0,
  safety INTEGER NOT NULL DEFAULT 0, sort INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived'))
);
CREATE TABLE IF NOT EXISTS recognitions (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  category TEXT NOT NULL, points INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL,
  awarded_by INTEGER NOT NULL REFERENCES users(id), awarded_at TEXT NOT NULL,
  nomination_id INTEGER, feedback_id INTEGER, group_ref TEXT,
  is_demo INTEGER NOT NULL DEFAULT 0
);
CREATE TRIGGER IF NOT EXISTS recognitions_no_update BEFORE UPDATE ON recognitions BEGIN SELECT RAISE(ABORT, 'recognition records are immutable'); END;
CREATE TRIGGER IF NOT EXISTS recognitions_no_delete BEFORE DELETE ON recognitions BEGIN SELECT RAISE(ABORT, 'recognition records are immutable'); END;
CREATE TABLE IF NOT EXISTS points_ledger (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  delta INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('award','redemption','adjustment','refund')),
  ref_type TEXT, ref_id INTEGER, reason TEXT,
  by_id INTEGER, at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS points_no_update BEFORE UPDATE ON points_ledger BEGIN SELECT RAISE(ABORT, 'the points history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS points_no_delete BEFORE DELETE ON points_ledger BEGIN SELECT RAISE(ABORT, 'the points history is immutable'); END;
CREATE TABLE IF NOT EXISTS nominations (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  nominee_id INTEGER NOT NULL REFERENCES users(id),
  nominator_id INTEGER NOT NULL REFERENCES users(id),
  category TEXT NOT NULL, reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Submitted' CHECK (status IN ('Submitted','Approved','Declined')),
  decided_by INTEGER, decided_at TEXT, decision_note TEXT, recognition_id INTEGER,
  client_token TEXT UNIQUE,
  created_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS nominations_no_delete BEFORE DELETE ON nominations BEGIN SELECT RAISE(ABORT, 'nominations cannot be deleted'); END;
CREATE TABLE IF NOT EXISTS badges (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT,
  sort INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived'))
);
CREATE TABLE IF NOT EXISTS badge_awards (
  id INTEGER PRIMARY KEY,
  badge_id INTEGER NOT NULL REFERENCES badges(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  reason TEXT, awarded_by INTEGER NOT NULL, awarded_at TEXT NOT NULL,
  UNIQUE (badge_id, user_id)
);
CREATE TRIGGER IF NOT EXISTS badge_awards_no_update BEFORE UPDATE ON badge_awards BEGIN SELECT RAISE(ABORT, 'badge awards are immutable'); END;
CREATE TRIGGER IF NOT EXISTS badge_awards_no_delete BEFORE DELETE ON badge_awards BEGIN SELECT RAISE(ABORT, 'badge awards are immutable'); END;
CREATE TABLE IF NOT EXISTS rewards (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL, description TEXT, photo_file_id INTEGER,
  points INTEGER NOT NULL, cost_cents INTEGER,
  quantity INTEGER, requirements TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','unavailable','archived')),
  created_by INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS redemptions (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  reward_id INTEGER NOT NULL REFERENCES rewards(id),
  reward_name TEXT NOT NULL, points INTEGER NOT NULL, note TEXT,
  status TEXT NOT NULL DEFAULT 'Requested' CHECK (status IN ('Requested','Approved','Fulfilled','Declined','Cancelled')),
  requested_at TEXT NOT NULL,
  decided_by INTEGER, decided_at TEXT, decision_note TEXT,
  fulfilled_by INTEGER, fulfilled_at TEXT, cost_cents INTEGER,
  client_token TEXT UNIQUE
);
CREATE TRIGGER IF NOT EXISTS redemptions_no_delete BEFORE DELETE ON redemptions BEGIN SELECT RAISE(ABORT, 'redemptions cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS redemptions_core_locked BEFORE UPDATE OF user_id, reward_id, reward_name, points, requested_at ON redemptions BEGIN SELECT RAISE(ABORT, 'redemption requests are preserved as submitted'); END;

-- Verified customer feedback and customer service competitions. Entered manually with a source reference until integrations are authorized.
CREATE TABLE IF NOT EXISTS customer_feedback (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL, source_ref TEXT,
  received_date TEXT NOT NULL,
  customer_label TEXT, excerpt TEXT NOT NULL,
  job_id INTEGER REFERENCES jobs(id), location_id INTEGER REFERENCES locations(id),
  entry_method TEXT NOT NULL DEFAULT 'Manually entered',
  status TEXT NOT NULL DEFAULT 'Pending verification' CHECK (status IN ('Pending verification','Verified','Not verified')),
  entered_by INTEGER NOT NULL, entered_at TEXT NOT NULL,
  verified_by INTEGER, verified_at TEXT, verification_note TEXT,
  is_demo INTEGER NOT NULL DEFAULT 0
);
CREATE TRIGGER IF NOT EXISTS feedback_no_delete BEFORE DELETE ON customer_feedback BEGIN SELECT RAISE(ABORT, 'feedback records cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS feedback_core_locked BEFORE UPDATE OF source, source_ref, received_date, customer_label, excerpt, job_id, entry_method, entered_by, entered_at ON customer_feedback
  WHEN OLD.status <> 'Pending verification' BEGIN SELECT RAISE(ABORT, 'verified feedback is preserved as recorded'); END;
CREATE TABLE IF NOT EXISTS feedback_people (feedback_id INTEGER NOT NULL REFERENCES customer_feedback(id), user_id INTEGER NOT NULL REFERENCES users(id), PRIMARY KEY (feedback_id, user_id));
CREATE TRIGGER IF NOT EXISTS feedback_people_locked BEFORE DELETE ON feedback_people WHEN (SELECT status FROM customer_feedback WHERE id = OLD.feedback_id) <> 'Pending verification'
  BEGIN SELECT RAISE(ABORT, 'verified feedback is preserved as recorded'); END;
CREATE TABLE IF NOT EXISTS competitions (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL, start_date TEXT NOT NULL, end_date TEXT NOT NULL,
  eligibility TEXT, criteria TEXT, rewards_text TEXT,
  locations_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed','cancelled')),
  created_by INTEGER, created_at TEXT NOT NULL,
  closed_by INTEGER, closed_at TEXT, results_json TEXT, winners_text TEXT
);
CREATE TRIGGER IF NOT EXISTS competitions_results_locked BEFORE UPDATE ON competitions WHEN OLD.status = 'closed' BEGIN SELECT RAISE(ABORT, 'closed competition results are preserved'); END;
CREATE TRIGGER IF NOT EXISTS competitions_no_delete BEFORE DELETE ON competitions BEGIN SELECT RAISE(ABORT, 'competitions cannot be deleted; cancel instead'); END;

-- ================= Phase 6: UTC Audit and Compliance Center =================
-- Driver qualification: one profile per employee who drives, configurable qualification items, and dated records.
CREATE TABLE IF NOT EXISTS driver_profiles (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','authorized','restricted','suspended','not_authorized')),
  restrictions TEXT, notes TEXT,
  updated_by INTEGER, updated_at TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS driver_status_history (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  from_status TEXT, to_status TEXT NOT NULL, restrictions TEXT, reason TEXT NOT NULL,
  changed_by INTEGER, changed_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS driver_hist_no_update BEFORE UPDATE ON driver_status_history BEGIN SELECT RAISE(ABORT, 'driver authorization history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS driver_hist_no_delete BEFORE DELETE ON driver_status_history BEGIN SELECT RAISE(ABORT, 'driver authorization history is immutable'); END;
CREATE TABLE IF NOT EXISTS dq_item_types (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE, description TEXT,
  has_expiry INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS dq_records (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  item_type_id INTEGER NOT NULL REFERENCES dq_item_types(id),
  reference TEXT, issuer TEXT, issued_date TEXT, expires_date TEXT, notes TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded','revoked')),
  status_reason TEXT, superseded_by INTEGER,
  verification_status TEXT NOT NULL DEFAULT 'pending' CHECK (verification_status IN ('pending','verified','rejected')),
  verified_by INTEGER, verified_at TEXT, verification_note TEXT,
  is_demo INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS dq_no_delete BEFORE DELETE ON dq_records BEGIN SELECT RAISE(ABORT, 'driver qualification records cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS dq_core_locked BEFORE UPDATE OF number, user_id, item_type_id, reference, issuer, issued_date, expires_date, created_by, created_at ON dq_records
  BEGIN SELECT RAISE(ABORT, 'driver qualification details are preserved; add a new record for a renewal or correction'); END;

-- Compliance requirements configured by management, exceptions to individual gaps, and saved gap snapshots.
CREATE TABLE IF NOT EXISTS compliance_requirements (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  check_type TEXT NOT NULL,
  params_json TEXT NOT NULL DEFAULT '{}',
  basis TEXT, corrective_text TEXT,
  responsible_id INTEGER REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'inactive' CHECK (status IN ('active','inactive')),
  is_suggested INTEGER NOT NULL DEFAULT 0,
  confirmed_by INTEGER, confirmed_at TEXT,
  created_by INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS compliance_exceptions (
  id INTEGER PRIMARY KEY,
  gap_key TEXT NOT NULL,
  requirement_id INTEGER REFERENCES compliance_requirements(id),
  kind TEXT NOT NULL CHECK (kind IN ('exception','not_applicable','external')),
  reason TEXT NOT NULL, external_system TEXT, external_location TEXT,
  expires_on TEXT,
  recorded_by INTEGER NOT NULL, recorded_at TEXT NOT NULL,
  revoked_by INTEGER, revoked_at TEXT, revoke_reason TEXT
);
CREATE TRIGGER IF NOT EXISTS exc_core_locked BEFORE UPDATE OF gap_key, requirement_id, kind, reason, external_system, external_location, expires_on, recorded_by, recorded_at ON compliance_exceptions
  BEGIN SELECT RAISE(ABORT, 'exceptions are preserved as recorded; revoke and record a new one'); END;
CREATE TRIGGER IF NOT EXISTS exc_no_delete BEFORE DELETE ON compliance_exceptions BEGIN SELECT RAISE(ABORT, 'exceptions cannot be deleted; revoke instead'); END;
CREATE TABLE IF NOT EXISTS gap_snapshots (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  note TEXT, rows_json TEXT NOT NULL, open_count INTEGER NOT NULL, total_count INTEGER NOT NULL,
  created_by INTEGER NOT NULL, created_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS gapsnap_no_update BEFORE UPDATE ON gap_snapshots BEGIN SELECT RAISE(ABORT, 'gap snapshots are immutable'); END;
CREATE TRIGGER IF NOT EXISTS gapsnap_no_delete BEFORE DELETE ON gap_snapshots BEGIN SELECT RAISE(ABORT, 'gap snapshots are immutable'); END;

-- Renewal calendar: custom renewal items, responsibility assignments and the completion history.
CREATE TABLE IF NOT EXISTS renewal_items (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL, category TEXT NOT NULL, description TEXT,
  due_date TEXT NOT NULL, reminder_days TEXT,
  responsible_id INTEGER REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  is_demo INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS renewal_assignments (
  entity_type TEXT NOT NULL, entity_id INTEGER NOT NULL, kind TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id), assigned_by INTEGER, assigned_at TEXT NOT NULL,
  PRIMARY KEY (entity_type, entity_id, kind)
);
CREATE TABLE IF NOT EXISTS renewal_completions (
  id INTEGER PRIMARY KEY,
  entity_type TEXT NOT NULL, entity_id INTEGER NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL,
  old_due TEXT, new_due TEXT, note TEXT,
  completed_by INTEGER, completed_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS renewal_done_no_update BEFORE UPDATE ON renewal_completions BEGIN SELECT RAISE(ABORT, 'renewal history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS renewal_done_no_delete BEFORE DELETE ON renewal_completions BEGIN SELECT RAISE(ABORT, 'renewal history is immutable'); END;

-- Corrective actions
CREATE TABLE IF NOT EXISTS corrective_actions (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  issue TEXT NOT NULL, source TEXT NOT NULL, source_ref TEXT,
  identified_date TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id), vehicle_id INTEGER REFERENCES vehicles(id), job_id INTEGER REFERENCES jobs(id),
  audit_case_id INTEGER,
  responsible_id INTEGER REFERENCES users(id),
  required_action TEXT NOT NULL, target_date TEXT,
  status TEXT NOT NULL DEFAULT 'Identified' CHECK (status IN ('Identified','Assigned','In Progress','Awaiting Verification','Completed','Verified','Closed')),
  completed_at TEXT, completed_by INTEGER, completion_note TEXT,
  verified_at TEXT, verified_by INTEGER, verification_note TEXT,
  closed_at TEXT, closed_by INTEGER,
  is_demo INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS ca_no_delete BEFORE DELETE ON corrective_actions BEGIN SELECT RAISE(ABORT, 'corrective actions cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS ca_core_locked BEFORE UPDATE OF number, issue, source, identified_date, created_by, created_at ON corrective_actions
  BEGIN SELECT RAISE(ABORT, 'the identified issue is preserved as recorded'); END;
CREATE TABLE IF NOT EXISTS corrective_events (
  id INTEGER PRIMARY KEY,
  action_id INTEGER NOT NULL REFERENCES corrective_actions(id),
  actor_id INTEGER, at TEXT NOT NULL, kind TEXT NOT NULL,
  from_status TEXT, to_status TEXT, comment TEXT
);
CREATE TRIGGER IF NOT EXISTS ca_events_no_update BEFORE UPDATE ON corrective_events BEGIN SELECT RAISE(ABORT, 'corrective action history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS ca_events_no_delete BEFORE DELETE ON corrective_events BEGIN SELECT RAISE(ABORT, 'corrective action history is immutable'); END;

-- Regulatory audit cases
CREATE TABLE IF NOT EXISTS audit_cases (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL, authority TEXT NOT NULL, contact TEXT, reference TEXT,
  received_date TEXT NOT NULL, deadline TEXT,
  period_from TEXT, period_to TEXT,
  assigned_to INTEGER REFERENCES users(id),
  requested_docs TEXT, notes TEXT,
  status TEXT NOT NULL DEFAULT 'Request Received',
  practice INTEGER NOT NULL DEFAULT 0,
  submitted_at TEXT, submitted_by INTEGER, submission_method TEXT, submission_note TEXT,
  closed_at TEXT,
  created_by INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS audit_cases_no_delete BEFORE DELETE ON audit_cases BEGIN SELECT RAISE(ABORT, 'audit cases cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS audit_cases_practice_locked BEFORE UPDATE OF practice ON audit_cases BEGIN SELECT RAISE(ABORT, 'a practice audit cannot be turned into a real one (or the reverse)'); END;
CREATE TABLE IF NOT EXISTS audit_case_events (
  id INTEGER PRIMARY KEY,
  case_id INTEGER NOT NULL REFERENCES audit_cases(id),
  actor_id INTEGER, at TEXT NOT NULL, kind TEXT NOT NULL,
  from_status TEXT, to_status TEXT, comment TEXT,
  direction TEXT, corr_date TEXT
);
CREATE TRIGGER IF NOT EXISTS audit_events_no_update BEFORE UPDATE ON audit_case_events BEGIN SELECT RAISE(ABORT, 'audit case history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS audit_events_no_delete BEFORE DELETE ON audit_case_events BEGIN SELECT RAISE(ABORT, 'audit case history is immutable'); END;
CREATE TABLE IF NOT EXISTS audit_case_tasks (
  id INTEGER PRIMARY KEY,
  case_id INTEGER NOT NULL REFERENCES audit_cases(id),
  description TEXT NOT NULL,
  assigned_to INTEGER REFERENCES users(id), due_date TEXT,
  status TEXT NOT NULL DEFAULT 'Requested' CHECK (status IN ('Requested','Located','Verified','Included','External records','Not available')),
  note TEXT,
  located_by INTEGER, located_at TEXT, verified_by INTEGER, verified_at TEXT, included_package_id INTEGER,
  created_by INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS audit_tasks_no_delete BEFORE DELETE ON audit_case_tasks BEGIN SELECT RAISE(ABORT, 'audit tasks cannot be deleted'); END;

-- Audit packages. Once generated, the stored ZIP and its index are never changed; a change makes a new version.
CREATE TABLE IF NOT EXISTS audit_packages (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  case_id INTEGER REFERENCES audit_cases(id),
  version INTEGER NOT NULL DEFAULT 1, parent_id INTEGER REFERENCES audit_packages(id),
  name TEXT NOT NULL, authority TEXT, reference TEXT,
  period_from TEXT, period_to TEXT,
  config_json TEXT NOT NULL DEFAULT '{}',
  exclusions_json TEXT NOT NULL DEFAULT '{}',
  practice INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft','Generated','Finalized','Submitted','Superseded')),
  generated_at TEXT, generated_by INTEGER,
  file_id INTEGER REFERENCES files(id), zip_sha256 TEXT, zip_bytes INTEGER,
  counts_json TEXT, failures_json TEXT, missing_json TEXT, excluded_json TEXT,
  finalized_at TEXT, finalized_by INTEGER,
  submitted_at TEXT, submitted_by INTEGER, submission_note TEXT,
  created_by INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS pkg_no_delete BEFORE DELETE ON audit_packages BEGIN SELECT RAISE(ABORT, 'audit packages cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS pkg_locked BEFORE UPDATE OF number, case_id, version, parent_id, name, authority, reference, period_from, period_to, config_json, exclusions_json, practice, generated_at, generated_by, file_id, zip_sha256, zip_bytes, counts_json, failures_json, missing_json, excluded_json ON audit_packages
  WHEN OLD.status <> 'Draft' BEGIN SELECT RAISE(ABORT, 'a generated audit package is preserved exactly; create a new version instead'); END;
CREATE TABLE IF NOT EXISTS audit_package_items (
  id INTEGER PRIMARY KEY,
  package_id INTEGER NOT NULL REFERENCES audit_packages(id),
  doc_number TEXT NOT NULL, title TEXT NOT NULL, category TEXT NOT NULL,
  related TEXT, record_date TEXT, filename TEXT NOT NULL, folder TEXT NOT NULL,
  record_status TEXT, source TEXT NOT NULL, source_file_id INTEGER, report_number TEXT,
  sha256 TEXT, bytes INTEGER, refs TEXT
);
CREATE TRIGGER IF NOT EXISTS pkg_items_no_update BEFORE UPDATE ON audit_package_items BEGIN SELECT RAISE(ABORT, 'audit package contents are immutable'); END;
CREATE TRIGGER IF NOT EXISTS pkg_items_no_delete BEFORE DELETE ON audit_package_items BEGIN SELECT RAISE(ABORT, 'audit package contents are immutable'); END;

-- Preservation holds and disposal authorizations
CREATE TABLE IF NOT EXISTS preservation_holds (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL, reason TEXT NOT NULL,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('all','employee','vehicle','job','incident','audit_case','category')),
  ref_id INTEGER, category TEXT, period_from TEXT, period_to TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','released')),
  placed_by INTEGER NOT NULL, placed_at TEXT NOT NULL,
  released_by INTEGER, released_at TEXT, release_reason TEXT
);
CREATE TRIGGER IF NOT EXISTS holds_no_delete BEFORE DELETE ON preservation_holds BEGIN SELECT RAISE(ABORT, 'preservation holds cannot be deleted; release instead'); END;
CREATE TRIGGER IF NOT EXISTS holds_core_locked BEFORE UPDATE OF number, title, reason, scope_kind, ref_id, category, period_from, period_to, placed_by, placed_at ON preservation_holds
  BEGIN SELECT RAISE(ABORT, 'preservation hold details are preserved as placed'); END;
CREATE TRIGGER IF NOT EXISTS holds_release_once BEFORE UPDATE OF status ON preservation_holds WHEN OLD.status = 'released' BEGIN SELECT RAISE(ABORT, 'a released hold cannot be changed; place a new hold'); END;
CREATE TABLE IF NOT EXISTS disposal_authorizations (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  category TEXT NOT NULL, records_before TEXT NOT NULL, description TEXT NOT NULL, reason TEXT NOT NULL,
  authorized_by INTEGER NOT NULL, authorized_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS disposal_no_update BEFORE UPDATE ON disposal_authorizations BEGIN SELECT RAISE(ABORT, 'disposal authorizations are immutable'); END;
CREATE TRIGGER IF NOT EXISTS disposal_no_delete BEFORE DELETE ON disposal_authorizations BEGIN SELECT RAISE(ABORT, 'disposal authorizations are immutable'); END;
CREATE INDEX IF NOT EXISTS idx_dq_user ON dq_records(user_id, item_type_id);
CREATE INDEX IF NOT EXISTS idx_exc_key ON compliance_exceptions(gap_key);
CREATE INDEX IF NOT EXISTS idx_pkg_items ON audit_package_items(package_id);

-- ================= Phase 7: employee experience and launch =================
-- Help Us Get Better: suggestions, confidential and anonymous feedback, serious workplace concerns.
-- Anonymous submissions store no submitter id, no IP and no actor in the audit log.
CREATE TABLE IF NOT EXISTS feedback_items (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  pathway TEXT NOT NULL CHECK (pathway IN ('standard','serious')),
  category TEXT NOT NULL,
  privacy TEXT NOT NULL CHECK (privacy IN ('identified','confidential','anonymous')),
  submitter_id INTEGER REFERENCES users(id),
  location_id INTEGER,
  title TEXT NOT NULL, description TEXT NOT NULL, proposed_solution TEXT,
  status TEXT NOT NULL DEFAULT 'Submitted' CHECK (status IN ('Submitted','Under Review','Additional Information Needed','Approved','Planned','Implemented','Closed')),
  assigned_to INTEGER, receipt_hash TEXT,
  implementation_note TEXT, implemented_at TEXT,
  recognized_at TEXT, recognized_by INTEGER, recognition_note TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS fbi_no_delete BEFORE DELETE ON feedback_items BEGIN SELECT RAISE(ABORT, 'feedback submissions cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS fbi_core_locked BEFORE UPDATE OF number, pathway, category, privacy, submitter_id, title, description, proposed_solution, created_at ON feedback_items
  BEGIN SELECT RAISE(ABORT, 'a submission is preserved exactly as the employee wrote it'); END;
CREATE TABLE IF NOT EXISTS feedback_events (
  id INTEGER PRIMARY KEY,
  item_id INTEGER NOT NULL REFERENCES feedback_items(id),
  at TEXT NOT NULL, actor_id INTEGER, actor_label TEXT,
  kind TEXT NOT NULL, from_status TEXT, to_status TEXT, body TEXT,
  shared INTEGER NOT NULL DEFAULT 0
);
CREATE TRIGGER IF NOT EXISTS feedback_events_no_update BEFORE UPDATE ON feedback_events BEGIN SELECT RAISE(ABORT, 'feedback history is immutable'); END;
CREATE TRIGGER IF NOT EXISTS feedback_events_no_delete BEFORE DELETE ON feedback_events BEGIN SELECT RAISE(ABORT, 'feedback history is immutable'); END;
CREATE INDEX IF NOT EXISTS idx_feedback_events ON feedback_events(item_id);
CREATE INDEX IF NOT EXISTS idx_feedback_submitter ON feedback_items(submitter_id);
CREATE INDEX IF NOT EXISTS idx_ca_source_ref ON corrective_actions(source_ref);

-- Emergency center
CREATE TABLE IF NOT EXISTS emergency_contacts (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL, category TEXT NOT NULL, phone TEXT, alt_phone TEXT, notes TEXT,
  location_id INTEGER, sort INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  updated_by INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS emergency_procedures (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
  draft_body TEXT, current_version INTEGER NOT NULL DEFAULT 0, requires_ack INTEGER NOT NULL DEFAULT 1, is_starter INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS ep_no_delete BEFORE DELETE ON emergency_procedures BEGIN SELECT RAISE(ABORT, 'emergency procedures cannot be deleted; archive instead'); END;
CREATE TABLE IF NOT EXISTS emergency_procedure_versions (
  id INTEGER PRIMARY KEY,
  procedure_id INTEGER NOT NULL REFERENCES emergency_procedures(id),
  version INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, change_note TEXT,
  approved_by INTEGER NOT NULL, approved_at TEXT NOT NULL,
  UNIQUE (procedure_id, version)
);
CREATE TRIGGER IF NOT EXISTS epv_no_update BEFORE UPDATE ON emergency_procedure_versions BEGIN SELECT RAISE(ABORT, 'published procedure versions are immutable'); END;
CREATE TRIGGER IF NOT EXISTS epv_no_delete BEFORE DELETE ON emergency_procedure_versions BEGIN SELECT RAISE(ABORT, 'published procedure versions are immutable'); END;
CREATE TABLE IF NOT EXISTS emergency_procedure_acks (
  procedure_id INTEGER NOT NULL, user_id INTEGER NOT NULL, version INTEGER NOT NULL, acknowledged_at TEXT NOT NULL,
  PRIMARY KEY (procedure_id, user_id, version)
);
CREATE TRIGGER IF NOT EXISTS epa_no_update BEFORE UPDATE ON emergency_procedure_acks BEGIN SELECT RAISE(ABORT, 'acknowledgments are immutable'); END;
CREATE TRIGGER IF NOT EXISTS epa_no_delete BEFORE DELETE ON emergency_procedure_acks BEGIN SELECT RAISE(ABORT, 'acknowledgments are immutable'); END;
CREATE TABLE IF NOT EXISTS emergency_events (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL, message TEXT, location_id INTEGER, is_drill INTEGER NOT NULL DEFAULT 0,
  started_by INTEGER NOT NULL, started_at TEXT NOT NULL,
  ended_by INTEGER, ended_at TEXT, end_note TEXT
);
CREATE TRIGGER IF NOT EXISTS ee_no_delete BEFORE DELETE ON emergency_events BEGIN SELECT RAISE(ABORT, 'emergency records cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS ee_core_locked BEFORE UPDATE OF number, title, message, location_id, is_drill, started_by, started_at ON emergency_events
  BEGIN SELECT RAISE(ABORT, 'emergency records are preserved as recorded'); END;
CREATE TABLE IF NOT EXISTS safety_status_reports (
  id INTEGER PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES emergency_events(id),
  user_id INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('safe','need_help','not_affected')),
  note TEXT, reported_by INTEGER NOT NULL, reported_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS ssr_no_update BEFORE UPDATE ON safety_status_reports BEGIN SELECT RAISE(ABORT, 'safety status reports are immutable'); END;
CREATE TRIGGER IF NOT EXISTS ssr_no_delete BEFORE DELETE ON safety_status_reports BEGIN SELECT RAISE(ABORT, 'safety status reports are immutable'); END;
CREATE INDEX IF NOT EXISTS idx_ssr_event ON safety_status_reports(event_id, user_id);

-- Disciplinary actions (written by management only; never created automatically)
CREATE TABLE IF NOT EXISTS disciplinary_actions (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  action_type TEXT NOT NULL, title TEXT NOT NULL,
  incident_date TEXT, description TEXT NOT NULL, policy TEXT, prior_steps TEXT, expectations TEXT, consequences TEXT, follow_up_date TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','issued','acknowledged','refused','void')),
  created_by INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  issued_by INTEGER, issued_at TEXT,
  ack_name TEXT, ack_at TEXT,
  refused_by INTEGER, refused_at TEXT, refusal_note TEXT, witness TEXT,
  void_by INTEGER, void_at TEXT, void_reason TEXT
);
CREATE TRIGGER IF NOT EXISTS da_no_delete BEFORE DELETE ON disciplinary_actions BEGIN SELECT RAISE(ABORT, 'disciplinary records cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS da_issued_locked BEFORE UPDATE OF number, user_id, action_type, title, incident_date, description, policy, prior_steps, expectations, consequences, follow_up_date, created_by, created_at, issued_by, issued_at ON disciplinary_actions
  WHEN OLD.status <> 'draft' BEGIN SELECT RAISE(ABORT, 'an issued disciplinary record is preserved exactly; add an addendum instead'); END;
CREATE TRIGGER IF NOT EXISTS da_ack_once BEFORE UPDATE OF ack_name, ack_at, refused_by, refused_at, refusal_note, witness ON disciplinary_actions
  WHEN OLD.ack_at IS NOT NULL OR OLD.refused_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'the acknowledgment record cannot be changed'); END;
CREATE TRIGGER IF NOT EXISTS da_status_forward BEFORE UPDATE OF status ON disciplinary_actions
  WHEN OLD.status = 'void' OR (OLD.status <> 'draft' AND NEW.status = 'draft') BEGIN SELECT RAISE(ABORT, 'an issued or voided disciplinary record cannot return to draft'); END;
CREATE TABLE IF NOT EXISTS disciplinary_entries (
  id INTEGER PRIMARY KEY,
  action_id INTEGER NOT NULL REFERENCES disciplinary_actions(id),
  kind TEXT NOT NULL CHECK (kind IN ('employee_response','addendum','follow_up')),
  body TEXT NOT NULL, author_id INTEGER NOT NULL, at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS de_no_update BEFORE UPDATE ON disciplinary_entries BEGIN SELECT RAISE(ABORT, 'disciplinary record entries are immutable'); END;
CREATE TRIGGER IF NOT EXISTS de_no_delete BEFORE DELETE ON disciplinary_entries BEGIN SELECT RAISE(ABORT, 'disciplinary record entries are immutable'); END;
CREATE INDEX IF NOT EXISTS idx_da_user ON disciplinary_actions(user_id);

-- Launch readiness: items ownership confirms by hand (automatic checks are computed live).
CREATE TABLE IF NOT EXISTS launch_checks (
  key TEXT PRIMARY KEY, done_by INTEGER NOT NULL, done_at TEXT NOT NULL, note TEXT
);

-- Phase 8: outside connections. Every connection starts off and stays off until an Owner records authorization and a
-- security review. Credentials live only in container environment variables, never in the database.
CREATE TABLE IF NOT EXISTS integrations (
  key TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'not_connected' CHECK (status IN ('not_connected','authorized','active','paused','revoked')),
  authorized_by INTEGER REFERENCES users(id), authorized_at TEXT, authorization_note TEXT, data_scope TEXT,
  security_json TEXT NOT NULL DEFAULT '{}', security_by INTEGER REFERENCES users(id), security_at TEXT,
  activated_by INTEGER REFERENCES users(id), activated_at TEXT,
  last_activity_at TEXT, last_status TEXT, last_error TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS integration_events (
  id INTEGER PRIMARY KEY,
  integration_key TEXT NOT NULL REFERENCES integrations(key),
  kind TEXT NOT NULL,           -- authorized | security_review | activated | paused | revoked | import | export | feed | sync | error
  direction TEXT,               -- in | out
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','partial','error')),
  records INTEGER NOT NULL DEFAULT 0, problems INTEGER NOT NULL DEFAULT 0,
  message TEXT, detail TEXT,
  actor_id INTEGER REFERENCES users(id), actor_label TEXT,
  at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS ie_no_update BEFORE UPDATE ON integration_events BEGIN SELECT RAISE(ABORT, 'integration history is preserved exactly'); END;
CREATE TRIGGER IF NOT EXISTS ie_no_delete BEFORE DELETE ON integration_events BEGIN SELECT RAISE(ABORT, 'integration history is preserved exactly'); END;
CREATE INDEX IF NOT EXISTS idx_ie_key ON integration_events(integration_key, at);
CREATE TABLE IF NOT EXISTS imported_records (
  id INTEGER PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES integration_events(id),
  integration_key TEXT NOT NULL,
  entity_type TEXT NOT NULL, entity_id INTEGER NOT NULL,
  external_ref TEXT, imported_by INTEGER REFERENCES users(id), imported_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS ir_no_update BEFORE UPDATE ON imported_records BEGIN SELECT RAISE(ABORT, 'import history is preserved exactly'); END;
CREATE TRIGGER IF NOT EXISTS ir_no_delete BEFORE DELETE ON imported_records BEGIN SELECT RAISE(ABORT, 'import history is preserved exactly'); END;
CREATE INDEX IF NOT EXISTS idx_ir_entity ON imported_records(entity_type, entity_id);
CREATE TABLE IF NOT EXISTS external_doc_refs (
  id INTEGER PRIMARY KEY,
  entity_type TEXT NOT NULL, entity_id INTEGER NOT NULL,
  system TEXT NOT NULL, doc_type TEXT NOT NULL,
  reference TEXT, location_url TEXT, note TEXT, file_id INTEGER REFERENCES files(id),
  added_by INTEGER NOT NULL REFERENCES users(id), added_at TEXT NOT NULL,
  removed_by INTEGER, removed_at TEXT, removed_reason TEXT
);
CREATE TRIGGER IF NOT EXISTS edr_no_delete BEFORE DELETE ON external_doc_refs BEGIN SELECT RAISE(ABORT, 'document references are preserved; mark them removed instead'); END;
CREATE TRIGGER IF NOT EXISTS edr_core_locked BEFORE UPDATE OF entity_type, entity_id, system, doc_type, reference, location_url, file_id, added_by, added_at ON external_doc_refs
BEGIN SELECT RAISE(ABORT, 'document references are preserved; add a new one instead'); END;
CREATE INDEX IF NOT EXISTS idx_edr_entity ON external_doc_refs(entity_type, entity_id);
CREATE TABLE IF NOT EXISTS calendar_feeds (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  include_timeoff INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, last_access_at TEXT, access_count INTEGER NOT NULL DEFAULT 0
);

-- Company job calendar link (every job), for people with calendar.company. Only a hash of the link's secret is stored.
CREATE TABLE IF NOT EXISTS company_calendar_feeds (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  include_customer INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, last_access_at TEXT, access_count INTEGER NOT NULL DEFAULT 0
);

-- SmartMoving read-only sync: crew member matching (confirmed by a person) and monthly API call counts.
CREATE TABLE IF NOT EXISTS sm_crew_members (
  sm_id TEXT PRIMARY KEY,
  name TEXT, email TEXT, phone TEXT, branch TEXT, role TEXT, status TEXT,
  user_id INTEGER REFERENCES users(id),
  match_note TEXT, matched_by INTEGER REFERENCES users(id), matched_at TEXT,
  first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS integration_usage (
  integration_key TEXT NOT NULL, month TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (integration_key, month)
);
`;

// Starting equipment catalogue and inspection items listed in the specification (Part Three §17-18).
// Ownership can rename, archive or add to them; they are operational lists, not regulatory requirements.
const STARTING_EQUIPMENT = [
  ['Moving Equipment', ['Furniture dollies', 'Appliance dollies', 'Hand trucks', 'Four-wheel dollies', 'Moving blankets', 'Furniture pads', 'Ratchet straps', 'Cargo straps', 'Moving bands', 'Floor protection', 'Door jamb protection', 'Mattress protection', 'Loading ramps', 'Toolkits'], 0, 0],
  ['Packing Materials', ['Small moving boxes', 'Medium moving boxes', 'Large moving boxes', 'Wardrobe boxes', 'Packing paper', 'Stretch wrap', 'Packing tape', 'Mattress bags', 'Specialty packing materials'], 1, 0],
  ['Safety Equipment', ['First-aid kits', 'Fire extinguishers', 'Safety vests', 'Work gloves', 'Emergency triangles', 'Protective equipment'], 0, 1],
  ['Junk Removal Equipment', ['Brooms', 'Shovels', 'Tarps', 'Rakes', 'Cleanup supplies', 'Protective equipment (junk removal)'], 0, 0],
];
const PRE_ITEMS = ['Tires', 'Wheels', 'Brakes', 'Steering', 'Headlights', 'Brake lights', 'Turn signals', 'Hazard lights', 'Mirrors', 'Windshield', 'Windshield wipers', 'Horn', 'Seat belts',
  'Fluid levels', 'Visible leaks', 'Battery condition', 'Dashboard warning lights', 'Fire extinguisher', 'Emergency warning triangles', 'First-aid kit', 'Cargo doors', 'Liftgate', 'Loading ramp',
  'Cargo securement equipment', 'Overall vehicle condition'];
// Items flagged "critical" put the vehicle out of service when a defect is reported. Ownership should review this list.
const PRE_CRITICAL = new Set(['Tires', 'Wheels', 'Brakes', 'Steering', 'Headlights', 'Brake lights', 'Turn signals', 'Windshield', 'Seat belts', 'Visible leaks']);
const STARTING_CHECKLISTS = {
  pre: PRE_ITEMS.map((n) => ({ name: n, critical: PRE_CRITICAL.has(n) })),
  post: ['Cab cleanliness', 'Cargo area cleanliness', 'Equipment returned', 'Moving blankets organized', 'Cargo straps organized', 'Trash removed', 'Vehicle secured', 'Keys returned'].map((n) => ({ name: n, critical: false })),
};

// Phase 5 starting lists from the specification (Part Five §24-26). Course outlines are drafts with headings only:
// management writes or uploads the actual content, and regulatory courses need approval before publishing.
const STARTER_COURSES = [
  ['New Employee Orientation', 'New Employee Orientation', 0, ['Company history', 'Company mission', 'Company values', 'Employee handbook', 'Customer service expectations', 'Workplace conduct', 'Attendance expectations', 'Communication procedures', 'Uniform standards', 'Professional appearance']],
  ['Professional Moving Fundamentals', 'Professional Moving', 0, ['Proper lifting techniques', 'Furniture protection', 'Floor protection', 'Property protection', 'Furniture disassembly', 'Furniture reassembly', 'Truck loading', 'Cargo securement', 'Packing techniques', 'Specialty item handling', 'Customer communication', 'Jobsite professionalism']],
  ['Safety Training', 'Safety', 0, ['Workplace injury prevention', 'Personal protective equipment', 'Vehicle safety', 'Heat exposure', 'Cold exposure', 'Hazard identification', 'Emergency response', 'Incident reporting', 'Safe equipment operation']],
  ['Regulatory and Compliance Training', 'Regulatory and Compliance', 1, ['Applicable UTC requirements', 'Household goods transportation procedures', 'Customer documentation', 'Estimate procedures', 'Revised estimate authorization', 'Customer rights and responsibilities', 'Applicable tariff procedures', 'Vehicle inspection requirements', 'Driver responsibilities', 'Recordkeeping procedures', 'Regulatory audit cooperation']],
  ['Junk Removal Training', 'Junk Removal', 0, ['Material identification', 'Safe loading', 'Disposal procedures', 'Recycling procedures', 'Donation procedures', 'Hazardous material restrictions', 'Property protection', 'Jobsite cleanup']],
  ['Crew Lead Development', 'Crew Lead Development', 0, ['Leadership expectations', 'Crew organization', 'Customer communication', 'Time management', 'Scope change procedures', 'Quality control', 'Conflict resolution', 'Incident management', 'Job completion procedures', 'Employee mentoring']],
];
const STARTER_ONBOARDING = [
  ['Sign in to Crew Central and check your profile', 'employee', null], ['Add your emergency contact', 'employee', null],
  ['Complete New Employee Orientation', 'employee', 'New Employee Orientation'], ['Complete Safety Training', 'employee', 'Safety Training'],
  ['Read and acknowledge the employee handbook', 'employee', null],
  ['Issue uniform and protective equipment', 'manager', null], ['Review attendance and communication expectations in person', 'manager', null],
  ['First jobs shadowing an experienced crew lead', 'manager', null], ['Collect driver documents (only if the employee will drive)', 'manager', null],
];
// [name, kind, membership, location name prefix, post policy, description]
const STARTER_CHANNELS = [
  ['Company Announcements', 'company', 'everyone', null, 'managers', 'Company-wide updates from management.'],
  ['Freeland Crew', 'location', 'location', 'Freeland', 'everyone', 'Everyone based in Freeland.'],
  ['Oak Harbor Crew', 'location', 'location', 'Oak Harbor', 'everyone', 'Everyone based in Oak Harbor.'],
  ['Crew Leads', 'leads', 'leads', null, 'everyone', 'Crew leads and management.'],
  ['Fleet and Maintenance', 'topic', 'everyone', null, 'everyone', 'Trucks, equipment and repairs.'],
  ['Moving Operations', 'topic', 'everyone', null, 'everyone', 'Moving jobs and procedures.'],
  ['Junk Removal Operations', 'topic', 'everyone', null, 'everyone', 'Junk removal jobs, disposal and recycling.'],
  ['Training and Safety', 'topic', 'everyone', null, 'everyone', 'Training news and safety reminders.'],
  ['Employee Recognition', 'topic', 'everyone', null, 'everyone', 'Shout-outs and Crew Rewards news.'],
  ['Compliance and Regulatory Updates', 'topic', 'everyone', null, 'managers', 'Management-approved regulatory updates.'],
];
const STARTER_BADGES = ['Customer Service Champion', 'Safety Champion', 'Team Player', 'Moving Professional', 'Packing Specialist', 'Junk Removal Specialist', 'Crew Leader', 'Training Champion', 'Above and Beyond', 'Employee Mentor', 'Years of Service'];
// [category, starting points, counts as safety recognition]. Ownership sets the real values under Crew Rewards → Settings.
const STARTER_RECOGNITION = [
  ['Exceptional customer service', 50, 0], ['Positive customer feedback', 25, 0], ['Outstanding teamwork', 25, 0], ['Safe working practices', 25, 1],
  ['Leadership', 50, 0], ['Training achievements', 25, 0], ['Professionalism', 25, 0], ['Mentoring new employees', 50, 0],
  ['Operational improvements', 50, 0], ['Going above and beyond', 50, 0], ['Employment anniversaries', 100, 0], ['Community involvement', 25, 0],
];

// Phase 6 starting lists. Driver qualification items and compliance requirements are editable; requirements that depend on
// regulations start switched OFF ("suggested") so ownership confirms each one before it counts toward the dashboard.
const STARTER_DQ_ITEMS = [
  ["Driver's license", 'Copy of the current license. Note the class, endorsements and any restrictions.', 1],
  ["Medical examiner's certificate", 'Only where it applies to the vehicles this person drives. Confirm applicability against your regulatory requirements.', 1],
  ['Driving record (MVR) review', 'Record the date management reviewed the driving record and attach it.', 1],
  ['Road test or driving evaluation', 'Who evaluated the driver, when, and on which vehicle type.', 0],
  ['Driver application and employment history', '', 0],
  ['Other driver qualification document', '', 0],
];
// [name, check_type, params, active, suggested, corrective text]
const STARTER_REQUIREMENTS = [
  ["Driver's license on file and current for every authorized driver", 'driver_item', { item: "Driver's license" }, 1, 0, 'Collect a copy of the current license and record it in the driver qualification file.'],
  ["Medical examiner's certificate on file (where applicable)", 'driver_item', { item: "Medical examiner's certificate" }, 0, 1, 'Collect the current certificate, or record that it does not apply to this driver.'],
  ['Driving record review on file', 'driver_item', { item: 'Driving record (MVR) review' }, 0, 1, 'Review the driving record and record the review.'],
  ['Drivers assigned to jobs are authorized drivers', 'driver_assignment', { days: 30 }, 1, 0, 'Confirm the driver is authorized or correct the assignment.'],
  ['Vehicle registration date on file and current', 'vehicle_date', { field: 'registration_exp' }, 1, 0, 'Renew the registration and update the vehicle record.'],
  ['Annual vehicle inspection current', 'vehicle_date', { field: 'annual_inspection_exp' }, 0, 1, 'Schedule the inspection and update the vehicle record.'],
  ['Scheduled pre-trip and post-trip inspections completed', 'inspections', { days: 30 }, 1, 0, 'Find out why the inspection is missing and remind the driver. Never back-fill an inspection.'],
  ['Vehicle defects corrected and documented', 'defects', {}, 1, 0, 'Record the repair (or why no repair was needed) on the defect.'],
  ['Preventative maintenance up to date', 'pm', {}, 1, 0, 'Schedule the service and record it when done.'],
  ['Assigned training completed on time', 'training', {}, 1, 0, 'Remind the employee and set a new completion date.'],
  ['Employee certifications current', 'certification', {}, 1, 0, 'Arrange renewal and record the new certification.'],
  ['Required policy acknowledgments completed', 'doc_acks', {}, 1, 0, 'Remind the employee to read and acknowledge the document.'],
  ['Revised estimate documented for scope changes', 'scope_estimate', {}, 1, 0, 'Record the revised estimate reference or upload the signed revised estimate.'],
  ['Customer authorization documented for approved scope changes', 'scope_auth', {}, 1, 0, 'Record how and when the customer authorized the change, or upload the authorization.'],
  ['Corrective actions completed by their target date', 'corrective', {}, 1, 0, 'Complete the corrective action or set a realistic new target date with a reason.'],
  ['UTC household goods operating authority (permit) on file', 'document', { category: 'Operating Authority' }, 0, 1, 'Upload the current permit to the regulatory library and verify it.'],
  ['USDOT and federal registration on file (where applicable)', 'document', { category: 'USDOT and Federal Registration' }, 0, 1, 'Upload the current registration and verify it.'],
  ['Company insurance documentation on file', 'document', { category: 'Insurance Documentation' }, 0, 1, 'Upload the current certificate of insurance and verify it.'],
  ['Household goods tariff on file', 'document', { category: 'Household Goods Tariffs' }, 0, 1, 'Upload the tariff currently in use and verify it.'],
  ['Customer information and disclosure documents on file', 'document', { category: 'Customer Information and Disclosure Documents' }, 0, 1, 'Upload the current customer documents and verify them.'],
  ['Vehicle registration document on file for each vehicle', 'document', { category: 'Vehicle Registration', per: 'vehicle' }, 0, 1, 'Upload each vehicle\'s registration, linked to the vehicle.'],
];

// Emergency procedure guides named in the specification (Part Six §29). Content must be written and approved by management.
const STARTER_PROCEDURES = ['Employee Injury', 'Customer Injury', 'Vehicle Accident', 'Vehicle Breakdown', 'Fire', 'Severe Weather', 'Hazardous Material Discovery',
  'Unsafe Jobsite Conditions', 'Customer Threats', 'Aggressive Behavior', 'Medical Emergencies', 'Natural Disasters'];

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
  required_job_docs: '',
  sm_include_customer: '0',
  sm_default_location: '',
  sm_days_ahead: '14',
  sm_monthly_cap: '15000',
  sm_auto_sync: '1',
  allow_employee_delete: '1',
  show_employee_numbers: '1',
  // Kris, 2026-12-07: show every employee's phone number in the Employee Directory (Owner can turn off).
  directory_phones_all: '1',
  invite_message: '',
  require_mfa_admins: '1',
  company_address: '',
  operating_authority: '',
  report_confidentiality: 'CONFIDENTIAL — Internal business record of BackBreakersNW. Do not distribute without authorization.',
  report_footer: 'Generated by BackBreakersNW Crew Central',
  logo_file_id: '',
  emergency_contacts: '',
  quiet_hours_start: '20',
  quiet_hours_end: '6',
  default_reminder_days: '90,60,30,14,7,0,-7',
  app_url: '',
  default_inspection_days: '1,2,3,4,5,6',
  pm_reminder_days: '14,7,0',
  pm_reminder_miles: '500',
  // Phase 4. Leave categories treated as possibly protected (e.g. Washington paid sick leave): reviewers are warned not to deny them for staffing or notice reasons.
  protected_leave_categories: 'Sick leave',
  // Days after a job is completed or cancelled that assigned crew can still see customer name, addresses and access instructions.
  customer_info_days: '7',
  // Incident categories that send urgent alerts to incident managers on submission.
  serious_incident_categories: 'Employee injury,Customer injury,Vehicle accident',
  // Scope-change estimate threshold (percent of the original estimate) and the earlier warning level. Ownership must confirm against current Washington rules and the estimate type.
  scope_threshold_pct: '125',
  scope_warning_pct: '110',
  scope_instructions: '',
  // Phase 5. Shown at the top of Messages and in the messaging policy.
  feedback_anonymous: '1',
  serious_concern_note: 'Use this for concerns such as harassment, discrimination, retaliation, threats, serious safety violations or illegal activity. Only the people ownership has designated can read it. If anyone is in immediate danger, call 911 first. You may also contact the appropriate government agency directly.',
  payroll_url: '',
  messaging_policy: 'Messages are company records. Authorized administrators may review and export messages for documented business reasons (safety, regulatory, legal or policy), and every export is logged. You are not expected to read or reply to routine messages outside your working hours. Messages are not an emergency service: call 911 in an emergency.',
  recognition_period: 'monthly',
  cert_reminder_days: '60,30,14,0',
  // Phase 6. Reminder schedule for driver qualification records and custom renewal items (negative = days after expiration).
  compliance_reminder_days: '90,60,30,14,7,0,-7',
  // Driving Log warnings (hours). Blank = no warning. Company thresholds only; Owner must confirm the applicable limits with the UTC.
  drive_limit_day_hours: '',
  drive_window_hours: '',
  drive_week_hours: '',
  drive_week_days: '7',
  drive_open_alert_hours: '12',
};

// Record categories for retention settings (spec Part Seven §40). Periods start unset on purpose:
// ownership must enter verified values; nothing is hard-coded.
const RETENTION_CATEGORIES = [
  ['employee_records', 'Employee records'], ['former_employee_records', 'Former employee records'], ['driver_qualification', 'Driver qualification records'],
  ['vehicle_records', 'Vehicle records'], ['inspection_records', 'Inspection records'], ['maintenance_records', 'Maintenance records'],
  ['accident_records', 'Accident records'], ['training_records', 'Training records'], ['company_policies', 'Company policies'],
  ['customer_documentation', 'Customer documentation'], ['scope_change_documentation', 'Scope change documentation'], ['revised_estimates', 'Revised estimates'],
  ['regulatory_correspondence', 'Regulatory correspondence'], ['audit_logs', 'Administrative audit logs'], ['audit_packages', 'Historical audit packages'],
  ['announcements', 'Announcements and acknowledgments'], ['form_submissions', 'Form and checklist submissions'], ['company_documents', 'Company documents'],
  ['messages', 'Messages and group chats'], ['rewards_records', 'Recognition and rewards records'], ['customer_feedback', 'Customer feedback records'],
  ['corrective_actions', 'Corrective action records'], ['audit_cases', 'Regulatory audit case records'],
  ['employee_feedback', 'Employee suggestions and concerns'], ['emergency_records', 'Emergency procedures and response records'], ['disciplinary_records', 'Disciplinary records'],
  ['integration_records', 'Integration, import and synchronization history'],
];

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

// Outside connections from the specification (Part Two §15, Phase 8).
const INTEGRATION_KEYS = require('./integrations').KEYS;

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
    // Migration 3 (Phase 2): new Administrator defaults and retention categories.
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 3').get()) {
      const admin = db.prepare("SELECT id FROM roles WHERE key = 'admin'").get();
      ['documents.manage', 'documents.regulatory', 'forms.manage', 'requests.review'].forEach((p) => insPerm.run(admin.id, p));
      const mgr = db.prepare("SELECT id FROM roles WHERE key = 'manager'").get();
      insPerm.run(mgr.id, 'requests.review');
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (3, ?)').run(now);
    }
    // Migration 4 (Phase 3): fleet permissions, vehicle link on documents, starting equipment list and inspection checklists.
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 4').get()) {
      if (!db.prepare('PRAGMA table_info(documents)').all().some((c) => c.name === 'vehicle_id')) db.exec('ALTER TABLE documents ADD COLUMN vehicle_id INTEGER');
      const admin = db.prepare("SELECT id FROM roles WHERE key = 'admin'").get();
      ['fleet.view', 'fleet.manage', 'fleet.return_to_service', 'maintenance.manage'].forEach((p) => insPerm.run(admin.id, p));
      const mgr = db.prepare("SELECT id FROM roles WHERE key = 'manager'").get();
      insPerm.run(mgr.id, 'fleet.view');
      const insItem = db.prepare('INSERT OR IGNORE INTO equipment_items (category, name, consumable, safety, created_at, updated_at) VALUES (?,?,?,?,?,?)');
      for (const [cat, names, consumable, safety] of STARTING_EQUIPMENT) names.forEach((n) => insItem.run(cat, n, consumable, safety, now, now));
      const insList = db.prepare("INSERT OR IGNORE INTO inspection_checklists (kind, classification, current_version, updated_at) VALUES (?, '', 1, ?)");
      const insVer = db.prepare('INSERT OR IGNORE INTO inspection_checklist_versions (checklist_id, version, items_json, change_note, created_at) VALUES (?, 1, ?, ?, ?)');
      for (const [kind, items] of Object.entries(STARTING_CHECKLISTS)) {
        insList.run(kind, now);
        const id = db.prepare("SELECT id FROM inspection_checklists WHERE kind = ? AND classification = ''").get(kind).id;
        insVer.run(id, JSON.stringify(items), 'Starting list from the Crew Central specification. Review it against your vehicles and regulatory obligations.', now);
      }
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (4, ?)').run(now);
    }
    // Migration 5 (Phase 4): daily operations permissions.
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 5').get()) {
      const admin = db.prepare("SELECT id FROM roles WHERE key = 'admin'").get();
      ['timeoff.review', 'schedule.view', 'schedule.manage', 'incidents.manage', 'scope.manage'].forEach((p) => insPerm.run(admin.id, p));
      const mgr = db.prepare("SELECT id FROM roles WHERE key = 'manager'").get();
      ['timeoff.review', 'schedule.view'].forEach((p) => insPerm.run(mgr.id, p));
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (5, ?)').run(now);
    }
    // Migration 6 (Phase 5): training, messaging and rewards permissions and starting lists.
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 6').get()) {
      const admin = db.prepare("SELECT id FROM roles WHERE key = 'admin'").get();
      ['training.manage', 'training.verify', 'messages.manage', 'messages.urgent', 'rewards.manage'].forEach((p) => insPerm.run(admin.id, p));
      const mgr = db.prepare("SELECT id FROM roles WHERE key = 'manager'").get();
      ['training.verify', 'messages.urgent'].forEach((p) => insPerm.run(mgr.id, p));
      const courseIds = {};
      STARTER_COURSES.forEach(([title, program, regulatory, topics], i) => {
        const intro = regulatory
          ? '[Management must write or upload verified content for this course. Do not publish it until the content has been checked against current UTC rules and approved by ownership.]\n\n'
          : '[Starting outline from the Crew Central specification. Replace each placeholder with your company\'s own instructions, photos or videos before publishing.]\n\n';
        const content = intro + topics.map((t) => `## ${t}\n[Add your company's instructions for this topic.]`).join('\n\n');
        const id = Number(db.prepare(`INSERT INTO courses (number, title, program, summary, regulatory, draft_content, draft_ack, is_starter, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,1,?,?)`).run(`CRS-${String(i + 1).padStart(4, '0')}`, title, program, null, regulatory, content,
          'I have read and understood this training and will ask my crew lead or manager about anything I am unsure of.', now, now).lastInsertRowid);
        courseIds[title] = id;
      });
      STARTER_ONBOARDING.forEach(([title, owner, course], i) => db.prepare('INSERT INTO onboarding_items (title, owner, course_id, sort, created_at, updated_at) VALUES (?,?,?,?,?,?)').run(title, owner, course ? courseIds[course] : null, i, now, now));
      for (const [name, kind, membership, locName, post, desc] of STARTER_CHANNELS) {
        const lid = locName ? (db.prepare('SELECT id FROM locations WHERE name LIKE ?').get(`${locName}%`) || {}).id : null;
        if (locName && !lid) continue;
        db.prepare('INSERT INTO channels (name, kind, description, membership, location_id, post_policy, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)').run(name, kind, desc, membership, lid || null, post, now, now);
      }
      STARTER_BADGES.forEach((n, i) => db.prepare('INSERT OR IGNORE INTO badges (name, sort) VALUES (?, ?)').run(n, i));
      STARTER_RECOGNITION.forEach(([n, pts, safety], i) => db.prepare('INSERT OR IGNORE INTO recognition_categories (name, default_points, safety, sort) VALUES (?,?,?,?)').run(n, pts, safety, i));
      db.prepare("INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES ('onboarding_since', ?, ?)").run(now, now);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (6, ?)').run(now);
    }
    // Migration 7 (Phase 6): compliance permissions, driver qualification items and suggested compliance requirements.
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 7').get()) {
      const admin = db.prepare("SELECT id FROM roles WHERE key = 'admin'").get();
      ['compliance.view', 'compliance.manage', 'audits.manage', 'drivers.view', 'drivers.manage'].forEach((p) => insPerm.run(admin.id, p));
      const mgr = db.prepare("SELECT id FROM roles WHERE key = 'manager'").get();
      ['drivers.view'].forEach((p) => insPerm.run(mgr.id, p));
      STARTER_DQ_ITEMS.forEach(([n, d, exp], i) => db.prepare('INSERT OR IGNORE INTO dq_item_types (name, description, has_expiry, sort, created_at, updated_at) VALUES (?,?,?,?,?,?)').run(n, d || null, exp, i, now, now));
      STARTER_REQUIREMENTS.forEach(([name, type, params, active, suggested, fix], i) => {
        if (type === 'driver_item') params = { item_type_id: (db.prepare('SELECT id FROM dq_item_types WHERE name = ?').get(params.item) || {}).id };
        db.prepare(`INSERT INTO compliance_requirements (number, name, check_type, params_json, corrective_text, status, is_suggested, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?)`).run(`REQ-${String(i + 1).padStart(4, '0')}`, name, type, JSON.stringify(params), fix, active ? 'active' : 'inactive', suggested, now, now);
      });
      // Anyone already listed with authorized vehicle classifications starts with a driver profile awaiting review (not authorized automatically).
      for (const u of db.prepare("SELECT id FROM users WHERE vehicle_classes IS NOT NULL AND TRIM(vehicle_classes) <> ''").all()) {
        db.prepare("INSERT OR IGNORE INTO driver_profiles (user_id, status, notes, updated_at, created_at) VALUES (?, 'pending', 'Created by the Phase 6 update because authorized vehicle classifications were on file. Review and record a decision.', ?, ?)").run(u.id, now, now);
      }
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (7, ?)').run(now);
    }
    // Migration 8 (Phase 7): feedback, emergency center, disciplinary records and launch permissions.
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 8').get()) {
      const admin = db.prepare("SELECT id FROM roles WHERE key = 'admin'").get();
      ['feedback.manage', 'emergency.manage', 'discipline.manage'].forEach((p) => insPerm.run(admin.id, p));
      STARTER_PROCEDURES.forEach((t, i) => db.prepare('INSERT INTO emergency_procedures (number, title, sort, draft_body, is_starter, created_at, updated_at) VALUES (?,?,?,?,1,?,?)')
        .run(`EP-${String(i + 1).padStart(4, '0')}`, t, i, `[Management must write and approve the company's instructions for: ${t}. Start with "Call 911 first if anyone is in danger." Do not publish until ownership has approved the wording.]`, now, now));
      // Carry over contacts entered in Company Settings (one "Name | phone" per line).
      const old = (db.prepare("SELECT value FROM settings WHERE key = 'emergency_contacts'").get() || {}).value || '';
      old.split('\n').map((l) => l.trim()).filter(Boolean).forEach((l, i) => {
        const [name, phone] = l.split('|').map((x) => x.trim());
        if (name) db.prepare("INSERT INTO emergency_contacts (name, category, phone, sort, created_at, updated_at) VALUES (?, 'Other company contact', ?, ?, ?, ?)").run(name.slice(0, 120), (phone || '').slice(0, 40) || null, i, now, now);
      });
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (8, ?)').run(now);
    }
    // Migration 9 (Phase 8): integration records (all start switched off) and the integrations.view permission.
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 9').get()) {
      const admin = db.prepare("SELECT id FROM roles WHERE key = 'admin'").get();
      insPerm.run(admin.id, 'integrations.view');
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (9, ?)').run(now);
    }
    // Migration 10: SmartMoving sync columns on jobs and crew assignments.
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 10').get()) {
      const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
      const jc = cols('jobs');
      if (!jc.includes('external_id')) db.exec('ALTER TABLE jobs ADD COLUMN external_id TEXT');
      if (!jc.includes('external_opportunity_id')) db.exec('ALTER TABLE jobs ADD COLUMN external_opportunity_id TEXT');
      if (!jc.includes('synced_at')) db.exec('ALTER TABLE jobs ADD COLUMN synced_at TEXT');
      if (!jc.includes('arrival_window')) db.exec('ALTER TABLE jobs ADD COLUMN arrival_window TEXT');
      if (!cols('job_crew').includes('source')) db.exec('ALTER TABLE job_crew ADD COLUMN source TEXT');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_external ON jobs(external_id) WHERE external_id IS NOT NULL');
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (10, ?)').run(now);
    }
    // Migration 11: company job calendar permission for Administrators (Owners have every permission).
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 11').get()) {
      const admin = db.prepare("SELECT id FROM roles WHERE key = 'admin'").get();
      if (admin) insPerm.run(admin.id, 'calendar.company');
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (11, ?)').run(now);
    }
    // Migration 12: employees confirm their own contact and emergency details (asked at first sign-in).
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 12').get()) {
      if (!db.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'details_confirmed_at')) db.exec('ALTER TABLE users ADD COLUMN details_confirmed_at TEXT');
      // People whose details are already on file are not asked again.
      db.prepare("UPDATE users SET details_confirmed_at = ? WHERE phone IS NOT NULL AND phone <> '' AND emergency_name IS NOT NULL AND emergency_name <> '' AND emergency_phone IS NOT NULL AND emergency_phone <> ''").run(now);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (12, ?)').run(now);
    }
    // Migration 13: never-accepted invitations can be deleted by an Owner (all other employee records stay protected).
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 13').get()) {
      db.exec(`DROP TRIGGER IF EXISTS users_no_delete; DROP TRIGGER IF EXISTS status_hist_no_delete;
CREATE TRIGGER users_no_delete BEFORE DELETE ON users
WHEN NOT (OLD.status = 'invited' AND OLD.password_hash IS NULL AND OLD.last_login_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'employee records cannot be deleted; deactivate instead'); END;
CREATE TRIGGER status_hist_no_delete BEFORE DELETE ON employee_status_history
WHEN NOT EXISTS (SELECT 1 FROM users WHERE id = OLD.user_id AND status = 'invited' AND password_hash IS NULL AND last_login_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'status history is immutable'); END;`);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (13, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 14').get()) {
      // Owners can drag equipment items into their own order within each category; start alphabetical.
      if (!db.prepare("SELECT 1 FROM pragma_table_info('equipment_items') WHERE name = 'sort'").get()) db.exec('ALTER TABLE equipment_items ADD COLUMN sort INTEGER NOT NULL DEFAULT 0');
      db.exec(`UPDATE equipment_items SET sort = (SELECT COUNT(*) FROM equipment_items o WHERE o.category = equipment_items.category AND o.name < equipment_items.name)`);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (14, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 15').get()) {
      // Catalogue sections that can exist before they have items (Kris asked for a Tool Box section).
      db.exec('CREATE TABLE IF NOT EXISTS equipment_categories (name TEXT PRIMARY KEY, created_at TEXT NOT NULL)');
      db.prepare('INSERT OR IGNORE INTO equipment_categories (name, created_at) VALUES (?, ?)').run('Tool Box', now);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (15, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 16').get()) {
      // Title Case for the starter emergency procedure names (Kris, 2026-12-03). Only names still exactly as first created.
      const up = db.prepare('UPDATE emergency_procedures SET title = ?, updated_at = ? WHERE is_starter = 1 AND title = ?');
      STARTER_PROCEDURES.forEach((t) => up.run(t, now, t.charAt(0) + t.slice(1).toLowerCase()));
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (16, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 17').get()) {
      // Sections turned off on a standard equipment list (e.g. no moving equipment on a junk truck list).
      db.exec('CREATE TABLE IF NOT EXISTS equipment_profile_hidden (profile_id INTEGER NOT NULL REFERENCES equipment_profiles(id), category TEXT NOT NULL, PRIMARY KEY (profile_id, category))');
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (17, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 18').get()) {
      // Driving Log (Kris, 2026-12-05): driver, truck and job for every stretch of driving. Never deleted; corrections keep history.
      db.exec(`CREATE TABLE IF NOT EXISTS driving_logs (
        id INTEGER PRIMARY KEY, number TEXT UNIQUE NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id), vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
        job_id INTEGER REFERENCES jobs(id), started_at TEXT NOT NULL, ended_at TEXT, start_odometer INTEGER, end_odometer INTEGER, notes TEXT,
        entry TEXT NOT NULL DEFAULT 'live' CHECK (entry IN ('live','late')), status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','voided')),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_drive_user ON driving_logs(user_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_drive_vehicle ON driving_logs(vehicle_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_drive_job ON driving_logs(job_id);
      CREATE TRIGGER IF NOT EXISTS driving_logs_no_delete BEFORE DELETE ON driving_logs BEGIN SELECT RAISE(ABORT, 'Driving log entries cannot be deleted. Void them instead.'); END;
      CREATE TABLE IF NOT EXISTS driving_log_changes (
        id INTEGER PRIMARY KEY, log_id INTEGER NOT NULL REFERENCES driving_logs(id), changed_by INTEGER REFERENCES users(id), changed_at TEXT NOT NULL,
        before_json TEXT NOT NULL, after_json TEXT NOT NULL, reason TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS driving_log_changes_no_update BEFORE UPDATE ON driving_log_changes BEGIN SELECT RAISE(ABORT, 'Correction history is permanent.'); END;
      CREATE TRIGGER IF NOT EXISTS driving_log_changes_no_delete BEFORE DELETE ON driving_log_changes BEGIN SELECT RAISE(ABORT, 'Correction history is permanent.'); END;`);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (18, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 19').get()) {
      // Kris, 2026-12-04: the Team Lead department is now "Team Lead / Driver". Same record, so assignments carry over.
      if (!db.prepare("SELECT 1 FROM departments WHERE name = 'Team Lead / Driver'").get()) db.prepare("UPDATE departments SET name = 'Team Lead / Driver', updated_at = ? WHERE name = 'Team Lead'").run(now);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (19, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 20').get()) {
      // My Tasks: a private to-do list for Owners and Admins (Kris, 2026-12-05).
      db.exec(`CREATE TABLE IF NOT EXISTS admin_tasks (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), title TEXT NOT NULL, notes TEXT,
        due_date TEXT, priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal','high')), done_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_admin_tasks_user ON admin_tasks(user_id, done_at);`);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (20, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 21').get()) {
      // Owners and Admins can assign tasks to other people (Kris, 2026-12-05).
      db.exec('ALTER TABLE admin_tasks ADD COLUMN assigned_by INTEGER REFERENCES users(id); ALTER TABLE admin_tasks ADD COLUMN done_by INTEGER REFERENCES users(id); UPDATE admin_tasks SET assigned_by = user_id WHERE assigned_by IS NULL; CREATE INDEX IF NOT EXISTS idx_admin_tasks_by ON admin_tasks(assigned_by, done_at);');
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (21, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 22').get()) {
      // Phone numbers as XXX-XXX-XXXX, dropping a leading 1 on 11-digit numbers (Kris, 2026-12-07).
      const { fmtPhone } = require('./util');
      for (const [table, key, cols] of [['users', 'id', ['phone', 'emergency_phone']], ['locations', 'id', ['phone']], ['emergency_contacts', 'id', ['phone', 'alt_phone']], ['sm_crew_members', 'sm_id', ['phone']]]) {
        for (const c of cols) {
          for (const row of db.prepare(`SELECT ${key} k, ${c} v FROM ${table} WHERE ${c} IS NOT NULL AND ${c} <> ''`).all()) {
            const v = fmtPhone(row.v); if (v !== row.v) db.prepare(`UPDATE ${table} SET ${c} = ? WHERE ${key} = ?`).run(v, row.k);
          }
        }
      }
      const cp = db.prepare("SELECT value FROM settings WHERE key = 'company_phone'").get();
      if (cp && cp.value && fmtPhone(cp.value) !== cp.value) db.prepare("UPDATE settings SET value = ? WHERE key = 'company_phone'").run(fmtPhone(cp.value));
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (22, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 23').get()) {
      // Save course progress to finish later (Kris, 2026-12-08).
      db.exec('ALTER TABLE training_progress ADD COLUMN saved_json TEXT; ALTER TABLE training_progress ADD COLUMN saved_at TEXT;');
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (23, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 24').get()) {
      // Owner/Admin notes on fleet vehicles (Kris, 2026-12-09).
      db.exec(`CREATE TABLE IF NOT EXISTS vehicle_notes (id INTEGER PRIMARY KEY, vehicle_id INTEGER NOT NULL REFERENCES vehicles(id), body TEXT NOT NULL,
        created_by INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, updated_at TEXT, updated_by INTEGER REFERENCES users(id), removed_at TEXT, removed_by INTEGER REFERENCES users(id));
        CREATE INDEX IF NOT EXISTS idx_vehicle_notes ON vehicle_notes(vehicle_id, removed_at);`);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (24, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 25').get()) {
      // Fluids checked once a week on pre-trips (Kris, 2026-12-10): mark fluid items weekly in a new checklist version; week starts Monday until changed.
      const FLUID = /fluid|\boil\b|coolant|antifreeze|transmission|power steering|\bdef\b/i;
      for (const c of db.prepare("SELECT * FROM inspection_checklists WHERE kind = 'pre'").all()) {
        const items = JSON.parse(db.prepare('SELECT items_json FROM inspection_checklist_versions WHERE checklist_id = ? AND version = ?').get(c.id, c.current_version).items_json);
        if (!items.some((it) => FLUID.test(it.name) && !/leak/i.test(it.name))) continue;
        const next = items.map((it) => (FLUID.test(it.name) && !/leak/i.test(it.name) ? { ...it, weekly: true } : it));
        db.prepare('INSERT INTO inspection_checklist_versions (checklist_id, version, items_json, change_note, created_at) VALUES (?,?,?,?,?)').run(c.id, c.current_version + 1, JSON.stringify(next), 'Fluid checks are now weekly (required on the first pre-trip of each week).', now);
        db.prepare('UPDATE inspection_checklists SET current_version = ?, updated_at = ? WHERE id = ?').run(c.current_version + 1, now, c.id);
      }
      db.prepare("INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES ('fluid_check_day', '1', ?)").run(now);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (25, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 26').get()) {
      // Owners/Admins can amend submitted inspections; the original values are kept in inspection_amendments.
      db.exec('DROP TRIGGER IF EXISTS insp_no_change');
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (26, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 27').get()) {
      // Owner-only removal of gap analysis lines while testing (Kris, 2026-12-12). Removed lines can be restored.
      db.exec(`CREATE TABLE IF NOT EXISTS gap_removals (gap_key TEXT PRIMARY KEY, record TEXT, requirement TEXT, removed_by INTEGER NOT NULL REFERENCES users(id), removed_at TEXT NOT NULL)`);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (27, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 28').get()) {
      // Crew Games: Fleet Battle, a two-player ship-hunting game (Kris, 2026-12-14).
      db.exec(`CREATE TABLE IF NOT EXISTS fleet_battles (id INTEGER PRIMARY KEY, p1 INTEGER NOT NULL REFERENCES users(id), p2 INTEGER NOT NULL REFERENCES users(id),
        status TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited','setup','active','done','declined','cancelled')),
        p1_ships TEXT, p2_ships TEXT, p1_ready INTEGER NOT NULL DEFAULT 0, p2_ready INTEGER NOT NULL DEFAULT 0,
        p1_shots TEXT NOT NULL DEFAULT '[]', p2_shots TEXT NOT NULL DEFAULT '[]', turn INTEGER, winner INTEGER, last_move TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS idx_fleet_battles_p1 ON fleet_battles(p1, status); CREATE INDEX IF NOT EXISTS idx_fleet_battles_p2 ON fleet_battles(p2, status);`);
      db.prepare("INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES ('games_enabled', '1', ?)").run(now);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (28, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 29').get()) {
      // Crew Games: Checkers (Kris, 2026-12-14). Board is 64 characters: . empty, b/B black man/king, r/R red man/king.
      db.exec(`CREATE TABLE IF NOT EXISTS checkers_games (id INTEGER PRIMARY KEY, p1 INTEGER NOT NULL REFERENCES users(id), p2 INTEGER NOT NULL REFERENCES users(id),
        status TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited','active','done','declined','cancelled')),
        board TEXT NOT NULL, turn INTEGER, jumping INTEGER, winner INTEGER, last_move TEXT, moves INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS idx_checkers_p1 ON checkers_games(p1, status); CREATE INDEX IF NOT EXISTS idx_checkers_p2 ON checkers_games(p2, status);`);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (29, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 30').get()) {
      // Crew Games: Truck Hop, a single-player jumping game (Kris, 2026-12-14). One row per finished run.
      db.exec(`CREATE TABLE IF NOT EXISTS truck_hop_scores (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), score INTEGER NOT NULL, created_at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS idx_truck_hop_user ON truck_hop_scores(user_id, score);`);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (30, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 31').get()) {
      // Who has found the hidden Crew Games page; hints stop for them (Kris, 2026-12-14).
      db.exec('CREATE TABLE IF NOT EXISTS egg_found (user_id INTEGER PRIMARY KEY REFERENCES users(id), found_at TEXT NOT NULL)');
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (31, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 32').get()) {
      // Scores for single-player Crew Games added from now on, starting with Load the Truck (Kris, 2026-12-16).
      db.exec(`CREATE TABLE IF NOT EXISTS game_scores (id INTEGER PRIMARY KEY, game TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id),
        score INTEGER NOT NULL, detail TEXT, created_at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS idx_game_scores ON game_scores(game, user_id, score);`);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (32, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 33').get()) {
      // Windshield washer fluid is checked on every pre-trip, not weekly (Kris, 2026-12-22). New checklist version for each pre-trip list.
      const WASHER = /washer/i;
      for (const c of db.prepare("SELECT * FROM inspection_checklists WHERE kind = 'pre'").all()) {
        const row = db.prepare('SELECT items_json FROM inspection_checklist_versions WHERE checklist_id = ? AND version = ?').get(c.id, c.current_version);
        if (!row) continue;
        const items = JSON.parse(row.items_json);
        let next;
        const have = items.find((it) => WASHER.test(it.name));
        if (have) {
          if (!have.weekly) continue;
          next = items.map((it) => (WASHER.test(it.name) ? { ...it, weekly: false } : it));
        } else {
          let at = items.findIndex((it) => /wiper/i.test(it.name));
          if (at < 0) at = items.findIndex((it) => /windshield/i.test(it.name));
          next = items.slice(); next.splice(at < 0 ? next.length : at + 1, 0, { name: 'Windshield washer fluid', critical: false });
        }
        db.prepare('INSERT INTO inspection_checklist_versions (checklist_id, version, items_json, change_note, created_at) VALUES (?,?,?,?,?)').run(c.id, c.current_version + 1, JSON.stringify(next), 'Added windshield washer fluid, checked on every pre-trip.', now);
        db.prepare('UPDATE inspection_checklists SET current_version = ?, updated_at = ? WHERE id = ?').run(c.current_version + 1, now, c.id);
      }
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (33, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 34').get()) {
      // Time-off requests can be "days off" or "use hours on my paycheck" with no days off (Kris, 2026-12-22).
      db.exec(`ALTER TABLE timeoff_requests ADD COLUMN request_type TEXT NOT NULL DEFAULT 'days';
        DROP TRIGGER IF EXISTS timeoff_core_no_update;
        CREATE TRIGGER timeoff_core_no_update BEFORE UPDATE OF user_id, category, start_date, end_date, partial, start_time, end_time, hours, created_at, request_type ON timeoff_requests
          BEGIN SELECT RAISE(ABORT, 'time-off requests are preserved as submitted'); END;`);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (34, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 35').get()) {
      // Browsers that passed two-step sign-in and are remembered for 90 days (Kris, 2026-12-26). Only hashes are stored;
      // secret_hash ties the row to the current authenticator setup, so resetting two-step sign-in ends every remembered device.
      db.exec(`CREATE TABLE IF NOT EXISTS trusted_devices (id INTEGER PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, user_id INTEGER NOT NULL REFERENCES users(id),
        secret_hash TEXT NOT NULL, user_agent TEXT, created_at TEXT NOT NULL, last_used_at TEXT NOT NULL, expires_at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS idx_trusted_devices_user ON trusted_devices(user_id);`);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (35, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 36').get()) {
      // Pre-trips that were started and not submitted (Kris, 2026-12-29): one open per person. Submitted ones are removed.
      db.exec(`CREATE TABLE IF NOT EXISTS pretrip_drafts (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
        checklist_version_id INTEGER NOT NULL REFERENCES inspection_checklist_versions(id), answers_json TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','cancelled','not_finished')), cancel_reason TEXT, started_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_pretrip_open ON pretrip_drafts(user_id) WHERE status = 'open';`);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (36, ?)').run(now);
    }
    if (!db.prepare('SELECT 1 FROM schema_migrations WHERE version = 37').get()) {
      // Owners and Admins can complete or close an unfinished pre-trip (Kris, 2026-12-31). The driver's own answers stay in answers_json.
      db.exec(`ALTER TABLE pretrip_drafts ADD COLUMN resolution TEXT CHECK (resolution IN ('completed','closed'));
        ALTER TABLE pretrip_drafts ADD COLUMN resolved_by INTEGER REFERENCES users(id);
        ALTER TABLE pretrip_drafts ADD COLUMN resolved_at TEXT;
        ALTER TABLE pretrip_drafts ADD COLUMN resolve_reason TEXT;
        ALTER TABLE pretrip_drafts ADD COLUMN inspection_id INTEGER REFERENCES inspections(id);`);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (37, ?)').run(now);
    }
    const insInt = db.prepare('INSERT OR IGNORE INTO integrations (key, updated_at) VALUES (?, ?)');
    INTEGRATION_KEYS.forEach((k) => insInt.run(k, now));
    db.exec('CREATE INDEX IF NOT EXISTS idx_docs_vehicle ON documents(vehicle_id)');
    const insRet = db.prepare('INSERT OR IGNORE INTO retention_policies (category, label) VALUES (?, ?)');
    RETENTION_CATEGORIES.forEach(([k, l]) => insRet.run(k, l));
    // Owners always hold every permission, including ones added in later releases.
    const owner = db.prepare("SELECT id FROM roles WHERE key = 'owner'").get();
    Object.keys(PERMISSIONS).forEach((p) => insPerm.run(owner.id, p));
  });
  tx();
}

module.exports = { open, DEFAULT_SETTINGS, RETENTION_CATEGORIES };
