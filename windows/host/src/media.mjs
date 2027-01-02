// Sending the PC's video and sound to the one signed-in viewer.
//
// Video frames arrive from the app as H.264 access units with microsecond timestamps. Each frame is cut into RTP
// packets (src/h264.mjs) and handed to a pacer, so a big keyframe leaves over a few milliseconds instead of as one
// burst that would overflow router buffers. A bitrate controller listens to what the browser reports back (packet
// loss in receiver reports, its bandwidth estimate in REMB) and tells the app's encoder to aim higher or lower.
// Audio is small and steady (one Opus packet every 20 ms), so it skips the pacer.
import { plain, shares, spareFor } from './fec.mjs';
import { RtpHeader, RtpPacket, RtcpRrPacket, RtcpSrPacket, RtcpPayloadSpecificFeedback, RtcpTransportLayerFeedback,
  GenericNack } from 'werift';
import { QUALITY, DEFAULT_QUALITY, EDGE_LADDER, EDGE_NEEDS_KBPS } from '../../site/js/shared/proto.js';
import { splitAnnexB, packetizeAccessUnit, NAL } from './h264.mjs';
import { ntpNow } from './rtc.mjs';

export const FLOOR_KBPS = 300;
export const RTP_FLOOR_KBPS = 120; // over WebRTC, where 300 of picture with the sound and headers is more than a 300 kbit/s link carries
// The playout-delay extension's value for "show it now": a minimum and a maximum delay of 0 (12 bits each, in 10 ms
// steps). rtc.mjs negotiates it; on every video packet it keeps the browser from buffering pictures.
export const PLAYOUT_DELAY_URI = 'http://www.webrtc.org/experiments/rtp-hdrext/playout-delay';
// (A maximum of 50 ms instead, which lets Chrome even out a jittery link, was measured too: on a clean one each
// picture was painted 27 ms later, Perch, mac/tests/e2e/latency.bench.mjs. On a remote screen the pointer keeping up matters
// more than the odd skipped frame.)
const PLAYOUT_DELAY_NONE = Buffer.from([0, 0, 0]);
// abs-send-time: when each video packet left, as 6.18 fixed-point seconds (24 bits). The browser's bandwidth
// estimator compares these with when the packets arrived; werift's own are wrong (see rtc.mjs, fixSenderClock), and
// with them the estimate fell on a perfectly good network, taking the picture down with it.
export const ABS_SEND_TIME_URI = 'http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time';
export function absSendTime(ntp = ntpNow()) {
  const v = Number((ntp >> 14n) & 0xffffffn);
  return Buffer.from([v >> 16, (v >> 8) & 0xff, v & 0xff]);
}
export const RTP_MTU = 1200;
// Spare packets (fec.mjs), one for each SPARE_EACH of a picture: a lost one is made up at once, where asking for it again
// takes a round trip with the picture standing still. Only where that is worth their share of the link: a viewer this far
// away (SPARE_FAR_MS), packets lost lately though the link isn't full (its buffer overflowing loses many in a row), and enough
// bitrate to spare some. (20 Mbit/s, 120 ms round trip, 2% lost: 60 pauses over 60 ms in 12 s
// without, 13 in 14 s with them; tests/e2e/latency.bench.mjs, 29 December 2026.)
export const SPARE_EACH = 12;
// Pictures of fewer packets than this: one for two of them. On a weak link (1.5 Mbit/s, 1% lost) a picture is two or three, and
// one for each took a quarter of it: freezes shorter, but twice as many short pauses. One for two, in 15 s: 2.3 s frozen
// before, 1.1 now, 303 pictures seen, 353 now (WebKit, 12 pairs); in Chrome 2.7 and 1.2 s, 22 and 20 pictures a second.
export const SPARE_SMALL = 5;
export const SPARE_FAR_MS = 40;
export const SPARE_FROM_KBPS = 600;
export const SPARE_LOSS = 0.0015;     // of the packets of the last SPARE_OVER seconds, asked for again: they start,
export const SPARE_LOSS_GONE = 1 / 3; // and at less than this share of that they stop
export const SPARE_OVER = 10;
// (From 0.3% and three on, a phone network that loses 0.3% got them after 8 to 10 s or never, and each packet lost before that was a pause of
// 100 to 150 ms: 11 of 11 in WebKit, reading and scrolling, 30 December 2026.)
export const SPARE_LOST = 2;
// Below this bitrate the picture needs the room as much, and they start as they did. (1.5 Mbit/s, WebKit, four pairs each, ms of gaps in a
// session: with 1% lost, from 0.3% and three on 355, from 1% and five on 689; with 0.3% lost 245 and 234.)
export const SPARE_WEAK_KBPS = 2500, SPARE_WEAK_LOSS = 0.003, SPARE_WEAK_LOST = 3;
// (Once on they stay on a link that looks full: the picture has made room for them, and a delay that changes by 60 ms looks
// like that, a third of the time on a 12 Mbit/s link with 5 used. 19 pauses in 14 s with them off then, 13 now; 9 pairs.)
const KEYFRAME_MIN_GAP_MS = 500;
const RECEIPT_WITH_MS = 5, REFUSED_AGAIN_MS = 1000; // (_refused)
const ON_ITS_WAY_MS = 250; // a big picture is still on its way to the viewer for this long after its last packet left
const REMB_FEEDBACK_COUNT = 15;
const U32 = 2 ** 32;
// The very first packet of a session's picture is a small one (SPS and PPS) that says how to read the rest. Chrome throws the next
// one, where the picture itself starts, away for good if it comes first, because the small one was lost or overtaken: that
// picture can't be shown any more, and the browser doesn't ask for the small one, as nothing came before it. The first
// picture took 0.63 s instead of 0.21 (at 40 ms there and back, December 2026). So for the first one only: the small packet goes
// first and once more, the very same, halfway; the one that needs it goes last, each keeping its number. The picture needs
// them all anyway, so nothing takes longer. Later on the browser knows how to read them, whatever is lost.
export function startSafely(packets) {
  const kind = p => p?.payload[0] & 0x1f;
  if (packets.length < 3 || (kind(packets[0]) !== NAL.STAP_A && kind(packets[0]) !== NAL.SPS)) return packets;
  const start = packets.findIndex(p => (kind(p) === NAL.FU_A && p.payload[1] & 0x80) || kind(p) === NAL.IDR);
  if (start !== 1) return packets;
  const placed = packets.map((p, place) => ({ ...p, place }));
  const rest = placed.slice(2);
  rest[rest.length >> 1].setsAgain = true;
  return [placed[0], ...rest, placed[1]];
}

// Packet loss is judged over at least this many packets. Chrome sends a receiver report with every NACK, so a single
// report can cover three packets, and one of them lost would read as 33% loss and cut the bitrate by a sixth.
export const LOSS_MIN_PACKETS = 50;
// ... and over at least this long, plus two round trips, while nothing is queueing. Chrome's running total of lost packets counts a gap the
// moment it sees one, and takes it back when the retransmission arrives a round trip later; judged every 50 packets
// (every 70 ms at 8 Mbit/s), a gap caught before its repair read as loss. 15 of 57 missing, 14 of them back within
// 57 ms, was cut for as 26% lost, and a busy picture on a 12 Mbit/s link with Wi-Fi's 20% bursts was cut for "41-50%
// lost" when what stayed lost was a few percent (tests/e2e/latency.bench.mjs, PERCH_TEST_NETEM, December 2026).
// Over half a second a gap still waiting for its repair is a small part, and the repaired ones cancel out.
export const LOSS_WINDOW_MS = 500;
// Video packets kept to send again when the browser says one went missing, and for how long one is worth sending.
// werift answered from its own last 128 (WERIFT_HISTORY), 180 ms at 8 Mbit/s: on a link losing a fifth of its packets
// in bursts (its retransmissions too), the browser asked again for 800-5,000 packets a second, 95% of them older
// than that and never sent, and each one left its frame, and every frame after it, waiting for a keyframe
// (tests/e2e/latency.bench.mjs, PERCH_TEST_NETEM blinkLoss=0.2, December 2026). All are answered from here.
export const RESEND_HISTORY = 2048;
export const RESEND_MAX_AGE_MS = 1000;
export const RESEND_QUIET_MS = 3000; // ... not within this long of the link being full
export const RESEND_SHARE = 0.05;    // ... and at most this share of the bitrate
export const RECENT_RESEND_SHARE = 0.3; // the last WERIFT_HISTORY packets: at most this share, on a full link too
// Each goes twice, the second RESEND_TWICE_MS later: with 2% lost each way (a phone's network) one in fifty of these was lost
// too, and the picture stood still for another round trip, until the browser had asked again. Not on a link that is or just was
// full, and at most RESEND_SHARE of the bitrate. (The browser drops the one it has.)
const RESEND_TWICE_MS = 10;
// An older one on a link that is or just was full: this often in all, then no more. Never at all, one whose first request was lost
// stood the picture still for 1.2-1.8 s: asked for seven times, refused each time, though only the link's delay had changed
// (each packet traced, 2% lost, 500 packets a second, 29 December 2026).
const RESEND_FULL_TIMES = 2;
const WERIFT_HISTORY = 128;
// Loss as the browser asked for it: the share of packets it said were missing at least once, repaired or not. Its
// reports take a repaired packet back, so on a link too slow for what it was sent, 10-35% of all packets dropped for 16
// seconds read as a few percent, and (full from the first second) its full buffer was the shortest round trip ever seen,
// so as no queue: the bitrate never came down, and the picture stood still for 14 of 25 seconds (tests/e2e/
// latency.bench.mjs, PERCH_TEST_NETEM rate=4000,delay=20,jitter=5, about one run in ten, December 2026). Wi-Fi loses as
// much in a burst, but for a second or so: STEADY_LOSS or more for STEADY_LOSS_MS on end is the link.
export const STEADY_LOSS = 0.08;
export const STEADY_LOSS_MS = 3000;
// How long the bitrate where the link last ran out is remembered (see BitrateController).
export const CEILING_MEMORY_MS = 120000;
// Over the relay, a ceiling found on little evidence (a queue under WEAK_QUEUE_MS with all that was sent arriving: as often the
// link's unevenness) is tried again after this long, then twice as long each time up to the above. Remembered for the two
// minutes at once, it left sessions with no limit on the link at 4 to 5 Mbit/s where others, alike, reached 12
// (tests/e2e/latency.bench.mjs, PERCH_BENCH_RELAY=0,25,40, December 2026).
const WEAK_CEILING_MS = 10000;
const WEAK_QUEUE_MS = 100;
// So is one found in a dip: well under (DIP_UNDER) what this link carried for a while (three reports running) in the last
// BEST_OVER_MS. A link that is always that slow never carried more. A school's Wi-Fi that carried 9 Mbit/s ran at 3.4 for a few
// seconds, and the picture stood at 2.9 Mbit/s and 30 frames a second for the two minutes after, the link clean all the
// while: 58 of 567 minutes over the relay in one Mac's host.log went by so (December 2026).
const DIP_UNDER = 1.5;
const BEST_OVER_MS = 300000;
// Dips closer together than this are how the link is: each is waited out longer than the last, though it recovers between them.
const DIPS_APART_MS = 45000;
const SAME_DIP_MS = 5000; // cuts this close together are one dip's
const PROVEN_SHARE = 0.7; // see noteProven
const MEASURED_SHARE = 0.8; // see noteMeasured
const DRAIN_UNDER = 0.5; // see noteDrain
const ROOM_SHARE = 0.75, ROOM_STEP = 1.5; // see noteRoom
const UNSURE_OVER = 1.2, SURE_OVER = 1.25; // see unsure, noteTried
export const FIRST_MS = 3000;      // a session's first pictures (MediaSender._judgeFirst): sent within this long of its start
const FIRST_ECHOES = 14;    // ... and at most this many
const UNTRIED = 0.6;        // no second has carried this much of the target yet (MediaSender._untried)
const UNTRIED_MS = 2500;    // ... or none within this
const REST_GAPS = 4, QUICK_GAPS = 6; // see _judgeRest
const ANSWERED_MS = 300;    // the encoder follows a new bitrate within this
const FIRST_EMPTY_MS = 200; // what a whole first picture left queueing is through by then (_judgeFirstWhole)
const FIRST_LATE_MS = 30;   // later than the quickest by this much: packets are queueing
const FIRST_MISSED = 10, FIRST_MISSED_SHARE = 0.1, FIRST_SILENT_MS = 400; // see _judgeMissing
const FIRST_FULL_MS = 250;  // more than this sent and not yet through: the link's buffer overflows, or has (_judgeFirst)
export const PROOF_BYTES = 4096; // a picture smaller than this says nothing about the link
// A whole new picture (another page or window: 300 KB at 1080p) sent at 2.5 times the bitrate takes 160 ms to leave at
// 6 Mbit/s, whatever the link carries. On real Windows the longest pause at a page switch was 350-433 ms that way, 250-300
// at 5 times and 217-300 at 10 (real.bench.mjs pages, 24 December 2026). So where one this big has come through with
// nothing queueing behind it, the next goes half as fast again, up to 5 times; one that comes late puts an end to it.
// Only for one that takes longer than SWIFT_MS to leave: when the whole screen moves, every picture is big, and they fill
// the link as it is.
const SWIFT_MS = 40;
const SWIFT_BURST = 5;
const SWIFT_LATE_MS = 12;      // more than an empty round trip after its last packet: it had to queue
const SWIFT_REST_MS = 60_000;  // then not tried again for this long, and twice as long each time
const MEASURE_KBPS = 1600; // paced as for this bitrate at least (Pacer sends 2.5 times as fast), while finding out
// ... with this much, and twice as much each time it came through better than remembered. With the whole first picture (200 KB
// and more at 1080p) a 1.5 Mbit/s link lost 37-61% of the first second at every start, and the picture took 2 to 4.7 s to come
// (real.bench.mjs, 24 December 2026).
const PROBE_BYTES = 24_000;
const AGAIN_EVERY_MS = 2000, JUST_READ_MS = 4000; // see _mayAskAgain
// A session with nothing remembered starts at the preset's bitrate, and its first whole picture left at 2.5 times that: on
// a 3 Mbit/s link a third of its packets were lost, at 1.5 most of them and the echo behind it too, so the first cut came
// a second in, and the first picture after 3-4 s. Now its first PROBE_BYTES go as ever, an echo ahead of them and one
// behind, and the rest (from OPEN_BYTES on) at OPEN_KBPS until that is back: one round trip on a fast link.
// TELL_AT_ONCE: the encoder goes by OPEN_KBPS too meanwhile, or (Roost) only once the first answer says slow. Apple's, not
// told, sharpened the first picture at 6 Mbit/s on a link of 1; Roost's, told, held its pictures back for 0.8 s after the
// first one on a fast link far away.
const OPEN_BYTES = 36_000, OPEN_KBPS = 750, OPEN_MS = 1500, OPEN_AGAIN = 8000, TELL_AT_ONCE = false;
const LEAD_ECHO = 1_000_000; // the echoes ahead of a probe are numbered from here
const PROBE_MS = 240; // ... and at first no more than the link remembered takes in this long (24 kB are 320 ms at 600 kbit/s)
// While going by a poor link remembered, a whole new picture (and what waited behind it) goes at most this much faster: at 2.5 times the
// bitrate, 300 KB on a 3 Mbit/s link overflowed its buffer by itself and lost 37 packets of 250.
const ROOM_OVER = 1.5;
// A probe that took longer than it was sent in, by this much, was held up by the link: that is its speed then, there is no more to
// find out, and the rest goes at just under it. (Tried again at 4 Mbit/s as "better than last time", a 600 kbit/s link
// remembered as 300 lost a quarter of all packets for seconds, and 28 of 63 first pictures weren't there in 5 s.)
const HELD_UP = 0.7;
const HINT_FOR_MS = 10000; // the viewer's hint about its link counts only for a session's first moments
// The viewer's "The connection is slow" note follows `link`, which only changes once the link has looked slow (or
// fine again) for this long: one Wi-Fi hiccup is not a slow connection, and flashing the note for it was misleading.
export const LINK_SLOW_AFTER_MS = 4000;
export const LINK_GOOD_AFTER_MS = 6000;
// Queueing delay: how much longer the round trip takes than the shortest seen lately (RTT_WINDOW_MS). A link that is
// full makes packets wait in a buffer somewhere, so this grows; jitter on Wi-Fi comes and goes instead. Over
// QUEUE_FULL_MS on two reports in a row the link is full and the bitrate comes down; over QUEUE_HINT_MS it is a hint
// that backs up the browser's own estimate (REMB), which otherwise isn't believed on its own (see onRemb).
export const RTT_WINDOW_MS = 20000;
export const QUEUE_FULL_MS = 60;
export const QUEUE_HINT_MS = 25;
// Two echoes in a row this late (noteLate), the second within ECHOES_AGREE_MS: the link is full.
const ECHOES_FULL_MS = 120, ECHOES_AGREE_MS = 1000;
// Over the Worker relay (where the viewer's acks say what got through, so a ceiling is the link's real speed, not a
// passing blip): where this session found the link runs out, stay at HOLD_AT of that for as long as it is remembered
// (CEILING_MEMORY_MS), then climb again to find out whether the link got faster. Near an old ceiling a smaller queue
// (QUEUE_PROBE_MS) is enough to say the link has run out again, and the cut is a gentler one. Climbing 3% a second
// past it and waiting for QUEUE_FULL_MS took a 4 Mbit/s relay link through a 15-second sawtooth (round trip 90 → 190
// ms, then a cut to 3.3 Mbit/s): picture delay 180 ms at p95, 250 worst. Held at 85% it was 101 and 134, at 90% about
// 150 and 230: a frame queues behind the last one as a link gets close to full (tests/e2e/latency.bench.mjs,
// PERCH_BENCH_RELAY=4000,30, December 2026).
export const QUEUE_PROBE_MS = 35;
export const HOLD_AT = 0.87;
const DRAIN_MS = 2000; // a full link's buffer has emptied this long after its last sign,
const FILL_MS = 1500;  // and was filling for up to this long before the first (see _knowsEmpty)
const PROBE_CUT = 0.87;
// Over the relay: the shortest round trip falling by over QUEUE_FULL_MS says there was a queue all along, and it is only
// now emptying: no more is sent until it has stopped falling for this long. Each round trip on the way down is the shortest
// so far, so none showed a queue: a 400 kbit/s link was called clean at 493, 367 and 312 ms, sent 297 -> 452 kbit/s
// meanwhile, and the picture stayed 400 ms late (tests/e2e/latency.bench.mjs, PERCH_BENCH_RELAY=400,40,10, December 2026).
const EMPTYING_MS = 1500;
// Loss above this backs up the browser's estimate too (a few percent comes and goes on any Wi-Fi).
const LOSS_HINT = 0.03;
// How long a hint counts for.
const HINT_MS = 3000;
// While frames are held back, a screen offering less than this share of the target (sent and dropped together) is
// still taken as still, for the first STILL_HOLD_MS of the hold (see _stillScreen).
const STILL_OFFERED = 0.25;
// Less than this much of the target going out is no try of it. (At a quarter, the second after a scroll still counted: a 3 Mbit/s link
// went from 2.9 to 3.3 with 0.9 being sent, and the next scroll began 0.4 s late.)
const LITTLE_SENT = 0.5;
// ... and a second in use says no more: a session's first picture, or the start of a scroll, is one. On a link remembered as 1 Mbit/s
// that second took the target from 850 to 977, or 977 to 1124, the picture stayed as large, and the first scroll came 0.3 to 0.5 s
// late instead of 0.13 (tests/e2e/latency.bench.mjs, PERCH_SYNTHETIC_READING=1, PERCH_BENCH_HINT=1000, 29 December 2026).
const IN_USE_MS = 2000;
const LARGER_ROOM = 0.75; // see makeRoom
const STILL_HOLD_MS = 2000;
// Over the relay: a queue while the encoder offers less than QUIET_OFFERED of the target is cut to QUIET_CUT of the
// target, not to what got through, and nothing is remembered from it: so little was being sent that what arrived says
// nothing about the link. A phone or laptop's Wi-Fi spiking for a moment took the target 3846 -> 1000 -> 300 and, half a
// minute later, 1851 -> 463, the picture down to 640x400 each time: 18 of the 19 cuts to under half in one Mac's
// host.log were on a quiet screen (December 2026). Still queueing QUIET_AGAIN_MS later, it is the link: cut as ever.
const QUIET_OFFERED = 0.6;
const QUIET_CUT = 0.6;
const QUIET_AGAIN_MS = 3000;
// So is a queue after the link stood still (stalled(): nothing acked for STALL_MS with frames out), busy screen or not:
// what got through in a second with a stall in it is no measure of the link. A link that is merely slow keeps acking.
export const STALL_MS = 450;
// But a link far too slow for what is sent looks like that too (a frame takes longer than STALL_MS to cross it), and cut
// softly each time, a 400 kbit/s relay link took 20 s to get there. A link that only stands still now and then carries all
// that is sent in between: the most that got through in any second of the last CARRIES_OVER_MS is close to the most that
// was sent in one. Below CARRIES of it, it is the link, cut for in full. (Except the first time: nothing is known yet.)
const CARRIES_OVER_MS = 10000;
const CARRIES = 0.6;
const EARLY_CEILING_MS = 10000, EARLY_STEP = 1.1, EARLY_OVER = 1.15; // see _knowsCeiling, _pastEarly
const PROVEN_USE = 0.85, PROVEN_BACK_MS = 15000; // see _spared, _takeBack
const GOT_ALL = 0.9; // of what is due, acked: the link kept none of it back (_gotThrough)
// The first time, it shows soon after: what waited behind a stall arrives all at once. Still queueing SOFT_CHECK_MS after a
// soft cut, with data getting through again and far less of it than was sent: the link, cut for then and not at the next
// queue, six seconds of five times too much later.
const SOFT_CHECK_MS = 1000;
// What looked like a queue may be the link's own unevenness (busy Wi-Fi, a phone network). A queue of ours drains once less is
// sent; unevenness stays as it was. So after a cut for a queue, from NOISE_AFTER_MS on, the last NOISE_OVER_MS are looked at:
// clearly less going out than before, all of it arriving, and the round trips at least NOISE_STAYS as late as they were in
// the same time before the cut (a full link's drop to a few ms): then it wasn't us. The cuts are taken back and that much
// delay (up to NOISE_MAX_MS) no longer counts as a queue, until it has been gone for NOISE_GONE_MS. On a link with no limit at all but up to 60 ms of jitter, the target had gone 4392 -> 1215 in 45 s,
// every cut finding the same "queue", the picture at 22 frames a second (latency.bench.mjs, PERCH_BENCH_RELAY=0,20,60,
// December 2026).
// Over WebRTC what arrived is from the browser's reports, one a second. Without this, a phone's session of nine minutes with nothing
// lost was cut six times, to 0.8 Mbit/s and 960 wide (host.log, December 2026).
const NOISE_AFTER_MS = 4000;
const NOISE_OVER_MS = 2500;
const NOISE_STAYS = 0.5;
const NOISE_MIN_MS = 12;
const NOISE_GIVE_UP_MS = 10000;
const NOISE_MAX_MS = 100;
const NOISE_GONE_MS = 10000;
// Before and after the cut, a link both full and uneven looks just like one that is only uneven (traced on both): only
// trying again tells them apart. So the cuts are taken back only as far as what was getting through, and climbed from
// there a tenth a second. If it fills again within NOISE_WRONG_MS it was the link: not tried again for NOISE_REST_MS,
// then four times as long, and so on, as each try costs a full link a moment of delay.
const NOISE_WRONG_MS = 8000;
const NOISE_REST_MS = 15000;
// And without a cut: round trips late in a calm moment, with three readings in a row under this share of what the link lately
// carried (the third most in FLOWS_OVER_MS, so that one burst isn't it) and all of it arriving. Waiting for a cut to tell, a
// phone network whose delay comes and goes was cut for it 2.8 times in three minutes with 30 Mbit/s to spare, as the delay had
// often gone by itself when the cut was judged: 0.7 with this, and steady links just as before (a model, December 2026).
const CALM_SHARE = 0.7;
const FLOWS_OVER_MS = 60000;
const HOLD_NOTE_MS = 10000; // a busy picture held below the preset's bitrate this long is noted in host.log
// An estimate at least this share of what is going out may just be the browser's own back-off echoing our rate.
const REMB_ECHO = 0.75;
// An estimate that fell within this long is news about the link, though it has begun to rise again.
const REMB_FELL_MS = 3000;

const randomU32 = () => Math.floor(Math.random() * U32);
const randomU16 = () => Math.floor(Math.random() * 65536);

// --- bitrate control ---

const SHOWN_FOR_MS = 3000, SHOWN_USE = 0.7; // see _raised
// Round trips this short (seconds) are the home network's.
const NEARBY_RTT = 0.008;

