'use strict';
// Company messaging and group chat (spec Part Five §25). Messages are company records: never deleted, never edited.
// Private (direct) conversations are not readable by moderators in the app; they can only be exported by people
// holding messages.export, for a stated purpose, and every export is logged.
const express = require('express');
const { plain, rich, html, str, nowIso, fmtDateTime, displayName, firstName, randomToken, toArray, HttpError } = require('../util');
const { csrfField, options, field, empty, pill, confirmAttr, avatar, archivedSection } = require('../ui');
const ops = require('../ops');

const r = express.Router();
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const perm = (...p) => (req, res, next) => req.app.locals.auth.requirePerm(...p)(req, res, next);
const has = (req, p) => req.user.permissions.has(p);
const PAGE = 80;
const KINDS = [['topic', 'Topic'], ['location', 'Location crew'], ['department', 'Department'], ['leads', 'Crew leads'], ['company', 'Company-wide']];
const EXPORT_PURPOSES = ['Safety investigation', 'Incident or injury investigation', 'Regulatory or UTC request', 'Legal matter', 'Policy violation review', 'Operational record for a job', 'Other documented business purpose'];

// ---------- Membership ----------
const ACTIVE = "u.status = 'active'";
function ruleMembers(db, ch) {
  switch (ch.membership) {
    case 'everyone': return db.prepare(`SELECT id FROM users u WHERE ${ACTIVE}`).all().map((x) => x.id);
    case 'location': return db.prepare(`SELECT id FROM users u WHERE ${ACTIVE} AND (primary_location_id = ? OR id IN (SELECT user_id FROM user_locations WHERE location_id = ?))`).all(ch.location_id, ch.location_id).map((x) => x.id);
    case 'department': return db.prepare(`SELECT id FROM users u WHERE ${ACTIVE} AND (primary_department_id = ? OR id IN (SELECT user_id FROM user_departments WHERE department_id = ?))`).all(ch.department_id, ch.department_id).map((x) => x.id);
    case 'leads': return db.prepare(`SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE ${ACTIVE} AND (r.key IN ('owner','admin','manager')
      OR u.primary_department_id IN (SELECT id FROM departments WHERE name IN ('Team Lead', 'Team Lead / Driver')) OR u.id IN (SELECT ud.user_id FROM user_departments ud JOIN departments d ON d.id = ud.department_id WHERE d.name IN ('Team Lead', 'Team Lead / Driver')))`).all().map((x) => x.id);
    default: return null;
  }
}
function syncChannel(db, ch) {
  const now = nowIso();
  let want = ruleMembers(db, ch);
  if (ch.kind === 'job' && ch.job_id) {
    const crew = db.prepare('SELECT DISTINCT user_id FROM job_crew WHERE job_id = ? AND removed_at IS NULL').all(ch.job_id).map((x) => x.user_id);
    const add = db.prepare('INSERT OR IGNORE INTO channel_members (channel_id, user_id, added_at) VALUES (?,?,?)');
    crew.forEach((u) => add.run(ch.id, u, now));
    db.prepare('UPDATE channel_members SET removed_at = NULL, removed_by = NULL WHERE channel_id = ? AND removed_at IS NOT NULL AND user_id IN (SELECT user_id FROM job_crew WHERE job_id = ? AND removed_at IS NULL)').run(ch.id, ch.job_id);
    return;
  }
  if (!want) return;
  want = new Set(want);
  const cur = db.prepare('SELECT user_id, removed_at FROM channel_members WHERE channel_id = ?').all(ch.id);
  const have = new Map(cur.map((m) => [m.user_id, m]));
  const ins = db.prepare('INSERT INTO channel_members (channel_id, user_id, added_at) VALUES (?,?,?)');
  const revive = db.prepare('UPDATE channel_members SET removed_at = NULL, removed_by = NULL WHERE channel_id = ? AND user_id = ?');
  const drop = db.prepare('UPDATE channel_members SET removed_at = ? WHERE channel_id = ? AND user_id = ?');
  db.transaction(() => {
    for (const u of want) { const m = have.get(u); if (!m) ins.run(ch.id, u, now); else if (m.removed_at) revive.run(ch.id, u); }
    for (const m of cur) if (!m.removed_at && !want.has(m.user_id)) drop.run(now, ch.id, m.user_id);
  })();
}
function syncAll(db) { for (const ch of db.prepare("SELECT * FROM channels WHERE archived_at IS NULL AND membership <> 'members'").all()) syncChannel(db, ch); }
const member = (db, chId, uid) => db.prepare('SELECT * FROM channel_members WHERE channel_id = ? AND user_id = ? AND removed_at IS NULL').get(chId, uid);
const canPostIn = (req, ch) => !ch.archived_at && (ch.post_policy === 'everyone' || has(req, 'messages.urgent') || has(req, 'messages.manage'));
const canPin = (req) => has(req, 'messages.manage') || has(req, 'messages.urgent');
function channelName(db, ch, uid) {
  if (ch.kind !== 'direct') return ch.name;
  const others = db.prepare('SELECT u.legal_name, u.preferred_name FROM channel_members m JOIN users u ON u.id = m.user_id WHERE m.channel_id = ? AND m.user_id <> ?').all(ch.id, uid);
  return others.length ? others.map(displayName).join(', ') : 'Just you';
}
function loadChannel(req, id) {
  const { db } = req.app.locals;
  const ch = db.prepare('SELECT * FROM channels WHERE id = ?').get(Number(id));
  if (!ch) throw new HttpError(404, 'Conversation not found.');
  if (ch.membership !== 'members' || ch.kind === 'job') syncChannel(db, ch);
  const m = member(db, ch.id, req.user.id);
  // Moderators may open group channels to moderate; private conversations stay private.
  if (!m && !(has(req, 'messages.manage') && ch.kind !== 'direct')) throw new HttpError(404, 'Conversation not found.');
  return { ch, m };
}
function unreadFor(db, uid) {
  return db.prepare(`SELECT m.channel_id, COUNT(x.id) n FROM channel_members m JOIN channels c ON c.id = m.channel_id AND c.archived_at IS NULL
    LEFT JOIN messages x ON x.channel_id = m.channel_id AND x.id > m.last_read_id AND x.user_id <> m.user_id AND x.removed_at IS NULL
    WHERE m.user_id = ? AND m.removed_at IS NULL GROUP BY m.channel_id`).all(uid);
}
const unreadTotal = (db, uid) => unreadFor(db, uid).reduce((a, x) => a + x.n, 0);

