// A picture from this device's clipboard on its way to the computer, in small pieces, never many ahead of what has arrived. Sent as fast
// as the connection took it, the whole picture went ahead of every key, click and answer after it: by the relay, where all of them share
// one line, no key got through and the screen stood still for 4 s (2 MB at 4 Mbit/s), or 11 s at 1.5. What waits inside the browser and
// the system can't be seen from here (bufferedAmount was 0 with a second's worth on its way), so the computer is asked: a ping goes behind
// the pieces, and its answer says that they are there and how long the line is.
const PART = 48 * 1024;              // base64 characters in a piece, the most the computer takes
const SMALL = 12 * 1024;             // and usually: 50 ms of a 2 Mbit/s line
const MOST_PARTS = 560;              // the computer takes a few more
// How much may be on its way: what the line brings there in an empty line's round trip, and in `queue` ms more, which is what a key waits.
// (Measured by what arrives, not by how long an answer takes: a browser begins slowly on every line and speeds up only while it has more to
// send than it may; held back for its slow answers, 1 MB took 4.6 s and not 2.6 on a fast line of 100 ms.) `first`, `least`, `most`: characters.
// (`most` is asked about ten times a second at the most: no more than the 400 pieces a second the computer takes.)
const BY_RELAY = { queue: 50, first: 36 * 1024, least: 20 * 1024, most: 384 * 1024 };
const DIRECT = { queue: 160, first: 96 * 1024, least: 32 * 1024, most: 480 * 1024 }; // (the pictures have a way of their own there)
const PING_EVERY_MS = 100;           // (it takes 20 messages a second)
const PING_LOST_MS = 2000;
const TIMES = 5;                     // begun again after a new connection, at most
const ANSWER_MS = 30000;             // for the clipboard, once it has everything

let pings = 0; // (for all of them together: a late answer to one picture's isn't taken for the next one's)

export class ClipUp {
  // send(msg). path(): which connection it is, another number when what was on its way may be lost; null while there is none.
  // over(): the session has ended.
  constructor({ send, path = () => 0, over = () => false, direct = false, now = () => performance.now() }) {
    Object.assign(this, { send, path, over, now, may: direct ? DIRECT : BY_RELAY });
    this.pings = new Map();
    this.stopped = this.taken = this.waiting = false;
  }

  // Sends the picture, then what `last(id)` makes, until the computer has said it has it (done). False: it didn't get there.
  async run(image, last) {
    const size = Math.min(PART, Math.max(SMALL, Math.ceil(image.length / MOST_PARTS))), n = Math.ceil(image.length / size);
    for (let times = 0; times < TIMES; times++) {
      while (this.path() === null && !this.taken && !this._ended()) await this._wait(50);
      if (this.taken) return true;
      if (this._ended()) return false;
      const path = this.path(), id = Math.random().toString(36).slice(2, 12), same = () => this.path() === path && !this.taken && !this._ended();
      this.out = this.there = this.asked = 0;
      this.room = this.may.first;
      this.rates = [];
      this.best = Infinity;
      this.pings.clear();
      this.pingAt = -Infinity;
      this._ping(); // (nothing ahead of it: how long an answer takes by itself)
      for (let i = 0; i < n && same();) {
        if (this.out - this.there >= this.room) { this._askAgain(); await this._wait(20); continue; }
        const data = image.slice(i * size, (i + 1) * size);
        this.send({ t: 'clip-part', id, i: i++, n, data });
        this.out += data.length;
        if (this.out - this.asked >= this.room / 2) this._ping();
      }
      if (this.taken) return true;
      if (this._ended()) return false;
      if (!same()) continue;
      this.send(last(id));
      this.waiting = true; // (from now on: an answer held up on the line until after the next beginning counts too, or it was pasted twice)
      const until = this.now() + ANSWER_MS;
      while (same() && this.now() < until) await this._wait(50);
      if (this.taken) return true;
      if (same()) return false;
    }
    return false;
  }

  // The computer's answer to one of the pings. False: it is somebody else's.
  pong(n) {
    const p = this.pings.get(n);
    if (!p) return n < 0;
    for (const k of this.pings.keys()) if (k >= n) this.pings.delete(k); // (they count down)
    const took = Math.max(1, this.now() - p.at), { queue, least, most } = this.may;
    this.best = Math.min(this.best, took);
    this.there = Math.max(this.there, p.out);
    if (p.out > 0) { // (what arrived while it was asked, a round trip at least; the best of the last three)
      this.rates = [(this.there - p.there) / took, ...this.rates].slice(0, 3);
      this.room = Math.min(most, Math.max(least, Math.max(...this.rates) * (this.best + Math.max(queue, this.best))));
    }
    this.wake?.();
    return true;
  }

  // It has answered what goes last.
  done() { if (this.waiting) { this.taken = true; this.wake?.(); } }
  stop() { this.stopped = true; this.wake?.(); }

  _ended() { return this.stopped || this.over(); }

  _ping() {
    const at = this.now();
    if (at - this.pingAt < PING_EVERY_MS) return;
    this.pingAt = at;
    this.asked = this.out;
    this.pings.set(--pings, { at, out: this.out, there: this.there });
    this.send({ t: 'ping', n: pings, ts: Math.round(at * 10) / 10 });
  }

  // Everything that may be on its way is: some of it not asked about yet, or the asking was lost.
  _askAgain() { if (this.asked < this.out || this.now() - this.pingAt > PING_LOST_MS) this._ping(); }

  _wait(ms) {
    return new Promise(resolve => {
      const t = setTimeout(go, ms), me = this;
      function go() { clearTimeout(t); if (me.wake === go) me.wake = null; resolve(); }
      this.wake = go;
    });
  }
}
