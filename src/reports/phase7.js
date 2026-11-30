'use strict';
// Phase 7 reports: Help Us Get Better, Emergency Center, disciplinary records and the consolidated employee activity report.
const { fmtDate, fmtDateTime, pacificDayStartUtc, pacificDayEndUtc, displayName } = require('../util');

const FB = ['feedback.manage', 'feedback.sensitive'];
const EM = ['emergency.manage', 'emergency.approve'];
const where = (w) => (w.length ? `WHERE ${w.join(' AND ')}` : '');
function range(f, col) { const w = []; const p = []; if (f.from) { w.push(`${col} >= ?`); p.push(pacificDayStartUtc(f.from)); } if (f.to) { w.push(`${col} < ?`); p.push(pacificDayEndUtc(f.to)); } return { w, p }; }
const who = (r, pre = '') => (r[`${pre}legal_name`] ? displayName({ legal_name: r[`${pre}legal_name`], preferred_name: r[`${pre}preferred_name`] }) : '');

// Identity rules for feedback exports: anonymous is never shown; confidential names only to designated management.
function fromLabel(x, user) {
  if (x.privacy === 'anonymous') return 'Anonymous';
  if (x.privacy === 'confidential' && !user.permissions.has('feedback.sensitive')) return 'Confidential';
  return `${who(x, 's_')}${x.s_employee_number ? ` [${x.s_employee_number}]` : ''}${x.privacy === 'confidential' ? ' (confidential)' : ''}`;
}
function feedbackRows(db, f, user, extra = '', pathway = 'standard') {
  const { w, p } = range(f, 'x.created_at');
  w.push('x.pathway = ?'); p.push(pathway);
  if (f.location) { w.push('x.location_id = ?'); p.push(f.location); }
  if (f.fbstatus === 'open') w.push("x.status <> 'Closed'"); else if (f.fbstatus) { w.push('x.status = ?'); p.push(f.fbstatus); }
  if (extra) w.push(extra);
  return db.prepare(`SELECT x.*, s.legal_name s_legal_name, s.preferred_name s_preferred_name, s.employee_number s_employee_number, a.legal_name a_legal_name, a.preferred_name a_preferred_name, l.name location_name,
    (SELECT COUNT(*) FROM feedback_events e WHERE e.item_id = x.id AND e.kind IN ('response','info_request','implementation','recognized')) responses,
    (SELECT group_concat(number, ', ') FROM corrective_actions c WHERE c.source_ref = 'feedback:' || x.id) cas
    FROM feedback_items x LEFT JOIN users s ON s.id = x.submitter_id LEFT JOIN users a ON a.id = x.assigned_to LEFT JOIN locations l ON l.id = x.location_id ${where(w)} ORDER BY x.id`).all(...p);
}
const FB_COLS = [{ key: 'number', label: 'ID', w: 0.5 }, { key: 'at', label: 'Received', w: 0.7 }, { key: 'category', label: 'Category', w: 1 }, { key: 'title', label: 'Title', w: 1.4 }, { key: 'description', label: 'Description', w: 2.4 },
  { key: 'solution', label: 'Proposed solution', w: 1.4 }, { key: 'from', label: 'From', w: 1 }, { key: 'loc', label: 'Location', w: 0.8 }, { key: 'assigned', label: 'Follow-up', w: 0.9 }, { key: 'status', label: 'Status', w: 0.8 }, { key: 'responses', label: 'Responses', w: 0.4 }, { key: 'ca', label: 'Corrective actions', w: 0.7 }];
const fbRow = (x, user) => ({ number: x.number, at: fmtDate(x.created_at), category: x.category, title: x.title, description: x.description, solution: x.proposed_solution || '', from: fromLabel(x, user), loc: x.location_name || '', assigned: who(x, 'a_'), status: x.status, responses: x.responses, ca: x.cas || '' });
const fbSummary = (rows) => [['Submissions', rows.length], ['Open', rows.filter((x) => x.status !== 'Closed').length], ['Implemented', rows.filter((x) => x.status === 'Implemented').length], ['Anonymous', rows.filter((x) => x.privacy === 'anonymous').length], ['Note', 'Employee feedback is never used for automated discipline']];

