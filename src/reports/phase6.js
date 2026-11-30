'use strict';
// Phase 6 reports: UTC Audit and Compliance Center (gap analysis, driver qualification, renewals, corrective actions,
// audit cases and packages, preservation holds, record retention and the company compliance summary).
const { fmtDate, fmtDateTime, pacificDayStartUtc, pacificDayEndUtc, pacificToday, displayName } = require('../util');
const ops = require('../ops');

const CV = ['compliance.view', 'compliance.manage'];
const DRV = ['drivers.view', 'drivers.manage'];
const AUD = 'audits.manage';
const HOLD = ['holds.manage', 'retention.manage', 'compliance.view'];
const C = () => require('../compliance');
const who = (r, p = '') => (r[`${p}legal_name`] ? displayName({ legal_name: r[`${p}legal_name`], preferred_name: r[`${p}preferred_name`] }) : '');
const emp = (r, p = '') => (r[`${p}legal_name`] ? `${who(r, p)}${r[`${p}employee_number`] ? ` [${r[`${p}employee_number`]}]` : ''}` : '');
const where = (w) => (w.length ? `WHERE ${w.join(' AND ')}` : '');
function range(f, col) { const w = []; const p = []; if (f.from) { w.push(`${col} >= ?`); p.push(pacificDayStartUtc(f.from)); } if (f.to) { w.push(`${col} < ?`); p.push(pacificDayEndUtc(f.to)); } return { w, p }; }
function dateRange(f, col) { const w = []; const p = []; if (f.from) { w.push(`${col} >= ?`); p.push(f.from); } if (f.to) { w.push(`${col} <= ?`); p.push(f.to); } return { w, p }; }
const json = (s, d) => { try { return JSON.parse(s); } catch { return d; } };
const driverScope = (db, user) => (user.permissions.has('drivers.manage') ? () => true : (uid) => ops.employeeInScope(db, user, uid));
const GAP_COLS = [{ key: 'status', label: 'Status', w: 0.8 }, { key: 'record', label: 'Missing or flagged record', w: 1.8 }, { key: 'requirement', label: 'Requirement', w: 1.3 }, { key: 'employee', label: 'Employee', w: 1.1 }, { key: 'vehicle', label: 'Vehicle', w: 0.6 }, { key: 'job', label: 'Job', w: 0.6 },
  { key: 'expected', label: 'Expected completion', w: 0.7 }, { key: 'reason', label: 'Reason flagged', w: 1.6 }, { key: 'assigned', label: 'Assigned administrator', w: 0.9 }, { key: 'action', label: 'Corrective action required', w: 1.5 }];
const gapRow = (g) => ({ status: g.exception ? `${g.shown} (documented)` : g.status, record: g.record, requirement: `${g.req_number} ${g.requirement}`, employee: g.employee, vehicle: g.vehicle, job: g.job, expected: fmtDate(g.expected),
  reason: g.exception ? `${g.reason} | Exception: ${g.exception.reason}${g.exception.external_system ? ` (kept in ${g.exception.external_system}${g.exception.external_location ? `, ${g.exception.external_location}` : ''})` : ''}` : g.reason, assigned: g.assigned, action: g.ca ? `${g.action} [${g.ca.number}: ${g.ca.status}]` : g.action });

