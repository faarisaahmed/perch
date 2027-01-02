// The Mac's side of each WebRTC connection, built on werift. See docs/PROTOCOL.md, "WebRTC".
//
// The Mac is always the offerer: one sendonly H.264 video track (nothing else is offered, so the browser can't pick
// a codec the Mac can't make), one Opus track (the Mac's sound out; the viewer's microphone back, when they turn it
// on), and the three data channels. ICE is not trickled: the offer
// is sent once gathering has finished, so a single rendezvous message carries everything. The exact offer and
// answer texts are kept because the sign-in proofs are bound to them (site/js/shared/bind.js).
import { crc32c, RTCPeerConnection, RTCSctpTransport, Connection, createSelfSignedCertificate, SignatureAlgorithm, HashAlgorithm,
  NamedCurveAlgorithm, useH264, useOPUS, useNACK, usePLI, useREMB, useSdesMid, useAbsSendTime,
  RTCRtpCodecParameters, RTCRtpHeaderExtensionParameters, SrtpSession, GenericNack, serverReflexiveCandidate } from 'werift';
import { CONTROL_CHANNEL, INPUT_CHANNEL, POINTER_CHANNEL } from '../../../site/js/shared/proto.js';
import { fingerprintBytes } from '../../../site/js/shared/bind.js';
import { routeOf } from '../../../site/js/shared/route.js';
import { X509Certificate, randomBytes } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { netemSend, parseNetem } from './netem.mjs';
import { SPARE_CODEC, offerSpares, spareType } from './fec.mjs';
import { patchSrtpRollover } from './srtp-roc.mjs';
import { patchSrtpKeys } from './srtp-keys.mjs';
import { patchDtlsKeys } from './dtls-keys.mjs';

// Retransmissions near the sequence number's wrap no longer freeze the picture for good (srtp-roc.mjs).
patchSrtpRollover(SrtpSession);
patchSrtpKeys(SrtpSession);
patchDtlsKeys();

export const VIDEO_FMTP = 'profile-level-id=42e01f;packetization-mode=1;level-asymmetry-allowed=1';
// Constrained High: the same picture in about a fifth fewer bits (measured on a scrolling screen at 60 frames a second:
// 1.1 dB sharper while scrolling with 20% fewer bits). Offered first, under both of its labels: Constrained High
// (640c1f, which Safari lists) and High (64001f, which Chrome lists; a Constrained High stream is a valid High one). A
// browser with neither answers with Constrained Baseline, and the Mac encodes whichever was agreed.
export const VIDEO_FMTP_HIGH = 'profile-level-id=640c1f;packetization-mode=1;level-asymmetry-allowed=1';
export const VIDEO_FMTP_HIGH_PLAIN = 'profile-level-id=64001f;packetization-mode=1;level-asymmetry-allowed=1';

// Which H.264 profile an agreed codec is: 'high' (profile_idc 0x64) or 'baseline'.
export function profileOf(codec) {
  const m = /profile-level-id=([0-9a-f]{6})/i.exec(codec?.parameters ?? '');
  return m && m[1].slice(0, 2).toLowerCase() === '64' ? 'high' : 'baseline';
}
// stereo/sprop-stereo make browsers decode both channels instead of folding the Mac's sound down to mono.
export const OPUS_FMTP = 'minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1';
export const GATHER_TIMEOUT_MS = 5000;

// The wall clock as a 64-bit NTP timestamp (seconds since 1900 above, the fraction of a second below).
const NTP_EPOCH_OFFSET_S = 2208988800;
export function ntpNow(ms = performance.timeOrigin + performance.now()) {
  const sec = Math.floor(ms / 1000);
  const frac = Math.floor((ms - sec * 1000) / 1000 * 2 ** 32);
  return (BigInt(sec + NTP_EPOCH_OFFSET_S) << 32n) | BigInt(Math.min(frac, 2 ** 32 - 1));
}

// werift 0.25.0 makes its NTP time wrongly: the fraction of a second is the decimal digits of the seconds read as a
// whole number ("…9.5" gives 5/2^32 s, not half a second). The sender reports carry that time, so the browser's
// view of when packets were sent is scrambled, and the abs-send-time on every video packet is made from it too
// (fixed in media.mjs: the Mac writes its own). Here the sender keeps the right time instead: werift sets
// sender.ntpTimestamp for every packet it sends and reads it back for the next sender report.
//
// And a report says when *it* goes out (RFC 3550 6.4.1), not when the last packet did, as werift has it: the round trip is
// counted from there (rttOf in media.mjs), so the time since the last packet was in it. With few pictures going out that is up
// to a quarter of a second, taken for a full link: a busy screen on a 1.5 Mbit/s link was cut to 130 kbit/s for "packets
// queueing 214 ms", which made the pictures fewer still (real.bench.mjs, December 2026). The RTP time goes along with it.
const REPORT_MS = 5; // a report's fields, and werift's own note of it, are read within this and must agree
export function fixSenderClock(sender, clockRate, now = () => performance.timeOrigin + performance.now()) {
  if (!sender || Object.getOwnPropertyDescriptor(sender, 'ntpTimestamp')?.set) return;
  let sentAt = null, rtp = sender.rtpTimestamp ?? 0, at = 0;
  const reportAt = () => { const t = now(); if (!(t - at < REPORT_MS)) at = t; return Math.max(at, sentAt); };
  Object.defineProperty(sender, 'ntpTimestamp', {
    configurable: true, enumerable: true,
    get: () => sentAt === null ? 0n : ntpNow(reportAt()),
    set: () => { sentAt = now(); },
  });
  Object.defineProperty(sender, 'rtpTimestamp', {
    configurable: true, enumerable: true,
    get: () => sentAt === null ? rtp : (rtp + Math.round((reportAt() - sentAt) * clockRate / 1000)) >>> 0,
    set: v => { rtp = v; },
  });
}
// Chrome's playout-delay extension. Sent as "no delay at all" (min 0, max 0), it puts the browser in the mode cloud
// gaming uses: each picture is shown as soon as it is decoded, instead of being held back to even out the frames'
// arrival. A browser that doesn't know it ignores it. See media.mjs, PLAYOUT_DELAY_NONE.
export const PLAYOUT_DELAY_URI = 'http://www.webrtc.org/experiments/rtp-hdrext/playout-delay';

