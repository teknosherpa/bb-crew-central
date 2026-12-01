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


// Setup check shown in Company Settings. It reports which settings are present and spots common mistakes, but never
// shows a password and never shows any value except the server name and port.
const SMTP_KEYS = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM', 'APP_URL'];
function setupCheck(env = process.env) {
  const v = (k) => (env[k] === undefined ? undefined : String(env[k]));
  const rows = []; const problems = [];
  const addr = (x) => { const m = String(x || '').match(/<\s*([^>]+?)\s*>/); return (m ? m[1] : String(x || '')).trim().toLowerCase(); };
  for (const k of SMTP_KEYS) rows.push([k, v(k) !== undefined && v(k).trim() !== '']);
  // Settings with a name that is close to the right one, for example SMPT_PASS or smtp_host.
  const near = Object.keys(env).filter((k) => !SMTP_KEYS.includes(k) && /^\s*(smtp|smpt|stmp|mstp|app)[_\s-]?(host|port|user|pass|password|from|url|secure)\s*$/i.test(k));
  near.forEach((k) => {
    const fix = SMTP_KEYS.find((x) => x.split('_')[1] === k.trim().toUpperCase().replace(/^[A-Z]+[_\s-]?/, '').replace('PASSWORD', 'PASS')) || 'the name in the guide';
    problems.push(`A setting is named "${k.trim()}". It should be ${fix} (all capital letters, spelled S-M-T-P). Edit it in Unraid and change the Key.`);
  });
  // A value typed into Unraid's Key box becomes the setting's name, for example a setting named "587" or "crew@...".
  const wrongKey = Object.keys(env).filter((k) => /@|^\s*https?:\/\/|^\s*\d+\s*$|^\s*crew central\b/i.test(k));
  if (wrongKey.length) problems.push(`${wrongKey.length} setting${wrongKey.length === 1 ? ' has' : 's have'} a value (like a web address, email address or port number) in Unraid's Key box. In Unraid, click Edit next to each one: Key must be the setting name (for example SMTP_PORT) and the value goes in Value. Under each box, the orange "Container Variable:" line shows its Key.`);
  for (const k of SMTP_KEYS) if (v(k) !== undefined && v(k) !== v(k).trim()) problems.push(`${k} has a space at the start or end. Remove it in Unraid.`);
  if (v('SMTP_PASS') && /\s/.test(v('SMTP_PASS').trim())) problems.push('SMTP_PASS contains spaces. A Google app password is 16 letters with no spaces.');
  if (v('SMTP_PASS') && /gmail|google/i.test(v('SMTP_HOST') || '') && v('SMTP_PASS').replace(/\s/g, '').length !== 16) problems.push('SMTP_PASS is not 16 letters long. For Google, it must be the 16-letter app password, not your normal password.');
  if (v('SMTP_HOST') && !/^[a-z0-9.-]+$/i.test(v('SMTP_HOST').trim())) problems.push('SMTP_HOST should be just the server name, for example smtp.gmail.com, with no "https://" or spaces.');
  if (v('SMTP_PORT') && !/^\d+$/.test(v('SMTP_PORT').trim())) problems.push('SMTP_PORT should be a number, usually 587.');
  if (v('SMTP_USER') && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v('SMTP_USER').trim())) problems.push('SMTP_USER should be the full email address, for example crew@yourdomain.com.');
  if (v('SMTP_USER') && !v('SMTP_PASS')) problems.push('SMTP_USER is set but SMTP_PASS is missing.');
  if (v('SMTP_FROM') && v('SMTP_USER') && addr(v('SMTP_FROM')) !== v('SMTP_USER').trim().toLowerCase()) problems.push('SMTP_FROM uses a different address than SMTP_USER. Google only sends from the signed-in mailbox (or an alias set up for it).');
  if (v('SMTP_FROM') && !/@/.test(v('SMTP_FROM'))) problems.push('SMTP_FROM should look like: Crew Central <crew@yourdomain.com>');
  if (v('APP_URL') && !/^https?:\/\//i.test(v('APP_URL').trim())) problems.push('APP_URL should start with https://');
  return { rows, problems };
}
// Turns a sending error into plain language. The original error is kept after it for reference.
function explainError(e) {
  const m = String((e && (e.response || e.message)) || e || '');
  const code = e && (e.responseCode || e.code);
  let why = '';
  if (code === 535 || /535|Username and Password not accepted|BadCredentials|Invalid login|authentication failed/i.test(m)) why = 'The mailbox rejected the sign-in. For Google, SMTP_PASS must be a 16-letter app password (no spaces) created while signed in to the same mailbox as SMTP_USER, and SMTP_USER must be that full address.';
  else if (/534|Application-specific password required|InvalidSecondFactor/i.test(m)) why = 'Google needs an app password instead of the normal password. Create one at myaccount.google.com/apppasswords and put it in SMTP_PASS.';
  else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || /ENOTFOUND|EAI_AGAIN/.test(m)) why = 'The email server name in SMTP_HOST could not be found. Check the spelling (for Google: smtp.gmail.com).';
  else if (code === 'ETIMEDOUT' || code === 'ECONNREFUSED' || code === 'ESOCKET' || /ETIMEDOUT|ECONNREFUSED|timeout/i.test(m)) why = 'Could not reach the email server. Check SMTP_PORT is 587, and that your internet provider or router is not blocking outgoing email.';
  else if (/wrong version number|SSL routines|ssl3_get_record/i.test(m)) why = 'The port and security setting do not match. Use SMTP_PORT 587 and do not set SMTP_SECURE.';
  else if (/553|550|5\.7\.1|not allowed to send|sender address rejected/i.test(m)) why = 'The mailbox is not allowed to send from the SMTP_FROM address. Make SMTP_FROM use the same address as SMTP_USER.';
  return why ? `${why} (Details: ${m.slice(0, 160)})` : m.slice(0, 200);
}

module.exports = { makeEmail, smtpConfig, setupCheck, explainError };
