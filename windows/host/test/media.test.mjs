// Video and sound on the way out: the H.264 packetizer (checked against werift's own depacketizer), RTP clocks, the
// pacer, bitrate control and the per-session sender.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RESEND_HISTORY, ResolutionGovernor, FpsGovernor, ladderAtLeast } from '../src/media.mjs';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { H264RtpPayload, RtcpRrPacket, RtcpPayloadSpecificFeedback, RtcpTransportLayerFeedback, GenericNack, ReceiverEstimatedMaxBitrate, RtcpPacketConverter } from 'werift';
import { splitAnnexB, groupAccessUnits, packetizeAccessUnit, depacketize, nalType, NAL } from '../src/h264.mjs';
import { Pacer, BitrateController, VideoClock, AudioClock, MediaSender, FLOOR_KBPS, RTP_MTU, LOSS_MIN_PACKETS, LOSS_WINDOW_MS, RESEND_MAX_AGE_MS, RESEND_QUIET_MS, RESEND_SHARE, RECENT_RESEND_SHARE, RTP_FLOOR_KBPS,
  CEILING_MEMORY_MS, LINK_SLOW_AFTER_MS, LINK_GOOD_AFTER_MS, QUEUE_FULL_MS, rttOf, absSendTime, PLAYOUT_DELAY_URI,
  ABS_SEND_TIME_URI, HOLD_AT } from '../src/media.mjs';
import { ntpNow, fixSenderClock } from '../src/rtc.mjs';
import { QUALITY } from '../../site/js/shared/proto.js';

// Fixed presets for the bitrate tests, so their arithmetic doesn't follow every retuning of the real ones (proto.js).
const P = {
  smooth: { maxEdge: 1280, fps: 30, maxFps: 60, kbps: 2500, maxKbps: 6000 },
  balanced: { maxEdge: 1920, fps: 30, maxFps: 60, kbps: 5000, maxKbps: 14000 },
  sharp: { maxEdge: 2880, fps: 30, maxFps: 30, kbps: 10000, maxKbps: 30000, holdSize: true, maxQp: 30 },
};

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const clip = () => groupAccessUnits(splitAnnexB(readFileSync(join(FIXTURES, 'clip.h264'))));

test('the fixture is what the app sends: Constrained Baseline, SPS and PPS before every IDR', () => {
  const aus = clip();
  assert.equal(aus.length, 90, '3 s at 30 fps');
  const keys = aus.filter(a => a.keyframe);
  assert.equal(keys.length, 3);
  for (const k of keys) {
    const types = k.nals.map(nalType);
    assert.ok(types.indexOf(NAL.SPS) < types.indexOf(NAL.IDR) && types.indexOf(NAL.PPS) < types.indexOf(NAL.IDR));
  }
  const sps = keys[0].nals.find(n => nalType(n) === NAL.SPS);
  assert.equal(sps[1], 66, 'profile_idc baseline');
  assert.equal(sps[2] & 0x40, 0x40, 'constraint_set1: constrained baseline');
});

test('packetizer: every frame round-trips, payloads fit, marker on the last packet, parameter sets in STAP-A', () => {
  let fu = 0, stap = 0, single = 0;
  for (const au of clip()) {
    const packets = packetizeAccessUnit(au.nals, { mtu: RTP_MTU });
    assert.ok(packets.length > 0);
    assert.equal(packets.at(-1).marker, true);
    assert.ok(packets.slice(0, -1).every(p => !p.marker));
    for (const p of packets) {
      assert.ok(p.payload.length <= RTP_MTU, `payload ${p.payload.length} > ${RTP_MTU}`);
      const t = p.payload[0] & 0x1f;
      if (t === NAL.FU_A) fu++; else if (t === NAL.STAP_A) stap++; else single++;
    }
    const back = depacketize(packets.map(p => p.payload));
    assert.equal(back.length, au.nals.length);
    back.forEach((n, i) => assert.ok(Buffer.from(n).equals(Buffer.from(au.nals[i]))));
    if (au.keyframe) assert.equal(packets[0].payload[0] & 0x1f, NAL.STAP_A, 'SPS + PPS (+ SEI) share the first packet');

    // werift's own H.264 depacketizer (what a receiver uses) gets the same Annex-B stream back.
    let frag;
    const out = [];
    for (const p of packets) {
      const h = H264RtpPayload.deSerialize(p.payload, frag);
      frag = h.fragment;
      if (h.payload) out.push(h.payload);
    }
    const expected = Buffer.concat(au.nals.map(n => Buffer.concat([Buffer.of(0, 0, 0, 1), n])));
    assert.ok(Buffer.concat(out).equals(expected), 'werift depacketizes our packets to the original frame');
  }
  assert.ok(fu > 0 && stap > 0 && single > 0, `all three packet kinds used (FU-A ${fu}, STAP-A ${stap}, single ${single})`);
});

test('FU-A fragments keep the NAL header bits and set start/end flags', () => {
  const nal = Buffer.alloc(3000, 7);
  nal[0] = 0x65; // NRI 3, IDR
  const packets = packetizeAccessUnit([nal], { mtu: 1200 });
  assert.equal(packets.length, 3);
  for (const [i, p] of packets.entries()) {
    assert.equal(p.payload[0], 0x60 | NAL.FU_A);
    assert.equal(p.payload[1] & 0x1f, NAL.IDR);
    assert.equal(!!(p.payload[1] & 0x80), i === 0, 'S bit');
    assert.equal(!!(p.payload[1] & 0x40), i === 2, 'E bit');
  }
  // Annex-B with 3- and 4-byte start codes and an access unit delimiter (which is never sent).
  const annexB = Buffer.concat([Buffer.of(0, 0, 0, 1, 0x09, 0xf0), Buffer.of(0, 0, 1), Buffer.of(0x67, 1, 2), Buffer.of(0, 0, 0, 1), Buffer.of(0x68, 3)]);
  const nals = splitAnnexB(annexB);
  assert.deepEqual(nals.map(n => [...n]), [[0x09, 0xf0], [0x67, 1, 2], [0x68, 3]]);
  const p = packetizeAccessUnit(nals);
  assert.equal(p.length, 1);
  assert.deepEqual(depacketize(p.map(x => x.payload)).map(n => [...n]), [[0x67, 1, 2], [0x68, 3]]);
});

test('RTP clocks: 90 kHz video that never goes backwards, 48 kHz audio in steps of 960', () => {
  const v = new VideoClock();
  const a = v.ts(1_000_000);
  assert.equal(v.ts(1_033_333), (a + 3000) % 2 ** 32);
  assert.equal(v.ts(2_000_000), (a + 90000) % 2 ** 32);
  // The app restarted capture and its clock started again: RTP time keeps going forward.
  const after = v.ts(5);
  assert.ok(((after - (a + 90000)) >>> 0) > 0 && ((after - (a + 90000)) >>> 0) < 10000);

  const c = new AudioClock();
  const first = c.next(500_000);
  assert.equal(first.marker, true);
  const second = c.next(520_000);
  assert.equal(second.marker, false);
  assert.equal((second.ts - first.ts) >>> 0, 960);
  const late = c.next(540_400); // a little jitter stays on the grid
  assert.equal((late.ts - second.ts) >>> 0, 960);
  const gap = c.next(700_000); // capture paused
  assert.equal(gap.marker, true, 'first packet after a gap is marked');
  assert.equal((gap.ts - first.ts) >>> 0, 10 * 960);
  const dup = c.next(700_000); // the same timestamp twice still moves on
  assert.equal((dup.ts - gap.ts) >>> 0, 960);
});

test('a sound clock a little off the computer\'s leaves no holes in sound that misses nothing; a real pause still does', () => {
  for (const off of [-100e-6, 20e-6, 100e-6, 1e-3]) {
    const c = new AudioClock();
    let last = c.next(1e9).ts, holes = 0, pts = 1e9;
    for (let i = 1; i < 90_000; i++) { // half an hour
      pts = 1e9 + i * 20_000 * (1 + off);
      const { ts, marker } = c.next(pts);
      if (marker || ((ts - last) >>> 0) !== 960) holes++;
      last = ts;
    }
    assert.equal(holes, 0, `${off * 1e6} in a million`);
    assert.ok(Math.abs(c.behindUs / 20_000 - Math.max(0, off) * 90_000) <= 1, `counted for the log: ${c.behindUs}`);
    if (off < 0) continue; // (a fast clock is ahead by then, and a pause is shorter by that much, as it always was)
    const { ts, marker } = c.next(pts + 520_000);
    assert.ok(marker && Math.abs(((ts - last) >>> 0) / 960 - 26) <= 3, `a pause of half a second: ${((ts - last) >>> 0) / 960} steps`);
  }
});

function fakeClock() {
  let t = 0;
  return { now: () => t, tick: ms => { t += ms; } };
}

// Reports as they look once every lost packet has been sent again: nothing lost, and no queue (the link was full from
// the start, so its full buffer is the shortest round trip there is). `asked(target)` is the share asked for again.
function steadily(asked, secs, { sent = t => t, preset = P.balanced } = {}) {
  const clock = fakeClock(), targets = [];
  const b = new BitrateController({ preset, now: clock.now, sentKbps: () => sent(b?.target ?? preset.kbps) });
  for (let i = 0; i < secs; i++) {
    clock.tick(1000);
    b.noteAskedAgain(asked(b.target, i));
    b.onReport({ fractionLost: 0.01, rtt: 0.27 });
    targets.push(b.target);
  }
  return targets;
}

test('bitrate: packets asked for again for seconds on end are the link running out, whatever the reports say', () => {
  // A link of 4000 kbit/s: what is sent beyond it is asked for again.
  const targets = steadily(target => Math.max(0, 1 - 4000 / target), 20);
  assert.ok(Math.min(...targets) < 4000, `came down to ${Math.min(...targets)}`);
  assert.ok(targets[4] < 4400, `within five seconds, not ${targets[4]}`);
  assert.ok(Math.min(...targets) > 3000, `and no further than it had to: ${Math.min(...targets)}`);
});

// Over the relay, little moving on screen, frames being dropped: the round trip spikes for `spike` reports (half a second
// each), then is as before.
function quietSpike({ spike, offered, stalled = false }) {
  const clock = fakeClock();
  let rtt = 0.06, holding = false;
  const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => offered * 0.8, deliveredKbps: () => holding ? 29 : offered * 0.8,
    offeredKbps: () => offered, holdingBack: () => holding, stalled: () => stalled && holding });
  const run = n => { for (let i = 0; i < n; i++) { clock.tick(500); b.onReport({ fractionLost: 0, rtt }); } };
  run(10);
  const before = b.target;
  // (Held back for a while already: too long to be taken for a still screen.)
  holding = true; run(6);
  rtt = 0.37; run(spike);
  const cut = b.target;
  holding = false; rtt = 0.06; run(12);
  return { before, cut, after: b.target, room: b.room };
}

test('bitrate: over the relay, a delay spike with little being sent is a moderate cut, soon climbed back from', () => {
  const { before, cut, after, room } = quietSpike({ spike: 3, offered: P.balanced.kbps * 0.4 });
  assert.ok(cut < before && cut >= before * 0.55, `${before} to ${cut}`);
  assert.ok(after >= before * 0.95, `back at ${after} of ${before} six seconds later`);
  assert.equal(room, 0, 'nothing learned about the link');
});

test('bitrate: over the relay, a queue that stays after that cut is the link, however little is being sent', () => {
  const { before, cut } = quietSpike({ spike: 10, offered: P.balanced.kbps * 0.4 });
  assert.ok(cut <= before * 0.3, `${before} to ${cut}`);
});

test('bitrate: over the relay, a queue with a busy screen is cut to what gets through, as ever', () => {
  const { before, cut } = quietSpike({ spike: 3, offered: P.balanced.kbps });
  assert.ok(cut <= before * 0.3, `${before} to ${cut}`);
});

test('bitrate: over the relay, the link standing still for a moment is a moderate cut on a busy screen too', () => {
  const { before, cut, after, room } = quietSpike({ spike: 3, offered: P.balanced.kbps, stalled: true });
  assert.ok(cut >= before * 0.55, `${before} to ${cut}`);
  assert.ok(after >= before * 0.95, `${after} of ${before}`);
  assert.equal(room, 0);
  const longer = quietSpike({ spike: 10, offered: P.balanced.kbps, stalled: true });
  assert.ok(longer.cut <= longer.before * 0.3, `still queueing seconds later: ${longer.before} to ${longer.cut}`);
});

test('bitrate: over the relay, a link far too slow looks like one standing still, but is cut for in full the second time', () => {
  // What gets through besides the stalls: all of it, or 400 kbit/s of it.
  const twice = link => {
    const clock = fakeClock();
    let rtt = 0.06, still = false;
    const sent = () => b.target * 0.9;
    const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => b ? sent() : 0, deliveredKbps: () => still ? Math.min(link, 300) : Math.min(link, sent()),
      offeredKbps: () => sent(), stalled: () => still });
    const run = n => { for (let i = 0; i < n; i++) { clock.tick(500); b.onReport({ fractionLost: 0, rtt }); } };
    const stall = () => { const before = b.target; still = true; rtt = 0.6; run(2); still = false; rtt = 0.06; return b.target / before; };
    run(4);
    const first = stall();
    run(12);
    return { first, second: stall() };
  };
  const pausing = twice(Infinity), slow = twice(400);
  assert.ok(pausing.first >= 0.55 && pausing.second >= 0.55, `a link that pauses: ${JSON.stringify(pausing)}`);
  assert.ok(slow.first >= 0.55, 'at first they look the same');
  assert.ok(slow.second <= 0.3, `a slow link: ${JSON.stringify(slow)}`);
});

test('bitrate: over the relay, a queue that does not clear once data flows again is a slow link, found within two seconds', () => {
  // One wait at the start, taken for a stall. Then what waited either arrives, or keeps coming at 400 kbit/s.
  const after = slow => {
    const clock = fakeClock();
    let got = 0, rtt = 0.06, still = false, out = 2500;
    const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => out, deliveredKbps: () => got,
      offeredKbps: () => out, holdingBack: () => still, stalled: () => still });
    const run = n => { for (let i = 0; i < n; i++) { clock.tick(500); b.onReport({ fractionLost: 0, rtt }); } };
    got = slow ? 350 : 2500; run(2);
    const before = b.target;
    still = true; rtt = 0.9; got = 0; run(2);
    const soft = b.target;
    out = 300; got = slow ? 350 : 2500; rtt = slow ? 0.8 : 0.06; run(4);
    return { before, soft, then: b.target };
  };
  const slow = after(true), pausing = after(false);
  assert.ok(slow.soft >= slow.before * 0.55 && pausing.soft >= pausing.before * 0.55, JSON.stringify({ slow, pausing }));
  assert.ok(slow.then <= 350, `cut to what gets through: ${JSON.stringify(slow)}`);
  assert.ok(pausing.then >= pausing.soft, `left alone: ${JSON.stringify(pausing)}`);
});

// A 400 kbit/s link, its buffer filled by the session's first pictures, and a picture that uses all it is given: how late it
// is (ms of queue) at each report, and the bitrate.
function filledFromTheStart({ link = 400, over = 1.38, queued = 600, secs = 12 } = {}) {
  const clock = fakeClock(), late = [], targets = [];
  let q = queued; // ms
  const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => b?.target ?? 0, deliveredKbps: () => Math.min(link, q > 0 ? link : b.target),
    offeredKbps: () => b.target, dueKbps: () => b.target });
  clock.tick(500);
  b.noteRtt(0.08 + q / 1000);
  assert.ok(b.noteMeasured(link * over), 'the first pictures said how fast it is, or thought so');
  for (let i = 0; i < secs * 2; i++) {
    clock.tick(500);
    q = Math.max(0, q + (b.target / link - 1) * 500);
    b.onReport({ fractionLost: 0, rtt: 0.08 + q / 1000 });
    late.push(Math.round(q)); targets.push(b.target);
  }
  return { late, targets };
}

test('bitrate: over the relay, a queue there since the first picture is let empty before more is sent', () => {
  const { late, targets } = filledFromTheStart();
  const told = JSON.stringify({ late, targets });
  assert.ok(late.slice(12).every(q => q < 200), `the picture catches up: ${told}`);
  assert.ok(targets.at(-1) >= 300, `and the link is used after: ${told}`);
});

// Two losses a second apart, then a clean link: the highest target in the half minute after. `clean`: reports with the
// link's own round trip before that; `with41`, `rtt`: the round trips that come with the losses.
function afterTwoLosses({ clean = 0, early, with41, rtt }) {
  const clock = fakeClock();
  let sent = 6200, got = 3600;
  const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => sent, receivedKbps: () => got });
  for (let i = 0; i < clean; i++) { clock.tick(500); b.onReport({ fractionLost: 0, rtt: 0.04 }); }
  clock.tick(700);
  if (early) b.noteRtt(early);
  clock.tick(1000);
  if (with41) { b.noteRtt(with41); clock.tick(1); }
  b.onReport({ fractionLost: 0.41 });
  clock.tick(1100);
  sent = 3200; got = 3750;
  b.onReport({ fractionLost: 0.13, rtt });
  let top = 0;
  for (let i = 0; i < 30; i++) {
    clock.tick(1000);
    sent = got = b.target;
    b.onReport({ fractionLost: 0, rtt: 0.04 });
    top = Math.max(top, b.target);
  }
  return top;
}

// One big picture queues for a moment, and the browser's estimate falls to 461 kbit/s and rises 3% a second from there.
// `cap`: what the link carries from then on. The target at its lowest, and second by second.
function afterBigPicture(cap) {
  const clock = fakeClock();
  let sent = 0, got = 0;
  const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => sent, receivedKbps: () => got });
  clock.tick(5000);
  b.noteRtt(0.04);
  const went = [];
  let remb = 461, queue = 0;
  for (let s = 0; s < 12; s++) {
    sent = b.target * 0.9;
    got = s ? Math.min(sent, cap) : sent; // (the reports tell of the second before)
    queue = s === 0 ? 90 : Math.min(400, Math.max(0, (sent - cap) / cap * 1000));
    for (let half = 0; half < 2; half++) { // (the reports and the estimate come about twice a second)
      clock.tick(505);
      b.onReport({ fractionLost: 0, rtt: 0.04 + queue / 1000 });
      b.onRemb(Math.round(remb) * 1000);
      remb *= 1.015;
    }
    went.push(b.target);
  }
  return went;
}

test('bitrate: after one big picture, an estimate far below what arrives doesn\'t take the target to the floor', () => {
  // A 10 Mbit/s link, real Windows, December 2026: 5218 -> 2609 -> 1305 -> 653 -> 459 -> 217, 640x360, half a minute to come back.
  const went = afterBigPicture(10000);
  assert.ok(Math.min(...went) >= P.balanced.kbps * 0.45, `lowest ${Math.min(...went)}: ${went}`);
  assert.ok(went.at(-1) >= P.balanced.kbps * 0.9, `back within 12 s: ${went}`);
});

test('bitrate: a link that really got that slow is still followed down', () => {
  const went = afterBigPicture(500);
  assert.ok(went.findIndex(k => k <= 600) >= 0 && went.findIndex(k => k <= 600) <= 5, `within 6 s: ${went}`);
});

test('bitrate: an estimate still rising to meet a screen that began to move is no reason to cut; one that falls is', () => {
  // Traced on real Windows with no limit on the link: calm, then all of the screen moving, one slow round trip.
  const clock = fakeClock();
  let sent = 2500;
  const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => sent, receivedKbps: () => sent });
  let remb = 2300;
  const step = rtt => { clock.tick(650); b.onReport({ fractionLost: 0, rtt }); b.onRemb(remb * 1000); };
  for (let i = 0; i < 10; i++) { step(0.005); remb *= 1.02; }
  const before = b.target;
  sent = 7000;
  for (const rtt of [0.005, 0.062, 0.041, 0.037, 0.045, 0.02, 0.005]) { step(rtt); remb *= 1.05; }
  assert.ok(remb < before * 0.9, `still far below: ${remb}`);
  assert.ok(b.target >= before, `not cut: ${before} to ${b.target}`);
  remb = 2500; // now it falls: the link
  step(0.05); step(0.06);
  assert.ok(b.target < before * 0.8, `cut: ${b.target}`);
});

test('bitrate: a link full from the first second keeps the ceiling found, though its round trips show no queue', () => {
  for (const when of [{ rtt: 0.27 }, { with41: 0.275, rtt: 0.275 }, { early: 0.27, with41: 0.275, rtt: 0.11 }]) {
    const top = afterTwoLosses(when);
    assert.ok(top <= 3750, `held below what the link carries, not climbed to ${top} (${JSON.stringify(when)})`);
    assert.ok(top >= 3750 * 0.8, `and close to it: ${top}`);
  }
});

test('bitrate: with round trips from well before the loss to say nothing queues, it is still Wi-Fi', () => {
  const top = afterTwoLosses({ clean: 8, with41: 0.04, rtt: 0.04 });
  assert.ok(top >= P.balanced.kbps, `back up to the preset's bitrate: ${top}`);
});

test('bitrate: a second of packets asked for again every few seconds is Wi-Fi, and no reason to slow down', () => {
  const targets = steadily((_, i) => i % 7 === 3 ? 0.2 : 0.01, 40);
  assert.ok(Math.min(...targets) >= P.balanced.kbps, `${Math.min(...targets)}`);
});

test('bitrate: a link that loses packets however little it carries is not cut for it again and again', () => {
  const targets = steadily(() => 0.15, 120);
  assert.ok(Math.min(...targets) > P.balanced.kbps * 0.6, `${Math.min(...targets)}: one cut to find out, no more`);
  assert.ok(targets.at(-1) >= P.balanced.kbps * 0.95, `and back up once it made no difference: ${targets.at(-1)}`);
});

test('pacer: a big keyframe leaves over several ticks within ~2.5x the target rate', async () => {
  const clock = fakeClock();
  const sent = [];
  const pacer = new Pacer({ rateKbps: () => 4000, send: p => sent.push({ at: clock.now(), bytes: p.payload.length }), now: clock.now });
  const packets = Array.from({ length: 100 }, () => ({ payload: Buffer.alloc(1200), marker: false }));
  packets.at(-1).marker = true;
  pacer.push({ packets, bytes: 120000, keyframe: true, ts: 1 });
  clearInterval(pacer.timer); // drive it by hand
  pacer.timer = null;
  for (let i = 0; i < 400 && sent.length < 100; i++) { clock.tick(5); pacer._tick(); }
  assert.equal(sent.length, 100);
  // 4000 kbps × 2.5 = 1250 bytes per ms: 120 kB takes about 96 ms, never all at once.
  const span = sent.at(-1).at - sent[0].at;
  assert.ok(span >= 80 && span <= 120, `spread over ${span} ms`);
  const perTick = new Map();
  for (const s of sent) perTick.set(s.at, (perTick.get(s.at) ?? 0) + s.bytes);
  assert.ok(Math.max(...perTick.values()) <= 2 * 5 * 1250 + 1300, 'no tick sends more than two ticks of budget');
  pacer.stop();
});

test('pacer: ticks that come late (Windows: every 15.6 ms) are made up for, an idle second is not', t => {
  const clock = fakeClock();
  let sent = 0;
  const pacer = new Pacer({ rateKbps: () => 4000, send: p => { sent += p.payload.length; }, now: clock.now });
  t.after(() => pacer.stop()); // (its timer would keep a failed run going for good)
  const packets = n => Array.from({ length: n }, () => ({ payload: Buffer.alloc(1200) }));
  clock.tick(1000); // idle: one Windows tick's worth (16 ms) at 2.5 x 4000 kbit/s may go at once, 20 kB, and no more
  pacer.push({ packets: packets(16), bytes: 19200 });
  assert.equal(pacer.queue.length, 0, 'a picture of 19 kB waits for no tick');
  clock.tick(1000);
  sent = 0;
  pacer.push({ packets: packets(50), bytes: 60000, keyframe: true });
  assert.ok(sent <= 20000 + 1200, `${sent} bytes at once after an idle second`);
  let ticks = 0;
  while (pacer.queue.length) { clock.tick(15.6); pacer._tick(); ticks++; }
  assert.equal(ticks, 2, '60 kB at 1250 bytes a ms: 16 ms at once, then 31, not 47');
  // A stall is not a late tick: no more than 20 ms of it counts.
  clock.tick(1000);
  pacer.push({ packets: packets(80), bytes: 96000, keyframe: true });
  sent = 0;
  clock.tick(200); pacer._tick();
  assert.ok(sent <= 25000 + 1200, `${sent} bytes after a 200 ms stall`);
  pacer.stop();
});

test('pacer: a whole picture takes the place of what still waits ahead of it', () => {
  let t = 0;
  const p = new Pacer({ rateKbps: () => 480, now: () => t, send: () => {} }); // (150 bytes a ms)
  const push = (bytes, keyframe, stuck = false) => { p.push({ bytes, keyframe, stuck, ts: 0, packets: Array.from({ length: bytes / 1200 }, () => ({ payload: Buffer.alloc(1200) })) }); clearInterval(p.timer); p.timer = 1; };
  const go = ms => { for (const end = t + ms; t < end;) { t += 5; p._tick(); if (!p.queue.length) p.timer = 1; } };
  const waiting = () => p.queue.map(f => f.bytes);
  try {
    push(36_000, false); go(50); push(1200, false); push(2400, false);
    push(60_000, true);
    assert.deepEqual(waiting(), [36_000, 60_000], 'what is leaving goes on, the rest is of no use any more');
    p.clear();
    push(36_000, false); go(50); push(1200, false);
    push(60_000, true, true);
    assert.deepEqual(waiting(), [60_000], 'nothing goes ahead for a viewer that can\'t show it');
    push(1200, false);
    push(24_000, true);
    assert.deepEqual(waiting(), [24_000], 'nor a big one with more left than the new one is');
  } finally { p.timer = null; p.stop(); }
});

test('pacer: when far behind it drops what is queued and asks for a keyframe', () => {
  const clock = fakeClock();
  let overflows = 0;
  const pacer = new Pacer({ rateKbps: () => FLOOR_KBPS, send: () => {}, now: clock.now, onOverflow: () => overflows++ });
  const frame = keyframe => ({ packets: Array.from({ length: 50 }, () => ({ payload: Buffer.alloc(1200) })), bytes: 60000, keyframe, ts: 0 });
  assert.equal(pacer.push(frame(false)), true);
  clearInterval(pacer.timer);
  pacer.timer = null;
  clock.tick(400);
  assert.equal(pacer.push(frame(false)), false, 'refused: the queue is 400 ms behind');
  assert.equal(overflows, 1);
  assert.equal(pacer.queue.length, 0);
  assert.equal(pacer.push(frame(true)), true, 'a keyframe is always taken');
  // A keyframe that arrives when the queue is far behind is itself the fresh start: the caller is told so, and must
  // not go on waiting for (and asking for) yet another keyframe.
  const fresh = [];
  const p2 = new Pacer({ rateKbps: () => FLOOR_KBPS, send: () => {}, now: clock.now, onOverflow: k => fresh.push(k) });
  p2.push(frame(false));
  clearInterval(p2.timer);
  p2.timer = null;
  clock.tick(400);
  assert.equal(p2.push(frame(true)), true);
  assert.deepEqual(fresh, [true]);
  assert.equal(p2.queue.length, 1, 'only the keyframe is queued');
  pacer.stop();
  p2.stop();
});

// The seconds a busy screen takes from the preset's bitrate to three times it, with these round trips (ms, over and over),
// and how many of its steps were a quarter up.
function climb(rtts, { delivered = () => null, first = [], shown = 0 } = {}) {
  const clock = fakeClock();
  const preset = { ...P.balanced, kbps: 10000, maxKbps: 30000 };
  const b = new BitrateController({ preset, now: clock.now, sentKbps: () => b?.target ?? preset.kbps, deliveredKbps: delivered,
    provenSince: () => shown });
  let leaps = 0;
  for (const ms of first) { clock.tick(1100); b.noteRtt(ms / 1000); }
  for (let i = 0; i < 60; i++) {
    clock.tick(1100);
    const before = b.target;
    b.onReport({ fractionLost: 0, rtt: rtts[i % rtts.length] / 1000 });
    if (b.target > before * 1.2) leaps++;
    if (b.target >= preset.maxKbps) return { s: (i + 1) * 1.1, leaps };
  }
  return { s: Infinity, leaps };
}

test('bitrate: on the home network a busy screen has what it needs in a few seconds; elsewhere it climbs as carefully as ever', () => {
  const home = climb([2]), careful = climb([30]);
  assert.ok(home.s < 8, `nearby: ${home.s} s`);
  assert.ok(careful.s > 14 && !careful.leaps, `further away: ${careful.s} s`);
  assert.ok(climb([2, 25]).s < 8, 'one late round trip of two is a busy computer, not a distant viewer');
  assert.ok(climb([2], { delivered: () => 1e6 }).s > 14, 'not over the relay');
  const filling = climb([18], { first: [2, 2, 2, 2] });
  assert.ok(filling.leaps <= 1, `short round trips from while the screen was still are forgotten after one step: ${filling.leaps}`);
});

test('bitrate: over the relay it climbs quickly only as far as pictures have been seen to get through', () => {
  const relay = shown => climb([30], { delivered: () => 1e6, shown });
  assert.deepEqual(relay(0), climb([30]), 'nothing seen: as carefully as ever');
  assert.deepEqual(relay(10000), relay(0), 'nor when what was seen is no more than what is sent already');
  assert.ok(relay(60000).s < 8, `seen to carry it all: ${relay(60000).s} s`);
  const part = relay(20000); // 70% of it: 14 Mbit/s
  assert.ok(part.leaps === 1 && part.s < relay(0).s && part.s > 10, `quickly to 14 Mbit/s, then as ever: ${part.leaps} leaps, ${part.s} s`);
});

