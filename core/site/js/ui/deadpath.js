// Is a direct connection getting through at all? While it is being made, the browser sends connectivity checks to
// every pair of addresses, and the computer answers them; then the two make the encrypted link (DTLS) over the pair
// that worked, and the computer's hi comes over that. On a path that works, the computer's first DTLS packets arrive
// within a round trip or two of it having the answer: on a home network in milliseconds, over a phone's mobile data
// in well under a second.
//
// Real reconnects (host.log, December 2026): a Chromebook's Wi-Fi blinked, and two direct attempts went nowhere
// before the third went by the Worker relay, 35 s after the drop. Each direct attempt waited for the browser to call
// the connection failed (16 s) or for the hi (20 s). Nothing came back in all that time, and nothing ever would.
// And a path can pass the small checks but not the bigger packets after them (a network that drops large UDP
// packets; tests/e2e/relay.test.mjs makes one with the computer's every packet but the checks' answers lost): the
// browser then calls the connection "connected" and waits the whole 20 s for a hi that can't come.
//
// noReplyYet(stats): true when nothing at all has come back over the encrypted link (or, from a browser whose stats
// don't say that, when checks went out and not one was answered); false when something came back; null when this
// browser's stats don't say, and then the usual waits apply.
export const NO_REPLY_MS = 5000; // after the answer went: ample for a path that works, a quarter of the old wait
// ...and this long where the last direct attempt from this browser heard nothing back either (Perch host.log, 19 and 20
// December 2026: an iPhone away from home, four of six direct attempts silent, each costing the whole 5 s before the
// relay). A path that works has answered well within it: the e2e test's slow path (150 ms each way, 60 ms jitter) is up
// in under a second (tests/e2e/relay.test.mjs). Cleared by the next direct connection that works.
export const NO_REPLY_AGAIN_MS = 2000;
// ...and this long, the first time too, where nothing has come back by any count: no answer to a single check, and no
// check from the computer either (silentSoFar). NO_REPLY_MS is for the unclear cases, such as checks that get through
// with the encrypted link still to come. Perch host.log, 22 December 2026: a first direct attempt on a new network, 5 s
// of silence, then the relay in a fraction of a second. By now a browser has sent dozens of checks.
export const SILENT_MS = 2500;
// Where the computer has a relay, that way is made ready beside a direct attempt that has heard nothing yet, and taken
// once it is up if there is still silence (connection.js _raceRelay): the relay used to be started only after the waits
// above. Perch host.log, 20 to 22 December 2026: 9 of an iPhone's 10 direct attempts were silent, each 2.2 s or more before
// the relay was even asked for. A direct path that works is up in about 0.6 s with 300 ms there and back.
// From the answer: the relay is started after QUIET_MS, and taken after HANDOVER_MS at the soonest; the AGAIN ones
// where the last direct attempt from this browser was silent too.
export const QUIET_MS = 800;
export const QUIET_AGAIN_MS = 300;
export const HANDOVER_MS = 1500;
export const HANDOVER_AGAIN_MS = 1000;
// ...and this long where there is no relay to go by instead: longer, as giving up is the end of it, but not the 16 s until the
// browser gives up by itself, with nothing on the screen to say why (a friend's phone, 22 December 2026).
export const SILENT_ALONE_MS = 8000;
const SILENT_CHECKS = 5; // fewer sent than this says nothing yet

// Nothing at all has come back, neither checks nor the encrypted link, though enough checks went out. False where the
// stats don't say.
export function silentSoFar(stats) {
  if (noReplyYet(stats) !== true) return false;
  let sent = 0;
  for (const s of stats.values()) {
    if (s?.type !== 'candidate-pair') continue;
    if (s.responsesReceived > 0 || s.requestsReceived > 0 || s.state === 'succeeded') return false;
    if (typeof s.requestsSent === 'number' && typeof s.responsesReceived === 'number') sent += s.requestsSent;
  }
  return sent >= SILENT_CHECKS;
}

export function noReplyYet(stats) {
  let sent = 0, heard = 0, told = false, link = null;
  for (const s of stats?.values?.() ?? []) {
    if (s?.type === 'transport' && typeof s.bytesReceived === 'number') {
      if (s.bytesReceived > 0 || s.dtlsState === 'connected') return false;
      link = true;
    }
    if (s?.type !== 'candidate-pair') continue;
    if (typeof s.requestsSent !== 'number' || typeof s.responsesReceived !== 'number') continue;
    told = true;
    sent += s.requestsSent;
    heard += s.responsesReceived + (typeof s.requestsReceived === 'number' ? s.requestsReceived : 0);
  }
  if (link) return true;
  if (!told || sent === 0) return null;
  return heard === 0;
}

// A connection that was up: has its path died? Asked every SILENCE_TICK_MS (ticks, not a clock: a page that was frozen hasn't been listening).
// The computer says something at least every 2 s (its status, its pongs). With nothing for 3 s, and not a byte of picture or sound
// either, the path is dead: the browser takes 6 to 7 s to say so (December 2026).
// A Wi-Fi that a phone walks away from lets a little through for seconds, a word of the computer's among it, and each began that count
// again: a new path was asked for after 7.4 to 8 s, 9 s without a picture (an iPhone, 27 December 2026: 9.4 s). So too with no new
// picture for 4 s and the computer heard once at most in 5.5 s (one late word isn't a path that works: there are two at least, even of
// a still screen; made-up links with 2 and 5% lost: none taken for a dying one in 33 hours each, one or two an hour with 5 s). A slow link can look like that: twice as long each time (five good minutes forget it).
// And hardly anything coming in: a link that has fallen to 70 to 150 kbit/s shows no picture for as long, but it brings what it can, and
// starting again on it only made it worse (30 December 2026).
export const SILENCE_TICK_MS = 500;
const THIN_TICKS = 4, THIN_BYTES = 10_000; // (2 s, 40 kbit/s)
const DEAD_TICKS = 6, FLAT_TICKS = 5, FADED_TICKS = 8, FADED_MOST = 64, FORGET_TICKS = 600;
export class Silence {
  constructor() { this.wait = FADED_TICKS; this.since = 0; this.reset(); }
  reset() { this.quiet = this.flat = this.blank = 0; this.words = []; this.came = []; }

  // `heard`: when the computer last said something; `look`: what has come in, { bytes, frames } (frames: pictures shown, null where nobody
  // counts them), asked for only when it matters. Resolves to true when it is time for a new path.
  async tick(heard, look) {
    if (++this.since > FORGET_TICKS) this.wait = FADED_TICKS;
    this.words = this.words.map(n => n + 1).filter(n => n < this.wait + 3);
    if (heard !== this.heard) { this.heard = heard; this.quiet = this.flat = 0; this.words.push(0); } else this.quiet++;
    this.blank++;
    if (this.quiet < DEAD_TICKS - FLAT_TICKS) return false;
    const { bytes, frames } = await look();
    this.flat = bytes === this.bytes ? this.flat + 1 : 0;
    if (frames == null || frames !== this.frames) this.blank = 0;
    this.bytes = bytes; this.frames = frames;
    this.came.push(bytes);
    if (this.came.length > THIN_TICKS + 1) this.came.shift();
    if (this.quiet >= DEAD_TICKS && this.flat >= FLAT_TICKS) return true;
    if (this.blank < this.wait || this.words.length > 1 || this.came.length <= THIN_TICKS || bytes - this.came[0] >= THIN_BYTES) return false;
    this.wait = Math.min(FADED_MOST, this.wait * 2);
    this.since = 0;
    return true;
  }
}
