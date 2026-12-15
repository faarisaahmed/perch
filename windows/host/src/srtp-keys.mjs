// werift encrypts every RTP and RTCP packet with a cipher made afresh from the raw session key (a Buffer), and Node
// imports a raw key anew on each one: 22-28 µs a packet, 6 µs with the key imported once as a KeyObject (Node 24,
// AES-128-GCM, 1200 bytes). At 60 fps and 8 Mbit/s, some 850 packets a second, that was about a quarter of the host's
// own work (a --cpu-prof of mac/tests/e2e/latency.bench.mjs, December 2026). werift only ever hands these keys to
// createCipheriv/createDecipheriv, which take either, so once a session has its keys they are imported here, once.
import { createSecretKey } from 'node:crypto';

const KEYS = ['srtpSessionKey', 'srtcpSessionKey'];

// A cipher's raw keys, as KeyObjects (left as they are if they are anything else).
export function prepareKeys(cipher) {
  if (!cipher) return 0;
  let n = 0;
  for (const k of KEYS) {
    if (Buffer.isBuffer(cipher[k]) && cipher[k].length) { cipher[k] = createSecretKey(cipher[k]); n++; }
  }
  return n;
}

// werift's SRTP and SRTCP sessions share a base class whose start() makes both directions' ciphers; this imports
// their keys straight after.
export function patchSrtpKeys(SrtpSession) {
  const base = SrtpSession && Object.getPrototypeOf(SrtpSession.prototype);
  if (typeof base?.start !== 'function' || base.start.perchKeys) return false;
  const start = base.start;
  const patched = function (...args) {
    const out = start.apply(this, args);
    try {
      prepareKeys(this.localContext?.cipher);
      prepareKeys(this.remoteContext?.cipher);
    } catch {} // a key werift can't import as a KeyObject still works as the Buffer it was
    return out;
  };
  patched.perchKeys = true;
  base.start = patched;
  return true;
}