// Two fixes for werift 0.25.0, applied once, before any peer is made:
//
// 1. werift quietly uses stun.l.google.com when no STUN server is configured, so "no STUN" would still contact
//    Google. This makes an empty list really mean host candidates only. Found in the spike.
// 2. When werift announces a data channel to the browser (RFC 8832 DATA_CHANNEL_OPEN), a channel that is both
//    unordered and limited in retransmits loses its "unordered" flag, so the browser would deliver `pointer` moves
//    in order and a late one would hold up the next. This sends the flag the RFC asks for (0x80 | type).
// 3. werift calls a connection failed when the viewer has answered nothing for 30 s; RFC 7675 only asks to send nothing more
//    until it answers again. For a viewer that can renew its path (session.mjs renewOffer) it stays, sending nothing but the
//    question, for as long as the session says (HostPeer.waitMs).
function waitOn(c) {
  const most = c.__waitMs?.() ?? 0;
  if (!most || (c.state !== 'connected' && c.state !== 'completed') || !c.nominated) return false;
  const answers = c.nominated.responsesReceived, now = Date.now();
  if (c.__silence?.answers !== answers) c.__silence = { answers, since: now };
  if (now - c.__silence.since >= most) return false;
  c.queryConsent();        // ask on (this alone would also let everything be sent)
  c.consentFresh = false;  // until it answers
  return true;
}

const ASK_WAIT_MS = 3000; // see HostPeer.ask

const AGAIN_STUN_MS = 800; // for the public address again, while the viewer waits for its new path (4 s: connection.js RENEW_STEP_MS)

export function applyWeriftPatches() {
  const ice = Connection.prototype;
  if (!ice.__perchNoDefaultStun) {
    const orig = ice.applyStunTurnServersFromOptions;
    if (typeof orig !== 'function') throw new Error('werift changed: applyStunTurnServersFromOptions is missing');
    ice.applyStunTurnServersFromOptions = function () {
      orig.call(this);
      if (!this.options.stunServer) this.stunServer = undefined;
    };
    ice.__perchNoDefaultStun = true;
  }
  if (!ice.__perchPatient) {
    for (const f of ['setState', 'handleConnectionClosed']) if (typeof ice[f] !== 'function') throw new Error(`werift changed: ${f} is missing`);
    const { setState, handleConnectionClosed } = ice;
    ice.setState = function (state) {
      if (state === 'failed' && !this.__gone && waitOn(this)) return;
      return setState.call(this, state);
    };
    ice.handleConnectionClosed = function (...a) {
      this.__gone = true;
      try { return handleConnectionClosed.apply(this, a); } finally { this.__gone = false; }
    };
    ice.__perchPatient = true;
  }
  // A new path (an ICE restart) keeps the sockets there are, and werift then offers only their addresses at home: the public one was left
  // out, and a viewer whose new network lets in nothing it didn't send to first found no way here (January 2027). So it is asked for again.
  if (!ice.__perchAsksAgain) {
    const { getCandidatePromises } = ice;
    if (typeof getCandidatePromises !== 'function' || typeof serverReflexiveCandidate !== 'function') throw new Error('werift changed: getCandidatePromises is missing');
    ice.getCandidatePromises = function (addresses, timeout = 5) {
      const had = this.stunServer ? this.protocols.filter(p => p.localCandidate?.type === 'host' && isIPv4(p.localCandidate.host)) : [];
      return [...getCandidatePromises.call(this, addresses, timeout), ...had.map(async p => {
        let timer;
        const found = await Promise.race([serverReflexiveCandidate(p, this.stunServer).catch(() => null),
          new Promise(r => { timer = setTimeout(r, Math.min(AGAIN_STUN_MS, timeout * 1000), null); })]);
        clearTimeout(timer);
        if (!found || this.state === 'closed') return;
        Object.assign(found, { generation: this.generation, ufrag: this.localUsername });
        this.appendLocalCandidate(found);
      })];
    };
    ice.__perchAsksAgain = true;
  }
  const sctp = RTCSctpTransport.prototype;
  if (sctp.__perchUnorderedFlag === undefined) {
    // Only replace the exact code this was written against; a newer werift may well have fixed it. (This reads
    // werift's source text, so the bundle must not be minified.)
    const matches = /channelType = 128;[\s\S]*channelType = 1;/.test(String(sctp.dataChannelOpen));
    if (matches) sctp.dataChannelOpen = dataChannelOpenFixed;
    sctp.__perchUnorderedFlag = matches;
  }
  return { noDefaultStun: true, unorderedFlag: sctp.__perchUnorderedFlag };
}

// A third, per connection: werift 0.25.0 hands a picture-loss request (PLI, or FIR) to whatever it knows by the
// browser's own SSRC first, and only then to the stream the request is about. Chrome sends its RTCP from the SSRC of
// the microphone track it sends us, which werift has registered for the Mac's audio receiver, so every PLI went to
// the microphone and the video encoder never heard one. A keyframe lost on the way (0.5% packet loss is enough)
// then left the picture frozen for good while the rest kept arriving: 0 frames decoded in 40 seconds on a lossy
// 4 Mbit/s link, with Chrome asking for a keyframe five times a second (tests/e2e/latency.bench.mjs, December
// 2026). This routes those requests by the stream they name, as RFC 4585 says.
const PSFB = 206;
const REMB_FMT = 15;
export function fixFeedbackRouting(router) {
  if (!router || typeof router.routeRtcp !== 'function' || !router.ssrcTable) throw new Error('werift changed: the RTP router is missing');
  if (router.__perchFeedbackRouting) return;
  const orig = router.routeRtcp;
  router.routeRtcp = packet => {
    if (packet?.type === PSFB && packet.feedback && packet.feedback.count !== REMB_FMT) {
      const target = router.ssrcTable[packet.feedback.mediaSsrc];
      if (target) return target.handleRtcpPacket(packet);
    }
    return orig(packet);
  };
  router.__perchFeedbackRouting = true;
}