const REPORTS = [
  // ---------------- Compliance ----------------
  {
    key: 'company-compliance-summary', group: 'Compliance', title: 'Company Compliance Summary', perm: CV,
    description: 'One page across every module: record status counts, open gaps by requirement, driver concerns, renewals, corrective actions, audit cases and holds. An internal documentation summary, not a statement of legal compliance.', filters: [],
    run({ db }) {
      const d = C().dashboard(db);
      const by = new Map(); for (const g of d.open) { const k = `${g.req_number} ${g.requirement}`; by.set(k, (by.get(k) || 0) + 1); }
      const rows = [
        ...C().STATUSES.map((s) => ({ area: 'Record status', item: s, value: d.counts[s] })),
        { area: 'Requirements', item: 'Active requirements', value: d.requirements.active }, { area: 'Requirements', item: 'Off, not applicable or awaiting confirmation', value: d.requirements.inactive },
        ...[...by.entries()].map(([k, n]) => ({ area: 'Open gaps by requirement', item: k, value: n })),
        { area: 'Regulatory library', item: 'Regulatory documents on file', value: d.available }, { area: 'Regulatory library', item: 'Missing required regulatory documents', value: d.missingDocs },
        { area: 'Renewals', item: 'Expired documents and driver qualification records', value: d.expiredDocs }, { area: 'Renewals', item: 'Expiring within 30 days', value: d.expiringDocs },
        { area: 'Fleet', item: 'Missing scheduled inspections (active requirement window)', value: d.inspections }, { area: 'Fleet', item: 'Overdue maintenance or vehicle dates', value: d.maintenance }, { area: 'Fleet', item: 'Unresolved or undocumented defects', value: d.defects },
        { area: 'Drivers', item: 'Driver qualification concerns', value: d.drivers }, { area: 'Drivers', item: 'Driver files awaiting an authorization decision', value: d.pendingDrivers },
        { area: 'People', item: 'Outstanding training and certifications', value: d.training }, { area: 'People', item: 'Overdue policy acknowledgments', value: d.acks },
        { area: 'Operations', item: 'Missing revised estimate or customer authorization records', value: d.estimates },
        { area: 'Corrective actions', item: 'Open (not verified or closed)', value: d.corrective }, { area: 'Corrective actions', item: 'Past target date', value: d.correctiveOverdue },
        { area: 'Audits', item: 'Open audit cases (including practice)', value: d.cases.length }, { area: 'Audits', item: 'Historical audit packages', value: d.packages }, { area: 'Audits', item: 'Active preservation holds', value: d.holds },
      ];
      return { columns: [{ key: 'area', label: 'Area', w: 1 }, { key: 'item', label: 'Item', w: 3 }, { key: 'value', label: 'Count', w: 0.5 }], rows, summary: [['Open gaps', d.open.length], ['Note', 'Internal documentation tool; not a statement of legal compliance']] };
    },
  },
  {
    key: 'compliance-gaps', group: 'Compliance', title: 'Compliance Gap Report', perm: CV,
    description: 'Every expected record that is missing, expired, incomplete or waiting for verification under the active requirements, with the reason, responsible administrator and corrective action required.', filters: ['location', 'gapstatus', 'exceptions'],
    run({ db, f }) {
      const rows = C().gaps(db, { location: f.location || null }).filter((g) => (f.exceptions === 'only' ? !!g.exception : f.exceptions === 'include' ? true : !g.exception) && (!f.gapstatus || g.status === f.gapstatus));
      return { columns: GAP_COLS, rows: rows.map(gapRow), summary: [['Items', rows.length], ...['Missing', 'Expired', 'Incomplete', 'Pending Verification'].map((s) => [s, rows.filter((g) => !g.exception && g.status === s).length]), ['Documented exceptions', rows.filter((g) => g.exception).length]] };
    },
  },
  {
    key: 'gap-snapshot', group: 'Compliance', title: 'Saved Gap Snapshot', perm: CV,
    description: 'The list of gaps exactly as it was when a snapshot was saved.', filters: ['snapshot'],
    run({ db, f }) {
      const s = db.prepare('SELECT * FROM gap_snapshots WHERE id = ?').get(f.snapshot || 0);
      const rows = s ? json(s.rows_json, []) : [];
      return { columns: GAP_COLS, rows: rows.map((g) => ({ ...g, status: g.exception ? `${g.exception} (documented)` : g.status, requirement: `${g.req} ${g.requirement}`, expected: fmtDate(g.expected) })),
        summary: s ? [['Snapshot', s.number], ['Saved', fmtDateTime(s.created_at)], ['Open', s.open_count], ['Total', s.total_count], ['Note', s.note || '']] : [['Snapshot', 'Choose a snapshot']] };
    },
  },
  {
    key: 'compliance-exceptions', group: 'Compliance', title: 'Documented Exceptions and External Records', perm: CV,
    description: 'Every exception, not-applicable decision and record kept in another system, including revoked ones, with who recorded it and why.', filters: ['from', 'to'], period: 'date recorded',
    run({ db, f }) {
      const { w, p } = range(f, 'e.recorded_at');
      const rows = db.prepare(`SELECT e.*, q.number req_number, q.name req_name, u.legal_name, u.preferred_name, r.legal_name r_legal_name, r.preferred_name r_preferred_name FROM compliance_exceptions e LEFT JOIN compliance_requirements q ON q.id = e.requirement_id
        LEFT JOIN users u ON u.id = e.recorded_by LEFT JOIN users r ON r.id = e.revoked_by ${where(w)} ORDER BY e.id`).all(...p);
      return { columns: [{ key: 'at', label: 'Recorded', w: 0.9 }, { key: 'kind', label: 'Kind', w: 0.9 }, { key: 'req', label: 'Requirement', w: 1.4 }, { key: 'item', label: 'Item key', w: 1.2 }, { key: 'reason', label: 'Reason', w: 2 }, { key: 'ext', label: 'External system / location', w: 1.2 }, { key: 'by', label: 'Recorded by', w: 0.9 }, { key: 'until', label: 'Review by', w: 0.6 }, { key: 'revoked', label: 'Revoked', w: 1.2 }],
        rows: rows.map((e) => ({ at: fmtDateTime(e.recorded_at), kind: C().EXC_KINDS[e.kind], req: e.req_number ? `${e.req_number} ${e.req_name}` : '', item: e.gap_key, reason: e.reason, ext: [e.external_system, e.external_location].filter(Boolean).join(', '), by: who(e), until: fmtDate(e.expires_on), revoked: e.revoked_at ? `${fmtDateTime(e.revoked_at)} by ${who(e, 'r_')}: ${e.revoke_reason}` : '' })) };
    },
  },
  {
    key: 'compliance-requirements', group: 'Compliance', title: 'Configured Compliance Requirements', perm: CV,
    description: 'Every requirement management has configured, what it checks, its basis, who is responsible, and whether ownership confirmed it applies.', filters: [],
    run({ db }) {
      const rows = db.prepare('SELECT q.*, u.legal_name, u.preferred_name, c.legal_name c_legal_name, c.preferred_name c_preferred_name FROM compliance_requirements q LEFT JOIN users u ON u.id = q.responsible_id LEFT JOIN users c ON c.id = q.confirmed_by ORDER BY q.id').all();
      return { columns: [{ key: 'number', label: 'ID', w: 0.5 }, { key: 'name', label: 'Requirement', w: 2 }, { key: 'check', label: 'What it checks', w: 2 }, { key: 'params', label: 'Detail', w: 1 }, { key: 'basis', label: 'Basis', w: 1.4 }, { key: 'resp', label: 'Responsible', w: 0.9 }, { key: 'status', label: 'Status', w: 0.8 }, { key: 'confirmed', label: 'Confirmed', w: 1 }],
        rows: rows.map((q) => ({ number: q.number, name: q.name, check: (C().CHECK_TYPES[q.check_type] || {}).label, params: q.params_json === '{}' ? '' : q.params_json, basis: q.basis || 'Not recorded', resp: who(q), status: q.status === 'active' ? 'Active' : q.is_suggested && !q.confirmed_at ? 'Suggested (not confirmed)' : 'Off / not applicable', confirmed: q.confirmed_at ? `${fmtDate(q.confirmed_at)} by ${who(q, 'c_')}` : '' })) };
    },
  },
  // ---------------- Driver qualification ----------------
  {
    key: 'driver-roster', group: 'Driver Qualification', title: 'Driver Roster and Qualification Status', perm: DRV,
    description: 'Every employee with a driver file: authorization status, restrictions, vehicle classifications, and each required qualification item with its state.', filters: ['location', 'driverstatus'],
    run({ db, f, user }) {
      const ok = driverScope(db, user);
      const rows = C().drivers(db, { includeFormer: true }).filter((d) => ok(d.user_id) && (!f.location || ops.userLocs(db, d.user_id).includes(f.location)) && (!f.driverstatus || d.status === f.driverstatus));
      return { columns: [{ key: 'driver', label: 'Driver', w: 1.3 }, { key: 'loc', label: 'Location', w: 0.9 }, { key: 'emp', label: 'Employment', w: 0.6 }, { key: 'status', label: 'Driver status', w: 1 }, { key: 'restr', label: 'Restrictions', w: 1 }, { key: 'classes', label: 'Vehicle classifications', w: 1 }, { key: 'items', label: 'Qualification items', w: 3 }, { key: 'concerns', label: 'Concerns', w: 1.4 }],
        rows: rows.map((d) => { const file = C().driverFile(db, d.user_id); return { driver: emp(d), loc: d.location_name || '', emp: d.user_status === 'deactivated' ? 'Former' : d.user_status, status: C().DRIVER_STATUS[d.status][0], restr: d.restrictions || '', classes: d.vehicle_classes || '',
          items: file.map((x) => `${x.item.name}: ${x.state}${x.rec && x.rec.expires_date ? ` (exp. ${x.rec.expires_date})` : ''}`).join('; '), concerns: file.filter((x) => x.required && ['Missing', 'Expired', 'Incomplete', 'Pending Verification'].includes(x.state)).map((x) => `${x.item.name}: ${x.state}`).join('; ') }; }),
        summary: [['Drivers', rows.length], ...Object.entries(C().DRIVER_STATUS).map(([k, v]) => [v[0], rows.filter((d) => d.status === k).length])] };
    },
  },
  {
    key: 'dq-records', group: 'Driver Qualification', title: 'Driver Qualification Records', perm: DRV,
    description: 'Every driver qualification record (current, superseded and revoked) with dates, verification and attached copies.', filters: ['employee', 'from', 'to'], period: 'date recorded',
    run({ db, f, user }) {
      const ok = driverScope(db, user); const { w, p } = range(f, 'r.created_at');
      if (f.employee) { w.push('r.user_id = ?'); p.push(f.employee); }
      const rows = db.prepare(`SELECT r.*, t.name item, u.legal_name, u.preferred_name, u.employee_number, v.legal_name v_legal_name, v.preferred_name v_preferred_name, c.legal_name c_legal_name, c.preferred_name c_preferred_name,
        (SELECT group_concat(original_name, '; ') FROM files z WHERE z.entity_type = 'dq_record' AND z.entity_id = r.id) files
        FROM dq_records r JOIN dq_item_types t ON t.id = r.item_type_id JOIN users u ON u.id = r.user_id LEFT JOIN users v ON v.id = r.verified_by LEFT JOIN users c ON c.id = r.created_by ${where(w)} ORDER BY u.legal_name, t.sort, r.id`).all(...p).filter((r) => ok(r.user_id));
      return { columns: [{ key: 'number', label: 'Record', w: 0.6 }, { key: 'driver', label: 'Driver', w: 1.2 }, { key: 'item', label: 'Item', w: 1.1 }, { key: 'ref', label: 'Reference / issuer', w: 1 }, { key: 'issued', label: 'Issued', w: 0.6 }, { key: 'expires', label: 'Expires', w: 0.6 }, { key: 'status', label: 'Status', w: 0.9 }, { key: 'verified', label: 'Verification', w: 1.2 }, { key: 'files', label: 'Copies on file', w: 1 }, { key: 'entered', label: 'Entered', w: 1 }],
        rows: rows.map((r) => ({ number: r.number, driver: emp(r), item: r.item, ref: [r.reference, r.issuer].filter(Boolean).join(' · '), issued: fmtDate(r.issued_date), expires: fmtDate(r.expires_date), status: `${r.status === 'active' ? 'Current' : r.status === 'superseded' ? 'Superseded' : 'Revoked'}${r.status_reason ? `: ${r.status_reason}` : ''}`,
          verified: r.verification_status === 'pending' ? 'Pending verification' : `${r.verification_status === 'verified' ? 'Verified' : 'Rejected'} ${fmtDate(r.verified_at)} by ${who(r, 'v_')}${r.verification_note ? `: ${r.verification_note}` : ''}`, files: r.files || 'None', entered: `${fmtDateTime(r.created_at)} by ${who(r, 'c_')}` })) };
    },
  },
  {
    key: 'driver-status-history', group: 'Driver Qualification', title: 'Driver Authorization History', perm: DRV,
    description: 'Every driver authorization decision: who decided, when, restrictions and the reason recorded.', filters: ['employee', 'from', 'to'], period: 'date of decision',
    run({ db, f, user }) {
      const ok = driverScope(db, user); const { w, p } = range(f, 'h.changed_at');
      if (f.employee) { w.push('h.user_id = ?'); p.push(f.employee); }
      const rows = db.prepare(`SELECT h.*, u.legal_name, u.preferred_name, u.employee_number, x.legal_name x_legal_name, x.preferred_name x_preferred_name FROM driver_status_history h JOIN users u ON u.id = h.user_id LEFT JOIN users x ON x.id = h.changed_by ${where(w)} ORDER BY h.changed_at, h.id`).all(...p).filter((h) => ok(h.user_id));
      const S = C().DRIVER_STATUS;
      return { columns: [{ key: 'at', label: 'Date', w: 0.9 }, { key: 'driver', label: 'Driver', w: 1.2 }, { key: 'from', label: 'From', w: 1 }, { key: 'to', label: 'To', w: 1 }, { key: 'restr', label: 'Restrictions', w: 1 }, { key: 'reason', label: 'Reason', w: 2.2 }, { key: 'by', label: 'Decided by', w: 0.9 }],
        rows: rows.map((h) => ({ at: fmtDateTime(h.changed_at), driver: emp(h), from: h.from_status ? S[h.from_status][0] : '(file started)', to: S[h.to_status][0], restr: h.restrictions || '', reason: h.reason, by: who(h, 'x_') || 'System' })) };
    },
  },
  // ---------------- Renewals ----------------
  {
    key: 'renewal-calendar', group: 'Renewals', title: 'Renewal Calendar and Upcoming Expirations', perm: CV,
    description: 'Every tracked expiration and renewal date: regulatory documents, vehicle registrations and annual inspections, driver qualification records, certifications, refresher training and custom renewal items.', filters: ['days', 'renewalstatus'],
    run({ db, f }) {
      const rows = C().renewals(db, { days: f.days ? Number(f.days) : null }).filter((x) => !f.renewalstatus || x.status === f.renewalstatus);
      return { columns: [{ key: 'due', label: 'Due', w: 0.7 }, { key: 'left', label: 'Days', w: 0.4 }, { key: 'label', label: 'Item', w: 2.2 }, { key: 'type', label: 'Type', w: 1 }, { key: 'category', label: 'Category', w: 1 }, { key: 'status', label: 'Status', w: 0.8 }, { key: 'resp', label: 'Responsible', w: 1 }],
        rows: rows.map((x) => ({ due: fmtDate(x.due), left: x.days_left, label: x.label, type: x.type, category: x.category, status: x.status, resp: x.responsible || 'Not assigned' })),
        summary: [['Items', rows.length], ['Expired', rows.filter((x) => x.status === 'Expired').length], ['Expiring within 30 days', rows.filter((x) => x.status === 'Expiring Soon').length], ['Without a responsible person', rows.filter((x) => !x.responsible_id).length]] };
    },
  },
  {
    key: 'expired-items', group: 'Renewals', title: 'Expired Document Report', perm: CV,
    description: 'Everything past its expiration date right now, with who is responsible.', filters: [],
    run({ db }) {
      const rows = C().renewals(db, { includeAll: true }).filter((x) => x.status === 'Expired');
      return { columns: [{ key: 'due', label: 'Expired', w: 0.7 }, { key: 'ago', label: 'Days ago', w: 0.5 }, { key: 'label', label: 'Item', w: 2.2 }, { key: 'type', label: 'Type', w: 1 }, { key: 'resp', label: 'Responsible', w: 1 }],
        rows: rows.map((x) => ({ due: fmtDate(x.due), ago: -x.days_left, label: x.label, type: `${x.type} · ${x.category}`, resp: x.responsible || 'Not assigned' })) };
    },
  },
  {
    key: 'renewal-responsibilities', group: 'Renewals', title: 'Outstanding Renewal Responsibilities', perm: CV,
    description: 'Renewals due in the next 90 days or already expired, grouped by the person responsible (including unassigned items).', filters: ['employee'],
    run({ db, f }) {
      const rows = C().renewals(db, { days: 90 }).filter((x) => !f.employee || x.responsible_id === f.employee).sort((a, b) => (a.responsible || '~').localeCompare(b.responsible || '~') || a.due.localeCompare(b.due));
      return { columns: [{ key: 'resp', label: 'Responsible', w: 1.1 }, { key: 'due', label: 'Due', w: 0.7 }, { key: 'status', label: 'Status', w: 0.8 }, { key: 'label', label: 'Item', w: 2.2 }, { key: 'type', label: 'Type', w: 1.2 }],
        rows: rows.map((x) => ({ resp: x.responsible || 'NOT ASSIGNED', due: fmtDate(x.due), status: x.status, label: x.label, type: `${x.type} · ${x.category}` })) };
    },
  },
  {
    key: 'renewal-history', group: 'Renewals', title: 'Renewal Completion History', perm: CV,
    description: 'Each recorded renewal: the old and new dates, who recorded it and the note.', filters: ['from', 'to'], period: 'date recorded',
    run({ db, f }) {
      const { w, p } = range(f, 'h.completed_at');
      const rows = db.prepare(`SELECT h.*, u.legal_name, u.preferred_name FROM renewal_completions h LEFT JOIN users u ON u.id = h.completed_by ${where(w)} ORDER BY h.completed_at, h.id`).all(...p);
      return { columns: [{ key: 'at', label: 'Recorded', w: 0.9 }, { key: 'label', label: 'Item', w: 2 }, { key: 'kind', label: 'Kind', w: 0.8 }, { key: 'old', label: 'Previous date', w: 0.7 }, { key: 'new', label: 'New date', w: 0.7 }, { key: 'by', label: 'By', w: 0.9 }, { key: 'note', label: 'Note', w: 1.6 }],
        rows: rows.map((h) => ({ at: fmtDateTime(h.completed_at), label: h.label, kind: `${h.entity_type.replace(/_/g, ' ')} ${h.kind.replace(/_/g, ' ')}`, old: fmtDate(h.old_due), new: fmtDate(h.new_due), by: who(h) || 'System', note: h.note || '' })) };
    },
  },
  // ---------------- Corrective actions ----------------
  {
    key: 'corrective-actions', group: 'Corrective Actions', title: 'Corrective Action Register', perm: CV,
    description: 'Every corrective action with its source, related employee, vehicle or job, responsible administrator, target, completion and verification.', filters: ['castatus', 'casource', 'from', 'to'], period: 'date identified',
    run({ db, f }) {
      const { w, p } = dateRange(f, 'a.identified_date');
      if (f.castatus === 'open') w.push("a.status NOT IN ('Verified','Closed')"); else if (f.castatus) { w.push('a.status = ?'); p.push(f.castatus); }
      if (f.casource) { w.push('a.source = ?'); p.push(f.casource); }
      const rows = db.prepare(`SELECT a.*, r.legal_name, r.preferred_name, u.legal_name u_legal_name, u.preferred_name u_preferred_name, u.employee_number u_employee_number, v.unit_number, j.number job_number, c.number case_number,
        cb.legal_name cb_legal_name, cb.preferred_name cb_preferred_name, vb.legal_name vb_legal_name, vb.preferred_name vb_preferred_name,
        (SELECT COUNT(*) FROM files z WHERE z.entity_type = 'corrective_action' AND z.entity_id = a.id) nfiles
        FROM corrective_actions a LEFT JOIN users r ON r.id = a.responsible_id LEFT JOIN users u ON u.id = a.user_id LEFT JOIN vehicles v ON v.id = a.vehicle_id LEFT JOIN jobs j ON j.id = a.job_id LEFT JOIN audit_cases c ON c.id = a.audit_case_id
        LEFT JOIN users cb ON cb.id = a.completed_by LEFT JOIN users vb ON vb.id = a.verified_by ${where(w)} ORDER BY a.identified_date, a.id`).all(...p);
      return { columns: [{ key: 'number', label: 'ID', w: 0.5 }, { key: 'issue', label: 'Issue identified', w: 2 }, { key: 'source', label: 'Source', w: 0.9 }, { key: 'identified', label: 'Identified', w: 0.6 }, { key: 'applies', label: 'Employee / vehicle / job', w: 1.1 }, { key: 'resp', label: 'Responsible', w: 0.9 },
        { key: 'action', label: 'Required corrective action', w: 1.8 }, { key: 'target', label: 'Target', w: 0.6 }, { key: 'completed', label: 'Completed', w: 1 }, { key: 'verified', label: 'Verified', w: 1 }, { key: 'status', label: 'Status', w: 0.7 }, { key: 'files', label: 'Evidence files', w: 0.4 }],
        rows: rows.map((a) => ({ number: a.number, issue: a.issue, source: `${a.source}${a.case_number ? ` (${a.case_number})` : ''}`, identified: fmtDate(a.identified_date), applies: [a.u_legal_name && emp(a, 'u_'), a.unit_number && `Unit ${a.unit_number}`, a.job_number].filter(Boolean).join('; '), resp: who(a),
          action: a.required_action, target: fmtDate(a.target_date), completed: a.completed_at ? `${fmtDate(a.completed_at)} by ${who(a, 'cb_')}` : '', verified: a.verified_at ? `${fmtDate(a.verified_at)} by ${who(a, 'vb_')}` : '', status: a.status, files: a.nfiles })),
        summary: [['Corrective actions', rows.length], ['Open', rows.filter((a) => !['Verified', 'Closed'].includes(a.status)).length], ['Past target', rows.filter((a) => a.target_date && a.target_date < pacificToday() && !['Completed', 'Verified', 'Closed'].includes(a.status)).length]] };
    },
  },
  {
    key: 'corrective-action-plan', group: 'Corrective Actions', title: 'Corrective Action Plan', perm: CV,
    description: 'Open corrective actions in target-date order: what will be done, by whom and by when.', filters: [],
    run({ db }) {
      const rows = db.prepare("SELECT a.*, r.legal_name, r.preferred_name FROM corrective_actions a LEFT JOIN users r ON r.id = a.responsible_id WHERE a.status NOT IN ('Verified','Closed') ORDER BY COALESCE(a.target_date, '9999'), a.id").all();
      return { columns: [{ key: 'target', label: 'Target date', w: 0.7 }, { key: 'number', label: 'ID', w: 0.5 }, { key: 'issue', label: 'Issue', w: 2 }, { key: 'action', label: 'Corrective action', w: 2.2 }, { key: 'resp', label: 'Responsible', w: 1 }, { key: 'status', label: 'Status', w: 0.8 }],
        rows: rows.map((a) => ({ target: fmtDate(a.target_date) || 'Not set', number: a.number, issue: a.issue, action: a.required_action, resp: who(a) || 'Not assigned', status: a.status })) };
    },
  },
  {
    key: 'corrective-completions', group: 'Corrective Actions', title: 'Corrective Action Completion and Verification', perm: CV,
    description: 'How each issue was addressed and verified: completion notes, evidence, verifier and verification notes.', filters: ['from', 'to'], period: 'date completed',
    run({ db, f }) {
      const { w, p } = range(f, 'a.completed_at'); w.push('a.completed_at IS NOT NULL');
      const rows = db.prepare(`SELECT a.*, cb.legal_name cb_legal_name, cb.preferred_name cb_preferred_name, vb.legal_name vb_legal_name, vb.preferred_name vb_preferred_name, (SELECT group_concat(original_name, '; ') FROM files z WHERE z.entity_type = 'corrective_action' AND z.entity_id = a.id) files
        FROM corrective_actions a LEFT JOIN users cb ON cb.id = a.completed_by LEFT JOIN users vb ON vb.id = a.verified_by ${where(w)} ORDER BY a.completed_at`).all(...p);
      return { columns: [{ key: 'number', label: 'ID', w: 0.5 }, { key: 'issue', label: 'Issue', w: 1.6 }, { key: 'done', label: 'What was done', w: 2 }, { key: 'completed', label: 'Completed', w: 1 }, { key: 'evidence', label: 'Evidence', w: 1.3 }, { key: 'verified', label: 'Verification', w: 2 }, { key: 'status', label: 'Status', w: 0.7 }],
        rows: rows.map((a) => ({ number: a.number, issue: a.issue, done: a.completion_note || '', completed: `${fmtDate(a.completed_at)} by ${who(a, 'cb_')}`, evidence: a.files || 'None', verified: a.verified_at ? `${fmtDate(a.verified_at)} by ${who(a, 'vb_')}: ${a.verification_note || ''}` : 'Not yet verified', status: a.status })) };
    },
  },
  // ---------------- Audit cases and packages ----------------
  {
    key: 'audit-cases', group: 'Audits', title: 'Regulatory Audit Cases', perm: AUD,
    description: 'Every audit, investigation, compliance review and records request (practice audits labeled) with deadlines, status and submission.', filters: ['casestatus', 'from', 'to'], period: 'date received',
    run({ db, f }) {
      const { w, p } = dateRange(f, 'c.received_date');
      if (f.casestatus === 'open') w.push("c.status <> 'Closed'"); else if (f.casestatus) { w.push('c.status = ?'); p.push(f.casestatus); }
      const rows = db.prepare(`SELECT c.*, u.legal_name, u.preferred_name, s.legal_name s_legal_name, s.preferred_name s_preferred_name, (SELECT COUNT(*) FROM audit_case_tasks t WHERE t.case_id = c.id) ntasks,
        (SELECT COUNT(*) FROM audit_case_tasks t WHERE t.case_id = c.id AND t.status IN ('Verified','Included')) ndone FROM audit_cases c LEFT JOIN users u ON u.id = c.assigned_to LEFT JOIN users s ON s.id = c.submitted_by ${where(w)} ORDER BY c.received_date, c.id`).all(...p);
      return { columns: [{ key: 'number', label: 'Case', w: 0.6 }, { key: 'name', label: 'Audit', w: 1.6 }, { key: 'authority', label: 'Authority / contact', w: 1.4 }, { key: 'ref', label: 'Reference', w: 0.7 }, { key: 'received', label: 'Received', w: 0.6 }, { key: 'deadline', label: 'Due', w: 0.6 }, { key: 'period', label: 'Period', w: 0.9 }, { key: 'assigned', label: 'Assigned', w: 0.8 }, { key: 'tasks', label: 'Records located', w: 0.6 }, { key: 'status', label: 'Status', w: 0.9 }, { key: 'submitted', label: 'Submitted', w: 1.2 }],
        rows: rows.map((c) => ({ number: c.number, name: `${c.practice ? '[PRACTICE] ' : ''}${c.name}`, authority: [c.authority, c.contact].filter(Boolean).join(' · '), ref: c.reference || '', received: fmtDate(c.received_date), deadline: fmtDate(c.deadline), period: c.period_from || c.period_to ? `${c.period_from || ''} – ${c.period_to || ''}` : '', assigned: who(c),
          tasks: `${c.ndone} of ${c.ntasks}`, status: c.status, submitted: c.submitted_at ? `${fmtDateTime(c.submitted_at)} by ${who(c, 's_')} (${c.submission_method})` : '' })) };
    },
  },
  {
    key: 'audit-case-history', group: 'Audits', title: 'Audit Case History', perm: AUD,
    description: 'The complete history of one audit case: status changes, requested records, correspondence, packages and submission.', filters: ['case', 'from', 'to'], period: 'date of event',
    run({ db, f }) {
      const { w, p } = range(f, 'e.at'); if (f.case) { w.push('e.case_id = ?'); p.push(f.case); }
      const rows = db.prepare(`SELECT e.*, c.number, c.practice, u.legal_name, u.preferred_name FROM audit_case_events e JOIN audit_cases c ON c.id = e.case_id LEFT JOIN users u ON u.id = e.actor_id ${where(w)} ORDER BY e.at, e.id`).all(...p);
      const tasks = f.case ? db.prepare('SELECT t.*, u.legal_name, u.preferred_name FROM audit_case_tasks t LEFT JOIN users u ON u.id = t.assigned_to WHERE t.case_id = ? ORDER BY t.id').all(f.case) : [];
      return { columns: [{ key: 'at', label: 'When', w: 0.9 }, { key: 'case', label: 'Case', w: 0.6 }, { key: 'kind', label: 'Event', w: 1 }, { key: 'status', label: 'Status', w: 1.2 }, { key: 'by', label: 'By', w: 0.9 }, { key: 'comment', label: 'Detail', w: 3 }],
        rows: [...rows.map((e) => ({ at: fmtDateTime(e.at), case: `${e.number}${e.practice ? ' (practice)' : ''}`, kind: `${e.kind}${e.direction ? ` (${e.direction}${e.corr_date ? ` ${e.corr_date}` : ''})` : ''}`, status: e.to_status && e.to_status !== e.from_status ? `${e.from_status ? `${e.from_status} → ` : ''}${e.to_status}` : '', by: who(e) || 'System', comment: e.comment || '' })),
          ...tasks.map((t) => ({ at: 'Current', case: '', kind: 'Requested record', status: t.status, by: who(t), comment: `${t.description}${t.note ? ` (${t.note})` : ''}` }))] };
    },
  },
  {
    key: 'audit-packages', group: 'Audits', title: 'Historical Audit Package Archive', perm: AUD,
    description: 'Every audit package: identification number, version, audit reference, period, selections, contents, exclusions, missing documentation, checksum, status and submission.', filters: ['from', 'to'], period: 'date generated',
    run({ db, f }) {
      const { w, p } = range(f, 'p.generated_at');
      const rows = db.prepare(`SELECT p.*, u.legal_name, u.preferred_name, c.number case_number FROM audit_packages p LEFT JOIN users u ON u.id = p.generated_by LEFT JOIN audit_cases c ON c.id = p.case_id ${where(w)} ORDER BY p.id`).all(...p);
      const cats = require('../auditpkg').CATEGORIES;
      return { columns: [{ key: 'number', label: 'Package', w: 0.8 }, { key: 'audit', label: 'Audit / reference', w: 1.4 }, { key: 'period', label: 'Period', w: 0.9 }, { key: 'gen', label: 'Generated', w: 1 }, { key: 'sel', label: 'Selected categories', w: 2 }, { key: 'counts', label: 'Included', w: 1.2 }, { key: 'excl', label: 'Excluded / missing', w: 1.1 }, { key: 'sha', label: 'ZIP SHA-256', w: 1.3 }, { key: 'status', label: 'Status', w: 1 }],
        rows: rows.map((x) => { const pc = json(x.config_json, {}); const ct = json(x.counts_json, {}); const ex = json(x.excluded_json, {}); return { number: `${x.practice ? '[PRACTICE] ' : ''}${x.number} v${x.version}`, audit: `${x.name}${x.authority ? ` · ${x.authority}` : ''}${x.reference ? ` · ${x.reference}` : ''}${x.case_number ? ` · ${x.case_number}` : ''}`,
          period: `${x.period_from || 'start'} – ${x.period_to || 'generation'}`, gen: x.generated_at ? `${fmtDateTime(x.generated_at)} by ${who(x)}` : 'Draft', sel: (pc.categories || []).map((k) => (cats.find((c) => c.key === k) || {}).label).filter(Boolean).join(', '),
          counts: x.generated_at ? `${ct.files} files; ${ct.reports} reports; ${ct.documents} documents; ${ct.photos} photos` : '', excl: x.generated_at ? `${(ex.removed || []).length} removed; ${ct.missing} missing; ${ct.incomplete} incomplete; ${json(x.failures_json, []).length} failures` : '',
          sha: x.zip_sha256 || '', status: `${x.status}${x.submitted_at ? ` ${fmtDate(x.submitted_at)}` : ''}` }; }) };
    },
  },
  // ---------------- Preservation and retention ----------------
  {
    key: 'preservation-holds', group: 'Record Retention', title: 'Preservation Hold Report', perm: HOLD,
    description: 'Every preservation hold, active and released: what it covers, the reason, who placed and released it and when.', filters: ['holdstatus'],
    run({ db, f }) {
      const rows = db.prepare(`SELECT h.*, p.legal_name, p.preferred_name, x.legal_name x_legal_name, x.preferred_name x_preferred_name FROM preservation_holds h JOIN users p ON p.id = h.placed_by LEFT JOIN users x ON x.id = h.released_by ${f.holdstatus ? 'WHERE h.status = ?' : ''} ORDER BY h.id`).all(...(f.holdstatus ? [f.holdstatus] : []));
      return { columns: [{ key: 'number', label: 'Hold', w: 0.6 }, { key: 'title', label: 'Title', w: 1.4 }, { key: 'covers', label: 'Covers', w: 1.6 }, { key: 'reason', label: 'Reason', w: 2 }, { key: 'placed', label: 'Placed', w: 1.1 }, { key: 'status', label: 'Status', w: 0.6 }, { key: 'released', label: 'Released', w: 1.6 }],
        rows: rows.map((h) => ({ number: h.number, title: h.title, covers: C().holdLabel(db, h), reason: h.reason, placed: `${fmtDateTime(h.placed_at)} by ${who(h)}`, status: h.status === 'active' ? 'ACTIVE' : 'Released', released: h.released_at ? `${fmtDateTime(h.released_at)} by ${who(h, 'x_')}: ${h.release_reason}` : '' })) };
    },
  },
  {
    key: 'disposal-authorizations', group: 'Record Retention', title: 'Record Disposal Authorization History', perm: 'retention.manage',
    description: 'Every disposal authorization ownership has recorded, with the category, cutoff date, description and reason.', filters: [],
    run({ db }) {
      const { RETENTION_CATEGORIES } = require('../db');
      const rows = db.prepare('SELECT d.*, u.legal_name, u.preferred_name FROM disposal_authorizations d JOIN users u ON u.id = d.authorized_by ORDER BY d.id').all();
      return { columns: [{ key: 'number', label: 'ID', w: 0.6 }, { key: 'at', label: 'Authorized', w: 1.1 }, { key: 'cat', label: 'Category', w: 1.2 }, { key: 'before', label: 'Records before', w: 0.7 }, { key: 'desc', label: 'Records', w: 2 }, { key: 'reason', label: 'Reason and basis', w: 2 }],
        rows: rows.map((d) => ({ number: d.number, at: `${fmtDateTime(d.authorized_at)} by ${who(d)}`, cat: (RETENTION_CATEGORIES.find((c) => c[0] === d.category) || [, d.category])[1], before: fmtDate(d.records_before), desc: d.description, reason: d.reason })) };
    },
  },
  {
    key: 'archived-records', group: 'Record Retention', title: 'Archived Record Inventory', perm: ['retention.manage', 'compliance.view'],
    description: 'Records kept after they stopped being active: former employees, retired vehicles, archived documents, forms and courses, closed incidents and audit cases, with any preservation hold.', filters: [],
    run({ db }) {
      const H = C();
      const hold = (refs) => H.holdsFor(db, refs).map((h) => h.number).join(', ');
      const rows = [
        ...db.prepare("SELECT id, employee_number, legal_name, separation_date, updated_at FROM users WHERE status = 'deactivated' ORDER BY legal_name").all().map((u) => ({ type: 'Former employee', id: u.employee_number, title: u.legal_name, since: fmtDate(u.separation_date || u.updated_at), cat: 'Former employee records', hold: hold({ employee: u.id, category: 'former_employee_records' }) })),
        ...db.prepare("SELECT id, unit_number, name, retired_date, updated_at FROM vehicles WHERE status = 'retired' ORDER BY unit_number").all().map((v) => ({ type: 'Retired vehicle', id: `Unit ${v.unit_number}`, title: v.name, since: fmtDate(v.retired_date || v.updated_at), cat: 'Vehicle records', hold: hold({ vehicle: v.id, category: 'vehicle_records' }) })),
        ...db.prepare("SELECT number, title, category, is_regulatory, archived_at FROM documents WHERE status = 'archived' ORDER BY number").all().map((d) => ({ type: d.is_regulatory ? 'Archived regulatory document' : 'Archived document', id: d.number, title: `${d.title} (${d.category})`, since: fmtDate(d.archived_at), cat: d.is_regulatory ? 'Regulatory documentation' : 'Company documents', hold: hold({ category: d.is_regulatory ? 'regulatory_correspondence' : 'company_documents' }) })),
        ...db.prepare("SELECT number, title, archived_at FROM forms WHERE status = 'archived'").all().map((x) => ({ type: 'Archived form', id: x.number, title: x.title, since: fmtDate(x.archived_at), cat: 'Form and checklist submissions', hold: hold({ category: 'form_submissions' }) })),
        ...db.prepare("SELECT number, title, updated_at FROM courses WHERE status = 'archived'").all().map((x) => ({ type: 'Archived course', id: x.number, title: x.title, since: fmtDate(x.updated_at), cat: 'Training records', hold: hold({ category: 'training_records' }) })),
        ...db.prepare("SELECT id, number, category, resolution_date, updated_at FROM incidents WHERE status = 'Closed'").all().map((x) => ({ type: 'Closed incident', id: x.number, title: x.category, since: fmtDate(x.resolution_date || x.updated_at), cat: 'Accident records', hold: hold({ incident: x.id, category: 'accident_records' }) })),
        ...db.prepare("SELECT id, number, name, closed_at, practice FROM audit_cases WHERE status = 'Closed'").all().map((x) => ({ type: x.practice ? 'Closed practice audit' : 'Closed audit case', id: x.number, title: x.name, since: fmtDate(x.closed_at), cat: 'Regulatory audit case records', hold: hold({ audit_case: x.id, category: 'audit_cases' }) })),
      ];
      return { columns: [{ key: 'type', label: 'Record type', w: 1.1 }, { key: 'id', label: 'ID', w: 0.7 }, { key: 'title', label: 'Record', w: 2 }, { key: 'since', label: 'Inactive since', w: 0.7 }, { key: 'cat', label: 'Retention category', w: 1.2 }, { key: 'hold', label: 'Preservation hold', w: 0.8 }],
        rows, summary: [['Archived records', rows.length], ['Under a preservation hold', rows.filter((x) => x.hold).length]] };
    },
  },
];

