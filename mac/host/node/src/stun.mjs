// The STUN server's address, kept at hand. Every offer asks that server for this computer's public address, and werift
// looks its name up first: about 13 ms on the first sign-in after a pause, 41 at worst (LOG, December 2026), with the
// offer waiting. So the name is looked up now and then in the background, and a new connection gets the address itself.
// A kept address is used for an hour at most, and dropped as soon as it gives no answer; without one it's the name again.
//
// A server that gives no answer (a network that lets no such question out, a school's or an office's) held up every offer for the
// whole STUN_WAIT_MS. After one such offer the next ones wait STUN_MUTE_MS only, and ask the other servers of the list in turn;
// every MUTE_FOR_MS one waits in full again, as a server that is only slow would otherwise never be heard again.
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export const STUN_REFRESH_MS = 20 * 60000;
export const STUN_KEEP_MS = 60 * 60000;
export const STUN_WAIT_MS = 3000;
export const STUN_MUTE_MS = 500;
export const MUTE_FOR_MS = 10 * 60000;

const STUN_RE = /^stun:([^:?[\]]+)(:\d+)?$/i;

export class StunAddress {
  constructor({ iceServers = [], lookup = dnsLookup, now = () => Date.now() } = {}) {
    Object.assign(this, { servers: iceServers, lookup, now });
    this.turn = 0;        // which of the STUN servers is asked
    this.muteUntil = -Infinity; // offers wait little until then: one got no public address
    this.byName = true;   // how the last offer went: by the server's name, or by the address kept
    this.looking = null;
    this.timer = null;
    this._choose();
  }

  // werift asks only the first STUN server of the list: the one whose turn it is goes there.
  _choose() {
    this.kept = null;
    const all = this.servers.flatMap(s => s.urls).filter(u => /^stuns?:/i.test(u)), at = all.length ? this.turn % all.length : 0;
    this.list = at ? [{ urls: all[at] }, ...this.servers] : this.servers;
    const m = STUN_RE.exec(all[at] ?? '');
    this.name = m && !isIP(m[1]) ? m[1] : null;
    this.port = m?.[2] ?? '';
  }

  // How long an offer may wait for the server's answer.
  get waitMs() { return this.now() < this.muteUntil ? STUN_MUTE_MS : STUN_WAIT_MS; }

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
    const { name } = this;
    this.looking ??= Promise.resolve().then(() => this.lookup(name, { family: 4 }))
      .then(r => { if (isIP(r?.address) === 4 && name === this.name) this.kept = { address: r.address, at: this.now() }; }, () => {})
      .finally(() => { this.looking = null; });
    return this.looking;
  }

  // The list for a new connection: the first STUN server by its address, if a fresh enough one is known.
  iceServers() {
    this.byName = true;
    if (!this.name) return this.list;
    const age = this.kept ? this.now() - this.kept.at : Infinity;
    if (!(age >= 0 && age < STUN_KEEP_MS)) { this.kept = null; this.refresh(); return this.list; }
    this.byName = false;
    return [{ urls: `stun:${this.kept.address}${this.port}` }, ...this.list];
  }

  // An offer is ready. Without a public address in it, the kept one may be dead: the next offer goes by name.
  offered(sdp) {
    if (/ typ srflx/.test(sdp)) { this.muteUntil = -Infinity; return; }
    if (this.now() >= this.muteUntil) this.muteUntil = this.now() + MUTE_FOR_MS;
    // (By name before another server is asked: the kept address may be what is dead.)
    if (!this.byName) { this.kept = null; return; }
    this.turn++;
    this._choose();
  }
}
