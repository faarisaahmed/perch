// Video and sound that came over the Worker relay (shared/wsrelay.js), turned into an ordinary MediaStream, so the

// A WebAssembly Opus decoder, loaded only by a browser without its own (see _startDecoder).
const OPUS_JS = new URL('../vendor/opus-decoder.min.js', import.meta.url).href;
// viewer (viewer/viewer.js) shows it exactly as it shows a WebRTC stream.
//
// Video: H.264 access units → WebCodecs VideoDecoder → a MediaStreamTrackGenerator (or, without one, a canvas →
// canvas.captureStream()). Sound: Opus packets →
// WebCodecs AudioDecoder → an AudioContext → a MediaStreamAudioDestinationNode's track. A browser without AudioDecoder
// still gets the picture, without sound.

const MAX_DECODE_QUEUE = 4;   // frames waiting to decode before we skip ahead to the next keyframe...
// ...when it has stayed over that this long: a device that can't keep up. Frames held back by a stall on the way all
// arrive at once, and that queue is gone in a few milliseconds; skipping it instead left the picture frozen until a
// keyframe came, which the computer may send only KEYFRAME_MIN_GAP_MS after the last (latency.bench.mjs over the relay
// with 0.9 s holds every 8 s: 7 stalls, 5.9 s in all in 30 s, the viewer asking for a keyframe after every hold).
const BEHIND_FOR_MS = 250;
const MAX_DECODE_QUEUE_HARD = 60; // ...or at once with this many waiting
const MAX_WRITING = 3;        // decoded pictures handed to the video track and not yet taken; more are dropped
// Two pictures in one refresh of the screen: only the second is ever seen. On the way they bunch up, and with 15 ms of jitter
// 51 of 60 a second were seen, all 60 decoded. So none goes up less than EVEN_MS after the last, nor waits over EVEN_MOST_MS:
// 57 of 60, for 4 ms more on average there; 57.7 for 55.9 and 1.3 ms at 6 Mbit/s with 8 ms of jitter; under 1 ms with 5. At 16
// it is 58.6 and 6 ms: a pointer that follows the hand is worth more than the last picture and a half. (Recorded arrivals over
// every phase of a 60 Hz screen, December 2026; catching up faster when late did no better than a smaller EVEN_MS.)
const EVEN_MS = 15, EVEN_MOST_MS = 20;
const KEYFRAME_ASK_EVERY_MS = 1000; // while waiting for a keyframe, ask again this often
const AUDIO_LEAD_S = 0.04;     // how far ahead of "now" sound is scheduled
const AUDIO_MAX_LAG_S = 0.25;  // more queued than this and what waits is thrown away (latency beats smoothness here)
// Sound arrives as fast as it plays, so a queue that a stall left behind stays: every later sound was up to 250 ms late
// until the next gap. When for this long there was always more than AUDIO_SPARE_S waiting as the next sound came, each
// packet is shortened a little until there isn't (shorten, below), one in every AUDIO_CUT_EVERY_S. Every packet in a row, 26
// of them after a 150 ms stall, is a buzz: most likely the "same bit of sound repeated ten times" heard (December 2026).
const AUDIO_WATCH_S = 1;
const AUDIO_SPARE_S = 0.05;
const AUDIO_CUT_EVERY_S = 0.1;
// ...or more than AUDIO_SPARE_S, where the sound comes unevenly: as long as the second longest hold-up of the last minute (one
// alone may be anything), up to AUDIO_MOST_SPARE_S. Always trimmed to the 50 ms, a school Chromebook's sound ran out 2 to 7
// times every 20 s, on a link otherwise fine, and as often again was shortened back to where it would run out next (host.log,
// 22 December 2026). A longer hold-up than AUDIO_PAUSE_S says nothing: nothing was playing, or no cushion covers it.
const AUDIO_MOST_SPARE_S = 0.15;
// ...and past that, up to this, for hold-ups that long OFTEN times a minute: sound a quarter of a second late is bad, sound
// with a hole every few seconds is worse.
const AUDIO_OFTEN_SPARE_S = 0.25, OFTEN = 4;
const AUDIO_LEARN_S = 60;
const AUDIO_PAUSE_S = 0.4;
const AUDIO_AGAIN_MS = 1000; // a sound decoder that stopped or wasn't to be had: tried again, this often at most

