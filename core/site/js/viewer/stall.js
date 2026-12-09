// A picture stuck on a lost packet. Over WebRTC the browser asks for a fresh keyframe itself, but only after three
// seconds without a decodable frame: on a link that briefly ran out (a busy Wi-Fi, the first seconds on a link slower
// than the picture wants) the picture stood still that long while packets kept arriving that couldn't be shown
// (tests/e2e/latency.bench.mjs with PERCH_TEST_NETEM, December 2026). Seeing video packets arrive and no frame
// decoded for STALL_MS, the viewer asks for a keyframe itself.
export const STALL_MS = 600;
export const STALL_CHECK_MS = 200;
// After asking, the keyframe needs time to come: a big one on a slow link takes a second or more. Each ask that
// doesn't unstick the picture waits twice as long before the next.
const FIRST_GAP_MS = 1500, MAX_GAP_MS = 8000;

export class StallWatch {
  constructor({ now = () => performance.now() } = {}) {
    this.now = now;
    this.last = null;     // { packets, frames } at the last check
    this.since = null;    // when frames stopped while packets still came, or null
    this.askedAt = -Infinity;
    this.gap = FIRST_GAP_MS;
    this.shownSinceAsk = true;
  }

  // `packets`: video packets received so far; `frames`: frames decoded so far (both from getStats). True when it's
  // time to ask the sender for a keyframe.
  check(packets, frames) {
    const t = this.now(), last = this.last;
    this.last = { packets, frames };
    if (!last || frames !== last.frames || packets < last.packets) {
      // Pictures are coming (or the counters started again): all is well.
      if (last && frames > last.frames) { this.gap = FIRST_GAP_MS; this.shownSinceAsk = true; }
      this.since = null;
      return false;
    }
    // Nothing decoded since the last look. Nothing arriving either is a still screen, not a stall (unless a stall
    // already began: the picture stays stuck when the screen goes quiet).
    if (packets === last.packets && this.since === null) return false;
    this.since ??= t;
    if (t - this.since < STALL_MS || t - this.askedAt < this.gap) return false;
    if (!this.shownSinceAsk) this.gap = Math.min(MAX_GAP_MS, this.gap * 2);
    this.shownSinceAsk = false;
    this.askedAt = t;
    this.since = null;
    return true;
  }
}

// The video's received-packet and decoded-frame counts in a getStats() report, or null when it has none.
export function videoCounts(report) {
  for (const s of (report.values ? report.values() : report)) {
    if (s.type === 'inbound-rtp' && s.kind === 'video') return { packets: s.packetsReceived ?? 0, frames: s.framesDecoded ?? 0 };
  }
  return null;
}