// werift 0.25.0 reads a request for lost packets to the end of the message, not to its own: the browser's estimate of the link behind it
// in the same message was taken for some forty more packet numbers ("RE" of its REMB for 21061), in three of four requests
// on a lossy link (16 sessions traced, 30 December 2026). Those that had just been sent counted as lost, and went again.
export function fixNackLength() {
  if (GenericNack.__perchLength) return;
  const read = GenericNack.deSerialize;
  GenericNack.deSerialize = (data, header) => read.call(GenericNack, data.subarray(0, header.length * 4), header);
  GenericNack.__perchLength = true;
}
fixNackLength();

// And per connection: werift 0.25.0 numbers the last message of the encryption handshake like those before it (8, in all 122
// handshakes with Chrome traced), though it is the first under the new keys, and then counts from 1 again: the eighth message after that had a
// number used already, and the browser throws it away as a repeat, as it must (RFC 6347, 4.1.2.6). So every connection lost one,
// often an answer nobody missed, sometimes the "hi" or the sign-in's reply everything waited for (December 2026: of 116
// connections traced number 8 was lost 5 times of the 5 it carried a message of ours, no other ever). The cipher's nonce is made of that
// number too, and must never come twice. So: on from that last message's own number, and no further. (From 1000 on, a browser
// that had lost that message took nothing of what was sent again: more than 64 behind the newest is too old, and it never connected.)
export function numberOnce(dtls) {
  if (typeof dtls?.onStateChange?.subscribe !== 'function') throw new Error('werift changed: no word of the encryption being up');
  // (Announced before anything is sent under the new keys but that last message.)
  dtls.onStateChange.subscribe(state => {
    if (state !== 'connected') return;
    const context = dtls.dtls?.dtls;
    if (!Number.isInteger(context?.recordSequenceNumber)) throw new Error('werift changed: no record numbers');
    const last = context.lastMessage?.flatMap?.(dtlsRecords).find(r => r.type === DTLS_HANDSHAKE && r.epoch === 1);
    if (!last) throw new Error('werift changed: the last handshake message is not where it was');
    context.recordSequenceNumber = Math.max(context.recordSequenceNumber, last.number);
  });
}

// The records in a datagram: type (22: a handshake message), version, epoch, number, length. What isn't whole is left out.
const DTLS_ALERT = 21, DTLS_HANDSHAKE = 22, DTLS_DATA = 23;
function dtlsRecords(d) {
  const out = [];
  for (let at = 0, end; at + 13 <= d.length && (end = at + 13 + d.readUInt16BE(at + 11)) <= d.length; at = end) {
    out.push({ type: d[at], epoch: d.readUInt16BE(at + 3), number: d.readUIntBE(at + 5, 6), version: { major: d[at + 1], minor: d[at + 2] }, fragment: d.subarray(at + 13, end), whole: d.subarray(at, end) });
  }
  return out;
}

// And per connection: once it is encrypted, only what is encrypted counts (RFC 6347, 4.1). werift also took a "close" that wasn't, any
// kind of packet it doesn't know for one, and a first message from anyone at all for a new start: a single stray packet
// at this port, from whatever address, ended a session (December 2026, tests/rtc.test.mjs).
function onlyEncrypted(dtls) {
  const socket = dtls?.transport?.socket, take = socket?.onData;
  if (typeof take !== 'function' || typeof dtls.cipher?.decryptPacket !== 'function') return;
  const genuine = r => {
    if (r.epoch === 0) return false;
    if (r.type === DTLS_HANDSHAKE || r.type === DTLS_DATA) return true; // (werift decrypts these, or drops them)
    if (r.type !== DTLS_ALERT) return false;
    try {
      dtls.cipher.decryptPacket({ recordLayerHeader: { contentType: r.type, protocolVersion: r.version, epoch: r.epoch, sequenceNumber: r.number, contentLen: r.fragment.length }, fragment: r.fragment });
      return true;
    } catch { return false; }
  };
  socket.onData = data => {
    if (!dtls.connected) return take(data);
    for (const r of dtlsRecords(data)) if (genuine(r)) take(r.whole);
  };
}

// Per connection: werift tries one route, sleeps 20 ms, tries the next, and only looks at whether one was chosen when it has
// woken: at home, where the first answers in a few ms, the browser's first message of the encryption lay waiting for the rest
// of the sleep, on every connection (December 2026). So its connect() is over once a route is chosen; what werift still does
// after its sleep (asking now and then whether the viewer is there) it does as before.
// And with no route to try yet, one is waited for: after an answer that marks the end of its addresses (Firefox's; Chrome's and
// Safari's don't, and werift waits), with only a made-up name in it (….local, at home) that isn't looked up yet, or none this side
// can reach, werift gave up in the same millisecond, and the viewer's own first check, a little later, found nobody (January 2027).
const ROUTE_WAIT_MS = 10_000; // (the page gives up sooner)
const nothingToTry = ice => [ice.earlyChecks, ice.checkList].every(list => list?.length === 0);
async function somethingToTry(ice) {
  const { generation } = ice, until = performance.now() + ROUTE_WAIT_MS;
  while (nothingToTry(ice) && ice.state !== 'closed' && performance.now() < until) {
    await new Promise(resolve => { setTimeout(resolve, 10).unref?.(); });
    if (ice.generation !== generation) await new Promise(() => {}); // (another path was asked for meanwhile: that one's own connect() goes on)
  }
}

export function goOnceChosen(ice) {
  if (typeof ice?.connect !== 'function' || typeof ice.checkComplete !== 'function') throw new Error('werift changed: no word of a route being chosen');
  const { connect, checkComplete } = ice;
  let chosen = null;
  ice.checkComplete = function (...args) {
    const r = checkComplete.apply(this, args);
    if (this.nominated) chosen?.();
    return r;
  };
  ice.connect = function (...args) {
    const go = () => {
      const early = new Promise(resolve => { chosen = resolve; });
      return Promise.race([connect.apply(this, args), early]);
    };
    return nothingToTry(this) ? somethingToTry(this).then(go) : go();
  };
}

