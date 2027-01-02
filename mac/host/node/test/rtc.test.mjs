// The Mac's WebRTC peer: what its offer says, and a real connection to a werift "browser" on this Mac (loopback
// only, no STUN). A changed DTLS fingerprint must stop the connection.
import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { RTCSctpTransport, RtcpPayloadSpecificFeedback, PictureLossIndication, ReceiverEstimatedMaxBitrate } from 'werift';
import { HostPeer, retrySooner, deliverAll, joinInAnyOrder, finishWithNext, goOnceChosen, peerConfig, applyWeriftPatches, fixFeedbackRouting, VIDEO_FMTP, VIDEO_FMTP_HIGH, VIDEO_FMTP_HIGH_PLAIN, profileOf } from '../src/rtc.mjs';
import { StunAddress } from '../src/stun.mjs';
import { connect, waitConnected } from './rtc-helpers.mjs';
import { parseNetem } from '../src/netem.mjs';
import { ICE_SERVERS } from '../../../site/js/shared/proto.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const lines = (sdp, re) => sdp.split(/\r?\n/).filter(l => re.test(l));
const section = (sdp, kind) => sdp.split(/\r?\nm=/).find(s => s.startsWith(kind)) ?? '';

test('the offer: H.264 only (and spare packets for it) (Constrained High, as itself and as High, then Constrained Baseline) with nack, pli and REMB, sendonly; Opus both ways (for the microphone); one data section; host candidates only', async () => {
  const peer = new HostPeer({ iceServers: [], iceLoopback: true });
  try {
    const sdp = await peer.createOffer();
    assert.equal(peer.offerSdp, sdp);
    const video = section(sdp, 'video');
    const pts = video.split('\n')[0].trim().split(' ').slice(3);
    assert.equal(pts.length, 4, 'three video codecs: H.264 Constrained High under both its labels, then Constrained Baseline; and the spare packets');
    assert.match(video, new RegExp(`a=rtpmap:${pts[3]} flexfec-03/90000`));
    assert.match(video, new RegExp(`a=ssrc-group:FEC-FR ${peer.videoSender.ssrc} ${peer.spareSsrc}\\r?\\n`));
    assert.equal(peer.spares, null, 'none before the viewer has said it takes them');
    const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const [pt, fmtp] of [[pts[0], VIDEO_FMTP_HIGH], [pts[1], VIDEO_FMTP_HIGH_PLAIN], [pts[2], VIDEO_FMTP]]) {
      assert.match(video, new RegExp(`a=rtpmap:${pt} [hH]264/90000`));
      assert.match(video, new RegExp(`a=fmtp:${pt} ${esc(fmtp)}`));
      for (const fb of ['nack', 'nack pli', 'goog-remb']) assert.match(video, new RegExp(`a=rtcp-fb:${pt} ${fb}\\r?\\n`));
    }
    assert.deepEqual([VIDEO_FMTP_HIGH, VIDEO_FMTP_HIGH_PLAIN, VIDEO_FMTP, null].map(p => profileOf(p && { parameters: p })),
      ['high', 'high', 'baseline', 'baseline']);
    assert.match(video, /a=sendonly/);
    assert.doesNotMatch(video, /VP8|VP9|AV1|rtx/i);
    const audio = section(sdp, 'audio');
    assert.match(audio, /a=rtpmap:\d+ OPUS\/48000\/2/i);
    assert.match(audio, /minptime=10;useinbandfec=1/);
    assert.match(audio, /a=sendrecv/);   // the Mac's sound out, the viewer's microphone back
    assert.match(sdp, /m=application 9 UDP\/DTLS\/SCTP webrtc-datachannel/);
    const cands = lines(sdp, /^a=candidate:/);
    assert.ok(cands.length > 0);
    assert.ok(cands.every(c => / typ host( |$)/.test(c)), 'no server-reflexive or relay candidates');
    assert.ok(cands.some(c => / 127\.0\.0\.1 /.test(c)), 'loopback offered in test mode');
    assert.match(sdp, /a=end-of-candidates/, 'gathering finished before the offer was handed out');
    // The no-default-STUN fix: werift would otherwise ask stun.l.google.com.
    assert.equal(peer.pc.iceTransports[0].connection.stunServer, undefined);
    assert.equal(Object.keys(peer.channels).join(), 'control,input,pointer');
  } finally {
    await peer.close();
  }
});

test('production peers get the public STUN servers, passed explicitly', () => {
  const c = peerConfig({ iceServers: ICE_SERVERS });
  assert.deepEqual(c.iceServers, ICE_SERVERS);
  assert.notEqual(c.iceServers, ICE_SERVERS, 'a copy, so werift cannot change the shared constant');
  assert.equal(c.iceAdditionalHostAddresses, undefined, 'no loopback outside test mode');
  assert.equal(c.bundlePolicy, 'max-bundle');
});

