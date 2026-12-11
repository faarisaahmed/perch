// Is this browser on the computer's own network? Asked when no public address turned up for this browser (no STUN
// answer in time) and the page was about to go by the Worker relay: a phone on the home Wi-Fi whose STUN answer is
// slow went by the relay, at a third of the picture, though the computer was a room away (host.log, December 2026:
// most of an iPhone's sign-ins at home went "over the Worker relay (its network looked blocked)", and the ones that
// didn't went "direct, on your network").
//
// The relay says what public address it saw this browser come from (/v1/info's `ip`). The computer's offer carries
// its own: its public IPv4 address (a STUN candidate) and its IPv6 addresses (host candidates, public in IPv6). The
// same IPv4 address, or the same IPv6 /64 (one network's prefix), means the same network.

// This browser's public address as the relay at `base` sees it, or null (an older relay, or no answer in time).
export async function publicAddress(base, { fetchImpl = globalThis.fetch, timeoutMs = 2500 } = {}) {
  try {
    const r = await fetchImpl(new URL('/v1/info', base), { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
    const info = r.ok ? await r.json() : null;
    return typeof info?.ip === 'string' && info.ip.length <= 64 ? info.ip : null;
  } catch {
    return null;
  }
}

// An IPv6 address as eight numbers, or null.
export function ipv6Groups(addr) {
  const a = String(addr).toLowerCase().split('%')[0];
  if (a.includes('.')) return null; // IPv4 written as IPv6: not a network's prefix
  const halves = a.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : null;
  const groups = tail === null ? head : [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
  if (groups.length !== 8 || !groups.every(g => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map(g => parseInt(g, 16));
}

const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;

// The addresses the computer's offer names, with their kinds.
function candidates(sdp) {
  const out = [];
  for (const m of String(sdp ?? '').matchAll(/^a=candidate:\S+ \d+ \S+ \d+ (\S+) \d+ typ (\w+)/gm)) out.push({ addr: m[1], type: m[2] });
  return out;
}

// True when `ip` (this browser's public address) is the computer's network, going by its offer.
export function sameNetwork(ip, offerSdp) {
  if (typeof ip !== 'string' || !ip) return false;
  const cands = candidates(offerSdp);
  if (IPV4_RE.test(ip)) return cands.some(c => c.type === 'srflx' && c.addr === ip);
  const mine = ipv6Groups(ip);
  if (!mine || (mine[0] & 0xe000) !== 0x2000) return false; // only a global address (2000::/3) names a network
  return cands.some(c => {
    const theirs = c.addr.includes(':') ? ipv6Groups(c.addr) : null;
    return theirs && theirs.slice(0, 4).every((g, i) => g === mine[i]);
  });
}