test('a request for lost packets with the browser\'s estimate behind it, in one message: only what it asks for', () => {
  const nack = new RtcpTransportLayerFeedback({ feedback: new GenericNack({ senderSsrc: 1, mediaSourceSsrc: 1111, lost: [50397, 50399, 50426, 65535] }) });
  const remb = new RtcpPayloadSpecificFeedback({ feedback: new ReceiverEstimatedMaxBitrate({ senderSsrc: 1, mediaSsrc: 0, ssrcNum: 1, brExp: 4, brMantissa: 200_000, ssrcFeedbacks: [1111] }) });
  const got = RtcpPacketConverter.deSerialize(Buffer.concat([nack.serialize(), remb.serialize(), nack.serialize()]));
  assert.deepEqual(got.filter(p => p.type === RtcpTransportLayerFeedback.type).map(p => p.feedback.lost), [[50397, 50399, 50426, 65535], [50397, 50399, 50426, 65535]]);
  assert.equal(Number(got.find(p => p.type === RtcpPayloadSpecificFeedback.type).feedback.bitrate), 200_000 * 2 ** 4);
});

test('bitrate: backs off on loss and on REMB, creeps up when clean, stays within the floor and the ceiling', () => {
  const clock = fakeClock();
  const targets = [];
  const b = new BitrateController({ preset: P.balanced, now: clock.now, onTarget: k => targets.push(k) });
  assert.equal(b.target, 5000);
  assert.equal(b.link, 'good');
  clock.tick(1000);
  b.onReport({ fractionLost: 0.3, rtt: 0.05 });
  assert.equal(b.target, 4250);
  assert.deepEqual(targets, [4250], 'a >10% change is reported');
  assert.equal(b.link, 'good', 'one bad report is not a slow connection yet');
  b.onReport({ fractionLost: 0.12 });
  assert.equal(targets.length, 1, 'a small further change is not reported');
  clock.tick(LINK_SLOW_AFTER_MS);
  assert.equal(b.link, 'slow', 'still losing a few seconds on: slow');
  for (let i = 0; i < 40; i++) { clock.tick(10000); b.onReport({ fractionLost: 0.5 }); }
  assert.equal(b.target, FLOOR_KBPS);
  for (let i = 0; i < 200; i++) { clock.tick(1500); b.onReport({ fractionLost: 0, rtt: 0.03 }); }
  assert.equal(b.target, P.balanced.maxKbps, 'never above the preset ceiling');
  assert.equal(b.link, 'good');
  // The browser says it can only take 2 Mbps, and a little loss backs it up: followed down, but by at most half at a
  // time, once a second.
  clock.tick(1000);
  b.onReport({ fractionLost: 0.05, rtt: 0.03 });
  b.onRemb(2_000_000);
  assert.equal(b.target, P.balanced.maxKbps / 2, 'one estimate halves the target at most');
  clock.tick(500);
  b.onRemb(2_000_000);
  assert.equal(b.target, P.balanced.maxKbps / 2, 'and not twice within a second');
  for (let i = 0; i < 3; i++) { clock.tick(1000); b.onRemb(2_000_000); }
  assert.equal(b.target, 1800, 'repeated estimates still get all the way down');
  // With nothing else saying the link is full (no queue building, no loss) the estimate stops counting a few seconds
  // after the last cut, and the target grows past it: on a phone's Wi-Fi the estimate falls on jitter alone.
  for (let i = 0; i < 10; i++) { clock.tick(3000); b.onRemb(2_000_000); b.onReport({ fractionLost: 0, rtt: 0.03 }); }
  assert.ok(b.target > 2500, `grows past an estimate nothing backs up: ${b.target}`);
  // REMB in the first two seconds of a preset is ignored (the browser's estimate starts low).
  b.setPreset(P.smooth);
  b.onRemb(100_000);
  assert.equal(b.target, P.smooth.kbps);
});

test('bitrate: a low estimate after a still screen is not believed, and a real cut recovers quickly', () => {
  const clock = fakeClock();
  let sent = 5000;
  const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => sent });
  clock.tick(5000);
  // The screen has been still: 200 kbit/s going out, so the browser's estimate has sunk to about 1.5 times that.
  sent = 200;
  b.onRemb(320_000);
  assert.equal(b.target, 5000, 'the estimate only reflects how little was sent');
  for (let i = 0; i < 5; i++) { clock.tick(1500); b.onRemb(320_000); b.onReport({ fractionLost: 0 }); }
  assert.ok(b.target >= 5000, 'and it does not hold the target down either');
  // A delay blip while quiet: Chrome reports 85% of the trickle it receives, below even what is being sent. That
  // used to floor the target (10 Mbit/s to ~500 kbit/s in host.log) and the picture with it; it says nothing about
  // the link, so it is not believed either.
  b.onRemb(170_000);
  assert.equal(b.target, 5000, 'a blip on a still screen does not floor the bitrate');
  // Busy again, and now the browser really is getting too much (a little loss backs it up): followed down.
  sent = 5000;
  clock.tick(1100);
  b.onReport({ fractionLost: 0.05 });
  b.onRemb(3_000_000);
  assert.equal(b.target, 2700);
  // The link is fine after all: back to the preset's bitrate within a few seconds, not half a minute.
  let steps = 0;
  while (b.target < P.balanced.kbps && steps < 60) {
    clock.tick(1100);
    sent = b.target * 0.95;
    b.onRemb(sent * 1500);
    b.onReport({ fractionLost: 0 });
    steps++;
  }
  assert.ok(steps <= 14, `recovered in ${steps} steps`);
});

test('bitrate: a blip is not a slow connection; the note comes and goes only after a few seconds', () => {
  const clock = fakeClock();
  const b = new BitrateController({ preset: P.balanced, now: clock.now });
  // Wi-Fi hiccups: a burst of loss every ten seconds, clean in between. The numbers flick to "slow" each time, but
  // never stay there long enough to tell the viewer the connection is slow.
  for (let i = 0; i < 10; i++) {
    clock.tick(500);
    b.onReport({ fractionLost: 0.2, rtt: 0.02 });
    assert.equal(b.link, 'good', `hiccup ${i}`);
    for (let j = 0; j < 19; j++) {
      clock.tick(500);
      b.onReport({ fractionLost: 0, rtt: 0.02 });
      assert.equal(b.link, 'good', `hiccup ${i}, ${j * 500 + 500} ms on`);
    }
  }
  // Really slow: losing steadily. Said once it has lasted LINK_SLOW_AFTER_MS.
  const c = new BitrateController({ preset: P.balanced, now: clock.now });
  let slowAt = null;
  const from = clock.now();
  for (let i = 0; i < 20 && slowAt === null; i++) {
    clock.tick(500);
    c.onReport({ fractionLost: 0.15, rtt: 0.02 });
    if (c.link === 'slow') slowAt = clock.now() - from;
  }
  assert.ok(slowAt !== null && slowAt >= LINK_SLOW_AFTER_MS && slowAt <= LINK_SLOW_AFTER_MS + 1000, `slow after ${slowAt} ms`);
  // Fine again: the note stays until the link has been fine for LINK_GOOD_AFTER_MS, and the target is back.
  const cleanFrom = clock.now();
  let goodAt = null;
  for (let i = 0; i < 200 && goodAt === null; i++) {
    clock.tick(500);
    c.onReport({ fractionLost: 0, rtt: 0.02 });
    if (c.link === 'good') goodAt = clock.now() - cleanFrom;
  }
  assert.ok(goodAt !== null && goodAt >= LINK_GOOD_AFTER_MS, `good again after ${goodAt} ms`);
});

test('bitrate: near where the link last ran out it creeps instead of leaping, and a quiet screen never probes', () => {
  const clock = fakeClock();
  let sent = 10000;
  const b = new BitrateController({ preset: P.sharp, now: clock.now, sentKbps: () => sent });
  clock.tick(5000);
  // Busy at 10 Mbit/s and losing 40%: the link ran out at 10 Mbit/s, and only 6 got through. The cut goes to what got
  // through (and a little less), not a fixed step.
  b.onReport({ fractionLost: 0.4 });
  assert.equal(b.target, 5700);
  assert.equal(b.ceiling, 6000, 'where it ran out: what got through, not what was sent into it');
  // Loss reported again a moment later is the same burst: not cut twice.
  clock.tick(100);
  b.onReport({ fractionLost: 0.4 });
  assert.equal(b.target, 5700, 'one cut per round trip');
  // Clean again: already above 85% of where it ran out, so only 3% a second.
  const seen = [];
  for (let i = 0; i < 6; i++) {
    clock.tick(2100);
    sent = b.target;
    b.onReport({ fractionLost: 0 });
    seen.push(b.target);
  }
  assert.ok(seen[0] > 5700, 'it does creep up');
  for (let i = 0; i < seen.length; i++) {
    const prev = i ? seen[i - 1] : 5700;
    assert.ok(seen[i] <= Math.ceil(prev * 1.03), `step ${i}: ${prev} → ${seen[i]}`);
  }
  // Well below where it ran out (a deeper cut): back to 85% of it quickly.
  const d = new BitrateController({ preset: P.sharp, now: clock.now, sentKbps: () => 3000 });
  clock.tick(5000);
  d.ceiling = 6000;
  d.ceilingAt = clock.now();
  d.target = 3000;
  const ups = [];
  for (let i = 0; i < 4; i++) { clock.tick(2100); d.onReport({ fractionLost: 0 }); ups.push(d.target); }
  assert.deepEqual(ups, [3750, 4688, 5100, 5253], 'a quarter a step up to 85% of where it ran out, then 3%');
  // Two minutes later the ceiling is forgotten and normal probing resumes.
  clock.tick(CEILING_MEMORY_MS);
  sent = b.target;
  const before = b.target;
  b.onReport({ fractionLost: 0 });
  assert.ok(b.target >= Math.round(before * 1.08), `${before} → ${b.target}`);

  // A still screen (little going out) brings the target back to the preset's bitrate but never probes above it.
  const q = new BitrateController({ preset: P.sharp, now: clock.now, sentKbps: () => 200 });
  for (let i = 0; i < 30; i++) { clock.tick(2100); q.onReport({ fractionLost: 0 }); }
  assert.equal(q.target, P.sharp.kbps);

  // Switching preset keeps what was learned: Sharp right after the link ran out (4 Mbit/s sent, 30% of it lost, so
  // 2.8 got through) starts below that.
  const c = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => 4000 });
  clock.tick(5000);
  c.target = 4000;
  c.onReport({ fractionLost: 0.3 });
  c.setPreset(P.sharp);
  assert.equal(c.target, 2380, '85% of the 2.8 Mbit/s that got through, not 10 Mbit/s');
  clock.tick(CEILING_MEMORY_MS + 1);
  c.setPreset(P.balanced);
  c.setPreset(P.sharp);
  assert.equal(c.target, P.sharp.kbps, 'an old ceiling is forgotten');
});

test('bitrate: jitter is not a full link, a queue building up is, and the cut goes to what gets through', () => {
  const clock = fakeClock();
  let sent = 2700;
  const b = new BitrateController({ preset: P.smooth, now: clock.now, sentKbps: () => sent });
  clock.tick(5000);
  b.target = 2700;
  // A phone on good Wi-Fi: the round trip wobbles between 10 and 45 ms, nothing is lost, and the browser's
  // delay-based estimate keeps falling below what is sent (host.log, November 2026: 2.7 Mbit/s to 300 kbit/s and
  // 640x400 in twelve seconds). None of that is followed.
  const wobble = [0.01, 0.045, 0.012, 0.03, 0.011, 0.04, 0.015];
  for (let i = 0; i < 30; i++) {
    clock.tick(700);
    b.onReport({ fractionLost: 0, rtt: wobble[i % wobble.length] });
    b.onRemb(Math.round(sent * 0.85) * 1000);
  }
  assert.ok(b.target >= 2700, `held up on jittery Wi-Fi: ${b.target}`);
  assert.equal(b.link, 'good');
  // Now the link really fills: packets queue, the round trip climbing 80, then 150 ms above its usual 10 ms. Cut to
  // 85% of what is going out at the second report in a row (one slow round trip is jitter).
  b.target = 2700;
  sent = 2600;
  clock.tick(3000);
  b.onReport({ fractionLost: 0, rtt: 0.09 });
  assert.equal(b.target, 2700, 'one slow round trip is not a queue');
  clock.tick(500);
  b.onReport({ fractionLost: 0, rtt: 0.16 });
  assert.ok(b.queueMs > QUEUE_FULL_MS);
  assert.equal(b.target, Math.round(2600 * 0.85));
  assert.match(b.why, /queueing/);
  // ... and once a queue backs it up, the browser's estimate is believed too.
  sent = 2000;
  clock.tick(1100);
  b.onRemb(1_200_000);
  assert.equal(b.target, Math.round(2600 * 0.85 / 2), "followed down, by at most half at a time");
});

test('bitrate: above a cautious start the link is climbed a tenth a second, until it first runs out', () => {
  const clock = fakeClock();
  let sent = 3000, got = 3000;
  const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => sent, deliveredKbps: () => got, startAt: 3000 });
  assert.equal(b.target, 3000);
  const seen = [];
  for (let i = 0; i < 4; i++) { clock.tick(1100); sent = got = b.target; b.onReport({ fractionLost: 0, rtt: 0.16 }); seen.push(b.target); }
  assert.deepEqual(seen, [3000, 3300, 3630, 3993], 'nothing in the first two seconds, then a tenth a second');
  // The link runs out: cut, and from then on the usual climb back (to 85% of where it ran out, then slowly).
  got = 3000;
  clock.tick(600); b.onReport({ fractionLost: 0, rtt: 0.30 });
  clock.tick(600); b.onReport({ fractionLost: 0, rtt: 0.32 });
  assert.match(b.why, /queueing/);
  assert.ok(b.target < 3000, `cut: ${b.target}`);
});

test('bitrate over the relay: once the link has run out it holds below that, and looks again only once it is forgotten', () => {
  const clock = fakeClock();
  let sent = 3000, got = 3000;
  const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => sent, deliveredKbps: () => got, startAt: 3000 });
  const clean = () => { clock.tick(1100); sent = got = Math.min(b.target, 3900); b.onReport({ fractionLost: 0, rtt: 0.09 }); };
  for (let i = 0; i < 4; i++) clean();
  // Climbing into what this link hasn't carried: a 40 ms queue in two readings is enough to say it ran out.
  sent = 4400; got = 3900;
  clock.tick(500); b.onReport({ fractionLost: 0, rtt: 0.13 });
  clock.tick(500); b.onReport({ fractionLost: 0, rtt: 0.135 });
  assert.match(b.why, /queueing/);
  const ceiling = b.room;
  assert.equal(ceiling, 3900);
  // Clean from then on: back up to HOLD_AT of where it ran out, and no further while that is remembered.
  const highs = [];
  for (let t = 0; t < CEILING_MEMORY_MS - 10000; t += 1100) { clean(); highs.push(b.target); }
  assert.equal(Math.max(...highs), Math.round(ceiling * HOLD_AT), 'held below the link');
  // Forgotten: it climbs again (the link may be faster now).
  for (let i = 0; i < 12; i++) clean();
  assert.ok(b.target > ceiling, `climbing again: ${b.target}`);
});

test('bitrate: after a cut, an estimate that only echoes what is sent is not followed down again and again', () => {
  const clock = fakeClock();
  let sent = 3900;
  const b = new BitrateController({ preset: P.smooth, now: clock.now, sentKbps: () => sent });
  clock.tick(5000);
  b.target = 4000;
  // A 4 Mbit/s link fills: the round trip climbs 70, then 120 ms above its usual 50 ms. Cut once.
  b.noteRtt(0.05);
  clock.tick(500);
  b.onReport({ fractionLost: 0, rtt: 0.12 });
  clock.tick(500);
  b.onReport({ fractionLost: 0, rtt: 0.17 });
  const cut = b.target;
  assert.ok(cut < 3900 && cut >= 2500, `cut once: ${cut}`);
  // The queue drains (the round trip shrinking back) while Chrome's estimate is 85% of what it receives each second.
  const rtts = [0.14, 0.11, 0.08, 0.06, 0.05, 0.05];
  for (const rtt of rtts) {
    clock.tick(1000);
    sent = b.target * 0.95;
    b.onReport({ fractionLost: 0, rtt });
    b.onRemb(Math.round(sent * 0.85) * 1000);
  }
  assert.ok(b.target >= cut, `not followed down while the queue drains: ${cut} → ${b.target}`);
  // Fresh loss with the queue growing again after that (the link full, not Wi-Fi losing a burst): the estimate
  // counts again.
  clock.tick(1000);
  sent = b.target * 0.95;
  b.noteRtt(0.08);
  b.onReport({ fractionLost: 0.05, rtt: 0.085 });
  const before = b.target;
  clock.tick(1100);
  b.onRemb(Math.round(sent * 0.85) * 1000);
  assert.ok(b.target < before, `followed once the link says it is full again: ${before} → ${b.target}`);
  // An estimate far below what is sent is news about the link, and is followed even without fresh evidence.
  const c = new BitrateController({ preset: P.smooth, now: clock.now, sentKbps: () => 3800 });
  clock.tick(5000);
  c.target = 4000;
  c.onReport({ fractionLost: 0.2, rtt: 0.05 });
  const afterLoss = c.target;
  clock.tick(1100);
  c.onRemb(1_000_000);
  assert.ok(c.target < afterLoss, `a much lower estimate is followed: ${afterLoss} → ${c.target}`);
});

test('bitrate: after a cut, a clean link climbs back past 85% of where it ran out (not stuck there for minutes)', () => {
  // A session on a home network (host.log, December 2026): a 5% loss blip, then Chrome's estimate of 1.1 Mbit/s
  // followed down from 4.3 to 2.2 Mbit/s, remembered as the link running out at 2.8 Mbit/s. The quick climb stops at
  // 85% of that, 2389.35 kbit/s; the target, rounded to 2389, counted as below it for ever and stood there for the
  // ceiling's two minutes, where it should go on creeping up 3% a step.
  const clock = fakeClock();
  let sent = 2811;
  const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => sent });
  clock.tick(5000);
  b.target = 4320;
  b.noteRtt(0.01);
  b.onReport({ fractionLost: 0.05, rtt: 0.01 });
  clock.tick(400);
  b.onRemb(1_120_000);
  assert.ok(b.target < 2500, `followed down: ${b.target}`);
  const cut = b.target;
  let s = 0;
  while (b.target < P.balanced.kbps && s < 120) {
    clock.tick(1000);
    s++;
    sent = b.target * 0.9;
    b.onReport({ fractionLost: 0, rtt: 0.01 });
  }
  // And as it was only the browser's guess (not loss or a queue), past 85% it climbs 15% a second, not 3%: 67 s
  // back before, 17 s now.
  assert.ok(s <= 20, `back to the preset's ${P.balanced.kbps} kbit/s from ${cut} in ${s} s`);
  // A real wall is still remembered: running out again there is cut and then crept up to as before.
  clock.tick(1000);
  sent = b.target * 0.9;
  b.onReport({ fractionLost: 0.2, rtt: 0.01 });
  assert.ok(b.room > 0, 'running out again is remembered');
});

test('bitrate: a busy picture held below the preset (neither full nor clean) is noted in the log now and then', () => {
  const clock = fakeClock();
  const notes = [];
  const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => 2900, onHold: why => notes.push(why) });
  b.target = 3000;
  for (let s = 0; s < 25; s++) { clock.tick(1000); b.onReport({ fractionLost: 0.05, rtt: 0.04 }); }
  assert.equal(b.target, 3000, 'neither raised nor cut');
  assert.equal(notes.length, 2, `noted every ten seconds: ${JSON.stringify(notes)}`);
  assert.match(notes[0], /^5\.0% lost, queue \d+ ms, round trip 40 ms$/);
  // A clean link climbs instead, and says nothing of being held.
  const quiet = [];
  const c = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => c.target * 0.9, onHold: why => quiet.push(why) });
  c.target = 3000;
  for (let s = 0; s < 25; s++) { clock.tick(1000); c.onReport({ fractionLost: 0, rtt: 0.04 }); }
  assert.ok(c.target > 3000 && quiet.length === 0, `${c.target}, ${quiet.length} notes`);
});

test('bitrate: the viewer\'s memory of its link sets the start, below where it ran out, and is climbed past only gently', () => {
  const clock = fakeClock();
  const targets = [];
  const b = new BitrateController({ preset: P.balanced, now: clock.now, onTarget: k => targets.push(k), sentKbps: () => b.target * 0.9 });
  assert.equal(b.target, 5000);
  b.startFrom(3000);
  assert.equal(b.target, 2550, 'a little below where the link ran out');
  assert.deepEqual(targets, [2550], 'the encoder is told');
  // The viewer's saved preset, chosen a moment later, doesn't undo it.
  clock.tick(500);
  b.setPreset(P.balanced);
  assert.equal(b.target, 2550);
  // A clean link: past the remembered rate, but 15% a second rather than 25%.
  const ups = [];
  for (let i = 0; i < 6; i++) {
    clock.tick(1100);
    b.onReport({ fractionLost: 0, rtt: 0.05 });
    ups.push(b.target);
  }
  assert.ok(ups.at(-1) > 3000, `still climbs on a better link: ${ups}`);
  for (let i = 1; i < ups.length; i++) assert.ok(ups[i] <= Math.ceil(ups[i - 1] * 1.15) + 1, `gently: ${ups}`);
  // Too late (or after the link has been judged in this session): ignored.
  const c = new BitrateController({ preset: P.balanced, now: clock.now });
  clock.tick(11000);
  c.startFrom(1000);
  assert.equal(c.target, 5000, 'only in the first moments');
  const d = new BitrateController({ preset: P.balanced, now: clock.now });
  d.startFrom(5000);
  assert.equal(d.target, 5000, 'a link that carried the preset\'s own rate changes nothing');
});

test('bitrate: a queue met at the floor is climbed past quickly, not 3% a second (nor held there over the relay)', () => {
  // A start at the floor (the last session ended in a bad patch), one Wi-Fi blip there, then a clean link.
  for (const relay of [false, true]) {
    const clock = fakeClock();
    const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => b.target * 0.9,
      deliveredKbps: () => relay ? b.target * 0.9 : null });
    b.startFrom(350);
    assert.equal(b.target, FLOOR_KBPS);
    clock.tick(3000);
    b.onReport({ fractionLost: 0, rtt: 0.01 });
    clock.tick(1000);
    b.onReport({ fractionLost: 0, rtt: 0.13 });
    clock.tick(1000);
    b.onReport({ fractionLost: 0, rtt: 0.13 });
    assert.equal(b.room > 0, true, 'the blip was taken as running out');
    for (let i = 0; i < 25; i++) { clock.tick(1100); b.onReport({ fractionLost: 0, rtt: 0.01 }); }
    assert.ok(b.target >= 1500, `${relay ? 'relay' : 'webrtc'}: ${b.target} kbit/s half a minute later (3% a second: ~600)`);
  }
  // Higher up, where the link ran out is still believed: 3% a second past 85% of it.
  const clock = fakeClock();
  const c = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => c.target * 0.9 });
  clock.tick(3000);
  c.onReport({ fractionLost: 0, rtt: 0.01 });
  clock.tick(1000);
  c.onReport({ fractionLost: 0, rtt: 0.13 });
  clock.tick(1000);
  c.onReport({ fractionLost: 0, rtt: 0.13 });
  const after = c.target;
  for (let i = 0; i < 10; i++) { clock.tick(1100); c.onReport({ fractionLost: 0, rtt: 0.01 }); }
  assert.ok(c.target <= Math.max(after, c.room * 0.85) * 1.03 ** 10 + 1, `${after} -> ${c.target}`);
});

test('bitrate: going to 60 frames a second tries the link a step at a time, and a quiet screen is left alone', () => {
  const clock = fakeClock();
  let sent = 3000;
  const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => sent });
  clock.tick(5000);
  assert.equal(b.target, 5000);
  b.rampUp(1950);
  assert.equal(b.target, 3750, 'a quarter above what went out at 30 frames a second');
  // Then up a tenth a second while the link stays clean, not a quarter.
  const ups = [b.target];
  for (let i = 0; i < 4; i++) {
    clock.tick(1100);
    sent = b.target;
    b.onReport({ fractionLost: 0, rtt: 0.05 });
    ups.push(b.target);
  }
  for (let i = 1; i < ups.length; i++) assert.ok(ups[i] > ups[i - 1] && ups[i] <= Math.ceil(ups[i - 1] * 1.1) + 1, `${ups}`);
  // At the preset's own rate it climbs as usual again.
  b.target = 5000;
  clock.tick(1100);
  b.onReport({ fractionLost: 0, rtt: 0.05 });
  assert.equal(b.trying, false);
  // Never below what 60 frames a second need, nor for a screen sending almost nothing, nor upwards.
  const c = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => 1600 });
  c.rampUp(2500);
  assert.equal(c.target, 2500);
  const d = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => 200 });
  d.rampUp(1950);
  assert.equal(d.target, 5000, 'a quiet screen says nothing about the link');
  const e = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => 4500 });
  e.rampUp(1950);
  assert.equal(e.target, 5000);
});

test('round trips come from each receiver report\'s echo of the last sender report', () => {
  const sentAt = ntpNow(Date.UTC(2026, 10, 29, 5, 0, 0));
  const lsr = Number((sentAt >> 16n) & 0xffffffffn);
  // The report left the browser 20 ms after our sender report reached it, and arrives here 70 ms after we sent ours.
  const back = ntpNow(Date.UTC(2026, 10, 29, 5, 0, 0) + 70);
  const rtt = rttOf({ lsr, dlsr: Math.round(0.02 * 65536) }, back);
  assert.ok(Math.abs(rtt - 0.05) < 0.001, `${rtt}`);
  assert.equal(rttOf({ lsr: 0, dlsr: 0 }, back), null, 'no sender report echoed yet');
  // NTP time is seconds since 1900 above and a true binary fraction below (werift's own is not: see rtc.mjs).
  const half = ntpNow(Date.UTC(2026, 0, 1) + 500);
  assert.equal(Number(half & 0xffffffffn), 2 ** 31);
});

test('a sender report says when it left, not when the last packet did, so a still screen is no round trip', () => {
  const t0 = Date.UTC(2026, 0, 1);
  let t = t0;
  const sender = { ntpTimestamp: 0n, rtpTimestamp: 7 };
  fixSenderClock(sender, 90000, () => t);
  assert.equal(sender.ntpTimestamp, 0n, 'nothing sent yet: no time either');
  assert.equal(sender.rtpTimestamp, 7);
  const send = rtp => { sender.ntpTimestamp = 5n; sender.rtpTimestamp = rtp; }; // as werift does for every packet
  const report = () => ({ ntp: sender.ntpTimestamp, rtp: sender.rtpTimestamp, noted: sender.ntpTimestamp });
  send(1000);
  t += 240;
  const r = report();
  assert.equal(r.ntp, ntpNow(t0 + 240));
  assert.equal(r.rtp, 1000 + 240 * 90, 'the picture\'s time at that moment, on the same line');
  assert.equal(r.noted, r.ntp, 'what werift notes for itself is what went out');
  // Back 30 ms later, held 10 ms: a round trip of 20, where it said 260.
  const rtt = rttOf({ lsr: Number((r.ntp >> 16n) & 0xffffffffn), dlsr: Math.round(0.01 * 65536) }, ntpNow(t + 30));
  assert.ok(Math.abs(rtt - 0.02) < 0.001, `${rtt}`);
  // Round the end of the 32-bit clock.
  send(2 ** 32 - 90); t += 11;
  assert.equal(report().rtp, 900);
  t += 1000;
  assert.equal(report().ntp, ntpNow(t));
});

test('sender: video packets ask the browser for no playout delay and carry when they left', async () => {
  const video = fakeSender(1111);
  video.headerExtensions = [{ id: 2, uri: 'urn:ietf:params:rtp-hdrext:sdes:mid' }, { id: 3, uri: ABS_SEND_TIME_URI }, { id: 4, uri: PLAYOUT_DELAY_URI }];
  const m = new MediaSender({ video, quality: 'balanced' });
  m.start();
  const aus = clip();
  m.pushVideo({ keyframe: true, ptsUs: 0, data: Buffer.concat(aus[0].nals.flatMap(n => [Buffer.of(0, 0, 0, 1), n])) });
  await new Promise(r => setTimeout(r, 30));
  assert.ok(video.sent.length > 1);
  for (const pkt of video.sent) {
    const ext = Object.fromEntries(pkt.header.extensions.map(e => [e.id, e.payload]));
    assert.deepEqual([...ext[4]], [0, 0, 0], 'playout delay: no minimum, no maximum');
    assert.equal(ext[3].length, 3);
  }
  // abs-send-time is 6.18 fixed-point seconds: two stamps 5 ms apart differ by 5 ms.
  const a = absSendTime(ntpNow(1_000_000)).readUIntBE(0, 3), z = absSendTime(ntpNow(1_000_005)).readUIntBE(0, 3);
  assert.ok(Math.abs((z - a) / 2 ** 18 * 1000 - 5) < 0.01, `${(z - a) / 2 ** 18 * 1000} ms`);
  m.stop();
  // A browser that agreed to neither gets plain packets.
  const plain = fakeSender(2222);
  plain.headerExtensions = [];
  const n = new MediaSender({ video: plain, quality: 'balanced' });
  n.start();
  n.pushVideo({ keyframe: true, ptsUs: 0, data: Buffer.concat(aus[0].nals.flatMap(x => [Buffer.of(0, 0, 0, 1), x])) });
  await new Promise(r => setTimeout(r, 30));
  assert.ok(plain.sent.every(pkt => pkt.header.extensions.length === 0));
  n.stop();
});

// Something shaped like werift's RTCRtpSender, for the sender tests.
function fakeSender(ssrc) {
  const subs = { pli: [], rtcp: [] };
  const ev = list => ({ subscribe: fn => { list.push(fn); return { unSubscribe: () => list.splice(list.indexOf(fn), 1) }; } });
  return {
    ssrc, rtt: 0.04, sent: [],
    sendRtp(p) { this.sent.push(p); return Promise.resolve(); },
    onPictureLossIndication: ev(subs.pli),
    onRtcp: ev(subs.rtcp),
    pli: () => subs.pli.forEach(f => f()),
    rtcp: p => subs.rtcp.forEach(f => f(p)),
    subs,
  };
}

