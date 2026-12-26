// The pretend network the latency bench and tests put between the Mac and the viewer (src/netem.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseNetem, netemSend } from '../src/netem.mjs';
import { loadConfig } from '../src/config.mjs';

test('netem: parsed only in test mode, and a bad spec is refused', () => {
  assert.equal(loadConfig({ PERCH_TEST_NETEM: 'rate=1000' }).netem, null, 'ignored outside test mode');
  assert.equal(loadConfig({ PERCH_TEST: '1', PERCH_TEST_NETEM: 'rate=1000,delay=20' }).netem.rate, 1000);
  assert.throws(() => parseNetem('rate=fast'), /bad rate=fast/);
  assert.throws(() => parseNetem('speed=1'), /bad speed=1/);
  assert.equal(parseNetem(''), null);
});

test('netem: a slow link queues packets behind each other, drops past its buffer, and keeps order', t => {
  // A pretend clock: by the real one, a busy CI machine was 20 ms late and stopped a release (December 2026).
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let ms = 0;
  const got = [];
  const send = netemSend(d => { got.push([d[0], ms]); }, parseNetem('rate=800,queue=100,delay=5,jitter=3'), { now: () => ms });
  // 20 packets of 1000 bytes on an 800 kbit/s link: 10 ms each, so the buffer (100 ms) holds about ten.
  for (let i = 0; i < 20; i++) send(Buffer.alloc(1000, i));
  while (ms < 250) { ms++; t.mock.timers.tick(1); }
  assert.equal(send.stats.dropped, 9);
  assert.deepEqual(got.map(g => g[0]), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'in order');
  const last = got.at(-1)[1];
  assert.ok(last >= 114 && last <= 120, `the last one waited its turn: ${last} ms`);
});

test('netem: a blink loses everything for its length, once (or every blinkEvery ms)', () => {
  let t = 0;
  const got = [];
  const send = netemSend(d => { got.push(d[0]); }, parseNetem('blink=300,blinkAt=1000'), { now: () => t });
  for (let i = 0; i < 30; i++) { t = i * 100; send(Buffer.from([i])); }
  assert.deepEqual([...Array(30).keys()].filter(i => !got.includes(i)), [10, 11, 12], 'gone from 1000 to 1300 ms');
  assert.equal(send.stats.blinked, 3);
  t = 0; got.length = 0;
  const again = netemSend(d => { got.push(d[0]); }, parseNetem('blink=100,blinkAt=500,blinkEvery=1000'), { now: () => t });
  for (let i = 0; i < 30; i++) { t = i * 100; again(Buffer.from([i])); }
  assert.deepEqual([...Array(30).keys()].filter(i => !got.includes(i)), [5, 15, 25]);
});

test('netem: jitter delays packets in bursts and never lets one overtake another', async () => {
  const got = [];
  const send = netemSend(d => { got.push(d.readUInt32BE(0)); return Promise.resolve(); }, parseNetem('delay=5,jitter=40'));
  for (let n = 0; n < 300;) {
    for (let i = 0; i < 5; i++, n++) { const b = Buffer.alloc(100); b.writeUInt32BE(n, 0); send(b); }
    await new Promise(r => setTimeout(r, 3));
  }
  await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(got, Array.from({ length: 300 }, (_, i) => i));
});

test('netem: a delay that wanders keeps each value for a while, and the order', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let ms = 0;
  const late = [], order = [];
  const send = netemSend(([i, at]) => { late.push(ms - at); order.push(i); }, parseNetem('delay=10,wander=80,wanderEvery=1000'), { now: () => ms, random: (k => () => [0.9, 0.5, 0.5, 0.1, 0.5][k++ % 5])(0) });
  for (let i = 0; i < 400; i++) { send([i, ms]); ms += 10; t.mock.timers.tick(10); }
  ms += 200; t.mock.timers.tick(200);
  assert.deepEqual(order, order.toSorted((a, b) => a - b));
  assert.ok(Math.min(...late) <= 20 && Math.max(...late) >= 50 && Math.max(...late) <= 100, `${Math.min(...late)} to ${Math.max(...late)} ms`);
  assert.ok(late.filter((l, i) => i && Math.abs(l - late[i - 1]) > 11).length < 12, 'it changes now and then, not with each packet');
});

test('netem: a dip carries less for its length, every dipEvery ms from dipAt on', () => {
  let t = 0;
  const took = [], mocked = globalThis.setTimeout;
  globalThis.setTimeout = (f, ms) => { took.push([t, Math.round(ms)]); };
  try {
    // A new link each time, as only the first packet waiting sets the timer.
    for (const at of [0, 999, 1000, 1400, 1500, 3000, 3499, 3500]) {
      t = 0;
      const send = netemSend(() => {}, parseNetem('rate=8000,dip=80,dipAt=1000,dipFor=500,dipEvery=2000'), { now: () => t });
      send(Buffer.alloc(0)); t = at; took.length = 0;
      send(Buffer.alloc(1000));
      assert.equal(took[0]?.[1], at >= 1000 && at % 2000 >= 1000 && at % 2000 < 1500 ? 100 : 1, `${at}`);
    }
  } finally { globalThis.setTimeout = mocked; }
});