// And per connection: werift answers the browser's first message of the encryption handshake (ClientHello) by asking for it
// again with a cookie, a whole round trip on every connection. That is a server's guard against made-up addresses (RFC 6347,
// 4.2.1, "SHOULD"); here ICE has just had answers from this very address, and browsers don't ask for it either. So it is
// answered at once. The same message once more means that the answer was lost, or is still on its way: it goes again (werift
// would start over with new keys, or, once connected, drop the connection's). And each answer goes in one datagram, not
// in five and two: with all of them needed, a link that loses one in twenty lost a part of one answer in four.
// Anything else than expected here: as werift does it, a round trip later.
const HELLO = 1, HELLO_COOKIE = 34, DATAGRAM_MOST = 1200;
export function answerAtOnce(transport) {
  if (typeof transport?.onStateChange?.subscribe !== 'function') throw new Error('werift changed: no word of the encryption starting');
  transport.onStateChange.subscribe(state => {
    // (Its handshake is made right behind this announcement, and nothing can have arrived before the next turn.)
    if (state === 'connecting') queueMicrotask(() => { onlyEncrypted(transport.dtls); answerDtlsAtOnce(transport.dtls); joinInAnyOrder(transport.dtls); finishWithNext(transport.dtls); });
  });
}
function answerDtlsAtOnce(dtls) {
  const context = dtls?.dtls, handle = dtls?.onHandleHandshakes, keep = context?.bufferHandshakeCache;
  if (!dtls || typeof dtls.connect === 'function' || typeof handle !== 'function' || typeof keep !== 'function' || typeof dtls.transport?.send !== 'function') return;
  let last = context.lastMessage;
  Object.defineProperty(context, 'lastMessage', { configurable: true, enumerable: true, get: () => last, set(list) {
    // (The very list werift is about to send, and sends again.)
    if (Array.isArray(list) && list.length > 1 && list.every(Buffer.isBuffer) && list.reduce((n, b) => n + b.length, 0) <= DATAGRAM_MOST) list.splice(0, list.length, Buffer.concat(list));
    last = list;
  } });
  let first = null, asked = null; // the browser's message, and the same with the cookie werift wants to see
  context.bufferHandshakeCache = function (list, isLocal, flight) {
    if (!asked || list[0] !== asked) return keep.call(this, list, isLocal, flight);
    this.sequenceNumber = 0; // the answer is this side's first message, not its second
    return keep.call(this, [first], isLocal, flight); // both sides sign what was really sent
  };
  dtls.onHandleHandshakes = async list => {
    const hello = list.length === 1 && list[0].msg_type === HELLO ? list[0] : null, at = hello ? HELLO_COOKIE + 1 + hello.fragment[HELLO_COOKIE] : 0;
    if (!hello || hello.fragment[at] !== 0) return handle(list);
    if (first) {
      if (!hello.fragment.subarray(2, 34).equals(first.fragment.subarray(2, 34))) return handle(list);
      return context.flight === 4 ? handle([asked]) : undefined;
    }
    // werift reads the message, and its question goes nowhere.
    const { transport } = dtls, { send } = transport;
    transport.send = async () => {};
    let read;
    try { read = handle(list); } finally { transport.send = send; }
    await read;
    if (!Buffer.isBuffer(context.cookie)) return;
    first = hello;
    const f = hello.fragment;
    asked = Object.assign(Object.create(Object.getPrototypeOf(hello)), hello, { fragment: Buffer.concat([f.subarray(0, at), Buffer.from([context.cookie.length]), context.cookie, f.subarray(at + 1)]) });
    return handle([asked]);
  };
}

// The browser's first message comes in two parts. werift put them together only when the last part came last; overtaken on the
// way, both were left lying until the browser sent them again (130 ms at 80 ms there and back, December 2026). So: as soon as
// all of it is there.
const PARTS_MOST = 64;
export function joinInAnyOrder(dtls) {
  if (typeof dtls?.handleFragmentHandshake !== 'function') return;
  let parts = [];
  dtls.handleFragmentHandshake = messages => messages.flatMap(m => {
    if (m.fragment_length === m.length) return [m];
    const same = p => p.message_seq === m.message_seq && p.msg_type === m.msg_type && p.length === m.length;
    parts = [...parts.filter(p => !(same(p) && p.fragment_offset === m.fragment_offset && p.fragment_length <= m.fragment_length)), m].slice(-PARTS_MOST);
    const all = parts.filter(same).sort((a, b) => a.fragment_offset - b.fragment_offset);
    let to = 0;
    for (const p of all) if (p.fragment_offset <= to) to = Math.max(to, p.fragment_offset + p.fragment_length);
    if (to < m.length) return [];
    parts = parts.filter(p => !same(p));
    return all;
  });
}

// The last message of the encryption handshake and the first one it protects (the data channels' INIT, made half a millisecond
// later) go in one datagram. Apart, the second could overtake the first, and a browser that isn't done yet throws it away: it
// went again 0.4 s later. Nothing to send within a moment: the handshake's message goes alone. A repeat goes at once.
const CHANGE_CIPHER = 20, NEXT_WAIT_MS = 15;
export function finishWithNext(dtls) {
  const transport = dtls?.transport;
  if (typeof transport?.send !== 'function' || typeof dtls.connect === 'function') return;
  const { send } = transport;
  let held = null, due = null, done = false;
  const alone = () => { const h = held; held = null; if (h) Promise.resolve(send.call(transport, h)).catch(() => {}); };
  transport.send = function (data, ...rest) {
    if (held) {
      clearTimeout(due);
      const h = held;
      held = null;
      if (h.length + data.length <= DATAGRAM_MOST) return send.call(transport, Buffer.concat([h, data]), ...rest);
      Promise.resolve(send.call(transport, h)).catch(() => {});
      return send.call(transport, data, ...rest);
    }
    if (done || data[0] !== CHANGE_CIPHER) return send.call(transport, data, ...rest);
    done = true;
    held = data;
    due = setTimeout(alone, NEXT_WAIT_MS);
    return Promise.resolve();
  };
}

