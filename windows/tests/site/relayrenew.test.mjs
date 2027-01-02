// A new relay room for a session that goes on: what the page says while the old one is dead, and while the new one's socket connects.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Connection } from '../../site/js/ui/connection.js';
import { Channel } from '../../site/js/shared/wsrelay.js';
import { Rendezvous, hostTopic, hostEnvelopeKey, replyTopic } from '../../site/js/shared/rendezvous.js';
import { renewProof } from '../../site/js/shared/renew.js';
import { randomBytes, toB64url } from '../../site/js/shared/bytes.js';

class Socket {
  constructor() { this.readyState = 0; this.sent = []; this.bufferedAmount = 0; Socket.last = this; }
  send(d) { this.sent.push(d); }
  close() { this.readyState = 3; }
}
const soon = () => new Promise(r => setTimeout(r, 30));
// (Encrypting takes its time on a busy computer.)
const until = async ok => { for (let i = 0; i < 500 && !ok(); i++) await new Promise(r => setTimeout(r, 10)); };
const keys = async () => {
  const [a, b] = await Promise.all([1, 2].map(() => crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])));
  return { page: { send: a, recv: b }, computer: { send: b, recv: a } };
};
// What the computer hears of what a socket sent, `n` messages.
async function heard(socket, k, n) {
  await until(() => socket.sent.filter(m => typeof m !== 'string').length >= n);
  const got = [], ch = new Channel({ keys: k, out() {}, deliver: (_, p) => got.push(JSON.parse(new TextDecoder().decode(p))), onError: e => got.push(`error: ${e.message}`) });
  for (const m of socket.sent.splice(0)) if (typeof m !== 'string') ch.open(m);
  await until(() => got.length >= n || got.some(m => typeof m === 'string'));
  await soon();
  return got;
}

for (const closed of [true, false]) {
  test(`a new room after the old one ${closed ? 'closed' : 'went quiet'}: nothing out of order, and what was said meanwhile is said again`, async t => {
    globalThis.document ??= { addEventListener() {}, removeEventListener() {}, createElement: () => ({ getContext: () => ({}), captureStream: () => ({ getTracks: () => [], addTrack() {} }) }) };
    const c = new Connection({ route: 'passkey', label: 'x', brokers: [], iceServers: [], WebSocketImpl: Socket });
    t.after(() => c.close());
    Object.assign(c, { live: true, renewKey: 'k', via: 'relay', caps: ['ack'], relayOffer: 'o', media: { close() {}, video() {}, audioPackets() {} } });
    const first = await keys(), second = await keys();
    c._relaySide = async () => ({ answer: 'a', url: 'ws://one', keys: first.page });
    await c._answerRelay();
    c._openRelaySocket();
    const old = Socket.last;
    old.readyState = 1;
    old.onmessage({ data: 'peer' });
    c.send({ t: 'quality', preset: 'sharp' });
    c.send({ t: 'away', on: true });
    await soon();
    assert.deepEqual((await heard(old, first.computer, 2)).map(m => m.t), ['quality', 'away']);
    const quiet = performance.now() + 1; // (the computer was last heard here)
    await soon();

    c._renewing = true; // (by hand: what _renewOnce does, without the meeting point)
    if (closed) { old.readyState = 3; old.onclose(); } else old.readyState = 2;
    c.send({ t: 'view', edge: 1000 });
    c.send({ t: 'away', on: false });
    c.send({ t: 'view', edge: 2000 });
    c._leaveRelay();
    c._useRelayKeys(second.page);
    c._openRelaySocket();
    const fresh = Socket.last;
    c.sendPointer({ t: 'm', x: .5, y: .5 }); // a finger that keeps moving while it connects
    c.send({ t: 'ping', n: 1 });
    c._ack(123, true); // a picture of the old room's, opened only now
    await soon();
    fresh.readyState = 1;
    fresh.onmessage({ data: 'peer' });
    c.send({ t: 'renews' });
    c._sayAgain(quiet);
    await soon();
    assert.deepEqual(await heard(fresh, second.computer, 3), [{ t: 'renews' }, { t: 'away', on: false }, { t: 'view', edge: 2000 }]);
  });
}

// The computer and the page at one meeting point (MQTT, as far as they use it).
class Broker {
  static all = new Set();
  constructor() { Broker.all.add(this); this.topics = new Set(); this.readyState = 0; setTimeout(() => { this.readyState = 1; this.onopen?.(); }); }
  close() { this.readyState = 3; Broker.all.delete(this); }
  down(b) { setTimeout(() => this.onmessage?.({ data: b.slice().buffer })); }
  send(b) {
    const type = b[0] >> 4; let i = 1, len = 0, k = 1, x;
    do { x = b[i++]; len += (x & 127) * k; k *= 128; } while (x & 128);
    const p = b.slice(i, i + len), str = o => new TextDecoder().decode(p.subarray(o + 2, o + 2 + (p[o] << 8 | p[o + 1])));
    if (type === 1) this.down(Uint8Array.of(32, 2, 0, 0));
    else if (type === 8) { this.topics.add(str(2)); this.down(Uint8Array.of(0x90, 3, p[0], p[1], 0)); } else if (type === 3) for (const s of Broker.all) if (s.topics.has(str(0))) s.down(b);
  }
}

test('a new room that fails at once is asked for again in a second, not waited out', async t => {
  const own = globalThis.WebSocket;
  globalThis.WebSocket = Broker;
  const KEY = toB64url(randomBytes(32)), brokers = ['ws://127.0.0.1:1/mqtt'], topic = await hostTopic(randomBytes(16)), key = await hostEnvelopeKey(randomBytes(32));
  const computer = new Rendezvous({ brokers }), asked = [];
  t.after(() => { computer.close(); c.close(); globalThis.WebSocket = own; });
  await computer.start();
  await computer.listen(topic, key, async m => {
    if (m.t !== 'renew') return;
    asked.push(performance.now());
    await computer.send(replyTopic(topic, m.sid), key, { sid: m.sid, t: 'renew-offer', n: m.n, ws: 'offer', proof: await renewProof(KEY, 'offer', m.sid, m.n, 'offer') });
  });
  const c = new Connection({ route: 'passkey', label: 'x', brokers, iceServers: [], WebSocketImpl: class { constructor() { this.readyState = 0; setTimeout(() => { this.readyState = 3; this.onclose?.(); }, 20); } send() {} close() {} } });
  Object.assign(c, { live: true, renewKey: KEY, via: 'relay', caps: ['ack'], relayOffer: 'o', _meeting: { topic, key }, media: { close() {}, video() {}, audioPackets() {} } });
  c._relaySide = async () => ({ answer: 'a', url: 'ws://x', keys: (await keys()).page });
  c._renew('relay closed');
  for (const t0 = performance.now(); asked.length < 2 && performance.now() - t0 < 6000;) await soon();
  assert.equal(asked.length, 2);
  assert.ok(asked[1] - asked[0] < 2500, `asked again after ${Math.round(asked[1] - asked[0])} ms`);
  assert.equal(c.closed, false);
  assert.equal(c.path(), null, 'none for now');
});
