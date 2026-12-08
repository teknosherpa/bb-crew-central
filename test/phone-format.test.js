'use strict';
// Kris, 2026-12-07: phone numbers are shown and saved as XXX-XXX-XXXX; a leading 1 on an 11-digit number is dropped.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, as, userId } = require('./helpers');
const { fmtPhone } = require('../src/util');

test('phone numbers are formatted XXX-XXX-XXXX', () => {
  assert.equal(fmtPhone('(360) 555-0142'), '360-555-0142');
  assert.equal(fmtPhone('13605550142'), '360-555-0142');
  assert.equal(fmtPhone('+1 (360) 555-0142'), '360-555-0142');
  assert.equal(fmtPhone('360.555.0142 x12'), '360-555-0142 ext. 12');
  assert.equal(fmtPhone('911'), '911');
  assert.equal(fmtPhone('+44 20 7946 0958'), '+44 20 7946 0958');
});

test('numbers are formatted when saved, including from My Profile', async () => {
  const t = await startApp();
  try {
    const crew = await as(t.base, 'crew');
    await crew.post('/profile/details', { phone: '1 (360) 555-0199', emergency_name: 'Pat', emergency_relation: 'Spouse', emergency_phone: '3605550111' });
    const u = t.db.prepare('SELECT phone, emergency_phone FROM users WHERE id = ?').get(userId(t.db, 'crew'));
    assert.equal(u.phone, '360-555-0199'); assert.equal(u.emergency_phone, '360-555-0111');
  } finally { await t.stop(); }
});