// And per connection: a message lost on the way goes again after 1 s at the earliest in werift (3 s for the first ones), and
// everything after it waits. So: the usual round trip and the time a browser may hold an answer back (200 ms in Chrome),
// and a little. No answer again: twice as long, up to the second it was, so a link that got slower than that is not sent
// everything twice for good (an answer to something sent twice says nothing about the round trip).
// Setting up takes two messages of this side and then the channels' openings, and the browser's own try is not taken by
// werift: with 5% lost, one connection in four stood still for a second or more there. So those two go again after the
// round trip ICE measured and a little (0.4 s if it didn't), at least 0.2 s, then ever later; and the time they took, a round trip
// at least, is the first measure for what follows.
const ANSWER_HELD_S = 0.25, SETUP_FIRST_S = 0.4, SETUP_KNOWN_S = 0.2, RETRY_MOST_S = 1, SETUP_MOST_S = 3;
export function retrySooner(sctp, roundTrip = () => undefined) {
  for (const f of ['start', 'updateRto', 'timer1Expired', 'timer3Expired']) if (typeof sctp?.[f] !== 'function') throw new Error(`werift changed: ${f} is missing`);
  if (sctp.__perchRetry) return;
  const { start, updateRto, timer1Expired, timer3Expired } = sctp;
  let from = null;
  sctp.rto = SETUP_FIRST_S;
  sctp.start = function (...a) {
    from ??= performance.now();
    const s = roundTrip();
    if (s > 0) sctp.rto = Math.min(SETUP_MOST_S, Math.max(SETUP_KNOWN_S, 1.5 * s + 0.1));
    return start.apply(this, a);
  };
  sctp.stateChanged.connected.subscribe(() => {
    if (!sctp.srtt) sctp.rto = Math.min(RETRY_MOST_S, (from === null ? RETRY_MOST_S : (performance.now() - from) / 1000) + ANSWER_HELD_S);
  });
  sctp.updateRto = function (r) {
    updateRto.call(this, r);
    this.rto = Math.min(60, this.srtt + Math.max(ANSWER_HELD_S, 4 * this.rttvar));
  };
  // (Setting up gives up after nine: with the waits growing that is 17 s.)
  sctp.timer1Expired = () => { sctp.rto = Math.max(sctp.rto, Math.min(SETUP_MOST_S, sctp.rto * 1.5)); timer1Expired(); };
  sctp.timer3Expired = () => { sctp.rto = Math.max(sctp.rto, Math.min(RETRY_MOST_S, sctp.rto * 2)); timer3Expired(); };
  sctp.__perchRetry = true;
}

// And per connection: werift calls a channel open once the browser has answered its opening message, so the "hi" everything waits
// for left a whole round trip after it could have. RFC 8832 (section 6) lets the side that opens a channel send at once; on an
// ordered channel the browser gets the opening message first, whatever happens on the way.
export function openAtOnce(transport, channels) {
  const connected = transport?.sctp?.stateChanged?.connected;
  if (typeof connected?.subscribe !== 'function' || typeof transport.dataChannelFlush !== 'function') throw new Error('werift changed: no word of the data channels\' connection');
  // (werift's own subscriber came first: the opening messages of all channels are queued, and go before anything sent now.)
  connected.subscribe(() => {
    for (const ch of channels) if (ch.readyState === 'connecting') ch.setReadyState('open');
  });
}

// And per connection: a message that arrived before an earlier one (which was lost and came again, or was only overtaken) was
// kept back by werift even once everything before it was there, whenever anything of another channel lay between the two: until
// the next message on that channel, and then that one was kept back. A sign-in stood still for good, a key or a click
// came with the next one (December 2026: with the way to this side uneven, most sign-ins hung). So what is ready is
// asked for until there is no more. And its record of what has arrived was put in order as text, so that 1000000000 came before
// 999999999 and nothing after counted as received.
const TSN_MOST = 2 ** 32;
export function deliverAll(sctp) {
  for (const f of ['getInboundStream', 'markReceived']) if (typeof sctp?.[f] !== 'function') throw new Error(`werift changed: ${f} is missing`);
  const { getInboundStream, markReceived } = sctp, seen = new WeakSet();
  sctp.getInboundStream = function (id) {
    const stream = getInboundStream.call(this, id);
    if (!seen.has(stream)) {
      seen.add(stream);
      const { popMessages } = stream;
      if (typeof popMessages !== 'function') throw new Error('werift changed: popMessages is missing');
      stream.popMessages = function* () {
        for (let more = true; more;) {
          more = false;
          for (const message of popMessages.call(this)) { more = true; yield message; }
        }
      };
    }
    return stream;
  };
  sctp.markReceived = function (tsn) {
    const again = markReceived.call(this, tsn);
    for (let next; this.sackMisOrdered.has(next = (this.lastReceivedTsn + 1) % TSN_MOST);) { this.sackMisOrdered.delete(next); this.lastReceivedTsn = next; }
    return again;
  };
}

