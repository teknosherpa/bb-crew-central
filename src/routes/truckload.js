'use strict';
// Crew Games: Load the Truck (Kris, 2026-12-16). A single-player falling-block game: boxes and furniture in the seven
// standard four-block shapes drop into a moving truck; full rows get strapped down and cleared. The game runs in the
// browser (public/load-the-truck.js); the server keeps scores in game_scores (game = 'load-the-truck').
const express = require('express');
const { html, nowIso, displayName, HttpError } = require('../util');
const { empty } = require('../ui');

const r = express.Router();
// Green round icon in front of a Crew Games heading (Kris, 2026-12-16)
const gi = (name) => html`<span class="game-ico">${require('../layout').icon(name)}</span>`;
const GAME = 'load-the-truck';
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const gate = (req, res, next) => (req.app.locals.settings().games_enabled !== '0' ? next() : next(new HttpError(404, 'Crew Games are turned off.')));
const MAX = 10000000;
const best = (db, uid) => db.prepare('SELECT MAX(score) AS s FROM game_scores WHERE game = ? AND user_id = ?').get(GAME, uid).s || 0;
const leaders = (db) => db.prepare(`SELECT u.id, u.legal_name, u.preferred_name, MAX(s.score) AS score FROM game_scores s JOIN users u ON u.id = s.user_id
  WHERE s.game = ? AND u.status = 'active' GROUP BY u.id ORDER BY score DESC, MIN(s.created_at) LIMIT 10`).all(GAME);

r.get('/games/load-the-truck', login, gate, (req, res) => {
  const { db } = req.app.locals; const me = req.user.id; const top = leaders(db);
  const btn = (act, label, text) => html`<button type="button" class="btn lt-btn" data-lt="${act}" aria-label="${label}">${text}</button>`;
  res.page({
    title: 'Load the Truck',
    body: html`<p><a href="/games">← Crew Games</a></p>
    <section class="card"><h1 class="game-h">${gi('box')}Load the Truck</h1>
      <p class="small muted">Pack each load in tight. A full row gets strapped down and cleared. Don't let it reach the doors! Tap the truck to turn a load, swipe to slide it, or use the buttons. On a keyboard: arrows, and space to drop.</p>
      <div class="lt-wrap">
        <canvas id="load-the-truck" class="lt-canvas" width="340" height="690" data-best="${best(db, me)}" data-csrf="${req.session ? req.session.csrf : ''}" aria-label="Load the Truck game"></canvas>
        <div class="lt-side"><div class="lt-stat"><span>Score</span><b id="lt-score">0</b></div><div class="lt-stat"><span>Rows</span><b id="lt-rows">0</b></div>
          <div class="lt-stat"><span>Level</span><b id="lt-level">1</b></div><div class="lt-stat"><span>Your best</span><b id="lt-best">${best(db, me)}</b></div>
          <div class="lt-stat"><span>Next load</span><canvas id="lt-next" width="96" height="72" aria-hidden="true"></canvas><small id="lt-next-name"></small></div></div>
      </div>
      <div class="lt-pad">${btn('left', 'Slide left', '◀')}${btn('rotate', 'Turn', '⟳')}${btn('right', 'Slide right', '▶')}${btn('down', 'Drop faster', '▼')}${btn('drop', 'Drop all the way', '⤓')}${btn('pause', 'Pause', 'Ⅱ')}</div>
    </section>
    <section class="card"><h2 class="game-h">${gi('trophy')}Crew High Scores</h2>${top.length ? html`<ol class="th-board">${top.map((u) => html`<li${u.id === me ? html` class="me"` : ''}><span>${displayName(u)}</span><b>${u.score}</b></li>`)}</ol>` : empty('No scores yet. Be the first!')}</section>
    <p class="small muted">Please play on breaks, never while driving or on a job.</p>
    <script src="/load-the-truck.js?v=5" defer></script>`,
  });
});

r.post('/games/load-the-truck/score', login, gate, (req, res) => {
  const { db } = req.app.locals; const score = Number(req.body.score); const rows = Number(req.body.rows || 0);
  if (!Number.isInteger(score) || score < 0 || score > MAX || !Number.isInteger(rows) || rows < 0 || rows > 100000) return res.status(400).json({ error: 'Bad score.' });
  if (score > 0) db.prepare('INSERT INTO game_scores (game, user_id, score, detail, created_at) VALUES (?,?,?,?,?)').run(GAME, req.user.id, score, JSON.stringify({ rows }), nowIso());
  res.json({ best: best(db, req.user.id) });
});

module.exports = Object.assign(r, { best });
