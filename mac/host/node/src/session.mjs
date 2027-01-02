// One viewer's connection, from the WebRTC offer to the end. See docs/PROTOCOL.md, "Control channel: signing in"
// and "Control channel: during a session".
//
// A session starts unauthenticated and stays that way until every check for its route has passed over this exact
// connection's binding value. Until then nothing is sent but sign-in messages: no picture, no sound, and input is
// ignored. The controller ("hub") owns the app and decides which signed-in session is the active one.
import { renewProof, renewProofFits } from '../../../site/js/shared/renew.js';
import { randomBytes } from 'node:crypto';
import { bindingHash, bindProof, quickChallenge, sdpFingerprint } from '../../../site/js/shared/bind.js';
import { toB64url, fromB64url, equalBytes } from '../../../site/js/shared/bytes.js';
import { PROTO, AUTH_TIMEOUT_MS, QUALITY, EDGE_NEEDS_KBPS } from '../../../site/js/shared/proto.js';
import { AuthError } from './auth.mjs';
import { MediaSender, ResolutionGovernor, FpsGovernor, ladderAtLeast, FLOOR_KBPS, ScreenPauses } from './media.mjs';
import { relayDay } from './wsrelay.mjs';
import { ClipSender } from './clipsend.mjs';
import { readAnswer, sessionKeys } from '../../../site/js/shared/wsrelay.js';
import { validateInput, RateLimiter, POINTER_RATE, INPUT_RATE, CONTROL_RATE } from './input.mjs';
import { ROUTE_WORDS } from '../../../site/js/shared/route.js';

const PRESS = /"t":"(?:b|k|rel)"/; // (inside a text its quotes would be escaped)
const HELD_UP_MS = 300;         // a relay round trip this long is said in the log (_seen)
const RELAY_60_KBPS = 700;      // the least link 60 frames a second stay on over the Worker relay (_presetRates),
const RELAY_60_UNREAD = 3000;   // and before its speed has been read
const ANSWER_TIMEOUT_MS = 15000; // offer sent, no answer yet

export const MAX_CONTROL_BYTES = 64 * 1024;
export const MAX_INPUT_BYTES = 4096;
const MAX_EARLY = 64; // input messages kept for one still missing (_numbered)
const LATE_MOVE_MS = 20; // (_moveLater: five more may go by then)
// Two moves as one: where the second went, and how far both.
const joined = (a, b) => a?.dx === undefined || b.dx === undefined ? b : { ...b, dx: a.dx + b.dx, dy: a.dy + b.dy };
export const MAX_CLIP_CHARS = 30000; // clipboard text, either way (the Mac app has the same limit)
// Clipboard images go in pieces of CLIP_PART_CHARS base64 characters, each in its own control message, followed by the
// clip-set or clip that names them. At most MAX_CLIP_IMAGE bytes (the Mac app has the same limit).
export const MAX_CLIP_IMAGE = 20 * 1024 * 1024;
export const CLIP_PART_CHARS = 48 * 1024;
const MAX_CLIP_B64 = Math.ceil(MAX_CLIP_IMAGE / 3) * 4;
const CLIP_WAITING = 48 * 1024; // bytes still to go out, before another piece of one sent from here
const CLIP_PART_RATE = { rate: 400, burst: 600 }; // pieces of an image only; everything else has CONTROL_RATE
const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
export const STATUS_EVERY_MS = 2000;
// A viewer's page pings every 2 s while it is in sight. Silent for this many checks in a row, it is gone (a laptop shut,
// its network lost): over the relay nothing else says so, and one session went on for 14 minutes after its viewer had
// vanished, the screen captured all the while (host.log, December 2026). Checks, not a clock: one that jumps over this
// computer's own sleep must not count. A page that was there after all has to sign in again.
export const QUIET_MS = 7000;
// A page that can renew its path (shared/renew.js) and has gone silent is waited for this long: an iPhone freezes a page that
// is out of sight, and coming back after half a minute meant signing in again.
export const RENEW_WITHIN_MS = 180_000;
export const SILENT_EVERY_MS = 10000;
export const SILENT_CHECKS = 6;
// A page out of sight may be slowed or frozen by its browser, so it gets longer, and is asked for a word at each check
// (an echo, which needs no timer of its own there). Not checked at all, a laptop shut just after its page went out of
// sight kept the screen captured for nobody for over 20 minutes (host.log, 22 December 2026).
export const AWAY_SILENT_CHECKS = 60;
// The page out of sight this long (not a glance at another tab): nobody sees the picture, so the screen is captured once
// a second until it is back (controller.mjs captureFps). Before, 60 pictures a second were captured, encoded and thrown
// away: 54 of 225 minutes of real sessions went by so (host.log, 18 to 22 December 2026).
export const REST_AFTER_MS = 5000;
export const MAX_CODE_TRIES = 3;
export const BYE_REASONS = ['signed-in-elsewhere', 'paused', 'quit', 'idle', 'removed', 'disconnected'];
const ROUTE_TEXT = { passkey: 'passkey', backup: 'backup password', pair: 'pairing', guest: 'guest link' };
const FIRST_STEP = { passkey: 'assert', backup: 'opaque1', pair: 'pair1', guest: 'guest1' };
const CLOSE_DELAY_MS = 250;
// Sharp keeps its detail (a cap on the encoder's quantiser) and its size, so a slow link gets fewer frames instead. But
// a busy screen on a 1 Mbit/s link then got 1 to 3 frames a second, most of a second late: not a picture anyone can
// work with. So while the link is full and fewer than QP_MIN_FPS frames a second get out, the cap gives way a step at a
// time (+7: a frame half the size and more), and it comes back (-3) once frames flow again. With no cap left and still
// too few frames, the size follows the link too, as in the other presets; the cap only comes back once the full size
// has. A still screen is never full, so it keeps (or regains) full detail.
export const QP_MIN_FPS = 10;
const QP_BACK_FPS = 24;
const QP_UP = 7, QP_DOWN = 3, QP_NONE = 51;
// A page of type scrolled at that detail takes this many times what its size does without the cap. At 1280 wide the picture stood still for 7
// to 14 of 38 s on links of 2 and 3 Mbit/s (0.2 to 2.4 in Balanced), and for 0.3 on 4.5 (mini-sharpmid.sh, 1 January 2027).
const SHARP_ROOM = 2.2, SHARP_MOST = 0.8; // ... and never more than this share of the preset's own bitrate
const SHARP_BACK = 1.15;                  // the cap comes back with this much to spare

const seconds = ms => Math.max(1, Math.ceil(ms / 1000));
const cleanLabel = s => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64) : '');

export class Session {
  constructor({ sid, route, label, peer, auth, store, hub, log, now = () => Date.now(), authTimeoutMs = AUTH_TIMEOUT_MS }) {
    Object.assign(this, { sid, route, label, peer, auth, store, hub, log, now });
    this.state = 'new';        // new → offered → connecting → auth → ready → ended
    this.step = null;          // within 'auth': assert | opaque1 | opaque3 | pair1 | pair-cred | code
    this.createdAt = now();
    this.signedInAt = null;
    this.deviceId = null;
    this.bind = null;
    this.media = null;
    this.quality = null;
    this.display = null;
    this.codeTries = 0;
    this.holdsPairing = false;
    this.backupAttempt = null;  // the backup attempt counted at opaque1, taken back once the password is proven
    this.lastInputAt = 0;
    this.viewEdge = null;       // the longest edge of the picture on the viewer's screen, in its pixels (if it said)
    this.otherPath = false;     // it got a new path while it was: see _startAgain
    this.away = false;          // the viewer's page is out of sight: no picture sent ('away')
    this.resting = false;       // away for REST_AFTER_MS: the capture may slow down
    this.needKey = false;       // back from away: nothing sent until a keyframe
    this.pinged = false;        // this viewer pings (older ones may not)
    this.heard = false;         // anything from it since the last check (_checkSilent)
    this.heardAt = 0;           // when it last said something
    this.renewKey = null;       // for a new path, once signed in (shared/renew.js)
    this.renewN = 0;            // the last attempt at one
    this.renews = false;        // its page can use one
    this.pathless = false;      // over the relay: the connection is gone, the session waits for a new one
    this.renewAnswered = false;
    this.renewFrom = 0;
    this.silent = 0;            // checks in a row with nothing from it
    this.governor = new ResolutionGovernor();
    this.qpLift = 0;            // how far Sharp's detail cap has given way to a slow link (see QP_MIN_FPS)
    this.qpLiftFor = null;
    this.qpUntried = false;     // ... before any picture of its own was too much for the link (_fitSharp)
    this.fpsGovernor = new FpsGovernor();
    this.lastSample = null;     // the last status period's measured send rate and frame rate
    this.wantsFocus = true;     // pages from before it was asked don't say
    this.endReason = null;
    this.chain = Promise.resolve();
    this.controlRate = new RateLimiter(CONTROL_RATE);
    this.clipPartRate = new RateLimiter(CLIP_PART_RATE);
    // A copied picture takes what the pictures of the screen leave of the link, at least a quarter of it (clipsend.mjs).
    this.clipOut = new ClipSender({
      send: m => this.state === 'ready' && !this.pathless && this._send(m),
      rate: () => {
        const b = this.media.bitrate.target, rest = b * 0.8 - (this.lastSample?.kbps ?? b);
        // (Directly the pictures don't wait behind it in one queue: twice as much.)
        return this.transport === 'relay' ? Math.min(b / 2, Math.max(b / 4, rest)) : Math.max(b / 2, rest);
      },
      late: () => (this.peer.channels.control.bufferedAmount ?? 0) > CLIP_WAITING || !!this.media.late,
      maxParts: Math.ceil(MAX_CLIP_B64 / CLIP_PART_CHARS), partChars: CLIP_PART_CHARS,
    });
    this.inputRate = new RateLimiter(INPUT_RATE);
    this.pressRate = new RateLimiter(INPUT_RATE);
    this.controlDone = 0; // the last numbered step of signing in acted on, see _onControl
    this.inputDone = 0; // the last numbered input message acted on, see _numbered
    this.inputEarly = new Map(); // number -> message: copies that came before one still missing
    this.pointerRate = new RateLimiter(POINTER_RATE);
    this.micRate = new RateLimiter({ rate: 120, burst: 120 });
    this.stats = { inputDroppedBeforeSignIn: 0, inputForwarded: 0, inputRejected: 0 };
    this.timers = new Set();
    this.subs = [];

    this._timer(() => {
      if (this.state !== 'ready' && this.state !== 'ended') {
        this.log?.info(`sign-in timed out (${this.route})`);
        this._deny('timeout');
      }
    }, authTimeoutMs);
    // A real browser answers within a few seconds; one that never does is only holding a sign-in slot.
    this._timer(() => {
      if (this.state === 'new' || this.state === 'offered') {
        this.log?.info(`no answer from the viewer (${this.route})`);
        this.end('timeout', { sendBye: false });
      }
    }, Math.min(authTimeoutMs, ANSWER_TIMEOUT_MS));

    this.transport = 'webrtc';
    this.ws = null;            // the Worker relay offer made alongside the WebRTC one, if the Mac has a relay
    this.peerSubs = [];
    this._attach(peer);
  }