// Starts at the quality preset's bitrate, comes down quickly when the link is full, and creeps back up while it stays
// clean. Reports a new target only when it moved by more than 10%, so the encoder isn't reconfigured for every small
// wobble.
//
// "Full" means packets are being lost (over 10%) or are queueing (the round trip is QUEUE_FULL_MS longer than usual),
// and the cut goes straight to what is getting through, not a fixed step: on a 1.2 Mbit/s link a 5 Mbit/s start used
// to take six seconds of 70% loss and a frozen picture to come down. The browser's own estimate (REMB) is believed
// only alongside a hint of either: on a phone's Wi-Fi its delay-based estimate falls on every burst of jitter, and
// following it down (and then never above it) took a picture on a perfectly good home network from 2.7 Mbit/s to
// 300 kbit/s and 640x400 in twelve seconds (host.log, November 2026).
//
// It remembers the rate at which the link last ran out (the ceiling) for two minutes: below it the target comes back
// quickly, but near it only creeps. The ceiling is what got through when it ran out (sent, less what was lost), so a
// burst sent into a full link doesn't count as the link's speed. Without that it went straight back up into the same wall every few seconds,
// and the picture went sharp, blurry, sharp again with it.
export class BitrateController {
  // sentKbps: what is actually going out right now (measured), or null when unknown. deliveredKbps: what the viewer
  // says it got (the Worker relay's acks), or null: while packets queue, that is the link's speed.
  constructor({ preset = QUALITY[DEFAULT_QUALITY], now = () => Date.now(), onTarget = () => {}, sentKbps = () => null,
    deliveredKbps = () => null, dueKbps = () => null, provenKbps = () => null, provenSince = () => 0, receivedKbps = () => null, startAt = 0,
    onHold = () => {}, holdingBack = () => false, offeredKbps = () => null, stalled = () => false, crawlKbps = () => null, floor = FLOOR_KBPS } = {}) {
    this.now = now;
    this.floor = floor;     // never below this
    // offeredKbps: what the encoder gave to be sent over the last second, frames dropped included (the relay's), or null.
    this.offeredKbps = offeredKbps;
    this.stalled = stalled; // the link stood still for a moment just now (the relay's acks say), then or still
    this.holdSince = 0;     // when frames began being held back (0: they aren't)
    // receivedKbps: what the browser's reports say arrived over WebRTC (packets received times their size), or null.
    // Used as deliveredKbps is for where the link ran out, but not as a measured ceiling to be held under (the relay's).
    this.receivedKbps = receivedKbps;
    this.crawlKbps = crawlKbps; // what a link that has become very slow brings, steadily (MediaSender._crawlKbps), or null
    this.provenSince = provenSince; // ... or since a time, for a while longer; 0: none
    this.earlyAt = NaN;             // when a ceiling was read off the first acks (noteMeasured)
    this.cutFrom = 0;               // where the target was before the cuts of the last PROVEN_BACK_MS
    this.firstTo = 0;               // ... if that was only what a session starts with: what its first pictures made of it
    this.doubtAt = -Infinity;       // the last cut nothing lost spoke for
    this.provenFrom = -Infinity;    // the proof since then hasn't been used for a cut yet (_spared)
    this.provenKbps = provenKbps; // over the relay: how fast a picture just got through, or null
    this.dueKbps = dueKbps; // over the relay: what was sent early enough for deliveredKbps to have it in, or null
    this.holdingBack = holdingBack; // true while frames are being dropped because the link can't keep up
    this.onTarget = onTarget;
    this.onHold = onHold;   // (why) now and then while a busy picture is held below the preset's bitrate
    this.heldNoteAt = -Infinity;
    this.sentKbps = sentKbps;
    this.deliveredKbps = deliveredKbps;
    this.ceiling = 0;       // kbps the link last ran out at, 0 = none known
    this.ceilingAt = -Infinity;
    this.rtt = 0;           // seconds
    this.rtts = [];         // [time, rtt] over the last RTT_WINDOW_MS, for the shortest round trip
    this.queues = [];       // the queueing delay (ms) in the last two round trips
    this.usedFrom = 0;      // since when much of the target has gone out (0: it doesn't)
    this.lates = [];        // [when, how much later than usual (ms)] of the last two echoes: noteLate
    this.hintAt = -Infinity;
    this.evidenceAt = -Infinity; // the last loss or growing queue (what a cut of our own can't cause)
    this.fullAt = -Infinity;     // the last sign the link itself is full: a full queue, or loss with a queue, or heavy loss
    this.fullFrom = -Infinity;   // and the first of that stretch of them (_full)
    this.linkSlow = false;  // what `link` says
    this.rawSlow = false;   // what the numbers say right now, and since when
    this.rawSince = now();
    this.bornAt = now();
    this.startHint = startAt; // kbit/s to start at, at most: the viewer's link as it was last time (startFrom), or
                              // the way of sending's own (WsMediaSender)
    this.ceilingHinted = false; // the ceiling is the viewer's memory of its link, not found in this session
    this.ceilingGuessed = false; // the ceiling is where the browser's estimate (not loss or a queue) cut the target
    this.trying = false;        // climbing into rates this link hasn't carried yet (rampUp)
    this.quietCutAt = -Infinity; // the last queue on a quiet screen (QUIET_OFFERED)
    this.emptyingAt = -Infinity; // when the shortest round trip last fell by a lot (EMPTYING_MS)
    this.carried = [];          // the last CARRIES_OVER_MS: { t, sent, got }
    this.bests = [];            // what got through for a while, over BEST_OVER_MS: { t, got }, only those not since beaten
    this.dipFor = WEAK_CEILING_MS; // how long the last ceiling found in a dip is remembered,
    this.dipAt = 0;             // where it was (kbps; 0: none, or the link has carried well over it since),
    this.dipSeenAt = -Infinity; // and when
    this.softCut = null;        // the last soft cut, until it is known what it was: { t, flowing: reports with data arriving }
    this.noiseMs = 0;           // delay that comes and goes whatever is sent (see NOISE_AFTER_MS)
    this.noiseAt = -Infinity;   // when it was last there
    this.verdictAt = -Infinity; // when that was last decided
    this.noiseRest = -Infinity; // no new verdict before this,
    this.noiseWrong = 0;        // after this many proved wrong
    this.cutTrial = null;       // the first cut for a queue, not yet known to have helped: { t, target, sent, got, late }
    this.flows = []; // what got through at each reading, for longer: see CALM_SHARE
    this.readings = [];         // the last NOISE_OVER_MS: { t, late, sent, got }
    this.askedAgain = 0;        // see noteAskedAgain: the last second's share,
    this.steadySince = null;    // since when it has been STEADY_LOSS or more,
    this.steadyCut = null;      // the last cut for it ({ t, share }),
    this.steadyAnyway = 0;      // and the share that stayed after one (0: none has)
    this.setPreset(preset);
  }

  // A new quality preset. What has been learned about the link carries over: switching to Sharp on a link that just
  // ran out at 4 Mbit/s starts a little below that, not at 10 Mbit/s only to be cut straight back down.
  // `asks`: the link is asked at once whether it carries more (MediaSender.setQuality).
  setPreset(preset, asks = false) {
    const t = this.now();
    const had = this.preset?.kbps ?? 0;
    this.preset = preset;
    let start = this._knowsCeiling(t) ? Math.min(preset.kbps, this.ceiling * 0.85) : preset.kbps;
    // Cut before: no faster than it is now, whatever is remembered of why. A limit read off the first pictures is forgotten after a while in
    // use, and Sharp chosen then took a link of 0.4 Mbit/s from 358 to 10000: 11.8 s with no picture (mini-sharp.sh, 1 January 2027).
    // (`cutBefore`: or that was so at the last change, and it has been well under what was asked for since.)
    this.cutBefore = asks && (this.lastDecrease > 0 || (this.cutBefore && this.target < had * 0.5));
    if (this.cutBefore) start = Math.min(start, this.target);
    // A preset chosen in the first moments (the viewer's own saved choice) still starts no faster than the link was.
    if (this.startHint && t - this.bornAt < HINT_FOR_MS) start = Math.min(start, this.startHint);
    // A cautious start (the relay's 3 Mbit/s) says nothing about the link: above it is climbed as rampUp climbs, a
    // tenth a second until the link first runs out. A quarter at once on a 3 Mbit/s relay link (40 ms each way) backed
    // the relay up three or four seconds in, in most sessions: frames dropped, and the picture stood still until a
    // keyframe. A tenth: no backups in four; 15%: five in four. The price is a slower climb on a fast link: 5.1 Mbit/s
    // eight seconds in on a 20 Mbit/s relay link, against 6.4 to 6.9 (tests/e2e/latency.bench.mjs, December 2026).
    this.trying = this.startHint > 0 && start < preset.kbps && t - this.bornAt < HINT_FOR_MS && !this.ceilingHinted;
    this.target = this._clamp(start);
    this.reported = this.target;
    this.startedAt = t;
    this.lastDecrease = 0;
    this.lastIncrease = t;
    this.loss = 0;          // smoothed fraction lost (0..1)
    this.remb = 0;          // kbps, 0 = none yet
    this.rembAt = 0;
    this.rembRising = false;
    this.rembFellAt = -Infinity;
    this.ceilingFor = CEILING_MEMORY_MS; // how long this ceiling is remembered,
    this.weakFor = WEAK_CEILING_MS;      // and the next one found on little evidence
    this._trackLink(t);
  }

  // Standing just under where the link ran out twice, for `ms` with nothing said against it since.
  heldFor(ms) {
    const t = this.now();
    return this.ceilingFound && !this.ceilingHinted && !this.ceilingGuessed && this._knowsCeiling(t) && t - this.lastDecrease > ms && t - this.ceilingAt > ms
      && this.target >= this.ceiling * HOLD_AT * 0.95;
  }

  // (One read off a session's first acks alone, two of them: a hiccup at sign-in held a 4 Mbit/s link at 1.4 for 105 s
  // (tests/e2e/latency.bench.mjs, December 2026). With the screen moving, a link that is slow soon says so again.)
  _knowsCeiling(t) {
    if (this.ceilingAt === this.earlyAt && !this.ceilingGuessed && t - this.ceilingAt > EARLY_CEILING_MS && !this._appLimited()) return false;
    return this.ceiling > 0 && this._ceilingAge(t) < this.ceilingFor;
  }

  // How long ago the link ran out, less the time since in which little was sent: that says nothing about it. Counted, a link's
  // limit was forgotten by somebody who read for two minutes, and the next scroll went past it as if for the first time.
  // (Not for one held for less, as it may have been a weak moment.)
  _ceilingAge(t) {
    const idle = this.idle?.of === this.ceilingAt && this.ceilingFor >= CEILING_MEMORY_MS ? this.idle.ms : 0;
    return t - this.ceilingAt - idle;
  }

  _littleSent(of = STILL_OFFERED) {
    const sent = this.sentKbps();
    return sent !== null && sent < this.target * of;
  }

  // At each report.
  _noteIdle(t) {
    if (this.idle?.of !== this.ceilingAt) this.idle = { of: this.ceilingAt, at: this.ceilingAt, ms: 0 };
    if (this._littleSent()) this.idle.ms += t - this.idle.at;
    this.idle.at = t;
  }

  // That reading, once it no longer counts: right more often than not, so the climb goes through where it was in small steps,
  // and the link running out there is it found again. At 25% a second every session on a link of 1 to 3 Mbit/s went well past
  // it ten seconds in (834, 1140, 1425 kbit/s for a reading of 925), and the picture stood still for 0.7 to 1.6 s
  // (tests/e2e/latency.bench.mjs, PERCH_BENCH_START=60, 27 December 2026). Not over the relay, whose acks tell in time.
  _pastEarly(t) {
    return !this.ceilingMeasured && this.ceiling > 0 && this.ceilingAt === this.earlyAt && this._ceilingAge(t) < this.ceilingFor && !this._knowsCeiling(t);
  }

  // What this link carried when it last ran out, as the viewer remembers it from its last session (its first 'view'
  // says): start a little below that, as after running out, and go above it only gently. Starting at the preset's
  // 6 Mbit/s on a 3 Mbit/s link lost a quarter of the packets and froze the picture for three seconds before the cuts
  // caught up; climbing back at the usual quick pace ran into the same wall three seconds later (tests/e2e/
  // latency.bench.mjs, PERCH_TEST_NETEM and PERCH_BENCH_HINT, December 2026). On a link that is better today it
  // climbs 15% a second past it (not the 3% of a ceiling found in this session).
  startFrom(kbps) {
    const t = this.now();
    if (!(kbps > 0) || this.lastDecrease || t - this.bornAt >= HINT_FOR_MS) return;
    // A link that carried at least the preset's own starting rate: start there (even where a cautious start was set).
    if (kbps >= this.preset.kbps) {
      if (this.startHint && this.target < this.preset.kbps) { this.why = 'the link as it was last time'; this._set(this.preset.kbps); }
      this.startHint = 0;
      return;
    }
    this.startHint = kbps * 0.85;
    this.notAsPoor = false; // see NOT_AS_POOR
    this.ceiling = kbps;
    this.ceilingAt = t;
    this.ceilingFor = CEILING_MEMORY_MS;
    this.ceilingHinted = true;
    if (this.startHint >= this.target) return;
    this.why = 'the link as it was last time';
    this._set(this.startHint);
  }

  // While going by the viewer's memory of a poor link: pictures have just got through at `kbps` (from their acks over the
  // relay, from an echo behind them over WebRTC: MediaSender._measure), so it is better today. Start from PROVEN_SHARE of that, at most where a session without a memory starts
  // (`cautious`), and climb on as one does. A memory of 300 kbit/s, left by a bad patch of Wi-Fi, took 20 to 32 seconds to
  // climb out of, on a link with nothing wrong, in 7 of 14 sessions that had one (host.log, December 2026).
  noteProven(kbps, cautious) {
    if (!this.ceilingHinted || this.lastDecrease || this.queueMs >= QUEUE_HINT_MS) return;
    const to = Math.min(kbps * PROVEN_SHARE, cautious, this.preset.kbps);
    if (to < this.target * 1.25) return;
    if (kbps >= this.startHint / 0.85 * NOT_AS_POOR) this.notAsPoor = true;
    this.why = `pictures got through at ${Math.round(kbps)}: better than last time`;
    if (to >= Math.min(cautious, this.preset.kbps)) { this.ceiling = 0; this.ceilingHinted = false; }
    else this.ceiling = Math.max(this.ceiling, to / 0.85);
    this._set(to);
    this.lastIncrease = this.now();
    this.trying = true;
  }

  // A session's first pictures came back from the viewer later and later (MediaSender._judgeFirst): the link is full, and
  // `kbps` is what it carries. Start again from a little below that, before its buffer overflows.
  // (Within a tenth of the link's speed at 1, 2 and 4 Mbit/s, so climbed past as a ceiling found is, 3% a second.)
  noteMeasured(kbps) {
    const to = kbps * MEASURED_SHARE;
    // (What carries the target is no slow link: a 4 Mbit/s one was cut to 2.6 for 3.2 getting through of the 3 asked for.)
    if (kbps >= this.target * 0.95 || this.spent || this._clamp(to) >= this.target) return false;
    const t = this.now();
    this.why = `the first pictures got through at ${Math.round(kbps)}`;
    this.cutFrom = this.target;
    this.firstTo = to;
    // (Never 0, which is none known: earlyVerdict was off then, the next picture no test, and a home network back in the same second found out
    // only 3 s later. 13 such spells of 3 s stood still for 2.6 to 5.1 s in all, 16 of the 18 read at 14 to 16 for 1.2 to 1.7: WebKit, 30 December 2026.)
    this.ceiling = Math.max(1, kbps);
    this.ceilingAt = this.earlyAt = this.hintAt = this.lastDecrease = t;
    this.ceilingFor = CEILING_MEMORY_MS;
    this.ceilingHinted = this.ceilingWifi = false;
    // (Down here, as after a cut, climbed past again: 291 read off a 600 kbit/s link held the picture at 233 and 7 frames a
    // second for the whole session.)
    this.ceilingGuessed = kbps < FLOOR_KBPS * 2;
    this._set(to);
    return true;
  }

  // Over the relay: nothing has gone out for a while, for what is still on its way, and that comes in steadily at `kbps`, less than half
  // of the target (WsMediaSender._judgeDrain): what the link carries now. Taken at once and as a guess, so tried again soon.
  noteDrain(kbps) {
    const to = this._clamp(kbps * MEASURED_SHARE);
    if (kbps >= this.target * DRAIN_UNDER || to >= this.target) return false;
    const t = this.now();
    if (t - this.lastDecrease > PROVEN_BACK_MS || this.target > this.cutFrom) { this.cutFrom = this.target; this.firstTo = 0; }
    this.why = `what is on its way gets through at ${Math.round(kbps)}`;
    this.ceiling = Math.max(1, kbps);
    this.ceilingAt = this.hintAt = this.lastDecrease = t;
    this.ceilingFor = CEILING_MEMORY_MS;
    this.ceilingHinted = this.ceilingWifi = false;
    this.ceilingGuessed = true;
    this.softCut = this.cutTrial = null; // (known to be a queue: a cut before it isn't judged any more)
    this._set(to);
    return true;
  }

  // The echoes that came after that reading say the link carries less (MediaSender._judgeRest).
  noteSlower(kbps) {
    if (!this.earlyVerdict || kbps * MEASURED_SHARE >= this.target * 0.9) return false;
    this.why = `... at ${Math.round(kbps)}, going by more of them`;
    this.ceiling = Math.max(1, kbps);
    this.ceilingGuessed = kbps < FLOOR_KBPS * 2;
    this.firstTo = kbps * MEASURED_SHARE;
    this._set(this.firstTo);
    return true;
  }

  // Still going by that reading, and nothing since has said the link ran out (0: a preset was chosen after it).
  get earlyVerdict() { return this.ceiling > 0 && this.ceilingAt === this.earlyAt && (this.lastDecrease === this.earlyAt || !this.lastDecrease); }

  // ... and a picture has got through at `kbps` since (never more than the link carries). A phone's page busy starting its
  // decoder answers later and later too: on the home network an iPhone was read as 2.9 Mbit/s half a second in, and the
  // bitrate took 40 s from 2.3 back to 3.7 (host.log, 24 December 2026). Clearly over the reading: it was that.
  noteQuicker(kbps) {
    if (!this.earlyVerdict || kbps < this.ceiling * SURE_OVER) return false;
    const to = Math.min(kbps * PROVEN_USE, this.cutFrom);
    this.why = `a picture got through at ${kbps < 20000 ? Math.round(kbps) : 'over 20000'}: not the slow link it looked like`;
    if (to >= this.cutFrom) this.ceiling = this.lastDecrease = 0;
    else this.ceiling = kbps;
    if (to > this.target) { this._set(to); this.lastIncrease = this.now(); }
    return true;
  }

  // Well below what this link has carried before (`best`), and packets have just come through at `kbps` (MediaSender._tryAfresh):
  // the weak spell is over, or not. True when that raised the target.
  noteAfresh(kbps, best) {
    const to = Math.min(kbps * PROVEN_SHARE, this.target * AFRESH_STEP, best, this.preset.kbps);
    if (to < this.target * 1.25) return false;
    this.why = `trying again: packets got through at ${kbps < 20000 ? Math.round(kbps) : 'over 20000'}`;
    // (What they say it carries is a limit again, if a lower one than before. Forgotten, a 3 Mbit/s link read as 3.1 was climbed past at
    // a quarter a step, to 5.3, and the picture stood still for 4 s.)
    this.ceiling = kbps * PROVEN_SHARE < Math.min(best, this.preset.kbps) ? kbps : 0;
    this.ceilingAt = this.now();
    this.ceilingFor = CEILING_MEMORY_MS;
    this.ceilingHinted = this.ceilingGuessed = this.ceilingWifi = false;
    this._set(to);
    this.lastIncrease = this.now();
    return true;
  }

  // The link suddenly carries only `kbps`, with `late` ms waiting in it (MediaSender._watchEcho).
  noteDip(kbps, late, measured = true) {
    if (!(kbps < this.target * 0.8)) return false;
    const t = this.now(), before = this.target;
    this._cut(t, kbps * 0.85, `packets queueing ${Math.round(late)} ms, ${Math.round(kbps)} kbit/s getting through`);
    if (this.target >= before) return false;
    // (Cut as on a still screen, which learns nothing: but this was measured. Left at what the last session remembered, it was climbed
    // past at 15% a second, and the next scroll stood still like the first.)
    if (this.ceilingAt !== t) {
      Object.assign(this, { ceiling: Infinity, ceilingAt: t, ceilingFor: CEILING_MEMORY_MS, ceilingHinted: false, ceilingWifi: false, ceilingFound: false, ceilingGuessed: kbps < FLOOR_KBPS * 2 });
    }
    this.ceiling = Math.min(this.ceiling || Infinity, Math.max(kbps, this.floor));
    if (measured) this.doubtAt = -Infinity;
    this._full(t);
    return true;
  }

  // A session that started low with nothing remembered, and its first pictures say the link carries about `kbps`
  // (WsMediaSender._judgeRoom): go on from ROOM_SHARE of that, at most where the preset starts. 0: they
  // don't say, but nothing queues.
  noteRoom(kbps) {
    const to = Math.min(kbps ? kbps * ROOM_SHARE : this.target * ROOM_STEP, this.preset.kbps);
    if (this.lastDecrease || this.ceilingHinted || this.queueMs >= QUEUE_HINT_MS || to < this.target * 1.25) return false;
    this.why = kbps ? `the first pictures got through at ${kbps < 20000 ? Math.round(kbps) : 'over 20000'}` : 'the first pictures got through, trying more';
    this.startHint = to < this.preset.kbps ? to : 0;
    this._set(to);
    this.lastIncrease = this.now();
    return true;
  }

  // Going by a guess at where the link runs out (the relay's acks gave it, near the floor, where a Wi-Fi hiccup looks the
  // same), with too little moving on screen to show whether it is right. Climbed past all the same, a still screen on a
  // 400 kbit/s link was taken for a 1.2 Mbit/s one after 14 s with 120 kbit/s going out, given a larger picture for it, and
  // stood still until the cut (latency.bench.mjs, PERCH_BENCH_RELAY=400, December 2026). So no further than UNSURE_OVER
  // of it until a picture has been tried (WsMediaSender._tryLink).
  get unsure() { return this.guessing && this._appLimited(); }

  get guessing() {
    return this.ceilingGuessed && !this.ceilingHinted && !this.ceilingWifi && this.ceilingMeasured && this._knowsCeiling(this.now());
  }

  // While guessing: a picture got through at `kbps`. Well over the guess: it was a hiccup, go on from there (at most from
  // where a session with nothing remembered starts, `cautious`). Else the guess stands. Returns whether it was one.
  // (Not only while unsure: the picture tried is itself enough going out to look like a moving screen.)
  noteTried(kbps, cautious) {
    if (!this.guessing) return false;
    const t = this.now();
    if (kbps < this.ceiling * SURE_OVER) {
      if (this.unsure) { this.ceiling = Math.max(this.ceiling, kbps); this.ceilingAt = t; this.ceilingFor = CEILING_MEMORY_MS; }
      return false;
    }
    const most = Math.min(cautious, this.preset.kbps), to = Math.min(kbps * PROVEN_SHARE, most);
    this.why = `a picture got through at ${kbps < 20000 ? Math.round(kbps) : 'over 20000'}: not the slow link it looked like`;
    if (to >= most) { this.ceiling = 0; this.ceilingGuessed = false; } else this.ceiling = kbps;
    this.ceilingAt = this.lastIncrease = t;
    this.ceilingFor = CEILING_MEMORY_MS;
    this.trying = true;
    if (to > this.target) this._set(to);
    return true;
  }

  // Twice the frames a second are about to go out (30 to 60): more than this link has been seen to carry. Until it
  // has, no more than a quarter above what goes out now (but at least `keep`, what 60 frames a second need), then up
  // as on any clean link, a quarter a second, so a full link shows as a queue a step at a time. Switching at once took
  // a busy screen from 4.1 to 6.6 Mbit/s on a 5 Mbit/s link: 38% of packets lost and the picture stood still for three
  // seconds (tests/e2e/latency.bench.mjs, PERCH_TEST_NETEM rate=5000,delay=60, December 2026). A quiet screen says
  // nothing either way, and is left alone.
  rampUp(keep = 0) {
    const sent = this.sentKbps();
    if (!(sent > this.target * 0.3)) return;
    const to = Math.max(keep, sent * 1.25);
    if (to >= this.target * 0.9) return;
    this.why = 'more frames a second, trying the link';
    this._set(to);
    this.lastIncrease = this.now();
    this.trying = true;
  }

  // Nothing in this session, nor the viewer's memory of the last, says where the link runs out.
  get unspent() { return !this.lastDecrease && !this.ceiling; }

  // It has been cut, and knows what for. (A cut on a still screen learns nothing about the link: see _cut.) Not once that is forgotten, or
  // climbed past: no scroll was judged by its first pictures for the rest of the session then, on a link slower than it had been.
  get spent() { return !!this.lastDecrease && this._knowsCeiling(this.now()) && this.target <= this.ceiling; }

  // The rate the link last ran out at, while it is remembered (kbit/s), or 0.
  get room() { return this._knowsCeiling(this.now()) ? Math.round(this.ceiling) : 0; }

  // What is known of the link just now, for a new path to begin with (session.mjs, _onControlOpen).
  get known() { return { target: this.target, room: this.room, byMemory: this.ceilingHinted, cut: this.lastDecrease }; }

  // The link ran out: remember where, then cut to `kbps`. Where is what was really going out, unless the screen was
  // quiet (then the trickle says nothing about the link, and all there is to go on is the target).
  // Over the relay: a picture that got through fast shows what the link carries at least. So a queue with such a picture
  // since the last one is the link standing still for a moment (Wi-Fi, a busy computer), which no bitrate prevents: the
  // cut goes no lower than that. In a real dip no more come, and the next reading, half a second later, cuts as ever.
  _spared(t) {
    const proof = this.provenSince(this.provenFrom, true) * PROVEN_USE;
    this.provenFrom = t;
    return proof;
  }

  // ... and one that comes after a cut says the cut went too far.
  _takeBack(t) {
    if (this.lastDecrease === -Infinity || t - this.lastDecrease > PROVEN_BACK_MS) return false;
    const proof = this.provenSince(this.lastDecrease), to = Math.min(this.preset.maxKbps, this.cutFrom, proof * PROVEN_USE);
    if (to <= this.target * 1.1) return false;
    if (this.ceiling && proof > this.ceiling) this.ceiling = Math.min(proof, Math.max(this.cutFrom, this.ceiling));
    // (It left at a crawl: that is what it was sent at, and the link's limit still unknown. Held to it while little went out, a link of 3 Mbit/s
    // stood at 1.1 to 1.3, and its picture 960 wide, for the rest of the half minute.)
    if (this.target < FLOOR_KBPS) this.ceilingGuessed = true;
    this.why = `a picture got through at ${Math.round(proof)}: the cut went too far`;
    this.softCut = this.cutTrial = null;
    this.lastIncrease = t;
    this._set(to);
    return true;
  }

