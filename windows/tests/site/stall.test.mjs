// A picture stuck on a lost packet: the viewer asks for a keyframe sooner than the browser would (site/js/viewer/stall.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { StallWatch, videoCounts, STALL_MS, STALL_CHECK_MS } from '../../site/js/viewer/stall.js';

function watch() {
  let t = 0;
  const w = new StallWatch({ now: () => t });
  // Checks every STALL_CHECK_MS with these counts; returns the times it asked.
  const run = (ms, step) => {
    const asked = [];
    for (const end = t + ms; t < end;) {
      t += STALL_CHECK_MS;
      const [packets, frames] = step(t);
      if (w.check(packets, frames)) asked.push(t);
    }
    return asked;
  };
  return { w, run, now: () => t };
}

test('pictures coming, or a still screen: never asks', () => {
  const { run } = watch();
  assert.deepEqual(run(5000, t => [t, t / 16]), []);
  assert.deepEqual(run(5000, () => [5000, 5000 / 16]), [], 'nothing arriving and nothing shown is a still screen');
});

test('packets arriving and nothing decoded: asks once it has lasted STALL_MS, then waits longer each time', () => {
  const { run } = watch();
  run(1000, t => [t, Math.floor(t / 16)]);
  const asked = run(12000, t => [t, 62]);
  assert.ok(asked[0] - 1000 >= STALL_MS && asked[0] - 1000 <= STALL_MS + 2 * STALL_CHECK_MS, `first ask at ${asked[0]}`);
  const gaps = asked.slice(1).map((a, i) => a - asked[i]);
  assert.ok(gaps.length >= 2 && gaps.every((g, i) => i === 0 || g >= gaps[i - 1]), `gaps grow: ${gaps}`);
  assert.ok(gaps[0] >= 1500, `${gaps}`);
});

test('a stall that goes quiet is still asked about; pictures again reset the wait', () => {
  const { run } = watch();
  run(1000, t => [t, Math.floor(t / 16)]);
  run(400, t => [t, 62]);
  const asked = run(1000, () => [1400, 62]);
  assert.equal(asked.length, 1, 'packets stopped, but the picture is still stuck');
  run(2000, t => [t, Math.floor(t / 16)]);
  const again = run(1200, t => [t, 300]);
  assert.equal(again.length, 1, 'a new stall after pictures came back is asked about at the first wait');
});

test('counts come from the video inbound-rtp report', () => {
  const report = new Map([
    ['a', { type: 'inbound-rtp', kind: 'audio', packetsReceived: 9, framesDecoded: undefined }],
    ['v', { type: 'inbound-rtp', kind: 'video', packetsReceived: 120, framesDecoded: 30 }],
  ]);
  assert.deepEqual(videoCounts(report), { packets: 120, frames: 30 });
  assert.equal(videoCounts(new Map()), null);
});
