'use strict';
const { html, raw } = require('./util');

const ICONS = {
  gamepad: '<path d="M7 8h10a5 5 0 0 1 4.9 6l-.7 3.4a2.5 2.5 0 0 1-4.3 1.2L14.5 16h-5l-2.4 2.6a2.5 2.5 0 0 1-4.3-1.2L2.1 14A5 5 0 0 1 7 8z"/><path d="M7 11v3M5.5 12.5h3"/><circle cx="16" cy="11.5" r=".6"/><circle cx="18" cy="13.5" r=".6"/>',
  checkers: '<rect x="3" y="3" width="18" height="18" rx="1"/><path d="M3 9h18M3 15h18M9 3v18M15 3v18"/><circle cx="6" cy="6" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="18" cy="18" r="1.4"/>',
  jump: '<path d="M2 21h20"/><path d="M3 13h9v5H3zM12 15h3l3 3H12z"/><path d="M14 6c2-2 5-2 7 0M17 3v3"/>',
  trophy: '<path d="M8 4h8v5a4 4 0 0 1-8 0z"/><path d="M8 6H5a3 3 0 0 0 3 4M16 6h3a3 3 0 0 1-3 4M12 13v4M8 21h8M9 17h6"/>',
  wheel: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/><path d="M3.5 10.5l6.1 1M14.4 11.5l6.1-1M12 14.5V21"/>',
  home: '<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  megaphone: '<path d="M3 10v4a1 1 0 0 0 1 1h3l5 4V5L7 9H4a1 1 0 0 0-1 1z"/><path d="M16 8a5 5 0 0 1 0 8"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6.5 6.5 0 0 1 3.5 6"/>',
  medkit: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M12 10.5v6M9 13.5h6"/>',
  bandage: '<circle cx="12" cy="7" r="3"/><path d="M6 21v-2a6 6 0 0 1 12 0v2"/><path d="M17 4h4M19 2v4"/>',
  crash: '<path d="M5 17h-1a1 1 0 0 1-1-1v-4l2-5h9l3 5h2a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-1"/><circle cx="7.5" cy="17.5" r="2"/><circle cx="16.5" cy="17.5" r="2"/><path d="M19 3l-2 3M22 6l-3 1M15 2l.5 3"/>',
  breakdown: '<path d="M5 17h-1a1 1 0 0 1-1-1v-4l2-5h9l3 5h2a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-1"/><circle cx="7.5" cy="17.5" r="2"/><circle cx="16.5" cy="17.5" r="2"/><path d="M9.5 10h3"/>',
  flame: '<path d="M12 22c4 0 7-3 7-7 0-4-3-6-4-10-2 2-3 4-3 6-1-1-2-2-2-4-2 2-5 5-5 8 0 4 3 7 7 7z"/><path d="M12 22c-1.7 0-3-1.3-3-3 0-2 3-4 3-4s3 2 3 4c0 1.7-1.3 3-3 3z"/>',
  storm: '<path d="M7 16a4 4 0 0 1-.5-8A6 6 0 0 1 18 9a3.5 3.5 0 0 1 0 7"/><path d="M13 12l-3 5h4l-3 5"/>',
  hazmat: '<path d="M12 3l9.5 16.5h-19z"/><circle cx="12" cy="13" r="1.5"/><path d="M12 9.5v2M9 15.5l1.5-1M15 15.5l-1.5-1"/>',
  cone: '<path d="M10 3h4l5 16H5z"/><path d="M8 10h8M6.5 15h11M3 21h18"/>',
  threat: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M12 8v5M12 16.5v.01"/>',
  hand: '<path d="M8 13V5.5a1.5 1.5 0 0 1 3 0V12M11 11V4.5a1.5 1.5 0 0 1 3 0V11M14 11V5.5a1.5 1.5 0 0 1 3 0V13M17 10.5a1.5 1.5 0 0 1 3 0V15a7 7 0 0 1-7 7h-1a7 7 0 0 1-5.5-2.7L3.2 16a1.5 1.5 0 0 1 2.3-1.9L8 16"/>',
  pulse: '<path d="M20.8 6.6a5 5 0 0 0-8.8-2 5 5 0 0 0-8.8 2C2 11 12 20 12 20s3.3-3 6-6.3"/><path d="M3 12h4l2-3 3 6 2-3h7"/>',
  quake: '<path d="M2 20h20M4 20l4-8 3 5 3-9 3 7 3-3"/><path d="M8 4l1 2M16 3l-1 2"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  id: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="12" r="2.5"/><path d="M14 10h4M14 14h4"/>',
  shield: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/>',
  pin: '<path d="M12 21s-7-6.5-7-12a7 7 0 0 1 14 0c0 5.5-7 12-7 12z"/><circle cx="12" cy="9" r="2.5"/>',
  file: '<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5M9 13h6M9 17h6"/>',
  log: '<path d="M4 6h16M4 12h16M4 18h10"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.6 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.6-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  bell: '<path d="M18 16V11a6 6 0 0 0-12 0v5l-2 2h16z"/><path d="M10 21a2 2 0 0 0 4 0"/>',
  phone: '<path d="M5 3h4l2 5-2.5 1.5a11 11 0 0 0 6 6L16 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 5a2 2 0 0 1 2-2z"/>',
  alert: '<path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18v.5"/>',
  check: '<path d="M4 12l5 5L20 6"/>',
  map: '<path d="M4 6v14l5-2 6 2 5-2V4l-5 2-6-2z"/><path d="M9 4v14M15 6v14"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
  logout: '<path d="M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 17l5-5-5-5M15 12H4"/>',
  inbox: '<path d="M3 13l3-8h12l3 8v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/><path d="M3 13h5l1 3h6l1-3h5"/>',
  truck: '<path d="M2 6h11v10H2zM13 9h4l4 4v3h-8z"/><circle cx="6" cy="17.5" r="1.8"/><circle cx="17" cy="17.5" r="1.8"/>',
  wrench: '<path d="M14.5 4a4.5 4.5 0 0 0-4.2 6.1L4 16.4 7.6 20l6.3-6.3A4.5 4.5 0 0 0 20 9.5l-2.8 2.8-3-.5-.5-3L16.5 6A4.5 4.5 0 0 0 14.5 4z"/>',
  box: '<path d="M3 7l9-4 9 4v10l-9 4-9-4z"/><path d="M3 7l9 4 9-4M12 11v10"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  chat: '<path d="M4 5h16v11H9l-5 4z"/><path d="M8 9h8M8 12h5"/>',
  award: '<circle cx="12" cy="9" r="5"/><path d="M8.5 13 7 21l5-3 5 3-1.5-8"/>',
  book: '<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"/><path d="M4 19V5M8 7h7"/>',
  idea: '<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5"/>',
  star: '<path d="M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z"/>',
  heart: '<path d="M12 20s-8-5.2-8-11a4.5 4.5 0 0 1 8-2.8A4.5 4.5 0 0 1 20 9c0 5.8-8 11-8 11z"/>',
  gift: '<rect x="3" y="8" width="18" height="5" rx="1"/><path d="M5 13v8h14v-8M12 8v13M12 8S10.5 3 8 3.5 7 8 12 8zM12 8s1.5-5 4-4.5S17 8 12 8z"/>',
  thumbs: '<path d="M7 10v11H3V10zM7 10l4-7a2 2 0 0 1 3 2l-1 5h6a2 2 0 0 1 2 2.3l-1.4 7A2 2 0 0 1 17.6 21H7"/>',
  roadmap: '<path d="M4 19V5M4 5h11l-2 3 2 3H4"/><circle cx="18" cy="18" r="2"/>',
};
const icon = (name, cls = 'ico') => raw(`<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`);