test('both werift fixes are in place', () => {
  const r = applyWeriftPatches();
  assert.deepEqual(r, { noDefaultStun: true, unorderedFlag: true });
  assert.equal(RTCSctpTransport.prototype.dataChannelOpen.name, 'dataChannelOpenFixed');
});

test('a werift viewer connects; channels have the right labels and reliability; fingerprints are the SDPs\'', async () => {
  const { host, viewer, pc, offer, answer } = await connect();
  try {
    assert.equal(await waitConnected(host), 'connected');
    // Both ends on this machine: the route is a direct one on the local network. The viewer's address may be one it
    // listed (host) or one the Mac learned from its checks (prflx).
    const route = host.route();
    assert.equal(route.kind, 'lan');
    assert.equal(route.local, 'host');
    assert.ok(['host', 'prflx'].includes(route.remote), route.remote);
    for (let i = 0; i < 100 && Object.keys(viewer.channels).length < 3; i++) await sleep(20);
    const ch = viewer.channels;
    assert.deepEqual(Object.keys(ch).sort(), ['control', 'input', 'pointer']);
    assert.equal(ch.control.ordered, true);
    assert.equal(ch.control.maxRetransmits, null, 'control is reliable');
    assert.equal(ch.input.ordered, true);
    assert.equal(ch.input.maxRetransmits, null, 'input is reliable');
    assert.equal(ch.pointer.ordered, false, 'pointer is unordered (werift fix 2)');
    assert.equal(ch.pointer.maxRetransmits, 0, 'pointer never retransmits');

    const info = host.dtlsInfo();
    assert.equal(info.state, 'connected');
    const fp = sdp => sdp.match(/a=fingerprint:(\S+) (\S+)/).slice(1).join(' ');
    assert.ok(info.local.includes(fp(offer)), 'our certificate is the one in our offer');
    assert.ok(info.remote.includes(fp(answer)), 'the viewer\'s is the one in its answer');
    assert.equal(host.answerSdp, answer);
    await assert.rejects(host.acceptAnswer(answer), /already/);

    // Text both ways on the control channel.
    const got = [];
    host.channels.control.onMessage.subscribe(d => got.push(String(d)));
    ch.control.send('{"t":"ping","n":1,"ts":2}');
    for (let i = 0; i < 100 && !got.length; i++) await sleep(10);
    assert.deepEqual(got, ['{"t":"ping","n":1,"ts":2}']);
  } finally {
    await host.close();
    await pc.close();
  }
});

test('the viewer\'s browser can be asked whether it is there, over the pretend link too', async () => {
  for (const netem of [null, parseNetem('delay=80'), parseNetem('blink=60000,blinkAt=0')]) {
    const { host, pc } = await connect(netem?.blink ? {} : { netem });
    try {
      assert.equal(await waitConnected(host), 'connected');
      if (netem?.blink) { host.netem = netem; host._pretendLink(); }
      let took = null;
      const at = performance.now();
      host.ask(() => { took = performance.now() - at; });
      for (let i = 0; i < 40 && took === null; i++) await sleep(10);
      if (netem?.blink) { assert.equal(took, null, 'no signal, no answer'); continue; }
      assert.ok(took !== null && took >= (netem ? 78 : 0), `answered after ${took} ms`);
    } finally {
      await host.close();
      await pc.close();
    }
    host.ask(() => assert.fail('asked after the end'));
  }
});

test('the first message goes right behind the opening of its channel, not a round trip later, and arrives after it', async () => {
  const { host, viewer, pc } = await connect();
  try {
    const order = [];
    pc.onDataChannel.subscribe(ch => { order.push(ch.label); ch.onMessage.subscribe(d => order.push(String(d))); });
    // Nothing the viewer sends arrives from the moment the data channels' connection is up, until "hi" is there: a side
    // that waited for an answer first would wait for good. (No time limit, so a busy computer changes nothing.)
    const held = [];
    let up = false, release = null;
    host.pc.sctpTransport.sctp.stateChanged.connected.subscribe(() => {
      up = true;
      const ice = pc.iceTransports[0].connection, send = ice.send;
      ice.send = async d => { if (d[0] === 23) held.push(d); else await send(d); };
      release = async () => { ice.send = send; for (const d of held.splice(0)) await send(d); };
    });
    host.channels.control.stateChanged.subscribe(s => { if (s === 'open') host.channels.control.send('hi'); });
    assert.equal(await waitConnected(host), 'connected');
    for (let i = 0; i < 600 && !order.includes('hi'); i++) await sleep(5);
    assert.ok(up && held.length > 0, 'answers were held back');
    assert.ok(order.includes('hi'), 'there without an answer from the viewer');
    assert.ok(order.indexOf('control') >= 0 && order.indexOf('control') < order.indexOf('hi'), order.join(' '));
    // The browser's answer to the opening comes later, and changes nothing: "hi" went once.
    await release();
    await sleep(300);
    assert.equal(order.filter(x => x === 'hi').length, 1);
    assert.deepEqual(Object.values(host.channels).map(c => c.readyState), ['open', 'open', 'open']);
  } finally {
    await host.close();
    await pc.close();
  }
});