test('a viewer that saw nothing for a while gets no second whole picture while the first is on its way', () => {
  // 245 kB at 1.5 Mbit/s take 1.3 s. The page asked after 1 s, and the 200 kB sent for that made the next ones wait 1.1 s more.
  let t = 1000;
  const asked = [], video = fakeSender(1);
  const m = new MediaSender({ video, quality: 'balanced', now: () => t, onKeyframe: () => asked.push(t) });
  Object.assign(m.pacer, { now: () => t, last: t, rateKbps: () => 600 }); // (sent at 2.5 times that)
  const give = (bytes, keyframe) => {
    m.pacer.push({ bytes, keyframe, ts: 0, packets: Array.from({ length: Math.ceil(bytes / 1200) }, () => ({ header: {}, payload: Buffer.alloc(1200) })) });
    clearInterval(m.pacer.timer);
    m.pacer.timer = 1;
  };
  const go = ms => { for (const end = t + ms; t < end;) { t += 5; if (m.pacer.queue.length) { m.pacer.timer = 1; m.pacer._tick(); } } };
  m.start();
  m.waitingForKeyframe = false;
  assert.equal(asked.length, 1, 'the session starts with one');
  give(240_000, true);
  go(1000);
  assert.ok(m.pacer.queue.length, 'still leaving');
  assert.equal(m.askKeyframe('viewer asked', true), false);
  video.pli();
  assert.equal(asked.length, 1);
  go(400);
  assert.equal(m.pacer.queue.length, 0, 'gone');
  m.askKeyframe('viewer asked', true);
  assert.equal(asked.length, 1, 'just gone: the viewer can\'t have it yet');
  go(300);
  assert.equal(m.askKeyframe('viewer asked', true), true, 'it should have it by now: asked again, it gets another');
  assert.equal(asked.length, 2);
  // A big change on its way helps as well, unless packets went missing: it may build on what never came.
  go(1000);
  give(120_000, false);
  go(300);
  m.askKeyframe('viewer asked', true);
  assert.equal(asked.length, 2);
  m._resend([1]);
  assert.equal(m.askKeyframe('viewer asked', true), true);
  assert.equal(asked.length, 3);
  // Any other reason still counts at once.
  go(1500);
  give(240_000, true);
  go(100);
  assert.equal(m.askKeyframe('queue overflow'), true);
  m.pacer.timer = null;
  m.stop();
});

test('a browser that has all of the first picture and asks for one gets it at once; one it is still waiting for, not', () => {
  const run = ({ short = 0, lost = 0, receipt = true, wait = 45 } = {}) => {
    let t = 1000;
    const asked = [], video = fakeSender(1);
    const m = new MediaSender({ video, quality: 'balanced', now: () => t, onKeyframe: () => asked.push(t) });
    Object.assign(m.pacer, { now: () => t, last: t });
    m.vseq = 65530; // (its numbers start over on the way)
    m.start();
    const nal = (type, n) => Buffer.concat([Buffer.of(0, 0, 0, 1, 0x60 | type), Buffer.alloc(n, type)]);
    const give = () => { m.pushVideo({ keyframe: true, ptsUs: t * 1000, data: Buffer.concat([nal(7, 20), nal(8, 4), nal(5, 12_000)]) }); clearInterval(m.pacer.timer); while (m.pacer.queue.length) { t += 5; m.pacer.timer = 1; m.pacer._tick(); } m.pacer.timer = null; };
    // What a browser sends: the receipt, and right behind it the call.
    const call = () => { if (receipt) m._noteReceived({ highestSequence: 65536 + m.vseq - short, packetsLost: lost }); video.pli(); };
    t += 100;
    give();
    t += wait;
    call();
    return { asked, call, give, go: ms => { t += ms; }, end: () => { clearTimeout(m.keyframeTimer); m.keyframeTimer = null; m.stop(); } };
  };
  const all = run();
  assert.equal(all.asked.length, 2, 'the session\'s own and, though that was a moment ago, another at once');
  all.give();
  all.go(45);
  all.call();
  assert.equal(all.asked.length, 2, 'not again and again for one that can\'t show any');
  all.go(1000);
  all.call();
  assert.equal(all.asked.length, 3, 'a second later, yes');
  all.end();
  for (const [what, o] of Object.entries({ 'its end is still on the way': { short: 1 }, 'a packet of it is missing': { lost: 1 }, 'no receipt with the call': { receipt: false } })) {
    const r = run(o);
    assert.equal(r.asked.length, 1, what);
    r.end();
  }
});

test('sender: a share asked for again is not believed for ever when little is being sent', () => {
  let t = 0;
  const m = new MediaSender({ video: fakeSender(1), quality: 'balanced', now: () => t });
  const second = (packets, asked) => { t += 1000; m.totals.videoPackets += packets; m.asked.n += asked; m._judgeAsked(); };
  second(100, 40);
  assert.equal(m.bitrate.askedAgain, 0.4);
  assert.ok(m.bitrate._losingSteadily());
  second(18, 0); // the bitrate's floor: too few in a second to tell
  second(18, 0);
  assert.equal(m.bitrate.askedAgain, 0.4, 'not judged by 36');
  second(18, 0);
  assert.equal(m.bitrate.askedAgain, 0, 'by 54, yes');
  assert.ok(!m.bitrate._losingSteadily(), 'free to climb again');
  for (let i = 0; i < 3; i++) second(18, 6);
  assert.ok(m.bitrate.askedAgain > 0.3, 'and still seen when it is there');
  clearInterval(m.pacer.timer);
});

test('spare packets: only where packets are lost, far away, begun on a link that is not full; the picture leaves room for them', () => {
  const run = ({ rtt = 0.12, takes = true, kbps = 6000 } = {}) => {
    let t = 0;
    const told = [], out = [], video = fakeSender(1);
    video.rtpCache = [];
    video.sendRtp = function (p) {
      p.header.payloadType = 97; p.header.ssrc = 1;
      this.rtpCache[p.header.sequenceNumber % 128] = p; this.sent.push(p); return Promise.resolve();
    };
    video.dtlsTransport = { sendRtp(payload, header) { out.push({ payload, header }); return Promise.resolve(); } };
    const m = new MediaSender({ video, quality: 'balanced', now: () => t, onBitrate: k => told.push(k), spares: takes ? { type: 100, ssrc: 77 } : null });
    m.bitrate.target = kbps;
    const second = asked => {
      for (let f = 0; f < 60; f++) for (let i = 0; i < 10; i++) m._sendVideoPacket({ payload: Buffer.alloc(1200, f), marker: i === 9 }, m.f = i ? m.f : { ts: f });
      t += 1000; m.bitrate.noteRtt(rtt); m.asked.n += asked; m._judgeAsked();
    };
    return { m, second, told, out, video, end: () => clearInterval(m.pacer.timer) };
  };
  const a = run();
  a.second(0);
  assert.deepEqual([a.m.sparing, a.out.length], [false, 0], 'nothing lost: none');
  a.second(12);
  assert.equal(a.m.sparing, true, '1% lost');
  assert.ok(a.told.at(-1) < 6000 * 0.95 && a.told.at(-1) > 6000 * 0.88, `the picture gets ${a.told.at(-1)} of 6000`);
  a.second(0);
  assert.equal(a.out.length, 60, 'one a picture of ten packets');
  assert.deepEqual([a.out[0].header.payloadType, a.out[0].header.ssrc, (a.out[1].header.sequenceNumber - a.out[0].header.sequenceNumber) & 0xffff], [100, 77, 1], 'in their own stream');
  const n = a.video.sent.map(p => p.header.sequenceNumber);
  assert.ok(n.every((x, i) => !i || ((x - n[i - 1]) & 0xffff) === 1), 'the picture\'s own numbers go on without a gap');
  for (let i = 0; i < 11; i++) a.second(0);
  assert.equal(a.m.sparing, false, 'ten seconds with nothing lost: no more');
  assert.equal(a.told.at(-1), a.m.bitrate.target, 'and the picture has it all again');
  a.second(20);
  assert.equal(a.m.sparing, true);
  a.m.bitrate.fullAt = 1e9; // the link is full, or looks it
  a.second(20);
  assert.equal(a.m.sparing, true, 'they stay: the picture has made room for them');
  for (let i = 0; i < 11; i++) a.second(0);
  assert.equal(a.m.sparing, false);
  a.second(20);
  assert.equal(a.m.sparing, false, 'but do not start on one: what it loses is its buffer overflowing');
  a.end();
  // A phone network that loses few: the second one lost in ten seconds, not only from 0.3% on.
  const few = run();
  few.second(1);
  assert.equal(few.m.sparing, false, 'one may be chance');
  few.second(1);
  assert.equal(few.m.sparing, true, 'two of 1200');
  for (let i = 0; i < 8; i++) few.second(i % 4 ? 0 : 1);
  assert.equal(few.m.sparing, true, 'and they stay while some are lost');
  few.m.bitrate.target = 1500;
  few.second(1);
  assert.equal(few.m.sparing, false, 'on a weak link the picture needs the room more');
  few.end();
  const weak = run({ kbps: 1500 });
  for (let i = 0; i < 10; i++) { weak.m.bitrate.target = 1500; weak.second(1); }
  assert.equal(weak.m.sparing, false, '0.17% of a weak one');
  weak.m.bitrate.target = 1500; weak.second(12);
  assert.equal(weak.m.sparing, true, '0.3%');
  weak.end();
  for (const [what, o] of [['near: asked for again it is there at once', { rtt: 0.012 }], ['a viewer that does not take them', { takes: false }], ['next to no bitrate', { kbps: 400 }]]) {
    const r = run(o);
    for (let i = 0; i < 4; i++) { r.m.bitrate.target = o.kbps ?? 6000; r.second(12); }
    assert.deepEqual([r.m.sparing, r.out.length], [false, 0], what);
    r.end();
  }
});

test('spare packets on a weak link: one for two small pictures, each of their packets in it', () => {
  let t = 0;
  const told = [], out = [], video = fakeSender(1);
  video.rtpCache = [];
  video.sendRtp = function (p) { p.header.payloadType = 97; p.header.ssrc = 1; this.rtpCache[p.header.sequenceNumber % 128] = p; return Promise.resolve(); };
  video.dtlsTransport = { sendRtp(payload) { out.push(payload); return Promise.resolve(); } };
  const m = new MediaSender({ video, quality: 'balanced', now: () => t, onBitrate: k => told.push(k), spares: { type: 100, ssrc: 77 } });
  m.bitrate.target = 1200;
  const picture = n => { const f = { ts: t }; for (let i = 0; i < n; i++) m._sendVideoPacket({ payload: Buffer.alloc(1000, i), marker: i === n - 1 }, f); return f.base; };
  for (let i = 0; i < 30; i++) picture(3);
  t += 1000; m.bitrate.noteRtt(0.1); m.asked.n += 3; m._judgeAsked();
  assert.equal(m.sparing, true);
  assert.equal(told.at(-1), Math.round(1200 * 6 / 7), 'room for one packet in seven');
  const of = spare => { const near = spare.readUInt16BE(18) & 0x7fff, n = []; for (let i = 0; i < 15; i++) if (near & (1 << (14 - i))) n.push((spare.readUInt16BE(16) + i) & 0xffff); return n; };
  const first = picture(3);
  assert.equal(out.length, 0, 'not after the first');
  picture(3);
  assert.deepEqual(out.map(of), [Array.from({ length: 6 }, (_, i) => (first + i) & 0xffff)], 'after the second, for both');
  picture(8);
  assert.equal(out.length, 2, 'a bigger one has its own');
  clearInterval(m.pacer.timer);
});

test('around a freeze: how long an echo took then, beside the usual', () => {
  let t = 0;
  const m = new MediaSender({ video: fakeSender(1), quality: 'balanced', now: () => t });
  const echo = (at, ms) => { t = at; const n = 2_000_001 + at; m.watch.out.set(n, { at, bytes: 0 }); t = at + ms; m._watchEcho(n); };
  for (let at = 0; at < 40_000; at += 500) echo(at, at === 30_000 ? 236 : 11);
  t = 40_000;
  const around = ago => { const { echo, usual } = m.gapsAround(ago); return [echo, usual]; };
  assert.deepEqual(around(9_500), [236, 11], 'the way stood still too');
  assert.deepEqual(around(5_000), [11, 11], 'it did not');
  assert.deepEqual(around(38_000), [null, 11], 'too long ago to say');
  assert.ok(m.watch.took.length <= 61, 'only the last half minute is kept');
  clearInterval(m.pacer.timer);
});

test('sender: the first picture, its small first packet twice and the one that needs it last; the ones after as they are', async () => {
  for (const from of [100, 65530]) { // (also where the numbers start over)
    const video = fakeSender(1111);
    video.rtpCache = [];
    const sendRtp = video.sendRtp, again = [];
    video.sendRtp = p => { video.rtpCache[p.header.sequenceNumber % 128] = p; return sendRtp.call(video, p); };
    video.dtlsTransport = { sendRtp: async (payload, header) => { again.push([header.sequenceNumber, payload, video.sent.length]); } };
    let t = 0;
    const m = new MediaSender({ video, audio: fakeSender(2222), quality: 'balanced', now: () => t, onKeyframe: () => {}, onBitrate: () => {} });
    m.vseq = from - 1;
    Object.assign(m.pacer, { now: () => t, last: t });
    const nal = (type, n) => Buffer.concat([Buffer.of(0, 0, 0, 1, 0x60 | type), Buffer.alloc(n, type)]);
    const give = (bytes, keyframe) => {
      const n = video.sent.length;
      m.pushVideo({ keyframe, ptsUs: t * 1000, data: Buffer.concat(keyframe ? [nal(7, 20), nal(8, 4), nal(5, bytes)] : [nal(1, bytes)]) });
      clearInterval(m.pacer.timer); // (its own: the clock here is this test's, and a timer left running keeps the tests from ending)
      for (const end = t + 500; t < end;) { t += 5; if (m.pacer.queue.length) { m.pacer.timer = 1; m.pacer._tick(); } }
      return video.sent.slice(n);
    };
    m.start();
    const number = p => (p.header.sequenceNumber - from) & 0xffff;
    const first = give(12_000, true), count = first.length;
    assert.ok(count > 8, `${count} packets, ${m.pacer.queue.length} waiting`);
    assert.deepEqual(first.map(number), [0, ...Array.from({ length: count - 2 }, (_, i) => i + 2), 1]);
    assert.deepEqual([...first].sort((a, b) => number(a) - number(b)).map(p => p.header.marker), Array.from({ length: count }, (_, i) => i === count - 1), 'the end is marked by number, not by when it goes');
    assert.equal(first.at(-1).payload[0] & 31, 28);
    assert.ok(first.at(-1).payload[1] & 0x80, 'the picture\'s own start');
    assert.equal(again.length, 1);
    assert.equal(again[0][0], first[0].header.sequenceNumber);
    assert.equal(again[0][1], first[0].payload, 'the very same packet');
    assert.ok(again[0][2] > 2 && again[0][2] < count, 'halfway');
    // What follows goes on from the highest number, and in order; so does the next whole picture.
    assert.deepEqual(give(3_000, false).map(number), [0, 1, 2].map(i => count + i));
    const next = give(12_000, true).map(number);
    assert.deepEqual(next, next.map((_, i) => count + 3 + i));
    assert.equal(again.length, 1);
    m.pacer.timer = null;
    m.stop();
  }
});

test('sender: nothing before start, waits for a keyframe, throttles keyframe requests, reacts to feedback', async () => {
  const video = fakeSender(1111), audio = fakeSender(2222);
  let t = 0;
  const keyframes = [], bitrates = [];
  const m = new MediaSender({ video, audio, quality: 'smooth', now: () => t, onKeyframe: () => keyframes.push(t), onBitrate: k => bitrates.push(k) });
  const aus = clip();
  const frame = i => ({ keyframe: aus[i].keyframe, ptsUs: i * 33333, data: Buffer.concat(aus[i].nals.flatMap(n => [Buffer.of(0, 0, 0, 1), n])) });
  m.pushVideo(frame(0));
  m.pushAudio({ ptsUs: 0, data: Buffer.alloc(80) });
  assert.equal(video.sent.length + audio.sent.length, 0, 'nothing is sent before start()');

  m.start();
  assert.deepEqual(keyframes, [0], 'start asks for a keyframe');
  m.pushVideo(frame(1));
  assert.equal(video.sent.length, 0, 'a frame that is not a keyframe is skipped while waiting for one');
  t += 600;
  m.pushVideo(frame(2));
  assert.deepEqual(keyframes, [0, 600], 'and asks again, at most every 500 ms');
  m.pushVideo(frame(30));
  await new Promise(r => setTimeout(r, 50));
  assert.ok(video.sent.length > 0);
  assert.ok(video.sent.at(-2).header.marker, 'the first picture: its own start last');
  assert.deepEqual([m.totals.encoded, m.totals.videoFrames], [3, 1], 'frames skipped before a keyframe are counted as encoded, not sent');
  const seqs = video.sent.map(p => p.header.sequenceNumber);
  const order = seqs.map(s => (s - seqs[0]) & 0xffff).sort((a, b) => a - b);
  assert.deepEqual(order, order.map((_, i) => i), 'sequence numbers follow on');
  m.pushAudio({ ptsUs: 1000000, data: Buffer.alloc(80) });
  m.pushAudio({ ptsUs: 1020000, data: Buffer.alloc(80) });
  assert.equal(audio.sent.length, 2);
  assert.equal((audio.sent[1].header.timestamp - audio.sent[0].header.timestamp) >>> 0, 960);

  // PLIs: several in a burst make one keyframe request.
  t += 1000;
  video.pli(); video.pli(); video.pli();
  assert.equal(keyframes.length, 3);
  assert.equal(m.totals.plis, 3);

  // A receiver report with heavy loss for our stream lowers the bitrate; one for another stream doesn't.
  t += 1000;
  video.rtcp({ type: RtcpRrPacket.type, reports: [{ ssrc: 9999, fractionLost: 200 }] });
  assert.equal(bitrates.length, 0);
  video.rtcp({ type: RtcpRrPacket.type, reports: [{ ssrc: 1111, fractionLost: 128 }] });
  const cut = Math.round(QUALITY.smooth.kbps * 0.75); // half the 50% lost
  assert.deepEqual(bitrates, [cut]);
  // REMB (payload-specific feedback, format 15). Nothing has been sent for seconds, so a low estimate only reflects
  // that; with video flowing again, an estimate below what is being sent, backed up by a little loss, is real
  // congestion and is obeyed (by at most half at a time).
  t += 3000;
  video.rtcp({ type: RtcpRrPacket.type, reports: [{ ssrc: 1111, fractionLost: 10 }] });
  video.rtcp({ type: RtcpPayloadSpecificFeedback.type, feedback: { count: 15, bitrate: 900_000n } });
  assert.deepEqual(bitrates, [cut], 'not believed while nothing is going out');
  assert.equal(m.sentKbps(), 0);
  m.recent.push([t, 250_000]);
  m.recentBytes += 250_000;
  assert.equal(m.sentKbps(), 2000);
  video.rtcp({ type: RtcpPayloadSpecificFeedback.type, feedback: { count: 15, bitrate: 900_000n } });
  assert.deepEqual(bitrates, [cut, Math.round(Math.max(810, cut / 2))]);

  t += LINK_SLOW_AFTER_MS;
  const s = m.sample();
  assert.equal(s.link, 'slow');
  assert.ok(s.kbps >= 0 && s.fps >= 0);
  m.stop();
  assert.equal(video.subs.pli.length + video.subs.rtcp.length, 0, 'stop() lets go of the sender');
  m.pushVideo(frame(60));
  await new Promise(r => setTimeout(r, 20));
  const n = video.sent.length;
  m.pushVideo(frame(61));
  assert.equal(video.sent.length, n, 'nothing after stop()');
});

test('sender: loss is judged over at least 50 packets and half a second, from the reports\' running totals', () => {
  const video = fakeSender(1111);
  let t = 10000;
  const m = new MediaSender({ video, quality: 'smooth', now: () => t });
  m.start();
  const rr = (highestSequence, packetsLost, fractionLost = 0) =>
    video.rtcp({ type: RtcpRrPacket.type, reports: [{ ssrc: 1111, highestSequence, packetsLost, fractionLost }] });
  rr(1000, 0);
  // Chrome sends a report with every NACK: three packets, one lost, its own fraction says 33%. Not a judgement yet.
  t += 50;
  rr(1003, 1, 85);
  assert.equal(m.bitrate.target, QUALITY.smooth.kbps, 'a handful of packets is not enough to judge');
  // Plenty of packets, but a tenth of a second: a gap seen now may be repaired a round trip later, so not yet either.
  // 15 of 57 missing is what Chrome reported mid-gap on a lossy link, and 14 came back within 57 ms.
  t += 50;
  rr(1060, 15);
  assert.equal(m.bitrate.target, QUALITY.smooth.kbps, 'a gap still being repaired is not judged on its own');
  // Once 50 or more have been expected over half a second (and two round trips), the loss over all of them counts:
  // the 15 came back but 2, 2 of 60 is 3%, no cut.
  t += 950;
  rr(1060, 2);
  assert.equal(m.bitrate.target, QUALITY.smooth.kbps);
  // 30 lost out of the next 100: a real cut, by half the loss rate.
  t += 1000;
  rr(1160, 32);
  assert.equal(m.bitrate.target, Math.round(QUALITY.smooth.kbps * 0.85));
  // The running total is a signed 24-bit number: duplicates can take it below zero without reading as 16 million.
  t += 3000;
  rr(1260, 0xffffff);
  const after = m.bitrate.target;
  assert.ok(after >= Math.round(QUALITY.smooth.kbps * 0.85), 'read as no loss (and a step back up), not a cut');
  assert.ok(m.bitrate.loss < 0.2);
  // The stream restarting (a lower highest sequence) starts counting again.
  rr(10, 0);
  t += 100;
  rr(20, 5);
  assert.equal(m.bitrate.target, after, '5 of 10 is too few to judge');
  assert.equal(LOSS_MIN_PACKETS, 50);
  assert.equal(LOSS_WINDOW_MS, 500);
  m.stop();
});

test('sender: a packet asked for again counts as missing once, however often it is asked for and whether or not it arrives', () => {
  const video = fakeSender(1111);
  video.rtpCache = [];
  video.sendRtp = function (p) {
    const copy = { header: { ...p.header, ssrc: 1111 }, payload: p.payload };
    this.rtpCache[copy.header.sequenceNumber % 128] = copy;
    this.sent.push(copy);
    return Promise.resolve();
  };
  let t = 10000;
  const m = new MediaSender({ video, quality: 'balanced', now: () => t });
  m.start();
  const shares = [];
  m.bitrate.noteAskedAgain = share => shares.push(share);
  const second = (packets, missing) => {
    const from = video.sent.length;
    for (let i = 0; i < packets; i++) m._sendVideoPacket({ payload: Buffer.alloc(100), marker: i % 10 === 9 }, { ts: i });
    const lost = video.sent.slice(from, from + missing).map(p => p.header.sequenceNumber);
    for (let i = 0; i < 3; i++) video.rtcp({ type: RtcpTransportLayerFeedback.type, feedback: { count: GenericNack.count, mediaSourceSsrc: 1111, lost } });
    t += 1000;
    video.rtcp({ type: RtcpRrPacket.type, reports: [{ ssrc: 1111, highestSequence: video.sent.length, packetsLost: 0, fractionLost: 0 }] });
  };
  second(200, 30);
  second(100, 0);
  second(LOSS_MIN_PACKETS - 1, 20); // too few to say: judged with the next
  second(100, 10);
  assert.deepEqual(shares, [0.15, 0, 30 / (LOSS_MIN_PACKETS + 99)]);
  m.stop();
});

test('sender: packets asked for again are sent from our own history, once a round trip, while recent, within limits', () => {
  // A werift sender: it sends a copy with its own SSRC filled in, and keeps the last 128 to answer NACKs itself.
  const video = fakeSender(1111);
  video.rtpCache = [];
  video.sendRtp = function (p) {
    const copy = { header: { ...p.header, ssrc: 1111 }, payload: p.payload };
    this.rtpCache[copy.header.sequenceNumber % 128] = copy;
    this.sent.push(copy);
    return Promise.resolve();
  };
  video.dtlsTransport = { resent: [], sendRtp(payload, header) { this.resent.push(header.sequenceNumber); return Promise.resolve(); } };
  let t = 10000;
  const m = new MediaSender({ video, quality: 'balanced', now: () => t });
  m.start();
  m.waitingForKeyframe = false;
  for (let i = 0; i < 600; i++) m._sendVideoPacket({ payload: Buffer.alloc(100), marker: i % 10 === 9 }, { ts: i });
  const seqs = video.sent.map(p => p.header.sequenceNumber);
  const nack = lost => video.rtcp({ type: RtcpTransportLayerFeedback.type, feedback: { count: GenericNack.count, mediaSourceSsrc: 1111, lost } });
  const old = seqs[100], recent = seqs[590];
  nack([old, recent]);
  assert.deepEqual(video.dtlsTransport.resent, [old, recent]);
  nack([old, recent]);
  assert.deepEqual(video.dtlsTransport.resent, [old, recent], 'not again within a round trip');
  t += 100;
  nack([old]);
  assert.deepEqual(video.dtlsTransport.resent, [old, recent, old], 'again a round trip later');
  t += RESEND_MAX_AGE_MS;
  nack([seqs[200]]);
  assert.deepEqual(video.dtlsTransport.resent, [old, recent, old], 'not once it is older than a second');
  assert.equal(m.totals.resent, 3);
  // Packets queueing: the link is full, and little more is piled on it.
  for (let i = 0; i < 600; i++) m._sendVideoPacket({ payload: Buffer.alloc(100), marker: false }, { ts: i });
  const fresh = video.sent.map(p => p.header.sequenceNumber);
  m.bitrate.noteRtt(0.02); t += 100; m.bitrate.noteRtt(0.12); t += 100; m.bitrate.noteRtt(0.13);
  for (let i = 0; i < 3; i++) { nack([fresh.at(-400)]); t += 130; m.bitrate.noteRtt(0.13); }
  assert.equal(m.totals.resent, 5, 'while packets queue an older one goes twice, however often it is asked for');
  for (let i = 0; i < 3; i++) { nack([fresh.at(-10)]); t += 140; m.bitrate.noteRtt(0.13); }
  assert.equal(m.totals.resent, 8, 'one just sent as often as asked for, its picture is still waited for');
  m.totals.resent = 2;
  // The queue gone, but the link was full a moment ago: not yet either. Three seconds on, again, within a budget.
  m.bitrate.fullAt = t;
  m.bitrate.queues = [0, 0];
  for (let i = 0; i < 600; i++) m._sendVideoPacket({ payload: Buffer.alloc(1000), marker: false }, { ts: i });
  const big = video.sent.map(p => p.header.sequenceNumber).slice(-600, -200);
  for (const seq of big) m.history[seq % RESEND_HISTORY].times = 2;
  nack(big);
  assert.equal(m.totals.resent, 2, 'nor a third time within three seconds of the link being full');
  t += RESEND_QUIET_MS;
  for (let i = 0; i < 600; i++) m._sendVideoPacket({ payload: Buffer.alloc(1000), marker: false }, { ts: i });
  nack(video.sent.map(p => p.header.sequenceNumber).slice(-600, -200));
  const share = Math.floor(m.bitrate.target * 1000 / 8 * RESEND_SHARE / 1000);
  assert.equal(m.totals.resent, 2 + share, `no more than ${RESEND_SHARE * 100}% of the bitrate: ${share} packets of 1000 bytes`);
  // The newest ones have a limit of their own: without one a full link carried little but packets sent again.
  t += 1000;
  for (let i = 0; i < 600; i++) m._sendVideoPacket({ payload: Buffer.alloc(1000), marker: false }, { ts: i });
  const before = m.totals.resent;
  m.bitrate.target = 300;
  for (let i = 0; i < 9; i++) { nack(video.sent.map(p => p.header.sequenceNumber).slice(-100)); t += 100; }
  assert.equal(m.totals.resent - before, Math.floor(300 * 1000 / 8 * RECENT_RESEND_SHARE / 1000));
  m.stop();
});

test('sender: what arrived, from the browser\'s reports, is where a full link ran out (not what was sent into it)', () => {
  const video = fakeSender(1111);
  let t = 10000;
  const m = new MediaSender({ video, quality: 'balanced', now: () => t });
  m.start();
  for (let i = 0; i < 100; i++) m._sendVideoPacket({ payload: Buffer.alloc(1000), marker: false }, { ts: i });
  const rr = (highestSequence, packetsLost) =>
    video.rtcp({ type: RtcpRrPacket.type, reports: [{ ssrc: 1111, highestSequence, packetsLost, fractionLost: 0 }] });
  rr(1000, 0);
  assert.equal(m.receivedKbps(), null, 'one report says nothing yet');
  t += 300;
  rr(1150, 20);
  assert.equal(m.receivedKbps(), null, 'nor under half a second of them');
  t += 700;
  rr(1500, 50);
  // 500 more packets in a second, 50 of them lost: 450 of 1000 bytes, 3.6 Mbit/s.
  assert.equal(Math.round(m.receivedKbps()), 3600);
  assert.equal(Math.round(m.bitrate.receivedKbps()), 3600, 'what the bitrate control sees');
  assert.equal(m.bitrate.ceilingMeasured, false, 'not the relay\'s measured ceiling, held under');
  m.stop();
});

test('sender: what arrived while the link was full is known after a pause in sending too, and never above the guess', () => {
  const video = fakeSender(1111);
  let t = 10000;
  const m = new MediaSender({ video, quality: 'balanced', now: () => t });
  m.start();
  for (let i = 0; i < 100; i++) m._sendVideoPacket({ payload: Buffer.alloc(1000), marker: false }, { ts: i });
  const rr = (highestSequence, packetsLost) =>
    video.rtcp({ type: RtcpRrPacket.type, reports: [{ ssrc: 1111, highestSequence, packetsLost, fractionLost: 0 }] });
  rr(1000, 0);
  const full = t += 100;
  for (let i = 1; i <= 20; i++) { t += 80; rr(1000 + i * 4, i * 2); } // 2 of each 4 lost: 25 a second there, 200 kbit/s
  for (let i = 0; i < 20; i++) { t += 80; rr(1080, 40); } // nothing more on its way
  assert.equal(m.sentKbps(), 0);
  assert.equal(m.receivedKbps(), null);
  const kbps = m._arrivedKbps(full);
  assert.ok(kbps > 190 && kbps < 270, `${kbps}`);
  assert.equal(m._arrivedKbps(full + 1400), null, 'too few since then to tell');
  m.watch.eased = { sent: 300, kbps: 150 };
  assert.equal(m._arrivedKbps(full), 150, 'not above the guess');
  m.watch.eased = null;
  m.stop();
});

