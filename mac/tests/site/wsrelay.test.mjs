// The Worker relay's shared pieces (site/js/shared/wsrelay.js): the offer and its signature and pin, the keys, and the
// encrypted framing that must refuse anything replayed, reordered or changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { X509Certificate, sign, createHash } from 'node:crypto';
import * as W from '../../site/js/shared/wsrelay.js';
import { looksBlocked, Connection } from '../../site/js/ui/connection.js';
import { codecFromAnnexB } from '../../site/js/ui/relaymedia.js';
import { bindingHash } from '../../site/js/shared/bind.js';

const werift = createRequire(new URL('../../host/node/package.json', import.meta.url))('werift');

const sid = 'S'.repeat(22);
const room = 'R'.repeat(22);
const url = 'https://perch-relay.someone.workers.dev';

async function macCert() {
  const keys = await werift.createSelfSignedCertificate(
    { signature: werift.SignatureAlgorithm.ecdsa_3, hash: werift.HashAlgorithm.sha256_4 }, werift.NamedCurveAlgorithm.secp256r1_23);
  const der = new Uint8Array(new X509Certificate(keys.certPem).raw);
  return { keys, der, pin: new Uint8Array(createHash('sha256').update(der).digest().subarray(0, 16)) };
}

async function signedOffer(cert, eph, over = {}) {
  const fields = { sid, url, room, eph, ...over };
  const sig = sign('sha256', await W.offerSignedBytes(fields), { key: cert.keys.keyPem, dsaEncoding: 'ieee-p1363' });
  return W.makeOffer({ ...fields, cert: cert.der, sig: new Uint8Array(sig) });
}

test('relay addresses: workers.dev over https only (loopback only in tests)', () => {
  assert.equal(W.relayBase('https://perch-relay.someone.workers.dev/'), 'https://perch-relay.someone.workers.dev');
  assert.equal(W.relayBase('https://a.b.workers.dev'), 'https://a.b.workers.dev');
  assert.equal(W.relayBase('https://perchrelay.shares.zrok.io/'), 'https://perchrelay.shares.zrok.io', 'a zrok share');
  assert.equal(W.relayBase('https://calm-river-lamp.trycloudflare.com'), 'https://calm-river-lamp.trycloudflare.com', 'a Quick Tunnel');
  assert.equal(W.relayBase('https://trycloudflare.com'), null);
  for (const bad of ['https://zrok.io', 'http://x.shares.zrok.io', 'https://x.zrok.io.evil.com', 'http://perch-relay.someone.workers.dev', 'https://example.com', 'https://workers.dev',
    'https://x.workers.dev/path', 'https://x.workers.dev?q=1', 'https://u:p@x.workers.dev', 'https://x.workers.dev:8443',
    'https://x.workers.dev.evil.com', 'http://localhost:8787', 'not a url', '']) {
    assert.equal(W.relayBase(bad), null, bad);
  }
  assert.equal(W.relayBase('http://localhost:8787', { allowLocal: true }), 'http://localhost:8787');
  assert.equal(W.roomUrl('https://x.workers.dev', room, 'viewer'), `wss://x.workers.dev/v1/room/${room}?role=viewer`);
});

