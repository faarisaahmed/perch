// The Worker relay on the Mac's side (src/wsrelay.mjs): claiming and checking the owner's relay, the signed offer, the
// relay peer standing in for WebRTC (channels, keys, the viewer arriving and leaving), and sending media over a link
// that backs up. The Worker is replaced by a stand-in fetch and an in-memory WebSocket pair; tests/e2e/relay.test.mjs
// runs the real one.
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { ensureDtlsIdentity } from '../src/rtc.mjs';
import { WorkerRelay, WsPeer, WsMediaSender, openEarly, relayDay, RELAY_60_BUDGET } from '../src/wsrelay.mjs';
import { Session } from '../src/session.mjs';
import { FpsGovernor } from '../src/media.mjs';
import * as W from '../../../site/js/shared/wsrelay.js';
import { tempDir } from './tmp.mjs';

// A test that fails half-way never reaches its own stop() and close(): their timers then kept this file from ending
// (10 minutes, until killed, December 2026). Whatever a test started is stopped once it ends, passed or failed.
const started = [];
for (const [C, open, shut] of [[WsMediaSender, 'start', 'stop'], [WsPeer, 'connect', 'close']]) {
  const orig = C.prototype[open];
  C.prototype[open] = function (...args) { started.push(() => this[shut]()); return orig.apply(this, args); };
}
afterEach(() => { for (const shut of started.splice(0)) try { shut(); } catch {} });

const BASE = 'https://perch-relay.someone.workers.dev';
const store = async () => Store.open({ home: tempDir('perch-wsrelay-'), secrets: 'file' });

// A stand-in relay Worker: /v1/info, /v1/claim, /v1/check, with the same rules as relay/src/index.js.
function fakeWorker({ claimedBy = null, down = false, notPerch = false } = {}) {
  const w = { secret: claimedBy, calls: [] };
  w.fetchImpl = async (url, opts = {}) => {
    w.calls.push({ url, method: opts.method ?? 'GET' });
    if (down) throw new Error('offline');
    const u = new URL(url);
    const reply = (status, body) => ({ ok: status === 200, status, json: async () => body });
    if (notPerch) return reply(200, { hello: 'world' });
    if (u.pathname === '/v1/info') return reply(200, { perch: 'relay', v: 1, claimed: !!w.secret });
    if (u.pathname === '/v1/claim') {
      const { secret } = JSON.parse(opts.body);
      if (!w.secret) { w.secret = secret; return reply(200, { ok: true }); }
      return reply(w.secret === secret ? 200 : 409, { ok: w.secret === secret });
    }
    if (u.pathname === '/v1/check') {
      const ok = !!w.secret && u.searchParams.get('auth') === await W.checkAuth(w.secret);
      return reply(ok ? 200 : 403, { ok });
    }
    return reply(404, null);
  };
  return w;
}

test('saving a relay claims it, keeps its secret out of config.json, and works again for the same Mac', async () => {
  const s = await store();
  const worker = fakeWorker();
  const r = new WorkerRelay({ store: s, fetchImpl: worker.fetchImpl });
  assert.equal(r.configured, false);
  await r.save(`${BASE}/`);
  assert.match(worker.secret, /^[0-9a-f]{64}$/, 'claimed with a fresh secret');
  assert.deepEqual(s.workerRelay, { url: BASE, secret: worker.secret });
  assert.ok(!JSON.stringify(s.config).includes(worker.secret), 'the secret is not in config.json');
  assert.equal(s.config.workerRelay.url, BASE);
  assert.equal(r.state().working, true);
  await r.save(BASE); // the same relay again: already ours
  assert.equal(s.workerRelay.secret, worker.secret);
  await r.remove();
  assert.equal(s.workerRelay, null);
  assert.equal(r.state().set, false);
});

test('the same relay under a new address (a renamed workers.dev subdomain) is recognised by this Mac\'s secret', async () => {
  const s = await store();
  const worker = fakeWorker();
  const r = new WorkerRelay({ store: s, fetchImpl: worker.fetchImpl });
  await r.save(BASE);
  const secret = worker.secret;
  const renamed = 'https://perch-relay.someone-else-now.workers.dev';
  await r.save(renamed); // the same Worker (and its claim) answering at the new name
  assert.deepEqual(s.workerRelay, { url: renamed, secret }, 'the new address, the same secret');
  assert.equal(worker.calls.filter(c => c.url.includes('/v1/claim')).length, 1, 'never claimed again');
  // A different relay, owned by another Mac, at a new address: still refused.
  const other = new WorkerRelay({ store: s, fetchImpl: fakeWorker({ claimedBy: 'cd'.repeat(32) }).fetchImpl });
  await assert.rejects(other.save('https://perch-relay.stranger.workers.dev'), /already belongs to another Mac/);
  assert.equal(s.workerRelay.url, renamed, 'nothing changed by the refusal');
});

test('a relay owned by another Mac, a wrong address or an outage is refused with a plain message', async () => {
  const s = await store();
  const taken = new WorkerRelay({ store: s, fetchImpl: fakeWorker({ claimedBy: 'cd'.repeat(32) }).fetchImpl });
  await assert.rejects(taken.save(BASE), /already belongs to another Mac/);
  await assert.rejects(new WorkerRelay({ store: s, fetchImpl: fakeWorker().fetchImpl }).save('https://example.com'), /doesn’t look right/);
  await assert.rejects(new WorkerRelay({ store: s, fetchImpl: fakeWorker({ notPerch: true }).fetchImpl }).save(BASE), /no Perch relay/);
  await assert.rejects(new WorkerRelay({ store: s, fetchImpl: fakeWorker({ down: true }).fetchImpl }).save(BASE), /couldn’t reach/);
  await assert.rejects(new WorkerRelay({ store: s, fetchImpl: fakeWorker().fetchImpl }).save('http://localhost:8787'), /doesn’t look right/,
    'loopback only in test mode');
  assert.equal(s.workerRelay, null, 'nothing saved');
});

test('a backup relay with the same secret: offers name it only while the main relay is down', async () => {
  const s = await store();
  const BACKUP = 'https://perchrelay.shares.zrok.io';
  const main = fakeWorker();
  const backup = fakeWorker();
  let mainDown = false, t = 0;
  const fetchImpl = (url, opts) => {
    if (url.startsWith(BACKUP)) return backup.fetchImpl(url, opts);
    if (mainDown) throw new Error('offline');
    return main.fetchImpl(url, opts);
  };
  const r = new WorkerRelay({ store: s, fetchImpl, now: () => t });
  await assert.rejects(r.saveBackup(BACKUP), /main relay first/);
  await r.save(BASE);
  await assert.rejects(r.saveBackup(BACKUP), /didn’t recognise this Mac/, 'the backup must already hold the secret');
  backup.secret = main.secret;
  await assert.rejects(r.saveBackup(BASE), /That is the main relay/);
  await r.saveBackup(`${BACKUP}/`);
  assert.equal(r.backup, BACKUP);
  assert.equal(s.config.workerRelayBackup, BACKUP);
  assert.ok(!JSON.stringify(s.config).includes(main.secret), 'still no secret in config.json');
  assert.equal(r.state().backup, BACKUP);

  const sid = 'S'.repeat(22);
  assert.equal((await r.prepare(sid, null)).base, BASE, 'main relay up: offers name it');
  mainDown = true;
  assert.equal((await r.prepare(sid, null)).base, BASE, 'one look is trusted for a while');
  t += 151000;
  const prep = await r.prepare(sid, null);
  assert.equal(prep.base, BACKUP, 'main relay down: offers name the backup');
  assert.equal((await W.readOffer(prep.offerText, { sid })).url, BACKUP);
  backup.secret = 'ef'.repeat(32);
  t += 151000;
  assert.equal((await r.prepare(sid, null)).base, BASE, 'neither up: the main relay, as before');
  backup.secret = main.secret;
  mainDown = false;
  t += 151000;
  assert.equal((await r.prepare(sid, null)).base, BASE, 'main relay back: offers name it again');

  r.removeBackup();
  assert.equal(r.backup, null);
  await r.saveBackup(BACKUP);
  await r.remove();
  assert.equal(s.config.workerRelayBackup, null, 'removing the relay removes its backup');
});

test('a Quick Tunnel backup: its changing address is asked of the relay on this Mac when the main relay is down', async () => {
  const s = await store();
  const LOCAL = 'http://127.0.0.1:8788';
  const main = fakeWorker();
  const tunnelRelay = fakeWorker();
  let publicUrl = null, mainDown = false, t = 0;
  const fetchImpl = (url, opts) => {
    if (url === `${LOCAL}/v1/public`) return { ok: true, status: 200, json: async () => ({ url: publicUrl }) };
    if (publicUrl && url.startsWith(publicUrl)) return tunnelRelay.fetchImpl(url, opts);
    if (url.includes('trycloudflare.com')) throw new Error('gone');
    if (mainDown) throw new Error('offline');
    return main.fetchImpl(url, opts);
  };
  const r = new WorkerRelay({ store: s, fetchImpl, now: () => t });
  await r.save(BASE);
  tunnelRelay.secret = main.secret;
  await assert.rejects(r.saveTunnel('https://example.com'), /relay’s address on this Mac/);
  await assert.rejects(r.saveTunnel(LOCAL), /no Quick Tunnel running yet/);
  publicUrl = 'https://first-words.trycloudflare.com';
  await r.saveTunnel(`${LOCAL}/`);
  assert.equal(r.tunnel, LOCAL);
  assert.equal(r.state().tunnel, LOCAL);

  const sid = 'S'.repeat(22);
  assert.equal((await r.prepare(sid, null)).base, BASE, 'main relay up: offers name it');
  mainDown = true;
  t += 151000;
  assert.equal((await r.prepare(sid, null)).base, publicUrl, 'main relay down: the tunnel’s current address');
  publicUrl = 'https://second-words.trycloudflare.com'; // the tunnel restarted with a new address
  t += 151000;
  const prep = await r.prepare(sid, null);
  assert.equal(prep.base, 'https://second-words.trycloudflare.com');
  assert.equal((await W.readOffer(prep.offerText, { sid })).url, 'https://second-words.trycloudflare.com');
  publicUrl = null; // between tunnels
  t += 151000;
  assert.equal((await r.prepare(sid, null)).base, BASE, 'no tunnel address: the main relay, as before');

  r.removeTunnel();
  assert.equal(r.tunnel, null);
  publicUrl = 'https://third-words.trycloudflare.com';
  await r.saveTunnel(LOCAL);
  await r.remove();
  assert.equal(s.config.workerRelayTunnel, null, 'removing the relay removes the tunnel too');
});

