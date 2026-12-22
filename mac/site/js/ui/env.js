// What kind of page this is: the real site, or a copy served from this computer for testing.
// Test switches (?brokers=, ?test=1, ?demo=1, ?transport=relay) only work on localhost/127.0.0.1, so a link to the real
// site can never point it at someone else's message server or turn on the demo.
import { BROKERS, ICE_SERVERS, RP_ID } from '../shared/proto.js';

// The owner's own Worker relay, also a meeting point on the normal web port. A page normally learns a relay from the
// Mac (the remembered Mac, or the last backup sign-in) and keeps it in this browser's storage, but a page that has
// none still needs it: a new browser, or a frame whose storage the browser keeps apart from the real site's (Perch
// inside an about:blank tab opened by a local HTML file, or by another site). Without it such a page tried only the
// public brokers, and where those are blocked the backup sign-in ended in "No Mac answered to that name".
// A launcher file made in Setup, and a pairing link from a Mac with a relay, now name the relay themselves
// (pairlink.js parseHints, used ahead of this). This stays only for launchers made before that, and can go once
// they are replaced: it is the project owner's relay, which is no use to anyone else's Mac.
export const OWNER_RELAY = 'https://perch-relay.justrice.workers.dev';

export function pageEnv(loc = globalThis.location) {
  const local = loc.hostname === 'localhost' || loc.hostname === '127.0.0.1';
  const q = new URLSearchParams(loc.search);
  let brokers = BROKERS;
  if (local && q.get('brokers')) {
    // Only loopback WebSocket servers: the page's own CSP would block anything else anyway.
    const list = q.get('brokers').split(',').map(s => s.trim())
      .filter(u => /^wss?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(u));
    if (list.length) brokers = list;
  }
  const test = local && q.get('test') === '1';
  return {
    local,
    test,
    demo: local && q.get('demo') === '1',
    brokers,
    // The owner's relay, tried with every sign-in (not on a local test copy, which uses its own brokers).
    ownerRelay: local ? null : OWNER_RELAY,
    // In tests the Mac and the browser are on the same computer; no public STUN server is needed (or wanted).
    iceServers: test ? testStun(q) : ICE_SERVERS,
    // Tests: always use the Mac's Worker relay (when it has one), and accept a relay on this computer.
    transport: test && q.get('transport') === 'relay' ? 'relay' : 'auto',
    allowLocalRelay: test,
    // Passkeys belong to the real site's domain; a local copy can only use its own hostname.
    rpId: loc.hostname === RP_ID ? RP_ID : loc.hostname,
    params: q,
  };
}

// Tests: ?stun=<ip>:<port> asks a STUN server that never answers, as on a network that blocks what WebRTC needs (school
// and office networks).
function testStun(q) {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(q.get('stun') ?? '');
  return m ? [{ urls: `stun:${m[1]}:${m[2]}` }] : [];
}
