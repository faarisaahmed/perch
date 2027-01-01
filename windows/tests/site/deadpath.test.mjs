import test from 'node:test';
import assert from 'node:assert/strict';
import { noReplyYet, silentSoFar, NO_REPLY_MS, NO_REPLY_AGAIN_MS, SILENT_MS, SILENT_ALONE_MS, Silence } from '../../site/js/ui/deadpath.js';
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

test('checks answered but nothing after them: by the Worker relay after 5 s, not the 16–20 s of before', async () => {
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
  // Checks get through, the encrypted link doesn't: unclear until NO_REPLY_MS.
  const dead = run([{ type: 'transport', iceState: 'connected', dtlsState: 'connecting', bytesReceived: 0 },
    pair({ state: 'succeeded', requestsSent: 60, responsesReceived: 40, requestsReceived: 3 })]);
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
  t.diagnostic(`silent again: by the relay after ${r.ms} ms (first time: ${SILENT_MS} ms)`);
  assert.equal(r.kind, 'webrtc');
  assert.ok(r.ms >= NO_REPLY_AGAIN_MS - 50 && r.ms < NO_REPLY_AGAIN_MS + 500, `gave up after ${r.ms} ms`);
  assert.deepEqual(told, [true], 'remembered for the next attempt');
  await new Promise(res => setTimeout(res, 100));
  assert.equal(slow.conn.closed, false, 'a path that answers keeps its wait, remembered or not');
  slow.conn.close();
  // Without the memory: SILENT_MS, as not one check was answered, and it is set.
  told.length = 0;
  const first = run(silent, false);
  const r1 = await first.hi;
  assert.ok(r1.ms >= SILENT_MS - 50 && r1.ms < SILENT_MS + 500, `${r1.ms} ms`);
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

test('silent so far: only when plenty of checks went out and nothing at all came back', () => {
  const link = o => ({ type: 'transport', dtlsState: 'new', bytesReceived: 0, ...o });
  const quiet = { responsesReceived: 0, requestsReceived: 0 };
  assert.equal(silentSoFar(report(link(), pair({ requestsSent: 30, ...quiet }), pair({ requestsSent: 28, ...quiet }))), true);
  assert.equal(silentSoFar(report(pair({ requestsSent: 30, ...quiet }))), true, 'a browser with no transport stats');
  assert.equal(silentSoFar(report(link(), pair({ requestsSent: 2, ...quiet }))), false, 'too few sent to tell');
  assert.equal(silentSoFar(report(link(), pair({ requestsSent: 30, ...quiet }), pair({ requestsSent: 9, responsesReceived: 1, requestsReceived: 0 }))), false,
    'one check was answered');
  assert.equal(silentSoFar(report(link(), pair({ requestsSent: 30, responsesReceived: 0, requestsReceived: 1 }))), false, 'the computer gets through to here');
  assert.equal(silentSoFar(report(link({ dtlsState: 'connected' }), pair({ requestsSent: 30, ...quiet }))), false);
  assert.equal(silentSoFar(report(link())), false, 'stats that don\'t count checks: the longer wait');
  assert.equal(silentSoFar(null), false);
});

test('on the computer\'s own network, silence ends the direct attempt after 2.5 s; checks answered keep the 5 s', async () => {
  const told = [];
  const near = async stats => {
    const conn = new Connection({ route: 'backup', brokers: [], log: () => {}, onDirect: d => told.push(d) });
    conn.near = true;
    conn.relayOffer = 'offer';
    conn.pc = statsPc(stats);
    const t0 = Date.now();
    conn._watchForReply();
    const r = await conn._awaitHi().then(() => 'hi', e => ({ kind: e.kind, ms: Date.now() - t0 }));
    conn.close();
    return r;
  };
  const [silent, answered] = await Promise.all([near([pair({ requestsSent: 60, responsesReceived: 0, requestsReceived: 0 })]),
    near([pair({ requestsSent: 60, responsesReceived: 2, requestsReceived: 1 })])]);
  assert.equal(silent.kind, 'webrtc');
  assert.ok(silent.ms >= SILENT_MS - 50 && silent.ms < SILENT_MS + 500, `${silent.ms} ms`);
  assert.ok(answered.ms >= 4950, `${answered.ms} ms`);
  assert.ok(told.length >= 2 && told.every(d => d === true));
});

test('no relay to go by: a silent direct path is over after 8 s, one that answers is not', async () => {
  const run = stats => {
    const conn = new Connection({ route: 'backup', brokers: [], log: () => {} });
    conn.pc = statsPc(stats);
    const t0 = Date.now(), ended = conn.failed.catch(e => ({ kind: e.kind, ms: Date.now() - t0 }));
    conn._watchAlone();
    return { conn, ended };
  };
  const silent = run([pair({ requestsSent: 90, responsesReceived: 0, requestsReceived: 0 })]);
  const answered = run([pair({ requestsSent: 90, responsesReceived: 1, requestsReceived: 0 })]);
  const r = await silent.ended;
  assert.equal(r.kind, 'webrtc');
  assert.ok(r.ms >= SILENT_ALONE_MS - 50 && r.ms < SILENT_ALONE_MS + 800, `after ${r.ms} ms`);
  assert.equal(answered.conn.closed, false);
  answered.conn.close();
});

// One tick each 0.5 s: `says` the ticks the computer is heard at, `bytes` and `frames` what comes in each tick. Ticks at which a new path is asked for.
async function silence(ticks, { says = () => false, bytes = () => 0, frames = () => 0 }) {
  const s = new Silence(), asked = [];
  let heard = 1, b = 0, f = frames() === null ? null : 0;
  for (let i = 1; i <= ticks; i++) {
    if (says(i)) heard = i + 1;
    b += bytes(i); if (f !== null) f += frames(i);
    if (await s.tick(heard, async () => ({ bytes: b, frames: f }))) { asked.push(i); s.reset(); }
  }
  return asked;
}

test('a path that dies, or fades: noticed in seconds, also while a little still comes in', async () => {
  const [dead] = await silence(30, {});
  assert.ok(dead <= 8, `nothing at all: ${dead / 2} s`);
  const [faded] = await silence(30, { bytes: () => 900 });
  assert.ok(faded >= 8 && faded <= 10, `a few bytes all along: ${faded / 2} s`);
  assert.ok((await silence(30, { bytes: i => i < 5 ? 9000 : 1500 }))[0] <= 10, 'more of them at first');
  const [late] = await silence(30, { says: i => i === 6, bytes: () => 2000 });
  assert.ok(late <= 12, `a late word in between: ${late / 2} s`);
});

test('a slow path, a still screen, the relay: left alone', async () => {
  assert.deepEqual(await silence(200, { says: i => i % 4 === 0, bytes: () => 300 }), [], 'a still screen: no picture, but its words on time');
  assert.deepEqual(await silence(200, { says: i => i % 4 === (i % 16 < 8 ? 0 : 1), bytes: () => 300 }), [], 'and now and then half a second late');
  assert.deepEqual(await silence(200, { bytes: () => 5000, frames: i => i % 4 === 0 ? 1 : 0 }), [], 'a picture every 2 s, words lost');
  assert.deepEqual(await silence(200, { bytes: () => 5000, frames: () => null }), [], 'the relay');
  assert.deepEqual(await silence(200, { bytes: () => 3500 }), [], 'fallen to 56 kbit/s, no picture and no word yet, but it brings that');
  const slow = await silence(200, { says: i => i % 10 === 0, bytes: () => 1000 });
  assert.ok(slow.length <= 2, `so slow that it looks like it: rarely (${slow})`);
});

test('asked for a new path by mistake, on a still screen: the computer heard for seconds says that the old one works; a word now and then, or a trickle without one, does not', async () => {
  // `came`: how many bytes have come in after so many ms; `words`: one of the computer's every so many ms.
  const revives = async (came, words = Infinity) => {
    const from = performance.now(), run = { asked: false, over: false }, past = () => performance.now() - from;
    const it = { closed: false, via: 'direct', pc: { connectionState: 'connected' }, _bytes: async () => came(past()), get _heardAt() { return Math.floor(past() / words); } };
    const r = await Promise.race([Connection.prototype._revival.call(it, run, 1500), new Promise(ok => setTimeout(ok, 11_000, null))]);
    run.over = true;
    return r && Math.round(past());
  };
  const few = ms => Math.floor(ms / 1000) * 300;
  const [still, slow, word, trickle, picture, dead] = await Promise.all([revives(few, 1000), revives(few, 2100), revives(few, 3700), revives(ms => Math.floor(ms / 300) * 1000), revives(ms => ms * 20), revives(() => 0)]);
  assert.ok(still >= 5500 && still < 8000, `a still screen: ${still} ms`);
  assert.ok(slow >= 5500 && slow < 9500, `its words 2.1 s apart: ${slow} ms`);
  assert.equal(word, null, 'a word every 3.7 s');
  assert.equal(trickle, null, '27 kbit/s without a word');
  assert.ok(picture < 1000, `pictures: ${picture} ms`);
  assert.equal(dead, null);
});
