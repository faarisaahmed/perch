// One connection to a Mac, from "hello" on the public message services to a signed-in WebRTC session.
//
// 1. Rendezvous (docs/PROTOCOL.md, "Rendezvous"): listen on our own reply topic, say hello on the Mac's topic, wait for
//    its offer (or a refusal).
// 2. WebRTC: answer the offer once ICE gathering finishes (or after 3 s), send the complete answer back.
// 3. The Mac opens the control channel and says hi with a fresh nonce; both sides compute `bind` from the nonce and the
//    two SDP texts *exactly as sent and received* (shared/bind.js). Every sign-in proof is made over it.
//
// After that, control messages are handed out with next(types): the sign-in steps in ui/signin.js read them one at a
// time, and once signed in everything goes to onmessage for the viewer.
//
// When the Mac's owner set up a Worker relay (docs/PROTOCOL.md, "Worker relay") the offer also carries a relay offer.
// On a network that blocks WebRTC (no public address found for this browser), or when asked to (`transport: 'relay'`),
// step 2 answers that instead: the same channels, then run over an encrypted WebSocket through the owner's Worker,
// and the binding is made over the relay offer and answer texts. Video and sound arrive as whole frames and are
// turned into a MediaStream (ui/relaymedia.js), so the viewer can't tell the difference.
import { renewProof, renewProofFits } from '../shared/renew.js';
import { cleanIceServers, hasRelay } from '../shared/relay.js';
import { readOffer, makeAnswer, newEcdh, sessionKeys, roomUrl, Channel as RelayCipher, T as RELAY_T, readVideo, readAudio,
  fromUtf8, ackPayload } from '../shared/wsrelay.js';
import { RelayMedia, relayMediaSupported, highProfileSupported, hevcSupported } from './relaymedia.js';
import { warmRtc } from './rtcwarm.js';
import { offerMatchesPin } from './quick.js';
import { sameNetwork } from './nearby.js';
import { noReplyYet, silentSoFar, NO_REPLY_MS, NO_REPLY_AGAIN_MS, SILENT_MS, SILENT_ALONE_MS,
  QUIET_MS, QUIET_AGAIN_MS, HANDOVER_MS, HANDOVER_AGAIN_MS, Silence, SILENCE_TICK_MS } from './deadpath.js';
import { candidatesOf, familyFits, familyOf, reachableFamilies, selectedRoute } from '../shared/route.js';
import {
  Rendezvous, hostTopic, nameTopic, guestTopic, replyTopic, hostEnvelopeKey, nameEnvelopeKey, guestEnvelopeKey,
} from '../shared/rendezvous.js';
import { bindingHash } from '../shared/bind.js';
import { toB64url, fromB64url, randomBytes } from '../shared/bytes.js';
import { PROTO, MIN_PEER_PROTO, CONTROL_CHANNEL, INPUT_CHANNEL, POINTER_CHANNEL } from '../shared/proto.js';

// A signed-in connection whose path died gets a new one instead of a new sign-in (shared/renew.js): asked for this long after
// the browser first says "disconnected" (it often comes back by itself), or when nothing at all comes in (_watchSilence).
export const RENEW_AFTER_MS = 3000;
export const RENEW_FOR_MS = 60_000; // with no network; the computer waits longer (session.mjs RENEW_WITHIN_MS)
const RENEW_STEP_MS = 4000; // for a message service, or the computer's side, which come in well under a second when they are there
const TRICKLE_BYTES = 1500; // in 0.2 s: less than this doesn't say that a fading path is back (_revival)
const STEADY_MS = 6000, STEADY_GAP_MS = 3000; // ... and the computer's own words all along for this long do (its status and its pongs: each every 2 s)
const RENEW_GATHER_MS = 1000;
const SAID_AGAIN = new Set(['away', 'view', 'quality', 'display', 'window', 'levels', 'hide', 'clip-sync', 'mic']); // (_noteSaid)
export const OFFER_TIMEOUT_MS = 15000; // the Mac answers a hello in well under a second when it is there
const HELLO_AGAIN_MS = 3000;
const NETWORK_PATIENCE_MS = 4000;      // no service reached at all: the phone's network may only be coming up
const GATHER_MAX_MS = 3000;            // send the answer after this even if ICE gathering hasn't finished
// ...but no sooner than this when no public address has turned up and the Mac has a Worker relay to fall back on. Where
// STUN gets through it answers in 15–55 ms; where a network blocks it (school and office networks) the browser keeps
// asking for 10 s and more, and the answer waited all of GATHER_MAX_MS before going by the relay anyway (host.log:
// three and a half seconds from offer to answer on every such sign-in, December 2026).
const NO_PUBLIC_ADDRESS_MS = 1000;
// Where the last sign-in from this browser found the network blocking direct connections (most often the same school
// or office network again), only this long: where STUN gets through, its answer comes in 15–55 ms. On such a network
// every sign-in waited the whole NO_PUBLIC_ADDRESS_MS before going by the relay (host.log, December 2026).
const NO_PUBLIC_ADDRESS_AGAIN_MS = 200;
// A public address that turns up after the answer went by the relay anyway: the network wasn't blocked, only slow,
// and the next sign-in waits for it as usual. Listened for this long.
const LATE_ADDRESS_MS = 3000;
const GATHER_RELAY_MAX_MS = 6000;      // ...longer when the Mac sent a relay: reaching it over port 443 can be slow
// Gathering "complete" waits for the slowest server's answer, but the answer only needs a way in from the internet:
// sent this long after the first one turns up (a relay address when the Mac sent a relay, else this device's public
// address). Measured: public addresses in 15–55 ms, "complete" at 120–140 ms, and all of 3 s where a server is slow.
const GATHER_ENOUGH_GRACE_MS = 50;
// ...and only this long on the Mac's own network (nearby.js), once this device's own addresses have begun to come:
// they come together, and a public one, which may still be on its way, isn't needed there.
const NEAR_GRACE_MS = 10;
const HI_TIMEOUT_MS = 20000;           // from answer sent to the Mac's hi on the control channel
// Gone direct on the Mac's own network with no public address (nearby.js): there the hi comes in well under a second,
// so after this the relay is tried instead, not after HI_TIMEOUT_MS (a guest Wi-Fi that keeps devices apart).
const NEAR_HI_TIMEOUT_MS = 5000;
// How long the answer may wait for this browser's public address from the relay (asked for at the start of the
// sign-in, so it is almost always there already).
const NEAR_WAIT_MS = 400;
const LOST_AFTER_MS = 8000;            // "disconnected" this long counts as lost
const POINTER_BACKLOG = 64 * 1024;     // drop pointer moves while this much is still waiting to go out
const AGAIN_AFTER_MS = 10; // a key or click once more: not in the packet that may just have been lost
const COPY_MOST = 8 * 1024; // a step of signing in longer than this goes once