  _cut(t, kbps, why, lost = 0, guessed = false, wifi = false) {
    const spared = lost ? 0 : this._spared(t);
    kbps = Math.max(kbps, spared);
    // A cut that lowers nothing (the target is at the floor already) is no cut: it neither restarts the wait before
    // the next step up nor counts as a hint that the link is full. As one, it was its own evidence: each low estimate
    // from the browser, believed because the last cut was a hint, cut again, and a session on a clean link (no loss,
    // no queue, a 9 ms round trip) stood at the 300 kbit/s floor for six minutes while Chrome's estimate stayed at
    // 115-200 kbit/s (host.log, December 2026).
    if (this._clamp(kbps) >= this.target) return;
    if (!lost) this.doubtAt = t;
    if (t - this.lastDecrease > PROVEN_BACK_MS || this.target > this.cutFrom) { this.cutFrom = this.target; this.firstTo = 0; }
    this.why = why;
    const wasGuessed = this.ceilingGuessed;
    this.ceilingGuessed = guessed;
    this.hintAt = t;
    // (Over WebRTC, what the browser says arrived: the burst sent into a full link and still in its buffer is not what
    // the link carries. Remembered as what was sent, a 4 Mbit/s link's ceiling was 4.4 Mbit/s, held at 87% of that it was
    // still too much, and the climb past it overflowed the buffer every 7-15 s (tests/e2e/latency.bench.mjs,
    // PERCH_TEST_NETEM rate=4000, December 2026).)
    const sent = this.sentKbps(), got = this._gotThrough();
    // A still screen's trickle says nothing about where the link runs out (see _stillScreen): nothing learned.
    if (this._stillScreen()) { this.lastDecrease = t; this._set(kbps); return; }
    const before = (this._knowsCeiling(t) || this._pastEarly(t)) && !this.ceilingHinted && !this.ceilingWifi ? this.ceiling : 0;
    // Wi-Fi losing a burst with the link's ceiling found twice: the target comes down, and what is known about the link
    // stays. Remembered in its place, the burst wiped the ceiling found, and the next time the link filled was a first
    // time again: a sawtooth past it every 7 s, as if never found. (One found only once is let go of as before: kept,
    // the climb back from each burst was the 3% a second past a ceiling, and the bursts won.)
    if (wifi && before > 0 && this.ceilingFound) {
      this.ceilingGuessed = wasGuessed;
      this.lastDecrease = t;
      this._set(kbps);
      return;
    }
    this.ceilingWifi = wifi;
    // (Wi-Fi losing packets says nothing about how much the link carries: what got through is less only by what was
    // lost. Remembered as where the target was, else each burst counted as the link found again 18% lower.)
    this.ceiling = wifi ? this.target : got !== null ? Math.min(Math.max(got, spared), this.target)
      : sent !== null && !this._appLimited() ? Math.min(sent * (1 - lost), this.target) : this.target;
    this.ceilingAt = t;
    this.ceilingHinted = false;
    const weak = this.ceilingMeasured && !wifi && !lost && got !== null && sent !== null && got >= sent * GOT_ALL && this.queueMs < WEAK_QUEUE_MS;
    const dip = this.ceilingMeasured && !wifi && this._bestCarried(t) > this.ceiling * DIP_UNDER;
    if (dip) {
      const since = t - this.dipSeenAt;
      if (!this.dipAt && since > DIPS_APART_MS) this.dipFor = WEAK_CEILING_MS;
      else if (since > SAME_DIP_MS) this.dipFor = Math.min(CEILING_MEMORY_MS, this.dipFor * 2);
      this.dipAt = this.ceiling;
      this.dipSeenAt = t;
    }
    this.ceilingFor = Math.min(weak ? this.weakFor : CEILING_MEMORY_MS, dip ? this.dipFor : CEILING_MEMORY_MS);
    if (weak) this.weakFor = Math.min(CEILING_MEMORY_MS, this.weakFor * 2);
    // The browser's estimate cutting again where the link last ran out in this session is no blip: it is the link.
    // Climbing past it at 15% a second as a guess (see onRemb) put 1.2 Mbit/s more than an 8 Mbit/s link carries into
    // its buffer each step, and the estimate cut it at the same place every four seconds: a busy picture's delay at
    // p95 156-168 ms against a median of 40-51 (tests/e2e/latency.bench.mjs, PERCH_TEST_NETEM rate=8000, December
    // 2026). Found twice, it is climbed past as any ceiling is: back to 85% quickly, then 3% a second.
    // Found again where it was found last (by whatever said so), with the target up there at the time, is where the
    // link is: held below it as over the relay. (A hiccup while held below isn't the link found again: counted as that,
    // each one held the target 13% lower than the last.)
    // (Held there, at HOLD_AT of it, and cut again: still the link, a little lower than measured. What we send is the
    // video alone; the link also carries the packets' headers, the sound and retransmissions, and on a 4 Mbit/s link
    // 87% of the video it carried was still too much. Counted as a hiccup, that cut let go of the hold, and the climb
    // at 15% a second overflowed the buffer every 7-15 s, each time with a keyframe to recover: 3.1 → 3.8 → 4.3 → 5.0
    // Mbit/s and cut to 2.8, over and over (tests/e2e/latency.bench.mjs, PERCH_TEST_NETEM rate=4000, December 2026).
    // Wi-Fi's hiccups, which this used to guard against, are told apart above and never count.)
    this.ceilingFound = !wifi && before > 0 && this.target >= before * HOLD_AT * 0.95 && this.ceiling >= before * 0.75 && this.ceiling <= before * 1.25;
    if (guessed && this.ceilingFound) this.ceilingGuessed = false;
    // Near the floor a queue or a little loss says more about Wi-Fi than about the link, and the 3% a second climb
    // past such a ceiling (HOLD_AT over the relay) is a picture held blurry for minutes on a link that is fine again: a
    // laptop that started at 300 kbit/s (its last session ended in a bad patch), met one Wi-Fi blip there, and took
    // three and a half minutes to reach 3 Mbit/s (host.log, December 2026). Climbed past as a guess is, 15% a second.
    if (this.ceiling < FLOOR_KBPS * 2) this.ceilingGuessed = true;
    this.lastDecrease = t;
    this._set(kbps);
  }

  _clamp(kbps) {
    return Math.round(Math.max(this.floor, Math.min(this.preset.maxKbps, kbps)));
  }

  _set(kbps) {
    this.target = this._clamp(kbps);
    this._trackLink(this.now());
    if (Math.abs(this.target - this.reported) > this.reported * 0.1) {
      this.reported = this.target;
      this.onTarget(this.target);
    }
  }

  // The round-trip time in seconds, whenever there is a new one.
  noteRtt(rtt) {
    if (!Number.isFinite(rtt) || rtt <= 0) return;
    const t = this.now();
    this.rtt = rtt;
    if (this.rtts.length && (this.baseRtt - rtt) * 1000 > QUEUE_FULL_MS) this.emptyingAt = t;
    this.rtts.push([t, rtt]);
    while (this.rtts.length > 1 && t - this.rtts[0][0] > RTT_WINDOW_MS) this.rtts.shift();
    let min = Infinity;
    for (const [, r] of this.rtts) min = Math.min(min, r);
    this.queues.push((rtt - min) * 1000);
    if (this.queues.length > 2) this.queues.shift();
    if (this.queueMs > QUEUE_HINT_MS) {
      this.hintAt = t;
      // A queue still growing (or holding) is the link saying it is full; one shrinking is our last cut draining it.
      const [prev, last] = this.queues.length === 2 ? this.queues : [0, this.queues[0]];
      if (last >= prev - 5) this.evidenceAt = t;
    }
  }

  // An echo behind a picture came back this much later than they usually do, ms. A few a second, where the browser's reports
  // give a round trip each second or two, and two of those have to agree: on a 1 Mbit/s link a scroll's pictures were half a
  // second behind by the time it was cut (tests/e2e/latency.bench.mjs, PERCH_SYNTHETIC_READING=1, 29 December 2026).
  noteLate(ms) {
    const t = this.now();
    this.lates.push([t, ms]);
    if (this.lates.length > 2) this.lates.shift();
    // (At once: a report that says what was lost comes once a second.)
    if (this._piled(t) && t - this.lastDecrease >= 1000 + this.rtt * 1000) this.onReport({ fractionLost: 0, late: ms });
  }

  // The last two echoes agree that pictures wait in the link, and no less than before: how long, ms (0: they don't).
  _piled(t) {
    const [a, b] = this.lates;
    if (!b || t - b[0] > ECHOES_AGREE_MS || b[1] < a[1] - 10 || this._appLimited()) return 0;
    const ms = Math.min(a[1], b[1]) - this.noiseMs;
    return ms > ECHOES_FULL_MS ? ms : 0;
  }

  // The round trip with nothing queued: the shortest lately, in seconds (0 until one is measured).
  get baseRtt() {
    let min = Infinity;
    for (const [, r] of this.rtts) min = Math.min(min, r);
    return Number.isFinite(min) ? min : 0;
  }

  // The queueing delay in ms that the last two round trips agree on (one slow one is jitter, not a queue).
  // Less what this link does anyway (noiseMs).
  get queueMs() { return this.queues.length ? Math.max(0, Math.min(...this.queues) - this.noiseMs) : 0; }

  // What gets through, as a measure of the link. Where all that can have been acked yet has been, the last second's acks say
  // only how little had been sent, and how fast the newest pictures got through says more. A screen that just began to move has sent much and had next to none of it acked, and that little was taken for the link: a
  // relay session was cut 2543 -> 679 -> 310 kbit/s in four seconds for 138 getting through of 2313 sent, at a 91 ms
  // round trip, and took two minutes to climb back (host.log, December 2026).
  // A cut goes to half at most (or `share`), as what says it may be wrong: but straight to what a link that crawls brings.
  _halfOr(share = 0.5) {
    const least = this.target * share, crawl = least > FLOOR_KBPS ? this.crawlKbps() : null;
    return crawl === null ? least : Math.min(least, crawl);
  }

  _gotThrough() {
    const got = this.deliveredKbps();
    if (got === null) return this.receivedKbps();
    const due = this.dueKbps();
    if (due === null || got < due * GOT_ALL) return got;
    const proven = this.provenKbps();
    return proven === null ? got : Math.max(got, proven);
  }

  _recently(k) { return this.readings.reduce((n, r) => n + r[k], 0) / (this.readings.length || 1); }

  // Does the link carry what is sent, when it isn't standing still? See CARRIES_OVER_MS.
  _carries() {
    let sent = 0, got = 0;
    for (const c of this.carried) { sent = Math.max(sent, c.sent); got = Math.max(got, c.got); }
    return got >= sent * CARRIES;
  }

  // The most this link carried for a while lately (kbps), see DIP_UNDER.
  _bestCarried(t) {
    while (this.bests.length && t - this.bests[0].t > BEST_OVER_MS) this.bests.shift();
    return this.bests[0]?.got ?? 0;
  }

  // The least of the last three reports, so that what waited behind a stall, arriving all at once, isn't it.
  _noteCarried(t) {
    if (this.carried.length < 3) return;
    const got = Math.min(...this.carried.slice(-3).map(c => c.got));
    while (this.bests.length && this.bests.at(-1).got <= got) this.bests.pop();
    this.bests.push({ t, got });
    if (this.dipAt && got > this.dipAt * DIP_UNDER) this.dipAt = 0; // it is over
  }

  // After a soft cut: was it the link after all? See SOFT_CHECK_MS.
  _checkSoftCut(t) {
    const soft = this.softCut;
    if (!soft) return;
    const got = this.deliveredKbps() ?? 0;
    soft.flowing = got > 0 ? soft.flowing + 1 : 0;
    if (t - soft.t < SOFT_CHECK_MS || soft.flowing < 2) return;
    this.softCut = null;
    if (this.queueMs <= QUEUE_FULL_MS || this._carries()) return;
    this._full(t);
    const most = Math.max(...this.carried.map(c => c.got)); // (the last second may have a wait in it)
    this._cut(t, Math.min(this.target, most * 0.85), `packets still queueing ${Math.round(this.queueMs)} ms, ${Math.round(most)} kbit/s at most getting through`);
  }

  // After a cut for a queue: did the round trips get shorter? See NOISE_AFTER_MS.
  _judgeNoise(t) {
    const through = this.deliveredKbps() ?? this.receivedKbps();
    if (through === null || !this.rtt) return;
    this.readings.push({ t, late: (this.rtt - this.baseRtt) * 1000, sent: this.sentKbps() ?? 0, got: through });
    while (t - this.readings[0].t > NOISE_OVER_MS) this.readings.shift();
    const late = this._recently('late');
    if (this.noiseMs) {
      if (late > this.noiseMs / 2) this.noiseAt = t;
      else if (t - this.noiseAt > NOISE_GONE_MS) this.noiseMs = 0;
    }
    this._calmNoise(t);
    const trial = this.cutTrial;
    if (!trial || t - trial.t < NOISE_AFTER_MS) return;
    if (late < Math.max(NOISE_MIN_MS, trial.late * NOISE_STAYS) || t - trial.t > NOISE_GIVE_UP_MS) { this.cutTrial = null; return; } // it drained: the link
    // (More arriving than is sent: still draining. Less: the link is full even now.)
    const sent = this._recently('sent'), got = this._recently('got');
    const less = sent <= trial.sent * 0.9 || sent <= trial.target * 0.5;
    // (Frames held back: there is a queue. Little goes out then whatever the link does, and 738 ms of queue on a 400 kbit/s
    // link passed for its usual delay, and where it ran out was forgotten.)
    if (!less || !(sent > 0) || this.stalled() || this.holdingBack() || got < sent * 0.9 || got > sent * 1.1) return;
    this.cutTrial = null;
    this.noiseMs = Math.min(NOISE_MAX_MS, Math.max(this.noiseMs, late));
    this.noiseAt = t;
    this.ceiling = 0;
    this.ceilingAt = this.fullAt = this.quietCutAt = -Infinity;
    // (Where that cut began, not the start's 6000 that the first reading cut from seconds before: with nothing else known now, it is how
    // far reading may take it (_raised). A 2 Mbit/s link went from 1860 to 2251 and more with 70 kbit/s being sent, a larger picture was
    // asked for on that, lost 200 packets and more to the full buffer, and the picture stood still for 4 s: 1 January 2027.)
    this.cutFrom = trial.target;
    this.why = `round trips ${Math.round(late)} ms late whatever is sent: not a queue`;
    this._set(Math.max(this.target, Math.min(trial.target, trial.got)));
    this.trying = true;
    this.lastIncrease = this.verdictAt = t;
  }

  // Late with little going out: not our queue. See CALM_SHARE.
  _calmNoise(t) {
    const three = this.readings.slice(-3), now = three.at(-1);
    this.flows.push({ t, got: now.got });
    while (t - this.flows[0].t > FLOWS_OVER_MS) this.flows.shift();
    const carried = this.flows.map(f => f.got).sort((a, b) => b - a)[2] ?? 0;
    if (three.length < 3 || now.late < NOISE_MIN_MS || this.stalled() || this.holdingBack()) return;
    // (More arriving than is sent: a queue still draining. Less: the link is full even now.)
    if (!three.every(r => r.sent > 0 && r.sent <= carried * CALM_SHARE && r.got >= r.sent * 0.9 && r.got <= r.sent * 1.1)) return;
    this.noiseMs = Math.min(NOISE_MAX_MS, Math.max(this.noiseMs, now.late));
    this.noiseAt = t;
  }

  // The link is full now: since when, too, as one stretch while the signs come less than DRAIN_MS apart.
  _full(t) {
    if (t - this.fullAt > DRAIN_MS) this.fullFrom = t;
    this.fullAt = t;
  }

  // Whether the shortest round trip can be one with nothing queued: one from well before the link filled, or from when
  // it has had time to drain. On a link full from the first second the only ones there are were taken with its buffer
  // full, so nothing seemed to queue: the second loss, a second after the first had found a 4 Mbit/s link's ceiling at
  // 3.6, was put down to Wi-Fi, the ceiling forgotten, and climbed past at 15% a second to 5.0, with a freeze each time
  // (4 of 5 sessions, tests/e2e/latency.bench.mjs, PERCH_TEST_NETEM rate=4000,delay=20,jitter=5, December 2026).
  // (Well before: the one that comes with the first heavy loss, or just ahead of it, was through a full buffer too.)
  _knowsEmpty() { return this.rtts.some(([at]) => at < this.fullFrom - FILL_MS || at > this.fullAt + DRAIN_MS); }

  // A queue that is building (or staying full), not one draining after a cut: a full buffer takes a second or two to
  // empty at the link's speed, and cutting again for every reading on the way down took the picture to 640x360.
  _queueFull(limit = QUEUE_FULL_MS) {
    const [prev, last] = this.queues.length === 2 ? this.queues : [0, this.queues[0] ?? 0];
    return Math.min(prev, last) > limit + this.noiseMs && last >= prev - 10;
  }

  // Near where the link ran out in this session, even once that is no longer remembered (not a ceiling the viewer
  // remembered from last time). Also while climbing into rates this link hasn't carried yet (trying), so the first time it runs out shows sooner.
  _probing() {
    if (!this.ceilingMeasured) return false;
    return this.trying || (this.ceiling > 0 && !this.ceilingHinted && this.target >= this.ceiling * 0.95);
  }

  // The link's speed is measured (the relay's acks), not guessed from loss and the browser's estimate.
  get ceilingMeasured() { return this.deliveredKbps() !== null; }

  _hinted(t) { return t - this.hintAt < HINT_MS; }

  // A queue there since before the shortest round trip known is emptying (see EMPTYING_MS), where the link has shown its limit.
  _emptying(t) { return this.ceilingMeasured && this.ceiling > 0 && t - this.emptyingAt < EMPTYING_MS; }

  // The share of the last second's packets the browser had to ask for again (see STEADY_LOSS). Loss that stays after a
  // cut for it isn't ours (a link that simply loses some, however little it carries): then left alone until it is half
  // as bad again, or gone.
  noteAskedAgain(share) {
    const t = this.now();
    this.askedAgain = share;
    if (share < STEADY_LOSS) {
      this.steadySince = null;
      if (share < STEADY_LOSS / 2) this.steadyAnyway = 0;
      return;
    }
    this.steadySince ??= t - 1000;
    if (t - this.steadySince < STEADY_LOSS_MS || t - this.lastDecrease < STEADY_LOSS_MS || this._appLimited()) return;
    if (this.steadyAnyway && share < this.steadyAnyway * 1.5) return;
    if (this.steadyCut && t - this.steadyCut.t < 3 * STEADY_LOSS_MS && share > this.steadyCut.share * 0.7) {
      this.steadyAnyway = share;
      this.steadyCut = null;
      return;
    }
    this.steadyCut = { t, share };
    this.steadySince = null;
    this.evidenceAt = t;
    this._full(t);
    const sent = this.sentKbps() ?? this.target;
    this._cut(t, Math.max(Math.min(this.target * 0.85, sent * (1 - share) * 0.95), this.target * 0.5),
      `${Math.round(share * 100)}% asked for again, for seconds`, share);
  }

  // Packets are going missing steadily, and it may be us: no time to send more.
  _losingSteadily() { return this.askedAgain >= STEADY_LOSS && !this.steadyAnyway; }

  // Packet loss for our video stream: fractionLost is 0..1 over the last stretch of packets, rtt in seconds (or
  // undefined).
  // `late`: how much later than usual the echoes behind the pictures have come back in the last second, ms (MediaSender._echoesLate).
  onReport({ fractionLost, rtt, late = 0 }) {
    const t = this.now();
    if (!this.holdingBack()) this.holdSince = 0;
    else if (!this.holdSince) this.holdSince = t;
    this.noteRtt(rtt);
    this._judgeNoise(t);
    if (this.ceilingMeasured) {
      this.carried.push({ t, sent: this.sentKbps() ?? 0, got: this.deliveredKbps() ?? 0 });
      while (t - this.carried[0].t > CARRIES_OVER_MS) this.carried.shift();
      this._noteCarried(t);
      this._checkSoftCut(t);
    }
    if (this.ceiling > 0) this._noteIdle(t);
    if (this._littleSent(LITTLE_SENT)) this.usedFrom = 0; else this.usedFrom ||= t;
    this.loss = this.loss * 0.6 + fractionLost * 0.4;
    if (fractionLost > LOSS_HINT) this.hintAt = this.evidenceAt = t;
    const piled = this._piled(t), queueMs = Math.max(this.queueMs, piled);
    if (piled) this.hintAt = this.evidenceAt = t;
    if (piled || this._queueFull() || fractionLost > 0.3 || (fractionLost > LOSS_HINT && this.queueMs >= QUEUE_HINT_MS)) this._full(t);
    this._trackLink(t);
    const probing = this._probing();
    const queued = piled > 0 || (this._queueFull(probing ? QUEUE_PROBE_MS : QUEUE_FULL_MS) && !this._stillScreen());
    if (fractionLost > 0.1 || queued) {
      // At most once per round trip (and a bit), so one burst of loss reported several times over isn't cut for
      // several times over; for a queue, at most once a second (a round trip is only measured about that often).
      if (t - this.lastDecrease < (queued && fractionLost <= 0.1 ? 1000 : 300) + this.rtt * 1000) return;
      if (queued && fractionLost <= 0.1) {
        if (t - this.verdictAt < NOISE_WRONG_MS) { this.noiseRest = t + NOISE_REST_MS * 4 ** this.noiseWrong++; this.noiseMs = 0; this.verdictAt = -Infinity; }
        if (t >= this.noiseRest) {
          this.cutTrial ??= { t, target: this.target, sent: this._recently('sent'), got: this._recently('got'), late: this._recently('late') };
        }
      }
      // Google's congestion control cuts by half the loss rate, or to 85% when packets queue. What really got
      // through (sent, less what was lost) is a better guide still while the screen is busy, and the browser's
      // estimate is believed here, where the link is known to be full. Never below a quarter in one go.
      const easy = probing && fractionLost <= 0.1 ? PROBE_CUT : 0.85;
      let to = fractionLost > 0.1 ? this.target * (1 - 0.5 * fractionLost) : this.target * easy;
      // Loss with no queue at all is Wi-Fi losing packets, not the link running out (a full link's buffer fills, and
      // the round trip grows, before it drops anything): Google's cut alone, and climbed back past as a guess. Cut to
      // what got through and crept back from at 3% a second, a burst of 15% loss every 7 s took a busy picture on an
      // 8 Mbit/s link from 5 Mbit/s to 0.5 in a minute and a half, and kept it there (test/media.test.mjs, December
      // 2026). A link that really is full and drops without queueing (a policer) is found at the same place again
      // and again, and is then held below as any ceiling found twice is. Only a burst (up to 30%), and only with round
      // trips to say there's no queue: losing more than that is taken as the link, as before.
      const wifi = fractionLost > 0.1 && fractionLost <= 0.3 && !queued && this._knowsEmpty() && this.queueMs < QUEUE_HINT_MS;
      const sent = this.sentKbps();
      if (sent !== null && !this._appLimited() && !wifi) to = Math.min(to, sent * (1 - fractionLost) * (queued ? easy : 0.95));
      // What the viewer got while packets queued is what the link carries, however much more went in.
      const got = this._gotThrough();
      if (queued && got !== null && got > 0) to = Math.min(to, got * easy);
      // (Not for Wi-Fi's burst: Chrome's estimate then is reading the same nap, 85% of what got through, and taking it
      // made each burst a cut to half, 12.6 → 6.3 → 4.9 → 3.9 Mbit/s on a 12 Mbit/s link that never queued.)
      if (!wifi && this.remb && t - this.rembAt < 2000) to = Math.min(to, Math.max(this.remb * 0.95, this._halfOr()));
      const offered = this.offeredKbps();
      const quiet = fractionLost <= 0.1 && offered !== null && (offered < this.target * QUIET_OFFERED || this.stalled());
      const spike = quiet && t - this.quietCutAt >= QUIET_AGAIN_MS && (this.quietCutAt === -Infinity || this._carries());
      if (quiet) this.quietCutAt = t;
      if (spike) {
        if (t - this.lastDecrease > PROVEN_BACK_MS || this.target > this.cutFrom) { this.cutFrom = this.target; this.firstTo = 0; }
        to = Math.max(to, this._spared(t));
        this.why = `packets queueing ${Math.round(queueMs)} ms, ${this.stalled() ? 'after a stall' : 'little being sent'}`;
        this.lastDecrease = this.hintAt = t;
        this.softCut = { t, flowing: 0 };
        this._set(Math.max(to, this.target * QUIET_CUT));
        return;
      }
      const why = fractionLost > 0.1 ? `${Math.round(fractionLost * 100)}% lost` : `packets queueing ${Math.round(queueMs)} ms`;
      this._cut(t, Math.max(to, wifi ? this.target * 0.25 : this._halfOr(0.25)), wifi ? `${why}, no queue` : why, fractionLost, wifi, wifi);
    } else if (!fractionLost && this.queueMs < QUEUE_HINT_MS && this._takeBack(t)) {
      // (done there)
    } else if (fractionLost < 0.02 && this.queueMs < QUEUE_HINT_MS && late < ECHOES_LATE_MS && !this._losingSteadily() && !this._emptying(t)
      && t - this.lastDecrease > 2000 && t - this.lastIncrease > 1000) {
      this.why = 'link clean';
      this._set(this._raised(t));
      this.lastIncrease = t;
    } else if (!this._appLimited() && this.target < this.preset.kbps && t - this.lastIncrease > HOLD_NOTE_MS
      && t - this.heldNoteAt > HOLD_NOTE_MS) {
      // Neither full nor clean (some loss, a little queue): the target stands still. Said in host.log now and then, as
      // a phone's session over the relay stood at 4.4 Mbit/s for two minutes with nothing to say why (December 2026).
      this.heldNoteAt = t;
      this.onHold(`${(fractionLost * 100).toFixed(1)}% lost, queue ${Math.round(this.queueMs)} ms, round trip ${Math.round(this.rtt * 1000)} ms`);
    }
  }

  // The home network: straight to the viewer (not the relay, whose acks say what was delivered), it has never run out, and
  // round trips are a few milliseconds, now and not only while the screen was still: the shorter of the last two, as a
  // busy computer makes one late. A link that a busy screen nearly fills has them longer. Climbing this fast there
  // (forced, 15 Mbit/s) stood the picture still for 1.4 to 2.9 s of 12, against 0 to 1.5 (tests/e2e/latency.bench.mjs,
  // PERCH_TEST_NETEM rate=15000, December 2026).
  _nearby() {
    const last = this.rtts.slice(-2);
    return this.unspent && this.deliveredKbps() === null && last.length === 2 && Math.min(last[0][1], last[1][1]) <= NEARBY_RTT;
  }

