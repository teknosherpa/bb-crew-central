'use strict';
const express = require('express');
const path = require('path');
const { HttpError } = require('../util');

const r = express.Router();

// Files are stored privately (random names, outside the public folder). Every request is authorized here.
function canSee(req, f) {
  const { db } = req.app.locals;
  const u = req.user;
  if (f.purpose === 'logo') return true;
  if (!u) return false;
  if (f.purpose === 'profile_photo') return true; // directory photos are approved information
  if (f.purpose === 'announcement_attachment') {
    if (u.permissions.has('announcements.manage')) return true;
    const ok = db.prepare(`SELECT 1 FROM announcement_recipients rc JOIN announcements a ON a.id = rc.announcement_id
      WHERE rc.announcement_id = ? AND rc.user_id = ? AND a.status IN ('published','archived')`).get(f.entity_id, u.id);
    return !!ok;
  }
  if (f.purpose === 'document_version') {
    const docs = require('./documents');
    const d = db.prepare('SELECT * FROM documents WHERE id = ?').get(f.entity_id);
    if (!d) return false;
    if (docs.canManageDoc(u, d)) return true;
    // Recipients see the current version of an active document only.
    const cur = db.prepare('SELECT file_id FROM document_versions WHERE document_id = ? AND version = ?').get(d.id, d.current_version);
    return d.status === 'active' && cur && cur.file_id === f.id && docs.isRecipient(db, d.id, u.id);
  }
  if (f.purpose === 'form_upload') {
    const s = db.prepare('SELECT * FROM form_submissions WHERE id = ?').get(f.entity_id);
    if (!s) return false;
    if (s.user_id === u.id || u.permissions.has('forms.manage')) return true;
    const rq = s.request_id && db.prepare('SELECT * FROM requests WHERE id = ?').get(s.request_id);
    return !!rq && require('./requests').canSeeRequest(req, rq);
  }
  return false;
}

function send(req, res, f, download) {
  const full = path.join(req.app.locals.uploadDir, path.basename(f.stored_name));
  res.set('Cache-Control', 'private, max-age=300');
  res.set('X-Content-Type-Options', 'nosniff');
  const inlineOk = /^(image\/(jpeg|png|webp|gif)|application\/pdf|video\/(mp4|quicktime))$/.test(f.mime);
  res.type(f.mime);
  res.attachment(f.original_name);
  if (!download && inlineOk) res.set('Content-Disposition', `inline; filename="${encodeURIComponent(f.original_name)}"`);
  res.sendFile(full, (err) => { if (err && !res.headersSent) res.status(404).end(); });
}

r.get('/files/:id', (req, res, next) => {
  const { db } = req.app.locals;
  const f = db.prepare('SELECT * FROM files WHERE id = ?').get(Number(req.params.id));
  if (!f) return next(new HttpError(404, 'File not found.'));
  if (!req.user && f.purpose !== 'logo') return next(new HttpError(401, 'Please sign in.'));
  if (!canSee(req, f)) return next(new HttpError(403, 'You do not have access to this file.'));
  send(req, res, f, req.query.download === '1');
});

r.get('/branding/logo', (req, res, next) => {
  const { db, settings } = req.app.locals;
  const id = settings().logo_file_id;
  const f = id && db.prepare("SELECT * FROM files WHERE id = ? AND purpose = 'logo'").get(Number(id));
  if (!f) return next(new HttpError(404, 'No logo uploaded.'));
  send(req, res, f, false);
});

module.exports = r;
