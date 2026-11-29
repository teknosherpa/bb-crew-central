'use strict';
// Loads CLEARLY LABELED demonstration accounts and announcements for testing each permission level.
// Every record created here has is_demo = 1 and "DEMO" in its name. Never run this on the live company database
// unless you intend to remove the demo accounts afterwards (deactivate them; history is preserved).
const path = require('path');
const { open } = require('../src/db');
const { makeAudit } = require('../src/audit');
const { makeAuth } = require('../src/auth');
const { makeServices } = require('../src/services');
const { nowIso } = require('../src/util');

const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const password = process.env.DEMO_PASSWORD || 'demo-password-123';
const db = open(dataDir);
const audit = makeAudit(db);
const auth = makeAuth(db);
const svc = makeServices(db, audit);
const role = (k) => db.prepare('SELECT id FROM roles WHERE key = ?').get(k).id;
const loc = (n) => db.prepare('SELECT id FROM locations WHERE name LIKE ?').get(`${n}%`).id;
const dept = (n) => db.prepare('SELECT id FROM departments WHERE name = ?').get(n).id;

const people = [
  ['DEMO Owner', 'owner@demo.crewcentral.test', 'owner', 'Owner', 'Freeland', 'Management', '2011-05-01'],
  ['DEMO Administrator', 'admin@demo.crewcentral.test', 'admin', 'Office Administrator', 'Freeland', 'Office and Administration', '2019-03-15'],
  ['DEMO Crew Lead', 'lead@demo.crewcentral.test', 'manager', 'Crew Lead', 'Oak Harbor', 'Moving Operations', '2020-12-07'],
  ['DEMO Crew Member', 'crew@demo.crewcentral.test', 'crew', 'Mover', 'Oak Harbor', 'Moving Operations', '2023-06-12'],
  ['DEMO Junk Crew Member', 'junk@demo.crewcentral.test', 'crew', 'Junk Removal Technician', 'Freeland', 'Junk Removal Operations', '2024-02-20'],
];
const ctx = { systemActor: 'Demo data loader' };
const now = nowIso();
const ids = {};
db.transaction(() => {
  for (const [name, email, r, title, l, d, hire] of people) {
    const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (existing) { ids[r] = ids[r] || existing.id; continue; }
    const id = Number(db.prepare(`INSERT INTO users (employee_number, legal_name, email, job_title, role_id, primary_location_id, primary_department_id, hire_date,
      status, password_hash, is_demo, share_anniversary, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?, 'active', ?, 1, 1, ?, ?)`)
      .run(svc.nextEmployeeNumber(), name, email, title, role(r), loc(l), dept(d), hire, auth.hashPassword(password), now, now).lastInsertRowid);
    db.prepare('INSERT INTO employee_status_history (user_id, from_status, to_status, reason, changed_by, changed_at) VALUES (?,?,?,?,?,?)').run(id, null, 'active', 'Demo account', null, now);
    db.prepare('INSERT INTO role_history (user_id, from_role_id, to_role_id, reason, changed_by, changed_at) VALUES (?,?,?,?,?,?)').run(id, null, role(r), 'Demo account', null, now);
    audit.log(ctx, 'employee.created', { entityType: 'user', entityId: id, after: { legal_name: name, demo: true } });
    ids[r] = ids[r] || id;
  }
})();

if (!db.prepare('SELECT 1 FROM announcements WHERE is_demo = 1').get()) {
  const mk = (title, body, category, priority, requiresAck) => {
    const id = Number(db.prepare(`INSERT INTO announcements (number, category, priority, requires_ack, audience_type, status, is_demo, created_by, created_at, updated_at)
      VALUES (?,?,?,?, 'all', 'draft', 1, ?, ?, ?)`).run(svc.nextNumber('announcements', 'ANN-'), category, priority, requiresAck, ids.owner, now, now).lastInsertRowid);
    db.prepare('INSERT INTO announcement_versions (announcement_id, version, title, body, change_note, edited_by, created_at) VALUES (?,?,?,?,?,?,?)').run(id, 1, title, body, 'Demo', ids.owner, now);
    svc.publishNow(id, ctx);
  };
  mk('Welcome to Crew Central (demo)', 'This is a demonstration announcement used to test the app. It is not a real company communication.', 'General Company News', 'Informational', 0);
  mk('Demo safety alert: test acknowledgment', 'This is a demonstration Critical Safety Alert used to test acknowledgment tracking. It is not real safety guidance.', 'Safety Alerts', 'Critical Safety Alert', 1);
}
console.log(`Demo data ready. Sign in with any of these (password: ${password}):`);
people.forEach(([n, e, r]) => console.log(`  ${r.padEnd(8)} ${e}`));
db.close();
