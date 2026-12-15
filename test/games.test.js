'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, userId } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

test('crew games: Fleet Battle from challenge to win, server-side rules, hidden switch', async () => {
  const crew = await as(t.base, 'crew'); const junk = await as(t.base, 'junk'); const owner = await as(t.base, 'owner');
  const G = require('../src/routes/games');
  const f = G.randomFleet(); const all = f.flatMap((s) => s.cells);
  assert.equal(all.length, 17); assert.equal(new Set(all).size, 17);
  assert.doesNotMatch((await crew.get('/')).text, /href="\/games"/, 'not in the menu');
  assert.equal((await crew.get('/games')).status, 200);
  const r = await crew.post('/games/fleet', { opponent: userId(t.db, 'junk') });
  const id = Number(r.location.match(/(\d+)$/)[1]);
  assert.match((await junk.get(`/games/fleet/${id}`)).text, /Accept/);
  assert.equal((await crew.post(`/games/fleet/${id}/accept`, {})).status, 400, 'challenger cannot accept');
  await junk.post(`/games/fleet/${id}/accept`, {});
  await crew.post(`/games/fleet/${id}/shuffle`, {});
  await crew.post(`/games/fleet/${id}/ready`, {}); await junk.post(`/games/fleet/${id}/ready`, {});
  let g = t.db.prepare('SELECT * FROM fleet_battles WHERE id = ?').get(id);
  assert.equal(g.status, 'active'); assert.equal(g.turn, g.p1);
  // The opponent's ships are never sent to the browser
  const pg = await crew.get(`/games/fleet/${id}`);
  assert.equal((pg.text.match(/fb-c ship/g) || []).length, 17, 'only my own 17 ship cells are drawn');
  await crew.post(`/games/fleet/${id}/fire`, { cell: JSON.parse(g.p2_ships)[0].cells[0] }); await junk.post(`/games/fleet/${id}/fire`, { cell: 99 - 0 });
  assert.match((await crew.get(`/games/fleet/${id}`)).text, /class="fb-c hit"/, 'a hit on a hidden truck shows as a hit');
  assert.equal((await junk.post(`/games/fleet/${id}/fire`, { cell: 0 })).status, 400, 'not their turn');
  const target = JSON.parse(g.p2_ships).flatMap((s) => s.cells);
  const misses = [...Array(100).keys()].filter((c) => c !== 99 && !JSON.parse(g.p1_ships).flatMap((s) => s.cells).includes(c));
  let mi = 0;
  for (let k = 1; k < target.length; k++) {
    assert.equal((await crew.post(`/games/fleet/${id}/fire`, { cell: target[k] })).status, 302);
    if (k < target.length - 1) await junk.post(`/games/fleet/${id}/fire`, { cell: misses[mi++] });
  }
  g = t.db.prepare('SELECT * FROM fleet_battles WHERE id = ?').get(id);
  assert.equal(g.status, 'done'); assert.equal(g.winner, userId(t.db, 'crew'));
  assert.match((await crew.get(`/games/fleet/${id}`)).text, /You won/);
  assert.equal((await crew.post(`/games/fleet/${id}/fire`, { cell: 99 })).status, 400);
  // Owner can switch it off
  assert.equal((await crew.post('/admin/settings/games', {})).status, 403);
  await owner.post('/admin/settings/games', {});
  assert.equal((await crew.get('/games')).status, 404);
});
