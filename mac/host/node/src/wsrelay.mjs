// The Mac's side of the Worker relay (docs/PROTOCOL.md, "Worker relay"): the owner's own Cloudflare Worker (core/relay/),
// used when a network blocks WebRTC. Unlike the TURN relay (relay.mjs) it needs no payment details and has no data
// allowance to use up: Workers don't charge for bandwidth.
//
// WorkerRelay is the setting (the Worker's address and the secret that proves this Mac owns it). WsPeer stands in for
// HostPeer once a viewer answers an offer over the relay: the same three channels and offer/answer texts, so the
// session (session.mjs) signs the viewer in exactly as it does over WebRTC. WsMediaSender stands in for MediaSender.
import { X509Certificate, sign, randomBytes } from 'node:crypto';
import {
  relayBase, roomUrl, roomAuth, checkAuth, newEcdh, offerSignedBytes, makeOffer, Channel, T, videoPayload, audioPayload,
  fromUtf8, readAck,
} from '../../../site/js/shared/wsrelay.js';
import { QUALITY, DEFAULT_QUALITY } from '../../../site/js/shared/proto.js';
import { BitrateController, STALL_MS, RTT_WINDOW_MS, PROOF_BYTES, FIRST_MS, RTP_FLOOR_KBPS } from './media.mjs';
import { NearRooms, roomName } from './rooms.mjs';

const PEER_TIMEOUT_MS = 20000;       // from opening the relay WebSocket to the viewer being there
// Also how long this Mac's own way to the relay and back takes (nearWait), so the log can say which half held things up.
const PING_EVERY_MS = 1000;
const AUDIO_BATCH = 3;               // Opus packets per message: fewer messages, 40 ms more sound delay at most
const KEYFRAME_MIN_GAP_MS = 500;
// With acks from the viewer (cap 'ack'): frames are dropped once the oldest one not yet acked was sent this long ago,
// beyond the shortest round trip and the viewer's gap between acks: the picture is that far behind. TCP never loses
// anything, so without this a link slower than the bitrate kept everything, and the picture fell seconds behind.
const MAX_BEHIND_MS = 350;
// Before the viewer's first ack (from a viewer that acks), how much may be out beyond the first frame: nothing says yet
// how fast the link is, and nothing sent can be taken back. Unlimited, a 150 kbit/s link was sent 800 KB in the 1.6 s
// before the first ack came back, 40 s of backlog that everything after it (the sound, the next keyframe) waited behind,
// the picture frozen all along (tests/e2e/latency.bench.mjs PERCH_BENCH_RELAY=150,40, December 2026). A fast link's
// first ack is back in 50-100 ms, well inside this at any bitrate the relay starts at.
const FIRST_ACK_BYTES = 64 * 1024;
// Sound that would reach the viewer this late (the picture this far behind) is dropped, not sent: the player plays late
// sound as soon as it arrives, out of step with the picture anyway, and on a link slower than the sound's 64 kbit/s
// it was most of what kept the backlog from draining. On a 150 kbit/s link the picture's delay went from 3.5-3.7 s to
// 1.6 s (median; p95 4.8 s to 2.9-3.0 s), 2.6-2.9 to 3.2-3.3 frames a second (latency.bench.mjs PERCH_BENCH_RELAY=150,40,
// December 2026). Over a link that keeps up the picture is never this far behind, and nothing is dropped.
const SOUND_LATE_MS = 1000;
// Where a relay session starts without the viewer's memory of its link (then it climbs a tenth a second until the link
// first runs out: BitrateController's `trying`, in media.mjs). TCP queues everything sent faster than the link, and
// nothing can be taken back: a 1 Mbit/s link took six seconds to drain the first second at Balanced's 6 Mbit/s, with
// the picture frozen all along. From here a fast link is at 6.4 Mbit/s about twelve seconds in, and at 60 frames a
// second ten to twelve seconds in. Climbing faster (10, 15, 20 then 25% a second) sent more on a fast link but
// brought 60 frames no sooner: the wait for four good readings (FpsGovernor) sets that (latency.bench.mjs
// PERCH_BENCH_RELAY, December 2026).
const RELAY_START_KBPS = 3000;
const JUDGE_MS = 500;
const ROOM_ACKS = 3;                 // after the first ack, how many more _judgeRoom waits for
const FIRST_OK_KBPS = 1000;          // see _beforeFirstAck, onAck
const FIRST_LATE_MS = 50;            // a round trip this much over the shortest: frames are queueing (_judgeFirst)
const SPELL_MS = 3000, SPELL_MOST_MS = 60000, SPELL_ANSWER_MS = 3000; // see _trySpell
const TRY_BYTES = 24000, TRY_FOR_MS = 240; // so much at most, and no more than the bitrate as it is takes in this long
const SPELL_ECHO = 4_000_000, FIRST_ECHO = SPELL_ECHO - 1; // (see _allIn)
const WHOLE_MOST_MS = 1500;           // the most time a whole picture is given (_behindMs)
const LITTLE = 0.25;                  // see _littleAfter
const SIZING_MS = 400;                // the longest a smaller picture is waited for (_judgeFirst)
const DRAIN_MS = 1000, DRAIN_EVEN = 0.6; // see _judgeDrain
const UNEVEN = 1.6;                   // see _judgeFirst
const PROVEN_FOR_MS = 10000;         // how long a picture that got through fast speaks for the link (provenSince)
const TRY_AFTER_MS = 2000, TRY_MOST_MS = 60000; // see _tryLink
const ACK_GAP_MS = 200;              // the viewer acks at most this often (site/js/ui/connection.js)
const DUE_MAX_MS = 2000;             // (dueKbps looks back no further)
// How long one look at which relay is up is trusted, and how old it gets before the next look (keepPick, every half minute),
// so that a viewer's offer never waits for one: it took 120-300 ms of each sign-in, the offer otherwise being ready in 20.
const PICK_FOR_MS = 150000;
const PICK_AGAIN_MS = 90000;
const PICK_TIMEOUT_MS = 3000;        // per relay, when looking

// --- the setting ---

export class WorkerRelay {
  constructor({ store, log = null, fetchImpl = globalThis.fetch, allowLocal = false, now = () => Date.now() }) {
    Object.assign(this, { store, log, fetchImpl, allowLocal, now });
    this.rooms = new NearRooms({ log, now });
    this.lastError = null;
    this.lastOkAt = null;
  }

  get configured() { return !!this.store.workerRelay; }
  get base() { return this.store.workerRelay?.url ?? null; }
  get backup() { return this.configured ? this.store.workerRelayBackup : null; }
  get tunnel() { return this.configured ? this.store.workerRelayTunnel : null; }

