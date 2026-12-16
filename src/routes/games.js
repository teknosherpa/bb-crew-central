'use strict';
// Crew Games: Fleet Battle. Two coworkers each hide five ships on a 10 x 10 grid and take turns calling shots (Kris, 2026-12-14).
// Everything is decided on the server, so nobody can peek at the other player's ships. Just for fun: no points, nothing in personnel records.
const express = require('express');
const crypto = require('crypto');
const { html, nowIso, fmtDateTime, displayName, HttpError } = require('../util');
const { csrfField, options, field, empty, pill } = require('../ui');

const r = express.Router();
// Green round icon in front of a Crew Games heading (Kris, 2026-12-16)
const gi = (name) => html`<span class="game-ico">${require('../layout').icon(name)}</span>`;
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const N = 10;
const ROWS = 'ABCDEFGHIJ';
const SHIPS = [['Semi trailer', 5], ['26 ft box truck', 4], ['16 ft box truck', 3], ['Cargo van', 3], ['Pickup', 2]];
const cellName = (c) => `${ROWS[Math.floor(c / N)]}${(c % N) + 1}`;
const J = (s, d) => { try { return JSON.parse(s); } catch { return d; } };

function randomFleet() {
  for (;;) {
    const used = new Set(); const fleet = []; let ok = true;
    for (const [name, len] of SHIPS) {
      let placed = false;
      for (let tries = 0; tries < 200 && !placed; tries++) {
        const horiz = crypto.randomInt(2) === 0;
        const r0 = crypto.randomInt(horiz ? N : N - len + 1); const c0 = crypto.randomInt(horiz ? N - len + 1 : N);
        const cells = Array.from({ length: len }, (_, k) => (horiz ? r0 * N + c0 + k : (r0 + k) * N + c0));
        if (cells.some((x) => used.has(x))) continue;
        cells.forEach((x) => used.add(x)); fleet.push({ name, cells }); placed = true;
      }
      if (!placed) { ok = false; break; }
    }
    if (ok) return fleet;
  }
}
const enabled = (req) => req.app.locals.settings().games_enabled !== '0';
const side = (g, uid) => (g.p1 === uid ? 'p1' : g.p2 === uid ? 'p2' : null);
const other = (s) => (s === 'p1' ? 'p2' : 'p1');
function load(req, id) {
  const g = req.app.locals.db.prepare('SELECT * FROM fleet_battles WHERE id = ?').get(Number(id));
  if (!g || !side(g, req.user.id)) throw new HttpError(404, 'Game not found.');
  return g;
}
const nameOf = (db, id) => { const u = db.prepare('SELECT legal_name, preferred_name FROM users WHERE id = ?').get(id); return u ? displayName(u) : 'Former employee'; };
const sunkShips = (fleet, shots) => fleet.filter((s) => s.cells.every((c) => shots.includes(c)));
const STATUS = { invited: ['Waiting for an answer', 'important'], setup: ['Placing ships', 'info'], active: ['In play', 'ok'], done: ['Finished', 'muted'], declined: ['Declined', 'muted'], cancelled: ['Cancelled', 'muted'] };

function gate(req, res, next) { if (!enabled(req)) return next(new HttpError(404, 'Crew Games are turned off.')); next(); }

// Fleet Battle's own games, in the shape every game in the registry below uses.
function fleetGames(db, me) {
  return db.prepare("SELECT * FROM fleet_battles WHERE (p1 = ? OR p2 = ?) AND status NOT IN ('declined','cancelled') ORDER BY (status = 'done'), updated_at DESC LIMIT 40").all(me, me)
    .map((g) => ({ id: g.id, link: `/games/fleet/${g.id}`, opponent: g.p1 === me ? g.p2 : g.p1, status: g.status, winner: g.winner,
      yourMove: (g.status === 'invited' && g.p2 === me) || (g.status === 'setup' && !g[`${side(g, me)}_ready`]) || (g.status === 'active' && g.turn === me), updated_at: g.updated_at }));
}