const FILTERS = {
  days: { label: 'Due within', type: 'select', options: [['30', '30 days'], ['60', '60 days'], ['90', '90 days'], ['180', '180 days'], ['365', '1 year']] },
  gapstatus: { label: 'Gap status', type: 'select', options: ['Missing', 'Expired', 'Incomplete', 'Pending Verification'].map((x) => [x, x]) },
  exceptions: { label: 'Documented exceptions', type: 'select', options: [['include', 'Include them'], ['only', 'Only exceptions']] },
  snapshot: { label: 'Snapshot', type: 'snapshot' },
  case: { label: 'Audit case', type: 'case' },
  driverstatus: { label: 'Driver status', type: 'select', options: [['pending', 'Awaiting review'], ['authorized', 'Authorized'], ['restricted', 'Authorized with restrictions'], ['suspended', 'Suspended'], ['not_authorized', 'Not authorized']] },
  renewalstatus: { label: 'Status', type: 'select', options: ['Expired', 'Expiring Soon', 'Current'].map((x) => [x, x]) },
  castatus: { label: 'Status', type: 'select', options: [['open', 'Open (not verified or closed)'], ...['Identified', 'Assigned', 'In Progress', 'Awaiting Verification', 'Completed', 'Verified', 'Closed'].map((x) => [x, x])] },
  casource: { label: 'Source', type: 'select', options: ['Internal audit', 'Regulatory audit', 'Vehicle inspection', 'Maintenance review', 'Incident investigation', 'Safety concern', 'Employee feedback', 'Training review', 'Documentation gap analysis', 'Other'].map((x) => [x, x]) },
  casestatus: { label: 'Case status', type: 'select', options: [['open', 'Open'], ...['Request Received', 'Under Review', 'Gathering Documentation', 'Awaiting External Records', 'Internal Review', 'Ready for Submission', 'Submitted', 'Additional Information Requested', 'Corrective Action Required', 'Closed'].map((x) => [x, x])] },
  holdstatus: { label: 'Hold status', type: 'select', options: [['active', 'Active'], ['released', 'Released']] },
};

module.exports = { REPORTS, FILTERS };