  async _json(url, init = {}) {
    let res;
    try {
      res = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(10000) });
    } catch {
      throw new Error('Perch couldn’t reach the relay. Check its address and this Mac’s internet connection.');
    }
    let body = null;
    try { body = await res.json(); } catch {}
    return { status: res.status, body };
  }

  // Checks the Worker at `url` is a Perch relay this Mac owns (claiming it if it's new), then saves it.
  async save(url) {
    const base = relayBase(url, { allowLocal: this.allowLocal });
    if (!base) throw new Error('That address doesn’t look right. It should look like https://perch-relay.your-name.workers.dev');
    const info = await this._json(`${base}/v1/info`);
    if (info.status !== 200 || info.body?.perch !== 'relay') {
      throw new Error('There’s no Perch relay at that address. Check you deployed the relay folder and copied its address.');
    }
    const known = this.store.workerRelay;
    let secret = known && known.url === base ? known.secret : null;
    if (!info.body.claimed) {
      secret = randomBytes(32).toString('hex');
      const claim = await this._json(`${base}/v1/claim`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ secret }),
      });
      if (claim.status !== 200) throw new Error('The relay wouldn’t accept this Mac as its owner. Try again in a minute.');
    } else if (!secret) {
      // Claimed, at an address this Mac hasn't saved. It may still be this Mac's own relay under a new address (the
      // owner renamed their workers.dev subdomain, November 2026): this Mac's secret is recognised there only if so.
      // The check sends an HMAC of the secret, never the secret itself.
      if (known?.secret && await this._recognises(base, known.secret)) secret = known.secret;
      else throw new Error('That relay already belongs to another Mac. Deploy a fresh copy (with a new name) for this one.');
    }
    await this.check({ url: base, secret });
    await this.store.setWorkerRelay({ url: base, secret });
    this.lastOkAt = this.now();
    this.lastError = null;
  }

  // Asks the relay whether this Mac's secret is still the right one. Throws with a plain message if not.
  async check(login = this.store.workerRelay) {
    const r = await this._json(`${login.url}/v1/check?auth=${await checkAuth(login.secret)}`);
    if (r.status !== 200 || r.body?.ok !== true) {
      throw new Error('The relay didn’t recognise this Mac. Remove it here, deploy a fresh copy and set it up again.');
    }
    return true;
  }

  async _recognises(url, secret) {
    try { return await this.check({ url, secret }); } catch { return false; }
  }

  // At startup: is the saved relay still there? (Only for the status shown in Setup; offers are made either way.)
  warm() {
    if (!this.configured) return;
    this.check().then(() => { this.lastOkAt = this.now(); this.lastError = null; },
      e => { this.lastError = e.message; this.log?.warn(`worker relay: ${e.message}`); });
  }

  // A backup relay: another copy (core/relay/node) that already holds this Mac's secret (its RELAY_SECRET). Offers name it
  // while the main relay can't be reached, say when it has used up its day on Cloudflare's free plan.
  async saveBackup(url) {
    if (!this.configured) throw new Error('Set up the main relay first.');
    const base = relayBase(url, { allowLocal: this.allowLocal });
    if (!base) throw new Error('That address doesn’t look right.');
    if (base === this.base) throw new Error('That is the main relay.');
    await this.check({ url: base, secret: this.store.workerRelay.secret });
    this.store.setWorkerRelayBackup(base);
    this._picked = null;
  }

  removeBackup() {
    this.store.setWorkerRelayBackup(null);
    this._picked = null;
  }

  // A relay on this Mac behind a Cloudflare Quick Tunnel (core/relay/node, QUICK_TUNNEL=1): `local` is its loopback address.
  // Its public https://….trycloudflare.com address is new each time the tunnel starts, so it is asked for whenever an
  // offer needs a backup, rather than saved.
  async saveTunnel(local) {
    if (!this.configured) throw new Error('Set up the main relay first.');
    let u;
    try { u = new URL(String(local).trim()); } catch {}
    if (!u || u.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(u.hostname) || u.pathname !== '/' || u.search) {
      throw new Error('That should be the relay’s address on this Mac, like http://127.0.0.1:8788');
    }
    const base = `http://${u.host}`;
    const url = await this._tunnelUrl(base);
    if (!url) throw new Error('That relay has no Quick Tunnel running yet. Start it with QUICK_TUNNEL=1 and try again.');
    await this.check({ url, secret: this.store.workerRelay.secret });
    this.store.setWorkerRelayTunnel(base);
    this._picked = null;
  }

  removeTunnel() {
    this.store.setWorkerRelayTunnel(null);
    this._picked = null;
  }

  async _tunnelUrl(local = this.tunnel) {
    if (!local) return null;
    try {
      const r = await this.fetchImpl(`${local}/v1/public`, { signal: AbortSignal.timeout(PICK_TIMEOUT_MS) });
      const url = r.status === 200 ? (await r.json())?.url : null;
      const base = relayBase(url);
      return base && base === url && base !== this.base ? base : null;
    } catch {
      return null;
    }
  }

  async _up(url) {
    try {
      const r = await this.fetchImpl(`${url}/v1/check?auth=${await checkAuth(this.store.workerRelay.secret)}`,
        { signal: AbortSignal.timeout(PICK_TIMEOUT_MS) });
      return r.status === 200 && (await r.json())?.ok === true;
    } catch {
      return false;
    }
  }

  // Which relay this connection's offer names: the main one, unless it is down and a backup (the saved one, then the
  // Quick Tunnel) is up.
  async pick() {
    const main = this.base;
    const backup = this.backup;
    const tunnel = this.tunnel;
    if (!backup && !tunnel) return main;
    const p = this._picked;
    if (p && p.main === main && p.backup === backup && p.tunnel === tunnel && this.now() - p.at < PICK_FOR_MS) return p.url;
    return this._look(main, backup, tunnel);
  }

  async _look(main, backup, tunnel) {
    const p = this._picked;
    let url = main;
    if (!(await this._up(main))) {
      for (const next of [backup, tunnel ? await this._tunnelUrl() : null]) {
        if (next && await this._up(next)) { url = next; break; }
      }
    }
    if (url !== p?.url) this.log?.info(`worker relay: offers now name ${url === main ? 'the main relay' : url}`);
    // (Not if the settings changed while it looked.)
    if (main === this.base && backup === this.backup && tunnel === this.tunnel) {
      this._picked = { main, backup, tunnel, url, at: this.now() };
    }
    return url;
  }

  // Every half minute (controller.mjs tick): looks again before the last look is too old to trust.
  async keepPick() {
    const { base, backup, tunnel } = this;
    if (!base || (!backup && !tunnel) || this._looking) return;
    if (this._picked && this.now() - this._picked.at < PICK_AGAIN_MS) return;
    this._looking = true;
    try { await this._look(base, backup, tunnel); } finally { this._looking = false; }
  }

  // The relay an offer named couldn't be opened: the next offer looks first.
  pickFailed() { this._picked = null; }

  async remove() {
    this.rooms.clear();
    this.store.setWorkerRelayBackup(null);
    this.store.setWorkerRelayTunnel(null);
    this._picked = null;
    await this.store.setWorkerRelay(null);
    this.lastError = null;
    this.lastOkAt = null;
  }

  // Now and then, while nobody is connected (controller.mjs tick): rooms made ahead for the next connections (rooms.mjs).
  keepRooms() { return this.configured ? this.rooms.keep(this.base) : null; }

  state() {
    return {
      set: this.configured,
      url: this.base,
      setAt: this.store.config.workerRelay?.setAt ?? null,
      backup: this.backup,
      tunnel: this.tunnel,
      working: this.configured ? (this.lastError ? false : this.lastOkAt ? true : null) : null,
      error: this.lastError,
    };
  }

  // A relay offer for one connection: a fresh room and ECDH key, signed with the Mac's DTLS certificate when it has
  // one (the key its pin names). Resolves to {offerText, base, room, privateKey, secret}.
  async prepare(sid, dtlsKeys) {
    const login = this.store.workerRelay;
    if (!login) return null;
    const url = await this.pick();
    const near = this.rooms.take(url);
    if (near) this.log?.info(`worker relay: a room ${Math.round(near.ms)} ms away, made ahead of time`);
    const room = near?.room ?? roomName();
    const { privateKey, pub } = await newEcdh();
    let cert = null, sig = null;
    if (dtlsKeys?.certPem && dtlsKeys?.keyPem) {
      cert = new Uint8Array(new X509Certificate(dtlsKeys.certPem).raw);
      sig = new Uint8Array(sign('sha256', await offerSignedBytes({ sid, url, room, eph: pub }),
        { key: dtlsKeys.keyPem, dsaEncoding: 'ieee-p1363' }));
    }
    const offerText = makeOffer({ sid, url, room, eph: pub, cert, sig });
    return { offerText, base: url, room, privateKey, secret: login.secret };
  }
}