test('nothing of the first pictures got through: still only a first impression, and the next picture looks again', () => {
  for (const kbps of [0, 14]) {
    let t = 1000;
    const b = new BitrateController({ now: () => t, floor: RTP_FLOOR_KBPS });
    b._set(3000);
    assert.ok(b.noteMeasured(kbps));
    assert.equal(b.target, 120);
    assert.equal(b.earlyVerdict, true, `${kbps}`);
    t += 400;
    assert.ok(b.noteQuicker(5000), `${kbps}: the link is back`);
    assert.ok(b.target > 2000, `${b.target}`);
  }
});

test('back from a crawl: the speed climbs on past the first reading, the size with it, not while a lot goes out', () => {
  let t = 100_000, shown = 0, going = 14;
  const sizes = [], m = new MediaSender({ video: fakeSender(1), quality: 'balanced', now: () => t, echo: () => {}, onSlow: k => { sizes.push(k); return true; } });
  m.start(); m.enabled = true; m.opening = null; m.firsts = null;
  const b = m.bitrate;
  m.sentKbps = () => going; b.sentKbps = () => going; b.provenSince = () => shown;
  const clean = () => { t += 1100; b.onReport({ fractionLost: 0, rtt: 0.08 }); m._tryAfresh(0); };
  b._set(3000); going = 2900; b._cut(t += 1000, 1000, 'full'); b._cut(t += 1000, 150, 'full');
  going = 140; m._tryAfresh(0.5); sizes.length = 0;
  t += 4000; shown = 1500; b._takeBack(t); shown = 0;
  assert.equal(b.target, 1275);
  going = 1200;
  for (let i = 0; i < 3; i++) clean();
  assert.deepEqual(sizes, [], 'not in a scroll');
  going = 14;
  for (let i = 0; i < 8; i++) clean();
  assert.ok(b.target > 2200, `${b.target}`);
  assert.ok(sizes.length >= 1 && sizes.length <= 4 && sizes.at(-1) > 1750, `${sizes}`);
  m.stop();
});

test('a link that crawls is followed down in one step, one that pauses by halves as before', () => {
  const run = (every, count) => {
    let t = 10_000, seq = 1000;
    const video = fakeSender(1111), m = new MediaSender({ video, quality: 'balanced', now: () => t });
    m.start(); m.enabled = true; m.opening = null;
    const rr = () => video.rtcp({ type: RtcpRrPacket.type, reports: [{ ssrc: 1111, highestSequence: seq, packetsLost: 0, fractionLost: 0 }] });
    rr();
    for (let ms = 0; ms < 2400; ms += 10) {
      t += 10;
      for (let i = 0; i < 4; i++) m._sendVideoPacket({ payload: Buffer.alloc(1000), marker: false }, { ts: ms }); // 3.2 Mbit/s
      if (ms % every === 0) { seq += count; rr(); }
    }
    m.bitrate.target = 3000;
    return [m._crawlKbps(), m.bitrate._halfOr(), m.bitrate._halfOr(0.25)].map(x => x && Math.round(x));
  };
  const [kbps, half, quarter] = run(80, 1); // 100 kbit/s
  assert.ok(kbps > 90 && kbps < 140, `${kbps}`);
  assert.deepEqual([half, quarter], [kbps, kbps]);
  assert.deepEqual(run(800, 10), [null, 1500, 750], 'as much, but all at once after a pause');
  assert.deepEqual(run(20, 1), [null, 1500, 750], '400 kbit/s: no crawl');
});

test('a link fallen under 300 kbit/s gets its size at once, once each time, and not another whole picture of the old one', () => {
  let t = 1000;
  const sizes = [], asked = [];
  const m = new MediaSender({ video: fakeSender(1), quality: 'balanced', now: () => t, onKeyframe: () => asked.push(t), onSlow: k => { sizes.push(k); return true; } });
  m.enabled = true; m.opening = null; m.opened = true;
  m.bitrate._set(700);
  assert.deepEqual(sizes, [], 'not at 700');
  m.bitrate._cut(t, 200, 'full'); m.bitrate._set(150); m.bitrate._set(330); m.bitrate._set(250);
  assert.deepEqual(sizes, [200]);
  m.bitrate._set(600);
  m.watch.eased = { t, held: 5 };
  m.bitrate._cut(t, 180, 'full');
  assert.deepEqual(sizes, [200], 'waits until the link is empty');
  t += 1000;
  m._watchOver();
  assert.deepEqual(sizes, [200, 180]);
  assert.deepEqual(asked, [], 'it begins with a whole one');
  m.bitrate._set(900);
  m.watch.eased = { t, held: 6 };
  t += 1000;
  m._watchOver();
  assert.equal(asked.length, 1, 'faster: one as before');
  m.watch.eased = null;
  m.bitrate._set(300); m.bitrate.cutFrom = 300; m.crawling = false;
  m.bitrate._set(200);
  assert.deepEqual(sizes, [200, 180], 'slow from the start: found out first');
  m.stop();
});

test('sender: with packets queueing, loss is the buffer overflowing and is judged at once', () => {
  const video = fakeSender(1111);
  let t = 10000;
  const m = new MediaSender({ video, quality: 'smooth', now: () => t });
  m.start();
  const rr = (highestSequence, packetsLost) =>
    video.rtcp({ type: RtcpRrPacket.type, reports: [{ ssrc: 1111, highestSequence, packetsLost, fractionLost: 0 }] });
  m.bitrate.noteRtt(0.02);
  t += 100; m.bitrate.noteRtt(0.12);
  t += 100; m.bitrate.noteRtt(0.13);
  assert.ok(m.bitrate.queueMs > 90);
  video.rtt = 0.13; // the reports' round trip says the same
  rr(1000, 0);
  t += 60;
  rr(1060, 20);
  assert.ok(m.bitrate.target < QUALITY.smooth.kbps, `cut within 60 ms: ${m.bitrate.target}`);
  m.stop();
});

test('picture size: a larger one asked for by the viewer is given as far as the link has room, the rest when it has', () => {
  // 1280 on the screen of a phone, then turned: 1920 would do. At 2 Mbit/s it stays, and comes once there is room.
  const g = new ResolutionGovernor({ fps: 30 });
  assert.equal(g.grow(1980, 1920, 1280), true);
  assert.equal(g.cap, 1280);
  for (let i = 0; i < 20; i++) assert.equal(g.update(1980, 1920, { kbps: 800, fps: 30 }), undefined);
  const up = Array.from({ length: 12 }, () => g.update(6000, 1920, { kbps: 800, fps: 30 }));
  assert.equal(up.filter(x => x === null).length, 1, 'in one step');
  // Part of the way, where that fits; all of it on a good link; and never smaller than it was.
  const part = new ResolutionGovernor(), good = new ResolutionGovernor(), poor = new ResolutionGovernor();
  assert.deepEqual([part.grow(2500, 1920, 1280), part.cap], [true, 1600]);
  assert.deepEqual([good.grow(4000, 1920, 1280), good.cap], [false, null]);
  assert.deepEqual([poor.grow(500, 1920, 1280), poor.cap], [true, 1280]);
  // A limit already lower stays.
  poor.cap = 960;
  assert.deepEqual([poor.grow(4000, 1920, 960), poor.cap], [false, 960]);
});

test('picture size: steps down when the link can\'t carry it, back up without flapping, never past the viewer\'s screen', () => {
  assert.equal(ladderAtLeast(1170), 1280);
  assert.equal(ladderAtLeast(1920), 1920);
  assert.equal(ladderAtLeast(5000), 2880);
  const g = new ResolutionGovernor({ fps: 30 });
  // Plenty of bitrate for 1920: no limit.
  for (let i = 0; i < 10; i++) assert.equal(g.update(5000, 1920), undefined);
  assert.equal(g.cap, null);
  // The link drops to 1.5 Mbit/s: one reading is not enough, two are; 1280 is what 1.5 Mbit/s carries.
  assert.equal(g.update(1500, 1920), undefined);
  assert.equal(g.update(1500, 1920), 1280);
  // A brief dip and recovery in between doesn't count.
  assert.equal(g.update(600, 1920), undefined);
  assert.equal(g.update(1500, 1920), undefined);
  assert.equal(g.update(600, 1920), undefined);
  assert.equal(g.update(600, 1920), 960);
  // Back up after three good readings in a row with room to spare, straight to the largest size that has it.
  for (let i = 0; i < 2; i++) assert.equal(g.update(6000, 1920), undefined);
  assert.equal(g.update(6000, 1920), null, 'at the top again: no limit, not one step at a time');
  // Down again soon after that step up: the link is dipping, so five readings before the next step up.
  g.update(1500, 1920);
  assert.equal(g.update(1500, 1920), 1280);
  for (let i = 0; i < 4; i++) assert.equal(g.update(2800, 1920), undefined);
  assert.equal(g.update(2800, 1920), 1600, 'the largest with a quarter to spare at 2.8 Mbit/s');
  // Half a minute after the last step down, three readings again.
  for (let i = 0; i < 15; i++) g.update(2400, 1920);
  for (let i = 0; i < 2; i++) assert.equal(g.update(6000, 1920), undefined);
  assert.equal(g.update(6000, 1920), null);
  // Barely enough for the next size is not enough to step up (it would step straight back down).
  const h = new ResolutionGovernor();
  h.update(1500, 1920); h.update(1500, 1920);
  for (let i = 0; i < 20; i++) assert.equal(h.update(2600, 1920), undefined, 'needs a quarter to spare for 1600');
  assert.equal(h.cap, 1280);
  // Real session (host.log 03:38, relay, iPhone): started at 300 kbit/s, so 640 wide, climbing 15% a second to
  // 4 Mbit/s. One step at a time after five readings each, 1280 came back 24 s in; then 10 s, in one
  // resize, and since a scroll counts as well (SCROLL_NEEDS_KBPS) 960 is what fits then.
  const p = new ResolutionGovernor();
  let t = 300, changes = [];
  for (let s = 0; s <= 30; s += 2, t = Math.min(4000, t * 1.15 ** 2)) {
    const r = p.update(t, 1280);
    if (r !== undefined) changes.push([s, r]);
  }
  assert.deepEqual(changes, [[2, 640], [10, 960], [18, null]]);
  // 60 frames a second needs half as much again.
  const f = new ResolutionGovernor({ fps: 60 });
  f.update(3000, 1920);
  assert.equal(f.update(3000, 1920), 1600);
});

test('frame rate: up to 60 only after a few readings with room to spare, back to 30 at once when the link tightens', async () => {
  const { FpsGovernor } = await import('../src/media.mjs');
  const g = new FpsGovernor();
  g.set(30, 60);
  assert.equal(g.fps, 30);
  // 1920 wide needs 2200 kbit/s at 30, so 3300 at 60; with the 30% margin, 4290.
  for (let i = 0; i < 3; i++) assert.equal(g.update(5000, 2200), undefined, 'not after one or two good readings');
  assert.equal(g.update(5000, 2200), 60, 'the fourth in a row');
  assert.equal(g.update(3000, 2200), undefined, 'one short reading is not enough to drop');
  assert.equal(g.update(3000, 2200), 30, 'two are');
  // Never above 30 for a preset that doesn't allow it, never below 60 for one fixed at 60.
  g.set(30, 30);
  for (let i = 0; i < 6; i++) assert.equal(g.update(50000, 500), undefined);
  assert.equal(g.fps, 30);
  g.set(60, 60);
  assert.equal(g.update(100, 5000), undefined);
  assert.equal(g.fps, 60);
  // A tiny picture still wants a sensible link before going to 60 (at least 1.5 Mbit/s plus the margin).
  g.set(30, 60);
  for (let i = 0; i < 4; i++) g.update(1800, 0);
  assert.equal(g.fps, 30);
  for (let i = 0; i < 4; i++) g.update(2000, 0);
  assert.equal(g.fps, 60);
});

test('frame rate: a clean link goes to 60 with the bitrate a big picture needs, no margin; the relay\'s floor keeps its margin', async () => {
  const { FpsGovernor } = await import('../src/media.mjs');
  // A Mac viewer's 2560-pixel picture on Balanced (6 Mbit/s): 4000 kbit/s at 30, so 6000 at 60 (host.log, December 2026).
  const g = new FpsGovernor({ min: 30, max: 60 });
  g.set(30, 60);
  assert.equal(g.update(6000, 4000), undefined, 'a link that ran out still wants the margin (7800)');
  assert.equal(g.fps, 30);
  assert.equal(g.update(6000, 4000, true), 60, 'a clean one: at once');
  assert.equal(g.update(6000, 4000, true), undefined, 'and stays');
  assert.equal(g.update(5900, 4000), undefined);
  assert.equal(g.update(5900, 4000), 30, 'back to 30 once the link is short of it, as before');
  // The same at the start of a picture: at 60 from the first one, not after the first two seconds.
  g.set(30, 60, { targetKbps: 6000, need30: 4000, clean: true });
  assert.equal(g.fps, 60, 'a clean link starts there');
  g.set(30, 60, { targetKbps: 6000, need30: 4000, clean: false });
  assert.equal(g.fps, 30, 'one that ran out, or did last time, does not');
  g.set(30, 60, { targetKbps: 5900, need30: 4000, clean: true });
  assert.equal(g.fps, 30, 'nor one short of what 60 needs');
  // Over the relay the floor (3 Mbit/s) decides for a small picture: its margin stays, clean or not.
  const r = new FpsGovernor({ min: 30, max: 60, floor: 3000 });
  r.set(30, 60);
  assert.equal(r.update(3000, 900, true), undefined);
  assert.equal(r.update(3800, 900, true), undefined);
  assert.equal(r.update(3900, 900, true), 60);
});

test('bitrate over the relay: a queue on a still screen is not the link running out, and is not remembered as it', () => {
  // A phone's session (host.log, December 2026): a still screen sending 30-300 kbit/s of a 4.3 Mbit/s target, the
  // relay's round trip 60 ms over its usual (the page acking late), and the target cut to the 300 kbit/s floor in two
  // readings, remembered as the link: the next sign-in started at 300 kbit/s.
  const clock = fakeClock();
  let sent = 83, got = 83, holding = false;
  const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => sent, deliveredKbps: () => got,
    holdingBack: () => holding });
  clock.tick(5000);
  b.target = 4320;
  b.noteRtt(0.04);
  for (let i = 0; i < 6; i++) { clock.tick(500); b.onReport({ fractionLost: 0, rtt: 0.109 }); }
  assert.ok(b.target >= 4320, `not cut: ${b.target}`);
  assert.equal(b.room, 0, 'and nothing remembered about the link');
  // Busy, and frames held back because the link can't keep up: that queue is ours, and it is acted on.
  sent = 4000; got = 2500; holding = true;
  clock.tick(500); b.onReport({ fractionLost: 0, rtt: 0.11 });
  clock.tick(500); b.onReport({ fractionLost: 0, rtt: 0.12 });
  assert.ok(b.target < 4320, `cut once busy: ${b.target}`);
  assert.equal(b.room, 2500, 'where it really ran out');
  // A still screen with frames held back (a stalled link drops them, and little goes out): still a full link.
  const c = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => 100, deliveredKbps: () => 50,
    holdingBack: () => true });
  clock.tick(5000);
  c.target = 4320;
  c.noteRtt(0.04);
  clock.tick(500); c.onReport({ fractionLost: 0, rtt: 0.2 });
  clock.tick(500); c.onReport({ fractionLost: 0, rtt: 0.25 });
  assert.ok(c.target < 4320, `a stalled link is still cut: ${c.target}`);
});

test('bitrate over the relay: frames dropped in a stall on a still screen are not the link running out, for a moment', () => {
  // A Chromebook's relay session (host.log, December 2026): 410 kbit/s going out of a 4 Mbit/s target, one round trip
  // of 553 ms, frames dropped while it lasted, and the target cut to 1.1 Mbit/s and held there for two minutes.
  const clock = fakeClock();
  let sent = 410, got = 351, offered = 420, holding = false;
  const make = () => new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => sent,
    deliveredKbps: () => got, offeredKbps: () => offered, holdingBack: () => holding });
  const stall = b => {
    clock.tick(5000);
    b.target = 4000;
    b.noteRtt(0.08);
    holding = true;
    clock.tick(500); b.onReport({ fractionLost: 0, rtt: 0.25 });
    clock.tick(500); b.onReport({ fractionLost: 0, rtt: 0.553 });
  };
  const b = make();
  stall(b);
  assert.ok(b.target >= 4000, `a trickle with frames dropped: not cut (${b.target})`);
  assert.equal(b.room, 0, 'and nothing remembered about the link');
  // Drops that go on are the link, whatever the screen offers.
  clock.tick(500); b.onReport({ fractionLost: 0, rtt: 0.6 });
  clock.tick(500); b.onReport({ fractionLost: 0, rtt: 0.65 });
  clock.tick(500); b.onReport({ fractionLost: 0, rtt: 0.7 });
  assert.ok(b.target < 4000, `cut once the drops go on: ${b.target}`);
  // A busy screen dropping frames offers about the target: cut at once, as before.
  holding = false; sent = 1500; got = 1400; offered = 3900;
  const c = make();
  stall(c);
  assert.ok(c.target < 4000, `busy and dropping: cut at once (${c.target})`);
});

test('bitrate: on the home Wi-Fi too, a still screen is not cut for a phone napping', () => {
  // host.log (December 2026, 0.4.18): a phone on the same Wi-Fi as the Mac, the screen still (73-124 kbit/s going
  // out), and the round trip 60-95 ms over its usual whenever the phone's Wi-Fi napped: cut four times in four minutes.
  const clock = fakeClock();
  let sent = 110, dropping = false;
  const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => sent, holdingBack: () => dropping });
  clock.tick(5000);
  b.target = 4000;
  b.noteRtt(0.01);
  for (let i = 0; i < 4; i++) { clock.tick(700); b.onReport({ fractionLost: 0, rtt: 0.08 + i * 0.01 }); }
  assert.ok(b.target >= 4000, `not cut: ${b.target}`);
  assert.equal(b.room, 0, 'nothing remembered about the link');
  // While the pacer is throwing away what it held (the link stalled), a queue still counts.
  dropping = true;
  const before = b.target;
  clock.tick(1100); b.onReport({ fractionLost: 0, rtt: 0.15 });
  assert.ok(b.target < before, `cut while frames are dropped: ${before} → ${b.target}`);
});

test('bitrate: the browser\'s estimate cutting at the same place again is the link, and is not overshot by 15% steps', () => {
  // A busy screen on a link of `cap` kbit/s with a 250 ms buffer (a fluid model of PERCH_TEST_NETEM rate=…): Chrome's
  // estimate is 85% of what arrives while a queue builds, 1.5 times it otherwise. Each estimate cut was taken as a
  // guess and climbed past at 15% a second, a step that filled the buffer: on the real 8 Mbit/s bench the picture's
  // delay was 156-168 ms at p95 against 40-51 at the median (tests/e2e/latency.bench.mjs, December 2026).
  for (const cap of [4000, 8000]) {
    const clock = fakeClock();
    let sent = 0;
    const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => sent });
    let q = 0, prevQ = 0, worst = 0, through = 0, n = 0;
    for (let step = 0; step < 900; step++) { // 100 ms each
      clock.tick(100);
      sent = b.target * 0.97;
      const over = Math.max(0, q + (sent - cap) * 0.1 - cap * 0.25);
      q = Math.min(cap * 0.25, Math.max(0, q + (sent - cap) * 0.1)); // kbit waiting in the buffer
      if (step % 10 !== 9) continue;
      const qms = q / cap * 1000;
      b.onReport({ fractionLost: Math.min(1, over / (sent * 0.1)), rtt: 0.03 + qms / 1000 });
      const got = Math.min(sent, cap);
      b.onRemb(Math.round((qms > prevQ + 5 || qms > 40 ? got * 0.85 : got * 1.5) * 1000));
      prevQ = qms;
      if (step > 400) { worst = Math.max(worst, qms); through += got; n++; } // once it has found the link (twice)
    }
    assert.ok(worst < 120, `${cap} kbit/s: the buffer never fills past 120 ms (${Math.round(worst)} ms)`);
    assert.ok(through / n > cap * 0.85, `${cap} kbit/s: still uses the link (${Math.round(through / n)} kbit/s)`);
  }
});

test('bitrate: held below a link found twice, Wi-Fi hiccups don\'t ratchet the target down', () => {
  // The fluid link of the test above, plus a burst of loss every 7 s that has nothing to do with how full it is.
  const cap = 8000;
  const clock = fakeClock();
  let sent = 0;
  const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => sent });
  let q = 0, prevQ = 0, worst = 0, through = 0, n = 0;
  for (let step = 0; step < 1800; step++) { // three minutes, 100 ms each
    clock.tick(100);
    sent = b.target * 0.97;
    q = Math.min(cap * 0.25, Math.max(0, q + (sent - cap) * 0.1));
    if (step % 10 !== 9) continue;
    const qms = q / cap * 1000;
    const hiccup = step % 70 === 69;
    b.onReport({ fractionLost: hiccup ? 0.15 : 0, rtt: 0.03 + qms / 1000 });
    const got = Math.min(sent, cap);
    b.onRemb(Math.round((qms > prevQ + 5 || qms > 40 ? got * 0.85 : got * 1.5) * 1000));
    prevQ = qms;
    if (step > 400) { worst = Math.max(worst, qms); through += got; n++; }
  }
  assert.ok(through / n > cap * 0.75, `still uses the link: ${Math.round(through / n)} kbit/s`);
  assert.ok(b.target > cap * 0.7, `not ratcheted down: ${b.target} kbit/s at the end`);
  assert.ok(worst < 120, `the buffer never fills past 120 ms (${Math.round(worst)} ms)`);
});

test('bitrate: Wi-Fi napping and losing bursts, with the link never full, doesn\'t halve a busy picture', () => {
  // tests/e2e/latency.bench.mjs, PERCH_TEST_NETEM rate=12000 with stall=60 and 20% loss bursts, December 2026: a
  // picture that needs about 8 Mbit/s slid to 1.5 in 26 s. Each burst of loss (no queue) was cut to Chrome's estimate,
  // and its estimate then was reading the same nap: 85% of what got through. A seeded random, so it runs the same.
  const cap = 12000;
  const clock = fakeClock();
  let sent = 0, seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const b = new BitrateController({ preset: { ...P.balanced, kbps: 6000, maxKbps: 14400 }, now: clock.now, sentKbps: () => sent });
  let low = Infinity, through = 0, n = 0;
  for (let step = 0; step < 1200; step++) { // two minutes, 100 ms each
    clock.tick(100);
    sent = Math.min(b.target * 0.97, 8000 * (0.9 + 0.2 * rnd()));
    if (step % 10 === 4) b.onRemb(Math.round(Math.min(sent, cap) * (rnd() < 0.25 ? 0.85 : 1.5) * 1000));
    if (step % 10 !== 9) continue;
    b.onReport({ fractionLost: rnd() < 0.15 ? 0.15 : 0, rtt: 0.025 + 0.01 * rnd() });
    if (step > 200) { low = Math.min(low, b.target); through += sent; n++; }
  }
  assert.ok(low > 6000, `never far below what the picture needs: lowest ${low} kbit/s`);
  assert.ok(through / n > 7500, `sends what the picture needs: ${Math.round(through / n)} kbit/s`);
});

test('bitrate: at the floor, a low estimate from the browser doesn\'t keep it there on a clean link', () => {
  // host.log, December 2026: one hint, then Chrome's estimate at 115-200 kbit/s for minutes. Each estimate was
  // followed as a cut that lowered nothing (the target was at the floor already) but restarted the wait before the
  // next step up and was itself the hint that made the next estimate believed: six minutes at 300 kbit/s with no
  // loss, no queue and a 9 ms round trip.
  const clock = fakeClock();
  let sent = 0;
  const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => sent });
  clock.tick(3000);
  b.target = FLOOR_KBPS;
  b.onReport({ fractionLost: 0.05, rtt: 0.009 }); // the one hint
  for (let s = 0; s < 30; s++) {
    clock.tick(505);
    sent = b.target * 1.1;
    b.onReport({ fractionLost: 0, rtt: 0.009 });
    clock.tick(505);
    b.onRemb(Math.round(Math.min(115 + s * 2, sent * 0.6)) * 1000);
  }
  assert.ok(b.target > FLOOR_KBPS * 5, `climbing on a clean link: ${b.target} kbit/s after 30 s`);
});

test('bitrate: Chrome\'s estimate climbing back out of a crash is not followed down step by step', () => {
  // host.log, December 2026: after a Wi-Fi stall Chrome's estimate fell to 162 kbit/s with 3.6 Mbit/s going out, then
  // rose about 10% a second (213, 232, 256, 277). Each was far below what went out, so each was followed: a halving a
  // second, 4.5 Mbit/s to the floor in four seconds. The first is a cut; the rising ones are not news.
  const clock = fakeClock();
  let sent = 0;
  const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => sent });
  clock.tick(5000);
  b.target = 4500;
  b.noteRtt(0.01);
  let remb = 162, low = Infinity;
  for (let s = 0; s < 12; s++) {
    clock.tick(505);
    sent = b.target * 0.9;
    b.onReport({ fractionLost: 0, rtt: s === 0 ? 0.09 : s === 1 ? 0.07 : 0.012 }); // the stall's round trips, then clean
    clock.tick(505);
    b.onRemb(Math.round(remb) * 1000);
    remb = Math.min(remb * 1.1, sent * 1.5);
    low = Math.min(low, b.target);
  }
  assert.ok(low >= 2000, `one halving, not a slide to the floor: lowest ${low} kbit/s`);
  assert.ok(b.target >= 4500, `back where it was within 12 s: ${b.target} kbit/s`);
});

test('sender: an answer without a number is not taken for the answer to a measurement', () => {
  const m = new MediaSender({ video: fakeSender(1), quality: 'balanced', echo: () => {} });
  for (const n of [undefined, null, NaN, 'x', {}]) m.noteEcho(n);
  assert.ok(!m.probe.leadAt, 'nor does it touch the one that is running');
});

// A direct route over a phone network whose delay comes and goes (0 to 125 ms, for a second or two at a time) whatever is sent.
function phoneRun(cap, seconds = 120, { need = () => 6000, uneven = true, seed = 5 } = {}) {
  let t = 0, q = 0, late = 0, until = 0, target = 0, queued = 0, n = 0;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647, sent = [], got = [];
  const mean = a => a.reduce((x, y) => x + y, 0) / (a.length || 1);
  let cuts = 0, noise = 0, last = 0;
  const b = new BitrateController({ preset: P.balanced, now: () => t, sentKbps: () => mean(sent), receivedKbps: () => mean(got), onTarget: k => { if (k < last * 0.9) cuts++; last = k; } });
  b.target = 2700;
  for (; t < seconds * 1000; t += 100) {
    if (t >= until) { late = uneven && rnd() < 0.6 ? 90 * (0.4 + rnd()) : 0; until = t + (late ? 1500 : 2500) * (0.5 + rnd()); }
    const out = Math.min(b.target, need(t));
    noise = Math.max(noise, b.noiseMs);
    q = Math.max(0, Math.min(cap * 0.4, q + (out - cap) * 0.1));
    sent.push(out); got.push(q > 0 ? cap : Math.min(out, cap));
    if (sent.length > 10) { sent.shift(); got.shift(); }
    if (t % 1000 === 900) b.onReport({ fractionLost: 0, rtt: (50 + late + q / cap * 1000) / 1000 });
    if (t > 20000) { target += b.target; queued += q / cap * 1000; n++; }
  }
  return { target: target / n, queued: queued / n, cuts, noise };
}

test('bitrate: a phone network\'s delay, coming and going whatever is sent, does not hold a direct picture down', () => {
  // host.log, December 2026: nine minutes with nothing lost, cut six times, to 0.8 Mbit/s and 960 wide.
  const { target } = phoneRun(30000);
  assert.ok(target > 4500, `${Math.round(target)} kbit/s of the 6000 the picture needs`);
});

// A screen in use: typing and small things, then all of it for a few seconds, over and over.
const inUse = t => [700, 6000, 1400, 1800, 9000, 700, 2400][Math.floor(t / 3500) % 7];

test('bitrate: such a delay is seen for what it is in calm moments, without a cut to find out', () => {
  const runs = Array.from({ length: 12 }, (_, i) => phoneRun(30000, 180, { need: inUse, seed: 5 + i * 1009 }));
  const mean = k => runs.reduce((n, r) => n + r[k], 0) / runs.length;
  assert.ok(runs.every(r => r.noise >= 12), 'seen in each');
  assert.ok(mean('cuts') < 1.2, `${mean('cuts').toFixed(1)} cuts in three minutes with 30 Mbit/s to spare`);
  assert.ok(mean('target') > 7000, `${Math.round(mean('target'))} kbit/s`);
});

// (It is sometimes taken for an uneven one, when a calm moment comes just after a cut: with the use begun at 49 different moments and
// eight speeds, 100 times of 392, December 2026. What counts is that nothing comes of it.)
test('bitrate: ... and a full link, whose queue drains in calm moments, is kept near what it carries, whenever they come', () => {
  for (const cap of [2000, 3000, 4000, 6000]) for (let by = 0; by < 24500; by += 3500 / 2) {
    const { target, queued } = phoneRun(cap, 180, { need: t => inUse(t + by), uneven: false });
    assert.ok(queued < 30, `${cap}, ${by}: ${Math.round(queued)} ms queued on average`);
    assert.ok(target > cap * 0.75 && target < cap * 1.05, `${cap}, ${by}: ${Math.round(target)}`);
  }
});

test('bitrate: no step up while the echoes come back late, nor for a target that was hardly used', () => {
  let t = 1000, sent = 2400;
  const b = new BitrateController({ preset: P.balanced, now: () => t, sentKbps: () => sent });
  b.startFrom(2900);
  const was = b.target, report = (late, n = 4) => { for (let i = 0; i < n; i++) { t += 1000; b.onReport({ fractionLost: 0, rtt: 0.05, late }); } };
  report(70);
  assert.equal(b.target, was, 'late');
  sent = 1000;
  report(0, 20);
  assert.ok(b.target <= 2900, `the second after a scroll: ${b.target}`);
  b.sentKbps = () => b.target;
  report(0);
  assert.ok(b.target > 2900, `in use and on time: ${b.target}`);
});