test('the offer is signed with the Mac’s own certificate, so a viewer holding its pin accepts only it', async () => {
  const s = await store();
  const worker = fakeWorker();
  const r = new WorkerRelay({ store: s, fetchImpl: worker.fetchImpl });
  await r.save(BASE);
  await ensureDtlsIdentity(s);
  const sid = 'S'.repeat(22);
  const prep = await r.prepare(sid, s.dtlsKeys);
  assert.equal(prep.base, BASE);
  assert.match(prep.room, /^[A-Za-z0-9_-]{22}$/);
  const got = await W.readOffer(prep.offerText, { sid, pin: s.dtlsPin });
  assert.equal(got.room, prep.room);
  await assert.rejects(W.readOffer(prep.offerText, { sid, pin: new Uint8Array(16) }), /another Mac/);
  assert.notEqual((await r.prepare(sid, s.dtlsKeys)).room, prep.room, 'a fresh room every time');
});

// --- an in-memory relay: two sockets, "peer" once both are there, binary passed across ---

class FakeSocket {
  constructor(url) { this.url = url; this.binaryType = 'blob'; this.bufferedAmount = 0; this.sent = []; this.other = null; this.closed = false; }
  send(data) {
    if (this.closed) throw new Error('closed');
    if (typeof data === 'string') return;
    this.sent.push(data);
    const copy = new Uint8Array(data).slice().buffer;
    queueMicrotask(() => this.other?.onmessage?.({ data: copy }));
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => this.onclose?.({ code: 1000, reason: '' }));
    this.other?.close();
  }
}

async function relayPair() {
  const sid = 'S'.repeat(22);
  const mac = await W.newEcdh(), viewer = await W.newEcdh();
  const offerText = W.makeOffer({ sid, url: BASE, room: 'R'.repeat(22), eph: mac.pub });
  const answerText = W.makeAnswer({ sid, eph: viewer.pub });
  const macKeys = await W.sessionKeys(mac.privateKey, viewer.pub, offerText, answerText, 'mac');
  const viewerKeys = await W.sessionKeys(viewer.privateKey, mac.pub, offerText, answerText, 'viewer');
  let macSocket;
  const peer = new WsPeer({ url: 'wss://relay/room', offerText, answerText, keys: macKeys,
    WebSocketImpl: class extends FakeSocket { constructor(u) { super(u); macSocket = this; } } });
  const viewerSide = { got: [], socket: new FakeSocket('viewer') };
  viewerSide.channel = new W.Channel({
    keys: viewerKeys,
    out: b => viewerSide.socket.send(b),
    deliver: (type, p) => viewerSide.got.push([type, type === W.T.VIDEO ? W.readVideo(p) : W.fromUtf8(p)]),
  });
  viewerSide.socket.onmessage = ev => viewerSide.channel.open(new Uint8Array(ev.data));
  peer.connect();
  macSocket.other = viewerSide.socket;
  viewerSide.socket.other = macSocket;
  return { peer, macSocket, viewer: viewerSide, offerText, answerText };
}

test('the relay peer: channels open when the viewer arrives, messages go both ways, and leaving closes it', async () => {
  const { peer, macSocket, viewer, offerText, answerText } = await relayPair();
  assert.equal(peer.offerSdp, offerText, 'the binding is made over the relay texts');
  assert.equal(peer.answerSdp, answerText);
  const states = [];
  peer.channels.control.stateChanged.subscribe(s => states.push(s));
  const fromViewer = [];
  peer.channels.input.onMessage.subscribe(m => fromViewer.push(m));
  assert.equal(peer.channels.control.readyState, 'connecting');
  assert.throws(() => peer.channels.control.send('{}'), /not open/, 'nothing goes out before the viewer is there');

  macSocket.onmessage({ data: 'peer' });
  assert.deepEqual(states, ['open']);
  assert.equal(peer.connectionState, 'connected');
  peer.channels.control.send('{"t":"hi"}');
  viewer.channel.send(W.T.INPUT, '{"t":"m","x":0.5,"y":0.5}');
  // Sealing and opening them takes a moment, and on a busy machine more than the 30 ms once allowed here.
  for (let i = 0; i < 300 && !(viewer.got.length && fromViewer.length); i++) await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(viewer.got, [[W.T.CONTROL, '{"t":"hi"}']]);
  assert.deepEqual(fromViewer, ['{"t":"m","x":0.5,"y":0.5}']);

  viewer.socket.close();
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(states, ['open', 'closed']);
  assert.equal(peer.connectionState, 'closed');
});

test('the relay peer times its own way to the relay, an answer still awaited included', async () => {
  const { peer, macSocket } = await relayPair();
  const send = macSocket.send.bind(macSocket);
  let pings = 0, answer = true;
  macSocket.send = d => { if (d !== 'ping') return send(d); pings++; if (answer) setTimeout(() => macSocket.onmessage({ data: 'pong' }), 150); };
  macSocket.onmessage({ data: 'peer' });
  assert.equal(peer.takeNearWorst(), 0);
  await new Promise(r => setTimeout(r, 1500));
  assert.equal(pings, 1);
  answer = false; // the way stands still from here
  const first = peer.takeNearWorst();
  assert.ok(first >= 140 && first < 480, `${first}`);
  await new Promise(r => setTimeout(r, 1800));
  assert.equal(pings, 2, 'one at a time');
  const held = peer.takeNearWorst();
  assert.ok(held > 900 && held < 2300, `${held}: not answered yet`);
  macSocket.close();
  await new Promise(r => setTimeout(r, 10));
});

test('a new path by the relay waits for the viewer itself: pictures into an empty room would close it', async () => {
  const sid = 'S'.repeat(22), mac = await W.newEcdh(), viewer = await W.newEcdh();
  const offerText = W.makeOffer({ sid, url: BASE, room: 'R'.repeat(22), eph: mac.pub }), answerText = W.makeAnswer({ sid, eph: viewer.pub });
  const keys = await W.sessionKeys(mac.privateKey, viewer.pub, offerText, answerText, 'mac');
  for (const patient of [false, true]) {
    const early = openEarly('wss://relay/room', FakeSocket);
    early.ws.onmessage({ data: 'wait' });
    const peer = new WsPeer({ url: 'wss://relay/room', offerText, answerText, keys, WebSocketImpl: FakeSocket, early, patient });
    peer.connect();
    assert.equal(peer.connectionState, patient ? 'connecting' : 'connected', 'signing in goes on at once');
    early.ws.onmessage({ data: 'peer' });
    assert.equal(peer.connectionState, 'connected');
    peer.close();
  }
});

test('a relay room opened early: what arrived before the answer is kept, the peer takes the socket over, and an unused one closes', async () => {
  const sid = 'S'.repeat(22);
  const mac = await W.newEcdh(), viewer = await W.newEcdh();
  const offerText = W.makeOffer({ sid, url: BASE, room: 'R'.repeat(22), eph: mac.pub });
  const answerText = W.makeAnswer({ sid, eph: viewer.pub });
  const keys = await W.sessionKeys(mac.privateKey, viewer.pub, offerText, answerText, 'mac');
  let opened = 0;
  const Socket = class extends FakeSocket { constructor(u) { super(u); opened++; } };
  const early = openEarly('wss://relay/room', Socket);
  assert.equal(early.ws.binaryType, 'arraybuffer');
  early.ws.onmessage({ data: 'peer' }); // the viewer arrived in the room while the answer was on its way
  const peer = new WsPeer({ url: 'wss://relay/room', offerText, answerText, keys, WebSocketImpl: Socket, early });
  peer.connect();
  assert.equal(opened, 1, 'no second connection');
  assert.equal(peer.connectionState, 'connected', 'the "peer" that came early counts');
  early.close();
  assert.equal(early.ws.closed, false, 'once taken over, the early socket is the peer\'s');
  peer.close?.();

  // Closed before it was needed (the relay went away): the peer connects afresh.
  const gone = openEarly('wss://relay/room', Socket);
  gone.ws.onclose({ code: 1006 });
  const again = new WsPeer({ url: 'wss://relay/room', offerText, answerText, keys, WebSocketImpl: Socket, early: gone });
  again.connect();
  assert.equal(opened, 3);
  assert.notEqual(again.ws, gone.ws);
  again.close?.();

  // Never needed (the viewer went by WebRTC after all): closed.
  const unused = openEarly('wss://relay/room', Socket);
  unused.close();
  assert.equal(unused.ws.closed, true);
});