export function relayMediaSupported() {
  return typeof globalThis.VideoDecoder === 'function' && typeof globalThis.EncodedVideoChunk === 'function'
    && typeof globalThis.HTMLCanvasElement?.prototype.captureStream === 'function';
}

// Can this browser decode H.264's High profile as well as the Baseline every computer sends? High takes far fewer bits for the
// same picture. WebRTC agrees on it by itself; over the relay the answer says so (high: 1). Not where only Baseline would be
// decoded in hardware. Asked once a page; false when in doubt.
const HIGH = 'avc1.640c33', BASELINE = 'avc1.42c033';
let highAsked = null, hevcAsked = null;
export function highProfileSupported(Decoder = globalThis.VideoDecoder) {
  if (Decoder !== globalThis.VideoDecoder) return askHigh(Decoder);
  return highAsked ??= askHigh(Decoder);
}
// HEVC, better still on a slow link: only in hardware (in software it would cost a phone or a small laptop more than it brings),
// and not in a browser where it was tried and failed (NO_HEVC, kept for a month: a browser's update may bring it).
const HEVC = 'hev1.1.6.L150.B0', NO_HEVC = 'perch.nohevc', NO_HEVC_MS = 30 * 86400000, HEVC_SILENT_MS = 2000, HEVC_SILENT_FRAMES = 30;
export function hevcSupported(Decoder = globalThis.VideoDecoder) {
  if (Decoder !== globalThis.VideoDecoder) return askHevc(Decoder);
  return hevcAsked ??= askHevc(Decoder);
}
async function askHevc(Decoder) {
  try {
    if (Date.now() - Number(globalThis.localStorage?.getItem(NO_HEVC) ?? 0) < NO_HEVC_MS) return false;
    return (await Decoder.isConfigSupported({ codec: HEVC, codedWidth: 1920, codedHeight: 1080, optimizeForLatency: true, hardwareAcceleration: 'prefer-hardware' })).supported === true;
  } catch { return false; }
}
async function askHigh(Decoder) {
  const can = async (codec, more = {}) => (await Decoder.isConfigSupported({ codec, codedWidth: 1920, codedHeight: 1080, optimizeForLatency: true, ...more })).supported === true;
  const hw = { hardwareAcceleration: 'prefer-hardware' };
  try {
    if (!await can(HIGH)) return false;
    return await can(HIGH, hw) || !await can(BASELINE, hw);
  } catch { return false; }
}

// "avc1.PPCCLL" (or "hev1...", ISO/IEC 14496-15 annex E) from the SPS in an Annex-B access unit, or null when it has none.
export function codecFromAnnexB(data) {
  for (let i = 0; i + 4 < data.length; i++) {
    if (data[i] !== 0 || data[i + 1] !== 0) continue;
    let at;
    if (data[i + 2] === 1) at = i + 3;
    else if (data[i + 2] === 0 && data[i + 3] === 1) at = i + 4;
    else continue;
    if (data[at] === 0x42 && data[at + 1] === 1) return hevcCodec(data.subarray(at + 2, at + 40));
    if (at + 3 < data.length && (data[at] & 0x1f) === 7) {
      const hex = b => b.toString(16).padStart(2, '0');
      return `avc1.${hex(data[at + 1])}${hex(data[at + 2])}${hex(data[at + 3])}`;
    }
    i = at - 1;
  }
  return null;
}

// From an HEVC SPS after its two header bytes: the ids, then the general profile, tier and level.
function hevcCodec(sps) {
  const b = [];
  for (let i = 0; i < sps.length && b.length < 13; i++) if (!(sps[i] === 3 && i > 1 && !sps[i - 1] && !sps[i - 2])) b.push(sps[i]);
  if (b.length < 13) return null;
  let compat = 0;
  for (let i = 0; i < 32; i++) if (b[2 + (i >> 3)] >> (7 - (i & 7)) & 1) compat += 2 ** i; // (the other way round)
  const more = b.slice(6, 12);
  while (more.length && !more.at(-1)) more.pop();
  return ['hev1', ['', 'A', 'B', 'C'][b[1] >> 6] + (b[1] & 31), compat.toString(16).toUpperCase(), (b[1] & 32 ? 'H' : 'L') + b[12],
    ...more.map(x => x.toString(16).toUpperCase())].join('.');
}

