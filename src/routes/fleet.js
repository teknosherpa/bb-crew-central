'use strict';
// Fleet: vehicle profiles, statuses, assignments, mileage, expenses, QR codes and the complete vehicle file.
const express = require('express');
const path = require('path');
const fs = require('fs');
const QRCode = require('qrcode');
const { ZipArchive } = require('archiver');
const { rich, html, raw, str, nowIso, fmtDate, fmtDateTime, isYmd, pacificToday, displayName, randomToken, HttpError } = require('../util');
const { empNo } = require('../util');
const { csrfField, options, field, empty, confirmAttr, pill, seesArchived } = require('../ui');
const { STATUS, STATUS_TONE, KINDS, WEEKDAYS, EXPENSE_CATEGORIES, money, dollars, intOr, canViewVehicleDocs, vehicleDocs } = require('../fleet');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const perm = (...p) => (req, res, next) => req.app.locals.auth.requirePerm(...p)(req, res, next);

const statusPill = (s) => pill(STATUS[s] || s, STATUS_TONE[s] || '');
const vLabel = (v) => `Unit ${v.unit_number} · ${v.name}`;
const appBase = (req) => (process.env.APP_URL || req.app.locals.settings().app_url || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');

function banner(v) {
  if (v.status === 'out_of_service') return html`<div class="alert-banner critical" role="alert"><b>OUT OF SERVICE. Do not drive this vehicle.</b> Only an authorized person can return it to service.</div>`;
  if (v.status === 'maintenance_required') return html`<div class="banner warn"><b>Maintenance required.</b> Check with your manager before using this vehicle.</div>`;
  if (v.status === 'retired') return html`<div class="banner">This vehicle is retired. Its records are kept.</div>`;
  return '';
}

function loadVehicle(req, id, { admin = false } = {}) {
  const { db, fleet } = req.app.locals;
  const v = db.prepare('SELECT v.*, l.name location_name, u.legal_name driver_legal, u.preferred_name driver_pref FROM vehicles v LEFT JOIN locations l ON l.id = v.location_id LEFT JOIN users u ON u.id = v.assigned_user_id WHERE v.id = ?').get(Number(id));
  if (!v) throw new HttpError(404, 'Vehicle not found.');
  if (admin && !fleet.inScope(req.user, v.location_id)) throw new HttpError(404, 'Vehicle not found.');
  return v;
}

// ================= Everyone: vehicle list and the page a QR code opens =================
r.get('/fleet', login, (req, res) => {
  const { db } = req.app.locals;
  const vs = db.prepare("SELECT v.*, l.name location_name FROM vehicles v LEFT JOIN locations l ON l.id = v.location_id WHERE v.status <> 'retired' ORDER BY l.name, v.unit_number").all();
  const mine = req.user.primary_location_id;
  vs.sort((a, b) => (b.location_id === mine) - (a.location_id === mine));
  res.page({
    title: 'Vehicles',
    body: html`<div class="page-head"><h1>Vehicles</h1>${req.user.permissions.has('fleet.view') ? html`<a class="btn" href="/admin/fleet">Manage fleet</a>` : ''}</div>
    <p class="muted small">Tip: scan the QR code inside a truck to jump straight to its page.</p>
    ${vs.length ? html`<div class="stack-sm">${vs.map((v) => html`<a class="ann-card ${v.status === 'out_of_service' ? 'prio-urgent' : v.status === 'maintenance_required' ? 'prio-important' : ''}" href="/fleet/${v.id}">
      <div class="ann-title">${vLabel(v)} ${statusPill(v.status)}</div><div class="muted small">${[v.year, v.make, v.model].filter(Boolean).join(' ')}${v.location_name ? ` · ${v.location_name}` : ''}</div></a>`)}</div>`
      : empty('No vehicles have been added yet.')}`,
  });
});

// QR codes point here. A random token (not the unit number) so labels can't be guessed; sign-in is required.
r.get('/v/:token', login, (req, res, next) => {
  const v = req.app.locals.db.prepare('SELECT id FROM vehicles WHERE qr_token = ?').get(str(req.params.token, 64));
  if (!v) return next(new HttpError(404, 'This QR code is not linked to a vehicle.'));
  res.redirect(`/fleet/${v.id}`);
});

r.get('/fleet/:id', login, (req, res, next) => {
  if (!/^\d+$/.test(req.params.id)) return next('route');
  const { db } = req.app.locals;
  let v; try { v = loadVehicle(req, req.params.id); } catch (e) { return next(e); }
  const stock = db.prepare(`SELECT s.*, i.name, i.category FROM equipment_stock s JOIN equipment_items i ON i.id = s.item_id WHERE s.holder_type = 'vehicle' AND s.holder_id = ? AND (s.required_qty > 0 OR s.on_hand > 0) ORDER BY i.category, i.sort, i.name`).all(v.id);
  const defects = db.prepare("SELECT d.*, i.number FROM inspection_defects d JOIN inspections i ON i.id = d.inspection_id WHERE d.vehicle_id = ? AND d.status = 'open' ORDER BY d.critical DESC, d.id DESC").all(v.id);
  const today = pacificToday();
  const doneToday = db.prepare(`SELECT kind, number, submitted_at FROM inspections WHERE vehicle_id = ? AND inspection_date = ? AND ${require('../pretrip').ALL_CHECKED} ORDER BY id`).all(v.id, today);
  const canUse = v.status !== 'retired';
  const vdocs = canViewVehicleDocs(db, req.user) ? vehicleDocs(db, v.id) : null;
  res.page({
    title: vLabel(v),
    body: html`<p><a href="/fleet">← Vehicles</a>${req.user.permissions.has('fleet.view') ? html` · <a href="/admin/fleet/${v.id}">Full vehicle record</a>` : ''}</p>
    ${banner(v)}
    <section class="card"><div class="muted small">${v.kind}${v.location_name ? ` · ${v.location_name}` : ''}</div><h1>${vLabel(v)}</h1>
      <p>${statusPill(v.status)} ${[v.year, v.make, v.model].filter(Boolean).join(' ')}${v.plate ? ` · Plate ${v.plate}` : ''}${v.mileage !== null ? ` · ${v.mileage.toLocaleString()} mi` : ''}</p>
      ${doneToday.length ? html`<p class="small">Today: ${doneToday.map((x) => html`<span class="pill ok">${x.kind === 'pre' ? 'Pre-trip' : 'Post-trip'} done ${fmtDateTime(x.submitted_at).split(', ').pop()}</span> `)}</p>` : ''}
    </section>
    ${canUse ? html`<section class="quick-grid" aria-label="Vehicle actions">
      <a class="quick" href="/inspections/new?vehicle=${v.id}&kind=pre"><span><b>Pre-trip inspection</b></span></a>
      <a class="quick" href="/inspections/new?vehicle=${v.id}&kind=post"><span><b>Post-trip inspection</b></span></a>
      <a class="quick" href="/equipment/check/${v.id}"><span><b>Equipment checklist</b></span></a>
      <a class="quick" href="/maintenance/new?vehicle=${v.id}"><span><b>Report a problem</b></span></a></section>` : ''}
    ${defects.length ? html`<section class="card"><h2>Open Defects</h2><ul class="plain">${defects.map((d) => html`<li>${d.critical ? pill('Critical', 'critical') : pill('Defect', 'important')} <b>${d.item}</b>: ${d.description} <span class="muted small">(${d.number})</span></li>`)}</ul></section>` : ''}
    ${vdocs ? html`<section class="card" id="documents"><h2>Vehicle Documents</h2>${vdocs.length ? html`<ul class="list">${vdocs.map((d) => html`<li><span><b>${d.title}</b> <span class="muted small">${d.category}${d.expiration_date ? ` · expires ${fmtDate(d.expiration_date)}` : ''}</span>${d.expiration_date && d.expiration_date < today ? html` ${pill('Expired', 'critical')}` : ''}</span>
      ${d.file_id ? html`<a class="btn btn-sm" href="/files/${d.file_id}" target="_blank" rel="noopener">Open</a>` : html`<a class="btn btn-sm" href="/fleet/${v.id}/documents/${d.id}">Open</a>`}</li>`)}</ul>` : empty('No insurance, registration or other documents have been uploaded for this vehicle yet.')}
      <p class="small muted">View only. Management uploads and updates these.</p></section>` : ''}
    ${v.instructions ? html`<section class="card"><h2>Instructions for This Vehicle</h2><div class="pre">${rich(v.instructions)}</div></section>` : ''}
    <section class="card"><div class="row-between"><h2>Equipment on This Vehicle</h2>${(() => { const pr = v.equipment_profile_id && db.prepare('SELECT id, name FROM equipment_profiles WHERE id = ?').get(v.equipment_profile_id); return pr ? html`<a class="small" href="/equipment/lists?id=${pr.id}">Standard list: ${pr.name} →</a>` : html`<a class="small" href="/equipment/lists">Standard equipment lists →</a>`; })()}</div>${stock.length ? html`${[...new Set(stock.map((s) => s.category))].map((cat) => { const cs = stock.filter((s) => s.category === cat); const short = cs.filter((s) => s.on_hand < s.required_qty).length;
      return html`<details class="cat-group" open><summary>${cat} <span class="cat-count">${cs.length} item${cs.length === 1 ? '' : 's'}${short ? ` · ${short} short` : ''}</span></summary><div class="tbl-wrap"><table class="tbl small tbl-fixed"><colgroup><col style="width:55%"><col style="width:20%"><col style="width:25%"></colgroup><thead><tr><th>Item</th><th>Required</th><th>Last count</th></tr></thead><tbody>
      ${cs.map((s) => html`<tr class="${s.on_hand < s.required_qty ? 'row-warn' : ''}"><td>${s.name}</td><td>${s.required_qty}</td><td>${s.on_hand}${s.damaged ? html` <span class="pill important">${s.damaged} damaged</span>` : ''}</td></tr>`)}</tbody></table></div></details>`; })}` : empty('No standard equipment list set for this vehicle yet.')}</section>`,
  });
});

r.get('/fleet/:id/documents/:did', login, (req, res, next) => {
  const { db } = req.app.locals;
  let v; try { v = loadVehicle(req, req.params.id); } catch (e) { return next(e); }
  if (!canViewVehicleDocs(db, req.user)) return next(new HttpError(403, 'Not allowed.'));
  const d = db.prepare("SELECT d.*, dv.body_text FROM documents d JOIN document_versions dv ON dv.document_id = d.id AND dv.version = d.current_version WHERE d.id = ? AND d.vehicle_id = ? AND d.status = 'active'").get(Number(req.params.did), v.id);
  if (!d) return next(new HttpError(404, 'Document not found.'));
  res.page({ title: d.title, body: html`<p><a href="/fleet/${v.id}#documents">← ${vLabel(v)}</a></p><article class="card"><div class="muted small">${d.category}</div><h1>${d.title}</h1>${d.body_text ? rich(d.body_text) : empty('No text.')}</article>` });
});

// ================= Management =================
r.get('/admin/fleet', perm('fleet.view'), (req, res) => {
  const { db, fleet } = req.app.locals;
  const sc = fleet.scope(req.user);
  const st = STATUS[req.query.status] ? req.query.status : '';
  const loc = Number(req.query.location) || null;
  const w = []; const p = [];
  if (st) { w.push('v.status = ?'); p.push(st); } else w.push("v.status <> 'retired'");
  if (loc) { w.push('v.location_id = ?'); p.push(loc); }
  if (sc) { w.push(`v.location_id IN (${sc.map(() => '?').join(',') || 0})`); p.push(...sc); }
  const vs = db.prepare(`SELECT v.*, l.name location_name,
      (SELECT COUNT(*) FROM inspection_defects d WHERE d.vehicle_id = v.id AND d.status = 'open') defects,
      (SELECT COUNT(*) FROM maintenance_requests m WHERE m.vehicle_id = v.id AND m.status NOT IN ('Completed','Verified','Closed')) open_maint,
      (SELECT MAX(submitted_at) FROM inspections i WHERE i.vehicle_id = v.id) last_insp
    FROM vehicles v LEFT JOIN locations l ON l.id = v.location_id WHERE ${w.join(' AND ')} ORDER BY v.unit_number`).all(...p);
  const today = pacificToday();
  const soon = (d) => d && d <= new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
  const locs = db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all();
  const canManage = req.user.permissions.has('fleet.manage');
  res.page({
    title: 'Fleet', wide: true,
    body: html`<div class="page-head"><h1>Fleet</h1><div class="btn-row">
      <a class="btn" href="/admin/inspections">Inspections</a><a class="btn" href="/admin/maintenance">Maintenance</a><a class="btn" href="/admin/equipment">Equipment</a>
      ${canManage ? html`<a class="btn" href="/admin/fleet/labels">Print QR labels</a><a class="btn btn-primary" href="/admin/fleet/new">Add vehicle</a>` : ''}</div></div>
    <form class="filters" method="get"><select name="status" aria-label="Status">${options(Object.entries(STATUS), st, { blank: 'All in use' })}</select>
      <select name="location" aria-label="Location">${options(locs.map((l) => [l.id, l.name]), loc, { blank: 'All locations' })}</select><button class="btn">Filter</button></form>
    ${vs.length ? html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Vehicle</th><th>Status</th><th>Location</th><th>Mileage</th><th>Registration</th><th>Annual inspection</th><th>Open issues</th><th>Last inspection</th></tr></thead><tbody>
    ${vs.map((v) => html`<tr><td><a href="/admin/fleet/${v.id}">${vLabel(v)}</a><div class="muted small">${[v.year, v.make, v.model].filter(Boolean).join(' ')}${v.is_demo ? ' · DEMO' : ''}</div></td>
      <td>${statusPill(v.status)}</td><td>${v.location_name || ''}</td><td>${v.mileage !== null ? v.mileage.toLocaleString() : ''}</td>
      <td class="${v.registration_exp && v.registration_exp < today ? 'txt-critical' : ''}">${fmtDate(v.registration_exp)}${soon(v.registration_exp) ? ' ⚠' : ''}</td>
      <td class="${v.annual_inspection_exp && v.annual_inspection_exp < today ? 'txt-critical' : ''}">${fmtDate(v.annual_inspection_exp)}${soon(v.annual_inspection_exp) ? ' ⚠' : ''}</td>
      <td>${v.defects ? pill(`${v.defects} defect${v.defects > 1 ? 's' : ''}`, 'important') : ''} ${v.open_maint ? pill(`${v.open_maint} repair${v.open_maint > 1 ? 's' : ''}`, '') : ''}</td>
      <td class="small">${fmtDateTime(v.last_insp)}</td></tr>`)}</tbody></table></div>` : empty('No vehicles match.')}`,
  });
});

const FIELDS = ['unit_number', 'name', 'kind', 'year', 'make', 'model', 'vin', 'plate', 'classification', 'gvwr', 'location_id', 'registration_exp', 'annual_inspection_exp', 'insurance_info', 'instructions', 'equipment_profile_id', 'inspection_days', 'maint_owner_id', 'acquired_date'];
function readVehicle(req) {
  const b = req.body;
  const f = {
    unit_number: str(b.unit_number, 30), name: str(b.name, 120), kind: KINDS.includes(b.kind) ? b.kind : 'Truck', year: intOr(b.year), make: str(b.make, 60) || null, model: str(b.model, 60) || null,
    vin: str(b.vin, 17).toUpperCase() || null, plate: str(b.plate, 15).toUpperCase() || null, classification: str(b.classification, 80) || null, gvwr: intOr(b.gvwr),
    location_id: Number(b.location_id) || null, registration_exp: str(b.registration_exp, 10) || null, annual_inspection_exp: str(b.annual_inspection_exp, 10) || null,
    insurance_info: str(b.insurance_info, 1000) || null, instructions: str(b.instructions, 5000) || null, equipment_profile_id: Number(b.equipment_profile_id) || null,
    inspection_days: [].concat(b.inspection_days || []).map(Number).filter((n) => n >= 0 && n <= 6).join(','), maint_owner_id: Number(b.maint_owner_id) || null, acquired_date: str(b.acquired_date, 10) || null,
  };
  if (!f.unit_number || !f.name) throw new HttpError(400, 'Unit number and name are required.');
  if (f.year && (f.year < 1950 || f.year > 2100)) throw new HttpError(400, 'Check the model year.');
  if (f.vin && !/^[A-HJ-NPR-Z0-9]{11,17}$/.test(f.vin)) throw new HttpError(400, 'A VIN has 17 letters and numbers (no I, O or Q). Older vehicles may have fewer.');
  for (const k of ['registration_exp', 'annual_inspection_exp', 'acquired_date']) if (f[k] && !isYmd(f[k])) throw new HttpError(400, 'Check the dates.');
  return f;
}

function vehicleForm(req, v) {
  const { db, settings } = req.app.locals;
  const locs = db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all();
  const profiles = db.prepare("SELECT id, name FROM equipment_profiles WHERE status = 'active' ORDER BY name").all();
  const staff = db.prepare("SELECT id, legal_name, preferred_name FROM users WHERE status = 'active' ORDER BY legal_name").all();
  const val = (k) => (v ? v[k] ?? '' : '');
  const days = new Set(String(v ? v.inspection_days ?? settings().default_inspection_days : settings().default_inspection_days).split(',').filter(Boolean).map(Number));
  return html`<form method="post" enctype="multipart/form-data" action="${v ? `/admin/fleet/${v.id}/edit` : '/admin/fleet'}" class="card stack">${csrfField(req)}
    <div class="grid-3">${field('Unit number', html`<input name="unit_number" required maxlength="30" value="${val('unit_number')}" placeholder="e.g. 12">`)}
      ${field('Vehicle name', html`<input name="name" required maxlength="120" value="${val('name')}" placeholder="e.g. 26-ft Box Truck">`)}
      ${field('Type', html`<select name="kind">${options(KINDS, val('kind') || 'Truck')}</select>`)}</div>
    <div class="grid-3">${field('Year', html`<input name="year" inputmode="numeric" maxlength="4" value="${val('year')}">`)}${field('Make', html`<input name="make" maxlength="60" value="${val('make')}">`)}${field('Model', html`<input name="model" maxlength="60" value="${val('model')}">`)}</div>
    <div class="grid-3">${field('VIN', html`<input name="vin" maxlength="17" value="${val('vin')}">`)}${field('License plate', html`<input name="plate" maxlength="15" value="${val('plate')}">`)}
      ${field('Gross vehicle weight rating (lb)', html`<input name="gvwr" inputmode="numeric" maxlength="7" value="${val('gvwr')}">`)}</div>
    <div class="grid-3">${field('Vehicle classification', html`<input name="classification" maxlength="80" value="${val('classification')}" placeholder="e.g. CMV over 10,001 lb">`, 'Used to pick inspection checklists. Enter what applies to your operating authority.')}
      ${field('Assigned location', html`<select name="location_id">${options(locs.map((l) => [l.id, l.name]), val('location_id'), { blank: '—' })}</select>`)}
      ${field('Acquired', html`<input type="date" name="acquired_date" value="${val('acquired_date')}">`)}</div>
    ${v ? '' : field('Current mileage', html`<input name="mileage" inputmode="numeric" maxlength="8">`)}
    <fieldset class="box"><legend>Compliance Dates and Insurance</legend><div class="grid-2">
      ${field('Registration expires', html`<input type="date" name="registration_exp" value="${val('registration_exp')}">`)}
      ${field('Annual inspection expires', html`<input type="date" name="annual_inspection_exp" value="${val('annual_inspection_exp')}">`)}</div>
      ${field('Insurance information (carrier, policy number, agent)', html`<textarea name="insurance_info" rows="2" maxlength="1000">${val('insurance_info')}</textarea>`, 'Upload the actual registration, insurance and inspection paperwork from the vehicle page after saving.')}</fieldset>
    <fieldset class="box"><legend>Inspections, Equipment and Maintenance</legend>
      <div class="lbl">Days a pre-trip inspection is expected</div><div class="choice-row">${WEEKDAYS.map(([n, l]) => html`<label class="check"><input type="checkbox" name="inspection_days" value="${n}" ${days.has(n) ? 'checked' : ''}> ${l}</label>`)}</div>
      <p class="small muted">Used by the missing-inspection report. Days the vehicle is out of service or retired are not counted.</p>
      <div class="grid-2">${field('Standard equipment list', html`<select name="equipment_profile_id">${options(profiles.map((x) => [x.id, x.name]), val('equipment_profile_id'), { blank: 'None' })}</select>`)}
        ${field('Maintenance responsibility', html`<select name="maint_owner_id">${options(staff.map((u) => [u.id, displayName(u)]), val('maint_owner_id'), { blank: 'Fleet managers' })}</select>`)}</div></fieldset>
    ${field('Instructions for drivers (shown when the QR code is scanned)', html`<textarea data-rich name="instructions" rows="4" maxlength="5000">${val('instructions')}</textarea>`)}
    ${field('Vehicle photo', html`<input type="file" name="files" accept="image/*">`)}
    ${v ? field('Reason for change (optional)', html`<input name="reason" maxlength="300">`) : ''}
    <div class="btn-row"><button class="btn btn-primary btn-lg" data-once>${v ? 'Save' : 'Add vehicle'}</button><a class="btn" href="${v ? `/admin/fleet/${v.id}` : '/admin/fleet'}">Cancel</a></div></form>`;
}

// Apply a standard equipment list: sets required quantities, never touches counted stock.
function applyProfile(db, vehicleId, profileId) {
  if (!profileId) return;
  const up = db.prepare(`INSERT INTO equipment_stock (holder_type, holder_id, item_id, required_qty, on_hand, damaged, updated_at) VALUES ('vehicle', ?, ?, ?, 0, 0, ?)
    ON CONFLICT(holder_type, holder_id, item_id) DO UPDATE SET required_qty = excluded.required_qty, updated_at = excluded.updated_at`);
  for (const it of db.prepare('SELECT * FROM equipment_profile_items WHERE profile_id = ?').all(profileId)) up.run(vehicleId, it.item_id, it.required_qty, nowIso());
}

r.get('/admin/fleet/new', perm('fleet.manage'), (req, res) => res.page({ title: 'Add Vehicle', body: html`<h1>Add Vehicle</h1>${vehicleForm(req, null)}` }));
r.post('/admin/fleet', perm('fleet.manage'), (req, res, next) => {
  const { db, audit, fleet, saveUploads } = req.app.locals;
  let f; try { f = readVehicle(req); } catch (e) { return next(e); }
  if (db.prepare('SELECT 1 FROM vehicles WHERE unit_number = ?').get(f.unit_number)) return next(new HttpError(400, `Unit ${f.unit_number} already exists.`));
  const now = nowIso();
  const id = Number(db.prepare(`INSERT INTO vehicles (${FIELDS.join(', ')}, qr_token, created_by, created_at, updated_at) VALUES (${FIELDS.map(() => '?').join(', ')}, ?, ?, ?, ?)`)
    .run(...FIELDS.map((k) => f[k]), randomToken(12), req.user.id, now, now).lastInsertRowid);
  const v = fleet.get(id);
  fleet.history(req, v, 'created', { detail: `Added at ${f.location_id ? db.prepare('SELECT name FROM locations WHERE id = ?').get(f.location_id).name : 'no location'}` });
  try { fleet.recordMileage(req, v, intOr(req.body.mileage), 'Initial entry'); } catch (e) { /* ignore unrealistic initial value */ }
  applyProfile(db, id, f.equipment_profile_id);
  req.files = (req.files || []).filter((x) => x.mimetype.startsWith('image/')).slice(0, 1);
  const [photo] = saveUploads(req, 'vehicle_photo', 'vehicle', id);
  if (photo) db.prepare('UPDATE vehicles SET photo_file_id = ? WHERE id = ?').run(photo, id);
  audit.log(req, 'vehicle.created', { entityType: 'vehicle', entityId: id, after: { unit_number: f.unit_number, name: f.name, vin: f.vin, plate: f.plate } });
  res.flash('ok', 'Vehicle added.');
  res.redirect(`/admin/fleet/${id}`);
});

r.get('/admin/fleet/labels', perm('fleet.manage'), async (req, res) => {
  const vs = req.app.locals.db.prepare("SELECT * FROM vehicles WHERE status <> 'retired' ORDER BY unit_number").all();
  const svgs = await Promise.all(vs.map((v) => QRCode.toString(`${appBase(req)}/v/${v.qr_token}`, { type: 'svg', margin: 1 })));
  res.page({
    title: 'Vehicle QR Labels', wide: true,
    body: html`<div class="page-head no-print"><h1>Vehicle QR Labels</h1><button class="btn btn-primary" type="button" data-print>Print</button></div>
    <p class="muted small no-print">Each code opens that vehicle's page in Crew Central after the employee signs in. Codes point to ${appBase(req)}; set the web address in Company Settings if this is wrong.</p>
    <div class="qr-grid">${vs.map((v, i) => html`<div class="qr-label"><div class="qr">${raw(svgs[i])}</div><b>${settingsName(req)}</b><div class="qr-unit">Unit ${v.unit_number}</div><div class="small">${v.name}</div><div class="small">Scan for inspections, equipment and problems</div></div>`)}</div>`,
  });
});
const settingsName = (req) => req.app.locals.settings().app_name || 'Crew Central';

r.get('/admin/fleet/:id', perm('fleet.view'), (req, res, next) => {
  if (!/^\d+$/.test(req.params.id)) return next('route');
  const { db } = req.app.locals;
  let v; try { v = loadVehicle(req, req.params.id, { admin: true }); } catch (e) { return next(e); }
  const has = (p) => req.user.permissions.has(p);
  const manage = has('fleet.manage');
  const docs = db.prepare("SELECT * FROM documents WHERE vehicle_id = ? ORDER BY status, category, title").all(v.id);
  const hist = db.prepare('SELECT h.*, u.legal_name FROM vehicle_status_history h LEFT JOIN users u ON u.id = h.changed_by WHERE vehicle_id = ? ORDER BY h.id DESC LIMIT 15').all(v.id);
  const miles = db.prepare('SELECT m.*, u.legal_name FROM vehicle_mileage m LEFT JOIN users u ON u.id = m.recorded_by WHERE vehicle_id = ? ORDER BY m.id DESC LIMIT 8').all(v.id);
  const insps = db.prepare('SELECT i.*, u.legal_name, u.preferred_name FROM inspections i JOIN users u ON u.id = i.user_id WHERE vehicle_id = ? ORDER BY i.id DESC LIMIT 8').all(v.id);
  const defects = db.prepare("SELECT d.*, i.number FROM inspection_defects d JOIN inspections i ON i.id = d.inspection_id WHERE d.vehicle_id = ? AND d.status = 'open' ORDER BY d.critical DESC, d.id").all(v.id);
  const maint = db.prepare("SELECT * FROM maintenance_requests WHERE vehicle_id = ? AND status NOT IN ('Verified','Closed') ORDER BY id DESC").all(v.id);
  const pms = db.prepare("SELECT p.*, u.legal_name FROM pm_schedules p LEFT JOIN users u ON u.id = p.responsible_id WHERE vehicle_id = ? AND p.status = 'active' ORDER BY COALESCE(next_date, '9999')").all(v.id);
  const services = db.prepare('SELECT * FROM maintenance_records WHERE vehicle_id = ? ORDER BY performed_date DESC, id DESC LIMIT 8').all(v.id);
  const expenses = has('fleet.manage') || has('maintenance.manage') ? db.prepare('SELECT * FROM vehicle_expenses WHERE vehicle_id = ? ORDER BY expense_date DESC, id DESC LIMIT 10').all(v.id) : null;
  const locs = db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all();
  const drivers = db.prepare("SELECT id, legal_name, preferred_name, employee_number FROM users WHERE status = 'active' ORDER BY legal_name").all();
  const notesOn = seesArchived(req);
  const notes = notesOn ? db.prepare('SELECT n.*, u.legal_name, u.preferred_name, e.legal_name e_legal_name, e.preferred_name e_preferred_name FROM vehicle_notes n JOIN users u ON u.id = n.created_by LEFT JOIN users e ON e.id = n.updated_by WHERE n.vehicle_id = ? AND n.removed_at IS NULL ORDER BY n.id DESC').all(v.id) : [];
  const today = pacificToday();
  const dateCell = (d) => (d ? html`<span class="${d < today ? 'txt-critical' : ''}">${fmtDate(d)}${d < today ? ' (expired)' : ''}</span>` : html`<span class="muted">Not entered</span>`);
  const critical = defects.filter((d) => d.critical);
  const driveable = !['out_of_service', 'retired'].includes(v.status);
  const kindLabel = { created: 'Added', status: 'Status changed', out_of_service: 'Placed out of service', return_to_service: 'Returned to service', retired: 'Retired', assignment: 'Assignment changed', edited: 'Details edited' };
  res.page({
    title: vLabel(v), wide: true,
    body: html`<p><a href="/admin/fleet">← Fleet</a> · <a href="/fleet/${v.id}">Driver view</a></p>${banner(v)}
    <div class="page-head"><div><div class="muted small">${v.kind}${v.classification ? ` · ${v.classification}` : ''}${v.is_demo ? ' · DEMO' : ''}</div><h1>${vLabel(v)}</h1><div>${statusPill(v.status)}</div></div>
      <div class="btn-row">${manage ? html`<a class="btn" href="/admin/fleet/${v.id}/edit">Edit</a><a class="btn" href="/admin/fleet/${v.id}/label">QR label</a>` : ''}<a class="btn btn-primary" href="/admin/fleet/${v.id}/file">Download complete vehicle file</a></div></div>
    <div class="cols">
      <section class="card"><h2>Vehicle</h2>
        ${v.photo_file_id ? html`<img src="/files/${v.photo_file_id}" alt="Photo of unit ${v.unit_number}" class="attach-img">` : ''}
        <dl class="kv"><dt>Year / make / model</dt><dd>${[v.year, v.make, v.model].filter(Boolean).join(' ')}</dd><dt>VIN</dt><dd>${v.vin || ''}</dd><dt>Plate</dt><dd>${v.plate || ''}</dd>
        <dt>GVWR</dt><dd>${v.gvwr ? `${v.gvwr.toLocaleString()} lb` : ''}</dd><dt>Mileage</dt><dd>${v.mileage !== null ? v.mileage.toLocaleString() : 'Not recorded'}</dd>
        <dt>Location</dt><dd>${v.location_name || ''}</dd><dt>Assigned driver</dt><dd>${v.driver_legal ? displayName({ legal_name: v.driver_legal, preferred_name: v.driver_pref }) : 'None'}</dd>
        <dt>Acquired</dt><dd>${fmtDate(v.acquired_date)}</dd>${v.retired_date ? html`<dt>Retired</dt><dd>${fmtDate(v.retired_date)}</dd>` : ''}
        <dt>Inspection days</dt><dd>${WEEKDAYS.filter(([n]) => req.app.locals.fleet.requiredDays(v, req.app.locals.settings()).has(n)).map(([, l]) => l).join(', ') || 'None'}</dd></dl>
        ${manage ? html`<form method="post" action="/admin/fleet/${v.id}/mileage" class="row-form">${csrfField(req)}<input name="mileage" inputmode="numeric" placeholder="New odometer reading" required aria-label="Odometer reading"><button class="btn">Record mileage</button></form>` : ''}
      </section>
      <section class="card"><h2>Compliance</h2><dl class="kv"><dt>Registration expires</dt><dd>${dateCell(v.registration_exp)}</dd><dt>Annual inspection expires</dt><dd>${dateCell(v.annual_inspection_exp)}</dd>
        <dt>Insurance</dt><dd class="pre">${rich(v.insurance_info || 'Not entered')}</dd></dl>
        <h3>Documents</h3>${docs.length ? html`<ul class="plain">${docs.map((d) => html`<li><a href="${require('./documents').canManageDoc(req.user, d) ? `/admin/documents/${d.id}` : `/fleet/${v.id}#documents`}">${d.title}</a> <span class="muted small">${d.category} · v${d.current_version}${d.expiration_date ? ` · expires ${fmtDate(d.expiration_date)}` : ''}</span>${d.status === 'archived' ? html` <span class="pill muted">Archived</span>` : ''}</li>`)}</ul>` : empty('No registration, insurance or inspection paperwork uploaded yet.')}
        ${has('documents.regulatory') ? html`<a class="btn btn-sm" href="/admin/documents/new?vehicle=${v.id}">Upload a vehicle document</a> <a class="btn btn-sm" href="/admin/documents/new?vehicle=${v.id}&category=Annual%20Vehicle%20Inspection">Upload annual inspection</a>` : ''}
      </section>
    </div>
    ${notesOn ? html`<section class="card" id="notes"><h2>Notes</h2><p class="small muted">Only Owners and Admins can see and add these notes.</p>
      <form method="post" action="/admin/fleet/${v.id}/notes" class="stack">${csrfField(req)}${field('Add a note', html`<textarea data-rich name="body" rows="3" required maxlength="4000" placeholder="e.g. Passenger door sticks in cold weather. Tires replaced at Les Schwab."></textarea>`)}<div><button class="btn btn-primary" data-once>Add note</button></div></form>
      ${notes.length ? html`<ul class="timeline" style="margin-top:16px">${notes.map((n) => html`<li><div class="small muted">${fmtDateTime(n.created_at)} · ${displayName(n)}${n.updated_at ? ` · edited ${fmtDateTime(n.updated_at)} by ${displayName({ legal_name: n.e_legal_name, preferred_name: n.e_preferred_name })}` : ''}</div>
        ${rich(n.body)}
        <details><summary class="small">Edit or remove</summary><form method="post" action="/admin/fleet/${v.id}/notes/${n.id}" class="stack">${csrfField(req)}<textarea data-rich name="body" rows="3" required maxlength="4000">${n.body}</textarea>
          <div class="btn-row"><button class="btn btn-sm">Save changes</button></div></form>
          <form method="post" action="/admin/fleet/${v.id}/notes/${n.id}/remove" class="inline">${csrfField(req)}<button class="btn btn-sm btn-quiet" ${confirmAttr('Remove this note?')}>Remove note</button></form></details></li>`)}</ul>` : ''}
    </section>` : ''}
    ${has('fleet.manage') || has('fleet.return_to_service') ? html`<section class="card stack"><h2>Status and Assignment</h2>
      ${v.status === 'out_of_service' ? (has('fleet.return_to_service') ? html`<form method="post" action="/admin/fleet/${v.id}/return-to-service" class="stack box">${csrfField(req)}
          <b>Return to service</b>${critical.length ? html`<p class="txt-critical small">${critical.length} critical defect${critical.length > 1 ? 's are' : ' is'} still open. Record the correction on each one first (below), or confirm here that you checked it.</p>` : ''}
          ${field('What was checked or repaired? (required)', html`<input name="note" required maxlength="1000">`)}
          ${critical.length ? html`<label class="check"><input type="checkbox" name="confirm_defects" value="1" required> I confirm every critical defect listed below was corrected and this vehicle is safe to operate.</label>` : ''}
          <div><button class="btn btn-primary" ${confirmAttr('Authorize this vehicle to return to service? Your name is recorded on the authorization.')}>Authorize return to service</button></div></form>`
        : html`<p class="small">Only people authorized to return vehicles to service can clear this status.</p>`) : ''}
      ${manage && v.status !== 'retired' ? html`
        ${v.status !== 'out_of_service' ? html`<form method="post" action="/admin/fleet/${v.id}/status" class="row-form">${csrfField(req)}<input type="hidden" name="to" value="out_of_service">
          <input name="reason" required maxlength="500" placeholder="Why is it unsafe or unavailable?" aria-label="Out of service reason"><button class="btn btn-danger" ${confirmAttr('Place this vehicle out of service? Drivers will be told not to drive it.')}>Place out of service</button></form>` : ''}
        ${driveable ? html`<form method="post" action="/admin/fleet/${v.id}/status" class="row-form">${csrfField(req)}<select name="to" aria-label="New status">${options(Object.entries(STATUS).filter(([k]) => !['out_of_service', 'retired', v.status].includes(k)), null)}</select>
          <input name="reason" maxlength="300" placeholder="Note (optional)" aria-label="Note"><button class="btn">Change status</button></form>` : ''}
        <form method="post" action="/admin/fleet/${v.id}/assign" class="row-form">${csrfField(req)}
          <select name="location_id" aria-label="Location">${options(locs.map((l) => [l.id, l.name]), v.location_id, { blank: 'No location' })}</select>
          <select name="assigned_user_id" aria-label="Driver">${options(drivers.map((u) => [u.id, `${displayName(u)}${empNo(u.employee_number, ' (', ')')}`]), v.assigned_user_id, { blank: 'No assigned driver' })}</select>
          <input name="reason" maxlength="300" placeholder="Reason (optional)" aria-label="Reason"><button class="btn" ${driveable ? '' : 'disabled title="Out-of-service vehicles cannot be assigned"'}>Save assignment</button></form>
        <form method="post" action="/admin/fleet/${v.id}/status" class="row-form">${csrfField(req)}<input type="hidden" name="to" value="retired"><input name="reason" required maxlength="300" placeholder="Reason for retiring (sold, totaled…)" aria-label="Retirement reason">
          <button class="btn btn-quiet" ${confirmAttr('Retire this vehicle? All of its records are kept.')}>Retire vehicle</button></form>` : ''}
    </section>` : ''}
    ${defects.length ? html`<section class="card"><h2>Open Defects</h2><div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Reported</th><th>Item</th><th>Description</th><th></th></tr></thead><tbody>
      ${defects.map((d) => html`<tr><td><a href="/inspections/${d.inspection_id}">${d.number}</a></td><td>${d.critical ? pill('Critical', 'critical') : ''} ${d.item}</td><td>${d.description}</td><td><a href="/inspections/${d.inspection_id}#defects">Record correction</a></td></tr>`)}</tbody></table></div></section>` : ''}
    <div class="cols">
      <section class="card"><h2>Recent Inspections</h2>${insps.length ? html`<ul class="plain">${insps.map((i) => html`<li><a href="/inspections/${i.id}">${i.number}</a> ${i.kind === 'pre' ? 'Pre-trip' : 'Post-trip'} · ${fmtDateTime(i.submitted_at)} · ${displayName(i)} ${i.defect_count ? pill(`${i.defect_count} defect${i.defect_count > 1 ? 's' : ''}`, i.critical ? 'critical' : 'important') : pill('No defects', 'ok')}</li>`)}</ul>` : empty('No inspections yet.')}
        <a class="btn btn-sm" href="/reports/inspection-log?vehicle=${v.id}&run=1">All inspections</a></section>
      <section class="card"><h2>Open Maintenance</h2>${maint.length ? html`<ul class="plain">${maint.map((m) => html`<li><a href="/maintenance/${m.id}">${m.number}</a> ${m.category}: ${m.description.slice(0, 80)} ${pill(m.status)} ${m.priority === 'Critical Safety Issue' ? pill(m.priority, 'critical') : ''}</li>`)}</ul>` : empty('No open maintenance requests.')}
        <a class="btn btn-sm" href="/maintenance/new?vehicle=${v.id}">New maintenance request</a></section>
    </div>
    <section class="card"><h2>Preventative Maintenance</h2>
      ${pms.length ? html`<div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Service</th><th>Interval</th><th>Last done</th><th>Next due</th><th>Responsible</th><th></th></tr></thead><tbody>
      ${pms.map((p) => { const overdue = (p.next_date && p.next_date < today) || (p.next_mileage && v.mileage !== null && v.mileage >= p.next_mileage); return html`<tr><td>${p.name}${p.basis ? html`<div class="muted">${p.basis}</div>` : ''}</td>
        <td>${[p.interval_days && `${p.interval_days} days`, p.interval_miles && `${p.interval_miles.toLocaleString()} mi`].filter(Boolean).join(' or ')}</td>
        <td>${fmtDate(p.last_date)}${p.last_mileage ? ` · ${p.last_mileage.toLocaleString()} mi` : ''}</td>
        <td class="${overdue ? 'txt-critical' : ''}">${fmtDate(p.next_date)}${p.next_mileage ? ` · ${p.next_mileage.toLocaleString()} mi` : ''}${overdue ? ' (overdue)' : ''}</td><td>${p.legal_name || 'Fleet managers'}</td>
        <td>${manage ? html`<form method="post" action="/admin/pm/${p.id}/archive" class="inline">${csrfField(req)}<button class="btn btn-sm btn-quiet" ${confirmAttr('Stop tracking this schedule? Its history is kept.')}>Stop</button></form>` : ''}</td></tr>`; })}</tbody></table></div>` : empty('No preventative maintenance schedules yet.')}
      ${manage ? html`<details><summary>Add a schedule</summary><form method="post" action="/admin/fleet/${v.id}/pm" class="stack">${csrfField(req)}
        <div class="grid-3">${field('Service', html`<input name="name" required maxlength="120" placeholder="e.g. Oil and filter change">`)}${field('Every (days)', html`<input name="interval_days" inputmode="numeric" maxlength="4">`)}${field('Every (miles)', html`<input name="interval_miles" inputmode="numeric" maxlength="7">`)}</div>
        <div class="grid-3">${field('Last done (date)', html`<input type="date" name="last_date">`)}${field('Last done (mileage)', html`<input name="last_mileage" inputmode="numeric" maxlength="8">`)}
          ${field('Responsible', html`<select name="responsible_id">${options(drivers.map((u) => [u.id, displayName(u)]), null, { blank: 'Fleet managers' })}</select>`)}</div>
        ${field('Basis (manufacturer recommendation, company rule…)', html`<input name="basis" maxlength="200">`)}<div><button class="btn">Add schedule</button></div></form></details>` : ''}
    </section>
    <section class="card"><h2>Service History</h2>${services.length ? html`<ul class="plain">${services.map((m) => html`<li><b>${fmtDate(m.performed_date)}</b>${m.mileage ? ` · ${m.mileage.toLocaleString()} mi` : ''} · ${m.work}${m.vendor ? ` · ${m.vendor}` : ''} <span class="muted small">${m.number}</span></li>`)}</ul>` : empty('No service recorded yet.')}
      ${has('maintenance.manage') || manage ? html`<details><summary>Record completed service</summary><form method="post" enctype="multipart/form-data" action="/admin/fleet/${v.id}/service" class="stack">${csrfField(req)}
        <div class="grid-3">${field('Date performed', html`<input type="date" name="performed_date" required max="${today}" value="${today}">`)}${field('Mileage', html`<input name="mileage" inputmode="numeric" maxlength="8">`)}
          ${field('Preventative schedule (if any)', html`<select name="schedule_id">${options(pms.map((p) => [p.id, p.name]), null, { blank: '—' })}</select>`)}</div>
        ${field('Work performed', html`<textarea name="work" rows="2" required maxlength="2000"></textarea>`)}
        <div class="grid-3">${field('Parts replaced', html`<input name="parts" maxlength="500">`)}${field('Vendor or technician', html`<input name="vendor" maxlength="200">`)}${field('Verification / inspection result', html`<input name="verification" maxlength="300">`)}</div>
        <div class="grid-3">${field('Parts cost ($)', html`<input name="parts_cost" inputmode="decimal" maxlength="12">`)}${field('Labor cost ($)', html`<input name="labor_cost" inputmode="decimal" maxlength="12">`)}${field('Invoice or photos', html`<input type="file" name="files" multiple accept="application/pdf,image/*">`)}</div>
        <div class="grid-2">${field('Next due date', html`<input type="date" name="next_due_date">`, 'Leave blank to calculate from the schedule.')}${field('Next due mileage', html`<input name="next_due_mileage" inputmode="numeric" maxlength="8">`)}</div>
        <div><button class="btn btn-primary" data-once>Save service record</button></div></form></details>` : ''}</section>
    ${expenses ? html`<section class="card"><h2>Expenses</h2>${expenses.length ? html`<div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Date</th><th>Category</th><th>Amount</th><th>Vendor</th><th>Note</th></tr></thead><tbody>
      ${expenses.map((x) => html`<tr><td>${fmtDate(x.expense_date)}</td><td>${x.category}</td><td>${dollars(x.amount_cents)}</td><td>${x.vendor || ''}</td><td>${x.note || ''}${x.file_id ? html` <a href="/files/${x.file_id}">receipt</a>` : ''}</td></tr>`)}</tbody></table></div>` : empty('No expenses recorded.')}
      ${manage ? html`<details><summary>Add an expense</summary><form method="post" enctype="multipart/form-data" action="/admin/fleet/${v.id}/expenses" class="stack">${csrfField(req)}
        <div class="grid-3">${field('Date', html`<input type="date" name="expense_date" required value="${today}" max="${today}">`)}${field('Category', html`<select name="category">${options(EXPENSE_CATEGORIES, 'Fuel')}</select>`)}${field('Amount ($)', html`<input name="amount" required inputmode="decimal" maxlength="12">`)}</div>
        <div class="grid-3">${field('Vendor', html`<input name="vendor" maxlength="200">`)}${field('Note', html`<input name="note" maxlength="300">`)}${field('Receipt', html`<input type="file" name="files" accept="application/pdf,image/*">`)}</div>
        <div><button class="btn">Save expense</button></div></form></details>` : ''}
      <p class="small muted">Repair costs entered on maintenance requests and service records are included in the expense reports.</p></section>` : ''}
    <div class="cols">
      <section class="card"><h2>Mileage History</h2>${miles.length ? html`<ul class="plain small">${miles.map((m) => html`<li>${m.mileage.toLocaleString()} mi · ${fmtDateTime(m.recorded_at)} · ${m.source}${m.legal_name ? ` · ${m.legal_name}` : ''}</li>`)}</ul>` : empty('No readings yet.')}</section>
      <section class="card"><h2>Status, Assignment and Authorization History</h2><ol class="timeline">${hist.map((h) => html`<li><div class="small muted">${fmtDateTime(h.changed_at)} · ${h.legal_name || 'System'}</div><b>${kindLabel[h.kind] || h.kind}</b>${h.to_status ? `: ${STATUS[h.from_status] || ''} → ${STATUS[h.to_status]}` : ''}${h.detail ? html`<div>${h.detail}</div>` : ''}${h.reason ? html`<div class="pre">${rich(h.reason)}</div>` : ''}</li>`)}</ol></section>
    </div>`,
  });
});

// ---------- Notes (Owners and Admins) ----------
function noteTarget(req, next) {
  if (!seesArchived(req)) { next(new HttpError(403, 'Only Owners and Admins can manage vehicle notes.')); return null; }
  let v; try { v = loadVehicle(req, req.params.id, { admin: true }); } catch (e) { next(e); return null; }
  return v;
}
r.post('/admin/fleet/:id/notes', perm('fleet.view'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const v = noteTarget(req, next); if (!v) return;
  const body = str(req.body.body, 4000);
  if (!body) return next(new HttpError(400, 'Write the note first.'));
  const id = Number(db.prepare('INSERT INTO vehicle_notes (vehicle_id, body, created_by, created_at) VALUES (?,?,?,?)').run(v.id, body, req.user.id, nowIso()).lastInsertRowid);
  audit.log(req, 'vehicle.note_added', { entityType: 'vehicle', entityId: v.id, after: { note: id } });
  res.flash('ok', 'Note added.');
  res.redirect(`/admin/fleet/${v.id}#notes`);
});
r.post('/admin/fleet/:id/notes/:nid', perm('fleet.view'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const v = noteTarget(req, next); if (!v) return;
  const n = db.prepare('SELECT * FROM vehicle_notes WHERE id = ? AND vehicle_id = ? AND removed_at IS NULL').get(Number(req.params.nid), v.id);
  const body = str(req.body.body, 4000);
  if (!n) return next(new HttpError(404, 'Note not found.'));
  if (!body) return next(new HttpError(400, 'The note can’t be empty. Use Remove note instead.'));
  db.prepare('UPDATE vehicle_notes SET body = ?, updated_at = ?, updated_by = ? WHERE id = ?').run(body, nowIso(), req.user.id, n.id);
  audit.log(req, 'vehicle.note_edited', { entityType: 'vehicle', entityId: v.id, before: { body: n.body }, after: { note: n.id, body } });
  res.flash('ok', 'Note saved.');
  res.redirect(`/admin/fleet/${v.id}#notes`);
});
r.post('/admin/fleet/:id/notes/:nid/remove', perm('fleet.view'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const v = noteTarget(req, next); if (!v) return;
  const n = db.prepare('SELECT * FROM vehicle_notes WHERE id = ? AND vehicle_id = ? AND removed_at IS NULL').get(Number(req.params.nid), v.id);
  if (!n) return next(new HttpError(404, 'Note not found.'));
  db.prepare('UPDATE vehicle_notes SET removed_at = ?, removed_by = ? WHERE id = ?').run(nowIso(), req.user.id, n.id);
  audit.log(req, 'vehicle.note_removed', { entityType: 'vehicle', entityId: v.id, before: { note: n.id, body: n.body } });
  res.flash('ok', 'Note removed.');
  res.redirect(`/admin/fleet/${v.id}#notes`);
});

r.get('/admin/fleet/:id/edit', perm('fleet.manage'), (req, res, next) => {
  let v; try { v = loadVehicle(req, req.params.id, { admin: true }); } catch (e) { return next(e); }
  res.page({ title: `Edit ${vLabel(v)}`, body: html`<h1>Edit ${vLabel(v)}</h1>${vehicleForm(req, v)}` });
});
r.post('/admin/fleet/:id/edit', perm('fleet.manage'), (req, res, next) => {
  const { db, audit, fleet, saveUploads } = req.app.locals;
  let v; let f; try { v = loadVehicle(req, req.params.id, { admin: true }); f = readVehicle(req); } catch (e) { return next(e); }
  if (f.unit_number !== v.unit_number && db.prepare('SELECT 1 FROM vehicles WHERE unit_number = ? AND id <> ?').get(f.unit_number, v.id)) return next(new HttpError(400, `Unit ${f.unit_number} already exists.`));
  const { diff } = require('../audit');
  const ch = diff(v, f, FIELDS);
  db.prepare(`UPDATE vehicles SET ${FIELDS.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...FIELDS.map((k) => f[k]), nowIso(), v.id);
  if (f.equipment_profile_id && f.equipment_profile_id !== v.equipment_profile_id) applyProfile(db, v.id, f.equipment_profile_id);
  for (const [k, lbl] of Object.entries(require('../compliance').VEHICLE_DATES)) if (k in f) require('../compliance').noteRenewal(db, { entity_type: 'vehicle', entity_id: v.id, kind: k, label: `Unit ${f.unit_number} ${lbl.toLowerCase()}`, old_due: v[k], new_due: f[k], by: req.user.id, note: str(req.body.reason, 300) || null });
  if (f.location_id !== v.location_id) fleet.history(req, v, 'assignment', { detail: `Location: ${v.location_name || 'none'} → ${f.location_id ? db.prepare('SELECT name FROM locations WHERE id = ?').get(f.location_id).name : 'none'}`, reason: str(req.body.reason, 300) || null });
  req.files = (req.files || []).filter((x) => x.mimetype.startsWith('image/')).slice(0, 1);
  const [photo] = saveUploads(req, 'vehicle_photo', 'vehicle', v.id);
  if (photo) db.prepare('UPDATE vehicles SET photo_file_id = ? WHERE id = ?').run(photo, v.id);
  if (Object.keys(ch.after).length || photo) audit.log(req, 'vehicle.updated', { entityType: 'vehicle', entityId: v.id, before: ch.before, after: { ...ch.after, ...(photo ? { photo: 'replaced' } : {}) }, reason: str(req.body.reason, 300) || null });
  res.flash('ok', 'Saved.');
  res.redirect(`/admin/fleet/${v.id}`);
});

r.post('/admin/fleet/:id/status', perm('fleet.manage'), (req, res, next) => {
  const { db, fleet, svc } = req.app.locals;
  let v; try { v = loadVehicle(req, req.params.id, { admin: true }); } catch (e) { return next(e); }
  const to = req.body.to; const reason = str(req.body.reason, 500) || null;
  if (!STATUS[to]) return next(new HttpError(400, 'Choose a status.'));
  if (v.status === 'retired') return next(new HttpError(400, 'Retired vehicles cannot change status.'));
  if (v.status === 'out_of_service' && to !== 'retired') return next(new HttpError(403, 'Out-of-service vehicles can only be cleared through a return-to-service authorization.'));
  if (['out_of_service', 'retired'].includes(to) && !reason) return next(new HttpError(400, 'Give a reason.'));
  if (to === 'assigned' && !v.assigned_user_id) return next(new HttpError(400, 'Assign a driver first.'));
  const kind = to === 'out_of_service' ? 'out_of_service' : to === 'retired' ? 'retired' : 'status';
  db.transaction(() => {
    fleet.setStatus(req, v, to, { kind, reason });
    if (to === 'retired' && v.assigned_user_id) db.prepare('UPDATE vehicles SET assigned_user_id = NULL WHERE id = ?').run(v.id);
  })();
  if (to === 'out_of_service') {
    const ids = [...svc.usersWithPermission('fleet.manage'), ...(v.assigned_user_id ? [v.assigned_user_id] : [])];
    svc.notify(ids.filter((x) => x !== req.user.id), { kind: 'fleet', title: `Unit ${v.unit_number} is OUT OF SERVICE`, body: reason, link: `/fleet/${v.id}`, priority: 'urgent' });
  }
  res.flash('ok', `Status changed to ${STATUS[to]}.`);
  res.redirect(`/admin/fleet/${v.id}`);
});

r.post('/admin/fleet/:id/return-to-service', perm('fleet.return_to_service'), (req, res, next) => {
  const { db, fleet, svc } = req.app.locals;
  let v; try { v = loadVehicle(req, req.params.id, { admin: true }); } catch (e) { return next(e); }
  if (v.status !== 'out_of_service') return next(new HttpError(400, 'This vehicle is not out of service.'));
  const note = str(req.body.note, 1000);
  if (!note) return next(new HttpError(400, 'Describe what was checked or repaired.'));
  const crit = fleet.openCriticalDefects(v.id);
  if (crit.length && !req.body.confirm_defects) return next(new HttpError(400, 'Confirm that the critical defects were corrected.'));
  db.transaction(() => {
    const now = nowIso();
    for (const d of crit) {
      db.prepare("UPDATE inspection_defects SET status = 'corrected', resolved_by = ?, resolved_at = ?, resolution = ? WHERE id = ?").run(req.user.id, now, `Confirmed corrected at return to service: ${note}`, d.id);
    }
    fleet.setStatus(req, v, v.assigned_user_id ? 'assigned' : 'available', { kind: 'return_to_service', reason: note });
  })();
  const ids = [...svc.usersWithPermission('fleet.manage'), ...(v.assigned_user_id ? [v.assigned_user_id] : [])];
  svc.notify(ids.filter((x) => x !== req.user.id), { kind: 'fleet', title: `Unit ${v.unit_number} returned to service`, body: `Authorized by ${displayName(req.user)}: ${note}`, link: `/fleet/${v.id}` });
  res.flash('ok', 'Return to service authorized and recorded.');
  res.redirect(`/admin/fleet/${v.id}`);
});

r.post('/admin/fleet/:id/assign', perm('fleet.manage'), (req, res, next) => {
  const { db, fleet, audit } = req.app.locals;
  let v; try { v = loadVehicle(req, req.params.id, { admin: true }); } catch (e) { return next(e); }
  const loc = Number(req.body.location_id) || null; const driver = Number(req.body.assigned_user_id) || null;
  if (driver && ['out_of_service', 'maintenance_required', 'retired'].includes(v.status)) return next(new HttpError(400, `A vehicle that is ${STATUS[v.status]} cannot be assigned to a driver.`));
  if (driver && !db.prepare("SELECT 1 FROM users WHERE id = ? AND status = 'active'").get(driver)) return next(new HttpError(400, 'Choose an active employee.'));
  const name = (t, id) => (id ? (t === 'loc' ? db.prepare('SELECT name FROM locations WHERE id = ?').get(id).name : displayName(db.prepare('SELECT legal_name, preferred_name FROM users WHERE id = ?').get(id))) : 'none');
  const parts = [];
  if (loc !== v.location_id) parts.push(`Location: ${name('loc', v.location_id)} → ${name('loc', loc)}`);
  if (driver !== v.assigned_user_id) parts.push(`Driver: ${name('user', v.assigned_user_id)} → ${name('user', driver)}`);
  if (!parts.length) { res.flash('ok', 'No changes.'); return res.redirect(`/admin/fleet/${v.id}`); }
  db.transaction(() => {
    fleet.history(req, v, 'assignment', { detail: parts.join('; '), reason: str(req.body.reason, 300) || null });
    db.prepare('UPDATE vehicles SET location_id = ?, assigned_user_id = ?, updated_at = ? WHERE id = ?').run(loc, driver, nowIso(), v.id);
    if (driver && v.status === 'available') fleet.setStatus(req, v, 'assigned');
    if (!driver && v.status === 'assigned') fleet.setStatus(req, v, 'available');
  })();
  audit.log(req, 'vehicle.assignment_changed', { entityType: 'vehicle', entityId: v.id, after: { change: parts.join('; ') } });
  res.flash('ok', 'Assignment saved.');
  res.redirect(`/admin/fleet/${v.id}`);
});

r.post('/admin/fleet/:id/mileage', perm('fleet.manage'), (req, res, next) => {
  const { fleet } = req.app.locals;
  let v; try { v = loadVehicle(req, req.params.id, { admin: true }); } catch (e) { return next(e); }
  const m = intOr(req.body.mileage);
  if (m === null) return next(new HttpError(400, 'Enter the odometer reading.'));
  try { fleet.recordMileage(req, v, m, 'Manual entry'); } catch (e) { return next(e); }
  res.flash('ok', 'Mileage recorded.');
  res.redirect(`/admin/fleet/${v.id}`);
});

r.post('/admin/fleet/:id/expenses', perm('fleet.manage'), (req, res, next) => {
  const { db, audit, saveUploads } = req.app.locals;
  let v; try { v = loadVehicle(req, req.params.id, { admin: true }); } catch (e) { return next(e); }
  let amount; try { amount = money(req.body.amount); } catch (e) { return next(e); }
  const date = str(req.body.expense_date, 10);
  if (!amount || !isYmd(date) || date > pacificToday()) return next(new HttpError(400, 'Enter a date (not in the future) and an amount.'));
  const cat = EXPENSE_CATEGORIES.includes(req.body.category) ? req.body.category : 'Other';
  req.files = (req.files || []).slice(0, 1);
  const [file] = saveUploads(req, 'vehicle_expense', 'vehicle', v.id);
  const id = db.prepare('INSERT INTO vehicle_expenses (vehicle_id, expense_date, category, amount_cents, vendor, note, file_id, recorded_by, recorded_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(v.id, date, cat, amount, str(req.body.vendor, 200) || null, str(req.body.note, 300) || null, file || null, req.user.id, nowIso()).lastInsertRowid;
  audit.log(req, 'vehicle.expense_recorded', { entityType: 'vehicle', entityId: v.id, after: { expense: Number(id), category: cat, amount: dollars(amount), date } });
  res.flash('ok', 'Expense saved.');
  res.redirect(`/admin/fleet/${v.id}`);
});

r.get('/admin/fleet/:id/label', perm('fleet.manage'), async (req, res, next) => {
  let v; try { v = loadVehicle(req, req.params.id, { admin: true }); } catch (e) { return next(e); }
  const svg = await QRCode.toString(`${appBase(req)}/v/${v.qr_token}`, { type: 'svg', margin: 1 });
  res.page({
    title: `QR label: Unit ${v.unit_number}`,
    body: html`<p class="no-print"><a href="/admin/fleet/${v.id}">← ${vLabel(v)}</a></p><div class="btn-row no-print"><button class="btn btn-primary" type="button" data-print>Print label</button>
      <form method="post" action="/admin/fleet/${v.id}/qr-reset" class="inline">${csrfField(req)}<button class="btn btn-quiet" ${confirmAttr('Make a new QR code? Old printed labels for this vehicle will stop working.')}>Replace QR code</button></form></div>
    <div class="qr-grid"><div class="qr-label"><div class="qr">${raw(svg)}</div><b>${settingsName(req)}</b><div class="qr-unit">Unit ${v.unit_number}</div><div class="small">${v.name}</div><div class="small">Scan for inspections, equipment and problems</div></div></div>`,
  });
});
r.post('/admin/fleet/:id/qr-reset', perm('fleet.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  let v; try { v = loadVehicle(req, req.params.id, { admin: true }); } catch (e) { return next(e); }
  db.prepare('UPDATE vehicles SET qr_token = ?, updated_at = ? WHERE id = ?').run(randomToken(12), nowIso(), v.id);
  audit.log(req, 'vehicle.qr_replaced', { entityType: 'vehicle', entityId: v.id });
  res.flash('ok', 'New QR code created. Print and replace the label in the vehicle.');
  res.redirect(`/admin/fleet/${v.id}/label`);
});

// ---------- Complete vehicle file (ZIP) ----------
const FILE_PARTS = [
  ['profile', 'Vehicle profile', 'vehicle-profile'], ['status', 'Status, out-of-service, return-to-service and assignment history', 'vehicle-status-history'],
  ['mileage', 'Mileage history', 'vehicle-mileage'], ['inspections', 'Inspection log', 'inspection-log'], ['defects', 'Defects and corrections', 'inspection-defects'],
  ['maintenance', 'Maintenance requests', 'maintenance-requests'], ['service', 'Maintenance and repair records', 'maintenance-history'], ['pm', 'Preventative maintenance schedule', 'pm-schedule'],
  ['expenses', 'Expenses', 'vehicle-expenses'], ['equipment', 'Equipment checklists and discrepancies', 'equipment-discrepancies'], ['transfers', 'Equipment transfers', 'equipment-transfers'],
  ['documents', 'Registration, insurance, inspection and other vehicle documents', null], ['photos', 'Inspection, maintenance and receipt photos and files', null],
];
r.get('/admin/fleet/:id/file', perm('fleet.view'), (req, res, next) => {
  let v; try { v = loadVehicle(req, req.params.id, { admin: true }); } catch (e) { return next(e); }
  res.page({
    title: 'Download Vehicle File',
    body: html`<p><a href="/admin/fleet/${v.id}">← ${vLabel(v)}</a></p><h1>Download Complete Vehicle File</h1>
    <form method="post" action="/admin/fleet/${v.id}/file" class="card stack">${csrfField(req)}
      <p>Choose what to include. Each section is a PDF report, and supporting files keep their original names, organized by category and date.</p>
      ${FILE_PARTS.map(([k, l]) => html`<label class="check"><input type="checkbox" name="parts" value="${k}" checked> ${l}</label>`)}
      <div class="grid-2">${field('From (optional)', html`<input type="date" name="from">`)}${field('To (optional)', html`<input type="date" name="to">`)}</div>
      ${field('Purpose (recorded in the audit log)', html`<input name="purpose" required maxlength="200" placeholder="e.g. UTC audit, insurance claim, sale of vehicle">`)}
      <div><button class="btn btn-primary btn-lg">Download ZIP</button></div></form>`,
  });
});
r.post('/admin/fleet/:id/file', perm('fleet.view'), async (req, res, next) => {
  const { db, uploadDir, audit, svc } = req.app.locals;
  let v; try { v = loadVehicle(req, req.params.id, { admin: true }); } catch (e) { return next(e); }
  const parts = new Set([].concat(req.body.parts || []));
  const purpose = str(req.body.purpose, 200);
  if (!purpose) return next(new HttpError(400, 'State the purpose of this download.'));
  const f = { vehicle: v.id };
  if (isYmd(req.body.from)) f.from = req.body.from;
  if (isYmd(req.body.to)) f.to = req.body.to;
  const inRange = (iso) => (!f.from || iso.slice(0, 10) >= f.from) && (!f.to || iso.slice(0, 10) <= f.to);
  const safe = (s) => String(s).replace(/[\\/:*?"<>|]+/g, '_').trim().slice(0, 90);
  try {
    const { reportFile, canRun } = require('./reports');
    const { REPORTS } = require('../reports/definitions');
    const pdfs = []; const skipped = []; const files = []; const missing = [];
    let n = 1;
    for (const [k, label, key] of FILE_PARTS) {
      if (!parts.has(k) || !key) continue;
      const def = REPORTS.find((x) => x.key === key);
      if (!def || !canRun(req.user, def)) { skipped.push(`${label} (not authorized)`); continue; }
      const out = await reportFile(req, key, f, 'pdf');
      pdfs.push({ name: `${String(n++).padStart(2, '0')} ${safe(label)}.pdf`, buf: out.buf });
    }
    const addFile = (folder, row, prefix = '') => {
      const full = path.join(uploadDir, path.basename(row.stored_name));
      if (fs.existsSync(full)) files.push({ name: `${folder}/${prefix}${safe(row.original_name)}`, full, sha: row.sha256 });
      else missing.push(`${folder}/${row.original_name}`);
    };
    if (parts.has('documents')) {
      for (const d of db.prepare('SELECT * FROM documents WHERE vehicle_id = ?').all(v.id)) {
        if (!require('./documents').canManageDoc(req.user, d)) { skipped.push(`${d.number} (not authorized)`); continue; }
        for (const dv of db.prepare('SELECT dv.version, dv.created_at, f.* FROM document_versions dv JOIN files f ON f.id = dv.file_id WHERE dv.document_id = ?').all(d.id)) {
          if (inRange(dv.created_at) || dv.version === d.current_version) addFile(`Documents/${safe(d.category)}`, dv, `${dv.created_at.slice(0, 10)} ${d.number} v${dv.version} - `);
        }
      }
    }
    if (parts.has('photos')) {
      const rows = db.prepare(`SELECT f.*, 'Inspections' folder FROM files f JOIN inspections i ON f.entity_type = 'inspection' AND f.entity_id = i.id WHERE i.vehicle_id = ?
        UNION ALL SELECT f.*, 'Maintenance' FROM files f JOIN maintenance_requests m ON f.entity_type = 'maintenance_request' AND f.entity_id = m.id WHERE m.vehicle_id = ?
        UNION ALL SELECT f.*, 'Service records' FROM files f WHERE f.entity_type = 'maintenance_record' AND f.entity_id IN (SELECT id FROM maintenance_records WHERE vehicle_id = ?)
        UNION ALL SELECT f.*, 'Equipment checklists' FROM files f JOIN equipment_checks c ON f.entity_type = 'equipment_check' AND f.entity_id = c.id WHERE c.vehicle_id = ?
        UNION ALL SELECT f.*, 'Expense receipts' FROM files f WHERE f.purpose = 'vehicle_expense' AND f.entity_id = ?
        UNION ALL SELECT f.*, 'Vehicle photos' FROM files f WHERE f.purpose = 'vehicle_photo' AND f.entity_id = ?`).all(v.id, v.id, v.id, v.id, v.id, v.id);
      for (const row of rows) if (inRange(row.uploaded_at)) addFile(`Photos and files/${row.folder}`, row, `${row.uploaded_at.slice(0, 10)} `);
    }
    const number = svc.nextNumber('report_runs', `VEH-${pacificToday().replace(/-/g, '')}-`, 3);
    db.prepare('INSERT INTO report_runs (number, report_key, title, format, filters_json, row_count, generated_by, generated_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(number, 'vehicle-file', `Vehicle file: Unit ${v.unit_number}`, 'zip', JSON.stringify({ ...f, parts: [...parts], purpose }), pdfs.length + files.length, req.user.id, nowIso());
    audit.log(req, 'vehicle.file_downloaded', { entityType: 'vehicle', entityId: v.id, after: { package: number, parts: [...parts], from: f.from || null, to: f.to || null, files: files.length }, reason: purpose });
    res.set('Cache-Control', 'private, no-store');
    res.attachment(`BackBreakersNW_Vehicle_Unit_${safe(v.unit_number).replace(/\s/g, '_')}_${number}.zip`);
    const zip = new ZipArchive({ zlib: { level: 6 } });
    zip.on('error', (e) => res.destroy(e));
    zip.pipe(res);
    pdfs.forEach((p) => zip.append(p.buf, { name: p.name }));
    files.forEach((x) => zip.file(x.full, { name: x.name }));
    zip.append(`${req.app.locals.settings().company_name}\nComplete vehicle file ${number}\nVehicle: ${vLabel(v)}${v.vin ? `, VIN ${v.vin}` : ''}\nPeriod: ${f.from || 'beginning of records'} to ${f.to || 'today'}\nPurpose: ${purpose}\nGenerated ${fmtDateTime(nowIso())} by ${displayName(req.user)}\n\nSections: ${pdfs.length} reports, ${files.length} supporting files.\n${skipped.length ? `\nNot included (permission):\n- ${skipped.join('\n- ')}\n` : ''}${missing.length ? `\nEXPORT FAILURES (files missing from storage, not silently omitted):\n- ${missing.join('\n- ')}\n` : ''}\nSHA256SUMS.txt lists the checksum recorded when each supporting file was uploaded.\n`, { name: '00_README.txt' });
    zip.append(files.map((x) => `${x.sha}  ${x.name}`).join('\n') + '\n', { name: 'SHA256SUMS.txt' });
    await zip.finalize();
  } catch (e) { next(e); }
});

module.exports = Object.assign(r, { vLabel, statusPill, banner, loadVehicle });
