// Which turn of the 16-bit sequence number each RTP packet we encrypt belongs to (SRTP's rollover counter, RFC 3711
// 3.3.1), worked out the way RFC 3711 appendix A says: from how far its number is from the newest one sent.
//
// werift 0.25.0 guesses it from the packet just before, within 100 numbers either side of the wrap, and changes its
// count on any packet, retransmissions too. A lost packet numbered 0 sent again more than 100 packets after the
// wrap counted as another wrap, and so did one numbered 65436-65535 sent again just before number 100 came up
// uncounted: from then on every packet was encrypted for the wrong turn, the browser threw every one away, and the
// picture froze for good while sound, input and the data channel carried on. Retransmissions of packet 0 were seen
// 26-90 packets after the wrap on a lossy link (Perch, mac/tests/e2e/latency.bench.mjs, PERCH_TEST_NETEM, December 2026),
// and at 8 Mbit/s the number wraps every minute and a half.

// The turn for packet `seq` given `state` ({ high, roc }, the newest number sent and its turn), updating `state` if
// it is newer. A sender only ever goes back a little, to send again what was lost (werift keeps the last 128 packets
// for that, media.mjs the last RESEND_HISTORY; up to RESEND_WINDOW behind is taken as one): such a packet is from the
// turn before if its number is above the newest, i.e. from before the wrap. Anything else is a new packet, a new turn
// if its number went past 65535. (Well inside half the range, where a receiver tells late from early.)
export const RESEND_WINDOW = 4096;
export function rocFor(state, seq) {
  if (state.high === undefined) {
    state.high = seq;
    state.roc = 0;
    return 0;
  }
  const behind = (state.high - seq) & 0xffff;
  if (behind === 0) return state.roc;
  if (behind <= RESEND_WINDOW) return seq > state.high ? Math.max(0, state.roc - 1) : state.roc;
  if (seq < state.high) state.roc += 1;
  state.high = seq;
  return state.roc;
}

// werift's SrtpSession encrypts each RTP packet with its own guess at the turn; this puts rocFor in its place.
// (Its count is kept alongside, so nothing else that reads it sees anything new.)
export function patchSrtpRollover(SrtpSession) {
  if (!SrtpSession?.prototype?.encrypt || SrtpSession.prototype.encrypt.perchRoc) return false;
  const encrypt = function (payload, header) {
    const ctx = this.localContext;
    if (!ctx?.cipher?.encryptRtp || typeof ctx.getSrtpSsrcState !== 'function') return ctx.encryptRtp(payload, header);
    const s = ctx.getSrtpSsrcState(header.ssrc);
    s.perch ??= {};
    const roc = rocFor(s.perch, header.sequenceNumber);
    s.rolloverCounter = s.perch.roc;
    s.lastSequenceNumber = s.perch.high;
    s.rolloverHasProcessed = true;
    return ctx.cipher.encryptRtp(header, payload, roc);
  };
  encrypt.perchRoc = true;
  SrtpSession.prototype.encrypt = encrypt;
  return true;
}