function navItems(user) {
  const has = (p) => user.permissions.has(p);
  const main = [
    { href: '/', label: 'Home', icon: 'home' },
    { href: '/my-work', label: 'My Work', icon: 'check' },
    { href: '/tasks', label: 'My Tasks', icon: 'check' },
    { href: '/announcements', label: 'Announcements', icon: 'megaphone' },
    { href: '/messages', label: 'Messages', icon: 'chat' },
    { href: '/forms', label: 'Forms & Checklists', icon: 'check' },
    { href: '/documents', label: 'Company Documents', icon: 'file' },
    { href: '/requests', label: 'Requests', icon: 'inbox' },
    { href: '/schedule', label: 'My Schedule', icon: 'calendar' },
    { href: '/time-off', label: 'Time Off', icon: 'clock' },
    { href: '/incidents', label: 'Incident Reports', icon: 'alert' },
    { href: '/scope-changes', label: 'Scope Changes', icon: 'edit' },
    { href: '/training', label: 'Training Academy', icon: 'book' },
    { href: '/rewards', label: 'Crew Rewards', icon: 'award' },
    { href: '/driving', label: 'Driving Log', icon: 'wheel' },
    { href: '/fleet', label: 'Vehicles', icon: 'truck' },
    { href: '/maintenance', label: 'Maintenance', icon: 'wrench' },
    { href: '/directory', label: 'Directory', icon: 'users' },
    { href: '/feedback', label: 'Help Us Get Better', icon: 'idea' },
    { href: '/emergency', label: 'Emergency', icon: 'alert' },
    { href: '/profile', label: 'My Profile', icon: 'user' },
    { href: '/help', label: 'Help & Guides', icon: 'book' },
  ];
  const admin = [];
  if (has('dashboard.admin')) admin.push({ href: '/admin', label: 'Admin Dashboard', icon: 'grid' });
  if (has('employees.view') || has('team.view')) admin.push({ href: '/admin/employees', label: has('employees.view') ? 'Employees' : 'My Team', icon: 'id' });
  if (has('announcements.manage')) admin.push({ href: '/admin/announcements', label: 'Manage Announcements', icon: 'megaphone' });
  if (has('documents.manage') || has('documents.regulatory')) admin.push({ href: '/admin/documents', label: 'Document Library', icon: 'file' });
  if (has('forms.manage')) admin.push({ href: '/admin/forms', label: 'Form Builder', icon: 'check' });
  if (has('schedule.view') || has('schedule.manage')) admin.push({ href: '/admin/schedule', label: 'Crew Schedule', icon: 'calendar' });
  if (has('timeoff.review')) admin.push({ href: '/admin/time-off', label: 'Time-Off Requests', icon: 'clock' });
  if (has('incidents.manage')) admin.push({ href: '/admin/incidents', label: 'Incidents', icon: 'alert' });
  if (has('scope.manage')) admin.push({ href: '/admin/scope-changes', label: 'Scope Changes', icon: 'edit' });
  if (has('training.manage') || has('training.verify')) admin.push({ href: '/admin/training', label: 'Training & Onboarding', icon: 'book' });
  if (has('rewards.manage')) admin.push({ href: '/admin/rewards', label: 'Crew Rewards & Feedback', icon: 'award' });
  if (['compliance.view', 'compliance.manage', 'audits.manage', 'drivers.view', 'drivers.manage', 'holds.manage'].some(has)) admin.push({ href: '/compliance', label: 'Audit & Compliance', icon: 'shield' });
  if (has('feedback.manage') || has('feedback.sensitive')) admin.push({ href: '/admin/suggestions', label: 'Suggestions & Concerns', icon: 'idea' });
  if (has('emergency.manage') || has('emergency.approve')) admin.push({ href: '/admin/emergency', label: 'Emergency Center', icon: 'alert' });
  if (has('discipline.manage')) admin.push({ href: '/admin/discipline', label: 'Disciplinary Records', icon: 'id' });
  if (has('messages.manage')) admin.push({ href: '/admin/messages', label: 'Message Channels', icon: 'chat' });
  if (has('fleet.view') || has('fleet.manage')) admin.push({ href: '/admin/fleet', label: 'Fleet', icon: 'truck' });
  if (has('fleet.view') || has('fleet.manage')) admin.push({ href: '/admin/inspections', label: 'Inspections', icon: 'check' });
  if (has('maintenance.manage') || has('fleet.view')) admin.push({ href: '/admin/maintenance', label: 'Maintenance Queue', icon: 'wrench' });
  if (has('fleet.view') || has('fleet.manage')) admin.push({ href: '/admin/equipment', label: 'Equipment', icon: 'box' });
  if (['fleet.view', 'fleet.manage', 'drivers.view', 'drivers.manage'].some(has)) admin.push({ href: '/admin/driving', label: 'Driving Log', icon: 'wheel' });
  if (has('corrections.review')) admin.push({ href: '/admin/corrections', label: 'Correction Requests', icon: 'edit' });
  if (has('org.manage')) admin.push({ href: '/admin/locations', label: 'Locations & Departments', icon: 'map' });
  if (has('roles.manage')) admin.push({ href: '/admin/roles', label: 'Roles & Permissions', icon: 'shield' });
  if (['reports.view', 'fleet.view', 'fleet.manage', 'maintenance.manage', 'documents.manage', 'forms.manage', 'timeoff.review', 'schedule.view', 'schedule.manage', 'incidents.manage', 'scope.manage', 'training.manage', 'training.verify', 'rewards.manage', 'compliance.view', 'audits.manage', 'drivers.view', 'feedback.manage', 'feedback.sensitive', 'emergency.manage', 'discipline.manage', 'integrations.view', 'integrations.manage'].some(has)) admin.push({ href: '/reports', label: 'Reports & Downloads', icon: 'download' });
  if (has('integrations.view') || has('integrations.manage')) admin.push({ href: '/admin/integrations', label: 'Integrations', icon: 'link' });
  if (has('audit.view')) admin.push({ href: '/admin/audit-log', label: 'Audit Log', icon: 'log' });
  if (has('settings.manage')) admin.push({ href: '/admin/settings', label: 'Company Settings', icon: 'gear' });
  if (has('dashboard.admin')) admin.push({ href: '/admin/launch', label: 'Launch Readiness', icon: 'roadmap' });
  if (has('retention.manage')) admin.push({ href: '/admin/retention', label: 'Record Retention', icon: 'log' });
  if (has('dashboard.admin')) admin.push({ href: '/admin/roadmap', label: 'Build Roadmap', icon: 'roadmap' });
  return { main, admin };
}