test('a signed offer is accepted with the right pin and refused with any other, or when changed', async () => {
  const cert = await macCert();
  const mac = await W.newEcdh();
  const offer = await signedOffer(cert, mac.pub);
  const got = await W.readOffer(offer, { sid, pin: cert.pin });
  assert.equal(got.room, room);
  assert.equal(got.url, url);
  await assert.rejects(W.readOffer(offer, { sid, pin: new Uint8Array(16) }), /another Mac/);
  await assert.rejects(W.readOffer(offer, { sid: 'X'.repeat(22), pin: cert.pin }), /another connection/);
  for (const change of [{ room: 'Q'.repeat(22) }, { url: 'https://evil.someone.workers.dev' }]) {
    const o = JSON.parse(offer);
    Object.assign(o, change);
    await assert.rejects(W.readOffer(JSON.stringify(o), { sid, pin: cert.pin }), /signature/, JSON.stringify(change));
  }
  // Another Mac's key, signed by another certificate, doesn't pass this Mac's pin.
  const stranger = await macCert();
  await assert.rejects(W.readOffer(await signedOffer(stranger, mac.pub), { sid, pin: cert.pin }), /another Mac/);
  // With a pin, an unsigned offer is refused; without one (backup sign-in) it is read, and the binding protects it.
  const unsigned = W.makeOffer({ sid, url, room, eph: mac.pub });
  await assert.rejects(W.readOffer(unsigned, { sid, pin: cert.pin }), /not signed/);
  assert.equal((await W.readOffer(unsigned, { sid })).room, room);
  // Addresses the website's CSP would block anyway are refused up front.
  const local = W.makeOffer({ sid, url: 'http://localhost:8787', room, eph: mac.pub });
  await assert.rejects(W.readOffer(local, { sid }), /address/);
  assert.equal((await W.readOffer(local, { sid, allowLocal: true })).url, 'http://localhost:8787');
});

async function pair() {
  const mac = await W.newEcdh();
  const viewer = await W.newEcdh();
  const offer = W.makeOffer({ sid, url, room, eph: mac.pub });
  const answer = W.makeAnswer({ sid, eph: viewer.pub });
  return {
    offer, answer,
    mac: await W.sessionKeys(mac.privateKey, W.readAnswer(answer, { sid }).eph, offer, answer, 'mac'),
    viewer: await W.sessionKeys(viewer.privateKey, mac.pub, offer, answer, 'viewer'),
  };
}

function link(sendKeys, recvKeys) {
  const got = [];
  const errors = [];
  const wire = [];
  const rx = new W.Channel({ keys: recvKeys, out: () => {}, deliver: (type, p) => got.push([type, p]), onError: e => errors.push(e.message) });
  const tx = new W.Channel({ keys: sendKeys, out: m => wire.push(m), deliver: () => {} });
  return { rx, tx, got, errors, wire };
}

test('messages arrive whole and in order, big frames split and put back together', async () => {
  const k = await pair();
  const { rx, tx, got, errors, wire } = link(k.mac, k.viewer);
  const frame = new Uint8Array(W.CHUNK * 2 + 1234).map((_, i) => i & 0xff);
  tx.send(W.T.CONTROL, '{"t":"hi"}');
  tx.send(W.T.VIDEO, W.videoPayload({ keyframe: true, ptsUs: 5e9, data: frame }));
  tx.send(W.T.AUDIO, W.audioPayload([{ ptsUs: 1, data: new Uint8Array(80) }, { ptsUs: 21000, data: new Uint8Array(90).fill(9) }]));
  await tx.sending;
  assert.equal(wire.length, 1 + 3 + 1, 'the frame went as three pieces');
  for (const m of wire) assert.ok(m.length <= W.MAX_MESSAGE + 8 + 16, 'each piece fits a relay message');
  for (const m of wire) rx.open(m);
  await rx.receiving;
  assert.deepEqual(errors, []);
  assert.deepEqual(got.map(g => g[0]), [W.T.CONTROL, W.T.VIDEO, W.T.AUDIO]);
  assert.equal(W.fromUtf8(got[0][1]), '{"t":"hi"}');
  const v = W.readVideo(got[1][1]);
  assert.equal(v.keyframe, true);
  assert.equal(v.ptsUs, 5e9);
  assert.deepEqual(v.data, frame);
  const a = W.readAudio(got[2][1]);
  assert.deepEqual(a.map(p => [p.ptsUs, p.data.length, p.data[0]]), [[1, 80, 0], [21000, 90, 9]]);
});

