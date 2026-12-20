import test from 'node:test';
import assert from 'node:assert/strict';
import { noReplyYet, NO_REPLY_MS, NO_REPLY_AGAIN_MS } from '../../site/js/ui/deadpath.js';
import { Connection } from '../../site/js/ui/connection.js';

const pair = o => ({ type: 'candidate-pair', state: 'in-progress', nominated: false, ...o });
const report = (...stats) => new Map(stats.map((s, i) => [String(i), s]));

test('no reply: checks went out and nothing came back, on any pair', () => {
  assert.equal(noReplyYet(report(pair({ requestsSent: 40, responsesReceived: 0, requestsReceived: 0 }),
    pair({ requestsSent: 38, responsesReceived: 0, requestsReceived: 0 }), { type: 'local-candidate' })), true);
  assert.equal(noReplyYet(report(pair({ requestsSent: 40, responsesReceived: 0, requestsReceived: 0 }),
    pair({ requestsSent: 3, responsesReceived: 1, requestsReceived: 0 }))), false, 'one pair heard back');
  assert.equal(noReplyYet(report(pair({ requestsSent: 0, responsesReceived: 0, requestsReceived: 2 }))), null,
    'nothing sent yet (only checks from the other side): says nothing');
  assert.equal(noReplyYet(report(pair({ requestsSent: 5, responsesReceived: 0, requestsReceived: 2 }))), false,
    'the other side\'s checks are getting here');
  // The encrypted link, where the browser counts it: nothing back over it is nothing back, whatever the checks did.
  const link = o => ({ type: 'transport', iceState: 'connected', dtlsState: 'connecting', bytesReceived: 0, ...o });
  assert.equal(noReplyYet(report(link(), pair({ state: 'succeeded', requestsSent: 5, responsesReceived: 5, requestsReceived: 1 }))), true,
    'the checks got through but nothing after them (as Chrome showed with the bigger packets lost)');
  assert.equal(noReplyYet(report(link({ iceState: 'checking', dtlsState: 'new' }), pair({ requestsSent: 40, responsesReceived: 0 }))), true);
  assert.equal(noReplyYet(report(link({ bytesReceived: 1200 }), pair({ requestsSent: 5, responsesReceived: 5 }))), false, 'the handshake is coming');
  assert.equal(noReplyYet(report(link({ dtlsState: 'connected', bytesReceived: 0 }))), false);
  assert.equal(noReplyYet(report(pair({}))), null, 'a browser whose stats don\'t count checks: the usual waits');
  assert.equal(noReplyYet(report()), null);
  assert.equal(noReplyYet(null), null);
});

// A stand-in for the peer connection while the hi is awaited: getStats says what the checks heard.
function statsPc(stats) {
  return { closed: false, async getStats() { return report(...stats); }, close() { this.closed = true; } };
}

test('a direct attempt that hears nothing back goes by the Worker relay after 5 s, not the 16–20 s of before', async () => {
  // Real reconnect (host.log, 12 December 2026): two direct attempts after a Wi-Fi blink, 18 s and 16 s each, before
  // the relay; the third, by the relay, signed in in 0.6 s.
  assert.equal(NO_REPLY_MS, 5000);
  const run = (stats, opts = {}) => {
    const conn = new Connection({ route: 'backup', brokers: [], log: () => {}, ...opts });
    conn.relayOffer = 'offer';
    conn.pc = statsPc(stats);
    const t0 = Date.now();
    const hi = conn.next(['hi'], 20000, 'webrtc').then(() => 'hi', e => ({ kind: e.kind, ms: Date.now() - t0 }));
    if (conn.via !== 'relay' && conn.relayOffer && conn.transport === 'auto' && !conn.near) conn._watchForReply();
    return { conn, hi };
  };
  const dead = run([pair({ requestsSent: 60, responsesReceived: 0, requestsReceived: 0 })]);
  const slow = run([pair({ requestsSent: 60, responsesReceived: 2, requestsReceived: 1 })]);
  const unknown = run([pair({})]);
  const r = await dead.hi;
  assert.equal(r.kind, 'webrtc', 'so the page tries the relay (app.js)');
  assert.ok(r.ms >= NO_REPLY_MS - 50 && r.ms < NO_REPLY_MS + 500, `gave up after ${r.ms} ms`);
  assert.equal(dead.conn.pc.closed, true);
  await new Promise(res => setTimeout(res, 100));
  assert.equal(slow.conn.closed, false, 'a path that answers is given its full wait');
  assert.equal(unknown.conn.closed, false, 'stats that don\'t say: the full wait, as before');
  slow.conn.close(); unknown.conn.close();
});