const REPORTS = [
  // ---------------- Employee feedback ----------------
  { key: 'feedback-suggestions', group: 'Employee Feedback', title: 'Employee Suggestion Report', perm: FB, period: 'date received', filters: ['from', 'to', 'location', 'fbstatus'],
    description: 'Every Help Us Get Better submission (not serious concerns) with category, description, follow-up, status, responses and related corrective actions. Anonymous and confidential identities are protected.',
    run({ db, f, user }) { const rows = feedbackRows(db, f, user); return { columns: FB_COLS, rows: rows.map((x) => fbRow(x, user)), summary: fbSummary(rows) }; } },
  { key: 'feedback-safety', group: 'Employee Feedback', title: 'Safety Concern Report', perm: FB, period: 'date received', filters: ['from', 'to', 'location', 'fbstatus'],
    description: 'Safety concerns raised by employees and what was done about each one.',
    run({ db, f, user }) { const rows = feedbackRows(db, f, user, "x.category = 'Safety concern'"); return { columns: FB_COLS, rows: rows.map((x) => fbRow(x, user)), summary: fbSummary(rows) }; } },
  { key: 'feedback-compliance', group: 'Employee Feedback', title: 'Compliance Concern Report', perm: FB, period: 'date received', filters: ['from', 'to', 'location', 'fbstatus'],
    description: 'Compliance concerns raised by employees and their follow-up.',
    run({ db, f, user }) { const rows = feedbackRows(db, f, user, "x.category = 'Compliance concern'"); return { columns: FB_COLS, rows: rows.map((x) => fbRow(x, user)), summary: fbSummary(rows) }; } },
  { key: 'feedback-responses', group: 'Employee Feedback', title: 'Management Response Records', perm: FB, period: 'date of entry', filters: ['from', 'to'],
    description: 'Every status change, response, question, internal note, implementation and recognition recorded on employee submissions.',
    run({ db, f, user }) {
      const { w, p } = range(f, 'e.at');
      if (!user.permissions.has('feedback.sensitive')) w.push("x.pathway = 'standard'");
      const rows = db.prepare(`SELECT e.*, x.number, x.title, x.privacy FROM feedback_events e JOIN feedback_items x ON x.id = e.item_id ${where(w)} ORDER BY e.at, e.id`).all(...p);
      return { columns: [{ key: 'at', label: 'When', w: 0.9 }, { key: 'number', label: 'ID', w: 0.5 }, { key: 'title', label: 'Submission', w: 1.3 }, { key: 'kind', label: 'Entry', w: 0.8 }, { key: 'by', label: 'By', w: 1 }, { key: 'status', label: 'Status', w: 1 }, { key: 'shared', label: 'Shared with employee', w: 0.5 }, { key: 'body', label: 'Text', w: 2.6 }],
        rows: rows.map((e) => ({ at: fmtDateTime(e.at), number: e.number, title: e.title, kind: e.kind.replace(/_/g, ' '), by: e.kind === 'submitter_reply' || e.kind === 'submitted' ? (e.privacy === 'identified' ? 'Employee' : `${e.privacy === 'anonymous' ? 'Anonymous' : 'Confidential'} submitter`) : e.actor_label || '', status: e.to_status && e.to_status !== e.from_status ? `${e.from_status ? `${e.from_status} → ` : ''}${e.to_status}` : '', shared: e.shared ? 'Yes' : 'No', body: e.body || '' })) };
    } },
  { key: 'feedback-implementation', group: 'Employee Feedback', title: 'Implementation and Recognition Report', perm: FB, period: 'date received', filters: ['from', 'to'],
    description: 'Suggestions that were approved, planned or implemented, with what was done and any recognition given.',
    run({ db, f, user }) {
      const rows = feedbackRows(db, f, user, "x.status IN ('Approved','Planned','Implemented') OR x.recognized_at IS NOT NULL");
      return { columns: [{ key: 'number', label: 'ID', w: 0.5 }, { key: 'title', label: 'Suggestion', w: 1.6 }, { key: 'category', label: 'Category', w: 1 }, { key: 'from', label: 'From', w: 1 }, { key: 'status', label: 'Status', w: 0.7 }, { key: 'impl', label: 'Implementation', w: 2 }, { key: 'recog', label: 'Recognition', w: 1.6 }],
        rows: rows.map((x) => ({ number: x.number, title: x.title, category: x.category, from: fromLabel(x, user), status: x.status, impl: x.implemented_at ? `${fmtDate(x.implemented_at)}: ${x.implementation_note}` : '', recog: x.recognized_at ? `${fmtDate(x.recognized_at)}: ${x.recognition_note}` : '' })) };
    } },
  { key: 'serious-concerns', group: 'Employee Feedback', title: 'Serious Workplace Concerns (Restricted)', perm: 'feedback.sensitive', period: 'date received', filters: ['from', 'to', 'fbstatus'],
    description: 'Restricted: serious workplace concerns submitted through the confidential pathway, with follow-up and status.',
    run({ db, f, user }) { const rows = feedbackRows(db, f, user, '', 'serious'); return { columns: FB_COLS.filter((c) => c.key !== 'solution'), rows: rows.map((x) => fbRow(x, user)), summary: [...fbSummary(rows), ['Confidentiality', 'Restricted report. Share only with people who need to know.']] }; } },

  // ---------------- Emergency ----------------
  { key: 'emergency-procedure-manual', group: 'Emergency', title: 'Emergency Procedure Manual', perm: EM, filters: [],
    description: 'Every published emergency procedure guide, current approved version, as one printable manual.',
    run({ db }) {
      const rows = db.prepare(`SELECT p.number, p.title, v.version, v.body, v.approved_at, u.legal_name, u.preferred_name FROM emergency_procedures p JOIN emergency_procedure_versions v ON v.procedure_id = p.id AND v.version = p.current_version
        JOIN users u ON u.id = v.approved_by WHERE p.status = 'published' ORDER BY p.sort, p.title`).all();
      return { columns: [{ key: 'title', label: 'Procedure', w: 1 }, { key: 'body', label: 'Instructions', w: 4.5 }, { key: 'approved', label: 'Version and approval', w: 1 }],
        rows: rows.map((x) => ({ title: `${x.number} ${x.title}`, body: x.body.replace(/^##\s+/gm, ''), approved: `v${x.version}, ${fmtDate(x.approved_at)} by ${who(x)}` })),
        summary: [['Published procedures', rows.length], ['First step', 'If there is an immediate threat to life, health or safety, contact emergency services first.']] };
    } },
  { key: 'emergency-procedure-versions', group: 'Emergency', title: 'Emergency Procedure Version History', perm: EM, period: 'date approved', filters: ['from', 'to'],
    description: 'Every published version of every emergency procedure, with the full text, approver and change note.',
    run({ db, f }) {
      const { w, p } = range(f, 'v.approved_at');
      const rows = db.prepare(`SELECT v.*, p.number, u.legal_name, u.preferred_name FROM emergency_procedure_versions v JOIN emergency_procedures p ON p.id = v.procedure_id JOIN users u ON u.id = v.approved_by ${where(w)} ORDER BY p.sort, v.version`).all(...p);
      return { columns: [{ key: 'proc', label: 'Procedure', w: 1 }, { key: 'version', label: 'Ver.', w: 0.3 }, { key: 'approved', label: 'Approved', w: 1 }, { key: 'note', label: 'What changed', w: 1 }, { key: 'body', label: 'Text', w: 4 }],
        rows: rows.map((v) => ({ proc: `${v.number} ${v.title}`, version: v.version, approved: `${fmtDateTime(v.approved_at)} by ${who(v)}`, note: v.change_note || '', body: v.body })) };
    } },
  { key: 'emergency-procedure-acks', group: 'Emergency', title: 'Emergency Procedure Acknowledgments', perm: EM, filters: ['location'],
    description: 'For every published procedure that requires acknowledgment: which active employees have and have not acknowledged the current version.',
    run({ db, f }) {
      const ops = require('../ops');
      const procs = db.prepare("SELECT * FROM emergency_procedures WHERE status = 'published' AND requires_ack = 1 ORDER BY sort, title").all();
      const users = db.prepare("SELECT id, legal_name, preferred_name, employee_number FROM users WHERE status = 'active' ORDER BY legal_name").all().filter((u) => !f.location || ops.userLocs(db, u.id).includes(f.location));
      const rows = [];
      for (const p of procs) for (const u of users) {
        const k = db.prepare('SELECT acknowledged_at FROM emergency_procedure_acks WHERE procedure_id = ? AND user_id = ? AND version = ?').get(p.id, u.id, p.current_version);
        rows.push({ proc: p.title, version: p.current_version, emp: `${displayName(u)} [${u.employee_number}]`, status: k ? 'Acknowledged' : 'Outstanding', at: k ? fmtDateTime(k.acknowledged_at) : '' });
      }
      return { columns: [{ key: 'proc', label: 'Procedure', w: 1.3 }, { key: 'version', label: 'Ver.', w: 0.3 }, { key: 'emp', label: 'Employee', w: 1.3 }, { key: 'status', label: 'Status', w: 0.7 }, { key: 'at', label: 'Acknowledged', w: 0.9 }], rows,
        summary: [['Acknowledged', rows.filter((x) => x.status === 'Acknowledged').length], ['Outstanding', rows.filter((x) => x.status === 'Outstanding').length]] };
    } },
  { key: 'emergency-contacts', group: 'Emergency', title: 'Emergency Contact List', perm: EM, filters: [],
    description: 'Company emergency contacts as employees see them, including archived contacts.',
    run({ db }) {
      const rows = db.prepare('SELECT c.*, l.name location_name, u.legal_name, u.preferred_name FROM emergency_contacts c LEFT JOIN locations l ON l.id = c.location_id LEFT JOIN users u ON u.id = c.updated_by ORDER BY c.status, c.sort, c.name').all();
      return { columns: [{ key: 'name', label: 'Name', w: 1.2 }, { key: 'category', label: 'Category', w: 1 }, { key: 'phone', label: 'Phone', w: 1 }, { key: 'notes', label: 'Notes', w: 1.6 }, { key: 'loc', label: 'Shown to', w: 0.8 }, { key: 'status', label: 'Status', w: 0.5 }, { key: 'updated', label: 'Last changed', w: 1 }],
        rows: rows.map((c) => ({ name: c.name, category: c.category, phone: [c.phone, c.alt_phone].filter(Boolean).join(' / '), notes: c.notes || '', loc: c.location_name || 'All locations', status: c.status, updated: `${fmtDate(c.updated_at)}${who(c) ? ` by ${who(c)}` : ''}` })) };
    } },
  { key: 'emergency-events', group: 'Emergency', title: 'Emergency Response Records', perm: EM, period: 'date started', filters: ['from', 'to'],
    description: 'Every safety check-in and drill: who started it, who it covered, the responses and how it ended.',
    run({ db, f }) {
      const E = require('../routes/emergency');
      const { w, p } = range(f, 'e.started_at');
      const rows = db.prepare(`SELECT e.*, l.name location_name, u.legal_name, u.preferred_name, x.legal_name x_legal_name, x.preferred_name x_preferred_name FROM emergency_events e LEFT JOIN locations l ON l.id = e.location_id
        JOIN users u ON u.id = e.started_by LEFT JOIN users x ON x.id = e.ended_by ${where(w)} ORDER BY e.id`).all(...p);
      return { columns: [{ key: 'number', label: 'ID', w: 0.5 }, { key: 'title', label: 'Event', w: 1.5 }, { key: 'scope', label: 'Covered', w: 0.8 }, { key: 'started', label: 'Started', w: 1.1 }, { key: 'counts', label: 'Responses', w: 1.6 }, { key: 'ended', label: 'Ended', w: 1.6 }],
        rows: rows.map((e) => { const people = E.affected(db, e); const st = people.map((u) => E.latestStatus(db, e.id, u.id)); const n = (k) => st.filter((x) => (k ? x && x.status === k : !x)).length;
          return { number: e.number, title: `${e.is_drill ? '[DRILL] ' : ''}${e.title}`, scope: e.location_name || 'All employees', started: `${fmtDateTime(e.started_at)} by ${who(e)}`, counts: `${n('safe')} safe; ${n('need_help')} needed help; ${n('not_affected')} not affected; ${n(null)} no answer (of ${people.length})`, ended: e.ended_at ? `${fmtDateTime(e.ended_at)} by ${who(e, 'x_')}: ${e.end_note}` : 'Still active' }; }) };
    } },
  { key: 'safety-status', group: 'Emergency', title: 'Emergency Safety Status Report', perm: EM, period: 'date reported', filters: ['from', 'to'],
    description: 'Every safety status report employees (or management on their behalf) gave during check-ins and drills.',
    run({ db, f }) {
      const E = require('../routes/emergency');
      const { w, p } = range(f, 's.reported_at');
      const rows = db.prepare(`SELECT s.*, e.number, e.title, e.is_drill, u.legal_name, u.preferred_name, u.employee_number, b.legal_name b_legal_name, b.preferred_name b_preferred_name FROM safety_status_reports s JOIN emergency_events e ON e.id = s.event_id
        JOIN users u ON u.id = s.user_id JOIN users b ON b.id = s.reported_by ${where(w)} ORDER BY s.reported_at, s.id`).all(...p);
      return { columns: [{ key: 'at', label: 'When', w: 0.9 }, { key: 'event', label: 'Event', w: 1.3 }, { key: 'emp', label: 'Employee', w: 1.1 }, { key: 'status', label: 'Status', w: 0.8 }, { key: 'note', label: 'Note', w: 1.6 }, { key: 'by', label: 'Reported by', w: 0.9 }],
        rows: rows.map((s) => ({ at: fmtDateTime(s.reported_at), event: `${s.number}${s.is_drill ? ' (drill)' : ''} ${s.title}`, emp: `${who(s)} [${s.employee_number}]`, status: E.SAFETY[s.status][0], note: s.note || '', by: s.reported_by === s.user_id ? 'Employee' : who(s, 'b_') })) };
    } },
  { key: 'emergency-training', group: 'Emergency', title: 'Emergency Training Documentation', perm: [...EM, 'training.manage'], period: 'date completed', filters: ['from', 'to'],
    description: 'Training completions for courses in the Safety program (where emergency response training lives), plus emergency procedure acknowledgments.',
    run({ db, f }) {
      const a = range(f, 't.completed_at'); const b = range(f, 'k.acknowledged_at');
      const t = db.prepare(`SELECT t.completed_at at, c.title what, t.method how, u.legal_name, u.preferred_name, u.employee_number FROM training_completions t JOIN courses c ON c.id = t.course_id AND c.program = 'Safety' JOIN users u ON u.id = t.user_id ${where(a.w)}`).all(...a.p)
        .map((x) => ({ ...x, kind: 'Safety training' }));
      const k = db.prepare(`SELECT k.acknowledged_at at, p.title || ' (v' || k.version || ')' what, 'Read and acknowledged' how, u.legal_name, u.preferred_name, u.employee_number FROM emergency_procedure_acks k JOIN emergency_procedures p ON p.id = k.procedure_id JOIN users u ON u.id = k.user_id ${where(b.w)}`).all(...b.p)
        .map((x) => ({ ...x, kind: 'Emergency procedure' }));
      const rows = [...t, ...k].sort((x, y) => x.at.localeCompare(y.at));
      return { columns: [{ key: 'at', label: 'Date', w: 0.9 }, { key: 'emp', label: 'Employee', w: 1.2 }, { key: 'kind', label: 'Type', w: 0.9 }, { key: 'what', label: 'Course or procedure', w: 1.8 }, { key: 'how', label: 'Method', w: 0.9 }],
        rows: rows.map((x) => ({ at: fmtDateTime(x.at), emp: `${who(x)} [${x.employee_number}]`, kind: x.kind, what: x.what, how: x.how })) };
    } },

  // ---------------- Personnel ----------------
  { key: 'disciplinary-records', group: 'Personnel', title: 'Disciplinary Record Register (Confidential)', perm: 'discipline.manage', period: 'date issued', filters: ['employee', 'from', 'to'],
    description: 'Confidential: every issued or withdrawn disciplinary record with acknowledgment status and the number of employee responses. Drafts are not included.',
    run({ db, f }) {
      const { w, p } = range(f, 'd.issued_at'); w.push('d.issued_at IS NOT NULL');
      if (f.employee) { w.push('d.user_id = ?'); p.push(f.employee); }
      const rows = db.prepare(`SELECT d.*, u.legal_name, u.preferred_name, u.employee_number, i.legal_name i_legal_name, i.preferred_name i_preferred_name,
        (SELECT COUNT(*) FROM disciplinary_entries e WHERE e.action_id = d.id AND e.kind = 'employee_response') responses, (SELECT COUNT(*) FROM disciplinary_entries e WHERE e.action_id = d.id AND e.kind <> 'employee_response') addenda
        FROM disciplinary_actions d JOIN users u ON u.id = d.user_id LEFT JOIN users i ON i.id = d.issued_by ${where(w)} ORDER BY d.issued_at`).all(...p);
      const S = require('../routes/discipline').STATUS;
      return { columns: [{ key: 'number', label: 'Record', w: 0.5 }, { key: 'emp', label: 'Employee', w: 1.2 }, { key: 'type', label: 'Type', w: 0.9 }, { key: 'title', label: 'Title', w: 1.5 }, { key: 'issued', label: 'Issued', w: 1.1 }, { key: 'status', label: 'Status', w: 1.2 }, { key: 'resp', label: 'Employee responses', w: 0.5 }, { key: 'add', label: 'Addenda', w: 0.4 }],
        rows: rows.map((d) => ({ number: d.number, emp: `${who(d)} [${d.employee_number}]`, type: d.action_type, title: d.title, issued: `${fmtDate(d.issued_at)} by ${who(d, 'i_')}`, status: `${S[d.status][0]}${d.ack_at ? ` ${fmtDate(d.ack_at)}` : ''}`, resp: d.responses, add: d.addenda })),
        summary: [['Records', rows.length], ['Awaiting acknowledgment', rows.filter((d) => d.status === 'issued').length], ['Confidentiality', 'Confidential personnel records. Not included in audit packages unless deliberately selected.']] };
    } },
  { key: 'employee-activity', group: 'Personnel', title: 'Consolidated Employee Activity Report', perm: ['reports.confidential', 'employees.view'], period: 'activity date', filters: ['employee', 'from', 'to'],
    description: 'One employee\'s assignments, inspections, checklists, training, acknowledgments, time off, reports filed and recognition in date order, followed by what is still outstanding.',
    run({ db, f }) {
      if (!f.employee) return { columns: [{ key: 'msg', label: 'Choose an employee', w: 1 }], rows: [], summary: [['Employee', 'Choose an employee to run this report']] };
      const uid = f.employee; const inRange = (iso) => (!f.from || iso >= pacificDayStartUtc(f.from)) && (!f.to || iso < pacificDayEndUtc(f.to));
      const inDay = (d) => (!f.from || d >= f.from) && (!f.to || d <= f.to);
      const q = (sql) => db.prepare(sql).all(uid);
      const rows = [
        ...q("SELECT j.job_date d, j.number, j.job_type, c.role, c.ack_at, j.status FROM job_crew c JOIN jobs j ON j.id = c.job_id WHERE c.user_id = ? AND c.removed_at IS NULL").filter((x) => inDay(x.d)).map((x) => ({ d: x.d, module: 'Crew schedule', activity: `Assigned as ${x.role} to ${x.job_type}`, record: x.number, status: `${x.status}${x.ack_at ? '; acknowledged' : '; not acknowledged'}` })),
        ...q("SELECT i.inspection_date d, i.number, i.kind, i.defect_count, v.unit_number FROM inspections i JOIN vehicles v ON v.id = i.vehicle_id WHERE i.user_id = ?").filter((x) => inDay(x.d)).map((x) => ({ d: x.d, module: 'Vehicle inspections', activity: `${x.kind === 'pre' ? 'Pre-trip' : 'Post-trip'} inspection, Unit ${x.unit_number}`, record: x.number, status: x.defect_count ? `${x.defect_count} defect(s)` : 'No defects' })),
        ...q('SELECT e.submitted_at at, e.number, e.discrepancy_count, v.unit_number FROM equipment_checks e JOIN vehicles v ON v.id = e.vehicle_id WHERE e.user_id = ?').filter((x) => inRange(x.at)).map((x) => ({ d: fmtDate(x.at), sort: x.at, module: 'Equipment', activity: `Equipment checklist, Unit ${x.unit_number}`, record: x.number, status: x.discrepancy_count ? `${x.discrepancy_count} discrepancy(ies)` : 'Complete' })),
        ...q('SELECT s.submitted_at at, s.number, f.title FROM form_submissions s JOIN forms f ON f.id = s.form_id WHERE s.user_id = ?').filter((x) => inRange(x.at)).map((x) => ({ d: fmtDate(x.at), sort: x.at, module: 'Forms & checklists', activity: x.title, record: x.number, status: 'Submitted' })),
        ...q('SELECT t.completed_at at, t.number, c.title, t.expires_on FROM training_completions t JOIN courses c ON c.id = t.course_id WHERE t.user_id = ?').filter((x) => inRange(x.at)).map((x) => ({ d: fmtDate(x.at), sort: x.at, module: 'Training', activity: `Completed ${x.title}`, record: x.number, status: x.expires_on ? `Valid to ${x.expires_on}` : 'Completed' })),
        ...q('SELECT k.acknowledged_at at, d.number, d.title, k.version FROM document_acks k JOIN documents d ON d.id = k.document_id WHERE k.user_id = ?').filter((x) => inRange(x.at)).map((x) => ({ d: fmtDate(x.at), sort: x.at, module: 'Documents', activity: `Acknowledged ${x.title} v${x.version}`, record: x.number, status: 'Acknowledged' })),
        ...q('SELECT k.acknowledged_at at, a.number, k.version FROM announcement_acks k JOIN announcements a ON a.id = k.announcement_id WHERE k.user_id = ?').filter((x) => inRange(x.at)).map((x) => ({ d: fmtDate(x.at), sort: x.at, module: 'Announcements', activity: `Acknowledged announcement v${x.version}`, record: x.number, status: 'Acknowledged' })),
        ...q('SELECT created_at at, number, category, start_date, end_date, status FROM timeoff_requests WHERE user_id = ?').filter((x) => inRange(x.at)).map((x) => ({ d: fmtDate(x.at), sort: x.at, module: 'Time off', activity: `${x.category} ${x.start_date} to ${x.end_date}`, record: x.number, status: x.status })),
        ...q("SELECT created_at at, number, category, status FROM incidents WHERE user_id = ? AND status <> 'Draft'").filter((x) => inRange(x.at)).map((x) => ({ d: fmtDate(x.at), sort: x.at, module: 'Incidents', activity: `Reported: ${x.category}`, record: x.number, status: x.status })),
        ...q('SELECT created_at at, number, status FROM scope_changes WHERE reported_by = ?').filter((x) => inRange(x.at)).map((x) => ({ d: fmtDate(x.at), sort: x.at, module: 'Scope changes', activity: 'Reported a scope change', record: x.number, status: x.status })),
        ...q('SELECT created_at at, number, category, status FROM maintenance_requests WHERE submitted_by = ?').filter((x) => inRange(x.at)).map((x) => ({ d: fmtDate(x.at), sort: x.at, module: 'Maintenance', activity: `Requested: ${x.category}`, record: x.number, status: x.status })),
        ...q('SELECT awarded_at at, number, category, points FROM recognitions WHERE user_id = ?').filter((x) => inRange(x.at)).map((x) => ({ d: fmtDate(x.at), sort: x.at, module: 'Crew Rewards', activity: `Recognized: ${x.category}`, record: x.number, status: `${x.points} points` })),
      ].map((x) => ({ ...x, sort: x.sort || x.d })).sort((a, b) => String(a.sort).localeCompare(String(b.sort)));
      const T = require('../training'); T.syncEnrollments(db);
      const out = [
        ...T.myEnrollments(db, uid).filter((e) => !e.st.done).map((e) => ({ d: 'Outstanding', module: 'Training', activity: e.title, record: '', status: e.st.state })),
        ...db.prepare(`SELECT d.number, d.title FROM documents d JOIN document_recipients rc ON rc.document_id = d.id AND rc.user_id = ? WHERE d.status = 'active' AND d.requires_ack = 1 AND NOT EXISTS (SELECT 1 FROM document_acks k WHERE k.document_id = d.id AND k.user_id = rc.user_id AND k.version = d.ack_version)`).all(uid)
          .map((x) => ({ d: 'Outstanding', module: 'Documents', activity: `Acknowledge ${x.title}`, record: x.number, status: 'Not acknowledged' })),
        ...db.prepare("SELECT name, number, expires_date FROM certifications WHERE user_id = ? AND status = 'active'").all(uid).map((c) => ({ d: 'Current', module: 'Certifications', activity: c.name, record: c.number, status: c.expires_date ? `Expires ${c.expires_date}` : 'No expiration' })),
      ];
      const all = [...rows, ...out];
      return { columns: [{ key: 'd', label: 'Date', w: 0.7 }, { key: 'module', label: 'Area', w: 0.9 }, { key: 'activity', label: 'Activity', w: 2.2 }, { key: 'record', label: 'Record', w: 0.7 }, { key: 'status', label: 'Status', w: 1 }], rows: all,
        summary: [['Activity entries', rows.length], ['Outstanding requirements', out.filter((x) => x.d === 'Outstanding').length]] };
    } },
];

const FILTERS = {
  fbstatus: { label: 'Status', type: 'select', options: [['open', 'All open'], ...['Submitted', 'Under Review', 'Additional Information Needed', 'Approved', 'Planned', 'Implemented', 'Closed'].map((x) => [x, x])] },
};

module.exports = { REPORTS, FILTERS };