// --- a tiny event, with the subscribe/unSubscribe shape werift's events have (session.mjs uses those) ---

class Event {
  constructor(log) { this.fns = new Set(); this.log = log; }
  subscribe(fn) { this.fns.add(fn); return { unSubscribe: () => this.fns.delete(fn) }; }
  emit(...args) { for (const fn of [...this.fns]) { try { fn(...args); } catch (e) { this.log?.error('relay event handler:', e); } } }
}

// One of the three "channels" (control, input, pointer), as session.mjs expects of a WebRTC data channel.
class RelayChannel {
  constructor(peer, type, log) {
    this.peer = peer;
    this.type = type;
    this.readyState = 'connecting';
    this.stateChanged = new Event(log);
    this.onMessage = new Event(log);
  }
  get bufferedAmount() { return this.peer.bufferedAmount; }
  send(text) {
    if (this.readyState !== 'open') throw new Error('channel not open');
    this.peer._send(this.type, text);
  }
  _state(s) {
    if (this.readyState === s || this.readyState === 'closed') return;
    this.readyState = s;
    this.stateChanged.emit(s);
  }
}

// --- the connection ---

// This side of a relay room, opened before the viewer has answered (controller.mjs relayOffer, for a viewer that
// expects to go by the relay): what arrives is kept until a WsPeer takes the socket over (connect). close() does
// nothing once it has been taken. onFail: called if it can't be opened.
export function openEarly(url, WebSocketImpl = globalThis.WebSocket, onFail = null) {
  const early = { ws: null, queue: [], closed: false, taken: false };
  try {
    early.ws = new WebSocketImpl(url);
  } catch {
    early.closed = true;
    return Object.assign(early, { close() {} });
  }
  early.ws.binaryType = 'arraybuffer';
  early.ws.onmessage = ev => early.queue.push(ev);
  early.ws.onclose = () => { early.closed = true; };
  early.ws.onerror = () => onFail?.();
  early.close = () => {
    if (early.taken || early.closed) return;
    early.closed = true;
    try { early.ws.close(); } catch {}
  };
  return early;
}

// Messages this Mac sent through the Worker relay today (by UTC day, as Cloudflare counts its free allowance: about
// 100,000 requests a day, 20 incoming WebSocket messages making one). 60 frames a second there are allowed until
// RELAY_60_BUDGET of them, about a third of the day's allowance and three hours at 60 with sound (to a viewer that
// takes sound inside video messages, 63 messages a second; 113 to an older one); 30 after that, so the relay never
// runs out (it did once, just before a frozen picture).
export const RELAY_60_BUDGET = 700_000;
export const relayDay = {
  day: '',
  sent: 0,
  today(now = Date.now()) {
    const d = new Date(now).toISOString().slice(0, 10);
    if (d !== this.day) { this.day = d; this.sent = 0; }
    return this.sent;
  },
  count() { this.today(); this.sent++; },
  // The most frames a second the relay may carry now.
  maxFps(now = Date.now()) { return this.today(now) < RELAY_60_BUDGET ? 60 : 30; },
};

export class WsPeer {
  // early: this side of the room, already opened (openEarly), to take over instead of connecting now.
  // av: the viewer takes sound inside video messages (WsMediaSender.pushVideo).
  // patient: pictures go out as soon as it is up (a new path for a session already signed in), so only once the viewer is
  // there: the relay holds 16 messages or 64 KB for it, then closes the room.
  constructor({ url, offerText, answerText, keys, log = null, WebSocketImpl = globalThis.WebSocket, early = null, av = false, patient = false }) {
    Object.assign(this, { url, log, WebSocketImpl, early, av, patient });
    this.offerSdp = offerText;    // the binding (bind.js) is made over these texts, as over SDP with WebRTC
    this.answerSdp = answerText;
    this.transport = 'relay';
    this.route = () => ({ kind: 'worker', local: 'relay', remote: 'relay' });
    this.onMicRtp = null;          // no microphone over the relay (yet)
    this.connectionState = 'new';
    this.stateChange = new Event(log);
    this.closed = false;
    this.channels = {
      control: new RelayChannel(this, T.CONTROL, log),
      input: new RelayChannel(this, T.INPUT, log),
      pointer: new RelayChannel(this, T.POINTER, log),
    };
    this.byType = { [T.CONTROL]: this.channels.control, [T.INPUT]: this.channels.input, [T.POINTER]: this.channels.pointer };
    this.channel = new Channel({
      keys,
      out: bytes => { try { this.ws?.send(bytes); } catch {} },
      deliver: (type, payload) => {
        if (type === T.ACK) { const a = readAck(payload); if (a) this.mediaSender?.onAck(a.ptsUs, a.heldMs); return; }
        const ch = this.byType[type];
        if (!ch || ch.readyState !== 'open') return; // the viewer sends no media; anything else is ignored
        ch.onMessage.emit(fromUtf8(payload));
      },
      onError: e => { this.log?.warn(`relay: ${e.message}`); this._down('failed'); },
    });
    this.ws = null;
    this.timers = [];
    this.pingAt = 0;     // when the ping still unanswered went out
    this.nearWorst = 0;
  }

  get bufferedAmount() { return (this.ws?.bufferedAmount ?? 0) + this.channel.queued; }

  // How long the ping under way has taken so far (ms). The relay answers by itself, ahead of nothing but what waits here.
  nearWait() { return this.pingAt ? performance.now() - this.pingAt : 0; }

  // The longest since last asked.
  takeNearWorst() {
    const most = Math.max(this.nearWorst, this.nearWait());
    this.nearWorst = 0;
    return most;
  }

