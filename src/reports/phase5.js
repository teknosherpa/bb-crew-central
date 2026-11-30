'use strict';
// Phase 5 reports: Training Academy, certifications and onboarding; Crew Rewards; verified customer feedback; message exports.
const { fmtDate, fmtDateTime, pacificDayStartUtc, pacificDayEndUtc, pacificToday, displayName } = require('../util');
const ops = require('../ops');

const TRN = 'training.manage';
const RWD = 'rewards.manage';
const who = (r, p = '') => (r[`${p}legal_name`] ? displayName({ legal_name: r[`${p}legal_name`], preferred_name: r[`${p}preferred_name`] }) : '');
const emp = (r, p = '') => (r[`${p}legal_name`] ? `${who(r, p)}${r[`${p}employee_number`] ? ` [${r[`${p}employee_number`]}]` : ''}` : '');
const where = (w) => (w.length ? `WHERE ${w.join(' AND ')}` : '');
function range(f, col) { const w = []; const p = []; if (f.from) { w.push(`${col} >= ?`); p.push(pacificDayStartUtc(f.from)); } if (f.to) { w.push(`${col} < ?`); p.push(pacificDayEndUtc(f.to)); } return { w, p }; }
function dateRange(f, col) { const w = []; const p = []; if (f.from) { w.push(`${col} >= ?`); p.push(f.from); } if (f.to) { w.push(`${col} <= ?`); p.push(f.to); } return { w, p }; }
const empOk = (db, user) => { const s = ops.scopeOf(db, user); return (uid) => s === null || ops.userLocs(db, uid).some((l) => s.includes(l)); };
const inLoc = (db, uid, loc) => !loc || ops.userLocs(db, uid).includes(loc);
const inDept = (db, uid, d) => !d || !!db.prepare('SELECT 1 FROM users WHERE id = ? AND (primary_department_id = ? OR id IN (SELECT user_id FROM user_departments WHERE department_id = ?))').get(uid, d, d);
const money = (c) => (c === null || c === undefined ? '' : `$${(c / 100).toFixed(2)}`);
const T = () => require('../training');
const PROGRAMS = ['New Employee Orientation', 'Professional Moving', 'Safety', 'Regulatory and Compliance', 'Junk Removal', 'Crew Lead Development', 'Other'];

// Completion records (shared by training history, safety and regulatory reports)
function completions({ db, f, user }, extra = {}) {
  const ok = empOk(db, user); const { w, p } = dateRange(f, 't.completed_on');
  if (f.employee) { w.push('t.user_id = ?'); p.push(f.employee); } if (f.course) { w.push('t.course_id = ?'); p.push(f.course); }
  if (f.program) { w.push('v.program = ?'); p.push(f.program); }
  if (extra.program) { w.push('(v.program = ? OR v.regulatory = ?)'); p.push(extra.program, extra.regulatory ? 1 : 2); }
  const rows = db.prepare(`SELECT t.*, v.title, v.program, v.regulatory, v.requires_verification, c.number course_number, u.legal_name, u.preferred_name, u.employee_number, rb.legal_name rb_legal_name, rb.preferred_name rb_preferred_name
    FROM training_completions t JOIN course_versions v ON v.course_id = t.course_id AND v.version = t.version JOIN courses c ON c.id = t.course_id JOIN users u ON u.id = t.user_id LEFT JOIN users rb ON rb.id = t.recorded_by
    ${where(w)} ORDER BY t.completed_on, t.id`).all(...p).filter((t) => ok(t.user_id) && inLoc(db, t.user_id, f.location));
  const cols = [{ key: 'date', label: 'Completed', w: 0.8 }, { key: 'number', label: 'Record', w: 0.7 }, { key: 'employee', label: 'Employee', w: 1.3 }, { key: 'course', label: 'Course', w: 1.4 }, { key: 'version', label: 'Ver.', w: 0.3 },
    { key: 'method', label: 'Method', w: 0.8 }, { key: 'quiz', label: 'Quiz', w: 0.4 }, { key: 'ack', label: 'Acknowledged', w: 0.9 }, { key: 'by', label: 'Instructor / recorded by', w: 1 }, { key: 'verified', label: 'Supervisor verification', w: 1.3 }, { key: 'expires', label: 'Refresher by', w: 0.7 }];
  return { columns: cols, rows: rows.map((t) => { const v = db.prepare('SELECT x.*, u.legal_name, u.preferred_name FROM training_verifications x JOIN users u ON u.id = x.verifier_id WHERE x.completion_id = ? ORDER BY x.id DESC').get(t.id);
    return { date: fmtDate(t.completed_on), number: t.number, employee: emp(t), course: `${t.title} (${t.course_number})`, version: t.version, method: t.method, quiz: t.quiz_score !== null ? `${t.quiz_score}%` : '', ack: t.ack_at ? fmtDateTime(t.ack_at) : '',
      by: [t.instructor, who(t, 'rb_')].filter(Boolean).join(' / '), verified: t.requires_verification ? (v ? `${v.result} · ${who(v)} · ${fmtDate(v.verified_at)}` : 'Waiting') : 'Not required', expires: fmtDate(t.expires_on) }; }),
  summary: [['Completions', rows.length], ['Employees', new Set(rows.map((t) => t.user_id)).size]] };
}
function enrollments(db, f, user) {
  const ok = empOk(db, user); const w = ["e.removed_at IS NULL", "c.status = 'published'"]; const p = [];
  if (f.course) { w.push('e.course_id = ?'); p.push(f.course); } if (f.employee) { w.push('e.user_id = ?'); p.push(f.employee); }
  return db.prepare(`SELECT e.*, c.title, c.number course_number, c.program, u.legal_name, u.preferred_name, u.employee_number FROM training_enrollments e JOIN courses c ON c.id = e.course_id JOIN users u ON u.id = e.user_id AND u.status IN ('active','invited')
    ${where(w)} ORDER BY u.legal_name, c.title`).all(...p).filter((e) => ok(e.user_id) && inLoc(db, e.user_id, f.location) && inDept(db, e.user_id, f.department))
    .map((e) => ({ ...e, st: T().status(db, e.course_id, e.user_id, e) }));
}