function directWith(db, a, b, actor) {
  const ex = db.prepare(`SELECT c.id FROM channels c WHERE c.kind = 'direct' AND (SELECT COUNT(*) FROM channel_members m WHERE m.channel_id = c.id) = ?
    AND EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id = c.id AND m.user_id = ?) AND EXISTS (SELECT 1 FROM channel_members m WHERE m.channel_id = c.id AND m.user_id = ?)`).get(a === b ? 1 : 2, a, b);
  if (ex) return ex.id;
  const now = nowIso();
  const id = Number(db.prepare("INSERT INTO channels (name, kind, membership, created_by, created_at, updated_at) VALUES ('Direct message', 'direct', 'members', ?, ?, ?)").run(actor, now, now).lastInsertRowid);
  const ins = db.prepare("INSERT OR IGNORE INTO channel_members (channel_id, user_id, added_at, added_by, notify) VALUES (?,?,?,?, 'all')");
  ins.run(id, a, now, actor); ins.run(id, b, now, actor);
  return id;
}

// ---------- Pages ----------
const policy = (req) => html`<details class="notice info small"><summary>Messaging policy</summary><p>${req.app.locals.settings().messaging_policy}</p></details>`;
r.get('/messages', login, (req, res) => {
  const { db } = req.app.locals;
  syncAll(db);
  const unread = new Map(unreadFor(db, req.user.id).map((x) => [x.channel_id, x.n]));
  const mine = db.prepare(`SELECT c.*, (SELECT MAX(id) FROM messages x WHERE x.channel_id = c.id) last_id, (SELECT MAX(created_at) FROM messages x WHERE x.channel_id = c.id) last_at FROM channels c
    JOIN channel_members m ON m.channel_id = c.id AND m.user_id = ? AND m.removed_at IS NULL WHERE c.archived_at IS NULL ORDER BY c.kind = 'direct', c.kind = 'job', c.name`).all(req.user.id);
  const groups = mine.filter((c) => !['direct', 'job'].includes(c.kind)); const jobs = mine.filter((c) => c.kind === 'job');
  const dms = mine.filter((c) => c.kind === 'direct').sort((a, b) => String(b.last_at || '').localeCompare(String(a.last_at || '')));
  const people = db.prepare("SELECT id, legal_name, preferred_name, job_title FROM users WHERE status = 'active' AND id <> ? ORDER BY legal_name").all(req.user.id);
  const row = (c) => html`<li><a href="/messages/${c.id}"><b>${c.kind === 'direct' ? channelName(db, c, req.user.id) : c.name}</b>${c.post_policy === 'managers' ? html` <span class="small muted">(management posts)</span>` : ''}${c.last_at ? html` <span class="small muted">· ${fmtDateTime(c.last_at)}</span>` : ''}</a>${unread.get(c.id) ? html` <span class="count">${unread.get(c.id)}</span>` : ''}</li>`;
  res.page({
    title: 'Messages',
    body: html`<div class="page-head"><h1>Messages</h1><div class="btn-row">${has(req, 'messages.manage') ? html`<a class="btn" href="/admin/messages">Manage channels</a>` : ''}${has(req, 'messages.export') ? html`<a class="btn" href="/admin/messages/export">Export</a>` : ''}</div></div>
    ${policy(req)}
    <form method="get" action="/messages/search" class="row-form"><input name="q" type="search" maxlength="80" placeholder="Search my messages" aria-label="Search messages"><button class="btn btn-sm">Search</button></form>
    <section class="card"><h2>Group Chats</h2>${groups.length ? html`<ul class="list chan-list">${groups.map(row)}</ul>` : empty('No group chats yet.')}</section>
    ${jobs.length ? html`<section class="card"><h2>Job Chats</h2><ul class="list chan-list">${jobs.map(row)}</ul></section>` : ''}
    <section class="card"><h2>Direct Messages</h2>${dms.length ? html`<ul class="list chan-list">${dms.map(row)}</ul>` : empty('No direct messages yet.')}
      <form method="post" action="/messages/direct" class="row-form">${csrfField(req)}<select name="user_id" required aria-label="Person">${options(people.map((u) => [u.id, `${displayName(u)}${u.job_title ? ` · ${u.job_title}` : ''}`]), null, { blank: 'Message someone…' })}</select><button class="btn btn-sm">Start</button></form></section>
    <p class="small muted">Messages are not an emergency service. In an emergency call 911, then your crew lead.</p>`,
  });
});

