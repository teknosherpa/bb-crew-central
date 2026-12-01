'use strict';
// Phase 2 reports: documents, forms, requests, notifications, retention.
// Route modules are required lazily inside run() to avoid load-order cycles.
const { fmtDate, fmtDateTime, pacificDayStartUtc, pacificDayEndUtc, pacificToday, utcToPacificLocal, displayName } = require('../util');

const docs = () => require('../routes/documents');
const forms = () => require('../routes/forms');
const reqs = () => require('../routes/requests');
const DOC_PERMS = ['documents.manage', 'documents.regulatory'];

function dateRange(f, col) {
  const w = []; const p = [];
  if (f.from) { w.push(`${col} >= ?`); p.push(pacificDayStartUtc(f.from)); }
  if (f.to) { w.push(`${col} < ?`); p.push(pacificDayEndUtc(f.to)); }
  return { w, p };
}
const person = (r, prefix = '') => (r[`${prefix}legal_name`] ? `${displayName({ legal_name: r[`${prefix}legal_name`], preferred_name: r[`${prefix}preferred_name`] })}${r[`${prefix}employee_number`] ? ` [${r[`${prefix}employee_number`]}]` : ''}` : '');
const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '—');

// Documents this user may manage, with the report filters applied.
function myDocs(db, user, f) {
  const w = []; const p = [];
  if (f.document) { w.push('d.id = ?'); p.push(f.document); }
  if (f.doccategory) { w.push('d.category = ?'); p.push(f.doccategory); }
  if (f.library) { w.push('d.is_regulatory = ?'); p.push(f.library === 'regulatory' ? 1 : 0); }
  if (f.docstatus) { w.push('d.status = ?'); p.push(f.docstatus); }
  return db.prepare(`SELECT d.*, l.name location_name, s.legal_name subj_legal, s.employee_number subj_emp, o.legal_name owner_legal, o.preferred_name owner_pref,
      vb.legal_name verifier, (SELECT COUNT(*) FROM document_recipients x WHERE x.document_id = d.id) recips
    FROM documents d LEFT JOIN locations l ON l.id = d.location_id LEFT JOIN users s ON s.id = d.subject_user_id LEFT JOIN users o ON o.id = d.renewal_owner_id LEFT JOIN users vb ON vb.id = d.verified_by
    ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ORDER BY d.category, d.title`).all(...p).filter((d) => docs().canManageDoc(user, d));
}
const VERIFY = { pending: 'Pending verification', verified: 'Verified', not_applicable: 'Not applicable' };

function docAckReport(db, user, f, onlyOutstanding) {
  const allowed = new Set(myDocs(db, user, { ...f, docstatus: onlyOutstanding ? 'active' : f.docstatus }).map((d) => d.id));
  let rows = docs().docAckRows(db, { ...f, category: f.doccategory, includeArchived: !onlyOutstanding }).filter((x) => allowed.has(x.doc_id));
  if (onlyOutstanding) rows = rows.filter((x) => x.ack_status !== 'Acknowledged' && x.user_status !== 'deactivated');
  else if (f.ackstatus === 'acknowledged') rows = rows.filter((x) => x.ack_status === 'Acknowledged');
  else if (f.ackstatus === 'outstanding') rows = rows.filter((x) => x.ack_status !== 'Acknowledged');
  const out = rows.map((x) => ({
    number: x.number, title: x.title, version: `v${x.ack_version}`, employee_number: x.employee_number, name: displayName(x) + (x.user_status === 'deactivated' ? ' (former)' : ''),
    location_name: x.location_name, assigned: fmtDateTime(x.added_at), viewed: fmtDateTime(x.viewed_at), due: fmtDateTime(x.due_at), status: x.ack_status, acknowledged: fmtDateTime(x.ack_current),
  }));
  const done = rows.filter((x) => x.ack_status === 'Acknowledged').length;
  return {
    columns: [{ key: 'number', label: 'Document ID', w: 0.8 }, { key: 'title', label: 'Document', w: 1.6 }, { key: 'version', label: 'Version', w: 0.5 },
      { key: 'employee_number', label: 'Employee ID', w: 0.8 }, { key: 'name', label: 'Employee', w: 1.3 }, { key: 'location_name', label: 'Location', w: 1 },
      { key: 'assigned', label: 'Assigned', w: 1 }, { key: 'viewed', label: 'First viewed', w: 1 }, { key: 'due', label: 'Due', w: 1 }, { key: 'status', label: 'Status', w: 1.3 }, { key: 'acknowledged', label: 'Acknowledged at', w: 1 }],
    rows: out,
    summary: onlyOutstanding ? [['Outstanding', rows.length], ['Overdue', rows.filter((x) => x.ack_status === 'Overdue').length]] : [['Required', rows.length], ['Acknowledged', done], ['Completion', pct(done, rows.length)]],
  };
}

