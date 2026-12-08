'use strict';
// Phone alerts (web push), Kris 2026-12-08: each notification also makes the person's phone buzz or chime, on phones
// where they turned alerts on (My Profile). The signing keys are made once and kept in the database (so backups keep
// them); the private key never leaves the server. Message text is encrypted end to end on its way to the phone.
const webpush = require('web-push');
const { nowIso } = require('./util');

function makePush(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS push_keys (id INTEGER PRIMARY KEY CHECK (id = 1), public_key TEXT NOT NULL, private_key TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS push_subscriptions (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL, auth TEXT NOT NULL, device TEXT, created_at TEXT NOT NULL, last_ok_at TEXT, last_error TEXT);
    CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);`);
  let keys = db.prepare('SELECT public_key, private_key FROM push_keys WHERE id = 1').get();
  if (!keys) {
    const k = webpush.generateVAPIDKeys();
    db.prepare('INSERT OR IGNORE INTO push_keys (id, public_key, private_key, created_at) VALUES (1, ?, ?, ?)').run(k.publicKey, k.privateKey, nowIso());
    keys = db.prepare('SELECT public_key, private_key FROM push_keys WHERE id = 1').get();
  }
  const subject = () => {
    const url = (process.env.APP_URL || (db.prepare("SELECT value FROM settings WHERE key = 'app_url'").get() || {}).value || '').replace(/\/$/, '');
    return /^https:\/\//.test(url) ? url : 'mailto:crew-central@example.com';
  };
  const api = {
    publicKey: keys.public_key,
    // Replaced in tests so nothing leaves the machine.
    sender: (sub, payload, opts) => webpush.sendNotification(sub, payload, opts),
    subscribe(userId, { endpoint, p256dh, auth, device }) {
      if (!/^https:\/\/[^\s]{10,2000}$/.test(endpoint || '') || !/^[\w-]{20,200}$/.test(p256dh || '') || !/^[\w-]{8,100}$/.test(auth || '')) return false;
      db.prepare(`INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, device, created_at) VALUES (?,?,?,?,?,?)
        ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, device = excluded.device, last_error = NULL`)
        .run(userId, endpoint, p256dh, auth, String(device || '').slice(0, 120) || null, nowIso());
      return true;
    },
    unsubscribe(userId, endpoint) { return db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').run(userId, endpoint || '').changes; },
    count: (userId) => db.prepare('SELECT COUNT(*) c FROM push_subscriptions WHERE user_id = ?').get(userId).c,
    // Fire and forget: a phone that is off or unreachable never holds up the app.
    send(userIds, { title, body, link, priority, tag }) {
      const subs = userIds.length ? db.prepare(`SELECT s.* FROM push_subscriptions s JOIN users u ON u.id = s.user_id AND u.status = 'active' WHERE s.user_id IN (${userIds.map(() => '?').join(',')})`).all(...userIds) : [];
      const payload = JSON.stringify({ title: String(title || 'Crew Central').slice(0, 120), body: body ? String(body).slice(0, 240) : '', link: link || '/', tag: tag || null, urgent: priority === 'urgent' });
      return Promise.all(subs.map((s) => Promise.resolve()
        .then(() => api.sender({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 24 * 3600, urgency: priority === 'urgent' ? 'high' : 'normal', vapidDetails: { subject: subject(), publicKey: keys.public_key, privateKey: keys.private_key } }))
        .then(() => db.prepare('UPDATE push_subscriptions SET last_ok_at = ?, last_error = NULL WHERE id = ?').run(nowIso(), s.id))
        .catch((e) => {
          // 404/410: the phone turned alerts off or the app was removed. Forget it.
          if (e && (e.statusCode === 404 || e.statusCode === 410)) db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(s.id);
          else db.prepare('UPDATE push_subscriptions SET last_error = ? WHERE id = ?').run(String((e && (e.statusCode || e.message)) || 'error').slice(0, 200), s.id);
        })));
    },
  };
  return api;
}
module.exports = { makePush };
