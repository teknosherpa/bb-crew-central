'use strict';
// Read-only SmartMoving sync, built against SmartMoving's published "SmartMoving External API" v1 definition
// (https://api-public.smartmoving.com/v1, header x-api-key). It only ever sends GET requests. SmartMoving stays the
// official system for customers, estimates, scheduling and billing; Crew Central keeps its own trucks, crew roles,
// inspections and records. The API does not provide truck assignments or crew lead/driver roles, so those stay manual.
const { nowIso, pacificToday } = require('./util');
const I = require('./integrations');
const ops = require('./ops');

const KEY = 'smartmoving';
const BASE = () => (process.env.SMARTMOVING_BASE_URL || 'https://api-public.smartmoving.com/v1').replace(/\/$/, '');
const hasKey = () => !!process.env.SMARTMOVING_API_KEY;

// SmartMoving job types (JobType enum) to Crew Central job types. Custom types and anything unknown become Local Moving
// and are flagged in the sync notes so the office can correct the job.
const TYPE_MAP = { 1: 'Local Moving', 3: 'Packing', 4: 'Local Moving', 5: 'Labor-Only Moving', 6: 'Labor-Only Moving', 7: 'Commercial Moving', 8: 'Warehouse Work', 9: 'Warehouse Work', 10: 'Labor-Only Moving', 11: 'Junk Removal', 12: 'Labor-Only Moving' };
const MOVING_TYPES = new Set([1, 4]);
const ymdToInt = (ymd) => Number(String(ymd).replace(/-/g, ''));
const intToYmd = (n) => { const s = String(n || ''); return /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : null; };
const month = () => pacificToday().slice(0, 7);

class SyncError extends Error {}

function usage(db) { const r = db.prepare('SELECT calls FROM integration_usage WHERE integration_key = ? AND month = ?').get(KEY, month()); return r ? r.calls : 0; }
function cap(db) { const v = Number((db.prepare("SELECT value FROM settings WHERE key = 'sm_monthly_cap'").get() || {}).value); return v > 0 ? v : 15000; }
function setting(db, k, d = '') { const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(k); return r && r.value !== null ? r.value : d; }

