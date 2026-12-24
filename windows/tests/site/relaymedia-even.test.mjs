// Pictures over the relay go up evenly (ui/relaymedia.js EVEN_MS): two in one refresh of the screen, and the first is never seen.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RelayMedia } from '../../site/js/ui/relaymedia.js';

// Decoded at `came` (ms): when each goes up. On a clock of its own.
async function shown(came, { hidden = false, closeAt = null } = {}) {
  const real = { now: performance.now, set: globalThis.setTimeout, clear: globalThis.clearTimeout, document: globalThis.document };
  let t = 0, timer = null;
  const up = [], put = new Set();
  try {
    performance.now = () => t;
    globalThis.setTimeout = (fn, ms) => (timer = { fn, at: t + ms });
    globalThis.clearTimeout = () => { timer = null; };
    globalThis.document = { hidden };
    const m = Object.assign(Object.create(RelayMedia.prototype), { closed: false, evenMs: 15, upAt: -Infinity, toShow: [], stats: { decoded: 0 },
      canvas: { width: 1, height: 1 }, stream: { getTracks: () => [] }, writing: 0,
      writer: { write: async f => { up.push([f.n, Math.round(t)]); put.add(f.n); }, close: async () => {} } });
    const frame = n => ({ n, displayWidth: 1, displayHeight: 1, close: () => put.add(n) });
    let i = 0;
    for (t = 0; t < 2000; t++) {
      if (t === closeAt) m.close();
      while (timer && timer.at <= t) { const { fn } = timer; timer = null; fn(); for (let k = 0; k < 5; k++) await null; }
      while (i < came.length && came[i] <= t) { m._draw(frame(i++)); for (let k = 0; k < 5; k++) await null; }
    }
  } finally {
    performance.now = real.now; globalThis.setTimeout = real.set; globalThis.clearTimeout = real.clear;
    if (real.document === undefined) delete globalThis.document; else globalThis.document = real.document;
  }
  assert.equal(put.size, came.length, 'every picture shown or given back');
  return up;
}

test('pictures that come evenly, or slower, are shown at once', async () => {
  assert.deepEqual(await shown([0, 17, 33, 50, 100, 133]), [[0, 0], [1, 17], [2, 33], [3, 50], [4, 100], [5, 133]]);
});

test('one hard on the heels of another waits its turn, the order kept, and the wait is made up for', async () => {
  assert.deepEqual(await shown([0, 25, 34, 50, 67]), [[0, 0], [1, 25], [2, 40], [3, 55], [4, 70]]);
  const late = Array.from({ length: 60 }, (_, i) => 40 + i * 17), up = await shown([0, 30, ...late]);
  assert.equal(up.at(-1)[1], late.at(-1), 'no lasting delay');
});

test('nothing waits over 20 ms: what a stall held back goes up at once', async () => {
  const came = [0, 300, 300, 300, 300, 317], up = await shown(came);
  assert.deepEqual(up.map(u => u[0]), [0, 1, 2, 3, 4, 5]);
  assert.ok(up.every(([n, at]) => at - came[n] <= 20), JSON.stringify(up));
});

test('nothing waits on a hidden page, and none is kept when the connection closes', async () => {
  assert.deepEqual(await shown([0, 2, 4], { hidden: true }), [[0, 0], [1, 2], [2, 4]]);
  assert.deepEqual(await shown([0, 5], { closeAt: 10 }), [[0, 0]]);
});