r.get('/messages/search', login, (req, res) => {
  const { db } = req.app.locals;
  const q = str(req.query.q, 80);
  const rows = q.length >= 2 ? db.prepare(`SELECT x.*, c.name, c.kind, u.legal_name, u.preferred_name FROM messages x JOIN channels c ON c.id = x.channel_id JOIN channel_members m ON m.channel_id = c.id AND m.user_id = ? AND m.removed_at IS NULL
    JOIN users u ON u.id = x.user_id WHERE x.removed_at IS NULL AND x.body LIKE ? ESCAPE '\\' ORDER BY x.id DESC LIMIT 100`).all(req.user.id, `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`) : [];
  res.page({
    title: 'Search Messages',
    body: html`<p><a href="/messages">← Messages</a></p><h1>Search Messages</h1>
    <form method="get" class="row-form"><input name="q" type="search" value="${q}" maxlength="80" aria-label="Search"><button class="btn btn-sm">Search</button></form>
    ${q.length < 2 ? html`<p class="muted">Type at least two letters.</p>` : rows.length ? html`<ul class="msg-list">${rows.map((m) => html`<li class="msg"><div class="msg-meta"><b>${displayName(m)}</b> · <a href="/messages/${m.channel_id}#m${m.id}">${m.kind === 'direct' ? channelName(db, m, req.user.id) : m.name}</a> · ${fmtDateTime(m.created_at)}</div><div class="pre">${rich(m.body)}</div></li>`)}</ul>` : empty('No messages found.')}`,
  });
});

r.post('/messages/direct', login, (req, res, next) => {
  const { db } = req.app.locals;
  const to = db.prepare("SELECT id FROM users WHERE id = ? AND status = 'active'").get(Number(req.body.user_id));
  if (!to) return next(new HttpError(400, 'Choose someone to message.'));
  res.redirect(`/messages/${directWith(db, req.user.id, to.id, req.user.id)}`);
});

r.get('/jobs/:id/chat', login, (req, res, next) => {
  const { db } = req.app.locals;
  const J = require('./jobs');
  const j = db.prepare('SELECT * FROM jobs WHERE id = ?').get(Number(req.params.id));
  if (!j || !(J.isAssigned(db, j.id, req.user.id) || J.manages(req, j))) return next(new HttpError(404, 'Job not found.'));
  let ch = db.prepare("SELECT * FROM channels WHERE kind = 'job' AND job_id = ?").get(j.id);
  if (!ch) {
    const now = nowIso();
    const id = Number(db.prepare("INSERT INTO channels (name, kind, description, membership, job_id, location_id, created_by, created_at, updated_at) VALUES (?, 'job', ?, 'members', ?, ?, ?, ?, ?)")
      .run(`Job ${j.number} · ${j.job_type} ${j.job_date}`, 'Crew assigned to this job, plus anyone management adds.', j.id, j.location_id, req.user.id, now, now).lastInsertRowid);
    ch = db.prepare('SELECT * FROM channels WHERE id = ?').get(id);
    req.app.locals.audit.log(req, 'channel.created', { entityType: 'channel', entityId: id, after: { job: j.number } });
  }
  syncChannel(db, ch);
  db.prepare('INSERT OR IGNORE INTO channel_members (channel_id, user_id, added_at, added_by) VALUES (?,?,?,?)').run(ch.id, req.user.id, nowIso(), req.user.id);
  db.prepare('UPDATE channel_members SET removed_at = NULL WHERE channel_id = ? AND user_id = ?').run(ch.id, req.user.id);
  res.redirect(`/messages/${ch.id}`);
});

function msgView(req, ch, m, byId, files, { mod, pinView = false } = {}) {
  const mine = m.user_id === req.user.id;
  const parent = m.reply_to && byId.get(m.reply_to);
  const f = files.get(m.id) || [];
  return html`<li class="msg ${m.urgent ? 'urgent' : ''} ${mine ? 'mine' : ''}" id="${pinView ? '' : `m${m.id}`}">
    <div class="msg-meta">${avatar(m, 28)} <b>${displayName(m)}</b> <span class="muted small">${fmtDateTime(m.created_at)}</span>${m.urgent ? html` ${pill('URGENT', 'critical')}` : ''}${m.pinned_at && !pinView ? html` ${pill('Pinned', 'info')}` : ''}</div>
    ${parent ? html`<div class="msg-quote small">Replying to ${displayName(parent)}: ${parent.removed_at ? 'message removed' : plain(parent.body).slice(0, 140)}</div>` : ''}
    ${m.removed_at ? html`<div class="muted small"><i>Message removed${m.removed_by === m.user_id ? ' by the sender' : ' by a moderator'}.</i>${mod && ch.kind !== 'direct' ? html`<div class="pre small">Original (moderators only): ${m.body}${m.removed_reason ? ` · Reason: ${m.removed_reason}` : ''}</div>` : ''}</div>`
      : html`<div class="pre">${rich(m.body)}</div>${f.length ? html`<div class="msg-files">${f.map((x) => (/^image\//.test(x.mime) ? html`<a href="/files/${x.id}"><img src="/files/${x.id}" alt="${x.original_name}" loading="lazy"></a>` : /^video\//.test(x.mime) ? html`<video src="/files/${x.id}" controls preload="metadata"></video>` : html`<a class="btn btn-sm" href="/files/${x.id}">${x.original_name}</a>`))}</div>` : ''}`}
    ${pinView || m.removed_at ? '' : html`<div class="msg-actions"><a href="/messages/${ch.id}?reply=${m.id}#compose">Reply</a>
      ${canPin(req) ? html`<form method="post" action="/messages/m/${m.id}/${m.pinned_at ? 'unpin' : 'pin'}" class="inline">${csrfField(req)}<button class="linklike">${m.pinned_at ? 'Unpin' : 'Pin'}</button></form>` : ''}
      ${mine ? html`<form method="post" action="/messages/m/${m.id}/remove" class="inline">${csrfField(req)}<button class="linklike" ${confirmAttr('Remove this message? It will be hidden from the conversation but kept as a company record.')}>Remove</button></form>`
        : mod && ch.kind !== 'direct' ? html`<form method="post" action="/messages/m/${m.id}/remove" class="inline">${csrfField(req)}<input name="reason" required maxlength="200" placeholder="Reason" aria-label="Reason for removal"><button class="linklike">Remove</button></form>` : ''}</div>`}</li>`;
}