test('media over the relay: frames go whole, and a backed-up link drops frames, slows down, and asks for a keyframe once it has caught up', async () => {
  const { peer, macSocket, viewer } = await relayPair();
  macSocket.onmessage({ data: 'peer' });
  let t = 0;
  const keyframes = [];
  const targets = [];
  const media = new WsMediaSender({ peer, now: () => t, onKeyframe: () => keyframes.push(t), onBitrate: k => targets.push(k) });
  media.start();
  assert.equal(keyframes.length, 1, 'a keyframe is asked for at the start');
  const frame = (keyframe, n = 1000) => ({ keyframe, ptsUs: t * 1000, data: new Uint8Array(n).fill(keyframe ? 1 : 2) });
  media.pushVideo(frame(false));
  assert.equal(media.totals.videoFrames, 0, 'nothing before the first keyframe');
  media.pushVideo(frame(true));
  media.pushVideo(frame(false));
  media.pushAudio({ ptsUs: 0, data: Buffer.alloc(60) });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(media.totals.videoFrames, 2);
  assert.deepEqual(viewer.got.map(g => [g[0], g[1].keyframe]), [[W.T.VIDEO, true], [W.T.VIDEO, false]]);

  // The link backs up: frames are dropped (not queued), and the target bitrate comes down. No keyframe yet: it
  // would only be dropped too.
  const before = media.bitrate.target;
  macSocket.bufferedAmount = 10 * 1024 * 1024;
  t += 600;
  for (let i = 0; i < 5; i++) media.pushVideo(frame(false));
  assert.equal(media.totals.dropped, 5);
  assert.equal(media.totals.encoded, 8, 'every frame the encoder gave is counted: skipped before the keyframe, sent or dropped');
  assert.equal(keyframes.length, 1, 'no keyframe asked for while backed up');
  media._judge();
  assert.ok(media.bitrate.target < before, `bitrate came down (${before} → ${media.bitrate.target})`);
  // Drained again: a keyframe is asked for at once, and only a keyframe restarts the picture.
  macSocket.bufferedAmount = 0;
  media.pushVideo(frame(false));
  assert.equal(media.totals.videoFrames, 2, 'a delta frame after a drop is skipped');
  assert.equal(keyframes.length, 2, 'asked for a keyframe once caught up');
  media.pushVideo(frame(false));
  assert.equal(keyframes.length, 2, 'once');
  media.pushVideo(frame(true));
  assert.equal(media.totals.videoFrames, 3);
  const s = media.sample();
  assert.equal(typeof s.kbps, 'number');
  assert.equal(s.link, media.bitrate.link);
  media.stop();
  peer.close();
});

test('acks from the viewer: the round trip and what got through slow it to the link, and a picture too far behind drops frames until it catches up', () => {
  let t = 0;
  const keyframes = [];
  const sent = [];
  const peer = { bufferedAmount: 0, _send: (type, p) => sent.push([type, t]) };
  const media = new WsMediaSender({ peer, now: () => t, onKeyframe: () => keyframes.push(t), onBitrate: () => {} });
  media.start();
  media.bitrate.target = 6000; // as a link known to be fast would
  assert.equal(media.deliveredKbps(), null, 'no acks yet: nothing known about what got through');
  // 30 frames a second at the target (6 Mbit/s: 25 kB) into a 2 Mbit/s link with a 60 ms round trip: each frame
  // takes 100 ms to get through, so the viewer falls further behind, and acks (every 200 ms) say so.
  const link = { busyUntil: 0, arrivals: [] };
  const push = (keyframe) => {
    const ptsUs = t * 1000;
    const before = media.totals.videoFrames;
    const bytes = Math.round(media.bitrate.target * 1000 / 8 / 30) * (keyframe ? 3 : 1);
    media.pushVideo({ keyframe, ptsUs, data: new Uint8Array(bytes) });
    if (media.totals.videoFrames > before) {
      link.busyUntil = Math.max(link.busyUntil, t + 30) + bytes * 8 / 2000;
      link.arrivals.push([link.busyUntil, ptsUs]);
    }
  };
  let lastAck = -Infinity;
  const startTarget = media.bitrate.target;
  let asked = 0;
  for (let ms = 0; ms < 5000; ms += 33) {
    t = ms;
    // The encoder sends a keyframe when asked.
    const want = keyframes.length > asked;
    asked = keyframes.length;
    push(want);
    // Acks for what has arrived, every 200 ms, after 30 ms on the way back.
    const arrived = link.arrivals.filter(([at]) => at + 30 <= t);
    if (arrived.length && t - lastAck >= 200) {
      lastAck = t;
      const [at, pts] = arrived.at(-1);
      link.arrivals = link.arrivals.filter(a => a[1] > pts);
      media.onAck(pts, Math.max(0, t - 30 - at));
    }
    if (ms % 990 === 0 && ms) media._judge();
  }
  assert.ok(media.totals.dropped > 0, 'frames were dropped once the picture was too far behind');
  assert.ok(keyframes.length >= 2, 'and a keyframe asked for to start again from');
  assert.ok(media.totals.keyframes >= 2, 'which went out');
  assert.ok(media.deliveredKbps() > 1000 && media.deliveredKbps() < 2600, `what got through is the link's speed (${media.deliveredKbps()})`);
  assert.ok(media.bitrate.target < startTarget * 0.6, `the target came down to the link (${startTarget} → ${media.bitrate.target})`);
  assert.ok(media.bitrate.target < 2000, `below what the link carries (${media.bitrate.target})`);
  media.stop();
});

test('acks: on a still page a late round trip is said once, and a picture that waits for its ack still counts', () => {
  let t = 0;
  const media = new WsMediaSender({ peer: { bufferedAmount: 0, _send: () => {} }, now: () => t, onKeyframe: () => {}, onBitrate: () => {} });
  media.start();
  const said = [], picture = ptsUs => media.pushVideo({ keyframe: ptsUs === 0, ptsUs, data: new Uint8Array(3000) });
  const judge = () => { const was = media.bitrate.onReport; media.bitrate.onReport = r => { said.push(r.rtt === undefined ? null : Math.round(r.rtt * 1000)); }; media._judge(); media.bitrate.onReport = was; };
  picture(0); t = 50; media.onAck(0, 0);
  t = 100; picture(100_000); t = 380; media.onAck(100_000, 0);
  for (t = 500; t <= 2500; t += 500) judge();
  assert.ok(said[0] > 50, `${said}`);
  assert.deepEqual(said.slice(1), [null, null, null, null]);
  said.length = 0;
  picture(3_000_000); t += 900; judge();
  assert.ok(said[0] > 500, `waiting: ${said}`);
  media.stop();
});

test('acks: by a far relay, a picture still on its way is no short round trip', () => {
  let t = 0, acks = [];
  const media = new WsMediaSender({ peer: { bufferedAmount: 0, _send: () => {} }, now: () => t, onKeyframe: () => {}, onBitrate: () => {} });
  media.start();
  const said = [], on = media.bitrate.onReport;
  media.bitrate.onReport = function (r) { if (r.rtt !== undefined) said.push(Math.round(r.rtt * 1000)); return on.call(this, r); };
  const target = media.bitrate.target;
  for (; t < 30_000; t += 10) {
    if (t % 970 === 0) { media.pushVideo({ keyframe: t === 0, ptsUs: t * 1000 + 1, data: new Uint8Array(2000) }); acks.push([t + 250, t * 1000 + 1]); }
    while (acks.length && acks[0][0] <= t) media.onAck(acks.shift()[1], 0);
    if (t && t % 500 === 0) media._judge();
  }
  assert.ok(said.length > 10 && Math.min(...said) >= 250, `${said}`);
  assert.ok(media.bitrate.target >= target, `${target} to ${media.bitrate.target}`);
  media.stop();
});

test('acks: a frame acked after a wait counts only its time on the way, and acks never seen leave the old behaviour', () => {
  let t = 0;
  const peer = { bufferedAmount: 0, _send: () => {} };
  const media = new WsMediaSender({ peer, now: () => t, onKeyframe: () => {}, onBitrate: () => {} });
  media.start();
  media.pushVideo({ keyframe: true, ptsUs: 1000, data: new Uint8Array(100) });
  t = 250;
  media.onAck(1000, 190); // got there at 60 ms, acked 190 ms later
  assert.equal(media.rtt, 60);
  // A viewer that never acks: nothing is dropped for being "behind", however long ago frames went.
  const old = new WsMediaSender({ peer, now: () => t, onKeyframe: () => {}, onBitrate: () => {} });
  old.start();
  old.pushVideo({ keyframe: true, ptsUs: 1000, data: new Uint8Array(100) });
  t = 60000;
  old.pushVideo({ keyframe: false, ptsUs: 2000, data: new Uint8Array(100) });
  assert.equal(old.totals.dropped, 0);
  assert.equal(old.deliveredKbps(), null);
  media.stop();
  old.stop();
});

test('a relay session starts at 3 Mbit/s, or where the viewer\'s link was last time, even with a preset chosen at once', () => {
  let t = 0;
  const peer = { bufferedAmount: 0, _send: () => {} };
  const make = () => new WsMediaSender({ peer, quality: 'balanced', now: () => t, onKeyframe: () => {}, onBitrate: () => {} });
  const a = make();
  assert.equal(a.bitrate.target, 3000, 'not Balanced\'s own 6 Mbit/s: TCP would queue what the link can\'t carry');
  t = 500;
  a.setQuality('balanced');
  assert.equal(a.bitrate.target, 3000, 'the saved preset, sent a moment later, doesn\'t undo it');
  const b = make();
  b.bitrate.startFrom(9000);
  assert.equal(b.bitrate.target, 6000, 'a link that carried more last time starts at the preset');
  const c = make();
  c.bitrate.startFrom(2000);
  assert.equal(c.bitrate.target, 1700, 'a slower one below it');
  t = 20000;
  const d = make();
  t = 31000;
  d.setQuality('sharp');
  assert.equal(d.bitrate.target, 10000, 'only for the first moments');
});