  connect() {
    this._state('connecting');
    let ws;
    const early = this.early && !this.early.closed ? this.early : null;
    if (early) {
      early.taken = true;
      ws = this.ws = early.ws;
    } else {
      try {
        ws = this.ws = new this.WebSocketImpl(this.url);
      } catch (e) {
        this.log?.warn(`relay: couldn’t open the WebSocket: ${e.message}`);
        return this._down('failed');
      }
      ws.binaryType = 'arraybuffer';
    }
    const giveUp = setTimeout(() => {
      if (this.connectionState !== 'connected') { this.log?.info('relay: the viewer never arrived'); this._down('failed'); }
    }, PEER_TIMEOUT_MS);
    this.timers.push(giveUp);
    ws.onmessage = ev => {
      if (typeof ev.data === 'string') {
        if (ev.data === 'pong') { this.nearWorst = Math.max(this.nearWorst, this.nearWait()); this.pingAt = 0; return; }
        // "wait": the viewer isn't in the room yet, but the relay holds what is sent until it comes, so there is no need
        // to wait for it ("peer") before saying hello: one round trip to the relay sooner (core/relay/src/index.js).
        if (ev.data === 'peer' || (ev.data === 'wait' && !this.patient)) this._up();
        return;
      }
      this.channel.open(new Uint8Array(ev.data));
    };
    ws.onclose = ev => {
      this.closeCode = ev.code;
      this.log?.info(`relay: closed (${ev.code}${ev.reason ? ` ${ev.reason}` : ''})`);
      this._down(this.connectionState === 'connected' ? 'closed' : 'failed');
    };
    ws.onerror = () => {}; // onclose follows
    if (early) for (const ev of early.queue.splice(0)) ws.onmessage(ev);
  }

  _up() {
    if (this.connectionState === 'connected' || this.closed) return;
    this._state('connected');
    this.timers.push(setInterval(() => {
      if (this.pingAt) return; // the last is still on its way: how long already is what nearWait says
      this.pingAt = performance.now();
      try { this.ws?.send('ping'); } catch {}
    }, PING_EVERY_MS));
    for (const ch of Object.values(this.channels)) ch._state('open');
  }

  _down(state) {
    if (this.connectionState === 'closed' || this.connectionState === 'failed') return;
    for (const ch of Object.values(this.channels)) ch._state('closed');
    this._state(state);
    this._stopTimers();
    // What this session cost of the Worker's free allowance (relayDay).
    if (this.sent) {
      const s = Math.max(1, (Date.now() - this.firstSentAt) / 1000);
      this.log?.info(`relay: sent ${this.sent} messages in ${Math.round(s)} s (${Math.round(this.sent / s)} a second${this.av ? ', sound inside video' : ''}); ${relayDay.today()} today`);
    }
    try { this.ws?.close(); } catch {}
  }

  _state(s) {
    if (this.connectionState === s) return;
    this.connectionState = s;
    this.stateChange.emit(s);
  }

  _stopTimers() {
    for (const t of this.timers) { clearTimeout(t); clearInterval(t); }
    this.timers = [];
  }

  _send(type, payload) {
    if (this.connectionState !== 'connected') return;
    this.channel.send(type, payload);
    relayDay.count();
    this.sent = (this.sent ?? 0) + 1;
    this.firstSentAt ??= Date.now();
  }

  onConnectionState(fn) {
    const sub = this.stateChange.subscribe(fn);
    return () => sub.unSubscribe();
  }

  createMediaSender(opts) { return (this.mediaSender = new WsMediaSender({ peer: this, ...opts })); }

  dtlsInfo() { return null; }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this._down('closed');
  }
}

// --- media over the relay ---

// Whole H.264 frames and batches of Opus packets, sent as relay messages. There are no receiver reports over a
// WebSocket, so the link is judged by what can't leave: when the socket's send queue backs up, frames are dropped
// (and a keyframe asked for, since what follows a dropped frame can't be decoded) and the bitrate target comes down,
// through the same BitrateController the WebRTC sender uses.
//
// A newer viewer also acks the frames it receives (T.ACK, a few times a second). The socket's own queue hardly ever
// backs up: the backlog builds in the relay and the network, out of sight, and on a 4 Mbit/s link the picture was
// three to five seconds behind at 8 frames a second (tests/e2e/latency.bench.mjs, PERCH_BENCH_RELAY, December 2026).
// The acks give what WebRTC's reports do: the round trip (and so the queue building up) and what really got through,
// and a picture too far behind has frames dropped until it catches up.
export class WsMediaSender {
  constructor({ peer, quality = DEFAULT_QUALITY, log = null, onKeyframe = () => {}, onBitrate = () => {}, onRoom = () => {}, onSlow = () => {}, echo = null, now = () => Date.now() }) {
    Object.assign(this, { peer, log, onKeyframe, onRoom, onSlow, echo, now }); // onRoom: the link turned out fast (_judgeRoom)
    this.enabled = false;
    this.waitingForKeyframe = true;
    this.lastKeyframeAsk = -Infinity;
    this.quality = QUALITY[quality] ? quality : DEFAULT_QUALITY;
    this.audioQueue = [];
    this.recent = [];
    this.recentBytes = 0;
    this.worstRtt = 0;      // the longest round trip to the viewer since last asked (takeWorst), ms
    this.fast = [];         // the same for PROVEN_FOR_MS, only those no later one beats (provenSince)
    this.proven = [];       // [time, kbit/s] pictures big enough to say it got through at, lately (provenKbps)
    this.sentLog = [];      // [time, bytes] of the last few seconds (dueKbps)
    this.unsent = [];       // [time, bytes] of frames the encoder gave that weren't sent, in the last second
    this.unsentBytes = 0;
    this.window = { sent: 0, dropped: 0 };
    this.droppedAt = -Infinity; // when a frame was last dropped because the link couldn't keep up
    this.inflight = [];     // [pts, sent at, bytes] of the frames not yet acked, oldest first
    this.acked = [];        // [time, bytes] acked in the last second
    this.ackedBytes = 0;
    this.acks = false;      // this viewer acks
    this.firstFull = false; // as much went out before the first ack as may (_beforeFirstAck), and isn't all acked yet
    this.whole = { sent: Infinity, by: 0, all: 0, spare: 0 }; // the last whole picture sent, and when it should be through (_behindMs, _littleAfter)
    this.sizing = -Infinity; // when a smaller picture was asked for, until it is there (_judgeFirst)
    this.drain = null;      // [time, bytes] of the acks since frames were first held back, until one goes out again (_judgeDrain)
    this.spell = { at: -Infinity, wait: SPELL_MS, rose: false, n: 0, run: null }; // see _trySpell
    this.firsts = null;     // the first acks, until they have said how fast the link is or FIRST_MS is over
    this.rtt = null;        // ms, the newest round trip from an ack
    this.ackAt = -Infinity; // the newest ack,
    this.stallAt = -Infinity; // and when one last came after a wait of STALL_MS or more (stalled)
    this.rtts = [];         // [time, ms] over the last RTT window, for the shortest
    this.counters = { since: now(), bytes: 0, frames: 0 };
    this.totals = { videoFrames: 0, encoded: 0, dropped: 0, keyframes: 0, audioPackets: 0, audioDropped: 0 };
    this.soundLate = false; // sound is being dropped because the picture is too far behind (SOUND_LATE_MS)
    this.bitrate = new BitrateController({
      preset: QUALITY[this.quality], now, sentKbps: () => this.sentKbps(), deliveredKbps: () => this.deliveredKbps(),
      dueKbps: () => this.dueKbps(), provenKbps: () => this.provenKbps(), provenSince: t => this.provenSince(t),
      startAt: RELAY_START_KBPS, floor: RTP_FLOOR_KBPS, holdingBack: () => this.waitingForKeyframe || this.now() - this.droppedAt < 1000,
      offeredKbps: () => this.offeredKbps(), stalled: () => this.stalled(),
      onTarget: kbps => {
        // As MediaSender does: why the picture got sharper or blurrier, in host.log.
        this.log?.info?.(`bitrate ${kbps} kbit/s over the relay (${this.bitrate?.why ?? 'start'}; sending ${Math.round(this.sentKbps() ?? 0)}${this.acks ? `, getting through ${Math.round(this.deliveredKbps() ?? 0)}` : ''}${this.rtt !== null ? `, round trip ${Math.round(this.rtt)} ms` : ''})`);
        onBitrate(kbps);
      },
      onHold: why => this.log?.info?.(`bitrate held at ${this.bitrate.target} kbit/s over the relay (${why}; sending ${Math.round(this.sentKbps() ?? 0)}${this.acks ? `, getting through ${Math.round(this.deliveredKbps() ?? 0)}` : ''})`),
    });
    this.tick = null;
    this.tryAt = this.tryWait = 0; // see _tryLink
  }