// The handshake messages in a datagram that isn't encrypted yet: [type, its number].
const handshakes = d => {
  const out = [];
  for (let at = 0; d[0] >= 20 && d[0] <= 63 && at + 13 <= d.length; at += 13 + d.readUInt16BE(at + 11)) if (d[at] === 22 && d.readUInt16BE(at + 3) === 0) out.push([d[at + 13], d.readUInt16BE(at + 17)]);
  return out;
};

test('encryption: the first message is answered at once and in one datagram; come again, it gets the same answer; late, it changes nothing', async () => {
  const HELLO = 1, ASK_AGAIN = 3;
  const { host, viewer, pc } = await connect();
  try {
    const mine = host.pc.iceTransports[0].connection, theirs = pc.iceTransports[0].connection, send = mine.send, ask = theirs.send;
    const answers = [];
    let hello = null, hellos = 0;
    mine.send = d => { const h = handshakes(d); if (h.length) answers.push([h, d]); return send(d); };
    theirs.send = async d => {
      if (!handshakes(d).some(([type]) => type === HELLO)) return ask(d);
      hellos++;
      hello = d;
      await ask(d);
      await ask(d); // the browser was in doubt whether it arrived
    };
    assert.equal(await waitConnected(host), 'connected');
    assert.equal(hellos, 1, 'asked once');
    assert.ok(!answers.some(([h]) => h.some(([type]) => type === ASK_AGAIN)), 'never told to ask again');
    assert.deepEqual(answers[0][0].map(([type]) => type), [2, 11, 12, 13, 14], 'the whole answer in one datagram');
    assert.deepEqual(answers[0][0].map(([, n]) => n), [0, 1, 2, 3, 4], 'numbered from the first');
    assert.equal(answers.length, 2);
    assert.deepEqual(answers[1][1], answers[0][1], 'the same answer, not one with new keys');
    for (let i = 0; i < 100 && !viewer.channels?.control; i++) await sleep(20);
    const got = [];
    viewer.channels.control.onMessage.subscribe(d => got.push(String(d)));
    await ask(hello); // held up on the way until now
    await sleep(100);
    host.channels.control.send('still here');
    for (let i = 0; i < 200 && !got.length; i++) await sleep(5);
    assert.deepEqual(got, ['still here']);
    assert.equal(answers.length, 2);
  } finally {
    await host.close();
    await pc.close();
  }
});

test('encryption: the first message, in parts that arrive in any order, some twice, is answered without being sent again', async () => {
  const HELLO = 1, HEAD = 13 + 12;
  // A part of a message as a datagram of its own.
  const part = (d, n, from, to) => {
    const out = Buffer.concat([d.subarray(0, HEAD), d.subarray(HEAD + from, HEAD + to)]);
    out.writeUIntBE(n, 5, 6);
    out.writeUInt16BE(12 + to - from, 11);
    out.writeUIntBE(from, 13 + 6, 3);
    out.writeUIntBE(to - from, 13 + 9, 3);
    return out;
  };
  for (const cuts of [[[60, 0], [0, 60]], [[60, 0], [60, 0], [0, 60]], [[40, 80], [80, 0], [0, 40]], [[50, 0], [0, 70]]]) {
    const { host, pc } = await connect();
    try {
      const theirs = pc.iceTransports[0].connection, ask = theirs.send;
      let hellos = 0;
      theirs.send = async d => {
        if (!handshakes(d).some(([type]) => type === HELLO)) return ask(d);
        if (hellos++) return; // nothing it sends again gets through
        for (const [i, [from, to]] of cuts.entries()) await ask(part(d, i, from, to || d.length - HEAD));
      };
      assert.equal(await waitConnected(host), 'connected', JSON.stringify(cuts));
      assert.equal(hellos, 1, JSON.stringify(cuts));
    } finally {
      await host.close();
      await pc.close();
    }
  }
});

test('a route: the encryption starts as soon as one is chosen, not when werift has slept; a new path waits for its own', async () => {
  // werift's side of it: connect() that is still asleep, and the word that a check is through, with or without a choice made.
  let fail;
  const ice = { connect: () => new Promise((_, reject) => { fail = reject; }), checkComplete(pair) { if (pair.nominated) this.nominated = pair; return pair.n; } };
  goOnceChosen(ice);
  const over = async p => { let is = false; p.then(() => { is = true; }, () => {}); await sleep(1); return is; };
  let up = ice.connect();
  assert.equal(ice.checkComplete({ n: 1 }), 1);
  assert.equal(await over(up), false, 'a check through, but nothing chosen');
  assert.equal(ice.checkComplete({ n: 2, nominated: true }), 2);
  assert.equal(await over(up), true, 'chosen');
  fail(new Error('later')); // werift's own end, whatever it is, is nobody's unhandled error
  ice.nominated = undefined; // the path is renewed
  up = ice.connect();
  assert.equal(await over(up), false, 'the old choice says nothing about the new path');
  fail(new Error('ICE negotiation failed'));
  await assert.rejects(up, /negotiation failed/, 'no route at all is still told');
});