// And per connection: setting up the data channels takes werift three trips (INIT, COOKIE ECHO, and only then the first data).
// The data may go along with the second (RFC 9260, 5.1 C), as browsers do themselves: the channels' openings and "hi" arrive a
// round trip sooner. In the same packet and behind the cookie, or the browser wouldn't know whose they are; nothing else until it
// has answered. Lost, it goes again as it was.
const COOKIE_ECHO = 10, SCTP_ESTABLISHED = 4, SCTP_HEAD = 12, SCTP_MOST = 1150, FIRST_WORD_MS = 15;
export function sendWithCookie(sctp) {
  for (const f of ['sendChunk', 'setState', 'timer3Start', 'timer3Cancel']) if (typeof sctp?.[f] !== 'function') throw new Error(`werift changed: ${f} is missing`);
  if (typeof sctp.transport?.send !== 'function' || typeof crc32c !== 'function') throw new Error('werift changed: no way to send its packets together');
  const { sendChunk, transport } = sctp;
  let whole = null; // the packet with the cookie, once it went
  sctp.sendChunk = async function (chunk) {
    if (chunk.type !== COOKIE_ECHO) return sendChunk.call(this, chunk);
    if (whole) {
      for (const c of this.sentQueue) c.sentCount++; // (an answer to something sent twice says nothing about the round trip)
      return transport.send(whole);
    }
    const { send } = transport, held = [];
    let said;
    const message = new Promise(r => { said = r; });
    transport.send = async packet => {
      held.push(packet);
      if (packet[SCTP_HEAD] === 0 && packet.readUInt32BE(SCTP_HEAD + 12) !== WEBRTC_DCEP) said(); // data, and not a channel's opening
    };
    try {
      await sendChunk.call(this, chunk);
      // The channels take this for the connection, and say what they have to say. (Once this returns, werift goes on waiting for
      // the browser's answer, and what is sent until then waits with it.)
      this.setState(SCTP_ESTABLISHED);
      // ("hi" takes a hash first, a millisecond or two.)
      const enough = setTimeout(said, FIRST_WORD_MS);
      await message;
      clearTimeout(enough);
      await new Promise(r => setImmediate(r)); // (werift is done with it, its timer set)
    } finally { transport.send = send; }
    // The data has no timer of its own until the browser has answered: it would go again without the cookie.
    this.timer3Cancel();
    let n = 1, size = held[0].length;
    while (n < held.length && size + padded(held[n].length - SCTP_HEAD) <= SCTP_MOST) size += padded(held[n++].length - SCTP_HEAD);
    whole = joined(held.slice(0, n));
    await transport.send(whole);
    for (const packet of held.slice(n)) await transport.send(packet);
  };
  sctp.stateChanged.connected.subscribe(() => { if (whole && sctp.sentQueue.length && !sctp.timer3Handle) sctp.timer3Start(); });
}
const padded = n => (n + 3) & ~3;
// Packets of one connection as one: the header once, each chunk filled up to four bytes, and the checksum over it all.
function joined(packets) {
  const out = Buffer.alloc(SCTP_HEAD + packets.reduce((n, p) => n + padded(p.length - SCTP_HEAD), 0));
  packets[0].copy(out, 0, 0, 8);
  let at = SCTP_HEAD;
  for (const p of packets) { p.copy(out, at, SCTP_HEAD); at += padded(p.length - SCTP_HEAD); }
  out.writeUInt32LE(crc32c(out) >>> 0, 8);
  return out;
}

const DATA_CHANNEL_OPEN = 3;
const WEBRTC_DCEP = 50;

// werift's RTCSctpTransport.dataChannelOpen with the channel type worked out as RFC 8832 section 5.1 says.
function dataChannelOpenFixed(channel) {
  if (channel.id !== undefined) {
    if (this.dataChannels[channel.id]) throw new Error(`Data channel with ID ${channel.id} already registered`);
    this.dataChannels[channel.id] = channel;
  }
  let channelType = channel.ordered ? 0x00 : 0x80;
  let reliability = 0;
  if (channel.maxRetransmits !== null) {
    channelType |= 0x01;
    reliability = channel.maxRetransmits;
  } else if (channel.maxPacketLifeTime !== null) {
    channelType |= 0x02;
    reliability = channel.maxPacketLifeTime;
  }
  const label = Buffer.from(channel.label, 'utf8');
  const protocol = Buffer.from(channel.protocol, 'utf8');
  const head = Buffer.alloc(12);
  head.writeUInt8(DATA_CHANNEL_OPEN, 0);
  head.writeUInt8(channelType, 1);
  head.writeUInt16BE(0, 2); // priority
  head.writeUInt32BE(reliability, 4);
  head.writeUInt16BE(label.length, 8);
  head.writeUInt16BE(protocol.length, 10);
  this.dataChannelQueue.push([channel, WEBRTC_DCEP, Buffer.concat([head, label, protocol])]);
  this.dataChannelFlush();
}

// The Mac's DTLS certificate, made once and kept with the secrets: passkeys pin its fingerprint (one-tap sign-in), so
// it must stay the same for as long as this Mac's identity does (Start over makes a new one with everything else).
export async function ensureDtlsIdentity(store) {
  if (store.dtlsKeys) return store.dtlsKeys;
  const keys = await createSelfSignedCertificate(
    { signature: SignatureAlgorithm.ecdsa_3, hash: HashAlgorithm.sha256_4 }, NamedCurveAlgorithm.secp256r1_23);
  const fingerprint = `sha-256 ${new X509Certificate(keys.certPem).fingerprint256}`;
  await store.setDtlsKeys(keys, fingerprintBytes(fingerprint));
  return store.dtlsKeys;
}

export function peerConfig({ iceServers = [], iceLoopback = false, dtlsKeys = null, stunWaitMs = 3000 } = {}) {
  return {
    ...(dtlsKeys ? { dtls: { keys: { certPem: dtlsKeys.certPem, keyPem: dtlsKeys.keyPem, signatureHash: dtlsKeys.signatureHash } } } : {}),
    iceServers: iceServers.map(s => ({ ...s })),
    codecs: {
      video: [VIDEO_FMTP_HIGH, VIDEO_FMTP_HIGH_PLAIN, VIDEO_FMTP]
        .map(parameters => useH264({ rtcpFeedback: [useNACK(), usePLI(), useREMB()], parameters }))
        // Spare packets (fec.mjs), for a browser that takes them.
        .concat(new RTCRtpCodecParameters({ ...SPARE_CODEC, clockRate: 90000 })),
      audio: [useOPUS({ parameters: OPUS_FMTP })],
    },
    // abs-send-time lets the browser's bandwidth estimator (the source of REMB) measure delay changes.
    headerExtensions: {
      video: [useSdesMid(), useAbsSendTime(), new RTCRtpHeaderExtensionParameters({ uri: PLAYOUT_DELAY_URI })],
      audio: [useSdesMid()],
    },
    bundlePolicy: 'max-bundle',
    iceStunGatherTimeout: stunWaitMs / 1000,
    // Test mode without STUN: also offer a loopback candidate so two processes on one Mac always find each other.
    ...(iceLoopback ? { iceAdditionalHostAddresses: ['127.0.0.1'], iceUseIpv6: false } : {}),
  };
}