test('a keyframe asked for too soon after the last is delayed, not lost (the relay player asks only once)', async () => {
  let t = 0;
  const keyframes = [];
  const peer = { bufferedAmount: 0, _send: () => {} };
  const media = new WsMediaSender({ peer, now: () => t, onKeyframe: () => keyframes.push(t), onBitrate: () => {} });
  media.start(); // asks for the first keyframe
  t = 1000;
  assert.equal(media.askKeyframe('relay backed up'), true);
  assert.equal(keyframes.length, 2);
  t = 1100; // the viewer asks 100 ms later: too soon for another right now…
  assert.equal(media.askKeyframe('viewer asked'), false);
  assert.equal(media.askKeyframe('viewer asked'), false, 'asking again meanwhile changes nothing');
  assert.equal(keyframes.length, 2);
  t = 1500;
  await new Promise(r => setTimeout(r, 450)); // …but it comes once the gap is over
  assert.equal(keyframes.length, 3, 'the delayed one, once');
  // Stopped meanwhile: nothing more.
  t = 2500;
  media.askKeyframe('x');
  t = 2600;
  media.askKeyframe('y');
  media.stop();
  await new Promise(r => setTimeout(r, 450));
  assert.equal(keyframes.length, 4);
});

test('a slow direct link is sent 60 frames a second too: at 30 a flicked page is a whole new picture to the encoder', () => {
  const s = Object.assign(Object.create(Session.prototype), {
    transport: 'rtc', quality: 'balanced', media: { bitrate: { target: 500, unspent: false } }, fpsGovernor: new FpsGovernor(),
    governor: { setFps() {}, need: () => 1400 }, captureEdge: () => 1280,
  });
  s._presetRates();
  assert.equal(s.captureFps(), 60, 'from the start');
  for (let i = 0; i < 6; i++) s.fpsGovernor.update(200, 1400);
  assert.equal(s.fpsGovernor.fitNow(200, 1400), undefined);
  assert.equal(s.captureFps(), 60, 'and however slow it gets');
});

test('over the relay, 60 frames a second while today\'s use is light, 30 once its share of the free allowance is used', () => {
  const at = Date.now();
  relayDay.day = ''; relayDay.today(at);
  const session = q => Object.assign(Object.create(Session.prototype), {
    transport: 'relay', quality: q, media: null, fpsGovernor: new FpsGovernor(),
    governor: { setFps() {}, need: () => 1000, fitNow() {} }, captureEdge: () => 1280, wantedEdge: () => 1280, hub: { fpsChanged() {} },
  });
  const smooth = session('smooth');
  smooth._presetRates();
  assert.equal(smooth.fpsGovernor.max, 60, 'Smooth goes at 60 over the relay too');
  assert.equal(smooth.captureFps(), 30, 'once the link shows room for it (no bitrate known here)');
  for (let i = 0; i < 6; i++) smooth.fpsGovernor.update(3600, 1000);
  assert.equal(smooth.captureFps(), 30, 'a bitrate nobody has checked is not room');
  smooth._fitLink(690);
  assert.equal(smooth.captureFps(), 30, 'a slow link stays at 30');
  smooth._fitLink(780);
  assert.equal(smooth.captureFps(), 60, 'the first reading is');
  assert.equal(smooth.fpsGovernor.need60(4000), 700, 'over the relay 60 frames a second need 700 kbit/s, whatever the picture');
  assert.equal(smooth.fpsGovernor.fitNow(690, 1000), 30, 'a slower one gets 30');
  for (let i = 0; i < 6; i++) smooth.fpsGovernor.update(900, 1000);
  assert.equal(smooth.captureFps(), 30, 'and 60 again only with room to spare');
  for (let i = 0; i < 4; i++) smooth.fpsGovernor.update(920, 1000);
  assert.equal(smooth.captureFps(), 60);
  const balanced = session('balanced');
  balanced._presetRates();
  assert.equal(balanced.fpsGovernor.max, 60, 'Balanced may step up to 60 when the link has room');

  relayDay.sent = RELAY_60_BUDGET;
  assert.equal(relayDay.maxFps(at), 30);
  const late = session('smooth');
  late._presetRates();
  assert.equal(late.captureFps(), 30, 'past the day\'s share: 30');
  assert.equal(late.fpsGovernor.max, 30);
  assert.ok(smooth.relayCap > relayDay.maxFps(at), 'a session at 60 sees the allowance used (the status timer then caps it)');
  assert.equal(relayDay.maxFps(at + 24 * 3600 * 1000), 60, 'a new UTC day starts afresh');
  relayDay.day = ''; relayDay.sent = 0;
});

test('an echo without a number ("still there?") says nothing of the link, and is no error', () => {
  const media = new WsMediaSender({ peer: { bufferedAmount: 0, _send: () => {} }, now: () => 1000, onKeyframe: () => {}, onBitrate: () => {} });
  media.start();
  assert.doesNotThrow(() => media.noteEcho(undefined));
  media.stop();
});

test('held back behind a whole picture, the small frames after it ask for no other: it would only be held back itself', () => {
  let t = 10_000;
  const asked = [], sent = [];
  const media = new WsMediaSender({ peer: { bufferedAmount: 0, av: true, _send: (type, p) => sent.push(p.length) }, now: () => t, onKeyframe: () => asked.push(t), onBitrate: () => {} });
  media.start();
  t += 1000; // (the last one was asked for long enough ago)
  Object.assign(media, { acks: true, firsts: null, rtts: [[t, 60]], rtt: 60 });
  asked.length = sent.length = 0;
  media.inflight = [[1, t - 1500, 30_000], [2, t - 300, 60_000]]; // an older one not through yet, and the whole one behind it
  media.whole = { sent: t - 300, by: t + 300, all: t + 800, spare: 10_000 };
  media.waitingForKeyframe = false;
  media.pushVideo({ keyframe: false, ptsUs: 3, data: new Uint8Array(200) });
  assert.equal(sent.length, 1, 'a small one goes along');
  media.waitingForKeyframe = true; // (a large one was held back)
  for (let i = 0; i < 12; i++) { t += 33; media.pushVideo({ keyframe: false, ptsUs: 4 + i, data: new Uint8Array(200) }); }
  assert.deepEqual(asked, []);
  media.stop();
});

test('before the first ack, only a little goes out beyond the first frame: a slow link is not buried at sign-in', () => {
  // 3 Mbit/s (12.5 kB frames at 30 a second) to a viewer that acks, on a link too slow for any ack to come back yet.
  let t = 0;
  const run = av => {
    const peer = { bufferedAmount: 0, av, _send: () => {} };
    const media = new WsMediaSender({ peer, now: () => t, onKeyframe: () => {}, onBitrate: () => {} });
    media.start();
    let out = 0;
    for (let i = 0; i < 45; i++) {
      t = i * 33;
      const before = media.totals.videoFrames;
      const bytes = i === 0 ? 60_000 : 12_500;
      media.pushVideo({ keyframe: i === 0, ptsUs: t * 1000, data: new Uint8Array(bytes) });
      if (media.totals.videoFrames > before) out += bytes;
    }
    const totals = { ...media.totals, out };
    // The first ack, 60 kB in a second and a half: a slow link, so not yet. Once it has everything, from a keyframe.
    const again = () => { t += 33; media.pushVideo({ keyframe: true, ptsUs: t * 1000, data: new Uint8Array(12_500) }); return media.totals.videoFrames - totals.videoFrames; };
    const last = media.inflight.at(-1)[0];
    media.onAck(0, 0);
    totals.after = [again()];
    media.onAck(last, 0);
    totals.after.push(again());
    media.stop();
    return totals;
  };
  const acking = run(true);
  assert.ok(acking.out <= 60_000 + 64 * 1024, `the first keyframe and at most 64 kB more (${acking.out})`);
  assert.ok(acking.dropped > 30, `the rest dropped (${acking.dropped})`);
  assert.deepEqual(acking.after, [0, 1], 'frames go again once what was out has arrived');
  // A viewer that never acks (an older one): as before, nothing held back for acks that won't come.
  const older = run(false);
  assert.equal(older.dropped, 0);
  assert.equal(older.out, 60_000 + 44 * 12_500);
});

test('frames held back before the first ack are not taken for a full link', () => {
  let t = 1000;
  const peer = { av: true, bufferedAmount: 0, _send: () => {} };
  const media = new WsMediaSender({ peer, now: () => t, onKeyframe: () => {}, onBitrate: () => {} });
  media.enabled = true;
  const start = media.bitrate.target;
  // The link stands still for the first 900 ms: nothing is acked, and most frames are held back.
  let pts = 0;
  for (; t < 1900; t += 33) {
    media.pushVideo({ keyframe: pts % 10 === 0, ptsUs: ++pts, data: Buffer.alloc(12_000) });
    if (pts % 15 === 0) media._judge();
  }
  assert.ok(media.totals.dropped > 5, 'frames were held back');
  assert.equal(media.bitrate.target, start, 'the bitrate stays');
  assert.equal(media.bitrate.room, 0, 'and no limit is remembered');
  media.stop();
});

