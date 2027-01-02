// Relay rooms made ahead of time, the nearest first (WorkerRelay.prepare, in wsrelay.mjs, takes one for each connection).
//
// A room is a Durable Object, which Cloudflare puts in some data centre when it is first opened and never moves. Where
// varies: of ten rooms opened from one computer, five answered in a steady 16-18 ms and five in 23-33 ms, less steadily,
// and each stayed as it was. A first opening is also slow: 303 ms (median of 15), against 160 ms for a room opened before
// (371 and 230 ms when those had been left alone for 14 minutes).
// So while nobody is connected a few are opened, timed and left, and the nearest are kept.
//
// A name is still 16 random bytes and still used for one connection only. Until then only this computer and its relay
// know it, and it is never written down.
import { randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { toB64url } from '../../../site/js/shared/bytes.js';

export const KEEP_ROOMS = 3;                    // enough for a few connections in a row before there is time to make more
const FIRST_ROOMS = 6, MORE_ROOMS = 4;          // made and timed at first, and to replace used ones
const PINGS = 10, PING_GAP_MS = 40;
const ROOM_TIMEOUT_MS = 6000;
const FRESH_FOR_MS = 6 * 3600 * 1000;           // then all are made again: routes change
const RETRY_AFTER_MS = 10 * 60 * 1000;          // after the relay couldn't be reached

export const roomName = () => toB64url(new Uint8Array(randomBytes(16)));

// Which network this computer is on, as far as its addresses tell. (IPv4 only: IPv6 ones change by themselves.)
function network() {
  return Object.values(networkInterfaces()).flat().filter(a => a && !a.internal && (a.family === 'IPv4' || a.family === 4))
    .map(a => a.address).sort().join(' ');
}

// Calls `changed` when this computer is on another network than before, or on one again. (Not while it is on none.)
export function watchNetwork(changed, { net = network, everyMs = 5000 } = {}) {
  let last = net();
  const timer = setInterval(() => {
    const is = net();
    if (is === last) return;
    last = is;
    if (is) changed();
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

// Opens the room, times PINGS round trips to it and leaves. Resolves to the median in ms once the relay has closed this
// side too (so the room is empty again), or null.
export function timeRoom(base, room, WebSocketImpl = globalThis.WebSocket, { timeoutMs = ROOM_TIMEOUT_MS, gapMs = PING_GAP_MS } = {}) {
  return new Promise(resolve => {
    const rtts = [];
    let ws, sentAt, next = null, done = false;
    const finish = ms => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(next);
      try { ws?.close(); } catch {}
      resolve(ms);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();
    try { ws = new WebSocketImpl(`${base.replace(/^http/, 'ws')}/v1/room/${room}?role=viewer`); } catch { return finish(null); }
    const ping = () => { sentAt = performance.now(); try { ws.send('ping'); } catch { finish(null); } };
    ws.onopen = ping;
    ws.onerror = () => finish(null);
    ws.onclose = () => finish(rtts.length === PINGS ? rtts.sort((a, b) => a - b)[PINGS / 2] : null);
    ws.onmessage = ev => {
      if (ev.data !== 'pong' || rtts.length === PINGS) return;
      rtts.push(performance.now() - sentAt);
      if (rtts.length < PINGS) next = setTimeout(ping, gapMs);
      else try { ws.close(); } catch { finish(null); }
    };
  });
}

export class NearRooms {
  constructor({ log = null, now = () => Date.now(), time = timeRoom, net = network } = {}) {
    Object.assign(this, { log, now, time, net });
    this.clear();
  }

  clear() {
    this.rooms = [];       // [{room, ms}], nearest first
    this.base = this.madeOn = null;
    this.madeAt = this.retryAt = -Infinity;
    this.making = null;
  }

  // The nearest room ready at this relay, for one connection, or null.
  take(base) {
    if (base !== this.base || !this.rooms.length || this.net() !== this.madeOn) return null;
    return this.rooms.shift();
  }

  // Called now and then while nobody is connected: makes rooms if there are too few, or they are old, or were timed on
  // another network. One at a time, so they don't delay each other.
  keep(base) {
    if (this.making) return this.making;
    const on = this.net();
    if (!base || !on) return null;
    if (base !== this.base || on !== this.madeOn) { this.clear(); this.base = base; this.madeOn = on; }
    const t = this.now();
    const old = t - this.madeAt >= FRESH_FOR_MS;
    if (t < this.retryAt || (!old && this.rooms.length >= KEEP_ROOMS)) return null;
    const making = this._make(base, old ? FIRST_ROOMS : MORE_ROOMS, old, () => this.making === making);
    this.making = making;
    return making;
  }

  async _make(base, count, afresh, current) {
    await null;            // so that `current` can see this.making
    const made = [];
    for (let i = 0; i < count && current(); i++) {
      const room = roomName();
      const ms = await this.time(base, room);
      if (ms === null) break;
      made.push({ room, ms });
    }
    if (!current()) return;   // the relay or the network changed meanwhile
    this.making = null;
    if (made.length < count) this.retryAt = this.now() + RETRY_AFTER_MS;
    if (!made.length) return;
    if (afresh) this.madeAt = this.now();
    this.rooms = [...(afresh ? [] : this.rooms), ...made].sort((a, b) => a.ms - b.ms).slice(0, KEEP_ROOMS);
    this.log?.info(`worker relay: nearest rooms ${this.rooms.map(r => Math.round(r.ms)).join(', ')} ms away ` +
      `(of ${made.length} timed: ${made.map(r => Math.round(r.ms)).sort((a, b) => a - b).join(', ')})`);
  }
}
