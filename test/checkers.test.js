'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, userId } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

// Build a 64-character board from {square: piece}
const B = (m) => { const b = Array(64).fill('.'); for (const [k, v] of Object.entries(m)) b[Number(k)] = v; return b.join(''); };

test('checkers rules: opening moves, forced jumps, crowning', () => {
  const C = require('../src/routes/checkers');
  assert.equal(C.START.replace(/\./g, '').length, 24);
  assert.equal(C.legalMoves(C.START, 'b').length, 7, 'black has 7 opening moves');
  assert.equal(C.legalMoves(C.START, 'r').length, 7);
  const forced = C.legalMoves(B({ 42: 'b', 46: 'b', 33: 'r' }), 'b');
  assert.deepEqual(forced, [{ from: 42, to: 24, over: 33 }], 'only the jump is allowed');
  assert.equal(C.applyMove(B({ 10: 'b' }), { from: 10, to: 1, over: null }).board[1], 'B', 'crowned on the far row');
  assert.equal(C.legalMoves(B({ 10: 'B' }), 'b').length, 4, 'kings move both ways');
});

test('checkers games: challenge, play, multi-jump, win, shared games list', async () => {
  const crew = await as(t.base, 'crew'); const junk = await as(t.base, 'junk'); const owner = await as(t.base, 'owner');
  const page = (await crew.get('/games')).text;
  assert.match(page, /Fleet Battle/); assert.match(page, /Checkers/); assert.match(page, /action="\/games\/checkers"/);
  const r = await crew.post('/games/checkers', { opponent: userId(t.db, 'junk') });
  const id = Number(r.location.match(/(\d+)$/)[1]);
  assert.equal((await crew.post('/games/checkers', { opponent: userId(t.db, 'junk') })).location, `/games/checkers/${id}`, 'one open game per pair');
  assert.match((await junk.get('/games')).text, /Checkers<\/b> vs/);
  assert.equal((await crew.post(`/games/checkers/${id}/accept`, {})).status, 400, 'challenger cannot accept');
  await junk.post(`/games/checkers/${id}/accept`, {});
  const row = () => t.db.prepare('SELECT * FROM checkers_games WHERE id = ?').get(id);
  assert.equal(row().status, 'active'); assert.equal(row().turn, userId(t.db, 'crew'));
  assert.equal((await junk.post(`/games/checkers/${id}/move`, { from: 21, to: 28 })).status, 400, 'not their turn');
  assert.equal((await crew.post(`/games/checkers/${id}/move`, { from: 40, to: 32 })).status, 400, 'not a legal move');
  assert.match((await crew.get(`/games/checkers/${id}?from=42`)).text, /ck-sq dark target/);
  await crew.post(`/games/checkers/${id}/move`, { from: 42, to: 35 });
  assert.equal(row().turn, userId(t.db, 'junk')); assert.equal(row().board[35], 'b');
  assert.match((await junk.get(`/games/checkers/${id}`)).text, /Your move/);

  // Forced double jump for black
  t.db.prepare('UPDATE checkers_games SET board = ?, turn = ?, jumping = NULL WHERE id = ?').run(B({ 42: 'b', 46: 'b', 33: 'r', 17: 'r', 5: 'r' }), userId(t.db, 'crew'), id);
  assert.equal((await crew.post(`/games/checkers/${id}/move`, { from: 46, to: 37 })).status, 400, 'jumps are required');
  await crew.post(`/games/checkers/${id}/move`, { from: 42, to: 24 });
  assert.equal(row().jumping, 24); assert.equal(row().turn, userId(t.db, 'crew'), 'keeps jumping');
  assert.match((await crew.get(`/games/checkers/${id}`)).text, /Keep jumping/);
  await crew.post(`/games/checkers/${id}/move`, { from: 24, to: 10 });
  let g = row(); assert.equal(g.jumping, null); assert.equal(g.turn, userId(t.db, 'junk'));
  assert.equal(g.board[33], '.'); assert.equal(g.board[17], '.'); assert.equal(g.board[10], 'b');

  // Win by taking the last piece
  t.db.prepare('UPDATE checkers_games SET board = ?, turn = ?, jumping = NULL WHERE id = ?').run(B({ 42: 'b', 33: 'r' }), userId(t.db, 'crew'), id);
  await crew.post(`/games/checkers/${id}/move`, { from: 42, to: 24 });
  g = row(); assert.equal(g.status, 'done'); assert.equal(g.winner, userId(t.db, 'crew'));
  assert.match((await crew.get(`/games/checkers/${id}`)).text, /You won/);
  assert.match((await crew.get('/games')).text, /1 win, 0 losses/);
  assert.equal((await crew.post(`/games/checkers/${id}/move`, { from: 24, to: 17 })).status, 400);

  // Giving up hands the win to the other player
  const r2 = await junk.post('/games/checkers', { opponent: userId(t.db, 'crew') });
  const id2 = Number(r2.location.match(/(\d+)$/)[1]);
  await crew.post(`/games/checkers/${id2}/accept`, {});
  await crew.post(`/games/checkers/${id2}/cancel`, {});
  assert.equal(t.db.prepare('SELECT winner FROM checkers_games WHERE id = ?').get(id2).winner, userId(t.db, 'junk'));

  // Strangers can't see the game; the Owner switch hides it
  const lead = await as(t.base, 'lead');
  assert.equal((await lead.get(`/games/checkers/${id}`)).status, 404);
  await owner.post('/admin/settings/games', {});
  assert.equal((await crew.get(`/games/checkers/${id}`)).status, 404);
});

