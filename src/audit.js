'use strict';
const { sha256, nowIso, displayName } = require('./util');

// Append-only, hash-chained audit trail. The database itself refuses UPDATE/DELETE
// on audit_log (see triggers in db.js). Each entry stores the hash of the previous
// entry, so any tampering done outside the app (e.g. editing the file directly) is detectable.
function makeAudit(db) {
  const last = db.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1');
  const ins = db.prepare(`INSERT INTO audit_log (at, actor_id, actor_name, action, entity_type, entity_id, before_json, after_json, reason, ip, prev_hash, hash)
    VALUES (@at, @actor_id, @actor_name, @action, @entity_type, @entity_id, @before_json, @after_json, @reason, @ip, @prev_hash, @hash)`);

  function entryHash(e) {
    return sha256([e.prev_hash || '', e.at, e.actor_id ?? '', e.actor_name ?? '', e.action, e.entity_type ?? '', e.entity_id ?? '',
      e.before_json ?? '', e.after_json ?? '', e.reason ?? '', e.ip ?? ''].join('|'));
  }

  const write = db.transaction((e) => {
    const prev = last.get();
    e.prev_hash = prev ? prev.hash : null;
    e.hash = entryHash(e);
    ins.run(e);
  });

  function log(req, action, { entityType = null, entityId = null, before = null, after = null, reason = null } = {}) {
    const actor = req && req.user;
    write({
      at: nowIso(),
      actor_id: actor ? actor.id : null,
      actor_name: actor ? `${displayName(actor)} [${actor.employee_number}]` : (req && req.systemActor) || 'System',
      action,
      entity_type: entityType,
      entity_id: entityId === null ? null : String(entityId),
      before_json: before === null ? null : JSON.stringify(before),
      after_json: after === null ? null : JSON.stringify(after),
      reason: reason || null,
      ip: req && req.ip ? String(req.ip) : null,
    });
  }

  function verifyChain() {
    let prev = null; let count = 0;
    for (const e of db.prepare('SELECT * FROM audit_log ORDER BY id').iterate()) {
      if ((e.prev_hash || null) !== prev || entryHash(e) !== e.hash) return { ok: false, brokenAt: e.id, count };
      prev = e.hash; count++;
    }
    return { ok: true, count };
  }

  return { log, verifyChain };
}

// Shallow diff for before/after logging
function diff(before, after, keys) {
  const b = {}; const a = {};
  for (const k of keys) {
    const bv = before ? before[k] ?? null : null;
    const av = after ? after[k] ?? null : null;
    if (String(bv) !== String(av)) { b[k] = bv; a[k] = av; }
  }
  return { before: b, after: a, changed: Object.keys(a).length > 0 };
}

module.exports = { makeAudit, diff };