test('bitrate: a limit remembered from last time is climbed past once it has been in use for two seconds, not for one busy one', () => {
  let t = 1000, sent = 0;
  const b = new BitrateController({ preset: P.balanced, now: () => t, sentKbps: () => sent });
  b.startFrom(1000);
  const start = b.target, go = (kbps, n) => { for (let i = 0; i < n; i++) { t += 1000; sent = kbps; b.onReport({ fractionLost: 0, rtt: 0.07 }); } };
  assert.ok(start <= 870, `starts under it: ${start}`);
  go(620, 1); go(220, 5);
  assert.ok(b.target <= 870, `the first picture alone: ${b.target}`);
  go(700, 1);
  assert.ok(b.target <= 870, `a scroll's first second: ${b.target}`);
  sent = 0;
  for (let i = 0; i < 6; i++) { t += 1000; sent = b.target; b.onReport({ fractionLost: 0, rtt: 0.07 }); }
  assert.ok(b.target > 1000, `in use, and nothing queues: ${b.target}`);
});

test('bitrate: cut on the browser\'s estimate, a still screen brings it back to where it was, and no further', () => {
  let t = 1000, sent = 860;
  const b = new BitrateController({ preset: P.balanced, now: () => t, sentKbps: () => sent });
  b.startFrom(1000);
  const from = b.target, go = (kbps, n) => { for (let i = 0; i < n; i++) { t += 1000; sent = kbps; b.onReport({ fractionLost: 0, rtt: 0.07 }); } };
  b._cut(t, from * 0.8, 'browser estimates 103 kbit/s', 0, true);
  assert.ok(b.ceilingGuessed && b.target < from * 0.85, `cut: ${b.target}`);
  go(130, 20);
  assert.equal(b.target, from, 'back, and there it stays');
  for (let i = 0; i < 6; i++) { t += 1000; sent = b.target; b.onReport({ fractionLost: 0, rtt: 0.07 }); }
  assert.ok(b.target > from * 1.1, `in use, and nothing queues: ${b.target}`);
});

test('bitrate: on a still screen no further than pictures have shown, when all it was cut from is what sessions start with', () => {
  // A 1 Mbit/s link (latency.bench.mjs, 30 December 2026): 6000 -> 750 -> 556 -> 912, then 1049 and 1206 with 18 kbit/s going out.
  let t = 1000, sent = 800, shown = 0;
  const b = new BitrateController({ preset: P.balanced, now: () => t, sentKbps: () => sent, provenSince: () => shown });
  const go = (kbps, n) => { for (let i = 0; i < n; i++) { t += 1000; sent = kbps ?? b.target; b.onReport({ fractionLost: 0, rtt: 0.07 }); } };
  assert.ok(b.noteMeasured(938));
  t += 1800;
  b._cut(t, 556, 'browser estimates 618 kbit/s', 0, true);
  shown = 1072;
  go(500, 1);
  assert.equal(b.target, Math.round(1072 * 0.85), 'taken back');
  go(18, 20);
  assert.ok(b.target <= 1072 * 0.85 + 1, `read for twenty seconds: ${b.target}`);
  go(null, 8);
  assert.ok(b.target > 1072, `in use, and nothing queues: ${b.target}`);
});

test('a link that is not the slow one it looked like gets its size at once, not three readings later', () => {
  let t = 50_000;
  const sizes = [], m = new MediaSender({ video: fakeSender(1), quality: 'balanced', now: () => t, onSlow: (kbps, sure) => sizes.push([kbps, sure]) });
  assert.ok(m.bitrate.noteMeasured(960));
  const echo = (bytes, ms) => { m.echoing = { n: 7, from: t, bytes, at: t, done: false }; t += ms; m.noteEcho(7); };
  echo(12_000, 100);
  assert.deepEqual(sizes, [], '960 again: nothing new');
  echo(30_000, 100);
  assert.deepEqual(sizes, [[m.bitrate.target, true]]);
  // Found out in the middle of a scroll, it waits for its end (update); while the page stands still it doesn't.
  for (const [sent, told] of [[1460, 0], [20, 1]]) {
    const at = [], late = new MediaSender({ video: fakeSender(1), quality: 'balanced', now: () => t, onSlow: kbps => at.push(kbps) });
    assert.ok(late.bitrate.noteMeasured(960));
    late.sentKbps = () => sent;
    t += 9000;
    late.echoing = { n: 7, from: t, bytes: 30_000, at: t, done: false }; t += 100; late.noteEcho(7);
    assert.ok(late.bitrate.target > 1700);
    assert.equal(at.length, told, `${sent} kbit/s going out`);
  }
  // 1280 has room to spare then, and 1600 just fits: up to the one with room, not nowhere.
  const g = new ResolutionGovernor();
  assert.equal(g.fitNow(768, 2560), 960);
  assert.equal(g.fitNow(1600, 2560), undefined, 'no room to spare for 1280');
  assert.equal(g.fitNow(2220, 2560), 1280);
  assert.equal(g.fitNow(6000, 1920), null, 'all of it');
});

test('a very slow link: a whole picture leaves as fast as the link is, keeps those behind it, and is waited for', () => {
  let t = 1000;
  const m = new MediaSender({ video: fakeSender(1), quality: 'balanced', now: () => t, onKeyframe: () => asked.push(t) }), asked = [], left = [];
  m.enabled = true; m.opening = null; m.opened = true; m.waitingForKeyframe = false;
  m.bitrate.target = 120;
  // (The pacer goes by a clock of its own, as it does for real.)
  m.pacer.now = () => t - 1e6; m.pacer.last = m.pacer.now();
  m.pacer.send = p => left.push([t, p.payload.length]);
  const every = globalThis.setInterval;
  globalThis.setInterval = () => 1;
  try {
    const picture = (bytes, keyframe) => m.pacer.push({ packets: Array.from({ length: Math.ceil(bytes / 1000) }, () => ({ payload: Buffer.alloc(Math.min(1000, bytes)) })), bytes, keyframe });
    picture(30_000, true); // 2 s at 120 kbit/s
    for (let i = 1; i <= 2800; i++) {
      t++;
      if (i % 200 === 0) picture(400, false);
      if (i % 5 === 0) m.pacer._tick();
      if (i === 1500 || i === 2100 || i === 2700) assert.equal(m.askKeyframe('browser asked (PLI)', true), false, `${i} ms: still on its way`);
    }
  } finally { globalThis.setInterval = every; }
  const upTo = ms => left.filter(l => l[0] <= 1000 + ms).reduce((n, l) => n + l[1], 0);
  assert.ok(upTo(1000) > 12_000 && upTo(1000) < 18_000, `after 1 s: ${upTo(1000)} bytes`);
  assert.equal(m.pacer.drops, 0, 'the small ones behind it wait');
  assert.deepEqual(asked, [], 'and no other whole one');
  t += 3000;
  assert.equal(m.askKeyframe('browser asked (PLI)', true), true, 'long after: it didn’t get there');
  m.pacer.timer = null; m.stop();
});

test('... and one that left in a hurry is waited for no longer than that took', () => {
  let t = 1000;
  const asked = [], m = new MediaSender({ video: fakeSender(1), quality: 'balanced', now: () => t, onKeyframe: () => asked.push(t) });
  m.enabled = true; m.opening = null; m.opened = true; m.waitingForKeyframe = false;
  m.bitrate.target = 120; m.haste = 8;
  m.pacer.now = () => t - 1e6; m.pacer.last = m.pacer.now();
  m.pacer.send = () => {};
  const every = globalThis.setInterval;
  globalThis.setInterval = () => 1;
  try {
    m.pacer.push({ packets: Array.from({ length: 30 }, () => ({ payload: Buffer.alloc(1000) })), bytes: 30_000, keyframe: true }); // 2 s at 120 kbit/s, 0.25 at 8 times that
    while (m.pacer.queue.length && t < 4000) { t += 5; m.pacer._tick(); }
  } finally { globalThis.setInterval = every; }
  assert.ok(t < 1600, `gone after ${t - 1000} ms`);
  t = 1700;
  assert.equal(m.askKeyframe('browser asked (PLI)', true), false, 'still on its way');
  t = 2400;
  assert.equal(m.askKeyframe('browser asked (PLI)', true), true, 'another one, not after 3 s');
  m.pacer.timer = null; m.stop();
});

test('a whole picture that leaves slowly speeds up while nothing queues on the way, and not where the link is that slow', tm => {
  // 40 KB at 120 kbit/s: 2.7 s. `kbps`: what the link carries now.
  const took = kbps => {
    tm.mock.timers.enable({ apis: ['setTimeout'] });
    let t = 1000, free = 0, gone = 0, most = 0;
    const backs = [], m = new MediaSender({ video: fakeSender(1), quality: 'balanced', now: () => t, ask: answered => backs.push({ answered, at: Math.max(free, t) + 40 }) });
    m.enabled = true; m.opening = null; m.opened = true; m.waitingForKeyframe = false;
    m.bitrate.target = 120; m.watch.rtts = [[t, 40]];
    m._sendVideoPacket = p => { free = Math.max(free, t) + p.payload.length * 8 / kbps; most = Math.max(most, free - t); };
    m.pacer.now = () => t; m.pacer.last = t;
    const every = globalThis.setInterval;
    globalThis.setInterval = () => 1;
    try {
      m.pacer.push({ packets: Array.from({ length: 40 }, () => ({ payload: Buffer.alloc(1000) })), bytes: 40_000, keyframe: true });
      while (m.pacer.queue.length && t < 9000) {
        t++; tm.mock.timers.tick(1);
        for (const b of backs.filter(b => b.at <= t)) { backs.splice(backs.indexOf(b), 1); b.answered(); }
        if (t % 5 === 0) m.pacer._tick();
      }
      gone = t - 1000;
    } finally { globalThis.setInterval = every; tm.mock.timers.reset(); }
    m.pacer.timer = null; m.stop();
    return [gone, Math.round(most)];
  };
  const [fast] = took(3000), [slow, waits] = took(130);
  assert.ok(fast < 1300, `${fast} ms`);
  assert.ok(slow > 1800 && slow < 3000, `${slow} ms`);
  assert.ok(waits < 700, `${waits} ms of it in the link at most`);
});

test('... and the small ones that come meanwhile do not have it thrown away: what it took so far went at the slow pace', tm => {
  for (const [kb, rtt] of [[25, 90], [40, 90], [25, 40], [40, 40]]) for (const slowFor of [0, 600]) {
    tm.mock.timers.enable({ apis: ['setTimeout'] });
    let t = 1000, free = 0;
    const backs = [], m = new MediaSender({ video: fakeSender(1), quality: 'balanced', now: () => t, ask: answered => backs.push({ answered, at: Math.max(free, t) + rtt }) });
    m.enabled = true; m.opening = null; m.opened = true; m.waitingForKeyframe = false;
    m.bitrate.target = 120; m.watch.rtts = [[t, rtt]];
    m._sendVideoPacket = p => { free = Math.max(free, t) + p.payload.length * 8 / (t - 1000 < slowFor ? 120 : 3000); };
    m.pacer.now = () => t; m.pacer.last = t;
    const every = globalThis.setInterval;
    globalThis.setInterval = () => 1;
    try {
      const picture = (n, bytes, keyframe) => m.pacer.push({ packets: Array.from({ length: n }, () => ({ payload: Buffer.alloc(bytes) })), bytes: n * bytes, keyframe });
      picture(kb, 1000, true);
      while (t < 4000) {
        t++; tm.mock.timers.tick(1);
        for (const b of backs.filter(b => b.at <= t)) { backs.splice(backs.indexOf(b), 1); b.answered(); }
        if (t % 5 === 0) m.pacer._tick();
        if (t % 33 === 0) picture(1, 300, false);
      }
    } finally { globalThis.setInterval = every; tm.mock.timers.reset(); }
    assert.equal(m.pacer.drops, 0, `${kb} kB, ${rtt} ms away, the link back after ${slowFor} ms`);
    m.pacer.timer = null; m.stop();
  }
});

test('a slow link found while a picture is held back: the whole one is asked for all the same; and a new path knows nothing of a crawl', () => {
  let t = 1000;
  const asked = [], m = new MediaSender({ video: fakeSender(1), quality: 'balanced', now: () => t, echo: () => {}, onKeyframe: () => asked.push(t) });
  m.start();
  t += 8000;
  m.waitingForKeyframe = false;
  m._askFirsts(40);
  m.firsts.began = t;
  t += 300;
  m.watch.rtts = [[t, 40]];
  m.watch.eased = { t, first: null, held: 0, sent: 2000, kbps: 400, allow: 250 };
  m._hold();
  assert.ok(m.watch.eased.held, 'held back');
  asked.length = 0;
  m._firstIsSlow(1400, 150);
  assert.ok(asked.length || m.keyframeTimer, 'asked for, or about to be');
  m.crawling = true;
  m.startAgain('a new path');
  assert.equal(m.crawling, false);
  m.stop();
});

test('a whole picture that has come is not asked for again half a second later, unless the viewer asked', tm => {
  tm.mock.timers.enable({ apis: ['setTimeout'] });
  const aus = clip(), frame = i => ({ keyframe: aus[i].keyframe, ptsUs: i * 33333, data: Buffer.concat(aus[i].nals.flatMap(n => [Buffer.of(0, 0, 0, 1), n])) });
  for (const [viewer, asks] of [[false, 1], [true, 2]]) {
    let t = 1000;
    const asked = [], m = new MediaSender({ video: fakeSender(1), quality: 'balanced', now: () => t, onKeyframe: () => asked.push(t) });
    m.start();
    for (const i of [1, 2]) { t += 33; tm.mock.timers.tick(33); m.pushVideo(frame(i)); } // (made before it, and no use)
    if (viewer) m.askKeyframe('viewer asked');
    t += 33; tm.mock.timers.tick(33); m.pushVideo(frame(0));
    t += 1000; tm.mock.timers.tick(1000);
    assert.equal(asked.length, asks, `the viewer asked: ${viewer}`);
    m.stop();
  }
  tm.mock.timers.reset();
});

test('how late the echoes are is judged by what is usual for that link', () => {
  let t = 40_000;
  const m = new MediaSender({ video: fakeSender(1), quality: 'balanced', now: () => t });
  const took = (usual, last) => { m.watch.took = [...Array.from({ length: 60 }, (_, i) => [t - 12_000 + i * 180, usual(i)]), ...last.map((ms, i) => [t - 900 + i * 150, ms])]; return m._echoesLate(); };
  assert.equal(took(() => 40, [180, 190, 200, 210]), 170, 'a queue');
  assert.ok(took(i => 40 + (i * 37) % 90, [60, 120, 45, 100, 85]) < 30, 'a phone far away, whose round trips vary');
  assert.ok(took(() => 40, [40, 400, 41, 40]) <= 1, 'one held up');
  // One is out at a time: a link this far behind brings back one or two a second.
  assert.equal(took(() => 77, [77, 77, 203]), 126, 'the newest late');
  m.watch.took = [...Array.from({ length: 60 }, (_, i) => [t - 12_000 + i * 180, 77]), [t - 600, 341], [t - 200, 389]];
  assert.equal(m._echoesLate(), 312, 'only two in a second');
  m.watch.took = [];
  assert.equal(m._echoesLate(), 0, 'nothing known');
});

test('bitrate: two echoes in a row that come back late are a full link, before any report says so', () => {
  const run = (lates, sent = 1000) => {
    let t = 1000;
    const b = new BitrateController({ preset: P.balanced, now: () => t, sentKbps: () => sent });
    b.startFrom(1000);
    for (let i = 0; i < 3; i++) { t += 1000; b.onReport({ fractionLost: 0, rtt: 0.07, late: 50 }); }
    const was = b.target;
    for (const ms of lates) { t += 250; b.noteLate(ms); }
    return b.target / was;
  };
  assert.ok(run([126, 264]) < 0.9, 'both, and later still');
  assert.equal(run([400]), 1, 'one alone: a stall');
  assert.equal(run([90, 90]), 1, 'a little');
  assert.equal(run([400, 200]), 1, 'on its way down');
  assert.equal(run([126, 264], 300), 1, 'little being sent: not our doing');
});

test('bitrate: ... and with such a delay, a direct link that is full is still held near what it carries', () => {
  for (const cap of [1000, 2000, 4000]) {
    const { target, queued } = phoneRun(cap);
    assert.ok(target > cap * 0.5 && target < cap * 1.1, `${cap}: ${Math.round(target)}`);
    assert.ok(queued < 120, `${cap}: ${Math.round(queued)} ms queued on average`);
  }
});

// The relay's way of sending, over a pretend link: `late(rate)` is how late a round trip is (ms) with that much going out.
function relayRun({ late, carries = Infinity, seconds, start = 3000 }) {
  let t = 0;
  const why = [];
  const b = new BitrateController({ preset: QUALITY.balanced, now: () => t, startAt: start, onTarget: () => why.push([t, b.target, b.why]),
    sentKbps: () => b.target, offeredKbps: () => b.target, deliveredKbps: () => Math.min(b.target, carries) });
  b.rampUp?.();
  b.noteRtt(0.04);
  for (; t < seconds * 1000; t += 500) b.onReport({ fractionLost: 0, rtt: (40 + late(b.target, t)) / 1000 });
  return { b, why };
}

test('over the relay, delay that stays whatever is sent is the link being uneven, not full: the cuts are taken back', () => {
  // Late by 0 to 80 ms, the same whatever goes out, some of it for two readings running.
  const uneven = [70, 85, 20, 45, 78, 80, 10, 60, 30, 0, 72, 75, 25, 50];
  const { b, why } = relayRun({ late: (_, t) => uneven[(t / 500) % uneven.length], seconds: 60 });
  assert.ok(why.some(([, , w]) => /whatever is sent/.test(w)), 'found out');
  assert.ok(b.noiseMs > 20 && b.noiseMs <= 100, `${b.noiseMs}`);
  assert.ok(b.target > 6000, `climbing again (${b.target} kbit/s)`);
});

test('over the relay, a link that really is full is still found and held under', () => {
  let queue = 0;
  const { b, why } = relayRun({ carries: 4000, seconds: 60,
    late: rate => { queue = Math.max(0, Math.min(800, queue + (rate - 4000) / 4000 * 500)); return queue; } });
  assert.ok(!why.some(([, , w]) => /whatever is sent/.test(w)), 'its queue drained: no verdict');
  assert.equal(b.noiseMs, 0);
  assert.ok(b.target <= 4100 && b.target > 2500, `${b.target}`);
});

test('over the relay, a verdict proved wrong at once is not repeated for a while', () => {
  let t = 0;
  const b = new BitrateController({ preset: QUALITY.balanced, now: () => t, sentKbps: () => 4000, offeredKbps: () => 4000, deliveredKbps: () => 4000 });
  b.noteRtt(0.04);
  b.noiseMs = 30;
  b.verdictAt = 0;
  for (t = 1000; t <= 3000; t += 500) b.onReport({ fractionLost: 0, rtt: 0.24 });
  assert.equal(b.noiseMs, 0, 'a queue again right after: it was the link');
  assert.equal(b.cutTrial, null);
  const first = b.noiseRest;
  assert.ok(first > 15000 && first < 20000, `${first}`);
  t = b.verdictAt = 60_000;
  b.queues = [];
  for (; t <= 63_000; t += 500) b.onReport({ fractionLost: 0, rtt: 0.24 + (t - 60_000) / 10_000 });
  assert.ok(b.noiseRest > 60_000 + 55_000, `the second time, four times as long (${b.noiseRest})`);
});

test('a poor link remembered from last time is let go of over WebRTC too: an echo behind a picture says how fast it got through', async () => {
  const echoes = [];
  const video = fakeSender(1111);
  const key = bytes => ({ keyframe: true, ptsUs: 0, data: Buffer.concat([Buffer.from([0, 0, 0, 1, 0x65]), Buffer.alloc(bytes, 7)]) });
  const m = new MediaSender({ video, quality: 'balanced', echo: n => { if (n < 2_000_000) echoes.push(n); } });
  m.start();
  m.pushVideo(key(9000));
  await new Promise(r => setTimeout(r, 100));
  assert.deepEqual(echoes, [0, -1], 'the ones behind a first session\'s pictures (_judgeFirst)');
  echoes.length = 0;
  m.bitrate.startFrom(300);
  assert.equal(m.bitrate.target, 255, 'a little under it');
  m.pushVideo(key(2000));
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual(echoes, [], 'too small to say anything');
  m.pushVideo(key(8000)); // (under the 9 kB that 300 kbit/s takes in PROBE_MS: a bigger one is asked about part of the way)
  await new Promise(r => setTimeout(r, 150));
  assert.deepEqual(echoes, [1_000_001, 1], 'one ahead of the picture, and one after all of it');
  m.noteEcho(7);
  assert.equal(m.bitrate.target, 255, 'not one of ours');
  assert.equal(m.pacer.rateKbps(), 1600, 'sent fast enough to tell');
  m.echoing.from = m.now() - 40; // 64 kbit in 40 ms
  m.noteEcho(1);
  const after = m.bitrate.target;
  assert.ok(after > 950 && after < 1250, `70% of what got through: ${after}`);
  m.echoing.from = m.now() - 1;
  m.noteEcho(1);
  assert.equal(m.bitrate.target, after, 'each counts once');
  m.bitrate.lastDecrease = m.now();
  m.pushVideo(key(12000));
  await new Promise(r => setTimeout(r, 150));
  assert.deepEqual(echoes, [1_000_001, 1], 'nor after a cut: then the link has spoken');
  m.stop();
  const p = new MediaSender({ video: fakeSender(1), quality: 'balanced', echo: n => { if (n < 2_000_000) echoes.push(n); } });
  p.start();
  p.bitrate.startFrom(300);
  p.pushVideo(key(12000));
  await new Promise(r => setTimeout(r, 150));
  p.echoing.from = p.now() - 400;
  p.noteEcho(1);
  assert.deepEqual([p.bitrate.target, p.pacer.rateKbps()], [255, 255], 'as poor as it was: nothing is sent faster from here');
  p.stop();
});

// Pictures given to a pacer on a made-up clock, over a link that holds 250 ms and loses the rest. `pages`: [ms, KB] each, among
// small pictures every 33 ms.
function pacedOver({ link, target, room, pages, ms }) {
  let t = 0, free = 0, lost = 0, drops = 0, most = 0;
  const p = new Pacer({ rateKbps: () => target, now: () => t, roomKbps: () => room, onOverflow: () => { drops++; },
    send: q => { const from = Math.max(free, t); if (from - t > 250) lost++; else free = from + q.payload.length * 8 / link; } });
  const give = bytes => p.push({ bytes, keyframe: false, packets: Array.from({ length: Math.ceil(bytes / 1200) }, () => ({ payload: Buffer.alloc(Math.min(1200, bytes)) })) });
  for (; t < ms; t += 5) {
    p._tick();
    if (p.queue.length) most = Math.max(most, t - p.queue[0].at);
    const page = pages.find(x => x[0] === t);
    if (page) give(page[1] * 1000); else if (t % 35 === 0) give(1500);
    clearInterval(p.timer);
    p.timer = p.queue.length ? 1 : null;
  }
  p.timer = null;
  return { lost, drops, most };
}

test('pacer: a page on a link known to be slow goes out no faster than it takes, and what waits behind it is not thrown away', () => {
  const page = { link: 3000, target: 2200, pages: [[500, 300]], ms: 3000 };
  const { lost, drops } = pacedOver({ ...page, room: 2900 });
  assert.deepEqual({ lost, drops }, { lost: 0, drops: 0 });
  assert.equal(pacedOver({ ...page, room: 0 }).drops, 1, 'when nothing is known it goes as fast as it can, and is given up');
  // Pages faster than the link takes them don't pile up.
  const many = pacedOver({ link: 1500, target: 900, room: 1400, pages: Array.from({ length: 12 }, (_, i) => [500 + i * 500, 200]), ms: 8000 });
  assert.ok(many.drops > 0 && many.most < 3500, `${many.drops} dropped, the oldest ${many.most} ms`);
});

test('a poor link remembered is tried with the start of the first picture, and the rest waits for the answer', () => {
  // A 200 kB picture on a made-up clock, `remembered` kbit/s. go(ms): that much later.
  const start = remembered => {
    let t = 1000;
    const echoes = [], m = new MediaSender({ video: fakeSender(1), quality: 'balanced', now: () => t, echo: n => echoes.push(n) });
    Object.assign(m.pacer, { now: () => t, last: t });
    m.start();
    m.bitrate.startFrom(remembered);
    echoes.length = 0;
    m.pacer.push({ bytes: 200_000, keyframe: true, ts: 0, packets: Array.from({ length: 167 }, () => ({ header: {}, payload: Buffer.alloc(1200) })) });
    clearInterval(m.pacer.timer);
    m.pacer.timer = 1;
    const go = ms => { for (const end = t + ms; t < end;) { t += 5; m.pacer._tick(); } };
    const stop = () => { m.pacer.timer = null; m.stop(); };
    return { m, echoes, go, stop, pace: () => Math.round(m.pacer._bytesPerMs() * 8) };
  };

  const good = start(1000);
  good.go(5);
  assert.deepEqual(good.echoes, [1_000_001], 'one ahead of it');
  good.go(5);
  good.m.noteEcho(1_000_001); // (10 ms there and back)
  good.go(50);
  assert.deepEqual(good.echoes, [1_000_001, 1], 'one behind its start, while the rest is still going out');
  assert.equal(good.m.echoing.bytes, 24_000);
  assert.equal(good.pace(), 1500, 'the rest at half as much again as is known');
  good.m.noteEcho(1);
  assert.ok(good.m.bitrate.target > 2000, `better than remembered: ${good.m.bitrate.target}`);
  assert.ok(good.pace() >= 4000 && good.m._probing(), 'what is left goes faster at once, and there may be more to find out');
  good.stop();

  // A poorer link gets less to carry. Its 15 kB take 200 ms at 600 kbit/s: that is the link, and the rest goes at just under it.
  const slow = start(500);
  slow.go(40);
  slow.m.noteEcho(1_000_001);
  slow.go(200);
  assert.ok(slow.m.echoing.bytes >= 15_000 && slow.m.echoing.bytes < 16_500, `${slow.m.echoing.bytes}`);
  slow.m.noteEcho(1);
  assert.equal(slow.m._probing(), false, 'nothing more to find out');
  assert.ok(slow.pace() > 550 && slow.pace() < 620, `${slow.pace()}`);
  slow.stop();

  // The way there and back is not the link's speed.
  const far = start(1000);
  far.go(300);
  far.m.noteEcho(1_000_001);
  far.go(60);
  far.m.noteEcho(1);
  const f = far.m.bitrate.target;
  assert.equal(far.m._probing(), true, 'nor what held it up');
  far.stop();
  assert.ok(f > 720 && f < 1100, `held to half of the whole time at least, as Wi-Fi may bring the two together: ${f}`);
});

test('sender: werift is not handed requests to send again (it answers every one), and still gets everything else', () => {
  const video = fakeSender(1111), handed = [];
  video.handleRtcpPacket = p => { handed.push(p.type); video.rtcp(p); };
  const m = new MediaSender({ video, quality: 'balanced' });
  m.start();
  const asked = [];
  m._resend = lost => asked.push(...lost);
  video.handleRtcpPacket({ type: RtcpTransportLayerFeedback.type, feedback: { count: GenericNack.count, mediaSourceSsrc: 1111, lost: [5, 6] } });
  assert.deepEqual([handed, asked], [[], [5, 6]]);
  video.handleRtcpPacket({ type: RtcpRrPacket.type, reports: [] });
  assert.deepEqual(handed, [RtcpRrPacket.type]);
  m.stop();
});

test('sender: over WebRTC the bitrate goes below the relay\'s floor, for a link that carries less than that with sound', () => {
  const m = new MediaSender({ video: fakeSender(1111), quality: 'balanced' });
  m.start();
  m.bitrate._set(50);
  assert.equal(m.bitrate.target, RTP_FLOOR_KBPS);
  assert.ok(RTP_FLOOR_KBPS < FLOOR_KBPS);
  assert.equal(new BitrateController()._clamp(50), FLOOR_KBPS);
  m.stop();
});

// A session's first pictures (16 kB, one each 17 ms) over a pretend link: `rate` kbit/s, `rtt` ms there and back, and
// held back for a while at some moment (`stall`: [from, until]). The target a second on, and when it was first cut.
// `busy`: the page takes so many ms over each answer at first. `later`: then a 12 kB picture every 300 ms for so long (ms).
function firstPictures({ rate = Infinity, rtt = 40, stall = null, busy = 0, later = 0 }) {
  let t = 1000;
  const backs = [];
  let free = 0, page = 0;
  const m = new MediaSender({ video: fakeSender(1111), quality: 'balanced', now: () => t, echo: n => {
    let there = Math.max(free, t) + rtt / 2;
    if (stall && there > stall[0] && there < stall[1]) there = stall[1];
    if (busy && t < 1500) there = page = Math.max(page, there) + busy;
    backs.push({ n, at: there + rtt / 2 });
  } });
  m.start();
  let cutAt = 0, low = Infinity;
  for (let ms = 1; ms <= 600 + later; ms++) {
    t = 1000 + ms;
    if (ms % 17 === 0 && ms <= 400) {
      const from = t;
      free = Math.max(free, t) + 16000 * 8 / rate;
      m._measure({ bytes: 16000, keyframe: ms === 17, sentFrom: from });
    }
    if (ms > 1000 && ms % 300 === 0) { free = Math.max(free, t) + 12000 * 8 / rate; m._measure({ bytes: 12000, sentFrom: t }); }
    for (const b of backs.filter(b => b.at <= t)) { backs.splice(backs.indexOf(b), 1); m.noteEcho(b.n); if (!cutAt && m.bitrate.lastDecrease) cutAt = ms; }
    low = Math.min(low, m.bitrate.target);
  }
  const r = { target: m.bitrate.target, cutAt, low, unspent: m.bitrate.unspent, guessed: m.bitrate.ceilingGuessed };
  m.stop();
  return r;
}

test('a first session on a slow link: its first pictures say how fast it is, within a fraction of a second', () => {
  for (const rate of [1000, 2000, 4000]) {
    const r = firstPictures({ rate });
    assert.ok(r.target > rate * 0.75 && r.target < rate * 0.85, `${rate}: ${r.target}`);
    assert.ok(r.cutAt > 0 && r.cutAt < 450, `${rate}: after ${r.cutAt} ms`);
    assert.equal(r.guessed, false, 'climbed past gently');
  }
});

