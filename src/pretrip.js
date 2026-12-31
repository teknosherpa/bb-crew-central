'use strict';
// Unfinished pre-trips (Kris, 2026-12-29). Opening the form records nothing. The first answer opens a draft, and from then
// on the person is brought back to it until they submit it or cancel it with a reason that management can see.
const { nowIso, fmtDateTime } = require('./util');

const HOURS = 12; // a pre-trip left longer than this is closed as "not finished", so old answers are never submitted for a new day
// Pages that stay open during a pre-trip: safety, calling management, reporting an incident, photos and signing out.
const ALLOWED = ['/emergency', '/incidents', '/contact-management', '/files/', '/login', '/logout'];
const allowed = (p) => ALLOWED.some((a) => p === a || p.startsWith(a.endsWith('/') ? a : `${a}/`));
const formUrl = (vehicleId) => `/inspections/new?vehicle=${vehicleId}&kind=pre`;

function closeOld(db) {
  const now = nowIso(); const cutoff = new Date(Date.now() - HOURS * 36e5).toISOString();
  db.prepare("UPDATE pretrip_drafts SET status = 'not_finished', closed_at = ? WHERE status = 'open' AND (started_at < ? OR vehicle_id IN (SELECT id FROM vehicles WHERE status = 'retired'))").run(now, cutoff);
}
function openFor(db, userId) {
  const d = db.prepare("SELECT d.*, v.unit_number FROM pretrip_drafts d JOIN vehicles v ON v.id = d.vehicle_id WHERE d.user_id = ? AND d.status = 'open'").get(userId);
  if (!d) return null;
  closeOld(db);
  return db.prepare("SELECT 1 FROM pretrip_drafts WHERE id = ? AND status = 'open'").get(d.id) ? d : null;
}

// Keep only the fields the form has, as text. Returns null when nothing has been entered.
function cleanAnswers(raw, items, sections) {
  let a; try { a = JSON.parse(raw); } catch { return null; }
  if (!a || typeof a !== 'object') return null;
  const keys = ['mileage', 'unsafe', 'ack', ...sections.map((k) => `x_${k}`), ...items.flatMap((_, i) => [`r_${i}`, `d_${i}`])];
  const out = {};
  for (const k of keys) {
    const v = Object.hasOwn(a, k) ? String([].concat(a[k])[0] ?? '').slice(0, 2000) : '';
    if (v.trim()) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}
// If the checklist was edited since the draft was saved, move the answers to the same items by name.
function remap(answers, oldItems, newItems) {
  const out = {};
  for (const [k, v] of Object.entries(answers)) {
    const m = /^([rd])_(\d+)$/.exec(k);
    if (!m) { out[k] = v; continue; }
    const name = (oldItems[Number(m[2])] || {}).name;
    const i = newItems.findIndex((x) => x.name === name);
    if (i >= 0) out[`${m[1]}_${i}`] = v;
  }
  return out;
}

// Sends page visits back to the unfinished pre-trip. Background requests and form posts are not touched.
function guard(req, res, next) {
  if (!req.user || req.method !== 'GET' || !String(req.get('accept') || '').includes('text/html') || allowed(req.path)) return next();
  const d = openFor(req.app.locals.db, req.user.id);
  if (!d) return next();
  if (req.path === '/inspections/new' && Number(req.query.vehicle) === d.vehicle_id && (req.query.kind || 'pre') === 'pre') return next();
  res.redirect(formUrl(d.vehicle_id));
}

// Items nobody checked on an inspection that management completed. Such an inspection doesn't count as done for the day.
const NOT_CHECKED = 'Not Checked';
const ALL_CHECKED = `results_json NOT LIKE '%"result":"${NOT_CHECKED}"%'`;
const startedText = (d) => fmtDateTime(d.started_at);
module.exports = { NOT_CHECKED, ALL_CHECKED, ALLOWED, HOURS, formUrl, closeOld, openFor, cleanAnswers, remap, guard, startedText };
