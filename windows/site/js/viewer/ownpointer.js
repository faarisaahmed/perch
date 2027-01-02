// The computer's pointer, drawn by this page. In the picture it comes a whole round trip after the finger that moves it (55 to
// 129 ms on a phone network, December 2026); drawn here it is under the finger at once, and the computer needn't send a
// changed picture for every move. Its shape comes from the computer (`cur`), which leaves it out of the picture meanwhile, and so
// does its place whenever that changes (`curat`): while a finger is moving it that is old news, and what counts is the
// last one after it stopped.
import { pictureRect } from './coords.js';

const SETTLE_MS = 180;   // after the last move, and a round trip: from then on the computer's word counts
// Words that still come one after another shortly after a move are places on the way, later than the ping says: the last one counts.
const LATE_MS = 1500, QUIET_MS = 100;
const KEPT_SHAPES = 80;

export class OwnPointer {
  // parent: the element the picture is in (zoomed with it); picture(): {width, height, vw, vh, shape, pan} as pictureRect takes
  // them; ping(): ms; onPlace(p): the computer moved its pointer itself, to p (0..1).
  constructor({ parent, picture, ping = () => 0, onPlace = () => {}, now = () => performance.now() }) {
    Object.assign(this, { parent, picture, ping, onPlace, now });
    this.shapes = new Map(); // n -> data URL
    this.shape = null;       // {n, w, h, hx, hy, sw, sh}: null while the pointer is in the picture
    this.at = null;
    this.movedAt = -Infinity;
    this.said = null;        // the computer's last word on where it is, not yet taken
  }

  message(m) {
    if (m.t === 'curat') {
      if (!(Number.isFinite(m.x) && Number.isFinite(m.y))) return;
      this.said = { x: m.x, y: m.y };
      this.saidAt = this.now();
      this._settle();
      return;
    }
    if (m.n === null || m.n === 0) {
      this.shape = m.n === null ? null : { n: 0 };
      if (m.n === null) this.shapes.clear(); // (the computer starts counting afresh)
      return this._draw();
    }
    if (![m.w, m.h, m.sw, m.sh].every(v => v > 0) || ![m.hx, m.hy].every(Number.isFinite)) return;
    if (typeof m.png === 'string' && /^[A-Za-z0-9+/=]+$/.test(m.png)) {
      if (this.shapes.size >= KEPT_SHAPES) this.shapes.delete(this.shapes.keys().next().value);
      this.shapes.set(m.n, `data:image/png;base64,${m.png}`);
    }
    // (One whose image never came: the last shape stays, better than none.)
    if (this.shapes.has(m.n)) this.shape = m;
    this._draw();
  }

  // This page moved the pointer, to (x, y).
  moved(x, y) {
    this.at = { x, y };
    this.movedAt = this.now();
    this._draw();
    this._settle();
  }

  _settle() {
    clearTimeout(this.timer);
    if (!this.said) return;
    const t = this.now(), quiet = t - this.movedAt < LATE_MS ? this.saidAt + QUIET_MS : 0;
    const wait = Math.max(this.movedAt + SETTLE_MS + this.ping(), quiet) - t;
    if (wait > 0) { this.timer = setTimeout(() => this._settle(), wait); return; }
    const p = this.said;
    this.said = null;
    if (this.at && Math.abs(p.x - this.at.x) < 0.001 && Math.abs(p.y - this.at.y) < 0.001) return;
    this.at = p;
    this.onPlace(p);
    this._draw();
  }

  // Draws it where it is: again whenever the picture's size, shape or place on the page changes.
  place() { this._draw(); }

  _draw() {
    const s = this.shape, p = this.at, on = !!(s?.n && p) && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1;
    if (!on) { if (this.el) this.el.hidden = true; return; }
    if (!this.el) {
      this.el = document.createElement('img');
      this.el.className = 'own-pointer';
      this.el.alt = '';
      this.el.draggable = false;
      this.parent.append(this.el);
    }
    const { width, height, vw, vh, shape, pan } = this.picture();
    const r = pictureRect(width, height, vw, vh, shape, pan), kx = r.width / s.sw, ky = r.height / s.sh;
    const src = this.shapes.get(s.n);
    if (this.src !== src) this.el.src = this.src = src;
    this.el.style.width = `${(s.w * kx).toFixed(2)}px`;
    this.el.style.height = `${(s.h * ky).toFixed(2)}px`;
    this.el.style.transform = `translate(${(r.x + p.x * r.width - s.hx * kx).toFixed(2)}px, ${(r.y + p.y * r.height - s.hy * ky).toFixed(2)}px)`;
    this.el.hidden = false;
  }

  remove() {
    clearTimeout(this.timer);
    this.el?.remove();
    this.el = null;
  }
}
