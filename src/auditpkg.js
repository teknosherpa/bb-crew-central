'use strict';
// One-click UTC audit package builder (spec Part Seven §33-34, §38).
// A package is planned from a saved configuration (preview), then generated once into a stored ZIP whose contents,
// checksums and master index are recorded permanently. A historical package is never rebuilt from current records.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const PDFDocument = require('pdfkit');
const { ZipArchive } = require('archiver');
const { nowIso, fmtDate, fmtDateTime, displayName, pacificToday, pacificDayStartUtc, pacificDayEndUtc } = require('./util');
const ops = require('./ops');
const C = require('./compliance');

const FOLDERS = {
  '00': 'Audit Cover Page and Document Index', '01': 'Company Operating Documentation', '02': 'Employee and Driver Records', '03': 'Driver Qualification Documentation',
  '04': 'Fleet and Vehicle Records', '05': 'Vehicle Inspections', '06': 'Maintenance and Repair Records', '07': 'Equipment and Safety Checklists',
  '08': 'Crew and Driver Assignments', '09': 'Training and Certifications', '10': 'Company Policies and Acknowledgments', '11': 'Incidents, Accidents and Complaints',
  '12': 'Estimates and Scope Changes', '13': 'Customer Authorizations', '14': 'Regulatory Correspondence', '15': 'Corrective Actions',
  '16': 'Administrative Audit Trails', '17': 'Missing or Outstanding Documentation', '18': 'Additional Requested Records',
};
const folderName = (n) => `${n} - ${FOLDERS[n]}`;
const INJURY = ['Employee injury', 'Customer injury'];
// Restricted permissions are removed while a package is built, so medical details, confidential notes and
// employee communications are never pulled in automatically.
const RESTRICTED = ['incidents.medical', 'employees.confidential', 'messages.export', 'discipline.manage', 'feedback.sensitive'];

// [key, folder, label, reports [title, reportKey, extraFilters], document categories, file gatherer]
const CATEGORIES = [
  { key: 'company_docs', folder: '01', label: 'Company operating documentation', reports: [['Regulatory document inventory', 'document-inventory', { library: 'regulatory' }]],
    docs: ['UTC and Regulatory Documentation', 'Operating Authority', 'USDOT and Federal Registration', 'Insurance Documentation', 'Household Goods Tariffs', 'Customer Information and Disclosure Documents', 'Compliance Records', 'Other Regulatory Documents'] },
  { key: 'rosters', folder: '02', label: 'Employee rosters', reports: [['Historical employee roster', 'historical-roster'], ['Former employees', 'former-employees'], ['Employee qualifications and responsibilities', 'qualifications'], ['Account status history', 'account-status-history']] },
  { key: 'dq', folder: '03', label: 'Driver qualification records', reports: [['Driver roster', 'driver-roster'], ['Driver qualification records', 'dq-records']], docs: ['Driver Qualification Documentation'], files: 'dq' },
  { key: 'driver_auth', folder: '03', label: 'Driver authorization records', reports: [['Driver authorization history', 'driver-status-history']] },
  { key: 'vehicles', folder: '04', label: 'Vehicle inventories', reports: [['Fleet inventory', 'fleet-inventory'], ['Vehicle profiles', 'vehicle-profile'], ['Vehicle mileage history', 'vehicle-mileage']] },
  { key: 'vehicle_reg', folder: '04', label: 'Vehicle registration and insurance', reports: [['Vehicle compliance summary', 'vehicle-compliance']], docs: ['Vehicle Registration'], files: 'vehicle_docs' },
  { key: 'inspections', folder: '05', label: 'Vehicle inspection records', reports: [['Inspection compliance', 'inspection-compliance'], ['Missing inspections', 'missing-inspections']], docs: ['Vehicle Inspection Documentation', 'Annual Vehicle Inspection'] },
  { key: 'pretrip', folder: '05', label: 'Pre-trip and post-trip inspections', reports: [['Inspection log', 'inspection-log']], files: 'inspections' },
  { key: 'maintenance', folder: '06', label: 'Maintenance and repair records', reports: [['Maintenance history', 'maintenance-history'], ['Maintenance requests', 'maintenance-requests'], ['Preventative maintenance schedule', 'pm-schedule']], docs: ['Vehicle Maintenance Documentation'], files: 'maintenance' },
  { key: 'defects', folder: '06', label: 'Vehicle defect correction records', reports: [['Inspection defects and corrections', 'inspection-defects']] },
  { key: 'oos', folder: '06', label: 'Out-of-service and return-to-service records', reports: [['Vehicle status, out-of-service and return-to-service history', 'vehicle-status-history'], ['Vehicle downtime', 'vehicle-downtime']] },
  { key: 'equipment', folder: '07', label: 'Equipment and safety checklists', reports: [['Equipment checklists', 'equipment-checks'], ['Equipment discrepancies', 'equipment-discrepancies']], files: 'equipment' },
  { key: 'duty', folder: '08', label: 'Driver assignments and applicable duty records', reports: [['Vehicle and driver assignments', 'vehicle-assignments'], ['Driver assignments', 'employee-assignments', { jobrole: 'driver' }]], docs: ['Driver Duty Documentation'], files: 'duty' },
  { key: 'jobs', folder: '08', label: 'Job assignment records', reports: [['Crew schedule', 'crew-schedule'], ['Job crew assignments', 'job-crew'], ['Assignment acknowledgments', 'assignment-acks'], ['Schedule changes', 'schedule-changes']] },
  { key: 'training', folder: '09', label: 'Training and certification records', reports: [['Training history', 'training-history'], ['Regulatory and compliance training', 'regulatory-training'], ['Safety training', 'safety-training'], ['Certification records', 'certification-records'], ['Supervisor verifications', 'supervisor-verifications']], docs: ['Driver Training Documentation'], files: 'certs' },
  { key: 'policies', folder: '10', label: 'Company policies', reports: [['Policy distribution', 'policy-distribution', { library: 'company' }], ['Document versions', 'document-versions']], files: 'policies' },
  { key: 'acks', folder: '10', label: 'Employee policy acknowledgments', reports: [['Document acknowledgments', 'document-acks'], ['Outstanding document acknowledgments', 'outstanding-document-acks'], ['Announcement acknowledgments', 'ack-report']] },
  { key: 'incidents', folder: '11', label: 'Incident and accident records', reports: [['Incident register', 'incident-register'], ['Vehicle accidents', 'vehicle-accidents'], ['Incident investigations', 'incident-investigations']], docs: ['Accident and Incident Documentation'], files: 'incidents' },
  { key: 'complaints', folder: '11', label: 'Customer complaint documentation', reports: [['Customer complaints (incident reports)', 'incident-register', { inccategory: 'Customer complaint' }]], docs: ['Customer Complaint Records', 'Claim Documentation'] },
  { key: 'estimates', folder: '12', label: 'Original estimate documentation', reports: [], docs: ['Estimate Documentation', 'Bills of Lading'], files: 'job_docs' },
  { key: 'revised', folder: '12', label: 'Revised estimate documentation', reports: [['Missing revised estimate documentation', 'scope-missing-estimates']], docs: ['Revised Estimate Documentation'], files: 'scope_revised' },
  { key: 'scope', folder: '12', label: 'Scope change records', reports: [['Scope change register', 'scope-changes'], ['Scope change sequence of events', 'scope-timeline']], files: 'scope_other' },
  { key: 'authorizations', folder: '13', label: 'Customer authorizations', reports: [], docs: ['Customer Authorization Documentation'], files: 'scope_auth' },
  { key: 'correspondence', folder: '14', label: 'Regulatory correspondence', reports: [], docs: ['Regulatory Correspondence', 'Prior Audit Reports'], files: 'case' },
  { key: 'corrective', folder: '15', label: 'Corrective action documentation', reports: [['Corrective actions', 'corrective-actions']], docs: ['Corrective Action Plans', 'Proof of Corrective Action Completion', 'Corrective Action Documentation'], files: 'corrective' },
  { key: 'audit_trail', folder: '16', label: 'Administrative audit trails', reports: [['Administrative audit log', 'audit-log'], ['Report and export activity', 'export-activity']] },
];
const FORMATS = [['pdf', 'PDF'], ['xlsx', 'Excel'], ['csv', 'CSV']];