test('a message the computer sends to be sent straight back is, and no one else sees it', () => {
  const conn = new Connection({ route: 'backup', brokers: [], log: () => {} });
  const sent = [], seen = [];
  conn.send = m => sent.push(m);
  conn.onmessage = m => seen.push(m);
  conn.live = true;
  conn._dispatch({ t: 'echo', n: 3 });
  conn._dispatch({ t: 'status' });
  assert.deepEqual([sent, seen], [[{ t: 'echo', n: 3 }], [{ t: 'status' }]]);
});

test('a connection the page finds dead ends as lost, so it comes back', async () => {
  const conn = new Connection({ route: 'backup', brokers: [], log: () => {} });
  const ended = new Promise(r => { conn.onclose = r; });
  conn.live = true;
  conn.lost();
  assert.equal((await ended).kind, 'lost');
});

test('where the last direct attempt from here heard nothing back too, the next goes by the relay after 2 s, not 5', async (t) => {
  // host.log, 19–20 December 2026: an iPhone away from home, four of six direct attempts silent, each 5.2 s from the
  // answer to the relay's offer. The memory (app.js directDead) is told of a silent attempt, and cleared by one that
  // works over the internet.
  assert.equal(NO_REPLY_AGAIN_MS, 2000);
  const told = [];
  const run = (stats, deadBefore) => {
    const conn = new Connection({ route: 'backup', brokers: [], log: () => {}, deadBefore, onDirect: d => told.push(d) });
    conn.relayOffer = 'offer';
    conn.pc = statsPc(stats);
    const t0 = Date.now();
    const hi = conn.next(['hi'], 20000, 'webrtc').then(() => 'hi', e => ({ kind: e.kind, ms: Date.now() - t0 }));
    conn._watchForReply();
    return { conn, hi };
  };
  const silent = [pair({ requestsSent: 60, responsesReceived: 0, requestsReceived: 0 })];
  const again = run(silent, true);
  const slow = run([pair({ requestsSent: 60, responsesReceived: 2, requestsReceived: 1 })], true);
  const r = await again.hi;
  t.diagnostic(`silent again: by the relay after ${r.ms} ms (first time: ${NO_REPLY_MS} ms)`);
  assert.equal(r.kind, 'webrtc');
  assert.ok(r.ms >= NO_REPLY_AGAIN_MS - 50 && r.ms < NO_REPLY_AGAIN_MS + 500, `gave up after ${r.ms} ms`);
  assert.deepEqual(told, [true], 'remembered for the next attempt');
  await new Promise(res => setTimeout(res, 100));
  assert.equal(slow.conn.closed, false, 'a path that answers keeps its wait, remembered or not');
  slow.conn.close();
  // Without the memory: the usual 5 s, and it is set.
  told.length = 0;
  const first = run(silent, false);
  const r1 = await first.hi;
  assert.ok(r1.ms >= NO_REPLY_MS - 50, `${r1.ms} ms`);
  assert.deepEqual(told, [true]);
});

test('on the computer\'s own network too: 2 s for the hi where the last direct attempt went silent, and a silent one is remembered', async (t) => {
  // host.log, 20 December 2026: an iPhone at home (no public address, so the home-network way), no hi in 5 s, the
  // relay at 5.9 s.
  const told = [];
  const near = async deadBefore => {
    const conn = new Connection({ route: 'backup', brokers: [], log: () => {}, deadBefore, onDirect: d => told.push(d) });
    conn.near = true;
    const t0 = Date.now();
    const r = await conn._awaitHi().then(() => 'hi', e => ({ kind: e.kind, ms: Date.now() - t0 }));
    conn.close();
    return r;
  };
  const again = await near(true);
  t.diagnostic(`home network, silent before: by the relay after ${again.ms} ms (otherwise 5 s)`);
  assert.equal(again.kind, 'webrtc');
  assert.ok(again.ms >= NO_REPLY_AGAIN_MS - 50 && again.ms < NO_REPLY_AGAIN_MS + 500, `${again.ms} ms`);
  assert.deepEqual(told, [true]);
  told.length = 0;
  const first = await near(false);
  assert.ok(first.ms >= 4950, `the first time the usual 5 s: ${first.ms} ms`);
  assert.deepEqual(told, [true], 'and remembered');
});