function waitForGathering(pc, timeoutMs) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve(true);
  return new Promise(resolve => {
    const timer = setTimeout(() => { sub.unSubscribe(); resolve(false); }, timeoutMs);
    const sub = pc.iceGatheringStateChange.subscribe(state => {
      if (state === 'complete') { clearTimeout(timer); sub.unSubscribe(); resolve(true); }
    });
  });
}

const EARLY_DTLS_MAX = 8;
// RFC 7983: a first byte of 20 to 63 is DTLS.
const isDtlsPacket = buf => buf?.length > 0 && buf[0] >= 20 && buf[0] <= 63;

export class HostPeer {
  constructor({ iceServers = [], stunWaitMs, iceLoopback = false, dtlsKeys = null, log = null, netem = null, onOffer = null } = {}) {
    applyWeriftPatches();
    this.log = log;
    this.onOffer = onOffer; // called with each finished offer text
    this.netem = netem; // tests only: a pretend link for what this Mac sends (netem.mjs)
    this.pc = new RTCPeerConnection(peerConfig({ iceServers, iceLoopback, dtlsKeys, stunWaitMs }));
    // Picture and sound in streams of their own, so the browser doesn't lip-sync them: with both in one stream (or no
    // stream named, which Chrome treats the same) it holds every picture back to line up with the sound's buffer,
    // measured as 15–27 ms of extra delay on every frame (tests/e2e/latency.bench.mjs). On a remote screen a picture
    // that is a few milliseconds ahead of its sound is unnoticeable, and the pointer following the hand is not.
    this.videoTransceiver = this.pc.addTransceiver('video', { direction: 'sendonly', streams: [{ id: 'perch-screen' }] });
    // Both ways: the Mac's sound goes out, and the viewer's microphone can come back on the same line.
    this.audioTransceiver = this.pc.addTransceiver('audio', { direction: 'sendrecv', streams: [{ id: 'perch-sound' }] });
    fixSenderClock(this.videoTransceiver.sender, 90000);
    fixSenderClock(this.audioTransceiver.sender, 48000);
    fixFeedbackRouting(this.pc.router);
    /** Called with each RTP packet of the viewer's microphone (set by the session). */
    this.onMicRtp = null;
    this.audioTransceiver.onTrack.subscribe(track => {
      track.onReceiveRtp.subscribe(rtp => { try { this.onMicRtp?.(rtp); } catch (e) { this.log?.warn(`mic packet: ${e.message}`); } });
    });
    this.channels = {
      control: this.pc.createDataChannel(CONTROL_CHANNEL, { ordered: true }),
      input: this.pc.createDataChannel(INPUT_CHANNEL, { ordered: true }),
      // Pointer moves only: a late move is worthless, so never retransmit and never hold others up.
      pointer: this.pc.createDataChannel(POINTER_CHANNEL, { ordered: false, maxRetransmits: 0 }),
    };
    goOnceChosen(this.pc.iceTransports?.[0]?.connection);
    answerAtOnce(this.pc.dtlsTransports?.[0]);
    numberOnce(this.pc.dtlsTransports[0]);
    retrySooner(this.pc.sctpTransport?.sctp, () => this.pc.iceTransports?.[0]?.connection?.nominated?.rtt);
    openAtOnce(this.pc.sctpTransport, Object.values(this.channels));
    sendWithCookie(this.pc.sctpTransport.sctp);
    deliverAll(this.pc.sctpTransport.sctp);
    this.spareSsrc = randomBytes(4).readUInt32BE() || 1; // the stream of spare packets
    this.offerSdp = null;
    this.answerSdp = null;
    this.closed = false;
  }

  get videoSender() { return this.videoTransceiver.sender; }
  // The H.264 profile agreed with this viewer (known once its answer is in).
  get videoProfile() { return profileOf(this.videoTransceiver.sender.codec); }
  // How this viewer takes spare packets (fec.mjs), or null: it doesn't.
  get spares() { const type = spareType(this.answerSdp); return type ? { type, ssrc: this.spareSsrc } : null; }
  get audioSender() { return this.audioTransceiver.sender; }
  get connectionState() { return this.pc.connectionState; }

  // Which way the connection runs once ICE has chosen (shared/route.js): 'lan', 'internet' or 'turn', with the two
  // candidate types for the log; null before then.
  route() {
    const pair = this.pc.iceTransports?.[0]?.connection?.nominated;
    const local = pair?.localCandidate, remote = pair?.remoteCandidate;
    const kind = routeOf(local?.type, remote?.type, remote?.host);
    return kind ? { kind, local: local.type, remote: remote.type } : null;
  }

  // Resolves to the complete offer text, exactly as it must be sent.
  async createOffer({ timeoutMs = GATHER_TIMEOUT_MS } = {}) {
    await this.pc.setLocalDescription(await this.pc.createOffer());
    if (this.netem) this._pretendLink();
    const complete = await waitForGathering(this.pc, timeoutMs);
    if (!complete) this.log?.warn('ICE gathering did not finish in time; sending the candidates found so far');
    this.offerSdp = this._offered();
    this._holdEarlyDtls();
    this.onOffer?.(this.offerSdp);
    return this.offerSdp;
  }

  // Tests only: everything this Mac sends goes through the pretend link first.
  _pretendLink() {
    const ice = this.pc.iceTransports?.[0]?.connection;
    if (!ice || typeof ice.send !== 'function') throw new Error('werift changed: no ICE connection to send through');
    const { send } = ice;
    ice.send = netemSend(data => data.go ? data.go() : send(data), this.netem); // (go: a question of ask())
    this.netemStats = ice.send.stats;
    const { back, backDelay } = this.netem;
    if (back || backDelay) {
      const take = ice.onData.execute.bind(ice.onData);
      ice.onData.execute = netemSend(async data => take(data), { ...parseNetem('rate=0'), loss: back, delay: backDelay });
    }
    this.log?.info(`pretend link: ${JSON.stringify(this.netem)}`);
    // Each second it lost anything: how much, and why (its buffer full, a blink, chance), for reading a run's cuts.
    let last = { ...this.netemStats };
    this.netemTimer = setInterval(() => {
      const n = this.netemStats, d = k => n[k] - last[k];
      if (d('dropped') || d('blinked') || d('lost')) {
        this.log?.debug(`pretend link lost ${d('dropped') + d('blinked') + d('lost')} of ${d('sent')}: buffer full ${d('dropped')}, blink ${d('blinked')}, chance ${d('lost')}`);
      }
      last = { ...n };
    }, 1000);
    this.netemTimer.unref?.();
  }

