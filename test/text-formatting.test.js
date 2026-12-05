'use strict';
// Basic text formatting (bold, italic, underline, bullet and numbered lists) in message and description boxes.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as } = require('./helpers');
const { rich, plain } = require('../src/util');

test('formatting marks become bold, italic, underline and lists, and nothing else gets through', () => {
  const out = String(rich('Hi **team**, this is *new* and __important__.\nNext line <script>alert(1)</script>\n\n- one\n- **two**\n\n1. first\n2. second'));
  assert.match(out, /<b>team<\/b>/); assert.match(out, /<i>new<\/i>/); assert.match(out, /<u>important<\/u>/);
  assert.match(out, /<br>Next line &lt;script&gt;/);
  assert.match(out, /<ul><li>one<\/li><li><b>two<\/b><\/li><\/ul>/);
  assert.match(out, /<ol><li>first<\/li><li>second<\/li><\/ol>/);
  assert.doesNotMatch(out, /<script/);
  assert.equal(String(rich('2*3*4 and snake_case__name')), '<div class="rich"><p>2*3*4 and snake_case__name</p></div>');
  assert.equal(String(rich('**<img src=x onerror=alert(1)>**')), '<div class="rich"><p><b>&lt;img src=x onerror=alert(1)&gt;</b></p></div>');
  assert.equal(plain('**Bold** *it* __u__'), 'Bold it u');
});

test('announcements and messages show formatting and have the formatting buttons', async () => {
  const t = await startApp();
  try {
    const owner = await as(t.base, 'owner');
    const form = (await owner.get('/admin/announcements/new')).text;
    assert.match(form, /<textarea data-rich name="body"/);
    const ch = t.db.prepare("SELECT id FROM channels WHERE kind = 'company' AND archived_at IS NULL LIMIT 1").get();
    assert.ok(ch, "owner is in a channel"); {
      assert.match((await owner.get(`/messages/${ch.id}`)).text, /<textarea data-rich name="body"/);
      await owner.post(`/messages/${ch.id}`, { body: 'Bring **straps** and:\n- blankets\n- dolly' });
      const page = (await owner.get(`/messages/${ch.id}`)).text;
      assert.match(page, /Bring <b>straps<\/b> and:<\/p><ul><li>blankets<\/li><li>dolly<\/li><\/ul>/);
    }
  } finally { await t.stop(); }
});