  // Listens to a peer's channels and state: the WebRTC peer, or the relay peer (wsrelay.mjs) that replaces it when
  // the viewer answers over the Worker relay. Both have the same three channels.
  _attach(peer) {
    const { control, input, pointer } = peer.channels;
    const subs = this.peerSubs = [];
    subs.push(control.stateChanged.subscribe(s => {
      if (s === 'open') this._onControlOpen().catch(e => { this.log?.error('hi failed:', e); this.end('error'); });
      else if (s === 'closed') { if (this._waitsForPath()) this._pathGone(); else this.end('disconnected', { sendBye: false }); }
    }));
    subs.push(control.onMessage.subscribe(d => this._onControl(d)));
    subs.push(input.onMessage.subscribe(d => this._onInput(d, 'input')));
    subs.push(pointer.onMessage.subscribe(d => this._onInput(d, 'pointer')));
    peer.onMicRtp = rtp => this._onMic(rtp);
    const unwatch = peer.onConnectionState(s => {
      if (s === 'failed' || s === 'closed') { if (this._waitsForPath()) this._pathGone(); else this.end('disconnected', { sendBye: false }); }
      // A connection that stalls and comes back: logged, so drops can be told apart from a slow picture.
      else if (s === 'disconnected' && this.signedInAt) {
        this.interruptedAt = this.now();
        this.log?.info('connection interrupted; waiting for it to come back');
      } else if (s === 'connected' && this.interruptedAt) {
        this.log?.info(`connection back after ${((this.now() - this.interruptedAt) / 1000).toFixed(1)} s`);
        this.interruptedAt = null;
      }
    });
    subs.push({ unSubscribe: unwatch });
  }

  // Which way this session's connection runs (shared/route.js), or null while it isn't known yet.
  get path() { return this.peer?.route?.()?.kind ?? null; }

  _detach() {
    for (const s of this.peerSubs) s.unSubscribe?.();
    this.peerSubs = [];
    this.peer.onMicRtp = null;
  }

  get signedIn() { return this.state === 'ready'; }

  _timer(fn, ms, repeat = false) {
    const id = repeat ? setInterval(fn, ms) : setTimeout(() => { this.timers.delete(id); fn(); }, ms);
    this.timers.add(id);
    return id;
  }