  // A larger picture is about to be asked for, which needs `least`: a whole new one, and ten or so more that sharpen it. At a bitrate
  // near what the link carries those overflowed it: from 87% up, 40 to 280 packets lost of each, a cut to half or less, and often back to the
  // smaller size. With a quarter less, for the second or two until it has climbed back, 27 of them at 95% of a link of 2, 2.5 and
  // 3 Mbit/s stood still for 1.3, 0.4 and 0.4 s instead of 3.1, 1.9 and 1.3 (1 January 2027).
  makeRoom(least) {
    const to = Math.max(least, this.target * LARGER_ROOM);
    if (to >= this.target) return;
    this.why = 'room for a larger picture';
    this._set(to);
    this.lastIncrease = this.now();
  }

  // The next step up on a clean link.
  _raised(t) {
    const quiet = this._appLimited();
    // Recover quickly up to the preset's own bitrate (a cut is usually a passing blip), then probe gently above it.
    // A quiet screen proves nothing about the link, so it only ever gets back to the preset's bitrate: probing above
    // that on a still screen was how the target climbed out of reach of the link, ready to crash at the next movement.
    if (quiet && this.target >= this.preset.kbps) return this.target;
    // (After rampUp, the link has not carried this much yet: a tenth a second, until it runs out or the preset's own
    // bitrate is reached.)
    if (this.trying && (this.lastDecrease > this.lastIncrease || this.target >= this.preset.kbps)) this.trying = false;
    let next = this.target * (this.trying ? 1.1 : this.target < this.preset.kbps || this._nearby() ? 1.25 : 1.08);
    // Over the relay: as fast, as far as pictures have just been seen to get through. That speed has the round trip in it, so
    // it is never more than the link carries, and says little about a relay far away: there it climbs as before.
    if (this.unspent && !this.trying) next = Math.max(next, Math.min(this.target * 1.25, this.provenSince(t - SHOWN_FOR_MS) * SHOWN_USE));
    if (quiet) next = Math.min(next, this.preset.kbps);
    // Near where the link last ran out: over the relay, or where it ran out twice at the same place, no further than
    // HOLD_AT of it while it is remembered; otherwise back quickly to 85% of that, then only 3% a second (a ceiling
    // remembered from last time: 15%). Creeping past a ceiling found twice only found it again, a 30% cut every 12 s
    // on an 8 Mbit/s link, and the queue each time put the picture's delay at 122-135 ms p95
    // (tests/e2e/latency.bench.mjs, PERCH_TEST_NETEM rate=8000, December 2026).
    if (this._knowsCeiling(t)) {
      // (Little being sent, a target above it is no try of the link, only what the next scroll runs into it with.)
      // (One remembered from last time too: a link that is better today shows it with its first picture, or in _tryAfresh.)
      const idle = !this.usedFrom || t - this.usedFrom < IN_USE_MS;
      const waits = idle && !this.ceilingGuessed && !this.ceilingWifi && this.ceilingFor >= CEILING_MEMORY_MS;
      if (waits || (!this.ceilingHinted && !this.ceilingGuessed && (this.ceilingMeasured || this.ceilingFound))) {
        next = Math.min(next, Math.max(this.target, this.ceiling * HOLD_AT));
      } else {
        // (Rounded as the target is: else a target clamped to 2389 for 85% of 2811 counted as below it for ever, and
        // stood there for the ceiling's two minutes.)
        next = this.target < Math.round(this.ceiling * 0.85) ? Math.min(next, this.ceiling * 0.85)
          : Math.min(next, this.target * (this.ceilingHinted || this.ceilingGuessed ? 1.15 : 1.03));
        // (A guess may be wrong, so back to where it was cut from even so, but no further: at 15% a second somebody who read for
        // six seconds had 1572 on a 1 Mbit/s link, cut from 870, and the next scroll stood still.)
        // (Cut from nothing but the start's 6 Mbit/s: no further than pictures have shown. 912, shown at 1072 on a 1 Mbit/s link, was 1206
        // after five seconds of reading, and the next flick stood still for 0.9 s.)
        const back = this.firstTo && !this.unsure ? Math.max(this.firstTo, this.ceiling * 0.85) : this.cutFrom;
        if (idle && back > 0) next = Math.min(next, Math.max(this.target, back));
      }
    }
    else if (this._pastEarly(t) && this.target < this.ceiling * EARLY_OVER) {
      next = Math.min(next, Math.max(this.target * EARLY_STEP, this.ceiling * 0.85));
    }
    // Nor past one that is no longer remembered while little is sent, unless this link has carried more; nor past where it was cut
    // from, if that was taken back: 35 to 90 kbit/s say nothing. In ten minutes of real type on links of 4 and 1.5 Mbit/s, three
    // of the four longest times the picture stood still (2.4, 2.7 and 4.8 s) were the flick after such a climb: 1066 to 2604 on
    // the 1.5 (1 January 2027). In use, it is climbed past as ever.
    else if ((this.ceiling > 0 ? !this.ceilingWifi : this.lastDecrease > 0) && (!this.usedFrom || t - this.usedFrom < IN_USE_MS)) {
      const most = Math.max(this.ceiling, this._bestCarried(t), this.ceiling > 0 && !this.ceilingGuessed ? 0 : this.cutFrom);
      next = Math.min(next, Math.max(this.target, most));
    }
    if (this.unsure) next = Math.min(next, Math.max(this.target, this.ceiling * UNSURE_OVER));
    // The browser's estimate is a ceiling only while we are really using the link and something backs it up (onRemb).
    if (this.remb && t - this.rembAt < 5000 && !quiet && this._hinted(t)) next = Math.min(next, Math.max(this.target, this.remb));
    return Math.max(next, this.target);
  }

  // True while much less is going out than the target allows: a still screen needs almost no data. The browser's
  // bandwidth estimate (REMB) can't grow beyond about 1.5 times what it receives, so in that state a low estimate
  // describes our own quietness, not the link.
  _appLimited() {
    const sent = this.sentKbps();
    return sent !== null && sent < this.target * 0.6;
  }

  // A still screen: little going out, and none of it held back. A queue then is not ours (a trickle can't fill a
  // link): a phone's Wi-Fi napping, its page acking late, or other traffic on its network. Believing it took a phone's
  // relay session from 4.3 Mbit/s to the 300 kbit/s floor on a still screen, twice in a minute, and the viewer
  // remembered its link as carrying 250-300 kbit/s, so the next sign-in started there too; on the home Wi-Fi the same
  // phone's naps cut a still screen four times in four minutes (host.log, December 2026). Once the screen moves, a
  // link that is really full shows it: frames are held back, or a queue builds while busy.
  // Frames held back make what was sent look small whatever the screen is doing, so then what the encoder offered
  // (sent and dropped) decides: a trickle is still a still screen, whose frames went because the link stalled for a
  // moment, not because it was full. Cut for, a single 553 ms round trip on a Chromebook's relay session with 410
  // kbit/s going out took the target from 4 to 1.1 Mbit/s and 60 frames a second to 30, and the trickle was
  // remembered as where the link ran out, for two minutes (host.log, December 2026). Only for the first moments of a
  // hold: drops that go on are the link, whatever the screen offers.
  _stillScreen() {
    if (!this._appLimited()) return false;
    if (!this.holdingBack()) return true;
    const offered = this.offeredKbps();
    return offered !== null && offered < this.target * STILL_OFFERED && this.now() - this.holdSince < STILL_HOLD_MS;
  }

  // REMB: the browser's estimate of how much it can receive, in bits per second.
  onRemb(bps) {
    const t = this.now();
    const last = this.remb;
    this.remb = bps / 1000;
    this.rembAt = t;
    if (last && this.remb < last * 0.97) { this.rembFellAt = t; this.rembRising = false; }
    else if (last && this.remb > last) this.rembRising = true;
    // Ignore the first two seconds: the browser's estimate starts low and ramps up as data arrives.
    if (t - this.startedAt < 2000) return;
    if (this.remb >= this.target * 0.9) return;
    // On a quiet screen a low estimate is not believed at all. Chrome's estimate after any delay blip is 85% of what
    // it is receiving, and a still screen sends a trickle: one Wi-Fi hiccup made it 500 kbit/s and the target followed
    // it down from 10 Mbit/s, taking the picture's sharpness and size with it (host.log, November 2026). If the link
    // really did get worse, the first movement shows it as loss and a low estimate while busy, and that is acted on.
    if (this._appLimited()) return;
    // Nothing else says the link is full (no queue building, hardly any loss): the estimate fell on jitter. Not
    // followed. If the link really is full, the round trip grows or packets go missing within a second or two.
    if (!this._hinted(t)) return;
    // An estimate on its way up is Chrome catching up with us, not a full link: that brings it down. On a calm screen it
    // sinks to about what little arrives, and once the screen moves it goes up 5% a step with two to four times as much
    // arriving: 2845, 2990, 3145 ... with 5 to 9 Mbit/s getting through. With one slow round trip for a hint, it halved the
    // bitrate of 50 of 117 sessions on a PC with no limit at all, just as all of the screen began to move, and 30 of 51
    // such showed under 12 frames a second against 1 of 147 without (windows/tests/e2e/real.bench.mjs, December 2026).
    // (On a link it finds full, Chrome says 85% of what arrives, so no more than 1.18 times its estimate does.)
    if (this.rembRising && t - this.rembFellAt > REMB_FELL_MS && this.receivedKbps() > this.remb * 1.2) return;
    // Busy and the browser says it's getting too much: follow it down, but by at most half, once a second.
    if (t - this.lastDecrease < 1000) return;
    // After a cut, Chrome's estimate is 85% of what it now receives for as long as its detector still sees the
    // queue draining, so following it is a loop: each cut makes the next estimate. On a 4 Mbit/s link one full queue
    // took the target 3.9 → 2.5 → 1.9 → 1.5 → 1.1 Mbit/s a second apart, and with the link remembered as running out
    // there, it took 40 seconds to creep back (tests/e2e/latency.bench.mjs, December 2026). So once cut, an estimate
    // that only echoes what we send counts again only after fresh loss or a queue growing again; one far below it is
    // news about the link and is still followed.
    const sent = this.sentKbps();
    // (Fresh evidence here is the link itself full: a queue that filled, not one Wi-Fi napping made for a moment, nor a
    // burst of loss with no queue. Chrome reads a nap as overuse too, and its estimate is then 85% of what it gets:
    // with naps counted, each echo was followed, and a 12 Mbit/s link with a busy picture slid 11 → 6.2 → 4.5 → 3.0 →
    // 2.6 → 1.9 → 1.5 Mbit/s in 26 s (tests/e2e/latency.bench.mjs, PERCH_TEST_NETEM stall=60, December 2026).)
    if (this.fullAt <= this.lastDecrease && sent !== null && this.remb >= sent * REMB_ECHO) return;
    // Nor is an estimate risen above the one last cut for, with nothing new since: that is Chrome climbing back out
    // of its own crash (after a Wi-Fi stall it falls to a few percent of what arrives, then rises 10% a second), not
    // news about the link. Followed each second as it rose, 162, 213, 232, 256 kbit/s, it halved a busy picture's
    // 4.5 Mbit/s to the 300 kbit/s floor in four seconds (host.log, December 2026); now that is one halving. (One that
    // stays where it was is the browser saying the same again, and is followed down as before.)
    if (this.evidenceAt <= this.lastDecrease && this.rembCut > 0 && this.remb > this.rembCut * 1.05) return;
    // Where that leaves the target is only the browser's guess at the link, not where it was seen to run out, so above
    // 85% of it the climb is 15% a second, not 3%: one Wi-Fi blip with Chrome's estimate at 1.1 Mbit/s took a phone
    // on the home network from 4.3 to 2.2 Mbit/s, and 3% a second took a minute and a half to get back (host.log,
    // December 2026). Where the link really is full, the climb soon meets loss or a queue, and that cut is remembered
    // as before.
    // Nor is one far below what arrived in the last second, with nothing new since the last cut. After one big picture (a
    // page that changes) Chrome's can fall to a tenth of what it is getting and rise 3% a second from there, too little for
    // the line above: 461, 475, 489, 510 kbit/s took a 10 Mbit/s link's target 5218 -> 2609 -> 1305 -> 653 -> 459 in four
    // seconds, the picture to 640x360, and half a minute to come back (windows/tests/e2e/real.bench.mjs; ten such slides
    // in nine days of one Mac's host.log, December 2026). The first is still a cut to half. (A link that did get that slow
    // lets no more than that arrive, and is followed down. Keeping every cut above 85% of what arrived as well was tried:
    // no gain measured.)
    if (this.evidenceAt <= this.lastDecrease && this.receivedKbps() > this.remb * 1.5) return;
    const before = this.target;
    this._cut(t, Math.max(this.remb * 0.9, this._halfOr()), `browser estimates ${Math.round(this.remb)} kbit/s`, 0, true);
    if (this.target < before) this.rembCut = this.remb;
  }

  get link() {
    this._trackLink(this.now());
    return this.linkSlow ? 'slow' : 'good';
  }

  _trackLink(t) {
    const raw = this.loss > 0.05 || this.rtt > 0.35 || this.queueMs > QUEUE_FULL_MS || this.target < this.preset.kbps * 0.5;
    if (raw !== this.rawSlow) { this.rawSlow = raw; this.rawSince = t; }
    if (raw !== this.linkSlow && t - this.rawSince >= (raw ? LINK_SLOW_AFTER_MS : LINK_GOOD_AFTER_MS)) this.linkSlow = raw;
  }
}

// --- picture size ---

// The smallest ladder size that is at least `px` (the viewer's screen), or the largest there is.
export function ladderAtLeast(px) {
  return EDGE_LADDER.find(e => e >= px) ?? EDGE_LADDER.at(-1);
}

const CHOPPY_FPS = 12, CALM_READINGS = 10; // see ResolutionGovernor.update
const UP_CALM_READINGS = 15; // half a minute of status readings
const UP_BUSY_READINGS = 5;  // ... and ten seconds of them, see update
// What about 25 pictures a second take with all of the picture moving: 1200 kbit/s at 640 wide, 2000 at 960 (the encoder alone, December 2026).
const filmNeeds = edge => 1200 * (edge / 640) ** 1.3;

// EDGE_NEEDS_KBPS keeps a moving desktop going. A page of type flicked on is new picture after picture, and just above those limits
// it stood still in every flick, worse than on a slower link with its smaller size.
const SCROLL_NEEDS_KBPS = { 1280: 1400, 1600: 2200, 1920: 3200, 2560: 5600 };

// Chooses the picture size the link can carry at full frame rate. Fed the bitrate target every couple of seconds:
// steps down after two readings in a row say the current size needs more than the link gives, and back up after
// three readings in a row with a quarter to spare (five soon after a step down), so it doesn't flap.
export class ResolutionGovernor {
  constructor({ fps = 30 } = {}) {
    this.setFps(fps);
    this.cap = null;   // longest edge allowed right now, or null for "no limit from the link"
    this.down = 0;
    this.up = 0;
    this.sinceDown = Infinity; // readings since the last step down that undid a step up
    this.raised = false;       // stepped up this session (so a step down after it is the link dipping)
    this.choppy = null;        // {edge, kbps}: the size that moved too slowly, and what the link carried then
    this.calm = 0;             // readings in a row since then with little moving on screen
    this.downFps = 0;          // the most pictures a second in the readings that say the size is too big
  }

  setFps(fps) { this.factor = fps > 30 ? 1.5 : 1; }

  reset() { this.cap = null; this.down = this.up = 0; this.sinceDown = Infinity; this.raised = false; this.choppy = null; this.calm = 0; }

  need(edge) { return (EDGE_NEEDS_KBPS[edge] ?? 0) * this.factor; }

  // ... and what the link must carry for that size to be picked: a page of type flicked on as well (SCROLL_NEEDS_KBPS).
  from(edge) { return Math.max(this.need(edge), SCROLL_NEEDS_KBPS[edge] ?? 0); }

  // The link was just measured, by a session's first picture: the size that update would come to two readings later, at
  // once, and back up if a second look says more. The first look is `sure` only of what is far too big: 3 Mbit/s reads as 1.8
  // at first, and carries 1920 x 1080.
  // At 1 Mbit/s that first picture took 2 s, all of 1920 x 1080, and 3 s after it the picture stopped for the smaller one
  // (real.bench.mjs, December 2026). Returns as update does.
  fitNow(targetKbps, ceiling, sure = true) {
    const steps = EDGE_LADDER.filter(e => e <= ceiling), fits = room => steps.filter(e => this.from(e) * room <= targetKbps).at(-1) ?? steps[0];
    const current = Math.min(this.cap ?? Infinity, steps.at(-1));
    // (Up only with a quarter to spare, to the largest that has it: 2.2 Mbit/s just carries 1600, and stayed at 960 for want of more.)
    const fit = fits(1) > current ? Math.max(current, fits(1.25)) : fits(1);
    if (!steps.length || fit === current) return undefined;
    if (!sure && this.from(current) <= targetKbps * 1.25) return undefined;
    this.down = this.up = 0;
    return (this.cap = fit >= steps.at(-1) ? null : fit);
  }

  // All of the picture began to move. Four whole pictures and big ones after them went out within a second then, on a link they
  // filled, and two steps down followed, each with a whole picture of its own: the bitrate ended at 400 to 1300 of 3000 kbit/s,
  // often at 9 pictures a second. Now 24 on average on 3 Mbit/s, where it was 18 (real.bench.mjs, 12 runs each, December
  // 2026). Only ever down; back up as after any choppy size.
  filmNow(targetKbps, ceiling) {
    const steps = EDGE_LADDER.filter(e => e <= ceiling), current = Math.min(this.cap ?? Infinity, steps.at(-1));
    const fit = steps.filter(e => filmNeeds(e) <= targetKbps).at(-1) ?? steps[0];
    if (!steps.length || fit >= current) return undefined;
    this.down = this.up = this.calm = 0;
    this.choppy = { edge: steps[steps.indexOf(fit) + 1], kbps: targetKbps };
    return (this.cap = fit);
  }

  // The viewer wants a larger picture than before (turned, or zoomed in): the largest the link has room for, and no smaller than it was. Given
  // at once, 1920 on a mobile link at 2 Mbit/s that had just stood still for 1.4 s was 1280 again after 3.3 s and 960 after 7, a whole
  // picture each (host.log, 30 December 2026). The rest comes from update, once the link carries it.
  grow(targetKbps, ceiling, before) {
    const steps = EDGE_LADDER.filter(e => e <= ceiling), fit = steps.filter(e => e <= before || this.from(e) <= targetKbps).at(-1);
    if (fit === undefined || fit >= Math.min(this.cap ?? Infinity, steps.at(-1))) return false;
    this.down = this.up = 0;
    this.cap = fit;
    return true;
  }

  // `ceiling`: the largest size wanted anyway (the quality preset and the viewer's screen). Returns the new cap when
  // it changed (null = back to no limit), otherwise undefined. `sample`: what went out since the last reading. What a
  // size needs depends on the picture: where the link is full and it still hardly moves, the next size down, whatever
  // the table says (1 Mbit/s: 7.6 frames a second at 1280x720, 14.7 at 960x540). That size is tried again once the link
  // carries half as much again, or the screen has been quiet for a while.
  update(targetKbps, ceiling, sample = null) {
    const steps = EDGE_LADDER.filter(e => e <= ceiling);
    if (!steps.length) return undefined;
    const top = steps.at(-1);
    const current = Math.min(this.cap ?? top, top);
    let fit = steps.filter(e => this.from(e) <= targetKbps).at(-1) ?? steps[0];
    // Full, or half full of pictures too heavy for it: an encoder that holds most pictures back for the few heavy ones
    // it sends (Roost's, 1080p with all of it moving) leaves 15 to 40% unused at 3 a second.
    const heavy = !!sample && sample.kbps >= 0.5 * targetKbps && sample.kbps * CHOPPY_FPS >= sample.fps * targetKbps;
    const choppy = !!sample && (sample.kbps >= 0.85 * targetKbps || heavy) && sample.fps < CHOPPY_FPS && current > steps[0];
    // Straight to a size that moves (what a picture weighs goes by its area), by the better of the two readings. One size
    // at a time, a busy screen on a 4 Mbit/s link stood at 3 or 4 frames a second through 1600, 1280 and 960, four
    // seconds each (windows/tests/e2e/real.bench.mjs, December 2026).
    let tooBig = current;
    if (choppy) {
      const fps = Math.max(sample.fps, this.down ? this.downFps : 0);
      this.downFps = fps;
      let i = steps.indexOf(current) - 1;
      while (i > 0 && fps * (current / steps[i]) ** 2 < CHOPPY_FPS * 0.8) tooBig = steps[i--];
      fit = Math.min(fit, steps[i]);
    } else this.downFps = Infinity;
    if (this.choppy) {
      this.calm = sample && sample.kbps < 0.5 * targetKbps ? this.calm + 1 : 0;
      if (this.calm >= CALM_READINGS || targetKbps >= this.choppy.kbps * 1.5) this.choppy = null;
    }
    this.sinceDown++;
    if (fit < current) {
      this.up = 0;
      if (++this.down < 2) return undefined;
      this.down = 0;
      if (this.raised) this.sinceDown = 0;
      if (choppy) { this.choppy = { edge: tooBig, kbps: targetKbps }; this.calm = 0; }
      this.cap = fit;
      return this.cap;
    }
    this.down = 0;
    if (this.cap !== null && current < top) {
      const next = steps[steps.indexOf(current) + 1] ?? top;
      if (this.from(next) * 1.25 <= targetKbps && !(next >= this.choppy?.edge)) {
        // Three good readings (six seconds), or five within half a minute of a step down that undid a step up, so a
        // link that keeps dipping isn't resized (a keyframe each time) back and forth. Then straight to the largest size the link
        // has room for, not one step at a time: a slow start climbing to 4 Mbit/s waited 10 s at each of 640 and 960.
        // (And not in the middle of a scroll, which stands still for the whole new picture, 0.33 s at 3 Mbit/s: once it has stopped. What goes
        // on moving, a film, gets it all the same, ten seconds later.)
        const busy = !!sample && sample.kbps >= 0.4 * targetKbps;
        if (++this.up < (this.sinceDown < UP_CALM_READINGS ? 5 : 3) + (busy ? UP_BUSY_READINGS : 0)) return undefined;
        this.up = 0;
        this.raised = true;
        const best = steps.filter(e => this.from(e) * 1.25 <= targetKbps && !(e >= this.choppy?.edge)).at(-1);
        this.cap = best >= top ? null : best;
        return this.cap;
      }
    }
    this.up = 0;
    return undefined;
  }
}

// Frame rate from the link, between a preset's fps (30) and maxFps (60). Up to 60 only after the link has carried
// the current picture's 60-frame needs with room to spare for a few readings in a row; back to 30 after two readings
// short of them, so a busy link never trades readable text for motion. A preset whose starting bitrate already has
// that room starts at 60: waiting eight seconds at 30 to find out what the start already says was why every session
// on a good network began choppy.
export class FpsGovernor {
  // floor: the least kbit/s 60 frames a second ever needs (another over the Worker relay: session.mjs). times: how much more than at 30
  // a picture needs at 60 (0: no more, as with the Mac's encoder: session.mjs _presetRates).
  constructor({ min = 30, max = 30, floor = 1500, times = 1.5 } = {}) { this.floor = floor; this.times = times; this.set(min, max); }

  // `start`: the bitrate the picture starts at, what it needs at 30 frames a second, and whether the link is clean (update),
  // when known. The bitrate is the same at 30 and 60, so a clean link is spared nothing by waiting: with the margin here
  // but not in update, every session from a Mac's own (2560-pixel) screen went at 30 for its first two seconds.
  set(min, max, start = null) {
    this.min = min;
    this.max = Math.max(min, max);
    const roomy = start && this.max > this.min && this._room(start.targetKbps, start.need30, start.clean);
    this.fps = roomy ? this.max : this.min;
    this.up = this.down = 0;
  }

  // What a picture needing `need30` kbit/s at 30 frames a second needs at 60.
  static need60(need30) { return Math.max(1500, need30 * 1.5); }
  need60(need30) { return Math.max(this.floor, need30 * this.times); }

  _room(targetKbps, need30, clean) {
    const need = this.need60(need30);
    return targetKbps >= need * (clean && need > this.floor ? 1 : 1.3);
  }

  // The link was just measured (ResolutionGovernor.fitNow): the fewer pictures update would come to, at once.
  // `up`: more at once too, if it came to enough for them (a session that waited at 30 for this reading).
  fitNow(targetKbps, need30, up = false) {
    const fps = targetKbps < this.need60(need30) ? this.min : up ? this.max : this.fps;
    if (fps === this.fps) return undefined;
    this.up = this.down = 0;
    return (this.fps = fps);
  }

  // `need30`: kbit/s the picture being sent needs at 30 frames a second. Returns the new rate when it changed.
  // `clean`: the link has not run out in this session, so one reading with room will do. Four are for a link that comes
  // and goes: a session that started cautiously had its bitrate after 5 s and stood at 30 for 7 more (host.log, December 2026).
  // On a clean link what a big picture needs is room enough, without the margin: the margin is there so that a link that
  // ran out doesn't swing between 30 and 60, and a clean link's bitrate only ever goes up. (Not where the floor decides,
  // as over the relay, where 60 frames a second wants the margin above its floor still.) With it, a Mac viewer's
  // 2560-pixel picture needed 7.8 Mbit/s for 60 frames a second, Balanced starts at 6, and a screen that never sends
  // 60% of its bitrate never climbs above it: a whole session at 30 frames a second on the home network, round trip 2 ms
  // (host.log, December 2026).
  update(targetKbps, need30, clean = false) {
    if (this.max <= this.min) return undefined;
    const need = this.need60(need30);
    if (this.fps === this.max) {
      if (targetKbps < need) {
        this.up = 0;
        if (++this.down < 2) return undefined;
        this.down = 0;
        this.fps = this.min;
        return this.fps;
      }
      this.down = 0;
      return undefined;
    }
    if (this._room(targetKbps, need30, clean)) {
      if (++this.up < (clean ? 1 : 4)) return undefined;
      this.up = 0;
      this.fps = this.max;
      return this.fps;
    }
    this.up = 0;
    return undefined;
  }
}