test('truck hop: single-player game, scores and crew high scores', async () => {
  const crew = await as(t.base, 'crew'); const junk = await as(t.base, 'junk');
  t.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('games_enabled', '1')").run();
  const list = await crew.get('/games');
  assert.equal(list.status, 200); assert.match(list.text, /Truck Hop/); assert.match(list.text, /href="\/games\/truck-hop"/);
  const pg = await crew.get('/games/truck-hop');
  assert.match(pg.text, /<canvas id="truck-hop"/); assert.match(pg.text, /src="\/truck-hop.js/); assert.match(pg.text, /No scores yet/);
  assert.equal((await crew.post('/games/truck-hop/score', { score: 'abc' })).status, 400);
  assert.equal((await crew.post('/games/truck-hop/score', { score: 5000000 })).status, 400);
  const s1 = await crew.post('/games/truck-hop/score', { score: 120 }); assert.equal(s1.status, 200); assert.equal(JSON.parse(s1.text).best, 120);
  assert.equal(JSON.parse((await crew.post('/games/truck-hop/score', { score: 80 })).text).best, 120, 'best is kept');
  await junk.post('/games/truck-hop/score', { score: 300 });
  const board = (await crew.get('/games/truck-hop')).text;
  const scores = [...board.split('class="th-board"')[1].matchAll(/<b>(\d+)<\/b>/g)].map((m) => Number(m[1]));
  assert.deepEqual(scores, [300, 120], 'higher score listed first');
  assert.match((await crew.get('/games')).text, /Your best: 120/);
  const js = await crew.get('/truck-hop.js?v=1'); assert.equal(js.status, 200);
});

test('load the truck: single-player packing game with crew high scores', async () => {
  const crew = await as(t.base, 'crew'); const junk = await as(t.base, 'junk');
  t.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('games_enabled', '1')").run();
  const list = (await crew.get('/games')).text;
  assert.match(list, /Load the Truck/); assert.match(list, /href="\/games\/load-the-truck"/);
  const pg = await crew.get('/games/load-the-truck');
  assert.equal(pg.status, 200); assert.match(pg.text, /<canvas id="load-the-truck"/); assert.match(pg.text, /src="\/load-the-truck.js/);
  assert.equal((await crew.post('/games/load-the-truck/score', { score: -5 })).status, 400);
  assert.equal(JSON.parse((await crew.post('/games/load-the-truck/score', { score: 1500, rows: 12 })).text).best, 1500);
  assert.equal(JSON.parse((await crew.post('/games/load-the-truck/score', { score: 400, rows: 3 })).text).best, 1500);
  await junk.post('/games/load-the-truck/score', { score: 2200, rows: 18 });
  const board = (await crew.get('/games/load-the-truck')).text;
  const scores = [...board.split('class="th-board"')[1].matchAll(/<b>(\d+)<\/b>/g)].map((m) => Number(m[1]));
  assert.deepEqual(scores, [2200, 1500]);
  assert.match((await crew.get('/games')).text, /Your best: 1500/);
  assert.equal((await crew.get('/load-the-truck.js?v=2')).status, 200);
});