  start() {
    if (this.enabled) return;
    this.enabled = true;
    this.waitingForKeyframe = true;
    this.counters = { since: this.now(), bytes: 0, frames: 0 };
    // (`at`: when the first picture has arrived (onAck), not now: a screen that came 0.7 s late, at 500 kbit/s, left its acks past FIRST_MS: no
    // reading, 3993 as the bitrate, and the picture stood still for 5 to 8 s, in 3 of 30 sessions. At 300 that picture takes 2.7 s. 1 January 2027.)
    this.firsts = { at: Infinity, last: 0, min: Infinity, step: null, proven: 0, rtts: [], key: 0, asked: this.now(), base: null, from: 0, head: 0, bytes: 0 }; // see _judgeFirst, _allIn
    this.echo?.(FIRST_ECHO);
    this.askKeyframe('session started');
    // Twice a second: tell the bitrate controller how the link is doing. With acks a round trip is measured about
    // five times a second, and a queue showed in two readings once a second only when it had grown to 170–250 ms.
    this.tick = setInterval(() => this._judge(), JUDGE_MS);
  }

  setQuality(name) {
    if (!QUALITY[name]) return;
    this.quality = name;
    this.bitrate.setPreset(QUALITY[name]);
  }

  // The screen comes at the size asked for from here on.
  sizeThere() { this.sizing = -Infinity; }

  askKeyframe(why) {
    const t = this.now();
    const wait = KEYFRAME_MIN_GAP_MS - (t - this.lastKeyframeAsk);
    if (wait > 0) {
      // Too soon after the last one: ask once the gap is over instead of not at all. A viewer that asks only once
      // (the relay's player) would otherwise wait for a keyframe that never comes: the picture froze for good while
      // sound and input carried on (November 2026).
      this.keyframeTimer ??= setTimeout(() => { this.keyframeTimer = null; if (this.enabled) this._keyframeNow(`${why}, delayed`); }, wait);
      this.keyframeTimer.unref?.();
      return false;
    }
    this._keyframeNow(why);
    return true;
  }

  _keyframeNow(why) {
    this.lastKeyframeAsk = this.now();
    this.log?.debug(`keyframe: ${why}`);
    this.onKeyframe();
  }

  // The pictures are on their way for longer than they should be: nothing large next to them now (Session.clipOut).
  get late() { return this._behindMs(this.now()) > 60; }

  // How much may wait to be sent before frames are dropped: about half a second of the target bitrate.
  get _maxQueued() { return Math.max(256 * 1024, this.bitrate.target * 1000 / 8 / 2); }

  // How far behind the viewer is: how long ago the oldest frame it hasn't acked was sent, less what any frame takes.
  // (For a whole picture and what follows it, counted from when it has had its time on a link as fast as the bitrate: 9 kB are
  // 0.5 s at 150 kbit/s, and the small ones behind it wait that long. Taken for late, they were held back, and to go on took
  // another whole picture, which the next ones waited behind, every 0.8 s.)
  _behindMs(t) {
    if (!this.acks || !this.inflight.length) return 0;
    const at = this.inflight[0][1], { sent, by } = this.whole;
    return t - (at >= sent ? Math.max(at, by) : at) - this._minRtt() - ACK_GAP_MS;
  }

  // A whole picture is on its way, this frame and all that came after it are little next to it, and it has not had the time yet that
  // it takes with everything ahead of it. Held back for being late, as what was sent before the whole one was, a frame of 200 bytes cost another
  // whole one of 62 kB behind the first, which then was the late one: 12 of them in 6 s on a still page at 700 kbit/s, 1 to 3
  // pictures a second (1 January 2027). (With the screen moving they are large, and holding them back lets the queue drain.)
  _littleAfter(t, bytes) {
    const w = this.whole;
    // (Waiting for the next whole one it would only ask for that, which is then held back itself.)
    return !this.waitingForKeyframe && this.inflight.length > 0 && this.inflight[0][1] <= w.sent && bytes <= w.spare && t - w.all - this._minRtt() - ACK_GAP_MS <= MAX_BEHIND_MS;
  }

  // A viewer that acks (every one that takes sound inside video does: they came later), none acked yet, and this frame
  // would put more than FIRST_ACK_BYTES out beyond the first one.
  _beforeFirstAck(bytes) {
    if (!this.peer.av || !this.inflight.length) return false;
    // Once that much was out with no ack: a slow link, or a far one. Nothing more until it has all arrived, or the acks
    // have said how fast the link is (_judgeFirst). Started again at the first ack, a second burst at the same bitrate
    // went after the first: on a 1 Mbit/s link the picture then stood still for another 1.3 s.
    if (this.firstFull) return !this.acks || (this.firsts !== null && this.now() - this.firsts.at < FIRST_MS);
    if (this.acks) return false;
    let out = 0;
    for (let i = 1; i < this.inflight.length; i++) out += this.inflight[i][2];
    return (this.firstFull = out + bytes > FIRST_ACK_BYTES);
  }

  _minRtt() {
    let min = Infinity;
    for (const [, r] of this.rtts) min = Math.min(min, r);
    return Number.isFinite(min) ? min : 0;
  }

  pushVideo({ keyframe, ptsUs, data }) {
    if (!this.enabled) return;
    this.totals.encoded++; // sent or not: see Session._seen
    const t = this.now();
    if (this.peer.bufferedAmount > this._maxQueued || (this._behindMs(t) > MAX_BEHIND_MS && !this._littleAfter(t, data.length)) || this._beforeFirstAck(data.length)) {
      // The link can't keep up: drop this frame, and start again from a keyframe once the queue has drained. Not
      // before: a keyframe asked for now is dropped too, and the next one waits out KEYFRAME_MIN_GAP_MS (on a
      // 1 Mbit/s relay the picture stayed frozen for a second or more after catching up, every time).
      if (!this.waitingForKeyframe) this.log?.debug('relay backed up: dropping frames until it catches up');
      this.window.dropped++;
      this.totals.dropped++;
      this.droppedAt = t;
      this.waitingForKeyframe = true;
      if (this.acks) this.drain ??= [];
      this._unsent(t, data.length);
      return;
    }
    if (this.waitingForKeyframe) {
      if (t - this.sizing < SIZING_MS) { this._unsent(t, data.length); return; }
      if (!keyframe) { this._unsent(t, data.length); this.askKeyframe('waiting for a keyframe'); return; }
      this.waitingForKeyframe = false;
      this.drain = null;
    }
    // Sound waiting goes in the same message as the frame, for a viewer that takes it so: one relay message, not two
    // (each counts against the Worker's free allowance), and the sound waits only until the next frame.
    const audio = this.peer.av && this.audioQueue.length ? audioPayload(this._takeAudio()) : null;
    if (!audio) this._flushAudio();
    const bytes = data.length;
    this.peer._send(T.VIDEO, videoPayload({ keyframe, ptsUs, data, audio }));
    this.inflight.push([ptsUs, t, bytes]);
    const takes = n => t + Math.min(WHOLE_MOST_MS, n * 8 / this.bitrate.target);
    if (keyframe) this.whole = { sent: t, by: takes(bytes), all: takes(this.inflight.reduce((n, f) => n + f[2], 0)), spare: bytes * LITTLE };
    else this.whole.spare -= bytes;
    if (this.inflight.length > 600) this.inflight.shift(); // a viewer that stopped acking
    this.window.sent++;
    this.counters.bytes += bytes;
    this.counters.frames++;
    this.totals.videoFrames++;
    if (keyframe) this.totals.keyframes++;
    this.recent.push([this.now(), bytes]);
    this.recentBytes += bytes;
    this.sentLog.push([t, bytes]);
    while (t - this.sentLog[0][0] > 1000 + DUE_MAX_MS) this.sentLog.shift();
  }