// A shorter version of one packet's sound (`planes`, one Float32Array a channel), the way Chrome's own WebRTC player catches
// up: one period of the sound (2.5 to 10 ms) is left out and the two sides faded into each other, so its pitch stays. Null when
// it has no period to leave out without being heard (a drum, speech's s); near-silence always can.
export function shorten(planes, rate) {
  const x = planes[0], n = x.length, lo = Math.round(rate * 0.0025), hi = Math.min(Math.round(rate * 0.01), n >> 1);
  if (hi <= lo) return null;
  let energy = 0;
  for (let i = 0; i < n; i++) energy += x[i] * x[i];
  let lag = hi, best = -1;
  if (energy / n > 1e-6) {
    const w = n - hi; // compared over the same stretch for every lag
    for (let l = lo; l <= hi; l += 2) {
      let ab = 0, aa = 0, bb = 0;
      for (let i = 0; i < w; i += 2) { const a = x[i], b = x[i + l]; ab += a * b; aa += a * a; bb += b * b; }
      const c = ab / Math.sqrt(aa * bb || 1);
      if (c > best) { best = c; lag = l; }
    }
    if (best < 0.9) return null;
  }
  // The fade is one lag long, in the middle, so both ends still meet the packets beside this one.
  const at = (n - 2 * lag) >> 1;
  return planes.map(p => {
    const out = new Float32Array(n - lag);
    out.set(p.subarray(0, at));
    for (let i = 0; i < lag; i++) { const k = (i + 0.5) / lag; out[at + i] = p[at + i] * (1 - k) + p[at + lag + i] * k; }
    out.set(p.subarray(at + 2 * lag), at + lag);
    return out;
  });
}

export class RelayMedia {
  constructor({ log = () => {}, onKeyframeNeeded = () => {}, onNoHevc = () => {} } = {}) {
    this.log = log;
    this.onKeyframeNeeded = onKeyframeNeeded;
    this.onNoHevc = onNoHevc;
    this.canvas = document.createElement('canvas');
    this.canvas.width = 16;
    this.canvas.height = 16;
    // Where the browser can (Chrome, Edge), decoded pictures go straight into a video track: the page has the first
    // picture the moment it is decoded, where a canvas's captured stream gives the video its size only at the next
    // picture drawn (the code entered to the first picture over the relay 101-114 ms → 78 ms, this Mac,
    // mac/tests/e2e/latency.bench.mjs; later pictures alike). Elsewhere, a canvas, captured.
    const Generator = globalThis.MediaStreamTrackGenerator;
    if (typeof Generator === 'function') {
      try {
        this.track = new Generator({ kind: 'video' });
        this.writer = this.track.writable.getWriter();
        this.stream = new MediaStream([this.track]);
        this.writing = 0;
      } catch { this.writer = null; }
    }
    if (!this.writer) {
      this.ctx = this.canvas.getContext('2d', { alpha: false, desynchronized: true });
      this.stream = this.canvas.captureStream();
    }
    this.decoder = null;
    this.codec = null;
    this.waitKey = true;
    this.closed = false;
    this.evenMs = EVEN_MS;
    this.upAt = -Infinity; // when the last picture went up, or will
    this.toShow = [];      // pictures waiting for their moment: [{frame, at}]
    this.stats = { frames: 0, decoded: 0, skipped: 0, audio: 0, bytes: 0 };
    this.audio = null;
    if (typeof globalThis.AudioContext === 'function') {
      try { this._startAudio(); } catch (e) { this.log(`relay sound unavailable: ${e.message}`); this.audio = null; }
    }
  }

