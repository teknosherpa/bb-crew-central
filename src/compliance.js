'use strict';
// UTC Audit and Compliance Center engine (spec Part Seven §31-40): gap analysis against requirements configured by
// management, dashboard status counts, the renewal calendar and preservation holds.
// This is an internal documentation tool. Nothing here decides that the company is "compliant"; it only reports
// which expected records are on file, missing, expired or waiting for verification.
const { html, nowIso, pacificToday, displayName, fmtDate } = require('./util');
const ops = require('./ops');

const DISCLAIMER = 'Internal documentation and compliance management tool. A complete checklist here does not mean the company is legally compliant, and Crew Central is not a substitute for required official transportation records. Requirements are configured by BackBreakersNW management and should be confirmed against current regulations.';
const STATUSES = ['Current', 'Expiring Soon', 'Expired', 'Missing', 'Incomplete', 'Pending Verification', 'Verified', 'Not Applicable'];
const TONE = { Current: 'ok', 'Expiring Soon': 'important', Expired: 'critical', Missing: 'critical', Incomplete: 'urgent', 'Pending Verification': 'important', Verified: 'ok', 'Not Applicable': 'muted' };
const statusPill = (s) => html`<span class="pill ${TONE[s] || ''}">${s}</span>`;
const EXC_KINDS = { exception: 'Documented exception', not_applicable: 'Not applicable', external: 'Kept in an external system' };
const DRIVER_STATUS = { pending: ['Awaiting review', 'important'], authorized: ['Authorized driver', 'ok'], restricted: ['Authorized with restrictions', 'info'], suspended: ['Suspended from driving', 'critical'], not_authorized: ['Not authorized to drive', 'muted'] };
const CAN_DRIVE = ['authorized', 'restricted'];

// Check types management can configure. Each one reads existing Crew Central records; none creates records.
const CHECK_TYPES = {
  document: { label: 'A regulatory document must be on file, current and verified', params: ['category', 'per'] },
  driver_item: { label: 'Every authorized driver must have a current, verified qualification record', params: ['item_type_id'] },
  driver_assignment: { label: 'Drivers assigned to jobs must be authorized drivers', params: ['days'] },
  vehicle_date: { label: 'Every active vehicle must have a current date on file', params: ['field'] },
  inspections: { label: 'Scheduled pre-trip and post-trip inspections must be on record', params: ['days'] },
  defects: { label: 'Inspection defects must be corrected and documented', params: [] },
  pm: { label: 'Preventative maintenance must not be overdue', params: [] },
  training: { label: 'Assigned training must be completed on time and kept current', params: ['course_id'] },
  certification: { label: 'Employee certifications must be current', params: [] },
  doc_acks: { label: 'Required document acknowledgments must be completed', params: [] },
  scope_estimate: { label: 'Scope changes needing a revised estimate must have it documented', params: [] },
  scope_auth: { label: 'Approved scope changes must have customer authorization documented', params: [] },
  corrective: { label: 'Corrective actions must be completed by their target date', params: [] },
};
const VEHICLE_DATES = { registration_exp: 'Registration', annual_inspection_exp: 'Annual inspection' };

const json = (s, d = {}) => { try { return JSON.parse(s); } catch { return d; } };
const settingsOf = (db) => Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map((x) => [x.key, x.value]));
const nameOf = (db, id) => { if (!id) return ''; const u = db.prepare('SELECT legal_name, preferred_name FROM users WHERE id = ?').get(id); return u ? displayName(u) : ''; };
const empLabel = (u) => (u ? `${displayName(u)} [${u.employee_number}]` : '');
// Compliance views are company-wide; checks run with full visibility so nothing is silently left out.
function systemUser(db) {
  const { PERMISSIONS } = require('./perms');
  return { id: 0, legal_name: 'Compliance check', permissions: new Set(Object.keys(PERMISSIONS)) };
}

