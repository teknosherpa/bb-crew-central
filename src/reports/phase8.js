'use strict';
// Phase 8 reports: integration status and activity, synchronization history and errors, imported record histories,
// external document references, missing external documentation, and the payroll and accounting exports.
const { fmtDate, fmtDateTime, pacificDayStartUtc, pacificDayEndUtc, displayName } = require('../util');
const I = require('../integrations');

const VIEW = ['integrations.view', 'integrations.manage'];
const where = (w) => (w.length ? `WHERE ${w.join(' AND ')}` : '');
function range(f, col) { const w = []; const p = []; if (f.from) { w.push(`${col} >= ?`); p.push(pacificDayStartUtc(f.from)); } if (f.to) { w.push(`${col} < ?`); p.push(pacificDayEndUtc(f.to)); } return { w, p }; }
function dayRange(f, col) { const w = []; const p = []; if (f.from) { w.push(`${col} >= ?`); p.push(f.from); } if (f.to) { w.push(`${col} <= ?`); p.push(f.to); } return { w, p }; }
const who = (r, pre = '') => (r[`${pre}legal_name`] ? displayName({ legal_name: r[`${pre}legal_name`], preferred_name: r[`${pre}preferred_name`] }) : '');
const iname = (k) => (I.INTEGRATIONS[k] ? I.INTEGRATIONS[k].name : k === 'spreadsheet' ? 'Spreadsheet import' : k);
const money = (c) => (c == null ? '' : (c / 100).toFixed(2));
const KIND = { authorized: 'Authorized', security_review: 'Security review', activated: 'Turned on', paused: 'Paused', revoked: 'Authorization withdrawn', import: 'Import', export: 'Export', feed: 'Calendar feed read', sync: 'Sync', error: 'Error' };

function events(db, f, extra) {
  const { w, p } = range(f, 'e.at');
  if (f.integration) { w.push('e.integration_key = ?'); p.push(f.integration); }
  if (extra) w.push(extra);
  return db.prepare(`SELECT e.*, u.legal_name, u.preferred_name FROM integration_events e LEFT JOIN users u ON u.id = e.actor_id ${where(w)} ORDER BY e.at, e.id`).all(...p);
}
const EV_COLS = [{ key: 'at', label: 'When', w: 0.9 }, { key: 'integration', label: 'Connection', w: 1 }, { key: 'kind', label: 'Activity', w: 0.8 }, { key: 'direction', label: 'Direction', w: 0.7 }, { key: 'status', label: 'Result', w: 0.5 }, { key: 'records', label: 'Records', w: 0.4 }, { key: 'problems', label: 'Problems', w: 0.4 }, { key: 'by', label: 'By', w: 0.9 }, { key: 'message', label: 'Details', w: 2.2 }];
const evRow = (e) => ({ at: fmtDateTime(e.at), integration: iname(e.integration_key), kind: KIND[e.kind] || e.kind, direction: e.direction === 'in' ? 'Into Crew Central' : e.direction === 'out' ? 'Out of Crew Central' : '', status: e.status === 'ok' ? 'OK' : e.status === 'partial' ? 'Partly' : 'Error', records: e.records, problems: e.problems, by: who(e) || e.actor_label || '', message: [e.message, e.detail].filter(Boolean).join(' | ') });

// Which document types each completed job has, from references and from labeled uploads.
function jobDocTypes(db, jobId) {
  const have = new Set(db.prepare("SELECT doc_type FROM external_doc_refs WHERE entity_type = 'job' AND entity_id = ? AND removed_at IS NULL").all(jobId).map((x) => x.doc_type));
  const refCopies = new Set(db.prepare("SELECT file_id FROM external_doc_refs WHERE entity_type = 'job' AND entity_id = ? AND file_id IS NOT NULL").all(jobId).map((x) => x.file_id));
  // Copies attached through a reference count only while that reference is current (handled above).
  for (const f of require('../ops').filesFor(db, 'job', jobId)) if (f.label && !refCopies.has(f.id)) (I.FILE_LABEL_SATISFIES[f.label] || [f.label]).forEach((t) => have.add(t));
  return have;
}

