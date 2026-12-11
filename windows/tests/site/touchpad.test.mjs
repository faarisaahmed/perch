import test from 'node:test';
import assert from 'node:assert/strict';
import { touchpadOn } from '../../site/js/viewer/touchpad.js';

test('touchpad mode: on by default on a phone, off on a tablet or with a mouse, and a choice always counts', () => {
  const iphone = { width: 430, height: 932 }, ipad = { width: 820, height: 1180 };
  assert.equal(touchpadOn({ touchFirst: true, screen: iphone }), true, 'a phone');
  assert.equal(touchpadOn({ touchFirst: true, screen: { width: 932, height: 430 } }), true, 'a phone on its side');
  assert.equal(touchpadOn({ touchFirst: true, screen: ipad }), false, 'a tablet');
  assert.equal(touchpadOn({ touchFirst: false, screen: iphone }), false, 'a mouse first');
  assert.equal(touchpadOn({ touchFirst: true, pref: false, screen: iphone }), false, 'turned off on a phone');
  assert.equal(touchpadOn({ touchFirst: true, pref: true, screen: ipad }), true, 'turned on on a tablet');
});