test('a viewer with no route to try yet is waited for, not given up in the same millisecond', async () => {
  const make = () => {
    const ice = { generation: 1, state: 'new', earlyChecks: [], checkList: [], began: 0, checkComplete() {}, connect() { this.began++; return Promise.resolve(); } };
    goOnceChosen(ice);
    return ice;
  };
  for (const list of ['checkList', 'earlyChecks']) {
    const ice = make(), up = ice.connect();
    await sleep(60);
    assert.equal(ice.began, 0, 'nothing to try');
    ice[list].push({});
    await up;
    assert.equal(ice.began, 1, `${list}: now there is`);
  }
  const known = make();
  known.checkList.push({});
  known.connect();
  assert.equal(known.began, 1, 'an address from the start: at once');
  const closed = make(), over = closed.connect();
  closed.state = 'closed';
  await over;
  const again = make();
  again.connect();
  again.generation++; // another path asked for
  again.earlyChecks.push({});
  await sleep(40);
  assert.equal(again.began, 0, "the next path's own connect() takes it");
  await again.connect();
  assert.equal(again.began, 1);
});

test('encryption: parts of different messages are not mixed up, and parts that never fit do not pile up', () => {
  const dtls = { handleFragmentHandshake() {} };
  joinInAnyOrder(dtls);
  const part = (message_seq, fragment_offset, fragment_length, length = 10) => ({ msg_type: 11, message_seq, length, fragment_offset, fragment_length });
  const take = (...list) => dtls.handleFragmentHandshake(list).map(p => `${p.message_seq}:${p.fragment_offset}`);
  assert.deepEqual(take(part(1, 0, 10)), ['1:0'], 'a whole one');
  assert.deepEqual(take(part(2, 5, 5)), []);
  assert.deepEqual(take(part(3, 0, 5)), [], 'another message');
  assert.deepEqual(take(part(2, 0, 4)), [], 'one byte is missing');
  assert.deepEqual(take(part(2, 0, 5)), ['2:0', '2:5']);
  assert.deepEqual(take(part(3, 5, 5)), ['3:0', '3:5']);
  take(part(4, 0, 5));
  for (let i = 0; i < 500; i++) assert.deepEqual(take(part(5 + i, 5, 5)), []);
  assert.deepEqual(take(part(4, 5, 5)), [], 'long forgotten');
});

test('encryption: its end and the first message under it go in one datagram; with nothing to say, the end goes alone', async () => {
  const { host, pc } = await connect();
  try {
    const ice = host.pc.iceTransports[0].connection, send = ice.send, sent = [];
    ice.send = d => { if (d[0] >= 20 && d[0] <= 63) { const kinds = []; for (let at = 0; at + 13 <= d.length; at += 13 + d.readUInt16BE(at + 11)) kinds.push(d[at]); sent.push(kinds); } return send(d); };
    assert.equal(await waitConnected(host), 'connected');
    assert.deepEqual(sent.slice(0, 2), [[22, 22, 22, 22, 22], [20, 22, 23]]);
  } finally {
    await host.close();
    await pc.close();
  }
  const out = [], dtls = { transport: { send: async d => { out.push([...d]); } } };
  finishWithNext(dtls);
  await dtls.transport.send(Buffer.from([22, 1]));
  await dtls.transport.send(Buffer.from([20, 2]));
  assert.deepEqual(out, [[22, 1]], 'waits a moment');
  await sleep(40);
  assert.deepEqual(out, [[22, 1], [20, 2]]);
  await dtls.transport.send(Buffer.from([20, 2]));
  await dtls.transport.send(Buffer.from([23, 3]));
  assert.deepEqual(out.slice(2), [[20, 2], [23, 3]], 'sent again: at once');
});

