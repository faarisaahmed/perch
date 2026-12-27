// The STUN server's address, kept at hand. Every offer asks that server for this computer's public address, and werift
// looks its name up first: about 13 ms on the first sign-in after a pause, 41 at worst (LOG, December 2026), with the
// offer waiting. So the name is looked up now and then in the background, and a new connection gets the address itself.
// A kept address is used for an hour at most, and dropped as soon as it gives no answer; without one it's the name again.
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export const STUN_REFRESH_MS = 20 * 60000;
export const STUN_KEEP_MS = 60 * 60000;

const STUN_RE = /^stun:([^:?[\]]+)(:\d+)?$/i;

export class StunAddress {
  constructor({ iceServers = [], lookup = dnsLookup, now = () => Date.now() } = {}) {
    Object.assign(this, { list: iceServers, lookup, now });
    this.kept = null;     // {address, at}
    this.looking = null;
    this.timer = null;
    // werift asks only the first STUN server of the list.
    const first = iceServers.flatMap(s => s.urls).find(u => /^stuns?:/i.test(u));
    const m = STUN_RE.exec(first ?? '');
    this.name = m && !isIP(m[1]) ? m[1] : null;
    this.port = m?.[2] ?? '';
  }

  start() {
    if (!this.name || this.timer) return;
    this.refresh();
    this.timer = setInterval(() => this.refresh(), STUN_REFRESH_MS);
    this.timer.unref?.();
  }

  // Never throws: offline, the last address stays until it is too old.
  refresh() {
    if (!this.name) return Promise.resolve();
    // IPv4: werift asks for the public address over IPv4 only.
    this.looking ??= Promise.resolve().then(() => this.lookup(this.name, { family: 4 }))
      .then(r => { if (isIP(r?.address) === 4) this.kept = { address: r.address, at: this.now() }; }, () => {})
      .finally(() => { this.looking = null; });
    return this.looking;
  }

  // The list for a new connection: the first STUN server by its address, if a fresh enough one is known.
  iceServers() {
    if (!this.name) return this.list;
    const age = this.kept ? this.now() - this.kept.at : Infinity;
    if (!(age >= 0 && age < STUN_KEEP_MS)) { this.kept = null; this.refresh(); return this.list; }
    return [{ urls: `stun:${this.kept.address}${this.port}` }, ...this.list];
  }

  // An offer is ready. Without a public address in it, the kept one may be dead: the next offer goes by name.
  offered(sdp) {
    if (this.kept && !/ typ srflx/.test(sdp)) this.kept = null;
  }
}