const REPORTS = [
  { key: 'integration-status', group: 'Integrations', title: 'Integration Status Report', perm: VIEW, filters: [],
    description: 'Every outside connection: current status, who authorized it and when, the security review, and the last activity or error.',
    run({ db }) {
      const rows = I.KEYS.map((k) => { const x = I.row(db, k); const def = I.INTEGRATIONS[k]; const u = (id) => { const r = id && db.prepare('SELECT legal_name, preferred_name FROM users WHERE id = ?').get(id); return r ? displayName(r) : ''; };
        const sec = I.securityState(x); return { name: def.name, status: I.STATUS[x.status][0], live: def.live ? 'Available' : 'Manual for now',
          auth: x.authorized_at ? `${fmtDate(x.authorized_at)} by ${u(x.authorized_by)}` : '', scope: x.data_scope || '', security: `${I.SECURITY_CHECKS.filter(([c]) => sec[c]).length} of ${I.SECURITY_CHECKS.length}`,
          last: x.last_activity_at ? `${fmtDateTime(x.last_activity_at)} (${x.last_status})` : '', error: x.last_error || '' }; });
      return { columns: [{ key: 'name', label: 'Connection', w: 1.1 }, { key: 'status', label: 'Status', w: 0.9 }, { key: 'live', label: 'Live link', w: 0.7 }, { key: 'auth', label: 'Authorized', w: 1 }, { key: 'scope', label: 'Information it may use', w: 1.8 }, { key: 'security', label: 'Security review', w: 0.5 }, { key: 'last', label: 'Last activity', w: 1 }, { key: 'error', label: 'Last error', w: 1 }], rows,
        summary: [['Connections switched on', rows.filter((x) => x.status === 'On').length], ['Note', 'Credentials are kept in container settings and are never included in reports.']] };
    } },
  { key: 'integration-activity', group: 'Integrations', title: 'Integration Activity Report', perm: VIEW, period: 'date of activity', filters: ['integration', 'from', 'to'],
    description: 'Everything recorded about outside connections: authorizations, security reviews, turning on and off, imports, exports, calendar feed reads and errors.',
    run({ db, f }) { const rows = events(db, f); return { columns: EV_COLS, rows: rows.map(evRow), summary: [['Entries', rows.length]] }; } },
  { key: 'sync-history', group: 'Integrations', title: 'Synchronization History', perm: VIEW, period: 'date of activity', filters: ['integration', 'from', 'to'],
    description: 'Every import into Crew Central and every export or feed out of it, with record counts and results.',
    run({ db, f }) { const rows = events(db, f, "e.kind IN ('import','export','feed','sync')"); return { columns: EV_COLS, rows: rows.map(evRow), summary: [['Runs', rows.length], ['Records in', rows.filter((e) => e.direction === 'in').reduce((n, e) => n + e.records, 0)], ['Records out', rows.filter((e) => e.direction === 'out').reduce((n, e) => n + e.records, 0)]] }; } },
  { key: 'sync-errors', group: 'Integrations', title: 'Synchronization Error Report', perm: VIEW, period: 'date of activity', filters: ['integration', 'from', 'to'],
    description: 'Imports, exports and syncs that failed or only partly worked, with the problems recorded.',
    run({ db, f }) { const rows = events(db, f, "(e.status <> 'ok' OR e.kind = 'error')"); return { columns: EV_COLS, rows: rows.map(evRow), summary: [['Runs with problems', rows.length], ['Problems recorded', rows.reduce((n, e) => n + e.problems, 0)]] }; } },
  { key: 'imported-records', group: 'Integrations', title: 'Imported Record History', perm: VIEW, period: 'date imported', filters: ['from', 'to'],
    description: 'Every record that came into Crew Central from SmartMoving or another outside source, with its outside reference, who imported it and its current state.',
    run({ db, f }) {
      const { w, p } = range(f, 'i.imported_at');
      const rows = db.prepare(`SELECT i.*, u.legal_name, u.preferred_name, j.number job_number, j.job_date, j.job_type, j.status job_status FROM imported_records i LEFT JOIN users u ON u.id = i.imported_by
        LEFT JOIN jobs j ON i.entity_type = 'job' AND j.id = i.entity_id ${where(w)} ORDER BY i.id`).all(...p);
      return { columns: [{ key: 'at', label: 'Imported', w: 0.9 }, { key: 'source', label: 'Source', w: 1 }, { key: 'ref', label: 'Outside reference', w: 0.8 }, { key: 'record', label: 'Crew Central record', w: 0.9 }, { key: 'what', label: 'What', w: 1.4 }, { key: 'state', label: 'Current status', w: 0.7 }, { key: 'by', label: 'Imported by', w: 0.9 }, { key: 'batch', label: 'Import run', w: 0.5 }],
        rows: rows.map((x) => ({ at: fmtDateTime(x.imported_at), source: x.integration_key === 'smartmoving' ? 'SmartMoving export (manual)' : 'Spreadsheet (manual)', ref: x.external_ref || '', record: x.job_number || `${x.entity_type} ${x.entity_id}`, what: x.job_number ? `${x.job_type}, ${x.job_date}` : '', state: x.job_status || '', by: who(x), batch: `#${x.event_id}` })) };
    } },
  { key: 'external-doc-refs', group: 'Integrations', title: 'External Document Reference Report', perm: [...VIEW, 'schedule.manage'], period: 'date added', filters: ['from', 'to'],
    description: 'SmartMoving estimates, bills of lading, customer authorizations and other outside documents referenced on jobs, including removed references.',
    run({ db, f }) {
      const { w, p } = range(f, 'd.added_at');
      const rows = db.prepare(`SELECT d.*, u.legal_name, u.preferred_name, x.legal_name x_legal_name, x.preferred_name x_preferred_name, j.number job_number, j.job_ref, j.job_date, fl.original_name FROM external_doc_refs d JOIN users u ON u.id = d.added_by
        LEFT JOIN users x ON x.id = d.removed_by LEFT JOIN jobs j ON d.entity_type = 'job' AND j.id = d.entity_id LEFT JOIN files fl ON fl.id = d.file_id ${where(w)} ORDER BY d.id`).all(...p);
      return { columns: [{ key: 'job', label: 'Job', w: 0.9 }, { key: 'type', label: 'Document', w: 1 }, { key: 'system', label: 'From', w: 0.7 }, { key: 'ref', label: 'Reference', w: 0.8 }, { key: 'where', label: 'Copy or location', w: 1.6 }, { key: 'added', label: 'Added', w: 1 }, { key: 'state', label: 'Status', w: 1.2 }],
        rows: rows.map((d) => ({ job: d.job_number ? `${d.job_number}${d.job_ref ? ` (${d.job_ref})` : ''} ${d.job_date}` : '', type: d.doc_type, system: d.system, ref: d.reference || '', where: [d.original_name ? `Copy: ${d.original_name}` : '', d.location_url || ''].filter(Boolean).join(' | '), added: `${fmtDate(d.added_at)} by ${who(d)}`,
          state: d.removed_at ? `Removed ${fmtDate(d.removed_at)} by ${who(d, 'x_')}: ${d.removed_reason}` : 'Current' })) };
    } },
  { key: 'missing-external-docs', group: 'Integrations', title: 'Missing External Documentation Report', perm: [...VIEW, 'schedule.manage', 'compliance.view'], period: 'job date', filters: ['from', 'to', 'location'],
    description: 'Completed jobs that are missing a document type management chose as expected (set on the Integrations page), counting both references and uploaded copies.',
    run({ db, f }) {
      const need = String((db.prepare("SELECT value FROM settings WHERE key = 'required_job_docs'").get() || {}).value || '').split('|').filter(Boolean);
      if (!need.length) return { columns: [{ key: 'msg', label: 'Note', w: 1 }], rows: [], summary: [['Expected documents', 'None chosen. Choose them on the Integrations page.']] };
      const { w, p } = dayRange(f, 'j.job_date'); w.push("j.status = 'completed'");
      if (f.location) { w.push('j.location_id = ?'); p.push(f.location); }
      const jobs = db.prepare(`SELECT j.id, j.number, j.job_ref, j.job_date, j.job_type, l.name location_name FROM jobs j LEFT JOIN locations l ON l.id = j.location_id ${where(w)} ORDER BY j.job_date`).all(...p);
      const rows = [];
      for (const j of jobs) { const have = jobDocTypes(db, j.id); const miss = need.filter((t) => !have.has(t)); if (miss.length) rows.push({ job: j.number, ref: j.job_ref || '', date: j.job_date, type: j.job_type, loc: j.location_name || '', missing: miss.join(', ') }); }
      return { columns: [{ key: 'job', label: 'Job', w: 0.8 }, { key: 'ref', label: 'SmartMoving ref', w: 0.8 }, { key: 'date', label: 'Date', w: 0.6 }, { key: 'type', label: 'Job type', w: 1 }, { key: 'loc', label: 'Location', w: 0.8 }, { key: 'missing', label: 'Missing', w: 2 }], rows,
        summary: [['Completed jobs checked', jobs.length], ['Jobs missing something', rows.length], ['Expected documents', need.join(', ')], ['Note', 'A document kept only in SmartMoving still counts as missing here until it is referenced on the job.']] };
    } },
  { key: 'payroll-timeoff-export', group: 'Integrations', title: 'Payroll Time-Off Export', perm: ['integrations.manage', 'reports.confidential'], integration: 'payroll', period: 'dates of time off', filters: ['from', 'to', 'location'],
    description: 'Approved time off overlapping a pay period, for your payroll provider. Hours are as entered on the request; blank means full days. Crew Rewards are never included.',
    run({ db, f }) {
      const w = ["t.status = 'Approved'"]; const p = [];
      if (f.from) { w.push('t.end_date >= ?'); p.push(f.from); } if (f.to) { w.push('t.start_date <= ?'); p.push(f.to); }
      if (f.location) { w.push('(u.primary_location_id = ? OR u.id IN (SELECT user_id FROM user_locations WHERE location_id = ?))'); p.push(f.location, f.location); }
      const rows = db.prepare(`SELECT t.*, u.employee_number, u.legal_name, u.preferred_name FROM timeoff_requests t JOIN users u ON u.id = t.user_id ${where(w)} ORDER BY u.legal_name, t.start_date`).all(...p);
      const days = (a, b) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 864e5) + 1;
      return { columns: [{ key: 'emp', label: 'Employee number', w: 0.7 }, { key: 'name', label: 'Legal name', w: 1.2 }, { key: 'number', label: 'Request', w: 0.7 }, { key: 'category', label: 'Category', w: 1 }, { key: 'protected', label: 'Protected leave', w: 0.5 }, { key: 'start', label: 'Start', w: 0.6 }, { key: 'end', label: 'End', w: 0.6 }, { key: 'days', label: 'Calendar days', w: 0.4 }, { key: 'hours', label: 'Hours entered', w: 0.4 }, { key: 'partial', label: 'Partial day', w: 0.5 }, { key: 'approved', label: 'Approved', w: 0.6 }],
        rows: rows.map((t) => ({ emp: t.employee_number, name: t.legal_name, number: t.number, category: t.category, protected: t.protected ? 'Yes' : 'No', start: t.start_date, end: t.end_date, days: t.request_type === 'hours' ? 0 : days(t.start_date, t.end_date), hours: t.hours ?? '', partial: t.request_type === 'hours' ? 'Hours only, no time off' : t.partial ? `${t.start_time || ''}-${t.end_time || ''}` : '', approved: t.decided_at ? fmtDate(t.decided_at) : '' })),
        summary: [['Approved requests', rows.length], ['Note', 'Confirm paid hours with your payroll provider. Calendar days include weekends. Scheduled job hours are not hours worked and are not included.']] };
    } },
  { key: 'accounting-cost-export', group: 'Integrations', title: 'Accounting Cost Export', perm: ['integrations.manage', 'reports.confidential'], integration: 'accounting', period: 'date completed', filters: ['from', 'to'],
    description: 'Maintenance parts and labor costs and Crew Rewards fulfillment costs recorded in Crew Central, for the bookkeeper. Ask your accountant how reward costs should be recorded.',
    run({ db, f }) {
      const a = range(f, 'm.completed_at'); a.w.push('(m.parts_cents IS NOT NULL OR m.labor_cents IS NOT NULL)');
      const maint = db.prepare(`SELECT m.number, m.completed_at at, m.category, m.vendor, m.subject_text, m.parts_cents, m.labor_cents, v.unit_number FROM maintenance_requests m LEFT JOIN vehicles v ON v.id = m.vehicle_id ${where(a.w)}`).all(...a.p)
        .map((m) => ({ date: m.at ? fmtDate(m.at) : 'Not completed', sort: m.at || '', kind: 'Maintenance', record: m.number, what: `${m.category}${m.unit_number ? `, Unit ${m.unit_number}` : m.subject_text ? `, ${m.subject_text}` : ''}`, vendor: m.vendor || '', parts: money(m.parts_cents), labor: money(m.labor_cents), total: money((m.parts_cents || 0) + (m.labor_cents || 0)) }));
      const b = range(f, 'r.fulfilled_at'); b.w.push("r.status = 'Fulfilled'", 'r.cost_cents IS NOT NULL');
      const rew = db.prepare(`SELECT r.number, r.fulfilled_at at, r.reward_name, r.cost_cents FROM redemptions r ${where(b.w)}`).all(...b.p)
        .map((r) => ({ date: fmtDate(r.at), sort: r.at, kind: 'Crew Rewards', record: r.number, what: r.reward_name, vendor: '', parts: '', labor: '', total: money(r.cost_cents) }));
      const rows = [...maint, ...rew].sort((x, y) => String(x.sort).localeCompare(String(y.sort)));
      const sum = (k) => rows.filter((x) => x.kind === k).reduce((n, x) => n + Number(x.total || 0), 0).toFixed(2);
      return { columns: [{ key: 'date', label: 'Date', w: 0.7 }, { key: 'kind', label: 'Type', w: 0.7 }, { key: 'record', label: 'Record', w: 0.7 }, { key: 'what', label: 'Description', w: 1.8 }, { key: 'vendor', label: 'Vendor', w: 1 }, { key: 'parts', label: 'Parts', w: 0.5 }, { key: 'labor', label: 'Labor', w: 0.5 }, { key: 'total', label: 'Total', w: 0.5 }], rows,
        summary: [['Maintenance total', sum('Maintenance')], ['Crew Rewards total', sum('Crew Rewards')], ['Note', 'Amounts as entered in Crew Central (US dollars). The accounting system remains the official record.']] };
    } },
];

const FILTERS = {
  integration: { label: 'Connection', type: 'select', options: I.KEYS.map((k) => [k, I.INTEGRATIONS[k].name]) },
};

module.exports = { REPORTS, FILTERS };