const REPORTS = [
  // ---------------- Training ----------------
  {
    key: 'training-history', group: 'Training', title: 'Employee Training History', perm: TRN, period: 'date completed',
    description: 'Every training completion: what version was given, how, quiz score, acknowledgment, instructor and supervisor verification.', filters: ['employee', 'course', 'program', 'location', 'from', 'to'],
    run: (ctx) => completions(ctx),
  },
  {
    key: 'training-company', group: 'Training', title: 'Company-Wide Training Status', perm: TRN,
    description: 'Every assigned course for every current employee with its status: not started, in progress, overdue, completed, awaiting verification or expired.', filters: ['location', 'department', 'course', 'trainstate'],
    run({ db, f, user }) {
      const rows = enrollments(db, f, user).filter((e) => !f.trainstate || (f.trainstate === 'done' ? e.st.done : f.trainstate === 'open' ? !e.st.done : e.st.state === f.trainstate));
      return { columns: [{ key: 'employee', label: 'Employee', w: 1.4 }, { key: 'course', label: 'Course', w: 1.5 }, { key: 'program', label: 'Program', w: 1 }, { key: 'assigned', label: 'Assigned', w: 0.8 }, { key: 'due', label: 'Due', w: 0.7 }, { key: 'status', label: 'Status', w: 0.9 }, { key: 'completed', label: 'Completed', w: 0.8 }, { key: 'expires', label: 'Refresher by', w: 0.7 }],
        rows: rows.map((e) => ({ employee: emp(e), course: e.title, program: e.program, assigned: fmtDate(e.assigned_at), due: fmtDate(e.due_date), status: e.st.state, completed: e.st.completion ? fmtDate(e.st.completion.completed_on) : '', expires: e.st.completion ? fmtDate(e.st.completion.expires_on) : '' })),
        summary: [['Assignments', rows.length], ['Complete', rows.filter((e) => e.st.done).length], ['Overdue', rows.filter((e) => e.st.state === 'Overdue').length], ['Expired', rows.filter((e) => e.st.state === 'Expired').length]] };
    },
  },
  {
    key: 'course-completions', group: 'Training', title: 'Course Completion Summary', perm: TRN,
    description: 'For each course: how many people are assigned, complete, outstanding and overdue, and the completion rate.', filters: ['course', 'location'],
    run({ db, f, user }) {
      const all = enrollments(db, f, user); const by = new Map();
      for (const e of all) { const a = by.get(e.course_id) || { course: `${e.title} (${e.course_number})`, program: e.program, assigned: 0, done: 0, overdue: 0, waiting: 0, expired: 0 }; a.assigned++; if (e.st.done) a.done++; if (e.st.state === 'Overdue') a.overdue++; if (e.st.state === 'Awaiting verification') a.waiting++; if (e.st.state === 'Expired') a.expired++; by.set(e.course_id, a); }
      const rows = [...by.values()].map((a) => ({ ...a, outstanding: a.assigned - a.done, pct: a.assigned ? `${Math.round((a.done / a.assigned) * 100)}%` : '' }));
      return { columns: [{ key: 'course', label: 'Course', w: 1.8 }, { key: 'program', label: 'Program', w: 1 }, { key: 'assigned', label: 'Assigned', w: 0.5 }, { key: 'done', label: 'Complete', w: 0.5 }, { key: 'outstanding', label: 'Outstanding', w: 0.6 }, { key: 'overdue', label: 'Overdue', w: 0.5 }, { key: 'waiting', label: 'Awaiting verification', w: 0.7 }, { key: 'expired', label: 'Expired', w: 0.5 }, { key: 'pct', label: 'Rate', w: 0.4 }], rows };
    },
  },
  {
    key: 'safety-training', group: 'Training', title: 'Safety Training Records', perm: TRN, period: 'date completed',
    description: 'Completions of Safety program courses, with versions, quiz results, acknowledgments and verification.', filters: ['employee', 'course', 'location', 'from', 'to'],
    run: (ctx) => completions(ctx, { program: 'Safety' }),
  },
  {
    key: 'regulatory-training', group: 'Training', title: 'Regulatory Training Records', perm: TRN, period: 'date completed',
    description: 'Completions of management-approved regulatory and compliance training.', filters: ['employee', 'course', 'location', 'from', 'to'],
    run: (ctx) => completions(ctx, { program: 'Regulatory and Compliance', regulatory: true }),
  },
  {
    key: 'quiz-results', group: 'Training', title: 'Quiz Results', perm: TRN, period: 'date taken',
    description: 'Every quiz attempt, passed or not, with the score and the course version.', filters: ['employee', 'course', 'from', 'to'],
    run({ db, f, user }) {
      const ok = empOk(db, user); const { w, p } = range(f, 'a.at');
      if (f.employee) { w.push('a.user_id = ?'); p.push(f.employee); } if (f.course) { w.push('a.course_id = ?'); p.push(f.course); }
      const rows = db.prepare(`SELECT a.*, v.title, v.pass_pct, json_array_length(v.quiz_json) q, u.legal_name, u.preferred_name, u.employee_number FROM quiz_attempts a JOIN course_versions v ON v.course_id = a.course_id AND v.version = a.version JOIN users u ON u.id = a.user_id ${where(w)} ORDER BY a.at, a.id`).all(...p).filter((a) => ok(a.user_id));
      return { columns: [{ key: 'at', label: 'When', w: 1 }, { key: 'employee', label: 'Employee', w: 1.3 }, { key: 'course', label: 'Course', w: 1.5 }, { key: 'version', label: 'Ver.', w: 0.3 }, { key: 'questions', label: 'Questions', w: 0.5 }, { key: 'score', label: 'Score', w: 0.4 }, { key: 'pass', label: 'Pass mark', w: 0.5 }, { key: 'result', label: 'Result', w: 0.5 }],
        rows: rows.map((a) => ({ at: fmtDateTime(a.at), employee: emp(a), course: a.title, version: a.version, questions: a.q, score: `${a.score_pct}%`, pass: `${a.pass_pct}%`, result: a.passed ? 'Passed' : 'Not passed' })),
        summary: [['Attempts', rows.length], ['Passed', rows.filter((a) => a.passed).length]] };
    },
  },
  {
    key: 'training-acks', group: 'Training', title: 'Training Acknowledgment Records', perm: TRN, period: 'date acknowledged',
    description: 'The exact acknowledgment statement each employee accepted, when, and for which course version.', filters: ['employee', 'course', 'from', 'to'],
    run({ db, f, user }) {
      const ok = empOk(db, user); const { w, p } = range(f, 't.ack_at'); w.push('t.ack_at IS NOT NULL');
      if (f.employee) { w.push('t.user_id = ?'); p.push(f.employee); } if (f.course) { w.push('t.course_id = ?'); p.push(f.course); }
      const rows = db.prepare(`SELECT t.*, c.title, u.legal_name, u.preferred_name, u.employee_number FROM training_completions t JOIN courses c ON c.id = t.course_id JOIN users u ON u.id = t.user_id ${where(w)} ORDER BY t.ack_at`).all(...p).filter((t) => ok(t.user_id));
      return { columns: [{ key: 'at', label: 'Acknowledged', w: 1 }, { key: 'employee', label: 'Employee', w: 1.3 }, { key: 'course', label: 'Course', w: 1.3 }, { key: 'version', label: 'Ver.', w: 0.3 }, { key: 'text', label: 'Statement accepted', w: 2.4 }],
        rows: rows.map((t) => ({ at: fmtDateTime(t.ack_at), employee: emp(t), course: t.title, version: t.version, text: t.ack_text })) };
    },
  },
  {
    key: 'supervisor-verifications', group: 'Training', title: 'Supervisor Verification Records', perm: [TRN, 'training.verify'], period: 'date verified',
    description: 'Practical skill verifications: who observed, how, the result and notes.', filters: ['employee', 'course', 'actor', 'from', 'to'],
    run({ db, f, user }) {
      const ok = empOk(db, user); const { w, p } = range(f, 'x.verified_at');
      if (f.employee) { w.push('t.user_id = ?'); p.push(f.employee); } if (f.course) { w.push('t.course_id = ?'); p.push(f.course); } if (f.actor) { w.push('x.verifier_id = ?'); p.push(f.actor); }
      const rows = db.prepare(`SELECT x.*, t.user_id, t.version, t.number, c.title, u.legal_name, u.preferred_name, u.employee_number, s.legal_name s_legal_name, s.preferred_name s_preferred_name FROM training_verifications x JOIN training_completions t ON t.id = x.completion_id
        JOIN courses c ON c.id = t.course_id JOIN users u ON u.id = t.user_id JOIN users s ON s.id = x.verifier_id ${where(w)} ORDER BY x.verified_at`).all(...p).filter((x) => ok(x.user_id));
      return { columns: [{ key: 'at', label: 'Verified', w: 1 }, { key: 'employee', label: 'Employee', w: 1.3 }, { key: 'course', label: 'Course', w: 1.3 }, { key: 'record', label: 'Training record', w: 0.8 }, { key: 'result', label: 'Result', w: 0.8 }, { key: 'method', label: 'How', w: 0.9 }, { key: 'by', label: 'Supervisor', w: 1.1 }, { key: 'notes', label: 'Notes', w: 1.5 }],
        rows: rows.map((x) => ({ at: fmtDateTime(x.verified_at), employee: emp(x), course: `${x.title} v${x.version}`, record: x.number, result: x.result, method: x.method || '', by: who(x, 's_'), notes: x.notes || '' })) };
    },
  },
  {
    key: 'certification-records', group: 'Training', title: 'Certification Records', perm: TRN,
    description: 'Certifications on file with issuer, numbers, dates, verification and status, including revoked and replaced ones.', filters: ['employee', 'location', 'certstatus'],
    run({ db, f, user }) {
      const ok = empOk(db, user); const w = []; const p = [];
      if (f.employee) { w.push('c.user_id = ?'); p.push(f.employee); } if (f.certstatus) { w.push('c.status = ?'); p.push(f.certstatus); }
      const rows = db.prepare(`SELECT c.*, u.legal_name, u.preferred_name, u.employee_number, v.legal_name v_legal_name, v.preferred_name v_preferred_name, (SELECT COUNT(*) FROM files x WHERE x.entity_type = 'certification' AND x.entity_id = c.id) nf FROM certifications c
        JOIN users u ON u.id = c.user_id LEFT JOIN users v ON v.id = c.verified_by ${where(w)} ORDER BY u.legal_name, c.name`).all(...p).filter((c) => ok(c.user_id) && inLoc(db, c.user_id, f.location));
      return { columns: [{ key: 'number', label: 'Record', w: 0.7 }, { key: 'employee', label: 'Employee', w: 1.3 }, { key: 'name', label: 'Certification', w: 1.3 }, { key: 'issuer', label: 'Issued by', w: 1 }, { key: 'ref', label: 'Number', w: 0.7 }, { key: 'issued', label: 'Issued', w: 0.7 }, { key: 'expires', label: 'Expires', w: 0.7 },
        { key: 'verified', label: 'Verified', w: 1 }, { key: 'status', label: 'Status', w: 1 }, { key: 'copy', label: 'Copy on file', w: 0.5 }],
      rows: rows.map((c) => ({ number: c.number, employee: emp(c), name: c.name, issuer: c.issuer || '', ref: c.cert_ref || '', issued: fmtDate(c.issued_date), expires: fmtDate(c.expires_date) || 'None', verified: c.verified_at ? `${who(c, 'v_')} ${fmtDate(c.verified_at)}` : 'Not verified',
        status: `${c.status}${c.status_reason ? `: ${c.status_reason}` : ''}`, copy: c.nf ? 'Yes' : 'No' })) };
    },
  },
  {
    key: 'expiring-certifications', group: 'Training', title: 'Expiring Certifications & Refresher Training', perm: TRN,
    description: 'Active certifications and training that have expired or expire soon (default: next 60 days).', filters: ['location', 'days'],
    run({ db, f, user }) {
      const ok = empOk(db, user); const today = pacificToday(); const until = ops.addDays(today, Number(f.days || 60));
      const certs = db.prepare("SELECT c.*, u.legal_name, u.preferred_name, u.employee_number FROM certifications c JOIN users u ON u.id = c.user_id AND u.status = 'active' WHERE c.status = 'active' AND c.expires_date IS NOT NULL AND c.expires_date <= ?").all(until);
      const trn = db.prepare("SELECT t.*, c.title, u.legal_name, u.preferred_name, u.employee_number FROM training_completions t JOIN courses c ON c.id = t.course_id AND c.status = 'published' JOIN users u ON u.id = t.user_id AND u.status = 'active' WHERE t.expires_on IS NOT NULL AND t.expires_on <= ? AND t.id = (SELECT MAX(id) FROM training_completions y WHERE y.course_id = t.course_id AND y.user_id = t.user_id)").all(until);
      const rows = [...certs.map((c) => ({ uid: c.user_id, kind: 'Certification', employee: emp(c), name: c.name, date: c.expires_date })), ...trn.map((t) => ({ uid: t.user_id, kind: 'Refresher training', employee: emp(t), name: t.title, date: t.expires_on }))]
        .filter((x) => ok(x.uid) && inLoc(db, x.uid, f.location)).sort((a, b) => a.date.localeCompare(b.date));
      return { columns: [{ key: 'kind', label: 'Type', w: 0.9 }, { key: 'employee', label: 'Employee', w: 1.4 }, { key: 'name', label: 'Certification or course', w: 1.6 }, { key: 'due', label: 'Expires', w: 0.8 }, { key: 'state', label: 'Status', w: 0.8 }],
        rows: rows.map((x) => ({ kind: x.kind, employee: x.employee, name: x.name, due: fmtDate(x.date), state: x.date < today ? 'EXPIRED' : `${Math.round((Date.parse(`${x.date}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 864e5)} days left` })),
        summary: [['Expired', rows.filter((x) => x.date < today).length], ['Expiring', rows.filter((x) => x.date >= today).length]] };
    },
  },
  {
    key: 'outstanding-training', group: 'Training', title: 'Outstanding Training', perm: TRN,
    description: 'Assigned training that is not finished: not started, in progress, overdue, awaiting verification or expired.', filters: ['location', 'department', 'course', 'employee'],
    run({ db, f, user }) {
      const rows = enrollments(db, f, user).filter((e) => !e.st.done);
      return { columns: [{ key: 'employee', label: 'Employee', w: 1.4 }, { key: 'course', label: 'Course', w: 1.5 }, { key: 'assigned', label: 'Assigned', w: 0.8 }, { key: 'due', label: 'Due', w: 0.7 }, { key: 'status', label: 'Status', w: 1 }],
        rows: rows.map((e) => ({ employee: emp(e), course: e.title, assigned: fmtDate(e.assigned_at), due: fmtDate(e.due_date), status: e.st.state })), summary: [['Outstanding', rows.length], ['Overdue', rows.filter((e) => e.st.state === 'Overdue').length]] };
    },
  },
  {
    key: 'course-materials', group: 'Training', title: 'Historical Course Materials', perm: TRN,
    description: 'The exact content of each published course version, section by section, with attached files and quiz questions. Choose a course.', filters: ['course', 'employee'],
    run({ db, f }) {
      const w = []; const p = [];
      if (f.course) { w.push('v.course_id = ?'); p.push(f.course); }
      if (f.employee) { w.push('EXISTS (SELECT 1 FROM training_completions t WHERE t.course_id = v.course_id AND t.version = v.version AND t.user_id = ?)'); p.push(f.employee); }
      const vers = db.prepare(`SELECT v.*, c.number, pb.legal_name pb_legal_name, pb.preferred_name pb_preferred_name, ab.legal_name ab_legal_name, ab.preferred_name ab_preferred_name FROM course_versions v JOIN courses c ON c.id = v.course_id
        LEFT JOIN users pb ON pb.id = v.published_by LEFT JOIN users ab ON ab.id = v.approved_by ${where(w)} ORDER BY c.title, v.version`).all(...p);
      const rows = [];
      for (const v of vers) {
        const head = `${v.title} (${v.number}) v${v.version}`;
        rows.push({ course: head, part: 'Published', text: `${fmtDateTime(v.published_at)} by ${who(v, 'pb_')}${v.approved_at ? `; approved as regulatory training by ${who(v, 'ab_')} ${fmtDate(v.approved_at)}` : ''}${v.change_note ? `; ${v.change_note}` : ''}` });
        for (const s of T().sections(v.content)) rows.push({ course: head, part: s.heading || 'Introduction', text: s.body });
        const files = T().filesById(db, JSON.parse(v.files_json || '[]'));
        if (files.length) rows.push({ course: head, part: 'Attached files', text: files.map((x) => `${x.original_name} (SHA-256 ${x.sha256.slice(0, 16)}…)`).join('; ') });
        JSON.parse(v.quiz_json || '[]').forEach((q, i) => rows.push({ course: head, part: `Quiz question ${i + 1}`, text: `${q.q} | ${q.options.map((o, j) => (j === q.answer ? `[correct] ${o}` : o)).join(' | ')}` }));
        if (v.requires_ack) rows.push({ course: head, part: 'Acknowledgment statement', text: v.ack_text || '' });
        rows.push({ course: head, part: 'Settings', text: `Pass mark ${v.pass_pct}%; supervisor verification ${v.requires_verification ? 'required' : 'not required'}; refresher ${v.valid_months ? `every ${v.valid_months} months` : 'not required'}` });
      }
      return { columns: [{ key: 'course', label: 'Course version', w: 1.2 }, { key: 'part', label: 'Section', w: 1 }, { key: 'text', label: 'Content', w: 4 }], rows };
    },
  },
  {
    key: 'onboarding-completion', group: 'Training', title: 'Onboarding Completion', perm: TRN,
    description: 'Onboarding progress for each new employee. Choose an employee to list each checklist item with who checked it off and when.', filters: ['employee', 'location'],
    run({ db, f, user }) {
      const ok = empOk(db, user);
      const people = db.prepare(`SELECT o.*, u.legal_name, u.preferred_name, u.employee_number FROM onboarding o JOIN users u ON u.id = o.user_id ${f.employee ? 'WHERE o.user_id = ?' : ''} ORDER BY o.started_at`).all(...(f.employee ? [f.employee] : [])).filter((o) => ok(o.user_id) && inLoc(db, o.user_id, f.location));
      if (f.employee) {
        const st = people[0] && T().onboardingState(db, f.employee);
        return { columns: [{ key: 'item', label: 'Checklist item', w: 1.8 }, { key: 'owner', label: 'Done by', w: 0.6 }, { key: 'status', label: 'Status', w: 0.7 }, { key: 'when', label: 'When', w: 1 }, { key: 'by', label: 'Checked off by', w: 1.2 }, { key: 'note', label: 'Note', w: 1.2 }],
          rows: st ? st.items.map((it) => ({ item: it.title, owner: it.owner === 'manager' ? 'Manager' : 'Employee', status: it.complete ? 'Done' : 'Not done', when: it.done ? fmtDateTime(it.done.done_at) : it.courseDone ? fmtDate(it.courseDone.completed_on) : '', by: it.done ? who(it.done) : it.courseDone ? `Course ${it.courseDone.number}` : '', note: it.done ? it.done.note || '' : '' })) : [],
          summary: st ? [['Started', fmtDate(st.started_at)], ['Completed', st.completed_at ? fmtDate(st.completed_at) : 'Not yet'], ['Progress', `${st.n} of ${st.total}`]] : [] };
      }
      return { columns: [{ key: 'employee', label: 'Employee', w: 1.5 }, { key: 'started', label: 'Started', w: 0.8 }, { key: 'due', label: 'Finish by', w: 0.8 }, { key: 'progress', label: 'Progress', w: 0.6 }, { key: 'completed', label: 'Completed', w: 0.8 }],
        rows: people.map((o) => { const st = T().onboardingState(db, o.user_id); return { employee: emp(o), started: fmtDate(o.started_at), due: fmtDate(o.due_date), progress: `${st.n} of ${st.total}`, completed: st.completed_at ? fmtDate(st.completed_at) : 'Not yet' }; }) };
    },
  },
  // ---------------- Crew Rewards ----------------
  {
    key: 'recognition-history', group: 'Crew Rewards', title: 'Employee Recognition History', perm: RWD, period: 'date awarded',
    description: 'Every recognition: employee, category, points, reason, who awarded it and any linked nomination or customer feedback.', filters: ['employee', 'location', 'from', 'to'],
    run({ db, f }) {
      const { w, p } = range(f, 'r.awarded_at'); if (f.employee) { w.push('r.user_id = ?'); p.push(f.employee); }
      const rows = db.prepare(`SELECT r.*, u.legal_name, u.preferred_name, u.employee_number, a.legal_name a_legal_name, a.preferred_name a_preferred_name, n.number nom, fb.number fbn, (SELECT COUNT(*) FROM files x WHERE x.entity_type = 'recognition' AND x.entity_id = r.id) nf FROM recognitions r
        JOIN users u ON u.id = r.user_id JOIN users a ON a.id = r.awarded_by LEFT JOIN nominations n ON n.id = r.nomination_id LEFT JOIN customer_feedback fb ON fb.id = r.feedback_id ${where(w)} ORDER BY r.awarded_at, r.id`).all(...p).filter((r) => inLoc(db, r.user_id, f.location));
      return { columns: [{ key: 'at', label: 'Awarded', w: 0.8 }, { key: 'number', label: 'Record', w: 0.7 }, { key: 'employee', label: 'Employee', w: 1.3 }, { key: 'category', label: 'Category', w: 1.1 }, { key: 'points', label: 'Points', w: 0.4 }, { key: 'reason', label: 'Reason', w: 2.2 }, { key: 'by', label: 'Awarded by', w: 1 }, { key: 'source', label: 'Source', w: 0.9 }],
        rows: rows.map((r) => ({ at: fmtDate(r.awarded_at), number: r.number, employee: emp(r), category: r.category, points: r.points, reason: r.reason, by: who(r, 'a_'), source: [r.nom && `Nomination ${r.nom}`, r.fbn && `Feedback ${r.fbn}`, r.group_ref && 'Crew award', r.nf && 'Documents on file'].filter(Boolean).join('; ') })),
        summary: [['Recognitions', rows.length], ['Points awarded', rows.reduce((a, r) => a + r.points, 0)]] };
    },
  },
  {
    key: 'points-ledger', group: 'Crew Rewards', title: 'Rewards Points Transaction History', perm: RWD, period: 'date of transaction',
    description: 'The complete points ledger: awards, redemptions, refunds and adjustments with reasons and who made them. Not a payroll record.', filters: ['employee', 'from', 'to'],
    run({ db, f }) {
      const { w, p } = range(f, 'l.at'); if (f.employee) { w.push('l.user_id = ?'); p.push(f.employee); }
      const rows = db.prepare(`SELECT l.*, u.legal_name, u.preferred_name, u.employee_number, b.legal_name b_legal_name, b.preferred_name b_preferred_name FROM points_ledger l JOIN users u ON u.id = l.user_id LEFT JOIN users b ON b.id = l.by_id ${where(w)} ORDER BY l.at, l.id`).all(...p);
      const run = new Map();
      return { columns: [{ key: 'at', label: 'When', w: 1 }, { key: 'employee', label: 'Employee', w: 1.3 }, { key: 'kind', label: 'Type', w: 0.7 }, { key: 'delta', label: 'Points', w: 0.5 }, { key: 'balance', label: 'Balance after', w: 0.6 }, { key: 'reason', label: 'Reason', w: 2 }, { key: 'by', label: 'By', w: 1 }],
        rows: rows.map((l) => { const before = run.has(l.user_id) ? run.get(l.user_id) : db.prepare('SELECT COALESCE(SUM(delta),0) b FROM points_ledger WHERE user_id = ? AND id < ?').get(l.user_id, l.id).b; run.set(l.user_id, before + l.delta);
          return { at: fmtDateTime(l.at), employee: emp(l), kind: l.kind, delta: l.delta > 0 ? `+${l.delta}` : String(l.delta), balance: before + l.delta, reason: l.reason || '', by: who(l, 'b_') }; }) };
    },
  },
  {
    key: 'redemption-report', group: 'Crew Rewards', title: 'Reward Redemption Report', perm: RWD, period: 'date requested',
    description: 'Reward requests and what happened to them: approved, given, declined or cancelled, with cost.', filters: ['employee', 'rdstatus', 'from', 'to'],
    run({ db, f }) {
      const { w, p } = range(f, 'd.requested_at'); if (f.employee) { w.push('d.user_id = ?'); p.push(f.employee); } if (f.rdstatus) { w.push('d.status = ?'); p.push(f.rdstatus); }
      const rows = db.prepare(`SELECT d.*, u.legal_name, u.preferred_name, u.employee_number, a.legal_name a_legal_name, a.preferred_name a_preferred_name, g.legal_name g_legal_name, g.preferred_name g_preferred_name FROM redemptions d JOIN users u ON u.id = d.user_id
        LEFT JOIN users a ON a.id = d.decided_by LEFT JOIN users g ON g.id = d.fulfilled_by ${where(w)} ORDER BY d.requested_at`).all(...p);
      return { columns: [{ key: 'number', label: 'Request', w: 0.7 }, { key: 'employee', label: 'Employee', w: 1.3 }, { key: 'reward', label: 'Reward', w: 1.2 }, { key: 'points', label: 'Points', w: 0.4 }, { key: 'requested', label: 'Requested', w: 0.8 }, { key: 'status', label: 'Status', w: 0.6 }, { key: 'decided', label: 'Decided', w: 1.3 }, { key: 'given', label: 'Given', w: 1.1 }, { key: 'cost', label: 'Cost', w: 0.5 }],
        rows: rows.map((d) => ({ number: d.number, employee: emp(d), reward: d.reward_name, points: d.points, requested: fmtDate(d.requested_at), status: d.status, decided: d.decided_by ? `${who(d, 'a_')} ${fmtDate(d.decided_at)}${d.decision_note ? `: ${d.decision_note}` : ''}` : '', given: d.fulfilled_at ? `${who(d, 'g_')} ${fmtDate(d.fulfilled_at)}` : '', cost: money(d.cost_cents) })) };
    },
  },
  {
    key: 'safety-recognition', group: 'Crew Rewards', title: 'Safety Recognition Report', perm: RWD, period: 'date awarded',
    description: 'Recognition in safety categories and Safety Champion badges.', filters: ['employee', 'from', 'to'],
    run({ db, f }) {
      const { w, p } = range(f, 'r.awarded_at'); w.push('r.category IN (SELECT name FROM recognition_categories WHERE safety = 1)'); if (f.employee) { w.push('r.user_id = ?'); p.push(f.employee); }
      const recs = db.prepare(`SELECT r.*, u.legal_name, u.preferred_name, u.employee_number, a.legal_name a_legal_name, a.preferred_name a_preferred_name FROM recognitions r JOIN users u ON u.id = r.user_id JOIN users a ON a.id = r.awarded_by ${where(w)}`).all(...p);
      const b = range(f, 'w.awarded_at'); b.w.push("x.name LIKE '%Safety%'"); if (f.employee) { b.w.push('w.user_id = ?'); b.p.push(f.employee); }
      const badges = db.prepare(`SELECT w.*, x.name, u.legal_name, u.preferred_name, u.employee_number, a.legal_name a_legal_name, a.preferred_name a_preferred_name FROM badge_awards w JOIN badges x ON x.id = w.badge_id JOIN users u ON u.id = w.user_id JOIN users a ON a.id = w.awarded_by ${where(b.w)}`).all(...b.p);
      const rows = [...recs.map((r) => ({ at: r.awarded_at, type: `Recognition: ${r.category}`, employee: emp(r), points: r.points, reason: r.reason, by: who(r, 'a_') })), ...badges.map((x) => ({ at: x.awarded_at, type: `Badge: ${x.name}`, employee: emp(x), points: '', reason: x.reason || '', by: who(x, 'a_') }))].sort((a, c) => a.at.localeCompare(c.at)).map((x) => ({ ...x, at: fmtDate(x.at) }));
      return { columns: [{ key: 'at', label: 'Date', w: 0.8 }, { key: 'type', label: 'Recognition', w: 1.3 }, { key: 'employee', label: 'Employee', w: 1.3 }, { key: 'points', label: 'Points', w: 0.4 }, { key: 'reason', label: 'Reason', w: 2 }, { key: 'by', label: 'Awarded by', w: 1 }], rows };
    },
  },
  {
    key: 'award-history', group: 'Crew Rewards', title: 'Management Award History', perm: RWD, period: 'date awarded',
    description: 'Recognition, badges and points adjustments made by each manager or administrator.', filters: ['actor', 'from', 'to'],
    run({ db, f }) {
      const out = [];
      const add = (sql, col, map) => { const { w, p } = range(f, col); if (f.actor) { w.push(`${sql.by} = ?`); p.push(f.actor); } db.prepare(`${sql.q} ${where(w)}`).all(...p).forEach((x) => out.push(map(x))); };
      add({ q: 'SELECT r.*, u.legal_name, u.preferred_name, u.employee_number, a.legal_name a_legal_name, a.preferred_name a_preferred_name FROM recognitions r JOIN users u ON u.id = r.user_id JOIN users a ON a.id = r.awarded_by', by: 'r.awarded_by' }, 'r.awarded_at', (x) => ({ at: x.awarded_at, by: who(x, 'a_'), type: 'Recognition', employee: emp(x), detail: `${x.category}: ${x.reason}`, points: x.points }));
      add({ q: 'SELECT w.*, b.name, u.legal_name, u.preferred_name, u.employee_number, a.legal_name a_legal_name, a.preferred_name a_preferred_name FROM badge_awards w JOIN badges b ON b.id = w.badge_id JOIN users u ON u.id = w.user_id JOIN users a ON a.id = w.awarded_by', by: 'w.awarded_by' }, 'w.awarded_at', (x) => ({ at: x.awarded_at, by: who(x, 'a_'), type: 'Badge', employee: emp(x), detail: `${x.name}: ${x.reason || ''}`, points: '' }));
      add({ q: "SELECT l.*, u.legal_name, u.preferred_name, u.employee_number, a.legal_name a_legal_name, a.preferred_name a_preferred_name FROM points_ledger l JOIN users u ON u.id = l.user_id JOIN users a ON a.id = l.by_id AND l.kind = 'adjustment'", by: 'l.by_id' }, 'l.at', (x) => ({ at: x.at, by: who(x, 'a_'), type: 'Points adjustment', employee: emp(x), detail: x.reason || '', points: x.delta }));
      out.sort((a, b) => a.at.localeCompare(b.at));
      return { columns: [{ key: 'at', label: 'When', w: 1 }, { key: 'by', label: 'Awarded by', w: 1.1 }, { key: 'type', label: 'Type', w: 0.8 }, { key: 'employee', label: 'Employee', w: 1.3 }, { key: 'detail', label: 'Detail', w: 2.2 }, { key: 'points', label: 'Points', w: 0.4 }], rows: out.map((x) => ({ ...x, at: fmtDateTime(x.at) })) };
    },
  },
  {
    key: 'rewards-expense', group: 'Crew Rewards', title: 'Rewards Program Expense Report', perm: RWD, period: 'date given',
    description: 'Rewards given out and what they cost the company, for budgeting and for the accountant. Not a payroll record.', filters: ['from', 'to'],
    run({ db, f }) {
      const { w, p } = range(f, 'd.fulfilled_at'); w.push("d.status = 'Fulfilled'");
      const rows = db.prepare(`SELECT d.*, u.legal_name, u.preferred_name, u.employee_number FROM redemptions d JOIN users u ON u.id = d.user_id ${where(w)} ORDER BY d.fulfilled_at`).all(...p);
      const total = rows.reduce((a, d) => a + (d.cost_cents || 0), 0);
      return { columns: [{ key: 'date', label: 'Given', w: 0.8 }, { key: 'number', label: 'Request', w: 0.7 }, { key: 'employee', label: 'Employee', w: 1.4 }, { key: 'reward', label: 'Reward', w: 1.4 }, { key: 'points', label: 'Points', w: 0.5 }, { key: 'cost', label: 'Cost', w: 0.6 }],
        rows: rows.map((d) => ({ date: fmtDate(d.fulfilled_at), number: d.number, employee: emp(d), reward: d.reward_name, points: d.points, cost: money(d.cost_cents) || 'Not entered' })),
        summary: [['Rewards given', rows.length], ['Total cost', money(total)], ['Missing cost', rows.filter((d) => d.cost_cents === null).length]] };
    },
  },
  // ---------------- Customer feedback ----------------
  {
    key: 'feedback-history', group: 'Customer Feedback', title: 'Verified Customer Feedback History', perm: RWD, period: 'date received',
    description: 'Customer feedback with source, reference, employees credited, how it was entered and its verification status.', filters: ['feedbackstatus', 'fbsource', 'employee', 'location', 'from', 'to'],
    run({ db, f }) {
      const { w, p } = dateRange(f, 'f.received_date'); if (f.feedbackstatus) { w.push('f.status = ?'); p.push(f.feedbackstatus); } if (f.fbsource) { w.push('f.source = ?'); p.push(f.fbsource); }
      if (f.employee) { w.push('f.id IN (SELECT feedback_id FROM feedback_people WHERE user_id = ?)'); p.push(f.employee); } if (f.location) { w.push('f.location_id = ?'); p.push(f.location); }
      const rows = db.prepare(`SELECT f.*, j.number job_number, l.name location_name FROM customer_feedback f LEFT JOIN jobs j ON j.id = f.job_id LEFT JOIN locations l ON l.id = f.location_id ${where(w)} ORDER BY f.received_date, f.id`).all(...p);
      return { columns: [{ key: 'number', label: 'Record', w: 0.6 }, { key: 'date', label: 'Received', w: 0.7 }, { key: 'source', label: 'Source', w: 1 }, { key: 'ref', label: 'Reference', w: 1.2 }, { key: 'excerpt', label: 'Customer words', w: 2.2 }, { key: 'people', label: 'Employees', w: 1.2 }, { key: 'job', label: 'Job / location', w: 0.8 }, { key: 'method', label: 'Entry', w: 0.7 }, { key: 'status', label: 'Status', w: 0.8 }],
        rows: rows.map((x) => ({ number: x.number, date: fmtDate(x.received_date), source: x.source, ref: x.source_ref || '', excerpt: x.excerpt, people: db.prepare('SELECT u.legal_name, u.preferred_name FROM feedback_people p JOIN users u ON u.id = p.user_id WHERE p.feedback_id = ?').all(x.id).map(displayName).join(', '),
          job: [x.job_number, x.location_name].filter(Boolean).join(' · '), method: x.entry_method, status: x.status })) };
    },
  },
  {
    key: 'employee-feedback-recognition', group: 'Customer Feedback', title: 'Employee Customer Service Recognition', perm: RWD, period: 'date received',
    description: 'Verified compliments per employee, with jobs worked in the same period for fair comparison.', filters: ['location', 'from', 'to'],
    run({ db, f }) {
      const from = f.from || `${pacificToday().slice(0, 4)}-01-01`; const to = f.to || pacificToday();
      const rows = require('../routes/rewards').standings(db, from, to, f.location ? [f.location] : []);
      return { columns: [{ key: 'employee', label: 'Employee', w: 1.6 }, { key: 'n', label: 'Verified compliments', w: 0.8 }, { key: 'jobs', label: 'Jobs worked', w: 0.6 }, { key: 'rate', label: 'Per 10 jobs', w: 0.6 }],
        rows: rows.map((u) => ({ employee: displayName(u), n: u.n, jobs: u.jobs, rate: u.rate ?? '' })), summary: [['Period', `${fmtDate(from)} – ${fmtDate(to)}`]] };
    },
  },
  {
    key: 'crew-feedback-recognition', group: 'Customer Feedback', title: 'Crew Customer Service Recognition', perm: RWD, period: 'date received',
    description: 'Verified compliments by crew location and by job crew.', filters: ['from', 'to'],
    run({ db, f }) {
      const { w, p } = dateRange(f, 'f.received_date'); w.push("f.status = 'Verified'");
      const rows = db.prepare(`SELECT COALESCE(l.name, 'No location') loc, j.number job, j.job_date, j.job_type, COUNT(*) n FROM customer_feedback f LEFT JOIN jobs j ON j.id = f.job_id LEFT JOIN locations l ON l.id = COALESCE(f.location_id, j.location_id)
        ${where(w)} GROUP BY loc, j.id ORDER BY loc, j.job_date`).all(...p);
      return { columns: [{ key: 'loc', label: 'Crew location', w: 1.2 }, { key: 'job', label: 'Job', w: 1.4 }, { key: 'crew', label: 'Crew', w: 2 }, { key: 'n', label: 'Verified compliments', w: 0.7 }],
        rows: rows.map((x) => ({ loc: x.loc, job: x.job ? `${x.job} · ${x.job_date} · ${x.job_type}` : 'Not linked to a job', crew: x.job ? db.prepare('SELECT DISTINCT u.legal_name, u.preferred_name FROM job_crew c JOIN jobs j ON j.id = c.job_id JOIN users u ON u.id = c.user_id WHERE j.number = ? AND c.removed_at IS NULL').all(x.job).map(displayName).join(', ') : '', n: x.n })) };
    },
  },
  {
    key: 'competition-results', group: 'Customer Feedback', title: 'Competition Results', perm: RWD,
    description: 'Standings for each competition. Closed competitions show the results preserved at closing and the winners recorded by management.', filters: ['competition'],
    run({ db, f }) {
      const comps = db.prepare(`SELECT * FROM competitions ${f.competition ? 'WHERE id = ?' : ''} ORDER BY start_date`).all(...(f.competition ? [f.competition] : []));
      const rows = [];
      for (const c of comps) {
        const s = c.status === 'closed' ? JSON.parse(c.results_json || '[]') : require('../routes/rewards').standings(db, c.start_date, c.end_date, JSON.parse(c.locations_json || '[]')).map((u) => ({ name: displayName(u), n: u.n, jobs: u.jobs, rate: u.rate }));
        const head = `${c.number} ${c.name} (${fmtDate(c.start_date)} – ${fmtDate(c.end_date)})`;
        if (!s.length) rows.push({ competition: head, status: c.status, place: '', employee: '', n: '', jobs: '', rate: '', winners: c.winners_text || '' });
        s.forEach((u, i) => rows.push({ competition: head, status: c.status, place: i + 1, employee: u.name, n: u.n, jobs: u.jobs, rate: u.rate ?? '', winners: i === 0 ? c.winners_text || '' : '' }));
      }
      return { columns: [{ key: 'competition', label: 'Competition', w: 1.8 }, { key: 'status', label: 'Status', w: 0.5 }, { key: 'place', label: '#', w: 0.3 }, { key: 'employee', label: 'Employee', w: 1.3 }, { key: 'n', label: 'Compliments', w: 0.6 }, { key: 'jobs', label: 'Jobs', w: 0.4 }, { key: 'rate', label: 'Per 10 jobs', w: 0.5 }, { key: 'winners', label: 'Winners recorded', w: 1.5 }], rows };
    },
  },
  {
    key: 'leaderboard-history', group: 'Customer Feedback', title: 'Historical Leaderboard Results', perm: RWD,
    description: 'The top employees for each past recognition period (most verified compliments).', filters: ['periodkind'],
    run({ db, f, svc }) {
      const kind = f.periodkind || svc.settings().recognition_period || 'monthly'; const R = require('../routes/rewards'); const rows = [];
      for (let b = 0; b < 12; b++) { const [from, to, label] = R.periodRange(kind, pacificToday(), b); R.standings(db, from, to).slice(0, 5).forEach((u, i) => rows.push({ period: label, place: i + 1, employee: displayName(u), n: u.n, jobs: u.jobs, rate: u.rate ?? '' })); }
      return { columns: [{ key: 'period', label: 'Period', w: 1 }, { key: 'place', label: '#', w: 0.3 }, { key: 'employee', label: 'Employee', w: 1.5 }, { key: 'n', label: 'Verified compliments', w: 0.7 }, { key: 'jobs', label: 'Jobs worked', w: 0.5 }, { key: 'rate', label: 'Per 10 jobs', w: 0.5 }], rows };
    },
  },
  {
    key: 'feedback-sources', group: 'Customer Feedback', title: 'Customer Feedback Source Records', perm: RWD, period: 'date received',
    description: 'How much feedback came from each source and how it was entered (manual entry until integrations are authorized).', filters: ['from', 'to'],
    run({ db, f }) {
      const { w, p } = dateRange(f, 'received_date');
      const rows = db.prepare(`SELECT source, entry_method, status, COUNT(*) n FROM customer_feedback ${where(w)} GROUP BY source, entry_method, status ORDER BY source`).all(...p);
      return { columns: [{ key: 'source', label: 'Source', w: 1.4 }, { key: 'entry_method', label: 'How entered', w: 1 }, { key: 'status', label: 'Status', w: 1 }, { key: 'n', label: 'Records', w: 0.5 }], rows };
    },
  },
  {
    key: 'feedback-verification', group: 'Customer Feedback', title: 'Feedback Verification History', perm: RWD, period: 'date verified',
    description: 'Who entered each piece of feedback, who verified it, when, the result and how it was checked.', filters: ['actor', 'from', 'to'],
    run({ db, f }) {
      const { w, p } = range(f, 'f.verified_at'); w.push('f.verified_at IS NOT NULL'); if (f.actor) { w.push('f.verified_by = ?'); p.push(f.actor); }
      const rows = db.prepare(`SELECT f.*, e.legal_name e_legal_name, e.preferred_name e_preferred_name, v.legal_name v_legal_name, v.preferred_name v_preferred_name FROM customer_feedback f JOIN users e ON e.id = f.entered_by LEFT JOIN users v ON v.id = f.verified_by ${where(w)} ORDER BY f.verified_at`).all(...p);
      return { columns: [{ key: 'number', label: 'Record', w: 0.6 }, { key: 'source', label: 'Source', w: 1 }, { key: 'entered', label: 'Entered', w: 1.3 }, { key: 'verified', label: 'Verified', w: 1.3 }, { key: 'result', label: 'Result', w: 0.7 }, { key: 'note', label: 'How checked', w: 1.6 }],
        rows: rows.map((x) => ({ number: x.number, source: x.source, entered: `${who(x, 'e_')} ${fmtDateTime(x.entered_at)}`, verified: `${who(x, 'v_')} ${fmtDateTime(x.verified_at)}`, result: x.status, note: x.verification_note || '' })) };
    },
  },
  // ---------------- Messaging (only reachable through the purpose-recorded export) ----------------
  {
    key: 'message-history', group: 'Messaging', title: 'Message History', perm: 'messages.export', hidden: true, period: 'date sent',
    description: 'Messages in one conversation, including removed ones with the reason, attachments and pins.', filters: ['channel', 'from', 'to'],
    run({ db, f }) {
      const { w, p } = range(f, 'x.created_at'); w.push('x.channel_id = ?'); p.push(f.channel || 0);
      const rows = db.prepare(`SELECT x.*, u.legal_name, u.preferred_name, u.employee_number, r.legal_name r_legal_name, r.preferred_name r_preferred_name, (SELECT group_concat(original_name, '; ') FROM files z WHERE z.entity_type = 'message' AND z.entity_id = x.id) files
        FROM messages x JOIN users u ON u.id = x.user_id LEFT JOIN users r ON r.id = x.removed_by ${where(w)} ORDER BY x.id`).all(...p);
      return { columns: [{ key: 'at', label: 'Sent', w: 0.9 }, { key: 'id', label: 'ID', w: 0.3 }, { key: 'from', label: 'From', w: 1.1 }, { key: 'body', label: 'Message', w: 3 }, { key: 'reply', label: 'Reply to', w: 0.4 }, { key: 'flags', label: 'Flags', w: 0.8 }, { key: 'files', label: 'Attachments', w: 1 }],
        rows: rows.map((x) => ({ at: fmtDateTime(x.created_at), id: x.id, from: emp(x), body: x.body, reply: x.reply_to || '', flags: [x.urgent && 'URGENT', x.pinned_at && 'Pinned', x.removed_at && `Removed ${fmtDateTime(x.removed_at)} by ${who(x, 'r_')}: ${x.removed_reason}`].filter(Boolean).join('; '), files: x.files || '' })) };
    },
  },
];

const FILTERS = {
  course: { label: 'Course', type: 'course' },
  channel: { label: 'Conversation', type: 'channel' },
  competition: { label: 'Competition', type: 'competition' },
  program: { label: 'Program', type: 'select', options: PROGRAMS.map((x) => [x, x]) },
  trainstate: { label: 'Status', type: 'select', options: [['open', 'Not finished (any)'], ['done', 'Complete'], ['Not started', 'Not started'], ['In progress', 'In progress'], ['Overdue', 'Overdue'], ['Awaiting verification', 'Awaiting verification'], ['Needs more practice', 'Needs more practice'], ['Expired', 'Expired'], ['Refresher due soon', 'Refresher due soon']] },
  certstatus: { label: 'Certification status', type: 'select', options: [['active', 'Active'], ['superseded', 'Renewed / replaced'], ['revoked', 'Revoked']] },
  days: { label: 'Expiring within', type: 'select', options: [['30', '30 days'], ['60', '60 days'], ['90', '90 days'], ['180', '180 days']] },
  rdstatus: { label: 'Request status', type: 'select', options: ['Requested', 'Approved', 'Fulfilled', 'Declined', 'Cancelled'].map((x) => [x, x]) },
  feedbackstatus: { label: 'Verification', type: 'select', options: ['Pending verification', 'Verified', 'Not verified'].map((x) => [x, x]) },
  fbsource: { label: 'Source', type: 'select', options: ['Google Business Profile', 'SmartMoving customer feedback', 'Direct customer compliment', 'Approved customer testimonial'].map((x) => [x, x]) },
  periodkind: { label: 'Period', type: 'select', options: [['weekly', 'Weekly'], ['monthly', 'Monthly'], ['quarterly', 'Quarterly'], ['annual', 'Annual']] },
};

module.exports = { REPORTS, FILTERS };
