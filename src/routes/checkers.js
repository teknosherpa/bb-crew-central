'use strict';
// Crew Games: Checkers (Kris, 2026-12-14). Standard American rules on an 8 x 8 board: black moves first, jumps are required,
// a jumping piece keeps jumping while it can, and a man that reaches the far row becomes a king (which ends the turn).
// The server checks every move. Player 1 (the challenger) is black at the bottom; player 2 is red.
const express = require('express');
const { html, nowIso, displayName, HttpError } = require('../util');
const { csrfField, pill } = require('../ui');

const r = express.Router();
// Green round icon in front of a Crew Games heading (Kris, 2026-12-16)
const gi = (name) => html`<span class="game-ico">${require('../layout').icon(name)}</span>`;
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const START = (() => { let b = ''; for (let row = 0; row < 8; row++) for (let col = 0; col < 8; col++) b += (row + col) % 2 === 1 ? (row < 3 ? 'r' : row > 4 ? 'b' : '.') : '.'; return b; })();
const colorOf = (p) => (p === '.' ? null : p.toLowerCase());
const isKing = (p) => p === 'B' || p === 'R';
const rc = (sq) => [Math.floor(sq / 8), sq % 8];
const sqOf = (row, col) => (row >= 0 && row < 8 && col >= 0 && col < 8 ? row * 8 + col : -1);
const label = (sq) => { const [row, col] = rc(sq); return `${'ABCDEFGH'[col]}${8 - row}`; };

function pieceMoves(board, sq) {
  const p = board[sq]; const me = colorOf(p); if (!me) return { steps: [], jumps: [] };
  const dirs = isKing(p) ? [-1, 1] : me === 'b' ? [-1] : [1];
  const [row, col] = rc(sq); const steps = []; const jumps = [];
  for (const dr of dirs) for (const dc of [-1, 1]) {
    const a = sqOf(row + dr, col + dc); if (a < 0) continue;
    if (board[a] === '.') steps.push(a);
    else if (colorOf(board[a]) !== me) { const b = sqOf(row + 2 * dr, col + 2 * dc); if (b >= 0 && board[b] === '.') jumps.push({ to: b, over: a }); }
  }
  return { steps, jumps };
}
// Every legal move for a colour: [{from, to, over}]. Jumps are required when any exist.
function legalMoves(board, color, jumping = null) {
  const all = []; let anyJump = false;
  for (let sq = 0; sq < 64; sq++) {
    if (colorOf(board[sq]) !== color || (jumping !== null && sq !== jumping)) continue;
    const m = pieceMoves(board, sq);
    m.jumps.forEach((j) => { anyJump = true; all.push({ from: sq, to: j.to, over: j.over }); });
    if (jumping === null) m.steps.forEach((to) => all.push({ from: sq, to, over: null }));
  }
  return anyJump ? all.filter((m) => m.over !== null) : jumping !== null ? [] : all;
}
function applyMove(board, m) {
  const b = board.split(''); let p = b[m.from]; b[m.from] = '.';
  if (m.over !== null) b[m.over] = '.';
  const [row] = rc(m.to); let crowned = false;
  if ((p === 'b' && row === 0) || (p === 'r' && row === 7)) { p = p.toUpperCase(); crowned = true; }
  b[m.to] = p;
  return { board: b.join(''), crowned };
}

const enabled = (req) => req.app.locals.settings().games_enabled !== '0';
const gate = (req, res, next) => (enabled(req) ? next() : next(new HttpError(404, 'Crew Games are turned off.')));
const nameOf = (db, id) => { const u = db.prepare('SELECT legal_name, preferred_name FROM users WHERE id = ?').get(id); return u ? displayName(u) : 'Former employee'; };
const colorFor = (g, uid) => (g.p1 === uid ? 'b' : g.p2 === uid ? 'r' : null);
function load(req, id) {
  const g = req.app.locals.db.prepare('SELECT * FROM checkers_games WHERE id = ?').get(Number(id));
  if (!g || !colorFor(g, req.user.id)) throw new HttpError(404, 'Game not found.');
  return g;
}
const upd = (db, id, sets, vals) => db.prepare(`UPDATE checkers_games SET ${sets}, updated_at = ? WHERE id = ?`).run(...vals, nowIso(), id);
const J = (s, d) => { try { return JSON.parse(s); } catch { return d; } };