  // `sdp` must be the answer text exactly as it arrived; it is part of the binding.
  async acceptAnswer(sdp) {
    if (this.answerSdp !== null) throw new Error('answer already set');
    this.answerSdp = sdp;
    await this.pc.setRemoteDescription({ type: 'answer', sdp });
  }

  // The browser checks the offer's addresses as soon as it has the offer, and this side answers those checks before
  // the browser's answer has even arrived; so the browser starts the encryption handshake (its DTLS ClientHello)
  // straight away, before this side's ICE is through. werift only listens for DTLS once its own ICE is connected, and
  // dropped that hello: the browser sent it again only after its retransmission timer (about 65 ms here). So DTLS that
  // comes early is held, from the offer on, and given to the DTLS server the moment it exists. Tap to the code screen,
  // a remembered Mac, WebRTC on an M1: 106-118 ms → 73-80 (mac/tests/e2e/latency.bench.mjs, PERCH_BENCH_AGAIN).
  _holdEarlyDtls() {
    const dtls = this.pc.dtlsTransports?.[0], conn = dtls?.iceTransport?.connection;
    if (!dtls?.onStateChange?.subscribe || !conn?.onData?.subscribe || typeof conn.onData.execute !== 'function') return;
    const held = [];
    let replaying = false;
    const hold = conn.onData.subscribe(buf => {
      if (!replaying && !dtls.dtls && isDtlsPacket(buf) && held.length < EARLY_DTLS_MAX) held.push(buf);
    });
    const watch = dtls.onStateChange.subscribe(state => {
      if (state === 'new') return;
      hold.unSubscribe();
      watch.unSubscribe();
      // 'connecting' is announced just before werift makes its DTLS server, in the same turn: replay after that.
      if (state !== 'connecting' || !held.length) return;
      queueMicrotask(() => {
        if (!dtls.dtls) return;
        this.log?.debug(`DTLS: ${held.length} packet(s) that came before ICE was through, handed over`);
        replaying = true;
        try { for (const buf of held) conn.onData.execute(buf); } finally { replaying = false; }
      });
    });
  }

  onConnectionState(fn) {
    const sub = this.pc.connectionStateChange.subscribe(fn);
    return () => sub.unSubscribe();
  }

  // The viewer is back after a silence: what it hasn't confirmed goes out again now, not at the next turn, up to a second
  // away, as everything after it waits for that.
  nudge() {
    const c = this.pc.iceTransports?.[0]?.connection, s = this.pc.sctpTransport?.sctp;
    // (Its message came signed and over this very path, which is as good as an answer to "are you there".)
    if (c?.consentFresh === false && c.nominated && (c.state === 'connected' || c.state === 'completed')) c.queryConsent();
    if (s?.timer3Handle) { clearTimeout(s.timer3Handle); s.timer3Expired(); }
  }

  // Asks the browser whether it is there, once, on the path in use; `answered` is called when it says so, which it does by
  // itself, whatever its page is busy with. (The same question werift asks every 5 s, so nothing new to a browser.)
  ask(answered) {
    const c = this.pc.iceTransports?.[0]?.connection, pair = c?.nominated;
    if (!pair || !c.remotePassword || (c.state !== 'connected' && c.state !== 'completed')) return;
    const { localUsername, remoteUsername, iceControlling } = c;
    let { protocol } = pair;
    if (this.netem) {
      const real = protocol;
      protocol = Object.create(real, { sendStun: { value: async (m, addr) => c.send({ length: m.bytes.length, go: () => real.sendStun(m, addr) }) } });
    }
    const request = c.buildRequest({ nominate: false, localUsername, remoteUsername, iceControlling, localCandidate: pair.localCandidate });
    protocol.request(request, pair.remoteAddr, Buffer.from(c.remotePassword, 'utf8'), { retransmissions: 0, responseTimeout: ASK_WAIT_MS })
      .then(() => { if (!this.closed) answered(); }, () => {});
  }

  // How long a viewer that answers nothing is waited for, beyond werift's 30 s (0: not at all).
  set waitMs(ms) {
    const c = this.pc.iceTransports?.[0]?.connection;
    if (c) c.__waitMs = () => ms;
  }

  // A new path for this same connection (an ICE restart): the offer, then the viewer's answer to it. offerSdp and answerSdp
  // stay the first ones, which the sign-in was bound to.
  async renewOffer({ timeoutMs = GATHER_TIMEOUT_MS } = {}) {
    await this.pc.setLocalDescription(await this.pc.createOffer({ iceRestart: true }));
    await waitForGathering(this.pc, timeoutMs);
    return this._offered();
  }

  _offered() { return offerSpares(this.pc.localDescription.sdp, this.videoSender.ssrc, this.spareSsrc); }

  // Resolves once the new path carries. (werift's own connect() does nothing while DTLS is up, so after a restart no path was
  // ever chosen and nothing sent from here left; December 2026.)
  async renewAnswer(sdp) {
    await this.pc.setRemoteDescription({ type: 'answer', sdp });
    const ice = this.pc.iceTransports?.[0];
    if (ice?.state === 'new' || ice?.state === 'completed' && !ice.connection.nominated) await ice.start();
  }

  // Fingerprints and state of the DTLS transport, for logs and tests. The binding itself uses the SDP texts, which
  // carry these same fingerprints; werift fails the connection if the certificate doesn't match the answer's.
  dtlsInfo() {
    const t = this.pc.dtlsTransports?.[0];
    if (!t) return null;
    const fp = list => (list ?? []).map(f => `${f.algorithm} ${f.value}`);
    return {
      state: t.state,
      role: t.role,
      local: fp(t.localParameters?.fingerprints),
      remote: fp(t.remoteParameters?.fingerprints),
    };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.netemTimer);
    try { await this.pc.close(); } catch {}
  }
}