// Reading for a while (small pictures, clean reports), then the screen moves: big pictures over a link of `rate`.
// `held`: this echo comes so many ms late. `further`: every one does, as the way there has just become longer.
// `best`: what it carried, `ago` ms before. `small`: so many small pictures (2 kB) between two big ones, as a page of text scrolled has.
function thenMoves({ rate, cut = false, best = 0, ago = 1000, before = 400, held = {}, further = 0, small = 0, limit = 0 }) {
  let t = 1000, free = 0;
  const backs = [], video = fakeSender(1111);
  const m = new MediaSender({ video, quality: 'balanced', now: () => t, echo: n => backs.push({ n, at: Math.max(free, t) + 40 + further + (held[n] ?? 0) }) });
  m.start();
  m.watch.rtts = Array.from({ length: 6 }, () => [t, 40]);
  m.sentKbps = () => before;
  t += 8000;
  if (cut) m.bitrate.lastDecrease = t - 5000;
  if (limit) Object.assign(m.bitrate, { ceiling: limit, ceilingAt: t - 5000 }); // (what it ran out at then)
  Object.assign(m.afresh, { best, bestAt: t - ago });
  let cutAt = 0, first = 0;
  for (let ms = 1; ms <= 800; ms++, t++) {
    if (ms % 17 === 0) {
      const bytes = ms / 17 % (small + 1) ? 2000 : 12000;
      free = Math.max(free, t) + bytes * 8 / rate; m.sentBytes += bytes; m._measure({ bytes, sentFrom: t });
      if (ms > 200) m.sentKbps = () => 4000;
    }
    for (const b of backs.filter(b => b.at <= t)) { backs.splice(backs.indexOf(b), 1); m.noteEcho(b.n); }
    if (!cutAt && m.bitrate.target < 6000) { cutAt = ms; first = m.bitrate.target; }
  }
  const r = { target: m.bitrate.target, cutAt, first };
  m.stop();
  return r;
}

test('somebody reads, then scrolls: the first pictures of that say how fast a link is that nothing has tried yet', () => {
  for (const cut of [false, true]) for (const rate of [1500, 3000]) { // (`cut`: once before, with nothing learned from it)
    const r = thenMoves({ rate, cut });
    assert.ok(r.cutAt > 0 && r.cutAt < 400 && r.target > rate * 0.7 && r.target < rate * 0.9, JSON.stringify([rate, cut, r]));
  }
  assert.equal(thenMoves({ rate: 50000 }).target, 6000, 'a fast one is left alone');
  const again = thenMoves({ rate: 1500, cut: true, limit: 400 });
  assert.ok(again.cutAt > 0 && again.cutAt < 400 && again.target < 1400, `so after a weak moment long climbed past: ${JSON.stringify(again)}`);
  assert.equal(thenMoves({ rate: 5000, cut: true, limit: 6500 }).first, 0, 'and one held at what it ran out at has been found');
  assert.equal(thenMoves({ rate: 3000, best: 5000 }).cutAt, 0, 'one that has carried it is not asked again');
  const later = thenMoves({ rate: 3000, best: 5000, ago: 6000 }); // (on the way out of the house, reading)
  assert.ok(later.cutAt > 0 && later.cutAt < 400 && later.target < 3000, `but after a quiet spell it is: ${JSON.stringify(later)}`);
  assert.equal(thenMoves({ rate: 50000, best: 5000, ago: 6000 }).target, 6000, 'and a fast one is left alone then too');
  assert.equal(thenMoves({ rate: 3000, before: 2500 }).cutAt, 0, 'nor while the screen has been moving: _watchEcho sees to that');
});

test('... and the small pictures between the big ones count: they are in the time it took', () => {
  for (const rate of [1000, 1500]) for (const small of [2, 5]) {
    const r = thenMoves({ rate, small });
    assert.ok(r.cutAt > 0 && r.first > rate * 0.65 && r.target < rate * 0.95, `${rate}, ${small} between: ${JSON.stringify(r)}`);
  }
});

test('... and the picture started again for it goes out once: the echoes late from before it are no news', () => {
  let t = 1000;
  const m = new MediaSender({ video: fakeSender(1111), quality: 'balanced', now: () => t, echo: () => {} });
  m.start();
  t += 8000;
  m._askFirsts(40);
  m.firsts.began = t;
  t += 300;
  m.watch.eased = { t, first: null, held: 0 };
  m.watch.out.set(2000001, { at: t - 280, bytes: 0 });
  m._firstIsSlow(1400, 150);
  assert.equal(m.waitingForKeyframe, true, 'started again');
  assert.deepEqual([m.watch.eased, m.watch.out.size], [null, 0]);
  let cleared = 0;
  m.pacer.clear = () => cleared++;
  t += 400;
  m.noteEcho(2000001);
  assert.deepEqual([cleared, m.watch.eased], [0, null], 'the new picture is left to go');
  m.stop();
});

test('... and a round trip that has just become longer, and stays so, is no slow link', () => {
  const held = { [-1]: 0, [-2]: 2, [-3]: 4, [-4]: 7 }; // (each a little later than the one before, as it was)
  assert.equal(thenMoves({ rate: 30000, further: 38, held }).cutAt, 0);
  // (Those after it wait behind it, and come with it.)
  const alone = { [-1]: 1, [-2]: 3, [-3]: 5, [-4]: 66, [-5]: 49, [-6]: 32, [-7]: 15 };
  assert.equal(thenMoves({ rate: 50000, held: alone }).cutAt, 0, 'nor is one reply held up by itself');
  for (const rate of [1500, 3000]) { // (a slow one is still found, and as soon)
    const r = thenMoves({ rate, further: 38, held });
    assert.ok(r.cutAt > 0 && r.cutAt < 400 && r.target < rate, JSON.stringify([rate, r]));
  }
});

test('... and when an echo held up made that reading too high, the ones after it put it right', () => {
  const r = thenMoves({ rate: 3000, held: { [-2]: 12 } });
  assert.ok(r.first > 3500, `read too high at first: ${r.first}`);
  assert.ok(r.target > 2000 && r.target < 2700, `then what it carries: ${r.target}`);
  // One held up later on, as Wi-Fi does, doesn't lower a good reading.
  const good = thenMoves({ rate: 3000 }), stall = thenMoves({ rate: 3000, held: { [-6]: 25 } });
  assert.equal(stall.target, good.target);
  // A fast link that took a moment over two of them was read as a slow one.
  const quick = thenMoves({ rate: 50000, held: { [-2]: 20, [-3]: 50 } });
  assert.ok(quick.first < 3000 && quick.target > 4500, `read too low at first, then not: ${JSON.stringify(quick)}`);
  for (const rate of [1500, 3000]) { // (a slow one that did the same stays slow)
    const slow = thenMoves({ rate, held: { [-2]: 20, [-3]: 50 } });
    assert.ok(slow.target < rate, JSON.stringify([rate, slow]));
  }
});

test('bitrate: where the link ran out is remembered through two minutes of reading, not through two of using it', () => {
  for (const [sent, knows] of [[300, true], [2400, false]]) {
    let t = 1000;
    const b = new BitrateController({ preset: P.balanced, now: () => t, sentKbps: () => sent });
    b.noteMeasured(3000);
    for (let i = 0; i < 180; i++) { t += 1000; b.onReport({ fractionLost: 0, rtt: 0.05 }); }
    assert.equal(b.target <= 3000 * 1.05, knows, `${sent}: ${b.target}`);
  }
});

test('bitrate: a limit long forgotten is not climbed past while little is sent, but is in use, and up to what the link has carried', () => {
  const run = (carried, later) => {
    let t = 1000, sent = carried;
    const b = new BitrateController({ preset: P.balanced, now: () => t, sentKbps: () => sent, deliveredKbps: () => sent });
    const clean = n => { for (let i = 0; i < n; i++) { t += 1000; b.onReport({ fractionLost: 0, rtt: 0.05 }); } };
    clean(5);
    b._cut(t, 1700, 'packets queueing 150 ms', 0);
    b.ceiling = 2000; b.ceilingFor = 10000; // (a weak one: forgotten after ten seconds)
    sent = 42;
    clean(60);
    const read = b.target;
    sent = later;
    if (later > 42) b.sentKbps = () => b.target;
    clean(20);
    return [read, b.target];
  };
  const [read, used] = run(1500, 2000);
  assert.ok(read <= 2000, `read for a minute: ${read}`);
  assert.ok(used > 3000, `in use: ${used}`);
  assert.ok(run(4500, 42)[0] >= 4000, `a link that had carried 4500: ${run(4500, 42)[0]}`);
  // A cut taken back (_judgeNoise: the round trips were late whatever was sent) leaves no limit, but where it was cut from.
  let t = 1000;
  const b = new BitrateController({ preset: P.balanced, now: () => t, sentKbps: () => 92 });
  b.target = 3245;
  b._cut(t, 2305, 'packets queueing 62 ms', 0);
  b.ceiling = 0; b.ceilingAt = -Infinity; b.trying = true;
  for (let i = 0; i < 30; i++) { t += 1000; b.onReport({ fractionLost: 0, rtt: 0.05 }); }
  assert.ok(b.target > 2305 && b.target <= 3245, `back to where it was, and no further: ${b.target}`);
});

test('bitrate: a little less for a larger picture, not under what it needs, and soon back', () => {
  let t = 1000;
  const b = new BitrateController({ preset: P.balanced, now: () => t, sentKbps: () => b.target, receivedKbps: () => b.target });
  b.target = 4000;
  b.makeRoom(2200);
  assert.equal(b.target, 3000);
  b.makeRoom(2900);
  assert.equal(b.target, 2900, 'what the size needs');
  b.makeRoom(3200);
  assert.equal(b.target, 2900, 'never more than before');
  for (let i = 0; i < 4; i++) { t += 1000; b.onReport({ fractionLost: 0, rtt: 0.05 }); }
  assert.ok(b.target >= 4000, `back in a few seconds: ${b.target}`);
});

test('bitrate: a cut taken back soon after the first reading does not let reading climb to where the session started', () => {
  let t = 1000, sent = 1600, rtt = 0.05;
  const b = new BitrateController({ preset: P.balanced, now: () => t, sentKbps: () => sent, receivedKbps: () => sent });
  const reports = n => { for (let i = 0; i < n; i++) { t += 1000; b.onReport({ fractionLost: 0, rtt }); } };
  reports(1);
  assert.ok(b.noteMeasured(2000), 'the first pictures: 2 Mbit/s');
  reports(2);
  rtt = 0.25; // late, and it stays so with little being sent
  for (let i = 0; i < 20 && !b.cutTrial; i++) reports(1);
  const from = b.cutTrial.target;
  assert.ok(from < 2000 && b.target < from, `cut from ${from}`);
  sent = 70;
  for (let i = 0; i < 12 && !/not a queue/.test(b.why); i++) reports(1);
  assert.match(b.why, /not a queue/);
  rtt = 0.05;
  reports(40);
  assert.ok(b.target <= from, `read for 40 s: ${b.target}, cut from ${from}`);
  sent = 1900;
  b.sentKbps = b.receivedKbps = () => b.target;
  reports(30);
  assert.ok(b.target > from * 1.5, `in use it is climbed past: ${b.target}`);
});

test('bitrate: a limit remembered from last time isn\'t climbed past while somebody reads, and one measured as the screen moves takes its place', () => {
  let t = 1000, sent = 300;
  const b = new BitrateController({ preset: P.balanced, now: () => t, sentKbps: () => sent });
  b.startFrom(2500);
  const clean = n => { for (let i = 0; i < n; i++) { t += 1000; b.onReport({ fractionLost: 0, rtt: 0.05 }); } };
  clean(60);
  assert.ok(b.target >= 2100 && b.target <= 2500, `read for a minute: ${b.target}`);
  assert.equal(b.noteDip(1500, 400), true);
  assert.deepEqual([b.ceiling, b.ceilingHinted], [1500, false], 'measured, though little had been sent');
  clean(60);
  assert.ok(b.target <= 1500, `and read again: ${b.target}`);
  sent = 2400;
  b.sentKbps = () => b.target;
  clean(60);
  assert.ok(b.target > 1500, `in use it is tried again: ${b.target}`);
});

test('... and a page slow to answer as it starts is taken for that only until a picture has got through quicker', () => {
  const was = firstPictures({ rtt: 12, busy: 44 });
  assert.ok(was.cutAt > 0 && was.target > 2000 && was.target < 2500, `an iPhone at home, read as 2.9 Mbit/s: ${was.target}`);
  const now = firstPictures({ rtt: 12, busy: 44, later: 1500 });
  assert.ok(now.low < 2500 && now.target === 6000 && now.unspent, `back where it was, and clean: ${now.target}`);
  // A picture got through at 3.4 Mbit/s, round trip and all, shows that much and no more.
  const far = firstPictures({ rtt: 25, busy: 60, later: 900 });
  assert.ok(far.target > far.low, `further away: ${far.low} to ${far.target}`);
  // A preset chosen in between keeps the reading, and lets go of it the same way.
  let t = 1000;
  const b = new BitrateController({ preset: P.balanced, now: () => t });
  b.noteMeasured(2900);
  t += 500;
  b.setPreset(P.smooth);
  assert.ok(b.earlyVerdict && b.target < P.smooth.kbps, `${b.target}`);
  assert.equal(b.noteQuicker(3000), false, 'as fast as it was read: it stands');
  assert.equal(b.noteQuicker(20000), true);
  assert.ok(b.unspent && !b.earlyVerdict && b.target >= P.smooth.kbps, `${b.target}`);
  // A link that is slow stays so.
  for (const rate of [1000, 2000, 4000]) {
    const r = firstPictures({ rate, later: 3000 });
    assert.ok(r.target < rate * 0.85 && !r.unspent, `${rate}: ${r.target}`);
  }
});

test('... and a link that carries them, near, far or with Wi-Fi holding them back for a moment, is left alone', () => {
  for (const link of [{}, { rtt: 5 }, { rtt: 220 }, { rate: 12000 }, { rate: 30000, stall: [1100, 1300] }, { stall: [1020, 1220] },
    { stall: [1200, 1260] }, { rtt: 10, stall: [1050, 1400] }]) {
    const r = firstPictures(link);
    assert.deepEqual([r.target, r.cutAt], [6000, 0], JSON.stringify(link));
  }
});

// A session's start over a pretend link: a first picture of `kb` kB, and a small one every 17 ms from then on. Everything
// as it is sent and as it gets there, the link's buffer holding `queue` ms.
function sessionStart({ rate, rtt = 40, kb = 120, queue = 300, answers = true, small = 100, busy = () => 0, pageAt = 0, smaller = 0, sharpens = 0, sharpenAt = 1400, begun = () => {} }) {
  // `begun`: called once it has. `pageAt`: another whole picture then. `smaller`: one of so many kB comes 60 ms after the link was found slow.
  // `sharpens`: a still page made sharper from `sharpenAt` ms on, eight pictures of so many kB, one every 120 ms.
  let slowAt = Infinity;
  const said = [];
  let t = 1000, free = 0, lost = 0, page = 0; // `busy`: how long the page takes over an answer that came at some ms
  const backs = [], there = [], rates = [], overflows = [], paces = [];
  const m = new MediaSender({ video: fakeSender(1111), quality: 'balanced', now: () => t, onBitrate: k => rates.push([t - 1000, k]),
    onSlow: k => { said.push(k); slowAt = Math.min(slowAt, t); },
    echo: n => {
      if (!answers) return;
      const there = Math.max(free, t) + rtt / 2;
      page = Math.max(page, there) + busy(there - 1000);
      backs.push({ n, at: page + rtt / 2 });
    } });
  m._sendVideoPacket = (p, f) => {
    if (free - t > queue) { lost++; return; }
    free = Math.max(free, t) + p.payload.length * 8 / rate;
    if (f.next >= f.packets.length) there.push({ key: f.keyframe, at: Math.round(free + rtt / 2 - 1000) });
  };
  const over = m.pacer.onOverflow;
  m.pacer.onOverflow = k => { overflows.push(t); over(k); };
  m.pacer.now = () => t;
  m.pacer.last = t;
  const every = globalThis.setInterval;
  globalThis.setInterval = () => 1; // (the ticks come from the loop below)
  try {
    m.start();
    begun(m);
    for (let ms = 0; ms < Math.max(2500, sharpens && sharpenAt + 1100); ms++) {
      t = 1000 + ms;
      if (ms === sharpenAt) paces.push(m.pacer._bytesPerMs({ bytes: 9000, packets: [] }) * 8 / m.bitrate.target);
      if (ms % 17 === 0) {
        const big = !ms || (pageAt && ms >= pageAt && ms < pageAt + 17), n = big ? kb : 1, size = big ? 1000 : small;
        m.pacer.push({ packets: Array.from({ length: n }, () => ({ payload: Buffer.alloc(size) })), bytes: n * size, keyframe: !ms });
      }
      if (smaller && t === slowAt + 60) m.pacer.push({ packets: Array.from({ length: smaller }, () => ({ payload: Buffer.alloc(1000) })), bytes: smaller * 1000, keyframe: true });
      if (sharpens && ms >= sharpenAt && ms < sharpenAt + 960 && (ms - sharpenAt) % 120 === 0) m.pacer.push({ packets: Array.from({ length: sharpens }, () => ({ payload: Buffer.alloc(1000) })), bytes: sharpens * 1000, keyframe: false });
      if (ms % 5 === 0) m.pacer._tick();
      for (const b of backs.filter(b => b.at <= t)) { backs.splice(backs.indexOf(b), 1); m.noteEcho(b.n); }
    }
  } finally { globalThis.setInterval = every; }
  const r = { said, lost, there, rates, overflows, pace: paces[0], target: m.bitrate.target, waiting: m.pacer.queue.length, opening: m.opening };
  m.pacer.timer = null;
  m.stop();
  return r;
}

// A session under way at 30 pictures a second and `kbps`, over a link of 20 Mbit/s that from the third second on carries `dip` for
// `forMs` (0: nothing at all). `mute`: the page stops answering then. `gone`: what is sent in that time is lost, an echo goes again
// after 400 ms, 800, then each second, or when told to. `asks`: the browser can be asked whether it is there.
// `full`: an echo has no room in a full buffer either.
function watched(tm, { dip = 20_000, forMs = 0, kbps = 2500, mute = false, room = 0, buffer = 1500, reports = false, gone = false, asks = false, full = false }) {
  tm.mock.timers.enable({ apis: ['setTimeout'] });
  let t = 1000, free = 0, lost = 0, told = 6000;
  const backs = [], late = [], says = [], wholes = [], sentAt = [], start = 4000, end = start + forMs;
  const answers = [], asked = [], nothing = () => gone && t >= start && t < end;
  let unsent = [], again = Infinity, wait = 400;
  const echo = n => {
    if (nothing() || unsent.length || (full && free - t > buffer)) { unsent.push(n); if (again === Infinity) again = t + wait; return; } // (in order: none overtakes a lost one)
    free = through(60);
    if (!mute || t < start) backs.push({ n, at: free + 60 });
  };
  const resend = () => { const all = unsent; unsent = []; wait = Math.min(1000, wait * 2); again = Infinity; for (const n of all) echo(n); };
  let whole = false;
  const video = fakeSender(1111);
  // When `bytes` more are through the link, going in now.
  const through = bytes => {
    let at = Math.max(free, t), bits = bytes * 8;
    for (;;) {
      const slow = at >= start && at < end, rate = slow ? dip : 20_000, edge = at < start ? start : slow ? end : Infinity;
      if (bits <= rate * (edge - at)) return at + bits / (rate || 1);
      bits -= rate * (edge - at); at = edge;
    }
  };
  const m = new MediaSender({ video, quality: 'balanced', now: () => t, onBitrate: k => { told = k; says.push([t - start, k]); },
    onKeyframe: () => { if (t >= start) { whole = true; wholes.push([t - start, m.bitrate.target, Math.round(free - t)]); } },
    echo, nudge: resend,
    ask: asks ? answered => { asked.push(t - start); if (nothing() || free - t > buffer) return; free = through(100); answers.push({ answered, at: free + 60 }); } : null });
  m._sendVideoPacket = p => {
    if (t >= start) sentAt.push(t - start);
    if (nothing() || free - t > buffer) { lost++; return; }
    free = through(p.payload.length); m.recent.push([t, p.payload.length]); m.recentBytes += p.payload.length; m.sentBytes += p.payload.length;
    late.push([t - start, free + 30 - t]);
  };
  m.pacer.now = () => t; m.pacer.last = t;
  const every = globalThis.setInterval;
  globalThis.setInterval = () => 1;
  try {
    m.start();
    m.opening = null; m.opened = true;
    for (; t < 10_000; t++) {
      if (reports && t % 1000 === 500 && free < t) video.rtcp({ type: RtcpRrPacket.type, reports: [{ ssrc: 1111, highestSequence: 65536 + m.vseq, packetsLost: 0, fractionLost: 0 }] });
      if (t % 33 === 0 && !m.watch.eased?.held) { // (as pushVideo does)
        const size = Math.round(Math.min(kbps, told) * 33 / 8), n = Math.ceil(size / 1000);
        m.pacer.push({ packets: Array.from({ length: n }, () => ({ payload: Buffer.alloc(Math.round(size / n)) })), bytes: size, keyframe: t < 1034 || whole });
        whole = false;
      }
      if (t >= again) resend();
      for (const a of answers.filter(a => a.at <= t)) { answers.splice(answers.indexOf(a), 1); a.answered(); }
      if (room && t === 2000) Object.assign(m.bitrate, { ceiling: room, ceilingAt: t });
      if (t % 5 === 0) m.pacer._tick();
      for (const b of backs.filter(b => b.at <= t)) { backs.splice(backs.indexOf(b), 1); m.noteEcho(b.n); }
      tm.mock.timers.tick(1);
    }
  } finally { globalThis.setInterval = every; }
  const r = { lost, worst: Math.max(...late.filter(l => l[0] > -500).map(l => l[1])), says: says.filter(s => s[0] > 0), target: m.bitrate.target, eased: m.watch.eased, told, wholes, asked, quiet: Math.max(0, ...sentAt.map((x, i) => x - (sentAt[i - 1] ?? x))) };
  m.pacer.timer = null; m.stop(); tm.mock.timers.reset();
  return r;
}

test('a link that suddenly carries much less: noticed by echoes before its buffer is full', t => {
  const r = watched(t, { dip: 700, forMs: 5000 });
  assert.equal(r.lost, 0);
  assert.ok(r.worst < 1300, `the latest picture: ${Math.round(r.worst)} ms`);
  assert.ok(r.says[0][0] < 500 && r.says[0][1] < 1000, `eased at once: ${JSON.stringify(r.says[0])}`);
  assert.ok(r.quiet > 300, `and nothing while what waits in the link gets through: ${r.quiet} ms`);
  assert.ok(r.wholes.length === 1 && r.wholes[0][2] <= 0, `then one whole picture: ${JSON.stringify(r.wholes)}`);
  assert.ok(r.target > 400 && r.target < 700, `then what the link carries: ${r.target}`);
  assert.deepEqual([r.eased, r.told], [null, r.target], 'and the encoder is told it');
});

test('a link that stands still for a moment, a quiet screen, a page that stops answering: no cut', t => {
  const still = watched(t, { dip: 0, forMs: 450 });
  assert.deepEqual([still.target, still.told, still.eased, still.lost], [6000, 6000, null, 0], JSON.stringify(still.says));
  assert.ok(still.says.length >= 2 && still.says[0][1] < 1000, 'eased meanwhile');
  assert.deepEqual(watched(t, {}).says, [], 'a good link: nothing is ever said');
  assert.deepEqual(watched(t, { dip: 0, forMs: 450, kbps: 200 }).says, [], 'so little is not what fills a link');
  assert.deepEqual(watched(t, { dip: 0, forMs: 450, room: 2600 }).says, [], 'a link known to run out here: twice as long');
  assert.ok(watched(t, { dip: 500, forMs: 5000, room: 2600 }).target < 600, 'and a real fall is still seen');
  assert.ok(watched(t, { dip: 0, forMs: 450, room: 1000 }).says.length, 'one it has outgrown says nothing');
  const mute = watched(t, { mute: true });
  assert.deepEqual([mute.target, mute.told, mute.eased], [6000, 6000, null], 'back to what it was after a while');
  assert.ok(mute.says.length === 2 && mute.says[1][0] < 3500, `once, not over and over: ${JSON.stringify(mute.says)}`);
});

test('a link that falls to an eighth: nothing more goes into its full buffer, and a whole picture as soon as that is empty', t => {
  const r = watched(t, { dip: 1000, forMs: 3000, kbps: 6000, buffer: 1200 });
  assert.equal(r.wholes.length, 1, JSON.stringify(r.wholes));
  const [at, kbps, waiting] = r.wholes[0];
  assert.ok(at < 2300 && waiting <= 0, `a whole picture after ${at} ms, ${waiting} ms waiting in the link`);
  assert.ok(kbps > 600 && kbps <= 1000 && r.target === kbps, `at what the link carries: ${kbps}`);
  assert.ok(r.lost < 200, `${r.lost} packets lost`);
  assert.ok(r.quiet > 800, `nothing sent for ${r.quiet} ms`);
});

test('a page that stops answering on a good link: the picture is back with the browser\'s next report', t => {
  const r = watched(t, { mute: true, reports: true });
  assert.deepEqual([r.wholes.length, r.lost, r.target, r.eased], [1, 0, 6000, null], 'once, not at each report');
  assert.ok(r.wholes[0][0] <= 1500 && r.quiet < 1100, JSON.stringify([r.wholes, r.quiet]));
});

test('no signal for a moment: the picture goes on as soon as the browser can be asked again, not when the lost echoes have gone again', t => {
  for (const forMs of [700, 1500, 2900, 5000]) {
    const r = watched(t, { dip: 0, forMs, gone: true, asks: true }), before = watched(t, { dip: 0, forMs, gone: true });
    assert.equal(r.wholes.length, 1, JSON.stringify([forMs, r.wholes]));
    assert.ok(r.wholes[0][0] >= forMs && r.wholes[0][0] <= forMs + 170, `${forMs} ms without: a whole picture after ${r.wholes[0][0]}`);
    const was = before.wholes.at(-1)[0];
    assert.ok(was > r.wholes[0][0] || was < forMs, `sooner than before, when it came later, or was sent while there was no signal: ${was}`);
    assert.deepEqual([r.target, r.told, r.eased], [6000, 6000, null], 'as much as before');
    assert.ok(r.asked.length <= forMs / 100 + 1 && r.asked.at(-1) <= forMs + 100, `asked ${r.asked.length} times, and no more once it is back`);
  }
  assert.deepEqual(watched(t, { asks: true }).asked, [], 'a good link is not asked');
});

test('... a link that carries less is still measured by the echoes, and a page too busy to answer costs nothing', t => {
  for (const o of [{ dip: 700, forMs: 5000 }, { dip: 1000, forMs: 3000, kbps: 6000, buffer: 1200 }, { dip: 500, forMs: 5000, room: 2600 }]) {
    const r = watched(t, { ...o, asks: true }), was = watched(t, o);
    assert.ok(Math.abs(r.target - was.target) < 100 && r.target < 1050, `${JSON.stringify(o)}: ${r.target}, without asking ${was.target}`);
    assert.ok(r.wholes.length === 1 && r.wholes[0][0] <= was.wholes[0][0] + 50 && r.wholes[0][2] <= 0, JSON.stringify([r.wholes, was.wholes]));
  }
  // The echoes lost in a buffer that is full before the first is late: cut all the same, and once.
  for (const buffer of [200, 400, 800]) {
    const r = watched(t, { dip: 1000, forMs: 5000, kbps: 6000, buffer, full: true, asks: true });
    assert.ok(r.target > 600 && r.target <= 1200 && r.wholes.length === 1 && r.wholes[0][2] <= 10, JSON.stringify([buffer, r.target, r.wholes, r.says]));
  }
  const mute = watched(t, { mute: true, asks: true });
  assert.deepEqual([mute.target, mute.told, mute.eased, mute.wholes.length], [6000, 6000, null, 0]);
  assert.ok(mute.quiet < 100, `nothing held back: ${mute.quiet} ms`);
});

// What a session has come to on a link that died under it.
function spoil(m) {
  m.bitrate.onReport({ fractionLost: 0, rtt: 0.01 });
  m.bitrate.ceiling = 300; m.bitrate.ceilingAt = m.bitrate.lastDecrease = m.now();
  m.bitrate._set(120);
  m.watch.rtts = [[m.now(), 10], [m.now(), 11]];
  Object.assign(m, { linkKbps: 200, opened: true, stillPoor: true, firsts: null });
}

test('a new path: found out as at the start of a session, whatever the old one had come to', () => {
  for (const rate of [1000, 3000, 6000, 20_000]) {
    const fresh = sessionStart({ rate }), again = sessionStart({ rate, begun: m => { spoil(m); m.startAgain('new path'); } });
    assert.deepEqual([again.target, again.lost, again.said], [fresh.target, fresh.lost, fresh.said], `${rate} kbit/s`);
  }
  assert.ok(sessionStart({ rate: 20_000, begun: spoil }).target < 1000, 'going on from there, a fast link is hardly used');
});