// Management menu groups (Kris, 2026-12-02). Pages not listed here fall into "Other".
const ADMIN_GROUPS = [
  ['Overview', ['/admin', '/admin/launch']],
  ['Employees', ['/admin/employees', '/admin/schedule', '/admin/time-off', '/admin/training', '/admin/rewards', '/admin/discipline', '/admin/corrections']],
  ['Jobs & Safety', ['/admin/incidents', '/admin/scope-changes', '/admin/emergency']],
  ['Fleet & Equipment', ['/admin/fleet', '/admin/inspections', '/admin/maintenance', '/admin/equipment', '/admin/driving']],
  ['Communication', ['/admin/announcements', '/admin/messages', '/admin/suggestions']],
  ['Company Only', ['/admin/settings', '/admin/locations', '/admin/roles', '/admin/integrations', '/admin/documents', '/admin/forms', '/compliance', '/reports', '/admin/audit-log', '/admin/retention', '/admin/roadmap']],
];
function groupAdmin(admin) {
  const placed = new Set(ADMIN_GROUPS.flatMap(([, h]) => h));
  const out = ADMIN_GROUPS.map(([g, hrefs]) => [g, hrefs.map((h) => admin.find((i) => i.href === h)).filter(Boolean)]);
  out.push(['Other', admin.filter((i) => !placed.has(i.href))]);
  return out.filter(([, its]) => its.length);
}

