'use strict';
const { fmtDate, fmtDateTime, pacificDayStartUtc, pacificDayEndUtc, displayName } = require('../util');

// Shared building blocks so every module's reports agree on the same numbers.
const EMP_SELECT = `SELECT u.*, r.name role_name, r.key role_key, l.name location_name, d.name department_name
  FROM users u JOIN roles r ON r.id = u.role_id
  LEFT JOIN locations l ON l.id = u.primary_location_id
  LEFT JOIN departments d ON d.id = u.primary_department_id`;

function empWhere(f, { includeFormer = true } = {}) {
  const w = []; const p = [];
  if (!includeFormer) w.push("u.status <> 'deactivated'");
  if (f.status) { w.push('u.status = ?'); p.push(f.status); }
  if (f.location) { w.push('(u.primary_location_id = ? OR u.id IN (SELECT user_id FROM user_locations WHERE location_id = ?))'); p.push(f.location, f.location); }
  if (f.department) { w.push('(u.primary_department_id = ? OR u.id IN (SELECT user_id FROM user_departments WHERE department_id = ?))'); p.push(f.department, f.department); }
  if (f.employee) { w.push('u.id = ?'); p.push(f.employee); }
  return { sql: w.length ? ` WHERE ${w.join(' AND ')}` : '', params: p };
}

function dateRange(f, col) {
  const w = []; const p = [];
  if (f.from) { w.push(`${col} >= ?`); p.push(pacificDayStartUtc(f.from)); }
  if (f.to) { w.push(`${col} < ?`); p.push(pacificDayEndUtc(f.to)); }
  return { w, p };
}

const STATUS_LABEL = { invited: 'Invited (not yet signed in)', active: 'Active', suspended: 'Suspended', deactivated: 'Former employee (deactivated)' };

function ackStatus(row, now = new Date().toISOString()) {
  if (row.ack_current) return 'Acknowledged';
  if (row.ack_prior_version) return `Re-acknowledgment required (acknowledged v${row.ack_prior_version})`;
  if (row.ack_due_at && row.ack_due_at < now) return 'Overdue';
  return 'Outstanding';
}

// Rows for "who was required to acknowledge what" — used by several reports and dashboards.
function ackRows(db, f = {}) {
  const w = ['a.requires_ack = 1', "a.status IN ('published','archived')"]; const p = [];
  if (f.announcement) { w.push('a.id = ?'); p.push(f.announcement); }
  if (f.employee) { w.push('u.id = ?'); p.push(f.employee); }
  if (f.location) { w.push('(u.primary_location_id = ? OR u.id IN (SELECT user_id FROM user_locations WHERE location_id = ?))'); p.push(f.location, f.location); }
  if (f.department) { w.push('(u.primary_department_id = ? OR u.id IN (SELECT user_id FROM user_departments WHERE department_id = ?))'); p.push(f.department, f.department); }
  if (f.category) { w.push('a.category = ?'); p.push(f.category); }
  const dr = dateRange(f, 'a.published_at'); w.push(...dr.w); p.push(...dr.p);
  const rows = db.prepare(`SELECT a.id ann_id, a.number, a.category, a.priority, a.published_at, a.ack_due_at, a.ack_version,
      v.title, u.id user_id, u.employee_number, u.legal_name, u.preferred_name, u.status user_status, l.name location_name,
      (SELECT acknowledged_at FROM announcement_acks k WHERE k.announcement_id = a.id AND k.user_id = u.id AND k.version = a.ack_version) ack_current,
      (SELECT MAX(version) FROM announcement_acks k WHERE k.announcement_id = a.id AND k.user_id = u.id AND k.version < a.ack_version) ack_prior_version,
      (SELECT first_viewed_at FROM announcement_views vw WHERE vw.announcement_id = a.id AND vw.user_id = u.id) first_viewed_at,
      rc.added_at
    FROM announcement_recipients rc
    JOIN announcements a ON a.id = rc.announcement_id
    JOIN announcement_versions v ON v.announcement_id = a.id AND v.version = a.ack_version
    JOIN users u ON u.id = rc.user_id
    LEFT JOIN locations l ON l.id = u.primary_location_id
    WHERE ${w.join(' AND ')}
    ORDER BY a.published_at DESC, u.legal_name`).all(...p);
  const now = new Date().toISOString();
  rows.forEach((r) => { r.ack_status = ackStatus(r, now); });
  return rows;
}