  _startAudio() {
    // On an iPhone, sound made in the page (Web Audio) is silenced by the ring/silent switch, unlike a direct
    // connection's sound, which plays like a video's: most likely why an iPhone heard sound direct and none over
    // the relay (December 2026). 'playback' makes it play like a music app's (iOS 17 and later).
    try { if (globalThis.navigator?.audioSession) navigator.audioSession.type = 'playback'; } catch {}
    const ac = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    const dest = ac.createMediaStreamDestination();
    // waiting: sounds scheduled and not over; least: the least that waited (s) since `since`; spare: how much to leave out.
    // hold: how much to keep waiting; lates: the hold-ups that says it by ([when, s]); cameAt, brought: the last message's.
    // decoder: WebCodecs' AudioDecoder, or for a browser without one for Opus, `opus` (vendor/opus-decoder.min.js).
    this.audio = { ac, dest, decoder: null, opus: null, playAt: 0, waiting: [], least: Infinity, since: 0, spare: 0,
      hold: AUDIO_SPARE_S, lates: [], cameAt: 0, brought: 0 };
    this._soundDecoder();
    this.stream.addTrack(dest.stream.getAudioTracks()[0]);
    // Browsers start an audio context paused until the person taps, clicks or types, and a paused one plays nothing:
    // the sound came through the relay but was never heard. Start it now if allowed, and on the first touch otherwise.
    this.resume();
    this._onGesture = () => this.resume();
    for (const type of ['pointerdown', 'keydown', 'touchend']) document.addEventListener(type, this._onGesture, true);
  }

  // Starts the sound's decoder: at first, and again when it is gone. An error closes the browser's own for good (Chrome also
  // takes it back from a page long out of sight), and every packet after that was thrown away: no sound until the
  // person connected again.
  _soundDecoder() {
    const a = this.audio, t = performance.now();
    if (!a || a.starting || t - (a.startedAt ?? -Infinity) < AUDIO_AGAIN_MS) return;
    a.starting = true;
    a.startedAt = t;
    a.decoder = null;
    this._startDecoder().catch(e => this.log(`relay sound unavailable: ${e.message}`)).finally(() => { a.starting = false; });
  }

  // The browser's own Opus decoder if it has one; else a WebAssembly build of libopus. Safari (and so every browser on
  // an iPhone) has no AudioDecoder for Opus: over the relay an iPhone played no sound at all ("no sound: this browser
  // can't decode it" in the Mac's log, December 2026), while a direct connection's sound, decoded by WebRTC, played.
  // Packets that come before it's ready are let go.
  async _startDecoder() {
    const config = { codec: 'opus', sampleRate: 48000, numberOfChannels: 2 };
    let native = false;
    if (typeof globalThis.AudioDecoder === 'function') {
      try { native = !!(await AudioDecoder.isConfigSupported(config)).supported; } catch {}
    }
    if (this.closed || !this.audio) return;
    if (native) {
      const decoder = new AudioDecoder({ output: d => this._play(d), error: e => this.log(`relay sound: ${e.message}`) });
      decoder.configure(config);
      this.audio.decoder = decoder;
      return;
    }
    await import(OPUS_JS);
    const { OpusDecoder } = globalThis['opus-decoder'] ?? {};
    if (typeof OpusDecoder !== 'function') throw new Error('no Opus decoder');
    const opus = new OpusDecoder({ channels: 2, sampleRate: 48000 });
    await opus.ready;
    if (this.closed || !this.audio) { opus.free(); return; }
    this.audio.opus = opus;
    this.log('relay sound: decoded here (this browser has no Opus decoder of its own)');
  }

  // Starts the sound if the browser paused it. Safe to call any time (the viewer calls it when sound is turned on).
  resume() {
    const ac = this.audio?.ac;
    if (!ac || this.closed || ac.state === 'running' || ac.state === 'closed') return;
    ac.resume?.().then(() => {
      if (ac.state === 'running' && this._onGesture) {
        for (const type of ['pointerdown', 'keydown', 'touchend']) document.removeEventListener(type, this._onGesture, true);
        this._onGesture = null;
        this.log('relay sound: started');
      }
    }, () => {});
  }

  get soundPaused() { return !!this.audio && this.audio.ac.state !== 'running'; }

