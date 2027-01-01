// Sound over the relay catches up after a stall by leaving tiny bits out, far enough apart not to be heard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RelayMedia } from '../../site/js/ui/relaymedia.js';

test('after a stall, the sound is shortened now and then, not every packet in a row', () => {
  let now = 0;
  const ac = { get currentTime() { return now; }, createBuffer: (c, n, r) => ({ duration: n / r, copyToChannel() {} }),
    createBufferSource: () => ({ connect() {}, start() {}, stop() {} }) };
  const m = Object.create(RelayMedia.prototype);
  Object.assign(m, { log() {}, closed: false, stats: {},
    audio: { ac, dest: {}, playAt: 0, waiting: [], least: Infinity, since: 0, spare: 0, hold: 0.05, lates: [], cameAt: 0, brought: 0 } });
  const tone = k => Float32Array.from({ length: 960 }, (_, i) => 0.3 * Math.sin(2 * Math.PI * 220 * (k * 960 + i) / 48000));
  const cuts = [];
  let waited = 0;
  for (let k = 0; k < 500; k++) { // ten seconds, everything held for 150 ms at 5 s
    const due = k * 0.02;
    now = due > 5 && due < 5.15 ? 5.15 : due;
    const n = m.audio.cuts ?? 0;
    m._playPlanes([tone(k), tone(k)], 48000);
    if ((m.audio.cuts ?? 0) > n) cuts.push(due);
    if (due > 5.2 && due < 5.3) waited = m.audio.playAt - now;
  }
  assert.ok(waited > 0.1, `the stall left a queue: ${waited}`);
  assert.ok(cuts.length >= 5, `it catches up: ${cuts.length} cuts`);
  for (let i = 1; i < cuts.length; i++) assert.ok(cuts[i] - cuts[i - 1] >= 0.079, `apart: ${cuts}`);
  assert.ok(m.audio.playAt - now < 0.1, `caught up within 5 s: ${m.audio.playAt - now} s waiting`);
  assert.equal(m.audio.gaps, 1, 'the stall itself, counted');
});

// A player on a made-up clock, and `secs` of sound sent to it 20 ms at a time, held up as heldUntil(due) says.
function play(secs, heldUntil) {
  let now = 0;
  const started = [];
  const ac = { get currentTime() { return now; }, createBuffer: (c, n, r) => ({ duration: n / r, copyToChannel() {} }),
    createBufferSource: () => { const s = { off: false, connect() {}, start(t) { s.t = t; started.push(s); }, stop() { s.off = true; } }; return s; } };
  const m = Object.create(RelayMedia.prototype);
  Object.assign(m, { log(e) { throw new Error(e); }, closed: false, stats: {},
    audio: { ac, dest: {}, playAt: 0, waiting: [], least: Infinity, since: 0, spare: 0, hold: 0.05, lates: [], cameAt: 0, brought: 0 } });
  const tone = Float32Array.from({ length: 960 }, (_, i) => 0.3 * Math.sin(2 * Math.PI * 200 * i / 48000));
  const gapsAt = [];
  for (let k = 0; k * 0.02 < secs; k++) {
    now = Math.max(now, heldUntil(k * 0.02));
    const was = m.audio.gaps ?? 0;
    m._playPlanes([tone, tone], 48000);
    if ((m.audio.gaps ?? 0) > was) gapsAt.push(k * 0.02);
  }
  return { a: m.audio, now, gapsAt, started };
}
const every = (n, long) => due => (due > 1 && due % n < long ? due - due % n + long : due);

test('a link that holds the sound up again and again: more is kept waiting, and it stops running out', () => {
  // A school Chromebook over the relay: ran out 2 to 7 times every 20 s (host.log, 22 December 2026).
  const r = play(120, every(5, 0.12));
  assert.ok(r.gapsAt.length >= 1 && r.gapsAt.length <= 3, `ran out ${r.gapsAt.length} times in 24 hold-ups (before: nearly every one)`);
  assert.ok(r.gapsAt.every(t => t < 20), `only at first: ${r.gapsAt}`);
  assert.ok(r.a.hold > 0.1 && r.a.hold <= 0.15, `kept waiting: ${r.a.hold}`);
});

test('longer hold-ups are waited for only where they come often', () => {
  const often = play(120, every(6, 0.22));
  assert.ok(often.a.hold > 0.2 && often.a.hold <= 0.25, `kept waiting: ${often.a.hold}`);
  assert.ok(often.gapsAt.every(t => t < 40), `only at first: ${often.gapsAt}`);
  assert.equal(play(120, every(25, 0.22)).a.hold, 0.15, 'twice a minute: no more than 150 ms');
});

test('one hold-up alone changes nothing, and a minute after the last the sound is as close as ever', () => {
  assert.equal(play(30, due => (due > 10 && due < 10.12 ? 10.12 : due)).a.hold, 0.05);
  const r = play(200, due => (due < 60 ? every(5, 0.12)(due) : due));
  assert.equal(r.a.hold, 0.05);
  assert.ok(r.a.playAt - r.now < 0.1, `${r.a.playAt - r.now} s waiting`);
});

test('nothing sent for a while is not a hold-up', () => {
  assert.equal(play(60, due => due + Math.floor(due / 5) * 2).a.hold, 0.05);
});

test('far too much waiting: the next of it is still played, without a hole', () => {
  const r = play(12, due => (due > 5 && due < 5.35 ? 5.35 : due));
  const kept = r.started.filter(s => !s.off).sort((x, y) => x.t - y.t);
  const off = r.started.length - kept.length;
  assert.ok(off > 0 && off < 20, `${off} thrown away`);
  const holes = kept.slice(1).filter((s, i) => s.t - kept[i].t > 0.0201).length;
  assert.equal(holes, 1, 'only the hold-up itself is heard as a gap');
});

test('sound the phone stopped (a call, Siri) starts again at the next touch, not only at the first', async t => {
  const heard = new Map(), was = [globalThis.document, globalThis.AudioContext];
  t.after(() => { [globalThis.document, globalThis.AudioContext] = was; });
  globalThis.document = { addEventListener: (k, f) => heard.set(k, f), removeEventListener: k => heard.delete(k) };
  let ac;
  globalThis.AudioContext = class { constructor() { ac = this; this.state = 'suspended'; this.asked = 0; } createMediaStreamDestination() { return { stream: { getAudioTracks: () => [{}] } }; }
    async resume() { this.asked++; this.state = 'running'; } };
  const m = Object.create(RelayMedia.prototype);
  Object.assign(m, { log() {}, closed: false, stats: {}, stream: { addTrack() {} }, _soundDecoder() {} });
  m._startAudio();
  await new Promise(r => setTimeout(r, 5));
  assert.equal(ac.state, 'running');
  ac.state = 'interrupted';
  assert.ok(m.soundPaused);
  heard.get('pointerdown')?.();
  assert.equal(ac.state, 'running', 'a later touch');
  heard.get('pointerdown')();
  assert.equal(ac.asked, 2, 'and nothing is asked while it runs');
});