test('sound that would arrive over a second late is dropped; once the picture catches up it goes again', () => {
  let t = 0;
  const sent = [];
  const peer = { bufferedAmount: 0, av: true, _send: (type) => sent.push(type) };
  const media = new WsMediaSender({ peer, now: () => t, onKeyframe: () => {}, onBitrate: () => {} });
  media.start();
  media.pushVideo({ keyframe: true, ptsUs: 0, data: new Uint8Array(1000) });
  media.onAck(0, 0); // the viewer acks: it is one that says how far behind it is
  media.pushVideo({ keyframe: false, ptsUs: 33_000, data: new Uint8Array(1000) });
  const sound = () => { for (let i = 0; i < 3; i++) media.pushAudio({ ptsUs: t * 1000 + i, data: Uint8Array.of(1, 2, 3) }); };
  t = 500; sound();
  assert.equal(media.totals.audioDropped, 0, 'half a second behind: sent');
  t = 1600; sound();
  assert.equal(media.totals.audioDropped, 3, 'over a second behind: dropped');
  assert.equal(sent.filter(x => x === W.T.AUDIO).length, 1, 'only the first batch went');
  media.onAck(33_000, 0); // caught up
  t = 1700; sound();
  assert.equal(media.totals.audioDropped, 3, 'caught up: sent again');
  assert.equal(sent.filter(x => x === W.T.AUDIO).length, 2);
  media.stop();
});

test('sound inside video messages, for a viewer that takes it so: one relay message instead of two, nothing lost', () => {
  let t = 0;
  const run = av => {
    const sent = [];
    const peer = { bufferedAmount: 0, av, _send: (type, p) => sent.push([type, p]) };
    const media = new WsMediaSender({ peer, now: () => t, onKeyframe: () => {}, onBitrate: () => {} });
    media.start();
    // A second of 60 frames a second with sound every 20 ms (a packet of 3 bytes each).
    for (let ms = 0; ms < 1000; ms++) {
      if (ms % 20 === 0) media.pushAudio({ ptsUs: ms * 1000, data: Uint8Array.of(1, 2, 3) });
      if (ms % 16 === 0) media.pushVideo({ keyframe: ms === 0, ptsUs: ms * 1000, data: new Uint8Array(50).fill(7) });
    }
    media.stop();
    return sent;
  };
  const before = run(false), after = run(true);
  // Separately, the sound waiting goes just before each frame: at 60 frames a second, a sound message nearly every
  // time (50 packets in 63 frames).
  assert.equal(before.length, 63 + 50, 'separately: 63 frames and 50 sound messages');
  assert.equal(after.length, 63, 'together: one message a frame');
  // What the viewer reads: every frame whole, and every sound packet once, in order.
  const packets = [];
  for (const [type, p] of after) {
    assert.equal(type, W.T.VIDEO);
    const v = W.readVideo(p);
    assert.equal(v.data.length, 50);
    assert.ok(v.data.every(b => b === 7));
    if (v.audio) packets.push(...W.readAudio(v.audio).map(a => a.ptsUs));
  }
  assert.deepEqual(packets, Array.from({ length: packets.length }, (_, i) => i * 20000), 'in order, none twice');
  assert.ok(packets.length >= 49, `${packets.length} of 50 sound packets went with frames (the last may still wait)`);
  // A plain frame (no sound waiting) is as before, and an old reader of such a frame is unaffected.
  const plain = W.readVideo(W.videoPayload({ keyframe: true, ptsUs: 5, data: Uint8Array.of(9, 9) }));
  assert.deepEqual([plain.keyframe, plain.ptsUs, [...plain.data], plain.audio], [true, 5, [9, 9], null]);
});

test('relay sender: a link that stands still is told from one that is slow, by its acks', () => {
  let t = 10_000, pts = 0;
  const peer = { av: true, bufferedAmount: 0, _send: () => {} };
  const media = new WsMediaSender({ peer, now: () => t, onKeyframe: () => {}, onBitrate: () => {} });
  media.enabled = true;
  const frame = () => { pts += 33_000; media.pushVideo({ keyframe: pts === 33_000, ptsUs: pts, data: Buffer.alloc(2000) }); return pts; };
  // Slow: every frame acked 400 ms after it went out, but one after another.
  const out = [];
  for (let i = 0; i < 60; i++) {
    out.push([t + 400, frame()]);
    t += 33;
    while (out.length && out[0][0] <= t) media.onAck(out.shift()[1]);
    assert.equal(media.stalled(), false, `slow, not still (${i})`);
  }
  // Nothing on screen for two seconds: no frames out, so no acks is no stall.
  while (out.length) media.onAck(out.shift()[1]);
  t += 2000;
  assert.equal(media.stalled(), false, 'quiet');
  const last = frame();
  t += 300;
  assert.equal(media.stalled(), false);
  t += 200;
  assert.equal(media.stalled(), true, 'half a second, a frame out, no ack');
  t += 400;
  media.onAck(last);
  t += 1000;
  assert.equal(media.stalled(), true, 'just over: what got through in the last second still has it in');
  t += 600;
  assert.equal(media.stalled(), false);
  media.stop();
});

test('relay sender: a poor link remembered from last time is let go of as soon as pictures get through faster', () => {
  let t = 10_000, pts = 0;
  const peer = { av: true, bufferedAmount: 0, _send: () => {} };
  const start = (kbps, hint = 300) => {
    const media = new WsMediaSender({ peer, quality: 'balanced', now: () => t, onKeyframe: () => {}, onBitrate: () => {} });
    media.enabled = true;
    if (hint) media.bitrate.startFrom(hint);
    pts = 0;
    // One picture of `bytes`, over a link of `kbps` with a 35 ms round trip, acked 20 ms after it came.
    media.show = bytes => {
      pts += 33_000;
      media.pushVideo({ keyframe: pts === 33_000, ptsUs: pts, data: Buffer.alloc(bytes) });
      t += 35 + bytes * 8 / kbps + 20;
      media.onAck(pts, 20);
      return media.bitrate.target;
    };
    return media;
  };
  let m = start(50_000);
  assert.equal(m.bitrate.target, 255, 'starts just below what it was');
  assert.equal(m.show(1000), 255, 'a tiny picture says nothing');
  const after = m.show(12_000); // 96 kbit in 37 ms
  assert.ok(after > 1500 && after <= 3000, `a picture that came at once does: ${after}`);
  m.show(30_000);
  assert.equal(m.bitrate.target, 3000, 'no higher than a session without a memory starts');
  assert.equal(m.bitrate.ceilingHinted, false);
  assert.equal(m.show(60_000), 3000, 'and on from there as one');
  m = start(300);
  for (let i = 0; i < 5; i++) assert.equal(m.show(12_000), 255, 'the link is as poor as it was');
  m = start(1000);
  m.show(18_000);
  assert.ok(m.bitrate.target > 450 && m.bitrate.target < 800, `part of the way on a link that is part better: ${m.bitrate.target}`);
  m = start(50_000);
  m.bitrate._cut(t, 300, 'packets queueing');
  m.bitrate.lastDecrease = t;
  const cut = m.bitrate.target;
  m.show(12_000);
  assert.equal(m.bitrate.target, cut, 'not after a cut in this session: that is no memory');
});

test('which relay is up is looked up ahead of time, so an offer does not wait for it', async () => {
  const BACKUP = 'https://perchrelay.shares.zrok.io';
  const s = await store();
  const main = fakeWorker(), backup = fakeWorker();
  let t = 0, mainDown = false;
  const r = new WorkerRelay({ store: s, now: () => t, fetchImpl: (url, opts) => {
    if (url.startsWith(BACKUP)) return backup.fetchImpl(url, opts);
    if (mainDown) throw new Error('offline');
    return main.fetchImpl(url, opts);
  } });
  await r.keepPick(); // no relay yet: nothing to look at
  await r.save(BASE);
  let calls = main.calls.length;
  await r.keepPick();
  assert.equal(main.calls.length, calls, 'no backup: there is nothing to choose');
  backup.secret = main.secret;
  await r.saveBackup(BACKUP);
  for (let i = 0; i < 20; i++) {
    t += 30_000;
    await r.keepPick();
    calls = main.calls.length;
    assert.equal(await r.pick(), BASE);
    assert.equal(main.calls.length, calls, 'the offer asked nothing');
  }
  assert.ok(main.calls.length < 14, `a look every minute and a half, not every half minute (${main.calls.length})`);
  // The main relay goes down just after a look: the offer that finds out makes the next one look.
  mainDown = true;
  assert.equal(await r.pick(), BASE);
  r.pickFailed();
  assert.equal(await r.pick(), BACKUP);
  // A look that was under way when the backup was removed is not kept.
  t += 100_000;
  const looking = r.keepPick();
  r.removeBackup();
  await looking;
  assert.equal(r._picked, null);
  assert.equal(await r.pick(), BASE);
});