test('a replayed, reordered, changed or wrongly keyed message ends the channel', async () => {
  const k = await pair();
  const send = async () => {
    const l = link(k.mac, k.viewer);
    l.tx.send(W.T.CONTROL, 'one');
    l.tx.send(W.T.CONTROL, 'two');
    await l.tx.sending;
    return l;
  };
  const settle = l => l.rx.receiving.then(() => new Promise(r => setTimeout(r, 10)));

  let l = await send();
  l.rx.open(l.wire[0]); l.rx.open(l.wire[0]); l.rx.open(l.wire[1]);
  await settle(l);
  assert.deepEqual(l.got.map(g => W.fromUtf8(g[1])), ['one'], 'replay: only the first copy, then nothing');
  assert.match(l.errors[0], /out of order/);

  l = await send();
  l.rx.open(l.wire[1]);
  await settle(l);
  assert.equal(l.got.length, 0, 'reordered');

  l = await send();
  const bad = l.wire[0].slice();
  bad[bad.length - 1] ^= 1;
  l.rx.open(bad);
  await settle(l);
  assert.equal(l.got.length, 0, 'changed');
  assert.equal(l.errors.length, 1);

  // The viewer's own messages can't be reflected back to it as if the Mac sent them: each direction has its own key.
  const back = link(k.viewer, k.viewer);
  back.tx.send(W.T.CONTROL, 'echo');
  await back.tx.sending;
  back.rx.open(back.wire[0]);
  await settle(back);
  assert.equal(back.got.length, 0, 'reflected');
});

test('a key swapped in the middle gives the two sides different keys and different bindings', async () => {
  const mac = await W.newEcdh(), viewer = await W.newEcdh(), mallory = await W.newEcdh();
  const offer = W.makeOffer({ sid, url, room, eph: mac.pub });
  const realAnswer = W.makeAnswer({ sid, eph: viewer.pub });
  const swapped = W.makeAnswer({ sid, eph: mallory.pub });
  const nonce = new Uint8Array(32).fill(1);
  assert.notDeepEqual(await bindingHash(nonce, offer, realAnswer), await bindingHash(nonce, offer, swapped));
  const atMac = await W.sessionKeys(mac.privateKey, mallory.pub, offer, swapped, 'mac');
  const atViewer = await W.sessionKeys(viewer.privateKey, mac.pub, offer, realAnswer, 'viewer');
  const l = link(atMac, atViewer);
  l.tx.send(W.T.CONTROL, 'secret');
  await l.tx.sending;
  l.rx.open(l.wire[0]);
  await l.rx.receiving;
  assert.equal(l.got.length, 0, 'the viewer can’t read what the Mac sealed for someone else');
});

test('the owner proof the relay checks', async () => {
  const secret = 'ab'.repeat(32);
  assert.match(await W.roomAuth(secret, room), /^[0-9a-f]{64}$/);
  assert.notEqual(await W.roomAuth(secret, room), await W.roomAuth(secret, 'Q'.repeat(22)));
  assert.notEqual(await W.roomAuth(secret, room), await W.checkAuth(secret));
});

test('a network that blocks WebRTC: no public or relay candidate though STUN was asked', () => {
  const host = 'a=candidate:1 1 udp 2122260223 192.168.1.5 54321 typ host generation 0\r\n';
  const srflx = 'a=candidate:2 1 udp 1686052607 203.0.113.9 54321 typ srflx raddr 192.168.1.5 rport 54321\r\n';
  const relay = 'a=candidate:3 1 udp 41885439 198.51.100.1 3478 typ relay raddr 0.0.0.0 rport 0\r\n';
  const stun = [{ urls: 'stun:stun.example.com' }];
  assert.equal(looksBlocked(`v=0\r\n${host}`, stun), true);
  assert.equal(looksBlocked(`v=0\r\n${host}${srflx}`, stun), false);
  assert.equal(looksBlocked(`v=0\r\n${host}${relay}`, stun), false);
  assert.equal(looksBlocked(`v=0\r\n${host}`, []), false, 'without STUN servers (tests) nothing is concluded');
});