test('encryption: once it is up, no stray packet starts it over or ends it, on the viewer\'s own path or from elsewhere; a real goodbye does', async () => {
  const HELLO = 1;
  const { host, viewer, pc } = await connect();
  const stranger = dgram.createSocket('udp4');
  try {
    const mine = host.pc.iceTransports[0].connection, theirs = pc.iceTransports[0].connection, ask = theirs.send, send = mine.send;
    let hello = null, answers = 0;
    theirs.send = d => { if (!hello && handshakes(d).some(([type]) => type === HELLO)) hello = Buffer.from(d); return ask(d); };
    assert.equal(await waitConnected(host), 'connected');
    for (let i = 0; i < 100 && !viewer.channels?.control; i++) await sleep(20);
    const got = [];
    viewer.channels.control.onMessage.subscribe(d => got.push(String(d)));
    await sleep(100);
    mine.send = d => { if (handshakes(d).length) answers++; return send(d); };
    // A first message like the browser's, but another's: its random bytes (behind the two headers and the version) differ.
    hello.fill(7, 13 + 12 + 2, 13 + 12 + 2 + 32);
    const record = (type, epoch, ...body) => Buffer.from([type, 254, 253, 0, epoch, 0, 0, 0, 0, 1, 0, 0, body.length, ...body]);
    const strays = { 'a new start': hello, 'a goodbye in the clear': record(21, 0, 1, 0), 'one that claims to be encrypted': record(21, 1, 1, 0),
      'a fatal alert': record(21, 0, 2, 40), 'an unknown kind': record(25, 0, 0), 'the same, "encrypted"': record(30, 1, 0), 'half a record': record(23, 1, 1, 2, 3).subarray(0, 14) };
    const [address, port] = theirs.nominated.remoteAddr;
    for (const [what, packet] of Object.entries(strays)) {
      await ask(packet);
      await new Promise(r => stranger.send(packet, port, address, r));
      await sleep(30);
      host.channels.control.send(what);
      for (let i = 0; i < 100 && got.at(-1) !== what; i++) await sleep(5);
      assert.equal(got.at(-1), what, `after ${what}`);
    }
    assert.equal(answers, 0, 'nothing of it was answered');
    assert.equal(host.pc.dtlsTransports[0].state, 'connected');
    // The viewer's own, encrypted: that one ends it.
    const theirDtls = pc.dtlsTransports[0].dtls, n = ++theirDtls.dtls.recordSequenceNumber;
    const alert = theirDtls.cipher.encryptPacket({ recordLayerHeader: { contentType: 21, protocolVersion: { major: 254, minor: 253 }, epoch: 1, sequenceNumber: n, contentLen: 2 }, fragment: Buffer.from([1, 0]) });
    await ask(Buffer.concat([Buffer.from([21, 254, 253, 0, 1, 0, 0, 0, 0, n >> 8, n & 255, alert.fragment.length >> 8, alert.fragment.length & 255]), alert.fragment]));
    for (let i = 0; i < 100 && host.pc.dtlsTransports[0].state === 'connected'; i++) await sleep(5);
    assert.equal(host.pc.dtlsTransports[0].state, 'closed');
  } finally {
    stranger.close();
    await host.close();
    await pc.close();
  }
});

test('encryption: its answer or its end lost once, it still comes up', async () => {
  for (const nth of [0, 1]) {
    const { host, pc } = await connect();
    try {
      const ice = host.pc.iceTransports[0].connection, send = ice.send;
      let n = 0;
      ice.send = async d => { if (d[0] >= 20 && d[0] <= 22 && n++ === nth) return; return send(d); };
      assert.equal(await waitConnected(host), 'connected');
      assert.ok(n > nth);
    } finally {
      await host.close();
      await pc.close();
    }
  }
});

test('the openings of the channels and the first message go along with the cookie, also when that packet has to go again', async () => {
  const COOKIE_ACK = 11;
  for (const lose of [false, true]) {
    const { host, pc } = await connect();
    try {
      // The browser's "connected" and all it sends after stay with it until the end: nothing may have waited for them.
      const theirs = pc.sctpTransport.sctp, sendChunk = theirs.sendChunk, held = [];
      theirs.sendChunk = async function (chunk) { if (held.length || chunk.type === COOKIE_ACK) held.push(chunk); else await sendChunk.call(this, chunk); };
      const order = [], ice = host.pc.iceTransports[0].connection, send = ice.send;
      let packets = 0;
      ice.send = async d => { if (d[0] === 23 && ++packets === 1 && lose) return; return send(d); }; // (INIT goes with the end of the encryption's handshake)
      pc.onDataChannel.subscribe(ch => { order.push(ch.label); ch.onMessage.subscribe(d => order.push(String(d))); });
      // (As in a session, the first message isn't ready at once.)
      host.channels.control.stateChanged.subscribe(s => { if (s === 'open') setTimeout(() => host.channels.control.send('hi'), 2); });
      assert.equal(await waitConnected(host), 'connected');
      for (let i = 0; i < 600 && !order.includes('hi'); i++) await sleep(5);
      assert.deepEqual([...order].sort(), ['control', 'hi', 'input', 'pointer'], order.join(' '));
      assert.ok(order.indexOf('control') < order.indexOf('hi'), order.join(' '));
      assert.ok(held.length > 0, 'its answer was held back');
      await sleep(20);
      assert.equal(packets, lose ? 2 : 1, 'nothing but that packet');
      // Now the answers arrive: what is said next does too, and nothing comes twice.
      theirs.sendChunk = sendChunk;
      for (const chunk of held.splice(0)) await theirs.sendChunk(chunk);
      host.channels.control.send('next');
      for (let i = 0; i < 600 && !order.includes('next'); i++) await sleep(5);
      await sleep(50);
      assert.equal(order.filter(x => x === 'hi').length, 1);
      assert.equal(order.at(-1), 'next');
    } finally {
      await host.close();
      await pc.close();
    }
  }
});

