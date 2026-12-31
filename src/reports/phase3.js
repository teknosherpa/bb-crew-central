'use strict';
// Phase 3 reports: fleet, inspections, equipment and maintenance.
// Missing-inspection rows are computed from the schedule and the permanent status history; nothing is ever filled in or invented.
const { fmtDate, fmtDateTime, pacificDayStartUtc, pacificDayEndUtc, pacificToday, utcToPacificLocal, displayName } = require('../util');
const { ALL_CHECKED, NOT_CHECKED } = require('../pretrip');
const { makeFleet, STATUS, dollars } = require('../fleet');

const FLEET = ['fleet.view', 'fleet.manage', 'maintenance.manage'];
const COST = ['fleet.manage', 'maintenance.manage'];
const seesCost = (user) => COST.some((p) => user.permissions.has(p));
const who = (r, p = '') => (r[`${p}legal_name`] ? displayName({ legal_name: r[`${p}legal_name`], preferred_name: r[`${p}preferred_name`] }) : '');
const unit = (r) => (r.unit_number ? `Unit ${r.unit_number}` : '');
const DAY = 864e5;
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const weekday = (ymd) => new Date(`${ymd}T12:00:00Z`).getUTCDay();

function range(f, col) {
  const w = []; const p = [];
  if (f.from) { w.push(`${col} >= ?`); p.push(pacificDayStartUtc(f.from)); }
  if (f.to) { w.push(`${col} < ?`); p.push(pacificDayEndUtc(f.to)); }
  return { w, p };
}
function dateRange(f, col) { // plain YYYY-MM-DD columns
  const w = []; const p = [];
  if (f.from) { w.push(`${col} >= ?`); p.push(f.from); }
  if (f.to) { w.push(`${col} <= ?`); p.push(f.to); }
  return { w, p };
}
// Vehicles the user may see, after the vehicle/location filters.
function vehicles(db, user, f, { includeRetired = true } = {}) {
  const scope = makeFleet(db).scope(user);
  return db.prepare(`SELECT v.*, l.name location_name, u.legal_name, u.preferred_name, m.legal_name maint_legal, ep.name profile_name FROM vehicles v
    LEFT JOIN locations l ON l.id = v.location_id LEFT JOIN users u ON u.id = v.assigned_user_id LEFT JOIN users m ON m.id = v.maint_owner_id LEFT JOIN equipment_profiles ep ON ep.id = v.equipment_profile_id
    ORDER BY v.unit_number`).all()
    .filter((v) => (!f.vehicle || v.id === f.vehicle) && (!f.location || v.location_id === f.location) && (scope === null || scope.includes(v.location_id))
      && (includeRetired || f.vehicle || v.status !== 'retired'));
}
const idList = (vs) => (vs.length ? vs.map((v) => v.id).join(',') : '0');
const where = (parts) => (parts.length ? `WHERE ${parts.join(' AND ')}` : '');
const expState = (d, today) => (!d ? 'Not recorded' : d < today ? 'Expired' : d <= addDays(today, 30) ? 'Expires within 30 days' : 'Current');

