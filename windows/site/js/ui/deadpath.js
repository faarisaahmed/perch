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
