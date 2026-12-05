'use strict';
// Truck equipment accountability: catalogue, standard lists, stock by vehicle and location,
// checklists, discrepancies, transfers and restocking. Never assigns financial responsibility to employees.
const express = require('express');
const { rich, html, str, nowIso, fmtDateTime, displayName, randomToken, HttpError } = require('../util');
const { csrfField, options, field, empty, pill, confirmAttr, archivedSection, seesArchived } = require('../ui');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const perm = (...p) => (req, res, next) => req.app.locals.auth.requirePerm(...p)(req, res, next);
const CONDITIONS = ['Good', 'Fair', 'Poor'];
const RESTOCK = ['Submitted', 'Ordered', 'Fulfilled', 'Cancelled'];
const qty = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 && n <= 100000 ? n : null; };

function holders(db) {
  return [
    ...db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all().map((l) => [`location:${l.id}`, `${l.name} (location stock)`]),
    ...db.prepare("SELECT id, unit_number, name FROM vehicles WHERE status <> 'retired' ORDER BY unit_number").all().map((v) => [`vehicle:${v.id}`, `Unit ${v.unit_number} · ${v.name}`]),
  ];
}
function parseHolder(db, s) {
  const m = /^(vehicle|location):(\d+)$/.exec(String(s || ''));
  if (!m) return null;
  const row = m[1] === 'vehicle' ? db.prepare('SELECT id, unit_number, name, location_id FROM vehicles WHERE id = ?').get(Number(m[2])) : db.prepare('SELECT id, name FROM locations WHERE id = ?').get(Number(m[2]));
  if (!row) return null;
  return { type: m[1], id: row.id, label: m[1] === 'vehicle' ? `Unit ${row.unit_number} · ${row.name}` : `${row.name} (location stock)`, locationId: m[1] === 'vehicle' ? row.location_id : row.id };
}
function holderName(db, type, id) {
  if (!type) return 'Outside the company';
  const h = parseHolder(db, `${type}:${id}`);
  return h ? h.label : `${type} #${id}`;
}
function adjust(db, type, id, itemId, delta) {
  db.prepare(`INSERT INTO equipment_stock (holder_type, holder_id, item_id, required_qty, on_hand, damaged, updated_at) VALUES (?,?,?,0,0,0,?)
    ON CONFLICT(holder_type, holder_id, item_id) DO NOTHING`).run(type, id, itemId, nowIso());
  const cur = db.prepare('SELECT on_hand FROM equipment_stock WHERE holder_type = ? AND holder_id = ? AND item_id = ?').get(type, id, itemId).on_hand;
  if (cur + delta < 0) throw new HttpError(400, `Only ${cur} on hand to move.`);
  db.prepare('UPDATE equipment_stock SET on_hand = on_hand + ?, updated_at = ? WHERE holder_type = ? AND holder_id = ? AND item_id = ?').run(delta, nowIso(), type, id, itemId);
}

// ================= Employee: equipment checklist for a vehicle =================
r.get('/equipment/check/:vehicleId', login, (req, res, next) => {
  const { db, fleet } = req.app.locals;
  const v = fleet.get(req.params.vehicleId);
  if (!v || v.status === 'retired') return next(new HttpError(404, 'Vehicle not found.'));
  const lines = db.prepare(`SELECT s.*, i.name, i.category, i.consumable, i.safety FROM equipment_stock s JOIN equipment_items i ON i.id = s.item_id
    WHERE s.holder_type = 'vehicle' AND s.holder_id = ? AND (s.required_qty > 0 OR s.on_hand > 0) ORDER BY i.category, i.sort, i.name`).all(v.id);
  const cats = [...new Set(lines.map((l) => l.category))];
  res.page({
    title: `Equipment: Unit ${v.unit_number}`,
    body: html`<p><a href="/fleet/${v.id}">← Unit ${v.unit_number}</a></p><h1>Equipment Checklist: Unit ${v.unit_number}</h1>
    ${lines.length ? html`<form method="post" enctype="multipart/form-data" action="/equipment/check/${v.id}" class="stack form-fill" data-autosave="eqcheck-${v.id}">${csrfField(req)}<input type="hidden" name="client_token" value="${randomToken(18)}">
      <p class="small muted">Count what is actually on the truck. Missing or damaged items are reported to management so they can be replaced. This is not used to charge anyone.</p>
      ${groupTools(cats)}
      ${cats.map((c) => { const cl = lines.filter((l) => l.category === c); return html`<details class="cat-group" open><summary>${c} <span class="cat-count">${cl.length} item${cl.length === 1 ? '' : 's'}${cl.some((l) => l.safety) ? ' · includes safety' : ''}</span></summary><div class="cat-body">${cl.map((l) => html`<div class="eq-line">
        <div><b>${l.name}</b>${l.safety ? html` ${pill('Safety', 'critical')}` : ''}<div class="small muted">Required: ${l.required_qty}</div></div>
        <div class="grid-3"><label><span class="lbl">Actual</span><input name="a_${l.item_id}" type="number" min="0" max="100000" inputmode="numeric" required value=""></label>
          <label><span class="lbl">Damaged</span><input name="d_${l.item_id}" type="number" min="0" max="100000" inputmode="numeric" value="0"></label>
          <label><span class="lbl">Condition</span><select name="c_${l.item_id}">${options(CONDITIONS, 'Good')}</select></label></div>
        <label class="check"><input type="checkbox" name="x_${l.item_id}" value="1"> Replacement needed</label>
        <input name="n_${l.item_id}" maxlength="300" placeholder="Comment (optional)" aria-label="Comment for ${l.name}"></div>`)}</div></details>`; })}
      ${field('Photos of missing or damaged equipment', html`<input type="file" name="files" accept="image/*" multiple>`)}
      ${field('Other comments', html`<textarea data-rich name="comments" rows="2" maxlength="2000"></textarea>`)}
      <button class="btn btn-primary btn-lg" data-once>Submit checklist</button></form>` : empty('No standard equipment list has been set up for this vehicle yet. Ask your manager.')}`,
  });
});

