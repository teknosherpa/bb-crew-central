'use strict';
// Emergency recovery if every Owner is locked out of two-step sign-in (for example, the only Owner lost their phone).
// Inside Docker:  docker exec crew-central node scripts/reset-mfa.js owner@example.com
const path = require('path');
const { open } = require('../src/db');
const email = String(process.argv[2] || '').trim().toLowerCase();
if (!email) { console.error('Usage: node scripts/reset-mfa.js <email>'); process.exit(1); }
const db = open(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const u = db.prepare('SELECT id FROM users WHERE lower(email) = ?').get(email);
if (!u) { console.error('No account with that email.'); process.exit(1); }
db.prepare('UPDATE users SET mfa_enabled = 0, mfa_secret = NULL WHERE id = ?').run(u.id);
db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
db.prepare('DELETE FROM trusted_devices WHERE user_id = ?').run(u.id);
require('../src/audit').makeAudit(db).log(null, 'auth.mfa_reset', { entityType: 'user', entityId: u.id, reason: 'Reset from the server console' });
console.log('Two-step sign-in reset. Sign in with your password and set it up again.');
