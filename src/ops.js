'use strict';
// Shared helpers for Phase 4 (daily operations): location scope, date ranges, file labels and record-file ZIPs.
const fs = require('fs');
const path = require('path');
const { ZipArchive } = require('archiver');
const { nowIso, fmtDateTime, displayName, pacificToday } = require('./util');

const userLocs = (db, uid) => db.prepare('SELECT primary_location_id id FROM users WHERE id = ? UNION SELECT location_id FROM user_locations WHERE user_id = ?').all(uid, uid).map((x) => x.id).filter(Boolean);
// null = company-wide (employees.view); otherwise the list of the user's locations.
const scopeOf = (db, user) => (user.permissions.has('employees.view') ? null : userLocs(db, user.id));
const inLocs = (scope, locId) => scope === null || scope.includes(locId);
// An employee is in a reviewer's scope when they share a location (or the reviewer is company-wide).
function employeeInScope(db, reviewer, employeeId) {
  const s = scopeOf(db, reviewer);
  if (s === null) return true;
  return userLocs(db, employeeId).some((l) => s.includes(l));
}
// Active users holding a permission who can see records at a location.
function usersFor(db, perm, locationId, excludeId = 0) {
  return db.prepare(`SELECT DISTINCT u.id FROM users u JOIN role_permissions rp ON rp.role_id = u.role_id AND rp.permission = ?
    WHERE u.status = 'active' AND u.id <> ? AND (u.role_id IN (SELECT role_id FROM role_permissions WHERE permission = 'employees.view')
      OR u.primary_location_id = ? OR u.id IN (SELECT user_id FROM user_locations WHERE location_id = ?))`).all(perm, excludeId || 0, locationId || 0, locationId || 0).map((x) => x.id);
}
const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
function daysIn(from, to, max = 400) { const out = []; for (let d = from; d <= to && out.length < max; d = addDays(d, 1)) out.push(d); return out; }
const weekdayName = (ymd) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
const hhmm = (s) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(s || '')) ? s : null);
const fmtTime = (s) => { if (!s) return ''; const [h, m] = s.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
const num = (v, max = 100000) => { const n = Number(String(v ?? '').replace(/[,\s$]/g, '')); return v !== '' && v !== undefined && v !== null && Number.isFinite(n) && n >= 0 && n <= max ? Math.round(n * 100) / 100 : null; };
const label = (db, fileId, text) => db.prepare('INSERT OR REPLACE INTO file_labels (file_id, label) VALUES (?, ?)').run(fileId, text);
const filesFor = (db, entityType, id) => db.prepare('SELECT f.*, l.label FROM files f LEFT JOIN file_labels l ON l.file_id = f.id WHERE f.entity_type = ? AND f.entity_id = ? AND f.archived_at IS NULL ORDER BY f.id').all(entityType, id);
const safeName = (s) => String(s).replace(/[\\/:*?"<>|]+/g, '_').trim().slice(0, 90);

// Streams a record-file ZIP: report PDFs, supporting files with checksums, and a README that names anything missing.
async function sendRecordZip(req, res, { number, filename, heading, lines, reports, files, skipped = [] }) {
  const { uploadDir, settings } = req.app.locals;
  const { reportFile } = require('./routes/reports');
  const pdfs = []; let n = 1;
  for (const [title, key, f] of reports) {
    const out = await reportFile(req, key, f, 'pdf');
    pdfs.push({ name: `${String(n++).padStart(2, '0')} ${safeName(title)}.pdf`, buf: out.buf });
  }
  const present = []; const missing = [];
  for (const x of files) {
    const full = path.join(uploadDir, path.basename(x.row.stored_name));
    if (fs.existsSync(full)) present.push({ full, name: `${x.folder}/${x.row.uploaded_at.slice(0, 10)} ${safeName(x.row.original_name)}`, sha: x.row.sha256 });
    else missing.push(`${x.folder}/${x.row.original_name}`);
  }
  res.set('Cache-Control', 'private, no-store');
  res.attachment(filename);
  const zip = new ZipArchive({ zlib: { level: 6 } });
  zip.on('error', (e) => res.destroy(e));
  zip.pipe(res);
  pdfs.forEach((p) => zip.append(p.buf, { name: p.name }));
  present.forEach((x) => zip.file(x.full, { name: x.name }));
  zip.append(`${settings().company_name}\n${heading} ${number}\n${lines.join('\n')}\nGenerated ${fmtDateTime(nowIso())} by ${displayName(req.user)}\n\nSections: ${pdfs.length} reports, ${present.length} supporting files.\n`
    + `${skipped.length ? `\nNot included (permission):\n- ${skipped.join('\n- ')}\n` : ''}${missing.length ? `\nEXPORT FAILURES (files missing from storage, not silently omitted):\n- ${missing.join('\n- ')}\n` : ''}`
    + '\nSHA256SUMS.txt lists the checksum recorded when each supporting file was uploaded.\n', { name: '00_README.txt' });
  zip.append(present.map((x) => `${x.sha}  ${x.name}`).join('\n') + '\n', { name: 'SHA256SUMS.txt' });
  await zip.finalize();
}
function recordPackage(req, { prefix, key, title, f, count, purpose, entityType, entityId }) {
  const { db, svc, audit } = req.app.locals;
  const number = svc.nextNumber('report_runs', `${prefix}-${pacificToday().replace(/-/g, '')}-`, 3);
  db.prepare('INSERT INTO report_runs (number, report_key, title, format, filters_json, row_count, generated_by, generated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(number, key, title, 'zip', JSON.stringify({ ...f, purpose }), count, req.user.id, nowIso());
  audit.log(req, `${key}.downloaded`, { entityType, entityId, after: { package: number }, reason: purpose });
  return number;
}

module.exports = { userLocs, scopeOf, inLocs, employeeInScope, usersFor, addDays, daysIn, weekdayName, hhmm, fmtTime, num, label, filesFor, safeName, sendRecordZip, recordPackage };