// ---------- Gap analysis ----------
function runCheck(db, req, ctx) {
  const today = ctx.today; const p = json(req.params_json); const out = [];
  const add = (key, x) => out.push({ key: `${req.check_type}:${key}`, ...x });
  const user = (id) => (id ? db.prepare('SELECT id, legal_name, preferred_name, employee_number, status FROM users WHERE id = ?').get(id) : null);
  switch (req.check_type) {
    case 'document': {
      const docsIn = (extra, ...args) => db.prepare(`SELECT * FROM documents WHERE status = 'active' AND category = ? ${extra} ORDER BY COALESCE(expiration_date, '9999-12-31') DESC`).all(p.category, ...args);
      const judge = (docs, key, label, extra) => {
        if (!docs.length) return add(key, { ...extra, record: `${p.category}: ${label}`, status: 'Missing', reason: 'No active document in this category is on file.' });
        const live = docs.filter((d) => !d.expiration_date || d.expiration_date >= today);
        if (!live.length) return add(key, { ...extra, record: `${docs[0].number} ${docs[0].title}`, status: 'Expired', expected: docs[0].expiration_date, reason: `Expired ${fmtDate(docs[0].expiration_date)}.`, link: `/admin/documents/${docs[0].id}` });
        if (!live.some((d) => d.verification_status !== 'pending')) return add(key, { ...extra, record: `${live[0].number} ${live[0].title}`, status: 'Pending Verification', reason: 'On file but not yet verified by an administrator.', link: `/admin/documents/${live[0].id}` });
      };
      if (p.per === 'vehicle') {
        for (const v of db.prepare("SELECT * FROM vehicles WHERE status <> 'retired' ORDER BY unit_number").all()) {
          if (ctx.location && v.location_id !== ctx.location) continue;
          judge(docsIn('AND vehicle_id = ?', v.id), `v${v.id}`, `Unit ${v.unit_number}`, { vehicle_id: v.id, vehicle: `Unit ${v.unit_number}` });
        }
      } else if (p.per === 'location') {
        for (const l of db.prepare("SELECT * FROM locations WHERE status = 'active' ORDER BY name").all()) {
          if (ctx.location && l.id !== ctx.location) continue;
          judge(docsIn('AND (location_id = ? OR location_id IS NULL)', l.id), `l${l.id}`, l.name, { location: l.name });
        }
      } else judge(docsIn(''), 'company', 'company-wide', {});
      break;
    }
    case 'driver_item': {
      const it = db.prepare('SELECT * FROM dq_item_types WHERE id = ?').get(p.item_type_id);
      if (!it) break;
      for (const d of drivers(db, { canDrive: true })) {
        if (ctx.location && !ops.userLocs(db, d.user_id).includes(ctx.location)) continue;
        const rec = db.prepare("SELECT * FROM dq_records WHERE user_id = ? AND item_type_id = ? AND status = 'active' ORDER BY COALESCE(expires_date, '9999-12-31') DESC, id DESC").get(d.user_id, it.id);
        const base = { user_id: d.user_id, employee: empLabel(d), link: `/compliance/drivers/${d.user_id}` };
        if (!rec) add(`${it.id}:u${d.user_id}`, { ...base, record: it.name, status: 'Missing', reason: 'No record of this item in the driver qualification file.' });
        else if (it.has_expiry && !rec.expires_date) add(`${it.id}:u${d.user_id}`, { ...base, record: `${it.name} (${rec.number})`, status: 'Incomplete', reason: 'No expiration date recorded.' });
        else if (rec.expires_date && rec.expires_date < today) add(`${it.id}:u${d.user_id}`, { ...base, record: `${it.name} (${rec.number})`, status: 'Expired', expected: rec.expires_date, reason: `Expired ${fmtDate(rec.expires_date)}.` });
        else if (rec.verification_status === 'rejected') add(`${it.id}:u${d.user_id}`, { ...base, record: `${it.name} (${rec.number})`, status: 'Missing', reason: 'The record on file was rejected at verification.' });
        else if (rec.verification_status === 'pending') add(`${it.id}:u${d.user_id}`, { ...base, record: `${it.name} (${rec.number})`, status: 'Pending Verification', reason: 'Recorded but not yet verified.' });
      }
      break;
    }
    case 'driver_assignment': {
      const from = ops.addDays(today, -(Number(p.days) || 30)); const to = ops.addDays(today, 14);
      const rows = db.prepare(`SELECT c.id, c.user_id, j.id job_id, j.number, j.job_date, j.location_id, dp.status dstatus FROM job_crew c JOIN jobs j ON j.id = c.job_id
        LEFT JOIN driver_profiles dp ON dp.user_id = c.user_id WHERE c.role = 'driver' AND c.removed_at IS NULL AND j.status <> 'cancelled' AND j.job_date BETWEEN ? AND ? ORDER BY j.job_date`).all(from, to);
      for (const r of rows) {
        if (ctx.location && r.location_id !== ctx.location) continue;
        if (CAN_DRIVE.includes(r.dstatus)) continue;
        add(`c${r.id}`, { user_id: r.user_id, employee: empLabel(user(r.user_id)), job_id: r.job_id, job: r.number, expected: r.job_date, record: 'Driver authorization', status: 'Missing',
          reason: `Assigned as driver on ${fmtDate(r.job_date)} but ${r.dstatus ? `driver status is "${DRIVER_STATUS[r.dstatus][0]}"` : 'there is no driver qualification file'}.`, link: `/jobs/${r.job_id}` });
      }
      break;
    }
    case 'vehicle_date': {
      const fld = VEHICLE_DATES[p.field] ? p.field : 'registration_exp';
      for (const v of db.prepare("SELECT * FROM vehicles WHERE status <> 'retired' ORDER BY unit_number").all()) {
        if (ctx.location && v.location_id !== ctx.location) continue;
        const base = { vehicle_id: v.id, vehicle: `Unit ${v.unit_number}`, link: `/admin/fleet/${v.id}` };
        if (!v[fld]) add(`${fld}:v${v.id}`, { ...base, record: `${VEHICLE_DATES[fld]} date`, status: 'Missing', reason: 'No date recorded on the vehicle.' });
        else if (v[fld] < today) add(`${fld}:v${v.id}`, { ...base, record: VEHICLE_DATES[fld], status: 'Expired', expected: v[fld], reason: `Expired ${fmtDate(v[fld])}.` });
      }
      break;
    }
    case 'inspections': {
      const { makeFleet } = require('./fleet'); const fleet = makeFleet(db); const st = ctx.settings;
      const to = ops.addDays(today, -1); const from = ops.addDays(today, -(Math.min(Number(p.days) || 30, 366)));
      const has = db.prepare(`SELECT 1 FROM inspections WHERE vehicle_id = ? AND kind = ? AND inspection_date = ? AND ${require('./pretrip').ALL_CHECKED} LIMIT 1`);
      const wd = (d) => new Date(`${d}T12:00:00Z`).getUTCDay();
      for (const v of db.prepare("SELECT * FROM vehicles WHERE status <> 'retired' ORDER BY unit_number").all()) {
        if (ctx.location && v.location_id !== ctx.location) continue;
        const days = fleet.requiredDays(v, st);
        const start = [from, v.acquired_date, v.created_at && v.created_at.slice(0, 10)].filter(Boolean).sort().pop();
        for (let d = start; d <= to; d = ops.addDays(d, 1)) {
          if (!days.has(wd(d))) continue;
          const s = fleet.statusOn(v.id, d, v.status);
          if (s === 'out_of_service' || s === 'retired') continue;
          for (const k of ['pre', 'post']) {
            if (!has.get(v.id, k, d)) add(`${k}:v${v.id}:${d}`, { vehicle_id: v.id, vehicle: `Unit ${v.unit_number}`, expected: d, record: `${k === 'pre' ? 'Pre-trip' : 'Post-trip'} inspection ${fmtDate(d)}`, status: 'Missing', reason: 'Scheduled inspection day with no complete inspection on record.', link: `/admin/fleet/${v.id}` });
          }
        }
      }
      break;
    }
    case 'defects': {
      for (const d of db.prepare(`SELECT d.*, i.number insp, v.unit_number, v.location_id FROM inspection_defects d JOIN inspections i ON i.id = d.inspection_id JOIN vehicles v ON v.id = d.vehicle_id
        WHERE (d.status = 'open' AND v.status <> 'retired') OR (d.status <> 'open' AND (d.resolution IS NULL OR TRIM(d.resolution) = ''))`).all()) {
        if (ctx.location && d.location_id !== ctx.location) continue;
        const base = { vehicle_id: d.vehicle_id, vehicle: `Unit ${d.unit_number}`, expected: d.created_at.slice(0, 10), link: `/admin/inspections` };
        if (d.status === 'open') add(`d${d.id}`, { ...base, record: `${d.critical ? 'CRITICAL ' : ''}defect: ${d.item} (${d.insp})`, status: 'Incomplete', reason: `Reported ${fmtDate(d.created_at)} and not yet corrected.` });
        else add(`d${d.id}`, { ...base, record: `Defect correction record: ${d.item} (${d.insp})`, status: 'Missing', reason: 'Marked resolved without a description of the correction.' });
      }
      break;
    }
    case 'pm': {
      for (const s of db.prepare(`SELECT s.*, v.unit_number, v.mileage, v.location_id FROM pm_schedules s JOIN vehicles v ON v.id = s.vehicle_id WHERE s.status = 'active' AND v.status <> 'retired'
        AND ((s.next_date IS NOT NULL AND s.next_date < ?) OR (s.next_mileage IS NOT NULL AND v.mileage >= s.next_mileage))`).all(today)) {
        if (ctx.location && s.location_id !== ctx.location) continue;
        add(`pm${s.id}:${s.next_date || s.next_mileage}`, { vehicle_id: s.vehicle_id, vehicle: `Unit ${s.unit_number}`, expected: s.next_date, record: `Preventative maintenance: ${s.name}`, status: 'Incomplete', assigned_id: s.responsible_id,
          reason: s.next_date && s.next_date < today ? `Was due ${fmtDate(s.next_date)}.` : `Was due at ${Number(s.next_mileage).toLocaleString()} miles.`, link: `/admin/fleet/${s.vehicle_id}` });
      }
      break;
    }
    case 'training': {
      const T = require('./training'); T.syncEnrollments(db);
      const rows = db.prepare(`SELECT e.*, c.title FROM training_enrollments e JOIN courses c ON c.id = e.course_id AND c.status = 'published' JOIN users u ON u.id = e.user_id AND u.status = 'active'
        WHERE e.removed_at IS NULL ${p.course_id ? 'AND e.course_id = ?' : ''}`).all(...(p.course_id ? [p.course_id] : []));
      for (const e of rows) {
        if (ctx.location && !ops.userLocs(db, e.user_id).includes(ctx.location)) continue;
        const s = T.status(db, e.course_id, e.user_id, e, today);
        if (!['Overdue', 'Expired'].includes(s.state)) continue;
        add(`e${e.id}`, { user_id: e.user_id, employee: empLabel(user(e.user_id)), record: `Training: ${e.title}`, status: s.state === 'Expired' ? 'Expired' : 'Incomplete',
          expected: s.state === 'Expired' ? s.completion.expires_on : e.due_date, reason: s.state === 'Expired' ? `Refresher was due ${fmtDate(s.completion.expires_on)}.` : `Was due ${fmtDate(e.due_date)}.`, link: `/admin/employees/${e.user_id}` });
      }
      break;
    }
    case 'certification': {
      for (const c of db.prepare("SELECT c.* FROM certifications c JOIN users u ON u.id = c.user_id AND u.status = 'active' WHERE c.status = 'active' AND c.expires_date IS NOT NULL AND c.expires_date < ?").all(today)) {
        if (ctx.location && !ops.userLocs(db, c.user_id).includes(ctx.location)) continue;
        add(`c${c.id}`, { user_id: c.user_id, employee: empLabel(user(c.user_id)), record: `Certification: ${c.name} (${c.number})`, status: 'Expired', expected: c.expires_date, reason: `Expired ${fmtDate(c.expires_date)}.`, link: '/admin/certifications' });
      }
      break;
    }
    case 'doc_acks': {
      for (const x of require('./routes/documents').docAckRows(db, ctx.location ? { location: ctx.location } : {})) {
        if (x.user_status !== 'active' || x.ack_status !== 'Overdue') continue;
        add(`${x.doc_id}:v${x.ack_version}:u${x.user_id}`, { user_id: x.user_id, employee: empLabel(x), record: `Acknowledgment: ${x.number} ${x.title}`, status: 'Incomplete', expected: x.due_at && x.due_at.slice(0, 10), reason: 'Acknowledgment is overdue.', link: `/admin/documents/${x.doc_id}` });
      }
      break;
    }
    case 'scope_estimate':
    case 'scope_auth': {
      const est = req.check_type === 'scope_estimate';
      const sql = est
        ? `SELECT s.*, j.number job_number, j.location_id FROM scope_changes s LEFT JOIN jobs j ON j.id = s.job_id WHERE s.revised_estimate_ref IS NULL
            AND EXISTS (SELECT 1 FROM scope_events e WHERE e.scope_id = s.id AND e.to_status IN ('Revised Estimate Required','Awaiting Customer Authorization'))
            AND NOT EXISTS (SELECT 1 FROM files f JOIN file_labels l ON l.file_id = f.id WHERE f.entity_type = 'scope_change' AND f.entity_id = s.id AND l.label IN ('Signed revised estimate','Customer authorization') AND f.archived_at IS NULL)`
        : `SELECT s.*, j.number job_number, j.location_id FROM scope_changes s LEFT JOIN jobs j ON j.id = s.job_id WHERE s.approved_at IS NOT NULL AND s.customer_auth_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM files f JOIN file_labels l ON l.file_id = f.id WHERE f.entity_type = 'scope_change' AND f.entity_id = s.id AND l.label = 'Customer authorization' AND f.archived_at IS NULL)`;
      for (const s of db.prepare(sql).all()) {
        if (ctx.location && s.location_id !== ctx.location) continue;
        add(`s${s.id}`, { job_id: s.job_id, job: s.job_number || s.job_ref || '', record: `${est ? 'Revised estimate' : 'Customer authorization'} for ${s.number}`, status: 'Missing', expected: s.identified_at.slice(0, 10),
          reason: est ? 'A revised estimate was required but no reference or signed estimate is on file.' : 'Approved, but no customer authorization is recorded.', link: `/scope-changes/${s.id}` });
      }
      break;
    }
    case 'corrective': {
      for (const a of db.prepare("SELECT * FROM corrective_actions WHERE status NOT IN ('Completed','Verified','Closed') AND target_date IS NOT NULL AND target_date < ?").all(today)) {
        add(`a${a.id}`, { user_id: a.user_id, employee: empLabel(user(a.user_id)), vehicle_id: a.vehicle_id, job_id: a.job_id, record: `Corrective action ${a.number}`, status: 'Incomplete', expected: a.target_date, assigned_id: a.responsible_id,
          reason: `Target date ${fmtDate(a.target_date)} has passed (status: ${a.status}).`, link: `/compliance/corrective/${a.id}` });
      }
      break;
    }
    default: break;
  }
  return out;
}

