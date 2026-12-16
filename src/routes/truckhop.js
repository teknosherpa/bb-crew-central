'use strict';
// Crew Games: Truck Hop (Kris, 2026-12-14). A single-player game: the moving truck drives on its own and the player
// jumps over boxes and cones. The game runs in the browser (public/truck-hop.js); the server only keeps scores.
const express = require('express');
const { html, nowIso, displayName, HttpError } = require('../util');
const { empty } = require('../ui');

const r = express.Router();
// Green round icon in front of a Crew Games heading (Kris, 2026-12-16)
const gi = (name) => html`<span class="game-ico">${require('../layout').icon(name)}</span>`;
const login = (req, res, next) => req.app.locals.auth.requireLogin(req, res, next);
const gate = (req, res, next) => (req.app.locals.settings().games_enabled !== '0' ? next() : next(new HttpError(404, 'Crew Games are turned off.')));
const MAX = 1000000;
const best = (db, uid) => db.prepare('SELECT MAX(score) AS s FROM truck_hop_scores WHERE user_id = ?').get(uid).s || 0;
const leaders = (db) => db.prepare(`SELECT u.id, u.legal_name, u.preferred_name, MAX(s.score) AS score FROM truck_hop_scores s JOIN users u ON u.id = s.user_id
  WHERE u.status = 'active' GROUP BY u.id ORDER BY score DESC, MIN(s.created_at) LIMIT 10`).all();

r.get('/games/truck-hop', login, gate, (req, res) => {
  const { db } = req.app.locals; const me = req.user.id; const top = leaders(db);
  res.page({
    title: 'Truck Hop',
    body: html`<p><a href="/games">← Crew Games</a></p>
    <section class="card"><h1 class="game-h">${gi('truck')}Truck Hop</h1>
      <p class="small muted">Tap the game (or press the space bar) to jump. Hold a little longer to jump higher. It speeds up as you go.</p>
      <div class="th-wrap"><canvas id="truck-hop" class="th-canvas" width="600" height="250" data-best="${best(db, me)}" data-csrf="${req.session ? req.session.csrf : ''}" aria-label="Truck Hop game. Tap to jump."></canvas></div>
    </section>
    <section class="card"><h2 class="game-h">${gi('trophy')}Crew High Scores</h2>${top.length ? html`<ol class="th-board">${top.map((u) => html`<li${u.id === me ? html` class="me"` : ''}><span>${displayName(u)}</span><b>${u.score}</b></li>`)}</ol>` : empty('No scores yet. Be the first!')}</section>
    <p class="small muted">Please play on breaks, never while driving or on a job.</p>
    <script src="/truck-hop.js?v=1" defer></script>`,
  });
});

r.post('/games/truck-hop/score', login, gate, (req, res) => {
  const { db } = req.app.locals; const score = Number(req.body.score);
  if (!Number.isInteger(score) || score < 0 || score > MAX) return res.status(400).json({ error: 'Bad score.' });
  if (score > 0) db.prepare('INSERT INTO truck_hop_scores (user_id, score, created_at) VALUES (?,?,?)').run(req.user.id, score, nowIso());
  res.json({ best: best(db, req.user.id) });
});

module.exports = Object.assign(r, { best });