test('no number is used twice under the same keys, from the handshake on: the browser would throw the second away', async () => {
  // Both ways round: this side answers the handshake with a browser; the other end here is werift too, and starts it.
  const { host, viewer, pc } = await connect();
  const used = new Map(), twice = [];
  try {
    const ice = host.pc.iceTransports[0].connection, send = ice.send;
    ice.send = d => {
      // (A datagram may hold several records: type, version, epoch, number, length.)
      for (let at = 0; d[0] >= 20 && d[0] <= 63 && at + 13 <= d.length; at += 13 + d.readUInt16BE(at + 11)) {
        const epoch = d.readUInt16BE(at + 3), n = d.readUIntBE(at + 5, 6), key = `${epoch}/${n}`, body = d.toString('hex', at);
        if (epoch > 0 && used.has(key) && used.get(key) !== body) twice.push(key);
        used.set(key, body);
      }
      return send(d);
    };
    assert.equal(await waitConnected(host), 'connected');
    for (let i = 0; i < 100 && !viewer.channels?.control; i++) await sleep(20);
    const got = [];
    viewer.channels.control.onMessage.subscribe(d => got.push(String(d)));
    for (let i = 0; i < 30; i++) host.channels.control.send(`${i}`);
    for (let i = 0; i < 200 && got.length < 30; i++) await sleep(10);
    assert.equal(got.length, 30);
    assert.ok([...used.keys()].filter(k => k.startsWith('1/')).length > 30, 'seen going out');
    assert.deepEqual(twice, []);
    // And one after the other: a browser that lost the handshake's last message (type 22) takes it when it is sent again only
    // while nothing much newer has come.
    const numbers = [...used.keys()].filter(k => k.startsWith('1/')).map(k => Number(k.slice(2)));
    const last = Number([...used].find(([k, body]) => k.startsWith('1/') && body.startsWith('16'))[0].slice(2));
    assert.deepEqual(numbers, numbers.map((_, i) => last + i));
  } finally {
    await host.close();
    await pc.close();
  }
});

test('setting up waits at least the round trip ICE measured before it sends again', async () => {
  for (const [rtt, least, most] of [[undefined, 0.4, 0.4], [0.02, 0.2, 0.2], [0.08, 0.2, 0.25], [0.62, 0.9, 1.2], [5, 3, 3]]) {
    const sctp = { start: async () => {}, updateRto() {}, timer1Expired() {}, timer3Expired() {}, stateChanged: { connected: { subscribe() {} } } };
    retrySooner(sctp, () => rtt);
    await sctp.start();
    assert.ok(sctp.rto >= least && sctp.rto <= most, `${rtt}: ${sctp.rto}`);
  }
});

test('setting up the channels: whichever of its messages is lost, no second of standing still', async () => {
  // This side's first (INIT), its second (COOKIE ECHO), the first channel's opening.
  const time = async nth => {
    const { host, pc } = await connect();
    try {
      let n = 0, from = 0, up = 0;
      const ice = host.pc.iceTransports[0].connection, send = ice.send;
      ice.send = async d => { if (d[0] === 23) { from ||= performance.now(); if (n++ === nth) return; } return send(d); };
      const seen = new Set();
      pc.onDataChannel.subscribe(ch => { seen.add(ch.label); if (seen.size === 3) up = performance.now(); });
      assert.equal(await waitConnected(host), 'connected');
      for (let i = 0; i < 800 && !up; i++) await sleep(5);
      return up ? up - from : Infinity;
    } finally {
      await host.close();
      await pc.close();
    }
  };
  // (The quickest of up to three for each: a busy computer can hold any one of them up, a second's wait holds up all.)
  const times = await Promise.all([0, 1, 2].map(time));
  for (const nth of [0, 1, 2]) for (let i = 0; i < 2 && times[nth] >= 800; i++) times[nth] = Math.min(times[nth], await time(nth));
  assert.ok(times.every(ms => ms > 0 && ms < 800), times.map(Math.round).join(' '));
});