// Full menu for phones (the sidebar is hidden on small screens).
function menuBody(req) {
  const { main, admin } = navItems(req.user);
  const link = (i) => html`<a href="${i.href}">${icon(i.icon)}<span>${i.label}</span></a>`;
  return html`<h1>Menu</h1>
  <details class="cat-group menu-group" ${admin.length ? "" : "open"}><summary>Everyday <span class="cat-count">${main.length}</span></summary><nav class="menu-list">${main.map(link)}</nav></details>
  ${admin.length ? html`<h2 class="menu-h">Management</h2>${groupAdmin(admin).map(([g, its]) => html`<details class="cat-group menu-group"><summary>${g} <span class="cat-count">${its.length}</span></summary><nav class="menu-list">${its.map(link)}</nav></details>`)}` : ''}
  <form method="post" action="/logout" class="menu-out"><input type="hidden" name="_csrf" value="${req.session.csrf}"><button class="btn" type="submit">${icon('logout')} Sign out</button></form>`;
}

// Subtle clues that a hidden Crew Games page exists (Kris, 2026-12-14). Shown now and then to people who haven't found it yet.
const EGG_HINTS = [
  'Psst… the logo doesn\'t mind a few taps.',
  'Rumor has it there\'s a break room hidden somewhere in this app.',
  'Not everything in Crew Central is on the menu.',
  'Five is a lucky number around here.',
  'Some crews tap the logo when they\'re on break. Just saying.',
  'Ever tried knocking on the logo? Knock fast.',
];
function eggHint(req) {
  const { db } = req.app.locals; const settings = req.app.locals.settings();
  if (!req.user || settings.games_enabled === '0' || req.path.startsWith('/games')) return '';
  const rate = req.app.locals.eggHintRate ?? 0.1;
  if (Math.random() >= rate) return '';
  if (db.prepare('SELECT 1 FROM egg_found WHERE user_id = ?').get(req.user.id)) return '';
  return EGG_HINTS[Math.floor(Math.random() * EGG_HINTS.length)];
}