  // One H.264 access unit: {keyframe, ptsUs, data}.
  video({ keyframe, ptsUs, data }) {
    if (this.closed) return;
    this.stats.frames++;
    this.stats.bytes += data?.byteLength ?? 0;
    if (keyframe) {
      const codec = codecFromAnnexB(data) ?? this.codec ?? 'avc1.42e01f';
      if (!this.decoder || this.decoder.state === 'closed' || codec !== this.codec) this._configure(codec);
      this.waitKey = false;
    } else if (this.waitKey || !this.decoder) {
      // Waiting for a keyframe: keep asking (once a second) until one comes. Asking only once could leave the picture
      // frozen for good if that keyframe never arrived, while the sound and input carried on.
      this.stats.skipped++;
      this._askKeyframe();
      return;
    } else if (this._fallenBehind()) {
      // Falling behind (a slow device): skip to the next keyframe rather than show a picture seconds late.
      this.stats.skipped++;
      this.waitKey = true;
      this._askKeyframe(true);
      return;
    }
    // (Nothing said and nothing shown either: some decoders fail like that.)
    if (this.hevcSince && this.stats.decoded === this.hevcShown && ++this.hevcFed > HEVC_SILENT_FRAMES
        && performance.now() - this.hevcSince > HEVC_SILENT_MS) { this.hevcSince = 0; this._noHevc(); }
    try {
      this.decoder.decode(new EncodedVideoChunk({ type: keyframe ? 'key' : 'delta', timestamp: ptsUs, data }));
    } catch (e) {
      this.log(`relay video: ${e.message}`);
      this._hevcFailed(e);
      this._reset();
    }
  }

  // Has the decoder had more than MAX_DECODE_QUEUE waiting for BEHIND_FOR_MS (or MAX_DECODE_QUEUE_HARD now)?
  _fallenBehind() {
    const q = this.decoder.decodeQueueSize, t = performance.now();
    if (q <= MAX_DECODE_QUEUE) { this.behindSince = null; return false; }
    this.behindSince ??= t;
    if (q <= MAX_DECODE_QUEUE_HARD && t - this.behindSince < BEHIND_FOR_MS) return false;
    this.behindSince = null;
    return true;
  }

  // The numbers the Connection details panel shows, in the shape of a WebRTC stats report (viewer/stats.js reads it):
  // nothing is lost over the relay (it runs over TCP), but frames can be skipped to catch up.
  statsReport() {
    const big = this.canvas.width > 16 && this.canvas.height > 16;
    return new Map([['relay-video', {
      id: 'relay-video', type: 'inbound-rtp', kind: 'video', timestamp: performance.now(),
      bytesReceived: this.stats.bytes, packetsReceived: this.stats.frames, packetsLost: 0,
      framesDecoded: this.stats.decoded, frameWidth: big ? this.canvas.width : null, frameHeight: big ? this.canvas.height : null,
      decoderImplementation: 'WebCodecs',
    }]]);
  }

  _configure(codec) {
    try { if (this.decoder && this.decoder.state !== 'closed') this.decoder.close(); } catch {}
    this.codec = codec;
    this.hevcSince = codec.startsWith('hev1') ? performance.now() : 0;
    this.hevcShown = this.stats.decoded;
    this.hevcFed = 0;
    this.decoder = new VideoDecoder({
      output: frame => this._draw(frame),
      error: e => { this.log(`relay video decoder: ${e.message}`); this._hevcFailed(e); this._reset(); },
    });
    // No description: the access units are Annex B, as the Mac sends them.
    this.decoder.configure({ codec, optimizeForLatency: true });
  }

  // HEVC the browser said it takes, and then failed on: the computer is told, once, and sends H.264 (session.mjs 'no-hevc').
  _noHevc() {
    if (this.closed || !this.codec?.startsWith('hev1') || this.noHevc) return;
    this.noHevc = this.onNoHevc() !== false;
  }

  // An error from the decoder. One that had been showing pictures only starts again (a hiccup, or Chrome taking a hidden
  // page's decoder back: QuotaExceededError); one that never showed any is remembered for the next visits too.
  _hevcFailed(e) {
    if (!this.codec?.startsWith('hev1') || e?.name === 'QuotaExceededError' || this.stats.decoded !== this.hevcShown) return;
    if (!this.stats.decoded) try { localStorage.setItem(NO_HEVC, String(Date.now())); } catch {}
    this._noHevc();
  }