const activeExceptions = (db, today = pacificToday()) => db.prepare('SELECT e.*, u.legal_name, u.preferred_name FROM compliance_exceptions e LEFT JOIN users u ON u.id = e.recorded_by WHERE e.revoked_at IS NULL AND (e.expires_on IS NULL OR e.expires_on >= ?) ORDER BY e.id DESC').all(today);

// Every gap for the active requirements (or one requirement), with exceptions applied. Nothing is created or changed.
function gaps(db, { location = null, requirement = null, includeExcepted = true } = {}) {
  const today = pacificToday(); const settings = settingsOf(db);
  const reqs = db.prepare(`SELECT * FROM compliance_requirements WHERE ${requirement ? 'id = ?' : "status = 'active'"} ORDER BY id`).all(...(requirement ? [requirement] : []));
  const exc = new Map(); for (const e of activeExceptions(db, today)) if (!exc.has(e.gap_key)) exc.set(e.gap_key, e);
  const removed = new Set(db.prepare('SELECT gap_key FROM gap_removals').all().map((x) => x.gap_key));
  const vehicles = new Map(db.prepare('SELECT id, unit_number FROM vehicles').all().map((v) => [v.id, `Unit ${v.unit_number}`]));
  const jobs = new Map(db.prepare('SELECT id, number FROM jobs').all().map((j) => [j.id, j.number]));
  const rows = [];
  for (const r of reqs) {
    for (const g of runCheck(db, r, { today, settings, location })) {
      const rkey = `${r.id}|${g.key}|${g.record || ''}`.slice(0, 300);
      if (removed.has(rkey)) continue; // removed by the Owner while testing
      const e = exc.get(g.key) || null;
      if (e && !includeExcepted) continue;
      rows.push({
        ...g, rkey, req_id: r.id, req_number: r.number, requirement: r.name, type: r.check_type,
        vehicle: g.vehicle || (g.vehicle_id ? vehicles.get(g.vehicle_id) : '') || '', job: g.job || (g.job_id ? jobs.get(g.job_id) : '') || '', employee: g.employee || '',
        expected: g.expected || '', assigned_id: g.assigned_id || r.responsible_id || null, assigned: nameOf(db, g.assigned_id || r.responsible_id),
        action: r.corrective_text || '', exception: e, shown: e ? (e.kind === 'not_applicable' ? 'Not Applicable' : EXC_KINDS[e.kind]) : g.status,
        ca: db.prepare("SELECT id, number, status FROM corrective_actions WHERE source_ref = ? ORDER BY id DESC").get(g.key) || null,
      });
    }
  }
  return rows;
}