// The longer gaps between pictures (as they come from the app, as they leave), so that a freeze the viewer reports can be
// put beside them: a gap here too, or a freeze that was made on the way or on the viewer's side.
export class Gaps {
  constructor() { this.last = null; this.list = []; }
  note(t) {
    if (this.last !== null && t - this.last >= 100) { this.list.push({ at: t, ms: t - this.last }); if (this.list.length > 60) this.list.shift(); }
    this.last = t;
  }
  // The longest that ended between the two times, ms (0: none of 100 ms or more).
  longest(from, to) { return Math.round(this.list.reduce((m, g) => (g.at >= from && g.at <= to && g.ms > m ? g.ms : m), 0)); }
}

// Counts the pauses in the pictures captured, by the rule browsers count freezes with (a gap over three times the usual
// one, and over it by 150 ms; the usual: the last 30). A screen where nothing moves sends nothing, and the viewer's
// browser calls that a freeze too: only what it counts beyond these was lost on the way (or the PC captured it late).
export class ScreenPauses {
  constructor() { this.gaps = []; this.last = null; this.count = 0; this.ms = 0; }
  frame(ptsUs) {
    const gap = this.last === null ? 0 : (ptsUs - this.last) / 1000;
    this.last = ptsUs;
    if (!(gap > 0)) return;
    const usual = this.gaps.reduce((a, b) => a + b, 0) / (this.gaps.length || 1);
    if (this.gaps.length && gap > Math.max(3 * usual, usual + 150)) { this.count++; this.ms += gap; }
    this.gaps.push(gap);
    if (this.gaps.length > 30) this.gaps.shift();
  }
  // Not sent for a while (the viewer was out of sight): the gap up to the next one says nothing.
  skip() { this.last = null; }
  // Those since last asked.
  take() { const r = { count: this.count, ms: this.ms }; this.count = this.ms = 0; return r; }
}

// --- pacing ---

const LATE_TICK_MS = 20; // the most of a late tick that is made up for
// What may go at once after a rest: what one of Windows' ticks (15.6 ms) sends anyway. With two of our own 5 ms ticks'
// worth, a picture a little bigger than that waited for Windows' next tick with its last few packets: 9-13 ms for one
// busy picture in twenty (6,000 pictures on a made-up clock, December 2026), now none.
const SAVED_MS = 16;

// Sends queued video packets at up to `burst` times the target bitrate, in 5 ms ticks. If the queue falls more than
// `maxQueueMs` behind (the encoder overshot badly), everything queued is dropped and a keyframe is requested,
// because a late frame is worth less than a fresh one. A keyframe at the head of the queue gets extra time for its
// own size, so a big keyframe on a slow link is not dropped over and over.
// What piled up behind a keyframe (small pictures, 100 bytes each) used to leave with its last packet. Chrome's decoder is
// still being set up by that keyframe then, holds only a few pictures, and past that throws away all it has, the keyframe
// too, and asks for another: nothing on screen for 1.5 s more (Chrome's own counts every 60 ms, 25 December 2026: 18
// received at once, 15 dropped, none decoded). So with this many waiting they start this much after it got there (an echo
// behind it says when; without an answer, ARRIVED_MS), and one by one.
const PILED_UP = 4, DECODER_READY_MS = 60, ARRIVED_MS = 600, ONE_BY_ONE_MS = 5;

// A link told less than FLOOR_KBPS: a whole picture leaves as fast as the link is thought to be, no faster. At 750 kbit/s (FLOOR_KBPS, `burst`
// times) into one of 70 to 250, what its buffer had no room for was lost, and with it the picture: none for 5 to 20 s and more after a
// good link had fallen that far (WebKit, 30 December 2026). And it is thought to be on its way for as long as it takes, a bit over.
const CRAWL_LEAST_KBPS = 60, CRAWL_OVER = 1.3, CRAWL_MORE_MS = 500;
// But the link may be fast again by then: at 120 kbit/s one picture took 3 s to leave, and a phone's link of 3 Mbit/s that had been at 250 for
// 5 s stood still for 1.4 to 4.5 s instead of 1.1 (WebKit, 30 December 2026). So while one leaves, the connection's own question (STUN)
// goes every HURRY_EVERY_MS: back in time, nothing waits on the way, and the pace doubles; late or not back, it is the target's again.
const HURRY_EVERY_MS = 200, HURRY_LATE_MS = 60, HURRY_MOST = 8;

export class Pacer {
  constructor({ rateKbps, send, onSent = () => {}, onOverflow = () => {}, now = () => performance.now(), tickMs = 5, burst = 2.5, maxQueueMs = 300, swiftKbps = () => 0, capKbps = () => 0, roomKbps = () => 0, patient = () => roomKbps() > 0, testing = () => false, measured = () => false, haste = () => 1 }) {
    Object.assign(this, { rateKbps, send, onSent, onOverflow, now, tickMs, burst, maxQueueMs, swiftKbps, capKbps, roomKbps, patient, testing, haste, measured });
    this.queue = [];   // frames: {packets, next, bytes, keyframe, at, ts}
    this.tokens = 0;   // bytes we may still send now
    this.last = now();
    this.timer = null;
    this.drops = 0;
    this.piled = false;     // letting go what piled up behind a keyframe, one by one: the next from `nextAt`
    this.nextAt = 0;
    this.piledFrom = 0;     // when the first of them came
  }

  _gone(f, t) {
    if (f.keyframe) { this.piled = this.queue.length >= PILED_UP; this.piledFrom = this.queue[0]?.at; this.nextAt = t + DECODER_READY_MS; }
    else if (this.piled) {
      this.piled = this.queue.length > 1;
      this.nextAt = Math.max(this.nextAt, t - 4 * ONE_BY_ONE_MS) + ONE_BY_ONE_MS; // (Windows' ticks come 15.6 ms apart)
    }
  }

  get queuedBytes() {
    let n = 0;
    for (const f of this.queue) for (let i = f.next; i < f.packets.length; i++) n += f.packets[i].payload.length;
    return n;
  }

  // (`swiftKbps`: the link has been seen to take this much at once, see SWIFT_MS. `roomKbps`: a whole picture goes at most this fast, and every one on a link just `measured`.)
  _bytesPerMs(f = this.queue[0], haste = this.haste()) {
    const cap = f ? this.capKbps(f) : 0;
    if (cap) return cap / 8;
    if (f && this.crawls() && !this.testing(f) && this.whole(f)) return Math.max(CRAWL_LEAST_KBPS, this.rateKbps()) * haste / 8;
    const rate = Math.max(FLOOR_KBPS, this.rateKbps());
    const whole = !!f && this.whole(f), room = whole || f?.behind || (f && this.measured()) ? this.roomKbps(f) : 0;
    if (!whole && !room) return rate * this.burst / 8;
    if (room) return Math.min(rate * this.burst, Math.max(rate, room)) / 8;
    return Math.max(rate * this.burst, Math.min(rate * SWIFT_BURST, this.swiftKbps())) / 8;
  }

  crawls() { return this.rateKbps() < FLOOR_KBPS; }

  // A whole new picture: far more than one's share of the bitrate.
  whole(f) { return f.bytes * 8 > Math.max(FLOOR_KBPS, this.rateKbps()) * this.burst * SWIFT_MS; }

  // Returns false when the frame was refused because the queue overflowed (the caller then waits for a keyframe).
  push(frame) {
    const t = this.now();
    if (this.queue.length) {
      const head = this.queue[0];
      const own = head.keyframe || (this.patient() && this.whole(head)) ? head.bytes / this._bytesPerMs(head, 1) : 0; // (most of it may have gone at the slow pace, before `haste`)
      const allowance = this.maxQueueMs + own + head.behind + (this.piled ? Math.max(0, this.nextAt - this.piledFrom) : 0); // (kept waiting by us)
      if (t - head.at > allowance) {
        this.clear();
        this.drops++;
        // A keyframe arriving now is itself the fresh start; anything else needs one asked for.
        this.onOverflow(!!frame.keyframe);
        if (!frame.keyframe) return false;
      }
    }
    if (frame.keyframe && this.queue.length) this._replacedBy(frame);
    // (What waits while a whole picture leaves isn't late for that. Counted as late, the small ones behind a big one had
    // everything thrown away and another big one asked for, over and over. `patient`: while roomKbps goes for the
    // session's first pictures, and at no other time. And only for the one leaving now: pages that come
    // faster than the link takes them are still dropped.)
    const now = this.queue[0], left = now && this.patient() && (now.keyframe || this.whole(now)) ? 1 - now.next / now.packets.length : 0;
    this.queue.push({ ...frame, next: 0, at: t, behind: left ? left * now.bytes / this._bytesPerMs(now, 1) : 0 });
    this._tick();
    if (this.queue.length && !this.timer) this.timer = setInterval(() => this._tick(), this.tickMs);
    return true;
  }