  // The viewer has every frame up to `ptsUs`; it got that one `heldMs` before saying so.
  onAck(ptsUs, heldMs = 0) {
    const t = this.now();
    let i = 0, bytes = 0, sentAt = null;
    while (i < this.inflight.length && this.inflight[i][0] <= ptsUs) {
      if (this.inflight[i][0] === ptsUs) sentAt = this.inflight[i][1];
      bytes += this.inflight[i++][2];
    }
    if (!i) return;
    if (this.firsts?.at === Infinity) Object.assign(this.firsts, { at: t - heldMs, from: this.inflight[0][1], head: bytes });
    if (this.firsts) this.firsts.bytes += bytes;
    if (this.acks && t - Math.max(this.ackAt, this.inflight[0][1]) >= STALL_MS) this.stallAt = t;
    this.ackAt = t;
    // (A first ack that proves FIRST_OK_KBPS at least: a far link, not a slow one. With an empty round trip known, that is taken off and
    // it has to prove what is asked for: one of 1050 to 1600 kbit/s passed for a far one every time, and got its second 101 kB. 1 January 2027.)
    if (!this.acks && sentAt !== null) {
      const base = this.firsts?.base ?? null, took = t - heldMs - this.inflight[0][1];
      if (bytes * 8 / Math.max(1, took - (base ?? 0)) >= (base === null ? FIRST_OK_KBPS : this.bitrate.target * 0.95)) this.firstFull = false;
    }
    if (sentAt !== null) {
      const fastest = this._carried(i, t - heldMs);
      if (fastest) {
        this.proven.push([t, fastest]);
        this._trimProven(t);
        while (this.fast.length && (this.fast.at(-1)[1] <= fastest || t - this.fast[0][0] > PROVEN_FOR_MS)) { if (this.fast.at(-1)[1] <= fastest) this.fast.pop(); else this.fast.shift(); }
        this.fast.push([t, fastest]);
      }
      const carried = this.firsts || this.bitrate.ceilingHinted || this.bitrate.guessing ? fastest : 0;
      if (carried && this.bitrate.ceilingHinted) this.bitrate.noteProven(carried, RELAY_START_KBPS);
      this._judgeFirst(t - heldMs, bytes, t - heldMs - sentAt, carried);
      // (Whatever picture it was: a window opening says as much as the one _tryLink asks for. Round trip and all, so never
      // more than the link carries: less the shortest round trip, a 400 kbit/s link read as 4.7 and over 20 Mbit/s, as every
      // round trip so far had been through a queue.)
      if (carried && this._calm(t) && this.bitrate.noteTried(carried, RELAY_START_KBPS)) this.tryWait = this.tryAt = 0;
    }
    this.inflight.splice(0, i);
    if (!this.inflight.length) { if (this.firstFull) this._allIn(t - heldMs); this.firstFull = false; }
    this.acks = true;
    this.acked.push([t, bytes]);
    this.ackedBytes += bytes;
    this._judgeDrain(t, bytes);
    if (sentAt !== null) {
      this.rtt = Math.max(0, t - sentAt - heldMs);
      this.rtts.push([t, this.rtt]);
      while (this.rtts.length > 1 && t - this.rtts[0][0] > RTT_WINDOW_MS) this.rtts.shift();
    }
    this.known = this.bitrate.known; // (a cut after the last ack, with nothing getting through at all, says nothing about the link)
  }

  // A session's first acks: while frames queue, what came between two arrivals over the time between them is the link's
  // speed. Said by two in a row it is taken at once (BitrateController.noteMeasured), not after the readings that show a
  // queue: those came 1.2-2.6 s in, with up to a second of pictures waiting in the network by then. The two
  // together: the quicker of them said up to 1939 on a 400 kbit/s link (the page is busy as the first picture comes, so
  // that one counts as later than it was and the next as quicker), and the picture was seconds late; together, 378 and 471
  // where the quicker said 389 and 666, 966 for 1104, 1985 for 2193 (400, 1000 and 2000 kbit/s, December 2026). One far
  // quicker than both together (UNEVEN) is Wi-Fi having held everything back for a moment: the next two say.
  // (A still screen's small pictures, held up by Wi-Fi now and then, look the same: 200 kbit/s read off a 50 Mbit/s link, and
  // the session stood there. But its first picture had got through at 1500, and a link doesn't carry less than it has
  // carried: far less than that is the Wi-Fi.)
  _judgeFirst(at, bytes, rtt, carried = 0) {
    const q = this.firsts;
    if (!q || at - q.at > FIRST_MS) { this.firsts = null; return; }
    q.min = Math.min(q.min, rtt);
    q.proven = Math.max(q.proven, carried);
    const step = q.last && rtt - q.min >= FIRST_LATE_MS ? [bytes * 8, Math.max(1, at - q.last)] : null, was = q.step;
    let two = Infinity;
    if (step && was) {
      const both = (step[0] + was[0]) / (step[1] + was[1]);
      if (Math.max(step[0] / step[1], was[0] / was[1]) <= both * UNEVEN) two = both;
    }
    q.last = at;
    q.step = step;
    if (!(Number.isFinite(two) && two >= q.proven * 0.7 && this._firstSays(Math.max(two, q.proven)))) this._judgeRoom(q, bytes, rtt);
  }

  // (All that went out before the first ack is in, and two acks in a row haven't said how fast: what it took, less an empty round trip,
  // is the link's speed. Taken for a far link, one of 1000 kbit/s got a second picture of 101 kB at 1.3 s, in 4 of 8 sessions, and 14
  // pictures a second for 3 to 6 s where the others had 60. 1 January 2027. The first picture and the rest have to say the same,
  // as in _judgeFirst: after a moment of Wi-Fi standing still everything comes at once.)
  _allIn(at) {
    const q = this.firsts;
    if (!q || q.base === null || q.bytes < PROOF_BYTES || at <= q.at) return;
    const rate = (bytes, ms) => bytes * 8 / Math.max(1, ms), all = rate(q.bytes, at - q.from - q.base);
    if (Math.max(rate(q.head, q.at - q.from - q.base), rate(q.bytes - q.head, at - q.at)) <= all * UNEVEN) this._firstSays(Math.max(q.proven, all));
  }

