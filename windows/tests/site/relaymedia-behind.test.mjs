// Over the relay, when the picture skips ahead to a keyframe (ui/relaymedia.js _fallenBehind): a device that can't
// keep up, not a burst of frames a stall on the way held back. latency.bench.mjs over the relay with 0.9 s holds every
// 8 s, 3 runs each: 5.9-6.0 s frozen in 30 s and 4 keyframes asked for, before; 4.7-5.1 s and none, after.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RelayMedia } from '../../site/js/ui/relaymedia.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));

test('a burst of held-back frames is decoded, not skipped; a queue that stays long is skipped', async () => {
  const m = { decoder: { decodeQueueSize: 0 }, behindSince: null };
  const behind = q => { m.decoder.decodeQueueSize = q; return RelayMedia.prototype._fallenBehind.call(m); };
  assert.equal(behind(3), false);
  assert.equal(behind(12), false, 'a stall\'s frames all at once: decode them');
  assert.equal(behind(2), false, 'gone in a moment');
  assert.equal(behind(12), false);
  await sleep(300);
  assert.equal(behind(9), true, 'still behind after 250 ms: a device that can\'t keep up, so skip to a keyframe');
  assert.equal(behind(9), false, 'and the wait starts again');
  assert.equal(behind(80), true, 'this many waiting: skip at once');
});