const REPORTS = [
  {
    key: 'fleet-inventory', group: 'Fleet', title: 'Fleet Inventory', perm: FLEET,
    description: 'Every vehicle with status, assignment, mileage, registration and inspection dates.', filters: ['location', 'vehiclestatus'],
    run({ db, f, user }) {
      const today = pacificToday();
      const vs = vehicles(db, user, f).filter((v) => !f.vehiclestatus || v.status === f.vehiclestatus);
      return {
        columns: [{ key: 'unit', label: 'Unit', w: 0.5 }, { key: 'name', label: 'Name', w: 1.1 }, { key: 'kind', label: 'Type', w: 0.7 }, { key: 'ymm', label: 'Year / make / model', w: 1.3 },
          { key: 'vin', label: 'VIN', w: 1.3 }, { key: 'plate', label: 'Plate', w: 0.7 }, { key: 'class', label: 'Classification', w: 0.8 }, { key: 'location', label: 'Location', w: 0.9 },
          { key: 'status', label: 'Status', w: 0.9 }, { key: 'assigned', label: 'Assigned to', w: 1 }, { key: 'mileage', label: 'Mileage', w: 0.6 },
          { key: 'registration', label: 'Registration exp.', w: 0.8 }, { key: 'annual', label: 'Annual inspection exp.', w: 0.8 }],
        rows: vs.map((v) => ({ unit: v.unit_number + (v.is_demo ? ' (DEMO)' : ''), name: v.name, kind: v.kind, ymm: [v.year, v.make, v.model].filter(Boolean).join(' '), vin: v.vin || '', plate: v.plate || '',
          class: v.classification || '', location: v.location_name || '', status: STATUS[v.status], assigned: who(v), mileage: v.mileage ?? '',
          registration: `${fmtDate(v.registration_exp)}${v.registration_exp && v.registration_exp < today ? ' EXPIRED' : ''}`, annual: `${fmtDate(v.annual_inspection_exp)}${v.annual_inspection_exp && v.annual_inspection_exp < today ? ' EXPIRED' : ''}` })),
        summary: [['Vehicles', vs.length], ...Object.entries(STATUS).map(([k, l]) => [l, vs.filter((v) => v.status === k).length]).filter(([, n]) => n)],
      };
    },
  },
  {
    key: 'vehicle-profile', group: 'Fleet', title: 'Vehicle Profile', perm: FLEET,
    description: 'The full profile of each vehicle as a list of fields.', filters: ['vehicle', 'location'],
    run({ db, f, user }) {
      const rows = [];
      for (const v of vehicles(db, user, f)) {
        const pm = db.prepare("SELECT COUNT(*) n FROM pm_schedules WHERE vehicle_id = ? AND status = 'active'").get(v.id).n;
        for (const [field, value] of [['Unit number', v.unit_number + (v.is_demo ? ' (DEMO record)' : '')], ['Name', v.name], ['Type', v.kind], ['Year', v.year ?? ''], ['Make', v.make || ''], ['Model', v.model || ''],
          ['VIN', v.vin || ''], ['License plate', v.plate || ''], ['Classification', v.classification || ''], ['GVWR (lbs)', v.gvwr ?? ''], ['Current mileage', v.mileage ?? ''],
          ['Home location', v.location_name || ''], ['Status', STATUS[v.status]], ['Assigned to', who(v)], ['Maintenance responsibility', v.maint_legal || ''],
          ['Registration expires', fmtDate(v.registration_exp)], ['Annual inspection expires', fmtDate(v.annual_inspection_exp)], ['Insurance information', v.insurance_info || ''],
          ['Standard equipment list', v.profile_name || ''], ['Inspection days', v.inspection_days ?? 'Company default'], ['Active PM schedules', pm],
          ['Acquired', fmtDate(v.acquired_date)], ['Retired', fmtDate(v.retired_date)], ['Driver instructions', v.instructions || ''], ['Record created', fmtDateTime(v.created_at)]]) rows.push({ vehicle: `Unit ${v.unit_number}`, field, value: String(value) });
      }
      return { columns: [{ key: 'vehicle', label: 'Vehicle', w: 0.6 }, { key: 'field', label: 'Field', w: 1.2 }, { key: 'value', label: 'Value', w: 3 }], rows };
    },
  },
  {
    key: 'vehicle-status-history', group: 'Fleet', title: 'Vehicle Status, Out-of-Service & Assignment History', perm: FLEET, period: 'date of change',
    description: 'Every status change, out-of-service and return-to-service, assignment and retirement, from the permanent history.', filters: ['vehicle', 'location', 'from', 'to'],
    run({ db, f, user }) {
      const vs = vehicles(db, user, f); const { w, p } = range(f, 'h.changed_at');
      const rows = db.prepare(`SELECT h.*, v.unit_number, u.legal_name, u.preferred_name FROM vehicle_status_history h JOIN vehicles v ON v.id = h.vehicle_id LEFT JOIN users u ON u.id = h.changed_by
        ${where([`h.vehicle_id IN (${idList(vs)})`, ...w])} ORDER BY h.changed_at, h.id`).all(...p);
      return {
        columns: [{ key: 'at', label: 'When', w: 1 }, { key: 'unit', label: 'Vehicle', w: 0.6 }, { key: 'kind', label: 'Event', w: 1 }, { key: 'from', label: 'From', w: 0.9 }, { key: 'to', label: 'To', w: 0.9 },
          { key: 'detail', label: 'Detail', w: 1.6 }, { key: 'reason', label: 'Reason', w: 1.6 }, { key: 'source', label: 'Source', w: 0.8 }, { key: 'by', label: 'By', w: 1 }],
        rows: rows.map((h) => ({ at: fmtDateTime(h.changed_at), unit: unit(h), kind: h.kind.replace(/_/g, ' '), from: STATUS[h.from_status] || '', to: STATUS[h.to_status] || '', detail: h.detail || '', reason: h.reason || '',
          source: h.source_type ? `${h.source_type.replace(/_/g, ' ')}${h.source_id ? ` #${h.source_id}` : ''}` : '', by: who(h) || 'System' })),
        summary: [['Out-of-service events', rows.filter((h) => h.to_status === 'out_of_service').length], ['Returns to service', rows.filter((h) => h.kind === 'return_to_service').length]],
      };
    },
  },
  {
    key: 'vehicle-mileage', group: 'Fleet', title: 'Vehicle Mileage History', perm: FLEET, period: 'date recorded',
    description: 'Every odometer reading and where it came from.', filters: ['vehicle', 'location', 'from', 'to'],
    run({ db, f, user }) {
      const vs = vehicles(db, user, f); const { w, p } = range(f, 'm.recorded_at');
      const rows = db.prepare(`SELECT m.*, v.unit_number, u.legal_name, u.preferred_name FROM vehicle_mileage m JOIN vehicles v ON v.id = m.vehicle_id LEFT JOIN users u ON u.id = m.recorded_by
        ${where([`m.vehicle_id IN (${idList(vs)})`, ...w])} ORDER BY v.unit_number, m.recorded_at, m.id`).all(...p);
      return { columns: [{ key: 'at', label: 'Recorded', w: 1 }, { key: 'unit', label: 'Vehicle', w: 0.6 }, { key: 'mileage', label: 'Mileage', w: 0.7 }, { key: 'source', label: 'Source', w: 1.2 }, { key: 'by', label: 'By', w: 1.1 }],
        rows: rows.map((m) => ({ at: fmtDateTime(m.recorded_at), unit: unit(m), mileage: m.mileage, source: `${m.source.replace(/_/g, ' ')}${m.source_id ? ` #${m.source_id}` : ''}`, by: who(m) })) };
    },
  },
  // ---------------- Inspections ----------------
  {
    key: 'inspection-log', group: 'Vehicle Inspections', title: 'Vehicle Inspection Log', perm: FLEET, period: 'inspection date',
    description: 'Every pre-trip and post-trip inspection with mileage, result and review.', filters: ['vehicle', 'location', 'inspkind', 'employee', 'from', 'to'],
    run({ db, f, user }) {
      const vs = vehicles(db, user, f); const { w, p } = dateRange(f, 'i.inspection_date');
      if (f.inspkind) { w.push('i.kind = ?'); p.push(f.inspkind); }
      if (f.employee) { w.push('i.user_id = ?'); p.push(f.employee); }
      const rows = db.prepare(`SELECT i.*, v.unit_number, u.legal_name, u.preferred_name, u.employee_number, rv.legal_name r_legal_name, rv.preferred_name r_preferred_name, cv.version checklist_version
        FROM inspections i JOIN vehicles v ON v.id = i.vehicle_id JOIN users u ON u.id = i.user_id LEFT JOIN users rv ON rv.id = i.reviewed_by JOIN inspection_checklist_versions cv ON cv.id = i.checklist_version_id
        ${where([`i.vehicle_id IN (${idList(vs)})`, ...w])} ORDER BY i.submitted_at, i.id`).all(...p);
      return {
        columns: [{ key: 'number', label: 'Inspection', w: 0.8 }, { key: 'date', label: 'Date', w: 0.7 }, { key: 'submitted', label: 'Submitted', w: 1 }, { key: 'unit', label: 'Vehicle', w: 0.6 },
          { key: 'kind', label: 'Type', w: 0.6 }, { key: 'driver', label: 'Driver', w: 1.2 }, { key: 'mileage', label: 'Mileage', w: 0.6 }, { key: 'fuel', label: 'Fuel', w: 0.5 },
          { key: 'result', label: 'Result', w: 1 }, { key: 'checklist', label: 'Checklist ver.', w: 0.5 }, { key: 'reviewed', label: 'Reviewed', w: 1.3 }],
        rows: rows.map((i) => { const x = JSON.parse(i.extra_json); return { number: i.number, date: fmtDate(i.inspection_date), submitted: fmtDateTime(i.submitted_at), unit: unit(i), kind: i.kind === 'pre' ? 'Pre-trip' : 'Post-trip',
          driver: `${who(i)} [${i.employee_number}]${x.management ? ' (completed by management)' : ''}`, mileage: i.mileage ?? '', fuel: x.fuel || '', result: i.critical ? 'CRITICAL DEFECT' : i.defect_count ? `${i.defect_count} defect(s)` : i.results_json.includes(`"result":"${NOT_CHECKED}"`) ? 'Some items not checked' : 'No defects',
          checklist: `v${i.checklist_version}`, reviewed: i.reviewed_at ? `${fmtDateTime(i.reviewed_at)} · ${who(i, 'r_')}` : 'Not reviewed' }; }),
        summary: [['Inspections', rows.length], ['With defects', rows.filter((i) => i.defect_count).length], ['Critical', rows.filter((i) => i.critical).length], ['Not reviewed', rows.filter((i) => !i.reviewed_at && i.defect_count).length]],
      };
    },
  },
  {
    key: 'missing-inspections', group: 'Vehicle Inspections', title: 'Missing Inspections', perm: FLEET, period: 'scheduled day',
    description: 'Days a vehicle was due a pre-trip or post-trip inspection and none is on record. Out-of-service and retired days are excluded. Default: last 30 days.', filters: ['vehicle', 'location', 'inspkind', 'from', 'to'],
    run({ db, f, user, svc }) {
      const fleet = makeFleet(db); const settings = svc.settings(); const today = pacificToday();
      let to = f.to && f.to < today ? f.to : today; let from = f.from || addDays(to, -29);
      if (from > to) from = to;
      if (Date.parse(to) - Date.parse(from) > 366 * DAY) from = addDays(to, -366);
      const kinds = f.inspkind ? [f.inspkind] : ['pre', 'post'];
      const has = db.prepare(`SELECT 1 FROM inspections WHERE vehicle_id = ? AND kind = ? AND inspection_date = ? AND ${ALL_CHECKED} LIMIT 1`);
      const partly = db.prepare('SELECT 1 FROM inspections WHERE vehicle_id = ? AND kind = ? AND inspection_date = ? LIMIT 1');
      const rows = []; let due = 0;
      for (const v of vehicles(db, user, f)) {
        const days = fleet.requiredDays(v, settings);
        const start = [from, v.acquired_date, v.created_at && utcToPacificLocal(v.created_at).slice(0, 10)].filter(Boolean).sort().pop();
        for (let d = start; d <= to; d = addDays(d, 1)) {
          if (!days.has(weekday(d))) continue;
          const st = fleet.statusOn(v.id, d, v.status);
          if (st === 'out_of_service' || st === 'retired') continue;
          for (const k of kinds) {
            due++;
            if (!has.get(v.id, k, d)) rows.push({ date: fmtDate(d), unit: `Unit ${v.unit_number}`, location: v.location_name || '', kind: k === 'pre' ? 'Pre-trip' : 'Post-trip', status: STATUS[st] || st, note: partly.get(v.id, k, d) ? 'On record, but some items were not checked' : d === today ? 'Today (may not be done yet)' : 'No inspection on record' });
          }
        }
      }
      return {
        columns: [{ key: 'date', label: 'Day', w: 0.8 }, { key: 'unit', label: 'Vehicle', w: 0.7 }, { key: 'location', label: 'Location', w: 1 }, { key: 'kind', label: 'Inspection', w: 0.8 }, { key: 'status', label: 'Vehicle status that day', w: 1.1 }, { key: 'note', label: 'Finding', w: 1.6 }],
        rows, summary: [['Period', `${fmtDate(from)} – ${fmtDate(to)}`], ['Inspections due', due], ['Missing', rows.length], ['Completion', due ? `${Math.round(((due - rows.length) / due) * 100)}%` : '—']],
      };
    },
  },
  {
    key: 'inspection-compliance', group: 'Vehicle Inspections', title: 'Inspection Compliance Summary', perm: FLEET, period: 'scheduled day',
    description: 'For each vehicle: inspections due, completed and missing, defects found and corrected. Default: last 30 days.', filters: ['vehicle', 'location', 'from', 'to'],
    run(ctx) {
      const { db, f, user } = ctx;
      const miss = REPORTS.find((x) => x.key === 'missing-inspections').run({ ...ctx, f: { ...f, inspkind: undefined } });
      const today = pacificToday(); const to = f.to && f.to < today ? f.to : today; const from = f.from || addDays(to, -29);
      return {
        columns: [{ key: 'unit', label: 'Vehicle', w: 0.7 }, { key: 'pre', label: 'Pre-trips', w: 0.6 }, { key: 'post', label: 'Post-trips', w: 0.6 }, { key: 'missing', label: 'Missing', w: 0.6 },
          { key: 'defects', label: 'Defects found', w: 0.7 }, { key: 'critical', label: 'Critical', w: 0.6 }, { key: 'open', label: 'Still open', w: 0.6 }, { key: 'unreviewed', label: 'Not reviewed', w: 0.7 }],
        rows: vehicles(db, user, f).map((v) => {
          const c = db.prepare(`SELECT SUM(kind = 'pre') pre, SUM(kind = 'post') post, SUM(defect_count > 0 AND reviewed_at IS NULL) unrev FROM inspections WHERE vehicle_id = ? AND inspection_date BETWEEN ? AND ?`).get(v.id, from, to);
          const d = db.prepare('SELECT COUNT(*) n, SUM(critical) crit, SUM(status = \'open\') open FROM inspection_defects WHERE vehicle_id = ? AND created_at >= ? AND created_at < ?').get(v.id, pacificDayStartUtc(from), pacificDayEndUtc(to));
          return { unit: `Unit ${v.unit_number}`, pre: c.pre || 0, post: c.post || 0, missing: miss.rows.filter((m) => m.unit === `Unit ${v.unit_number}`).length, defects: d.n, critical: d.crit || 0, open: d.open || 0, unreviewed: c.unrev || 0 };
        }),
        summary: miss.summary,
      };
    },
  },
  {
    key: 'inspection-defects', group: 'Vehicle Inspections', title: 'Inspection Defects & Corrections', perm: FLEET, period: 'date reported',
    description: 'Every defect found on an inspection, whether it was critical, and how and when it was corrected.', filters: ['vehicle', 'location', 'defectstatus', 'from', 'to'],
    run({ db, f, user }) {
      const vs = vehicles(db, user, f); const { w, p } = range(f, 'd.created_at');
      if (f.defectstatus) { w.push('d.status = ?'); p.push(f.defectstatus); }
      const rows = db.prepare(`SELECT d.*, v.unit_number, i.number insp, i.kind, u.legal_name, u.preferred_name, r.legal_name r_legal_name, r.preferred_name r_preferred_name, m.number mr
        FROM inspection_defects d JOIN vehicles v ON v.id = d.vehicle_id JOIN inspections i ON i.id = d.inspection_id JOIN users u ON u.id = i.user_id LEFT JOIN users r ON r.id = d.resolved_by LEFT JOIN maintenance_requests m ON m.id = d.maintenance_request_id
        ${where([`d.vehicle_id IN (${idList(vs)})`, ...w])} ORDER BY d.created_at, d.id`).all(...p);
      const LBL = { open: 'Open', corrected: 'Corrected', no_repair_needed: 'No repair needed' };
      return {
        columns: [{ key: 'reported', label: 'Reported', w: 1 }, { key: 'unit', label: 'Vehicle', w: 0.6 }, { key: 'insp', label: 'Inspection', w: 0.8 }, { key: 'by', label: 'Reported by', w: 1 },
          { key: 'item', label: 'Item', w: 1.1 }, { key: 'description', label: 'Defect', w: 1.8 }, { key: 'critical', label: 'Critical', w: 0.5 }, { key: 'mr', label: 'Maintenance', w: 0.7 },
          { key: 'status', label: 'Status', w: 0.8 }, { key: 'resolved', label: 'Corrected', w: 1.2 }, { key: 'resolution', label: 'Correction / certification', w: 1.8 }],
        rows: rows.map((d) => ({ reported: fmtDateTime(d.created_at), unit: unit(d), insp: `${d.insp} (${d.kind})`, by: who(d), item: d.item, description: d.description, critical: d.critical ? 'YES' : '', mr: d.mr || '',
          status: LBL[d.status], resolved: d.resolved_at ? `${fmtDateTime(d.resolved_at)} · ${who(d, 'r_')}` : '', resolution: [d.resolution, d.certification].filter(Boolean).join(' — ') })),
        summary: [['Defects', rows.length], ['Critical', rows.filter((d) => d.critical).length], ['Open', rows.filter((d) => d.status === 'open').length]],
      };
    },
  },
  // ---------------- Equipment ----------------
  {
    key: 'equipment-inventory', group: 'Equipment', title: 'Equipment Inventory', perm: FLEET,
    description: 'Required and on-hand equipment for each vehicle and location, with shortages.', filters: ['vehicle', 'location'],
    run({ db, f, user }) {
      const vs = vehicles(db, user, f, { includeRetired: false }); const scope = makeFleet(db).scope(user);
      const locs = f.vehicle ? [] : db.prepare("SELECT id, name FROM locations WHERE status = 'active'").all().filter((l) => (!f.location || l.id === f.location) && (scope === null || scope.includes(l.id)));
      const q = db.prepare(`SELECT s.*, i.name, i.category, i.safety FROM equipment_stock s JOIN equipment_items i ON i.id = s.item_id WHERE s.holder_type = ? AND s.holder_id = ? AND (s.required_qty > 0 OR s.on_hand > 0) ORDER BY i.category, i.name`);
      const rows = [];
      for (const [type, list, label] of [['vehicle', vs, (v) => `Unit ${v.unit_number}`], ['location', locs, (l) => `${l.name} (location)`]]) {
        for (const h of list) for (const s of q.all(type, h.id)) rows.push({ holder: label(h), category: s.category, item: s.name + (s.safety ? ' (safety)' : ''), required: s.required_qty, on_hand: s.on_hand, damaged: s.damaged || '', short: Math.max(0, s.required_qty - s.on_hand) || '', updated: fmtDateTime(s.updated_at) });
      }
      return { columns: [{ key: 'holder', label: 'Vehicle / location', w: 1 }, { key: 'category', label: 'Category', w: 1 }, { key: 'item', label: 'Item', w: 1.4 }, { key: 'required', label: 'Required', w: 0.5 },
        { key: 'on_hand', label: 'On hand', w: 0.5 }, { key: 'damaged', label: 'Damaged', w: 0.5 }, { key: 'short', label: 'Short', w: 0.5 }, { key: 'updated', label: 'Last updated', w: 1 }], rows,
      summary: [['Lines short', rows.filter((x) => x.short).length]] };
    },
  },
  {
    key: 'equipment-checks', group: 'Equipment', title: 'Equipment Checklists', perm: FLEET, period: 'date submitted',
    description: 'Every equipment checklist submitted, with counts of discrepancies.', filters: ['vehicle', 'location', 'employee', 'from', 'to'],
    run({ db, f, user }) {
      const vs = vehicles(db, user, f); const { w, p } = range(f, 'c.submitted_at');
      if (f.employee) { w.push('c.user_id = ?'); p.push(f.employee); }
      const rows = db.prepare(`SELECT c.*, v.unit_number, u.legal_name, u.preferred_name FROM equipment_checks c JOIN vehicles v ON v.id = c.vehicle_id JOIN users u ON u.id = c.user_id ${where([`c.vehicle_id IN (${idList(vs)})`, ...w])} ORDER BY c.submitted_at`).all(...p);
      return { columns: [{ key: 'number', label: 'Checklist', w: 0.8 }, { key: 'at', label: 'Submitted', w: 1 }, { key: 'unit', label: 'Vehicle', w: 0.6 }, { key: 'by', label: 'By', w: 1.1 }, { key: 'lines', label: 'Items checked', w: 0.6 }, { key: 'disc', label: 'Discrepancies', w: 0.7 }, { key: 'comments', label: 'Comments', w: 2 }],
        rows: rows.map((c) => ({ number: c.number, at: fmtDateTime(c.submitted_at), unit: unit(c), by: who(c), lines: JSON.parse(c.lines_json).length, disc: c.discrepancy_count, comments: c.comments || '' })) };
    },
  },
  {
    key: 'equipment-discrepancies', group: 'Equipment', title: 'Equipment Discrepancies & Safety Equipment Verification', perm: FLEET, period: 'date found',
    description: 'Missing or damaged equipment found on checklists, safety items flagged, and how each was resolved. Not used to assign cost to employees.', filters: ['vehicle', 'location', 'discstatus', 'from', 'to'],
    run({ db, f, user }) {
      const vs = vehicles(db, user, f); const { w, p } = range(f, 'd.created_at');
      if (f.discstatus) { w.push('d.status = ?'); p.push(f.discstatus); }
      const rows = db.prepare(`SELECT d.*, v.unit_number, i.name item, i.category, i.safety, c.number chk, r.legal_name r_legal_name, r.preferred_name r_preferred_name FROM equipment_discrepancies d
        JOIN vehicles v ON v.id = d.vehicle_id JOIN equipment_items i ON i.id = d.item_id LEFT JOIN equipment_checks c ON c.id = d.check_id LEFT JOIN users r ON r.id = d.resolved_by
        ${where([`d.vehicle_id IN (${idList(vs)})`, ...w])} ORDER BY d.created_at`).all(...p);
      return {
        columns: [{ key: 'at', label: 'Found', w: 1 }, { key: 'unit', label: 'Vehicle', w: 0.6 }, { key: 'chk', label: 'Checklist', w: 0.8 }, { key: 'item', label: 'Item', w: 1.3 }, { key: 'safety', label: 'Safety', w: 0.5 },
          { key: 'missing', label: 'Missing', w: 0.5 }, { key: 'damaged', label: 'Damaged', w: 0.5 }, { key: 'replace', label: 'Replace', w: 0.5 }, { key: 'comment', label: 'Comment', w: 1.4 }, { key: 'status', label: 'Status', w: 0.6 }, { key: 'resolution', label: 'Resolution', w: 1.6 }],
        rows: rows.map((d) => ({ at: fmtDateTime(d.created_at), unit: unit(d), chk: d.chk || '', item: `${d.category}: ${d.item}`, safety: d.safety ? 'YES' : '', missing: d.missing || '', damaged: d.damaged || '', replace: d.replacement_required ? 'Yes' : '',
          comment: d.comment || '', status: d.status === 'open' ? 'Open' : 'Resolved', resolution: d.resolved_at ? `${d.resolution} (${fmtDateTime(d.resolved_at)}, ${who(d, 'r_')})` : '' })),
        summary: [['Discrepancies', rows.length], ['Safety equipment', rows.filter((d) => d.safety).length], ['Open', rows.filter((d) => d.status === 'open').length]],
      };
    },
  },
  {
    key: 'equipment-transfers', group: 'Equipment', title: 'Equipment Transfers & Adjustments', perm: FLEET, period: 'date moved',
    description: 'Every equipment movement between vehicles and locations, restocking and count corrections.', filters: ['vehicle', 'location', 'from', 'to'],
    run({ db, f, user }) {
      const { holderName } = require('../routes/equipment');
      const vids = new Set(vehicles(db, user, f).map((v) => v.id)); const scope = makeFleet(db).scope(user);
      const locOk = (id) => (!f.vehicle && (!f.location || id === f.location) && (scope === null || scope.includes(id)));
      const hit = (t, id) => (t === 'vehicle' ? vids.has(id) : t === 'location' ? locOk(id) : false);
      const { w, p } = range(f, 't.transferred_at');
      const rows = db.prepare(`SELECT t.*, i.name, u.legal_name, u.preferred_name FROM equipment_transfers t JOIN equipment_items i ON i.id = t.item_id JOIN users u ON u.id = t.transferred_by ${where(w)} ORDER BY t.transferred_at, t.id`).all(...p)
        .filter((t) => hit(t.from_type, t.from_id) || hit(t.to_type, t.to_id));
      return { columns: [{ key: 'at', label: 'When', w: 1 }, { key: 'kind', label: 'Type', w: 0.6 }, { key: 'item', label: 'Item', w: 1.3 }, { key: 'qty', label: 'Qty', w: 0.4 }, { key: 'from', label: 'From', w: 1.2 }, { key: 'to', label: 'To', w: 1.2 }, { key: 'by', label: 'By', w: 1 }, { key: 'reason', label: 'Reason', w: 1.5 }],
        rows: rows.map((t) => ({ at: fmtDateTime(t.transferred_at), kind: t.kind, item: t.name, qty: t.qty, from: t.from_type ? holderName(db, t.from_type, t.from_id) : '—', to: holderName(db, t.to_type, t.to_id), by: who(t), reason: t.reason || '' })) };
    },
  },
  {
    key: 'restock-requests', group: 'Equipment', title: 'Restocking Requests', perm: FLEET, period: 'date requested',
    description: 'Restocking requests and their status.', filters: ['vehicle', 'location', 'from', 'to'],
    run({ db, f, user }) {
      const vids = new Set(vehicles(db, user, f).map((v) => v.id)); const scope = makeFleet(db).scope(user); const { w, p } = range(f, 'r.requested_at');
      const rows = db.prepare(`SELECT r.*, v.unit_number, l.name location_name, u.legal_name, u.preferred_name, h.legal_name h_legal_name, h.preferred_name h_preferred_name FROM restock_requests r LEFT JOIN vehicles v ON v.id = r.vehicle_id
        LEFT JOIN locations l ON l.id = r.location_id LEFT JOIN users u ON u.id = r.requested_by LEFT JOIN users h ON h.id = r.handled_by ${where(w)} ORDER BY r.requested_at`).all(...p)
        .filter((r) => (r.vehicle_id ? vids.has(r.vehicle_id) : !f.vehicle && (!f.location || r.location_id === f.location) && (scope === null || scope.includes(r.location_id))));
      return { columns: [{ key: 'number', label: 'Request', w: 0.7 }, { key: 'at', label: 'Requested', w: 1 }, { key: 'for', label: 'For', w: 0.9 }, { key: 'items', label: 'Items', w: 2 }, { key: 'by', label: 'Requested by', w: 1 }, { key: 'status', label: 'Status', w: 0.7 }, { key: 'handled', label: 'Handled', w: 1.5 }],
        rows: rows.map((r) => ({ number: r.number, at: fmtDateTime(r.requested_at), for: r.unit_number ? `Unit ${r.unit_number}` : r.location_name || '', items: JSON.parse(r.lines_json).map((l) => `${l.qty} × ${l.item}`).join(', '),
          by: r.source_check_id ? `${who(r)} (from checklist)` : who(r), status: r.status, handled: r.handled_at ? `${fmtDateTime(r.handled_at)} · ${who(r, 'h_')}${r.handled_note ? `: ${r.handled_note}` : ''}` : '' })) };
    },
  },
  // ---------------- Maintenance ----------------
  {
    key: 'maintenance-requests', group: 'Maintenance', title: 'Maintenance Requests', perm: FLEET, period: 'date submitted',
    description: 'Maintenance and repair requests with priority, status and who is handling them.', filters: ['vehicle', 'location', 'maintstatus', 'from', 'to'],
    run({ db, f, user }) {
      const vs = vehicles(db, user, f); const scope = makeFleet(db).scope(user); const { w, p } = range(f, 'm.created_at');
      if (f.maintstatus === 'open') w.push("m.status NOT IN ('Completed','Verified','Closed')");
      else if (f.maintstatus) { w.push('m.status = ?'); p.push(f.maintstatus); }
      const cost = seesCost(user);
      const rows = db.prepare(`SELECT m.*, v.unit_number, l.name location_name, u.legal_name, u.preferred_name, a.legal_name a_legal_name, a.preferred_name a_preferred_name FROM maintenance_requests m
        LEFT JOIN vehicles v ON v.id = m.vehicle_id LEFT JOIN locations l ON l.id = m.location_id LEFT JOIN users u ON u.id = m.submitted_by LEFT JOIN users a ON a.id = m.assigned_to ${where(w)} ORDER BY m.created_at`).all(...p)
        .filter((m) => (m.vehicle_id ? vs.some((v) => v.id === m.vehicle_id) : !f.vehicle && (!f.location || m.location_id === f.location) && (scope === null || scope.includes(m.location_id))));
      return {
        columns: [{ key: 'number', label: 'Request', w: 0.7 }, { key: 'at', label: 'Submitted', w: 1 }, { key: 'subject', label: 'Subject', w: 1 }, { key: 'category', label: 'Category', w: 0.9 }, { key: 'description', label: 'Description', w: 2 },
          { key: 'priority', label: 'Priority', w: 0.8 }, { key: 'safety', label: 'Safety', w: 0.4 }, { key: 'status', label: 'Status', w: 0.8 }, { key: 'by', label: 'Submitted by', w: 1 }, { key: 'assigned', label: 'Assigned', w: 1 },
          { key: 'scheduled', label: 'Scheduled', w: 0.7 }, { key: 'completed', label: 'Completed', w: 0.9 }, ...(cost ? [{ key: 'cost', label: 'Parts + labor', w: 0.7 }] : [])],
        rows: rows.map((m) => ({ number: m.number, at: fmtDateTime(m.created_at), subject: m.vehicle_id ? `Unit ${m.unit_number}` : `${m.subject_type}: ${m.subject_text || ''}`, category: m.category, description: m.description,
          priority: m.priority, safety: m.safety_concern ? 'YES' : '', status: m.status, by: who(m) || 'System', assigned: who(m, 'a_'), scheduled: fmtDate(m.scheduled_date), completed: fmtDateTime(m.completed_at),
          cost: dollars((m.parts_cents || 0) + (m.labor_cents || 0) || null) })),
        summary: [['Requests', rows.length], ['Open', rows.filter((m) => !['Completed', 'Verified', 'Closed'].includes(m.status)).length], ['Critical safety', rows.filter((m) => m.priority === 'Critical Safety Issue').length]],
      };
    },
  },
  {
    key: 'maintenance-history', group: 'Maintenance', title: 'Maintenance & Repair History', perm: FLEET, period: 'date performed',
    description: 'Completed service and repair records with mileage, vendor, verification and next due.', filters: ['vehicle', 'location', 'from', 'to'],
    run({ db, f, user }) {
      const vs = vehicles(db, user, f); const { w, p } = dateRange(f, 'r.performed_date'); const cost = seesCost(user);
      const rows = db.prepare(`SELECT r.*, v.unit_number, m.number mr, s.name pm, u.legal_name, u.preferred_name FROM maintenance_records r JOIN vehicles v ON v.id = r.vehicle_id LEFT JOIN maintenance_requests m ON m.id = r.request_id
        LEFT JOIN pm_schedules s ON s.id = r.schedule_id LEFT JOIN users u ON u.id = r.recorded_by ${where([`r.vehicle_id IN (${idList(vs)})`, ...w])} ORDER BY r.performed_date, r.id`).all(...p);
      return {
        columns: [{ key: 'number', label: 'Record', w: 0.7 }, { key: 'date', label: 'Performed', w: 0.7 }, { key: 'unit', label: 'Vehicle', w: 0.6 }, { key: 'mileage', label: 'Mileage', w: 0.6 }, { key: 'work', label: 'Work performed', w: 2 },
          { key: 'parts', label: 'Parts', w: 1.2 }, { key: 'vendor', label: 'Vendor', w: 0.9 }, { key: 'link', label: 'Request / PM', w: 1 }, ...(cost ? [{ key: 'parts_cost', label: 'Parts $', w: 0.6 }, { key: 'labor_cost', label: 'Labor $', w: 0.6 }] : []),
          { key: 'verification', label: 'Verification', w: 1.2 }, { key: 'next', label: 'Next due', w: 0.9 }, { key: 'by', label: 'Recorded by', w: 1 }],
        rows: rows.map((r) => ({ number: r.number, date: fmtDate(r.performed_date), unit: unit(r), mileage: r.mileage ?? '', work: r.work, parts: r.parts || '', vendor: r.vendor || '', link: [r.mr, r.pm].filter(Boolean).join(' / '),
          parts_cost: dollars(r.parts_cents), labor_cost: dollars(r.labor_cents), verification: r.verification || '', next: [fmtDate(r.next_due_date), r.next_due_mileage ? `${r.next_due_mileage} mi` : ''].filter(Boolean).join(' / '), by: who(r) })),
        summary: cost ? [['Records', rows.length], ['Total cost', dollars(rows.reduce((a, r) => a + (r.parts_cents || 0) + (r.labor_cents || 0), 0))]] : [['Records', rows.length]],
      };
    },
  },
  {
    key: 'pm-schedule', group: 'Maintenance', title: 'Preventative Maintenance Schedule', perm: FLEET,
    description: 'Each active PM item, last done, next due by date and mileage, and whether it is overdue.', filters: ['vehicle', 'location', 'pmstate'],
    run({ db, f, user, svc }) {
      const today = pacificToday(); const soonDays = Math.max(...String(svc.settings().pm_reminder_days || '14').split(',').map(Number).filter(Number.isFinite), 0);
      const soonMiles = parseInt(svc.settings().pm_reminder_miles, 10) || 500;
      const vs = vehicles(db, user, f, { includeRetired: false });
      const rows = db.prepare(`SELECT s.*, v.unit_number, v.mileage cur, u.legal_name, u.preferred_name FROM pm_schedules s JOIN vehicles v ON v.id = s.vehicle_id LEFT JOIN users u ON u.id = s.responsible_id
        WHERE s.status = 'active' AND s.vehicle_id IN (${idList(vs)}) ORDER BY v.unit_number, s.next_date`).all().map((s) => {
        const overdue = (s.next_date && s.next_date < today) || (s.next_mileage && s.cur !== null && s.cur >= s.next_mileage);
        const soon = !overdue && ((s.next_date && s.next_date <= addDays(today, soonDays)) || (s.next_mileage && s.cur !== null && s.cur >= s.next_mileage - soonMiles));
        return { unit: unit(s), name: s.name, basis: s.basis || '', interval: [s.interval_days && `${s.interval_days} days`, s.interval_miles && `${s.interval_miles} mi`].filter(Boolean).join(' / '),
          last: [fmtDate(s.last_date), s.last_mileage ? `${s.last_mileage} mi` : ''].filter(Boolean).join(' / '), next: [fmtDate(s.next_date), s.next_mileage ? `${s.next_mileage} mi` : ''].filter(Boolean).join(' / '),
          current: s.cur ?? '', state: overdue ? 'OVERDUE' : soon ? 'Due soon' : 'Scheduled', responsible: who(s) };
      }).filter((x) => !f.pmstate || (f.pmstate === 'overdue' ? x.state === 'OVERDUE' : x.state !== 'Scheduled'));
      return { columns: [{ key: 'unit', label: 'Vehicle', w: 0.6 }, { key: 'name', label: 'Maintenance item', w: 1.4 }, { key: 'basis', label: 'Basis', w: 1 }, { key: 'interval', label: 'Interval', w: 0.9 }, { key: 'last', label: 'Last done', w: 1 },
        { key: 'next', label: 'Next due', w: 1 }, { key: 'current', label: 'Current mi', w: 0.6 }, { key: 'state', label: 'Status', w: 0.7 }, { key: 'responsible', label: 'Responsible', w: 1 }], rows,
      summary: [['Items', rows.length], ['Overdue', rows.filter((x) => x.state === 'OVERDUE').length], ['Due soon', rows.filter((x) => x.state === 'Due soon').length]] };
    },
  },
  {
    key: 'vehicle-expenses', group: 'Maintenance', title: 'Vehicle Expenses & Repair Costs', perm: COST, period: 'expense / service date',
    description: 'Recorded vehicle expenses plus parts and labor from service records, totalled by vehicle.', filters: ['vehicle', 'location', 'from', 'to'],
    run({ db, f, user }) {
      const vs = vehicles(db, user, f); const e = dateRange(f, 'x.expense_date'); const s = dateRange(f, 'r.performed_date');
      const rows = [
        ...db.prepare(`SELECT x.*, v.unit_number, u.legal_name, u.preferred_name FROM vehicle_expenses x JOIN vehicles v ON v.id = x.vehicle_id LEFT JOIN users u ON u.id = x.recorded_by ${where([`x.vehicle_id IN (${idList(vs)})`, ...e.w])}`).all(...e.p)
          .map((x) => ({ sort: x.expense_date, date: fmtDate(x.expense_date), unit: unit(x), source: 'Expense', category: x.category, vendor: x.vendor || '', note: x.note || '', cents: x.amount_cents, receipt: x.file_id ? 'Yes' : '', by: who(x) })),
        ...db.prepare(`SELECT r.*, v.unit_number, u.legal_name, u.preferred_name FROM maintenance_records r JOIN vehicles v ON v.id = r.vehicle_id LEFT JOIN users u ON u.id = r.recorded_by ${where([`r.vehicle_id IN (${idList(vs)})`, '(COALESCE(r.parts_cents,0) + COALESCE(r.labor_cents,0)) > 0', ...s.w])}`).all(...s.p)
          .map((r) => ({ sort: r.performed_date, date: fmtDate(r.performed_date), unit: unit(r), source: `Service ${r.number}`, category: 'Repairs / maintenance', vendor: r.vendor || '', note: r.work, cents: (r.parts_cents || 0) + (r.labor_cents || 0), receipt: '', by: who(r) })),
      ].sort((a, b) => (a.sort < b.sort ? -1 : 1)).map(({ sort, cents, ...x }) => ({ ...x, amount: dollars(cents), cents }));
      const byUnit = {}; for (const x of rows) byUnit[x.unit] = (byUnit[x.unit] || 0) + x.cents;
      return { columns: [{ key: 'date', label: 'Date', w: 0.7 }, { key: 'unit', label: 'Vehicle', w: 0.6 }, { key: 'source', label: 'Source', w: 0.9 }, { key: 'category', label: 'Category', w: 1 }, { key: 'vendor', label: 'Vendor', w: 1 },
        { key: 'note', label: 'Note / work', w: 1.8 }, { key: 'amount', label: 'Amount', w: 0.7 }, { key: 'receipt', label: 'Receipt', w: 0.4 }, { key: 'by', label: 'Recorded by', w: 1 }],
      rows: rows.map(({ cents, ...x }) => x), summary: [['Total', dollars(rows.reduce((a, x) => a + x.cents, 0))], ...Object.entries(byUnit).map(([u, c]) => [u, dollars(c)])] };
    },
  },
  {
    key: 'vehicle-downtime', group: 'Maintenance', title: 'Vehicle Downtime', perm: FLEET, period: 'time out of service',
    description: 'Periods each vehicle was out of service or needed maintenance, from the permanent status history.', filters: ['vehicle', 'location', 'from', 'to'],
    run({ db, f, user }) {
      const now = new Date().toISOString(); const lo = f.from ? pacificDayStartUtc(f.from) : ''; const hi = f.to ? pacificDayEndUtc(f.to) : now;
      const DOWN = new Set(['out_of_service', 'maintenance_required']); const rows = [];
      for (const v of vehicles(db, user, f)) {
        let open = null;
        const close = (end, how) => {
          const s = open.at > lo ? open.at : lo; const e = end < hi ? end : hi;
          if (e > s) rows.push({ unit: `Unit ${v.unit_number}`, status: STATUS[open.status], start: fmtDateTime(open.at), end: how || fmtDateTime(end), hours: Math.round((Date.parse(e) - Date.parse(s)) / 36e5), reason: open.reason || '' });
          open = null;
        };
        for (const h of db.prepare('SELECT * FROM vehicle_status_history WHERE vehicle_id = ? AND to_status IS NOT NULL ORDER BY changed_at, id').all(v.id)) {
          if (open && h.to_status !== open.status) close(h.changed_at);
          if (!open && DOWN.has(h.to_status)) open = { status: h.to_status, at: h.changed_at, reason: h.reason || h.detail };
        }
        if (open) close(now, 'Still down');
      }
      const tot = {}; for (const x of rows) tot[x.unit] = (tot[x.unit] || 0) + x.hours;
      return { columns: [{ key: 'unit', label: 'Vehicle', w: 0.6 }, { key: 'status', label: 'Status', w: 1 }, { key: 'start', label: 'From', w: 1 }, { key: 'end', label: 'Until', w: 1 }, { key: 'hours', label: 'Hours (in period)', w: 0.7 }, { key: 'reason', label: 'Reason', w: 2 }],
        rows, summary: Object.entries(tot).map(([u, h]) => [u, `${h} h (${(h / 24).toFixed(1)} days)`]) };
    },
  },
  {
    key: 'vehicle-compliance', group: 'Fleet', title: 'Vehicle Compliance Summary', perm: FLEET,
    description: 'One line per vehicle: registration, annual inspection, documents, open critical defects, overdue PM, missing safety equipment and last inspection.', filters: ['vehicle', 'location'],
    run({ db, f, user }) {
      const today = pacificToday();
      const rows = vehicles(db, user, f, { includeRetired: false }).map((v) => {
        const docs = db.prepare("SELECT expiration_date FROM documents WHERE vehicle_id = ? AND status = 'active'").all(v.id);
        const crit = db.prepare("SELECT COUNT(*) n FROM inspection_defects WHERE vehicle_id = ? AND status = 'open' AND critical = 1").get(v.id).n;
        const pm = db.prepare("SELECT COUNT(*) n FROM pm_schedules WHERE vehicle_id = ? AND status = 'active' AND ((next_date IS NOT NULL AND next_date < ?) OR (next_mileage IS NOT NULL AND ? >= next_mileage))").get(v.id, today, v.mileage ?? -1).n;
        const safety = db.prepare("SELECT COUNT(*) n FROM equipment_discrepancies d JOIN equipment_items i ON i.id = d.item_id WHERE d.vehicle_id = ? AND d.status = 'open' AND i.safety = 1").get(v.id).n;
        const last = db.prepare("SELECT MAX(inspection_date) d FROM inspections WHERE vehicle_id = ? AND kind = 'pre'").get(v.id).d;
        const reg = expState(v.registration_exp, today); const ann = expState(v.annual_inspection_exp, today);
        const issues = [reg === 'Expired' && 'registration expired', ann === 'Expired' && 'annual inspection expired', docs.some((d) => d.expiration_date && d.expiration_date < today) && 'expired document', crit && 'open critical defect', pm && 'PM overdue', safety && 'safety equipment missing/damaged'].filter(Boolean);
        return { unit: `Unit ${v.unit_number}`, status: STATUS[v.status], registration: `${fmtDate(v.registration_exp)} ${reg === 'Current' ? '' : `(${reg})`}`.trim(), annual: `${fmtDate(v.annual_inspection_exp)} ${ann === 'Current' ? '' : `(${ann})`}`.trim(),
          docs: `${docs.length}${docs.filter((d) => d.expiration_date && d.expiration_date < today).length ? ` (${docs.filter((d) => d.expiration_date && d.expiration_date < today).length} expired)` : ''}`, critical: crit || '', pm: pm || '', safety: safety || '', last: fmtDate(last) || 'None on record', overall: issues.length ? `ATTENTION: ${issues.join(', ')}` : 'No issues found' };
      });
      return { columns: [{ key: 'unit', label: 'Vehicle', w: 0.6 }, { key: 'status', label: 'Status', w: 0.9 }, { key: 'registration', label: 'Registration', w: 1.1 }, { key: 'annual', label: 'Annual inspection', w: 1.1 }, { key: 'docs', label: 'Documents', w: 0.6 },
        { key: 'critical', label: 'Open critical defects', w: 0.6 }, { key: 'pm', label: 'PM overdue', w: 0.5 }, { key: 'safety', label: 'Safety equip. issues', w: 0.6 }, { key: 'last', label: 'Last pre-trip', w: 0.8 }, { key: 'overall', label: 'Overall', w: 2 }],
      rows, summary: [['Vehicles', rows.length], ['Needing attention', rows.filter((x) => x.overall !== 'No issues found').length]] };
    },
  },
];

const FILTERS = {
  vehicle: { label: 'Vehicle', type: 'vehicle' },
  vehiclestatus: { label: 'Vehicle status', type: 'select', options: Object.entries(STATUS) },
  inspkind: { label: 'Inspection type', type: 'select', options: [['pre', 'Pre-trip'], ['post', 'Post-trip']] },
  defectstatus: { label: 'Defect status', type: 'select', options: [['open', 'Open'], ['corrected', 'Corrected'], ['no_repair_needed', 'No repair needed']] },
  discstatus: { label: 'Discrepancy status', type: 'select', options: [['open', 'Open'], ['resolved', 'Resolved']] },
  maintstatus: { label: 'Request status', type: 'select', options: [['open', 'Open (not completed)'], ...['Submitted', 'Under Review', 'Scheduled', 'Awaiting Parts', 'In Progress', 'Completed', 'Verified', 'Closed'].map((s) => [s, s])] },
  pmstate: { label: 'PM status', type: 'select', options: [['overdue', 'Overdue only'], ['due', 'Overdue or due soon']] },
};

module.exports = { REPORTS, FILTERS, FLEET_REPORT_PERMS: FLEET };