// The Crew Games list. To add a game: write its routes file (challenge at POST `challenge`, play at /games/<key>/:id),
// export myGames(db, userId) returning {id, link, opponent, status, winner, yourMove, updated_at}, and add one entry here.
// A single-player game sets solo: true, play: its page, and best(db, userId) for the score shown on its card.
const GAMES = [
  { key: 'fleet', name: 'Fleet Battle', icon: 'target', challenge: '/games/fleet', myGames: fleetGames,
    blurb: "Hide your five trucks on a 10 × 10 lot, then take turns calling spots to find your coworker's trucks. First to find all five wins." },
  { key: 'checkers', name: 'Checkers', icon: 'checkers', challenge: '/games/checkers', myGames: (db, me) => require('./checkers').myGames(db, me),
    blurb: 'The classic board game. Move diagonally, jump to capture, and reach the far side to get a king. Jumps are required. Take all their pieces or leave them stuck to win.' },
  { key: 'load-the-truck', name: 'Load the Truck', icon: 'box', solo: true, play: '/games/load-the-truck', best: (db, me) => require('./truckload').best(db, me),
    blurb: 'Just you. Boxes and furniture drop into the back of a BackBreakers truck. Turn and slide each load so it packs in tight. Fill a whole row wall to wall and it gets strapped down and cleared.' },
  { key: 'truck-hop', name: 'Truck Hop', icon: 'truck', solo: true, play: '/games/truck-hop', best: (db, me) => require('./truckhop').best(db, me),
    blurb: 'Just you. Keep the moving truck rolling by jumping over boxes and cones. It gets faster the longer you go. Beat the crew high score.' },
];

r.get('/games', login, gate, (req, res) => {
  const { db } = req.app.locals; const me = req.user.id;
  db.prepare('INSERT OR IGNORE INTO egg_found (user_id, found_at) VALUES (?, ?)').run(me, nowIso());
  const finders = db.prepare("SELECT COUNT(*) AS n FROM egg_found e JOIN users u ON u.id = e.user_id WHERE u.status = 'active'").get().n;
  const people = db.prepare("SELECT id, legal_name, preferred_name FROM users WHERE status = 'active' AND id <> ? AND email <> 'deleted-employee@invalid' ORDER BY legal_name").all(me);
  const all = GAMES.filter((game) => game.myGames).flatMap((game) => game.myGames(db, me).map((g) => ({ ...g, game })));
  all.sort((a, b) => (a.status === 'done') - (b.status === 'done') || (b.yourMove - a.yourMove) || String(b.updated_at).localeCompare(String(a.updated_at)));
  const cards = GAMES.map((game) => {
    if (game.solo) {
      const b = game.best(db, me);
      return html`<section class="card game-card"><h2 class="game-h">${gi(game.icon || 'gamepad')}${game.name}</h2><p>${game.blurb}</p>
        <a class="btn btn-primary" href="${game.play}">Play</a>${b ? html` <span class="small muted">Your best: ${b}</span>` : ''}</section>`;
    }
    const done = all.filter((g) => g.game === game && g.status === 'done'); const wins = done.filter((g) => g.winner === me).length;
    return html`<section class="card game-card"><h2 class="game-h">${gi(game.icon || 'gamepad')}${game.name}</h2><p>${game.blurb}</p>
      <form method="post" action="${game.challenge}" class="row-form">${csrfField(req)}<select name="opponent" required aria-label="Coworker to challenge at ${game.name}">${options(people.map((u) => [u.id, displayName(u)]), null, { blank: 'Choose a coworker…' })}</select><button class="btn btn-primary">Challenge</button></form>
      ${done.length ? html`<p class="small muted">Your record: ${wins} win${wins === 1 ? '' : 's'}, ${done.length - wins} loss${done.length - wins === 1 ? '' : 'es'}.</p>` : ''}</section>`;
  });
  res.page({
    title: 'Crew Games',
    body: html`<div class="page-head"><div><div class="muted small">Just for fun</div><h1 class="game-h">${gi('gamepad')}Crew Games</h1></div></div>
    <p class="muted">Challenge a coworker and take your turn whenever you have a minute. The app tells the other player when it's their move.</p>
    <section class="card"><h2 class="game-h">${gi('trophy')}My Games</h2>${all.length ? html`<ul class="list">${all.slice(0, 60).map((g) => html`<li><a href="${g.link}"><b>${g.game.name}</b> vs ${nameOf(db, g.opponent)}</a>
      ${g.yourMove ? pill('Your move', 'urgent') : pill(...(STATUS[g.status] || [g.status, 'muted']))}${g.status === 'done' ? html` <span class="small muted">${g.winner === me ? 'You won' : 'You lost'}</span>` : ''}</li>`)}</ul>` : empty('No games yet. Pick a game below.')}</section>
    <div class="game-grid">${cards}</div>
    <p class="small muted">You found the secret! ${finders === 1 ? 'You are the first one on the crew to find it.' : `${finders} crew members have found it so far.`} Keep it between us.</p>
    <p class="small muted">Please play on breaks, never while driving or on a job.</p>`,
  });
});