const empCols = [
  { key: 'employee_number', label: 'Employee ID', w: 0.8 },
  { key: 'name', label: 'Name', w: 1.6 },
  { key: 'job_title', label: 'Job title', w: 1.2 },
  { key: 'role_name', label: 'Permission level', w: 1.1 },
  { key: 'location_name', label: 'Primary location', w: 1.2 },
  { key: 'department_name', label: 'Department', w: 1.2 },
  { key: 'hire_date', label: 'Hire date', w: 0.8 },
  { key: 'status', label: 'Status', w: 1.1 },
];
function empRow(u) {
  return {
    ...u, name: displayName(u), hire_date: fmtDate(u.hire_date), separation_date: fmtDate(u.separation_date),
    status: STATUS_LABEL[u.status] || u.status, demo: u.is_demo ? 'DEMO' : '',
    last_login_at: fmtDateTime(u.last_login_at), created_at: fmtDateTime(u.created_at),
  };
}

const REPORTS = [
  // ---------------- Employees ----------------
  {
    key: 'active-roster', group: 'Employees', title: 'Active Employee Roster', perm: 'reports.view',
    description: 'Everyone with an active, invited or suspended account.', filters: ['location', 'department', 'status'],
    run({ db, f }) {
      const { sql, params } = empWhere(f, { includeFormer: false });
      const rows = db.prepare(`${EMP_SELECT}${sql} ORDER BY u.legal_name`).all(...params).map(empRow);
      return { columns: [...empCols, { key: 'phone', label: 'Phone' }, { key: 'email', label: 'Email', w: 1.5 }], rows };
    },
  },
  {
    key: 'historical-roster', group: 'Employees', title: 'Historical Employee Roster', perm: 'reports.view',
    description: 'Every employee record ever created, including former employees, with employment dates.',
    filters: ['location', 'department', 'status', 'from', 'to'], period: 'Employed at any time during the period (by hire and separation dates)',
    run({ db, f }) {
      const { sql, params } = empWhere(f);
      let rows = db.prepare(`${EMP_SELECT}${sql} ORDER BY u.legal_name`).all(...params);
      if (f.from) rows = rows.filter((u) => !u.separation_date || u.separation_date >= f.from);
      if (f.to) rows = rows.filter((u) => !u.hire_date || u.hire_date <= f.to);
      return { columns: [...empCols, { key: 'separation_date', label: 'Separation date', w: 0.8 }], rows: rows.map(empRow) };
    },
  },
  {
    key: 'former-employees', group: 'Employees', title: 'Former Employee Records', perm: 'reports.view',
    description: 'Deactivated accounts. Their records are preserved, never deleted.', filters: ['location', 'department', 'from', 'to'],
    period: 'Separation date',
    run({ db, f }) {
      const { sql, params } = empWhere({ ...f, status: 'deactivated' });
      let rows = db.prepare(`${EMP_SELECT}${sql} ORDER BY u.separation_date DESC`).all(...params);
      if (f.from) rows = rows.filter((u) => u.separation_date && u.separation_date >= f.from);
      if (f.to) rows = rows.filter((u) => u.separation_date && u.separation_date <= f.to);
      return { columns: [...empCols.filter((c) => c.key !== 'status'), { key: 'separation_date', label: 'Separation date' }], rows: rows.map(empRow) };
    },
  },
  {
    key: 'account-status-history', group: 'Employees', title: 'Account Creation, Status & Deactivation History', perm: 'reports.view',
    description: 'Every activation, suspension, deactivation and reactivation, with who did it and why.',
    filters: ['employee', 'location', 'from', 'to'], period: 'Date of change',
    run({ db, f }) {
      const w = []; const p = [];
      if (f.employee) { w.push('h.user_id = ?'); p.push(f.employee); }
      if (f.location) { w.push('u.primary_location_id = ?'); p.push(f.location); }
      const dr = dateRange(f, 'h.changed_at'); w.push(...dr.w); p.push(...dr.p);
      const rows = db.prepare(`SELECT h.*, u.employee_number, u.legal_name, u.preferred_name, c.legal_name by_name, c.employee_number by_num
        FROM employee_status_history h JOIN users u ON u.id = h.user_id LEFT JOIN users c ON c.id = h.changed_by
        ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY h.changed_at DESC, h.id DESC`).all(...p)
        .map((r) => ({ ...r, name: displayName(r), changed_at: fmtDateTime(r.changed_at), from_status: STATUS_LABEL[r.from_status] || (r.from_status ? r.from_status : '(new record)'),
          to_status: STATUS_LABEL[r.to_status] || r.to_status, by: r.by_name ? `${r.by_name} [${r.by_num}]` : 'System' }));
      return { columns: [
        { key: 'changed_at', label: 'Date & time (Pacific)', w: 1.2 }, { key: 'employee_number', label: 'Employee ID', w: 0.8 }, { key: 'name', label: 'Employee', w: 1.4 },
        { key: 'from_status', label: 'From', w: 1.2 }, { key: 'to_status', label: 'To', w: 1.2 }, { key: 'reason', label: 'Reason', w: 1.8 }, { key: 'by', label: 'Changed by', w: 1.3 }], rows };
    },
  },
  {
    key: 'employee-directory', group: 'Employees', title: 'Employee Directory', perm: 'reports.view',
    description: 'Approved directory information only.', filters: ['location', 'department'],
    run({ db, f }) {
      const { sql, params } = empWhere({ ...f, status: 'active' });
      const rows = db.prepare(`${EMP_SELECT}${sql} ORDER BY u.legal_name`).all(...params).map((u) => ({
        ...empRow(u), phone: u.directory_show_phone || (db.prepare("SELECT value FROM settings WHERE key = 'directory_phones_all'").get() || { value: '1' }).value !== '0' ? (u.phone || '') : '(not shared)', email: u.directory_show_email ? u.email : '(not shared)',
      }));
      return { columns: [{ key: 'name', label: 'Name', w: 1.5 }, { key: 'job_title', label: 'Position' }, { key: 'department_name', label: 'Department' },
        { key: 'location_name', label: 'Location' }, { key: 'phone', label: 'Phone' }, { key: 'email', label: 'Email', w: 1.5 }], rows };
    },
  },
  {
    key: 'qualifications', group: 'Employees', title: 'Employee Qualifications & Assigned Responsibilities', perm: 'reports.view',
    description: 'Responsibilities and authorized vehicle classifications as recorded on each profile. Certifications and driver qualification files arrive in later phases.',
    filters: ['location', 'department', 'status'],
    run({ db, f }) {
      const { sql, params } = empWhere(f, { includeFormer: false });
      const rows = db.prepare(`${EMP_SELECT}${sql} ORDER BY u.legal_name`).all(...params).map((u) => ({
        ...empRow(u), responsibilities: u.responsibilities || '(none recorded)', vehicle_classes: u.vehicle_classes || '(none recorded)' }));
      return { columns: [{ key: 'employee_number', label: 'Employee ID', w: 0.8 }, { key: 'name', label: 'Name', w: 1.4 }, { key: 'job_title', label: 'Job title' },
        { key: 'location_name', label: 'Location' }, { key: 'responsibilities', label: 'Assigned responsibilities', w: 2 }, { key: 'vehicle_classes', label: 'Authorized vehicle classifications', w: 1.5 }], rows };
    },
  },

  // ---------------- Locations & Departments ----------------
  {
    key: 'location-profiles', group: 'Locations & Departments', title: 'Location Profiles', perm: 'reports.view',
    description: 'Every location, including archived ones, with active headcount.', filters: [],
    run({ db }) {
      const rows = db.prepare(`SELECT l.*, m.legal_name manager_name,
          (SELECT COUNT(*) FROM users u WHERE u.status = 'active' AND (u.primary_location_id = l.id OR u.id IN (SELECT user_id FROM user_locations WHERE location_id = l.id))) headcount
        FROM locations l LEFT JOIN users m ON m.id = l.manager_user_id ORDER BY l.name`).all();
      return { columns: [{ key: 'name', label: 'Location', w: 1.3 }, { key: 'address', label: 'Address', w: 1.6 }, { key: 'phone', label: 'Office phone' }, { key: 'email', label: 'Office email', w: 1.3 },
        { key: 'manager_name', label: 'Location manager' }, { key: 'hours', label: 'Operating hours' }, { key: 'headcount', label: 'Active employees', w: 0.7 }, { key: 'status', label: 'Status', w: 0.7 }], rows };
    },
  },
  {
    key: 'department-rosters', group: 'Locations & Departments', title: 'Department Rosters', perm: 'reports.view',
    description: 'Active employees grouped by department, including secondary department assignments.', filters: ['department', 'location'],
    run({ db, f }) {
      const w = ["u.status = 'active'"]; const p = [];
      if (f.department) { w.push('d.id = ?'); p.push(f.department); }
      if (f.location) { w.push('u.primary_location_id = ?'); p.push(f.location); }
      const rows = db.prepare(`SELECT d.name dept, u.*, l.name location_name, CASE WHEN u.primary_department_id = d.id THEN 'Primary' ELSE 'Additional' END assignment
        FROM departments d JOIN users u ON (u.primary_department_id = d.id OR u.id IN (SELECT user_id FROM user_departments WHERE department_id = d.id))
        LEFT JOIN locations l ON l.id = u.primary_location_id WHERE ${w.join(' AND ')} ORDER BY d.name, u.legal_name`).all(...p)
        .map((r) => ({ ...r, name: displayName(r) }));
      return { columns: [{ key: 'dept', label: 'Department', w: 1.3 }, { key: 'employee_number', label: 'Employee ID', w: 0.8 }, { key: 'name', label: 'Name', w: 1.5 },
        { key: 'job_title', label: 'Job title' }, { key: 'location_name', label: 'Primary location' }, { key: 'assignment', label: 'Assignment', w: 0.7 }], rows };
    },
  },
  {
    key: 'location-rosters', group: 'Locations & Departments', title: 'Location Employee Rosters', perm: 'reports.view',
    description: 'Active employees grouped by location, including secondary location assignments.', filters: ['location', 'department'],
    run({ db, f }) {
      const w = ["u.status = 'active'"]; const p = [];
      if (f.location) { w.push('l.id = ?'); p.push(f.location); }
      if (f.department) { w.push('u.primary_department_id = ?'); p.push(f.department); }
      const rows = db.prepare(`SELECT l.name loc, u.*, d.name department_name, CASE WHEN u.primary_location_id = l.id THEN 'Primary' ELSE 'Additional' END assignment
        FROM locations l JOIN users u ON (u.primary_location_id = l.id OR u.id IN (SELECT user_id FROM user_locations WHERE location_id = l.id))
        LEFT JOIN departments d ON d.id = u.primary_department_id WHERE ${w.join(' AND ')} ORDER BY l.name, u.legal_name`).all(...p)
        .map((r) => ({ ...r, name: displayName(r) }));
      return { columns: [{ key: 'loc', label: 'Location', w: 1.3 }, { key: 'employee_number', label: 'Employee ID', w: 0.8 }, { key: 'name', label: 'Name', w: 1.5 },
        { key: 'job_title', label: 'Job title' }, { key: 'department_name', label: 'Primary department' }, { key: 'assignment', label: 'Assignment', w: 0.7 }], rows };
    },
  },

  // ---------------- Announcements ----------------
  {
    key: 'announcement-history', group: 'Announcements', title: 'Announcement History', perm: 'reports.view',
    description: 'Every announcement, with acknowledgment totals. Filter by category for Safety or Regulatory history.',
    filters: ['from', 'to', 'category', 'priority', 'annstatus'], period: 'Publication date (drafts use creation date)',
    run({ db, f }) {
      const w = []; const p = [];
      if (f.category) { w.push('a.category = ?'); p.push(f.category); }
      if (f.priority) { w.push('a.priority = ?'); p.push(f.priority); }
      if (f.annstatus) { w.push('a.status = ?'); p.push(f.annstatus); }
      const dr = dateRange(f, 'COALESCE(a.published_at, a.created_at)'); w.push(...dr.w); p.push(...dr.p);
      const rows = db.prepare(`SELECT a.*, v.title, c.legal_name author,
          (SELECT COUNT(*) FROM announcement_recipients r WHERE r.announcement_id = a.id) recipients,
          (SELECT COUNT(*) FROM announcement_views r WHERE r.announcement_id = a.id) viewed,
          (SELECT COUNT(*) FROM announcement_acks k WHERE k.announcement_id = a.id AND k.version = a.ack_version) acked
        FROM announcements a JOIN announcement_versions v ON v.announcement_id = a.id AND v.version = a.current_version
        LEFT JOIN users c ON c.id = a.created_by ${w.length ? 'WHERE ' + w.join(' AND ') : ''}
        ORDER BY COALESCE(a.published_at, a.created_at) DESC`).all(...p).map((a) => ({
        ...a, title: a.is_demo ? `[DEMO] ${a.title}` : a.title, published_at: fmtDateTime(a.published_at), status: a.status[0].toUpperCase() + a.status.slice(1),
        ack: a.requires_ack ? `${a.acked} of ${a.recipients} (v${a.ack_version})` : 'Not required', version: `v${a.current_version}`,
      }));
      return { columns: [{ key: 'number', label: 'ID', w: 0.7 }, { key: 'title', label: 'Title', w: 2 }, { key: 'category', label: 'Category', w: 1.1 }, { key: 'priority', label: 'Priority', w: 0.9 },
        { key: 'status', label: 'Status', w: 0.7 }, { key: 'published_at', label: 'Published (Pacific)', w: 1.2 }, { key: 'author', label: 'Created by' }, { key: 'version', label: 'Version', w: 0.5 },
        { key: 'viewed', label: 'Viewed', w: 0.5 }, { key: 'ack', label: 'Acknowledged', w: 1 }], rows };
    },
  },
  {
    key: 'ack-report', group: 'Announcements', title: 'Employee Acknowledgment Report', perm: 'reports.view',
    description: 'For each announcement requiring acknowledgment: every required employee, when they viewed it and when they acknowledged.',
    filters: ['announcement', 'employee', 'location', 'department', 'category', 'from', 'to', 'ackstatus'], period: 'Announcement publication date',
    run({ db, f }) {
      let rows = ackRows(db, f);
      if (f.ackstatus === 'outstanding') rows = rows.filter((r) => r.ack_status !== 'Acknowledged');
      if (f.ackstatus === 'acknowledged') rows = rows.filter((r) => r.ack_status === 'Acknowledged');
      const out = rows.map((r) => ({
        ...r, name: displayName(r) + (r.user_status === 'deactivated' ? ' (former)' : ''), published_at: fmtDateTime(r.published_at),
        first_viewed_at: fmtDateTime(r.first_viewed_at) || 'Not viewed', ack_current: fmtDateTime(r.ack_current), version: `v${r.ack_version}`,
      }));
      const acked = rows.filter((r) => r.ack_status === 'Acknowledged').length;
      return {
        columns: [{ key: 'number', label: 'Ann. ID', w: 0.7 }, { key: 'title', label: 'Announcement', w: 1.8 }, { key: 'version', label: 'Version', w: 0.5 },
          { key: 'employee_number', label: 'Employee ID', w: 0.8 }, { key: 'name', label: 'Employee', w: 1.4 }, { key: 'location_name', label: 'Location' },
          { key: 'first_viewed_at', label: 'First viewed', w: 1.1 }, { key: 'ack_current', label: 'Acknowledged at', w: 1.1 }, { key: 'ack_status', label: 'Status', w: 1.2 }],
        rows: out,
        summary: [['Required acknowledgments', rows.length], ['Acknowledged', acked], ['Not yet acknowledged', rows.length - acked],
          ['Overdue', rows.filter((r) => r.ack_status === 'Overdue').length]],
      };
    },
  },
  {
    key: 'outstanding-acks', group: 'Announcements', title: 'Outstanding Acknowledgment Report', perm: 'reports.view',
    description: 'Only the acknowledgments that are still outstanding, overdue, or need re-acknowledgment after a revision.',
    filters: ['location', 'department', 'employee', 'category'],
    run(ctx) { return REPORTS.find((r) => r.key === 'ack-report').run({ ...ctx, f: { ...ctx.f, ackstatus: 'outstanding' } }); },
  },
  {
    key: 'announcement-versions', group: 'Announcements', title: 'Announcement Publication & Modification History', perm: 'reports.view',
    description: 'Every version of every announcement, exactly as written, with who changed it and why.',
    filters: ['announcement', 'from', 'to'], period: 'Version date',
    run({ db, f }) {
      const w = []; const p = [];
      if (f.announcement) { w.push('a.id = ?'); p.push(f.announcement); }
      const dr = dateRange(f, 'v.created_at'); w.push(...dr.w); p.push(...dr.p);
      const rows = db.prepare(`SELECT a.number, v.*, u.legal_name editor FROM announcement_versions v JOIN announcements a ON a.id = v.announcement_id
        LEFT JOIN users u ON u.id = v.edited_by ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY a.id DESC, v.version`).all(...p)
        .map((r) => ({ ...r, created_at: fmtDateTime(r.created_at), version: `v${r.version}` }));
      return { columns: [{ key: 'number', label: 'Ann. ID', w: 0.7 }, { key: 'version', label: 'Version', w: 0.5 }, { key: 'created_at', label: 'Saved (Pacific)', w: 1.1 },
        { key: 'editor', label: 'Saved by' }, { key: 'title', label: 'Title', w: 1.5 }, { key: 'body', label: 'Content (original text)', w: 3.5 }, { key: 'change_note', label: 'Change note', w: 1.2 }], rows };
    },
  },

  // ---------------- Owner / security ----------------
  {
    key: 'user-permissions', group: 'Security & Audit', title: 'User Permission Report', perm: 'reports.confidential',
    description: 'Every account, its permission level, and the exact permissions that level grants.', filters: ['status', 'location'],
    run({ db, f, PERMISSIONS }) {
      const { sql, params } = empWhere(f);
      const rows = db.prepare(`${EMP_SELECT}${sql} ORDER BY r.rank DESC, u.legal_name`).all(...params).map((u) => {
        const perms = db.prepare('SELECT permission FROM role_permissions WHERE role_id = ? ORDER BY permission').all(u.role_id).map((x) => x.permission);
        return { ...empRow(u), perms: perms.length ? perms.map((x) => PERMISSIONS[x] ? x : `${x} (retired)`).join(', ') : '(standard employee access only)',
          mfa: u.mfa_enabled ? 'On' : 'Off' };
      });
      return { columns: [{ key: 'employee_number', label: 'Employee ID', w: 0.8 }, { key: 'name', label: 'Name', w: 1.3 }, { key: 'role_name', label: 'Permission level', w: 1 },
        { key: 'status', label: 'Status', w: 1 }, { key: 'mfa', label: '2-step sign-in', w: 0.6 }, { key: 'last_login_at', label: 'Last sign-in', w: 1.1 }, { key: 'perms', label: 'Permissions granted', w: 3 }], rows };
    },
  },
  {
    key: 'role-history', group: 'Security & Audit', title: 'Role Assignment & Permission Modification History', perm: 'reports.confidential',
    description: 'Every change to who holds which permission level, and every change to what a level allows.', filters: ['employee', 'from', 'to'],
    period: 'Date of change',
    run({ db, f }) {
      const w = ["(action LIKE 'role.%' OR action = 'employee.role_changed')"]; const p = [];
      if (f.employee) { w.push("(entity_type = 'user' AND entity_id = ?)"); p.push(String(f.employee)); }
      const dr = dateRange(f, 'at'); w.push(...dr.w); p.push(...dr.p);
      const rows = db.prepare(`SELECT * FROM audit_log WHERE ${w.join(' AND ')} ORDER BY id DESC`).all(...p)
        .map((r) => ({ ...r, at: fmtDateTime(r.at), target: `${r.entity_type || ''} ${r.entity_id || ''}`.trim(), before_json: r.before_json || '', after_json: r.after_json || '' }));
      return { columns: [{ key: 'at', label: 'Date & time (Pacific)', w: 1.1 }, { key: 'actor_name', label: 'Changed by', w: 1.3 }, { key: 'action', label: 'Action', w: 1.1 },
        { key: 'target', label: 'Record', w: 0.7 }, { key: 'before_json', label: 'Previous value', w: 2 }, { key: 'after_json', label: 'New value', w: 2 }, { key: 'reason', label: 'Reason', w: 1.2 }], rows };
    },
  },
  {
    key: 'audit-log', group: 'Security & Audit', title: 'Administrative Audit Log', perm: 'reports.confidential',
    description: 'The tamper-evident record of significant actions. Entries cannot be edited or deleted.', filters: ['from', 'to', 'action', 'actor'],
    period: 'Date of action',
    run({ db, f }) {
      const w = []; const p = [];
      if (f.action) { w.push('action LIKE ?'); p.push(`${f.action}%`); }
      if (f.actor) { w.push('actor_id = ?'); p.push(f.actor); }
      const dr = dateRange(f, 'at'); w.push(...dr.w); p.push(...dr.p);
      const rows = db.prepare(`SELECT * FROM audit_log ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY id DESC`).all(...p)
        .map((r) => ({ ...r, at: fmtDateTime(r.at), target: `${r.entity_type || ''} ${r.entity_id || ''}`.trim() }));
      return { columns: [{ key: 'id', label: 'Entry #', w: 0.5 }, { key: 'at', label: 'Date & time (Pacific)', w: 1.1 }, { key: 'actor_name', label: 'User', w: 1.3 }, { key: 'action', label: 'Action', w: 1.2 },
        { key: 'target', label: 'Record', w: 0.8 }, { key: 'before_json', label: 'Previous value', w: 1.8 }, { key: 'after_json', label: 'Updated value', w: 1.8 }, { key: 'reason', label: 'Reason', w: 1 }], rows };
    },
  },
  {
    key: 'export-activity', group: 'Security & Audit', title: 'Data Export & Report Download Activity', perm: 'reports.confidential',
    description: 'Every report, file package and data export generated, by whom and when.', filters: ['from', 'to', 'actor'], period: 'Date generated',
    run({ db, f }) {
      const w = []; const p = [];
      if (f.actor) { w.push('r.generated_by = ?'); p.push(f.actor); }
      const dr = dateRange(f, 'r.generated_at'); w.push(...dr.w); p.push(...dr.p);
      const rows = db.prepare(`SELECT r.*, u.legal_name, u.employee_number FROM report_runs r LEFT JOIN users u ON u.id = r.generated_by
        ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY r.id DESC`).all(...p)
        .map((r) => ({ ...r, generated_at: fmtDateTime(r.generated_at), by: `${r.legal_name} [${r.employee_number}]`, format: r.format.toUpperCase() }));
      return { columns: [{ key: 'number', label: 'Report ID', w: 1 }, { key: 'generated_at', label: 'Generated (Pacific)', w: 1.1 }, { key: 'by', label: 'Generated by', w: 1.3 },
        { key: 'title', label: 'Report', w: 1.6 }, { key: 'format', label: 'Format', w: 0.5 }, { key: 'row_count', label: 'Records', w: 0.5 }, { key: 'filters_json', label: 'Filters', w: 1.8 }], rows };
    },
  },

  // ---------------- Management ----------------
  {
    key: 'company-summary', group: 'Management Reports', title: 'Company Operations Summary', perm: 'reports.view',
    description: 'Consolidated report for any period: headcount, hiring and separations, announcements and acknowledgment compliance. More modules join this report as they are built.',
    filters: ['from', 'to', 'location'], period: 'Selected period',
    run({ db, f }) {
      const loc = f.location ? ' AND (u.primary_location_id = ? OR u.id IN (SELECT user_id FROM user_locations WHERE location_id = ?))' : '';
      const lp = f.location ? [f.location, f.location] : [];
      const from = f.from || '0000-01-01'; const to = f.to || '9999-12-31';
      const rows = [];
      const add = (section, metric, value, note = '') => rows.push({ section, metric, value: String(value), note });
      add('Employees', 'Active employees (now)', db.prepare(`SELECT COUNT(*) c FROM users u WHERE status = 'active'${loc}`).get(...lp).c);
      add('Employees', 'Invited, not yet signed in (now)', db.prepare(`SELECT COUNT(*) c FROM users u WHERE status = 'invited'${loc}`).get(...lp).c);
      add('Employees', 'Suspended (now)', db.prepare(`SELECT COUNT(*) c FROM users u WHERE status = 'suspended'${loc}`).get(...lp).c);
      add('Employees', 'Hired during period', db.prepare(`SELECT COUNT(*) c FROM users u WHERE hire_date BETWEEN ? AND ?${loc}`).get(from, to, ...lp).c, 'By recorded hire date');
      add('Employees', 'Separated during period', db.prepare(`SELECT COUNT(*) c FROM users u WHERE separation_date BETWEEN ? AND ?${loc}`).get(from, to, ...lp).c, 'By recorded separation date');
      for (const l of db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all()) {
        add('Employees by location', l.name, db.prepare(`SELECT COUNT(*) c FROM users u WHERE status = 'active' AND (primary_location_id = ? OR id IN (SELECT user_id FROM user_locations WHERE location_id = ?))`).get(l.id, l.id).c, 'Active; includes secondary assignments');
      }
      const fromU = pacificDayStartUtc(from) || '0000'; const toU = pacificDayEndUtc(to) || '9999';
      const pub = db.prepare("SELECT category, COUNT(*) c FROM announcements WHERE published_at >= ? AND published_at < ? GROUP BY category ORDER BY category").all(fromU, toU);
      add('Announcements', 'Published during period', pub.reduce((a, b) => a + b.c, 0));
      pub.forEach((r) => add('Announcements', `  ${r.category}`, r.c));
      const acks = ackRows(db, { from: f.from, to: f.to, location: f.location });
      const done = acks.filter((r) => r.ack_status === 'Acknowledged').length;
      add('Acknowledgments', 'Required (announcements published in period)', acks.length);
      add('Acknowledgments', 'Acknowledged', done, acks.length ? `${Math.round((done / acks.length) * 100)}%` : '');
      add('Acknowledgments', 'Outstanding or overdue', acks.length - done, 'Listed individually in the Outstanding Acknowledgment Report');
      add('Records', 'Pending employee correction requests (now)', db.prepare("SELECT COUNT(*) c FROM correction_requests WHERE status = 'pending'").get().c);
      add('Records', 'Administrative actions logged during period', db.prepare('SELECT COUNT(*) c FROM audit_log WHERE at >= ? AND at < ?').get(fromU, toU).c);
      add('Not yet tracked', 'Fleet, inspections, maintenance, incidents, training, scope changes', 'N/A', 'These modules are not built yet. No data is reported for them; this is not a compliance finding.');
      return { columns: [{ key: 'section', label: 'Section', w: 1.2 }, { key: 'metric', label: 'Measure', w: 2.2 }, { key: 'value', label: 'Value', w: 0.6 }, { key: 'note', label: 'Notes', w: 2 }], rows };
    },
  },
  {
    key: 'outstanding-actions', group: 'Management Reports', title: 'Required Actions by Employee', perm: 'reports.view',
    description: 'What each employee still needs to do in Crew Central right now (acknowledgments, first sign-in).',
    filters: ['location', 'department', 'employee'],
    run({ db, f }) {
      const acks = ackRows(db, f).filter((r) => r.ack_status !== 'Acknowledged' && r.user_status !== 'deactivated');
      const rows = acks.map((r) => ({ employee_number: r.employee_number, name: displayName(r), location_name: r.location_name, action: `Acknowledge ${r.number}: ${r.title}`,
        due: r.ack_due_at ? fmtDateTime(r.ack_due_at) : '', status: r.ack_status }));
      const { sql, params } = empWhere({ ...f, status: 'invited' });
      db.prepare(`${EMP_SELECT}${sql}`).all(...params).forEach((u) => rows.push({ employee_number: u.employee_number, name: displayName(u), location_name: u.location_name,
        action: 'Accept invitation and sign in for the first time', due: '', status: 'Outstanding' }));
      rows.sort((a, b) => a.name.localeCompare(b.name));
      return { columns: [{ key: 'employee_number', label: 'Employee ID', w: 0.8 }, { key: 'name', label: 'Employee', w: 1.4 }, { key: 'location_name', label: 'Location' },
        { key: 'action', label: 'Required action', w: 2.5 }, { key: 'due', label: 'Due', w: 1 }, { key: 'status', label: 'Status', w: 1 }], rows };
    },
  },
];

