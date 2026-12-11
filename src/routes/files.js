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
    // Vehicle documents (insurance, registration…): current version, read only, for managers, leads and drivers.
    if (d.vehicle_id && d.status === 'active' && require('../fleet').canViewVehicleDocs(db, u)) {
      const curV = db.prepare('SELECT file_id FROM document_versions WHERE document_id = ? AND version = ?').get(d.id, d.current_version);
      if (curV && curV.file_id === f.id) return true;
    }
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
  // Fleet: fleet viewers in scope; drivers see their own inspection/checklist photos; requesters see their own maintenance request files.
  const { fleet } = req.app.locals;
  const fleetView = (locId) => (u.permissions.has('fleet.view') || u.permissions.has('fleet.manage') || u.permissions.has('maintenance.manage')) && fleet.inScope(u, locId);
  const vLoc = (vid) => (db.prepare('SELECT location_id FROM vehicles WHERE id = ?').get(vid) || {}).location_id;
  if (f.purpose === 'vehicle_photo') return true; // shown to drivers on the vehicle page
  if (f.purpose === 'vehicle_expense') return (u.permissions.has('fleet.manage') || u.permissions.has('maintenance.manage')) && fleet.inScope(u, vLoc(f.entity_id));
  if (f.purpose === 'inspection_photo') {
    const i = db.prepare('SELECT user_id, vehicle_id FROM inspections WHERE id = ?').get(f.entity_id);
    return !!i && (i.user_id === u.id || fleetView(vLoc(i.vehicle_id)));
  }
  if (f.purpose === 'equipment_photo') {
    const c = db.prepare('SELECT user_id, vehicle_id FROM equipment_checks WHERE id = ?').get(f.entity_id);
    return !!c && (c.user_id === u.id || fleetView(vLoc(c.vehicle_id)));
  }
  if (/^maintenance_(photo|estimate|invoice|tech)$/.test(f.purpose)) {
    if (f.entity_type === 'maintenance_record') {
      const rec = db.prepare('SELECT vehicle_id FROM maintenance_records WHERE id = ?').get(f.entity_id);
      return !!rec && fleetView(vLoc(rec.vehicle_id));
    }
    const m = db.prepare('SELECT submitted_by, vehicle_id, location_id FROM maintenance_requests WHERE id = ?').get(f.entity_id);
    if (!m) return false;
    if (u.permissions.has('maintenance.manage') || fleetView(m.vehicle_id ? vLoc(m.vehicle_id) : m.location_id)) return true;
    return m.submitted_by === u.id && f.purpose === 'maintenance_photo';
  }
  // Phase 4: job documents, incident files and scope change files follow the visibility of their record.
  const fake = { user: u, app: req.app, query: {} };
  if (f.purpose === 'job_document' || f.purpose === 'duty_record') {
    const j = db.prepare('SELECT * FROM jobs WHERE id = ?').get(f.entity_id);
    return !!j && require('./jobs').manages(fake, j);
  }
  if (f.purpose === 'incident_photo' || f.purpose === 'incident_doc') {
    const i = db.prepare('SELECT * FROM incidents WHERE id = ?').get(f.entity_id);
    if (!i) return false;
    return require('./incidents').canManage(fake, i) || (i.user_id === u.id && f.uploaded_by === u.id);
  }
  if (f.purpose === 'scope_photo' || f.purpose === 'scope_document') {
    try { require('./scope').load(fake, f.entity_id); } catch { return false; }
    return f.purpose === 'scope_photo' || require('./scope').canManage(fake, require('./scope').load(fake, f.entity_id));
  }
  // Phase 5
  if (f.purpose === 'course_material') {
    if (u.permissions.has('training.manage')) return true;
    return !!db.prepare("SELECT 1 FROM course_versions v JOIN courses c ON c.id = v.course_id AND c.status <> 'draft' WHERE v.course_id = ? AND EXISTS (SELECT 1 FROM json_each(v.files_json) j WHERE j.value = ?)").get(f.entity_id, f.id);
  }
  if (f.purpose === 'certification') {
    const c = db.prepare('SELECT user_id FROM certifications WHERE id = ?').get(f.entity_id);
    return !!c && (c.user_id === u.id || (u.permissions.has('training.manage') && require('../ops').employeeInScope(db, u, c.user_id)));
  }
  if (f.purpose === 'message_attachment') {
    const m = db.prepare('SELECT x.channel_id, c.kind FROM messages x JOIN channels c ON c.id = x.channel_id WHERE x.id = ?').get(f.entity_id);
    if (!m) return false;
    if (db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ? AND removed_at IS NULL').get(m.channel_id, u.id)) return true;
    return (u.permissions.has('messages.manage') && m.kind !== 'direct') || u.permissions.has('messages.export');
  }
  if (f.purpose === 'dq_record') return u.permissions.has('drivers.view') || u.permissions.has('drivers.manage') || !!db.prepare("SELECT 1 FROM dq_records r JOIN dq_item_types t ON t.id = r.item_type_id WHERE r.id = ? AND r.user_id = ? AND t.name = 'Road test or driving evaluation' AND r.reference = 'Certificate of Driver''s Road Test'").get(f.entity_id, u.id);
  if (f.purpose === 'corrective_evidence') return u.permissions.has('compliance.view') || u.permissions.has('compliance.manage');
  if (f.purpose === 'audit_case_doc' || f.purpose === 'audit_package') return u.permissions.has('audits.manage');
  if (f.purpose === 'feedback_attachment') {
    const it = db.prepare('SELECT * FROM feedback_items WHERE id = ?').get(f.entity_id);
    return !!it && ((it.submitter_id === u.id && it.privacy !== 'anonymous') || require('./feedback').canSeeItem(req, it));
  }
  if (f.purpose === 'discipline_doc') {
    const d = db.prepare('SELECT user_id, status, issued_at FROM disciplinary_actions WHERE id = ?').get(f.entity_id);
    return !!d && (u.permissions.has('discipline.manage') || (d.user_id === u.id && !!d.issued_at));
  }
  if (f.purpose === 'reward_photo') return true;
  if (f.purpose === 'recognition_doc') {
    const rc = db.prepare('SELECT user_id FROM recognitions WHERE id = ?').get(f.entity_id);
    return !!rc && (rc.user_id === u.id || u.permissions.has('rewards.manage'));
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
