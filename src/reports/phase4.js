'use strict';
// Phase 4 reports: time off, crew schedules and assignments, incidents, scope changes.
const { fmtDate, fmtDateTime, pacificDayStartUtc, pacificDayEndUtc, pacificToday, displayName } = require('../util');
const ops = require('../ops');

const TO = 'timeoff.review';
const SCHED = ['schedule.view', 'schedule.manage'];
const INC = 'incidents.manage';
const SCOPE = 'scope.manage';
const who = (r, p = '') => (r[`${p}legal_name`] ? displayName({ legal_name: r[`${p}legal_name`], preferred_name: r[`${p}preferred_name`] }) : '');
const emp = (r, p = '') => (r[`${p}legal_name`] ? `${who(r, p)}${r[`${p}employee_number`] ? ` [${r[`${p}employee_number`]}]` : ''}` : '');
const where = (w) => (w.length ? `WHERE ${w.join(' AND ')}` : '');
function range(f, col) { const w = []; const p = []; if (f.from) { w.push(`${col} >= ?`); p.push(pacificDayStartUtc(f.from)); } if (f.to) { w.push(`${col} < ?`); p.push(pacificDayEndUtc(f.to)); } return { w, p }; }
function dateRange(f, col) { const w = []; const p = []; if (f.from) { w.push(`${col} >= ?`); p.push(f.from); } if (f.to) { w.push(`${col} <= ?`); p.push(f.to); } return { w, p }; }
const money = (c) => (c === null || c === undefined ? '' : `$${(c / 100).toFixed(2)}`);
const ROLE = { lead: 'Crew lead', driver: 'Driver', crew: 'Crew member' };
const span = (q) => (q.request_type === 'hours' ? `Hours on paycheck, pay period with ${fmtDate(q.start_date)} (no time off)` : `${fmtDate(q.start_date)}${q.end_date !== q.start_date ? ` – ${fmtDate(q.end_date)}` : ''}${q.partial ? ` (${q.start_time}–${q.end_time})` : ''}`);
// Employees a reviewer may see.
const empOk = (db, user) => { const s = ops.scopeOf(db, user); return (uid) => s === null || ops.userLocs(db, uid).some((l) => s.includes(l)); };
const locOk = (db, user) => { const s = ops.scopeOf(db, user); return (lid) => ops.inLocs(s, lid); };
const days = (q, from, to) => { const a = q.start_date > (from || '') ? q.start_date : from; const b = !to || q.end_date < to ? q.end_date : to; return a > b ? 0 : ops.daysIn(a, b).length; };