// ---------- Driver qualification ----------
function drivers(db, { canDrive = false, includeFormer = false } = {}) {
  return db.prepare(`SELECT d.*, u.id user_id, u.legal_name, u.preferred_name, u.employee_number, u.status user_status, u.vehicle_classes, u.primary_location_id, l.name location_name
    FROM driver_profiles d JOIN users u ON u.id = d.user_id LEFT JOIN locations l ON l.id = u.primary_location_id
    WHERE 1 = 1 ${includeFormer ? '' : "AND u.status IN ('active','invited','suspended')"} ${canDrive ? `AND d.status IN ('authorized','restricted')` : ''} ORDER BY u.legal_name`).all();
}
// Summary of one driver's file: each active item type with the current record and its state.
function driverFile(db, userId, today = pacificToday()) {
  const required = new Set(db.prepare("SELECT params_json FROM compliance_requirements WHERE check_type = 'driver_item' AND status = 'active'").all().map((x) => json(x.params_json).item_type_id));
  return db.prepare("SELECT * FROM dq_item_types WHERE status = 'active' ORDER BY sort, id").all().map((it) => {
    const rec = db.prepare("SELECT r.*, v.legal_name v_legal, v.preferred_name v_pref FROM dq_records r LEFT JOIN users v ON v.id = r.verified_by WHERE r.user_id = ? AND r.item_type_id = ? AND r.status = 'active' ORDER BY COALESCE(r.expires_date, '9999-12-31') DESC, r.id DESC").get(userId, it.id);
    let state = 'Missing';
    if (rec) {
      if (rec.verification_status === 'rejected') state = 'Missing';
      else if (it.has_expiry && !rec.expires_date) state = 'Incomplete';
      else if (rec.expires_date && rec.expires_date < today) state = 'Expired';
      else if (rec.verification_status === 'pending') state = 'Pending Verification';
      else if (rec.expires_date && rec.expires_date <= ops.addDays(today, 30)) state = 'Expiring Soon';
      else state = 'Verified';
    } else if (!required.has(it.id)) state = 'Not Applicable';
    return { item: it, rec, state, required: required.has(it.id) };
  });
}
function driverConcerns(db, d) {
  return driverFile(db, d.user_id).filter((x) => x.required && ['Missing', 'Expired', 'Incomplete', 'Pending Verification'].includes(x.state)).map((x) => `${x.item.name}: ${x.state}`);
}