  _tick() {
    const t = this.now();
    const rate = this._bytesPerMs();
    // Refill, but never save up more than SAVED_MS' worth: an idle second must not turn into a burst. Time a late
    // tick took with packets waiting does count, though: Windows' timers come every 15.6 ms whatever was asked, and
    // with only 10 ms of each counted, big frames left at two thirds of the pace and held up the ones behind them.
    const late = this.timer ? Math.min(t - this.last, LATE_TICK_MS) : 0;
    this.tokens = Math.min(this.tokens + (t - this.last) * rate, Math.max(Math.max(SAVED_MS, late) * rate, RTP_MTU + 100));
    this.last = t;
    while (this.queue.length && this.tokens > 0) {
      const f = this.queue[0];
      if (this.piled && !f.keyframe && !f.next && t < this.nextAt) break;
      const p = f.packets[f.next++];
      this.tokens -= p.payload.length;
      try { this.send(p, f); } catch {}
      if (f.next >= f.packets.length) { this.queue.shift(); this._gone(f, t); this.onSent(f); }
    }
    if (!this.queue.length && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  // A whole picture needs nothing of what still waits, and shows something newer. Behind it all, the one a 600 kbit/s viewer
  // with a broken picture had asked for was still waiting 2 s later (140 KB of changes to the broken one went first).
  // Only what is leaving goes on, unless the viewer can't use it (`stuck`) or more of it is left than the new one is.
  _replacedBy(frame) {
    const head = this.queue[0], left = head.bytes * (1 - head.next / head.packets.length);
    this.queue = head.next > 0 && !frame.stuck && left <= frame.bytes ? [head] : [];
  }

  clear() {
    this.queue = [];
  }

  stop() {
    this.clear();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

// --- RTP timestamps ---

// 90 kHz video clock from the app's microsecond timestamps. If the app restarts capture its clock may jump back;
// RTP time must keep moving forward, so we carry on from the last value.
export class VideoClock {
  constructor() { this.base = randomU32(); this.pts0 = null; this.lastPts = 0; this.lastTs = null; }
  ts(ptsUs) {
    if (this.pts0 === null || ptsUs < this.lastPts) {
      if (this.lastTs !== null) this.base = (this.lastTs + 3000) % U32;
      this.pts0 = ptsUs;
    }
    this.lastPts = ptsUs;
    this.lastTs = (this.base + Math.round((ptsUs - this.pts0) * 0.09)) % U32;
    return this.lastTs;
  }
}

// 48 kHz Opus clock in steps of 960 samples (20 ms). A gap in the app's timestamps (a pause in capture) becomes the
// same gap in RTP time, and the first packet after one carries the marker bit, as RFC 7587 asks. Only a gap between two
// packets is one: a sound clock a little slower than the computer's (50 in a million) was 10 ms behind every few minutes,
// and a step left out then is 20 ms the browser makes up from the last few it has, in sound that misses nothing.
const SOUND_GAP_STEPS = 3;
export class AudioClock {
  constructor() { this.base = randomU32(); this.pts0 = null; this.lastPts = 0; this.lastStep = -1; this.behindUs = this.gaps = 0; }
  next(ptsUs) {
    if (this.pts0 === null) this.pts0 = this.lastPts = ptsUs;
    const due = this.lastStep + 1, over = Math.round((ptsUs - this.pts0) / 20000) - due;
    const gap = over >= SOUND_GAP_STEPS && ptsUs - this.lastPts >= (SOUND_GAP_STEPS + 0.5) * 20000;
    if (over > 0 && !gap) { this.behindUs += ptsUs - due * 20000 - this.pts0; this.pts0 = ptsUs - due * 20000; }
    if (gap) this.gaps++;
    const step = gap ? due + over : due;
    const marker = gap || this.lastStep < 0;
    this.lastPts = ptsUs;
    this.lastStep = step;
    return { ts: (this.base + step * 960) % U32, marker };
  }
}

// The round trip a receiver report shows, in seconds, from its echo of our last sender report (RFC 3550 6.4.1: now,
// less when that report left, less how long the browser held it). null without one. werift works out its own but
// smooths it heavily and only for the newest sender report, which hides a queue building up for seconds.
export function rttOf(report, ntp = ntpNow()) {
  if (!report?.lsr) return null;
  const nowCompact = Number((ntp >> 16n) & 0xffffffffn);
  const units = (nowCompact - report.lsr - (report.dlsr ?? 0)) >>> 0;
  const s = units / 65536;
  return s > 0 && s < 10 ? s : null;
}

// A link that suddenly carries less (a phone's cell gets busy) was noticed when its buffer overflowed: the browser's reports say
// the round trip once a second, and late, as they wait in the same buffer. 20 Mbit/s falling to 0.7: the picture 1.6 s late,
// 77% of packets lost, 2 s without a new one (tests/e2e/latency.bench.mjs, PERCH_TEST_NETEM dip=700, December 2026). So an echo
// goes behind a picture every WATCH_EVERY_MS. One WATCH_LATE_MS late already, not yet back (and the
// time a picture just sent takes at the target's speed): the encoder gives EASE_SHARE of what goes out, at once, and a second
// echo goes. The time between the two coming back is the link's for what was sent between them: slower than what goes out,
// that is the cut, and nothing more until the link is empty (EASE_HOLD_MS); else it only stood still for a moment, and all goes on as before.
// (Only 150 kbit/s from the first: on a steady 3 Mbit/s link, where one big picture takes 200 ms, 1.3 s stood still instead of 0.2.
// And VideoToolbox, told so little, throws pictures away for another 0.53 s once it may give more again. With 35% and 150 kbit/s
// after 150 ms, each half second a link stood still was two freezes: 22 in 45 s, 10.7 s. A fifth at once leaves no such debt:
// 26 December 2026.)
const TOOK_KEPT_MS = 30_000; // (the page reports every 20 s: gapsAround)
const AFRESH_ECHO = 3_000_000;
const WATCH_ECHO = 2_000_000, WATCH_EVERY_MS = 150, WATCH_LATE_MS = 250, WATCH_STILL_MS = 150, WATCH_BASE_MS = 20_000, WATCH_KNOWN = 5, WATCH_KNOWN_OVER = 1.25;
const ECHOES_LATE_MS = 30;   // later than this, and the bitrate isn't raised (MediaSender._echoesLate)
const ECHO_LATE_MS = 100;    // the newest alone counts from here on
const WATCH_BUSY_KBPS = 400; // sending less than this, a late echo is not our doing
// Each packet of sound goes twice, the second 10 ms later: nobody asks for a lost one again, and each was a hole of 20 ms the
// browser made up: 39 of 39 with 3% lost (latency.bench.mjs, PERCH_BENCH_SOUND, December 2026). It keeps 40-50 ms of sound
// waiting, so the copy is in time, and drops the one it has. 80 kbit/s more: not on a link that has little.
const SOUND_AGAIN_MS = 10, SOUND_AGAIN_KBPS = 800;
const EASE_SHARE = 0.2, EASE_KBPS = 150, EASE_MOST_MS = 4000; // (EASE_KBPS: never less)
// Nothing back EASE_HOLD_MS after that either: the buffer is full, and what goes in now is lost, or waits behind pictures with
// pieces missing. Nothing more is sent, but for an echo; when that is back the link is empty, and a whole picture goes at what
// it was found to carry. Before, on a link falling from 8 to 1 Mbit/s for 3 s, 90-150 KB more went in, the whole picture came
// only once the page asked, 2.5 s in, and VideoToolbox, told 150 kbit/s after 500 ms, gave next to nothing for 2 s after that: 1.9
// to 4.7 s stood still each time (each packet traced, 28 December 2026). The same at once where the two echoes say it carries less:
// told 150 until the link was empty, VideoToolbox left 2.5 s without a picture on one falling from 20 to 2.
// (The echo lost, or a page too busy to answer: the browser's own report that the last packet is there says it too. Neither:
// HOLD_MOST_MS.)
const EASE_HOLD_MS = 250, HOLD_MOST_MS = 2500;
// No signal at all for a moment (a lift, a tunnel): the echoes sent meanwhile are lost, and the data channel sends them again up to
// a second after the signal is back, the picture waiting for them: 2.1-2.2 s for each 1.5 s without (latency.bench.mjs, blink=1500,
// 29 December 2026). So from the first late echo on, the connection's own question (STUN, which the browser answers by itself) goes
// every ASK_EVERY_MS. Answered as fast as ever, nothing waits on the way: on with the picture at once. Answered late, the buffer
// is full, and the echoes say how much the link carries; what was lost of them goes again at once.
// (While nothing is answered, nothing that is sent arrives: so it is held for longer then.)
// (ASK_AHEAD_MS: the browser answers a question sooner than its page an echo.)
const ASK_EVERY_MS = 100, ASK_LATE_MS = 50, ASK_AHEAD_MS = 30, FULL_GUESS_KBPS = 1000, HOLD_ASKED_MS = 10_000;
// Before guessing, what the browser's reports say arrived while the link was full (they come every 20 to 60 ms then). A good link
// fallen to 100 to 250 kbit/s was guessed to carry 530 to 830, half of what had been sent, and got whole pictures of that size: none
// was there for 6 to 20 s and more (each report traced, WebKit, 30 December 2026). At least this many packets over this long, and no more than the
// guess. ARRIVED_OVER: packets sent again aren't in it.
// CRAWL_*: a link that brings less than FLOOR_KBPS for this long without a gap has become that slow; a Wi-Fi that pauses brings nothing, then a lot.
// A third of what was sent, at most. (Halved once a second instead, 1115 558 279, whole pictures far too big went in for 4 s more.)
const CRAWL_MS = 1500, CRAWL_GAP_MS = 500, CRAWL_SENT = 3;
const ARRIVED_PACKETS = 8, ARRIVED_SPAN_MS = 500, ARRIVED_KEEP_MS = 5000, ARRIVED_OVER = 1.2;

// After a weak spell of 6 s a home network of 20 Mbit/s was held at what it had carried last, 120 to 450 kbit/s, and climbed from
// there by a seventh each 1.5 s, or 3% past the limit found: a picture 640 wide at 8 to 30 a second for the next 25 s
// (tests/e2e/latency.bench.mjs, PERCH_BENCH_SAMEPATH=1, 27 December 2026). So once it has been clean for AFRESH_MS and what goes out is
// under AFRESH_UNDER of what this link has carried: a few of the last packets once more, back to back, an echo ahead of them
// and one behind. The browser drops them (it has them), the time between the echoes says how fast they came through, and
// the target follows, up to AFRESH_STEP times as high; again at the next clean report. Nothing gained, or a cut soon after:
// the next try waits twice as long. No more bytes than the target takes PROBE_MS for: on a link that really is that slow,
// one picture a quarter of a second late.
// So a quarter of that goes first, and the rest only if those came through at more than FEELER_OVER times the target. A link of 1 Mbit/s
// remembered as that had a picture 224 ms late 3 s into every session and again 6 s later, and a scroll that began just then was
// 249 ms behind for its first second instead of 130 (latency.bench.mjs, 30 December 2026).
// The same where a session goes by the viewer's memory of a poor link (ceilingHinted), from its first clean report on, and the
// size at once: a phone that remembered 300 kbit/s from its last session's bad end started at 255 and was 22 s in coming to
// full size, on a link that carried all it was given (host.log, 27 December 2026).
// And where the first pictures' reading still stands (earlyVerdict): a mobile link of 20 Mbit/s whose delay grew by 60 ms just then
// was read as 2.5, the small pictures after it could never show better (noteQuicker), and it took 17 s to come back to 6
// (latency.bench.mjs, 28 December 2026).
// (All of them only raise the target if they show 1.8 times it, see noteAfresh; the few show a little less than there is. At 1.25, an unknown link of 1 Mbit/s, taken for 0.7, got
// all 20 kB for nothing, and the picture stopped for 180-220 ms: three of three times in WebKit, 30 December 2026.)
const FEELER_SHARE = 0.25, FEELER_OVER = 1.5;
// After a cut, the few go first only below this, where all of them take 100 ms and more: on a fast, uneven link the few say too little.
const FEELER_UNDER = 1500;
// The few are 30 ms of such a link, and an echo a few ms early makes it look much faster than it is: 1.9 Mbit/s read off one of 1.5, believed
// after a cut, and the next flick stood still for 1.8 s (tests/e2e/latency.bench.mjs, 30 December 2026). So they count as having taken this much longer.
const FEELER_SLACK_MS = 8;
const QUICKER_SOON_MS = 3000; // see _quicker
const AFRESH_IDLE = 0.7; // ... and while less than this share of the target goes out
const NOT_AS_POOR = 2; // ... unless pictures came through at this many times what was remembered
// And where the target is held under a limit found twice, once nothing has cut it for this long: two hiccups about as bad are taken for the
// link, and one of 3 Mbit/s stood at 1621 for five minutes, then for four, 960 wide at 30 pictures a second (tools/soak.mjs, 30 December 2026).
const HELD_MS = 20_000;
// Once nothing has cut it for this long, what the preset asks for counts, not what the link has carried before: a session that began in
// a weak moment never carried more, and 50 s after the link was well again three of four were still 960 wide at 1.5 Mbit/s of 30
// (host.log, 1 January 2027: a phone at home, 640 wide for 42 s). Only while little goes out, as above.
const CALM_MS = 8000;
// And at the first report after a cut that only delay spoke for (doubtAt), or the browser's estimate: mobile networks delay
// packets by 100 ms and more with no queue. One at a 126 ms round trip was cut four times in a minute with nothing lost, to 960
// wide (host.log, 25 December 2026), and a pretend one of 20 Mbit/s ended at 120 kbit/s and 8 pictures a second (latency.bench.mjs,
// wander=200, 28 December). What came through then takes the cut back (_takeBack), and for SHOWN_MS no such cut goes below it.
// (A real fall in that time shows as loss, or as an echo WATCH_LATE_MS late.)
const SHOWN_MS = 10_000;
const AFRESH_MS = 3000, AFRESH_UNDER = 0.5, AFRESH_STEP = 4, AFRESH_MAX_MS = 60_000, AFRESH_ANSWER_MS = 2000, AFRESH_SOON_MS = 5000;
// After a fall to under FLOOR_KBPS the size comes back with the speed, at the first clean report where little goes out (no scroll that would
// stand still for it), FELL_FOR_MS long. By ResolutionGovernor.update's readings a phone's link of 3 Mbit/s, back at 2 after 2 to 5 s,
// had its picture small for 12 to 17 (WebKit, 30 December 2026).
const FELL_FOR_MS = 30_000, FELL_QUIET = 0.4, FELL_STEP = 1.25;

// --- the sender ---

// One per viewer session. Nothing goes out until start() (called once the viewer has signed in).
export class MediaSender {
  constructor({ video, audio, quality = DEFAULT_QUALITY, log = null, onKeyframe = () => {}, onBitrate = () => {},
    onSlow = () => {}, echo = null, ask = null, nudge = () => {}, spares = null, now = () => Date.now() }) {
    this.video = video;   // werift RTCRtpSender (or anything with sendRtp, ssrc and the feedback events)
    this.audio = audio;
    this.log = log;
    this.onKeyframe = onKeyframe;
    this.askWaits = false; // the next whole picture is asked for by a timer, for pictures that can't be shown without one (pushVideo)
    this.onSlow = onSlow; // (kbps, sure) what a slow link gets from now on, said by the first picture while still on its way; true: another size
    this.crawling = false; // told so since the target fell under FLOOR_KBPS (_crawlSize)
    // (The spare packets are part of the bitrate: the picture gets that much less.)
    this.encodeAt = kbps => onBitrate(this._encoderPart(kbps));
    this.watch = { n: 0, sentAt: -Infinity, out: new Map(), rtts: [], took: [], worst: 0, eased: null, timer: null }; // see WATCH_ECHO
    this.sentBytes = 0;  // of video, ever
    this.now = now;
    this.echo = echo;     // (n) sends the viewer a message it sends straight back (noteEcho), or null
    this.spares = spares; // { type, ssrc }: how this viewer takes spare packets (fec.mjs), or null
    this.spareSeq = randomU16();
    this._noSpares();
    this.ask = ask;       // (answered) asks the viewer's browser whether it is there, see ASK_EVERY_MS; or null
    this.nudge = nudge;   // sends again at once what the viewer has not confirmed
    this.swift = { kbps: 0, notBefore: 0, rest: SWIFT_REST_MS }; // see SWIFT_MS
    this.echoing = null;  // the one on its way: { n, at, bytes, from }
    this.answered = null; // the first pictures' cut, until what was sent before it is past: see _lossOver
    this.firsts = null;   // the echoes behind a session's first pictures, with nothing remembered: see _judgeFirst
    this.stillPoor = false; // the last one said the link is no better than remembered
    this.leads = 0;
    this.opening = null; // the first whole picture of a session, while it tells how fast the link is: see OPEN_BYTES
    this.opened = false;
    this.haste = 1;      // times the target: how fast a whole picture leaves on a link that crawls, see HURRY_EVERY_MS
    this.hurried = null; // that picture
    this.again = null;   // the last whole picture since, while a slow link is taken at its word: see _againFrom
    this.afresh = { best: 0, bestAt: 0, wait: AFRESH_MS, at: -Infinity, rose: -Infinity, sized: -Infinity, run: null, n: 0, poorAt: 0, doubted: -Infinity, fellAt: -Infinity, fit: 0 }; // see AFRESH_MS
    this.linkKbps = 0; // what a probe found the link to carry, 0: more than it was sent at, or not known (HELD_UP)
    this.probe = { size: PROBE_BYTES, sent: 0, from: 0 }; // what is sent faster than that to find out: see PROBE_BYTES
    this.enabled = false;
    this.waitingForKeyframe = true;
    this.lastKeyframeAsk = -Infinity;
    this.refusedAt = -Infinity; // when the browser last had a whole picture and couldn't show it (_refused)
    this.stuck = false;      // the next whole picture is for a viewer that can't show what it gets
    this.bigGone = null;     // when the last big picture's last packet left
    this.arrived = 0;        // the echo behind a keyframe with pictures piled up behind it: see PILED_UP
    this.missedAt = -Infinity; // when the browser last said packets are missing
    this.quality = QUALITY[quality] ? quality : DEFAULT_QUALITY;
    this.droppedAt = -Infinity; // when the pacer last dropped what it held because the link couldn't keep up
    this.recent = [];   // [time, bytes] of video packets sent in the last second
    this.recentBytes = 0;
    this.arrivals = [];    // [{ t, got }]: the browser's reports of more packets there, the last ARRIVED_KEEP_MS
    this.packetBytes = 0;  // what one of them holds, about
    this.shown = []; // { t, kbps }: what a few packets once more came through at, see SHOWN_MS
    this.bitrate = this._newBitrate();
    this.pacer = new Pacer({
      // (The first pictures of a session going by a poor link remembered are sent faster than that: they are what tells
      // whether the link is still poor, see _probed. Until one says it is: on a 600 kbit/s link each big picture after it,
      // sent at 4 Mbit/s, filled the buffer, and the picture stood still for 2.6 s in 20 instead of 0.8.)
      rateKbps: () => (this._probing() ? Math.max(this.bitrate.target, MEASURE_KBPS) : this.bitrate.target),
      send: (p, f) => { f.sentFrom ??= this.now(); this._probeFrom(f); this._openFrom(f); this._againFrom(f); this._hurryFrom(f); this._sendVideoPacket(p, f); this._probed(p.payload.length, f); this._openSent(p.payload.length, f); this._againSent(p.payload.length, f); },
      patient: () => !!this.opening || this.pacer.crawls() || this.bitrate.earlyVerdict || (this.bitrate.ceilingHinted && !this.bitrate.lastDecrease),
      capKbps: f => this._openCap(f),
      haste: () => this.haste,
      testing: f => this.bitrate.earlyVerdict && !!this.echo && this._mayAskAgain(f) && !(this.again?.of === f && this.again.sent >= PROBE_BYTES), // (_againFrom)
      measured: () => this._justRead(),
      roomKbps: f => {
        // (Only until this session has found its own limit. With pages held to that as well, a 3 Mbit/s link lost less, and
        // still showed fewer pictures, the slowest twentieth of them 100 ms later: real.bench.mjs, 24 December 2026.)
        const b = this.bitrate;
        if (b.earlyVerdict) return this.again?.of === f && this.again.sent < PROBE_BYTES ? 0 : b.ceiling * 0.95;
        return !this.pacer.patient() || this._probing() ? 0 : this.linkKbps ? this.linkKbps * 0.95 : b.room * ROOM_OVER;
      },
      onSent: f => { if (f.keyframe || this.pacer.whole(f)) this.bigGone = { at: this.now(), until: this._thereBy(f), keyframe: f.keyframe, seq: this.vseq, lost: this.received?.at(-1)?.lost ?? 0 }; this._waitArrived(f); this._measure(f); this._watchBehind(f.bytes); },
      swiftKbps: () => (this.bitrate.unspent ? this.swift.kbps : 0),
      onOverflow: (freshKeyframe) => {
        this.droppedAt = now();
        if (freshKeyframe) return;
        this.waitingForKeyframe = true;
        this.askKeyframe('queue overflow');
      },
    });
    this.vclock = new VideoClock();
    this.aclock = new AudioClock();
    this.vseq = randomU16();
    this.begun = false;      // the first whole picture was put in its order (startSafely)
    this.aseq = randomU16();
    this.counters = { since: now(), bytes: 0, frames: 0 };
    // encoded: every frame the encoder gave while sending, sent or not (dropped by the pacer, or before a keyframe).
    this.cameGaps = new Gaps();
    this.leftGaps = new Gaps();
    this.totals = { videoPackets: 0, videoFrames: 0, encoded: 0, audioPackets: 0, keyframes: 0, plis: 0, resent: 0, spares: 0 };
    this.asked = { t: now(), n: 0, sent: 0, bytes: 0, frames: 0 }; // see _judgeAsked
    this.recentResendBytes = 0;
    this.missingBytes = 0; // of video packets asked for again, ever
    // werift sends a packet again each time it is asked for, however often and however full the link: they all go through
    // _resend instead. (Its handler does nothing else with these requests that is used here.)
    const handle = video?.handleRtcpPacket;
    if (typeof handle === 'function') {
      video.handleRtcpPacket = p => {
        if (p?.type === RtcpTransportLayerFeedback.type && p.feedback?.count === GenericNack.count) this._onRtcp(p);
        else return handle.call(video, p);
      };
    }
    this.history = new Array(RESEND_HISTORY); // what werift sent for each sequence number: { pkt, at, resentAt, times }
    this.wholeFrom = null;   // the first number of the last whole picture
    this.resendSince = -Infinity;
    this.resendBytes = 0;
    this.twiceBytes = 0;
    this.subs = [];
    if (video?.onPictureLossIndication) {
      this.subs.push(video.onPictureLossIndication.subscribe(() => {
        this.totals.plis++;
        this.askKeyframe('browser asked (PLI)', true);
      }));
    }
    if (video?.onRtcp) this.subs.push(video.onRtcp.subscribe(p => this._onRtcp(p)));
  }

  start() {
    if (this.enabled) return;
    this.enabled = true;
    this.waitingForKeyframe = true;
    this.counters = { since: this.now(), bytes: 0, frames: 0 };
    this._askFirsts();
    this.askKeyframe('session started');
  }

  // `base`: how long an empty round trip takes, ms, when that is known (a screen that starts to move: see _untried).
  _askFirsts(base = 0) {
    if (!this.echo) return;
    this.firsts = { at: this.now(), out: new Map([[0, { from: this.now(), bytes: 0 }]]), n: 0, rtts: [], rates: [], gaps: [], first: Infinity, firstLate: 0, last: 0, sent: this.sentBytes, packets: this.totals.videoPackets, seq: this.vseq, lastAsked: this.vseq, began: 0, missed: 0 };
    if (base) { this.firsts.out.clear(); this.firsts.rtts.push(base); this.firsts.base = base; } else this.echo(0);
  }

  _newBitrate() {
    return new BitrateController({
      preset: QUALITY[this.quality], now: this.now, provenSince: (from, held) => Math.max(0, ...this.shown.filter(x => (held ? this.now() - x.t < SHOWN_MS : x.t >= from)).map(x => x.kbps)),
      sentKbps: () => this.sentKbps(), receivedKbps: () => this.receivedKbps(), crawlKbps: () => this._crawlKbps(), floor: RTP_FLOOR_KBPS,
      holdingBack: () => this.waitingForKeyframe || this.now() - this.droppedAt < 1000,
      onTarget: kbps => {
        // Why the picture got sharper or blurrier, in host.log: without it a collapse can't be told from a slow link.
        this.log?.info(`bitrate ${kbps} kbit/s (${this.bitrate?.why ?? 'start'}; sending ${Math.round(this.sentKbps() ?? 0)})`);
        this.encodeAt(kbps);
        this._crawlSize();
      },
      onHold: why => this.log?.info(`bitrate held at ${this.bitrate.target} kbit/s (${why}; sending ${Math.round(this.sentKbps() ?? 0)})`),
    });
  }

  // Another link than the one known: a new path (from Wi-Fi to a phone's network), or a page back in sight after a while. As a
  // session starts with nothing remembered. Going on from what the old one had come to, a phone that left its Wi-Fi was held to
  // what that carried as it died (1.8 Mbit/s), then cut for losses that were still the old one's, and twice for a "queue" that
  // was only the new network's longer round trip: 253 kbit/s after 5 s. Back in sight 90 s later it stood at 120, 640 x 416,
  // and had come to 588 after 20 s (host.log, 27 December 2026). The caller asks for the whole picture to go on from.
  _encoderPart(kbps) {
    const to = this.watch?.eased ? Math.min(kbps, this.watch.eased.kbps) : kbps;
    return this.sparing ? Math.round(to * (1 - this.spareShare)) : to;
  }

  // What the encoder may use just now (a new capture is told this: with the whole target the spare packets went on top).
  get encodeKbps() { return this._encoderPart(this.bitrate.target); }

  startAgain(why) {
    if (!this.enabled) return;
    const t = this.now(), w = this.watch;
    clearTimeout(w.timer);
    this.watch = { n: w.n, sentAt: -Infinity, out: new Map(), rtts: [], took: w.took, worst: w.worst, eased: null, timer: null };
    this.swift = { kbps: 0, notBefore: 0, rest: SWIFT_REST_MS };
    this.echoing = this.echoing && { n: this.echoing.n, at: -Infinity, done: true }; // (its number goes on: an old answer may still come)
    this.opening = this.again = null;
    this.opened = this.stillPoor = this.crawling = false;
    this.linkKbps = 0;
    this.probe = { size: PROBE_BYTES, sent: 0, from: 0 };
    this.afresh = { best: 0, bestAt: 0, wait: AFRESH_MS, at: -Infinity, rose: -Infinity, sized: -Infinity, run: null, n: this.afresh.n, poorAt: 0, doubted: -Infinity, fellAt: -Infinity, fit: 0 };
    this.shown = [];
    this.received = [];
    this.lossBase = null;
    this.answered = { t, seq: this.vseq }; // what was sent before says nothing of this one
    this.asked = { t, n: 0, sent: this.totals.videoPackets, bytes: this.sentBytes, frames: this.totals.videoFrames };
    this._noSpares();
    this.pacer.clear();
    this.waitingForKeyframe = true;
    this.bitrate = this._newBitrate();
    this._askFirsts();
    this.log?.info(`bitrate ${this.bitrate.target} kbit/s (${why}: starting again)`);
    this.encodeAt(this.bitrate.target);
  }

  _probing() {
    return !!this.echo && this.bitrate.ceilingHinted && !this.bitrate.lastDecrease && !this.stillPoor && !this.linkKbps && this.probe.sent < this._probeSize();
  }

  _probeSize() { return Math.min(this.probe.size, this.probe.size / PROBE_BYTES * this.bitrate.room * PROBE_MS / 8); }

  _waitArrived(f) {
    if (!f.keyframe || !this.pacer.piled || !this.echo) return;
    this.arrived = LEAD_ECHO + ++this.leads;
    this.pacer.nextAt = this.pacer.now() + ARRIVED_MS;
    this.echo(this.arrived);
  }

  // Before and after each packet of the first whole picture (OPEN_BYTES).
  _openFrom(f) {
    const b = this.bitrate, t = this.now(), o = this.opening;
    // A smaller picture took its place (onSlow): what is known by now has to do.
    if (o && o.of !== f && !o.known && !o.ask.behind) this._openKnown(o.read);
    if (this.opened || !this.echo || f.bytes < OPEN_BYTES || f.next > 1) return;
    this.opened = true;
    if (b.ceilingHinted || b.lastDecrease || !this.firsts || t - this.firsts.at > FIRST_MS) return;
    this.opening = { of: f, cap: 0, read: 0, known: false, pace: this.pacer._bytesPerMs(f) * 8 };
    this._openAsk(PROBE_BYTES);
    if (TELL_AT_ONCE) this.encodeAt(Math.min(OPEN_KBPS, b.target));
  }

  // The next `size` bytes at full pace, an echo ahead of them and one behind.
  _openAsk(size) {
    this.opening.cap = 0;
    this.opening.ask = { size, sent: 0, lead: LEAD_ECHO + ++this.leads, from: this.now(), leadAt: 0, behind: 0, at: 0 };
    this.echo(this.opening.ask.lead);
  }

  _openSent(bytes, f) {
    const o = this.opening, a = o?.ask;
    if (o?.of !== f) return;
    a.sent += bytes;
    if (!a.behind && a.sent >= a.size) {
      Object.assign(a, { behind: LEAD_ECHO + ++this.leads, at: this.now(), bytes: a.sent });
      o.cap = Math.max(OPEN_KBPS, o.read * 0.95);
      this.echo(a.behind);
    }
    if (o.known && f.next >= f.packets.length) this.opening = null;
  }

  _openCap(f) {
    const o = this.opening;
    if (o?.ask.behind && !o.known && this.now() - o.ask.at > OPEN_MS) this._openKnown(o.read); // no answer: as before
    return this.opening && (f === o.of || !o.known) ? o.cap : 0;
  }

  // A page busy starting up, or Wi-Fi holding things back, makes a fast link look slow: asked once more, with less, and the
  // better reading counts. (A slow link says the same again.)
  _openEcho(n) {
    const o = this.opening, a = o?.ask, t = this.now();
    if (!a || (n !== a.lead && n !== a.behind)) return false;
    if (n === a.lead) { a.leadAt = t; return true; }
    if (o.known) return true;
    const kbps = a.bytes * 8 / Math.max(1, t - (a.leadAt || a.from));
    if (kbps >= o.pace * HELD_UP) this._openKnown(0);
    else if (!o.read && o.of.packets.length - o.of.next > OPEN_AGAIN / RTP_MTU + 1) {
      o.read = kbps;
      const to = Math.round(Math.min(this.bitrate.target, kbps * MEASURED_SHARE));
      this.encodeAt(to);
      this._openAsk(OPEN_AGAIN);
      this.onSlow(to, false); // (now: with the second answer, most of the big picture is gone already)
    }
    else this._openKnown(Math.max(kbps, o.read));
    return true;
  }

  // A link its first pictures said is slow, and nothing since has said otherwise (earlyVerdict): whole pictures go no faster
  // than that. At 2.5 times the bitrate the page after the first lost 37% of its packets at 1.5 Mbit/s, and the picture stood
  // still for 2 s. But their first PROBE_BYTES do go faster, between two echoes: or a fast link taken for a slow one, a
  // phone's page having been busy, would never show that it isn't.
  // (Not each of them: the sharpening of a still page is ten pictures of 11 to 42 KB in a row, and nearly all of it went at that pace. At
  // 1.5 Mbit/s over a hundred packets were lost to it, a second into every session, and the picture stood still for 2.9 s of the first 12. With
  // one try, and every picture held to the reading: 9 packets, 1.1 s. Each packet traced and mini-starts.sh, 1 January 2027.)
  // (For the sharpening only. Held so in the scroll after it, the pictures queued up to 310 ms here instead of on the link, where
  // nothing saw it and cut: 1.4 and 2.1 s still at 1.7 Mbit/s, WebKit.)
  _mayAskAgain(f) { return this.again?.of === f || !this._justRead() || this.now() - (this.again?.from ?? -Infinity) >= AGAIN_EVERY_MS; }

  _justRead() { return this.bitrate.earlyVerdict && this.now() - this.bitrate.earlyAt < JUST_READ_MS; }

  _againFrom(f) {
    if (this.opening?.known && this.opening.of !== f) this.opening = null; // (a smaller picture took its place: onSlow)
    if (this.again?.of === f || !this.echo || this.opening || f.next > 1 || !this.bitrate.earlyVerdict || !this.pacer.whole(f) || !this._mayAskAgain(f)) return;
    this.again = { of: f, sent: 0, lead: LEAD_ECHO + ++this.leads, leadAt: 0, from: this.now() };
    this.echo(this.again.lead);
  }

  // See HURRY_EVERY_MS.
  _hurryFrom(f) {
    if (this.hurried === f || !this.ask || !this.pacer.crawls() || !this.pacer.whole(f)) return;
    this.hurried = f;
    this.haste = 1;
    this._hurryAsk(f);
  }

  _hurryAsk(f) {
    const base = this._watchBase();
    if (this.hurried !== f || !this.enabled || !Number.isFinite(base) || !this.pacer.crawls() || this.pacer.queue[0] !== f) {
      if (this.hurried === f) this.haste = 1;
      return;
    }
    const at = this.now();
    let back = false;
    this.ask(() => {
      if (back || this.hurried !== f) return;
      back = true;
      const late = this.now() - at - base > HURRY_LATE_MS + this.bitrate.noiseMs;
      this.haste = late ? 1 : Math.min(HURRY_MOST, this.haste * 2);
    });
    setTimeout(() => {
      if (!back && this.hurried === f) { back = true; this.haste = 1; }
      this._hurryAsk(f);
    }, Math.max(HURRY_EVERY_MS, base + HURRY_LATE_MS * 2)).unref?.();
  }

  _againSent(bytes, f) {
    const a = this.again;
    if (a?.of !== f || a.sent >= PROBE_BYTES) return;
    a.sent += bytes;
    if (a.sent >= PROBE_BYTES) this._askBehind(a.sent, a.from, a);
  }

  // The link takes `kbps`, or as much as it was sent (0).
  _openKnown(kbps) {
    const o = this.opening, b = this.bitrate;
    Object.assign(o, { known: true, cap: kbps * 0.95 });
    if (o.of.next >= o.of.packets.length) this.opening = null;
    if (kbps && b.noteMeasured(kbps)) {
      this.answered = { t: this.now(), seq: this.vseq };
    } else if (TELL_AT_ONCE || o.read) this.encodeAt(b.target);
    if (o.read) this.onSlow(b.target); // (or it wasn't slow after all)
  }

  // Part of a big picture is enough to find out with: one echo goes ahead of it and one right behind, and the rest at what
  // is known until that is back. The time between the two is the link's; the way there and back is in neither (as part of
  // it, 9 kB on a good link 40 ms away looked like 1.2 Mbit/s).
  _probed(bytes, f) {
    if (!this._probing() || f.bytes < PROOF_BYTES) return;
    const p = this.probe;
    p.sent += bytes;
    if (p.sent < this._probeSize()) return;
    this._askBehind(p.sent, p.from, p);
  }

  // Before a picture's next packet goes.
  _probeFrom(f) {
    const p = this.probe;
    if (p.of === f || !this._probing() || f.bytes < PROOF_BYTES) return;
    Object.assign(p, { sent: 0, from: this.now(), of: f, lead: LEAD_ECHO + ++this.leads, leadAt: 0, pace: this.pacer.rateKbps() * this.pacer.burst });
    this.echo(p.lead);
  }

  _askBehind(bytes, from, probe = null) {
    this.echoing = { n: (this.echoing?.n ?? 0) + 1, at: this.now(), bytes, from, probe };
    this.echo(this.echoing.n);
  }

  // Somebody reads, then scrolls: the session's first pictures were small ones and said nothing, and nothing since has shown that
  // the link carries the target. The pictures now are its first real ones, and are judged as those are. Without it, on a
  // 3 Mbit/s link each scroll began with pictures 0.4 s old and then stood still for 1.3 to 1.7 s, until the browser
  // asked (tests/e2e/latency.bench.mjs, PERCH_SYNTHETIC_READING=1, 29 December 2026).
  // What it carried before a quiet spell says little too: with the way down from 30 to 1.5 Mbit/s while somebody read, nothing
  // was asked in 7 of 20 sessions, as it had carried 4 in its first second, and the next scroll stood still for up to 9.5 s
  // (the same with a page of type, 1 January 2027).
  _untried(t) {
    const q = this.firsts, b = this.bitrate;
    return !!q && t - q.at > FIRST_MS && !b.spent && !b.ceilingHinted && this.watch.rtts.length >= WATCH_KNOWN
      && (this.afresh.best < b.target * UNTRIED || t - this.afresh.bestAt > UNTRIED_MS) && (this.sentKbps() ?? 0) < b.target * STILL_OFFERED;
  }

  // While going by the viewer's memory of a poor link: a message right behind a picture big enough to tell comes back once
  // the picture is through, so the link carries at least the picture in that time (over the relay, the acks say it).
  _measure(f) {
    const early = this.bitrate.earlyVerdict; // (the first pictures' reading is held to what comes after it: noteQuicker)
    if (!this.echo || (this.bitrate.spent && !early) || f.bytes < PROOF_BYTES) return;
    const t = this.now();
    if (!this.bitrate.ceilingHinted && !early) {
      if (this._untried(t)) this._askFirsts(this._watchBase());
      const q = this.firsts;
      if (!q || q.n >= FIRST_ECHOES || t - q.at > FIRST_MS) {
        if (!this.pacer.whole(f) || !this.bitrate.unspent || t < this.swift.notBefore || (this.echoing && t - this.echoing.at < 1000)) return;
        this.echoing = { n: (this.echoing?.n ?? 0) + 1, at: t, sentAt: t, bytes: f.bytes, from: f.sentFrom, pace: this.pacer._bytesPerMs(f) * 8 };
        this.echo(this.echoing.n);
        return;
      }
      q.began ||= f.sentFrom;
      // (All that went out since the picture asked behind before this one: the small ones between are in the time it takes, too. Without
      // them the start of a scroll, 10.7 kB in 377 ms, had a link of 1000 kbit/s read as 226 in the middle of a session: read as 121 to 593
      // in 6 of 14 sessions of a minute. Both ways on the same pictures: 5 of 21 readings differ, each nearer with them. 1 January 2027.)
      const bytes = q.upto === undefined ? f.bytes : Math.max(f.bytes, this.sentBytes - q.upto);
      q.upto = this.sentBytes;
      q.n++;
      // (The numbers run on: another round may begin while answers of the last one are still on their way.)
      this.firstEcho = (this.firstEcho ?? 0) - 1;
      q.out.set(this.firstEcho, { from: f.sentFrom, bytes, sentAt: t, pace: this.pacer.whole(f) ? this.pacer._bytesPerMs(f) * 8 : 0 });
      this.echo(this.firstEcho);
      return;
    }
    if (this.echoing && t - this.echoing.at < 1000) return;
    const p = this.probe;
    if (p.of === f && p.sent >= PROOF_BYTES && this._probing()) this._askBehind(p.sent, p.from, p); // (it ended within the probe)
    else this._askBehind(f.bytes, f.sentFrom);
  }

  // --- a link that suddenly carries less: see WATCH_ECHO ---

  _watchBehind(bytes) {
    const w = this.watch, t = this.now();
    if (!this.echo || w.out.size || t - w.sentAt < WATCH_EVERY_MS) return;
    this._watchAsk(t);
    if (w.eased || w.rtts.length < WATCH_KNOWN) return;
    clearTimeout(w.timer);
    w.timer = setTimeout(() => this._watchLate(), this._watchBase() + this.bitrate.noiseMs + this._watchAllow() + bytes * 8 / this.bitrate.target);
    w.timer.unref?.();
  }

  _watchAsk(t) {
    const w = this.watch;
    w.sentAt = t;
    w.out.set(WATCH_ECHO + ++w.n, { at: t, bytes: this.sentBytes });
    this.echo(WATCH_ECHO + w.n);
  }

  // At each report of the browser's: see AFRESH_MS.
  _tryAfresh(fractionLost) {
    const a = this.afresh, b = this.bitrate, t = this.now();
    if (b.target < FLOOR_KBPS && b.cutFrom >= FLOOR_KBPS * 1.5) { a.fellAt = t; a.fit = FLOOR_KBPS; }
    else if (fractionLost === 0 && t - a.fellAt < FELL_FOR_MS && b.target >= a.fit * FELL_STEP && t - b.lastDecrease > 1000
      && b.queueMs < QUEUE_HINT_MS && (this.sentKbps() ?? 0) < b.target * FELL_QUIET) { a.fit = b.target; this.onSlow(b.target, true); }
    // (A small queue doesn't count: this little going out makes none, and a network whose round trip has grown by 30 ms looks like one
    // for the 20 s of RTT_WINDOW_MS.)
    if (fractionLost !== 0) return;
    if (this.echo && this.enabled && b.doubtAt > a.doubted && !this.watch.eased) { a.doubted = b.doubtAt; this._burst(true, 0, b.target < FEELER_UNDER); return; }
    if (b.queueMs >= QUEUE_FULL_MS) return;
    const sent = this.sentKbps() ?? 0;
    if (sent > a.best || t - a.bestAt > BEST_OVER_MS) Object.assign(a, { best: sent, bestAt: t });
    if (b.lastDecrease) a.poorAt = 0; // (this session's own findings, from here on)
    else if (b.ceilingHinted && !a.poorAt) a.poorAt = t;
    if (!this.echo || !this.enabled || !(b.lastDecrease || a.poorAt)) return;
    const held = b.heldFor(HELD_MS);
    const known = a.poorAt || b.earlyVerdict || held ? b.preset.kbps : a.best, near = b.target >= known * AFRESH_UNDER;
    const calm = near && b.target < b.preset.kbps * AFRESH_UNDER
      && t - b.lastDecrease > (b.ceilingFound && !b.ceilingHinted && !b.ceilingGuessed ? HELD_MS : CALM_MS);
    if (near) {
      // (Up there, and the report after it clean: the size that goes with it at once, not two or three readings later.)
      if (a.rose > a.sized && b.lastDecrease < a.rose) { a.sized = a.rose; this.onSlow(b.target, true); }
      if (!calm && t - b.lastDecrease > AFRESH_SOON_MS) a.wait = AFRESH_MS;
      if (!calm) return;
    }
    if (a.run && t - a.run.at < AFRESH_ANSWER_MS) return;
    // (A cut soon after it rose: it was too much after all.)
    if (b.lastDecrease > a.rose && b.lastDecrease - a.rose < AFRESH_SOON_MS) { a.rose = -Infinity; a.wait = Math.min(AFRESH_MAX_MS, a.wait * 2); }
    // (Busy with what it was given, a link that is as poor as remembered is still taking the first picture: a burst on top made
    // the picture stand still for 4-5 s at 300 kbit/s, for 0.3-1.7 without.)
    // (Unless its first picture has shown it is not: sharpening that one keeps it busy for its first 2 to 4 s, and the picture was 960 wide
    // for as long on a link of 8 Mbit/s that was remembered as 300 kbit/s: WebKit, 30 December 2026.)
    if (a.poorAt && (sent > b.target * AFRESH_IDLE && !b.notAsPoor || b.queueMs >= QUEUE_HINT_MS)) return;
    if ((held || calm) && (sent > b.target * AFRESH_IDLE || b.queueMs >= QUEUE_HINT_MS || (held && t - a.at < HELD_MS))) return;
    if (t - b.lastDecrease < a.wait || (t - a.at < a.wait && a.at !== a.rose)) return;
    this._burst(false, calm ? b.preset.kbps : known, true);
  }

  // A few of the last packets once more, between two echoes. `feeler`: only a quarter of them, to see whether the rest is worth it.
  _burst(doubt, best = 0, feeler = false) {
    const a = this.afresh, b = this.bitrate, t = this.now();
    const transport = this.video.dtlsTransport, last = [];
    for (let i = 0; i < WERIFT_HISTORY; i++) {
      const seq = (this.vseq - i) & 0xffff, h = this.history[seq % RESEND_HISTORY];
      if (h?.pkt.header.sequenceNumber === seq && h.pkt.payload.length > 200) last.push(h.pkt);
    }
    if (!transport?.sendRtp || !last.length) return;
    const size = Math.max(PROOF_BYTES, Math.min(PROBE_BYTES, b.target * PROBE_MS / 8) * (feeler ? FEELER_SHARE : 1));
    if (!doubt) a.at = t;
    a.run = { at: t, best, doubt, feeler, lead: AFRESH_ECHO + ++a.n, behind: AFRESH_ECHO + ++a.n, bytes: 0, leadAt: 0 };
    this.echo(a.run.lead);
    for (let i = 0; a.run.bytes < size; i++) {
      const pkt = last[i % last.length];
      a.run.bytes += pkt.payload.length;
      transport.sendRtp(pkt.payload, pkt.header)?.catch?.(() => {});
    }
    this.echo(a.run.behind);
  }

  _afreshEcho(n) {
    const a = this.afresh, r = a.run, t = this.now();
    if (n === r?.lead) { r.leadAt = t; return; }
    if (n !== r?.behind) return;
    a.run = null;
    if (this.bitrate.lastDecrease > r.at) return;
    // (The one ahead lost or held up, the two come back together: 24 kB in no time, on a link of 3 Mbit/s. So never less than
    // the whole of it took over an empty round trip.)
    const whole = t - r.at, empty = this.watch.rtts.length ? this._watchBase() : whole / 2;
    const took = Math.max(1, t - (r.leadAt || r.at), whole - empty), b = this.bitrate;
    if (r.feeler && !r.doubt && r.bytes * 8 / took >= b.target * FEELER_OVER) { this._burst(false, r.best); return; }
    const kbps = r.bytes * 8 / (took + (r.feeler ? FEELER_SLACK_MS : 0));
    // (The few as well: they never look faster than the link is. Without, a scroll on a link of 1 Mbit/s was cut to 390-440 in three of
    // four sessions in WebKit, which delays more: tools/reading-webkit.mjs, 30 December 2026.)
    this.shown = this.shown.filter(s => t - s.t < SHOWN_MS && s.kbps > kbps);
    this.shown.push({ t, kbps });
    // (What the few showed is enough here: all of them were 240 ms of a slow link, in the middle of a scroll.)
    if (r.doubt) { b._takeBack(t); return; }
    if (r.feeler) { a.wait = Math.min(AFRESH_MAX_MS, a.wait * 2); return; }
    if (this.bitrate.noteAfresh(kbps, r.best)) {
      a.at = a.rose = t;
      // (Started small for a link that was poor last time: the size as well, not four to seven seconds into the session.)
      if (a.poorAt) { a.sized = t; this.onSlow(this.bitrate.target, true); }
      // (That is an answer. The first pictures, still being judged, took back what it gave: 2784 to 420, 0.4 s later.)
      this._firstsOver();
    }
    else a.wait = Math.min(AFRESH_MAX_MS, a.wait * 2);
  }

  // How much later than usual the echoes of the last second came back, ms: the middle one of them against the middle one of all that are kept
  // (so a link whose round trips vary all the time isn't late, and nothing is for good). The browser's reports give a round trip a second:
  // on a 3 Mbit/s link they said nothing queued while pictures came 140 to 340 ms late, and the bitrate went from 3.3 to 3.8 Mbit/s.
  _echoesLate() {
    const mid = a => a.sort((x, y) => x - y)[a.length >> 1], t = this.now(), took = this.watch.took;
    if (took.length < WATCH_KNOWN * 2) return 0;
    const last = took.filter(([at]) => t - at <= 1000).map(([, ms]) => ms), usual = mid(took.map(([, ms]) => ms));
    // (One is out at a time: those that take 400 ms are never three in a second, and a link that far behind counted as clean.)
    if (last.length && last.at(-1) - usual >= ECHO_LATE_MS) return last.at(-1) - usual;
    return last.length < 3 ? 0 : mid(last) - usual;
  }

  _watchBase() { return Math.min(...this.watch.rtts.map(r => r[1])); }

  // Sending about what this link is known to run out at, it is its own buffer that fills now and then, as ever: with
  // WATCH_LATE_MS there too, three false alarms in 72 s on a steady 3 Mbit/s link (real.bench.mjs, 26 December 2026).
  _watchAllow() { return this.sentKbps() <= this.bitrate.room * WATCH_KNOWN_OVER ? WATCH_LATE_MS * 2 : WATCH_LATE_MS; }

  _watchLate() {
    const w = this.watch, t = this.now(), sent = this.sentKbps();
    if (!this.enabled || !w.out.size || w.eased || sent < WATCH_BUSY_KBPS) return;
    w.eased = { t, first: null, cut: false, sent, allow: this._watchAllow(), kbps: Math.max(EASE_KBPS, Math.round(sent * EASE_SHARE)) };
    const z = w.eased;
    const hold = setTimeout(() => { if (w.eased === z && !z.first && this.enabled) this._hold(); }, EASE_HOLD_MS);
    hold.unref?.();
    this._watchMost(EASE_MOST_MS);
    this.encodeAt(this.bitrate.target);
    this._watchAsk(t);
    this._askOn(z);
  }

  // See ASK_EVERY_MS.
  _askOn(z) {
    if (!this.ask || !this.enabled || this.watch.eased !== z) return;
    this._askOnce(z);
    setTimeout(() => this._askOn(z), ASK_EVERY_MS).unref?.();
  }

  _askOnce(z) {
    const q = { at: this.now(), bytes: this.sentBytes };
    this.ask?.(() => this._askedBack(z, q));
  }

  _askedBack(z, q) {
    const w = this.watch, t = this.now();
    if (!this.enabled || w.eased !== z) return;
    q.back = t;
    if (t - q.at - this._watchBase() >= ASK_LATE_MS + this.bitrate.noiseMs) z.queued ??= { t, bytes: q.bytes, missing: this.missingBytes };
    if (z.queued || z.first) { setTimeout(() => this._askedLate(z, q), ASK_AHEAD_MS).unref?.(); return; }
    this.log?.info(`nothing came back for ${Math.round(t - z.t + z.allow)} ms: the link is there again`);
    this.nudge();
    if (!z.held && q.at - z.t > ASK_EVERY_MS * 1.5) this._hold(); // (two questions lost: so are the last pictures, and a whole one is sooner than all of those again)
    this._watchOver();
  }

  // An answer with a queue on the way, or after an echo: those sent before the question have had the time to be back too.
  _askedLate(z, q) {
    const w = this.watch;
    if (!this.enabled || w.eased !== z) return;
    if (!(q.at < z.nudged) && [...w.out.values()].some(e => e.at <= q.at)) { z.nudged = this.now(); this.nudge(); } // (lost)
    if (!z.queued) { this._watchOver(); return; }
    // All that waited is through. No echo said how fast: lost, as the buffer was full. (Sent again, they come together, which
    // says nothing: taken for a fast link, one that fell from 8 to 1 Mbit/s got everything again and stood still twice as long.)
    // The questions say it then, or it is a guess. (A fifth of what went out was one too: 211 and 377 on a link of 1000.) Too low: see SHOWN_MS.
    if (!z.held || q.at < z.heldAt) return;
    if (!z.judged) {
      const from = z.queued, through = q.bytes - from.bytes - (this.missingBytes - from.missing);
      const kbps = through >= PROOF_BYTES ? Math.min(z.sent, through * 8 / Math.max(1, q.back - from.t)) : this._arrivedKbps(z.t) ?? Math.max(z.kbps, Math.min(z.sent / 2, FULL_GUESS_KBPS));
      this.shown = [];
      z.cut = this.bitrate.noteDip(kbps, q.back - q.at - this._watchBase(), false);
      this.log?.info(`the echoes were lost in a full link: it carries about ${Math.round(kbps)} kbit/s now`);
    }
    this._watchOver();
  }

  _watchMost(ms) {
    const w = this.watch;
    clearTimeout(w.timer);
    w.timer = setTimeout(() => this._watchGiveUp(), ms);
    w.timer.unref?.();
  }

  _watchGiveUp() {
    const w = this.watch;
    if (!w.eased.first) w.rtts = []; // nothing came back at all: not again before the page answers as it did
    w.out.clear();
    this._watchOver();
  }

  // Under FLOOR_KBPS: the size that goes with it at once, with a whole picture of its own. Waiting for the next readings, one of the old size
  // went first, and at 150 kbit/s that alone took 3 to 4 s (WebKit, 30 December 2026). Once each time it falls that low
  // from well above: one that only starts there, by what the last session was like, is about to be found out.
  _crawlSize() {
    const b = this.bitrate, slow = b?.target < FLOOR_KBPS && b.cutFrom >= FLOOR_KBPS * 1.5;
    if (b?.target >= FLOOR_KBPS * 1.5) this.crawling = false;
    // (Not on the first pictures' word: the next one looks again, and home Wi-Fi was back within half a second of it in half the runs.)
    if (!slow || this.crawling || !this.enabled || this.opening || this.watch.eased || b.earlyVerdict) return false;
    this.crawling = true;
    return !!this.onSlow(b.target, true);
  }

  // The picture is started again, as the link's buffer is full (_firstIsSlow): that the echoes from before are late is known by
  // then. They had the new picture cleared away half-sent and another begun 0.4 s after it, and at 1.5 Mbit/s the scroll stood
  // still for 1.4 to 2 s (1 January 2027).
  _watchAnew() {
    const w = this.watch;
    clearTimeout(w.timer);
    w.out.clear();
    if (!w.eased) return;
    w.eased = null;
    this.encodeAt(this.bitrate.target);
  }

  _watchOver() {
    const held = this.watch.eased?.held;
    clearTimeout(this.watch.timer);
    this.watch.eased = null;
    this.encodeAt(this.bitrate.target);
    if (!held) return;
    // (What was lost before is not lost to the new rate.)
    this.answered = { t: this.now(), seq: this.vseq };
    this.asked = { t: this.now(), n: 0, sent: this.totals.videoPackets, bytes: this.sentBytes, frames: this.totals.videoFrames };
    clearTimeout(this.keyframeTimer);
    this.keyframeTimer = null;
    if (this._crawlSize()) { this.lastKeyframeAsk = this.now(); return; } // (it begins with a whole one)
    this._keyframeNow('the link is clear again');
  }

  // See EASE_HOLD_MS.
  _hold() {
    const w = this.watch;
    this.pacer.clear();
    this.waitingForKeyframe = true;
    this._watchAsk(this.now());
    w.eased.held = WATCH_ECHO + w.n;
    w.eased.last = this.vseq;
    w.eased.heldAt = this.now();
    this._askOnce(w.eased);
    this._watchMost(this.ask ? HOLD_ASKED_MS : HOLD_MOST_MS);
  }

  // Around a freeze the page noticed so long ago (it looks once a second): the longest gap between pictures coming from the
  // app, and between pictures leaving, ms. And the longest an echo took that came back around then (null: none did), beside
  // what one usually takes: the way there and back stood still too, or it was the viewer's own side.
  gapsAround(agoMs) {
    const t = this.now() - agoMs;
    const took = this.watch.took, then = took.filter(([at]) => at >= t - 1500 && at <= t + 100).map(([, ms]) => ms);
    const usual = took.map(([, ms]) => ms).sort((a, b) => a - b)[took.length >> 1];
    return {
      came: this.cameGaps.longest(t - 1500, t + 100), left: this.leftGaps.longest(t - 1500, t + 100),
      echo: then.length ? Math.round(Math.max(...then)) : null, usual: Math.round(usual ?? 0),
    };
  }

  // The longest an echo took since last asked, ms (0: none came back).
  takeSlowest() { const ms = this.watch.worst; this.watch.worst = 0; return ms; }

  _watchEcho(n) {
    const w = this.watch, e = w.out.get(n), t = this.now();
    if (!e) return;
    w.out.delete(n);
    const rtt = t - e.at;
    w.rtts.push([t, rtt]);
    w.worst = Math.max(w.worst, rtt);
    if (w.took.length >= WATCH_KNOWN * 2) this.bitrate.noteLate(rtt - w.took.map(([, ms]) => ms).sort((a, b) => a - b)[w.took.length >> 1]);
    w.took.push([t, rtt]);
    while (t - w.took[0][0] > TOOK_KEPT_MS) w.took.shift();
    while (w.rtts.length > WATCH_KNOWN && t - w.rtts[0][0] > WATCH_BASE_MS) w.rtts.shift();
    if (!w.eased) { clearTimeout(w.timer); return; }
    const z = w.eased, late = rtt - this._watchBase();
    if (e.at < z.nudged) return; // (sent again: when it came says nothing)
    if (!z.first) { z.first = { t, bytes: e.bytes, missing: this.missingBytes }; if (!w.out.size) this._watchAsk(t); return; }
    if (!z.judged) {
      z.judged = true;
      // (Less what the browser asked for again meanwhile: 1 Mbit/s was read as 1.3 to 1.9 with what its buffer had no room for.)
      const bytes = e.bytes - z.first.bytes, kbps = Math.max(0, bytes - (this.missingBytes - z.first.missing)) * 8 / Math.max(1, t - z.first.t);
      if (bytes >= PROOF_BYTES && late >= WATCH_STILL_MS && kbps < z.sent) { this.shown = []; z.cut = this.bitrate.noteDip(kbps, late); }
      if (z.cut && !z.held) this._hold();
      this.log?.info(`an echo ${Math.round(z.first.t - z.t + z.allow)} ms late: ${z.cut ? `the link carries ${Math.round(kbps)} kbit/s now` : 'a moment without the link'}`);
    }
    if (z.held) { if (n === z.held) this._watchOver(); }
    else this._watchOver();
  }

  noteEcho(n) {
    // (Without a number it answers "still there?", see Session._checkSilent; and `undefined` is also what no measurement waits for.)
    if (!Number.isFinite(n)) return;
    if (n <= 0) { this._judgeFirst(n); return; }
    if (n > AFRESH_ECHO) { this._afreshEcho(n); return; }
    if (n > WATCH_ECHO) { this._watchEcho(n); return; }
    if (n === this.arrived) { this.pacer.nextAt = Math.min(this.pacer.nextAt, this.pacer.now() + DECODER_READY_MS); return; }
    if (this._openEcho(n)) return;
    if (n === this.again?.lead) { this.again.leadAt = this.now(); return; }
    if (n === this.probe.lead) { this.probe.leadAt = this.now(); return; }
    const e = this.echoing;
    if (!e || e.n !== n || e.done) return;
    e.done = true;
    e.at = -Infinity; // the next may go at once
    if (e.pace) { this._judgeSwift(e); return; }
    // (At least half of the whole time: Wi-Fi holding the first one back brings the two together.)
    const t = this.now(), whole = t - e.from, took = e.probe?.leadAt ? Math.max(t - e.probe.leadAt, whole / 2) : whole;
    const before = this.bitrate.target, kbps = e.bytes * 8 / Math.max(1, took);
    if (this.bitrate.earlyVerdict) { this._quicker(kbps); return; }
    if (e.probe && e.probe === this.again) return; // (cut since: it says nothing more)
    const gap = e.probe?.leadAt ? e.bytes * 8 / Math.max(1, t - e.probe.leadAt) : 0, swift = gap > 0 && gap >= e.probe.pace * HELD_UP;
    if (gap && !swift) this.linkKbps = gap;
    this.bitrate.noteProven(kbps, this.bitrate.preset.kbps);
    // (Better than last time: the size that goes with it at once, too.)
    if (this.bitrate.target > before) this.onSlow(this.bitrate.target, true);
    this.stillPoor = this.bitrate.target <= before && !swift; // (far away it says little of how fast, but it went through: more, then)
    if (!this.stillPoor) this.probe = { size: this.probe.size * 2, sent: 0, from: 0 };
  }

  // Not the slow link it looked like: the size that goes with it at once, too. It came 6 s later, just as the reader began to
  // scroll, and the scroll stood still for it for 0.3 s (three of four sessions, latency.bench.mjs with `dip`, 30 December 2026).
  _quicker(kbps) {
    const b = this.bitrate, before = b.target;
    // (Cleared: what the first pictures said is answered too. With the next packet asked for again the same 5307 was read from them a second
    // time, 62 ms after the link was found good: at 4246 for 3.3 s, at home, 1 January 2027.)
    if (b.noteQuicker(kbps) && !b.ceiling) this._firstsOver();
    // (Later than that and in the middle of a scroll: once it has stopped, see ResolutionGovernor.update.)
    if (b.target > before && (this.now() - b.earlyAt < QUICKER_SOON_MS || this.sentKbps() < b.target * 0.4)) this.onSlow(b.target, true);
  }

  // The first pictures are judged no more; the next that are asked about are a scroll's (_untried).
  _firstsOver() { if (this.firsts) { this.firsts.at = -Infinity; this.firsts.out.clear(); } }

  // A whole new picture's echo: back within an empty round trip of its last packet, the link took it as fast as it went.
  _judgeSwift(e) {
    const rtts = this.bitrate.rtts, s = this.swift, t = this.now();
    if (!rtts.length || !this.bitrate.unspent) return;
    if (t - e.sentAt <= Math.min(...rtts.map(r => r[1])) * 1000 + SWIFT_LATE_MS) { s.kbps = Math.max(s.kbps, e.pace * 1.5); return; }
    Object.assign(s, { kbps: 0, notBefore: t + s.rest, rest: s.rest * 2 });
  }

  // The picture a session starts with is mostly a whole one: the page after it needn't go slowly to find out again. How long
  // an empty round trip takes isn't known yet, and the session's first echo takes 17-66 ms on real Windows whatever the link
  // (24 December 2026): one back at once will do, and any other waits for one behind a later picture to say.
  _judgeFirstWhole(q, e, t) {
    if (!e.bytes) return;
    const back = t - e.sentAt;
    q.least = Math.min(q.least ?? Infinity, back);
    if (e.pace) q.whole = { back, pace: e.pace, at: t };
    const w = q.whole;
    if (!w || !this.bitrate.unspent || w.back > q.rtts[0] + SWIFT_LATE_MS) return;
    if (w.back > SWIFT_LATE_MS && (t - w.at < FIRST_EMPTY_MS || w.back > q.least + SWIFT_LATE_MS)) return;
    this.swift.kbps = Math.max(this.swift.kbps, w.pace * 1.5);
  }

  // With nothing remembered a session starts at the preset's bitrate, and on a slower link its buffer overflowed: 30-70%
  // of the first second lost, and the first cut only after it. An echo behind each of the first pictures says it sooner:
  // on a full link each comes back later than the one before, and the time between two is the time the link took for the
  // picture between them. The quicker of the last two is taken, as Wi-Fi holding everything back for a moment makes one
  // slow and the next quick. On a link so slow that its buffer is full before that, one, if the first picture (its time
  // less an empty round trip) says much the same.
  _judgeFirst(n) {
    const q = this.firsts, e = q?.out.get(n);
    if (!e) return;
    q.out.delete(n);
    const t = this.now(), rtt = t - e.from;
    const rate = took => (took > 0 ? e.bytes * 8 / took : Infinity);
    if (e.bytes && q.last) { q.rates.push(rate(t - q.last)); q.gaps.push([e.bytes, t - q.last]); }
    else if (e.bytes && q.rtts.length) q.first = rate(q.firstLate = rtt - q.rtts[0]);
    if (e.bytes) q.last = t;
    q.rtts.push(rtt);
    this._judgeFirstWhole(q, e, t);
    const late = rtt - Math.min(...q.rtts), rtts = q.rtts.slice(-3);
    if (this.bitrate.earlyVerdict) { this._judgeRest(q, late); return; }
    if (late < FIRST_LATE_MS || rtts.some((x, i) => i && x <= rtts[i - 1])) return;
    // (Judged in the middle of a session, later than these pictures' own quickest too: a link of 30 Mbit/s whose round trip had just
    // gone from 38 to 78 ms and stayed there, 76, 77, 81, was read as 3.7, and another as 2.9, the picture started again and
    // 0.6 s without one. On a full link each waits behind the one before. WebKit, 1 January 2027.)
    // (And so the one before is late by then as well, 26 ms or more in 87 readings of 3 and 1.5 Mbit/s. At home one reply held up by itself,
    // 8, 13, 14, 15, then 76 ms, had 50 Mbit/s read as 3.7.)
    if (q.base && (rtt - Math.min(...q.rtts.slice(1)) < FIRST_LATE_MS || q.rtts.at(-2) - q.base < FIRST_LATE_MS / 2)) return;
    const two = q.rates.slice(-2), kbps = two.length === 2 ? Math.max(...two)
      : q.rates.length && late >= FIRST_LATE_MS * 3 && q.first < q.rates[0] * 1.5 ? q.rates[0] : Infinity;
    if (Number.isFinite(kbps)) this._firstIsSlow(kbps, late);
  }

  // The verdict rests on two gaps between echoes, and one held up makes the next gap short: a 3 Mbit/s link was read as 5.2,
  // once in nine scrolls, and the picture stood still for 1.1 s. Up to ten more echoes are on their way by then, and with the link
  // full all the while, everything that came through in the time it took is what it carries: 2.7 to 2.9 each time. (Less the
  // longest gap, which may be Wi-Fi holding everything back, and the shortest, after one held up.)
  // Or they come back as quickly as ever, and all of it together took less time than the reading says: a moment's hold-up, not
  // the link. A 20 Mbit/s one was read as 3.8, and small pictures can't show otherwise (noteQuicker): it stood at half its bitrate for
  // the rest of the run, 11 s.
  _judgeRest(q, late) {
    if (q.gaps.length < REST_GAPS) return;
    let bytes = 0, ms = 0;
    if (late < FIRST_LATE_MS) {
      if (q.gaps.length < QUICK_GAPS) return;
      for (const [b, took] of q.gaps) { bytes += b; ms += took; }
      this._quicker(bytes * 8 / Math.max(1, ms));
      return;
    }
    for (const [b, took] of [...q.gaps].sort((x, y) => x[1] - y[1]).slice(1, -1)) { bytes += b; ms += took; }
    if (ms > 0) this.bitrate.noteSlower(bytes * 8 / ms);
  }

  // A page of text: a big first picture, small ones, then 60 KB of sharpening within 0.2 s. On a 1 Mbit/s link that filled the
  // buffer and the echoes that would have told were lost with it; the browser asked for a whole picture, the same went out
  // again, and so on: 1.4 to 7 s of the first 10 stood still (each packet traced, 28 December 2026). So with a tenth of what
  // was sent asked for again, the first picture's echo is enough, if late; or, if there is none, what has come through by now.
  _judgeMissing() {
    const q = this.firsts, t = this.now();
    if (!q?.began || t - q.at > FIRST_MS || this.bitrate.ceilingHinted || this.bitrate.spent) return;
    const share = q.missed / Math.max(1, this.totals.videoPackets - q.packets);
    if (q.missed < FIRST_MISSED || share < FIRST_MISSED_SHARE) return;
    if (q.firstLate >= FIRST_LATE_MS * 3) this._firstIsSlow(q.first, q.firstLate);
    else if (!q.last && t - q.began >= FIRST_SILENT_MS) this._firstIsSlow(this._cameThrough() * 8 / (t - q.began - (q.rtts[0] ?? 0)), FIRST_LATE_MS * 3);
  }

  // Bytes the browser has of the first pictures: all up to the last packet it asked for, less those it asked for. (What was sent
  // less what is missing counts the link's full buffer too: 700 and 500 kbit/s were read as 1100-1390.)
  _cameThrough() {
    const q = this.firsts;
    let bytes = 0;
    for (let i = (q.lastAsked - q.seq) & 0xffff; i > 0; i--) {
      const seq = (q.seq + i) & 0xffff, h = this.history[seq % RESEND_HISTORY];
      if (h?.pkt.header.sequenceNumber === seq && !h.asked) bytes += h.pkt.payload.length;
    }
    return bytes;
  }

  _firstIsSlow(kbps, late) {
    const q = this.firsts, t = this.now();
    if (!this.bitrate.noteMeasured(kbps)) return;
    this.answered = { t, seq: this.vseq };
    // This late, the link's buffer is about to overflow, or has: what waits here would be lost too, and with it every
    // picture until the viewer misses one and asks (most of a second). A fresh start at the new bitrate instead, once
    // what is in the buffer is through. How late the echo was says how full the buffer was when it left. What has gone out
    // since the first picture, less what the link took in that time, says how full it is now: read after 270 ms, a 1.5 Mbit/s
    // link had been sent 105-190 KB, two or three times what it takes, and with the last echo not that late nothing new came
    // for up to 2 s, until the browser asked (each packet traced, 27 December 2026).
    const waits = (this.sentBytes - q.sent) * 8 / kbps - (t - q.began);
    if (late >= FIRST_LATE_MS * 3 || waits >= FIRST_FULL_MS) {
      this.pacer.clear();
      this.waitingForKeyframe = true;
      this.lastKeyframeAsk = t + Math.max(late, Math.min(waits, FIRST_FULL_MS)) - KEYFRAME_MIN_GAP_MS;
      this._watchAnew(); // (first: while a picture is held back nothing is asked for)
      this.askKeyframe('started again for a slow link');
    }
  }

  setQuality(name) {
    if (!QUALITY[name]) return;
    const b = this.bitrate;
    this.quality = name;
    b.setPreset(QUALITY[name], !!this.echo && this.enabled);
    // (Cut before, and well under what this one asks for: is the link still that slow? Asked now, ahead of the whole picture that comes with
    // it, and again later: setPreset forgets the cut, and with it that there is anything to try again. Sharp chosen 2 s after a weak spell was
    // over stood still for more than 5 s in 10 of 20 sessions, in none with this: host.log and mini-sharp.sh, 1 January 2027.)
    if (b.cutBefore && b.target < b.preset.kbps * AFRESH_UNDER) {
      Object.assign(this.afresh, { poorAt: this.now(), wait: AFRESH_MS });
      this._burst(false, b.preset.kbps, true);
    }
  }

  // Throttled: the browser may send several PLIs for one loss, and the encoder only needs one keyframe.
  // `stuck`: the viewer asks because nothing new has been shown for a while. It can't tell a lost picture from a big one still
  // arriving: 245 KB take 1.3 s at 1.5 Mbit/s, the page asked after 1 s, and a second whole picture made the next ones
  // wait another 1.1 s, at every start (each picture traced on Windows, 24 December 2026). It asks again if that one didn't help.
  askKeyframe(why, stuck = false) {
    const t = this.now();
    this.askWaits = false; // (somebody else's: it stays, pushVideo)
    if (this.watch.eased?.held) return false; // (one goes as soon as the link is clear: _watchOver)
    if (stuck && this._refused(t)) {
      this.refusedAt = t;
      this.stuck = true;
      clearTimeout(this.keyframeTimer);
      this.keyframeTimer = null;
      this.log?.info(`${why}: it has all of the last whole picture and can't show it; another one, at once`);
      this._keyframeNow(why);
      return true;
    }
    if (stuck && this._onItsWay(t)) { this.log?.debug(`keyframe: ${why}, but a big picture is on its way`); return false; }
    if (stuck) this.stuck = true;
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

  // The browser got every packet of the last whole picture and still asks for one: its decoder threw it away. Safari's engine does
  // that with the first picture of about one session in four (its decoder isn't ready yet; counted in the iPhone simulator, 26 December
  // 2026: 1 key picture received, 1 dropped, 0 decoded), and takes the next. Its first two calls, 200 ms apart, were
  // held back as that picture seemed on its way: 0.62 s to the first picture instead of 0.17. Every call comes with a
  // receipt: the highest number that arrived, and how many are missing. At most once a second, for a browser that can't show any.
  _refused(t) {
    const big = this.bigGone, r = this.received?.at(-1);
    if (!big?.keyframe || !r || t - r.t > RECEIPT_WITH_MS || t - this.refusedAt < REFUSED_AGAIN_MS) return false;
    return ((r.highest - big.seq) & 0xffff) < 0x8000 && r.lost <= big.lost;
  }

  // (A whole picture needs nothing before it. A big change does: with packets missing it may be of no use.)
  _onItsWay(t) {
    const q = this.pacer.queue, helps = f => f.keyframe || t - this.missedAt > 1000;
    if (q.some(f => f.keyframe) || (q.length && this.pacer.whole(q[0]) && helps(q[0]))) return true;
    return !!this.bigGone && t < this.bigGone.until && helps(this.bigGone);
  }

  // When a big picture whose last packet leaves now has got there.
  _thereBy(f) {
    // (f.at is by the pacer's clock. Half the haste: the last doubling is one no answer has proved yet.)
    const t = this.now(), slow = this.pacer.crawls() ? t - (this.pacer.now() - f.at) + f.bytes * 8 / (Math.max(CRAWL_LEAST_KBPS, this.bitrate.target) * Math.max(1, this.haste / 2)) * CRAWL_OVER + CRAWL_MORE_MS : 0;
    return Math.max(t + ON_ITS_WAY_MS, slow);
  }

  _keyframeNow(why) {
    this.lastKeyframeAsk = this.now();
    this.log?.debug(`keyframe: ${why}`);
    this.onKeyframe();
  }

  pushVideo({ keyframe, ptsUs, data }) {
    if (!this.enabled) return;
    this.totals.encoded++;
    this.cameGaps.note(this.now());
    if (this.watch.eased?.held) return;
    if (this.waitingForKeyframe) {
      // Frames before the first keyframe (or after a drop) can't be decoded; skip them and ask again.
      if (!keyframe) {
        const armed = !!this.keyframeTimer, waits = this.askWaits;
        this.askWaits = !this.askKeyframe('waiting for a keyframe') && (waits || !armed);
        return;
      }
      this.waitingForKeyframe = false;
      // (Here it is: no other one half a second later, for those that came while it was being made.)
      if (this.askWaits) { clearTimeout(this.keyframeTimer); this.keyframeTimer = null; }
      this.askWaits = false;
    }
    const ts = this.vclock.ts(ptsUs);
    const packets = packetizeAccessUnit(splitAnnexB(data), { mtu: RTP_MTU });
    if (!packets.length) return;
    let bytes = 0;
    for (const p of packets) bytes += p.payload.length;
    if (keyframe) this.totals.keyframes++;
    const first = keyframe && !this.begun;
    if (first) this.begun = true;
    this.pacer.push({ packets: first ? startSafely(packets) : packets, bytes, keyframe, ts, stuck: keyframe && this.stuck });
    if (keyframe) this.stuck = false;
  }

  // werift's sender fills in the negotiated payload type and its own SSRC (and the header extensions), so the
  // payloadType and ssrc given here are only placeholders. Sequence numbers and timestamps are ours.
  _sendVideoPacket(p, f) {
    f.base ??= (this.vseq + 1) & 0xffff;
    if (f.keyframe) this.wholeFrom = f.base;
    const seq = p.place === undefined ? (this.vseq + 1) & 0xffff : (f.base + p.place) & 0xffff;
    if (((seq - this.vseq) & 0xffff) < 0x8000) this.vseq = seq; // the highest so far
    // (Forgotten once nothing from before it is kept. Half the numbers later everything new read as from before it: nothing lost
    // was sent again any more, and the picture stood still for a second until the viewer asked for a whole one, about every
    // four minutes at 1 Mbit/s and every 45 s at 8, 27 December 2026 to 1 January 2027.)
    const since = this.wholeFrom === null ? 0 : (this.vseq - this.wholeFrom) & 0xffff;
    if (since >= RESEND_HISTORY && since < 0x8000) this.wholeFrom = null;
    const header = new RtpHeader({ payloadType: 96, sequenceNumber: seq, timestamp: f.ts, marker: p.marker, ssrc: 0 });
    const { playout, sendTime } = this._extensionIds();
    const ext = [];
    if (playout) ext.push({ id: playout, payload: PLAYOUT_DELAY_NONE });
    if (sendTime) ext.push({ id: sendTime, payload: absSendTime() });
    if (ext.length) header.extensions = ext;
    this.counters.bytes += p.payload.length;
    this.recent.push([this.now(), p.payload.length]);
    this.recentBytes += p.payload.length;
    this.packetBytes += (p.payload.length - this.packetBytes) * (this.packetBytes ? 0.02 : 1);
    this.sentBytes += p.payload.length;
    this.totals.videoPackets++;
    if (p.marker) { this.counters.frames++; this.totals.videoFrames++; this.leftGaps.note(this.now()); }
    this.video.sendRtp(new RtpPacket(header, p.payload)).catch?.(() => {});
    // werift sends a copy of the packet with its own SSRC and payload type filled in, and keeps it (for the last 128):
    // that copy is the one to send again.
    const sent = this.video.rtpCache?.[seq % WERIFT_HISTORY];
    this.history[seq % RESEND_HISTORY] = sent?.header?.sequenceNumber === seq ? { pkt: sent, at: this.now(), resentAt: -Infinity, times: 0 } : undefined;
    if (this.sparing && p.place === undefined && sent?.header?.sequenceNumber === seq) this._spare(sent, p.marker);
    if (p.setsAgain) {
      const h = this.history[f.base % RESEND_HISTORY];
      if (h?.pkt.header.sequenceNumber === f.base) this.video.dtlsTransport?.sendRtp?.(h.pkt.payload, h.pkt.header)?.catch?.(() => {});
    }
  }

  _noSpares() {
    this.sparing = false;
    this.spareShare = 0;     // of what is sent, theirs
    this.spareBytes = 0;     // since the last judgement
    this.spareWait = { packets: [], pictures: 0 };
    this.spareSeconds = [];  // the last SPARE_OVER: { lost, sent }
  }

  // Once a second: whether this link needs them (`lost` of `sent` packets were asked for again in it).
  _judgeSpares(lost, sent, bytes, frames) {
    if (!this.spares) return;
    this.spareSeconds.push({ lost, sent });
    if (this.spareSeconds.length > SPARE_OVER) this.spareSeconds.shift();
    const all = this.spareSeconds.reduce((a, s) => ({ lost: a.lost + s.lost, sent: a.sent + s.sent }), { lost: 0, sent: 0 });
    const share = all.lost / Math.max(1, all.sent), b = this.bitrate, was = this.sparing, had = this.spareShare;
    const weak = b.target < SPARE_WEAK_KBPS * (was ? 0.8 : 1), from = weak ? SPARE_WEAK_LOSS : SPARE_LOSS;
    this.sparing = !this.watch.eased && (was
      ? share >= from * SPARE_LOSS_GONE && b.baseRtt * 1000 >= SPARE_FAR_MS * 0.75 && b.target >= SPARE_FROM_KBPS * 0.8
      : !this._linkFull() && share >= from && all.lost >= (weak ? SPARE_WEAK_LOST : SPARE_LOST) && b.baseRtt * 1000 >= SPARE_FAR_MS && b.target >= SPARE_FROM_KBPS);
    const now = Math.min(0.3, this.spareBytes / Math.max(1, bytes));
    this.spareBytes = 0;
    if (!this.sparing) { this.spareShare = 0; this.spareWait = { packets: [], pictures: 0 }; }
    else if (!was) { let each = sent / Math.max(1, frames); if (each < SPARE_SMALL) each *= 2; const n = Math.ceil(each / SPARE_EACH); this.spareShare = Math.min(0.3, n / (each + n)); }
    else if (Math.abs(now - had) > 0.03) this.spareShare = now;
    if (this.sparing !== was) this.log?.info(this.sparing ? `spare packets on: ${(share * 100).toFixed(1)}% lost, ${Math.round(b.baseRtt * 1000)} ms away` : `spare packets off: ${(share * 100).toFixed(1)}% lost`);
    if (this.sparing !== was || this.spareShare !== had) this.encodeAt(b.target);
  }

  _linkFull() { return this.bitrate.queueMs >= QUEUE_HINT_MS || this.now() - this.bitrate.fullAt < RESEND_QUIET_MS; }

  // (They aren't in `recent`: what is sent is compared with what the browser says arrived of the picture's own stream.)
  _spare(sent, last) {
    const { sendTime } = this._extensionIds();
    const w = this.spareWait;
    w.packets.push(plain(sent.serialize(), sendTime));
    if (!last || (++w.pictures < 2 && w.packets.length < SPARE_SMALL)) return;
    for (const group of shares(w.packets, SPARE_EACH)) {
      const header = new RtpHeader({ payloadType: this.spares.type, sequenceNumber: this.spareSeq = (this.spareSeq + 1) & 0xffff, timestamp: sent.header.timestamp, marker: false, ssrc: this.spares.ssrc });
      if (sendTime) Object.assign(header, { extension: true, extensionProfile: 0xbede, extensions: [{ id: sendTime, payload: absSendTime() }] });
      const payload = spareFor(group);
      this.sentBytes += payload.length;
      this.spareBytes += payload.length;
      this.totals.spares++;
      this.video.dtlsTransport?.sendRtp?.(payload, header)?.catch?.(() => {});
    }
    this.spareWait = { packets: [], pictures: 0 };
  }

  // The browser says these went missing: sent again from here (straight to the transport, as they were), each at most
  // once a round trip and only while recent. werift, left to it, answers every request at once: on a full 300 kbit/s
  // link that was 500-700 packets a second for its buffer to throw away, and 0.6 frames a second got through, 2.7 s
  // late, where 12 do now, 0.15 s late (tests/e2e/latency.bench.mjs, December 2026).
  _resend(lost) {
    if (lost.length) this.missedAt = this.now();
    const transport = this.video.dtlsTransport;
    if (!transport?.sendRtp) return;
    // Nothing from before the last whole picture, nor while one is awaited: it needs none of it. After a slow link's first
    // cut that was 45 KB in a quarter of a second, all the link takes in that time, and its buffer overflowed again.
    if (this.waitingForKeyframe) return;
    // The older ones not again and again while the link is full, or was a moment ago (RESEND_FULL_TIMES): there the loss is its buffer overflowing, and old packets sent
    // again on top of the new ones (not paced) only overflow it more. On a full 4 Mbit/s link that took the frames that
    // got sent from 2,700-2,960 a run to 1,360-2,160 and the picture from 51-60 fps to 26-43; with only a queue right
    // now held against it (it comes and goes between overflows), still 10-15 s frozen a minute in two runs of four
    // instead of 0-3 (tests/e2e/latency.bench.mjs, December 2026). The newest are sent even then,
    // within RECENT_RESEND_SHARE: the picture they belong to is still being waited for.
    // And never more than RESEND_SHARE of the bitrate: Wi-Fi's bursts needed under 1%.
    const t = this.now();
    const full = this._linkFull();
    if (t - this.resendSince >= 1000) { this.resendSince = t; this.resendBytes = 0; this.recentResendBytes = 0; this.twiceBytes = 0; }
    const perSecond = this.bitrate.target * 1000 / 8;
    const gap = Math.max(20, (this.bitrate.rtt || 0) * 1000);
    const twice = [];
    for (const seq of lost) {
      const h = this.history[seq % RESEND_HISTORY];
      if (!h || h.pkt.header.sequenceNumber !== seq || t - h.at > RESEND_MAX_AGE_MS || t - h.resentAt < gap) continue;
      if (this.wholeFrom !== null && ((seq - this.wholeFrom) & 0xffff) >= 0x8000) continue;
      const bytes = h.pkt.payload.length;
      if (((this.vseq - seq) & 0xffff) < WERIFT_HISTORY) {
        if (this.recentResendBytes + bytes > perSecond * RECENT_RESEND_SHARE) continue;
        this.recentResendBytes += bytes;
      } else {
        if ((full && h.times >= RESEND_FULL_TIMES) || this.resendBytes + bytes > perSecond * RESEND_SHARE) continue;
        this.resendBytes += bytes;
      }
      h.resentAt = t;
      h.times++;
      this.totals.resent++;
      transport.sendRtp(h.pkt.payload, h.pkt.header)?.catch?.(() => {});
      if (full || this.sparing || this.watch.eased || this.twiceBytes + bytes > perSecond * RESEND_SHARE) continue;
      this.twiceBytes += bytes;
      twice.push(h.pkt);
    }
    if (!twice.length) return;
    setTimeout(() => {
      if (!this.enabled || this.waitingForKeyframe || this.watch.eased) return;
      for (const p of twice) this.video.dtlsTransport?.sendRtp?.(p.payload, p.header)?.catch?.(() => {});
    }, RESEND_TWICE_MS).unref?.();
  }

  // The ids the browser agreed for the header extensions the PC fills in itself (0: not agreed, nothing added).
  _extensionIds() {
    if (!this.extIds) {
      const list = this.video?.headerExtensions;
      if (!Array.isArray(list)) return {}; // not negotiated yet: look again next packet
      const id = uri => list.find(e => e.uri === uri)?.id ?? 0;
      this.extIds = { playout: id(PLAYOUT_DELAY_URI), sendTime: id(ABS_SEND_TIME_URI) };
    }
    return this.extIds;
  }

  pushAudio({ ptsUs, data }) {
    if (!this.enabled || !this.audio) return;
    const { ts, marker } = this.aclock.next(ptsUs);
    this.aseq = (this.aseq + 1) & 0xffff;
    const header = new RtpHeader({ payloadType: 111, sequenceNumber: this.aseq, timestamp: ts, marker, ssrc: 0 });
    this.totals.audioPackets++;
    this.audio.sendRtp(new RtpPacket(header, Buffer.from(data))).catch?.(() => {});
    if (this.bitrate.target < SOUND_AGAIN_KBPS || this.watch.eased) return;
    // (werift's own copy, with its SSRC and payload type filled in, as for the pictures.)
    const seq = this.aseq, sent = this.audio.rtpCache?.[seq % WERIFT_HISTORY];
    if (sent?.header?.sequenceNumber !== seq) return;
    setTimeout(() => { if (this.enabled) this.audio?.dtlsTransport?.sendRtp?.(sent.payload, sent.header)?.catch?.(() => {}); }, SOUND_AGAIN_MS).unref?.();
  }

  _onRtcp(p) {
    try {
      if (p.type === RtcpRrPacket.type || p.type === RtcpSrPacket.type) {
        for (const r of p.reports ?? []) {
          if (r.ssrc !== this.video.ssrc) continue;
          // A round trip is measured once per sender report the browser echoes. Until our next one reaches it, every
          // report it sends repeats the same one, and on a full link (where that next one waits in the queue, or is
          // dropped) counting each repeat as new evidence cut the bitrate again and again on one stale reading.
          let rtt;
          if (r.lsr && r.lsr !== this.lastLsr) {
            this.lastLsr = r.lsr;
            rtt = rttOf(r) ?? undefined;
          } else if (!r.lsr) {
            rtt = this.video.rtt;
          }
          this._noteReceived(r);
          if (this.watch.eased?.held && Number.isFinite(r.highestSequence) && ((r.highestSequence - this.watch.eased.last) & 0xffff) < 0x8000) this._watchGiveUp();
          const fractionLost = this.watch.eased?.held ? null : this._lossOver(r);
          this._judgeAsked();
          if (fractionLost !== null) this.bitrate.onReport({ fractionLost, rtt, late: this._echoesLate() });
          else this.bitrate.noteRtt(rtt);
          this._tryAfresh(fractionLost ?? (this._quietAndWhole(r) ? 0 : null));
        }
      } else if (p.type === RtcpTransportLayerFeedback.type && p.feedback?.count === GenericNack.count) {
        if ((p.feedback.mediaSourceSsrc ?? this.video.ssrc) === this.video.ssrc) {
          this._noteAsked(p.feedback.lost ?? []);
          this._judgeMissing();
          this._resend(p.feedback.lost ?? []);
        }
      } else if (p.type === RtcpPayloadSpecificFeedback.type && p.feedback?.count === REMB_FEEDBACK_COUNT) {
        this.bitrate.onRemb(Number(p.feedback.bitrate));
      }
    } catch (e) {
      this.log?.debug('rtcp:', e.message);
    }
  }

  // Packets the browser asked for again, each counted once however often it asks.
  _noteAsked(lost) {
    for (const seq of lost) {
      const h = this.history[seq % RESEND_HISTORY];
      if (!h || h.asked || h.pkt.header.sequenceNumber !== seq) continue;
      h.asked = true;
      this.asked.n++;
      this.missingBytes += h.pkt.payload.length;
      const q = this.firsts;
      if (!q) continue;
      q.missed++;
      if (((seq - q.lastAsked) & 0xffff) < 0x8000) q.lastAsked = seq;
    }
  }

  // ... and their share of what was sent, a second at a time (at least LOSS_MIN_PACKETS of it).
  _judgeAsked() {
    const t = this.now(), sent = this.totals.videoPackets - this.asked.sent;
    // (Too few to tell: counted on until there are enough. Thrown away each second, the last bad share stayed for good once
    // a slow moment had brought the bitrate down to its floor, some 18 packets a second, and kept it there: 120 kbit/s,
    // 640x360, on a link long clean again. Seen in 2 of 2 sessions looked at, 26 December 2026.)
    if (t - this.asked.t < 1000 || sent < LOSS_MIN_PACKETS) return;
    this.bitrate.noteAskedAgain(Math.min(1, this.asked.n / sent));
    this._judgeSpares(this.asked.n, sent, this.sentBytes - this.asked.bytes, this.totals.videoFrames - this.asked.frames);
    this.asked = { t, n: 0, sent: this.totals.videoPackets, bytes: this.sentBytes, frames: this.totals.videoFrames };
  }

  // The share of packets lost since the last judgement, once at least LOSS_MIN_PACKETS more have been expected over at
  // least LOSS_WINDOW_MS (and two round trips); null until then. Worked out from the report's running totals (highest sequence number seen, packets lost so far), not
  // its own fraction, which only covers the few packets since the browser's previous report.
  _lossOver(r) {
    const highest = r.highestSequence;
    let lost = r.packetsLost;
    if (!Number.isFinite(highest) || !Number.isFinite(lost)) return r.fractionLost / 256;
    if (lost >= 0x800000) lost -= 0x1000000; // a signed 24-bit total (duplicates can make it negative)
    const t = this.now();
    // What was sent before the first pictures' cut (and until the encoder had followed it) was lost to the rate it ended:
    // counted again, a 1 Mbit/s link measured at 915 was cut to 734, 455 and 290 in its first two seconds.
    const a = this.answered;
    if (a) {
      if (t - a.t < ANSWERED_MS) a.seq = this.vseq;
      if (((highest - a.seq) & 0xffff) >= 0x8000 || t - a.t < ANSWERED_MS) return null;
      this.answered = null;
      this.lossBase = { highest, lost, t };
      return null;
    }
    const base = this.lossBase;
    if (!base || highest < base.highest) {
      this.lossBase = { highest, lost, t };
      return null;
    }
    const expected = highest - base.highest;
    // (With packets queueing, loss is the link's buffer overflowing, not a gap a retransmission repairs: judged as soon
    // as there are enough packets, as before. Waiting the half second plus two of those round trips, a 4 Mbit/s link's
    // full buffer was answered a second late, and the picture's delay was 253-263 ms p95 instead of 91-116.)
    const wait = this.bitrate.queueMs >= QUEUE_HINT_MS ? 0 : LOSS_WINDOW_MS + 2 * this.bitrate.baseRtt * 1000;
    if (expected < LOSS_MIN_PACKETS || t - base.t < wait) return null;
    this.lossBase = { highest, lost, t };
    return Math.min(1, Math.max(0, (lost - base.lost) / expected));
  }

  // Too few packets to judge the loss by (a page being read: one or two small pictures a second), and for a second none of them went
  // missing. Never said, a page read after a weak moment stayed small: each look at whether the link is back waited 25 to 50 s for 50 packets.
  _quietAndWhole(r) {
    const b = this.lossBase;
    return !!b && !this.answered && !this.watch.eased && this.now() - b.t >= 1000 && r.highestSequence - b.highest < LOSS_MIN_PACKETS && (r.packetsLost << 8 >> 8) <= b.lost;
  }

  // What the browser's reports say arrived lately (packets received, at the size we have been sending them), in
  // kbit/s, over at least half a second of reports; null until then.
  _noteReceived(r) {
    if (!Number.isFinite(r.highestSequence) || !Number.isFinite(r.packetsLost)) return;
    let lost = r.packetsLost;
    if (lost >= 0x800000) lost -= 0x1000000;
    const t = this.now();
    this.received ??= [];
    if (this.received.length && r.highestSequence < this.received.at(-1).highest) this.received = [];
    this.received.push({ t, highest: r.highestSequence, lost });
    const got = r.highestSequence - lost, as = this.arrivals;
    if (as.length && got < as.at(-1).got) as.length = 0;
    if (!as.length || got > as.at(-1).got) as.push({ t, got });
    while (as.length > 2 && t - as[0].t > ARRIVED_KEEP_MS) as.shift();
    while (this.received.length > 2 && t - this.received[1].t >= 1000) this.received.shift();
  }

  // See ARRIVED_PACKETS: from `since` to the last that came. Null: too little to tell.
  _arrivedKbps(since) {
    const a = this.arrivals.find(x => x.t >= since), b = this.arrivals.at(-1);
    if (!a || b.got - a.got < ARRIVED_PACKETS || b.t - a.t < ARRIVED_SPAN_MS || !this.packetBytes) return null;
    const kbps = (b.got - a.got) * this.packetBytes * 8 / (b.t - a.t) * ARRIVED_OVER;
    const z = this.watch.eased;
    return Math.max(CRAWL_LEAST_KBPS, z ? Math.min(kbps, Math.max(z.kbps, Math.min(z.sent / 2, FULL_GUESS_KBPS))) : kbps);
  }

  // See CRAWL_MS: what it brings, or null where it isn't one.
  _crawlKbps() {
    const t = this.now(), as = this.arrivals, last = as.at(-1);
    let i = as.length - 1;
    while (i > 0 && t - as[i].t < CRAWL_MS) i--;
    if (i < 0 || t - as[i].t < CRAWL_MS || t - last.t > CRAWL_GAP_MS || last.got - as[i].got < ARRIVED_PACKETS) return null;
    for (let k = i + 1; k < as.length; k++) if (as[k].t - as[k - 1].t > CRAWL_GAP_MS) return null;
    const kbps = (last.got - as[i].got) * this.packetBytes * 8 / (last.t - as[i].t) * ARRIVED_OVER;
    return kbps < FLOOR_KBPS && this.sentKbps() > kbps * CRAWL_SENT ? Math.max(CRAWL_LEAST_KBPS, kbps) : null;
  }

  receivedKbps() {
    const rs = this.received;
    if (!rs || rs.length < 2) return null;
    const a = rs[0], b = rs.at(-1);
    if (b.t - a.t < 500 || !this.recent.length) return null;
    const packets = Math.max(0, (b.highest - a.highest) - (b.lost - a.lost));
    return packets * (this.recentBytes / this.recent.length) * 8 / (b.t - a.t);
  }

  // Video actually sent over the last second, in kbit/s (null until sending has started).
  sentKbps() {
    if (!this.enabled) return null;
    const cutoff = this.now() - 1000;
    let i = 0;
    while (i < this.recent.length && this.recent[i][0] < cutoff) this.recentBytes -= this.recent[i++][1];
    if (i) this.recent.splice(0, i);
    return this.recentBytes * 8 / 1000;
  }

  // What the status message shows: measured send rate and frame rate since the last call, target and link quality.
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
    clearTimeout(this.watch.timer);
    this.watch.eased = null;
    clearTimeout(this.keyframeTimer);
    this.keyframeTimer = null;
    this.pacer.stop();
    for (const s of this.subs) s.unSubscribe?.();
    this.subs = [];
  }
}