  _reset() {
    try { if (this.decoder && this.decoder.state !== 'closed') this.decoder.close(); } catch {}
    this.decoder = null;
    this.waitKey = true;
    if (!this.closed) this._askKeyframe(true);
  }

  // Asks the Mac for a keyframe: now (`now`), or at most once a second while still waiting for one.
  _askKeyframe(now = false) {
    const t = performance.now();
    if (!now && t - (this.lastAsk ?? -Infinity) < KEYFRAME_ASK_EVERY_MS) return;
    this.lastAsk = t;
    this.stats.asked = (this.stats.asked ?? 0) + 1;
    this.onKeyframeNeeded();
  }

  // A picture from the decoder: up now, or in a moment if the last one has only just gone up (EVEN_MS).
  _draw(frame) {
    const t = performance.now(), at = Math.max(t, this.upAt + this.evenMs);
    // (A hidden page's timers come once a second, and a decoder has only so many pictures to give out.)
    if (this.closed || at - t > EVEN_MOST_MS || globalThis.document?.hidden) {
      this._showWaiting(Infinity);
      this.upAt = t;
      this._show(frame);
    } else if (at > t || this.toShow.length) {
      this.upAt = at;
      this.toShow.push({ frame, at });
      this._waitToShow();
    } else {
      this.upAt = t;
      this._show(frame);
    }
  }

  _waitToShow() {
    if (this.showTimer || !this.toShow.length) return;
    this.showTimer = setTimeout(() => {
      this.showTimer = null;
      this._showWaiting(performance.now() + 0.5);
      this._waitToShow();
    }, Math.max(0, this.toShow[0].at - performance.now()));
  }

  _showWaiting(until) {
    while (this.toShow.length && this.toShow[0].at <= until) this._show(this.toShow.shift().frame);
  }

  _show(frame) {
    if (this.writer) {
      // The track takes the picture (and closes it). Should the page stop taking pictures (a hidden tab), they are
      // dropped here rather than held: a decoder has only so many to give out before it stops.
      const w = frame.displayWidth, h = frame.displayHeight;
      if (this.closed || this.writing >= MAX_WRITING) { frame.close(); return; }
      if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
      this.stats.decoded++;
      this.writing++;
      this.writer.write(frame).catch(() => {}).finally(() => { this.writing--; });
      return;
    }
    try {
      if (this.closed) return;
      const w = frame.displayWidth, h = frame.displayHeight;
      if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
      this.ctx.drawImage(frame, 0, 0, w, h);
      this.stats.decoded++;
    } finally {
      frame.close();
    }
  }