// ---------- Renewal calendar ----------
function renewals(db, { days = null, includeAll = false } = {}) {
  const today = pacificToday(); const soon = ops.addDays(today, 30); const until = days ? ops.addDays(today, days) : null;
  const assign = new Map(db.prepare('SELECT * FROM renewal_assignments').all().map((a) => [`${a.entity_type}:${a.entity_id}:${a.kind}`, a.user_id]));
  const rows = [];
  const push = (x) => {
    const resp = assign.get(`${x.entity_type}:${x.entity_id}:${x.kind}`) || x.default_resp || null;
    rows.push({ ...x, responsible_id: resp, responsible: nameOf(db, resp), status: x.due < today ? 'Expired' : x.due <= soon ? 'Expiring Soon' : 'Current', days_left: Math.round((Date.parse(x.due) - Date.parse(today)) / 864e5) });
  };
  for (const d of db.prepare("SELECT * FROM documents WHERE status = 'active' AND expiration_date IS NOT NULL").all()) {
    push({ entity_type: 'document', entity_id: d.id, kind: 'expiration', type: d.is_regulatory ? 'Regulatory document' : 'Company document', category: d.category, label: `${d.number} ${d.title}`, due: d.expiration_date, default_resp: d.renewal_owner_id, link: `/admin/documents/${d.id}`, fixed_resp: true });
  }
  for (const v of db.prepare("SELECT * FROM vehicles WHERE status <> 'retired'").all()) {
    for (const [fld, lbl] of Object.entries(VEHICLE_DATES)) if (v[fld]) push({ entity_type: 'vehicle', entity_id: v.id, kind: fld, type: 'Vehicle', category: lbl, label: `Unit ${v.unit_number} ${lbl.toLowerCase()}`, due: v[fld], default_resp: v.maint_owner_id, link: `/admin/fleet/${v.id}` });
  }
  for (const r of db.prepare(`SELECT r.*, t.name item, u.legal_name, u.preferred_name, u.employee_number FROM dq_records r JOIN dq_item_types t ON t.id = r.item_type_id JOIN users u ON u.id = r.user_id AND u.status IN ('active','invited','suspended')
    JOIN driver_profiles p ON p.user_id = r.user_id WHERE r.status = 'active' AND r.expires_date IS NOT NULL`).all()) {
    push({ entity_type: 'dq_record', entity_id: r.id, kind: 'expiration', type: 'Driver qualification', category: r.item, label: `${r.item}: ${empLabel(r)}`, due: r.expires_date, link: `/compliance/drivers/${r.user_id}` });
  }
  for (const c of db.prepare("SELECT c.*, u.legal_name, u.preferred_name, u.employee_number FROM certifications c JOIN users u ON u.id = c.user_id AND u.status = 'active' WHERE c.status = 'active' AND c.expires_date IS NOT NULL").all()) {
    push({ entity_type: 'certification', entity_id: c.id, kind: 'expiration', type: 'Employee certification', category: c.name, label: `${c.name}: ${empLabel(c)}`, due: c.expires_date, link: '/admin/certifications' });
  }
  for (const t of db.prepare(`SELECT t.*, c.title, u.legal_name, u.preferred_name, u.employee_number FROM training_completions t JOIN courses c ON c.id = t.course_id AND c.status = 'published' JOIN users u ON u.id = t.user_id AND u.status = 'active'
    WHERE t.expires_on IS NOT NULL AND t.id = (SELECT MAX(id) FROM training_completions y WHERE y.course_id = t.course_id AND y.user_id = t.user_id)`).all()) {
    push({ entity_type: 'training_completion', entity_id: t.id, kind: 'refresher', type: 'Refresher training', category: t.title, label: `${t.title}: ${empLabel(t)}`, due: t.expires_on, link: `/admin/employees/${t.user_id}` });
  }
  for (const i of db.prepare("SELECT * FROM renewal_items WHERE status = 'active'").all()) {
    push({ entity_type: 'renewal_item', entity_id: i.id, kind: 'due', type: 'Renewal item', category: i.category, label: `${i.number} ${i.name}`, due: i.due_date, default_resp: i.responsible_id, link: `/compliance/renewals/items/${i.id}`, fixed_resp: true });
  }
  return rows.filter((x) => includeAll || !until || x.due <= until).sort((a, b) => a.due.localeCompare(b.due) || a.label.localeCompare(b.label));
}
// Records a completed renewal when a later date replaces an earlier one. Called from the screens that change those dates.
function noteRenewal(db, { entity_type, entity_id, kind, label, old_due, new_due, by, note = null }) {
  if (!old_due || !new_due || new_due <= old_due) return;
  db.prepare('INSERT INTO renewal_completions (entity_type, entity_id, kind, label, old_due, new_due, note, completed_by, completed_at) VALUES (?,?,?,?,?,?,?,?,?)').run(entity_type, entity_id, kind, label, old_due, new_due, note, by || null, nowIso());
}