  // Returns whether the link is slower than what it is asked to carry.
  _firstSays(kbps) {
    if (!this.bitrate.noteMeasured(kbps)) return false;
    this.firsts = null;
    // (The picture's size with it, not four seconds later. And nothing until that is there, 20 ms later (sizeThere): what waited
    // for a whole picture asked for one now, and got it at the old size, 101 kB in front of the 23 kB of the new one: 1.2 to 2.1 s
    // of a link of 500 to 700 kbit/s, in 41 of 60 sessions. 1 January 2027.)
    if (this.onSlow(this.bitrate.target, true) && this.waitingForKeyframe) this.sizing = this.now();
    return true;
  }

  // ... and a fast link shows in them too: the first picture, two or three times the size of the next, takes hardly longer
  // than those do. What it had more than they, over how much longer it took, is the link's speed. Started at
  // RELAY_START_KBPS, a link that carries 50 Mbit/s was at the preset's bitrate after 8 s and at 60 frames a second after
  // 10. Should it be wrong, frames queue, and the next two acks say so.
  _judgeRoom(q, bytes, rtt) {
    if (!q.rtts.length) q.key = bytes;
    q.rtts.push(rtt);
    if (q.rtts.length <= ROOM_ACKS) return;
    const [first, ...later] = q.rtts, least = Math.min(...later), more = q.key - this.bitrate.target * 1000 / 8 / 30;
    const steady = Math.max(...later) - least < FIRST_LATE_MS;
    const kbps = q.key && more > PROOF_BYTES ? more * 8 / Math.max(1, first - least) : 0;
    // Once a session: a real one (7 s to 4 Mbit/s, 12 s to 60 frames a second, a still screen) didn't say why it wasn't sure.
    if (q.key) this.log?.info?.(`first pictures over the relay: ${q.key} bytes took ${Math.round(first)} ms, the next ${later.map(Math.round).join(', ')}${kbps ? `: ${Math.round(kbps)} kbit/s` : ''}`);
    q.rtts = [rtt];
    q.key = 0;
    // (A far link's first picture takes a round trip more, its TCP window still small, and jitter hides the rest: where
    // that doesn't say it, half as much again while nothing queues, and the same once more.)
    if (steady && (this.bitrate.noteRoom(kbps) || (this.sentKbps() ?? 0) > this.bitrate.target * 0.6 && this.bitrate.noteRoom(0))) this.onRoom();
  }

  // Frames are held back until those on their way have arrived, and these arrive steadily: at the link's speed, as nothing new goes
  // in. A link that fell from 8 Mbit/s to 500 kbit/s had 550 kB on its way, 9 s of it, and the round trip grew all the while, which put
  // off the next cut (one a round trip) for 7.5 s. That one took it for a stall, to 4.2 Mbit/s, and the next pictures were 5 s more
  // (tools/relaydip.mjs on a made-up link, December 2026). Not a stall: then nothing comes, and after it everything at once.
  _judgeDrain(t, bytes) {
    const d = this.drain;
    if (!d) return;
    d.push([t, bytes]);
    let i = d.length - 1, all = 0, most = 0, gap = 0;
    for (; i > 0 && t - d[i][0] < DRAIN_MS; i--) { all += d[i][1]; most = Math.max(most, d[i][1]); gap = Math.max(gap, d[i][0] - d[i - 1][0]); }
    const ms = t - d[i][0];
    if (ms >= DRAIN_MS && most <= all * DRAIN_EVEN && gap <= ms * DRAIN_EVEN && this.bitrate.noteDrain(all * 8 / ms)) this.onSlow(this.bitrate.target, true);
  }

  // The first `n` frames out have all arrived by `at` (and the ack has come back): the link carries at least that, from any
  // of them on, in that time (kbit/s; 0: too little to say). Told to the bitrate controller while it goes by the viewer's
  // memory of a poor link, or by a guess (guessing), and what a session's first acks are held against.
  _carried(n, at) {
    let bytes = 0, best = 0;
    for (let i = n - 1; i >= 0; i--) {
      bytes += this.inflight[i][2];
      if (bytes >= PROOF_BYTES) best = Math.max(best, bytes * 8 / Math.max(1, at - this.inflight[i][1]));
    }
    return best;
  }

  // The bitrate goes by a guess at what the link carries, and too little moves on screen to show whether it is right
  // (BitrateController.unsure): ask for a whole picture, which a still screen has room for, and see how long it takes.
  // Ever less often, as on a link that is slow each one takes a moment.
  _tryLink() {
    const t = this.now();
    if (!this._calm(t) || this._trySpell(t) || !this.bitrate.unsure || t < this.tryAt) return;
    this.tryWait = Math.min(TRY_MOST_MS, (this.tryWait || TRY_AFTER_MS) * 3);
    this.tryAt = t + this.tryWait;
    this.askKeyframe('to see what the link carries');
  }

  // Cut to less than half of what it was (or of where a session starts): is the weak spell over? As over WebRTC (MediaSender._tryAfresh):
  // a little that says nothing, between two echoes, and what it took is how fast the link is. A whole picture doesn't say
  // it: at 640 wide it is 10 kB, and with the round trip in it a link of 8 Mbit/s and 60 ms reads as 1. A quarter more each second took
  // from 400 to 1187 kbit/s in 15 s there (wrangler dev and Chrome, December 2026). Returns whether one is out, or was sent.
  _trySpell(t) {
    const s = this.spell, b = this.bitrate, best = Math.min(b.preset.kbps, Math.max(b.cutFrom, RELAY_START_KBPS));
    if (s.run && t - s.run.at < SPELL_ANSWER_MS) return true;
    if (!this.echo || !b.lastDecrease || b.target >= best * 0.5) {
      // (Up there, and half a second later still fine: the size that goes with it, not six seconds later.)
      if (s.rose && b.lastDecrease < s.at) this.onSlow(b.target, true);
      s.wait = SPELL_MS;
      s.rose = false;
      return false;
    }
    if (s.run && !s.run.late) { s.run.late = true; s.wait = Math.min(SPELL_MOST_MS, s.wait * 2); } // (no answer to the last one)
    if (!s.rose && t - Math.max(s.at, b.lastDecrease) < s.wait) return true;
    const bytes = Math.max(PROOF_BYTES, Math.min(TRY_BYTES, Math.round(b.target * TRY_FOR_MS / 8)));
    s.at = t;
    s.rose = false;
    s.run = { at: t, best, bytes, lead: SPELL_ECHO + ++s.n, behind: SPELL_ECHO + ++s.n, leadAt: 0, empty: this._minRtt() };
    this.echo(s.run.lead);
    this.echo(null, bytes);
    this.echo(s.run.behind);
    return true;
  }

  noteEcho(n) {
    if (!Number.isFinite(n)) return; // (without a number it answers "still there?", see Session._checkSilent)
    if (n === FIRST_ECHO) { if (this.firsts) this.firsts.base ??= this.now() - this.firsts.asked; return; }
    const s = this.spell, r = s.run, t = this.now(), b = this.bitrate;
    if (n === r?.lead) { r.leadAt = t; return; }
    if (n !== r?.behind) return;
    s.run = null;
    if (b.lastDecrease > r.at) return;
    // (The first held up on its way, the two come back together: never less than all of it took over an empty round trip.)
    const kbps = r.bytes * 8 / Math.max(1, t - (r.leadAt || r.at), t - r.at - r.empty);
    if (b.noteAfresh(kbps, r.best)) { s.rose = true; s.wait = SPELL_MS; } else if (!r.late) s.wait = Math.min(SPELL_MOST_MS, s.wait * 2);
  }