// Every way a connection can fail, with a `kind` that ui/messages.js turns into words.
//   brokers, timeout, refuse {reason, retryAfter}, old-mac, webrtc, lost, bye {reason}, denied {reason, retryAfter,
//   final}, cancelled, protocol, plus sign-in kinds from ui/signin.js.
export class PerchError extends Error {
  constructor(kind, info = {}) {
    super(info.message || kind);
    this.name = 'PerchError';
    this.kind = kind;
    Object.assign(this, info);
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// An answer with no public (server-reflexive) or relay candidate, though STUN servers were asked: UDP is blocked, so a
// direct connection can't work from here.
// How many addresses of each kind an SDP offers (host: this device's own; srflx: as a STUN server saw it; relay: a
// TURN server's), for the Mac's log when the viewer goes by the relay Worker instead.
export function candidateCounts(sdp) {
  const out = { host: 0, srflx: 0, relay: 0 };
  for (const m of String(sdp ?? '').matchAll(/ typ (host|srflx|relay)\b/g)) out[m[1]]++;
  return out;
}

export function looksBlocked(answerSdp, iceServers) {
  if (!iceServers?.length || typeof answerSdp !== 'string') return false;
  return !/ typ (srflx|relay)\b/.test(answerSdp);
}

// The answer has public (or relay) addresses, but none in a family (IPv4, IPv6) the Mac's offer can be reached in:
// for example an iPhone on mobile data whose public IPv6 address came first, with the Mac on IPv4 only
// (shared/route.js). A direct connection can't work, so the relay goes at once rather than after NO_REPLY_MS of silence.
export function noFittingAddress(answerSdp, offerSdp) {
  const families = reachableFamilies(offerSdp);
  const open = candidatesOf(answerSdp).filter(c => c.type === 'srflx' || c.type === 'relay');
  return !!families && open.length > 0 && !open.some(c => familyFits(c.family, families));
}

// An RTCIceCandidate's family ('4', '6', or null): from its candidate line, or its address field.
function familyOfCandidate(c) {
  return candidatesOf(c?.candidate)[0]?.family ?? familyOf(c?.address) ?? null;
}

const RELAY_PING_MS = 25000;
const RELAY_ACK_GAP_MS = 200; // acks a few times a second: each is a message the relay's daily allowance counts
const RELAY_PEER_TIMEOUT_MS = 20000;

// What the viewer code expects of an RTCDataChannel (readyState, bufferedAmount, send, close, onmessage, onclose),
// carried over the Worker relay.
class RelayDataChannel {
  constructor(conn, label, type) {
    this.conn = conn;
    this.label = label;
    this.type = type;
    this.readyState = 'connecting';
    this.onmessage = null;
    this.onclose = null;
  }
  get bufferedAmount() { return (this.conn.relaySocket?.bufferedAmount ?? 0) + (this.conn.relayCipher?.queued ?? 0); }
  send(text) {
    if (this.readyState !== 'open') throw new Error('channel not open');
    this.conn.relayCipher.send(this.type, text);
  }
  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
  }
}

export class Connection {
  // pin: the Mac's certificate pin (16 bytes), when known; certificate: an RTCCertificate to use (one-tap sign-in).
  // transport: 'auto' (WebRTC, or the Worker relay when this network blocks WebRTC) or 'relay' (always the relay, when
  // the Mac has one). allowLocalRelay: accept a loopback relay address (tests on this computer only).
  constructor({ route, hostId, sigKey, macName, pairId, guestId = null, guestSecret = null, label, brokers, iceServers, pin = null,
    certificate = null, log = () => {}, onStage = () => {}, PeerConnection = globalThis.RTCPeerConnection,
    transport = 'auto', allowLocalRelay = false, WebSocketImpl = globalThis.WebSocket, early = null,
    blockedBefore = false, onNetwork = () => {}, deadBefore = false, onDirect = () => {}, rendezvous = null, publicAddress = null,
    makeSpare = null, isSpare = false }) {
    // early: {hello(), offer(first)} for a sign-in that starts at the meeting point (signin.js backupEarly): more for the
    // hello, and a look at the offer before connecting that may throw (a wrong password), which cancels with the Mac.
    Object.assign(this, { route, hostId, sigKey, macName, pairId, guestId, guestSecret, label, brokers, iceServers, pin, certificate,
      log, onStage, PeerConnection, transport, allowLocalRelay, WebSocketImpl, early, blockedBefore, onNetwork, deadBefore, onDirect, rendezvous, publicAddress, makeSpare, isSpare });
    // makeSpare: makes the same sign-in's connection by the relay, for a direct attempt that hears nothing (_raceRelay);
    // isSpare: this is that one.
    this.spare = null;
    this.gotHi = false;
    // rendezvous: broker connections already made for this sign-in (ui/warm.js), to use instead of connecting now.
    // blockedBefore: the last sign-in found this network blocking direct connections; onNetwork(blocked) is told what
    // this one found, for the next. publicAddress: a promise of this browser's public address, as the Mac's relay
    // sees it (nearby.js), or null. deadBefore: the last direct attempt from here heard nothing back, so this one gets
    // NO_REPLY_AGAIN_MS, not NO_REPLY_MS; onDirect(dead) is told how this one went (a silent one, or one that worked).
    this.sid = toB64url(randomBytes(16));
    this.rdv = null;
    this.pc = null;
    this.via = 'webrtc';       // or 'relay' once the Worker relay was chosen
    this.relayOffer = null;    // the Mac's Worker relay offer text, when it has a relay
    this.relaySocket = null;
    this.media = null;         // RelayMedia, over the relay
    this.channels = {};
    this.stream = null;
    this.offerSdp = null;
    this.nearIp = null;        // this browser's public address, once the relay has said (publicAddress)
    this.answerSdp = null;
    this.bind = null;
    this.hi = null;
    this.live = false;       // signed in: messages go to onmessage
    this.closed = false;
    this.mailbox = [];       // control messages nobody has asked for yet
    this.waiters = [];       // {types, resolve, reject, timer}
    this.onmessage = () => {};
    this.onstream = () => {};
    this.onmicended = () => {}; // the microphone stopped by itself (unplugged, permission taken away)
    this.audioLine = null;
    this.micTrack = null;
    this.micSource = null;      // tests: a function giving a MediaStream to use instead of the real microphone
    this.onclose = () => {};   // (PerchError) once, when the connection ends for any reason but close()
    this.onlink = () => {};    // ('connected' | 'disconnected')
    let rejectFailed;
    this.failed = new Promise((_, reject) => { rejectFailed = reject; });
    this.failed.catch(() => {});
    this._rejectFailed = rejectFailed;
    this._lostTimer = null;
    this._heardAt = 0;
  }

  // Runs steps 1–3. Resolves to the Mac's hi message, with this.bind ready.
  open() {
    this._opening ??= this._open();
    return this._opening;
  }