const REPORTS = [
  // ---------------- Time off ----------------
  {
    key: 'timeoff-requests', group: 'Time Off', title: 'Time-Off Requests', perm: TO, period: 'dates of leave',
    description: 'Individual and historical time-off requests with decisions. Contains employee comments; keep confidential.', filters: ['employee', 'leavecat', 'timeoffstatus', 'from', 'to'],
    run({ db, f, user }) {
      const ok = empOk(db, user); const w = []; const p = [];
      if (f.from) { w.push('t.end_date >= ?'); p.push(f.from); } if (f.to) { w.push('t.start_date <= ?'); p.push(f.to); }
      if (f.employee) { w.push('t.user_id = ?'); p.push(f.employee); } if (f.leavecat) { w.push('t.category = ?'); p.push(f.leavecat); } if (f.timeoffstatus) { w.push('t.status = ?'); p.push(f.timeoffstatus); }
      const rows = db.prepare(`SELECT t.*, u.legal_name, u.preferred_name, u.employee_number, d.legal_name d_legal_name, d.preferred_name d_preferred_name FROM timeoff_requests t JOIN users u ON u.id = t.user_id LEFT JOIN users d ON d.id = t.decided_by
        ${where(w)} ORDER BY t.start_date, t.id`).all(...p).filter((t) => ok(t.user_id));
      return { columns: [{ key: 'number', label: 'Request', w: 0.7 }, { key: 'employee', label: 'Employee', w: 1.3 }, { key: 'category', label: 'Type', w: 1 }, { key: 'dates', label: 'Dates', w: 1.4 }, { key: 'hours', label: 'Hours', w: 0.4 },
        { key: 'status', label: 'Status', w: 0.8 }, { key: 'protected', label: 'Possibly protected', w: 0.5 }, { key: 'submitted', label: 'Submitted', w: 1 }, { key: 'decided', label: 'Decided', w: 1.4 }, { key: 'comment', label: 'Comments', w: 1.4 }],
      rows: rows.map((t) => ({ number: t.number, employee: emp(t), category: t.category, dates: span(t), hours: t.hours ?? '', status: t.status, protected: t.protected ? 'Yes' : '', submitted: fmtDateTime(t.created_at),
        decided: t.decided_at ? `${fmtDateTime(t.decided_at)} · ${who(t, 'd_')}${t.decision_note ? `: ${t.decision_note}` : ''}` : '', comment: t.comment || '' })),
      summary: [['Requests', rows.length], ['Approved', rows.filter((t) => t.status === 'Approved').length], ['Waiting', rows.filter((t) => ['Submitted', 'Awaiting Information'].includes(t.status)).length]] };
    },
  },
  {
    key: 'timeoff-approvals', group: 'Time Off', title: 'Time-Off Approval History', perm: TO, period: 'date of action',
    description: 'Every action on time-off requests: submissions, decisions, information requests, replies, cancellations and private notes.', filters: ['employee', 'from', 'to'],
    run({ db, f, user }) {
      const ok = empOk(db, user); const { w, p } = range(f, 'e.at');
      if (f.employee) { w.push('t.user_id = ?'); p.push(f.employee); }
      const rows = db.prepare(`SELECT e.*, t.number, t.user_id, t.category, u.legal_name, u.preferred_name, u.employee_number, a.legal_name a_legal_name, a.preferred_name a_preferred_name FROM timeoff_events e
        JOIN timeoff_requests t ON t.id = e.request_id JOIN users u ON u.id = t.user_id LEFT JOIN users a ON a.id = e.actor_id ${where(w)} ORDER BY e.at, e.id`).all(...p).filter((e) => ok(e.user_id));
      return { columns: [{ key: 'at', label: 'When', w: 1 }, { key: 'number', label: 'Request', w: 0.7 }, { key: 'employee', label: 'Employee', w: 1.2 }, { key: 'category', label: 'Type', w: 0.9 }, { key: 'action', label: 'Action', w: 0.9 },
        { key: 'status', label: 'Status change', w: 1.2 }, { key: 'by', label: 'By', w: 1.1 }, { key: 'comment', label: 'Comment', w: 1.8 }],
      rows: rows.map((e) => ({ at: fmtDateTime(e.at), number: e.number, employee: emp(e), category: e.category, action: e.private ? `${e.kind} (private)` : e.kind, status: e.to_status && e.to_status !== e.from_status ? `${e.from_status || ''} → ${e.to_status}` : '', by: who(e, 'a_') || 'System', comment: e.comment || '' })) };
    },
  },
  {
    key: 'employee-availability', group: 'Time Off', title: 'Employee Availability', perm: TO, period: 'calendar day',
    description: 'Who is off on each day (approved, and optionally pending). No reasons are shown. Default: next 14 days.', filters: ['location', 'includepending', 'from', 'to'],
    run({ db, f, user }) {
      const ok = empOk(db, user); const from = f.from || pacificToday(); let to = f.to || ops.addDays(from, 13);
      if (to < from) to = from;
      const st = f.includepending === 'yes' ? ['Approved', 'Submitted', 'Awaiting Information'] : ['Approved'];
      const rows = require('../routes/timeoff').absences(db, from, to, { statuses: st }).filter((t) => ok(t.user_id) && (!f.location || ops.userLocs(db, t.user_id).includes(f.location)));
      const out = [];
      for (const d of ops.daysIn(from, to, 120)) for (const t of rows.filter((x) => x.start_date <= d && x.end_date >= d)) out.push({ day: `${ops.weekdayName(d)} ${fmtDate(d)}`, employee: who(t), part: t.partial ? `${t.start_time}–${t.end_time}` : 'Full day', status: t.status === 'Approved' ? 'Approved' : 'Pending' });
      return { columns: [{ key: 'day', label: 'Day', w: 1 }, { key: 'employee', label: 'Employee', w: 1.4 }, { key: 'part', label: 'Full or part day', w: 0.9 }, { key: 'status', label: 'Status', w: 0.7 }], rows: out, summary: [['Period', `${fmtDate(from)} – ${fmtDate(to)}`]] };
    },
  },
  {
    key: 'absence-summary', group: 'Time Off', title: 'Absence Summary', perm: TO, period: 'dates of leave',
    description: 'Approved time off per employee and type within a date range (days counted within the range).', filters: ['employee', 'location', 'from', 'to'],
    run({ db, f, user }) {
      const ok = empOk(db, user); const from = f.from || `${pacificToday().slice(0, 4)}-01-01`; const to = f.to || pacificToday();
      const rows = db.prepare("SELECT t.*, u.legal_name, u.preferred_name, u.employee_number FROM timeoff_requests t JOIN users u ON u.id = t.user_id WHERE t.status = 'Approved' AND t.start_date <= ? AND t.end_date >= ?").all(to, from)
        .filter((t) => ok(t.user_id) && (!f.employee || t.user_id === f.employee) && (!f.location || ops.userLocs(db, t.user_id).includes(f.location)));
      const agg = new Map();
      for (const t of rows) { const k = `${t.user_id}|${t.category}`; const a = agg.get(k) || { employee: emp(t), category: t.category, requests: 0, days: 0, hours: 0 }; a.requests++; a.days += t.partial || t.request_type === 'hours' ? 0 : days(t, from, to); a.hours += t.hours || 0; agg.set(k, a); }
      return { columns: [{ key: 'employee', label: 'Employee', w: 1.5 }, { key: 'category', label: 'Type', w: 1 }, { key: 'requests', label: 'Requests', w: 0.5 }, { key: 'days', label: 'Full days', w: 0.5 }, { key: 'hours', label: 'Hours recorded', w: 0.6 }],
        rows: [...agg.values()].sort((a, b) => a.employee.localeCompare(b.employee)), summary: [['Period', `${fmtDate(from)} – ${fmtDate(to)}`]] };
    },
  },
  {
    key: 'leave-balances', group: 'Time Off', title: 'Leave Balances (Manually Entered)', perm: TO,
    description: 'The most recent manually entered balance per employee and type. Not official payroll records.', filters: ['employee', 'location'],
    run({ db, f, user }) {
      const ok = empOk(db, user);
      const rows = db.prepare(`SELECT b.*, u.legal_name, u.preferred_name, u.employee_number, e.legal_name e_legal_name, e.preferred_name e_preferred_name FROM leave_balances b JOIN users u ON u.id = b.user_id LEFT JOIN users e ON e.id = b.entered_by
        WHERE b.id = (SELECT MAX(id) FROM leave_balances x WHERE x.user_id = b.user_id AND x.category = b.category) ORDER BY u.legal_name, b.category`).all()
        .filter((b) => ok(b.user_id) && (!f.employee || b.user_id === f.employee) && (!f.location || ops.userLocs(db, b.user_id).includes(f.location)));
      return { columns: [{ key: 'employee', label: 'Employee', w: 1.5 }, { key: 'category', label: 'Type', w: 1 }, { key: 'hours', label: 'Hours', w: 0.5 }, { key: 'as_of', label: 'As of', w: 0.7 }, { key: 'source', label: 'Source', w: 1 }, { key: 'entered', label: 'Entered', w: 1.3 }, { key: 'note', label: 'Note', w: 1 }],
        rows: rows.map((b) => ({ employee: emp(b), category: b.category, hours: b.hours, as_of: fmtDate(b.as_of), source: `${b.source} (not an official payroll record)`, entered: `${fmtDateTime(b.entered_at)} · ${who(b, 'e_')}`, note: b.note || '' })) };
    },
  },
  // ---------------- Scheduling ----------------
  {
    key: 'crew-schedule', group: 'Crew Schedules', title: 'Crew Schedule', perm: SCHED, period: 'job date',
    description: 'Jobs with report time, crew, driver and vehicle. Use a past date range for historical schedules. Scheduled times are not hours worked.', filters: ['location', 'job', 'from', 'to'],
    run({ db, f, user }) {
      const ok = locOk(db, user); const { w, p } = dateRange(f, 'j.job_date');
      if (f.location) { w.push('j.location_id = ?'); p.push(f.location); } if (f.job) { w.push('j.id = ?'); p.push(f.job); }
      const jobs = db.prepare(`SELECT j.*, l.name location_name, v.unit_number FROM jobs j LEFT JOIN locations l ON l.id = j.location_id LEFT JOIN vehicles v ON v.id = j.vehicle_id ${where(w)} ORDER BY j.job_date, j.report_time`).all(...p).filter((j) => ok(j.location_id));
      const crew = require('../routes/jobs').crewOf;
      return { columns: [{ key: 'date', label: 'Date', w: 0.7 }, { key: 'number', label: 'Job', w: 0.7 }, { key: 'ref', label: 'SmartMoving ref', w: 0.7 }, { key: 'type', label: 'Type', w: 0.9 }, { key: 'report', label: 'Report', w: 0.5 },
        { key: 'location', label: 'Location', w: 0.9 }, { key: 'lead', label: 'Crew lead', w: 1 }, { key: 'driver', label: 'Driver', w: 1 }, { key: 'crew', label: 'Crew', w: 1.8 }, { key: 'vehicle', label: 'Vehicle', w: 0.5 }, { key: 'status', label: 'Status', w: 0.6 }, { key: 'source', label: 'Source', w: 0.6 }],
      rows: jobs.map((j) => { const c = crew(db, j.id); const by = (r2) => c.filter((x) => x.role === r2).map((x) => who(x)).join(', '); return { date: fmtDate(j.job_date), number: j.number, ref: j.job_ref || '', type: j.job_type, report: j.report_time || '', location: j.location_name || '',
        lead: by('lead'), driver: by('driver'), crew: by('crew'), vehicle: j.unit_number ? `Unit ${j.unit_number}` : '', status: j.status, source: j.source + (j.is_demo ? ' (DEMO)' : '') }; }),
      summary: [['Jobs', jobs.length]] };
    },
  },
  {
    key: 'employee-assignments', group: 'Crew Schedules', title: 'Employee & Driver Assignment History', perm: SCHED, period: 'job date',
    description: 'Every assignment of a person to a job, including removals. Choose "Driver" for driver assignment history.', filters: ['employee', 'jobrole', 'location', 'from', 'to'],
    run({ db, f, user }) {
      const ok = locOk(db, user); const { w, p } = dateRange(f, 'j.job_date');
      if (f.employee) { w.push('c.user_id = ?'); p.push(f.employee); } if (f.jobrole) { w.push('c.role = ?'); p.push(f.jobrole); } if (f.location) { w.push('j.location_id = ?'); p.push(f.location); }
      const rows = db.prepare(`SELECT c.*, j.number, j.job_date, j.job_type, j.location_id, j.status job_status, v.unit_number, u.legal_name, u.preferred_name, u.employee_number, a.legal_name a_legal_name, a.preferred_name a_preferred_name
        FROM job_crew c JOIN jobs j ON j.id = c.job_id JOIN users u ON u.id = c.user_id LEFT JOIN vehicles v ON v.id = j.vehicle_id LEFT JOIN users a ON a.id = c.assigned_by ${where(w)} ORDER BY j.job_date, u.legal_name`).all(...p).filter((x) => ok(x.location_id));
      return { columns: [{ key: 'date', label: 'Job date', w: 0.7 }, { key: 'number', label: 'Job', w: 0.7 }, { key: 'type', label: 'Type', w: 0.9 }, { key: 'employee', label: 'Employee', w: 1.3 }, { key: 'role', label: 'Role', w: 0.7 }, { key: 'vehicle', label: 'Vehicle', w: 0.5 },
        { key: 'assigned', label: 'Assigned', w: 1.3 }, { key: 'ack', label: 'Acknowledged', w: 0.9 }, { key: 'removed', label: 'Removed', w: 0.9 }, { key: 'status', label: 'Job status', w: 0.6 }],
      rows: rows.map((x) => ({ date: fmtDate(x.job_date), number: x.number, type: x.job_type, employee: emp(x), role: ROLE[x.role], vehicle: x.role === 'driver' && x.unit_number ? `Unit ${x.unit_number}` : '', assigned: `${fmtDateTime(x.assigned_at)} · ${who(x, 'a_')}`,
        ack: fmtDateTime(x.ack_at), removed: fmtDateTime(x.removed_at), status: x.job_status })) };
    },
  },
  {
    key: 'vehicle-assignments', group: 'Crew Schedules', title: 'Vehicle Assignment History (Jobs)', perm: SCHED, period: 'job date',
    description: 'Which vehicle was on which job, with the driver.', filters: ['vehicle', 'location', 'from', 'to'],
    run({ db, f, user }) {
      const ok = locOk(db, user); const { w, p } = dateRange(f, 'j.job_date'); w.push('j.vehicle_id IS NOT NULL');
      if (f.vehicle) { w.push('j.vehicle_id = ?'); p.push(f.vehicle); } if (f.location) { w.push('j.location_id = ?'); p.push(f.location); }
      const rows = db.prepare(`SELECT j.*, v.unit_number FROM jobs j JOIN vehicles v ON v.id = j.vehicle_id ${where(w)} ORDER BY v.unit_number, j.job_date`).all(...p).filter((j) => ok(j.location_id));
      const drv = db.prepare("SELECT u.legal_name, u.preferred_name FROM job_crew c JOIN users u ON u.id = c.user_id WHERE c.job_id = ? AND c.role = 'driver' AND c.removed_at IS NULL");
      return { columns: [{ key: 'unit', label: 'Vehicle', w: 0.6 }, { key: 'date', label: 'Date', w: 0.7 }, { key: 'number', label: 'Job', w: 0.7 }, { key: 'type', label: 'Type', w: 1 }, { key: 'driver', label: 'Driver', w: 1.3 }, { key: 'status', label: 'Status', w: 0.6 }],
        rows: rows.map((j) => ({ unit: `Unit ${j.unit_number}`, date: fmtDate(j.job_date), number: j.number, type: j.job_type, driver: drv.all(j.id).map((x) => who(x)).join(', '), status: j.status })) };
    },
  },
  {
    key: 'job-crew', group: 'Crew Schedules', title: 'Job Crew Record', perm: SCHED,
    description: 'For a specific job: the job details and everyone who was ever assigned, with role, times and acknowledgment.', filters: ['job', 'from', 'to'],
    run({ db, f, user }) {
      const ok = locOk(db, user); const { w, p } = dateRange(f, 'j.job_date');
      if (f.job) { w.push('j.id = ?'); p.push(f.job); }
      const jobs = db.prepare(`SELECT j.*, l.name location_name, v.unit_number FROM jobs j LEFT JOIN locations l ON l.id = j.location_id LEFT JOIN vehicles v ON v.id = j.vehicle_id ${where(w)} ORDER BY j.job_date LIMIT 300`).all(...p).filter((j) => ok(j.location_id));
      const rows = [];
      for (const j of jobs) {
        rows.push({ job: j.number, item: 'Job', detail: `${j.job_type} on ${fmtDate(j.job_date)}${j.report_time ? `, report ${j.report_time}` : ''}${j.job_ref ? `, SmartMoving ${j.job_ref}` : ''}, ${j.location_name || ''}${j.unit_number ? `, Unit ${j.unit_number}` : ''}. Status: ${j.status}. Source: ${j.source}.` });
        for (const c of require('../routes/jobs').crewOf(db, j.id, true)) rows.push({ job: j.number, item: ROLE[c.role], detail: `${emp(c)} · assigned ${fmtDateTime(c.assigned_at)}${c.ack_at ? ` · acknowledged ${fmtDateTime(c.ack_at)}` : ' · not acknowledged'}${c.removed_at ? ` · REMOVED ${fmtDateTime(c.removed_at)}` : ''}` });
      }
      return { columns: [{ key: 'job', label: 'Job', w: 0.7 }, { key: 'item', label: 'Item', w: 0.8 }, { key: 'detail', label: 'Detail', w: 4 }], rows };
    },
  },
  {
    key: 'assignment-acks', group: 'Crew Schedules', title: 'Assignment Acknowledgments', perm: SCHED, period: 'job date',
    description: 'Whether each current assignment was acknowledged, and when.', filters: ['job', 'employee', 'ackstate', 'location', 'from', 'to'],
    run({ db, f, user }) {
      const ok = locOk(db, user); const { w, p } = dateRange(f, 'j.job_date'); w.push('c.removed_at IS NULL');
      if (f.job) { w.push('j.id = ?'); p.push(f.job); } if (f.employee) { w.push('c.user_id = ?'); p.push(f.employee); } if (f.location) { w.push('j.location_id = ?'); p.push(f.location); }
      if (f.ackstate === 'yes') w.push('c.ack_at IS NOT NULL'); else if (f.ackstate === 'no') w.push('c.ack_at IS NULL');
      const rows = db.prepare(`SELECT c.*, j.number, j.job_date, j.location_id, j.status job_status, u.legal_name, u.preferred_name, u.employee_number FROM job_crew c JOIN jobs j ON j.id = c.job_id JOIN users u ON u.id = c.user_id ${where(w)} ORDER BY j.job_date, j.number`).all(...p).filter((x) => ok(x.location_id));
      return { columns: [{ key: 'date', label: 'Job date', w: 0.7 }, { key: 'number', label: 'Job', w: 0.7 }, { key: 'employee', label: 'Employee', w: 1.4 }, { key: 'role', label: 'Role', w: 0.7 }, { key: 'assigned', label: 'Assigned', w: 1 }, { key: 'ack', label: 'Acknowledged', w: 1 }],
        rows: rows.map((x) => ({ date: fmtDate(x.job_date), number: x.number, employee: emp(x), role: ROLE[x.role], assigned: fmtDateTime(x.assigned_at), ack: x.ack_at ? fmtDateTime(x.ack_at) : 'NOT ACKNOWLEDGED' })),
        summary: [['Assignments', rows.length], ['Acknowledged', rows.filter((x) => x.ack_at).length]] };
    },
  },
  {
    key: 'schedule-changes', group: 'Crew Schedules', title: 'Schedule Modification History', perm: SCHED, period: 'date of change',
    description: 'Every change to jobs and crews, concerns raised by employees, and notifications.', filters: ['job', 'location', 'from', 'to'],
    run({ db, f, user }) {
      const ok = locOk(db, user); const { w, p } = range(f, 'c.at');
      if (f.job) { w.push('c.job_id = ?'); p.push(f.job); } if (f.location) { w.push('j.location_id = ?'); p.push(f.location); }
      const rows = db.prepare(`SELECT c.*, j.number, j.job_date, j.location_id, u.legal_name, u.preferred_name FROM job_changes c JOIN jobs j ON j.id = c.job_id LEFT JOIN users u ON u.id = c.actor_id ${where(w)} ORDER BY c.at, c.id`).all(...p).filter((x) => ok(x.location_id));
      return { columns: [{ key: 'at', label: 'When', w: 1 }, { key: 'number', label: 'Job', w: 0.7 }, { key: 'date', label: 'Job date', w: 0.7 }, { key: 'kind', label: 'Change', w: 0.8 }, { key: 'by', label: 'By', w: 1 }, { key: 'detail', label: 'Detail', w: 3 }],
        rows: rows.map((x) => ({ at: fmtDateTime(x.at), number: x.number, date: fmtDate(x.job_date), kind: x.kind, by: who(x) || 'System', detail: x.detail || '' })) };
    },
  },
  // ---------------- Incidents ----------------
  {
    key: 'incident-register', group: 'Incidents', title: 'Incident Register', perm: INC, period: 'date of incident',
    description: 'Submitted incident reports. Filter by category for accident histories, customer damage, customer complaints or near misses.', filters: ['inccategory', 'incstatus', 'location', 'vehicle', 'job', 'from', 'to'],
    run({ db, f, user }) {
      const ok = locOk(db, user); const { w, p } = range(f, 'i.occurred_at'); w.push("i.status <> 'Draft'");
      for (const [k, col] of [['inccategory', 'i.category'], ['incstatus', 'i.status'], ['location', 'i.location_id'], ['vehicle', 'i.vehicle_id'], ['job', 'i.job_id']]) if (f[k]) { w.push(`${col} = ?`); p.push(f[k]); }
      const rows = db.prepare(`SELECT i.*, u.legal_name, u.preferred_name, u.employee_number, l.name location_name, v.unit_number, j.number job_number FROM incidents i JOIN users u ON u.id = i.user_id LEFT JOIN locations l ON l.id = i.location_id
        LEFT JOIN vehicles v ON v.id = i.vehicle_id LEFT JOIN jobs j ON j.id = i.job_id ${where(w)} ORDER BY i.occurred_at, i.id`).all(...p).filter((i) => ok(i.location_id));
      return { columns: [{ key: 'number', label: 'Report', w: 0.7 }, { key: 'occurred', label: 'When', w: 1 }, { key: 'category', label: 'Category', w: 1.1 }, { key: 'location', label: 'Location', w: 1.1 }, { key: 'job', label: 'Job', w: 0.7 },
        { key: 'vehicle', label: 'Vehicle', w: 0.5 }, { key: 'reporter', label: 'Reported by', w: 1.1 }, { key: 'description', label: 'What happened', w: 2.4 }, { key: 'severity', label: 'Severity', w: 0.6 }, { key: 'status', label: 'Status', w: 0.8 }, { key: 'claim', label: 'Claim ref', w: 0.6 }],
      rows: rows.map((i) => ({ number: i.number, occurred: fmtDateTime(i.occurred_at), category: i.category, location: [i.location_name, i.place].filter(Boolean).join(' · '), job: i.job_number || i.job_ref || '', vehicle: i.unit_number ? `Unit ${i.unit_number}` : '',
        reporter: emp(i), description: i.description || '', severity: i.severity || '', status: i.status, claim: i.claim_ref || '' })),
      summary: [['Reports', rows.length], ['Open', rows.filter((i) => ['Submitted', 'Under Investigation'].includes(i.status)).length]] };
    },
  },
  {
    key: 'vehicle-accidents', group: 'Incidents', title: 'Vehicle Accident & Damage Register', perm: [INC, 'fleet.manage'], period: 'date of incident',
    description: 'Vehicle accidents and vehicle damage, by vehicle.', filters: ['vehicle', 'location', 'from', 'to'],
    run({ db, f, user }) {
      const ok = locOk(db, user); const { w, p } = range(f, 'i.occurred_at'); w.push("i.status <> 'Draft'", "i.category IN ('Vehicle accident','Vehicle damage')");
      if (f.vehicle) { w.push('i.vehicle_id = ?'); p.push(f.vehicle); } if (f.location) { w.push('i.location_id = ?'); p.push(f.location); }
      const rows = db.prepare(`SELECT i.*, v.unit_number, v.vin, u.legal_name, u.preferred_name FROM incidents i LEFT JOIN vehicles v ON v.id = i.vehicle_id JOIN users u ON u.id = i.user_id ${where(w)} ORDER BY i.occurred_at`).all(...p).filter((i) => ok(i.location_id));
      const injured = (i) => /injur/i.test(`${i.description} ${i.immediate_actions}`) || !!i.injury_details;
      return { columns: [{ key: 'occurred', label: 'Date', w: 1 }, { key: 'vehicle', label: 'Vehicle', w: 0.8 }, { key: 'category', label: 'Type', w: 0.8 }, { key: 'number', label: 'Report', w: 0.7 }, { key: 'place', label: 'Where', w: 1.2 },
        { key: 'injuries', label: 'Injury noted', w: 0.5 }, { key: 'description', label: 'Description', w: 2.2 }, { key: 'regulatory', label: 'Regulatory reporting', w: 0.9 }, { key: 'claim', label: 'Claim ref', w: 0.6 }, { key: 'status', label: 'Status', w: 0.7 }],
      rows: rows.map((i) => ({ occurred: fmtDateTime(i.occurred_at), vehicle: i.unit_number ? `Unit ${i.unit_number}` : 'Not recorded', category: i.category, number: i.number, place: i.place || '', injuries: injured(i) ? 'Yes' : '',
        description: i.description || '', regulatory: i.regulatory_status || 'Not yet reviewed', claim: i.claim_ref || '', status: i.status })) };
    },
  },
  {
    key: 'incident-investigations', group: 'Incidents', title: 'Investigations & Corrective Actions', perm: INC, period: 'date of incident',
    description: 'Investigator, severity, findings, corrective actions, follow-up and resolution for each incident.', filters: ['inccategory', 'incstatus', 'location', 'from', 'to'],
    run({ db, f, user }) {
      const ok = locOk(db, user); const { w, p } = range(f, 'i.occurred_at'); w.push("i.status <> 'Draft'");
      if (f.inccategory) { w.push('i.category = ?'); p.push(f.inccategory); } if (f.incstatus) { w.push('i.status = ?'); p.push(f.incstatus); } if (f.location) { w.push('i.location_id = ?'); p.push(f.location); }
      const rows = db.prepare(`SELECT i.*, iv.legal_name iv_legal_name, iv.preferred_name iv_preferred_name, fo.legal_name fo_legal_name, fo.preferred_name fo_preferred_name FROM incidents i
        LEFT JOIN users iv ON iv.id = i.investigator_id LEFT JOIN users fo ON fo.id = i.followup_owner_id ${where(w)} ORDER BY i.occurred_at`).all(...p).filter((i) => ok(i.location_id));
      return { columns: [{ key: 'number', label: 'Report', w: 0.7 }, { key: 'category', label: 'Category', w: 1 }, { key: 'severity', label: 'Severity', w: 0.6 }, { key: 'investigator', label: 'Investigator', w: 1 }, { key: 'findings', label: 'Findings', w: 2 },
        { key: 'corrective', label: 'Corrective actions', w: 2 }, { key: 'followup', label: 'Follow-up', w: 1.3 }, { key: 'resolution', label: 'Resolved', w: 0.7 }, { key: 'regulatory', label: 'Regulatory', w: 0.8 }, { key: 'status', label: 'Status', w: 0.7 }],
      rows: rows.map((i) => ({ number: i.number, category: i.category, severity: i.severity || '', investigator: who(i, 'iv_'), findings: i.findings || '', corrective: i.corrective_actions || '', followup: [who(i, 'fo_'), i.followup_notes].filter(Boolean).join(': '),
        resolution: fmtDate(i.resolution_date), regulatory: i.regulatory_status || '', status: i.status })) };
    },
  },
  {
    key: 'incident-summary', group: 'Incidents', title: 'Safety & Incident Summary', perm: INC, period: 'date of incident',
    description: 'Counts by category and status for a period, including near misses and safety concerns.', filters: ['location', 'from', 'to'],
    run({ db, f, user }) {
      const ok = locOk(db, user); const { w, p } = range(f, 'i.occurred_at'); w.push("i.status <> 'Draft'");
      if (f.location) { w.push('i.location_id = ?'); p.push(f.location); }
      const rows = db.prepare(`SELECT i.category, i.status, i.severity, i.location_id FROM incidents i ${where(w)}`).all(...p).filter((i) => ok(i.location_id));
      const cats = require('../routes/incidents').CATEGORIES;
      return { columns: [{ key: 'category', label: 'Category', w: 1.6 }, { key: 'total', label: 'Total', w: 0.5 }, { key: 'open', label: 'Open', w: 0.5 }, { key: 'resolved', label: 'Resolved / closed', w: 0.7 }, { key: 'serious', label: 'Serious or critical', w: 0.7 }],
        rows: cats.map((c) => { const x = rows.filter((i) => i.category === c); return { category: c, total: x.length, open: x.filter((i) => ['Submitted', 'Under Investigation'].includes(i.status)).length, resolved: x.filter((i) => ['Resolved', 'Closed'].includes(i.status)).length, serious: x.filter((i) => ['Serious', 'Critical'].includes(i.severity)).length }; }),
        summary: [['Total incidents', rows.length]] };
    },
  },
  {
    key: 'incident-report', group: 'Incidents', title: 'Individual Incident Report', perm: INC,
    description: 'One incident report as submitted, with corrections and investigation. Injury details appear only for people with the medical permission.', filters: ['incident'],
    run({ db, f, user }) {
      if (!f.incident) return { columns: [{ key: 'field', label: 'Field', w: 1 }, { key: 'value', label: 'Value', w: 3 }], rows: [], summary: [['Note', 'Choose an incident (open it from the incident page).']] };
      const I = require('../routes/incidents');
      const i = db.prepare(`SELECT i.*, u.legal_name, u.preferred_name, u.employee_number, l.name location_name, v.unit_number, j.number job_number, iv.legal_name iv_legal_name, iv.preferred_name iv_preferred_name, fo.legal_name fo_legal_name, fo.preferred_name fo_preferred_name
        FROM incidents i JOIN users u ON u.id = i.user_id LEFT JOIN locations l ON l.id = i.location_id LEFT JOIN vehicles v ON v.id = i.vehicle_id LEFT JOIN jobs j ON j.id = i.job_id LEFT JOIN users iv ON iv.id = i.investigator_id LEFT JOIN users fo ON fo.id = i.followup_owner_id
        WHERE i.id = ? AND i.status <> 'Draft'`).get(f.incident);
      if (!i || !locOk(db, user)(i.location_id)) return { columns: [{ key: 'field', label: 'Field', w: 1 }, { key: 'value', label: 'Value', w: 3 }], rows: [] };
      const med = user.permissions.has('incidents.medical');
      const rows = [['Report number', i.number], ['Category', i.category], ['Status', i.status], ['Reported by', emp(i)], ['Submitted', fmtDateTime(i.submitted_at)], ['Date and time of incident', fmtDateTime(i.occurred_at)],
        ['Job', i.job_number || ''], ['Job reference', i.job_ref || ''], ['Location', [i.location_name, i.place].filter(Boolean).join(' · ')], ['Vehicle', i.unit_number ? `Unit ${i.unit_number}` : ''],
        ['Employees involved', I.people(db, i.id).map((x) => emp(x)).join(', ')], ['What happened (original)', i.description || ''], ['Immediate actions (original)', i.immediate_actions || ''], ['Witnesses (original)', i.witnesses || ''],
        ['Management notified (original)', i.mgmt_notified || ''], ['Follow-up needed (original)', i.followup_needed || ''], ['Injury details (original)', i.injury_details ? (med ? i.injury_details : 'RESTRICTED: not included') : ''],
        ...I.corrections(db, i.id).filter((c) => med || !c.restricted).map((c) => [`Correction ${fmtDateTime(c.at)} by ${who(c)}`, `${(I.CORRECTABLE.find(([k]) => k === c.field) || [, c.field])[1]}: ${c.after} (was: ${c.before || 'blank'}; reason: ${c.comment})`]),
        ['Investigator', who(i, 'iv_')], ['Severity', i.severity || ''], ['Findings', i.findings || ''], ['Corrective actions', i.corrective_actions || ''], ['Insurance claim reference', i.claim_ref || ''],
        ['Follow-up responsibility', [who(i, 'fo_'), i.followup_notes].filter(Boolean).join(': ')], ['Resolution date', fmtDate(i.resolution_date)], ['Regulatory reporting', i.regulatory_status || ''],
        ['Note', 'Crew Central does not assign fault, determine legal liability or initiate disciplinary action.']].filter(([, v]) => v !== '').map(([field, value]) => ({ field, value: String(value) }));
      return { columns: [{ key: 'field', label: 'Field', w: 1.2 }, { key: 'value', label: 'Value', w: 3.5 }], rows };
    },
  },
  {
    key: 'incident-history', group: 'Incidents', title: 'Incident Corrections & Investigation History', perm: INC, period: 'date of action',
    description: 'Every correction, status change, investigation update, note and file added, from the permanent history.', filters: ['incident', 'from', 'to'],
    run({ db, f, user }) {
      const ok = locOk(db, user); const med = user.permissions.has('incidents.medical'); const { w, p } = range(f, 'e.at'); w.push("i.status <> 'Draft'");
      if (f.incident) { w.push('e.incident_id = ?'); p.push(f.incident); }
      const rows = db.prepare(`SELECT e.*, i.number, i.location_id, u.legal_name, u.preferred_name FROM incident_events e JOIN incidents i ON i.id = e.incident_id LEFT JOIN users u ON u.id = e.actor_id ${where(w)} ORDER BY e.at, e.id`).all(...p)
        .filter((e) => ok(e.location_id) && (med || !e.restricted));
      return { columns: [{ key: 'at', label: 'When', w: 1 }, { key: 'number', label: 'Report', w: 0.7 }, { key: 'kind', label: 'Action', w: 0.8 }, { key: 'by', label: 'By', w: 1 }, { key: 'field', label: 'Field', w: 0.9 }, { key: 'before', label: 'Before', w: 1.3 }, { key: 'after', label: 'After', w: 1.3 }, { key: 'comment', label: 'Reason / note', w: 1.3 }],
        rows: rows.map((e) => ({ at: fmtDateTime(e.at), number: e.number, kind: e.kind, by: who(e) || 'System', field: e.field || '', before: e.before || '', after: e.after || '', comment: e.comment || '' })) };
    },
  },
  // ---------------- Scope changes ----------------
  {
    key: 'scope-changes', group: 'Scope Changes', title: 'Scope Change Report', perm: SCOPE, period: 'date identified',
    description: 'Scope changes with original and revised estimate references, management notification, approval, customer authorization and resumption times.', filters: ['scope', 'job', 'scopestatus', 'from', 'to'],
    run({ db, f, user }) {
      const S = require('../routes/scope'); const { w, p } = range(f, 's.identified_at');
      if (f.scope) { w.push('s.id = ?'); p.push(f.scope); } if (f.job) { w.push('s.job_id = ?'); p.push(f.job); } if (f.scopestatus) { w.push('s.status = ?'); p.push(f.scopestatus); }
      const rows = db.prepare(`SELECT s.*, j.number job_number, j.location_id, u.legal_name, u.preferred_name, ap.legal_name ap_legal_name, ap.preferred_name ap_preferred_name FROM scope_changes s LEFT JOIN jobs j ON j.id = s.job_id JOIN users u ON u.id = s.reported_by
        LEFT JOIN users ap ON ap.id = s.approver_id ${where(w)} ORDER BY s.identified_at`).all(...p).filter((s) => S.canManage({ user, app: { locals: { db } } }, s));
      return { columns: [{ key: 'number', label: 'Report', w: 0.6 }, { key: 'job', label: 'Job', w: 0.8 }, { key: 'customer', label: 'Customer', w: 0.9 }, { key: 'reasons', label: 'What changed', w: 1.4 }, { key: 'description', label: 'Description', w: 1.8 },
        { key: 'original', label: 'Original estimate', w: 1 }, { key: 'revised', label: 'Revised estimate', w: 1 }, { key: 'projected', label: 'Projected %', w: 0.5 }, { key: 'identified', label: 'Identified', w: 0.9 }, { key: 'notified', label: 'Mgmt notified', w: 0.9 },
        { key: 'approved', label: 'Mgmt approval', w: 1.1 }, { key: 'customer_auth', label: 'Customer authorization', w: 1.1 }, { key: 'resumed', label: 'Work resumed', w: 0.9 }, { key: 'status', label: 'Status', w: 0.9 }],
      rows: rows.map((s) => ({ number: s.number, job: s.job_number || s.job_ref || '', customer: s.customer_name || '', reasons: JSON.parse(s.reasons_json).join(', '), description: s.description,
        original: [s.original_estimate_ref, s.estimate_type, s.original_est_hours ? `${s.original_est_hours} h` : '', money(s.original_est_cents)].filter(Boolean).join(' · '), revised: [s.revised_estimate_ref, money(s.revised_est_cents)].filter(Boolean).join(' · '),
        projected: s.projected_pct ?? '', identified: fmtDateTime(s.identified_at), notified: fmtDateTime(s.notified_at), approved: s.approved_at ? `${fmtDateTime(s.approved_at)} · ${who(s, 'ap_')}` : '',
        customer_auth: s.customer_auth_at ? `${fmtDateTime(s.customer_auth_at)} · ${s.customer_auth_method || ''}` : '', resumed: fmtDateTime(s.resumed_at), status: s.status })) };
    },
  },
  {
    key: 'scope-outstanding', group: 'Scope Changes', title: 'Outstanding Scope Change Authorizations', perm: SCOPE,
    description: 'Scope changes not yet authorized or resolved, oldest first, with how long they have been waiting.', filters: ['job'],
    run({ db, f, user }) {
      const S = require('../routes/scope');
      const rows = db.prepare(`SELECT s.*, j.number job_number, j.location_id FROM scope_changes s LEFT JOIN jobs j ON j.id = s.job_id WHERE s.status IN (${S.OPEN.map(() => '?').join(',')}) ${f.job ? 'AND s.job_id = ?' : ''} ORDER BY s.identified_at`)
        .all(...S.OPEN, ...(f.job ? [f.job] : [])).filter((s) => S.canManage({ user, app: { locals: { db } } }, s));
      const now = Date.now();
      return { columns: [{ key: 'number', label: 'Report', w: 0.7 }, { key: 'job', label: 'Job', w: 0.8 }, { key: 'customer', label: 'Customer', w: 1 }, { key: 'identified', label: 'Identified', w: 1 }, { key: 'waiting', label: 'Waiting', w: 0.6 }, { key: 'alert', label: 'Threshold alert', w: 1.4 }, { key: 'status', label: 'Status', w: 1.2 }],
        rows: rows.map((s) => ({ number: s.number, job: s.job_number || s.job_ref || '', customer: s.customer_name || '', identified: fmtDateTime(s.identified_at), waiting: `${Math.round((now - Date.parse(s.identified_at)) / 36e5)} h`, alert: s.alert || '', status: s.status })) };
    },
  },
  {
    key: 'scope-missing-estimates', group: 'Scope Changes', title: 'Missing Revised Estimate Documentation', perm: SCOPE,
    description: 'Scope changes where a revised estimate was required but no revised estimate reference or signed estimate is on file.', filters: [],
    run({ db, user }) {
      const S = require('../routes/scope');
      const rows = db.prepare(`SELECT s.*, j.number job_number, j.location_id FROM scope_changes s LEFT JOIN jobs j ON j.id = s.job_id
        WHERE s.revised_estimate_ref IS NULL AND EXISTS (SELECT 1 FROM scope_events e WHERE e.scope_id = s.id AND e.to_status IN ('Revised Estimate Required','Awaiting Customer Authorization'))
          AND NOT EXISTS (SELECT 1 FROM files f JOIN file_labels l ON l.file_id = f.id WHERE f.entity_type = 'scope_change' AND f.entity_id = s.id AND l.label IN ('Signed revised estimate','Customer authorization') AND f.archived_at IS NULL)
        ORDER BY s.identified_at`).all().filter((s) => S.canManage({ user, app: { locals: { db } } }, s));
      return { columns: [{ key: 'number', label: 'Report', w: 0.7 }, { key: 'job', label: 'Job', w: 0.8 }, { key: 'customer', label: 'Customer', w: 1 }, { key: 'identified', label: 'Identified', w: 1 }, { key: 'status', label: 'Status', w: 1.2 }, { key: 'missing', label: 'Missing', w: 1.6 }],
        rows: rows.map((s) => ({ number: s.number, job: s.job_number || s.job_ref || '', customer: s.customer_name || '', identified: fmtDateTime(s.identified_at), status: s.status, missing: 'Revised estimate reference or signed revised estimate' })) };
    },
  },
  {
    key: 'scope-timeline', group: 'Scope Changes', title: 'Scope Change Sequence of Events & Threshold Alerts', perm: SCOPE, period: 'date of event',
    description: 'The documented sequence: identified, management notified, review, approval, customer authorization, work resumed, plus every estimate threshold alert.', filters: ['scope', 'job', 'alertsonly', 'from', 'to'],
    run({ db, f, user }) {
      const S = require('../routes/scope'); const { w, p } = range(f, 'e.at');
      if (f.scope) { w.push('e.scope_id = ?'); p.push(f.scope); } if (f.job) { w.push('s.job_id = ?'); p.push(f.job); } if (f.alertsonly === 'yes') w.push("e.kind = 'threshold alert'");
      const rows = db.prepare(`SELECT e.*, s.number, s.job_id, s.reported_by, j.number job_number, j.location_id, u.legal_name, u.preferred_name FROM scope_events e JOIN scope_changes s ON s.id = e.scope_id LEFT JOIN jobs j ON j.id = s.job_id
        LEFT JOIN users u ON u.id = e.actor_id ${where(w)} ORDER BY e.at, e.id`).all(...p).filter((e) => S.canManage({ user, app: { locals: { db } } }, e));
      return { columns: [{ key: 'at', label: 'When', w: 1 }, { key: 'number', label: 'Report', w: 0.6 }, { key: 'job', label: 'Job', w: 0.7 }, { key: 'kind', label: 'Event', w: 1 }, { key: 'status', label: 'Status', w: 1.4 }, { key: 'by', label: 'By', w: 1 }, { key: 'comment', label: 'Detail', w: 2.2 }],
        rows: rows.map((e) => ({ at: fmtDateTime(e.at), number: e.number, job: e.job_number || '', kind: e.kind, status: e.to_status && e.to_status !== e.from_status ? `${e.from_status ? `${e.from_status} → ` : ''}${e.to_status}` : '', by: who(e) || 'System', comment: e.comment || '' })) };
    },
  },
];