  _send(obj) {
    const ch = this.peer.channels.control;
    if (ch.readyState !== 'open') return false;
    try { ch.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  // --- WebRTC setup (driven by src/signaling.mjs) ---

  async offer() {
    if (this.state !== 'new') throw new Error('offer already made');
    const sdp = await this.peer.createOffer();
    if (this.state === 'new') this.state = 'offered';
    return sdp;
  }

  async answer(sdp) {
    if (this.state !== 'offered') return;
    this.state = 'connecting';
    this.ws?.early?.close(); // the relay room opened in case: not needed
    await this.peer.acceptAnswer(sdp);
  }

  // The viewer answered over the Worker relay instead (its network blocks WebRTC). The WebRTC peer is closed and a
  // relay peer takes its place; from here on everything (hi, binding, sign-in, media) is the same, over the relay.
  // `makePeer(keys, answerText)` builds the relay peer (the hub knows the relay's address and secret).
  async answerRelay(text, makePeer) {
    if (this.state !== 'offered' || !this.ws) return;
    this.state = 'connecting';
    const { eph } = readAnswer(text, { sid: this.sid });
    const keys = await sessionKeys(this.ws.privateKey, eph, this.ws.offerText, text, 'mac');
    if (this.state !== 'connecting') return;
    const webrtc = this.peer;
    this._detach();
    webrtc.close();
    this.peer = await makePeer(keys, text);
    this.transport = 'relay';
    if (this.state !== 'connecting') { this.peer.close(); return; }
    this._attach(this.peer);
    this.peer.connect();
  }

  async _onControlOpen() {
    if (this.state === 'ready' && this.pathless) {
      // What the link carried when the viewer last had a picture: where it ran out, what it was cut to, or else the most so far. (By the
      // target at the end each new path began lower than the one before, cut once more in each silence: after a dozen on a 20 Mbit/s
      // link, 3 of 6 Mbit/s and 30 frames a second, for good; January 2027. A limit that was only a memory holds nothing back.)
      const { target, room, byMemory, cut } = this.media.known ?? { target: 0, room: 0, byMemory: false, cut: 0 }; // (none: it never had one)
      const was = this.linkWas = room > 0 && !byMemory ? room : cut ? target : Math.max(target, room, this.linkWas ?? 0);
      // (Cut in the silence: the viewer may be on another network by now, so as with nothing known, unless that is more than is known.
      // Said to the new sender as the link's limit, it kept the first pictures from showing a good link: 12 s to full speed, not 1.)
      const silent = this.media.bitrate.lastDecrease !== cut;
      this.log?.info(`the new path goes by ${Math.round(was)} kbit/s${silent ? ' at most' : ''} (it was at ${target}${room > 0 ? `, limit ${room}${byMemory ? ' by memory' : ''}` : ''}${cut ? ', cut before' : ''})`);
      this.pathless = false;
      this._startMedia();
      const b = this.media.bitrate;
      if (was > 0 && !(silent && was * 0.85 >= b.target)) b.startFrom(Math.max(FLOOR_KBPS, Math.round(was)));
      this.clipOut?.again();
      this._pathBack(this.renewN);
      return;
    }
    if (this.state !== 'connecting') return;
    this.linkedAt = this.now();
    const nonce = randomBytes(32);
    this.bind = await bindingHash(new Uint8Array(nonce), this.peer.offerSdp, this.peer.answerSdp);
    if (this.state !== 'connecting') return;
    this.state = 'auth';
    // A backup sign-in started at the meeting point only has its proof left to give.
    this.step = this.serverLoginState && this.route === 'backup' ? 'opaque3' : FIRST_STEP[this.route];
    this.hiAt = performance.now();
    this._send({ t: 'hi', pv: PROTO, hv: this.hub.hv, nonce: toB64url(nonce), name: this.store.macName, route: this.route });
  }

  // --- control channel ---

  // `copy`: a step of signing in that came a second time, on the pointer channel (_onInput).
  _onControl(data, copy = false) {
    if (this.state === 'ended') return;
    if (typeof data !== 'string' || data.length > MAX_CONTROL_BYTES) return this._protocol('control message too big or not text');
    // Pieces of a clipboard image come many at once; they have their own allowance, for a signed-in viewer only.
    const part = this.state === 'ready' && data.startsWith('{"t":"clip-part"');
    if (!(part ? this.clipPartRate : this.controlRate).take()) return;
    let msg;
    try { msg = JSON.parse(data); } catch { return this._protocol('control message is not JSON'); }
    if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return this._protocol('control message has no type');
    // Numbered (cq): each counts once, whichever way it came first. A copy counts only as the very next one: anything else waits
    // for the control channel, which brings them all, in order.
    if (copy && msg.cq !== this.controlDone + 1) return;
    if (Number.isSafeInteger(msg.cq) && msg.cq > 0) {
      if (msg.cq <= this.controlDone) return;
      this.controlDone = msg.cq;
    }
    // Handlers wait on crypto; run them one at a time, in order.
    let running = false;
    this.chain = this.chain.then(() => { running = this.state === 'ready'; return this._handle(msg); }).catch(e => {
      this.log?.error('control handler failed:', e);
      if (!running) this._deny('error'); // (signed in, one message that went wrong is no reason to end it all)
    });
  }

  _protocol(why) {
    this.log?.info(`protocol error: ${why}`);
    if (this.state === 'ready') return; // a signed-in viewer sending junk is dropped, not cut off
    this._deny('protocol');
  }

  async _handle(msg) {
    if (this.state === 'ended') return;
    if (msg.t === 'bye') {
      // A page that gave up on the connection says why. That this arrived means it still worked, one way at least.
      if (typeof msg.why === 'string' && /^[a-z ]{1,40}$/.test(msg.why)) this.log?.warn(`the viewer gave up: ${msg.why}`);
      return this.end('bye', { sendBye: false });
    }
    if (this.state === 'ready') return this._handleReady(msg);
    if (this.state !== 'auth') return this._protocol(`${msg.t} before hi`);
    // The viewer's screen size (and link), as it was last time, carried by a sign-in message: the picture can start
    // the moment the sign-in completes rather than a round trip later, when the viewer's own 'view' comes.
    const v = msg.view;
    if (v && typeof v === 'object' && Number.isFinite(v.edge)) this.earlyView = { edge: v.edge, ...(Number.isFinite(v.kbps) ? { kbps: v.kbps } : {}), ...(typeof v.pointer === 'boolean' ? { pointer: v.pointer } : {}) };
    if (typeof v?.focus === 'boolean') this.wantsFocus = v.focus;
    // And the quality it is set to: sent after the sign-in, it had the first picture made twice.
    if (v && typeof v === 'object' && typeof v.quality === 'string' && Object.hasOwn(QUALITY, v.quality)) this.earlyQuality = v.quality;
    const expect = { assert: 'assert', opaque1: 'opaque1', opaque3: 'opaque3', pair1: 'pair1', 'pair-cred': 'pair-cred', code: 'code',
      guest1: 'guest1' }[this.step];
    if (msg.t !== expect && !(this.step === 'opaque3' && msg.t === 'opaque-fail')) return this._protocol(`${msg.t} during ${this.step}`);
    if (this.step === 'guest1') return this._guest1(msg);
    const locked = this.auth.lockedFor(this.route);
    if (locked > 0 && this.step !== 'opaque3' && this.step !== 'pair-cred') {
      return this._deny('locked-out', { retryAfter: seconds(locked) });
    }
    switch (this.step) {
      case 'assert': return this._assert(msg);
      case 'opaque1': return this._opaque1(msg);
      case 'opaque3': return this._opaque3(msg);
      case 'pair1': return this._pair1(msg);
      case 'pair-cred': return this._pairCred(msg);
      case 'code': return this._code(msg);
    }
  }


  async _assert(msg) {
    try {
      // One-tap sign-in: the passkey signed the browser's own certificate fingerprint before connecting (bind.js,
      // "quick"). Otherwise it signed this connection's binding, as usual.
      const challenge = msg.quick !== undefined ? await this._quickChallenge(msg.quick) : this.bind;
      const device = await this.auth.verifyAssertion(msg.response, challenge);
      this.deviceId = device.id;
      this.deviceLabel = device.label;
      // (Where the seconds went, for the log: at the tap is once, and behind it the connection was made.)
      const { n, ms } = msg.asked ?? {};
      if (Number.isSafeInteger(n) && n > 0 && Number.isSafeInteger(ms) && ms >= 0) {
        this.askedHow = ` (passkey asked for ${msg.quick !== undefined ? 'at the tap' : 'once connected'}${n > 1 ? `, ${Math.min(n, 99)} times` : ''}, `
          + `${(Math.min(ms, 999_000) / 1000).toFixed(1)} s with the person)`;
      }
    } catch (e) {
      if (!(e instanceof AuthError)) throw e;
      // Refused without counting toward the lockout. A passkey signature can't be guessed, so the lockout is only for
      // the 6-digit code; counting passkey failures would let anyone holding the rendezvous key (an old pairing link,
      // a removed device) keep the owner locked out just by sending rubbish.
      this.log?.info(`passkey sign-in refused: ${e.message}`);
      return this._deny(e.reason);
    }
    this._codeOrDone();
  }

  // The challenge a one-tap sign-in must have signed: over the certificate this viewer's DTLS actually used (the one
  // in the answer it sent, which werift holds it to), a fresh time and a never-seen r. Throws AuthError otherwise.
  async _quickChallenge(q) {
    const fingerprint = sdpFingerprint(this.peer.answerSdp);
    if (!fingerprint) throw new AuthError('bad-proof', 'one-tap sign-in: the answer has no single sha-256 fingerprint');
    let r = null;
    try { r = q && typeof q.r === 'string' ? fromB64url(q.r) : null; } catch {}
    if (!r || r.length !== 16 || !Number.isSafeInteger(q.ts)) throw new AuthError('bad-proof', 'one-tap sign-in: malformed');
    this.auth.useQuickNonce(q.r, q.ts); // throws if stale or seen before
    return quickChallenge(r, q.ts, fingerprint);
  }

  // Backup sign-in started at the meeting point (signaling.mjs): the password's first message came with the hello.
  // Counted against the lockout exactly as _opaque1 counts it. Answers {res} for the offer, or {refuse, retryAfter?}.
  earlyBackup(req) {
    if (this.route !== 'backup' || this.serverLoginState) return { refuse: 'protocol' };
    const attempt = this.auth.attempt('backup');
    const start = this.auth.opaqueLoginStart(req);
    if (!start) {
      this.auth.note('failure', `Backup sign-in refused: malformed request (${this.label})`);
      return attempt.lockedMs ? { refuse: 'locked-out', retryAfter: seconds(attempt.lockedMs) } : { refuse: 'wrong-password' };
    }
    this.backupAttempt = attempt;
    this.serverLoginState = start.serverLoginState;
    return { res: start.loginResponse };
  }

  // The viewer's answer says that the password was right (OPAQUE's last message, which only the right one can make): no failed
  // try then, whether or not a connection comes of it. Signing in still takes the proof made over that (_opaque3).
  passwordProven(fin) {
    if (!this.backupAttempt || !this.serverLoginState || !this.auth.opaqueLoginFinish(this.serverLoginState, fin)) return;
    this.backupAttempt.undo();
    this.backupAttempt = null;
  }

  // The viewer gave up before connecting (signaling.mjs, cancel): after a wrong password, a failed try for the log.
  cancelled(reason) {
    // Answered but not connected: the viewer gave up on this way of connecting (signaling.mjs _cancel).
    if (this.state === 'connecting') return this.end('cancelled', { sendBye: false });
    if (this.state !== 'offered') return;
    if (reason === 'wrong-password' && this.serverLoginState) this.auth.note('failure', `Wrong backup password (${this.label})`);
    this.serverLoginState = null;
    this.log.info(`gave up before connecting: ${reason === 'wrong-password' ? 'the password was wrong' : reason}`);
    this.end('denied', { sendBye: false });
  }

  async _opaque1(msg) {
    // Count the attempt now: the viewer finds out on its own whether the password was right, so it might never
    // tell us. If this attempt is the one that locks the route it still goes ahead (it is the last one allowed);
    // the next one is refused. A proven password takes the count back (see _opaque3).
    const attempt = this.auth.attempt('backup');
    const start = this.auth.opaqueLoginStart(msg.req);
    if (!start) {
      this.auth.note('failure', `Backup sign-in refused: malformed request (${this.label})`);
      return attempt.lockedMs ? this._deny('locked-out', { retryAfter: seconds(attempt.lockedMs) }) : this._deny('wrong-password');
    }
    this.backupAttempt = attempt;
    this.serverLoginState = start.serverLoginState;
    this.step = 'opaque3';
    this._send({ t: 'opaque2', res: start.loginResponse });
  }

  async _opaque3(msg) {
    const state = this.serverLoginState;
    this.serverLoginState = null;
    if (msg.t === 'opaque-fail') {
      this.auth.note('failure', `Wrong backup password (${this.label})`);
      return this._deny('wrong-password');
    }
    const key = this.auth.opaqueLoginFinish(state, msg.fin);
    if (!key) {
      this.auth.note('failure', `Wrong backup password (${this.label})`);
      return this._deny('wrong-password');
    }
    let given = null;
    try { given = typeof msg.proof === 'string' && msg.proof.length <= 64 ? fromB64url(msg.proof) : null; } catch {}
    if (!given || !equalBytes(given, await bindProof(key, 'backup', this.bind))) {
      // The password was right but the proof wasn't made over this connection: something changed the SDP on the way.
      this.auth.note('failure', `Backup sign-in proof did not match this connection (${this.label})`);
      return this._deny('bad-proof');
    }
    // The password is proven: this was not a failed attempt after all. The code still has to be right.
    this.backupAttempt?.undo();
    this.backupAttempt = null;
    this._codeOrDone();
  }

  // A guest: the link itself is the pass (the owner handed it out on purpose). It only ever lets them watch.
  async _guest1(msg) {
    try {
      await this.auth.checkGuestProof(msg.proof, this.bind);
    } catch (e) {
      if (!(e instanceof AuthError)) throw e;
      this.log?.info(`guest refused: ${e.message}`);
      return this._deny(e.reason);
    }
    this.guest = true;
    this._signedIn();
  }

  async _pair1(msg) {
    try {
      await this.auth.checkPairProof(msg.pairId, msg.proof, this.bind, this);
    } catch (e) {
      if (!(e instanceof AuthError)) throw e;
      this.log?.info(`pairing refused: ${e.message}`);
      this.auth.note('failure', `Pairing refused: ${e.reason} (${this.label})`);
      return this._deny(e.reason);
    }
    let options;
    try {
      options = this.auth.creationOptions(this.bind, typeof msg.origin === 'string' ? msg.origin : null);
    } catch (e) {
      if (!(e instanceof AuthError)) throw e;
      this.auth.releasePairing(this);
      this.log?.info(`pairing refused: ${e.message}`);
      return this._deny(e.reason);
    }
    this.holdsPairing = true;
    this.step = 'pair-cred';
    this._send({ t: 'pair-options', options });
  }

  async _pairCred(msg) {
    try {
      this.newDevice = await this.auth.verifyRegistration(msg.response, this.bind);
    } catch (e) {
      if (!(e instanceof AuthError)) throw e;
      this.log?.info(`pairing refused: ${e.message}`);
      this.auth.note('failure', `Pairing refused: new passkey not accepted (${this.label})`);
      return this._deny(e.reason);
    }
    this.newDeviceLabel = cleanLabel(msg.label) || this.label;
    this._codeOrDone();
  }

  // The 6-digit code next, unless the owner switched it off for this route in Setup.
  _codeOrDone() {
    this.provenAt = performance.now();
    if (this.store.codeNeeded(this.route)) return this._askCode();
    this.auth.succeed(this.route);
    return this._complete();
  }

  _askCode() {
    this.step = 'code';
    this._send({ t: 'totp' });
  }

  async _code(msg) {
    const code = typeof msg.code === 'string' ? msg.code.replace(/\s/g, '') : '';
    if (!this.auth.checkTotp(code)) {
      this.codeTries++;
      if (this.auth.codeWasUsed(code)) { // (signed in, dropped, and back before the app shows the next one)
        if (this.codeTries >= MAX_CODE_TRIES) {
          this.auth.note('failure', `Used authenticator code typed again (${ROUTE_TEXT[this.route]} sign-in, ${this.label})`); // (somebody who saw it typed?)
          return this._deny('code-used');
        }
        this._send({ t: 'denied', reason: 'code-used', final: false });
        return;
      }
      const lockedMs = this.auth.fail(this.route, `Wrong authenticator code (${ROUTE_TEXT[this.route]} sign-in, ${this.label})`);
      if (lockedMs > 0) return this._deny('locked-out', { retryAfter: seconds(lockedMs) });
      if (this.codeTries >= MAX_CODE_TRIES) return this._deny('wrong-code');
      this._send({ t: 'denied', reason: 'wrong-code', final: false });
      return;
    }
    this.auth.succeed(this.route);
    this._complete();
  }

  // Signed in (and, on the pairing route, the new device saved).
  _complete() {
    if (this.route === 'pair') {
      // The owner may have cancelled the link (or it ran out) while this viewer was typing the code.
      if (!this.auth.pairingInfo() || this.auth.pairing?.holder !== this) return this._deny('link-expired');
      const dev = { ...this.newDevice, label: this.newDeviceLabel, lastUsedAt: new Date(this.now()).toISOString() };
      this.store.addDevice(dev);
      this.auth.consumePairing(this);
      this.holdsPairing = false;
      this.deviceId = dev.id;
      this.deviceLabel = dev.label;
      this.store.activity('pairing', `New device paired: ${dev.label}`);
      this._send({ t: 'paired', name: this.store.macName, credentialId: dev.id });
    } else if (this.deviceId) {
      this.store.updateDevice(this.deviceId, { lastUsedAt: new Date(this.now()).toISOString() });
    }
    this._signedIn();
  }

  _signedIn() {
    if (this.state === 'ended') return; // (while the proof was being checked: a guest whose link just stopped came back to life)
    this.state = 'ready';
    this.step = null;
    this.signedInAt = this.now();
    this.lastInputAt = this.now();
    const how = this.route === 'backup' ? 'the backup password' : this.route === 'pair' ? 'a new passkey' : 'a passkey';
    const who = this.deviceLabel && this.deviceLabel !== this.label ? `${this.label} (${this.deviceLabel})` : this.label;
    this.store.activity(this.guest ? 'guest' : 'sign-in', this.guest ? `A guest started watching: ${this.label}` : `Signed in with ${how}: ${who}`);
    // How long the person's part took, for a slow sign-in: the passkey or password after the hi, then the code.
    const took = this.provenAt ? `, proven ${((this.provenAt - this.hiAt) / 1000).toFixed(1)} s after the hi${this.askedHow ?? ''}`
      + (this.store.codeNeeded(this.route) ? `, the code ${((performance.now() - this.provenAt) / 1000).toFixed(1)} s later` : ', no code asked for') : '';
    this.log?.info(`signed in (${this.route})${took}`);
    const path = this.peer.route?.();
    if (path) this.log?.info(`route: ${ROUTE_WORDS[path.kind].toLowerCase()} (${path.local} ↔ ${path.remote})` +
      `${this.linkedAt ? `, up ${((this.linkedAt - this.createdAt) / 1000).toFixed(1)} s after the hello` : ''}`);
    // Which H.264 profile this viewer agreed to, known before the Mac is asked for a picture (over the Worker
    // relay, by the answer's high: 1).
    this.videoProfile = this.relayHevc ? 'hevc' : this.peer.videoProfile === 'high' || this.relayHigh ? 'high' : 'baseline';
    const info = this.guest ? this.hub.guestSignedIn(this) : this.hub.sessionSignedIn(this);
    this.quality = info.quality;
    this._presetRates();
    this.display = info.display.id;
    this.mediaOptions = {
      quality: this.quality,
      log: this.log,
      onKeyframe: () => this.hub.keyframe(this),
      onBitrate: kbps => this.hub.bitrate(this, kbps),
      echo: this.guest ? null : (n, bytes) => this._send(bytes ? { t: 'nothing', d: '0'.repeat(bytes) } : { t: 'echo', n }),
      ask: this.peer.ask ? answered => this.peer.ask(answered) : null,
      nudge: () => this.peer.nudge?.(),
      spares: this.peer.spares ?? null,
      // (The frame rate is chosen again: 60 at once where the link has room, not after four readings two seconds apart.)
      onRoom: () => {
        if (this.guest) return;
        const fps = this.captureFps();
        this._presetRates();
        if (this.captureFps() !== fps) this.hub.fpsChanged(this);
      },
      onSlow: (kbps, sure) => this._fitLink(kbps, sure),
    };
    this.media = this._makeMedia();
    this.renewKey = toB64url(randomBytes(32));
    this._send({ t: 'ready', name: this.store.macName, hv: this.hub.hv, ...info, renew: this.renewKey });
    this.media.start();
    if (this.earlyView && !this.guest) this._handleReady({ t: 'view', ...this.earlyView });
    // Rates are measured over each status period. A status sent early because something changed (capture started,
    // a permission, the lock) repeats the last measurement: measuring over a few milliseconds would show nonsense.
    this._timer(() => {
      if (this.pathless) return;
      this.lastSample = this.media.sample();
      const sharp = this.guest ? null : this._followLink(this.lastSample);
      if (sharp === 'size') this.hub.captureChanged(this); else if (sharp) this.hub.maxQpChanged?.(this);
      // A link that can't carry this picture size at full frame rate gets a smaller picture (and the size comes back
      // when the link does), except in a preset that holds its size (Sharp): there it gets fewer frames instead.
      if (!this.guest) {
        const target = this.media.bitrate.target;
        const sized = this._fitSize(target);
        const fps = this.fpsGovernor.fps, need30 = this.governor.need(this.captureEdge());
        // Today's relay allowance for 60 frames a second used up during the session: 30 from now.
        const capped = this.transport === 'relay' && this.relayCap > relayDay.maxFps();
        if (capped) { this._presetRates(); this.log?.info('relay: 30 frames a second from now (today\'s allowance for 60 is used)'); }
        const timed = this.fpsGovernor.update(target, need30, this.media.bitrate.unspent) !== undefined;
        if (this.fpsGovernor.fps > fps) this.media.bitrate.rampUp(this.fpsGovernor.need60(need30) * 1.3);
        if (sized || capped) this.hub.captureChanged(this); else if (timed) this.hub.fpsChanged(this);
      }
      // (Not to a page out of sight, or one that has gone quiet: they pile up, and all have to arrive before the answer it waits
      // for once it is back. An iPhone gave up on two living connections that way, host.log, 25 December 2026.)
      if (!this.away && !this._quiet()) this.sendStatus();
    }, STATUS_EVERY_MS, true);
    this._timer(() => this._checkSilent(), SILENT_EVERY_MS, true);
    if (!this.guest) this._watchIdle(); // a guest never sends input; the link's own time limit ends their watching
    if (!this.hub.permissions.screen) this.sendError('no-screen-permission', 'The Mac has not allowed Perch to record the screen yet.');
  }

  // The largest picture worth sending: what the quality preset allows, and no more than the viewer's screen shows.
  wantedEdge() {
    const preset = QUALITY[this.quality] ?? QUALITY.balanced;
    return this.viewEdge ? Math.min(preset.maxEdge, ladderAtLeast(this.viewEdge)) : preset.maxEdge;
  }

  // Frames a second to capture at right now: 60 on a link with room for it (presets that allow it), else 30.
  captureFps() {
    return this.fpsGovernor.fps;
  }

  // The size that goes with the bitrate, by what the last period showed. Returns whether it changed.
  _fitSize(target) {
    const edge = this.captureEdge();
    if (this._holdsSize() || this.governor.update(target, this.wantedEdge(), this.lastSample) === undefined) return false;
    this.log?.info?.(`picture at most ${this.captureEdge()} wide (${this.lastSample.fps} frames a second, ${this.lastSample.kbps} kbit/s of ${target})`);
    if (this.captureEdge() > edge) this.media.bitrate.makeRoom(this.governor.from(this.captureEdge()));
    return true;
  }

  // The session's first picture said how slow the link is: a smaller one at once, in place of what is left of it. Or a weak spell
  // is over: the size that goes with the speed found.
  _fitLink(kbps, sure) {
    if (this.guest) return false;
    const sized = !this._holdsSize() && this.governor.fitNow(kbps, this.wantedEdge(), sure) !== undefined;
    const relay = this.transport === 'relay';
    if (relay) { this.relayRead = true; this.fpsGovernor.floor = RELAY_60_KBPS; }
    const timed = this.fpsGovernor.fitNow(kbps, this.governor.need(this.captureEdge()), relay) !== undefined;
    if (sized) this.log?.info?.(`picture at most ${this.captureEdge()} wide (the link carries ${kbps} kbit/s)`);
    if (sized) this.hub.captureChanged(this, kbps); else if (timed) this.hub.fpsChanged(this, kbps);
    return sized;
  }

  // What to capture at right now: wantedEdge, less if the link can't carry it (unless the preset holds its size).
  captureEdge() {
    if (this._holdsSize()) return this.wantedEdge();
    return Math.min(this.wantedEdge(), this.governor.cap ?? Infinity);
  }

  // The coarsest the encoder may go (H.264 quantiser), or undefined for no limit beyond its own.
  captureMaxQp() {
    const base = this._preset().maxQp;
    if (!base) return undefined;
    const qp = base + (this.qpLiftFor === this.quality ? this.qpLift : 0);
    return qp >= QP_NONE ? undefined : qp;
  }

  // See QP_MIN_FPS. True when the cap moved.
  _adjustQp(sample) {
    const base = this._preset().maxQp;
    if (this.qpLiftFor !== this.quality) { this.qpLiftFor = this.quality; this.qpLift = 0; this.qpUntried = false; }
    if (!base || !sample || !(sample.target > 0)) return false;
    const before = this.qpLift;
    const full = sample.kbps >= 0.7 * sample.target;
    if (full && sample.fps < QP_MIN_FPS && base + this.qpLift < QP_NONE) this.qpLift = Math.min(QP_NONE - base, this.qpLift + QP_UP);
    // (Left off only because the link was slow, and it isn't: all of it at once. In steps, a link of 30 Mbit/s had it after 14 s.)
    else if (this.qpUntried && this.qpLift > 0 && this._carriesFull(SHARP_BACK) && (this.governor.cap ?? Infinity) >= this.wantedEdge()) this.qpLift = 0;
    else if (sample.fps >= QP_BACK_FPS && this.qpLift > 0 && this._carriesFull(SHARP_BACK) && (this.governor.cap ?? Infinity) >= this.wantedEdge()) this.qpLift = Math.max(0, this.qpLift - QP_DOWN);
    if (this.qpLift === before) return false;
    this.qpUntried = false;
    this.log?.info(`detail cap ${this.captureMaxQp() ? `QP ${this.captureMaxQp()}` : 'off'} (${sample.fps} frames a second at ${sample.kbps} kbit/s of ${sample.target})`);
    return true;
  }

  // Whether the link, as far as it is known, carries this preset's full size and detail.
  _carriesFull(room = 1) {
    const needs = Math.min(this.governor.from(this.wantedEdge()) * SHARP_ROOM, this._preset().kbps * SHARP_MOST);
    return !(this.media?.bitrate.target < needs * room);
  }

  // Sharp as the link changes, once a status period: what moved, 'size' or 'qp', or null.
  _followLink(sample) {
    if (!this._holdsSize() || this._carriesFull()) return this._adjustQp(sample) ? 'qp' : null;
    const edge = this.captureEdge();
    this._fitSharp();
    return this.captureEdge() === edge ? 'qp' : 'size';
  }

  // Sharp on a link known to be too slow for it, chosen there or slower since: no cap, and the size that fits, at once. Its first
  // whole picture at full size and detail took 3.7 s at 539 kbit/s, and the cap then gave way a step every two seconds.
  _fitSharp() {
    const p = this._preset();
    if (this.guest || !p.holdSize || !p.maxQp || this._carriesFull()) return;
    this.qpLiftFor = this.quality;
    this.qpLift = QP_NONE - p.maxQp;
    this.qpUntried = true;
    this.governor.fitNow(this.media.bitrate.target, this.wantedEdge());
    this.log?.info(`detail cap off, at most ${this.captureEdge()} wide (the link carries ${this.media.bitrate.target} kbit/s)`);
  }

  _preset() { return QUALITY[this.quality] ?? QUALITY.balanced; }

  // Sharp holds its size while it has any detail cap left (see QP_MIN_FPS).
  _holdsSize() {
    const p = this._preset();
    return !!p.holdSize && !(p.maxQp && this.captureMaxQp() === undefined);
  }

  _presetRates() {
    const p = this._preset();
    // Over the relay Worker every frame counts against the Worker's free daily allowance: 60 frames a second there
    // only while today's use is light (wsrelay.mjs relayDay), 30 after that, whatever the preset.
    // Else 60 on a slow link too: at 30 a flicked page moves on by more than Apple's encoder looks for it (about 100 px at 1280 wide),
    // and the first picture of every flick is a whole new one. By the relay at 2 Mbit/s the longest pause in a scroll was 350 ms, and
    // 90 at 60; a film came no worse, direct or by the relay (1 January 2027). Only by a relay slower than RELAY_60_KBPS, where
    // everything waits in one TCP connection, 60 stood still for whole seconds (400 and 700 kbit/s): so there the first reading
    // decides (_fitLink), and until then it takes a start that is sure to be enough.
    const relay = this.transport === 'relay';
    const cap = this.relayCap = relay ? relayDay.maxFps() : Infinity;
    Object.assign(this.fpsGovernor, { floor: !relay ? 0 : this.relayRead ? RELAY_60_KBPS : RELAY_60_UNREAD, times: 0 });
    const min = Math.min(p.fps, relay ? 30 : cap);
    this.governor.setFps(min);
    this.fpsGovernor.set(min, Math.min(p.maxFps ?? p.fps, cap), relay && !this.media ? null : {
      targetKbps: this.media?.bitrate.target ?? p.kbps, need30: EDGE_NEEDS_KBPS[this.captureEdge()] ?? 0,
      clean: !!this.media?.bitrate.unspent,
    });
  }

  _watchIdle() {
    // idleMinutes 0 is "Never": the session stays however long nothing is typed or clicked. The setting can change
    // during a session, so the limit is read at every check (and a session that started on "Never" checks twice a
    // minute, in case it's changed).
    const idleMs = () => this.store.settings.idleMinutes * 60000;
    const check = () => {
      if (this.state !== 'ready') return;
      const limit = idleMs();
      if (limit > 0 && this.now() - this.lastInputAt >= limit) this.end('idle');
    };
    this._timer(check, Math.max(50, Math.min(30000, (idleMs() || 120000) / 4)), true);
  }

  // See SILENT_EVERY_MS and AWAY_SILENT_CHECKS.
  // Over the Worker relay, whole frames go over the WebSocket instead of RTP (wsrelay.mjs).
  _makeMedia() {
    const o = { ...this.mediaOptions, quality: this.quality };
    return this.peer.createMediaSender ? this.peer.createMediaSender(o)
      : new MediaSender({ video: this.peer.videoSender, audio: this.peer.audioSender, ...o });
  }
  _startMedia() { this.media = this._makeMedia(); this.media.start(); }

  // --- a new path for this session (shared/renew.js; the messages come by signaling.mjs) ---

  // True for a message this session's own viewer made, and for each attempt only once.
  async renewFits(part, { n, proof, sdp }) {
    const fresh = () => this.state === 'ready' && !!this.renewKey && Number.isInteger(n) && (part === 'ask' ? n > this.renewN : n === this.renewN && !this.renewAnswered);
    if (!fresh() || !await renewProofFits(proof, this.renewKey, part, this.sid, n, sdp) || !fresh()) return false;
    if (part === 'ask') { this.renewN = n; this.renewAnswered = false; } else this.renewAnswered = true;
    return true;
  }

  async renewOffer(n) {
    this.log?.info('the viewer lost its path: making a new one');
    this.renewFrom = this.now();
    const sdp = await this.peer.renewOffer();
    return { sdp, proof: await renewProof(this.renewKey, 'offer', this.sid, n, sdp) };
  }

  async renewAnswer(n, sdp) {
    // (Said, as at the sign-in: two that failed on 27 December 2026 couldn't be told from two that were never answered.)
    const count = re => (sdp.match(re) ?? []).length;
    this.log?.info(`its answer to the new path: viewer addresses: host ${count(/ typ host\b/g)} (${count(/ \S+\.local \d+ typ host\b/g)} by name only), STUN ${count(/ typ srflx\b/g)}, TURN ${count(/ typ relay\b/g)}`);
    try {
      await this.peer.renewAnswer(sdp);
    } catch (e) {
      // (The page tries again, or signs in again. This session waits for it as for any silent viewer: _checkSilent.)
      if (n === this.renewN) this.log?.info(`no new path: ${e.message}`);
      return;
    }
    if (this.state === 'ready' && n === this.renewN) this._pathBack(n);
  }

  // Over the Worker relay: a new room with new keys, in place of the one that closed. The proofs cover both sides' key texts, so
  // it is the same two ends as at the sign-in.
  async renewRelayOffer(n) {
    this.log?.info('the viewer lost its path: making a new one by the relay');
    this.renewFrom = this.now();
    const ws = await this.hub.relayOffer(this);
    if (!ws) throw new Error('no relay');
    return { ws, proof: await renewProof(this.renewKey, 'offer', this.sid, n, ws) };
  }

  async renewRelayAnswer(n, text) {
    const { eph } = readAnswer(text, { sid: this.sid });
    const peer = await this.hub.relayPeer(this, await sessionKeys(this.ws.privateKey, eph, this.ws.offerText, text, 'mac'), text);
    if (this.state !== 'ready' || n !== this.renewN) { peer.close(); return; }
    const old = this.peer;
    this._detach();
    this._pathGone();
    old.close();
    this.peer = peer;
    this._attach(peer); // its control channel opening goes on in _onControlOpen
    peer.connect();
  }

  // The relay connection closed under a viewer that can make a new one: the session stays, for as long as for a silent one.
  _waitsForPath() { return this.state === 'ready' && this.renews && this.transport === 'relay'; }

  _pathGone() {
    if (this.pathless) return;
    this.pathless = true;
    this.log?.info('the relay connection ended: waiting for its viewer');
    this.media.stop();
    this._rest();
  }

  // Nobody can be seeing the picture: the screen is captured once a second until there is a sign of the viewer.
  _rest() {
    if (this.resting) return;
    this.resting = true;
    this.hub.restChanged(this);
  }
  _unrest() {
    if (!this.resting || this.away) return false;
    this.resting = false;
    return this.hub.restChanged(this);
  }

  _pathBack(n) {
    this.log?.info(`new path after ${((this.now() - this.renewFrom) / 1000).toFixed(1)} s (${this.path ?? '?'})`);
    this.heard = true;
    this.heardAt = this.now();
    this.silent = 0;
    this._send({ t: 'renewed', n });
    this.peer.nudge?.();
    // (Over the relay, what was said in between is lost.)
    this.saidDisplay = this.transport === 'relay' && !this.guest;
    this.sendStatus(this.saidDisplay ? this.hub.standing?.(this) : {});
    // (Out of sight nothing is sent that could measure it: then, once it is back.)
    if (this.away) this.otherPath = true;
    const other = !this.away && this._startAgain('new path');
    if (!this.away) { this.needKey = true; if (!this._unrest() && !other) this.media?.askKeyframe('new path'); }
  }

  // The link may be another one now: its speed, and with it the picture's size, found out again (MediaSender.startAgain; over the
  // relay a new path has a sender of its own). True when that alone brings a new capture, and so a whole picture.
  _startAgain(why) {
    if (!this.media?.startAgain) return false;
    const edge = this.captureEdge(), fps = this.captureFps();
    this.media.startAgain(why);
    if (this.guest) return false;
    this.governor.reset();
    this._presetRates();
    if (this.away || this.resting) return false; // (the capture that follows takes the size along)
    if (this.captureEdge() !== edge) { this.hub.captureChanged(this); return true; }
    if (this.captureFps() !== fps) this.hub.fpsChanged(this);
    return false;
  }

  _checkSilent() {
    if (this.state !== 'ready') return;
    this.silent = this.heard || !(this.pinged || this.pathless) ? 0 : this.silent + 1;
    this.heard = false;
    if (this.away && this.pinged) this._send({ t: 'echo' });
    const most = this.renews ? RENEW_WITHIN_MS / SILENT_EVERY_MS : this.away ? AWAY_SILENT_CHECKS : SILENT_CHECKS;
    if (this.silent === 1) this.hub.input(this, { t: 'rel' }); // (nobody to let go of what is held down)
    if (this.silent && this.renews) this._rest();
    if (this.silent < most) return;
    this.log?.info(`nothing from the viewer for ${Math.round(most * SILENT_EVERY_MS / 1000)} s: taken as gone`);
    this.end('disconnected', { sendBye: false });
  }

  // --- during a session ---

  // What the viewer showed over the last stretch (its stats.js seenReport, every 20 s): one line in the log, so a
  // session can be judged by what was on the screen, not only by what was sent. At most one every 10 s.
  _seen(msg) {
    const t = this.now();
    if (t - (this.lastSeenAt ?? -Infinity) < 10000) return;
    this.lastSeenAt = t;
    const n = (x, max) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= max ? x : null);
    const fps = n(msg.fps, 1000), kbps = n(msg.kbps, 1e6);
    if (fps === null || kbps === null) return;
    const w = n(msg.w, 1e5), h = n(msg.h, 1e5), loss = n(msg.loss, 100), fz = n(msg.fz, 1e5), fzMs = n(msg.fzMs, 1e7);
    const jb = n(msg.jb, 1e5), dec = n(msg.dec, 1e5), ping = n(msg.ping, 1e5), secs = n(msg.s, 3600);
    const parts = [`${fps} fps${w && h ? ` at ${w}x${h}` : ''}, ${kbps} kbit/s`];
    // How many left here in the same stretch: fewer shown than sent is the link or the viewer, few sent is this side.
    // And how many the encoder gave: more given than sent is frames dropped on this side because the link was behind
    // (the relay's catch-up, the pacer's); as many given as sent, and no word from the app about the encoder throwing
    // pictures away, is a screen that changed only that often (a 30 fps video, December 2026).
    const sent = this.media?.totals?.videoFrames, encoded = this.media?.totals?.encoded, was = this.sentAtSeen;
    if (sent !== undefined) this.sentAtSeen = { t, sent, encoded };
    if (was && t > was.t && sent >= was.sent) {
      const rate = n => (n * 1000 / (t - was.t)).toFixed(1);
      const notSent = encoded !== undefined && was.encoded !== undefined ? (encoded - was.encoded) - (sent - was.sent) : 0;
      parts.push(`${rate(sent - was.sent)} sent a second${notSent * 1000 / (t - was.t) >= 0.5 ? ` of ${rate(encoded - was.encoded)} encoded` : ''}`);
    }
    if (loss !== null) parts.push(`loss ${loss}%`);
    if (fz !== null) parts.push(`${fz} freeze${fz === 1 ? '' : 's'}${fz && fzMs !== null ? ` (${(fzMs / 1000).toFixed(1)} s)` : ''}`);
    // When each was, from signing in, and whether pictures came and left here then (media.mjs Gaps).
    if (fz && Array.isArray(msg.fzAgo) && this.media?.gapsAround) {
      const at = msg.fzAgo.slice(0, 5).map(x => n(x, 60000)).filter(x => x !== null).map(ago => {
        const g = this.media.gapsAround(ago);
        return `${Math.max(0, Math.round((t - ago - this.signedInAt) / 1000))} s in, ${g.came || g.left ? `${g.came} ms without one from the screen, ${g.left} without one leaving` : 'none missing here'}${g.echo === undefined ? '' : g.echo === null ? ', no echo back then' : `, an echo took ${g.echo} ms (usually ${g.usual})`}`;
      });
      if (at.length) parts.push(`frozen ${at.join('; ')}`);
    }
    const still = this.pauses?.take();
    if (still?.count) parts.push(`the screen itself paused ${still.count} time${still.count === 1 ? '' : 's'} (${(still.ms / 1000).toFixed(1)} s)`);
    if (jb !== null) parts.push(`jitter buffer ${jb} ms`);
    if (dec !== null) parts.push(`decode ${dec} ms`);
    // (The page's ping is its last one: 587 ms once, and nothing to say for how long. The sender's echoes go several times a second.)
    const slowest = Math.round(this.media?.takeSlowest?.() ?? 0);
    if (ping !== null) parts.push(`ping ${ping} ms${slowest > ping ? `, at worst ${slowest}` : ''}`);
    // Over the relay: the viewer's half of the way (connection.js relayLegs).
    const leg = n(msg.leg, 1e5), near = n(msg.near, 1e5);
    if (leg !== null) parts.push(`relay ${leg} ms from the viewer${near !== null ? ` (one opened by it: ${near} ms)` : ''}`);
    // A hold-up, and whether it was on this side of the relay: the viewer's Wi-Fi or this one's is worth knowing.
    const wait = this.media?.takeWorst?.();
    if (wait && wait.all >= HELD_UP_MS) parts.push(`held up for up to ${Math.round(wait.all)} ms (this Mac's own way to the relay: ${Math.round(wait.near)} ms)`);
    // Sound over the relay, as the viewer hears it (viewer.js _soundState).
    const SOUND = { on: 'sound playing', paused: 'sound paused by the browser until a tap', none: 'no sound: this browser can\'t decode it', muted: 'sound muted in the viewer' };
    if (typeof msg.snd === 'string' && SOUND[msg.snd]) {
      const got = n(msg.sndN, 1e6), gaps = n(msg.sndG, 1e4), cuts = n(msg.sndC, 1e4), hold = n(msg.sndH, 1e4);
      parts.push(`${SOUND[msg.snd]}${msg.snd === 'on' && got !== null ? ` (${got} packets${msg.sndW === true ? ', decoded by the page' : ''}${gaps ? `, ran out ${gaps}×` : ''}${cuts ? `, ${cuts} shortened` : ''}${hold ? `, ${hold} ms kept waiting` : ''})` : ''}`);
    }
    if (typeof msg.page === 'string' && /^[0-9a-f]{8,16}$/.test(msg.page)) parts.push(`page ${msg.page.slice(0, 8)}`);
    this.log?.info(`viewer showed${secs ? ` (${secs} s)` : ''}: ${parts.join(', ')}`);
  }

  // Nothing from the viewer for a while, though its page pings every 2 s.
  _quiet() { return this.pinged && this.now() - this.heardAt > QUIET_MS; }

  _handleReady(msg) {
    const quiet = this._quiet();
    this.heard = true;
    this.heardAt = this.now();
    if (quiet) { this.peer.nudge?.(); this._unrest(); this._timer(() => this.sendStatus(), 50); }
    if (msg.t === 'ping') this.pinged = true;
    // A guest may only keep the connection alive and ask for a fresh picture; everything else is the owner's.
    if (this.guest && msg.t !== 'ping' && msg.t !== 'keyframe' && msg.t !== 'away' && msg.t !== 'renews' && msg.t !== 'no-hevc') return;
    switch (msg.t) {
      case 'ping':
        if (Number.isFinite(msg.n) && Number.isFinite(msg.ts)) this._send({ t: 'pong', n: msg.n, ts: msg.ts });
        return;
      case 'echo': this.media.noteEcho?.(msg.n); return;
      case 'renews':
        if (this.renewKey) { this.renews = true; if (this.transport !== 'relay') this.peer.waitMs = RENEW_WITHIN_MS; }
        // (Once it has a path again: how much of a long freeze was spent noticing, and how much finding a new one.)
        if (Number.isFinite(msg.quiet) && Number.isFinite(msg.took)) {
          this.log?.info(`the viewer had heard nothing for ${(msg.quiet / 1000).toFixed(1)} s when it asked for a new path (${/^[a-z ]{1,20}$/.test(msg.why) ? msg.why : 'the browser said so'}), and had one ${(msg.took / 1000).toFixed(1)} s later`);
        }
        return;
      case 'quality':
        if (typeof msg.preset !== 'string' || !Object.hasOwn(QUALITY, msg.preset) || msg.preset === this.quality) return;
        this.quality = msg.preset;
        this.media.setQuality(msg.preset);
        this.governor.reset();
        this._presetRates();
        this._fitSharp();
        // (The others too begin at the size the link carries: at 1200 kbit/s a whole picture 1280 wide first stood still for 2 s, the size after it 0.4.)
        if (!this.guest && !this._holdsSize()) this.governor.fitNow(this.media.bitrate.target, this.wantedEdge());
        this.hub.qualityChanged(this);
        return;
      case 'hide':
        // The Mac's own screen black and its speakers off, or back.
        if (typeof msg.on === 'boolean') this.hub.setHidden?.(this, msg.on);
        return;
      case 'levels':
        // The owner's sound sliders: the Mac's speakers (0–1) and what is sent here (0–1.5).
        this.hub.setLevels?.(this, {
          speakers: Number.isFinite(msg.speakers) ? Math.min(1, Math.max(0, msg.speakers)) : undefined,
          stream: Number.isFinite(msg.stream) ? Math.min(1.5, Math.max(0, msg.stream)) : undefined,
        });
        return;
      case 'view': {
        // How big the picture is on the viewer's screen: no point sending more pixels than that. And whether the pointer should
        // be in it (pointer: false: the viewer draws it itself, from `cur` and `curat` messages).
        if (!Number.isFinite(msg.edge)) return;
        const before = this.captureEdge(), drew = this.drawsPointer;
        if (typeof msg.pointer === 'boolean') this.drawsPointer = !msg.pointer;
        // Whether it wants to hear if a click left the Mac waiting for typing (one with a keyboard of its own doesn't).
        if (typeof msg.focus === 'boolean' && msg.focus !== this.wantsFocus) { this.wantsFocus = msg.focus; this.hub.focusWanted?.(); }
        const first = this.viewEdge == null;
        this.viewEdge = Math.min(8192, Math.max(320, Math.round(msg.edge)));
        this.log?.debug(`view: ${this.viewEdge} pixels${first ? ' (first)' : ''}`);
        // With the first, what the viewer's link carried last time (it remembers 'room' from status messages).
        // And with the first, the picture's size is known: 60 frames a second at once if the start has room for them
        // there. Judged before it, against the whole display (2560 pixels across, which needs 6 Mbit/s at 60), a
        // 1280-pixel picture on a fast link started at 30 and waited out four readings, eight seconds, for 60.
        if (first && this.media) {
          if (Number.isFinite(msg.kbps)) this.media.bitrate.startFrom(Math.max(FLOOR_KBPS, Math.round(msg.kbps)));
          this._presetRates();
          // (The size that goes with it from the first picture on. Two readings later, four seconds, every session on a link known
          // to carry 1 Mbit/s or less stood still for 0.2 s while the smaller picture took the first one's place.)
          const b = this.media.bitrate;
          if (b.ceilingHinted && !this.guest && !this._holdsSize() && this.governor.fitNow(b.target, this.wantedEdge()) !== undefined) {
            this.log?.info?.(`picture at most ${this.captureEdge()} wide from the start (the link as it was last time)`);
            this._presetRates();
          }
        }
        if (!first && this.media && !this.guest && !this._holdsSize() && this.captureEdge() > before && this.governor.grow(this.media.bitrate.target, this.wantedEdge(), before)) {
          this.log?.info?.(`picture at most ${this.captureEdge()} wide (${this.wantedEdge()} asked for, the link carries ${this.media.bitrate.target} kbit/s)`);
        }
        // The first one is what the Mac waits for before starting the picture (controller.mjs, FIRST_VIEW_WAIT_MS).
        if (first || this.captureEdge() !== before || this.drawsPointer !== drew) this.hub.captureChanged(this);
        return;
      }
      case 'display':
        if (!this.hub.hasDisplay(msg.id) || msg.id === this.display) return;
        this.display = msg.id;
        this.window = null; // a window chosen on the other display doesn't carry over
        this.hub.captureChanged(this);
        // (Chosen while there was no path: the page has just been told of the one before, and took it for the one shown.)
        if (this.saidDisplay) this.sendStatus(this.hub.standing?.(this));
        this.saidDisplay = false;
        return;
      case 'windows': {
        // Which windows could be shown on their own. The answer comes back as {t:'windows', list}.
        const now = this.now();
        if (now - (this.windowsAskedAt ?? -Infinity) < 300) return;
        this.windowsAskedAt = now;
        this.hub.listWindows(this);
        return;
      }
      case 'window': {
        // Show one window (the picture follows it), or null for the whole display again.
        const id = msg.id === null ? null : (Number.isInteger(msg.id) && msg.id > 0 && msg.id <= 0xffffffff ? msg.id : undefined);
        if (id === undefined || id === (this.window ?? null)) return;
        this.window = id;
        this.hub.captureChanged(this);
        return;
      }
      case 'clip-get': {
        // The Mac's clipboard text, for the viewer to copy. Answered with {t:'clip', ok, text}.
        const now = this.now();
        if (now - (this.clipAt ?? -Infinity) < 300) return;
        this.clipAt = now;
        this.hub.clipGet(this, msg.images === true);
        return;
      }
      case 'clip-part':
        return this._clipPart(msg);
      case 'clip-set': {
        // Text and/or an image (sent before in clip-part pieces) from the viewer onto the Mac's clipboard, and pasted
        // there if asked. Answered with {t:'clip-set', ok}.
        const text = msg.text === undefined ? undefined : msg.text;
        let image;
        if (msg.img !== undefined) {
          const c = this.clipIn;
          this.clipIn = null;
          if (!c || !msg.img || msg.img.id !== c.id || c.got !== c.n) return this._send({ t: 'clip-set', ok: false });
          image = c.parts.join('');
        }
        if ((text !== undefined && (typeof text !== 'string' || text.length > MAX_CLIP_CHARS)) || (text === undefined && !image)) {
          return this._send({ t: 'clip-set', ok: false });
        }
        this.hub.clipSet(this, text, msg.paste === true, image);
        return;
      }
      case 'clip-sync':
        // The viewer wants whatever is copied on the Mac from now on, as {t:'clip', auto: true, ...}.
        this.clipSync = msg.on === true;
        if (!this.clipSync) this.clipOut.stop();
        return;
      case 'mic':
        // The viewer turned their microphone on or off: the Mac plays what they say.
        if (typeof msg.on !== 'boolean' || msg.on === !!this.micOn) return;
        this.micOn = msg.on;
        this.hub.micChanged(this, msg.on);
        return;
      case 'fit':
        // Reshape the window being shown to this viewer's screen (w by h, any unit: only the shape matters).
        if (this.window == null || !(msg.w >= 1 && msg.w <= 20000) || !(msg.h >= 1 && msg.h <= 20000)) return;
        this.hub.fitWindow(this, msg.w, msg.h);
        return;
      case 'seen':
        return this._seen(msg);
      case 'keyframe':
        this.media.askKeyframe('viewer asked', true);
        return;
      case 'no-hevc':
        // Its browser said it decodes HEVC, and then didn't: H.264 for the rest of the session.
        if (this.videoProfile !== 'hevc') return;
        this.log?.info("the viewer can't decode HEVC after all: H.264 from now on");
        this.videoProfile = this.relayHigh ? 'high' : 'baseline';
        this.hub.profileChanged?.();
        return;
      case 'away': {
        // The viewer's page is out of sight (another app, another tab) or back. While away no picture goes to it,
        // only sound: a hidden page shows nothing, a phone stops it, and Chrome freezes a background tab, which then
        // took a relay session's frames for over a minute without acking one (host.log, December 2026: round trip
        // 75924 ms). Back: a keyframe, and nothing before it, so the picture starts clean.
        const on = msg.on === true;
        if (on === this.away) return;
        this.away = on;
        this.silent = 0;
        this.log?.info(on ? 'viewer out of sight: picture paused, sound goes on' : 'viewer back: picture resumed');
        clearTimeout(this.restTimer);
        if (on) {
          this.hub.input(this, { t: 'rel' }); // (a button let go elsewhere isn't heard of)
          this.restTimer = setTimeout(() => {
            if (this.state !== 'ready' || !this.away) return;
            this.resting = true;
            this.hub.restChanged(this);
          }, REST_AFTER_MS);
          this.restTimer.unref?.();
          return;
        }
        this.needKey = true;
        const rested = this.resting;
        // (Cut before it was away, or as its phone put it to sleep: that link says little about this one. What the phone remembers of its
        // link stays: begun at full size without it, a 1500 kbit/s link showed its first picture after 0.7 to 1 s and not 0.45.)
        const other = (this.otherPath || (rested && this.media?.bitrate?.lastDecrease)) && this._startAgain('viewer back');
        this.otherPath = this.resting = false;
        // A capture back at full speed starts with a keyframe of its own. (One asked for as well came from an encoder set for a
        // picture a second, so a big one: 50 ms more on a 4 Mbit/s relay.)
        if (!other && (!rested || !this.hub.restChanged(this))) this.media?.askKeyframe('viewer back');
        return;
      }
      case 'update':
        // Install the update the 'ready' message offered (or restart into it): Perch quits and opens again.
        Promise.resolve().then(() => this.hub.updateFromViewer(this)).then(
          offer => this._send({ t: 'update', ok: true, version: offer.version, restart: !!offer.restart }),
          e => this._send({ t: 'update', ok: false, message: String(e?.message ?? e).slice(0, 200) }));
        return;
      default:
        return; // newer viewers may send things this host doesn't know; ignore them
    }
  }

  // The viewer's microphone, one Opus packet at a time. Only from the signed-in owner, only while they have it on,
  // and never more than a voice needs (50 packets a second is normal).
  _onMic(rtp) {
    if (this.state !== 'ready' || this.guest || !this.micOn) return;
    const payload = rtp?.payload;
    if (!payload || payload.length === 0 || payload.length > 1500 || !this.micRate.take()) { this.stats.micDropped = (this.stats.micDropped ?? 0) + 1; return; }
    this.hub.mic(this, rtp.header.sequenceNumber, payload);
  }

  _onInput(data, channel) {
    this.heard = true;
    // A lost step of signing in took 0.6-1.4 s to be sent again by the browser (5% lost, December 2026), so they come twice too.
    if (channel === 'pointer' && typeof data === 'string' && data.startsWith('{"cq":')) { if (this.state !== 'ready') this._onControl(data, true); return; }
    if (this.guest) return; // view only, always
    if (this.state !== 'ready') {
      this.stats.inputDroppedBeforeSignIn++;
      return;
    }
    if (typeof data !== 'string' || data.length > MAX_INPUT_BYTES) { this.stats.inputRejected++; return; }
    // (Keys and buttons have an allowance of their own: 2.5 s of scrolling at 120 Hz held up on the way came at once, and the click after
    // it was dropped, or its letting go.)
    if (!(channel === 'pointer' ? this.pointerRate : this.inputRate).take() && !(channel !== 'pointer' && PRESS.test(data) && this.pressRate.take())) {
      if (channel !== 'pointer' || !this._moveLater(data)) this.stats.inputRejected++;
      return;
    }
    let msg;
    try { msg = JSON.parse(data); } catch { this.stats.inputRejected++; return; }
    if (Number.isSafeInteger(msg?.q) && msg.q > 0) this._numbered(msg, channel);
    else this._takeInput(msg, channel);
  }

  // More moves at once than are let through, as after a stall: the last of them is kept, and goes as soon as there is room.
  // Dropped, the pointer stayed where the finger had been on the way, and the next tap of a phone's touchpad landed there.
  _moveLater(data) {
    if (!data.startsWith('{"t":"m"')) return false;
    let clean;
    try { clean = validateInput(JSON.parse(data), 'pointer'); } catch {}
    if (!clean) return false;
    this.lateMove = joined(this.lateMove, clean);
    this.lateTimer ??= this._timer(() => {
      this.lateTimer = null;
      const m = this.lateMove;
      if (m && this.state === 'ready') this._takeInput(m, 'pointer');
    }, LATE_MOVE_MS);
    return true;
  }

  _takeInput(msg, channel) {
    let clean = validateInput(msg, channel);
    if (!clean) { this.stats.inputRejected++; return; }
    const late = this.lateMove;
    if (late) {
      this.lateMove = null;
      if (channel === 'pointer') { if (msg !== late) clean = joined(late, clean); } else this.hub.input(this, late); // (in order: before the click)
    }
    this.lastInputAt = this.now();
    if (this.hub.input(this, clean)) this.stats.inputForwarded++;
  }

  // Keys, clicks and scrolling come twice (caps "twice"): on the input channel, which sends a lost packet again and keeps the
  // order, and a moment later on the pointer channel, which does neither. With 3% of packets lost a key took 160-450 ms instead
  // of 26, and the one after it as long (latency.bench.mjs, PERCH_BENCH_KEYS, back=0.03, December 2026). Whichever comes first
  // counts, always in order. What the input channel brings settles it: something still missing then went down with an old path.
  _numbered(msg, channel) {
    if (msg.q <= this.inputDone) return;
    const early = this.inputEarly;
    if (channel === 'pointer' && msg.q !== this.inputDone + 1) { if (early.size < MAX_EARLY) early.set(msg.q, msg); return; }
    for (const q of [...early.keys()].filter(q => q < msg.q).sort((a, b) => a - b)) { this._takeInput(early.get(q), 'input'); early.delete(q); }
    for (let m = msg; m; m = early.get(this.inputDone + 1)) {
      early.delete(m.q);
      this.inputDone = m.q;
      this._takeInput(m, 'input');
    }
  }

  // `extra`: fields sent only when they change (the list of displays and which one is shown).
  sendStatus(extra = {}) {
    if (this.state !== 'ready') return;
    const s = this.lastSample ?? { kbps: 0, fps: 0 };
    const cap = this.hub.capture ?? {};
    this._send({
      t: 'status', locked: !!this.hub.locked, link: this.media.bitrate.link, kbps: s.kbps, fps: s.fps,
      room: this.media.bitrate.room ?? 0, target: Math.round(this.media.bitrate.target ?? 0),
      width: cap.width ?? 0, height: cap.height ?? 0, input: !this.guest && !!this.hub.permissions.accessibility,
      window: cap.window ?? null, ...extra,
    });
  }

  sendWindows(list) { if (this.state === 'ready' && !this.guest) this._send({ t: 'windows', list }); }
  // The Mac's clipboard: text, and a PNG (base64) sent ahead in clip-part pieces. auto: copied on the Mac just now.
  sendClip(text, ok = true, { image = null, auto = false } = {}) {
    if (this.state !== 'ready' || this.guest) return;
    const m = { t: 'clip', ok: !!ok, text: ok ? String(text ?? '').slice(0, MAX_CLIP_CHARS) : '' };
    if (ok && typeof image === 'string' && image.length > 0 && image.length <= MAX_CLIP_B64) {
      const id = toB64url(randomBytes(9));
      m.img = { id, mime: 'image/png' };
      if (auto) m.auto = true;
      return this.clipOut.start(id, image, m);
    }
    // (Newer than a picture still on its way. Text that was asked for is not: that may be of the same copy.)
    if (auto) { m.auto = true; this.clipOut.stop(); }
    this._send(m);
  }

  // One piece of a clipboard image from the viewer. A new id starts over; pieces must come in order.
  _clipPart(msg) {
    const { id, i, n, data } = msg;
    const maxParts = Math.ceil(MAX_CLIP_B64 / CLIP_PART_CHARS);
    if (typeof id !== 'string' || id.length < 1 || id.length > 32 || !Number.isInteger(n) || n < 1 || n > maxParts ||
        !Number.isInteger(i) || i < 0 || i >= n || typeof data !== 'string' || data.length > CLIP_PART_CHARS || !B64_RE.test(data)) {
      this.clipIn = null;
      return;
    }
    if (i === 0) this.clipIn = { id, n, got: 0, parts: [] };
    const c = this.clipIn;
    if (!c || c.id !== id || c.n !== n || c.got !== i) { this.clipIn = null; return; }
    c.parts.push(data);
    c.got++;
  }
  sendClipSet(ok) { if (this.state === 'ready' && !this.guest) this._send({ t: 'clip-set', ok: !!ok }); }
  sendTextFocus(editable, secure) {
    if (this.state === 'ready' && !this.guest) this._send({ t: 'textfocus', editable: !!editable, secure: !!secure });
  }
  // The Mac's pointer, for a viewer that draws it: its shape (null: it is in the picture; n 0: hidden), and where it is.
  sendPointerShape(e) {
    if (this.state !== 'ready' || this.guest) return;
    // (Also to one that has just asked for it back in the picture: until then it goes on drawing its own.)
    if (!e) { if (this.drawsPointer || this.toldPointer) this._send({ t: 'cur', n: null }); this.toldPointer = false; return; }
    if (!this.drawsPointer) return;
    this.toldPointer = true;
    if (!Number.isInteger(e.n) || e.n < 0) return;
    if (e.n === 0) return this._send({ t: 'cur', n: 0 });
    const m = { t: 'cur', n: e.n };
    for (const k of ['w', 'h', 'hx', 'hy', 'sw', 'sh']) { if (!Number.isFinite(e[k])) return; m[k] = e[k]; }
    if (typeof e.png === 'string' && e.png.length <= 70_000) m.png = e.png;
    this._send(m);
  }
  sendPointerAt(x, y) {
    if (this.state === 'ready' && !this.guest && this.drawsPointer && Number.isFinite(x) && Number.isFinite(y)) this._send({ t: 'curat', x, y });
  }

  sendFit(ok) { if (this.state === 'ready' && !this.guest) this._send({ t: 'fit', ok: !!ok }); }
  sendMic(on, error) { if (this.state === 'ready' && !this.guest) this._send({ t: 'mic', on: !!on, ...(error ? { error } : {}) }); }

  sendError(code, message) {
    if (this.state === 'ready') this._send({ t: 'error', code, message });
  }

  pushVideo(frame) {
    if (this.state !== 'ready' || this.away) { this.pauses?.skip(); return; }
    (this.pauses ??= new ScreenPauses()).frame(frame.ptsUs);
    if (this.needKey) {
      if (!frame.keyframe) return;
      this.needKey = false;
    }
    this.media.pushVideo(frame);
  }
  pushAudio(frame) { if (this.state === 'ready') this.media.pushAudio(frame); }
  captureThere() { this.media?.sizeThere?.(); }

  // --- ending ---

  _deny(reason, extra = {}) {
    if (this.state === 'ended') return;
    this._send({ t: 'denied', reason, ...extra, final: true });
    this.end('denied', { sendBye: false });
  }

  end(reason, { sendBye = true } = {}) {
    if (this.state === 'ended') return;
    const wasReady = this.state === 'ready';
    clearTimeout(this.restTimer);
    // Answered, but the connection never came up: said in host.log, as two reconnects in a row that went nowhere (the
    // third went by the Worker relay, 35 s after the drop) left no line at all to tell why (December 2026).
    if (this.state === 'connecting') {
      this.log?.info(`never connected ${this.transport === 'relay' ? 'over the Worker relay' : 'directly'} (${reason}, ` +
        `${((this.now() - this.createdAt) / 1000).toFixed(1)} s after the hello)`);
    }
    // Connected, but nobody signed in: without a line, two of these looked like connections that had failed (December 2026).
    if (this.state === 'auth') {
      this.log?.info(`ended before sign-in, though connected ${this.transport === 'relay' ? 'over the Worker relay' : 'directly'} (${reason}, ` +
        `${((this.now() - this.createdAt) / 1000).toFixed(1)} s after the hello)`);
    }
    this.state = 'ended';
    this.clipOut.stop();
    this.endReason = reason;
    this.ws?.early?.close();
    for (const id of this.timers) { clearTimeout(id); clearInterval(id); }
    this.timers.clear();
    this.media?.stop();
    if (this.holdsPairing) this.auth.releasePairing(this);
    this.holdsPairing = false;
    if (sendBye && BYE_REASONS.includes(reason)) this._send({ t: 'bye', reason });
    for (const s of this.subs) s.unSubscribe?.();
    this.subs = [];
    for (const s of this.peerSubs) s.unSubscribe?.();
    this.peerSubs = [];
    // (Before January 2027 each 20 ms of it was a hole the browser filled with made-up sound: does it happen for real?)
    const clock = this.media?.aclock;
    if (wasReady && clock?.behindUs) this.log?.info(`sound clock ${Math.round(clock.behindUs / 1000)} ms behind the computer's after ${Math.round(clock.lastStep / 50)} s, ${clock.gaps} pauses`);
    if (wasReady) this.log?.info(`session ended (${reason})`);
    // A moment's grace so the last message (bye or denied) actually leaves before the connection closes.
    const closeTimer = setTimeout(() => this.peer.close(), CLOSE_DELAY_MS);
    closeTimer.unref?.();
    this.hub.sessionEnded(this, reason, wasReady);
  }
}
