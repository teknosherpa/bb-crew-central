'use strict';
const { html } = require('./util');
const { empNo } = require('./util');

const csrfField = (req) => html`<input type="hidden" name="_csrf" value="${req.session ? req.session.csrf : ''}">`;

function options(list, selected, { blank = null } = {}) {
  const sel = new Set([].concat(selected ?? []).map(String));
  return html`${blank !== null ? html`<option value="">${blank}</option>` : ''}${list.map((o) => {
    const [v, l] = Array.isArray(o) ? o : [o, o];
    return html`<option value="${v}" ${sel.has(String(v)) ? 'selected' : ''}>${l}</option>`;
  })}`;
}

function field(label, input, hint = '') {
  return html`<label class="field"><span class="lbl">${label}</span>${input}${hint ? html`<small class="hint">${hint}</small>` : ''}</label>`;
}

const pill = (text, kind = '') => html`<span class="pill ${kind}">${text}</span>`;

function priorityPill(p) {
  const k = { 'Critical Safety Alert': 'critical', Urgent: 'urgent', Important: 'important', Informational: 'info' }[p] || '';
  return pill(p, k);
}
function statusPill(s) {
  const map = { active: ['Active', 'ok'], invited: ['Invited', 'info'], suspended: ['Suspended', 'urgent'], deactivated: ['Former employee', 'muted'],
    draft: ['Draft', 'muted'], scheduled: ['Scheduled', 'info'], published: ['Published', 'ok'], archived: ['Archived', 'muted'],
    pending: ['Pending', 'important'], approved: ['Approved', 'ok'], denied: ['Denied', 'muted'],
    Acknowledged: ['Acknowledged', 'ok'], Outstanding: ['Outstanding', 'important'], Overdue: ['Overdue', 'critical'] };
  const [t, k] = map[s] || [s, s && s.startsWith('Re-ack') ? 'important' : ''];
  return pill(t, k);
}

function empty(msg) { return html`<p class="empty">${msg}</p>`; }

function avatar(u, size = 40, req) {
  const initials = String(u.preferred_name || u.legal_name || '?').split(/\s+/).map((s) => s[0]).slice(0, 2).join('').toUpperCase();
  if (u.photo_file_id) return html`<img class="avatar" style="width:${size}px;height:${size}px" src="/files/${u.photo_file_id}" alt="">`;
  return html`<span class="avatar avatar-i" style="width:${size}px;height:${size}px;font-size:${Math.round(size / 2.6)}px">${initials}</span>`;
}

function confirmAttr(msg) { return html`data-confirm="${msg}"`; }

// Shared "who should receive this" picker (announcements, documents, forms)
function audienceFields(req, { type = 'all', selected = [], allowNone = false, noneLabel = 'Nobody yet (management only)' } = {}) {
  const { db } = req.app.locals;
  const { displayName } = require('./util');
  const locs = db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all();
  const depts = db.prepare("SELECT id, name FROM departments WHERE status = 'active' ORDER BY name").all();
  const users = db.prepare("SELECT id, legal_name, preferred_name, employee_number FROM users WHERE status IN ('active','invited') ORDER BY legal_name").all();
  const sel = (k) => selected.filter((x) => x.kind === k).map((x) => x.ref_id);
  const choices = [...(allowNone ? [['none', noneLabel]] : []), ['all', 'Everyone'], ['locations', 'Specific locations'], ['departments', 'Specific departments'], ['users', 'Selected employees']];
  return html`<div class="radio-row" data-audience>
      ${choices.map(([v, l]) => html`<label class="check"><input type="radio" name="audience_type" value="${v}" ${type === v ? 'checked' : ''}> ${l}</label>`)}
    </div>
    <div class="aud-pick" data-for="locations">${field('Locations', html`<select name="locations" multiple size="3">${options(locs.map((l) => [l.id, l.name]), sel('location'))}</select>`)}</div>
    <div class="aud-pick" data-for="departments">${field('Departments', html`<select name="departments" multiple size="6">${options(depts.map((d) => [d.id, d.name]), sel('department'))}</select>`)}</div>
    <div class="aud-pick" data-for="users">${field('Employees', html`<select name="users" multiple size="8">${options(users.map((u) => [u.id, `${displayName(u)}${empNo(u.employee_number, ' (', ')')}`]), sel('user'))}</select>`, 'Hold Ctrl (Windows) or ⌘ (Mac) to choose several.')}</div>`;
}
function readAudience(body, { allowNone = false } = {}) {
  const { toArray } = require('./util');
  const allowed = ['all', 'locations', 'departments', 'users', ...(allowNone ? ['none'] : [])];
  const type = allowed.includes(body.audience_type) ? body.audience_type : (allowNone ? 'none' : 'all');
  const refs = ({ locations: toArray(body.locations), departments: toArray(body.departments), users: toArray(body.users) }[type] || []).map(Number).filter(Boolean);
  return { type, refs };
}

// Archived items are kept out of the main list, in a section that starts closed and opens on tap.
// Only Owners and Administrators see archived items.
const seesArchived = (req) => !!req.user && (req.user.isOwner || (req.user.role && req.user.role.key === 'admin'));
function archivedSection(req, n, inner, label = 'Archived') {
  if (!n || !seesArchived(req)) return '';
  return html`<details class="cat-group archived-group"><summary>${label} <span class="cat-count">${n}</span></summary><div class="cat-body">${inner}</div></details>`;
}

module.exports = { archivedSection, seesArchived, audienceFields, readAudience, csrfField, options, field, pill, priorityPill, statusPill, empty, avatar, confirmAttr };