  async _open() {
    const { route } = this;
    this.onStage('finding');
    const topic = route === 'backup' ? await nameTopic(this.macName) : route === 'guest' ? await guestTopic(this.guestId)
      : await hostTopic(this.hostId);
    const key = route === 'backup' ? await nameEnvelopeKey(this.macName) : route === 'guest' ? await guestEnvelopeKey(this.guestSecret)
      : await hostEnvelopeKey(this.sigKey);
    this._check();
    this._meeting = { topic, key };
    this.rdv = this.rendezvous ?? new Rendezvous({ brokers: this.brokers, log: this.log });
    this.rendezvous = null;
    try {
      await this.rdv.start(10000, { patienceMs: NETWORK_PATIENCE_MS });
    } catch {
      throw this._fail(new PerchError('brokers'));
    }
    this._check();
    this._check();

    let gotReply;
    const reply = new Promise(resolve => { gotReply = resolve; });
    // (Not waited for: a broker takes what one connection says in order, so it listens before it passes the hello on. Waiting
    // for each to say so cost every sign-in the slowest one's round trip, and eight seconds with one that had gone quiet.)
    const { rdv } = this, asked = Date.now();
    rdv.listen(replyTopic(topic, this.sid), key, msg => {
      if (msg.sid !== this.sid || (msg.t !== 'offer' && msg.t !== 'refuse')) return;
      // With a pin, only the Mac holding that certificate counts: anyone else who can seal messages for this topic
      // (an old pairing link, a removed device) is ignored, and we keep waiting for the real Mac.
      if (this.pin && msg.t === 'offer' && !offerMatchesPin(msg.sdp, this.pin)) {
        this.log('ignored an offer that is not from this Mac (certificate pin mismatch)');
        return;
      }
      gotReply(msg);
    }).catch(() => {});
    // A hello only reaches the Mac through services both sides are connected to: it goes now through those already
    // connected, and to the slower ones as they connect, until the Mac answers (waiting for all of them first cost
    // two and a half seconds whenever one never answered).
    if (relayMediaSupported()) highProfileSupported(), hevcSupported(); // asked now, so that an answer by the relay needn't wait for it
    const hello = {
      t: 'hello', sid: this.sid, pv: PROTO, route, label: this.label,
      ...(this.pairId ? { pairId: toB64url(this.pairId) } : {}),
      ...(this.early?.hello?.() ?? {}),
      // The relay is the likely way (asked for, or this network was found blocked last time): the computer may open
      // its side of the relay room while it makes the offer, rather than after the answer.
      ...(this.transport === 'relay' || this.blockedBefore ? { relay: 1 } : {}),
    };
    await rdv.send(topic, key, hello, { lateMs: OFFER_TIMEOUT_MS }).catch(() => {}); // (none connected just now: as soon as one is)
    this._check();
    // A spare let go before its answer says so too (_shutdown), so the Mac doesn't keep a place for it.
    if (this.isSpare) this._answeredOn = { topic, key };
    // While the offer is on its way: WebRTC's own start (ui/rtcwarm.js).
    if (this.transport !== 'relay') warmRtc({ PC: this.PeerConnection });
    // With the message services this page used, so the message can say whether the network looks like the problem.
    // No answer: said again, in case it went into connections that were dead already (a phone that has just left its Wi-Fi), or
    // while the Mac was waking up. It knows the same hello by its sid, and sends the same offer again.
    const again = setInterval(() => rdv.sendAgain(topic, key, hello, { since: asked, lateMs: OFFER_TIMEOUT_MS }).catch(() => {}), HELLO_AGAIN_MS);
    const first = await this._race(reply, OFFER_TIMEOUT_MS, () => new PerchError('timeout', { brokers: this.rdv.status() }))
      .finally(() => clearInterval(again));
    this.rdv.forgetLate(topic);
    if (first.t === 'refuse') {
      throw this._fail(new PerchError('refuse', { reason: first.reason, retryAfter: first.retryAfter, hv: first.hv }));
    }
    if (!(Number(first.pv) >= MIN_PEER_PROTO) || typeof first.sdp !== 'string') throw this._fail(new PerchError('old-mac'));
    this.hv = first.hv;
    this.caps = Array.isArray(first.caps) ? first.caps.filter(c => typeof c === 'string') : [];
    this.offerSdp = first.sdp;
    // The Mac's own relay (if its owner set one up), for networks that block direct connections.
    this.relayServers = cleanIceServers(first.iceServers);
    this.relayOffer = typeof first.ws === 'string' && relayMediaSupported() ? first.ws : null;
    this.noRelay = typeof first.ws !== 'string'; // it has none set up: for the message, should a direct connection fail
    if (this.relayOffer && (this.transport === 'relay' || this.blockedBefore)) this._preopenRelay();
    // A sign-in started at the meeting point (the backup password) has its slow step here: finishing the password
    // check, about 140 ms on a recent Mac and several times that on a school Chromebook. It runs while this device's
    // addresses are being gathered, which is waiting on the network, rather than before it (_answer).
    const early = this.early ? async () => {
      try {
        await this.early.offer(first);
      } catch (e) {
        // Wrong (the password): say so to the Mac, which frees the place this sign-in held, and stop before connecting.
        await this.rdv.send(topic, key, { t: 'cancel', sid: this.sid, reason: e?.kind ?? 'cancelled' }).catch(() => {});
        throw this._fail(e instanceof PerchError ? e : new PerchError('unexpected', { message: e?.message }));
      }
    } : null;

    this.onStage('connecting');
    if (this.relayOffer && this.transport === 'relay') {
      this.relayWhy = { reason: this.isSpare ? 'silent' : 'asked' };
      await early?.();
      await this._answerRelay();
    } else {
      await this._answer({ whileGathering: early });
      if (this.relayOffer && this.transport === 'auto' && looksBlocked(this.answerSdp, this.iceServers) && !(await this._nearby())) {
        // Not even a STUN server answered: this network blocks what WebRTC needs. Don't wait for it to fail.
        this.log('this network seems to block direct connections: using the Mac’s Worker relay');
        this.relayWhy = { reason: 'blocked', cands: candidateCounts(this.answerSdp) };
        this.onNetwork(true);
        this._dropPeerConnection({ listen: true });
        await this._answerRelay();
      } else if (this.relayOffer && this.transport === 'auto' && noFittingAddress(this.answerSdp, this.offerSdp) && !(await this._nearby())) {
        // STUN got through, but only in a family the Mac has none of: not a blocked network, so the next sign-in
        // waits for addresses as usual.
        this.log('no public address of a kind the Mac can reach (IPv4 or IPv6): using the Mac’s Worker relay');
        this.relayWhy = { reason: 'unmatched', cands: candidateCounts(this.answerSdp) };
        this._dropPeerConnection();
        await this._answerRelay();
      } else if (/ typ srflx\b/.test(this.answerSdp)) {
        this.onNetwork(false);
      }
    }
    // view: 1 says this page reports its screen size the moment it is signed in, so the first picture may wait for it.
    // high: 1: this browser takes H.264's High profile over the relay too (over WebRTC the two agree on it themselves).
    // hevc: 1: and HEVC, which WebRTC can't have.
    const [high, hevc] = this.via === 'relay' ? await Promise.all([highProfileSupported(), hevcSupported()]) : [];
    // fin: the backup password was right, known since the offer (signin.js backupEarly). Said now, as no connection may come of it:
    // the Mac counts every try until then, and a few that never connected locked out the right password.
    const fin = this.early?.fin?.finishLoginRequest, proven = fin ? { fin } : {};
    await this.rdv.send(topic, key, this.via === 'relay' ? { t: 'answer', ...proven, sid: this.sid, ws: this.answerSdp, view: 1, av: 1, ...(high ? { high: 1 } : {}), ...(hevc ? { hevc: 1 } : {}), ...(this.relayWhy ? { why: this.relayWhy } : {}) }
      : { t: 'answer', ...proven, sid: this.sid, sdp: this.answerSdp, view: 1 });
    this._answeredOn = { topic, key };
    this._answeredAt = Date.now();
    if (this.via === 'relay') this._openRelaySocket();
    else this._closeEarlyRelay();

    this.onStage('checking');
    if (this.via !== 'relay' && this.relayOffer && this.transport === 'auto') {
      this._watchForReply();
      this._raceRelay();
    } else if (this.via !== 'relay') this._watchAlone();
    const hi = await this._awaitHi();
    this.gotHi = true;
    this.takeSpare()?.close(); // direct it is
    // A direct connection over the internet worked: the next attempt from here gets the usual wait again. One on the
    // Mac's own network says nothing about the next one away from it.
    if (this.via !== 'relay' && !this.near) {
      this.pc?.getStats().then(r => { if (selectedRoute(r) !== 'lan') this.onDirect(false); }, () => {});
    }
    // The rendezvous has done its job; don't keep three WebSockets open for the whole session.
    this.rdv.close();
    this.rdv = null;
    if (typeof hi.nonce !== 'string') throw this._fail(new PerchError('protocol', { message: 'hi without nonce' }));
    let nonce;
    try { nonce = fromB64url(hi.nonce); } catch { throw this._fail(new PerchError('protocol', { message: 'bad nonce' })); }
    this.bind = await bindingHash(nonce, this.offerSdp, this.answerSdp);
    this.hi = hi;
    return hi;
  }

  // The next control message whose type is in `types`. Rejects if the connection ends first, or after `timeoutMs`.
  next(types, timeoutMs = 30000, timeoutKind = 'lost') {
    if (this.closed) return Promise.reject(this._closedError || new PerchError('cancelled'));
    const i = this.mailbox.findIndex(m => types.includes(m.t));
    if (i >= 0) return Promise.resolve(this.mailbox.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = { types, resolve, reject, timer: null };
      if (timeoutMs) {
        w.timer = setTimeout(() => {
          this.waiters = this.waiters.filter(x => x !== w);
          reject(this._fail(new PerchError(timeoutKind)));
        }, timeoutMs);
      }
      this.waiters.push(w);
    });
  }

  // Waits for something the user does (a tap, a code), but gives up if the connection ends meanwhile.
  guard(promise) {
    return Promise.race([promise, this.failed]);
  }

  // Signed in: from now on every control message goes to onmessage.
  goLive() {
    this.live = true;
    if (this.canRenew()) { this.send({ t: 'renews' }); this._watchSilence(); }
    for (const m of this.mailbox.splice(0)) this._dispatch(m);
  }