// A stand-in RTCPeerConnection whose gathering never completes, offering the candidates it is given at those times.
function gatheringPc(cands) {
  return class extends EventTarget {
    constructor() { super(); this.iceGatheringState = 'new'; this.localDescription = null; }
    async setRemoteDescription() {}
    getTransceivers() { return []; }
    async createAnswer() { return { type: 'answer', sdp: 'v=0\r\n' }; }
    async setLocalDescription(d) {
      this.localDescription = { ...d };
      this.iceGatheringState = 'gathering';
      for (const [ms, line] of cands) setTimeout(() => {
        this.localDescription.sdp += `a=${line}\r\n`;
        this.dispatchEvent(Object.assign(new Event('icecandidate'), { candidate: { candidate: line } }));
      }, ms);
    }
    close() {}
  };
}

test('gathering: a network that blocks STUN goes by the relay after a second, not three; elsewhere the public address is waited for', async () => {
  const host = 'candidate:1 1 udp 2122260223 192.168.1.5 54321 typ host generation 0';
  const srflx = 'candidate:2 1 udp 1686052607 203.0.113.9 54321 typ srflx raddr 192.168.1.5 rport 54321';
  const answer = async (cands, { relayOffer = 'offer', transport = 'auto' } = {}) => {
    const conn = new Connection({ route: 'backup', brokers: [], iceServers: [{ urls: 'stun:stun.example.com' }], transport,
      PeerConnection: gatheringPc(cands) });
    conn.relayOffer = relayOffer;
    conn.offerSdp = 'v=0\r\n';
    const t0 = Date.now();
    await conn._answer();
    conn.pc.close();
    return { ms: Date.now() - t0, blocked: looksBlocked(conn.answerSdp, conn.iceServers) };
  };
  // Blocked, with the Mac's relay to fall back on: a second.
  let r = await answer([[5, host]]);
  assert.ok(r.ms >= 950 && r.ms < 1500, `${r.ms} ms`);
  assert.equal(r.blocked, true);
  // A public address after 600 ms (a slow STUN server): still in time, and a direct connection.
  r = await answer([[5, host], [600, srflx]]);
  assert.ok(r.ms >= 600 && r.ms < 900, `${r.ms} ms`);
  assert.equal(r.blocked, false);
  // No relay to fall back on: waiting longer is all there is (three seconds, as before).
  r = await answer([[5, host]], { relayOffer: null });
  assert.ok(r.ms >= 2900, `${r.ms} ms`);
});

test('gathering: a network found blocked last time is given 200 ms, not a second; the password\'s slow step runs meanwhile', async () => {
  const host = 'candidate:1 1 udp 2122260223 192.168.1.5 54321 typ host generation 0';
  const srflx = 'candidate:2 1 udp 1686052607 203.0.113.9 54321 typ srflx raddr 192.168.1.5 rport 54321';
  const answer = async (cands, { blockedBefore = false, slowMs = 0 } = {}) => {
    const seen = [];
    const conn = new Connection({ route: 'backup', brokers: [], iceServers: [{ urls: 'stun:stun.example.com' }],
      PeerConnection: gatheringPc(cands), blockedBefore, onNetwork: b => seen.push(b) });
    conn.relayOffer = 'offer';
    conn.offerSdp = 'v=0\r\n';
    const t0 = performance.now();
    // The password check, as on a slow computer: it holds the page that long, and doesn't wait on the network.
    await conn._answer({ whileGathering: slowMs ? async () => { const end = performance.now() + slowMs; while (performance.now() < end); } : null });
    const ms = performance.now() - t0;
    conn.pc.close();
    return { ms, blocked: looksBlocked(conn.answerSdp, conn.iceServers), seen };
  };
  let r = await answer([[5, host]], { blockedBefore: true });
  assert.ok(r.ms >= 190 && r.ms < 450, `${r.ms} ms`);
  assert.equal(r.blocked, true);
  // Where STUN gets through after all, its address is in time even so.
  r = await answer([[5, host], [40, srflx]], { blockedBefore: true });
  assert.ok(r.ms < 300, `${r.ms} ms`);
  assert.equal(r.blocked, false);
  // A 600 ms password check and a blocked network: a second in all, not 1.6 s.
  r = await answer([[5, host]], { slowMs: 600 });
  assert.ok(r.ms >= 950 && r.ms < 1400, `${r.ms} ms`);
  // ...and with the network remembered: the password check is all that's waited for.
  r = await answer([[5, host]], { slowMs: 600, blockedBefore: true });
  assert.ok(r.ms >= 600 && r.ms < 900, `${r.ms} ms`);
});