function json(s, d) { try { return JSON.parse(s); } catch { return d; } }
const inRange = (iso, pc) => !iso || ((!pc.from || iso.slice(0, 10) >= pc.from) && (!pc.to || iso.slice(0, 10) <= pc.to));
const short = (s, n = 60) => ops.safeName(String(s || '')).slice(0, n);

// A request object with restricted permissions removed (medical, confidential notes, communications) unless explicitly allowed.
function packageReq(req, pc) {
  const r2 = Object.create(req);
  const keep = [...req.user.permissions].filter((p) => !RESTRICTED.includes(p) || (p === 'incidents.medical' && pc.include_medical));
  r2.user = { ...req.user, permissions: new Set(keep) };
  return r2;
}

// Works out every report and supporting file a package would contain. Used for the preview and for generation.
function plan(req, pkg) {
  const { db } = req.app.locals;
  const { REPORTS } = require('./reports/definitions');
  const { canRun } = require('./routes/reports');
  const { PERMISSIONS } = require('./perms');
  const pc = { ...json(pkg.config_json, {}), from: pkg.period_from, to: pkg.period_to };
  const preq = packageReq(req, pc);
  const cats = CATEGORIES.filter((c) => (pc.categories || []).includes(c.key));
  const reports = []; const files = []; const restricted = []; const skipped = [];
  const seenFiles = new Set();
  const label = { vehicle: (id) => `Unit ${(db.prepare('SELECT unit_number FROM vehicles WHERE id = ?').get(id) || {}).unit_number || id}`,
    employee: (id) => { const u = db.prepare('SELECT legal_name, employee_number FROM users WHERE id = ?').get(id); return u ? `${u.legal_name} ${u.employee_number}` : `#${id}`; },
    job: (id) => (db.prepare('SELECT number FROM jobs WHERE id = ?').get(id) || {}).number || `#${id}`,
    location: (id) => (db.prepare('SELECT name FROM locations WHERE id = ?').get(id) || {}).name || `#${id}` };
  const lists = { job: pc.jobs || [], vehicle: pc.vehicles || [], employee: [...new Set([...(pc.employees || []), ...(pc.drivers || [])])], location: pc.locations || [] };

  const addReport = (cat, title, key, extra = {}) => {
    const def = REPORTS.find((x) => x.key === key);
    if (!def) return;
    if (!canRun(preq.user, def)) { skipped.push(`${cat.label}: ${title} (you are not authorized to run this report)`); return; }
    const base = { ...extra };
    if (def.filters.includes('from') && pc.from) base.from = pc.from;
    if (def.filters.includes('to') && pc.to) base.to = pc.to;
    // Run once per selected job, vehicle, employee or location (the first one this report can filter by); otherwise once for everything.
    const dim = ['job', 'vehicle', 'employee', 'location'].find((d) => def.filters.includes(d) && lists[d].length);
    const runs = dim ? lists[dim].map((id) => ({ f: { ...base, [dim]: id }, related: label[dim](id) })) : [{ f: base, related: '' }];
    for (const x of runs) {
      let count = null; let error = null;
      try { count = def.run({ db, f: x.f, user: preq.user, PERMISSIONS, svc: req.app.locals.svc }).rows.length; } catch (e) { error = e.message; }
      reports.push({ id: `r:${key}:${Object.entries(x.f).map(([k, v]) => `${k}=${v}`).join('&')}`, cat: cat.key, folder: cat.folder, title: x.related ? `${title} - ${x.related}` : title, key, f: x.f, related: x.related, count, error });
    }
  };
  const addFile = (cat, row, meta) => {
    if (seenFiles.has(row.id)) return;
    seenFiles.add(row.id);
    files.push({ id: `f:${row.id}`, cat: cat.key, folder: cat.folder, row, image: /^image\//.test(row.mime), ...meta });
  };
  const docFiles = (cat, categories) => {
    const locs = lists.location;
    const docs = db.prepare(`SELECT * FROM documents WHERE category IN (${categories.map(() => '?').join(',')}) ORDER BY category, title`).all(...categories)
      .filter((d) => require('./routes/documents').canManageDoc(preq.user, d))
      .filter((d) => !locs.length || !d.location_id || locs.includes(d.location_id))
      .filter((d) => !lists.vehicle.length || !d.vehicle_id || lists.vehicle.includes(d.vehicle_id))
      .filter((d) => !lists.employee.length || !d.subject_user_id || lists.employee.includes(d.subject_user_id));
    for (const d of docs) {
      const vers = db.prepare('SELECT dv.version, dv.created_at v_at, dv.effective_date v_eff, f.* FROM document_versions dv JOIN files f ON f.id = dv.file_id WHERE dv.document_id = ? ORDER BY dv.version').all(d.id);
      // Each version in effect during the period, plus the current one.
      for (const v of vers) {
        if (!(v.version === d.current_version || inRange(v.v_at, pc))) continue;
        const rel = d.vehicle_id ? label.vehicle(d.vehicle_id) : d.subject_user_id ? label.employee(d.subject_user_id) : d.location_id ? label.location(d.location_id) : 'Company';
        addFile(cat, v, { sub: short(d.category, 50), title: `${d.number} ${d.title} (version ${v.version})`, related: rel, date: (v.v_eff || d.effective_date || v.v_at || '').slice(0, 10),
          status: `${d.status === 'archived' ? 'Archived' : v.version === d.current_version ? 'Current version' : 'Earlier version'}${d.is_regulatory ? `; ${d.verification_status === 'verified' ? 'Verified' : d.verification_status === 'pending' ? 'Pending verification' : 'Not applicable'}` : ''}${d.expiration_date ? `; expires ${d.expiration_date}` : ''}`,
          name: `${(v.v_eff || d.effective_date || v.v_at || '').slice(0, 10)} ${d.number} v${v.version} ${short(rel, 30)} - ${short(v.original_name)}` });
      }
    }
  };
  const vehSql = lists.vehicle.length ? ` AND vehicle_id IN (${lists.vehicle.map(Number).join(',')})` : '';
  const gather = {
    dq: (cat) => {
      const who = lists.employee.length ? lists.employee : db.prepare('SELECT user_id FROM driver_profiles').all().map((x) => x.user_id);
      for (const uid of who) {
        for (const r of db.prepare('SELECT r.*, t.name item FROM dq_records r JOIN dq_item_types t ON t.id = r.item_type_id WHERE r.user_id = ?').all(uid)) {
          for (const row of ops.filesFor(db, 'dq_record', r.id)) addFile(cat, row, { sub: short(label.employee(uid), 50), title: `${r.number} ${r.item}`, related: label.employee(uid), date: r.issued_date || r.created_at.slice(0, 10),
            status: `${r.status === 'active' ? 'Current' : r.status}; ${r.verification_status}${r.expires_date ? `; expires ${r.expires_date}` : ''}`, name: `${(r.issued_date || r.created_at).slice(0, 10)} ${r.number} ${short(r.item, 30)} - ${short(row.original_name)}` });
        }
      }
    },
    vehicle_docs: (cat) => {
      const docs = db.prepare(`SELECT * FROM documents WHERE vehicle_id IS NOT NULL${vehSql}`).all().filter((d) => require('./routes/documents').canManageDoc(preq.user, d));
      docFiles(cat, [...new Set(docs.map((d) => d.category))].filter((c) => c !== 'Vehicle Registration'));
    },
    inspections: (cat) => {
      for (const row of db.prepare(`SELECT f.*, i.number rec, i.inspection_date d, i.kind, v.unit_number FROM files f JOIN inspections i ON f.entity_type = 'inspection' AND f.entity_id = i.id JOIN vehicles v ON v.id = i.vehicle_id
        WHERE f.archived_at IS NULL${vehSql.replace('vehicle_id', 'i.vehicle_id')} AND (? IS NULL OR i.inspection_date >= ?) AND (? IS NULL OR i.inspection_date <= ?) ORDER BY i.inspection_date`).all(pc.from || null, pc.from || null, pc.to || null, pc.to || null)) {
        addFile(cat, row, { sub: `Unit ${short(row.unit_number, 20)}`, title: `${row.rec} ${row.kind === 'pre' ? 'pre-trip' : 'post-trip'} photo`, related: `Unit ${row.unit_number}`, date: row.d, status: 'Original upload', name: `${row.d} ${row.rec} Unit ${short(row.unit_number, 10)} - ${short(row.original_name)}` });
      }
    },
    maintenance: (cat) => {
      const rows = db.prepare(`SELECT f.*, m.number rec, m.vehicle_id FROM files f JOIN maintenance_requests m ON f.entity_type = 'maintenance_request' AND f.entity_id = m.id WHERE f.archived_at IS NULL${vehSql.replace('vehicle_id', 'm.vehicle_id')}
        UNION ALL SELECT f.*, 'SVC-' || r.id rec, r.vehicle_id FROM files f JOIN maintenance_records r ON f.entity_type = 'maintenance_record' AND f.entity_id = r.id WHERE f.archived_at IS NULL${vehSql.replace('vehicle_id', 'r.vehicle_id')}
        UNION ALL SELECT f.*, 'EXP' rec, f.entity_id vehicle_id FROM files f WHERE f.purpose = 'vehicle_expense' AND f.archived_at IS NULL${lists.vehicle.length ? ` AND f.entity_id IN (${lists.vehicle.map(Number).join(',')})` : ''}`).all();
      for (const row of rows) if (inRange(row.uploaded_at, pc)) addFile(cat, row, { sub: row.vehicle_id ? short(label.vehicle(row.vehicle_id), 20) : 'General', title: `${row.rec} ${row.label || row.purpose.replace(/_/g, ' ')}`, related: row.vehicle_id ? label.vehicle(row.vehicle_id) : '', date: row.uploaded_at.slice(0, 10), status: 'Original upload', name: `${row.uploaded_at.slice(0, 10)} ${row.rec} - ${short(row.original_name)}` });
    },
    equipment: (cat) => {
      for (const row of db.prepare(`SELECT f.*, c.vehicle_id FROM files f JOIN equipment_checks c ON f.entity_type = 'equipment_check' AND f.entity_id = c.id WHERE f.archived_at IS NULL${vehSql.replace('vehicle_id', 'c.vehicle_id')}`).all()) {
        if (inRange(row.uploaded_at, pc)) addFile(cat, row, { sub: short(label.vehicle(row.vehicle_id), 20), title: `Equipment checklist photo`, related: label.vehicle(row.vehicle_id), date: row.uploaded_at.slice(0, 10), status: 'Original upload', name: `${row.uploaded_at.slice(0, 10)} equipment check - ${short(row.original_name)}` });
      }
    },
    duty: (cat) => jobFiles(cat, ['duty_record']),
    job_docs: (cat) => jobFiles(cat, ['job_document']),
    certs: (cat) => {
      for (const c of db.prepare('SELECT * FROM certifications').all()) {
        if (lists.employee.length && !lists.employee.includes(c.user_id)) continue;
        for (const row of ops.filesFor(db, 'certification', c.id)) addFile(cat, row, { sub: short(label.employee(c.user_id), 50), title: `${c.number} ${c.name}`, related: label.employee(c.user_id), date: c.issued_date || c.created_at.slice(0, 10), status: `${c.status}${c.expires_date ? `; expires ${c.expires_date}` : ''}`, name: `${(c.issued_date || c.created_at).slice(0, 10)} ${c.number} - ${short(row.original_name)}` });
      }
    },
    policies: (cat) => docFiles(cat, ['Company Policies', 'Employee Handbook', 'Safety Procedures', 'Driving and Vehicle Policies', 'Standard Operating Procedures', 'Customer Service Standards', 'Emergency Procedures']),
    incidents: (cat) => {
      for (const i of db.prepare("SELECT * FROM incidents WHERE status <> 'Draft' ORDER BY id").all()) {
        if (!inRange(i.occurred_at || i.submitted_at, pc)) continue;
        if (lists.vehicle.length && !lists.vehicle.includes(i.vehicle_id)) continue;
        if (lists.job.length && !lists.job.includes(i.job_id)) continue;
        if (lists.location.length && !lists.location.includes(i.location_id)) continue;
        const fl = ops.filesFor(db, 'incident', i.id);
        if (INJURY.includes(i.category) && !pc.include_medical) { if (fl.length) restricted.push(`${i.number} (${i.category}): ${fl.length} photo/document file${fl.length > 1 ? 's' : ''} withheld because they may show injury or medical information`); continue; }
        fl.forEach((row) => addFile(cat, row, { sub: i.number, title: `${i.number} ${i.category}: ${row.label || 'file'}`, related: [i.vehicle_id && label.vehicle(i.vehicle_id), i.job_id && label.job(i.job_id)].filter(Boolean).join(', '), date: (i.occurred_at || i.submitted_at || '').slice(0, 10), status: i.status, name: `${(i.occurred_at || i.submitted_at || '').slice(0, 10)} ${i.number} - ${short(row.original_name)}` }));
      }
    },
    scope_revised: (cat) => scopeFiles(cat, (l) => l === 'Signed revised estimate'),
    scope_auth: (cat) => scopeFiles(cat, (l) => l === 'Customer authorization'),
    scope_other: (cat) => scopeFiles(cat, (l) => !['Signed revised estimate', 'Customer authorization'].includes(l)),
    case: (cat) => {
      if (!pkg.case_id) return;
      for (const row of ops.filesFor(db, 'audit_case', pkg.case_id)) addFile(cat, row, { sub: 'Audit case correspondence', title: row.label || row.original_name, related: '', date: row.uploaded_at.slice(0, 10), status: 'Original upload', name: `${row.uploaded_at.slice(0, 10)} - ${short(row.original_name)}` });
    },
    corrective: (cat) => {
      for (const a of db.prepare('SELECT * FROM corrective_actions').all()) {
        if (!inRange(a.identified_date, pc) && !(a.completed_at && inRange(a.completed_at, pc))) continue;
        if (lists.vehicle.length && a.vehicle_id && !lists.vehicle.includes(a.vehicle_id)) continue;
        for (const row of ops.filesFor(db, 'corrective_action', a.id)) addFile(cat, row, { sub: a.number, title: `${a.number} ${row.label || 'evidence'}`, related: [a.vehicle_id && label.vehicle(a.vehicle_id), a.user_id && label.employee(a.user_id), a.job_id && label.job(a.job_id)].filter(Boolean).join(', '), date: row.uploaded_at.slice(0, 10), status: a.status, name: `${row.uploaded_at.slice(0, 10)} ${a.number} - ${short(row.original_name)}` });
      }
    },
  };
  function jobFiles(cat, purposes) {
    const jobs = db.prepare('SELECT * FROM jobs ORDER BY job_date').all().filter((j) => (lists.job.length ? lists.job.includes(j.id) : (!pc.from || j.job_date >= pc.from) && (!pc.to || j.job_date <= pc.to)) && (!lists.location.length || lists.location.includes(j.location_id)) && (!lists.vehicle.length || lists.vehicle.includes(j.vehicle_id)));
    for (const j of jobs) for (const row of ops.filesFor(db, 'job', j.id).filter((f) => purposes.includes(f.purpose))) addFile(cat, row, { sub: j.number, title: `${j.number} ${row.label || row.purpose.replace(/_/g, ' ')}`, related: `${j.number}${j.job_ref ? ` (${j.job_ref})` : ''}`, date: j.job_date, status: j.status, name: `${j.job_date} ${j.number} - ${short(row.original_name)}` });
  }
  function scopeFiles(cat, want) {
    for (const s of db.prepare('SELECT s.*, j.number job_number, j.location_id FROM scope_changes s LEFT JOIN jobs j ON j.id = s.job_id ORDER BY s.id').all()) {
      if (!inRange(s.identified_at, pc)) continue;
      if (lists.job.length && !lists.job.includes(s.job_id)) continue;
      if (lists.location.length && s.location_id && !lists.location.includes(s.location_id)) continue;
      for (const row of ops.filesFor(db, 'scope_change', s.id).filter((f) => want(f.label || ''))) addFile(cat, row, { sub: s.number, title: `${s.number} ${row.label || 'file'}`, related: s.job_number || s.job_ref || '', date: s.identified_at.slice(0, 10), status: s.status, name: `${s.identified_at.slice(0, 10)} ${s.number} ${short(s.job_number || s.job_ref || '', 20)} - ${short(row.original_name)}` });
    }
  }

  for (const cat of cats) {
    for (const [t, k, extra] of cat.reports) addReport(cat, t, k, extra);
    if (cat.docs) docFiles(cat, cat.docs);
    if (cat.files && gather[cat.files]) gather[cat.files](cat);
  }
  for (const k of pc.extra_reports || []) {
    const def = REPORTS.find((x) => x.key === k && !x.hidden);
    if (def) addReport({ key: 'extra', folder: '18', label: 'Additional requested records' }, def.title, k);
  }
  // Folder 17: gaps for the selected records (always included so missing documentation is never hidden).
  const gaps = C.gaps(db).filter((g) => (!lists.vehicle.length || !g.vehicle_id || lists.vehicle.includes(g.vehicle_id))
    && (!lists.employee.length || !g.user_id || lists.employee.includes(g.user_id)) && (!lists.job.length || !g.job_id || lists.job.includes(g.job_id)));
  // Requested items an administrator marked as kept outside Crew Central.
  const external = [
    ...gaps.filter((g) => g.exception && g.exception.kind === 'external').map((g) => `${g.record}: kept in ${g.exception.external_system || 'an external system'}${g.exception.external_location ? ` (${g.exception.external_location})` : ''}`),
    ...(pkg.case_id ? db.prepare("SELECT description, note FROM audit_case_tasks WHERE case_id = ? AND status = 'External records'").all(pkg.case_id).map((t) => `${t.description}${t.note ? `: ${t.note}` : ''}`) : []),
  ];
  if (!pc.include_medical) restricted.push('Injury and medical details in incident reports (left out of every incident report)');
  restricted.push('Employee messages and group chats (never included automatically)', 'Confidential management notes (never included automatically)');
  const excl = json(pkg.exclusions_json, {});
  const exSet = new Set([...(excl.reports || []), ...(excl.files || [])]);
  return { pc, reports, files, gaps, external, restricted, skipped, excluded: exSet, cats,
    totals: { records: reports.filter((x) => !exSet.has(x.id)).reduce((a, x) => a + (x.count || 0), 0), reports: reports.filter((x) => !exSet.has(x.id)).length, documents: files.filter((x) => !exSet.has(x.id)).length,
      photos: files.filter((x) => !exSet.has(x.id) && x.image).length, missing: gaps.filter((g) => !g.exception && g.status === 'Missing').length, incomplete: gaps.filter((g) => !g.exception && g.status !== 'Missing').length,
      excluded: exSet.size, restricted: restricted.length, external: external.length } };
}

// ---------- Generation ----------
function coverPdf(req, pkg, p, number, extra) {
  const { db, settings, uploadDir } = req.app.locals; const s = settings();
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'LETTER', margin: 54, info: { Title: `${pkg.name} - Audit package ${pkg.number}`, Author: s.company_name } });
    const bufs = []; doc.on('data', (b) => bufs.push(b)); doc.on('end', () => resolve(Buffer.concat(bufs))); doc.on('error', reject);
    if (s.logo_file_id) { const lf = db.prepare('SELECT stored_name FROM files WHERE id = ?').get(Number(s.logo_file_id)); try { if (lf) doc.image(path.join(uploadDir, lf.stored_name), { fit: [180, 80] }); } catch { /* logo optional */ } }
    doc.moveDown(1);
    if (pkg.practice) { doc.fillColor('#b00020').fontSize(14).text('SIMULATED INTERNAL AUDIT - PRACTICE PACKAGE - NOT FOR SUBMISSION', { align: 'center' }).moveDown(0.5); }
    doc.fillColor('#0b5cab').fontSize(22).text(s.company_name).moveDown(0.2);
    doc.fillColor('#23272b').fontSize(16).text('Regulatory Audit Documentation Package').moveDown(1);
    const line = (k, v) => { doc.fontSize(10).fillColor('#555').text(k, { continued: true }).fillColor('#000').text(`  ${v || '(not recorded)'}`); };
    line('Company legal name:', s.company_name); line('Operating authority identifiers:', s.operating_authority); line('Company contact:', [s.company_address, s.company_phone, s.company_email].filter(Boolean).join(' · '));
    doc.moveDown(0.6);
    line('Audit name:', pkg.name); line('Regulatory authority:', pkg.authority); line('Audit / request reference:', pkg.reference); line('Reporting period:', `${pkg.period_from ? fmtDate(pkg.period_from) : 'Beginning of records'} to ${pkg.period_to ? fmtDate(pkg.period_to) : 'date generated'}`);
    line('Date generated:', fmtDateTime(nowIso())); line('Prepared by:', `${displayName(req.user)} [${req.user.employee_number}]`); line('Package identification number:', `${number} (version ${pkg.version})`);
    if (extra.caseNumber) line('Audit case:', extra.caseNumber);
    doc.moveDown(1).fontSize(12).fillColor('#0b5cab').text('Contents').moveDown(0.3).fillColor('#000');
    for (const [folder, n] of extra.folderCounts) doc.fontSize(10).text(`${folder}: ${n} file${n === 1 ? '' : 's'}`);
    doc.moveDown(0.6).fontSize(10).text(`Summary: ${p.totals.reports} generated reports covering ${p.totals.records} records; ${p.totals.documents} original supporting documents (${p.totals.photos} photographs); ${p.totals.missing} missing and ${p.totals.incomplete} incomplete or outstanding items listed in folder 17.`);
    if (extra.failures.length) doc.moveDown(0.4).fillColor('#b00020').text(`${extra.failures.length} item(s) could not be exported and are listed in folder 17. They were not silently omitted.`).fillColor('#000');
    doc.moveDown(1).fontSize(8).fillColor('#555').text(C.DISCLAIMER).moveDown(0.3).text(s.report_confidentiality).moveDown(0.3)
      .text('Original uploaded documents are preserved alongside generated summaries. SHA256SUMS.txt lists a checksum for every file in this package so recipients can confirm nothing changed after export.');
    doc.end();
  });
}