// A session cut to `low` kbit/s after it carried 6000, on a link that now carries `rate`: a clean report a second for `secs`.
function afterWeakSpell({ rate, low = 120, secs = 30, before = 6000, loss = () => 0, answers = true, rtt = 40, hold = () => 0, remembered = 0, busy = 1, read = 0, cuts = null, firsts = false, proven = 0, packets = 0 }) {
  let t = 100_000, free = 0, burst = 0, seq = 1000;
  const video = fakeSender(1111), backs = [], sizes = [], targets = [], bursts = [], rests = [];
  video.dtlsTransport = { sendRtp: async payload => { burst += payload.length; free = Math.max(free, t) + payload.length * 8 / rate; } };
  const m = new MediaSender({ video, quality: 'balanced', now: () => t, onSlow: k => sizes.push([t, k]),
    echo: n => { if (answers) backs.push({ n, at: Math.max(backs.at(-1)?.at ?? 0, Math.max(free, t) + rtt + hold(n)) }); } });
  m.start();
  if (!firsts) m.firsts = null;
  m.watch.rtts = [[t, rtt]];
  let going = before;
  m.sentKbps = () => going;
  m.vseq = 1000;
  for (let i = 0; i < 100; i++) m.history[(901 + i) % RESEND_HISTORY] = { pkt: { header: { sequenceNumber: 901 + i }, payload: Buffer.alloc(1000) }, at: t, resentAt: -Infinity };
  if (remembered) { m.bitrate.startFrom(remembered); if (proven) m.bitrate.noteProven(proven, 6000); }
  else if (read) assert.ok(m.bitrate.noteMeasured(read));
  else if (cuts) m._tryAfresh(0);
  else {
    m._tryAfresh(0);
    Object.assign(m.bitrate, { lastDecrease: t, ceiling: low, ceilingAt: t });
    m.bitrate._set(low);
  }
  going = m.bitrate.target * busy;
  const start = t;
  for (; t < start + secs * 1000; t++) {
    const had = burst;
    for (const b of backs.filter(b => b.at <= t)) { backs.splice(backs.indexOf(b), 1); m.noteEcho(b.n); }
    if (burst > had) rests.push([Math.round((t - start) / 1000), burst - had]); // (all of them, after the few)
    for (const [at, to, how] of cuts ?? []) if (t - start === at) { if (how) how(m); else m.bitrate._cut(t, to, 'packets queueing 90 ms'); }
    if ((t - start) % 1000 === 999) {
      const lost = loss(t - start, m);
      if (lost) { m.bitrate._set(low); m.bitrate.lastDecrease = t; }
      going = m.bitrate.target * busy; burst = 0;
      // (`packets`: so few go out in a second, and the browser's own report says none is missing.)
      if (packets) video.rtcp({ type: RtcpRrPacket.type, reports: [{ ssrc: 1111, highestSequence: seq += packets, packetsLost: 0, fractionLost: 0 }] });
      else m._tryAfresh(lost);
      if (burst) bursts.push([Math.round((t - start) / 1000), burst]);
    }
    if (!targets.length || targets.at(-1)[1] !== m.bitrate.target) targets.push([t - start, m.bitrate.target]);
  }
  m.stop();
  return { target: m.bitrate.target, targets, bursts, rests, sizes, ceiling: m.bitrate.ceiling, shown: m.shown.map(x => x.kbps), judging: m.firsts?.at > -Infinity };
}

test('the few packets after a cut on a slow link: an echo a few ms early does not make it a faster one', () => {
  // (The round trip taken for an empty one is 40 ms. The echo ahead of the few takes that, the one behind them 7 less.)
  const r = afterWeakSpell({ rate: 1500, before: 1200, secs: 8, hold: n => (n && n % 2 === 0 ? -7 : 0), cuts: [[100, 0, m => { m.bitrate._set(1300); }], [2500, 700]] });
  assert.ok(r.shown.length && Math.max(...r.shown) <= 1500 && Math.max(...r.shown) > 900, `read as ${r.shown}`);
});

test('a weak spell that is over: the speed is back in seconds, and the size with it', () => {
  const r = afterWeakSpell({ rate: 20_000 });
  assert.equal(r.target, 6000);
  assert.ok(r.targets.at(-1)[0] < 8000, `back after ${r.targets.at(-1)[0]} ms: ${JSON.stringify(r.targets)}`);
  assert.ok(r.targets.every((x, i) => !i || x[1] <= r.targets[i - 1][1] * 4), 'four times as much at most, then a clean report first');
  assert.ok(r.bursts[0][0] >= 3 && r.bursts.every(b => b[1] <= 25_000), JSON.stringify(r.bursts));
  assert.deepEqual([r.sizes.length, r.sizes[0]?.[1] >= 3000, r.ceiling], [1, true, 0]);
});

test('... also while somebody reads: two small pictures a second are no reason to wait', () => {
  const r = afterWeakSpell({ rate: 20_000, packets: 2, busy: 0.05, secs: 20 });
  assert.equal(r.target, 6000, JSON.stringify(r.targets));
  assert.ok(r.targets.at(-1)[0] < 11_000 && r.sizes.length, `back after ${r.targets.at(-1)[0]} ms`);
  const slow = afterWeakSpell({ rate: 300, low: 250, packets: 2, busy: 0.05, secs: 40 });
  assert.ok(slow.target <= 300 && slow.bursts.length <= 6, JSON.stringify([slow.target, slow.bursts]));
});

test('a link found good is not called slow again by the first pictures it was cleared of', () => {
  // A session of 1 January 2027, at home: read as 5307, found good 245 ms later, and with the next packet asked for again read as 5307 once more.
  let t = 1000;
  const m = new MediaSender({ video: fakeSender(1111), quality: 'sharp', now: () => t, echo: () => {} });
  m.start();
  const full = m.bitrate.target;
  Object.assign(m.firsts, { began: t, rtts: [10], first: 5307, firstLate: 200 });
  t += 400;
  m._firstIsSlow(5307, 200);
  assert.ok(m.bitrate.target < 4500, `${m.bitrate.target}`);
  t += 245;
  m._quicker(12815);
  assert.equal(m.bitrate.target, full);
  t += 62;
  m.totals.videoPackets += 60;
  if (m.firsts) m.firsts.missed = 20;
  m._judgeMissing();
  assert.equal(m.bitrate.target, full);
  m.stop();
});

test('echoes of a new round are never taken for those of the one before', () => {
  let t = 1000;
  const asked = [], m = new MediaSender({ video: fakeSender(1111), quality: 'balanced', now: () => t, echo: n => asked.push(n) });
  m.start();
  for (let i = 0; i < 20; i++) { t += 17; m._measure({ bytes: 12000, sentFrom: t }); }
  const first = asked.filter(n => n < 0).length;
  assert.ok(first > 5 && first <= 14, `${first}`);
  m._firstsOver();
  m.watch.rtts = Array.from({ length: 6 }, () => [t, 40]);
  m.sentKbps = () => 400;
  for (let i = 0; i < 20; i++) { t += 17; m._measure({ bytes: 12000, sentFrom: t }); }
  const all = asked.filter(n => n < 0);
  assert.ok(all.length > first + 5 && all.length <= first + 14 && new Set(all).size === all.length, `${all}`);
  m.stop();
});

test('a session that began in a weak moment and never carried more: tried again once nothing has cut it for a while', () => {
  const weak = [[100, 0, m => { // (from 700: more than half of it still goes, so that is no reason to look)
    Object.assign(m.bitrate, { lastDecrease: m.now(), ceiling: 700, ceilingAt: m.now() });
    m.bitrate._set(600);
  }]];
  const r = afterWeakSpell({ rate: 20_000, before: 700, secs: 30, busy: 0.3, cuts: weak });
  assert.ok(r.bursts.length > 0 && r.bursts[0][0] > 8, `not at once: ${JSON.stringify(r.bursts)}`);
  assert.ok(r.targets.find(x => x[1] >= 3000)?.[0] < 16_000, JSON.stringify(r.targets));
  // Not while a scroll fills it.
  assert.deepEqual(afterWeakSpell({ rate: 20_000, before: 700, secs: 30, busy: 0.9, cuts: weak }).bursts, []);
  // Still that slow: a few packets, less and less often, and it stays about there.
  const slow = afterWeakSpell({ rate: 700, before: 700, secs: 115, busy: 0.3, cuts: weak });
  assert.ok(slow.target <= 800 && slow.bursts.length <= 6, JSON.stringify([slow.target, slow.targets, slow.bursts]));
});

test('a better quality chosen after a cut: the link is tried at once, ahead of its first picture, and again later', () => {
  // `rate`: what the link carries by now; cut to 600 two seconds before Sharp is chosen.
  const sharp = (rate, o = {}) => afterWeakSpell({ rate, before: 700, secs: 30, busy: 0.3, ...o, cuts: [[100, 0, m => {
    Object.assign(m.bitrate, { lastDecrease: m.now(), ceiling: 700, ceilingAt: m.now() });
    m.bitrate._set(600);
  }], [2100, 0, m => m.setQuality('sharp')]] });
  const r = sharp(20_000);
  assert.ok(r.targets.find(x => x[0] > 2100 && x[1] >= 2000)?.[0] < 3500, JSON.stringify(r.targets));
  assert.ok(r.targets.find(x => x[1] >= 5000)?.[0] < 8000, JSON.stringify(r.targets));
  // Still that slow: it stays about there, and is asked less and less.
  const slow = sharp(700, { secs: 115 });
  assert.ok(slow.target <= 800 && slow.bursts.length <= 6, JSON.stringify([slow.target, slow.bursts]));
  // Never cut: nothing to try.
  assert.deepEqual(afterWeakSpell({ rate: 20_000, busy: 0.3, secs: 10, cuts: [[2100, 0, m => m.setQuality('sharp')]] }).bursts, []);
});

test('another quality chosen after a cut whose limit is no longer remembered: no faster than it was going', () => {
  let t = 1_000_000;
  const b = new BitrateController({ preset: QUALITY.balanced, now: () => t });
  t += 1000;
  b._cut(t, 360, 'the first pictures');
  Object.assign(b, { ceiling: 0, ceilingAt: 0 });
  t += 20_000;
  for (const q of ['sharp', 'balanced', 'sharp']) { b.setPreset(QUALITY[q], true); assert.equal(b.target, 360, q); }
  const fast = new BitrateController({ preset: QUALITY.balanced, now: () => t });
  fast.setPreset(QUALITY.sharp, true);
  assert.equal(fast.target, QUALITY.sharp.kbps, 'never cut: all of it');
});

test('held under a limit that two hiccups made look like the link: looked at again after 20 s, and a link that is that slow left alone', () => {
  const twice = [[100, 0, m => {
    const b = m.bitrate, t = m.now();
    Object.assign(b, { ceiling: 1863, ceilingAt: t, lastDecrease: t, ceilingFound: true, cutFrom: 2054, earlyAt: 0 });
    b._set(1621);
    m.afresh.best = 1900; // (what went out before: half of it is under what it is held at, so that alone is no reason to look)
  }]];
  const r = afterWeakSpell({ rate: 3000, before: 1900, secs: 40, busy: 0.3, cuts: twice }), up = r.targets.find(x => x[0] > 1000 && x[1] > 1750);
  assert.ok(up && up[0] > 20_000 && up[0] < 26_000, JSON.stringify(r.targets));
  assert.ok(r.target <= 3000 && r.sizes.length > 0, JSON.stringify([r.target, r.sizes]));
  // Not while a scroll fills it.
  assert.deepEqual(afterWeakSpell({ rate: 3000, before: 1900, secs: 40, busy: 0.9, cuts: twice }).bursts, []);
  // As slow as it looked: a few packets, less and less often, and it stays where it is.
  const slow = afterWeakSpell({ rate: 1863, before: 1900, secs: 115, busy: 0.3, cuts: twice });
  assert.ok(slow.target === 1621 && !slow.rests.length, JSON.stringify([slow.targets, slow.rests]));
  assert.ok(slow.bursts.length > 0 && slow.bursts.length <= 5 && slow.bursts.every(b => b[1] * 8 / 1863 <= 40), JSON.stringify(slow.bursts));
});

test('a poor link remembered from last time, and nothing wrong with it today: found out in the first seconds', () => {
  const r = afterWeakSpell({ rate: 20_000, remembered: 300, busy: 0.4 });
  assert.equal(r.targets[0][1], 255);
  assert.ok(r.targets.find(x => x[1] >= 3000)?.[0] < 3000, JSON.stringify(r.targets));
  assert.ok(r.bursts[0][1] <= 9000, JSON.stringify(r.bursts));
  assert.deepEqual(r.sizes.map(x => x[1]), r.targets.slice(1).map(x => x[1]), 'each step with the size that goes with it, at once');
  assert.ok(r.sizes.length <= 2, JSON.stringify(r.sizes));
  // As poor as remembered: it stays about there, and is asked less and less.
  const poor = afterWeakSpell({ rate: 300, remembered: 300, busy: 0.4, secs: 60 });
  assert.ok(poor.target <= 300 && poor.bursts.length <= 5, JSON.stringify([poor.targets, poor.bursts]));
  // Busy with the first picture: nothing on top of it.
  assert.deepEqual(afterWeakSpell({ rate: 300, remembered: 300 }).bursts, []);
});

test('busy sharpening its first picture, which came through far faster than remembered: asked again at once, not when it is done', () => {
  const r = afterWeakSpell({ rate: 8000, remembered: 300, proven: 1500, secs: 5 });
  assert.ok(r.targets.find(x => x[1] >= 3000)?.[0] < 3000, JSON.stringify(r.targets));
  // Hardly faster than remembered: that is no reason.
  assert.deepEqual(afterWeakSpell({ rate: 600, remembered: 300, proven: 550, secs: 5 }).bursts, []);
  // Better than remembered, and no better than the picture said: a few packets now and then, and never past it by much.
  const slow = afterWeakSpell({ rate: 1500, remembered: 300, proven: 1100, secs: 60 });
  assert.ok(slow.target <= 1500 && slow.bursts.length <= 6 && slow.bursts.every(b => b[1] * 8 / 1500 <= 80), JSON.stringify([slow.target, slow.bursts]));
});

test('whether a slow link got better is asked with little first: no picture comes much later for it, and a fast one is found out as soon', () => {
  for (const rate of [500, 1000, 2000]) {
    const slow = afterWeakSpell({ rate, remembered: rate, busy: 0.15, secs: 60, hold: n => n * 7919 % 13 });
    assert.ok(slow.target <= rate && slow.bursts.length > 0, `${rate}: ${slow.target}`);
    assert.ok(slow.bursts.every(b => b[1] * 8 / rate <= 80), `${rate} kbit/s: ${JSON.stringify(slow.bursts)}`);
  }
  // Taken for a third slower than it is: still not all of them, which couldn't raise it.
  const near = afterWeakSpell({ rate: 1000, remembered: 800, busy: 0.15, secs: 60 });
  assert.ok(near.bursts.length > 0 && near.bursts.every(b => b[1] * 8 / 1000 <= 80) && !near.rests.length, JSON.stringify([near.bursts, near.rests]));
  // Fast, with echoes up to 35 ms late, as on a mobile network.
  for (let k = 0; k < 20; k++) {
    const r = afterWeakSpell({ rate: 20_000, remembered: 800, busy: 0.3, hold: n => (n * 7919 + k * 977) % 36 });
    assert.ok(r.targets.find(x => x[1] >= 2500)?.[0] < 9000, `${k}: ${JSON.stringify(r.targets)}`);
  }
});

test('... what those few came through at is a floor for cuts that only delay speaks for, and a link found fast is judged no more', () => {
  const slow = afterWeakSpell({ rate: 1000, remembered: 1000, busy: 0.15, secs: 4, firsts: true });
  assert.ok(slow.shown.length && slow.shown.every(k => k > 700 && k <= 1000), JSON.stringify(slow.shown));
  assert.equal(slow.judging, true, 'nothing found out: the first pictures still say');
  const fast = afterWeakSpell({ rate: 20_000, remembered: 800, busy: 0.3, secs: 3, firsts: true });
  assert.ok(fast.target > 2500 && !fast.judging, JSON.stringify(fast));
});

test('a fast link its first pictures made look slow, and only small ones since: found out in seconds, a slow one left alone', () => {
  const r = afterWeakSpell({ rate: 20_000, read: 2465, busy: 0.9 });
  assert.ok(r.target === 6000 && r.targets.at(-1)[0] < 6000 && r.ceiling === 0, JSON.stringify(r.targets));
  assert.equal(r.bursts.length, 1);
  for (const rate of [2465, 1000, 500]) {
    const slow = afterWeakSpell({ rate, read: rate, busy: 0.9, secs: 60 });
    assert.equal(slow.targets.length, 1, `${rate} kbit/s: ${JSON.stringify(slow.targets)}`);
    assert.ok(slow.bursts.length <= 4 && slow.bursts.every(b => b[1] * 8 / rate <= 250), `${rate} kbit/s: ${JSON.stringify(slow.bursts)}`);
  }
});

test('a cut that only delay spoke for is checked at the next report, and taken back if the link carries more', () => {
  const at = (r, ms) => r.targets.findLast(x => x[0] <= ms)[1];
  const r = afterWeakSpell({ rate: 20_000, cuts: [[500, 2000], [3500, 1000], [14_500, 2000]] });
  assert.deepEqual([at(r, 600), at(r, 1200)], [2000, 6000], JSON.stringify(r.targets));
  assert.equal(at(r, 3600), 6000, 'and for ten seconds no such cut goes below what came through');
  assert.deepEqual([at(r, 14_600), at(r, 15_200)], [2000, 6000], 'later it is checked again');
  assert.equal(r.bursts.length, 2);
  // The link did run out: checked once, and it stays.
  const full = afterWeakSpell({ rate: 2200, cuts: [[500, 1850]], secs: 3 });
  assert.deepEqual([at(full, 1500), full.bursts.length, full.bursts[0][1] * 8 / 2200 < 250], [1850, 1, true], JSON.stringify([full.targets, full.bursts]));
  // On a slow link with a few packets first: all of them would take a fifth of a second of it.
  const slow = afterWeakSpell({ rate: 1000, cuts: [[500, 850]], secs: 3 });
  assert.deepEqual([slow.bursts.length, slow.bursts[0][1] * 8 / 1000 < 80, slow.rests], [1, true, []], JSON.stringify([slow.targets, slow.bursts]));
  // A fall that was measured, or one with packets lost, is not held up by it.
  const fell = afterWeakSpell({ rate: 20_000, secs: 5, cuts: [[500, 2000], [3500, 0, m => { m.shown = []; m.bitrate.noteDip(900, 400); }]] });
  assert.equal(at(fell, 4500), 765, JSON.stringify(fell.targets));
  const lost = afterWeakSpell({ rate: 20_000, secs: 4, cuts: [[500, 2000], [3100, 0, m => m.bitrate._cut(m.now(), 1500, '40% lost', 0.4)]] });
  assert.equal(at(lost, 3200), 1500, JSON.stringify(lost.targets));
});

test('a weak spell over, on a link of 3 Mbit/s: up to about that, and not past it', () => {
  const r = afterWeakSpell({ rate: 3000 });
  assert.ok(r.target > 1500 && r.target < 3000 && r.ceiling > 2500 && r.ceiling < 3300, JSON.stringify([r.target, r.ceiling]));
  // The echo ahead of a burst lost, and sent again 200 ms later: it comes back with the one behind.
  const late = afterWeakSpell({ rate: 3000, hold: n => (n % 2 ? 200 : 0) });
  assert.ok(late.targets.every(x => x[1] < 3000), JSON.stringify(late.targets));
});

test('a link that stays weak is asked less and less, never for more than it takes a quarter of a second for', () => {
  const r = afterWeakSpell({ rate: 500, low: 450, secs: 120 });
  assert.deepEqual([r.target, r.sizes], [450, []]);
  assert.ok(r.bursts.length <= 6 && r.bursts.every(b => b[1] * 8 / 500 < 260), JSON.stringify(r.bursts));
  const cut = afterWeakSpell({ rate: 20_000, secs: 120, loss: (ms, m) => (m.bitrate.target > 1000 ? 0.4 : 0) });
  assert.ok(cut.targets.filter(x => x[1] > 1000).length <= 6, `one that says more than it carries: ${JSON.stringify(cut.targets)}`);
});

test('no try: a target that is not far below, nothing ever cut, a page that does not answer', () => {
  assert.deepEqual(afterWeakSpell({ rate: 20_000, low: 3500 }).bursts, []);
  const mute = afterWeakSpell({ rate: 20_000, answers: false });
  assert.equal(mute.target, 120);
  assert.deepEqual(afterWeakSpell({ rate: 20_000, before: 200 }).bursts, [], 'one that never carried more, and is in use');
});

test('a new path: losses on the old one, and its shorter round trip, bring no cut', () => {
  let t = 1000;
  const video = fakeSender(1111), told = [], m = new MediaSender({ video, quality: 'balanced', now: () => t, onBitrate: k => told.push(k), echo: () => {} });
  const rr = (highestSequence, packetsLost, rtt) => { video.rtt = rtt; video.rtcp({ type: RtcpRrPacket.type, reports: [{ ssrc: 1111, highestSequence, packetsLost, fractionLost: 200 }] }); };
  m.start();
  const start = m.bitrate.target;
  for (let i = 0; i < 5; i++) { t += 1000; m.vseq = 1000 + 100 * i; rr(m.vseq, 0, 0.01); }
  m.vseq = 2000;
  t += 1000;
  rr(1800, 330, 0.01);
  assert.ok(m.bitrate.target < start, 'the old one was dying');
  m.startAgain('new path');
  assert.deepEqual([m.bitrate.target, told.at(-1), m.waitingForKeyframe], [start, start, true]);
  for (let i = 1; i <= 6; i++) { t += 1000; m.vseq += 100; rr(m.vseq - 5, 520, 0.08); }
  assert.ok(m.bitrate.target >= start, `${m.bitrate.target}: ${m.bitrate.why}`);
  m.stop();
});

test('the first picture of a session tells how fast the link is before the rest of it goes: nothing lost on a slow one', () => {
  for (const rate of [1000, 1500, 3000, 6000]) {
    const r = sessionStart({ rate });
    assert.equal(r.lost, 0, `${rate}`);
    assert.ok(r.there[0].key && r.there[0].at < 120_000 * 8 / rate * 1.25 + 150, `${rate}: there after ${r.there[0].at} ms`);
    if (rate < 6000) assert.ok(r.target > rate * 0.7 && r.target < rate * 0.85, `${rate}: ${r.target}`);
    assert.equal(r.opening, null);
  }
  const far = sessionStart({ rate: 100_000, rtt: 160 });
  assert.ok(far.there[0].at < 80 + 64 + 160 + 60, `far away and fast, a round trip later: ${far.there[0].at}`);
  assert.equal(far.target, 6000);
  assert.deepEqual(far.rates, [], 'and the encoder is told nothing');
  // A phone's page, busy starting up as the first answer is due: no slow link.
  const phone = sessionStart({ rate: 100_000, rtt: 12, busy: ms => (ms > 10 && ms < 40 ? 70 : 0) });
  assert.equal(phone.target, 6000);
  assert.equal(phone.rates.at(-1)[1], 6000, 'the encoder is told what it was again');
  assert.ok(phone.there[0].at < 260, `${phone.there[0].at}`);
  // A page that never answers: on after a while, as before.
  const mute = sessionStart({ rate: 100_000, answers: false });
  assert.ok(mute.there[0].at < 2000 && mute.target === 6000 && mute.opening === null && !mute.waiting, JSON.stringify(mute.there[0]));
});

test('a smaller picture takes the place of the first one, still on its way over a slow link', () => {
  for (const rate of [1000, 1500]) {
    const was = sessionStart({ rate }), now = sessionStart({ rate, smaller: 45 });
    assert.ok(now.there[0].key && now.there[0].at < was.there[0].at - 50, `${rate}: ${was.there[0].at} -> ${now.there[0].at}`);
    assert.equal(now.lost, 0);
    assert.equal(now.opening, null, 'and the start is over');
  }
  assert.deepEqual(sessionStart({ rate: 100_000 }).said, []);
  // A phone's page busy for the first answer only: the size goes back with the second.
  const phone = sessionStart({ rate: 100_000, rtt: 12, busy: ms => (ms > 10 && ms < 40 ? 70 : 0), smaller: 45 });
  assert.ok(phone.said[0] < 6000 && phone.said.at(-1) === 6000, `${phone.said}`);
  assert.equal(phone.opening, null);
  const g = new ResolutionGovernor();
  assert.equal(g.fitNow(768, 1920), 960);
  assert.equal(g.fitNow(800, 1920), undefined, 'once');
  assert.equal(g.fitNow(950, 1920), undefined, 'hardly more');
  assert.equal(g.fitNow(6000, 1920), null, 'fast after all');
  assert.equal(new ResolutionGovernor().fitNow(3400, 1920), undefined, '4 Mbit/s carries 1920');
  assert.equal(new ResolutionGovernor().fitNow(1450, 1280), undefined, 'what the viewer wants already fits');
});

test('all of the picture moving gets a size the link carries that at, at once, and never a larger one', () => {
  const g = new ResolutionGovernor();
  assert.equal(g.filmNow(1700, 1920), 640);
  assert.equal(g.filmNow(2700, 1920), undefined, 'only down');
  // The link says it has room for a text page at the next size (900 kbit/s at 960): not for this, so it stays.
  for (let i = 0; i < 20; i++) assert.equal(g.update(1700, 1920, { fps: 25, kbps: 1300 }), undefined, `reading ${i}`);
  // Calm for a while: back up as usual.
  let to; for (let i = 0; i < 20 && to === undefined; i++) to = g.update(1700, 1920, { fps: 3, kbps: 100 });
  assert.ok(to > 640, `${to}`);
  assert.equal(new ResolutionGovernor().filmNow(2400, 1920), 960);
  assert.equal(new ResolutionGovernor().filmNow(6000, 1920), undefined, 'room for all of it');
  assert.equal(new ResolutionGovernor().filmNow(500, 640), undefined, 'nothing smaller');
});

test('a slow link found by the first picture gets fewer pictures and a smaller one at once, each told once', async () => {
  const { Session } = await import('../src/session.mjs');
  const { FpsGovernor } = await import('../src/media.mjs');
  const make = (wanted, holds = false) => {
    const told = [], s = { guest: false, wantedEdge: () => wanted, _holdsSize: () => holds, governor: new ResolutionGovernor(), fpsGovernor: new FpsGovernor({ min: 30, max: 60 }),
      hub: { captureChanged: (_, k) => told.push(['capture', s.captureEdge(), s.fpsGovernor.fps, k]), fpsChanged: (_, k) => told.push(['fps', s.fpsGovernor.fps, k]) } };
    for (const n of ['captureEdge', '_fitLink']) s[n] = Session.prototype[n];
    s.fpsGovernor.fps = 60;
    return { s, told };
  };
  const slow = make(1920);
  slow.s._fitLink(768, false); slow.s._fitLink(790);
  assert.deepEqual(slow.told, [['capture', 960, 30, 768]], 'at the rate read, not the one before');
  const middling = make(1920);
  middling.s._fitLink(2700, false); middling.s._fitLink(3400);
  assert.deepEqual(middling.told, [['fps', 30, 2700]], '4 Mbit/s: the size stays, and no whole picture for the rate');
  const sharp = make(1920, true);
  sharp.s._fitLink(768);
  assert.deepEqual(sharp.told, [['fps', 30, 768]], 'Sharp holds its size');
  slow.s._fitLink(6000);
  assert.deepEqual(slow.told.at(-1), ['capture', 1920, 30, 6000], 'fast after all');
});

test('the next whole picture on a slow link goes no faster than that link, and still shows when it was none', () => {
  for (const rate of [1000, 1500, 3000]) {
    const r = sessionStart({ rate, pageAt: 1400 });
    assert.equal(r.lost, 0, `${rate}`);
    assert.ok(r.target < rate, `${rate}: ${r.target}`);
  }
  // A phone's page so busy at the start that both answers were late.
  const busy = ms => (ms > 10 && ms < 220 ? 90 : 0), rtt = 12;
  const taken = sessionStart({ rate: 100_000, rtt, busy }), shown = sessionStart({ rate: 100_000, rtt, busy, pageAt: 1400 });
  assert.ok(taken.target < 4000, `taken for a slow one: ${taken.target}`);
  assert.ok(shown.target > taken.target * 1.25, `${taken.target} -> ${shown.target}`);
});

test('a still page sharpened on a slow link goes no faster than that link either, and still shows when it was none', () => {
  for (const [rate, kb] of [[1500, 20], [1500, 30], [2000, 28], [3000, 40]]) {
    const r = sessionStart({ rate, sharpens: kb, queue: 150 });
    assert.ok(r.target < rate, `${rate}: ${r.target}`);
    assert.equal(r.lost, sessionStart({ rate, queue: 150 }).lost, `${rate} kbit/s, ${kb} KB each`); // (what the first picture loses, no more)
  }
  // Only right after the reading: a scroll some seconds later goes as ever, and its queue is the link's, where it is seen.
  assert.ok(sessionStart({ rate: 1500, sharpens: 20 }).pace < 1.3);
  assert.ok(sessionStart({ rate: 1500, sharpens: 20, sharpenAt: 6000 }).pace > 2);
  const busy = ms => (ms > 10 && ms < 220 ? 90 : 0), fast = { rate: 100_000, rtt: 12, busy };
  const taken = sessionStart(fast), shown = sessionStart({ ...fast, sharpens: 40 });
  assert.ok(taken.target < 4000 && shown.target > taken.target * 1.25, `${taken.target} -> ${shown.target}`);
});

test('what piled up behind a full picture waits until that is there and the decoder is ready, then goes one by one', () => {
  for (const rate of [1000, 1500, 3000]) {
    const r = sessionStart({ rate }), key = r.there[0].at, after = r.there.slice(1);
    assert.ok(after[0].at >= key + 60, `${rate}: ${after[0].at - key} ms after it`);
    for (let i = 4; i < after.length; i++) assert.ok(after[i].at - after[i - 4].at >= 8, `${rate}: five within ${after[i].at - after[i - 4].at} ms`);
    assert.deepEqual(r.overflows, [], 'the wait is not the link falling behind');
    assert.ok(r.waiting <= 1, `caught up: ${r.waiting}`);
  }
  const mute = sessionStart({ rate: 100_000, answers: false }); // (no echo: they go after a while all the same)
  assert.ok(mute.there.length > 100, `${mute.there.length}`);
});

