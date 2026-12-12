// Is a direct connection getting through at all? While it is being made, the browser sends connectivity checks to
// every pair of addresses, again and again, and the computer answers them and sends its own. A path that works shows
// an answer, or a check from the other side, within one round trip of the computer having the answer: on a home
// network in milliseconds, over a phone's mobile data in well under a second.
//
// Real reconnects (host.log, December 2026): a Chromebook's Wi-Fi blinked, and two direct attempts went nowhere
// before the third went by the Worker relay, 35 s after the drop. Each direct attempt waited for the browser to call
// the connection failed (16 s) or for the hi (20 s). Nothing came back in all that time, and nothing ever would.
//
// noReplyYet(stats): true when checks went out and not one pair has heard anything back; false when something came
// back (or a pair worked); null when this browser's stats don't say (older browsers, no checks sent yet), and then
// the usual waits apply.
export const NO_REPLY_MS = 5000; // after the answer went: ample for a path that works, a third of the old wait

export function noReplyYet(stats) {
  let sent = 0, heard = 0, told = false;
  for (const s of stats?.values?.() ?? []) {
    if (s?.type !== 'candidate-pair') continue;
    if (s.state === 'succeeded' || s.nominated === true) return false;
    if (typeof s.requestsSent !== 'number' || typeof s.responsesReceived !== 'number') continue;
    told = true;
    sent += s.requestsSent;
    heard += s.responsesReceived + (typeof s.requestsReceived === 'number' ? s.requestsReceived : 0);
  }
  if (!told || sent === 0) return null;
  return heard === 0;
}