test('a network that looked blocked is remembered, and forgotten when a public address turns up late or next time', async () => {
  const host = 'candidate:1 1 udp 2122260223 192.168.1.5 54321 typ host generation 0';
  const srflx = 'candidate:2 1 udp 1686052607 203.0.113.9 54321 typ srflx raddr 192.168.1.5 rport 54321';
  const seen = [];
  const conn = new Connection({ route: 'backup', brokers: [], iceServers: [{ urls: 'stun:stun.example.com' }],
    PeerConnection: gatheringPc([[5, host], [1200, srflx]]), onNetwork: b => seen.push(b), log: () => {} });
  conn.relayOffer = 'offer';
  conn.offerSdp = 'v=0\r\n';
  await conn._answer();
  assert.equal(looksBlocked(conn.answerSdp, conn.iceServers), true, 'nothing public after a second');
  conn.onNetwork(true);
  conn._dropPeerConnection({ listen: true });
  await new Promise(r => setTimeout(r, 400));
  assert.deepEqual(seen, [true, false], 'the public address that came late says the network is not blocked');
});

test('acks: the newest frame and how long it waited, and an older 8-byte ack read as no wait', () => {
  assert.deepEqual(W.readAck(W.ackPayload(123456789, 42)), { ptsUs: 123456789, heldMs: 42 });
  assert.deepEqual(W.readAck(W.ackPayload(5, 1e9)), { ptsUs: 5, heldMs: 65535 });
  assert.deepEqual(W.readAck(W.ackPayload(5).subarray(0, 8)), { ptsUs: 5, heldMs: 0 });
  assert.equal(W.readAck(new Uint8Array(3)), null);
});

test('the HEVC codec string comes from the SPS, emulation bytes and all', () => {
  const sps = '420103016000000300b000000300000300780000a003c0801107cb'.match(/../g).map(x => parseInt(x, 16));
  const au = Uint8Array.from([0, 0, 0, 1, 0x40, 1, 0x0c, 3, 0xff, 0xff, 0, 0, 0, 1, ...sps, 0, 0, 0, 1, 0x26, 1, 5]);
  assert.equal(codecFromAnnexB(au), 'hev1.1.6.L120.B0');
  assert.equal(codecFromAnnexB(Uint8Array.from([0, 0, 0, 1, 0x02, 1, 0xd0])), null);
});

test('the H.264 codec string comes from the SPS', () => {
  const au = Uint8Array.from([0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x28, 0xff, 0, 0, 0, 1, 0x68, 0xce, 0, 0, 1, 0x65, 0x88]);
  assert.equal(codecFromAnnexB(au), 'avc1.42e028');
  assert.equal(codecFromAnnexB(Uint8Array.from([0, 0, 1, 0x41, 0x9a])), null, 'a delta frame has no SPS');
});