// A session's first seconds over a pretend relay link: `rate` kbit/s (TCP: everything queues, nothing is lost), `rtt` ms
// there and back, held back at some moment (`stall`: [from, until]); the viewer acks at most every 200 ms.
// `still`: hardly anything to send after the first picture; `wifi`: up to so many ms late at random (the order kept).
function firstSeconds({ rate = Infinity, rtt = 60, stall = null, hint = 0, still = false, wifi = 0, seed = 1 }) {
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  let last = 0, t = 1000, free = 0, due = null, lastAck = -Infinity, cutAt = 0, held = 0, roomAt = 0;
  const arriving = [], acks = [];
  const peer = { bufferedAmount: 0, av: true, _send: () => {} };
  const m = new WsMediaSender({ peer, now: () => t, onKeyframe: () => {}, onBitrate: () => {}, onRoom: () => { roomAt = t - 1000; } });
  m.start();
  if (hint) m.bitrate.startFrom(hint);
  const start = m.bitrate.target;
  for (let ms = 0; ms < 2500; ms++) {
    t = 1000 + ms;
    if (ms % 33 === 0) {
      const n = m.totals.videoFrames, bytes = ms === 0 || m.waitingForKeyframe ? 28_000 : still ? 900 : Math.round(m.bitrate.target * 1000 / 8 / 30);
      m.pushVideo({ keyframe: ms === 0 || m.waitingForKeyframe, ptsUs: ms * 1000, data: new Uint8Array(bytes) });
      if (m.totals.videoFrames > n) {
        free = Math.max(free, t) + bytes * 8 / rate;
        let at = last = Math.max(last, free + rtt / 2 + wifi * random());
        if (stall && at > stall[0] && at < stall[1]) at = stall[1];
        arriving.push({ at, pts: ms * 1000 });
      } else held += 33;
    }
    while (arriving.length && arriving[0].at <= t) due = arriving.shift();
    if (due && t - lastAck >= 200) { acks.push({ at: t + rtt / 2, pts: due.pts, held: t - due.at }); lastAck = t; due = null; }
    while (acks.length && acks[0].at <= t) { const a = acks.shift(); m.onAck(a.pts, a.held); }
    if (!cutAt && m.bitrate.target < start) cutAt = ms;
  }
  m.stop();
  return { target: m.bitrate.target, start, cutAt, held, roomAt };
}

test('a first session over a slow relay link: its first acks say how fast it is, and nothing is piled on before', () => {
  for (const [rate, within, held] of [[600, 1500, 1500], [1000, 1000, 900], [2000, 1000, 500]]) {
    const r = firstSeconds({ rate });
    assert.ok(r.target > rate * 0.7 && r.target < rate * 0.9, `${rate}: ${r.target}`);
    assert.ok(r.cutAt > 0 && r.cutAt < within, `${rate}: after ${r.cutAt} ms`);
    assert.ok(r.held < held, `${rate}: held back ${r.held} ms`);
  }
  const was = firstSeconds({ rate: 800, hint: 8000 });
  assert.equal(was.start, 6000);
  assert.ok(was.target < 800 && was.cutAt < 1500, `a good link remembered that is poor today: ${was.target} after ${was.cutAt} ms`);
});

test('... read off both gaps between the first arrivals, not the quicker one', () => {
  // As they came in tests/e2e/latency.bench.mjs, busy screen, 24 December 2026: [ms, bytes, round trip].
  const read = came => {
    const m = new WsMediaSender({ peer: { bufferedAmount: 0, av: true, _send: () => {} }, now: () => 5000, onKeyframe: () => {}, onBitrate: () => {} });
    m.start();
    for (const [at, bytes, rtt] of came) m._judgeFirst(5000 + at, bytes, rtt);
    m.stop();
    return m.bitrate.ceiling;
  };
  for (const [link, came] of [
    [400, [[0, 18716, 571], [133, 11078, 670], [412, 13202, 916]]],
    [1000, [[0, 18796, 218], [121, 11146, 304], [322, 27737, 438]]],
    [2000, [[0, 18697, 158], [178, 39093, 236], [372, 53185, 296]]],
  ]) {
    const kbps = read(came);
    assert.ok(kbps > link * 0.9 && kbps < link * 1.2, `${link}: read as ${Math.round(kbps)}`);
  }
  // One far quicker than the other says nothing; the two after it do.
  const odd = [[0, 15000, 500], [90, 21800, 600], [390, 15000, 800]];
  assert.equal(read(odd), 0);
  const kbps = read([...odd, [690, 15000, 1000]]);
  assert.ok(Math.abs(kbps - 400) < 5, `read as ${kbps}`);
});

test('... and one that carries it, near, far or held up by Wi-Fi for a moment, is left alone', () => {
  for (const link of [{}, { rtt: 10 }, { rtt: 220 }, { rate: 12000 }, { stall: [1100, 1300] }, { stall: [1300, 1700] }, { rate: 20000, stall: [1500, 1750] }]) {
    const r = firstSeconds(link);
    assert.equal(r.cutAt, 0, JSON.stringify(link));
    assert.ok(r.target >= 3000, JSON.stringify(link));
    assert.ok(r.held <= 330, `${JSON.stringify(link)}: held back ${r.held} ms`);
  }
});

test('... and a still screen on Wi-Fi that holds its small pictures up is not taken for a slow link', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const r = firstSeconds({ rate: 50000, rtt: 45, still: true, wifi: 160, seed });
    assert.equal(r.cutAt, 0, `seed ${seed}: ${r.target}`);
  }
  for (let seed = 1; seed <= 20; seed++) {
    const r = firstSeconds({ rate: 300, still: true, wifi: 60, seed });
    assert.ok(r.roomAt === 0, `a slow one is not taken for a fast one either (seed ${seed})`);
  }
});

test('a fast relay link with nothing remembered starts as one remembered does, within a second; a slower one is found out', () => {
  for (const link of [{}, { rtt: 220 }, { rate: 20000 }]) {
    const r = firstSeconds(link);
    assert.equal(r.target, 6000, JSON.stringify(link));
    assert.ok(r.roomAt > 0 && r.roomAt < 1100, `${JSON.stringify(link)}: after ${r.roomAt} ms`);
  }
  for (const rate of [1000, 2000]) assert.equal(firstSeconds({ rate }).roomAt, 0);
  // Where the first pictures don't say, more is tried, and the next acks say how much was too much.
  for (const rate of [3500, 4000, 5000]) {
    const r = firstSeconds({ rate });
    assert.ok(r.target >= rate * 0.75 && r.target < rate, `${rate}: ${r.target}`);
  }
  const far = firstSeconds({ rate: 8000, rtt: 100 });
  assert.equal(far.target, 6000);
  assert.ok(far.roomAt < 2000, `after ${far.roomAt} ms`);
  // A poor link remembered is climbed out of by what gets through (noteProven), as before.
  assert.equal(firstSeconds({ hint: 300 }).roomAt, 0);
});

// A still screen (900 bytes a frame, a whole picture 12 KB) after the first pictures were read as a 400 kbit/s link,
// over a link of `rate`: when it got out of that, how many pictures were asked for, and the highest target.
function stillAfterGuess(rate, seconds = 40) {
  let t = 1000, free = 0, want = false, asked = 0, due = null, lastAck = -Infinity, most = 0, outAt = 0;
  const arriving = [], acks = [], rtt = 80;
  const m = new WsMediaSender({ peer: { bufferedAmount: 0, av: true, _send: () => {} }, now: () => t, onKeyframe: () => { want = true; asked++; }, onBitrate: () => {} });
  m.start();
  asked = 0;
  m.firsts = null;
  for (let ms = 0; ms < seconds * 1000; ms++) {
    t = 1000 + ms;
    if (ms % 33 === 0) {
      const n = m.totals.videoFrames, key = want || ms === 0, bytes = key ? 12_000 : 900;
      m.pushVideo({ keyframe: key, ptsUs: ms * 1000, data: new Uint8Array(bytes) });
      if (m.totals.videoFrames > n) { want = false; free = Math.max(free, t) + bytes * 8 / rate; arriving.push({ at: free + rtt / 2, pts: ms * 1000, key }); }
    }
    while (arriving.length && arriving[0].at <= t && !due?.key) due = arriving.shift();
    if (due && (due.key || t - lastAck >= 200)) { acks.push({ at: t + rtt / 2, pts: due.pts, held: t - due.at }); lastAck = t; due = null; }
    while (acks.length && acks[0].at <= t) { const a = acks.shift(); m.onAck(a.pts, a.held); }
    if (ms === 1000) assert.ok(m.bitrate.noteMeasured(400));
    if (ms > 1000 && ms % 500 === 0) m._judge();
    if (ms > 1000) { most = Math.max(most, m.bitrate.target); if (!outAt && m.bitrate.target > 600) outAt = ms - 1000; }
  }
  m.stop();
  return { most, outAt, asked };
}

test('a still screen on a link taken for a slow one: one whole picture shows whether it is', () => {
  const fast = stillAfterGuess(50_000);
  assert.ok(fast.outAt > 0 && fast.outAt < 4500, `out of it after ${fast.outAt} ms`);
  const slow = stillAfterGuess(400);
  assert.equal(slow.outAt, 0, `a slow one stays where it was: ${slow.most}`);
  assert.ok(slow.asked >= 2 && slow.asked <= 4, `and is asked ever less often: ${slow.asked} in 40 s`);
});