// ---------- Preservation holds ----------
const HOLD_SCOPES = { all: 'All company records', employee: 'One employee or former employee', vehicle: 'One vehicle', job: 'One job', incident: 'One incident', audit_case: 'One audit case', category: 'A record category' };
function holdLabel(db, h) {
  const ref = (t, col, id) => { const x = db.prepare(`SELECT ${col} n FROM ${t} WHERE id = ?`).get(id); return x ? x.n : `#${id}`; };
  const what = { all: 'All company records', employee: `Employee: ${ref('users', "legal_name || ' [' || employee_number || ']'", h.ref_id)}`, vehicle: `Vehicle: Unit ${ref('vehicles', 'unit_number', h.ref_id)}`, job: `Job ${ref('jobs', 'number', h.ref_id)}`,
    incident: `Incident ${ref('incidents', 'number', h.ref_id)}`, audit_case: `Audit case ${ref('audit_cases', 'number', h.ref_id)}`,
    category: `Category: ${(require('./db').RETENTION_CATEGORIES.find((c) => c[0] === h.category) || [, h.category])[1]}` }[h.scope_kind];
  return `${what}${h.period_from || h.period_to ? ` (${h.period_from || 'beginning'} to ${h.period_to || 'today'})` : ''}`;
}
// Active holds that cover a record. Pass any of: employee, vehicle, job, incident, audit_case, category.
function holdsFor(db, refs = {}) {
  return db.prepare("SELECT * FROM preservation_holds WHERE status = 'active' ORDER BY id").all().filter((h) => {
    if (h.scope_kind === 'all') return true;
    if (h.scope_kind === 'category') return !!refs.category && [].concat(refs.category).includes(h.category);
    return refs[h.scope_kind] !== undefined && Number(refs[h.scope_kind]) === h.ref_id;
  });
}
const holdBanner = (db, refs) => {
  const hs = holdsFor(db, refs);
  return hs.length ? html`<div class="flash flash-error hold-banner"><b>Preservation hold ${hs.map((h) => h.number).join(', ')}.</b> These records must be preserved and cannot be disposed of until the hold is released by an Owner.</div>` : '';
};

