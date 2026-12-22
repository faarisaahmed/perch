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