  // The steps of signing in go twice, as keys and clicks do (sendInput): a lost one took the browser 0.6-1.4 s to send again.
  send(msg) {
    const ch = this.channels[POINTER_CHANNEL];
    if (this.live || !this.pc || !this.caps?.includes('twice') || ch?.readyState !== 'open') { this._sendOn(CONTROL_CHANNEL, msg); return; }
    const numbered = { cq: this.steps = (this.steps ?? 0) + 1, ...msg };
    this._sendOn(CONTROL_CHANNEL, numbered);
    const text = JSON.stringify(numbered);
    if (text.length < COPY_MOST) setTimeout(() => { if (ch.readyState === 'open') ch.send(text); }, AGAIN_AFTER_MS);
  }
  // Which connection carries the messages: another number once what was on its way may be lost, null while there is none. (Without the
  // relay nothing is lost: the browser sends it again on the new path.)
  path() { return this.via !== 'relay' ? 0 : this._renewing ? null : this._rooms ?? 0; }
  // Twice, where the Mac knows that: the second a moment later on the channel that doesn't wait for a lost packet. Whichever
  // comes first counts (Session._numbered in its host).
  sendInput(msg) {
    const ch = this.channels[POINTER_CHANNEL];
    if (!this.pc || !this.caps?.includes('twice') || ch?.readyState !== 'open') { this._sendOn(INPUT_CHANNEL, msg); return; }
    const numbered = { ...msg, q: this.inputs = (this.inputs ?? 0) + 1 };
    this._sendOn(INPUT_CHANNEL, numbered);
    setTimeout(() => { if (ch.readyState === 'open' && ch.bufferedAmount < POINTER_BACKLOG) ch.send(JSON.stringify(numbered)); }, AGAIN_AFTER_MS);
  }

  // Pointer moves go on the unordered channel; if it is backed up, newer moves will replace this one anyway.
  sendPointer(msg) {
    const ch = this.channels[POINTER_CHANNEL];
    for (const b of [0, 1, 2]) { const m = this._pressed?.get(`b${b}`); if (m) this._pressed.set(`b${b}`, { ...m, x: msg.x, y: msg.y }); } // (let go where it is by then)
    if (ch && ch.readyState === 'open') {
      if (ch.bufferedAmount < POINTER_BACKLOG) ch.send(JSON.stringify(msg));
    } else {
      this.sendInput(msg);
    }
  }

  async getStats() { return this.pc ? this.pc.getStats() : (this.media?.statsReport() ?? new Map()); }

  // Ends the connection from this side. With bye, tells the Mac first so it can tidy up straight away.
  // --- the viewer's microphone, played on the Mac ---

  get canMic() { return !!this.audioLine && !!navigator.mediaDevices?.getUserMedia && !!this.caps?.includes('mic'); }