  // Nothing cut or held back for a moment.
  _calm(t) {
    return !this.waitingForKeyframe && !this.firsts && t - Math.max(this.bitrate.lastDecrease, this.droppedAt) >= TRY_AFTER_MS;
  }

  pushAudio({ ptsUs, data }) {
    if (!this.enabled) return;
    this.audioQueue.push({ ptsUs, data: new Uint8Array(data) });
    this.totals.audioPackets++;
    if (this.audioQueue.length >= AUDIO_BATCH) this._flushAudio();
  }

  _takeAudio() {
    const batch = this.audioQueue;
    this.audioQueue = [];
    return batch;
  }

  _flushAudio() {
    if (!this.audioQueue.length) return;
    const batch = this._takeAudio();
    const late = this._behindMs(this.now()) > SOUND_LATE_MS;
    if (late !== this.soundLate) {
      this.soundLate = late;
      if (late) this.log?.info?.(`relay far behind: sound dropped until it catches up (${this.totals.audioDropped} packets so far)`);
    }
    if (late) { this.totals.audioDropped += batch.length; return; }
    // Sound is small: when the link is backed up it waits its turn like the rest, unless it would be too late (above).
    this.peer._send(T.AUDIO, audioPayload(batch));
  }

  _judge() {
    const { sent, dropped } = this.window;
    this.window = { sent: 0, dropped: 0 };
    const total = sent + dropped;
    // Frames dropped to catch up are no news about the link when acks say how far behind the viewer is (they made
    // the cut a deep one: 6 Mbit/s to 375 kbit/s on a 4 Mbit/s link): the round trip below says it instead.
    // Nor are those held back until a viewer that acks has the first one (_beforeFirstAck): a first second with a stall in
    // it read as "71% lost", and what little had gone out by then was remembered as the link's limit: 2.4 Mbit/s and 20
    // frames a second for two minutes, on a link with no limit (PERCH_BENCH_RELAY=0,20,10,900,8000, December 2026).
    let fractionLost = total && !this.acks && !this.peer.av ? dropped / total : 0;
    // A queue that is growing but hasn't overflowed yet is the early sign: ease off before frames have to go.
    if (!fractionLost && this.peer.bufferedAmount > this._maxQueued / 2) fractionLost = 0.12;
    // With acks: the round trip, with the time the oldest frame still out has waited (a stalled link sends no acks
    // at all, and the last round trip would say all is well).
    // (Each round trip once: on a still page no ack comes, and the last one said "late" again every half second. One that has waited
    // for less than that is no news: a few ms said as a round trip made every real one look like a queue.)
    const waits = this.inflight.length ? this.now() - this.inflight[0][1] - ACK_GAP_MS : 0, fresh = this.ackAt !== this.judgedAck;
    this.judgedAck = this.ackAt;
    const rtt = this.acks && this.rtt !== null && (fresh || waits > this.rtt) ? Math.max(this.rtt, waits) / 1000 : undefined;
    if (rtt) this.worstRtt = Math.max(this.worstRtt, rtt * 1000);
    this.bitrate.onReport({ fractionLost, rtt });
    this._tryLink();
  }

  // The longest wait since last asked: to the viewer and back, and this Mac's own way to the relay and back.
  takeWorst() {
    const all = this.worstRtt;
    this.worstRtt = 0;
    return { all, near: this.peer.takeNearWorst?.() ?? 0 };
  }

  // Nothing has been acked for STALL_MS with frames out, or hadn't until a second and a half ago: the link stood still.
  stalled() {
    if (!this.acks) return false;
    const t = this.now();
    return t - this.stallAt < 1500 || (this.inflight.length > 0 && t - Math.max(this.ackAt, this.inflight[0][1]) >= STALL_MS);
  }

  // With acks, what the viewer got over the last second (what is sent only says what went into the relay's backlog).
  deliveredKbps() {
    if (!this.enabled || !this.acks) return null;
    const cutoff = this.now() - 1000;
    let j = 0;
    while (j < this.acked.length && this.acked[j][0] < cutoff) this.ackedBytes -= this.acked[j++][1];
    if (j) this.acked.splice(0, j);
    return this.ackedBytes * 8 / 1000;
  }

  _trimProven(t) { while (this.proven.length && t - this.proven[0][0] > 1500) this.proven.shift(); }

  // The fastest a picture got through since `from`, at most PROVEN_FOR_MS ago; 0: none big enough to say.
  provenSince(from) {
    const least = Math.max(from, this.now() - PROVEN_FOR_MS);
    return this.fast.find(([t]) => t > least)?.[1] ?? 0;
  }

  // The fastest a picture got through in the last second and a half, its round trip and all (so never more than the link
  // carries), or null when none was big enough to say.
  provenKbps() {
    this._trimProven(this.now());
    return this.proven.length ? Math.max(...this.proven.map(p => p[1])) : null;
  }

  // What was sent over the second that deliveredKbps counts the acks of: one round trip and a wait for the ack earlier.
  dueKbps() {
    if (!this.enabled || !this.acks || this.rtt === null) return null;
    const to = this.now() - Math.min(DUE_MAX_MS, this.rtt + ACK_GAP_MS);
    let bytes = 0;
    for (const [at, n] of this.sentLog) if (at > to - 1000 && at <= to) bytes += n;
    return bytes * 8 / 1000;
  }

  // A frame the encoder gave that wasn't sent (dropped, or skipped until a keyframe): counted in offeredKbps.
  _unsent(t, bytes) {
    this.unsent.push([t, bytes]);
    this.unsentBytes += bytes;
  }

  // What the encoder gave to be sent over the last second, sent or not.
  offeredKbps() {
    const sent = this.sentKbps();
    if (sent === null) return null;
    const cutoff = this.now() - 1000;
    let i = 0;
    while (i < this.unsent.length && this.unsent[i][0] < cutoff) this.unsentBytes -= this.unsent[i++][1];
    if (i) this.unsent.splice(0, i);
    return sent + this.unsentBytes * 8 / 1000;
  }

  sentKbps() {
    if (!this.enabled) return null;
    const cutoff = this.now() - 1000;
    let i = 0;
    while (i < this.recent.length && this.recent[i][0] < cutoff) this.recentBytes -= this.recent[i++][1];
    if (i) this.recent.splice(0, i);
    return this.recentBytes * 8 / 1000;
  }

  sample() {
    const t = this.now();
    const secs = Math.max(0.001, (t - this.counters.since) / 1000);
    const out = {
      kbps: Math.round(this.counters.bytes * 8 / secs / 1000),
      fps: Math.round(this.counters.frames / secs),
      target: this.bitrate.target,
      link: this.bitrate.link,
    };
    this.counters = { since: t, bytes: 0, frames: 0 };
    return out;
  }

  stop() {
    this.enabled = false;
    clearTimeout(this.keyframeTimer);
    this.keyframeTimer = null;
    clearInterval(this.tick);
    this.tick = null;
    this.audioQueue = [];
  }
}