test('messages that arrive in any order are all handed on, in order on each channel, without waiting for another', async () => {
  const { host, viewer, pc } = await connect();
  try {
    assert.equal(await waitConnected(host), 'connected');
    for (let i = 0; i < 100 && Object.keys(viewer.channels ?? {}).length < 3; i++) await sleep(20);
    const got = { control: [], input: [] };
    for (const name of ['control', 'input']) host.channels[name].onMessage.subscribe(d => got[name].push(String(d)));
    await sleep(100);
    // What the viewer sends is held, then sent in another order; its answers to this side go as they come.
    const theirs = pc.sctpTransport.sctp, sendChunk = theirs.sendChunk, DATA = 0;
    let held = [];
    theirs.sendChunk = async function (chunk) { if (chunk.type !== DATA) await sendChunk.call(this, chunk); else if (chunk.sentCount < 2) held.push(chunk); }; // (it repeats what seems lost)
    const orders = [a => a.reverse(), a => [...a.slice(1), a[0]], a => [a.at(-1), ...a.slice(0, -1)], a => a.sort(() => Math.random() - 0.5), a => a.sort(() => Math.random() - 0.5)];
    const want = { control: [], input: [] };
    for (const [round, order] of orders.entries()) {
      for (let i = 0; i < 4; i++) for (const name of ['control', 'input']) { want[name].push(`${round}.${i}`); viewer.channels[name].send(`${round}.${i}`); }
      await sleep(20);
      const now = held;
      held = [];
      assert.equal(now.length, 8);
      for (const chunk of order(now)) await sendChunk.call(theirs, chunk);
      for (let i = 0; i < 100 && got.control.length + got.input.length < want.control.length + want.input.length; i++) await sleep(5);
      assert.deepEqual(got, want, `round ${round}`);
    }
  } finally {
    await host.close();
    await pc.close();
  }
});

test('what has arrived is counted in order also where its numbers get longer, or start over', async () => {
  const peer = new HostPeer({ iceServers: [], iceLoopback: true }), proto = Object.getPrototypeOf(peer.pc.sctpTransport.sctp);
  await peer.close();
  for (const first of [999_999_997, 2 ** 32 - 3]) {
    const numbers = Array.from({ length: 6 }, (_, i) => (first + i) % 2 ** 32);
    const sctp = Object.assign(Object.create(proto), { lastReceivedTsn: first - 1, sackMisOrdered: new Set(), sackDuplicates: [] });
    deliverAll(sctp);
    for (const n of [1, 2, 3, 4, 5, 0].map(i => numbers[i])) assert.equal(sctp.markReceived(n), false);
    assert.equal(sctp.lastReceivedTsn, numbers.at(-1), `from ${first}`);
    assert.equal(sctp.sackMisOrdered.size, 0);
    assert.equal(sctp.markReceived(numbers[2]), true, 'come twice');
  }
});

test('a message lost on the way goes again in well under a second, and more slowly while no answer comes', async () => {
  const { host, viewer, pc } = await connect();
  try {
    assert.equal(await waitConnected(host), 'connected');
    for (let i = 0; i < 100 && !viewer.channels?.control; i++) await sleep(20);
    const got = [];
    viewer.channels.control.onMessage.subscribe(d => got.push(String(d)));
    const until = async n => { for (let i = 0; i < 400 && got.length < n; i++) await sleep(5); };
    const ice = host.pc.iceTransports[0].connection, send = ice.send, s = host.pc.sctpTransport.sctp;
    // (The quickest of up to three: a busy computer can hold any one of them up, a timer that waits a second holds up all.)
    const took = [];
    for (let i = 0; i < 3 && !(Math.min(...took) < 800); i++) {
      got.length = 0;
      host.channels.control.send('first');
      await until(1);
      await sleep(300); // (its answer is in)
      let lost = 0;
      ice.send = async d => { if (d[0] === 23 && !lost++) return; return send(d); };
      const t = performance.now();
      host.channels.control.send('lost once');
      await until(2);
      took.push(performance.now() - t);
      ice.send = send;
      assert.deepEqual(got, ['first', 'lost once']);
      assert.ok(lost > 0);
    }
    assert.ok(Math.min(...took) > 200 && Math.min(...took) < 800, `again after ${took.map(Math.round).join(', ')} ms`);

    // Nothing gets through: each wait is longer than the last, up to a second.
    await sleep(300);
    ice.send = async d => { if (d[0] !== 23) return send(d); };
    host.channels.control.send('nobody there');
    const waits = [s.rto];
    for (let i = 0; i < 3; i++) { clearTimeout(s.timer3Handle); s.timer3Expired(); await sleep(5); waits.push(s.rto); }
    assert.ok(waits[1] > waits[0] && waits.at(-1) === 1, waits.join(' '));
    // Back: it arrives, once.
    ice.send = send;
    host.nudge();
    await until(3);
    await sleep(50);
    assert.deepEqual(got.slice(2), ['nobody there']);
  } finally {
    await host.close();
    await pc.close();
  }
});