  // Asks the browser for the microphone and starts sending it. Throws what getUserMedia throws (NotAllowedError
  // when the viewer or the browser says no).
  async startMic() {
    if (!this.canMic) throw new Error('This connection has no microphone line.');
    if (this.micTrack) return;
    const stream = await (this.micSource ?? (() => navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false,
    })))();
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error('The browser gave no microphone.');
    try {
      await this.audioLine.sender.replaceTrack(track);
    } catch (e) {
      track.stop();
      throw e;
    }
    this.micTrack = track;
    // Unplugged, or the permission was taken away mid-call.
    track.onended = () => { if (this.micTrack === track) { this.stopMic(); try { this.onmicended(); } catch {} } };
  }

  stopMic() {
    const track = this.micTrack;
    this.micTrack = null;
    if (!track) return;
    track.onended = null;
    try { this.audioLine?.sender.replaceTrack(null)?.catch?.(() => {}); } catch {}
    try { track.stop(); } catch {}
  }

  async close({ bye = true } = {}) {
    if (this.closed) return;
    const ctl = this.channels[CONTROL_CHANNEL];
    if (bye && ctl?.readyState === 'open') {
      try { ctl.send(JSON.stringify({ t: 'bye' })); } catch {}
      // Give the message a moment to leave before the connection goes away under it.
      for (let i = 0; i < 10 && ctl.bufferedAmount > 0; i++) await sleep(20);
      await sleep(50);
    }
    this._shutdown(new PerchError('cancelled'));
  }

  // --- internals ---

  async _answer({ whileGathering = null } = {}) {
    let pc;
    try {
      pc = this.pc = new this.PeerConnection({
        iceServers: [...this.iceServers, ...(this.relayServers ?? [])],
        ...(this.certificate ? { certificates: [this.certificate] } : {}),
      });
    } catch (e) {
      throw this._fail(new PerchError('webrtc', { message: e.message }));
    }
    pc.ontrack = ev => {
      // A remote desktop wants the newest picture now, not a smooth one a little later: ask the browser to keep
      // almost nothing buffered (it otherwise holds back up to a few hundred milliseconds of video).
      try {
        if ('jitterBufferTarget' in ev.receiver) ev.receiver.jitterBufferTarget = ev.track.kind === 'audio' ? 40 : 0;
        else if ('playoutDelayHint' in ev.receiver) ev.receiver.playoutDelayHint = ev.track.kind === 'audio' ? 0.04 : 0;
      } catch { /* a browser that refuses just keeps its default */ }
      if (!this.stream) this.stream = new MediaStream();
      if (!this.stream.getTracks().includes(ev.track)) this.stream.addTrack(ev.track);
      try { this.onstream(this.stream, ev.track); } catch (e) { this.log(e); }
    };
    pc.ondatachannel = ev => this._adoptChannel(ev.channel);
    pc.onconnectionstatechange = () => this._linkState(pc.connectionState);
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: this.offerSdp });
      // Be ready to send a microphone back on the sound line. Nothing is sent until the viewer turns it on
      // (startMic); with a Mac that only sends sound, the answer simply stays receive-only.
      try {
        this.audioLine = pc.getTransceivers().find(t => t.receiver?.track?.kind === 'audio') ?? null;
        if (this.audioLine) this.audioLine.direction = 'sendrecv';
      } catch { this.audioLine = null; }
      await pc.setLocalDescription(await pc.createAnswer());
    } catch (e) {
      throw this._fail(new PerchError('webrtc', { message: e.message }));
    }
    this._check();
    // No trickle ICE: the answer has to carry every candidate, so wait for gathering (but never too long).
    let gathered = null;
    if (pc.iceGatheringState !== 'complete') {
      const relayed = hasRelay(this.relayServers);
      gathered = new Promise(resolve => {
        let grace = null;
        const done = () => { clearTimeout(t); clearTimeout(grace); clearTimeout(guess); resolve(); };
        const t = setTimeout(done, relayed ? GATHER_RELAY_MAX_MS : GATHER_MAX_MS);
        const fallback = this.relayOffer && this.transport === 'auto' && this.iceServers?.length;
        const guess = !relayed && fallback ? setTimeout(() => { if (grace === null) done(); },
          this.blockedBefore ? NO_PUBLIC_ADDRESS_AGAIN_MS : NO_PUBLIC_ADDRESS_MS) : null;
        pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') done(); });
        // On the Mac's own network (nearby.js) this device's own addresses are all a direct connection needs: no
        // waiting for a public one (an iPhone's STUN answer can take a second and more, host.log December 2026).
        let local = false, near = false;
        const families = reachableFamilies(this.offerSdp);
        const home = () => {
          if (near || !local || !sameNetwork(this.nearIp, this.offerSdp)) return;
          near = true;
          clearTimeout(grace); // a public address came first: no need to wait on for its sake
          grace = setTimeout(done, NEAR_GRACE_MS);
        };
        if (this.publicAddress) Promise.resolve(this.publicAddress).then(ip => { this.nearIp = ip; home(); }, () => {});
        pc.addEventListener('icecandidate', ev => {
          const type = ev.candidate?.type ?? /typ (\w+)/.exec(ev.candidate?.candidate ?? '')?.[1];
          // Only an address the Mac can reach is enough: a public IPv6 one, where the Mac has only IPv4, isn't.
          const family = familyOfCandidate(ev.candidate);
          if (grace === null && type === (relayed ? 'relay' : 'srflx') && familyFits(family, families)) grace = setTimeout(done, GATHER_ENOUGH_GRACE_MS);
          if (type === 'host') { local = true; home(); }
        });
      });
    }
    if (whileGathering) {
      try { await whileGathering(); } catch (e) { this._dropPeerConnection(); throw e; }
    }
    await gathered;
    this._check();
    this.answerSdp = pc.localDescription.sdp;
  }

  // No public address turned up, but this browser is on the Mac's own network (its public address, as the relay
  // saw it, is the Mac's): a direct connection needs none there, so don't go by the relay.
  async _nearby() {
    if (!this.publicAddress) return false;
    const ip = await Promise.race([this.publicAddress, new Promise(r => setTimeout(r, NEAR_WAIT_MS, null))]).catch(() => null);
    this._check();
    if (!sameNetwork(ip, this.offerSdp)) return false;
    this.near = true;
    this.log('no public address turned up, but this is the Mac’s own network: connecting directly');
    return true;
  }

  // --- the Worker relay ---

  // Answers the Mac's relay offer: checks it (with a pin, it must be signed by the pinned Mac), makes this side's key
  // and the session keys, and readies the channels. The answer text becomes answerSdp: the binding is made over the
  // relay texts, exactly as sent and received.
  async _answerRelay() {
    let keys;
    try {
      const side = await this._relaySide(this.relayOffer);
      this.answerSdp = side.answer;
      this.relayUrl = side.url;
      keys = side.keys;
    } catch (e) {
      throw this._fail(new PerchError('webrtc', { message: `relay: ${e.message}` }));
    }
    this._check();
    this.via = 'relay';
    this.offerSdp = this.relayOffer;
    // One-tap sign-in is tied to a WebRTC certificate, and the relay has no microphone line: neither is offered here.
    this.caps = (this.caps ?? []).filter(c => c !== 'quick' && c !== 'mic');
    this.media = new RelayMedia({ log: this.log, onKeyframeNeeded: () => { if (this.live) this.send({ t: 'keyframe' }); },
      onNoHevc: () => { if (!this.live) return false; this.send({ t: 'no-hevc' }); } });
    this.stream = this.media.stream;
    const byType = {};
    for (const [label, type] of [[CONTROL_CHANNEL, RELAY_T.CONTROL], [INPUT_CHANNEL, RELAY_T.INPUT], [POINTER_CHANNEL, RELAY_T.POINTER]]) {
      const ch = new RelayDataChannel(this, label, type);
      byType[type] = ch;
      this._adoptChannel(ch);
    }
    this._relayByType = byType;
    this._useRelayKeys(keys);
  }

  _useRelayKeys(keys) {
    const byType = this._relayByType;
    const cipher = this.relayCipher = new RelayCipher({
      keys,
      // (Not what was still being encrypted for the room before: the new one's computer can't read it, and would close it.)
      out: bytes => { try { if (this.relayCipher === cipher && this.relaySocket?.readyState === 1) this.relaySocket.send(bytes); } catch {} },
      deliver: (type, payload) => {
        if (type === RELAY_T.VIDEO) {
          const v = readVideo(payload);
          if (v?.audio) this.media.audioPackets(readAudio(v.audio));
          if (v) { this._ack(v.ptsUs, v.keyframe); this.media.video(v); }
          return;
        }
        if (type === RELAY_T.AUDIO) { this.media.audioPackets(readAudio(payload)); return; }
        const ch = byType[type];
        if (ch?.readyState === 'open') ch.onmessage?.({ data: fromUtf8(payload) });
      },
      onError: e => { this.log(`relay: ${e.message}`); this._shutdown(new PerchError(this.live ? 'lost' : 'webrtc')); },
    });
  }

  // Tells the Mac the newest frame that got here, a few times a second (Macs that ask for it: cap 'ack'), so it can
  // see a backlog building in the relay and the network and send less (host wsrelay.mjs, WsMediaSender).
  // The newest frame always gets acked in the end (a moment later, if one was acked just now): a last frame never acked
  // would look to the Mac like a picture falling further and further behind.
  // A whole picture is acked at once: how long it took is what says how fast the link is (host wsrelay.mjs, _tryLink).
  _ack(ptsUs, atOnce = false) {
    if (!this.caps.includes('ack')) return;
    this.ackAt = performance.now(); // when the newest frame came
    this.ackPts = ptsUs;
    if (atOnce) { clearTimeout(this.ackTimer); this.ackTimer = null; this._sendAck(); return; }
    if (this.ackTimer) return;
    const wait = RELAY_ACK_GAP_MS - (performance.now() - (this.lastAck ?? -Infinity));
    if (wait > 0) { this.ackTimer = setTimeout(() => { this.ackTimer = null; this._sendAck(); }, wait); return; }
    this._sendAck();
  }

  _sendAck() {
    if (this.closed || this.ackPts == null) return;
    if (!this.relayPeer) { this.ackPts = null; return; } // (a picture from the old room, opened late: see _leaveRelay)
    this.lastAck = performance.now();
    // (How long the newest frame waited for this ack: not part of the round trip the Mac works out.)
    try { this.relayCipher.send(RELAY_T.ACK, ackPayload(this.ackPts, this.lastAck - this.ackAt)); } catch { /* closing */ }
    this.ackPts = null;
  }

  // The relay room's WebSocket opened as soon as the offer is here, when the relay is the likely way (_preopenRelay
  // below): connecting to it (TLS to Cloudflare, about 100 ms and more on a school network) then happens while
  // addresses are gathered and the password is checked, not after the answer. What arrives waits for
  // _openRelaySocket. If the answer goes by WebRTC after all, it is closed.
  async _preopenRelay() {
    try {
      const offer = await readOffer(this.relayOffer, { sid: this.sid, pin: this.pin, allowLocal: this.allowLocalRelay });
      if (this.closed || this.relaySocket || this.earlyRelay) return;
      const ws = new this.WebSocketImpl(roomUrl(offer.url, offer.room, 'viewer'));
      ws.binaryType = 'arraybuffer';
      const early = this.earlyRelay = { ws, queue: [], closed: false };
      ws.onmessage = ev => early.queue.push(ev);
      ws.onclose = () => { early.closed = true; };
      ws.onerror = () => {};
    } catch { /* opened the usual way, after the answer */ }
  }

  _closeEarlyRelay() {
    const early = this.earlyRelay;
    this.earlyRelay = null;
    if (early) { early.ws.onclose = early.ws.onmessage = null; try { early.ws.close(); } catch {} }
  }

  _openRelaySocket() {
    const early = this.earlyRelay;
    this.earlyRelay = null;
    let ws;
    if (early && !early.closed) {
      ws = this.relaySocket = early.ws;
    } else {
      try {
        ws = this.relaySocket = new this.WebSocketImpl(this.relayUrl);
      } catch (e) {
        throw this._fail(new PerchError('webrtc', { message: `relay: ${e.message}` }));
      }
      ws.binaryType = 'arraybuffer';
    }
    this._relayGiveUp = setTimeout(() => {
      if (!this.relayPeer && !this.live) this._shutdown(new PerchError('webrtc', { message: 'relay: the Mac never arrived' }));
    }, RELAY_PEER_TIMEOUT_MS);
    ws.onmessage = ev => {
      if (typeof ev.data === 'string') {
        if (ev.data === 'pong') this.onpong?.();
        if (ev.data === 'peer' && !this.relayPeer) {
          this.relayPeer = true;
          clearTimeout(this._relayGiveUp);
          for (const ch of Object.values(this.channels)) ch.readyState = 'open';
          this._relayPing = setInterval(() => { try { if (ws.readyState === 1) ws.send('ping'); } catch {} }, RELAY_PING_MS);
          this.onlink('connected');
        }
        return;
      }
      this._relayBytes = (this._relayBytes ?? 0) + ev.data.byteLength;
      this.relayCipher.open(new Uint8Array(ev.data));
    };
    ws.onclose = () => {
      if (this.closed) return;
      for (const ch of Object.values(this.channels)) ch.readyState = 'closed';
      if (this._renewing) { this._roomGone?.(); return; }
      if (this.canRenew()) { this._renew('relay closed'); return; }
      this._shutdown(new PerchError(this.live ? 'lost' : 'webrtc'));
    };
    ws.onerror = () => {}; // onclose follows
    if (ws === early?.ws) for (const ev of early.queue.splice(0)) ws.onmessage(ev);
  }

  // Once a session, for the Mac's log: how far this browser is from the relay room in use, and from one made just now by
  // itself. A room is put near whoever opens it first, which is the Mac: round trips of 31 ms and 105 with the Mac always
  // 20 from its room (host.log, December 2026) didn't say whether the room was badly placed for this browser, or this
  // browser's network is far from everything. Middle of 7, in ms: {leg, near} (near null if it couldn't be made).
  async relayLegs(rounds = 7, gapMs = 150) {
    if (this.via !== 'relay' || this.closed || !this.relaySocket) return null;
    const middle = async (ws, listen) => {
      const took = [];
      for (let i = 0; i < rounds && !this.closed; i++) {
        const from = performance.now();
        const ok = await new Promise(resolve => {
          const t = setTimeout(() => resolve(false), 2000);
          listen(() => { clearTimeout(t); resolve(true); });
          try { if (ws.readyState > 1) throw new Error('closed'); ws.send('ping'); } catch { clearTimeout(t); resolve(false); }
        });
        if (ok) took.push(performance.now() - from);
        await new Promise(r => setTimeout(r, gapMs));
      }
      return took.length * 2 > rounds ? Math.round(took.sort((a, b) => a - b)[took.length >> 1]) : null;
    };
    const leg = await middle(this.relaySocket, f => { this.onpong = f; });
    this.onpong = null;
    let near = null, ws;
    try {
      const room = toB64url(crypto.getRandomValues(new Uint8Array(16)));
      ws = new this.WebSocketImpl(this.relayUrl.replace(/\/v1\/room\/[^/?]+/, `/v1/room/${room}`));
      await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = ws.onclose = reject; setTimeout(reject, 5000); });
      near = await middle(ws, f => { ws.onmessage = ev => { if (ev.data === 'pong') f(); }; });
    } catch { /* not measured */ }
    try { ws?.close(); } catch {}
    return leg === null ? null : { leg, near };
  }

  // The WebRTC answer was made but won't be used (the relay was chosen instead).
  // listen: keep gathering a moment longer, for a public address that was only slow to come (LATE_ADDRESS_MS).
  _dropPeerConnection({ listen = false } = {}) {
    const pc = this.pc;
    this.pc = null;
    if (!pc) return;
    pc.ontrack = pc.ondatachannel = pc.onconnectionstatechange = null;
    this.stream = null;
    this.audioLine = null;
    this.channels = {};
    const close = () => { clearTimeout(timer); try { pc.close(); } catch {} };
    const timer = listen ? setTimeout(close, LATE_ADDRESS_MS) : null;
    if (!listen) return close();
    pc.addEventListener('icecandidate', ev => {
      const type = ev.candidate?.type ?? /typ (\w+)/.exec(ev.candidate?.candidate ?? '')?.[1];
      if (type !== 'srflx' || !familyFits(familyOfCandidate(ev.candidate), reachableFamilies(this.offerSdp))) return;
      this.log('a public address turned up after all: next time, waiting for it as usual');
      this.onNetwork(false);
      close();
    });
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') close(); });
  }

  _adoptChannel(ch) {
    this.channels[ch.label] = ch;
    if (ch.label !== CONTROL_CHANNEL) return;
    ch.onmessage = ev => {
      if (typeof ev.data !== 'string' || ev.data.length > 256 * 1024) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg && typeof msg === 'object' && typeof msg.t === 'string') this._dispatch(msg);
    };
    ch.onclose = () => { if (!this.closed) this._shutdown(new PerchError(this.live ? 'lost' : 'webrtc')); };
  }

  _dispatch(msg) {
    this._heardAt = performance.now();
    if (msg.t === 'renewed') { this._renewed?.(msg.n); return; }
    if (msg.t === 'ready' && typeof msg.renew === 'string') this.renewKey = msg.renew;
    // Sent right behind a picture: sent straight back, it tells the Mac how fast the picture got through.
    if (msg.t === 'echo') { this.send(msg); return; }
    const w = this.waiters.find(x => x.types.includes(msg.t));
    if (w) {
      this.waiters = this.waiters.filter(x => x !== w);
      clearTimeout(w.timer);
      w.resolve(msg);
      return;
    }
    if (msg.t === 'bye') {
      this._shutdown(new PerchError('bye', { reason: msg.reason }), msg);
      return;
    }
    if (this.live) {
      try { this.onmessage(msg); } catch (e) { this.log(e); }
      return;
    }
    if (msg.t === 'denied' && msg.final !== false) {
      // The Mac gave up on this sign-in while we were waiting for the user (e.g. the 2-minute limit).
      this._shutdown(new PerchError('denied', { reason: msg.reason, retryAfter: msg.retryAfter, final: true }));
      return;
    }
    if (this.mailbox.length < 50) this.mailbox.push(msg);
  }

  // The page found the connection dead before the browser did (no answer after coming back to it: viewer _probe).
  // `why`: told to the computer for its log, should it still hear this page.
  lost(why = '') {
    if (this.closed || this._renewing) return;
    if (this.canRenew()) { this._renew(why); return; }
    this._end(why);
  }

  _end(why = '') {
    if (this.closed) return;
    const end = () => { if (!this.closed) this._shutdown(new PerchError(this.live ? 'lost' : 'webrtc')); };
    const ctl = this.channels[CONTROL_CHANNEL];
    if (!why || ctl?.readyState !== 'open') return end();
    try { ctl.send(JSON.stringify({ t: 'bye', why })); } catch {}
    setTimeout(end, 60); // a moment for it to leave
  }

  // The computer's hi on the control channel, once the answer went.
  async _awaitHi() {
    // On the Mac's own network the hi comes in well under a second; where a direct attempt from here went silent
    // before, give it NO_REPLY_AGAIN_MS there too (host.log, 20 December 2026: an iPhone at home, 5.9 s to the relay),
    // and say so when one goes silent here, for the next attempt.
    const hiWait = this.near ? (this.deadBefore ? NO_REPLY_AGAIN_MS : NEAR_HI_TIMEOUT_MS) : HI_TIMEOUT_MS;
    try {
      return await this.next(['hi'], hiWait, 'webrtc');
    } catch (e) {
      if (this.near && e?.kind === 'webrtc' && this.via !== 'relay') this.onDirect(true);
      throw e;
    }
  }

  // A direct attempt that hears nothing back goes by the Mac's Worker relay after NO_REPLY_MS, or after SILENT_MS where
  // not even a check was answered (deadpath.js), not after the 16–20 s the browser (or the wait for the hi) takes to
  // give up. On the Mac's own network only the second: _awaitHi has its own, shorter wait there.
  _watchForReply() {
    const pc = this.pc;
    const look = (wait, dead) => setTimeout(async () => {
      if (this.closed || this.pc !== pc || !pc) return;
      let stats;
      try { stats = await pc.getStats(); } catch { return; }
      if (this.closed || this.pc !== pc || !dead(stats)) return;
      this.log(`no reply to any direct connection check in ${wait / 1000} s: trying the Mac’s Worker relay`);
      this.onDirect(true);
      this._shutdown(new PerchError('webrtc', { message: 'no reply to direct connection checks' }));
    }, wait);
    if (!this.deadBefore) look(SILENT_MS, silentSoFar);
    if (!this.near) look(this.deadBefore ? NO_REPLY_AGAIN_MS : NO_REPLY_MS, stats => noReplyYet(stats) === true);
  }

  canRenew() { return this.live && !!this.renewKey && (!!this.pc || this.via === 'relay'); }

  // A new path for this connection, tried until there is one: with no network at all for up to RENEW_FOR_MS. Given up sooner when
  // the computer says the session is over, or twice doesn't answer or can't be reached directly from here: then the usual
  // sign-in, which can go by the relay.
  async _renew(why = '') {
    if (this._renewing || this.closed) return;
    this._renewing = true;
    clearTimeout(this._lostTimer);
    this._lostTimer = null;
    this.onlink('disconnected');
    const from = performance.now(), quiet = this._heardAt ? Math.round(from - this._heardAt) : 0, failed = {}, run = { asked: false, over: false };
    const revived = this._revival(run, why === 'silent' ? TRICKLE_BYTES : 0);
    let spent = 0, pause = 1000; // (counted by attempts, not by the clock: a page frozen meanwhile still gets its attempt)
    try {
      for (;;) {
        const at = performance.now(), r = await Promise.race([this._renewOnce(run), revived]);
        if (this.closed) return;
        if (r === 'revived') { this.send({ t: 'keyframe' }); break; }
        if (r === 'done') break;
        this.log(`no new path yet: ${r}`);
        failed[r] = (failed[r] ?? 0) + 1;
        if (r === 'over' || failed['no offer'] >= 2 || failed['no path'] >= 2 || failed['room gone'] >= 5) return this._end(why || r);
        // (Longer each time: after a few failed tries Chrome holds the next ones back for seconds, a good one as well.)
        if ((r === 'no network' || r === 'room gone') && await Promise.race([this._networkOr(pause), revived])) { this.send({ t: 'keyframe' }); break; }
        pause = Math.min(pause * 2, 8000);
        spent += Math.min(performance.now() - at, RENEW_STEP_MS * 2);
        if (this.closed) return;
        if (spent > RENEW_FOR_MS) return this._end(why || r);
      }
      this.renewMs = Math.round(performance.now() - from);
      this.log(`a path again after ${this.renewMs} ms`);
      this.send({ t: 'renews', why, quiet, took: this.renewMs }); // (for the computer's log)
      this._sayAgain(from - quiet - 1000);
      this._releaseAgain(from - quiet - 1000);
      this.onlink('connected');
    } finally {
      run.over = true;
      this._renewing = false;
    }
  }

  // Resolves to 'revived' when the old path carries again by itself: seen by what arrives, within 0.2 s, not by the next message.
  // Only while the computer hasn't been asked to leave it.
  // `few`: that many bytes at once don't say so. The computer's words do, when they go on coming (STEADY_MS): a still screen brings nothing
  // larger, and a path that worked again was given up after a minute where no message service could be reached for another.
  async _revival(run, few = 0) {
    let before = await this._bytes(), since = performance.now(), last = since, word = this._heardAt;
    while (!run.over && !this.closed) {
      await sleep(200);
      if (!run.asked && (this.via === 'relay' ? this.relaySocket?.readyState === 1 : this.pc?.connectionState === 'connected')) {
        const now = await this._bytes(), at = performance.now(), said = this._heardAt !== word;
        if (at - last > STEADY_GAP_MS) since = at;
        if (said) { word = this._heardAt; last = at; }
        if ((now > before + few || (said && at - since >= STEADY_MS)) && !run.asked && !run.over) {
          run.over = true;
          return 'revived';
        }
        if (few) before = now;
      }
    }
    return new Promise(() => {});
  }

  async _renewOnce(run) {
    const { pc, sid, renewKey } = this, { topic, key } = this._meeting, relay = this.via === 'relay';
    const rdv = new Rendezvous({ brokers: this.brokers, log: this.log }), timers = []; let found = null;
    const within = (p, ms, what) => Promise.race([p, this.failed, new Promise((_, reject) => { timers.push(setTimeout(() => reject(new Error(what)), ms)); })]);
    try {
      await within(rdv.start(RENEW_STEP_MS), RENEW_STEP_MS, 'no network').catch(() => { throw new Error('no network'); });
      if (run.over) return 'over';
      const n = this._renewN = (this._renewN ?? 0) + 1;
      const done = new Promise(resolve => { this._renewed = m => { if (m === n) resolve(); }; });
      const offer = new Promise((resolve, reject) => {
        rdv.listen(replyTopic(topic, sid), key, async m => {
          if (m.t === 'renew-no' && m.sid === sid) reject(new Error('over'));
          const text = relay ? m.ws : m.sdp;
          if (m.t === 'renew-offer' && m.sid === sid && m.n === n && typeof text === 'string'
            && await renewProofFits(m.proof, renewKey, 'offer', sid, n, text)) resolve(text);
        }).catch(() => {});
      });
      offer.catch(() => {});
      run.asked = true;
      await rdv.send(topic, key, { t: 'renew', sid, n, ...(relay ? { relay: 1 } : {}), proof: await renewProof(renewKey, 'ask', sid, n) }, { lateMs: RENEW_STEP_MS });
      const theirs = await within(offer, RENEW_STEP_MS, 'no offer');
      if (relay) {
        const { answer, keys, url } = await this._relaySide(theirs);
        await rdv.send(topic, key, { t: 'renew-answer', sid, n, ws: answer, proof: await renewProof(renewKey, 'answer', sid, n, answer) });
        this._leaveRelay();
        this.relayUrl = url;
        this._useRelayKeys(keys);
        // (The new room itself failed, or the network went again: said at once. Waited out, two of them took 10 s and the session.)
        const gone = new Promise((_, reject) => { this._roomGone = () => reject(new Error('room gone')); });
        this._openRelaySocket();
        await within(Promise.race([done, gone]), RENEW_STEP_MS + 1000, 'no path');
        return 'done';
      }
      await pc.setRemoteDescription({ type: 'offer', sdp: theirs });
      const families = reachableFamilies(theirs);
      const gathered = new Promise(resolve => {
        timers.push(setTimeout(resolve, RENEW_GATHER_MS));
        pc.addEventListener('icecandidate', found = ev => {
          if (!ev.candidate) resolve();
          // (Only one the computer can reach, as in signing in: an iPhone's IPv6 address, which comes first, is none to one with IPv4 only.)
          else if (/ typ (srflx|relay)/.test(ev.candidate.candidate) && familyFits(familyOfCandidate(ev.candidate), families)) timers.push(setTimeout(resolve, GATHER_ENOUGH_GRACE_MS));
        });
      });
      await pc.setLocalDescription(await pc.createAnswer());
      await gathered;
      const sdp = pc.localDescription.sdp;
      await rdv.send(topic, key, { t: 'renew-answer', sid, n, sdp, proof: await renewProof(renewKey, 'answer', sid, n, sdp) });
      await within(done, RENEW_STEP_MS + 1000, 'no path');
      return 'done';
    } catch (e) {
      return ['no network', 'no offer', 'over', 'room gone'].includes(e.message) ? e.message : 'no path';
    } finally {
      timers.forEach(clearTimeout);
      if (found) pc.removeEventListener('icecandidate', found); // (the connection lives on: one more was left on it each time)
      this._renewed = this._roomGone = null;
      try { rdv.close(); } catch {}
    }
  }

  // This page's side of a relay offer: fresh keys, and the room to go to.
  async _relaySide(offerText) {
    const offer = await readOffer(offerText, { sid: this.sid, pin: this.pin, allowLocal: this.allowLocalRelay });
    const { privateKey, pub } = await newEcdh();
    const answer = makeAnswer({ sid: this.sid, eph: pub });
    return { answer, keys: await sessionKeys(privateKey, offer.eph, offerText, answer, 'viewer'), url: roomUrl(offer.url, offer.room, 'viewer') };
  }

  // The old room, before going to a new one. The picture and the sound (RelayMedia) stay, and go on with the next keyframe.
  _leaveRelay() {
    this._rooms = (this._rooms ?? 0) + 1;
    clearTimeout(this._relayGiveUp);
    clearInterval(this._relayPing);
    clearTimeout(this.ackTimer);
    this.ackTimer = this.ackPts = null;
    this.relayPeer = false;
    // (Open until the new room's socket was, they took a pointer move meanwhile as the new keys' first message: the computer never got
    // it, and closed the room at the second.)
    for (const ch of Object.values(this.channels)) ch.readyState = 'closed';
    const ws = this.relaySocket;
    if (ws) { ws.onclose = ws.onmessage = null; try { ws.close(); } catch {} }
    this.relaySocket = null;
  }

  // Until the browser says there is a network again, or `ms` at most.
  _networkOr(ms) {
    return new Promise(resolve => {
      const done = () => { clearTimeout(t); globalThis.removeEventListener?.('online', done); resolve(); };
      const t = setTimeout(done, ms);
      globalThis.addEventListener?.('online', done);
    });
  }

  // See Silence (deadpath.js). Only in sight.
  _watchSilence() {
    const silence = new Silence();
    let busy = false;
    this._silenceTimer = setInterval(async () => {
      if (this._renewing || globalThis.document?.hidden || !this.canRenew()) { silence.reset(); return; }
      if (busy) return;
      busy = true;
      const gone = await silence.tick(this._heardAt, () => this._came());
      busy = false;
      if (gone && !this._renewing && !this.closed && !globalThis.document?.hidden) this._renew('silent');
    }, SILENCE_TICK_MS);
  }

  async _bytes() { return (await this._came()).bytes; }
  received() { return this._bytes(); }

  // What has come in, and the pictures shown of it (null over the relay).
  async _came() {
    if (this.via === 'relay') return { bytes: this._relayBytes ?? 0, frames: null };
    let bytes = 0, frames = null;
    try {
      (await this.getStats()).forEach(r => {
        if (r.type === 'transport' || r.type === 'candidate-pair') bytes = Math.max(bytes, r.bytesReceived ?? 0);
        else if (r.type === 'inbound-rtp' && r.kind === 'video') frames = r.framesDecoded ?? null;
      });
    } catch { /* closed */ }
    return { bytes, frames };
  }

  _linkState(state) {
    if (this.closed || this._renewing) return;
    if (state === 'connected') {
      // How long a direct path that works took to come up after the answer (tests: NO_REPLY_AGAIN_MS's margin).
      if (this.linkMs == null && this._answeredAt) this.linkMs = Date.now() - this._answeredAt;
      clearTimeout(this._lostTimer);
      this._lostTimer = null;
      this.onlink('connected');
    } else if (state === 'disconnected') {
      this.onlink('disconnected');
      // (Frozen meanwhile, a phone's page finds the time long up when it wakes, before it could hear anything: again, then.)
      const renew = this.canRenew();
      const wait = () => {
        const from = Date.now(), most = renew ? RENEW_AFTER_MS : LOST_AFTER_MS;
        this._lostTimer = setTimeout(() => {
          if (renew) this._renew();
          else if (Date.now() - from > most * 1.5) wait(); else this._shutdown(new PerchError(this.live ? 'lost' : 'webrtc'));
        }, most);
      };
      if (!this._lostTimer) wait();
    } else if (state === 'failed') {
      if (this.canRenew()) { this._renew(); return; }
      this._shutdown(new PerchError(this.live ? 'lost' : 'webrtc'));
    }
  }

  _sendOn(label, msg) {
    const ch = this.channels[label];
    if (this.via === 'relay') { if (label === INPUT_CHANNEL) this._noteRelease(msg); else this._noteSaid(msg); }
    if (ch && ch.readyState === 'open') ch.send(JSON.stringify(msg));
  }

  // By the relay what is sent as its connection dies is lost, and nobody hears of it: a finger lifted just then, and the drag went
  // on by itself afterwards. So the last release of each key and button is kept, and said again on a new path.
  _noteRelease(msg) {
    const kept = this._releases ??= new Map(), held = this._pressed ??= new Map(), at = performance.now();
    if (msg.t === 'rel') { // (each by itself: one pressed again meanwhile stays)
      for (const [id, m] of held) kept.set(id, { msg: { ...m, d: false }, at });
      held.clear();
      return;
    }
    const id = msg.t === 'b' ? `b${msg.b}` : msg.t === 'k' ? msg.c : null;
    if (!id) return;
    kept.delete(id);
    if (msg.d) held.set(id, msg); else { held.delete(id); kept.set(id, { msg, at }); }
  }
  // So too for what the computer must know, the last of each kind: that the page is in sight again (or the picture stayed paused after the
  // new path was there), how large the picture is now, what was chosen. Hearing one twice changes nothing.
  _noteSaid(msg) {
    if (!SAID_AGAIN.has(msg.t)) return;
    const said = this._said ??= new Map();
    said.delete(msg.t); // (in the order they were last said: a window belongs to the display chosen before it)
    said.set(msg.t, { msg, at: performance.now() });
  }
  _sayAgain(since) {
    // (In sight or not, and the size, in any case: on a fading network a late word of the computer's can come after one of these was lost.)
    for (const s of [...this._said?.values() ?? []]) if (s.at >= since || s.msg.t === 'away' || s.msg.t === 'view') this._sendOn(CONTROL_CHANNEL, s.msg);
  }
  _releaseAgain(since) {
    const kept = [...this._releases?.values() ?? []].filter(r => r.at >= since);
    this._releases?.clear();
    for (const r of kept) this._sendOn(INPUT_CHANNEL, r.msg);
  }

  // Waits for a promise, but not longer than ms, and not past the connection ending.
  _race(promise, ms, onTimeout) {
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(this._fail(onTimeout())), ms); });
    return Promise.race([promise, timeout, this.failed]).finally(() => clearTimeout(timer));
  }

  _check() {
    if (this.closed) throw this._closedError || new PerchError('cancelled');
  }

  // The same with no relay to go by: over after SILENT_ALONE_MS of nothing by any count, so the page can say what is wrong.
  _watchAlone() {
    const pc = this.pc;
    setTimeout(async () => {
      if (this.closed || this.pc !== pc || !pc || this.gotHi) return;
      let stats;
      try { stats = await pc.getStats(); } catch { return; }
      if (this.closed || this.gotHi || !silentSoFar(stats)) return;
      this.log(`nothing heard on the direct connection in ${SILENT_ALONE_MS / 1000} s, and there is no relay`);
      this._shutdown(new PerchError('webrtc', { message: 'no reply to direct connection checks' }));
    }, SILENT_ALONE_MS);
  }

  // A direct attempt that has heard nothing yet: the relay is made ready beside it, up to its hi, and taken when that is
  // in and there is still silence (this one ends, and app.js goes on with takeSpare()). A direct path that answers
  // meanwhile is kept, and the spare let go.
  _raceRelay() {
    const pc = this.pc;
    if (!this.makeSpare || !pc) return;
    const stats = async () => { try { return await pc.getStats(); } catch { return null; } };
    const over = () => this.closed || this.pc !== pc || this.gotHi;
    setTimeout(async () => {
      if (over() || noReplyYet(await stats()) !== true || over()) return;
      const spare = await this.makeSpare();
      if (over()) { spare.close(); return; }
      this.spare = spare;
      this.log('nothing heard on the direct connection yet: getting the relay ready beside it');
      try {
        await spare.open();
      } catch (e) {
        this.log(`the relay beside it: ${e?.kind ?? e?.message}`);
        if (this.spare === spare) this.spare = null; // the usual waits, and the usual second try
        return;
      }
      await sleep(this._answeredAt + (this.deadBefore ? HANDOVER_AGAIN_MS : HANDOVER_MS) - Date.now());
      for (; !over() && this.spare === spare && !spare.closed; await sleep(150)) {
        const heard = await stats();
        if (over() || !heard || !silentSoFar(heard)) continue;
        this.log('still nothing, and the relay is ready: going by it');
        this.onDirect(true);
        this._shutdown(new PerchError('webrtc', { message: 'no reply to direct connection checks' }));
      }
    }, this.deadBefore ? QUIET_AGAIN_MS : QUIET_MS);
  }

  // The connection by the relay made ready beside this one, if any: the caller's from now on.
  takeSpare() {
    const spare = this.spare;
    this.spare = null;
    return spare?.closed ? null : spare;
  }

  _fail(err) {
    this._shutdown(err);
    return err;
  }

  _shutdown(err, byeMsg) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.ackTimer);
    clearInterval(this._silenceTimer);
    this._closedError = err;
    if (err.kind !== 'webrtc') this.takeSpare()?.close(); // (else app.js goes on with it)
    clearTimeout(this._lostTimer);
    for (const w of this.waiters.splice(0)) { clearTimeout(w.timer); w.reject(err); }
    this._rejectFailed(err);
    const rdv = this.rdv;
    this.rdv = null;
    if (rdv && this._answeredOn && !this.live && err.kind !== 'denied' && err.kind !== 'refuse') {
      // Answered but never connected (a direct attempt that heard nothing back, before going by the relay; or given
      // up): say so, so the Mac frees the place this sign-in holds among those it lets wait, rather than for the 2
      // minutes a sign-in may take. Then the rendezvous closes.
      const { topic, key } = this._answeredOn;
      Promise.race([rdv.send(topic, key, { t: 'cancel', sid: this.sid, reason: err.kind ?? 'cancelled' }), sleep(2000)])
        .catch(() => {}).finally(() => { try { rdv.close(); } catch {} });
    } else {
      try { rdv?.close(); } catch {}
    }
    for (const ch of Object.values(this.channels)) { ch.onmessage = ch.onclose = null; try { ch.close(); } catch {} }
    try { this.stopMic(); } catch {}
    try { this.pc?.close(); } catch {}
    clearTimeout(this._relayGiveUp);
    clearInterval(this._relayPing);
    this._closeEarlyRelay();
    if (this.relaySocket) { this.relaySocket.onclose = this.relaySocket.onmessage = null; try { this.relaySocket.close(); } catch {} }
    this.relaySocket = null;
    try { this.media?.close(); } catch {}
    if (err.kind !== 'cancelled') {
      try { this.onclose(err, byeMsg); } catch (e) { this.log(e); }
    }
  }
}