function myGames(db, uid) {
  return db.prepare("SELECT * FROM checkers_games WHERE (p1 = ? OR p2 = ?) AND status NOT IN ('declined','cancelled') ORDER BY (status = 'done'), updated_at DESC LIMIT 40").all(uid, uid)
    .map((g) => ({ id: g.id, link: `/games/checkers/${g.id}`, opponent: g.p1 === uid ? g.p2 : g.p1, status: g.status, winner: g.winner,
      yourMove: (g.status === 'invited' && g.p2 === uid) || (g.status === 'active' && g.turn === uid), updated_at: g.updated_at }));
}

r.post('/games/checkers', login, gate, (req, res, next) => {
  const { db, svc } = req.app.locals; const opp = Number(req.body.opponent);
  if (!opp || opp === req.user.id || !db.prepare("SELECT 1 FROM users WHERE id = ? AND status = 'active'").get(opp)) return next(new HttpError(400, 'Choose a coworker to challenge.'));
  const open = db.prepare("SELECT id FROM checkers_games WHERE ((p1 = ? AND p2 = ?) OR (p1 = ? AND p2 = ?)) AND status IN ('invited','active')").get(req.user.id, opp, opp, req.user.id);
  if (open) return res.redirect(`/games/checkers/${open.id}`);
  const now = nowIso();
  const id = Number(db.prepare("INSERT INTO checkers_games (p1, p2, status, board, created_at, updated_at) VALUES (?,?, 'invited', ?, ?, ?)").run(req.user.id, opp, START, now, now).lastInsertRowid);
  svc.notify([opp], { kind: 'game', title: `${displayName(req.user)} challenged you to Checkers`, body: 'Tap to accept or decline.', link: `/games/checkers/${id}` });
  res.redirect(`/games/checkers/${id}`);
});

function boardView(req, g, color, { selected, moves }) {
  const flip = color === 'r';
  const targets = new Map(moves.filter((m) => m.from === selected).map((m) => [m.to, m]));
  const movable = new Set(moves.map((m) => m.from));
  const last = J(g.last_move, null); const lastSq = new Set(last ? [last.from, last.to] : []);
  const order = []; for (let i = 0; i < 64; i++) order.push(flip ? 63 - i : i);
  return html`<div class="ck-board" role="grid" aria-label="Checkers board">${order.map((sq) => {
    const [row, col] = rc(sq); const dark = (row + col) % 2 === 1; const p = g.board[sq];
    const cls = `ck-sq${dark ? ' dark' : ''}${sq === selected ? ' sel' : ''}${lastSq.has(sq) ? ' last' : ''}`;
    const piece = p !== '.' ? html`<span class="ck-p ${colorOf(p) === 'b' ? 'black' : 'red'}${isKing(p) ? ' king' : ''}">${isKing(p) ? '♔' : ''}</span>` : '';
    if (targets.has(sq)) return html`<button class="${cls} target" name="to" value="${sq}" form="ck-move" aria-label="Move to ${label(sq)}"></button>`;
    if (movable.has(sq)) return html`<a class="${cls} movable" href="/games/checkers/${g.id}?from=${sq}" aria-label="Select piece on ${label(sq)}">${piece}</a>`;
    return html`<span class="${cls}" aria-label="${label(sq)}">${piece}</span>`;
  })}</div>${selected !== null ? html`<form method="post" action="/games/checkers/${g.id}/move" id="ck-move">${csrfField(req)}<input type="hidden" name="from" value="${selected}"></form>` : ''}`;
}