r.post('/games/fleet', login, gate, (req, res, next) => {
  const { db, svc } = req.app.locals; const opp = Number(req.body.opponent);
  if (!opp || opp === req.user.id || !db.prepare("SELECT 1 FROM users WHERE id = ? AND status = 'active'").get(opp)) return next(new HttpError(400, 'Choose a coworker to challenge.'));
  const open = db.prepare("SELECT id FROM fleet_battles WHERE ((p1 = ? AND p2 = ?) OR (p1 = ? AND p2 = ?)) AND status IN ('invited','setup','active')").get(req.user.id, opp, opp, req.user.id);
  if (open) return res.redirect(`/games/fleet/${open.id}`);
  const now = nowIso();
  const id = Number(db.prepare("INSERT INTO fleet_battles (p1, p2, status, p1_ships, created_at, updated_at) VALUES (?,?, 'invited', ?, ?, ?)").run(req.user.id, opp, JSON.stringify(randomFleet()), now, now).lastInsertRowid);
  svc.notify([opp], { kind: 'game', title: `${displayName(req.user)} challenged you to Fleet Battle`, body: 'Tap to accept or decline.', link: `/games/fleet/${id}` });
  res.redirect(`/games/fleet/${id}`);
});

function grid(cells, { shots, fleet = null, hits = null, fire = null, req = null, gameId = null }) {
  const own = new Map(); (fleet || []).forEach((s) => s.cells.forEach((c) => own.set(c, s)));
  const sunk = new Set(); (fleet || []).forEach((s) => { if (s.cells.every((c) => shots.includes(c))) s.cells.forEach((c) => sunk.add(c)); });
  return html`<div class="fb-wrap"><div class="fb-grid" role="grid">
    <span></span>${Array.from({ length: N }, (_, k) => html`<span class="fb-h">${k + 1}</span>`)}
    ${Array.from({ length: N }, (_, row) => html`<span class="fb-h">${ROWS[row]}</span>${Array.from({ length: N }, (_, col) => {
      const c = row * N + col; const shot = shots.includes(c); const ship = own.get(c); const isHit = shot && (hits ? hits.has(c) : !!ship);
      const cls = `fb-c${ship && !shot ? ' ship' : ''}${isHit ? ' hit' : ''}${shot && !isHit ? ' miss' : ''}${sunk.has(c) ? ' sunk' : ''}`;
      const mark = shot ? (isHit ? '✕' : '•') : '';
      if (fire && !shot) return html`<button class="${cls} fire" name="cell" value="${c}" form="fire-${gameId}" aria-label="Fire at ${cellName(c)}"></button>`;
      return html`<span class="${cls}" aria-label="${cellName(c)}${shot ? (isHit ? ' hit' : ' miss') : ''}">${mark}</span>`;
    })}`)}</div>${fire ? html`<form method="post" action="/games/fleet/${gameId}/fire" id="fire-${gameId}">${csrfField(req)}</form>` : ''}</div>`;
}

