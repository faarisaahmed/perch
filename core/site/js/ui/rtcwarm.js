// WebRTC, started while the computer's offer is on its way. A page's first peer connection takes Chrome 40 to 70 ms of
// the page's one thread to make (it starts WebRTC itself; every one after takes a millisecond), and it was made when
// the offer arrived, with everything waiting on it. So one is made and closed (it never gathers addresses: nothing goes
// on the network) the moment the hello has gone, while the page would only be waiting for the reply: at least a round
// trip to the meeting point and back. Made as the page opened instead, it held up the meeting point's own connection.

let warmed = false;

// Once per page; never throws.
export function warmRtc({ PC = globalThis.RTCPeerConnection } = {}) {
  if (warmed || typeof PC !== 'function') return;
  warmed = true;
  try { new PC().close(); } catch {}
}