r.post('/equipment/check/:vehicleId', login, (req, res, next) => {
  const { db, fleet, svc, audit, saveUploads } = req.app.locals;
  const v = fleet.get(req.params.vehicleId);
  if (!v || v.status === 'retired') return next(new HttpError(404, 'Vehicle not found.'));
  const token = str(req.body.client_token, 40) || null;
  const dup = token && db.prepare('SELECT id FROM equipment_checks WHERE client_token = ?').get(token);
  if (dup) return res.redirect(`/equipment/checks/${dup.id}`);
  const stock = db.prepare(`SELECT s.*, i.name, i.category, i.consumable, i.safety FROM equipment_stock s JOIN equipment_items i ON i.id = s.item_id
    WHERE s.holder_type = 'vehicle' AND s.holder_id = ? AND (s.required_qty > 0 OR s.on_hand > 0)`).all(v.id);
  const lines = []; const errs = [];
  for (const s of stock) {
    const actual = qty(req.body[`a_${s.item_id}`]); const damaged = qty(req.body[`d_${s.item_id}`]) ?? 0;
    if (actual === null) { errs.push(`Count “${s.name}”.`); continue; }
    if (damaged > actual) { errs.push(`Damaged “${s.name}” can't be more than the actual count.`); continue; }
    lines.push({ item_id: s.item_id, item: s.name, category: s.category, safety: !!s.safety, consumable: !!s.consumable, required: s.required_qty, actual, missing: Math.max(0, s.required_qty - actual), damaged,
      condition: CONDITIONS.includes(req.body[`c_${s.item_id}`]) ? req.body[`c_${s.item_id}`] : 'Good', replacement: !!req.body[`x_${s.item_id}`], comment: str(req.body[`n_${s.item_id}`], 300) || null });
  }
  if (errs.length || !lines.length) { res.flash('error', errs.slice(0, 4).join(' ') || 'Nothing to check.'); return res.redirect(`/equipment/check/${v.id}`); }
  const bad = lines.filter((l) => l.missing || l.damaged || l.replacement || l.condition === 'Poor');
  const now = nowIso();
  const id = db.transaction(() => {
    const cid = Number(db.prepare('INSERT INTO equipment_checks (number, vehicle_id, user_id, lines_json, discrepancy_count, comments, client_token, submitted_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(svc.nextNumber('equipment_checks', 'EQC-', 6), v.id, req.user.id, JSON.stringify(lines), bad.length, str(req.body.comments, 2000) || null, token, now).lastInsertRowid);
    const up = db.prepare("UPDATE equipment_stock SET on_hand = ?, damaged = ?, updated_at = ? WHERE holder_type = 'vehicle' AND holder_id = ? AND item_id = ?");
    for (const l of lines) up.run(l.actual, l.damaged, now, v.id, l.item_id);
    const insD = db.prepare('INSERT INTO equipment_discrepancies (check_id, vehicle_id, item_id, missing, damaged, replacement_required, comment, created_at) VALUES (?,?,?,?,?,?,?,?)');
    for (const l of bad) insD.run(cid, v.id, l.item_id, l.missing, l.damaged, l.replacement ? 1 : 0, [l.condition === 'Poor' ? 'Condition: poor' : null, l.comment].filter(Boolean).join('. ') || null, now);
    const restock = lines.filter((l) => l.consumable && l.missing).map((l) => ({ item_id: l.item_id, item: l.item, qty: l.missing }));
    if (restock.length) db.prepare('INSERT INTO restock_requests (number, vehicle_id, location_id, lines_json, source_check_id, note, requested_by, requested_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(svc.nextNumber('restock_requests', 'RST-', 5), v.id, v.location_id, JSON.stringify(restock), cid, 'Created automatically from an equipment checklist', req.user.id, now);
    return cid;
  })();
  req.files = (req.files || []).slice(0, 10);
  saveUploads(req, 'equipment_photo', 'equipment_check', id);
  audit.log(req, 'equipment.checked', { entityType: 'vehicle', entityId: v.id, after: { check: id, lines: lines.length, discrepancies: bad.length } });
  if (bad.length) {
    const safetyMissing = bad.filter((l) => l.safety && (l.missing || l.damaged));
    svc.notify(svc.usersWithPermission('fleet.manage').filter((x) => x !== req.user.id), {
      kind: 'fleet', priority: safetyMissing.length ? 'urgent' : 'normal', link: `/equipment/checks/${id}`,
      title: `${safetyMissing.length ? 'Safety equipment missing/damaged' : 'Equipment discrepancy'} on Unit ${v.unit_number}`,
      body: bad.map((l) => `${l.item}: ${[l.missing && `${l.missing} missing`, l.damaged && `${l.damaged} damaged`, l.replacement && 'replacement needed'].filter(Boolean).join(', ') || l.condition}`).join('; ').slice(0, 300),
    });
  }
  res.flash('ok', bad.length ? 'Checklist saved. Management has been told about the missing or damaged items.' : 'Checklist saved. Everything is accounted for.');
  res.redirect(`/equipment/checks/${id}?done=1`);
});

r.get('/equipment/checks/:id', login, (req, res, next) => {
  const { db, fleet } = req.app.locals;
  const c = db.prepare('SELECT c.*, v.unit_number, v.location_id, u.legal_name, u.preferred_name FROM equipment_checks c JOIN vehicles v ON v.id = c.vehicle_id JOIN users u ON u.id = c.user_id WHERE c.id = ?').get(Number(req.params.id));
  if (!c || (c.user_id !== req.user.id && !(req.user.permissions.has('fleet.view') && fleet.inScope(req.user, c.location_id)))) return next(new HttpError(404, 'Checklist not found.'));
  const lines = JSON.parse(c.lines_json);
  const photos = db.prepare("SELECT id, original_name FROM files WHERE entity_type = 'equipment_check' AND entity_id = ?").all(c.id);
  res.page({
    title: c.number,
    body: html`<p><a href="/fleet/${c.vehicle_id}">← Unit ${c.unit_number}</a></p>${req.query.done ? html`<div data-clear-draft="eqcheck-${c.vehicle_id}"></div>` : ''}
    <article class="card"><div class="muted small">${c.number}</div><h1>Equipment Checklist: Unit ${c.unit_number}</h1><p>${displayName(c)} · ${fmtDateTime(c.submitted_at)}</p>
      <div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Item</th><th>Required</th><th>Actual</th><th>Missing</th><th>Damaged</th><th>Condition</th><th>Replace</th><th>Comment</th></tr></thead><tbody>
      ${lines.map((l) => html`<tr class="${l.missing || l.damaged ? 'row-warn' : ''}"><td>${l.item}${l.safety ? ' (safety)' : ''}</td><td>${l.required}</td><td>${l.actual}</td><td>${l.missing || ''}</td><td>${l.damaged || ''}</td><td>${l.condition}</td><td>${l.replacement ? 'Yes' : ''}</td><td>${l.comment || ''}</td></tr>`)}</tbody></table></div>
      ${c.comments ? html`<h3>Comments</h3><div class="pre">${rich(c.comments)}</div>` : ''}
      ${photos.length ? html`<div class="attach-row">${photos.map((p) => html`<a href="/files/${p.id}" target="_blank" rel="noopener"><img src="/files/${p.id}" alt="${p.original_name}" class="attach-img"></a>`)}</div>` : ''}</article>`,
  });
});

// ================= Management =================
r.get('/admin/equipment', perm('fleet.view'), (req, res) => {
  const { db, fleet } = req.app.locals;
  const vis = (locId) => fleet.inScope(req.user, locId);
  const disc = db.prepare(`SELECT d.*, i.name item, i.safety, v.unit_number, v.location_id, c.number check_number FROM equipment_discrepancies d JOIN equipment_items i ON i.id = d.item_id
    JOIN vehicles v ON v.id = d.vehicle_id LEFT JOIN equipment_checks c ON c.id = d.check_id WHERE d.status = 'open' ORDER BY i.safety DESC, d.id DESC`).all().filter((x) => vis(x.location_id));
  const rst = db.prepare(`SELECT r.*, v.unit_number, l.name location_name, u.legal_name FROM restock_requests r LEFT JOIN vehicles v ON v.id = r.vehicle_id LEFT JOIN locations l ON l.id = r.location_id
    LEFT JOIN users u ON u.id = r.requested_by WHERE r.status IN ('Submitted','Ordered') ORDER BY r.id DESC`).all().filter((x) => vis(x.location_id));
  const manage = req.user.permissions.has('fleet.manage');
  res.page({
    title: 'Equipment', wide: true,
    body: html`<p><a href="/admin/fleet">← Fleet</a></p><div class="page-head"><h1>Equipment</h1><div class="btn-row"><a class="btn" href="/admin/equipment/stock">Inventories</a>
      ${manage ? html`<a class="btn" href="/admin/equipment/transfer">Transfer equipment</a><a class="btn" href="/admin/equipment/profiles">Standard lists</a><a class="btn" href="/admin/equipment/catalog">Equipment catalogue</a>` : ''}<a class="btn" href="/reports/equipment-discrepancies">Reports</a></div></div>
    <section class="card"><h2>Open Discrepancies</h2>${disc.length ? html`<div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Vehicle</th><th>Item</th><th>Missing</th><th>Damaged</th><th>Replace</th><th>Comment</th><th>Checklist</th>${manage ? html`<th>Resolve</th>` : ''}</tr></thead><tbody>
      ${disc.map((d) => html`<tr><td>Unit ${d.unit_number}</td><td>${d.item}${d.safety ? html` ${pill('Safety', 'critical')}` : ''}</td><td>${d.missing || ''}</td><td>${d.damaged || ''}</td><td>${d.replacement_required ? 'Yes' : ''}</td><td>${d.comment || ''}</td>
        <td>${d.check_id ? html`<a href="/equipment/checks/${d.check_id}">${d.check_number}</a>` : ''}</td>
        ${manage ? html`<td><form method="post" action="/admin/equipment/discrepancies/${d.id}/resolve" class="row-form">${csrfField(req)}<input name="resolution" required maxlength="300" placeholder="Replaced, found, repaired…" aria-label="Resolution"><button class="btn btn-sm">Resolve</button></form></td>` : ''}</tr>`)}</tbody></table></div>` : empty('No open discrepancies.')}</section>
    <section class="card"><h2>Restocking Requests</h2>${rst.length ? html`<div class="tbl-wrap"><table class="tbl small"><thead><tr><th>Request</th><th>For</th><th>Items</th><th>Status</th><th>Requested</th>${manage ? html`<th>Update</th>` : ''}</tr></thead><tbody>
      ${rst.map((x) => html`<tr><td>${x.number}</td><td>${x.unit_number ? `Unit ${x.unit_number}` : x.location_name || ''}</td><td>${JSON.parse(x.lines_json).map((l) => `${l.qty} × ${l.item}`).join(', ')}</td><td>${pill(x.status)}</td><td>${fmtDateTime(x.requested_at)}${x.legal_name ? ` · ${x.legal_name}` : ''}</td>
        ${manage ? html`<td><form method="post" action="/admin/equipment/restock/${x.id}" class="row-form">${csrfField(req)}<select name="status" aria-label="Status">${options(RESTOCK.filter((s) => s !== x.status && s !== 'Submitted'), 'Fulfilled')}</select>
          <input name="note" maxlength="300" placeholder="Note" aria-label="Note"><button class="btn btn-sm" ${confirmAttr('Fulfilled adds the quantities to the vehicle stock. Continue?')}>Save</button></form></td>` : ''}</tr>`)}</tbody></table></div>` : empty('No open restocking requests.')}
      ${manage ? html`<details><summary>New restocking request</summary><form method="post" action="/admin/equipment/restock" class="stack">${csrfField(req)}
        <div class="grid-3">${field('For', html`<select name="holder" required>${options(holders(db), null, { blank: 'Choose…' })}</select>`)}
          ${field('Item', html`<select name="item_id" required>${options(db.prepare("SELECT id, category, name FROM equipment_items WHERE status = 'active' ORDER BY category, sort, name").all().map((i) => [i.id, `${i.category}: ${i.name}`]), null, { blank: 'Choose…' })}</select>`)}
          ${field('Quantity', html`<input name="qty" type="number" min="1" required>`)}</div>${field('Note', html`<input name="note" maxlength="300">`)}<div><button class="btn">Create</button></div></form></details>` : ''}</section>`,
  });
});

r.post('/admin/equipment/discrepancies/:id/resolve', perm('fleet.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const d = db.prepare('SELECT * FROM equipment_discrepancies WHERE id = ?').get(Number(req.params.id));
  const note = str(req.body.resolution, 300);
  if (!d || d.status !== 'open' || !note) return next(new HttpError(400, 'Say how it was resolved.'));
  db.prepare("UPDATE equipment_discrepancies SET status = 'resolved', resolved_by = ?, resolved_at = ?, resolution = ? WHERE id = ?").run(req.user.id, nowIso(), note, d.id);
  audit.log(req, 'equipment.discrepancy_resolved', { entityType: 'vehicle', entityId: d.vehicle_id, after: { discrepancy: d.id }, reason: note });
  res.flash('ok', 'Resolved.');
  res.redirect('/admin/equipment');
});

r.post('/admin/equipment/restock', perm('fleet.manage'), (req, res, next) => {
  const { db, svc, audit } = req.app.locals;
  const h = parseHolder(db, req.body.holder); const item = db.prepare('SELECT * FROM equipment_items WHERE id = ?').get(Number(req.body.item_id)); const n = qty(req.body.qty);
  if (!h || !item || !n) return next(new HttpError(400, 'Choose where, what and how many.'));
  const id = db.prepare('INSERT INTO restock_requests (number, vehicle_id, location_id, lines_json, note, requested_by, requested_at) VALUES (?,?,?,?,?,?,?)')
    .run(svc.nextNumber('restock_requests', 'RST-', 5), h.type === 'vehicle' ? h.id : null, h.locationId, JSON.stringify([{ item_id: item.id, item: item.name, qty: n }]), str(req.body.note, 300) || null, req.user.id, nowIso()).lastInsertRowid;
  audit.log(req, 'equipment.restock_requested', { entityType: 'restock_request', entityId: id, after: { for: h.label, item: item.name, qty: n } });
  res.redirect('/admin/equipment');
});

r.post('/admin/equipment/restock/:id', perm('fleet.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const x = db.prepare('SELECT * FROM restock_requests WHERE id = ?').get(Number(req.params.id));
  const to = RESTOCK.includes(req.body.status) ? req.body.status : null;
  if (!x || !to || ['Fulfilled', 'Cancelled'].includes(x.status) || to === 'Submitted') return next(new HttpError(400, 'Nothing to change.'));
  const note = str(req.body.note, 300) || null;
  try {
    db.transaction(() => {
      db.prepare('UPDATE restock_requests SET status = ?, handled_by = ?, handled_at = ?, handled_note = ? WHERE id = ?').run(to, req.user.id, nowIso(), note, x.id);
      if (to === 'Fulfilled') {
        const [type, hid] = x.vehicle_id ? ['vehicle', x.vehicle_id] : ['location', x.location_id];
        for (const l of JSON.parse(x.lines_json)) {
          adjust(db, type, hid, l.item_id, l.qty);
          db.prepare("INSERT INTO equipment_transfers (item_id, qty, to_type, to_id, kind, reason, transferred_by, transferred_at) VALUES (?,?,?,?,'restock',?,?,?)").run(l.item_id, l.qty, type, hid, `${x.number}${note ? `: ${note}` : ''}`, req.user.id, nowIso());
        }
      }
    })();
  } catch (e) { return next(e); }
  audit.log(req, 'equipment.restock_updated', { entityType: 'restock_request', entityId: x.id, before: { status: x.status }, after: { status: to }, reason: note });
  res.flash('ok', to === 'Fulfilled' ? 'Fulfilled. Stock updated.' : `Marked ${to}.`);
  res.redirect('/admin/equipment');
});

// ---------- Inventories ----------
r.get('/admin/equipment/stock', perm('fleet.view'), (req, res) => {
  const { db, fleet } = req.app.locals;
  const all = holders(db).filter(([k]) => fleet.inScope(req.user, parseHolder(db, k).locationId));
  const h = parseHolder(db, req.query.holder) || (all[0] && parseHolder(db, all[0][0]));
  const manage = req.user.permissions.has('fleet.manage');
  const rows = h && fleet.inScope(req.user, h.locationId) ? db.prepare(`SELECT i.id item_id, i.name, i.category, i.safety, i.consumable, COALESCE(s.required_qty, 0) required_qty, COALESCE(s.on_hand, 0) on_hand, COALESCE(s.damaged, 0) damaged, s.updated_at
    FROM equipment_items i LEFT JOIN equipment_stock s ON s.item_id = i.id AND s.holder_type = ? AND s.holder_id = ? WHERE i.status = 'active' OR s.on_hand > 0 ORDER BY i.category, i.sort, i.name`).all(h.type, h.id) : [];
  res.page({
    title: 'Equipment Inventories', wide: true,
    body: html`<p><a href="/admin/equipment">← Equipment</a></p><h1>Equipment Inventory</h1>
    <form class="filters" method="get"><select name="holder" aria-label="Vehicle or location" data-autosubmit>${options(all, h ? `${h.type}:${h.id}` : null)}</select><noscript><button class="btn">Show</button></noscript></form>
    ${h ? html`<form method="post" action="/admin/equipment/stock" class="card stack">${csrfField(req)}<input type="hidden" name="holder" value="${h.type}:${h.id}"><h2>${h.label}</h2>
      <p class="small muted">Counts come from equipment checklists, transfers and restocking. ${manage ? 'Changing a count here is recorded as an adjustment.' : ''}</p>
      ${groupTools([...new Set(rows.map((x) => x.category))])}
      ${[...new Set(rows.map((x) => x.category))].map((cat) => { const cr = rows.filter((x) => x.category === cat); const short = cr.filter((x) => x.on_hand < x.required_qty).length; const req = cr.filter((x) => x.required_qty > 0).length;
      return html`<details class="cat-group" ${req || cr.some((x) => x.on_hand > 0) ? 'open' : ''}><summary>${cat} <span class="cat-count">${req} required${short ? ` · ${short} short` : ''}</span></summary>
      <div class="tbl-wrap"><table class="tbl small tbl-fixed"><colgroup><col style="width:40%"><col style="width:16%"><col style="width:16%"><col style="width:14%"><col style="width:14%"></colgroup><thead><tr><th>Item</th><th>Required</th><th>On hand</th><th>Damaged</th><th>Short</th></tr></thead><tbody>
      ${cr.map((x) => html`<tr class="${x.on_hand < x.required_qty ? 'row-warn' : ''}"><td>${x.name}${x.safety ? ' (safety)' : ''}${x.consumable ? html` <span class="muted">consumable</span>` : ''}</td>
        <td>${manage ? html`<input type="number" min="0" name="r_${x.item_id}" value="${x.required_qty}" style="width:6em" aria-label="Required ${x.name}">` : x.required_qty}</td>
        <td>${manage ? html`<input type="number" min="0" name="o_${x.item_id}" value="${x.on_hand}" style="width:6em" aria-label="On hand ${x.name}">` : x.on_hand}</td><td>${x.damaged || ''}</td><td>${Math.max(0, x.required_qty - x.on_hand) || ''}</td></tr>`)}</tbody></table></div></details>`; })}
      ${manage ? html`<div><button class="btn btn-primary">Save</button></div>` : ''}</form>` : empty('No vehicles or locations yet.')}`,
  });
});
r.post('/admin/equipment/stock', perm('fleet.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const h = parseHolder(db, req.body.holder);
  if (!h) return next(new HttpError(400, 'Choose a vehicle or location.'));
  const reason = str(req.body.reason, 300);
  const changes = [];
  try {
    db.transaction(() => {
      for (const it of db.prepare('SELECT id, name FROM equipment_items').all()) {
        const rq = qty(req.body[`r_${it.id}`]); const oh = qty(req.body[`o_${it.id}`]);
        if (rq === null && oh === null) continue;
        const cur = db.prepare('SELECT * FROM equipment_stock WHERE holder_type = ? AND holder_id = ? AND item_id = ?').get(h.type, h.id, it.id) || { required_qty: 0, on_hand: 0 };
        if (rq !== null && rq !== cur.required_qty) changes.push(`${it.name} required ${cur.required_qty} → ${rq}`);
        if (oh !== null && oh !== cur.on_hand) {
          changes.push(`${it.name} on hand ${cur.on_hand} → ${oh}`);
          db.prepare("INSERT INTO equipment_transfers (item_id, qty, from_type, from_id, to_type, to_id, kind, reason, transferred_by, transferred_at) VALUES (?,?,?,?,?,?,'adjustment',?,?,?)")
            .run(it.id, oh - cur.on_hand, h.type, h.id, h.type, h.id, reason || 'Count corrected on the inventory page', req.user.id, nowIso());
        }
        db.prepare(`INSERT INTO equipment_stock (holder_type, holder_id, item_id, required_qty, on_hand, damaged, updated_at) VALUES (?,?,?,?,?,0,?)
          ON CONFLICT(holder_type, holder_id, item_id) DO UPDATE SET required_qty = excluded.required_qty, on_hand = excluded.on_hand, updated_at = excluded.updated_at`)
          .run(h.type, h.id, it.id, rq ?? cur.required_qty, oh ?? cur.on_hand, nowIso());
      }
    })();
  } catch (e) { return next(e); }
  if (changes.length) audit.log(req, 'equipment.inventory_changed', { entityType: h.type, entityId: h.id, after: { changes: changes.slice(0, 60) }, reason: reason || null });
  res.flash('ok', changes.length ? `Saved ${changes.length} change${changes.length > 1 ? 's' : ''}.` : 'No changes.');
  res.redirect(`/admin/equipment/stock?holder=${h.type}:${h.id}`);
});

r.get('/admin/equipment/transfer', perm('fleet.manage'), (req, res) => {
  const { db } = req.app.locals;
  const hs = holders(db);
  const recent = db.prepare("SELECT t.*, i.name, u.legal_name FROM equipment_transfers t JOIN equipment_items i ON i.id = t.item_id JOIN users u ON u.id = t.transferred_by ORDER BY t.id DESC LIMIT 20").all();
  res.page({
    title: 'Transfer Equipment',
    body: html`<p><a href="/admin/equipment">← Equipment</a></p><h1>Transfer Equipment</h1>
    <form method="post" action="/admin/equipment/transfer" class="card stack">${csrfField(req)}
      <div class="grid-2">${field('From', html`<select name="from" required>${options(hs, null, { blank: 'Choose…' })}</select>`)}${field('To', html`<select name="to" required>${options(hs, null, { blank: 'Choose…' })}</select>`)}</div>
      <div class="grid-2">${field('Item', html`<select name="item_id" required>${options(db.prepare("SELECT id, category, name FROM equipment_items WHERE status = 'active' ORDER BY category, sort, name").all().map((i) => [i.id, `${i.category}: ${i.name}`]), null, { blank: 'Choose…' })}</select>`)}
        ${field('Quantity', html`<input type="number" name="qty" min="1" required>`)}</div>
      ${field('Reason', html`<input name="reason" maxlength="300" required>`)}<div><button class="btn btn-primary">Transfer</button></div></form>
    <section class="card"><h2>Recent Movements</h2>${recent.length ? html`<ul class="plain small">${recent.map((t) => html`<li>${fmtDateTime(t.transferred_at)} · ${t.qty} × ${t.name} · ${holderName(db, t.from_type, t.from_id)} → ${holderName(db, t.to_type, t.to_id)} (${t.kind}) · ${t.legal_name}${t.reason ? `: ${t.reason}` : ''}</li>`)}</ul>` : empty('None yet.')}
      <a class="btn btn-sm" href="/reports/equipment-transfers">Full transfer history</a></section>`,
  });
});
r.post('/admin/equipment/transfer', perm('fleet.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const from = parseHolder(db, req.body.from); const to = parseHolder(db, req.body.to);
  const item = db.prepare('SELECT * FROM equipment_items WHERE id = ?').get(Number(req.body.item_id)); const n = qty(req.body.qty); const reason = str(req.body.reason, 300);
  if (!from || !to || !item || !n || !reason) return next(new HttpError(400, 'Choose from, to, item, quantity and reason.'));
  if (from.type === to.type && from.id === to.id) return next(new HttpError(400, 'From and to are the same.'));
  try {
    db.transaction(() => {
      adjust(db, from.type, from.id, item.id, -n);
      adjust(db, to.type, to.id, item.id, n);
      db.prepare("INSERT INTO equipment_transfers (item_id, qty, from_type, from_id, to_type, to_id, kind, reason, transferred_by, transferred_at) VALUES (?,?,?,?,?,?,'transfer',?,?,?)").run(item.id, n, from.type, from.id, to.type, to.id, reason, req.user.id, nowIso());
    })();
  } catch (e) { return next(e); }
  audit.log(req, 'equipment.transferred', { entityType: 'equipment_item', entityId: item.id, after: { qty: n, from: from.label, to: to.label }, reason });
  res.flash('ok', `Moved ${n} × ${item.name}.`);
  res.redirect('/admin/equipment/transfer');
});

// ---------- Catalogue and standard lists ----------
const dragCell = (i) => html`<td class="drag-cell"><button type="button" class="drag-handle" data-drag-handle aria-label="Move ${i.name}. Drag, or use the up and down arrow keys." title="Drag to reorder">⠿</button></td>`;
const itemRow = (req, i, withCat = false) => html`<tr data-id="${i.id}">${i.status === 'active' && !withCat ? dragCell(i) : ''}<td>${i.name}</td>${withCat ? html`<td>${i.category}</td>` : ''}<td>${[i.consumable && 'Consumable', i.safety && 'Safety'].filter(Boolean).join(', ')}</td>
  <td class="num"><a class="btn btn-sm btn-quiet" href="/admin/equipment/catalog/${i.id}/edit" aria-label="Edit ${i.name}">Edit</a> <form method="post" action="/admin/equipment/catalog/${i.id}/${i.status === 'active' ? 'archive' : 'restore'}" class="inline">${csrfField(req)}<button class="btn btn-sm btn-quiet">${i.status === 'active' ? 'Archive' : 'Restore'}</button></form></td></tr>`;
// Expand all / Collapse all buttons for the category groups (works without JavaScript too: each group opens on its own).
const groupTools = (cats) => (cats.length > 1 ? html`<p class="cat-tools"><button type="button" class="btn btn-sm" data-expand-all>Expand all</button><button type="button" class="btn btn-sm" data-collapse-all>Collapse all</button></p>` : '');
r.get('/admin/equipment/catalog', perm('fleet.manage'), (req, res) => {
  const { db } = req.app.locals;
  const items = db.prepare('SELECT * FROM equipment_items ORDER BY status, category, sort, name').all();
  const sections = db.prepare('SELECT name FROM equipment_categories').all().map((c) => c.name);
  const cats = [...new Set([...items.map((i) => i.category), ...sections])].sort((a, b) => a.localeCompare(b));
  const addInSection = (cat) => html`<form method="post" action="/admin/equipment/catalog" class="row-form cat-add">${csrfField(req)}<input type="hidden" name="category" value="${cat}">
      <input name="name" required maxlength="120" placeholder="Add an item to ${cat}" aria-label="New item in ${cat}"><label class="check"><input type="checkbox" name="consumable" value="1"> Consumable</label><label class="check"><input type="checkbox" name="safety" value="1"> Safety</label><button class="btn btn-sm">Add</button></form>`;
  res.page({
    title: 'Equipment Catalogue', wide: true,
    body: html`<p><a href="/admin/equipment">← Equipment</a></p><h1>Equipment Catalogue</h1>
    <form method="post" action="/admin/equipment/catalog" class="card row-form">${csrfField(req)}<input name="category" list="eq-cats" required maxlength="80" placeholder="Category" aria-label="Category"><datalist id="eq-cats">${cats.map((c) => html`<option value="${c}">`)}</datalist>
      <input name="name" required maxlength="120" placeholder="Item name" aria-label="Item name"><label class="check"><input type="checkbox" name="consumable" value="1"> Consumable</label><label class="check"><input type="checkbox" name="safety" value="1"> Safety equipment</label><button class="btn btn-primary">Add item</button></form>
    ${items.some((i) => i.status === 'active') ? html`<p class="small muted">Drag the ⠿ handle to put items in the order your crews load and check them. Truck checklists and standard lists follow this order. <span class="drag-status" role="status" aria-live="polite"></span></p>` : ''}
    ${groupTools(cats)}
    ${cats.filter((cat) => sections.includes(cat) || items.some((i) => i.category === cat && i.status === 'active')).map((cat) => { const list = items.filter((i) => i.category === cat && i.status === 'active');
      return html`<details class="cat-group" open><summary>${cat} <span class="cat-count">${list.length} item${list.length === 1 ? '' : 's'}</span></summary>
      ${list.length ? '' : html`<div class="small muted cat-empty">Nothing in this section yet. Add the first item below.${!items.some((i) => i.category === cat) ? html` <form method="post" action="/admin/equipment/categories/delete" class="inline">${csrfField(req)}<input type="hidden" name="name" value="${cat}"><button class="btn btn-sm btn-quiet">Remove this empty section</button></form>` : ''}</div>`}
      ${list.length ? html`<div class="tbl-wrap"><table class="tbl small tbl-fixed"><colgroup><col style="width:2.5rem"><col style="width:47%"><col style="width:22%"><col style="width:28%"></colgroup><thead><tr><th><span class="sr-only">Order</span></th><th>Item</th><th>Type</th><th class="num"><span class="sr-only">Action</span></th></tr></thead><tbody data-sortable="/admin/equipment/catalog/order" data-category="${cat}">
      ${list.map((i) => itemRow(req, i))}</tbody></table></div>` : ''}${addInSection(cat)}</details>`; })}
    <form method="post" action="/admin/equipment/categories" class="row-form cat-new">${csrfField(req)}<input name="name" required maxlength="80" placeholder="New section name, e.g. Ladders" aria-label="New section name"><button class="btn">Add section</button></form>
    ${archivedSection(req, items.filter((i) => i.status !== 'active').length, html`<div class="tbl-wrap"><table class="tbl small tbl-fixed"><colgroup><col style="width:32%"><col style="width:22%"><col style="width:18%"><col style="width:28%"></colgroup><thead><tr><th>Item</th><th>Category</th><th>Type</th><th class="num"><span class="sr-only">Action</span></th></tr></thead><tbody>
      ${items.filter((i) => i.status !== 'active').sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name)).map((i) => itemRow(req, i, true))}</tbody></table></div>`, 'Archived Items')}
    ${items.length || cats.length ? '' : empty('No items yet. Add the first one above.')}`,
  });
});
r.post('/admin/equipment/categories', perm('fleet.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const name = str(req.body.name, 80);
  if (!name) return next(new HttpError(400, 'Enter a section name.'));
  const exists = db.prepare('SELECT 1 FROM equipment_categories WHERE name = ? COLLATE NOCASE').get(name) || db.prepare('SELECT 1 FROM equipment_items WHERE category = ? COLLATE NOCASE').get(name);
  if (exists) return next(new HttpError(400, 'That section already exists.'));
  db.prepare('INSERT INTO equipment_categories (name, created_at) VALUES (?, ?)').run(name, nowIso());
  audit.log(req, 'equipment.category_created', { entityType: 'equipment_category', after: { name } });
  res.redirect('/admin/equipment/catalog');
});
r.post('/admin/equipment/categories/delete', perm('fleet.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const name = str(req.body.name, 80);
  if (db.prepare('SELECT 1 FROM equipment_items WHERE category = ?').get(name)) return next(new HttpError(400, 'Only empty sections can be removed. Archive or move the items first.'));
  if (db.prepare('DELETE FROM equipment_categories WHERE name = ?').run(name).changes) audit.log(req, 'equipment.category_removed', { entityType: 'equipment_category', before: { name } });
  res.redirect('/admin/equipment/catalog');
});
r.post('/admin/equipment/catalog', perm('fleet.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const cat = str(req.body.category, 80); const name = str(req.body.name, 120);
  if (!cat || !name) return next(new HttpError(400, 'Enter a category and name.'));
  if (db.prepare('SELECT 1 FROM equipment_items WHERE category = ? AND name = ?').get(cat, name)) return next(new HttpError(400, 'That item already exists.'));
  const sort = db.prepare('SELECT COALESCE(MAX(sort), -1) + 1 n FROM equipment_items WHERE category = ?').get(cat).n;
  const id = db.prepare('INSERT INTO equipment_items (category, name, consumable, safety, sort, created_at, updated_at) VALUES (?,?,?,?,?,?,?)').run(cat, name, req.body.consumable ? 1 : 0, req.body.safety ? 1 : 0, sort, nowIso(), nowIso()).lastInsertRowid;
  audit.log(req, 'equipment.item_created', { entityType: 'equipment_item', entityId: id, after: { category: cat, name } });
  res.redirect('/admin/equipment/catalog');
});
// Save a new order for the items in one category (sent by the drag handles). Items not listed keep their place after the listed ones.
r.post('/admin/equipment/catalog/order', perm('fleet.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const cat = str(req.body.category, 80);
  const ids = String(req.body.ids || '').split(',').filter((x) => /^\d+$/.test(x)).map(Number);
  if (!cat || !ids.length || ids.length > 1000) return next(new HttpError(400, 'Nothing to reorder.'));
  const inCat = db.prepare('SELECT id, name FROM equipment_items WHERE category = ? ORDER BY sort, name').all(cat);
  const known = new Set(inCat.map((i) => i.id));
  if (ids.some((id) => !known.has(id)) || new Set(ids).size !== ids.length) return next(new HttpError(400, 'Those items are not all in that category. Reload the page and try again.'));
  const order = [...ids, ...inCat.map((i) => i.id).filter((id) => !ids.includes(id))];
  const before = inCat.map((i) => i.id);
  const upd = db.prepare('UPDATE equipment_items SET sort = ?, updated_at = ? WHERE id = ?');
  db.transaction(() => order.forEach((id, n) => upd.run(n, nowIso(), id)))();
  const names = new Map(inCat.map((i) => [i.id, i.name]));
  audit.log(req, 'equipment.items_reordered', { entityType: 'equipment_category', entityId: null, before: { category: cat, order: before.map((id) => names.get(id)) }, after: { category: cat, order: order.map((id) => names.get(id)) } });
  if (req.get('x-csrf-token')) return res.json({ ok: true });
  res.redirect('/admin/equipment/catalog');
});
r.get('/admin/equipment/catalog/:id/edit', perm('fleet.manage'), (req, res, next) => {
  const { db } = req.app.locals;
  const i = db.prepare('SELECT * FROM equipment_items WHERE id = ?').get(Number(req.params.id));
  if (!i) return next(new HttpError(404, 'Item not found.'));
  const cats = [...new Set([...db.prepare('SELECT DISTINCT category c FROM equipment_items').all().map((x) => x.c), ...db.prepare('SELECT name c FROM equipment_categories').all().map((x) => x.c)])].sort((a, b) => a.localeCompare(b));
  res.page({
    title: 'Edit Equipment Item',
    body: html`<p><a href="/admin/equipment/catalog">← Equipment Catalogue</a></p><h1>Edit Equipment Item</h1>
    <form method="post" action="/admin/equipment/catalog/${i.id}/edit" class="card stack narrow">${csrfField(req)}
      ${field('Item name', html`<input name="name" required maxlength="120" value="${i.name}">`)}
      ${field('Section', html`<input name="category" list="eq-cats" required maxlength="80" value="${i.category}"><datalist id="eq-cats">${cats.map((c) => html`<option value="${c}">`)}</datalist>`, 'Pick a different section to move the item.')}
      <label class="check"><input type="checkbox" name="consumable" value="1" ${i.consumable ? 'checked' : ''}> Consumable</label>
      <label class="check"><input type="checkbox" name="safety" value="1" ${i.safety ? 'checked' : ''}> Safety equipment</label>
      <p class="small muted">The new name shows everywhere the item is used: standard lists, inventories and truck checklists. Checklists already submitted keep the name they were submitted with.</p>
      <div class="btn-row"><button class="btn btn-primary">Save</button><a class="btn" href="/admin/equipment/catalog">Cancel</a></div></form>`,
  });
});
r.post('/admin/equipment/catalog/:id/edit', perm('fleet.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const i = db.prepare('SELECT * FROM equipment_items WHERE id = ?').get(Number(req.params.id));
  if (!i) return next(new HttpError(404, 'Item not found.'));
  const name = str(req.body.name, 120); const cat = str(req.body.category, 80);
  if (!name || !cat) return next(new HttpError(400, 'Enter a name and a section.'));
  if (db.prepare('SELECT 1 FROM equipment_items WHERE category = ? AND name = ? AND id <> ?').get(cat, name, i.id)) return next(new HttpError(400, 'Another item in that section already has that name.'));
  const after = { name, category: cat, consumable: req.body.consumable ? 1 : 0, safety: req.body.safety ? 1 : 0 };
  const sort = cat === i.category ? i.sort : db.prepare('SELECT COALESCE(MAX(sort), -1) + 1 n FROM equipment_items WHERE category = ?').get(cat).n;
  db.prepare('UPDATE equipment_items SET name = ?, category = ?, consumable = ?, safety = ?, sort = ?, updated_at = ? WHERE id = ?').run(after.name, after.category, after.consumable, after.safety, sort, nowIso(), i.id);
  audit.log(req, 'equipment.item_edited', { entityType: 'equipment_item', entityId: i.id, before: { name: i.name, category: i.category, consumable: i.consumable, safety: i.safety }, after });
  res.flash('ok', `Saved “${name}”.`);
  res.redirect('/admin/equipment/catalog');
});
for (const [a, st] of [['archive', 'archived'], ['restore', 'active']]) {
  r.post(`/admin/equipment/catalog/:id/${a}`, perm('fleet.manage'), (req, res) => {
    const { db, audit } = req.app.locals;
    db.prepare('UPDATE equipment_items SET status = ?, updated_at = ? WHERE id = ?').run(st, nowIso(), Number(req.params.id));
    audit.log(req, `equipment.item_${a}d`, { entityType: 'equipment_item', entityId: Number(req.params.id) });
    res.redirect('/admin/equipment/catalog');
  });
}

// Standard lists: everyone signed in can view them and suggest changes; only Owners and Admins can change them.
const listEditor = (req, res, next) => (seesArchived(req) ? next() : next(new HttpError(403, 'Only Owners and Admins can change standard equipment lists. Use “Suggest an edit” instead.')));
const suggestHref = (name) => `/feedback/new?category=${encodeURIComponent('Equipment recommendation')}&title=${encodeURIComponent(`Suggested edit: ${name} standard equipment list`.slice(0, 150))}`;
// Everyone signed in: /equipment/lists (read-only). Owners and Admins are sent to the editable page.
r.get('/equipment/lists', login, (req, res, next) => (seesArchived(req) ? res.redirect(`/admin/equipment/profiles${req.query.id ? `?id=${Number(req.query.id)}` : ''}`) : profilesPage(req, res, next)));
r.get('/admin/equipment/profiles', perm('fleet.manage'), (req, res, next) => profilesPage(req, res, next));
function profilesPage(req, res) {
  const { db } = req.app.locals;
  const editor = seesArchived(req);
  const profiles = db.prepare("SELECT p.*, (SELECT COUNT(*) FROM vehicles v WHERE v.equipment_profile_id = p.id AND v.status <> 'retired') vehicles FROM equipment_profiles p ORDER BY name").all();
  const sel = profiles.find((p) => p.id === Number(req.query.id)) || profiles[0];
  const items = db.prepare(`SELECT i.*, pi.required_qty FROM equipment_items i LEFT JOIN equipment_profile_items pi ON pi.item_id = i.id AND pi.profile_id = ? WHERE i.status = 'active' ORDER BY i.category, i.sort, i.name`).all(sel ? sel.id : 0);
  res.page({
    title: 'Standard Equipment Lists', wide: true,
    body: !editor ? html`<h1>Standard Equipment Lists</h1><p class="muted">What each type of vehicle should carry. Only Owners and Admins can change these lists. If something should be added, removed or changed, tap “Suggest an edit”.</p>
    ${profiles.length ? html`<nav class="tabs">${profiles.map((p) => html`<a class="${sel && sel.id === p.id ? 'active' : ''}" href="/equipment/lists?id=${p.id}">${p.name}</a>`)}</nav>
    <section class="card stack"><div class="row-between"><h2>${sel.name}</h2><a class="btn btn-primary" href="${suggestHref(sel.name)}">Suggest an edit</a></div>
      ${(() => { const have = items.filter((i) => i.required_qty); const cats = [...new Set(have.map((i) => i.category))];
        return have.length ? html`${groupTools(cats)}${cats.map((cat) => { const list = have.filter((i) => i.category === cat);
          return html`<details class="cat-group" open><summary>${cat} <span class="cat-count">${list.length} item${list.length === 1 ? '' : 's'}</span></summary>
          <div class="tbl-wrap"><table class="tbl small tbl-fixed"><colgroup><col style="width:70%"><col style="width:30%"></colgroup><thead><tr><th>Item</th><th>Required</th></tr></thead><tbody>
          ${list.map((i) => html`<tr><td>${i.name}</td><td>${i.required_qty}</td></tr>`)}</tbody></table></div></details>`; })}` : empty('Nothing is on this list yet.'); })()}
    </section>` : empty('No standard lists yet.')}` : html`<p><a href="/admin/equipment">← Equipment</a></p><h1>Standard Equipment Lists</h1><p class="muted">Set the required quantities for each type of vehicle. Choose the list on each vehicle's record.</p>
    <form method="post" action="/admin/equipment/profiles" class="card row-form">${csrfField(req)}<input name="name" required maxlength="80" placeholder="e.g. 26-ft moving truck" aria-label="List name"><button class="btn btn-primary">Create list</button></form>
    ${profiles.length ? html`<nav class="tabs">${profiles.map((p) => html`<a class="${sel && sel.id === p.id ? 'active' : ''}" href="/admin/equipment/profiles?id=${p.id}">${p.name} (${p.vehicles})</a>`)}</nav>
    <form method="post" action="/admin/equipment/profiles/${sel.id}" class="card stack">${csrfField(req)}<button class="sr-only" tabindex="-1" aria-hidden="true">Save list</button><h2>${sel.name}</h2>
      <p class="small muted">Drag the ⠿ handle to change the order of items. The order is shared by every list, the catalogue and the truck checklists. <span class="drag-status" role="status" aria-live="polite"></span></p>
      ${(() => { const hidden = new Set(db.prepare('SELECT category FROM equipment_profile_hidden WHERE profile_id = ?').all(sel.id).map((x) => x.category)); const allCats = [...new Set(items.map((i) => i.category))]; const used = allCats.filter((c) => !hidden.has(c)); const off = allCats.filter((c) => hidden.has(c));
      return html`${groupTools(used)}
      ${used.map((cat) => { const list = items.filter((i) => i.category === cat); const req = list.filter((i) => i.required_qty).length;
        return html`<details class="cat-group" open><summary>${cat} <span class="cat-count">${req} of ${list.length} required</span></summary>
        <div class="cat-off-row small muted">Not needed on this list? <button class="btn btn-sm btn-quiet" name="toggle" value="off:${cat}">Turn off this section</button></div>
        <div class="tbl-wrap"><table class="tbl small tbl-fixed"><colgroup><col style="width:2.5rem"><col style="width:66%"><col style="width:30%"></colgroup><thead><tr><th><span class="sr-only">Order</span></th><th>Item</th><th>Required quantity</th></tr></thead><tbody data-sortable="/admin/equipment/catalog/order" data-category="${cat}">
        ${list.map((i) => html`<tr data-id="${i.id}">${dragCell(i)}<td>${i.name}</td><td><input type="number" min="0" max="10000" name="q_${i.id}" value="${i.required_qty ?? ''}" style="width:6em" aria-label="${i.name}"></td></tr>`)}</tbody></table></div></details>`; })}
      ${off.length ? html`<details class="cat-group archived-group"><summary>Sections Turned Off for This List <span class="cat-count">${off.length}</span></summary><div class="cat-body"><p class="small muted">These sections don't show on this list or on the trucks that use it.</p>
        ${off.map((cat) => html`<div class="row-between cat-off-item"><span>${cat}</span><button class="btn btn-sm" name="toggle" value="on:${cat}">Turn back on</button></div>`)}</div></details>` : ''}`; })()}
      <label class="check"><input type="checkbox" name="apply" value="1" checked> Update the required quantities on the ${sel.vehicles} vehicle${sel.vehicles === 1 ? '' : 's'} using this list (counts on hand are not changed)</label>
      <div><button class="btn btn-primary">Save list</button></div></form>
    <div class="card stack"><h2>Rename or Delete “${sel.name}”</h2>
      <form method="post" action="/admin/equipment/profiles/${sel.id}/rename" class="row-form">${csrfField(req)}<input name="name" required maxlength="80" value="${sel.name}" aria-label="New list name"><button class="btn">Rename list</button></form>
      <form method="post" action="/admin/equipment/profiles/${sel.id}/delete">${csrfField(req)}<p class="small muted">${sel.vehicles ? `${sel.vehicles} vehicle${sel.vehicles === 1 ? ' uses' : 's use'} this list. Deleting it unlinks ${sel.vehicles === 1 ? 'that vehicle' : 'those vehicles'}; their current equipment and required counts stay as they are until you choose a new list.` : 'No vehicles use this list.'}</p>
        <button class="btn btn-danger" data-confirm="Delete the standard list “${sel.name}”? This cannot be undone.">Delete list</button></form></div>` : empty('No standard lists yet.')}`,
  });
}
r.post('/admin/equipment/profiles', perm('fleet.manage'), listEditor, (req, res, next) => {
  const { db, audit } = req.app.locals;
  const name = str(req.body.name, 80);
  if (!name || db.prepare('SELECT 1 FROM equipment_profiles WHERE name = ?').get(name)) return next(new HttpError(400, 'Enter a new list name.'));
  const id = db.prepare('INSERT INTO equipment_profiles (name, created_at, updated_at) VALUES (?,?,?)').run(name, nowIso(), nowIso()).lastInsertRowid;
  audit.log(req, 'equipment.profile_created', { entityType: 'equipment_profile', entityId: id, after: { name } });
  res.redirect(`/admin/equipment/profiles?id=${id}`);
});
r.post('/admin/equipment/profiles/:id/rename', perm('fleet.manage'), listEditor, (req, res, next) => {
  const { db, audit } = req.app.locals;
  const p = db.prepare('SELECT * FROM equipment_profiles WHERE id = ?').get(Number(req.params.id));
  if (!p) return next(new HttpError(404, 'List not found.'));
  const name = str(req.body.name, 80);
  if (!name) return next(new HttpError(400, 'Enter a list name.'));
  if (db.prepare('SELECT 1 FROM equipment_profiles WHERE name = ? AND id <> ?').get(name, p.id)) return next(new HttpError(400, 'Another list already has that name.'));
  db.prepare('UPDATE equipment_profiles SET name = ?, updated_at = ? WHERE id = ?').run(name, nowIso(), p.id);
  audit.log(req, 'equipment.profile_renamed', { entityType: 'equipment_profile', entityId: p.id, before: { name: p.name }, after: { name } });
  res.redirect(`/admin/equipment/profiles?id=${p.id}`);
});
r.post('/admin/equipment/profiles/:id/delete', perm('fleet.manage'), listEditor, (req, res, next) => {
  const { db, audit } = req.app.locals;
  const p = db.prepare('SELECT * FROM equipment_profiles WHERE id = ?').get(Number(req.params.id));
  if (!p) return next(new HttpError(404, 'List not found.'));
  const vehicles = db.prepare('SELECT id, unit_number FROM vehicles WHERE equipment_profile_id = ?').all(p.id);
  const items = db.prepare('SELECT i.name, pi.required_qty FROM equipment_profile_items pi JOIN equipment_items i ON i.id = pi.item_id WHERE pi.profile_id = ?').all(p.id);
  db.transaction(() => {
    db.prepare('UPDATE vehicles SET equipment_profile_id = NULL WHERE equipment_profile_id = ?').run(p.id);
    db.prepare('DELETE FROM equipment_profile_items WHERE profile_id = ?').run(p.id);
    db.prepare('DELETE FROM equipment_profile_hidden WHERE profile_id = ?').run(p.id);
    db.prepare('DELETE FROM equipment_profiles WHERE id = ?').run(p.id);
  })();
  audit.log(req, 'equipment.profile_deleted', { entityType: 'equipment_profile', entityId: p.id, before: { name: p.name, items, vehicles: vehicles.map((v) => v.unit_number) } });
  res.redirect('/admin/equipment/profiles');
});
r.post('/admin/equipment/profiles/:id', perm('fleet.manage'), listEditor, (req, res, next) => {
  const { db, audit } = req.app.locals;
  const p = db.prepare('SELECT * FROM equipment_profiles WHERE id = ?').get(Number(req.params.id));
  if (!p) return next(new HttpError(404, 'List not found.'));
  let n = 0;
  const tg = /^(on|off):(.{1,80})$/.exec(String(req.body.toggle || ''));
  db.transaction(() => {
    if (tg && tg[1] === 'off') db.prepare('INSERT OR IGNORE INTO equipment_profile_hidden (profile_id, category) VALUES (?, ?)').run(p.id, tg[2]);
    if (tg && tg[1] === 'on') db.prepare('DELETE FROM equipment_profile_hidden WHERE profile_id = ? AND category = ?').run(p.id, tg[2]);
    const hidden = new Set(db.prepare('SELECT category FROM equipment_profile_hidden WHERE profile_id = ?').all(p.id).map((x) => x.category));
    const before = new Map(db.prepare('SELECT item_id, required_qty FROM equipment_profile_items WHERE profile_id = ?').all(p.id).map((x) => [x.item_id, x.required_qty]));
    db.prepare('DELETE FROM equipment_profile_items WHERE profile_id = ?').run(p.id);
    const ins = db.prepare('INSERT INTO equipment_profile_items (profile_id, item_id, required_qty) VALUES (?,?,?)');
    for (const it of db.prepare("SELECT id, category FROM equipment_items WHERE status = 'active'").all()) {
      if (hidden.has(it.category)) continue; // a section turned off for this list carries nothing
      const sent = `q_${it.id}` in req.body; const q = sent ? qty(req.body[`q_${it.id}`]) : before.get(it.id);
      if (q) { ins.run(p.id, it.id, q); n++; }
    }
    if (req.body.apply) {
      for (const v of db.prepare("SELECT id FROM vehicles WHERE equipment_profile_id = ? AND status <> 'retired'").all(p.id)) {
        db.prepare("UPDATE equipment_stock SET required_qty = 0, updated_at = ? WHERE holder_type = 'vehicle' AND holder_id = ?").run(nowIso(), v.id);
        const up = db.prepare(`INSERT INTO equipment_stock (holder_type, holder_id, item_id, required_qty, on_hand, damaged, updated_at) VALUES ('vehicle', ?, ?, ?, 0, 0, ?)
          ON CONFLICT(holder_type, holder_id, item_id) DO UPDATE SET required_qty = excluded.required_qty, updated_at = excluded.updated_at`);
        for (const it of db.prepare('SELECT * FROM equipment_profile_items WHERE profile_id = ?').all(p.id)) up.run(v.id, it.item_id, it.required_qty, nowIso());
      }
    }
  })();
  audit.log(req, 'equipment.profile_saved', { entityType: 'equipment_profile', entityId: p.id, after: { items: n, applied: !!req.body.apply, section: tg ? `${tg[2]} turned ${tg[1]}` : undefined } });
  res.flash('ok', tg ? `Saved. ${tg[2]} is turned ${tg[1]} for this list.` : 'List saved.');
  res.redirect(`/admin/equipment/profiles?id=${p.id}`);
});

module.exports = Object.assign(r, { holderName, parseHolder });