test('the relay as a rendezvous broker, and the relay address a remembered Mac keeps', async () => {
  assert.equal(W.relayBroker('https://perch-relay.someone.workers.dev'), 'wss://perch-relay.someone.workers.dev/v1/mqtt');
  assert.equal(W.relayBroker('http://localhost:8787'), 'ws://localhost:8787/v1/mqtt');
  const { MacStore } = await import('../../site/js/ui/macs.js');
  const mem = new Map();
  const storage = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k) };
  const store = new MacStore(storage);
  const mac = { hostId: 'A'.repeat(22), sigKey: 'B'.repeat(43), credentialId: 'cred', name: 'test' };
  assert.equal(store.save({ ...mac, relay: 'https://perch-relay.someone.workers.dev' }).relay, 'https://perch-relay.someone.workers.dev');
  assert.equal(store.update(mac.hostId, { relay: 'https://evil.example.com' }).relay, undefined, 'only a relay address is kept');
  assert.equal(store.update(mac.hostId, { relay: 'https://perch-relay.someone.workers.dev' }).relay, 'https://perch-relay.someone.workers.dev');
  assert.equal(store.update(mac.hostId, { relay: undefined }).relay, undefined, 'a Mac without one any more clears it');
});

// ---------------------------------------------------------------- sound that catches up after a stall

// Plays 20 ms packets that arrive at `arrivals` (s) through the real player, on a made-up clock. `tone` gives the samples.
async function playSound(arrivals, tone) {
  const { RelayMedia } = await import('../../site/js/ui/relaymedia.js');
  const played = [];
  const ac = {
    currentTime: 0,
    createBuffer: (ch, n, rate) => ({ duration: n / rate, copyToChannel(p, c) { if (c === 0) this.data = p; } }),
    createBufferSource: () => ({ connect() {}, start(at) { this.at = at; played.push(this); }, stop() { this.stopped = true; } }),
  };
  const m = Object.create(RelayMedia.prototype);
  m.log = e => assert.fail(e);
  m.audio = { ac, dest: {}, playAt: 0, waiting: [], least: Infinity, since: 0, spare: 0, hold: 0.05, lates: [], cameAt: 0, brought: 0 };
  arrivals.forEach((t, i) => {
    ac.currentTime = t;
    const data = Float32Array.from({ length: 960 }, (_, k) => tone(i * 960 + k));
    m._play({ numberOfFrames: 960, numberOfChannels: 2, sampleRate: 48000, copyTo: p => p.set(data), close() {} });
    played.at(-1).late = played.at(-1).at - t;
  });
  return played;
}
const stall = (from, to, seconds = 20) => Array.from({ length: seconds * 50 }, (_, i) => { const t = 1 + i * 0.02; return t >= from && t < to ? to : t; });

test('relay sound: after a stall it catches up instead of staying late, with no sound on top of other sound', async () => {
  const tone = k => 0.3 * Math.sin(2 * Math.PI * 220 * k / 48000);
  for (const ms of [120, 200, 600]) {
    const played = await playSound(stall(5, 5 + ms / 1000), tone);
    const late = played.slice(-100).map(p => p.late);
    assert.ok(Math.max(...late) < 0.09, `${ms} ms stall: still ${Math.round(Math.max(...late) * 1000)} ms late at the end`);
    const heard = played.filter(p => !p.stopped).sort((a, b) => a.at - b.at);
    for (let i = 1; i < heard.length; i++) {
      assert.ok(heard[i].at >= heard[i - 1].at + heard[i - 1].buffer.duration - 1e-6, `${ms} ms stall: two sounds at once at ${heard[i].at}`);
    }
  }
});