r.get('/messages/:id', login, (req, res, next) => {
  const { db } = req.app.locals;
  if (!/^\d+$/.test(req.params.id)) return next('route');
  let ch; let m; try { ({ ch, m } = loadChannel(req, req.params.id)); } catch (e) { return next(e); }
  const before = parseInt(req.query.before, 10);
  const rows = db.prepare(`SELECT x.*, u.legal_name, u.preferred_name, u.photo_file_id FROM messages x JOIN users u ON u.id = x.user_id WHERE x.channel_id = ? ${before ? 'AND x.id < ?' : ''} ORDER BY x.id DESC LIMIT ${PAGE + 1}`)
    .all(...[ch.id, before || null].filter((x) => x !== null));
  const more = rows.length > PAGE; const list = rows.slice(0, PAGE).reverse();
  const pinned = db.prepare('SELECT x.*, u.legal_name, u.preferred_name, u.photo_file_id FROM messages x JOIN users u ON u.id = x.user_id WHERE x.channel_id = ? AND x.pinned_at IS NOT NULL AND x.removed_at IS NULL ORDER BY x.pinned_at DESC').all(ch.id);
  const byId = new Map([...list, ...pinned].map((x) => [x.id, x]));
  const missing = list.filter((x) => x.reply_to && !byId.has(x.reply_to)).map((x) => x.reply_to);
  if (missing.length) db.prepare(`SELECT x.*, u.legal_name, u.preferred_name FROM messages x JOIN users u ON u.id = x.user_id WHERE x.id IN (${missing.map(() => '?').join(',')})`).all(...missing).forEach((x) => byId.set(x.id, x));
  const ids = [...byId.keys()];
  const files = new Map();
  if (ids.length) for (const f of db.prepare(`SELECT * FROM files WHERE entity_type = 'message' AND archived_at IS NULL AND entity_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`).all(...ids)) { if (!files.has(f.entity_id)) files.set(f.entity_id, []); files.get(f.entity_id).push(f); }
  if (m && list.length && !before) db.prepare('UPDATE channel_members SET last_read_id = MAX(last_read_id, ?) WHERE channel_id = ? AND user_id = ?').run(list[list.length - 1].id, ch.id, req.user.id);
  const mod = has(req, 'messages.manage');
  const reply = parseInt(req.query.reply, 10); const replyTo = reply && byId.get(reply);
  const count = db.prepare('SELECT COUNT(*) c FROM channel_members WHERE channel_id = ? AND removed_at IS NULL').get(ch.id).c;
  const name = channelName(db, ch, req.user.id);
  res.page({
    title: name,
    body: html`<p><a href="/messages">← Messages</a></p>${req.query.sent ? html`<div data-clear-draft="msg-${ch.id}"></div>` : ''}
    <div class="page-head"><div><h1>${name}</h1><div class="muted small">${ch.kind === 'direct' ? 'Private conversation' : `${count} member${count === 1 ? '' : 's'}`}${ch.description ? ` · ${ch.description}` : ''}${ch.job_id ? html` · <a href="/jobs/${ch.job_id}">Open job</a>` : ''}</div></div>
      ${mod && ch.kind !== 'direct' ? html`<a class="btn btn-sm" href="/admin/messages/${ch.id}">Channel settings</a>` : ''}</div>
    ${ch.archived_at ? html`<div class="notice">This channel is archived. You can read it but not post.</div>` : ''}
    ${pinned.length ? html`<section class="card pinned"><h2>Pinned</h2><ul class="msg-list">${pinned.map((x) => msgView(req, ch, x, byId, files, { mod, pinView: true }))}</ul></section>` : ''}
    <section class="card">${more ? html`<p><a href="?before=${list[0].id}">Load earlier messages</a></p>` : ''}
      ${list.length ? html`<ul class="msg-list">${list.map((x) => msgView(req, ch, x, byId, files, { mod }))}</ul>` : empty('No messages yet. Say hello!')}
      ${before ? html`<p><a href="/messages/${ch.id}">Back to the latest</a></p>` : ''}</section>
    ${m && canPostIn(req, ch) ? html`<form method="post" action="/messages/${ch.id}" enctype="multipart/form-data" class="card stack compose" id="compose" data-autosave="msg-${ch.id}">${csrfField(req)}<input type="hidden" name="client_token" value="${randomToken(18)}">
      ${replyTo ? html`<input type="hidden" name="reply_to" value="${replyTo.id}"><div class="msg-quote small">Replying to ${displayName(replyTo)}: ${plain(replyTo.body).slice(0, 140)} · <a href="/messages/${ch.id}#compose">cancel</a></div>` : ''}
      <textarea data-rich name="body" rows="2" maxlength="4000" placeholder="Write a message. Use @FirstName to mention someone." aria-label="Message"></textarea>
      <div class="row-form"><input type="file" name="files" multiple accept="image/*,video/mp4,video/quicktime,application/pdf,.docx,.xlsx" aria-label="Attach photos, videos or documents">
        ${has(req, 'messages.urgent') && ch.kind !== 'direct' ? html`<label class="check"><input type="checkbox" name="urgent" value="1"> Urgent (notifies everyone right away, even in quiet hours)</label>` : ''}
        <button class="btn btn-primary" data-once>Send</button></div></form>`
      : m && !ch.archived_at ? html`<p class="muted small">Only management posts in this channel.</p>` : ''}
    ${m ? html`<form method="post" action="/messages/${ch.id}/notify" class="row-form small">${csrfField(req)}<label for="notify">Notify me about</label><select id="notify" name="notify">${options([['all', 'Every message'], ['mentions', 'Mentions, direct messages and urgent only'], ['none', 'Urgent messages only']], m.notify)}</select><button class="btn btn-sm">Save</button></form>` : ''}
    ${policy(req)}`,
  });
});

