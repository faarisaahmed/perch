// The Mac's WebRTC peer: what its offer says, and a real connection to a werift "browser" on this Mac (loopback
// only, no STUN). A changed DTLS fingerprint must stop the connection.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RTCSctpTransport, RtcpPayloadSpecificFeedback, PictureLossIndication, ReceiverEstimatedMaxBitrate } from 'werift';
import { HostPeer, peerConfig, applyWeriftPatches, fixFeedbackRouting, VIDEO_FMTP, VIDEO_FMTP_HIGH, VIDEO_FMTP_HIGH_PLAIN, profileOf } from '../src/rtc.mjs';
import { connect, waitConnected } from './rtc-helpers.mjs';
import { ICE_SERVERS } from '../../../site/js/shared/proto.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const lines = (sdp, re) => sdp.split(/\r?\n/).filter(l => re.test(l));
const section = (sdp, kind) => sdp.split(/\r?\nm=/).find(s => s.startsWith(kind)) ?? '';

test('the offer: H.264 only (Constrained High, as itself and as High, then Constrained Baseline) with nack, pli and REMB, sendonly; Opus both ways (for the microphone); one data section; host candidates only', async () => {
  const peer = new HostPeer({ iceServers: [], iceLoopback: true });
  try {
    const sdp = await peer.createOffer();
    assert.equal(peer.offerSdp, sdp);
    const video = section(sdp, 'video');
    const pts = video.split('\n')[0].trim().split(' ').slice(3);
    assert.equal(pts.length, 3, 'three video codecs: H.264 Constrained High under both its labels, then Constrained Baseline');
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

test('the first message goes right behind the opening of its channel, not a round trip later, and arrives after it', async () => {
  const LATE = 150;
  const { host, viewer, pc } = await connect();
  try {
    const order = [];
    pc.onDataChannel.subscribe(ch => { order.push(ch.label); ch.onMessage.subscribe(d => order.push(String(d))); });
    // What the viewer sends takes this much longer, from the moment the data channels' connection is up.
    let up = 0, sent = 0;
    host.pc.sctpTransport.sctp.stateChanged.connected.subscribe(() => {
      up = performance.now();
      const ice = pc.iceTransports[0].connection, send = ice.send;
      ice.send = d => { if (d[0] === 23) { setTimeout(() => send(d), LATE); return Promise.resolve(); } return send(d); };
    });
    host.channels.control.stateChanged.subscribe(s => { if (s === 'open') { sent = performance.now(); host.channels.control.send('hi'); } });
    assert.equal(await waitConnected(host), 'connected');
    for (let i = 0; i < 200 && !order.includes('hi'); i++) await sleep(5);
    const ms = performance.now() - up;
    assert.ok(up > 0 && sent - up < LATE / 2, `sent ${(sent - up).toFixed(0)} ms after the connection was up`);
    assert.ok(ms < LATE, `there after ${ms.toFixed(0)} ms`);
    assert.ok(order.indexOf('control') >= 0 && order.indexOf('control') < order.indexOf('hi'), order.join(' '));
    // The browser's answer to the opening comes later, and changes nothing: "hi" went once.
    await sleep(LATE * 2);
    assert.equal(order.filter(x => x === 'hi').length, 1);
    assert.deepEqual(Object.values(host.channels).map(c => c.readyState), ['open', 'open', 'open']);
  } finally {
    await host.close();
    await pc.close();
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
    host.channels.control.send('first');
    await until(1);
    await sleep(300); // (its answer is in)
    const ice = host.pc.iceTransports[0].connection, send = ice.send, s = host.pc.sctpTransport.sctp;
    let lost = 0;
    ice.send = async d => { if (d[0] === 23 && !lost++) return; return send(d); };
    const t = performance.now();
    host.channels.control.send('lost once');
    await until(2);
    const ms = performance.now() - t;
    assert.deepEqual(got, ['first', 'lost once']);
    assert.ok(lost > 0 && ms > 200 && ms < 800, `again after ${ms.toFixed(0)} ms`);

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