// ---------- Dashboard ----------
function dashboard(db) {
  const today = pacificToday(); const soon = ops.addDays(today, 30);
  const all = gaps(db);
  const open = all.filter((g) => !g.exception);
  const regDocs = db.prepare("SELECT * FROM documents WHERE status = 'active' AND is_regulatory = 1").all();
  const docState = (d) => (d.expiration_date && d.expiration_date < today ? 'Expired' : d.expiration_date && d.expiration_date <= soon ? 'Expiring Soon' : 'Current');
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  regDocs.forEach((d) => { counts[docState(d)]++; if (d.verification_status === 'verified') counts.Verified++; else if (d.verification_status === 'pending') counts['Pending Verification']++; else counts['Not Applicable']++; });
  const dqs = db.prepare("SELECT r.*, t.has_expiry FROM dq_records r JOIN dq_item_types t ON t.id = r.item_type_id JOIN users u ON u.id = r.user_id AND u.status IN ('active','invited','suspended') WHERE r.status = 'active'").all();
  dqs.forEach((r) => { counts[r.expires_date && r.expires_date < today ? 'Expired' : r.expires_date && r.expires_date <= soon ? 'Expiring Soon' : 'Current']++; if (r.verification_status === 'verified') counts.Verified++; else if (r.verification_status === 'pending') counts['Pending Verification']++; });
  // Gaps add Missing and Incomplete items (expired and unverified items are already counted above from the records themselves).
  open.forEach((g) => { if (g.status === 'Missing' || g.status === 'Incomplete') counts[g.status]++; else if (!['document', 'driver_item'].includes(g.type)) counts[g.status]++; });
  counts['Not Applicable'] += all.filter((g) => g.exception).length + db.prepare("SELECT COUNT(*) c FROM compliance_requirements WHERE status = 'inactive'").get().c;
  const by = (types, statuses = null) => open.filter((g) => [].concat(types).includes(g.type) && (!statuses || statuses.includes(g.status)));
  const ren = renewals(db, { days: 30 });
  const cases = db.prepare("SELECT * FROM audit_cases WHERE status <> 'Closed' ORDER BY COALESCE(deadline, '9999') ").all();
  return {
    counts, gaps: all, open,
    requirements: db.prepare("SELECT status, COUNT(*) c FROM compliance_requirements GROUP BY status").all().reduce((a, x) => ({ ...a, [x.status]: x.c }), { active: 0, inactive: 0 }),
    suggested: db.prepare("SELECT COUNT(*) c FROM compliance_requirements WHERE status = 'inactive' AND is_suggested = 1 AND confirmed_at IS NULL").get().c,
    available: regDocs.length,
    missingDocs: by(['document'], ['Missing']).length,
    expiredDocs: regDocs.filter((d) => docState(d) === 'Expired').length + dqs.filter((r) => r.expires_date && r.expires_date < today).length,
    expiringDocs: ren.filter((x) => x.status === 'Expiring Soon').length,
    inspections: by('inspections').length,
    maintenance: by(['pm', 'vehicle_date']).length,
    drivers: by(['driver_item', 'driver_assignment']).length,
    pendingDrivers: db.prepare("SELECT COUNT(*) c FROM driver_profiles d JOIN users u ON u.id = d.user_id AND u.status = 'active' WHERE d.status = 'pending'").get().c,
    training: by(['training', 'certification']).length,
    acks: by('doc_acks').length,
    defects: by('defects').length,
    corrective: db.prepare("SELECT COUNT(*) c FROM corrective_actions WHERE status NOT IN ('Verified','Closed')").get().c,
    correctiveOverdue: by('corrective').length,
    estimates: by(['scope_estimate', 'scope_auth']).length,
    cases, deadlines: [...cases.filter((c) => c.deadline).map((c) => ({ due: c.deadline, label: `${c.practice ? 'PRACTICE · ' : ''}${c.number} ${c.name} response due`, link: `/compliance/audits/${c.id}` })),
      ...ren.map((x) => ({ due: x.due, label: `${x.label} (${x.category})`, link: x.link }))].sort((a, b) => a.due.localeCompare(b.due)).slice(0, 12),
    packages: db.prepare("SELECT COUNT(*) c FROM audit_packages WHERE status <> 'Draft'").get().c,
    holds: db.prepare("SELECT COUNT(*) c FROM preservation_holds WHERE status = 'active'").get().c,
  };
}

module.exports = { DISCLAIMER, STATUSES, TONE, statusPill, EXC_KINDS, DRIVER_STATUS, CAN_DRIVE, CHECK_TYPES, VEHICLE_DATES, HOLD_SCOPES, json, settingsOf, nameOf, empLabel, systemUser,
  runCheck, gaps, activeExceptions, drivers, driverFile, driverConcerns, renewals, noteRenewal, holdLabel, holdsFor, holdBanner, dashboard };