// A relay link whose screen is calm, then moves for a second or two (its first picture four times the size), over and over:
// `rate` kbit/s, `wifi` ms of jitter. How many times the bitrate fell by more than half in half a second, its mean, and the
// 95th percentile of a moving picture's delay (ms).
function bursts({ rate, wifi, seed, seconds = 90 }) {
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  let t = 1000, free = 0, last = 0, due = null, lastAck = -Infinity, until = 0, next = 3000, first = false, want = true;
  let halved = 0, sum = 0, n = 0, was = 0;
  const arriving = [], acks = [], delays = [];
  const m = new WsMediaSender({ peer: { bufferedAmount: 0, av: true, _send: () => {} }, now: () => t, onKeyframe: () => { want = true; }, onBitrate: () => {} });
  m.start();
  for (let ms = 0; ms < seconds * 1000; ms++) {
    t = 1000 + ms;
    if (ms >= next && ms >= until) { until = ms + 500 + 1500 * random(); next = until + 1500 + 4000 * random(); first = true; }
    if (ms % 33 === 0) {
      const moving = ms < until, sent = m.totals.videoFrames;
      const bytes = want ? 28_000 : moving ? Math.round(m.bitrate.target * 1000 / 8 / 30 * (first ? 4 : 1)) : 900;
      m.pushVideo({ keyframe: want, ptsUs: ms * 1000, data: new Uint8Array(bytes) });
      if (m.totals.videoFrames > sent) {
        want = false;
        if (moving) first = false;
        free = Math.max(free, t) + bytes * 8 / rate;
        last = Math.max(last, free + 25 + wifi * random());
        arriving.push({ at: last, pts: ms * 1000 });
        if (moving) delays.push(last - t);
      }
    }
    while (arriving.length && arriving[0].at <= t) due = arriving.shift();
    if (due && t - lastAck >= 200) { acks.push({ at: t + 25, pts: due.pts, held: t - due.at }); lastAck = t; due = null; }
    while (acks.length && acks[0].at <= t) { const a = acks.shift(); m.onAck(a.pts, a.held); }
    if (ms && ms % 500 === 0) m._judge();
    if (ms > 5000) { sum += m.bitrate.target; n++; if (was && m.bitrate.target < was / 2) halved++; }
    was = m.bitrate.target;
  }
  m.stop();
  assert.ok(m.proven.length < 20 && m.sentLog.length < 120, `what it remembers stays small: ${m.proven.length}, ${m.sentLog.length}`);
  delays.sort((a, b) => a - b);
  return { halved, mean: sum / n, p95: delays[Math.floor(delays.length * 0.95)] };
}

test('a calm screen that starts to move: what has had no time to be acked is not taken for the link', () => {
  const over = (link, key) => { let sum = 0; for (let s = 1; s <= 10; s++) sum += bursts({ ...link, seed: s * 7919 })[key]; return sum / 10; };
  const jittery = { rate: 8000, wifi: 120 };
  assert.ok(over(jittery, 'halved') <= 0.2, `cut by more than half ${over(jittery, 'halved')} times in 90 s`);
  // And a link that is slow is still found, and its pictures not left to queue.
  for (const rate of [2500, 4000]) {
    const slow = { rate, wifi: 20 };
    assert.ok(over(slow, 'mean') < rate * 0.85, `${rate}: ${over(slow, 'mean')}`);
    assert.ok(over(slow, 'p95') < 200, `${rate}: ${over(slow, 'p95')} ms`);
  }
});

// A moving screen for `seconds` over a link that carries `rate` kbit/s (`startRate` for its first 1.2 s) and, about every
// `gap` ms, stands still both ways for up to `hold` ms, whatever is sent: Wi-Fi, or a busy computer. The mean bitrate and
// frames a second after ten seconds, and the share of the time under 1 Mbit/s.
function heldUp({ rate = Infinity, startRate = rate, gap = 0, hold = 0, seed, seconds = 120 }) {
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  let t = 1000, free = 0, due = null, lastAck = -Infinity, want = true, until = 0, next = gap ? 5000 : Infinity, tick = 0;
  let sum = 0, n = 0, low = 0, shown = 0;
  const arriving = [], acks = [];
  const m = new WsMediaSender({ peer: { bufferedAmount: 0, av: true, _send: () => {} }, now: () => t, onKeyframe: () => { want = true; }, onBitrate: () => {} });
  m.start();
  for (let ms = 0; ms < seconds * 1000; ms++) {
    t = 1000 + ms;
    if (ms >= next) { until = t + 100 + (hold - 100) * random() ** 2; next = until + 200 - 1000 - gap * Math.log(1 - random() * 0.999); }
    if (ms >= tick) {
      const every = m.bitrate.target >= 3000 ? 1000 / 60 : 1000 / 30, sent = m.totals.videoFrames;
      tick += every;
      const bytes = want ? Math.max(8000, Math.min(60000, m.bitrate.target * 1000 / 64)) : Math.round(m.bitrate.target / 8 * every * (0.6 + 0.8 * random()));
      m.pushVideo({ keyframe: want, ptsUs: ms * 1000, data: new Uint8Array(bytes) });
      if (m.totals.videoFrames > sent) { want = false; free = Math.max(free, t) + bytes * 8 / (ms < 1200 ? startRate : rate); arriving.push({ at: free + 30 + 5 * random(), pts: ms * 1000 }); }
    }
    if (t >= until) while (arriving.length && arriving[0].at <= t) { due = { pts: arriving.shift().pts, at: t }; if (ms > 10000) shown++; }
    if (due && t - lastAck >= 200) { acks.push({ at: t + 30, pts: due.pts, held: t - due.at }); lastAck = t; due = null; }
    if (t >= until) while (acks.length && acks[0].at <= t) { const a = acks.shift(); m.onAck(a.pts, a.held); }
    if (ms && ms % 500 === 0) m._judge();
    if (ms > 10000) { sum += m.bitrate.target; n++; if (m.bitrate.target < 1000) low++; }
  }
  m.stop();
  assert.ok(m.fast.length < 200, `what it remembers stays small: ${m.fast.length}`);
  return { mean: sum / n, low: low / n, fps: shown / (seconds - 10) };
}
const heldUpOver = (link, key) => { let sum = 0; for (let s = 1; s <= 6; s++) sum += heldUp({ ...link, seed: s * 7919 })[key]; return sum / 6; };

test('a fast link that stands still again and again is not taken for a slow one', () => {
  const link = { gap: 1200, hold: 1300 };
  assert.ok(heldUpOver(link, 'low') < 0.01, `under 1 Mbit/s for ${Math.round(100 * heldUpOver(link, 'low'))}% of the time`);
  assert.ok(heldUpOver(link, 'mean') > 9000, `${heldUpOver(link, 'mean')}`);
  // ... and a slow one that does so too is still found.
  for (const rate of [1000, 3000]) assert.ok(heldUpOver({ ...link, rate }, 'mean') < rate, `${rate}: ${heldUpOver({ ...link, rate }, 'mean')}`);
});

test('a hiccup at sign-in is not remembered as the link for minutes', () => {
  assert.ok(heldUpOver({ rate: 4000, startRate: 1500 }, 'mean') > 2900, `${heldUpOver({ rate: 4000, startRate: 1500 }, 'mean')}`);
  assert.ok(heldUpOver({ rate: 1500 }, 'mean') < 1500, 'a link that is that slow is');
});

// A link that falls while pictures are on their way (made up: a clock, a queue at `rate()`, a page that acks as connection.js does).
function fallingLink({ rate, seconds, busy = 1, late = 0, most = 60000, smaller = 0, far = 40 }) { // (`late`: ms until the screen's first picture; `most`: bytes of a whole one; `smaller`: of one 60 ms after the link is found slow)
  let t = 1000, target = 3000, key = false, pts = 0, newest = null, ackedAt = -Infinity;
  const queue = [], coming = [], acks = [], echoes = [], targets = [], shown = [], sizes = [], wholes = [];
  let resize = Infinity;
  const peer = { av: true, bufferedAmount: 0, _send: (type, p) => { if (pts % 2 === 0) wholes.push(p.length); queue.push({ left: p.length * 8, pts, key: pts % 2 === 0 }); } };
  const media = new WsMediaSender({ peer, now: () => t, onKeyframe: () => { key = true; }, onBitrate: k => { target = k; targets.push([(t - 1000) / 1000, k]); },
    echo: (n, bytes = 50) => queue.push({ left: bytes * 8, n }), onSlow: k => { sizes.push([(t - 1000) / 1000, k]); if (smaller && resize === Infinity) { resize = t + 60; return true; } return false; } });
  media.start();
  clearInterval(media.tick);
  for (let ms = 0; ms < seconds * 1000; ms++) {
    t = 1000 + ms;
    if (t === resize) { most = smaller; key = true; media.sizeThere?.(); }
    for (let can = rate(ms / 1000); can > 0 && queue.length;) {
      const n = Math.min(can, queue[0].left);
      can -= n;
      if ((queue[0].left -= n) <= 0) { const f = queue.shift(); if (f.pts) coming.push({ at: t + far, pts: f.pts, key: f.key }); else if (f.n) echoes.push({ at: t + far * 2, n: f.n }); }
    }
    while (coming.length && coming[0].at <= t) { newest = { ...coming.shift(), at: t }; shown.push(ms / 1000); }
    if (newest && (newest.key || t - ackedAt >= 200)) { acks.push({ at: t + far, pts: newest.pts, held: t - newest.at }); newest = null; ackedAt = t; }
    while (echoes.length && echoes[0].at <= t) media.noteEcho(echoes.shift().n);
    while (acks.length && acks[0].at <= t) { const a = acks.shift(); media.onAck(a.pts, a.held); }
    if (ms % 33 === 0 && ms >= late) {
      pts = ms * 1000 + (key ? 2 : 1); // (even: a whole picture)
      const n = key && smaller ? most : key ? Math.max(9000, Math.min(most, target * (most > 60000 ? 34 : 12))) : target * busy * 1000 / 8 / 30;
      const whole = key;
      key = false;
      media.pushVideo({ keyframe: whole, ptsUs: pts, data: new Uint8Array(Math.round(n)) });
    }
    if (ms % 500 === 499) media._judge();
  }
  media.stop();
  return { targets, shown, sizes, wholes, end: target, at: s => targets.findLast(([when]) => when <= s)?.[1] ?? 3000 };
}