async function get(db, path, query = {}) {
  if (!hasKey()) throw new SyncError('The SMARTMOVING_API_KEY container setting is not set.');
  if (usage(db) >= cap(db)) throw new SyncError(`This month's SmartMoving request limit set in Crew Central (${cap(db)}) has been reached. Syncing resumes next month, or raise the limit.`);
  const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [k, String(v)])).toString();
  db.prepare('INSERT INTO integration_usage (integration_key, month, calls) VALUES (?, ?, 1) ON CONFLICT(integration_key, month) DO UPDATE SET calls = calls + 1').run(KEY, month());
  let res;
  try {
    res = await fetch(`${BASE()}${path}${qs ? `?${qs}` : ''}`, { method: 'GET', headers: { 'x-api-key': process.env.SMARTMOVING_API_KEY, accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
  } catch (e) { throw new SyncError(`Could not reach SmartMoving (${e.name === 'TimeoutError' ? 'timed out' : e.message}).`); }
  if (res.status === 401 || res.status === 403) throw new SyncError('SmartMoving rejected the API key. Check the key in SmartMoving (Settings > Integrations) and in the container setting.');
  if (res.status === 429) throw new SyncError('SmartMoving says the monthly API request allowance is used up.');
  if (res.status === 404) return null;
  if (!res.ok) throw new SyncError(`SmartMoving answered ${res.status} for ${path}.`);
  try { return await res.json(); } catch { throw new SyncError(`SmartMoving sent an unreadable answer for ${path}.`); }
}
async function getAllPages(db, path, query = {}, maxPages = 20) {
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const r = await get(db, path, { ...query, Page: page, PageSize: 100 });
    if (!r) break;
    out.push(...(r.pageResults || []));
    if (r.lastPage || !r.pageResults || !r.pageResults.length || page >= (r.totalPages || 1)) break;
  }
  return out;
}

async function ping(db) { await get(db, '/api/ping'); return true; }

// Crew members: stored for matching. A crew member is matched automatically only when the email address is exactly the
// same as one active employee's; every match can be changed by a person on the matching page.
async function syncCrew(db) {
  const list = await getAllPages(db, '/api/crew-members');
  const now = nowIso();
  const byEmail = new Map(db.prepare("SELECT id, lower(email) e FROM users WHERE status <> 'deactivated' AND email IS NOT NULL").all().map((u) => [u.e, u.id]));
  let matched = 0;
  db.transaction(() => {
    for (const c of list) {
      if (!c || !c.id) continue;
      const prev = db.prepare('SELECT * FROM sm_crew_members WHERE sm_id = ?').get(c.id);
      const fields = [String(c.name || '').slice(0, 120), c.email ? String(c.email).slice(0, 200) : null, c.mobile ? require('./util').fmtPhone(String(c.mobile).slice(0, 40)) : null, c.branch && c.branch.name ? String(c.branch.name).slice(0, 120) : null, c.role && c.role.name ? String(c.role.name).slice(0, 80) : null, c.status ? String(c.status).slice(0, 20) : null];
      if (prev) db.prepare('UPDATE sm_crew_members SET name = ?, email = ?, phone = ?, branch = ?, role = ?, status = ?, last_seen_at = ? WHERE sm_id = ?').run(...fields, now, c.id);
      else db.prepare('INSERT INTO sm_crew_members (sm_id, name, email, phone, branch, role, status, first_seen_at, last_seen_at) VALUES (?,?,?,?,?,?,?,?,?)').run(c.id, ...fields, now, now);
      const row = db.prepare('SELECT * FROM sm_crew_members WHERE sm_id = ?').get(c.id);
      if (!row.user_id && !row.matched_at && row.email && byEmail.has(row.email.toLowerCase())) {
        const uid = byEmail.get(row.email.toLowerCase());
        if (!db.prepare('SELECT 1 FROM sm_crew_members WHERE user_id = ?').get(uid)) {
          db.prepare("UPDATE sm_crew_members SET user_id = ?, match_note = 'Matched automatically by identical email address', matched_at = ? WHERE sm_id = ?").run(uid, now, c.id);
          matched++;
        }
      }
    }
  })();
  return { crew: list.length, autoMatched: matched };
}

function classifyDoc(title) {
  const t = String(title || '').toLowerCase();
  if (/bill of lading|\bbol\b/.test(t)) return 'Bill of lading';
  if (/inventory/.test(t)) return 'Inventory';
  if (/revised|change order|addendum/.test(t)) return 'Revised estimate';
  if (/estimate|quote/.test(t)) return 'Original estimate';
  if (/authori[sz]|consent|waiver|release|agreement|contract/.test(t)) return 'Customer authorization';
  if (/complet|sign[- ]?off|delivery receipt/.test(t)) return 'Job completion record';
  if (/invoice|receipt/.test(t)) return 'Invoice reference';
  return 'Other transportation document';
}

function locationFor(db, branchName) {
  const locs = db.prepare("SELECT id, name FROM locations WHERE status = 'active'").all();
  if (branchName) {
    const b = branchName.toLowerCase();
    const hit = locs.find((l) => l.name.toLowerCase() === b) || locs.find((l) => b.includes(l.name.toLowerCase()) || l.name.toLowerCase().includes(b));
    if (hit) return hit.id;
  }
  const d = Number(setting(db, 'sm_default_location'));
  return locs.some((l) => l.id === d) ? d : null;
}

// One sync run: crew list, each matched crew member's jobs in the window, then details for the opportunities behind them.
async function runSync(locals, { user = null, reason = 'manual' } = {}) {
  const { db, svc } = locals;
  if (runSync.running) throw new SyncError('A SmartMoving sync is already running.');
  if (!I.isActive(db, KEY)) throw new SyncError('The SmartMoving connection is not turned on.');
  runSync.running = true;
  const started = usage(db);
  const problems = []; const notes = [];
  const stats = { created: 0, updated: 0, unchanged: 0, crewAdded: 0, crewRemoved: 0, docs: 0 };
  const now = nowIso(); const today = pacificToday();
  const from = ops.addDays(today, -2); const ahead = Math.min(60, Math.max(1, Number(setting(db, 'sm_days_ahead', '14')) || 14)); const to = ops.addDays(today, ahead);
  const includeCustomer = setting(db, 'sm_include_customer', '0') === '1';
  let status = 'ok'; let message;
  try {
    const crew = await syncCrew(db);
    if (crew.autoMatched) notes.push(`${crew.autoMatched} crew member(s) matched by email`);
    const mapped = db.prepare("SELECT * FROM sm_crew_members WHERE user_id IS NOT NULL AND (status IS NULL OR lower(status) = 'active')").all();
    const smToUser = new Map(db.prepare('SELECT sm_id, user_id FROM sm_crew_members WHERE user_id IS NOT NULL').all().map((x) => [x.sm_id, x.user_id]));
    const unmatched = db.prepare("SELECT COUNT(*) c FROM sm_crew_members WHERE user_id IS NULL AND (status IS NULL OR lower(status) = 'active')").get().c;
    if (unmatched) notes.push(`${unmatched} active SmartMoving crew member(s) not matched to an employee`);
    // Jobs for each matched crew member.
    const jobs = new Map();
    for (const m of mapped) {
      const list = await getAllPages(db, `/api/crew-members/${encodeURIComponent(m.sm_id)}/jobs`, { From: ymdToInt(from), To: ymdToInt(to) });
      for (const j of list) if (j && j.id) jobs.set(j.id, j);
    }
    // Opportunity details: always for the next 7 days, otherwise only for jobs that are new or not refreshed in 24 hours.
    const soon = ops.addDays(today, 7); const dayAgo = new Date(Date.now() - 864e5).toISOString();
    const opps = new Map();
    for (const j of jobs.values()) {
      const date = intToYmd(j.serviceDate);
      const known = db.prepare('SELECT synced_at FROM jobs WHERE external_id = ?').get(j.id);
      if (!known || (date && date <= soon) || !known.synced_at || known.synced_at < dayAgo) opps.set(j.opportunityId, null);
    }
    for (const oid of opps.keys()) { if (!oid) continue; try { opps.set(oid, await get(db, `/api/opportunities/${encodeURIComponent(oid)}`)); } catch (e) { if (e instanceof SyncError && /limit|rejected/.test(e.message)) throw e; problems.push(`Opportunity ${oid}: ${e.message}`); } }

    for (const j of jobs.values()) {
      try {
        const res = applyJob(locals, j, opps.get(j.opportunityId), { smToUser, includeCustomer, now, stats, notes, user });
        if (res) problems.push(res);
      } catch (e) { problems.push(`Job ${j.jobNumber || j.id}: ${e.message}`); }
    }
    message = `${jobs.size} SmartMoving job(s) checked: ${stats.created} new, ${stats.updated} updated, ${stats.unchanged} unchanged; crew ${stats.crewAdded} added, ${stats.crewRemoved} removed; ${stats.docs} document reference(s) added.${notes.length ? ` ${notes.join('. ')}.` : ''}`;
    if (problems.length) status = 'partial';
  } catch (e) {
    status = 'error'; message = e instanceof SyncError ? e.message : `Sync failed: ${e.message}`;
    if (!(e instanceof SyncError)) console.error('SmartMoving sync failed', e);
  } finally { runSync.running = false; }
  const calls = usage(db) - started;
  const ev = I.logEvent(db, KEY, { kind: 'sync', direction: 'in', status, records: stats.created + stats.updated, problems: problems.length + (status === 'error' ? 1 : 0),
    message: `${message} (${calls} request${calls === 1 ? '' : 's'}; ${reason})`, detail: problems.join('\n'), user, label: user ? null : 'Automatic SmartMoving sync' });
  for (const [id, ref] of runSync.newJobs || []) I.recordImported(db, ev, KEY, 'job', id, ref, user ? user.id : null);
  runSync.newJobs = [];
  if (status === 'error' && !user) {
    const last = db.prepare("SELECT status FROM integration_events WHERE integration_key = ? AND kind = 'sync' AND id < ? ORDER BY id DESC LIMIT 1").get(KEY, ev);
    if (!last || last.status !== 'error') svc.notify(svc.usersWithPermission('integrations.manage'), { kind: 'integration', title: 'SmartMoving sync failed', body: message, link: '/admin/integrations/smartmoving', priority: 'important' });
  }
  return { status, message, problems, calls, stats };
}
runSync.running = false;
runSync.newJobs = [];

function applyJob(locals, j, opp, { smToUser, includeCustomer, now, stats, notes, user }) {
  const { db, svc } = locals;
  const detail = opp && Array.isArray(opp.jobs) ? opp.jobs.find((x) => x.id === j.id) : null;
  const date = intToYmd((detail && detail.jobDate) || j.serviceDate);
  if (!date) return `Job ${j.jobNumber || j.id}: no service date from SmartMoving`;
  const existing = db.prepare('SELECT * FROM jobs WHERE external_id = ?').get(j.id) || (j.jobNumber ? db.prepare('SELECT * FROM jobs WHERE job_ref = ? AND external_id IS NULL').get(j.jobNumber) : null);
  const typeCode = Number((detail && detail.type) ?? j.serviceType);
  let jobType = TYPE_MAP[typeCode] || 'Local Moving';
  if (MOVING_TYPES.has(typeCode) && opp && Number(opp.opportunityType) === 2) jobType = 'Long-Distance Moving';
  if (!TYPE_MAP[typeCode] && !existing) notes.push(`${j.jobNumber}: SmartMoving custom job type ${typeCode} shown as Local Moving`);
  const branch = opp && opp.branch ? opp.branch.name : null;
  const loc = existing ? existing.location_id : locationFor(db, branch);
  if (!loc) return `Job ${j.jobNumber}: no Crew Central location matches SmartMoving branch "${branch || 'none'}". Choose a default location on the SmartMoving page.`;
  const done = !!(j.completedAtUtc || j.closedAtUtc);
  const cancelled = opp && Number(opp.status) === 20;
  const f = {
    job_ref: j.jobNumber || null, job_date: date, job_type: existing && !TYPE_MAP[typeCode] ? existing.job_type : jobType,
    est_hours: detail && detail.highRangeTimeMinutes ? Math.round(detail.highRangeTimeMinutes / 30) / 2 : existing ? existing.est_hours : null,
    arrival_window: detail && detail.arrivalWindow && detail.arrivalWindow.description ? String(detail.arrivalWindow.description).slice(0, 80) : existing ? existing.arrival_window : null,
    customer_name: includeCustomer && opp && opp.customer && opp.customer.name ? String(opp.customer.name).slice(0, 120) : null,
    addresses: includeCustomer && detail && Array.isArray(detail.jobAddresses) ? detail.jobAddresses.map((a) => String(a).slice(0, 300)).join('\n') || null : null,
  };
  if (existing && !includeCustomer && existing.source !== 'SmartMoving sync') { f.customer_name = existing.customer_name; f.addresses = existing.addresses; }
  if (existing && opp == null) { f.customer_name = existing.customer_name; f.addresses = existing.addresses; }
  let status = existing ? existing.status : 'scheduled';
  if (cancelled) status = 'cancelled'; else if (done && status === 'scheduled') status = 'completed';
  let jobId;
  if (!existing) {
    jobId = Number(db.prepare(`INSERT INTO jobs (number, job_ref, job_date, job_type, location_id, est_hours, arrival_window, customer_name, addresses, status, source, external_id, external_opportunity_id, synced_at, completed_at, created_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,'SmartMoving sync',?,?,?,?,?,?,?)`).run(svc.nextNumber('jobs', 'JOB-', 6), f.job_ref, f.job_date, f.job_type, loc, f.est_hours, f.arrival_window, f.customer_name, f.addresses, status, j.id, j.opportunityId || null, now, status === 'completed' ? (j.completedAtUtc || j.closedAtUtc) : null, user ? user.id : null, now, now).lastInsertRowid);
    db.prepare('INSERT INTO job_changes (job_id, actor_id, at, kind, detail) VALUES (?,?,?,?,?)').run(jobId, user ? user.id : null, now, 'created', `From SmartMoving ${f.job_ref || ''}`.trim());
    stats.created++; runSync.newJobs.push([jobId, f.job_ref]);
  } else {
    jobId = existing.id;
    const diff = Object.keys(f).filter((k) => (existing[k] ?? null) !== (f[k] ?? null));
    if (status !== existing.status) diff.push('status');
    db.prepare(`UPDATE jobs SET job_ref = ?, job_date = ?, job_type = ?, est_hours = ?, arrival_window = ?, customer_name = ?, addresses = ?, status = ?, external_id = ?, external_opportunity_id = ?, synced_at = ?,
      completed_at = CASE WHEN ? = 'completed' AND completed_at IS NULL THEN ? ELSE completed_at END, source = CASE WHEN source = 'SmartMoving sync' THEN source ELSE source || ' + SmartMoving sync' END, updated_at = CASE WHEN ? THEN ? ELSE updated_at END WHERE id = ?`)
      .run(f.job_ref, f.job_date, f.job_type, f.est_hours, f.arrival_window, f.customer_name, f.addresses, status, j.id, j.opportunityId || null, now, status, j.completedAtUtc || j.closedAtUtc || now, diff.length ? 1 : 0, now, jobId);
    if (diff.length) {
      db.prepare('INSERT INTO job_changes (job_id, actor_id, at, kind, detail) VALUES (?,?,?,?,?)').run(jobId, user ? user.id : null, now, 'SmartMoving sync', `Changed in SmartMoving: ${diff.map((k) => k.replace(/_/g, ' ')).join(', ')}`);
      const crewIds = db.prepare('SELECT user_id FROM job_crew WHERE job_id = ? AND removed_at IS NULL').all(jobId).map((x) => x.user_id);
      if (crewIds.length && diff.some((k) => ['job_date', 'arrival_window', 'status', 'job_type'].includes(k))) svc.notify(crewIds, { kind: 'schedule', priority: 'urgent', title: `Schedule change from SmartMoving: ${f.job_type} ${f.job_date}`, body: status === 'cancelled' ? 'This job was cancelled.' : `Changed: ${diff.filter((k) => ['job_date', 'arrival_window', 'status', 'job_type'].includes(k)).map((k) => k.replace(/_/g, ' ')).join(', ')}`, link: `/jobs/${jobId}` });
      stats.updated++;
    } else stats.unchanged++;
  }
  // Crew: SmartMoving's crew list for the job (from the opportunity details) mapped to employees. Crew added by hand in
  // Crew Central are never removed by the sync, and lead or driver roles set in Crew Central are kept.
  if (detail && Array.isArray(detail.crewMembers)) {
    const want = new Set(detail.crewMembers.map((id) => smToUser.get(id)).filter(Boolean));
    const active = db.prepare('SELECT * FROM job_crew WHERE job_id = ? AND removed_at IS NULL').all(jobId);
    const added = [];
    for (const uid of want) if (!active.some((c) => c.user_id === uid)) { db.prepare("INSERT INTO job_crew (job_id, user_id, role, assigned_at, source) VALUES (?, ?, 'crew', ?, 'smartmoving')").run(jobId, uid, now); added.push(uid); }
    for (const c of active) if (c.source === 'smartmoving' && !want.has(c.user_id)) { db.prepare('UPDATE job_crew SET removed_at = ? WHERE id = ?').run(now, c.id); stats.crewRemoved++; db.prepare('INSERT INTO job_changes (job_id, actor_id, at, kind, detail) VALUES (?,?,?,?,?)').run(jobId, null, now, 'SmartMoving sync', 'Crew member removed in SmartMoving'); }
    if (added.length) {
      stats.crewAdded += added.length;
      db.prepare('INSERT INTO job_changes (job_id, actor_id, at, kind, detail) VALUES (?,?,?,?,?)').run(jobId, null, now, 'SmartMoving sync', `${added.length} crew member(s) assigned in SmartMoving`);
      if (status === 'scheduled' && date >= pacificToday()) svc.notify(added, { kind: 'schedule', title: `New assignment: ${f.job_type} ${f.job_date}`, body: `${f.arrival_window ? `Arrival window ${f.arrival_window}. ` : ''}Please acknowledge.`, link: `/jobs/${jobId}` });
    }
  }
  // SmartMoving documents listed on the job (titles only: the read-only API does not provide the files).
  if (detail && Array.isArray(detail.jobDocuments)) {
    // Automatic runs record the Owner who turned the connection on as the person responsible for the reference.
    const by = user ? user.id : (I.row(db, KEY).activated_by || I.row(db, KEY).authorized_by);
    for (const d of detail.jobDocuments) {
      if (!d || !d.title) continue;
      const title = String(d.title).slice(0, 80); const note = d.isComplete ? 'Marked complete in SmartMoving' : 'Not yet complete in SmartMoving';
      const have = db.prepare("SELECT id, note FROM external_doc_refs WHERE entity_type = 'job' AND entity_id = ? AND system = 'SmartMoving' AND reference = ? AND removed_at IS NULL").get(jobId, title);
      if (have) { if (have.note !== note) db.prepare('UPDATE external_doc_refs SET note = ? WHERE id = ?').run(note, have.id); continue; }
      db.prepare("INSERT INTO external_doc_refs (entity_type, entity_id, system, doc_type, reference, note, added_by, added_at) VALUES ('job', ?, 'SmartMoving', ?, ?, ?, ?, ?)").run(jobId, classifyDoc(title), title, note, by, now);
      stats.docs++;
    }
  }
  return null;
}

module.exports = { KEY, hasKey, ping, runSync, syncCrew, usage, cap, SyncError, TYPE_MAP, classifyDoc, ymdToInt, intToYmd, locationFor };
