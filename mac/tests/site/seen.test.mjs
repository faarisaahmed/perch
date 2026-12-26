import test from 'node:test';
import assert from 'node:assert/strict';
import { readStats, seenReport, noteFreeze, freezesAgo } from '../../site/js/viewer/stats.js';

const report = (t, v) => [{ type: 'inbound-rtp', kind: 'video', timestamp: t, ...v },
  { type: 'candidate-pair', nominated: true, state: 'succeeded', currentRoundTripTime: 0.04 }];

test('what the viewer showed, for the Mac\'s log: frames, kbit/s, loss, freezes, jitter buffer and decode over 20 s', () => {
  const a = readStats(report(1000, { bytesReceived: 0, packetsReceived: 1000, packetsLost: 10, framesDecoded: 100,
    frameWidth: 1280, frameHeight: 800, freezeCount: 1, totalFreezesDuration: 0.5, jitterBufferDelay: 2, jitterBufferEmittedCount: 100,
    totalDecodeTime: 0.2 }));
  const b = readStats(report(21000, { bytesReceived: 10_000_000, packetsReceived: 10900, packetsLost: 110, framesDecoded: 1300,
    frameWidth: 1280, frameHeight: 800, freezeCount: 3, totalFreezesDuration: 1.25, jitterBufferDelay: 20, jitterBufferEmittedCount: 1300,
    totalDecodeTime: 2.6 }));
  assert.deepEqual(seenReport(a, b, { pingMs: 41.6 }), {
    t: 'seen', s: 20, fps: 60, kbps: 4000, w: 1280, h: 800, loss: 1, fz: 2, fzMs: 750, jb: 15, dec: 2, ping: 42,
  });
  assert.equal(seenReport(null, b), null, 'nothing to compare with yet');
});

test('when each freeze was noticed goes with the report; a browser that counts none sends nothing', () => {
  const at = (t, freezes, more = { totalFreezesDuration: freezes / 5 }) => readStats(report(t, { framesDecoded: t, freezeCount: freezes, ...more }));
  let times = [], prev = null;
  for (const s of [at(1000, 0), at(2000, 1), at(3000, 1), at(4000, 3), at(21000, 3)]) { times = noteFreeze(times, prev, s); prev = s; }
  assert.deepEqual(freezesAgo(times, 21000), { fzAgo: [19000, 17000] });
  assert.deepEqual(freezesAgo(noteFreeze([], at(1000, 0, {}), at(2000, 1, {})), 2000), {});
});

test('over the relay (no freeze or jitter buffer numbers from its player): frames and kbit/s only', () => {
  const relay = (t, frames, bytes) => readStats(new Map([['relay-video', { type: 'inbound-rtp', kind: 'video', timestamp: t,
    bytesReceived: bytes, packetsReceived: frames, packetsLost: 0, framesDecoded: frames, frameWidth: 640, frameHeight: 400 }]]));
  assert.deepEqual(seenReport(relay(0, 0, 0), relay(20000, 600, 2_500_000)), { t: 'seen', s: 20, fps: 30, kbps: 1000, w: 640, h: 400, loss: 0 });
});