r.get('/games/checkers/:id', login, gate, (req, res, next) => {
  const { db } = req.app.locals;
  let g; try { g = load(req, req.params.id); } catch (e) { return next(e); }
  const color = colorFor(g, req.user.id); const oppId = color === 'b' ? g.p2 : g.p1; const oppName = nameOf(db, oppId);
  const count = (c) => [...g.board].filter((p) => colorOf(p) === c).length;
  let body; let refresh = 0;
  if (g.status === 'invited') {
    body = color === 'r' ? html`<p><b>${oppName}</b> challenged you to Checkers. You'd play red.</p><div class="btn-row">
        <form method="post" action="/games/checkers/${g.id}/accept" class="inline">${csrfField(req)}<button class="btn btn-primary">Accept</button></form>
        <form method="post" action="/games/checkers/${g.id}/decline" class="inline">${csrfField(req)}<button class="btn">No thanks</button></form></div>`
      : html`<p>Waiting for <b>${oppName}</b> to accept. You'll play black and move first.</p><form method="post" action="/games/checkers/${g.id}/cancel">${csrfField(req)}<button class="btn btn-quiet btn-sm">Cancel challenge</button></form>`;
    refresh = color === 'b' ? 20 : 0;
  } else {
    const myTurn = g.status === 'active' && g.turn === req.user.id;
    const moves = myTurn ? legalMoves(g.board, color, g.jumping) : [];
    let selected = g.jumping !== null && myTurn ? g.jumping : Number.isInteger(Number(req.query.from)) && req.query.from !== undefined ? Number(req.query.from) : null;
    if (selected !== null && !moves.some((m) => m.from === selected)) selected = null;
    if (selected === null && myTurn) { const froms = [...new Set(moves.map((m) => m.from))]; if (froms.length === 1) selected = froms[0]; }
    const mustJump = moves.some((m) => m.over !== null);
    const last = J(g.last_move, null);
    body = html`${g.status === 'done' ? html`<div class="notice ${g.winner === req.user.id ? 'ok' : 'info'}"><b>${g.winner === req.user.id ? 'You won!' : `${oppName} won this one.`}</b></div>`
        : myTurn ? html`<div class="notice ok"><b>Your move.</b> ${g.jumping !== null ? 'Keep jumping with the same piece.' : mustJump ? 'You have a jump, and jumps are required.' : selected === null ? 'Tap one of your pieces.' : 'Tap a highlighted square to move there.'}</div>`
          : html`<div class="notice info">Waiting for ${oppName} to move.</div>`}
      ${last ? html`<p class="small">${last.by === req.user.id ? 'You' : oppName} moved ${label(last.from)} → ${label(last.to)}${last.captured ? ' and jumped a piece' : ''}${last.crowned ? ', and got a king' : ''}.</p>` : ''}
      <p class="small"><span class="ck-p black mini"></span> Black (${g.p1 === req.user.id ? 'you' : oppName}): ${count('b')} · <span class="ck-p red mini"></span> Red (${g.p2 === req.user.id ? 'you' : oppName}): ${count('r')}</p>
      ${boardView(req, g, color, { selected, moves })}
      ${myTurn && selected !== null && g.jumping === null ? html`<p><a class="small" href="/games/checkers/${g.id}">Pick a different piece</a></p>` : ''}
      ${g.status === 'active' ? html`<form method="post" action="/games/checkers/${g.id}/cancel">${csrfField(req)}<button class="btn btn-quiet btn-sm" data-confirm="Give up this game? ${oppName} wins.">Give up</button></form>`
        : html`<form method="post" action="/games/checkers" class="inline">${csrfField(req)}<input type="hidden" name="opponent" value="${oppId}"><button class="btn btn-primary">Rematch</button></form>`}`;
    refresh = g.status === 'active' && !myTurn ? 15 : 0;
  }
  res.page({ title: `Checkers vs ${oppName}`, refresh, body: html`<p><a href="/games">← Crew Games</a></p><section class="card"><h1 class="game-h">${gi('checkers')}Checkers vs ${oppName}</h1>${body}</section>` });
});