test('the relay on a slow link, the screen late to start: its first pictures still say how fast the link is', () => {
  for (const [rate, late] of [[500, 0], [500, 1200], [500, 2500], [300, 0], [300, 800]]) {
    const r = fallingLink({ rate: () => rate, seconds: 10, late, most: 110000 }); // (a first picture of 102 kB, as at 1280x720)
    const gap = r.shown.reduce((most, s, i, all) => (i ? Math.max(most, s - all[i - 1]) : most), 0);
    assert.ok(gap < 1, `${rate} kbit/s, ${late} ms late: the picture stood still for ${gap.toFixed(1)} s; ${JSON.stringify(r.targets)}`);
  }
});

test('the relay on a slow link: after the first picture none goes out whole at its size again, as the smaller one is on its way', () => {
  for (const rate of [300, 500, 700, 1000, 1200, 1500]) {
    const r = fallingLink({ rate: () => rate, seconds: 8, most: 110000, smaller: 23000 });
    assert.equal(r.sizes.length >= 1, true, 'a smaller picture was asked for');
    assert.equal(r.wholes.filter(n => n > 60000).length, 1, `${rate} kbit/s: ${r.wholes}`);
    assert.ok(r.wholes.length >= 2, `and the smaller one went: ${r.wholes}`);
  }
});

test('the relay at 1000 kbit/s: once the first pictures are all in, what they took says it is slow, not far', () => {
  // (Arrivals and sizes of a real session, January 2027: two acks in a row never said it.)
  for (const [trip, slow] of [[69, true], [860, false]]) {
    let t = 1000, asked = 0, echo = null;
    const slower = [];
    const media = new WsMediaSender({ peer: { av: true, bufferedAmount: 0, _send: () => {} }, now: () => t, onKeyframe: () => { asked++; },
      echo: n => { echo = n; }, onSlow: k => { slower.push(k); return true; } });
    media.start();
    clearInterval(media.tick);
    const push = (ms, kB, keyframe = false) => { t = 1000 + ms; media.pushVideo({ keyframe, ptsUs: ms * 1000, data: new Uint8Array(kB * 1000) }); };
    push(1, 101, true);
    push(34, 2); t = 1000 + trip; media.noteEcho?.(echo);
    push(Math.max(35, 67), 5); push(167, 20); push(234, 13); push(334, 60); // (the last is over what may go out before the first ack)
    for (const [at, pts] of [[881, 1], [930, 67], [1197, 234]]) { t = 1000 + at; media.onAck(pts * 1000, 0); }
    const before = asked;
    push(1210, 3);
    assert.equal(slower.length, slow ? 1 : 0, `empty round trip ${trip} ms: ${slower}`);
    if (slow) assert.ok(slower[0] > 600 && slower[0] < 1000, `${slower[0]}`);
    assert.equal(asked - before, slow ? 0 : 1, 'a slow link gets nothing at the old size any more, a far one goes on');
    media.stop();
  }
});

test('the relay on a far link, or one that stands still for a moment at the start, is not taken for a slow one', () => {
  for (const far of [10, 40, 100, 150, 300]) for (const still of [0, 0.3, 0.6, 0.9]) {
    const r = fallingLink({ rate: s => (s > 0.05 && s < 0.05 + still ? 0 : 8000), seconds: 4, most: 110000, far });
    const least = Math.min(...r.targets.map(([, k]) => k), 3000);
    assert.ok(least >= 3000, `${far * 2} ms, still for ${still} s: ${JSON.stringify(r.targets)}`);
  }
});

test('the relay on a link that falls: the speed of what is still on its way is taken, once, not after it has all arrived', () => {
  const r = fallingLink({ rate: s => (s < 10 ? 8000 : 500), seconds: 30 });
  assert.ok(r.at(10) > 5000, `before: ${r.at(10)}`);
  assert.ok(r.at(12.6) >= 300 && r.at(12.6) <= 500, `2.6 s after it fell: ${r.at(12.6)}`);
  const still = r.shown.filter(s => s >= 10).reduce((a, s, i, all) => a + (i && s - all[i - 1] > 0.2 ? s - all[i - 1] : 0), 0);
  assert.ok(still < 13, `the picture stood still for ${still.toFixed(1)} of 20 s`); // (17 before; 9 are what was on its way)
});

test('the relay after a weak spell: a few kB that come quickly bring the bitrate back, on a calm screen too', () => {
  for (const [full, dip, busy] of [[8000, 500, 0.4], [20000, 1000, 0.4], [8000, 500, 1]]) {
    const r = fallingLink({ rate: s => (s >= 10 && s < 15 ? dip : full), seconds: 35, busy });
    assert.ok(r.at(14.9) <= dip, `${full}, busy ${busy}, in the spell: ${r.at(14.9)}`);
    assert.ok(r.at(23) >= 2500, `${full}, busy ${busy}, 8 s after it: ${r.at(23)}`);
    assert.ok(r.sizes[0][0] < 14 && r.sizes[0][1] <= dip && r.sizes.at(-1)[0] < 23 && r.sizes.at(-1)[1] >= 2500, `the picture's size with it, both times: ${JSON.stringify(r.sizes)}`);
  }
});

test('the relay after a weak spell: a look at the link that nothing answers is made ever less often', () => {
  let t = 1000;
  const looks = [], acks = [];
  const media = new WsMediaSender({ peer: { av: true, bufferedAmount: 0, _send: () => {} }, now: () => t, echo: (n, bytes) => { if (bytes) looks.push((t - 1000) / 1000); } });
  media.start();
  clearInterval(media.tick);
  for (let ms = 0; ms < 90000; ms++) {
    t = 1000 + ms;
    while (acks.length && acks[0].at <= t) media.onAck(acks.shift().pts, 0);
    if (ms === 5000) media.bitrate.noteDrain(300);
    if (ms % 100 === 0) { media.pushVideo({ keyframe: ms === 0, ptsUs: ms * 1000 + 1, data: new Uint8Array(500) }); acks.push({ at: t + 60, pts: ms * 1000 + 1 }); }
    if (ms % 500 === 499) media._judge();
  }
  media.stop();
  assert.ok(looks.length >= 2 && looks.length <= 6, `${looks.length} in 85 s: ${looks.join(' ')}`); // (every 3 s: 28)
  assert.ok(looks.at(-1) - looks.at(-2) > (looks[1] - looks[0]) * 2, `ever further apart: ${looks.join(' ')}`);
});

test('the relay on a crawling link: what waits behind a whole picture is not late, and does not cost another one', () => {
  for (const [kbps, busy] of [[150, 0.3], [150, 0.6], [180, 0.3]]) {
    const r = fallingLink({ rate: s => (s < 10 ? 3000 : kbps), seconds: 32, busy });
    const still = r.shown.filter(s => s >= 24).reduce((a, s, i, all) => a + (i && s - all[i - 1] > 0.2 ? s - all[i - 1] : 0), 0);
    assert.ok(still < 1.5, `${kbps}, busy ${busy}: once it goes on, the picture stood still for ${still.toFixed(1)} of 8 s`);
  }
});

for (const ahead of [0, 500]) test(`the relay sending a whole page of text${ahead ? ' behind half a second of other pictures' : ''}: what follows it waits its turn, and is not held back for another one`, () => {
  let t = 1000, free = 0;
  const acks = [];
  const media = new WsMediaSender({ peer: { av: true, bufferedAmount: 0, _send: () => {} }, now: () => t });
  let whole = 0;
  media.onKeyframe = () => { whole++; };
  media.start();
  clearInterval(media.tick);
  const kbps = media.bitrate.target; // (the link carries just what is asked for)
  whole = 0;
  for (let ms = 0; ms < 6000; ms++) {
    t = 1000 + ms;
    while (acks.length && acks[0].at <= t) media.onAck(acks.shift().pts, 0);
    if (ms % 33) continue;
    const page = ms === 33 * 91, first = ms >= 33 * 88 && ms < 33 * 91; // (three pictures of a scroll before it)
    const bytes = page ? Math.round(kbps * 700 / 8) : first && ahead ? Math.round(kbps * ahead / 3 / 8) : 500, before = media.totals.videoFrames;
    media.pushVideo({ keyframe: ms === 0 || page, ptsUs: ms * 1000 + 1, data: new Uint8Array(bytes) });
    if (media.totals.videoFrames > before) { free = Math.max(free, t) + bytes * 8 / kbps; acks.push({ at: free + 60, pts: ms * 1000 + 1 }); }
  }
  media.stop();
  assert.equal(media.totals.dropped, 0);
  assert.equal(whole, 0);
});

test('the relay on a link that stands still for a moment: that is no slow link', () => {
  for (const s of [0.7, 1.4, 2]) {
    const r = fallingLink({ rate: at => (at >= 10 && at < 10 + s ? 0 : 8000), seconds: 20 });
    assert.ok(Math.min(...r.targets.filter(([at]) => at > 10).map(([, k]) => k), Infinity) >= 2500, `${s} s: ${JSON.stringify(r.targets.filter(([at]) => at > 10))}`);
  }
});

test('the relay on a slow link from the start: the picture comes in the size that fits as soon as the first ones have said so', () => {
  for (const kbps of [700, 1000, 2000]) {
    const r = fallingLink({ rate: () => kbps, seconds: 4 });
    assert.ok(r.sizes[0]?.[0] < 2 && r.sizes[0][1] < kbps && r.sizes[0][1] > kbps * 0.6, `${kbps}: ${JSON.stringify(r.sizes)}`);
  }
  assert.equal(fallingLink({ rate: () => 20000, seconds: 4 }).sizes.length, 0, 'a fast one: nothing to say');
});