  // A batch of Opus packets: [{ptsUs, data}].
  audioPackets(packets) {
    if (this.closed || !this.audio) return;
    const { decoder, opus } = this.audio;
    if (!opus && (!decoder || decoder.state === 'closed')) { this._soundDecoder(); return; } // not ready yet, or gone
    for (const p of packets) {
      try {
        if (opus) {
          const out = opus.decodeFrame(p.data instanceof Uint8Array ? p.data : new Uint8Array(p.data));
          if (out?.samplesDecoded > 0) this._playPlanes(out.channelData.map(c => c.slice(0, out.samplesDecoded)), out.sampleRate);
        } else {
          decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: p.ptsUs, data: p.data }));
        }
        this.stats.audio++;
      } catch (e) {
        this.log(`relay sound: ${e.message}`);
        return;
      }
    }
  }

  // An AudioData from the browser's decoder.
  _play(data) {
    try {
      if (!this.audio || this.closed) return;
      const planes = [];
      for (let c = 0; c < data.numberOfChannels; c++) {
        const plane = new Float32Array(data.numberOfFrames);
        data.copyTo(plane, { planeIndex: c, format: 'f32-planar' });
        planes.push(plane);
      }
      this._playPlanes(planes, data.sampleRate);
    } catch (e) {
      this.log(`relay sound: ${e.message}`);
    } finally {
      data.close();
    }
  }

  // How much sound to keep waiting (a.hold), from how late each came: `secs` of it now, and the packets of one message
  // together. Late is by how much more than what the last message brought had gone by since.
  _learnHold(a, now, secs) {
    if (now - a.cameAt < 0.005) { a.brought += secs; return; }
    const late = now - a.cameAt - a.brought;
    const spare = 0.02; // one shortening takes up to 10 ms
    let changed = false;
    while (a.lates.length && now - a.lates[0][0] >= AUDIO_LEARN_S) { a.lates.shift(); changed = true; }
    // (Those AUDIO_SPARE_S covers anyway aren't noted: this runs for every packet.)
    if (late + spare > AUDIO_SPARE_S && late < AUDIO_PAUSE_S) { a.lates.push([now, late]); changed = true; }
    if (changed) {
      const longest = a.lates.map(l => l[1]).sort((x, y) => y - x), need = n => (longest[n - 1] ?? 0) + spare;
      a.hold = Math.max(AUDIO_SPARE_S, Math.min(AUDIO_MOST_SPARE_S, need(2)), Math.min(AUDIO_OFTEN_SPARE_S, need(OFTEN)));
    }
    a.cameAt = now;
    a.brought = secs;
  }

  // Decoded sound, one Float32Array a channel, played after what's already waiting.
  _playPlanes(planes, sampleRate) {
    try {
      const a = this.audio;
      if (!a || this.closed || !planes.length || !planes[0].length) return;
      const now = a.ac.currentTime;
      const ahead = a.playAt - now;
      this._learnHold(a, now, planes[0].length / sampleRate);
      if (ahead < 0.005) {
        if (a.playAt) a.gaps = (a.gaps ?? 0) + 1;
        a.playAt = now + AUDIO_LEAD_S;
        a.least = Infinity; a.since = now; a.spare = 0;
      } else if (ahead > Math.max(AUDIO_MAX_LAG_S, a.hold + 0.15)) {
        // The next of what waits is still played, as much as is kept anyway; the rest is stopped, not left to play under
        // the new sound.
        const kept = a.waiting.filter(s => s.at <= now || s.end <= now + a.hold);
        for (const s of a.waiting) { if (!kept.includes(s)) { try { s.src.stop(); } catch {} } }
        a.playAt = Math.max(now + AUDIO_LEAD_S, ...kept.map(s => s.end));
        a.waiting = kept;
        a.least = Infinity; a.since = now; a.spare = 0;
      } else {
        a.least = Math.min(a.least, ahead);
        if (now - a.since >= AUDIO_WATCH_S) { a.spare = a.least - a.hold; a.least = Infinity; a.since = now; }
      }
      if (a.spare > 0 && !(a.playAt - a.cutAt < AUDIO_CUT_EVERY_S)) {
        const short = shorten(planes, sampleRate);
        if (short) { a.cutAt = a.playAt; a.cuts = (a.cuts ?? 0) + 1; a.spare -= (planes[0].length - short[0].length) / sampleRate; planes = short; a.least = Infinity; a.since = now; }
      }
      const buffer = a.ac.createBuffer(planes.length, planes[0].length, sampleRate);
      planes.forEach((plane, c) => buffer.copyToChannel(plane, c));
      const src = a.ac.createBufferSource();
      src.buffer = buffer;
      src.connect(a.dest);
      src.start(a.playAt);
      a.waiting = a.waiting.filter(s => s.end > now);
      a.waiting.push({ src, at: a.playAt, end: a.playAt + buffer.duration });
      a.playAt += buffer.duration;
    } catch (e) {
      this.log(`relay sound: ${e.message}`);
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.showTimer);
    this._showWaiting(Infinity); // (only given back, now)
    if (this._onGesture) {
      for (const type of ['pointerdown', 'keydown', 'touchend']) document.removeEventListener(type, this._onGesture, true);
      this._onGesture = null;
    }
    try { if (this.decoder && this.decoder.state !== 'closed') this.decoder.close(); } catch {}
    if (this.audio) {
      try { if (this.audio.decoder && this.audio.decoder.state !== 'closed') this.audio.decoder.close(); } catch {}
      try { this.audio.opus?.free(); } catch {}
      try { this.audio.ac.close(); } catch {}
    }
    if (this.writer) this.writer.close().catch(() => {});
    for (const t of this.stream.getTracks()) { try { t.stop(); } catch {} }
  }
}
