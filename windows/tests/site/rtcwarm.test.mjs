import test from 'node:test';
import assert from 'node:assert/strict';
import { warmRtc } from '../../site/js/ui/rtcwarm.js';

test('WebRTC warm-up: one peer connection, made and closed at once, once per page; never throws', () => {
  const made = [];
  class PC { constructor(...a) { assert.equal(a.length, 0, 'no ICE servers: it never goes on the network'); made.push(this); } close() { this.closed = true; } }
  warmRtc({ PC });
  warmRtc({ PC });
  assert.equal(made.length, 1);
  assert.equal(made[0].closed, true);
  // (Once per page: a browser that refuses changes nothing either.)
  assert.doesNotThrow(() => warmRtc({ PC: class { constructor() { throw new Error('no'); } } }));
});
