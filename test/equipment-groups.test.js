'use strict';
// Equipment catalogue and standard lists are grouped by category in collapsible sections.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as } = require('./helpers');

test('catalogue and standard lists show one collapsible group per category', async () => {
  const t = await startApp();
  try {
    const owner = await as(t.base, 'owner');
    await owner.post('/admin/equipment/catalog', { category: 'Zeta Supplies', name: 'Shrink wrap', consumable: '1' });
    await owner.post('/admin/equipment/catalog', { category: 'Alpha Safety', name: 'Fire extinguisher', safety: '1' });
    const page = (await owner.get('/admin/equipment/catalog')).text;
    const cats = [...page.matchAll(/<details class="cat-group" open><summary>([^<]+?) </g)].map((m) => m[1]);
    assert.ok(cats.includes('Zeta Supplies') && cats.includes('Alpha Safety'));
    assert.deepEqual(cats, [...cats].sort((a, b) => a.localeCompare(b)), 'categories in alphabetical order');
    assert.match(page, /data-expand-all/);
    await owner.post('/admin/equipment/profiles', { name: 'Test truck list' });
    const lists = (await owner.get('/admin/equipment/profiles')).text;
    assert.match(lists, /<details class="cat-group" open><summary>Alpha Safety/);
    assert.match(lists, /name="q_\d+"/);
  } finally { await t.stop(); }
});