test('relay sound: a decoder that stopped is started again, and one that could not be had is asked for again', async () => {
  const { RelayMedia } = await import('../../site/js/ui/relaymedia.js');
  const had = globalThis.AudioDecoder, hadChunk = globalThis.EncodedAudioChunk, made = [];
  let supported = async () => { throw new Error('not now'); };
  globalThis.EncodedAudioChunk = class {};
  globalThis.AudioDecoder = class {
    static isConfigSupported() { return supported(); }
    constructor({ error }) { this.state = 'unconfigured'; this.error = error; this.n = 0; made.push(this); }
    configure() { this.state = 'configured'; }
    decode() { if (this.state === 'closed') throw new Error('closed'); this.n++; }
    stop() { this.state = 'closed'; this.error(new Error('taken back')); }
  };
  const now = performance.now;
  let t = 0;
  performance.now = () => t;
  try {
    const said = [], m = Object.create(RelayMedia.prototype);
    Object.assign(m, { log: s => said.push(s), stats: { audio: 0 }, audio: { decoder: null, opus: null } });
    m._startDecoder = ((real, first) => function () { if (first) { first = false; return Promise.reject(new Error('no network')); } return real.call(this); })(m._startDecoder, true);
    supported = async () => ({ supported: true });
    const packet = async (n = 1) => { for (let i = 0; i < n; i++) { m.audioPackets([{ ptsUs: 0, data: new Uint8Array(1) }]); await new Promise(r => setImmediate(r)); } };
    m._soundDecoder();
    await packet(3);
    assert.equal(made.length, 0, 'not to be had');
    t += 1000;
    await packet(4);
    assert.deepEqual([made.length, m.stats.audio], [1, 3], 'a second later it is, and plays');
    t += 5000;
    made[0].stop();
    await packet(4);
    assert.deepEqual([made.length, made[1].n, m.stats.audio], [2, 3, 6], 'stopped: another one at once');
    made[1].stop();
    await packet(4);
    assert.equal(made.length, 2, 'not over and over');
    t += 1000;
    await packet(2);
    assert.deepEqual([made.length, made[2].n], [3, 1]);
    assert.deepEqual(said, ['relay sound unavailable: no network', 'relay sound: taken back', 'relay sound: taken back']);
  } finally { performance.now = now; globalThis.AudioDecoder = had; globalThis.EncodedAudioChunk = hadChunk; }
});

test('relay sound: an even stream is played as it came, and one that keeps arriving unevenly keeps its cushion', async () => {
  const tone = k => 0.3 * Math.sin(2 * Math.PI * 220 * k / 48000);
  const even = await playSound(stall(0, 0), tone);
  assert.ok(even.every(p => p.buffer.data.length === 960), 'nothing left out');
  // Every half second one packet 100 ms late: the cushion is needed, and taking it away would be heard as gaps.
  let last = 0;
  const uneven = Array.from({ length: 1000 }, (_, i) => (last = Math.max(last, 1 + i * 0.02 + (i % 25 === 0 ? 0.1 : 0))));
  const played = await playSound(uneven, tone);
  const gaps = played.slice(200).filter((p, i, all) => i && p.at > all[i - 1].at + all[i - 1].buffer.duration + 1e-6).length;
  assert.equal(gaps, 0, `${gaps} gaps`);
});

test('relay sound: shortening leaves out whole periods: no click, the same pitch, and a noise is left alone', async () => {
  const { shorten } = await import('../../site/js/ui/relaymedia.js');
  const tone = Float32Array.from({ length: 960 }, (_, k) => 0.3 * Math.sin(2 * Math.PI * 220 * k / 48000));
  const [a, b] = shorten([tone, tone], 48000);
  assert.ok(a.length <= 960 - 120 && a.length >= 960 - 480, `${a.length} samples`);
  assert.equal(a.length, b.length);
  const step = p => { let m = 0; for (let i = 1; i < p.length; i++) m = Math.max(m, Math.abs(p[i] - p[i - 1])); return m; };
  assert.ok(step(a) < step(tone) * 1.1, `largest step ${step(a)} against ${step(tone)}`);
  let seed = 1;
  const noise = Float32Array.from({ length: 960 }, () => ((seed = (seed * 48271) % 2147483647) / 2147483647 - 0.5) * 0.5);
  assert.equal(shorten([noise], 48000), null);
  assert.equal(shorten([new Float32Array(960)], 48000)[0].length, 480);
});
