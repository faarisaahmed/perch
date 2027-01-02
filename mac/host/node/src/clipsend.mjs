// A copied picture on its way to the viewer, in pieces spread over time. Sent all at once, it went ahead of every picture of the
// screen after it: over the relay a 900 kB screenshot held those back for 2.5 s on a 4 Mbit/s link and had the bitrate cut.
export const PIECE_CHARS = 12 * 1024; // base64: 50 ms of a 2 Mbit/s link
const LOOK_AGAIN_MS = 20;
const AT_LEAST_EVERY_MS = 500;        // it gets there in the end, also on a link that is always behind

export class ClipSender {
  // send(msg): false when it couldn't be. rate(): how much it may take now, kbit/s. late(): the pictures are behind.
  constructor({ send, rate, late = () => false, maxParts, partChars, now = () => performance.now(), later = setTimeout, cancel = clearTimeout }) {
    Object.assign(this, { send, rate, late, maxParts, partChars, now, later, cancel });
    this.out = null;
    this.timer = null;
  }

  // Sends `image` as clip-part messages called `id`, and `then` after the last. What was still on its way is dropped.
  start(id, image, then) {
    this.stop();
    // (Larger pieces for a picture that would make more of them than the page takes.)
    const size = Math.min(this.partChars, Math.max(PIECE_CHARS, Math.ceil(image.length / this.maxParts)));
    this.out = { id, image, then, size, n: Math.ceil(image.length / size), i: 0, at: -Infinity };
    this._next();
  }

  // A new path: what was on the old one may be lost, so from the start. (One that had all gone out is not sent again.)
  again() { if (this.out) this.out.i = 0; }

  stop() {
    this.cancel(this.timer);
    this.timer = this.out = null;
  }

  _next() {
    const o = this.out, t = this.now();
    if (!o) return;
    let wait = LOOK_AGAIN_MS;
    if (!this.late() || t - o.at >= AT_LEAST_EVERY_MS) {
      const data = o.image.slice(o.i * o.size, (o.i + 1) * o.size);
      if (this.send({ t: 'clip-part', id: o.id, i: o.i, n: o.n, data })) {
        o.at = t;
        if (++o.i === o.n) { this.stop(); this.send(o.then); return; }
        wait = data.length * 8 / Math.max(50, this.rate());
      }
    }
    this.timer = this.later(() => this._next(), wait);
    this.timer?.unref?.();
  }
}