// Pages of `kb` kB every 1.5 s at 6 Mbit/s over a pretend link of `rate` kbit/s with `rtt` ms there and back, its clock
// made up. How long each took from its first packet until all of it was there, and the pace at the end over the bitrate.
// `first`: a session's start, the first of them the picture it starts with, small ones between them, and its first echo
// 45 ms late, as on real Windows.
function pages({ rate, rtt = 4, kb = 300, n = 8, slowAt = Infinity, swift = true, first = false }) {
  let t = 1000, free = 0;
  const backs = [], took = [];
  const m = new MediaSender({ video: fakeSender(1111), quality: 'balanced', now: () => t, echo: k => { if (k > 0 || first) backs.push({ k, at: Math.max(free, t) + rtt + (k ? 0 : 45) }); } });
  if (first) m.start();
  m.enabled = true;
  m.bitrate.rtts = [[t, rtt / 1000]];
  if (!swift) m.pacer.swiftKbps = () => 0;
  m.pacer.send = (p, f) => { f.sentFrom ??= t; free = Math.max(free, t) + p.payload.length * 8 / (t > slowAt ? 8000 : rate); f.there = free + rtt / 2 - f.sentFrom; };
  const sent = m.pacer.onSent;
  m.pacer.onSent = f => { if (f.bytes === kb * 1000) took.push(Math.round(f.there)); sent(f); };
  m.pacer.now = () => t;
  m.pacer.last = t;
  const every = globalThis.setInterval;
  globalThis.setInterval = () => 1; // (the ticks come from the loop below)
  try {
    for (let ms = 0; ms < n * 1500; ms++) {
      t = 1000 + ms;
      if (ms % 1500 === 0) m.pacer.push({ packets: Array.from({ length: kb }, () => ({ payload: Buffer.alloc(1000) })), bytes: kb * 1000, keyframe: false });
      else if (first && ms % 100 === 0) m.pacer.push({ packets: Array.from({ length: 6 }, () => ({ payload: Buffer.alloc(1000) })), bytes: 6000, keyframe: false });
      if (ms % 5 === 0) m.pacer._tick();
      for (const b of backs.filter(b => b.at <= t)) { backs.splice(backs.indexOf(b), 1); m.noteEcho(b.k); }
    }
  } finally { globalThis.setInterval = every; }
  const whole = { bytes: kb * 1000 };
  const pace = m.pacer._bytesPerMs(whole) * 8 / m.bitrate.target, usual = m.pacer._bytesPerMs({ bytes: 60_000 }) * 8 / m.bitrate.target;
  m.bitrate.lastDecrease = t;
  const afterCut = m.pacer._bytesPerMs(whole) * 8 / m.bitrate.target;
  m.pacer.timer = null;
  m.stop();
  return { took, pace, usual, afterCut };
}

test('a whole new picture goes faster where the last came through without queueing, and no faster where it did not', () => {
  const fast = pages({ rate: 100_000 }), was = pages({ rate: 100_000, swift: false });
  assert.equal(was.pace, 2.5);
  assert.equal(fast.pace, 5, 'twice as fast');
  assert.equal(fast.usual, 2.5, 'one of many when the whole screen moves: as before');
  assert.ok(fast.took.at(-1) < was.took.at(-1) * 0.6, `${was.took} -> ${fast.took}`);
  assert.equal(fast.afterCut, 2.5, 'a link that ran out: as before');
  for (const link of [{ rate: 4000 }, { rate: 8000 }, { rate: 12_000 }, { rate: 20_000 }, { rate: 25_000, rtt: 40 }]) {
    const a = pages(link), b = pages({ ...link, swift: false });
    assert.equal(a.pace, 2.5, `${JSON.stringify(link)}: ${a.pace}`);
    a.took.forEach((x, i) => assert.ok(x <= b.took[i] + 5, `${JSON.stringify(link)}: never later (${b.took} -> ${a.took})`));
  }
  assert.equal(pages({ rate: 100_000, slowAt: 8000 }).pace, 2.5, 'a link that gets slower: back at the first that comes late');
});

test('the picture a session starts with tells it too: the first page after it goes faster already', () => {
  for (const rtt of [4, 60]) {
    const link = { rate: 100_000, rtt, first: true, n: 3 }, now = pages(link), was = pages({ ...link, swift: false });
    assert.equal(now.took[0], was.took[0]);
    assert.ok(now.took[1] < was.took[1] * 0.75, `${rtt} ms: ${was.took} -> ${now.took}`);
  }
  for (const slow of [{ rate: 8000 }, { rate: 11_000 }, { rate: 12_000 }, { rate: 13_500 }, { rate: 11_000, rtt: 60 }, { rate: 13_500, rtt: 60 }]) {
    const link = { ...slow, first: true }; // (before another page: one that comes late would put an end to it)
    assert.equal(pages({ ...link, n: 1 }).pace, 2.5, JSON.stringify(slow));
    assert.deepEqual(pages({ ...link, n: 2 }).took, pages({ ...link, n: 2, swift: false }).took, JSON.stringify(slow));
  }
});

test('a first session on a slow link: what was lost before its first cut is not cut for again, and a fresh picture goes out', async () => {
  let t = 1000;
  const video = fakeSender(1111), keyframes = [];
  const m = new MediaSender({ video, quality: 'balanced', now: () => t, echo: () => {}, onKeyframe: () => keyframes.push(t) });
  m.start();
  const pictures = n => { for (let i = 0; i < n; i++) m._sendVideoPacket({ payload: Buffer.alloc(1000), marker: i % 10 === 9 }, { ts: i }); };
  const seq = () => video.sent.at(-1).header.sequenceNumber;
  const rr = lost => video.rtcp({ type: RtcpRrPacket.type, reports: [{ ssrc: 1111, highestSequence: seq(), packetsLost: lost, fractionLost: 0 }] });
  pictures(60); rr(0);
  m.firsts.out.set(-1, { from: t, bytes: 16000 }); m.firsts.out.set(-2, { from: t + 17, bytes: 16000 });
  t += 20; m.noteEcho(0);
  t += 130; m.noteEcho(-1);
  t += 128; m.noteEcho(-2);
  const target = m.bitrate.target;
  assert.ok(target > 750 && target < 850, `1 Mbit/s: ${target}`);
  assert.equal(m.waitingForKeyframe, true);
  await new Promise(r => setTimeout(r, 400));
  assert.equal(keyframes.length, 2, 'asked for once the buffer has had time to empty');
  pictures(100); t += 250; rr(90);
  t += 400; pictures(60); rr(110);
  assert.equal(m.bitrate.target, target, 'lost before the cut, or before the encoder followed it');
  t += 1000; pictures(60); rr(110);
  assert.equal(m.bitrate.target, target);
  t += 1000; pictures(60); rr(140);
  assert.ok(m.bitrate.target < target, 'lost after it: cut for as ever');
  m.stop();
});

test('... a page of text too: packets asked for again and the first picture\'s late answer, or none, say it', () => {
  // `back`: when the first picture's echo comes (ms, 0: never), then `missing` of 80 packets asked for again at `at`.
  // (`waiting`: that many more sent since, still in the link's buffer.)
  const run = ({ back, missing, at = 480, waiting = 0 }) => {
    let t = 1000;
    const video = fakeSender(1111);
    video.rtpCache = [];
    video.sendRtp = function (p) { this.rtpCache[p.header.sequenceNumber % 128] = p; this.sent.push(p); return Promise.resolve(); };
    const m = new MediaSender({ video, quality: 'balanced', now: () => t, echo: () => {} });
    const send = n => { for (let i = 0; i < n; i++) m._sendVideoPacket({ payload: Buffer.alloc(1150), marker: false }, { ts: 1 }); };
    m.start();
    m.waitingForKeyframe = false;
    send(23); m._measure({ bytes: 26300, sentFrom: 1000 });
    t = 1070; m.noteEcho(0);
    t = 1200; send(57);
    if (back) { t = 1000 + back; m.noteEcho(-1); }
    const lost = video.sent.slice(-missing);
    send(waiting);
    t = 1000 + at;
    video.rtcp({ type: RtcpTransportLayerFeedback.type, feedback: { count: GenericNack.count, mediaSourceSsrc: 1111, lost: lost.map(p => p.header.sequenceNumber) } });
    const r = { read: Math.round(m.bitrate.ceiling), again: m.waitingForKeyframe };
    m.stop();
    return r;
  };
  const late = run({ back: 281, missing: 25 });
  assert.ok(late.read > 900 && late.read < 1100 && late.again, `1 Mbit/s: ${JSON.stringify(late)}`);
  const none = run({ back: 0, missing: 30 });
  assert.ok(none.read > 700 && none.read < 1200 && none.again, `no answer at all: ${JSON.stringify(none)}`);
  const more = run({ back: 0, missing: 30, waiting: 25 });
  assert.equal(more.read, none.read, 'what is still in the buffer has not come through');
  for (const [what, o] of [['a quick answer: Wi-Fi lost them', { back: 90, missing: 30 }], ['late, but next to nothing lost', { back: 281, missing: 5 }], ['too soon to call it silent', { back: 0, missing: 30, at: 200 }]]) {
    assert.deepEqual(run(o), { read: 0, again: false }, what);
  }
});

test('... also when only what has gone out since says that the link is full, the last answer not that late', () => {
  // The same first answers, and `kb` sent by then on a link read as 1.5 Mbit/s: more than its buffer holds, or not.
  const run = kb => {
    let t = 1000;
    const m = new MediaSender({ video: fakeSender(1111), quality: 'balanced', now: () => t, echo: () => {} });
    m.start();
    m.waitingForKeyframe = false;
    m._measure({ bytes: 16000, sentFrom: t }); m._measure({ bytes: 8000, sentFrom: t }); m._measure({ bytes: 8000, sentFrom: t });
    m.sentBytes += kb * 1000;
    t += 20; m.noteEcho(0);
    t += 1; m.noteEcho(-1);
    t += 43; m.noteEcho(-2);
    t += 43; m.noteEcho(-3);
    const r = { cut: m.bitrate.lastDecrease > 0, again: m.waitingForKeyframe };
    m.stop();
    return r;
  };
  assert.deepEqual(run(40), { cut: true, again: false }, 'it all fits: only slower from here');
  assert.deepEqual(run(140), { cut: true, again: true }, '0.6 s of it still waiting: a fresh start');
});

test('a packet asked for again goes twice, 10 ms apart: not on a full link, nor once a whole picture is awaited, within a budget', tm => {
  tm.mock.timers.enable({ apis: ['setTimeout'] });
  let t = 10000;
  const video = fakeSender(1111), resent = [];
  video.rtpCache = [];
  video.sendRtp = function (p) { this.rtpCache[p.header.sequenceNumber % 128] = p; this.sent.push(p); return Promise.resolve(); };
  video.dtlsTransport = { sendRtp(_, header) { resent.push(header.sequenceNumber); return Promise.resolve(); } };
  const m = new MediaSender({ video, quality: 'balanced', now: () => t });
  m.start();
  m.waitingForKeyframe = false;
  const f = { ts: t };
  for (let i = 0; i < 100; i++) m._sendVideoPacket({ payload: Buffer.alloc(1000), marker: false }, f);
  const seqs = video.sent.map(p => p.header.sequenceNumber);
  const after = lost => { resent.length = 0; m._resend(lost); const first = resent.length; tm.mock.timers.tick(10); return [first, resent.length]; };
  assert.deepEqual(after([seqs[90], seqs[91]]), [2, 4]);
  assert.deepEqual(resent, [seqs[90], seqs[91], seqs[90], seqs[91]], 'the same ones');
  assert.equal(m.totals.resent, 2, 'counted once');
  m.bitrate.fullAt = t;
  assert.deepEqual(after([seqs[92]]), [1, 1], 'a link that was just full has no room for it');
  m.bitrate.fullAt = -Infinity;
  resent.length = 0;
  m._resend([seqs[93]]);
  m.waitingForKeyframe = true;
  tm.mock.timers.tick(10);
  assert.equal(resent.length, 1, 'a whole picture is on its way instead');
  m.waitingForKeyframe = false;
  t += 1000;
  m.bitrate.target = 800; // a twentieth of it: five packets a second
  assert.deepEqual(after(seqs.slice(-20)), [20, 25], 'no more than a twentieth of the bitrate');
  m.stop();
});

test('packets a whole picture has replaced are not sent again, nor any while one is awaited', () => {
  let t = 10000;
  const video = fakeSender(1111), resent = [];
  video.rtpCache = [];
  video.sendRtp = function (p) { this.rtpCache[p.header.sequenceNumber % 128] = p; this.sent.push(p); return Promise.resolve(); };
  video.dtlsTransport = { sendRtp(_, header) { resent.push(header.sequenceNumber); return Promise.resolve(); } };
  const m = new MediaSender({ video, quality: 'balanced', now: () => t });
  m.start();
  m.waitingForKeyframe = false;
  const picture = (n, keyframe = false) => { const f = { ts: t, keyframe }; for (let i = 0; i < n; i++) m._sendVideoPacket({ payload: Buffer.alloc(100), marker: i === n - 1 }, f); return video.sent.slice(-n).map(p => p.header.sequenceNumber); };
  const before = picture(5);
  m._resend([before[1]]);
  assert.deepEqual(resent, [before[1]], 'as ever');
  m.waitingForKeyframe = true;
  m._resend([before[2]]);
  assert.deepEqual(resent.slice(1), [], 'one is on its way from the encoder');
  m.waitingForKeyframe = false;
  const whole = picture(4, true), after = picture(3);
  m._resend([before[3], whole[0], whole[2], after[1]]);
  assert.deepEqual(resent.slice(1), [whole[0], whole[2], after[1]], 'its own and what comes after it, not what it replaced');
  m.stop();
});

test('... however long ago that was: a lost packet is sent again after any number of them', () => {
  for (const start of [0, 20000, 60000]) { // (the numbers begin anywhere, and go round)
    let t = 10000;
    const video = fakeSender(1111), resent = [];
    video.rtpCache = [];
    video.sendRtp = function (p) { this.rtpCache[p.header.sequenceNumber % 128] = this.last = p; return Promise.resolve(); };
    video.dtlsTransport = { sendRtp(_, header) { resent.push(header.sequenceNumber); return Promise.resolve(); } };
    const m = new MediaSender({ video, quality: 'balanced', now: () => t });
    m.start();
    m.waitingForKeyframe = false;
    m.vseq = start;
    const payload = Buffer.alloc(100), missed = [];
    for (let i = 0; i < 140000; i++) {
      t += 2;
      m._sendVideoPacket({ payload, marker: true }, { ts: t, keyframe: i === 0 });
      if (i % 1000 !== 999) continue;
      const seq = video.last.header.sequenceNumber, n = resent.length;
      m._resend([seq]);
      if (resent[n] !== seq) missed.push(i + 1);
    }
    m.stop();
    assert.deepEqual(missed, [], `from ${start}: not sent again after so many packets`);
  }
});

// A minute of a busy screen on a link of `link` kbit/s, straight to the viewer, its buffer 250 ms long, read off the first
// pictures as `kbps`: for how long the buffer was full (s), and when the preset's bitrate was reached (s, 0: never).
function minuteAfterReading(kbps, link) {
  let t = 10_000, queue = 0, full = 0, preset = 0;
  const b = new BitrateController({ preset: P.balanced, now: () => t, floor: 120, sentKbps: () => b.target, receivedKbps: () => Math.min(b.target, link) });
  assert.ok(b.noteMeasured(kbps));
  const targets = [];
  for (let i = 1; i <= 600; i++) {
    t += 100;
    queue = Math.max(0, queue + 100 * (b.target / link - 1));
    const lost = queue > 250 ? 1 - link / b.target : 0;
    if (lost) { full += 0.1; queue = 250; }
    if (!preset && b.target >= P.balanced.kbps) preset = i / 10;
    if (i % 10) continue;
    if (lost) b.onRemb(link * 850);
    b.onReport({ fractionLost: lost, rtt: (70 + queue) / 1000 });
    if (b.target !== targets.at(-1)) targets.push(b.target);
  }
  return { full, preset, target: b.target, targets };
}

test('bitrate: once the first pictures\' reading no longer counts, the climb goes past it gently, and the link found there again is held to', () => {
  for (const link of [950, 1430, 1900, 2850]) {
    for (const read of [0.92, 0.97, 1.05]) {
      const r = minuteAfterReading(link * read, link), told = `${link} read as ${Math.round(link * read)}: ${JSON.stringify(r)}`;
      assert.equal(r.full, 0, `its buffer never fills: ${told}`);
      assert.ok(r.target > link * 0.7 && r.target < link, `and the link is used: ${told}`);
    }
  }
  const wrong = minuteAfterReading(1400, 50_000);
  assert.ok(wrong.preset > 0 && wrong.preset < 30, `a hiccup read as a slow link doesn't last: ${JSON.stringify(wrong)}`);
});

test('a first reading of a poor link is climbed past again; one of a better link is held to', () => {
  const after = (start, kbps, link) => {
    let t = 10_000;
    const b = new BitrateController({ preset: QUALITY.balanced, now: () => t, startAt: start, floor: 120,
      sentKbps: () => b.target, deliveredKbps: () => Math.min(b.target, link) });
    assert.ok(b.noteMeasured(kbps));
    assert.equal(b.target, Math.round(kbps * 0.8));
    let queue = 0, worst = 0; // ms
    for (let i = 0; i < 120; i++) {
      t += 500;
      queue = Math.max(0, queue + 500 * (b.target / link - 1));
      b.onReport({ fractionLost: 0, rtt: (40 + queue) / 1000 });
      worst = Math.max(worst, queue);
    }
    return { target: b.target, worst };
  };
  assert.ok(after(330, 291, 600).target > 500, 'the link carries 600');
  const right = after(3000, 2000, 2000);
  assert.ok(right.target <= 2200 && right.worst < 120, `a 2 Mbit/s link is not overrun: ${JSON.stringify(right)}`);
  assert.ok(after(3000, 2000, 5000).target > 3000, 'and one that carries more is found out');
});

test('picture size: pictures too heavy to move at all give way too, though they leave the link part empty', () => {
  // Roost on Windows, 1080p with all of it moving, 3240 kbit/s: what it really sent.
  const g = new ResolutionGovernor();
  assert.equal(g.update(3240, 1920, { kbps: 1922, fps: 3.3 }), undefined, 'one reading says little');
  const cap = g.update(3240, 1920, { kbps: 2226, fps: 1.9 });
  assert.ok(cap < 1920, `${cap}`);
  // Reading, a page turned now and then, or a small thing moving: the size stays.
  for (const sample of [{ kbps: 900, fps: 1.5 }, { kbps: 300, fps: 8 }, { kbps: 1700, fps: 11 }, { kbps: 2600, fps: 25 }]) {
    const still = new ResolutionGovernor();
    for (let i = 0; i < 10; i++) assert.equal(still.update(3240, 1920, sample), undefined, JSON.stringify(sample));
  }
});

test('picture size: straight to a size that moves, and the ones too big for it are not tried again', () => {
  // Real Windows, the whole screen moving on a 4 Mbit/s link: 1600, 1280, 960 and 640 took four seconds each.
  const g = new ResolutionGovernor();
  assert.equal(g.update(1306, 1600, { kbps: 1606, fps: 2 }), undefined, 'one reading says little');
  assert.equal(g.update(1306, 1600, { kbps: 1606, fps: 3 }), 640);
  for (let i = 0; i < 30; i++) assert.equal(g.update(1600, 1600, { kbps: 1500, fps: 20 }), undefined, 'and stays there');
  // The better of the two readings counts, and one size down is enough for one that nearly moves.
  const near = new ResolutionGovernor();
  near.update(3240, 1920, { kbps: 3000, fps: 9 });
  assert.equal(near.update(3240, 1920, { kbps: 3000, fps: 2 }), 1600);
});

test('picture size: smaller where a page scrolled would stand still, with the frame rate as before', () => {
  // (Flicks of real type, before and after: 1.5 Mbit/s frozen 1.4-2.1 s and 0-0.2, 3 Mbit/s 2.2-2.8 s and none, latency.bench.mjs, 30 December 2026.)
  const at = kbps => new ResolutionGovernor().fitNow(kbps, 2560);
  assert.deepEqual([1200, 2000, 2400, 4800].map(at), [960, 1280, 1600, 1920]);
  assert.equal(at(6000), undefined, 'all of it');
  // What 60 frames a second are decided by: 1280 has them from 3 Mbit/s.
  assert.equal(new ResolutionGovernor().need(1280), 900);
});

test('picture size: up once a scroll has stopped, not in the middle of it, and for a film all the same', () => {
  const busy = { kbps: 2000, fps: 30 }, still = { kbps: 20, fps: 30 }, small = () => { const g = new ResolutionGovernor(); g.fitNow(768, 1280); return g; };
  const g = small();
  for (let i = 0; i < 4; i++) assert.equal(g.update(2400, 1280, busy), undefined, 'scrolling');
  assert.equal(g.update(2400, 1280, still), null, 'at the first still reading');
  const film = small();
  let n = 1;
  while (film.update(2400, 1280, busy) === undefined && n < 30) n++;
  assert.equal(n, 8);
});

test('picture size: a size that hardly moves on a full link gives way to the next one down, and comes back', () => {
  const g = new ResolutionGovernor();
  const full = fps => ({ kbps: 1360, fps });
  // 1.5 Mbit/s carries 1280 by the table, but this screen moves 7 times a second there.
  assert.equal(g.update(1500, 1280, full(7)), undefined, 'once is not enough');
  assert.equal(g.update(1500, 1280, full(7)), 960);
  for (let i = 0; i < 20; i++) assert.equal(g.update(1500, 1280, full(15)), undefined, 'and stays there');
  // A little more room is not enough while it is as busy; half as much again is.
  for (let i = 0; i < 20; i++) assert.equal(g.update(2000, 1280, { kbps: 1850, fps: 20 }), undefined);
  let back;
  for (let i = 0; i < 10 && back === undefined; i++) back = g.update(2300, 1280, { kbps: 2100, fps: 25 }); // (busy: UP_BUSY_READINGS)
  assert.equal(back, null);
  // So is a screen that has gone quiet.
  const q = new ResolutionGovernor();
  q.update(1800, 1280, { kbps: 1650, fps: 8 });
  assert.equal(q.update(1800, 1280, { kbps: 1650, fps: 8 }), 960);
  let n = 0;
  while (q.update(1800, 1280, { kbps: 100, fps: 3 }) === undefined && n < 50) n++;
  assert.ok(n >= 9 && n < 15, `after ${n} readings`);
  // Few frames because little moves is not the link, and neither is the smallest size.
  const s = new ResolutionGovernor();
  for (let i = 0; i < 10; i++) assert.equal(s.update(1500, 1280, { kbps: 200, fps: 4 }), undefined);
  const m = new ResolutionGovernor();
  for (let i = 0; i < 10; i++) m.update(300, 1280, { kbps: 290, fps: 5 });
  assert.equal(m.cap, 640);
});

test('60 frames a second: one reading with room on a link that never ran out, four on one that has', () => {
  const g = new FpsGovernor({ min: 30, max: 60, floor: 3000 });
  assert.equal(g.update(3630, 900, true), undefined, 'no room yet');
  assert.equal(g.update(4000, 900, true), 60);
  for (let i = 0; i < 2; i++) g.update(2000, 900, false);
  assert.equal(g.fps, 30);
  for (let i = 0; i < 3; i++) assert.equal(g.update(4000, 900, false), undefined);
  assert.equal(g.update(4000, 900, false), 60);
  let t = 1000;
  const b = new BitrateController({ preset: P.balanced, now: () => t });
  assert.equal(b.unspent, true);
  b.noteMeasured(2000);
  assert.equal(b.unspent, false);
  const h = new BitrateController({ preset: P.balanced, now: () => t });
  h.startFrom(1500);
  assert.equal(h.unspent, false, 'a poor link remembered is no clean one');
});

// Over the relay, a still screen after a cut near the floor: where the link runs out is a guess.
function guessedStill({ busy = false } = {}) {
  const clock = fakeClock();
  let sent = 120;
  const b = new BitrateController({ preset: P.balanced, now: clock.now, startAt: 3000, floor: 120, sentKbps: () => busy ? b.target * 0.9 : sent, deliveredKbps: () => busy ? b.target * 0.9 : sent });
  clock.tick(1500);
  assert.ok(b.noteMeasured(392));
  const run = s => { for (let i = 0; i < s * 2; i++) { clock.tick(500); b.onReport({ fractionLost: 0, rtt: 0.1 }); } };
  return { b, run };
}

test('bitrate: a still screen is no reason to go far past a guess at where the link runs out', () => {
  const still = guessedStill();
  still.run(40);
  assert.ok(still.b.target > 392 && still.b.target <= Math.round(392 * 1.2), `${still.b.target}`);
  assert.equal(still.b.unsure, true);
  const busy = guessedStill({ busy: true });
  busy.run(30);
  assert.ok(busy.b.target > 2000, `a moving screen shows whether it is right, and climbs as before: ${busy.b.target}`);
});

test('bitrate: a picture tried on a still screen settles a guess at where the link runs out', () => {
  const { b, run } = guessedStill();
  run(5);
  const at = b.target;
  assert.equal(b.noteTried(400, 3000), false, 'no faster than guessed');
  assert.equal(b.target, at);
  assert.equal(b.ceiling, 400);
  assert.equal(b.noteTried(1600, 3000), true, 'well over it: it was a hiccup');
  assert.equal(b.target, 1120);
  assert.equal(b.noteTried(20000, 3000), true);
  assert.equal(b.target, 3000, 'no higher than where a session with nothing remembered starts');
  assert.equal(b.unsure, false);
  assert.equal(b.noteTried(20000, 3000), false, 'nothing left to settle');
});

test('over the relay: a limit found on little evidence is tried again soon, then ever less often; a sure one is remembered for two minutes', () => {
  const run = ({ rtt, got }) => {
    const clock = fakeClock();
    let out = 6000;
    const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => out, deliveredKbps: () => out * got });
    b.target = 6000;
    const until = [];
    for (let k = 0; k < 6; k++) {
      for (let i = 0; i < 4; i++) { clock.tick(500); b.onReport({ fractionLost: 0, rtt: 0.05 }); }
      b.target = 6000;
      out = 6000;
      for (let i = 0; i < 3; i++) { clock.tick(500); b.onReport({ fractionLost: 0, rtt }); }
      assert.ok(b.target < 6000, 'cut');
      const t = clock.now();
      while (b._knowsCeiling(clock.now())) clock.tick(500);
      until.push(Math.round((clock.now() - t) / 1000));
    }
    return until;
  };
  const weak = run({ rtt: 0.12, got: 1 }); // 70 ms late, and all of it arriving
  assert.ok(weak[0] <= 10 && weak[1] > weak[0] * 1.5 && weak[2] > weak[1] * 1.5, `${weak}`);
  assert.ok(weak.at(-1) >= 115 && weak.at(-1) <= 120, `no longer than any other: ${weak}`);
  for (const sure of [{ rtt: 0.12, got: 0.6 }, { rtt: 0.25, got: 1 }]) assert.ok(run(sure).every(s => s >= 115), `${JSON.stringify(sure)}: ${run(sure)}`);
});

test('over the relay: a limit found in a dip is tried again soon; one the link always had is remembered as before', () => {
  // host.log, December 2026: 9.4 Mbit/s getting through, 3.4 for a few seconds, and 2.9 for the next two minutes.
  const run = (cap, seconds) => {
    const clock = fakeClock();
    let queue = 0; // ms
    const b = new BitrateController({ preset: P.balanced, now: clock.now, sentKbps: () => b.target, offeredKbps: () => b.target,
      deliveredKbps: () => Math.min(b.target, cap(clock.now() - t0)) });
    const t0 = clock.now(), seen = [];
    b.target = 4000;
    for (let i = 0; i < seconds * 2; i++) {
      clock.tick(500);
      const c = cap(clock.now() - t0);
      queue = Math.max(0, queue + 500 * (b.target / c - 1));
      b.onReport({ fractionLost: 0, rtt: (60 + queue) / 1000 });
      seen.push({ s: (clock.now() - t0) / 1000, target: b.target, queue });
    }
    return { b, seen, at: s => seen.find(x => x.s >= s) };
  };
  const dip = run(ms => (ms > 40000 && ms < 48000 ? 3000 : 9000), 90);
  assert.ok(dip.at(47).target < 3200, `cut for the dip: ${dip.at(47).target}`);
  assert.ok(dip.at(75).target > 6000, `back within half a minute of it, not two: ${dip.at(75).target}`);
  // A link that stays slow: tried ever less often, up to the two minutes.
  const slow = run(ms => (ms > 40000 ? 3000 : 9000), 280);
  const late = slow.seen.filter(x => x.s > 60), full = late.filter((x, i) => x.queue > 60 && !(late[i - 1]?.queue > 60));
  assert.ok(full.length <= 5, `${full.length} times full in 220 s`);
  // Dips that keep coming are waited out longer each time, though the link is itself again between them.
  const often = run(ms => (ms > 30000 && ms % 20000 < 5000 ? 3000 : 9000), 200);
  assert.ok(often.b.dipFor >= 40000, `more careful each time: ${often.b.dipFor}`);
  // Far apart, each is tried again as soon as the first.
  const rare = run(ms => (ms > 30000 && ms % 90000 < 6000 ? 3000 : 9000), 280);
  assert.equal(rare.b.dipFor, 10000);
  // One that never carried more isn't a dip.
  const always = run(() => 4000, 60);
  assert.equal(always.b.dipAt, 0);
  assert.equal(always.b.dipFor, 10000);
});

test('sound goes twice, the same packet 10 ms later: not on a link with little room, nor while it slows down, nor after the end', tm => {
  tm.mock.timers.enable({ apis: ['setTimeout'] });
  const audio = fakeSender(2222), again = [];
  audio.rtpCache = [];
  audio.sendRtp = function (p) { this.rtpCache[p.header.sequenceNumber % 128] = p; this.sent.push(p); return Promise.resolve(); };
  audio.dtlsTransport = { sendRtp: (payload, header) => { again.push([header.sequenceNumber, payload]); return Promise.resolve(); } };
  const m = new MediaSender({ video: fakeSender(1111), audio, quality: 'balanced', now: () => 0 });
  m.start();
  let n = 0;
  const say = () => { m.pushAudio({ ptsUs: 1e6 + 20000 * n, data: Buffer.alloc(80, ++n) }); return audio.sent.at(-1); };
  m.bitrate.target = 3000;
  const p = say();
  tm.mock.timers.tick(9);
  assert.equal(again.length, 0, 'not at once: what loses one packet loses the next');
  tm.mock.timers.tick(1);
  assert.deepEqual(again, [[p.header.sequenceNumber, p.payload]], 'under the same number, so the browser plays it once');
  m.bitrate.target = 500; say(); tm.mock.timers.tick(20);
  assert.equal(again.length, 1, 'little room: once');
  m.bitrate.target = 3000; m.watch.eased = {}; say(); tm.mock.timers.tick(20);
  assert.equal(again.length, 1, 'a link that is slowing down: once');
  m.watch.eased = null; say(); m.stop(); tm.mock.timers.tick(20);
  assert.equal(again.length, 1, 'over');
  assert.equal(audio.sent.length, 4);
});