function page(req, { title, body, wide = false, refresh = 0 }) {
  const user = req.user;
  const settings = req.app.locals.settings();
  const unread = user ? req.app.locals.unreadCount(user.id) : 0;
  const path = req.path;
  const active = (href) => (href === '/' || href === '/admin' ? path === href : path === href || path.startsWith(href + '/')) ? 'active' : '';
  const logo = settings.logo_file_id
    ? html`<img src="/branding/logo" alt="${settings.company_name} logo" class="logo-img">`
    : html`<span class="wordmark"><b>BackBreakers</b><i>NW</i></span>`;
  const flash = req.flash ? req.flash() : [];
  const demo = req.app.locals.hasDemoData();

  const shell = user ? (() => {
    const { main, admin } = navItems(user);
    const chatUnread = require('./routes/messages').unreadTotal(req.app.locals.db, user.id);
    const work = require('./routes/workday').attentionCount(req.app.locals.db, user.id);
    return html`
<aside class="sidebar" aria-label="Main navigation">
  <a class="brand" href="/"><span class="brand-stack">${logo}<span class="brand-sub" aria-label="Crew Central">${[...'CREW CENTRAL'].map((c) => html`<span aria-hidden="true">${c === ' ' ? '\u00a0' : c}</span>`)}</span></span></a>
  <nav>
    ${main.map((i) => html`<a class="${active(i.href)}" href="${i.href}">${icon(i.icon)}<span>${i.label}</span></a>`)}
    ${admin.length ? html`<div class="nav-group">Management</div>` : ''}
    ${groupAdmin(admin).map(([g, its]) => { const open = its.some((i) => active(i.href)) || (g === 'Overview' && !admin.some((i) => active(i.href)));
      return html`<details class="nav-sec" ${open ? 'open' : ''}><summary>${g} <span class="nav-n">${its.length}</span></summary>${its.map((i) => html`<a class="${active(i.href)}" href="${i.href}">${icon(i.icon)}<span>${i.label}</span></a>`)}</details>`; })}
  </nav>
  <form method="post" action="/logout" class="sidebar-foot">
    <input type="hidden" name="_csrf" value="${req.session.csrf}">
    <button class="linklike" type="submit">${icon('logout')}<span>Sign out</span></button>
  </form>
</aside>
<header class="topbar">
  <a class="brand-m" href="/">${logo}</a>
  <div class="topbar-right">
    <a class="bell" href="/notifications" aria-label="Notifications${unread ? `, ${unread} unread` : ''}">${icon('bell')}${unread ? html`<span class="badge">${unread > 99 ? '99+' : unread}</span>` : ''}</a>
    <a class="emerg-mini" href="/emergency" aria-label="Emergency resources">${icon('alert')}</a>
  </div>
</header>
<nav class="bottomnav" aria-label="Quick navigation">
  <a class="${active('/')}" href="/">${icon('home')}<span>Home</span></a>
  <a class="${active('/my-work')}" href="/my-work">${icon('check')}<span>My Work</span>${work ? html`<span class="badge">${work > 99 ? '99+' : work}</span>` : ''}</a>
  <a class="${active('/messages')}" href="/messages">${icon('chat')}<span>Messages</span>${chatUnread ? html`<span class="badge">${chatUnread > 99 ? '99+' : chatUnread}</span>` : ''}</a>
  <a class="${active('/rewards')}" href="/rewards">${icon('award')}<span>Rewards</span></a>
  <a class="${active('/profile')}" href="/profile">${icon('user')}<span>Profile</span></a>
  <a class="${path === '/menu' ? 'active' : ''}" href="/menu">${icon('grid')}<span>Menu</span></a>
</nav>`;
  })() : '';

  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0b5cab">
${refresh ? raw(`<meta http-equiv="refresh" content="${Number(refresh) | 0}">`) : ''}<title>${title ? `${title} · ` : ''}Crew Central</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/icon-192.png">
<link rel="stylesheet" href="/app.css?v=40">
<script src="/app.js?v=13" defer></script>
</head>
<body class="${user ? 'authed' : 'anon'}">
${shell}
<main class="${user ? 'content' : 'content anon'} ${wide ? 'wide' : ''}">
  ${demo && user ? html`<div class="demo-banner">Demonstration data is loaded. Records marked DEMO are not real employees or announcements.</div>` : ''}
  ${flash.map((f) => html`<div class="flash flash-${f.type}" role="status">${f.msg}</div>`)}
  ${body}
  ${(() => { const h = eggHint(req); return h ? html`<p class="egg-hint">${h}</p>` : ''; })()}
</main>
</body>
</html>`;
}

module.exports = { EGG_HINTS, ADMIN_GROUPS, groupAdmin, menuBody, page, icon };