function act(fn) {
  return (req, res, next) => {
    let g; try { g = load(req, req.params.id); } catch (e) { return next(e); }
    try { fn(req, g, colorFor(g, req.user.id)); } catch (e) { return next(e); }
    res.redirect(`/games/checkers/${g.id}`);
  };
}
r.post('/games/checkers/:id/accept', login, gate, act((req, g, color) => {
  if (g.status !== 'invited' || color !== 'r') throw new HttpError(400, 'This challenge is no longer open.');
  upd(req.app.locals.db, g.id, "status = 'active', turn = ?", [g.p1]);
  req.app.locals.svc.notify([g.p1], { kind: 'game', title: 'Checkers: your move', body: `${displayName(req.user)} accepted. You're black and go first.`, link: `/games/checkers/${g.id}` });
}));
r.post('/games/checkers/:id/decline', login, gate, act((req, g, color) => {
  if (g.status !== 'invited' || color !== 'r') throw new HttpError(400, 'This challenge is no longer open.');
  upd(req.app.locals.db, g.id, "status = 'declined'", []);
}));
r.post('/games/checkers/:id/cancel', login, gate, act((req, g, color) => {
  const { db, svc } = req.app.locals;
  if (g.status === 'invited') { upd(db, g.id, "status = 'cancelled'", []); return; }
  if (g.status !== 'active') throw new HttpError(400, 'This game is already over.');
  const opp = color === 'b' ? g.p2 : g.p1;
  upd(db, g.id, "status = 'done', winner = ?, turn = NULL, jumping = NULL", [opp]);
  svc.notify([opp], { kind: 'game', title: `${displayName(req.user)} gave up. You win at Checkers!`, body: null, link: `/games/checkers/${g.id}` });
}));
r.post('/games/checkers/:id/move', login, gate, act((req, g, color) => {
  const { db, svc } = req.app.locals;
  if (g.status !== 'active' || g.turn !== req.user.id) throw new HttpError(400, "It isn't your turn.");
  const from = Number(req.body.from); const to = Number(req.body.to);
  const m = legalMoves(g.board, color, g.jumping).find((x) => x.from === from && x.to === to);
  if (!m) throw new HttpError(400, "That move isn't allowed. Remember, jumps are required.");
  const { board, crowned } = applyMove(g.board, m);
  const opp = color === 'b' ? g.p2 : g.p1; const oppColor = color === 'b' ? 'r' : 'b';
  const last = JSON.stringify({ by: req.user.id, from, to, captured: m.over !== null, crowned });
  // Keep jumping with the same piece if it can (but crowning ends the turn).
  if (m.over !== null && !crowned && pieceMoves(board, to).jumps.length) {
    upd(db, g.id, 'board = ?, jumping = ?, last_move = ?, moves = moves + 1', [board, to, last]);
    return;
  }
  if (!legalMoves(board, oppColor).length) {
    upd(db, g.id, "board = ?, jumping = NULL, last_move = ?, moves = moves + 1, status = 'done', winner = ?, turn = NULL", [board, last, req.user.id]);
    svc.notify([opp], { kind: 'game', title: `${displayName(req.user)} won at Checkers`, body: 'Tap for a rematch.', link: `/games/checkers/${g.id}` });
    return;
  }
  upd(db, g.id, 'board = ?, jumping = NULL, last_move = ?, moves = moves + 1, turn = ?', [board, last, opp]);
  svc.notify([opp], { kind: 'game', title: 'Checkers: your move', body: `${displayName(req.user)} moved ${label(from)} → ${label(to)}${m.over !== null ? ' and jumped your piece' : ''}.`, link: `/games/checkers/${g.id}` });
}));

module.exports = Object.assign(r, { START, legalMoves, applyMove, pieceMoves, myGames });