const REPORTS = [
  // ---------------- Documents ----------------
  {
    key: 'document-inventory', group: 'Documents', title: 'Document Inventory', perm: DOC_PERMS,
    description: 'Every company and regulatory document you manage, with version, dates, verification and assignment.', filters: ['doccategory', 'library', 'docstatus'],
    run({ db, f, user }) {
      const d = docs();
      const rows = myDocs(db, user, f).map((x) => ({
        number: x.number, title: x.title, category: x.category, library: x.is_regulatory ? 'Regulatory' : 'Company', version: `v${x.current_version}`,
        effective: fmtDate(x.effective_date), review: fmtDate(x.review_date), expiration: fmtDate(x.expiration_date), expiry_status: d.expiryStatus(x) + (d.reviewStatus(x) ? `; ${d.reviewStatus(x)}` : ''),
        verification: x.is_regulatory ? VERIFY[x.verification_status] + (x.verifier ? ` (${x.verifier}, ${fmtDate(x.verified_at)})` : '') : '',
        issuer: x.issuing_org || '', reference: x.reference_number || '', applies_to: [x.location_name, x.subj_legal && `${x.subj_legal} [${x.subj_emp}]`].filter(Boolean).join('; ') || 'Company-wide',
        renewal: x.owner_legal ? displayName({ legal_name: x.owner_legal, preferred_name: x.owner_pref }) : 'Document managers', recipients: x.recips, ack: x.requires_ack ? 'Required' : 'No',
        status: x.status === 'archived' ? 'Archived' : 'Active', demo: x.is_demo ? 'DEMO' : '',
      }));
      return {
        columns: [{ key: 'number', label: 'ID', w: 0.7 }, { key: 'title', label: 'Title', w: 1.6 }, { key: 'category', label: 'Category', w: 1.3 }, { key: 'library', label: 'Library', w: 0.7 },
          { key: 'version', label: 'Ver.', w: 0.4 }, { key: 'effective', label: 'Effective', w: 0.8 }, { key: 'review', label: 'Review', w: 0.8 }, { key: 'expiration', label: 'Expires', w: 0.8 },
          { key: 'expiry_status', label: 'Status', w: 1 }, { key: 'verification', label: 'Verification', w: 1.2 }, { key: 'issuer', label: 'Issuing organization', w: 1 },
          { key: 'reference', label: 'Reference #', w: 0.8 }, { key: 'applies_to', label: 'Applies to', w: 1 }, { key: 'renewal', label: 'Renewal responsibility', w: 1 },
          { key: 'recipients', label: 'Recipients', w: 0.6 }, { key: 'ack', label: 'Ack.', w: 0.5 }, { key: 'status', label: 'Record', w: 0.6 }],
        rows,
        summary: [['Documents', rows.length], ['Expired', rows.filter((x) => x.expiry_status.startsWith('Expired')).length], ['Expiring within 30 days', rows.filter((x) => x.expiry_status.startsWith('Expiring')).length],
          ['Regulatory pending verification', rows.filter((x) => x.verification.startsWith('Pending')).length]],
      };
    },
  },
  {
    key: 'document-acks', group: 'Documents', title: 'Document Acknowledgments', perm: DOC_PERMS,
    description: 'Who was assigned each document, when they first viewed it, and when they acknowledged the exact version.',
    filters: ['document', 'doccategory', 'employee', 'location', 'department', 'ackstatus'],
    run({ db, f, user }) { return docAckReport(db, user, f, false); },
  },
  {
    key: 'outstanding-document-acks', group: 'Documents', title: 'Outstanding Document Acknowledgments', perm: DOC_PERMS,
    description: 'Current employees who still need to acknowledge an active document (including revised versions).',
    filters: ['document', 'doccategory', 'location', 'department'],
    run({ db, f, user }) { return docAckReport(db, user, f, true); },
  },
  {
    key: 'expiring-documents', group: 'Documents', title: 'Expiring Documents & Review Dates', perm: DOC_PERMS,
    description: 'Active documents with an expiration or review date, soonest first, including anything already past due.',
    filters: ['doccategory', 'library'],
    run({ db, f, user }) {
      const d = docs();
      const today = pacificToday();
      const rows = [];
      for (const x of myDocs(db, user, { ...f, docstatus: 'active' })) {
        for (const [kind, date] of [['Expiration', x.expiration_date], ['Review', x.review_date]]) {
          if (!date) continue;
          const n = d.daysUntil(date);
          rows.push({ sort: date, number: x.number, title: x.title, category: x.category, kind, date: fmtDate(date), days: n, state: n < 0 ? (kind === 'Expiration' ? 'Expired' : 'Review overdue') : n <= 30 ? 'Within 30 days' : 'Upcoming',
            renewal: x.owner_legal ? displayName({ legal_name: x.owner_legal, preferred_name: x.owner_pref }) : 'Document managers', reminders: x.reminder_days || '(company default)' });
        }
      }
      rows.sort((a, b) => a.sort.localeCompare(b.sort));
      return {
        columns: [{ key: 'number', label: 'ID', w: 0.7 }, { key: 'title', label: 'Document', w: 1.8 }, { key: 'category', label: 'Category', w: 1.3 }, { key: 'kind', label: 'Date type', w: 0.8 },
          { key: 'date', label: 'Date', w: 0.9 }, { key: 'days', label: 'Days left', w: 0.6 }, { key: 'state', label: 'Status', w: 1 }, { key: 'renewal', label: 'Responsible', w: 1.2 }, { key: 'reminders', label: 'Reminder days', w: 1 }],
        rows, summary: [['Past due', rows.filter((r) => r.days < 0).length], ['Within 30 days', rows.filter((r) => r.days >= 0 && r.days <= 30).length], ['As of', fmtDate(today)]],
      };
    },
  },
  {
    key: 'document-versions', group: 'Documents', title: 'Document Version History', perm: DOC_PERMS,
    description: 'Every version ever published, who published it, the original file name and its SHA-256 checksum.', filters: ['document', 'doccategory', 'from', 'to'], period: 'Version published date',
    run({ db, f, user }) {
      const allowed = new Map(myDocs(db, user, f).map((d) => [d.id, d]));
      const dr = dateRange(f, 'v.created_at');
      const rows = db.prepare(`SELECT v.*, f.original_name, f.sha256, u.legal_name, u.employee_number FROM document_versions v LEFT JOIN files f ON f.id = v.file_id LEFT JOIN users u ON u.id = v.uploaded_by
        ${dr.w.length ? `WHERE ${dr.w.join(' AND ')}` : ''} ORDER BY v.document_id, v.version`).all(...dr.p).filter((v) => allowed.has(v.document_id)).map((v) => {
        const d = allowed.get(v.document_id);
        return { number: d.number, title: d.title, version: `v${v.version}${v.version === d.current_version ? ' (current)' : ''}`, published: fmtDateTime(v.created_at), by: person(v),
          effective: fmtDate(v.effective_date), file: v.original_name || (v.body_text ? 'Written instructions' : ''), sha256: v.sha256 || '', note: v.change_note || '' };
      });
      return { columns: [{ key: 'number', label: 'ID', w: 0.7 }, { key: 'title', label: 'Document', w: 1.5 }, { key: 'version', label: 'Version', w: 0.8 }, { key: 'published', label: 'Published', w: 1.1 },
        { key: 'by', label: 'By', w: 1.2 }, { key: 'effective', label: 'Effective', w: 0.8 }, { key: 'file', label: 'Original file', w: 1.4 }, { key: 'sha256', label: 'SHA-256', w: 2 }, { key: 'note', label: 'Change note', w: 1.4 }], rows };
    },
  },
  {
    key: 'policy-distribution', group: 'Documents', title: 'Policy Distribution Report', perm: DOC_PERMS,
    description: 'For each document: how many people it was assigned to, how many opened the current version, and how many acknowledged it.', filters: ['doccategory', 'library', 'docstatus'],
    run({ db, f, user }) {
      const rows = myDocs(db, user, f).map((d) => {
        const viewed = db.prepare('SELECT COUNT(DISTINCT w.user_id) c FROM document_views w JOIN document_recipients rc ON rc.document_id = w.document_id AND rc.user_id = w.user_id WHERE w.document_id = ? AND w.version = ?').get(d.id, d.current_version).c;
        const acked = d.requires_ack ? db.prepare('SELECT COUNT(*) c FROM document_acks k JOIN document_recipients rc ON rc.document_id = k.document_id AND rc.user_id = k.user_id WHERE k.document_id = ? AND k.version = ?').get(d.id, d.ack_version).c : null;
        return { number: d.number, title: d.title, category: d.category, version: `v${d.current_version}`, audience: d.audience_type === 'none' ? 'Not assigned' : d.audience_type === 'all' ? 'Everyone' : d.audience_type,
          recipients: d.recips, viewed, viewed_pct: pct(viewed, d.recips), acked: acked ?? 'Not required', acked_pct: acked === null ? '' : pct(acked, d.recips), status: d.status === 'archived' ? 'Archived' : 'Active' };
      });
      return { columns: [{ key: 'number', label: 'ID', w: 0.7 }, { key: 'title', label: 'Document', w: 1.8 }, { key: 'category', label: 'Category', w: 1.3 }, { key: 'version', label: 'Ver.', w: 0.5 },
        { key: 'audience', label: 'Assigned to', w: 0.9 }, { key: 'recipients', label: 'Recipients', w: 0.7 }, { key: 'viewed', label: 'Viewed current', w: 0.7 }, { key: 'viewed_pct', label: '%', w: 0.5 },
        { key: 'acked', label: 'Acknowledged', w: 0.8 }, { key: 'acked_pct', label: '%', w: 0.5 }, { key: 'status', label: 'Record', w: 0.6 }], rows };
    },
  },
  // ---------------- Forms ----------------
  {
    key: 'form-submissions', group: 'Forms & Checklists', title: 'Form & Checklist Submissions', perm: 'forms.manage',
    description: 'Every submission with its answers as they stand after any amendments. Choose one form to get one column per question.',
    filters: ['form', 'employee', 'location', 'from', 'to'], period: 'Submitted date',
    run({ db, f }) {
      const F = forms();
      const w = []; const p = [];
      if (f.form) { w.push('s.form_id = ?'); p.push(f.form); }
      if (f.employee) { w.push('s.user_id = ?'); p.push(f.employee); }
      if (f.location) { w.push('s.location_id = ?'); p.push(f.location); }
      const dr = dateRange(f, 's.submitted_at'); w.push(...dr.w); p.push(...dr.p);
      const subs = db.prepare(`SELECT s.*, fm.number form_number, fm.title form_title, u.legal_name, u.preferred_name, u.employee_number, l.name location_name,
          (SELECT COUNT(*) FROM form_amendments a WHERE a.submission_id = s.id) amendments, q.number request_number
        FROM form_submissions s JOIN forms fm ON fm.id = s.form_id JOIN users u ON u.id = s.user_id LEFT JOIN locations l ON l.id = s.location_id LEFT JOIN requests q ON q.id = s.request_id
        ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ORDER BY s.submitted_at DESC, s.id DESC`).all(...p);
      const qcols = new Map();
      const rows = subs.map((s) => {
        const v = F.submissionView(db, s);
        const row = { number: s.number, form: `${s.form_number} ${s.form_title}`, version: `v${s.form_version}`, name: person(s), submitted: fmtDateTime(s.submitted_at), period: s.period_key || '',
          location_name: s.location_name || '', approval: F.APPROVAL_LABEL[s.approval_status], request: s.request_number || '', amended: s.amendments ? `Yes (${s.amendments})` : 'No' };
        const parts = [];
        for (const fld of v.schema.fields.filter(F.answerable)) {
          if (!(fld.id in v.current)) continue;
          const t = F.answerText(fld, v.current[fld.id], v.fileNames);
          if (f.form) { const k = `q_${fld.id}`; if (!qcols.has(k)) qcols.set(k, fld.label); row[k] = t; } else parts.push(`${fld.label}: ${t}`);
        }
        if (!f.form) row.answers = parts.join(' | ');
        return row;
      });
      const base = [{ key: 'number', label: 'Submission', w: 0.8 }, ...(f.form ? [] : [{ key: 'form', label: 'Form', w: 1.3 }]), { key: 'version', label: 'Ver.', w: 0.4 }, { key: 'name', label: 'Employee', w: 1.2 },
        { key: 'submitted', label: 'Submitted', w: 1 }, { key: 'period', label: 'For', w: 0.8 }, { key: 'location_name', label: 'Location', w: 0.9 }, { key: 'approval', label: 'Approval', w: 0.9 }, { key: 'amended', label: 'Amended', w: 0.6 }];
      return { columns: [...base, ...(f.form ? [...qcols].map(([key, label]) => ({ key, label, w: 1 })) : [{ key: 'answers', label: 'Answers', w: 3 }])], rows };
    },
  },
  {
    key: 'form-completion', group: 'Forms & Checklists', title: 'Checklist Completion & Missing Submissions', perm: 'forms.manage',
    description: 'For repeating forms (daily, weekly, monthly): who submitted for each period and who is missing. Uses the people currently assigned to each form.',
    filters: ['form', 'location', 'from', 'to'], period: 'Date the checklist was for (defaults to the last 7 days)',
    run({ db, f, svc }) {
      const F = forms();
      const to = f.to || pacificToday();
      const from = f.from || new Date(new Date(`${to}T00:00:00Z`).getTime() - 6 * 864e5).toISOString().slice(0, 10);
      const list = db.prepare(`SELECT * FROM forms WHERE recurrence <> 'none' AND status <> 'draft' ${f.form ? 'AND id = ?' : ''} ORDER BY title`).all(...(f.form ? [f.form] : []));
      const rows = [];
      for (const fm of list) {
        const started = fm.activated_at ? utcToPacificLocal(fm.activated_at).slice(0, 10) : null;
        const users = db.prepare(`SELECT id, legal_name, preferred_name, employee_number, primary_location_id, created_at, status FROM users WHERE id IN (${svc.resolveAudience(fm.id, 'form').map(Number).join(',') || 0})
          ${f.location ? 'AND (primary_location_id = ? OR id IN (SELECT user_id FROM user_locations WHERE location_id = ?))' : ''} ORDER BY legal_name`).all(...(f.location ? [f.location, f.location] : []));
        const periods = F.periodsBetween(started && started > from ? started : from, to, fm.recurrence);
        for (const pk of periods) {
          for (const u of users) {
            const s = db.prepare('SELECT number, submitted_at FROM form_submissions WHERE form_id = ? AND user_id = ? AND period_key = ? ORDER BY id LIMIT 1').get(fm.id, u.id, pk);
            rows.push({ form: `${fm.number} ${fm.title}`, period: pk, name: person(u), status: s ? 'Submitted' : 'Missing', submission: s ? s.number : '', submitted: s ? fmtDateTime(s.submitted_at) : '' });
          }
        }
      }
      const done = rows.filter((r) => r.status === 'Submitted').length;
      return {
        columns: [{ key: 'form', label: 'Form', w: 1.6 }, { key: 'period', label: 'Period', w: 1 }, { key: 'name', label: 'Employee', w: 1.4 }, { key: 'status', label: 'Status', w: 0.8 }, { key: 'submission', label: 'Submission', w: 0.9 }, { key: 'submitted', label: 'Submitted at', w: 1.1 }],
        rows, summary: [['Period', `${fmtDate(from)} – ${fmtDate(to)}`], ['Expected', rows.length], ['Submitted', done], ['Missing', rows.length - done], ['Completion', pct(done, rows.length)]],
      };
    },
  },
  {
    key: 'form-amendments', group: 'Forms & Checklists', title: 'Submission Amendments', perm: 'forms.manage',
    description: 'Every correction made to a submitted form, with the original and corrected answers, who made it and why.', filters: ['form', 'from', 'to'], period: 'Amendment date',
    run({ db, f }) {
      const w = []; const p = [];
      if (f.form) { w.push('s.form_id = ?'); p.push(f.form); }
      const dr = dateRange(f, 'a.amended_at'); w.push(...dr.w); p.push(...dr.p);
      const rows = [];
      for (const a of db.prepare(`SELECT a.*, s.number sub_number, fm.title form_title, u.legal_name, u.preferred_name, u.employee_number, b.legal_name by_legal_name, b.preferred_name by_preferred_name, b.employee_number by_employee_number
        FROM form_amendments a JOIN form_submissions s ON s.id = a.submission_id JOIN forms fm ON fm.id = s.form_id JOIN users u ON u.id = s.user_id JOIN users b ON b.id = a.amended_by
        ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ORDER BY a.id DESC`).all(...p)) {
        for (const ch of JSON.parse(a.changes_json)) {
          const t = (v) => (Array.isArray(v) ? v.join('; ') : v ?? '');
          rows.push({ at: fmtDateTime(a.amended_at), submission: a.sub_number, form: a.form_title, submitted_by: person(a), amended_by: person(a, 'by_'), question: ch.label, before: t(ch.before), after: t(ch.after), reason: a.reason });
        }
      }
      return { columns: [{ key: 'at', label: 'Amended', w: 1 }, { key: 'submission', label: 'Submission', w: 0.8 }, { key: 'form', label: 'Form', w: 1.2 }, { key: 'submitted_by', label: 'Submitted by', w: 1.1 },
        { key: 'amended_by', label: 'Amended by', w: 1.1 }, { key: 'question', label: 'Question', w: 1.2 }, { key: 'before', label: 'Before', w: 1 }, { key: 'after', label: 'After', w: 1 }, { key: 'reason', label: 'Reason', w: 1.4 }], rows };
    },
  },
  // ---------------- Requests & notifications ----------------
  {
    key: 'requests', group: 'Requests & Notifications', title: 'Requests & Approvals', perm: 'reports.view',
    description: 'Every request and approval with status, who handled it, and how long it took.', filters: ['reqstatus', 'employee', 'location', 'from', 'to'], period: 'Date submitted',
    run({ db, f }) {
      const w = []; const p = [];
      if (f.reqstatus === 'open') { const o = reqs().OPEN; w.push(`q.status IN (${o.map(() => '?').join(',')})`); p.push(...o); } else if (f.reqstatus) { w.push('q.status = ?'); p.push(f.reqstatus); }
      if (f.employee) { w.push('q.submitted_by = ?'); p.push(f.employee); }
      if (f.location) { w.push('q.location_id = ?'); p.push(f.location); }
      const dr = dateRange(f, 'q.created_at'); w.push(...dr.w); p.push(...dr.p);
      const rows = db.prepare(`SELECT q.*, s.legal_name, s.preferred_name, s.employee_number, a.legal_name asg_legal_name, a.preferred_name asg_preferred_name, l.name location_name,
          (SELECT COUNT(*) FROM request_events e WHERE e.request_id = q.id) events
        FROM requests q LEFT JOIN users s ON s.id = q.submitted_by LEFT JOIN users a ON a.id = q.assigned_to LEFT JOIN locations l ON l.id = q.location_id
        ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ORDER BY q.id DESC`).all(...p).map((q) => ({
        number: q.number, title: q.title, category: q.category, priority: q.priority, status: q.status, escalated: q.escalated ? 'Yes' : '', from: person(q), location_name: q.location_name || '',
        assigned: person(q, 'asg_'), created: fmtDateTime(q.created_at), closed: fmtDateTime(q.resolved_at),
        days: Math.round(((q.resolved_at ? new Date(q.resolved_at) : new Date()) - new Date(q.created_at)) / 864e5 * 10) / 10, events: q.events,
      }));
      return { columns: [{ key: 'number', label: 'ID', w: 0.8 }, { key: 'title', label: 'Request', w: 1.6 }, { key: 'category', label: 'Type', w: 1 }, { key: 'priority', label: 'Priority', w: 0.7 },
        { key: 'status', label: 'Status', w: 0.9 }, { key: 'escalated', label: 'Escalated', w: 0.6 }, { key: 'from', label: 'Submitted by', w: 1.2 }, { key: 'location_name', label: 'Location', w: 0.9 },
        { key: 'assigned', label: 'Assigned to', w: 1.1 }, { key: 'created', label: 'Submitted', w: 1 }, { key: 'closed', label: 'Closed out', w: 1 }, { key: 'days', label: 'Days open', w: 0.6 }, { key: 'events', label: 'History entries', w: 0.6 }],
      rows, summary: [['Requests', rows.length], ['Open', rows.filter((r) => reqs().OPEN.includes(r.status)).length], ['Approved', rows.filter((r) => r.status === 'Approved').length], ['Denied', rows.filter((r) => r.status === 'Denied').length]] };
    },
  },
  {
    key: 'notification-history', group: 'Requests & Notifications', title: 'Notification & Email History', perm: 'reports.confidential',
    description: 'Every in-app notification, whether it was read, and whether an email copy was sent, waiting or failed.', filters: ['employee', 'from', 'to'], period: 'Date created',
    run({ db, f }) {
      const w = []; const p = [];
      if (f.employee) { w.push('n.user_id = ?'); p.push(f.employee); }
      const dr = dateRange(f, 'n.created_at'); w.push(...dr.w); p.push(...dr.p);
      const rows = db.prepare(`SELECT n.*, u.legal_name, u.preferred_name, u.employee_number, o.status email_status, o.sent_at, o.attempts, o.last_error
        FROM notifications n JOIN users u ON u.id = n.user_id LEFT JOIN email_outbox o ON o.notification_id = n.id
        ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ORDER BY n.id DESC LIMIT 20000`).all(...p).map((n) => ({
        created: fmtDateTime(n.created_at), name: person(n), kind: n.kind, title: n.title, priority: n.priority, read: fmtDateTime(n.read_at),
        email: n.email_status ? { queued: 'Waiting', sent: 'Sent', failed: 'Failed', skipped: 'Skipped' }[n.email_status] : 'Not emailed', email_at: fmtDateTime(n.sent_at), error: n.email_status === 'failed' ? n.last_error || '' : '',
      }));
      return { columns: [{ key: 'created', label: 'Created', w: 1 }, { key: 'name', label: 'Recipient', w: 1.2 }, { key: 'kind', label: 'Type', w: 0.7 }, { key: 'title', label: 'Notification', w: 2 },
        { key: 'priority', label: 'Priority', w: 0.6 }, { key: 'read', label: 'Read in app', w: 1 }, { key: 'email', label: 'Email', w: 0.7 }, { key: 'email_at', label: 'Emailed at', w: 1 }, { key: 'error', label: 'Email error', w: 1.2 }],
      rows, summary: [['Notifications', rows.length], ['Read', rows.filter((r) => r.read).length], ['Emails sent', rows.filter((r) => r.email === 'Sent').length], ['Emails failed', rows.filter((r) => r.email === 'Failed').length]] };
    },
  },
  // ---------------- Retention ----------------
  {
    key: 'retention-summary', group: 'Record Retention', title: 'Record Retention Summary', perm: 'retention.manage',
    description: 'The retention period ownership set for each record type, how many records Crew Central holds, and the oldest one. Nothing is deleted automatically.', filters: [],
    run({ db }) {
      const c = (sql, ...p) => db.prepare(sql).get(...p);
      const held = {
        employee_records: c("SELECT COUNT(*) n, MIN(created_at) oldest FROM users WHERE status <> 'deactivated'"),
        former_employee_records: c("SELECT COUNT(*) n, MIN(separation_date) oldest FROM users WHERE status = 'deactivated'"),
        company_policies: c("SELECT COUNT(*) n, MIN(created_at) oldest FROM documents WHERE category IN ('Company Policies','Employee Handbook')"),
        regulatory_correspondence: c("SELECT COUNT(*) n, MIN(created_at) oldest FROM documents WHERE category = 'Regulatory Correspondence'"),
        audit_logs: c('SELECT COUNT(*) n, MIN(at) oldest FROM audit_log'),
        announcements: c('SELECT COUNT(*) n, MIN(created_at) oldest FROM announcements'),
        form_submissions: c('SELECT COUNT(*) n, MIN(submitted_at) oldest FROM form_submissions'),
        company_documents: c('SELECT COUNT(*) n, MIN(created_at) oldest FROM documents'),
        training_records: null, vehicle_records: null, inspection_records: null, maintenance_records: null, accident_records: null, driver_qualification: null,
        customer_documentation: null, scope_change_documentation: null, revised_estimates: null, audit_packages: null,
      };
      const rows = db.prepare('SELECT p.*, u.legal_name FROM retention_policies p LEFT JOIN users u ON u.id = p.updated_by ORDER BY p.rowid').all().map((p) => {
        const h = held[p.category];
        return { label: p.label, period: p.period_unit === 'indefinite' ? 'Keep indefinitely' : p.period_unit ? `${p.period_value} ${p.period_unit}` : 'NOT SET', basis: p.basis || '', reference: p.reference || '',
          records: h ? h.n : 'Module not built yet', oldest: h && h.oldest ? fmtDate(h.oldest.slice(0, 10)) : '', changed: p.updated_at ? `${fmtDateTime(p.updated_at)} (${p.legal_name || ''})` : 'Never' };
      });
      return { columns: [{ key: 'label', label: 'Record type', w: 1.5 }, { key: 'period', label: 'Keep for', w: 0.9 }, { key: 'basis', label: 'Counted from', w: 1 }, { key: 'reference', label: 'Source / reference', w: 1.4 },
        { key: 'records', label: 'Records held', w: 0.8 }, { key: 'oldest', label: 'Oldest record', w: 0.8 }, { key: 'changed', label: 'Last changed', w: 1.3 }],
      rows, summary: [['Periods set', rows.filter((r) => r.period !== 'NOT SET').length], ['Not set', rows.filter((r) => r.period === 'NOT SET').length], ['Automatic deletion', 'None (records are never deleted automatically)']] };
    },
  },
];

const FILTERS = {
  document: { label: 'Document', type: 'document' },
  form: { label: 'Form', type: 'form' },
  doccategory: { label: 'Document category', type: 'doccategory' },
  library: { label: 'Library', type: 'select', options: [['company', 'Company documents'], ['regulatory', 'Regulatory library']] },
  docstatus: { label: 'Document status', type: 'select', options: [['active', 'Active'], ['archived', 'Archived']] },
  reqstatus: { label: 'Request status', type: 'reqstatus' },
};

module.exports = { REPORTS, FILTERS };