test('a picture-loss request reaches the video sender it names, even when the browser\'s own SSRC is the microphone\'s', () => {
  const peer = new HostPeer({ iceServers: [], iceLoopback: true });
  try {
    const router = peer.pc.router;
    const got = [];
    const video = peer.videoSender;
    const mic = { handleRtcpPacket: p => got.push(['mic', p.feedback.count]) };
    const orig = video.handleRtcpPacket.bind(video);
    video.handleRtcpPacket = p => { got.push(['video', p.feedback.count]); return orig(p); };
    // What Chrome does: its RTCP comes from the SSRC of the microphone track it sends, which werift registers for
    // the Mac's audio receiver.
    const chromeSsrc = 4055112271;
    router.ssrcTable[chromeSsrc] = mic;
    let plis = 0;
    video.onPictureLossIndication.subscribe(() => plis++);
    router.routeRtcp(new RtcpPayloadSpecificFeedback({ feedback: new PictureLossIndication({ senderSsrc: chromeSsrc, mediaSsrc: video.ssrc }) }));
    assert.deepEqual(got, [['video', 1]]);
    assert.equal(plis, 1);
    // REMB still goes where werift sends it (by the SSRCs listed inside it).
    router.routeRtcp(new RtcpPayloadSpecificFeedback({ feedback: new ReceiverEstimatedMaxBitrate({ senderSsrc: chromeSsrc, mediaSsrc: 0, brExp: 0, brMantissa: 1000, ssrcNum: 1, ssrcFeedbacks: [video.ssrc] }) }));
    assert.deepEqual(got.at(-1), ['video', 15]);
    // Applying it twice changes nothing.
    fixFeedbackRouting(router);
    router.routeRtcp(new RtcpPayloadSpecificFeedback({ feedback: new PictureLossIndication({ senderSsrc: chromeSsrc, mediaSsrc: video.ssrc }) }));
    assert.equal(plis, 2);
  } finally {
    peer.close();
  }
});

// A STUN server of our own: it answers what it is asked with 203.0.113.5, unless it is mute.
async function stunServer() {
  const s = dgram.createSocket('udp4'), srv = { asked: 0, mute: false, close: () => s.close() };
  s.on('message', (m, r) => {
    srv.asked++;
    if (srv.mute) return;
    const b = Buffer.alloc(32);
    b.writeUInt16BE(0x0101, 0); b.writeUInt16BE(12, 2); m.copy(b, 4, 4, 20);
    b.writeUInt16BE(0x0020, 20); b.writeUInt16BE(8, 22); b[25] = 1; b.writeUInt16BE(r.port ^ 0x2112, 26);
    [203, 0, 113, 5].forEach((x, i) => { b[28 + i] = x ^ [0x21, 0x12, 0xa4, 0x42][i]; });
    s.send(b, r.port, r.address);
  });
  await new Promise(r => s.bind(0, '127.0.0.1', r));
  srv.servers = [{ urls: `stun:127.0.0.1:${s.address().port}` }];
  return srv;
}

test('a new path: its offer names the public address too, asked for again, in the new round', async t => {
  const srv = await stunServer();
  const host = new HostPeer({ iceServers: srv.servers });
  t.after(async () => { await host.close(); srv.close(); });
  const named = sdp => [...new Set(sdp.match(/203\.0\.113\.5 \d+ typ srflx[^\r\n]*/g))];
  const first = await host.createOffer(), asked = srv.asked;
  assert.ok(named(first).length >= 1);
  for (let i = 1; i <= 2; i++) {
    const sdp = await host.renewOffer(), ufrag = /a=ice-ufrag:(\S+)/.exec(sdp)[1];
    assert.equal(named(sdp).length, named(first).length, sdp);
    assert.ok(srv.asked > asked, 'asked again: it may be another by now');
    for (const l of lines(sdp, /typ srflx/)) if (/ ufrag /.test(l)) assert.ok(l.includes(` ufrag ${ufrag}`), l);
  }
  // A server gone mute holds the offer up for a moment only: the viewer is waiting.
  srv.mute = true;
  const t0 = performance.now(), sdp = await host.renewOffer(), took = performance.now() - t0;
  assert.equal(named(sdp).length, 0);
  assert.ok(lines(sdp, /typ host/).length > 0 && took < 1500, `${Math.round(took)} ms`);
});

test('a STUN server that says nothing holds up one offer, not all of them', async t => {
  const srv = await stunServer();
  t.after(() => srv.close());
  srv.mute = true;
  const stun = new StunAddress({ iceServers: srv.servers });
  const offer = async () => {
    const t0 = performance.now(), host = new HostPeer({ iceServers: stun.iceServers(), stunWaitMs: stun.waitMs, onOffer: sdp => stun.offered(sdp) });
    await host.createOffer(); await host.close();
    return performance.now() - t0;
  };
  assert.ok(await offer() > 2500);
  for (let i = 0; i < 2; i++) { const ms = await offer(); assert.ok(ms < 1500, `${Math.round(ms)} ms`); }
  srv.mute = false;
  await offer();
  assert.equal(stun.waitMs, 3000, 'it answers again: waited for as before');
});