const FILTER_DEFS = {
  from: { label: 'From date', type: 'date' },
  to: { label: 'To date', type: 'date' },
  location: { label: 'Location', type: 'location' },
  department: { label: 'Department', type: 'department' },
  employee: { label: 'Employee (current or former)', type: 'employee' },
  actor: { label: 'Performed by', type: 'employee' },
  status: { label: 'Account status', type: 'select', options: [['active', 'Active'], ['invited', 'Invited'], ['suspended', 'Suspended'], ['deactivated', 'Former employee']] },
  category: { label: 'Category', type: 'category' },
  priority: { label: 'Priority', type: 'priority' },
  annstatus: { label: 'Announcement status', type: 'select', options: [['draft', 'Draft'], ['scheduled', 'Scheduled'], ['published', 'Published'], ['archived', 'Archived']] },
  announcement: { label: 'Announcement', type: 'announcement' },
  ackstatus: { label: 'Acknowledgment status', type: 'select', options: [['acknowledged', 'Acknowledged'], ['outstanding', 'Not yet acknowledged (incl. overdue)']] },
  action: { label: 'Action starts with', type: 'text' },
};

// Phase 2 report definitions live in their own file and share the same engine.
const phase2 = require('./phase2');
REPORTS.push(...phase2.REPORTS);
Object.assign(FILTER_DEFS, phase2.FILTERS);
const phase3 = require('./phase3');
REPORTS.push(...phase3.REPORTS);
Object.assign(FILTER_DEFS, phase3.FILTERS);
const phase4 = require('./phase4');
REPORTS.push(...phase4.REPORTS);
Object.assign(FILTER_DEFS, phase4.FILTERS);
const phase5 = require('./phase5');
REPORTS.push(...phase5.REPORTS);
Object.assign(FILTER_DEFS, phase5.FILTERS);
const phase6 = require('./phase6');
REPORTS.push(...phase6.REPORTS);
Object.assign(FILTER_DEFS, phase6.FILTERS);
const phase7 = require('./phase7');
REPORTS.push(...phase7.REPORTS);
Object.assign(FILTER_DEFS, phase7.FILTERS);
const phase8 = require('./phase8');
REPORTS.push(...phase8.REPORTS);
Object.assign(FILTER_DEFS, phase8.FILTERS);
REPORTS.push(...require('./driving').REPORTS);

module.exports = { REPORTS, FILTER_DEFS, ackRows, ackStatus, STATUS_LABEL, EMP_SELECT, empRow };
