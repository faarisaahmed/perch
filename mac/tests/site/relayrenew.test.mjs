// A new relay room for a session that goes on: what the page says while the old one is dead, and while the new one's socket connects.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Connection } from '../../site/js/ui/connection.js';
import { Channel } from '../../site/js/shared/wsrelay.js';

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