function mentionsIn(db, chId, body, sender) {
  const tokens = [...String(body).matchAll(/@([A-Za-z][\w'-]*)/g)].map((x) => x[1].toLowerCase().replace(/_/g, ' '));
  if (!tokens.length) return [];
  const members = db.prepare("SELECT u.id, u.legal_name, u.preferred_name FROM channel_members m JOIN users u ON u.id = m.user_id WHERE m.channel_id = ? AND m.removed_at IS NULL AND u.status = 'active'").all(chId);
  return members.filter((u) => u.id !== sender && tokens.some((t) => [firstName(u).toLowerCase(), u.legal_name.toLowerCase(), String(u.legal_name.split(' ')[0]).toLowerCase()].includes(t))).map((u) => u.id);
}

r.post('/messages/:id', login, (req, res, next) => {
  const { db, svc, audit, saveUploads } = req.app.locals;
  let ch; let m; try { ({ ch, m } = loadChannel(req, req.params.id)); } catch (e) { return next(e); }
  if (!m || !canPostIn(req, ch)) return next(new HttpError(403, 'You can’t post in this channel.'));
  const token = str(req.body.client_token, 40) || null;
  const dup = token && db.prepare('SELECT id FROM messages WHERE client_token = ?').get(token);
  if (dup) return res.redirect(`/messages/${ch.id}#m${dup.id}`);
  const body = str(req.body.body, 4000);
  if (!body && !(req.files || []).length) return next(new HttpError(400, 'Write a message or attach a file.'));
  const urgent = req.body.urgent && has(req, 'messages.urgent') && ch.kind !== 'direct' ? 1 : 0;
  const rt = parseInt(req.body.reply_to, 10);
  const replyTo = rt && db.prepare('SELECT id, user_id FROM messages WHERE id = ? AND channel_id = ?').get(rt, ch.id);
  const id = Number(db.prepare('INSERT INTO messages (channel_id, user_id, body, reply_to, urgent, client_token, created_at) VALUES (?,?,?,?,?,?,?)').run(ch.id, req.user.id, body || '(attachment)', replyTo ? replyTo.id : null, urgent, token, nowIso()).lastInsertRowid);
  const files = saveUploads(req, 'message_attachment', 'message', id);
  db.prepare('UPDATE channel_members SET last_read_id = ? WHERE channel_id = ? AND user_id = ?').run(id, ch.id, req.user.id);
  const mentioned = mentionsIn(db, ch.id, body, req.user.id);
  mentioned.forEach((u) => db.prepare('INSERT OR IGNORE INTO message_mentions (message_id, user_id) VALUES (?,?)').run(id, u));
  const name = channelName(db, ch, 0);
  const others = db.prepare('SELECT user_id, notify FROM channel_members WHERE channel_id = ? AND removed_at IS NULL AND user_id <> ?').all(ch.id, req.user.id);
  const preview = (plain(body) || 'Sent an attachment').slice(0, 200);
  if (urgent) {
    svc.notify(others.map((x) => x.user_id), { kind: 'message', title: `URGENT message in ${name} from ${displayName(req.user)}`, body: preview, link: `/messages/${ch.id}#m${id}`, priority: 'urgent' });
    audit.log(req, 'message.urgent_sent', { entityType: 'message', entityId: id, after: { channel: ch.id, recipients: others.length } });
  } else {
    const want = others.filter((x) => x.notify === 'all' || (x.notify !== 'none' && (mentioned.includes(x.user_id) || ch.kind === 'direct' || (replyTo && replyTo.user_id === x.user_id)))).map((x) => x.user_id);
    if (want.length) svc.notify(want, { kind: 'message', title: ch.kind === 'direct' ? `Message from ${displayName(req.user)}` : mentioned.length ? `${displayName(req.user)} mentioned you in ${name}` : `New message in ${name}`, body: preview, link: `/messages/${ch.id}#m${id}` });
  }
  if (files.length) audit.log(req, 'message.attachment', { entityType: 'message', entityId: id, after: { files: files.length } });
  res.redirect(`/messages/${ch.id}?sent=1#m${id}`);
});

function loadMsg(req) {
  const x = req.app.locals.db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(req.params.mid));
  if (!x) throw new HttpError(404, 'Message not found.');
  const { ch } = loadChannel(req, x.channel_id);
  return { x, ch };
}
for (const action of ['pin', 'unpin']) r.post(`/messages/m/:mid/${action}`, login, (req, res, next) => {
  const { db, audit } = req.app.locals;
  let x; let ch; try { ({ x, ch } = loadMsg(req)); } catch (e) { return next(e); }
  if (!canPin(req) || x.removed_at) return next(new HttpError(403, 'Not allowed.'));
  const pin = action === 'pin';
  db.prepare('UPDATE messages SET pinned_at = ?, pinned_by = ? WHERE id = ?').run(pin ? nowIso() : null, pin ? req.user.id : null, x.id);
  audit.log(req, `message.${pin ? 'pinned' : 'unpinned'}`, { entityType: 'message', entityId: x.id });
  res.redirect(`/messages/${ch.id}#m${x.id}`);
});
r.post('/messages/m/:mid/remove', login, (req, res, next) => {
  const { db, audit } = req.app.locals;
  let x; let ch; try { ({ x, ch } = loadMsg(req)); } catch (e) { return next(e); }
  const own = x.user_id === req.user.id;
  if (x.removed_at) return res.redirect(`/messages/${ch.id}`);
  if (!own && !(has(req, 'messages.manage') && ch.kind !== 'direct')) return next(new HttpError(403, 'Not allowed.'));
  const reason = own ? 'Removed by the sender' : str(req.body.reason, 200);
  if (!reason) return next(new HttpError(400, 'Give a reason for removing the message.'));
  db.prepare('UPDATE messages SET removed_at = ?, removed_by = ?, removed_reason = ?, pinned_at = NULL WHERE id = ?').run(nowIso(), req.user.id, reason, x.id);
  audit.log(req, own ? 'message.removed_by_sender' : 'message.moderated', { entityType: 'message', entityId: x.id, reason });
  res.redirect(`/messages/${ch.id}`);
});
r.post('/messages/:id/notify', login, (req, res, next) => {
  const { db } = req.app.locals;
  let ch; let m; try { ({ ch, m } = loadChannel(req, req.params.id)); } catch (e) { return next(e); }
  if (!m) return next(new HttpError(400, 'You are not a member.'));
  const v = ['all', 'mentions', 'none'].includes(req.body.notify) ? req.body.notify : 'mentions';
  db.prepare('UPDATE channel_members SET notify = ? WHERE channel_id = ? AND user_id = ?').run(v, ch.id, req.user.id);
  res.flash('ok', 'Notification preference saved.');
  res.redirect(`/messages/${ch.id}`);
});

// ================= Management =================
r.get('/admin/messages', perm('messages.manage'), (req, res) => {
  const { db } = req.app.locals;
  syncAll(db);
  const chans = db.prepare("SELECT c.*, l.name location_name, d.name department_name, (SELECT COUNT(*) FROM channel_members m WHERE m.channel_id = c.id AND m.removed_at IS NULL) members, (SELECT COUNT(*) FROM messages x WHERE x.channel_id = c.id) msgs FROM channels c LEFT JOIN locations l ON l.id = c.location_id LEFT JOIN departments d ON d.id = c.department_id WHERE c.kind <> 'direct' ORDER BY c.archived_at IS NOT NULL, c.kind = 'job', c.name").all();
  const removed = db.prepare("SELECT x.*, c.name, u.legal_name, u.preferred_name, r.legal_name r_name FROM messages x JOIN channels c ON c.id = x.channel_id JOIN users u ON u.id = x.user_id LEFT JOIN users r ON r.id = x.removed_by WHERE x.removed_at IS NOT NULL AND x.removed_by <> x.user_id AND c.kind <> 'direct' ORDER BY x.removed_at DESC LIMIT 30").all();
  const locs = db.prepare("SELECT id, name FROM locations WHERE status = 'active' ORDER BY name").all(); const depts = db.prepare("SELECT id, name FROM departments WHERE status = 'active' ORDER BY name").all();
  const MEM = { everyone: 'Everyone', location: 'Location', department: 'Department', leads: 'Crew leads and management', members: 'Chosen members' };
  res.page({
    title: 'Manage Channels', wide: true,
    body: html`<p><a href="/messages">← Messages</a></p><div class="page-head"><h1>Manage Channels</h1>${has(req, 'messages.export') ? html`<a class="btn" href="/admin/messages/export">Export messages</a>` : ''}</div>
    <section class="card"><div class="tbl-wrap"><table class="tbl"><thead><tr><th>Channel</th><th>Who's in it</th><th>Who can post</th><th>Members</th><th>Messages</th></tr></thead><tbody>
      ${chans.filter((c) => !c.archived_at).map((c) => html`<tr><td><a href="/admin/messages/${c.id}">${c.name}</a>${c.archived_at ? html` ${pill('Archived', 'muted')}` : ''}</td><td>${c.kind === 'job' ? 'Job crew' : MEM[c.membership]}${c.location_name ? `: ${c.location_name}` : ''}${c.department_name ? `: ${c.department_name}` : ''}</td>
        <td>${c.post_policy === 'managers' ? 'Management only' : 'All members'}</td><td>${c.members}</td><td>${c.msgs}</td></tr>`)}</tbody></table></div>
      ${archivedSection(req, chans.filter((c) => c.archived_at).length, html`<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Channel</th><th>Who's in it</th><th>Who can post</th><th>Members</th><th>Messages</th></tr></thead><tbody>${chans.filter((c) => c.archived_at).map((c) => html`<tr><td><a href="/admin/messages/${c.id}">${c.name}</a>${c.archived_at ? html` ${pill('Archived', 'muted')}` : ''}</td><td>${c.kind === 'job' ? 'Job crew' : MEM[c.membership]}${c.location_name ? `: ${c.location_name}` : ''}${c.department_name ? `: ${c.department_name}` : ''}</td>
        <td>${c.post_policy === 'managers' ? 'Management only' : 'All members'}</td><td>${c.members}</td><td>${c.msgs}</td></tr>`)}</tbody></table></div>`, 'Archived Channels')}
      <p class="small muted">Private direct messages are not listed and cannot be opened by moderators. They can only be exported for a documented purpose by someone with the export permission.</p></section>
    <section class="card"><h2>New Channel</h2><form method="post" action="/admin/messages" class="stack">${csrfField(req)}
      <div class="grid-2">${field('Name', html`<input name="name" required maxlength="80">`)}${field('Description', html`<input name="description" maxlength="200">`)}</div>
      ${field("Who's in it", html`<select name="membership">${options([['everyone', 'Everyone'], ['location', 'Everyone at a location'], ['department', 'Everyone in a department'], ['leads', 'Crew leads and management'], ['members', 'People I choose']])}</select>`)}
      <div class="grid-2">${field('Location (if by location)', html`<select name="location_id">${options(locs.map((x) => [x.id, x.name]), null, { blank: '–' })}</select>`)}${field('Department (if by department)', html`<select name="department_id">${options(depts.map((x) => [x.id, x.name]), null, { blank: '–' })}</select>`)}</div>
      <label class="check"><input type="checkbox" name="managers_only" value="1"> Only management can post (announcement-style)</label>
      <div><button class="btn btn-primary">Create channel</button></div></form></section>
    <section class="card"><h2>Recently Removed by Moderators</h2>${removed.length ? html`<ul class="plain small">${removed.map((x) => html`<li>${fmtDateTime(x.removed_at)} · ${x.name} · message from ${displayName(x)} removed by ${x.r_name}: ${x.removed_reason}</li>`)}</ul>` : empty('None.')}</section>`,
  });
});
r.post('/admin/messages', perm('messages.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const b = req.body; const name = str(b.name, 80);
  const membership = ['everyone', 'location', 'department', 'leads', 'members'].includes(b.membership) ? b.membership : null;
  const lid = Number(b.location_id) || null; const did = Number(b.department_id) || null;
  if (!name || !membership || (membership === 'location' && !lid) || (membership === 'department' && !did)) return next(new HttpError(400, 'Name the channel and choose who is in it (with the location or department).'));
  const kind = { location: 'location', department: 'department', leads: 'leads' }[membership] || 'topic';
  const now = nowIso();
  const id = Number(db.prepare('INSERT INTO channels (name, kind, description, membership, location_id, department_id, post_policy, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(name, kind, str(b.description, 200) || null, membership, membership === 'location' ? lid : null, membership === 'department' ? did : null, b.managers_only ? 'managers' : 'everyone', req.user.id, now, now).lastInsertRowid);
  if (membership === 'members') db.prepare('INSERT INTO channel_members (channel_id, user_id, added_at, added_by) VALUES (?,?,?,?)').run(id, req.user.id, now, req.user.id);
  audit.log(req, 'channel.created', { entityType: 'channel', entityId: id, after: { name, membership } });
  res.redirect(`/admin/messages/${id}`);
});
r.get('/admin/messages/export', perm('messages.export'), (req, res) => {
  const { db } = req.app.locals;
  const chans = db.prepare('SELECT * FROM channels ORDER BY kind = \'direct\', name').all();
  res.page({
    title: 'Export Messages',
    body: html`<p><a href="/messages">← Messages</a></p><h1>Export Messages</h1>
    <p class="muted">Exports are for documented business purposes only, under the messaging policy employees were shown. The export, its purpose and who made it are recorded in the audit log.</p>
    <form method="post" action="/admin/messages/export" class="card stack">${csrfField(req)}
      ${field('Conversation', html`<select name="channel" required>${options(chans.map((c) => [c.id, c.kind === 'direct' ? `Private: ${channelName(db, c, 0)}` : c.name]), null, { blank: 'Choose…' })}</select>`)}
      <div class="grid-2">${field('From', html`<input type="date" name="from">`)}${field('To', html`<input type="date" name="to">`)}</div>
      ${field('Purpose', html`<select name="purpose" required>${options(EXPORT_PURPOSES, null, { blank: 'Choose…' })}</select>`)}
      ${field('Details (case number, request or reason)', html`<input name="detail" required maxlength="200">`)}
      <label class="check"><input type="checkbox" name="attachments" value="1" checked> Include photos and documents</label>
      <label class="check"><input type="checkbox" name="confirm" value="1" required> This export is for the purpose stated and follows the company messaging policy. Private conversations are exported only when that purpose requires it.</label>
      <div><button class="btn btn-primary btn-lg">Download ZIP</button></div></form>`,
  });
});
r.post('/admin/messages/export', perm('messages.export'), async (req, res, next) => {
  const { db, audit } = req.app.locals;
  const ch = db.prepare('SELECT * FROM channels WHERE id = ?').get(Number(req.body.channel));
  const purpose = EXPORT_PURPOSES.includes(req.body.purpose) ? req.body.purpose : null; const detail = str(req.body.detail, 200);
  if (!ch || !purpose || !detail || !req.body.confirm) return next(new HttpError(400, 'Choose the conversation, purpose and details, and confirm the policy statement.'));
  const f = { channel: ch.id };
  if (/^\d{4}-\d{2}-\d{2}$/.test(req.body.from || '')) f.from = req.body.from;
  if (/^\d{4}-\d{2}-\d{2}$/.test(req.body.to || '')) f.to = req.body.to;
  try {
    const { pacificDayStartUtc, pacificDayEndUtc } = require('../util');
    const files = req.body.attachments ? db.prepare(`SELECT f.* FROM files f JOIN messages x ON x.id = f.entity_id AND f.entity_type = 'message' WHERE x.channel_id = ? ${f.from ? 'AND x.created_at >= ?' : ''} ${f.to ? 'AND x.created_at < ?' : ''} ORDER BY f.id`)
      .all(...[ch.id, f.from && pacificDayStartUtc(f.from), f.to && pacificDayEndUtc(f.to)].filter(Boolean)).map((row) => ({ folder: 'Attachments', row })) : [];
    const full = `${purpose}: ${detail}`;
    const number = ops.recordPackage(req, { prefix: 'MSGX', key: 'messages.export', title: `Message export ${ch.kind === 'direct' ? '(private)' : ch.name}`, f, count: files.length + 1, purpose: full, entityType: 'channel', entityId: ch.id });
    if (ch.kind === 'direct') audit.log(req, 'messages.private_export', { entityType: 'channel', entityId: ch.id, after: { package: number }, reason: full });
    await ops.sendRecordZip(req, res, { number, filename: `BackBreakersNW_Messages_${number}.zip`, heading: 'Message export', lines: [`Conversation: ${ch.kind === 'direct' ? `Private conversation: ${channelName(db, ch, 0)}` : ch.name}`, `Purpose: ${full}`, 'Removed messages are included with the original text and the reason they were removed.'],
      reports: [['Message history', 'message-history', f]], files });
  } catch (e) { next(e); }
});
r.get('/admin/messages/:id', perm('messages.manage'), (req, res, next) => {
  const { db } = req.app.locals;
  const ch = db.prepare("SELECT * FROM channels WHERE id = ? AND kind <> 'direct'").get(Number(req.params.id));
  if (!ch) return next(new HttpError(404, 'Channel not found.'));
  syncChannel(db, ch);
  const mem = db.prepare('SELECT m.*, u.legal_name, u.preferred_name FROM channel_members m JOIN users u ON u.id = m.user_id WHERE m.channel_id = ? AND m.removed_at IS NULL ORDER BY u.legal_name').all(ch.id);
  const people = db.prepare("SELECT id, legal_name, preferred_name FROM users WHERE status = 'active' ORDER BY legal_name").all().filter((u) => !mem.some((m) => m.user_id === u.id));
  const manual = ch.membership === 'members';
  res.page({
    title: ch.name,
    body: html`<p><a href="/admin/messages">← Manage channels</a></p><div class="page-head"><h1>${ch.name}</h1><a class="btn" href="/messages/${ch.id}">Open channel</a></div>
    <section class="card"><form method="post" action="/admin/messages/${ch.id}/settings" class="stack">${csrfField(req)}
      <div class="grid-2">${field('Name', html`<input name="name" required maxlength="80" value="${ch.name}">`)}${field('Description', html`<input name="description" maxlength="200" value="${ch.description || ''}">`)}</div>
      <label class="check"><input type="checkbox" name="managers_only" value="1" ${ch.post_policy === 'managers' ? 'checked' : ''}> Only management can post</label>
      <label class="check"><input type="checkbox" name="archived" value="1" ${ch.archived_at ? 'checked' : ''}> Archived (read-only; history kept)</label>
      <div><button class="btn">Save</button></div></form></section>
    <section class="card"><h2>Members (${mem.length})</h2>${manual || ch.kind === 'job' ? '' : html`<p class="small muted">Membership updates automatically from employee records.</p>`}
      <ul class="plain">${mem.map((m) => html`<li>${displayName(m)}${manual || ch.kind === 'job' ? html` <form method="post" action="/admin/messages/${ch.id}/members/${m.user_id}/remove" class="inline">${csrfField(req)}<button class="btn btn-sm btn-quiet">Remove</button></form>` : ''}</li>`)}</ul>
      ${manual || ch.kind === 'job' ? html`<form method="post" action="/admin/messages/${ch.id}/members" class="row-form">${csrfField(req)}<select name="user_ids" multiple size="6" aria-label="People to add">${options(people.map((u) => [u.id, displayName(u)]))}</select><button class="btn btn-sm">Add</button></form>` : ''}</section>`,
  });
});
r.post('/admin/messages/:id/settings', perm('messages.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const ch = db.prepare("SELECT * FROM channels WHERE id = ? AND kind <> 'direct'").get(Number(req.params.id));
  const name = str(req.body.name, 80);
  if (!ch || !name) return next(new HttpError(400, 'Name the channel.'));
  const arch = req.body.archived ? ch.archived_at || nowIso() : null;
  db.prepare('UPDATE channels SET name = ?, description = ?, post_policy = ?, archived_at = ?, updated_at = ? WHERE id = ?').run(name, str(req.body.description, 200) || null, req.body.managers_only ? 'managers' : 'everyone', arch, nowIso(), ch.id);
  audit.log(req, 'channel.updated', { entityType: 'channel', entityId: ch.id, before: { name: ch.name, post: ch.post_policy, archived: !!ch.archived_at }, after: { name, post: req.body.managers_only ? 'managers' : 'everyone', archived: !!arch } });
  res.redirect(`/admin/messages/${ch.id}`);
});
r.post('/admin/messages/:id/members', perm('messages.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const ch = db.prepare("SELECT * FROM channels WHERE id = ? AND (membership = 'members' OR kind = 'job') AND kind <> 'direct'").get(Number(req.params.id));
  if (!ch) return next(new HttpError(400, 'Membership for this channel is automatic.'));
  const ids = toArray(req.body.user_ids).map(Number).filter((x) => db.prepare("SELECT 1 FROM users WHERE id = ? AND status = 'active'").get(x));
  const now = nowIso();
  for (const u of ids) { db.prepare('INSERT OR IGNORE INTO channel_members (channel_id, user_id, added_at, added_by) VALUES (?,?,?,?)').run(ch.id, u, now, req.user.id); db.prepare('UPDATE channel_members SET removed_at = NULL, removed_by = NULL WHERE channel_id = ? AND user_id = ?').run(ch.id, u); }
  audit.log(req, 'channel.members_added', { entityType: 'channel', entityId: ch.id, after: { users: ids } });
  res.redirect(`/admin/messages/${ch.id}`);
});
r.post('/admin/messages/:id/members/:uid/remove', perm('messages.manage'), (req, res, next) => {
  const { db, audit } = req.app.locals;
  const ch = db.prepare("SELECT * FROM channels WHERE id = ? AND (membership = 'members' OR kind = 'job') AND kind <> 'direct'").get(Number(req.params.id));
  if (!ch) return next(new HttpError(400, 'Membership for this channel is automatic.'));
  db.prepare('UPDATE channel_members SET removed_at = ?, removed_by = ? WHERE channel_id = ? AND user_id = ?').run(nowIso(), req.user.id, ch.id, Number(req.params.uid));
  audit.log(req, 'channel.member_removed', { entityType: 'channel', entityId: ch.id, after: { user: Number(req.params.uid) } });
  res.redirect(`/admin/messages/${ch.id}`);
});

module.exports = Object.assign(r, { unreadTotal, syncAll, syncChannel, channelName, member, directWith });
