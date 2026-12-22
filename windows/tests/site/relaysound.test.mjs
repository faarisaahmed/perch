// Sound over the relay catches up after a stall by leaving tiny bits out, far enough apart not to be heard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RelayMedia } from '../../site/js/ui/relaymedia.js';

test('after a stall, the sound is shortened now and then, not every packet in a row', () => {
  let now = 0;
  const ac = { get currentTime() { return now; }, createBuffer: (c, n, r) => ({ duration: n / r, copyToChannel() {} }),
    createBufferSource: () => ({ connect() {}, start() {}, stop() {} }) };
  const m = Object.create(RelayMedia.prototype);
  Object.assign(m, { log() {}, closed: false, stats: {},
    audio: { ac, dest: {}, playAt: 0, waiting: [], least: Infinity, since: 0, spare: 0 } });
  const tone = k => Float32Array.from({ length: 960 }, (_, i) => 0.3 * Math.sin(2 * Math.PI * 220 * (k * 960 + i) / 48000));
  const cuts = [];
  let waited = 0;
  for (let k = 0; k < 500; k++) { // ten seconds, everything held for 150 ms at 5 s
    const due = k * 0.02;
    now = due > 5 && due < 5.15 ? 5.15 : due;
    const n = m.audio.cuts ?? 0;
    m._playPlanes([tone(k), tone(k)], 48000);
    if ((m.audio.cuts ?? 0) > n) cuts.push(due);
    if (due > 5.2 && due < 5.3) waited = m.audio.playAt - now;
  }
  assert.ok(waited > 0.1, `the stall left a queue: ${waited}`);
  assert.ok(cuts.length >= 5, `it catches up: ${cuts.length} cuts`);
  for (let i = 1; i < cuts.length; i++) assert.ok(cuts[i] - cuts[i - 1] >= 0.079, `apart: ${cuts}`);
  assert.ok(m.audio.playAt - now < 0.1, `caught up within 5 s: ${m.audio.playAt - now} s waiting`);
  assert.equal(m.audio.gaps, 1, 'the stall itself, counted');
});