async function generate(req, pkg) {
  const { db, uploadDir, settings } = req.app.locals;
  const { reportFile } = require('./routes/reports');
  const { toPdf, toXlsx, toCsv } = require('./reports/render');
  const p = plan(req, pkg);
  const preq = packageReq(req, p.pc);
  const formats = (p.pc.formats || ['pdf']).filter((f) => FORMATS.some(([k]) => k === f));
  if (!formats.length) formats.push('pdf');
  const root = `BackBreakersNW_${pkg.practice ? 'PRACTICE_' : ''}UTC_Audit_${pkg.period_from || 'start'}_to_${pkg.period_to || pacificToday()}`;
  const entries = []; const failures = []; const items = []; let seq = 1;
  const docNo = () => `${pkg.number}-${String(seq++).padStart(4, '0')}`;
  const sum = (b) => crypto.createHash('sha256').update(b).digest('hex');
  const catLabel = (k) => (CATEGORIES.find((c) => c.key === k) || { label: 'Additional requested records' }).label;
  // Generated reports
  let n = 1;
  for (const rp of p.reports) {
    if (p.excluded.has(rp.id)) continue;
    const folder = folderName(rp.folder); const base = `${String(n++).padStart(3, '0')} ${ops.safeName(rp.title).slice(0, 80)}`;
    for (const fmt of formats) {
      try {
        const out = await reportFile(preq, rp.key, rp.f, fmt);
        const name = `${base}.${fmt}`;
        entries.push({ path: `${root}/${folder}/${name}`, buf: out.buf });
        items.push({ doc_number: docNo(), title: rp.title, category: catLabel(rp.cat), related: rp.related, record_date: `${pkg.period_from || 'start'} to ${pkg.period_to || 'generation'}`, filename: name, folder, record_status: `Generated summary (${out.rows} records)`, source: 'generated', report_number: out.number, sha256: sum(out.buf), bytes: out.buf.length });
      } catch (e) { failures.push(`${folder}/${base}.${fmt}: report could not be generated (${e.message})`); }
    }
  }
  // Original supporting files, checked against the checksum recorded at upload
  const used = new Set();
  for (const f of p.files) {
    if (p.excluded.has(f.id)) continue;
    const folder = `${folderName(f.folder)}/Supporting documents${f.sub ? `/${f.sub}` : ''}`;
    let name = `${f.name || f.row.original_name}`.trim(); const ext = path.extname(f.row.original_name) || path.extname(f.row.stored_name);
    if (ext && !name.toLowerCase().endsWith(ext.toLowerCase())) name += ext;
    while (used.has(`${folder}/${name}`)) name = name.replace(/(\.[^.]*)?$/, (m) => ` (${f.row.id})${m}`);
    used.add(`${folder}/${name}`);
    const full = path.join(uploadDir, path.basename(f.row.stored_name));
    let buf = null;
    try { buf = fs.readFileSync(full); } catch { failures.push(`${folder}/${name}: original file is missing from storage (file id ${f.row.id})`); continue; }
    const actual = sum(buf);
    if (actual !== f.row.sha256) failures.push(`${folder}/${name}: checksum does not match the one recorded at upload (file id ${f.row.id}); included as found`);
    entries.push({ path: `${root}/${folder}/${name}`, buf });
    items.push({ doc_number: docNo(), title: f.title, category: catLabel(f.cat), related: f.related, record_date: f.date, filename: name, folder, record_status: f.status, source: 'original upload', source_file_id: f.row.id, sha256: actual, bytes: buf.length, refs: `Uploaded ${fmtDateTime(f.row.uploaded_at)}; recorded checksum ${f.row.sha256}` });
  }
  // Folder 17: missing or outstanding documentation, exceptions, external records and failures
  const f17 = folderName('17');
  const gapResult = { columns: [{ key: 'status', label: 'Status', w: 0.8 }, { key: 'record', label: 'Missing or flagged record', w: 1.8 }, { key: 'employee', label: 'Employee', w: 1.1 }, { key: 'vehicle', label: 'Vehicle', w: 0.6 }, { key: 'job', label: 'Job', w: 0.6 }, { key: 'expected', label: 'Expected by', w: 0.7 }, { key: 'reason', label: 'Reason flagged', w: 1.8 }, { key: 'assigned', label: 'Responsible', w: 0.9 }, { key: 'action', label: 'Corrective action required', w: 1.6 }],
    rows: p.gaps.map((g) => ({ status: g.exception ? `${g.shown} (documented)` : g.status, record: `${g.record} [${g.req_number}]`, employee: g.employee, vehicle: g.vehicle, job: g.job, expected: fmtDate(g.expected), reason: g.exception ? `${g.reason} Exception: ${g.exception.reason}` : g.reason, assigned: g.assigned, action: g.ca ? `${g.action} (corrective action ${g.ca.number}: ${g.ca.status})` : g.action })) };
  const meta = { companyName: settings().company_name, title: 'Missing or Outstanding Documentation', number: pkg.number, period: `${pkg.period_from || 'Beginning of records'} to ${pkg.period_to || 'date generated'}`, filtersText: 'Records selected for this audit package', generatedAt: fmtDateTime(nowIso()), generatedBy: `${displayName(req.user)} [${req.user.employee_number}]`, confidentiality: settings().report_confidentiality, confidentialityShort: 'CONFIDENTIAL', footer: settings().report_footer, logoPath: null };
  const gpdf = await toPdf(gapResult, meta); const gx = Buffer.from(await toXlsx(gapResult, meta));
  for (const [nm, b] of [['Missing and outstanding documentation.pdf', gpdf], ['Missing and outstanding documentation.xlsx', gx]]) {
    entries.push({ path: `${root}/${f17}/${nm}`, buf: b });
    items.push({ doc_number: docNo(), title: 'Missing and outstanding documentation', category: 'Missing or outstanding documentation', related: '', record_date: pacificToday(), filename: nm, folder: f17, record_status: `${p.totals.missing} missing, ${p.totals.incomplete} incomplete or outstanding`, source: 'generated', sha256: sum(b), bytes: b.length });
  }
  const excludedList = [...p.reports.filter((x) => p.excluded.has(x.id)).map((x) => `Report: ${x.title}`), ...p.files.filter((x) => p.excluded.has(x.id)).map((x) => `File: ${x.title} (${x.row.original_name})`)];
  const exReason = json(pkg.exclusions_json, {}).reason;
  const notes = [`${settings().company_name} - audit package ${pkg.number} (version ${pkg.version})`, '',
    'RECORDS REQUIRING RETRIEVAL FROM OUTSIDE CREW CENTRAL', ...(p.external.length ? p.external.map((x) => `- ${x}`) : ['- None recorded']), '',
    'RECORDS REMOVED BY THE PREPARING ADMINISTRATOR', ...(excludedList.length ? [...excludedList.map((x) => `- ${x}`), exReason ? `Reason: ${exReason}` : ''] : ['- None']), '',
    'RESTRICTED RECORDS NOT INCLUDED AUTOMATICALLY', ...p.restricted.map((x) => `- ${x}`), '',
    'REPORTS NOT INCLUDED (PERMISSION)', ...(p.skipped.length ? p.skipped.map((x) => `- ${x}`) : ['- None']), '',
    'EXPORT FAILURES (not silently omitted; generate a new version to retry)', ...(failures.length ? failures.map((x) => `- ${x}`) : ['- None']), ''];
  const nb = Buffer.from(notes.join('\r\n'));
  entries.push({ path: `${root}/${f17}/Exclusions, external records and export failures.txt`, buf: nb });
  items.push({ doc_number: docNo(), title: 'Exclusions, external records and export failures', category: 'Missing or outstanding documentation', related: '', record_date: pacificToday(), filename: 'Exclusions, external records and export failures.txt', folder: f17, record_status: `${failures.length} failure(s)`, source: 'generated', sha256: sum(nb), bytes: nb.length });

  // Folder 00: cover page and master index (PDF and spreadsheet)
  const f00 = folderName('00');
  const folderCounts = [...new Set(items.map((i) => i.folder.split('/')[0]))].sort().map((fd) => [fd, items.filter((i) => i.folder.startsWith(fd)).length]);
  const cs = pkg.case_id ? db.prepare('SELECT number, name FROM audit_cases WHERE id = ?').get(pkg.case_id) : null;
  const cover = await coverPdf(req, pkg, p, pkg.number, { folderCounts, failures, caseNumber: cs ? `${cs.number} ${cs.name}` : null });
  const idx = { columns: [{ key: 'doc_number', label: 'Document ID', w: 1 }, { key: 'title', label: 'Document title', w: 2 }, { key: 'category', label: 'Category', w: 1.2 }, { key: 'related', label: 'Employee, vehicle or job', w: 1.1 }, { key: 'record_date', label: 'Record date', w: 0.8 },
    { key: 'filename', label: 'Filename', w: 1.8 }, { key: 'folder', label: 'Folder', w: 1.4 }, { key: 'record_status', label: 'Record status', w: 1.1 }, { key: 'refs', label: 'Supporting references', w: 1.2 }],
  rows: items.map((i) => ({ ...i, refs: i.report_number ? `Report run ${i.report_number}` : i.refs || '' })) };
  const im = { ...meta, title: 'Master Document Index', filtersText: `Audit: ${pkg.name}; authority: ${pkg.authority || ''}; reference: ${pkg.reference || ''}` };
  const ipdf = await toPdf(idx, im); const ixlsx = Buffer.from(await toXlsx(idx, im)); const icsv = Buffer.from(toCsv(idx));
  entries.unshift({ path: `${root}/${f00}/Master document index.csv`, buf: icsv });
  entries.unshift({ path: `${root}/${f00}/Master document index.xlsx`, buf: ixlsx });
  entries.unshift({ path: `${root}/${f00}/Master document index.pdf`, buf: ipdf });
  entries.unshift({ path: `${root}/${f00}/Audit cover page.pdf`, buf: cover });
  const readme = Buffer.from([`${settings().company_name}`, `${pkg.practice ? 'SIMULATED INTERNAL AUDIT - PRACTICE PACKAGE - NOT FOR SUBMISSION\r\n' : ''}Audit package ${pkg.number} (version ${pkg.version})`, `Audit: ${pkg.name}`, `Regulatory authority: ${pkg.authority || ''}`, `Reference: ${pkg.reference || ''}`,
    `Reporting period: ${pkg.period_from || 'beginning of records'} to ${pkg.period_to || 'date generated'}`, `Generated: ${fmtDateTime(nowIso())} by ${displayName(req.user)}`, '',
    'Start with "00 - Audit Cover Page and Document Index". Every file in this package is listed in the master index with its folder, record date and status.',
    'Folders appear only for the categories selected for this request. Folder 17 lists missing or outstanding documentation, records kept outside Crew Central, anything removed by the preparing administrator, and any export failures.',
    'SHA256SUMS.txt lists a checksum for every file. For original uploads the index also shows the checksum recorded when the file was first uploaded.', '', C.DISCLAIMER, settings().report_confidentiality, ''].join('\r\n'));
  entries.unshift({ path: `${root}/00_README.txt`, buf: readme });
  const sums = Buffer.from(entries.map((e) => `${sum(e.buf)}  ${e.path.slice(root.length + 1)}`).join('\n') + '\n');
  entries.push({ path: `${root}/SHA256SUMS.txt`, buf: sums });

  // Write the ZIP to private storage and record it.
  const stored = `${crypto.randomBytes(16).toString('hex')}.zip`;
  const full = path.join(uploadDir, stored);
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(full); const zip = new ZipArchive({ zlib: { level: 6 } });
    out.on('close', resolve); zip.on('error', reject); out.on('error', reject);
    zip.pipe(out);
    for (const e of entries) zip.append(e.buf, { name: e.path, date: new Date() });
    zip.finalize();
  });
  const zbuf = fs.readFileSync(full); const zsha = sum(zbuf);
  const now = nowIso();
  db.transaction(() => {
    const fid = Number(db.prepare(`INSERT INTO files (stored_name, original_name, mime, size, sha256, purpose, entity_type, entity_id, uploaded_by, uploaded_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(stored, `${root}_${pkg.number}.zip`, 'application/zip', zbuf.length, zsha, 'audit_package', 'audit_package', pkg.id, req.user.id, now).lastInsertRowid);
    const ins = db.prepare('INSERT INTO audit_package_items (package_id, doc_number, title, category, related, record_date, filename, folder, record_status, source, source_file_id, report_number, sha256, bytes, refs) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const i of items) ins.run(pkg.id, i.doc_number, i.title, i.category, i.related || null, i.record_date || null, i.filename, i.folder, i.record_status || null, i.source, i.source_file_id || null, i.report_number || null, i.sha256, i.bytes, i.refs || null);
    db.prepare(`UPDATE audit_packages SET status = 'Generated', generated_at = ?, generated_by = ?, file_id = ?, zip_sha256 = ?, zip_bytes = ?, counts_json = ?, failures_json = ?, missing_json = ?, excluded_json = ?, updated_at = ? WHERE id = ? AND status = 'Draft'`)
      .run(now, req.user.id, fid, zsha, zbuf.length, JSON.stringify({ ...p.totals, files: items.length, folders: folderCounts }), JSON.stringify(failures),
        JSON.stringify(p.gaps.map((g) => ({ status: g.exception ? g.shown : g.status, record: g.record, employee: g.employee, vehicle: g.vehicle, job: g.job, reason: g.reason }))),
        JSON.stringify({ removed: excludedList, reason: exReason || null, restricted: p.restricted, skipped: p.skipped, external: p.external }), now, pkg.id);
    if (pkg.case_id) db.prepare('INSERT INTO audit_case_events (case_id, actor_id, at, kind, comment) VALUES (?,?,?,?,?)').run(pkg.case_id, req.user.id, now, 'package generated', `${pkg.number} version ${pkg.version}: ${items.length} files${failures.length ? `, ${failures.length} export failure(s)` : ''}`);
  })();
  return { items: items.length, failures, sha: zsha };
}

module.exports = { FOLDERS, CATEGORIES, FORMATS, RESTRICTED, plan, generate, folderName };