const FILTERS = {
  job: { label: 'Job', type: 'job' },
  incident: { label: 'Incident', type: 'incident' },
  scope: { label: 'Scope change', type: 'scope' },
  leavecat: { label: 'Leave type', type: 'select', options: ['Vacation', 'Sick leave', 'Personal time', 'Family emergency', 'Medical appointment', 'Bereavement', 'Unpaid time off', 'Other approved leave'].map((x) => [x, x]) },
  timeoffstatus: { label: 'Request status', type: 'select', options: ['Submitted', 'Awaiting Information', 'Approved', 'Denied', 'Cancelled'].map((x) => [x, x]) },
  includepending: { label: 'Include pending requests', type: 'select', options: [['yes', 'Yes']] },
  jobrole: { label: 'Role', type: 'select', options: [['lead', 'Crew lead'], ['driver', 'Driver'], ['crew', 'Crew member']] },
  ackstate: { label: 'Acknowledged', type: 'select', options: [['yes', 'Acknowledged'], ['no', 'Not acknowledged']] },
  inccategory: { label: 'Incident category', type: 'select', options: ['Customer property damage', 'Household goods damage', 'Building damage', 'Vehicle damage', 'Equipment damage', 'Employee injury', 'Customer injury', 'Vehicle accident', 'Near miss', 'Safety concern', 'Customer complaint', 'Missing property', 'Other operational incident'].map((x) => [x, x]) },
  incstatus: { label: 'Incident status', type: 'select', options: ['Submitted', 'Under Investigation', 'Resolved', 'Closed'].map((x) => [x, x]) },
  scopestatus: { label: 'Scope change status', type: 'select', options: ['Scope Change Identified', 'Management Notified', 'Awaiting Review', 'Revised Estimate Required', 'Awaiting Customer Authorization', 'Authorized to Proceed', 'Resolved'].map((x) => [x, x]) },
  alertsonly: { label: 'Threshold alerts only', type: 'select', options: [['yes', 'Yes']] },
};

module.exports = { REPORTS, FILTERS };
