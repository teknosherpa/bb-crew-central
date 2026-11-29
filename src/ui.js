'use strict';
const { html } = require('./util');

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

module.exports = { csrfField, options, field, pill, priorityPill, statusPill, empty, avatar, confirmAttr };
