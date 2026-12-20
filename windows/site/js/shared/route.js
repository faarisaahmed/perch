// Which way a session's connection runs, named the same way on the computer (logs, Setup) and in the viewer (Connection
// details):
//   lan       direct, between two addresses on the same network
//   internet  direct, through a router's public address (the two ends are on different networks, or the router sends
//             traffic back in to itself)
//   turn      through a TURN relay (the owner's Cloudflare TURN key)
//   worker    through the owner's relay Worker (WebSocket, for networks that block WebRTC)
// Only `lan` is what two devices side by side on one Wi-Fi should get.

export const ROUTE_WORDS = Object.freeze({
  lan: 'Direct, on your network',
  internet: 'Direct, over the internet',
  turn: 'Through Cloudflare’s TURN relay',
  worker: 'Through your relay Worker',
});

// Private, link-local and loopback addresses (IPv4 and IPv6): ones that only mean something inside a network.
const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|127\.|::1$|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i;

export function isPrivateAddress(address) {
  return typeof address === 'string' && PRIVATE.test(address.replace(/^\[|\]$/g, ''));
}

// From the chosen candidate pair: each side's candidate type ('host' | 'srflx' | 'prflx' | 'relay') and the far side's
// address. Null when there isn't enough to say.
export function routeOf(localType, remoteType, remoteAddress) {
  if (!localType || !remoteType) return null;
  if (localType === 'relay' || remoteType === 'relay') return 'turn';
  // Two host candidates are on the same network by definition; a learned (prflx) or host address that is private is
  // too. A public IPv6 host address can be on the same network as well, but can't be told apart from far away ones.
  if (localType === 'host' && remoteType === 'host') return 'lan';
  if (isPrivateAddress(remoteAddress)) return 'lan';
  return 'internet';
}

// Which way the connection runs (above), from the candidate pair the browser chose: 'lan', 'internet',
// 'turn', or null before it has chosen. (A session over the relay Worker has no such report: the caller knows that.)
export function selectedRoute(report) {
  const all = [...(report.values ? report.values() : report)];
  const byId = new Map(all.map(s => [s.id, s]));
  const transport = all.find(s => s.type === 'transport' && s.selectedCandidatePairId);
  const pair = (transport && byId.get(transport.selectedCandidatePairId))
    ?? all.find(s => s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded');
  if (!pair) return null;
  const local = byId.get(pair.localCandidateId), remote = byId.get(pair.remoteCandidateId);
  if (!local || !remote) return null;
  return routeOf(local.candidateType, remote.candidateType, remote.address ?? remote.ip);
}

// --- address families (IPv4, IPv6) ---
// A phone on mobile data can have a public address of each kind, found by STUN at different moments (Perch host.log,
// December 2026: an iPhone's answers that held one public address went nowhere and fell back to the relay after 5 s;
// those that held two connected directly). A public IPv6 address is no use to a computer that has only IPv4, and the
// other way round, so what counts is a public address in a family the far side has too.

// '4', '6', or null (an mDNS name such as abc.local hides it).
export function familyOf(address) {
  if (typeof address !== 'string') return null;
  const a = address.replace(/^\[|\]$/g, '');
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(a)) return '4';
  return /^[0-9a-f]*:[0-9a-f:.]*$/i.test(a) && a.includes(':') ? '6' : null;
}

const CANDIDATE = /candidate:\S+ \d+ (?:udp|tcp) \d+ (\S+) \d+ typ (\w+)/gi;

// Every candidate an SDP (or one candidate line) holds: { type, address, family }.
export function candidatesOf(sdp) {
  const out = [];
  for (const m of String(sdp ?? '').matchAll(CANDIDATE)) out.push({ type: m[2].toLowerCase(), address: m[1], family: familyOf(m[1]) });
  return out;
}

const SHARED = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./; // 100.64.0.0/10: a carrier's own network, not the internet

// The families the far side can be reached in from the internet: those of its public (srflx), relay and public host
// addresses. Null when it has none, for example no STUN servers: then nothing is ruled out.
export function reachableFamilies(sdp) {
  const out = new Set();
  for (const c of candidatesOf(sdp)) {
    if (!c.family) continue;
    const open = c.type === 'srflx' || c.type === 'relay' || (c.type === 'host' && !isPrivateAddress(c.address) && !SHARED.test(c.address));
    if (open) out.add(c.family);
  }
  return out.size ? out : null;
}

// Could an address of this family reach the far side? Yes when either is unknown.
export function familyFits(family, families) {
  return !family || !families || families.has(family);
}

// "IPv4", "IPv6", "IPv4 and IPv6" for a log line: the families of the candidates of one type in an SDP ('' if none).
export function familyWords(sdp, type) {
  const f = new Set(candidatesOf(sdp).filter(c => c.type === type).map(c => c.family ?? 'hidden'));
  return ['4', '6', 'hidden'].filter(x => f.has(x)).map(x => (x === 'hidden' ? 'hidden' : `IPv${x}`)).join(' and ');
}
