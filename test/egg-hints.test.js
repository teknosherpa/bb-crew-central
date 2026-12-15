'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as } = require('./helpers');

let t;
test.before(async () => { t = await startApp(); });
test.after(async () => { await t.stop(); });

test('easter egg hints show until the person finds Crew Games', async () => {
  const crew = await as(t.base, 'crew'); const owner = await as(t.base, 'owner');
  const { EGG_HINTS } = require('../src/layout');
  const hint = (text) => (text.match(/<p class="egg-hint">([^<]*)<\/p>/) || [])[1];
  t.app.locals.eggHintRate = 0;
  assert.equal(hint((await crew.get('/')).text), undefined, 'hints are occasional');
  t.app.locals.eggHintRate = 1;
  const h = hint((await crew.get('/')).text);
  assert.ok(h && EGG_HINTS.map((x) => x.replace(/'/g, '&#39;')).includes(h), 'a hint from the list');
  assert.match((await crew.get('/no-such-page')).text, /the logo might know/);
  const games = (await crew.get('/games')).text;
  assert.equal(hint(games), undefined, 'no hint on the games page itself');
  assert.match(games, /You are the first one on the crew to find it/);
  assert.equal(hint((await crew.get('/')).text), undefined, 'no more hints once found');
  assert.ok(hint((await owner.get('/')).text), 'others still get hints');
  assert.match((await owner.get('/games')).text, /2 crew members have found it/);
  await owner.post('/admin/settings/games', {});
  assert.equal(hint((await owner.get('/')).text), undefined, 'no hints when games are off');
  t.app.locals.eggHintRate = undefined;
});
