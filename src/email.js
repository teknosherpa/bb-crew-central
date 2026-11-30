'use strict';
// Email delivery through the company's own email account (SMTP).
// Credentials come only from environment variables (set in the Unraid container settings),
// so they are never stored in the database, shown on screen, or included in exports.
const nodemailer = require('nodemailer');
const { nowIso, TZ, pacificLocalToUtc, pacificToday } = require('./util');

function smtpConfig(env = process.env) {
  if (!env.SMTP_HOST || !env.SMTP_FROM) return null;
  const port = Number(env.SMTP_PORT) || 587;
  return {
    host: env.SMTP_HOST, port, secure: env.SMTP_SECURE ? env.SMTP_SECURE === 'true' : port === 465,
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS || '' } : undefined,
    from: env.SMTP_FROM,
  };
}

function makeEmail(db, { transport = null } = {}) {
  const cfg = smtpConfig();
  const tx = transport || (cfg ? nodemailer.createTransport({ host: cfg.host, port: cfg.port, secure: cfg.secure, auth: cfg.auth }) : null);
  const from = cfg ? cfg.from : 'Crew Central <crew-central@localhost>';
  const configured = () => !!tx;

  function settings() { const o = {}; for (const r of db.prepare('SELECT key, value FROM settings').all()) o[r.key] = r.value; return o; }

  // Non-urgent email waits until quiet hours end (Pacific).
  function sendAfter(priority) {
    const s = settings();
    const start = Number(s.quiet_hours_start); const end = Number(s.quiet_hours_end);
    if (priority === 'urgent' || !Number.isFinite(start) || !Number.isFinite(end) || start === end) return nowIso();
    const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }).format(new Date()));
    const inQuiet = start > end ? (hour >= start || hour < end) : (hour >= start && hour < end);
    if (!inQuiet) return nowIso();
    let day = pacificToday();
    if (start > end && hour >= start) day = pacificToday(new Date(Date.now() + 12 * 36e5));
    return pacificLocalToUtc(`${day}T${String(end).padStart(2, '0')}:00`);
  }

  const ins = db.prepare(`INSERT INTO email_outbox (notification_id, user_id, to_address, subject, body, priority, send_after, created_at)
    VALUES (?,?,?,?,?,?,?,?)`);
  function enqueue({ notificationId = null, userId = null, to, subject, body, priority = 'normal' }) {
    if (!to) return;
    ins.run(notificationId, userId, to, subject.slice(0, 200), body, priority, sendAfter(priority), nowIso());
  }

  let running = false;
  async function processOutbox() {
    if (running || !tx) return 0;
    running = true; let sent = 0;
    try {
      const due = db.prepare("SELECT * FROM email_outbox WHERE status = 'queued' AND send_after <= ? ORDER BY priority = 'urgent' DESC, id LIMIT 25").all(nowIso());
      for (const m of due) {
        try {
          await tx.sendMail({ from, to: m.to_address, subject: m.subject, text: m.body });
          db.prepare("UPDATE email_outbox SET status = 'sent', sent_at = ?, attempts = attempts + 1 WHERE id = ?").run(nowIso(), m.id);
          sent++;
        } catch (e) {
          const attempts = m.attempts + 1;
          const retryAt = new Date(Date.now() + Math.min(60, 2 ** attempts) * 60000).toISOString();
          db.prepare('UPDATE email_outbox SET attempts = ?, last_error = ?, status = ?, send_after = ? WHERE id = ?')
            .run(attempts, String(e.message).slice(0, 300), attempts >= 6 ? 'failed' : 'queued', retryAt, m.id);
        }
      }
    } finally { running = false; }
    return sent;
  }

  async function sendNow({ to, subject, body }) {
    if (!tx) throw new Error('Email is not set up.');
    await tx.sendMail({ from, to, subject, text: body });
  }

  return { configured, enqueue, processOutbox, sendNow, describe: () => (cfg ? `${cfg.host}:${cfg.port} as ${cfg.from}` : null) };
}

module.exports = { makeEmail, smtpConfig };
