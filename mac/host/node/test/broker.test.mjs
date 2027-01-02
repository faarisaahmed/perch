// The local test broker must behave like the public ones for Perch's client.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startBroker } from '../../../tests/e2e/broker.mjs';
import { Rendezvous, hostTopic, hostEnvelopeKey } from '../../../site/js/shared/rendezvous.js';
import { randomBytes } from '../../../site/js/shared/bytes.js';
import { WarmRendezvous } from '../../../site/js/ui/warm.js';

test('local broker carries rendezvous messages between two clients', async () => {
  const broker = await startBroker();
  const a = new Rendezvous({ brokers: [broker.url] });
  const b = new Rendezvous({ brokers: [broker.url] });
  await a.start();
  await b.start();
  const topic = await hostTopic(randomBytes(16));
  const key = await hostEnvelopeKey(randomBytes(32));
  const got = [];
  await b.listen(topic, key, m => got.push(m));
  await a.send(topic, key, { t: 'hello', sid: 'x', pad: 'y'.repeat(20000) });
  for (let i = 0; i < 100 && !got.length; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(got.length, 1);
  assert.equal(got[0].pad.length, 20000);
  a.close();
  b.close();
  await broker.close();
});

test('a broker added while running (the owner’s relay) carries messages to topics already listened to', async () => {
  const first = await startBroker();
  const second = await startBroker();
  const mac = new Rendezvous({ brokers: [first.url] });
  const viewer = new Rendezvous({ brokers: [second.url] }); // only reaches the second broker
  await mac.start();
  await viewer.start();
  const topic = await hostTopic(randomBytes(16));
  const key = await hostEnvelopeKey(randomBytes(32));
  const got = [];
  await mac.listen(topic, key, m => got.push(m));
  await viewer.send(topic, key, { t: 'hello', sid: 'before' });
  await new Promise(r => setTimeout(r, 300));
  assert.equal(got.length, 0, 'no broker in common yet');

  mac.addBroker(second.url);
  mac.addBroker(second.url); // twice is once
  assert.equal(mac.brokers.length, 2);
  for (let i = 0; i < 100 && mac.connectedCount < 2; i++) await new Promise(r => setTimeout(r, 20));
  await new Promise(r => setTimeout(r, 100)); // the subscription follows the connection
  await viewer.send(topic, key, { t: 'hello', sid: 'after' });
  for (let i = 0; i < 100 && !got.length; i++) await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(got.map(m => m.sid), ['after'], 'listened to on the new broker straight away');

  mac.removeBroker(second.url);
  assert.deepEqual(mac.status().map(s => s.url), [first.url]);
  await viewer.send(topic, key, { t: 'hello', sid: 'gone' });
  await new Promise(r => setTimeout(r, 300));
  assert.equal(got.length, 1, 'nothing after the broker was taken away');

  // Before start(), adding only extends the list that start() dials.
  const later = new Rendezvous({ brokers: [first.url] });
  later.addBroker(second.url);
  assert.equal(later.clients.size, 0);
  await later.start();
  for (let i = 0; i < 100 && later.connectedCount < 2; i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(later.connectedCount, 2);
  later.close();
  mac.close();
  viewer.close();
  await first.close();
  await second.close();
});

test('brokers connected ahead of a sign-in (warm.js): the sign-in takes them over, unused ones go, and start() resolves at once', async () => {
  const a = await startBroker(), b = await startBroker(), c = await startBroker();
  const warm = new WarmRendezvous();
  warm.warm([a.url, b.url]);
  warm.warm([b.url, c.url]); // the list grows (a remembered computer's relay, learned later)
  for (let i = 0; i < 200 && warm.rdv.connectedCount < 3; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(warm.rdv.connectedCount, 3);
  const rdv = warm.take([c.url, a.url]);
  assert.deepEqual([...rdv.brokers].sort(), [a.url, c.url].sort(), 'a broker the sign-in doesn\'t use is let go');
  const t0 = Date.now();
  await rdv.start(5000);
  assert.ok(Date.now() - t0 < 20, 'already connected: no waiting');
  assert.equal(warm.take([a.url]), null, 'taken once');

  // It carries messages like a fresh one.
  const other = new Rendezvous({ brokers: [c.url] });
  await other.start();
  const topic = await hostTopic(randomBytes(16)), key = await hostEnvelopeKey(randomBytes(32));
  const got = [];
  await rdv.listen(topic, key, m => got.push(m));
  await other.send(topic, key, { t: 'hello', sid: 'x' });
  for (let i = 0; i < 100 && !got.length; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(got.length, 1);
  rdv.close(); other.close();

  // Nothing got through (offline): no warm connections, the sign-in starts afresh as before.
  const dead = new WarmRendezvous();
  dead.warm(['ws://127.0.0.1:1/mqtt']);
  await new Promise(r => setTimeout(r, 50));
  assert.equal(dead.take(['ws://127.0.0.1:1/mqtt']), null);
  dead.close();
  await Promise.all([a.close(), b.close(), c.close()]);
});

test('start() again before any broker is in waits for the first, and still fails in time when none comes', async () => {
  const late = await startBroker();
  const r = new Rendezvous({ brokers: [late.url] });
  const first = r.start(5000);
  const second = r.start(5000);
  await Promise.all([first, second]);
  assert.equal(r.connectedCount, 1);
  r.close();
  await late.close();
  const none = new Rendezvous({ brokers: ['ws://127.0.0.1:1/mqtt'] });
  none.start(200).catch(() => {});
  await assert.rejects(none.start(200), /could not reach/);
  none.close();
});

test('no service to be reached: given up at once, or after the patience asked for; a network that comes up within it is used soon', async () => {
  let up = false;
  class WS {
    constructor() { this.readyState = 0; setTimeout(() => { if (up) { this.readyState = 1; this.onopen?.(); } else { this.readyState = 3; this.onerror?.(); this.onclose?.(); } }, 5); }
    send(b) { if (b[0] >> 4 === 1) setTimeout(() => this.onmessage?.({ data: Uint8Array.of(32, 2, 0, 0).buffer }), 5); }
    close() { this.readyState = 3; }
  }
  const run = async opts => {
    const r = new Rendezvous({ brokers: ['wss://a.test/1', 'wss://b.test/2'], WebSocketImpl: WS }), t0 = performance.now();
    const ok = await r.start(10000, opts).then(() => true, () => false);
    r.close();
    return [ok, performance.now() - t0];
  };
  const [no, soon] = await run();
  assert.ok(!no && soon < 500, `${no} ${soon}`);
  const [still, later] = await run({ patienceMs: 1000 });
  assert.ok(!still && later >= 950 && later < 2000, `${still} ${later}`);
  setTimeout(() => { up = true; }, 600);
  const [ok, ms] = await run({ patienceMs: 4000 });
  assert.ok(ok && ms < 1700, `${ok} ${ms}`);
});