r.get('/games/fleet/:id', login, gate, (req, res, next) => {
  const { db } = req.app.locals;
  let g; try { g = load(req, req.params.id); } catch (e) { return next(e); }
  const me = side(g, req.user.id); const op = other(me); const oppName = nameOf(db, g[op]);
  const myFleet = J(g[`${me}_ships`], []); const opFleet = J(g[`${op}_ships`], []);
  const myShots = J(g[`${me}_shots`], []); const opShots = J(g[`${op}_shots`], []);
  let body; let refresh = 0;
  if (g.status === 'invited') {
    body = me === 'p2' ? html`<p><b>${oppName}</b> challenged you to Fleet Battle.</p><div class="btn-row">
        <form method="post" action="/games/fleet/${g.id}/accept" class="inline">${csrfField(req)}<button class="btn btn-primary">Accept</button></form>
        <form method="post" action="/games/fleet/${g.id}/decline" class="inline">${csrfField(req)}<button class="btn">No thanks</button></form></div>`
      : html`<p>Waiting for <b>${oppName}</b> to accept your challenge.</p><form method="post" action="/games/fleet/${g.id}/cancel">${csrfField(req)}<button class="btn btn-quiet btn-sm">Cancel challenge</button></form>`;
    refresh = me === 'p1' ? 20 : 0;
  } else if (g.status === 'setup') {
    const ready = g[`${me}_ready`];
    body = ready ? html`<p>Your trucks are parked. Waiting for <b>${oppName}</b> to finish placing theirs.</p>${grid(null, { shots: [], fleet: myFleet })}`
      : html`<p>Here's where your trucks are parked. Shuffle until you like it, then lock it in. ${oppName} can't see this.</p>
        ${grid(null, { shots: [], fleet: myFleet })}
        <div class="btn-row"><form method="post" action="/games/fleet/${g.id}/shuffle" class="inline">${csrfField(req)}<button class="btn">Shuffle</button></form>
        <form method="post" action="/games/fleet/${g.id}/ready" class="inline">${csrfField(req)}<button class="btn btn-primary">Lock in and play</button></form></div>`;
    refresh = ready ? 20 : 0;
  } else {
    const myTurn = g.status === 'active' && g.turn === req.user.id;
    const theySunk = sunkShips(opFleet, myShots); const iLost = sunkShips(myFleet, opShots);
    const last = J(g.last_move, null);
    body = html`${g.status === 'done' ? html`<div class="notice ${g.winner === req.user.id ? 'ok' : 'info'}"><b>${g.winner === req.user.id ? `You won! You found all of ${oppName}'s trucks.` : `${oppName} won this one.`}</b></div>`
        : myTurn ? html`<div class="notice ok"><b>Your move.</b> Tap a spot on ${oppName}'s lot.</div>` : html`<div class="notice info">Waiting for ${oppName} to take a shot.</div>`}
      ${last ? html`<p class="small">${last.by === req.user.id ? 'You' : oppName} fired at ${cellName(last.cell)}: <b>${last.hit ? (last.sunk ? `hit and found the ${last.sunk}!` : 'hit!') : 'miss.'}</b></p>` : ''}
      <div class="fb-boards"><section><h3>${oppName}'s lot <span class="small muted">${theySunk.length} of ${SHIPS.length} found</span></h3>
        ${grid(null, { shots: myShots, fleet: g.status === 'done' ? opFleet : opFleet.filter((s) => s.cells.every((c) => myShots.includes(c))), hits: new Set(opFleet.flatMap((s) => s.cells).filter((c) => myShots.includes(c))), fire: myTurn, req, gameId: g.id })}
        ${theySunk.length ? html`<p class="small muted">Found: ${theySunk.map((s) => s.name).join(', ')}</p>` : ''}</section>
      <section><h3>Your lot <span class="small muted">${iLost.length} of ${SHIPS.length} found by ${oppName}</span></h3>${grid(null, { shots: opShots, fleet: myFleet })}</section></div>
      <p class="small muted">✕ hit · • miss</p>
      ${g.status === 'active' ? html`<form method="post" action="/games/fleet/${g.id}/cancel">${csrfField(req)}<button class="btn btn-quiet btn-sm" data-confirm="Give up this game? ${oppName} wins.">Give up</button></form>` : html`<form method="post" action="/games/fleet" class="inline">${csrfField(req)}<input type="hidden" name="opponent" value="${g[op]}"><button class="btn btn-primary">Rematch</button></form>`}`;
    refresh = g.status === 'active' && !myTurn ? 15 : 0;
  }
  res.page({ title: `Fleet Battle vs ${oppName}`, refresh, body: html`<p><a href="/games">← Crew Games</a></p><section class="card"><h1 class="game-h">${gi('target')}Fleet Battle vs ${oppName}</h1>${body}</section>` });
});

function act(fn) {
  return (req, res, next) => {
    let g; try { g = load(req, req.params.id); } catch (e) { return next(e); }
    try { fn(req, g, side(g, req.user.id)); } catch (e) { return next(e); }
    res.redirect(`/games/fleet/${g.id}`);
  };
}
const upd = (db, id, sets, vals) => db.prepare(`UPDATE fleet_battles SET ${sets}, updated_at = ? WHERE id = ?`).run(...vals, nowIso(), id);
r.post('/games/fleet/:id/accept', login, gate, act((req, g, me) => {
  if (g.status !== 'invited' || me !== 'p2') throw new HttpError(400, 'This challenge is no longer open.');
  upd(req.app.locals.db, g.id, "status = 'setup', p2_ships = ?", [JSON.stringify(randomFleet())]);
  req.app.locals.svc.notify([g.p1], { kind: 'game', title: `${displayName(req.user)} accepted your Fleet Battle challenge`, body: 'Place your trucks and lock them in.', link: `/games/fleet/${g.id}` });
}));
r.post('/games/fleet/:id/decline', login, gate, act((req, g, me) => {
  if (g.status !== 'invited' || me !== 'p2') throw new HttpError(400, 'This challenge is no longer open.');
  upd(req.app.locals.db, g.id, "status = 'declined'", []);
}));
r.post('/games/fleet/:id/cancel', login, gate, act((req, g, me) => {
  const { db, svc } = req.app.locals;
  if (['invited', 'setup'].includes(g.status)) { upd(db, g.id, "status = 'cancelled'", []); return; }
  if (g.status !== 'active') throw new HttpError(400, 'This game is already over.');
  upd(db, g.id, "status = 'done', winner = ?, turn = NULL", [g[other(me)]]);
  svc.notify([g[other(me)]], { kind: 'game', title: `${displayName(req.user)} gave up. You win Fleet Battle!`, body: null, link: `/games/fleet/${g.id}` });
}));
r.post('/games/fleet/:id/shuffle', login, gate, act((req, g, me) => {
  if (g.status !== 'setup' || g[`${me}_ready`]) throw new HttpError(400, 'Your trucks are already locked in.');
  upd(req.app.locals.db, g.id, `${me}_ships = ?`, [JSON.stringify(randomFleet())]);
}));
r.post('/games/fleet/:id/ready', login, gate, act((req, g, me) => {
  const { db, svc } = req.app.locals;
  if (g.status !== 'setup') throw new HttpError(400, 'This game is not in setup.');
  upd(db, g.id, `${me}_ready = 1`, []);
  const fresh = db.prepare('SELECT * FROM fleet_battles WHERE id = ?').get(g.id);
  if (fresh.p1_ready && fresh.p2_ready) {
    upd(db, g.id, "status = 'active', turn = ?", [g.p1]);
    svc.notify([g.p1], { kind: 'game', title: 'Fleet Battle: your move', body: `Both lots are set. You go first against ${nameOf(db, g.p2)}.`, link: `/games/fleet/${g.id}` });
  }
}));
r.post('/games/fleet/:id/fire', login, gate, act((req, g, me) => {
  const { db, svc } = req.app.locals;
  if (g.status !== 'active' || g.turn !== req.user.id) throw new HttpError(400, "It isn't your turn.");
  const cell = Number(req.body.cell);
  const shots = J(g[`${me}_shots`], []);
  if (!Number.isInteger(cell) || cell < 0 || cell >= N * N || shots.includes(cell)) throw new HttpError(400, 'Pick a spot you have not tried yet.');
  shots.push(cell);
  const fleet = J(g[`${other(me)}_ships`], []);
  const ship = fleet.find((s) => s.cells.includes(cell));
  const sunk = ship && ship.cells.every((c) => shots.includes(c)) ? ship.name : null;
  const won = sunkShips(fleet, shots).length === fleet.length;
  const opp = g[other(me)];
  const last = JSON.stringify({ by: req.user.id, cell, hit: !!ship, sunk });
  if (won) {
    upd(db, g.id, `${me}_shots = ?, status = 'done', winner = ?, turn = NULL, last_move = ?`, [JSON.stringify(shots), req.user.id, last]);
    svc.notify([opp], { kind: 'game', title: `${displayName(req.user)} won Fleet Battle`, body: 'Tap for a rematch.', link: `/games/fleet/${g.id}` });
  } else {
    upd(db, g.id, `${me}_shots = ?, turn = ?, last_move = ?`, [JSON.stringify(shots), opp, last]);
    svc.notify([opp], { kind: 'game', title: 'Fleet Battle: your move', body: `${displayName(req.user)} fired at ${cellName(cell)} and ${ship ? (sunk ? `found your ${sunk}!` : 'hit!') : 'missed.'}`, link: `/games/fleet/${g.id}` });
  }
}));

// Owner switch
r.post('/admin/settings/games', login, (req, res, next) => {
  if (!req.user.isOwner) return next(new HttpError(403, 'Only Owners can change this.'));
  const v = req.body.games_enabled ? '1' : '0';
  req.app.locals.db.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('games_enabled', ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by").run(v, nowIso(), req.user.id);
  req.app.locals.audit.log(req, 'settings.changed', { entityType: 'settings', after: { games_enabled: v } });
  res.flash('ok', v === '1' ? 'Crew Games are on.' : 'Crew Games are off.');
  res.redirect('/admin/settings');
});

module.exports = Object.assign(r, { randomFleet, SHIPS, N, GAMES });
