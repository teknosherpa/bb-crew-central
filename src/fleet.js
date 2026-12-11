'use strict';
// Shared fleet logic: vehicle statuses, mileage, scope and the days inspections are required.
const { nowIso, pacificToday, pacificDayEndUtc, HttpError } = require('./util');

const STATUS = {
  available: 'Available', assigned: 'Assigned', in_service: 'In Service',
  maintenance_required: 'Maintenance Required', out_of_service: 'Out of Service', retired: 'Retired',
};
const STATUS_TONE = { available: 'ok', assigned: 'info', in_service: 'info', maintenance_required: 'important', out_of_service: 'critical', retired: 'muted' };
const KINDS = ['Truck', 'Box truck', 'Van', 'Pickup', 'Trailer', 'Other'];
const WEEKDAYS = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [0, 'Sun']];
const EXPENSE_CATEGORIES = ['Fuel', 'Registration and licensing', 'Insurance', 'Tires', 'Repairs', 'Preventative maintenance', 'Inspection fees', 'Tolls and parking', 'Cleaning', 'Other'];

function money(v) {
  const s = String(v ?? '').replace(/[$,\s]/g, '');
  if (s === '') return null;
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new HttpError(400, `"${v}" is not a dollar amount.`);
  return Math.round(Number(s) * 100);
}
const dollars = (c) => (c === null || c === undefined ? '' : `$${(c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const intOr = (v) => { const n = parseInt(String(v ?? '').replace(/[,\s]/g, ''), 10); return Number.isFinite(n) && n >= 0 ? n : null; };

function makeFleet(db, audit) {
  function get(id) { return db.prepare('SELECT * FROM vehicles WHERE id = ?').get(Number(id)); }

  function history(req, v, kind, { to = null, detail = null, reason = null, sourceType = null, sourceId = null } = {}) {
    db.prepare(`INSERT INTO vehicle_status_history (vehicle_id, kind, from_status, to_status, detail, reason, source_type, source_id, changed_by, changed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(v.id, kind, to ? v.status : null, to, detail, reason, sourceType, sourceId, req.user ? req.user.id : null, nowIso());
  }

  function setStatus(req, v, to, { kind = 'status', reason = null, sourceType = null, sourceId = null } = {}) {
    if (!STATUS[to]) throw new HttpError(400, 'Unknown vehicle status.');
    if (v.status === to) return false;
    history(req, v, kind, { to, reason, sourceType, sourceId });
    db.prepare('UPDATE vehicles SET status = ?, retired_date = CASE WHEN ? = \'retired\' THEN COALESCE(retired_date, ?) ELSE retired_date END, updated_at = ? WHERE id = ?')
      .run(to, to, pacificToday(), nowIso(), v.id);
    audit.log(req, `vehicle.${kind}`, { entityType: 'vehicle', entityId: v.id, before: { status: v.status }, after: { status: to, source: sourceType ? `${sourceType} #${sourceId}` : null }, reason });
    v.status = to;
    return true;
  }

  // Mileage only moves forward; a lower reading is refused rather than silently accepted.
  function recordMileage(req, v, miles, source, sourceId = null, { allowLower = false, reason = null } = {}) {
    if (miles === null || miles === undefined) return;
    if (!allowLower && v.mileage !== null && miles < v.mileage) throw new HttpError(400, `Mileage ${miles.toLocaleString()} is lower than the last recorded ${v.mileage.toLocaleString()}. Check the odometer.`);
    if (miles > 3000000) throw new HttpError(400, 'That mileage is not realistic.');
    db.prepare('INSERT INTO vehicle_mileage (vehicle_id, mileage, source, source_id, recorded_by, recorded_at) VALUES (?,?,?,?,?,?)').run(v.id, miles, source, sourceId, req.user ? req.user.id : null, nowIso());
    if (v.mileage === null || miles >= v.mileage || allowLower) {
      db.prepare('UPDATE vehicles SET mileage = ?, updated_at = ? WHERE id = ?').run(miles, nowIso(), v.id);
      if (allowLower && v.mileage !== null && miles < v.mileage) audit.log(req, 'vehicle.mileage_corrected', { entityType: 'vehicle', entityId: v.id, before: { mileage: v.mileage }, after: { mileage: miles }, reason });
      v.mileage = miles;
    }
  }

  // Locations this person may see fleet records for (company-wide for anyone with full employee access).
  function scope(user) {
    if (user.permissions.has('employees.view') || user.permissions.has('fleet.manage')) return null;
    return db.prepare('SELECT primary_location_id id FROM users WHERE id = ? UNION SELECT location_id FROM user_locations WHERE user_id = ?').all(user.id, user.id).map((x) => x.id).filter(Boolean);
  }
  const inScope = (user, locationId) => { const s = scope(user); return s === null || s.includes(locationId); };

  function requiredDays(v, settings) {
    const raw = v.inspection_days ?? settings.default_inspection_days ?? '';
    return new Set(String(raw).split(',').map((x) => parseInt(x, 10)).filter((n) => n >= 0 && n <= 6));
  }
  // Vehicle status at the end of a Pacific day, rebuilt from the permanent history.
  function statusOn(vehicleId, ymd, current) {
    const row = db.prepare("SELECT to_status FROM vehicle_status_history WHERE vehicle_id = ? AND to_status IS NOT NULL AND changed_at < ? ORDER BY changed_at DESC, id DESC LIMIT 1").get(vehicleId, pacificDayEndUtc(ymd));
    if (row) return row.to_status;
    const first = db.prepare('SELECT from_status FROM vehicle_status_history WHERE vehicle_id = ? AND from_status IS NOT NULL ORDER BY changed_at, id LIMIT 1').get(vehicleId);
    return first ? first.from_status : current;
  }

  function openCriticalDefects(vehicleId) {
    return db.prepare("SELECT * FROM inspection_defects WHERE vehicle_id = ? AND status = 'open' AND critical = 1").all(vehicleId);
  }

  return { get, history, setStatus, recordMileage, scope, inScope, requiredDays, statusOn, openCriticalDefects };
}

// Who can open (read only) the documents filed on a vehicle, such as insurance and registration (Kris, 2026-12-11):
// fleet viewers, managers and leads (role rank 50+), the Manager and Team Lead / Driver departments, and authorized drivers.
function canViewVehicleDocs(db, user) {
  if (!user) return false;
  if (user.isOwner || user.permissions.has('fleet.view') || user.permissions.has('fleet.manage') || (user.role && user.role.rank >= 50)) return true;
  if (db.prepare("SELECT 1 FROM user_departments ud JOIN departments d ON d.id = ud.department_id WHERE ud.user_id = ? AND d.name IN ('Manager', 'Team Lead / Driver')").get(user.id)) return true;
  return !!db.prepare("SELECT 1 FROM driver_profiles WHERE user_id = ? AND status IN ('authorized','restricted')").get(user.id);
}
const vehicleDocs = (db, vehicleId) => db.prepare(`SELECT d.id, d.title, d.category, d.expiration_date, v.file_id, f.original_name, f.mime FROM documents d JOIN document_versions v ON v.document_id = d.id AND v.version = d.current_version
  LEFT JOIN files f ON f.id = v.file_id WHERE d.vehicle_id = ? AND d.status = 'active' ORDER BY d.category, d.title`).all(vehicleId);

module.exports = { canViewVehicleDocs, vehicleDocs, makeFleet, STATUS, STATUS_TONE, KINDS, WEEKDAYS, EXPENSE_CATEGORIES, money, dollars, intOr };
