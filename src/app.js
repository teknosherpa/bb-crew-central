'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const multer = require('multer');
const { open } = require('./db');
const { makeAudit } = require('./audit');
const { makeAuth } = require('./auth');
const { makeServices } = require('./services');
const { makeEmail } = require('./email');
const { checkExpirations } = require('./expirations');
const { makeFleet } = require('./fleet');
const { page } = require('./layout');
const { html, HttpError, nowIso, TZ, pacificToday } = require('./util');
const { runBackup } = require('./backup');
const mfaRequiredFor = (u) => !!u && !!u.role && (u.role.key === 'owner' || u.role.key === 'admin');

const ALLOWED_UPLOADS = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'image/heic': '.heic',
  'application/pdf': '.pdf', 'video/mp4': '.mp4', 'video/quicktime': '.mov',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/msword': '.doc', 'application/vnd.ms-excel': '.xls', 'text/plain': '.txt',
};

function createApp({ dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data') } = {}) {
  const db = open(dataDir);
  const audit = makeAudit(db);
  const auth = makeAuth(db);
  const email = makeEmail(db);
  const svc = makeServices(db, audit, email);
  const push = require('./push').makePush(db); svc.setPush(push);
  const uploadDir = path.join(dataDir, 'uploads');

  const app = express();
  app.disable('x-powered-by');
  app.get('/healthz', (req, res) => { try { db.prepare('SELECT 1').get(); res.type('text').send('ok'); } catch { res.status(500).type('text').send('database unavailable'); } });
  if (process.env.TRUST_PROXY) app.set('trust proxy', 1);
  Object.assign(app.locals, { db, audit, auth, svc, email, push, fleet: makeFleet(db, audit), dataDir, uploadDir, settings: svc.settings, unreadCount: svc.unreadCount, hasDemoData: svc.hasDemoData });

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'geolocation=(), camera=(self), microphone=()',
    });
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });
  app.use(express.static(path.join(__dirname, '..', 'public'), { maxAge: '1h', index: false }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));
  app.use(cookieParser());
  app.use(auth.sessionMiddleware);
  app.use((req, res, next) => { require('./util').setShowEmpNo(svc.settings().show_employee_numbers !== '0'); next(); });

  // Multipart uploads: parse before CSRF check so the token field is available.
  const upload = multer({
    storage: multer.diskStorage({
      destination: uploadDir,
      filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex') + (ALLOWED_UPLOADS[file.mimetype] || '')),
    }),
    limits: { fileSize: 50 * 1024 * 1024, files: 10 },
    fileFilter: (req, file, cb) => cb(null, !!ALLOWED_UPLOADS[file.mimetype] && /^(files|file_f\d{1,4})$/.test(file.fieldname)),
  });
  app.use((req, res, next) => {
    if (req.method === 'POST' && req.is('multipart/form-data')) {
      if (!req.user) return next(new HttpError(401, 'Please sign in.'));
      return upload.any()(req, res, (err) => next(err && new HttpError(400, err.message)));
    }
    next();
  });
  app.use(auth.sameOrigin);
  app.use(auth.csrfCheck);

  // Flash messages (small, non-sensitive, escaped on output)
  app.use((req, res, next) => {
    let pending = [];
    try { pending = req.cookies.cc_flash ? JSON.parse(req.cookies.cc_flash) : []; } catch { pending = []; }
    res.flash = (type, msg) => {
      pending.push({ type, msg });
      res.cookie('cc_flash', JSON.stringify(pending).slice(0, 3000), { httpOnly: true, sameSite: 'lax', path: '/' });
    };
    req.flash = () => { const out = pending; pending = []; res.clearCookie('cc_flash', { path: '/' }); return out; };
    res.page = (opts) => res.send(String(page(req, opts)));
    next();
  });

  // Store uploaded files with checksums. Returns file ids.
  app.locals.saveUploads = (req, purpose, entityType, entityId) => {
    const ins = db.prepare(`INSERT INTO files (stored_name, original_name, mime, size, sha256, purpose, entity_type, entity_id, uploaded_by, uploaded_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`);
    return (req.files || []).map((f) => {
      const sum = crypto.createHash('sha256').update(fs.readFileSync(f.path)).digest('hex');
      const id = ins.run(f.filename, f.originalname.slice(0, 200), f.mimetype, f.size, sum, purpose, entityType, entityId, req.user.id, nowIso()).lastInsertRowid;
      audit.log(req, 'file.uploaded', { entityType: 'file', entityId: id, after: { name: f.originalname, purpose, entityType, entityId, sha256: sum } });
      return Number(id);
    });
  };

  // Owners and Admins must turn on two-step sign-in before using the app (Kris, 2026-12-04). Demo accounts are exempt.
  app.use((req, res, next) => {
    const u = req.user;
    if (!u || u.mfa_enabled || u.is_demo || !mfaRequiredFor(u) || svc.settings().require_mfa_admins === '0') return next();
    const p = req.path;
    if (p === '/profile' || p.startsWith('/profile/mfa') || p === '/logout' || p.startsWith('/emergency') || p === '/sw.js' || p === '/manifest.webmanifest') return next();
    if (req.method !== 'GET') return next(new HttpError(403, 'Turn on two-step sign-in under My Profile first.'));
    res.flash('error', 'Owners and Admins must turn on two-step sign-in before using Crew Central. It takes about two minutes: follow the steps under Two-Step Sign-In below.');
    res.redirect('/profile#two-step');
  });
  app.use(require('./pretrip').guard); // a pre-trip that was started has to be finished first
  app.use(require('./routes/auth'));
  app.use(require('./routes/files'));
  app.use(require('./routes/home'));
  app.use(require('./routes/announcements'));
  app.use(require('./routes/employees'));
  app.use(require('./routes/admin'));
  app.use(require('./routes/reports'));
  app.use(require('./routes/documents'));
  app.use(require('./routes/forms'));
  app.use(require('./routes/requests'));
  app.use(require('./routes/fleet'));
  app.use(require('./routes/inspections'));
  app.use(require('./routes/equipment'));
  app.use(require('./routes/maintenance'));
  app.use(require('./routes/timeoff'));
  app.use(require('./routes/jobs'));
  app.use(require('./routes/incidents'));
  app.use(require('./routes/scope'));
  app.use(require('./routes/training'));
  app.use(require('./routes/messages'));
  app.use(require('./routes/rewards'));
  app.use(require('./routes/compliance'));
  app.use(require('./routes/roadtest'));
  app.use(require('./routes/drivers'));
  app.use(require('./routes/driving'));
  app.use(require('./routes/tasks'));
  app.use(require('./routes/games'));
  app.use(require('./routes/checkers'));
  app.use(require('./routes/truckhop'));
  app.use(require('./routes/truckload'));
  app.use(require('./routes/audits'));
  app.use(require('./routes/feedback'));
  app.use(require('./routes/emergency'));
  app.use(require('./routes/discipline'));
  app.use(require('./routes/workday'));
  app.use(require('./routes/launch'));
  app.use(require('./routes/integrations'));

  app.use((req, res, next) => next(new HttpError(404, 'That page does not exist.')));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status || 500;
    if (status >= 500) console.error(err);
    if (status === 403 && req.user) {
      try { audit.log(req, 'access.denied', { entityType: 'route', entityId: `${req.method} ${req.originalUrl}`.slice(0, 200) }); } catch { /* never mask the original error */ }
    }
    res.status(status);
    if (req.get('accept') && req.get('accept').includes('application/json')) return res.json({ error: err.message });
    // Return to the page the person came from; with no earlier page (for example a link opened from a text) offer Home.
    let back = null;
    try { const u = new URL(req.get('referer')); if (u.host === req.get('host') && (req.method !== 'GET' || u.pathname + u.search !== req.originalUrl)) back = u.pathname + u.search; } catch { /* no referer */ }
    const message = status >= 500 ? 'Something went wrong on our end. Nothing was saved from this last step. Please try again.' : err.message;
    res.send(String(page(req, { title: 'Problem', body: html`<section class="card narrow"><h1>${status === 403 ? 'Not allowed' : status === 404 ? 'Not found' : 'Something went wrong'}</h1><p>${message}</p>${status === 404 && req.user && req.app.locals.settings().games_enabled !== '0' ? html`<p class="egg-hint">Looking for something hidden? It isn't here, but the logo might know.</p>` : ''}<p>${back ? html`<a class="btn btn-primary" href="${back}" data-go-back="${message}" data-status="${status}">${status === 400 ? 'Go back and fix it' : 'Go back'}</a>` : html`<a class="btn" href="/">Back to home</a>`}</p></section>` })));
  });

  // Every minute: publish scheduled announcements and send queued email.
  // Every hour: expiration and renewal reminders.
  let tick = 0;
  const timer = setInterval(() => {
    try { svc.publishDue(); } catch (e) { console.error('publishDue failed', e); }
    email.processOutbox().catch((e) => console.error('email outbox failed', e));
    if (tick++ % 60 === 0) { try { checkExpirations(app.locals); } catch (e) { console.error('expiration check failed', e); } }
  }, 60 * 1000);
  timer.unref();

  // SmartMoving read-only sync: hourly from 6 AM to 8 PM Pacific while the connection is on and automatic sync is enabled.
  let lastSmHour = null;
  const smTimer = setInterval(() => {
    try {
      const I = require('./integrations'); const SM = require('./smartmoving');
      if (!I.isActive(db, 'smartmoving') || !SM.hasKey() || svc.settings().sm_auto_sync !== '1') return;
      const local = require('./util').utcToPacificLocal(new Date().toISOString());
      const hour = Number(local.slice(11, 13)); const key = local.slice(0, 13);
      if (hour < 6 || hour > 20 || lastSmHour === key) return;
      lastSmHour = key;
      SM.runSync(app.locals, { reason: 'automatic hourly sync' }).catch((e) => console.error('SmartMoving sync failed', e));
    } catch (e) { console.error('SmartMoving scheduler failed', e); }
  }, 5 * 60 * 1000);
  smTimer.unref();

  // Automatic nightly backup (Pacific time). BACKUP_HOUR=off disables it.
  const backupDir = process.env.BACKUP_DIR || path.join(dataDir, 'backups');
  const backupHour = process.env.BACKUP_HOUR === 'off' ? null : Number(process.env.BACKUP_HOUR ?? 2);
  app.locals.backupDir = backupDir;
  app.locals.backupHour = backupHour;
  let lastBackupDay = null;
  const backupTimer = setInterval(async () => {
    if (backupHour === null) return;
    const now = new Date();
    const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }).format(now));
    const day = pacificToday(now);
    if (hour !== backupHour || lastBackupDay === day) return;
    lastBackupDay = day;
    try {
      const r = await runBackup({ dataDir, backupDir, keep: Number(process.env.BACKUP_KEEP) || 30 });
      audit.log({ systemActor: 'System (nightly backup)' }, 'backup.completed', { entityType: 'backup', entityId: path.basename(r.dest), after: { integrity: r.integrity } });
    } catch (e) {
      console.error('Nightly backup failed', e);
      audit.log({ systemActor: 'System (nightly backup)' }, 'backup.failed', { reason: String(e.message).slice(0, 300) });
      svc.notify(svc.usersWithPermission('data.export'), { kind: 'backup', title: 'Nightly backup FAILED', body: 'Check the server storage. See Company Settings → Backups.', link: '/admin/settings', priority: 'urgent' });
    }
  }, 10 * 60 * 1000);
  backupTimer.unref();
  try { require('./routes/inspections').repairEditedMileage(app.locals); } catch (e) { console.error('inspection mileage repair failed', e); }
  try { require('./training').backfillTrainingRewards(app.locals); } catch (e) { console.error('training rewards catch-up failed', e); }
  app.locals.close = () => { clearInterval(timer); clearInterval(smTimer); clearInterval(backupTimer); db.close(); };
  return app;
}

module.exports = { mfaRequiredFor, createApp, ALLOWED_UPLOADS };
