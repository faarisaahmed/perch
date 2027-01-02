// Touch gestures for phones and tablets, as a pure state machine: feed it finger events, it returns actions.
//
//   tap                      → left click where the finger was (a second tap soon after → double click)
//   long press (~0.5 s)      → right click
//   short hold, then drag    → drag with the left button held (moving files, selecting text)
//   one finger moved at once → just moves the Mac's pointer (for menus and tooltips)
//   two fingers moved        → scroll (or, when zoomed in, move around the zoomed picture)
//   two fingers flicked      → scroll that glides on after they lift ({a: 'fling'}); the next touch stops it
//   pinch                    → zoom this view in or out (nothing changes on the Mac)
//   two-finger double tap    → back to the whole screen
//   three fingers sideways   → swipe: next (fingers move left) or previous, like a Mac trackpad; up or down too
//   two- or three-finger tap → nothing of its own ({a: 'gesture'}), unless Settings > Controls gives it something
//
// The gestures that can be changed (viewer/bindings.js GESTURES) carry their name as `g`: the viewer either lets
// the action happen as it is or does what was chosen instead.
//
// Positions in and out are page (client) pixels; viewer/pointer.js maps them to the Mac's screen and sends them.
// Time comes in as an argument (milliseconds) so tests can replay exact sequences. When nextTimer() returns a time,
// call tick(time) then: that's how a long press fires while the finger stays still.

export const TOUCH = Object.freeze({
  SLOP_PX: 10,         // a finger can wobble this much and still count as still
  DOUBLE_SLOP_PX: 30,  // how close the second tap of a double tap must land
  DOUBLE_MS: 350,      // longest gap between the taps of a double tap
  DRAG_HOLD_MS: 250,   // hold at least this long before moving to drag rather than just move the pointer
  STILL_PX: 3,         // that hold is at rest: moved less than this for STILL_MS. A finger that starts slowly isn't holding
  STILL_MS: 300,
  SET_OFF_MS: 200,     // ... or for this long, and then off at once: 10 px in less than SET_OFF of that time. However slowly a
  SET_OFF: 0.4,        // finger gathers speed from nothing, those take it half as long again as its first 3 px, or more
  LONG_PRESS_MS: 550,  // hold this long without moving for a right click
  TWO_TAP_MS: 300,     // two fingers down and up within this is a two-finger tap
  PINCH_PX: 24,        // fingers this much closer or further apart (and more than they moved together) is a pinch
  SWIPE_PX: 60,        // three fingers moving this far together is a swipe
  FLICK_MS: 100,       // a flick's speed is that of its last this many ms, and both fingers lift within as long
  FLICK_STILL_MS: 50,  // fingers at rest this long before they lift: not a flick
  FLICK_MIN: 0.25,     // nor one slower than this (px per ms)
  FLICK_MOST: 6,
});

// How a flicked page glides on: its speed falls to a third every GLIDE_MS, about as in a phone's own lists, until it is
// slower than GLIDE_END px per ms. Without it a page stopped dead under a lifted finger, as nothing else on a phone does.
export const GLIDE_MS = 325, GLIDE_END = 0.05;
// How much of the way (speed × GLIDE_MS in all) is done after `ms`, and the speed left, as a share of the first.
export const glideDone = ms => 1 - Math.exp(-ms / GLIDE_MS);
export const glideSpeed = ms => Math.exp(-ms / GLIDE_MS);

const dist = (ax, ay, bx, by) => Math.hypot(ax - bx, ay - by);

export class TouchGestures {
  constructor({ isZoomed = () => false, options = {} } = {}) {
    this.isZoomed = isZoomed;
    this.o = { ...TOUCH, ...options };
    this.touches = new Map(); // id -> {x, y}
    this.state = 'idle';      // idle | one | two | three | rest (extra fingers: ignore until all are lifted)
    this.one = null;
    this.two = null;
    this.timerAt = null;
    this.lastTap = null;      // {x, y, t, n}
    this.lastTwoTap = null;   // time
    this.flick = null;        // a scroll one finger has lifted from: {vx, vy, x, y, t}
  }

  nextTimer() { return this.timerAt; }

  // quiet: this touch stopped a glide, and is not a tap.
  down(id, x, y, t, quiet = false) {
    const out = [];
    this.flick = null;
    this.touches.set(id, { x, y });
    if (this.state === 'idle') {
      this.state = 'one';
      this.one = { id, sx: x, sy: y, x, y, st: t, mode: 'pending', quiet, rx: x, ry: y, rt: t, rest: 0 };
      this.timerAt = quiet ? null : t + this.o.LONG_PRESS_MS;
    } else if (this.state === 'one') {
      // A second finger: whatever the first one was doing becomes a two-finger gesture.
      if (this.one.mode === 'drag') out.push({ a: 'up', b: 0, x: this.one.x, y: this.one.y });
      this.one = null;
      this.timerAt = null;
      this._startTwo(t);
    } else if (this.state === 'two') {
      this.two = null;
      this.state = 'three';
      this.three = { c0: this._centroid(), fired: false, st: t };
    } else if (this.state === 'three') {
      this.state = 'rest';
      this.three = null;
    }
    return out;
  }

  _centroid() {
    let x = 0, y = 0;
    for (const p of this.touches.values()) { x += p.x; y += p.y; }
    const n = Math.max(1, this.touches.size);
    return { x: x / n, y: y / n };
  }

  move(id, x, y, t) {
    const out = [];
    const p = this.touches.get(id);
    if (!p) return out;
    p.x = x;
    p.y = y;
    if (this.state === 'one' && this.one.id === id) {
      const g = this.one;
      g.x = x;
      g.y = y;
      // (Its longest rest so far. By the time alone that 10 px took, moving the pointer slowly to something small, 30 px in
      // 0.8 s, pressed the button and dragged.)
      if (g.mode === 'pending' && dist(x, y, g.rx, g.ry) > this.o.STILL_PX) {
        if (t - g.rt > g.rest) Object.assign(g, { rest: t - g.rt, restAt: t });
        Object.assign(g, { rx: x, ry: y, rt: t });
      }
      if (g.mode === 'pending' && dist(x, y, g.sx, g.sy) > this.o.SLOP_PX) {
        this.timerAt = null;
        const held = g.rest >= this.o.STILL_MS || (g.rest >= this.o.SET_OFF_MS && t - g.restAt < g.rest * this.o.SET_OFF);
        if (t - g.st < this.o.DRAG_HOLD_MS || !held) {
          g.mode = 'hover';
        } else {
          g.mode = 'drag';
          out.push({ a: 'down', b: 0, x: g.sx, y: g.sy });
        }
      }
      if (g.mode === 'hover') out.push({ a: 'move', x, y });
      else if (g.mode === 'drag') out.push({ a: 'drag', x, y });
    } else if (this.state === 'two' && this.two.ids.includes(id)) {
      out.push(...this._moveTwo(t));
    } else if (this.state === 'three' && !this.three.fired) {
      const c = this._centroid(), dx = c.x - this.three.c0.x, dy = c.y - this.three.c0.y;
      if (Math.hypot(dx, dy) >= this.o.SWIPE_PX) {
        this.three.fired = true;
        const sideways = Math.abs(dx) >= Math.abs(dy);
        out.push({ a: 'swipe', dir: sideways ? (dx < 0 ? 1 : -1) : (dy < 0 ? 'up' : 'down'),
          g: sideways ? (dx < 0 ? 'swipeLeft' : 'swipeRight') : (dy < 0 ? 'swipeUp' : 'swipeDown'), x: this.three.c0.x, y: this.three.c0.y });
      }
    }
    return out;
  }

  up(id, x, y, t) {
    const out = [];
    if (!this.touches.has(id)) return out;
    this.touches.delete(id);
    if (this.state === 'one' && this.one.id === id) {
      const g = this.one;
      if (g.mode === 'pending') { if (!g.quiet) out.push(this._tap(g, t)); }
      else if (g.mode === 'drag') out.push({ a: 'up', b: 0, x, y });
      this._reset();
    } else if (this.state === 'two') {
      if (this.two.mode === 'pending' && t - this.two.st <= this.o.TWO_TAP_MS) {
        const { x: cx, y: cy } = this.two.c0;
        if (this.lastTwoTap !== null && this.two.st - this.lastTwoTap <= this.o.DOUBLE_MS) {
          out.push({ a: 'reset', g: 'twoDoubleTap', x: cx, y: cy });
          this.lastTwoTap = null;
        } else {
          out.push({ a: 'gesture', g: 'twoTap', x: cx, y: cy });
          this.lastTwoTap = t;
        }
      }
      if (this.two.mode === 'scroll') this.flick = this._flick(t);
      this.two = null;
      this.state = this.touches.size ? 'rest' : 'idle';
    } else if (this.state === 'three') {
      // Three fingers down and up again quickly, without swiping: a three-finger tap.
      if (!this.three.fired && t - this.three.st <= this.o.TWO_TAP_MS * 1.5) out.push({ a: 'gesture', g: 'threeTap', x: this.three.c0.x, y: this.three.c0.y });
      this.three = null;
      this.state = this.touches.size ? 'rest' : 'idle';
    } else if (this.state === 'rest' && this.touches.size === 0) {
      this.state = 'idle';
      const f = this.flick;
      this.flick = null;
      if (f && t - f.t <= this.o.FLICK_MS) out.push({ a: 'fling', vx: f.vx, vy: f.vy, x: f.x, y: f.y });
    }
    return out;
  }

  // The browser took the touches away (a system gesture, an alert): let go of anything held.
  cancel() {
    const out = [];
    if (this.state === 'one' && this.one.mode === 'drag') out.push({ a: 'up', b: 0, x: this.one.x, y: this.one.y });
    this.touches.clear();
    this.flick = null;
    this._reset();
    return out;
  }

  tick(t) {
    if (this.timerAt === null || t < this.timerAt) return [];
    this.timerAt = null;
    if (this.state !== 'one' || this.one.mode !== 'pending') return [];
    // (Still on its way, slowly: no press until it rests.)
    if (t - this.one.rt < this.o.STILL_MS) { this.timerAt = this.one.rt + this.o.STILL_MS; return []; }
    this.one.mode = 'done'; // the finger is still down, but this touch has done its job
    this.lastTap = null;
    return [{ a: 'click', b: 2, n: 1, x: this.one.sx, y: this.one.sy, g: 'longPress' }];
  }

  // --- internals ---

  _tap(g, t) {
    let n = 1, x = g.sx, y = g.sy;
    const last = this.lastTap;
    if (last && g.st - last.t <= this.o.DOUBLE_MS && dist(x, y, last.x, last.y) <= this.o.DOUBLE_SLOP_PX) {
      // Click where the first tap was: the Mac only counts a double click if both land on (almost) the same spot.
      n = Math.min(last.n + 1, 3);
      x = last.x;
      y = last.y;
    }
    this.lastTap = { x, y, t, n };
    return { a: 'click', b: 0, n, x, y };
  }

  _startTwo(t) {
    const [a, b] = [...this.touches.entries()];
    const c = { x: (a[1].x + b[1].x) / 2, y: (a[1].y + b[1].y) / 2 };
    const d = Math.max(1, dist(a[1].x, a[1].y, b[1].x, b[1].y));
    this.state = 'two';
    this.two = { ids: [a[0], b[0]], st: t, mode: 'pending', c0: c, d0: d, c, d, half: false, trail: [] };
  }

  // The speed the page was scrolling at when the first finger lifted, or null when that was no flick.
  _flick(t) {
    const g = this.two, last = g.trail.at(-1);
    if (!last || t - last.t > this.o.FLICK_STILL_MS) return null;
    const first = g.trail.find(p => last.t - p.t <= this.o.FLICK_MS), ms = last.t - first.t;
    if (ms < 8) return null;
    const vx = -(last.x - first.x) / ms, vy = -(last.y - first.y) / ms;
    const v = Math.hypot(vx, vy);
    if (v < this.o.FLICK_MIN) return null;
    const k = Math.min(1, this.o.FLICK_MOST / v);
    return { vx: vx * k, vy: vy * k, x: last.x, y: last.y, t };
  }

  _moveTwo(t) {
    const g = this.two;
    const [a, b] = g.ids.map(id => this.touches.get(id));
    const c = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const d = Math.max(1, dist(a.x, a.y, b.x, b.y));
    if (g.mode === 'pending') {
      // Browsers report each finger's move as its own event. Halfway through a two-finger scroll only one finger has
      // moved, which looks just like a pinch, so only decide on every second event: by then both fingers have
      // reported (or one finger moved twice while the other stayed put, as in a thumb-still pinch).
      g.half = !g.half;
      if (g.half) return [];
      const spread = Math.abs(d - g.d0), shift = dist(c.x, c.y, g.c0.x, g.c0.y);
      // (What it took to tell is left out: the picture jumped by a quarter at the start of every pinch.)
      if (spread > this.o.PINCH_PX && spread > shift) { g.mode = 'pinch'; g.c = c; g.d = g.d0 + Math.sign(d - g.d0) * this.o.PINCH_PX; }
      else if (shift > this.o.SLOP_PX && shift >= spread) g.mode = this.isZoomed() ? 'pan' : 'scroll';
    }
    const out = [];
    const dx = c.x - g.c.x, dy = c.y - g.c.y;
    if (g.mode === 'pinch') {
      out.push({ a: 'zoom', factor: d / g.d, cx: c.x, cy: c.y });
      if (dx || dy) out.push({ a: 'pan', dx, dy });
    } else if (g.mode === 'pan') {
      out.push({ a: 'pan', dx, dy });
    } else if (g.mode === 'scroll') {
      // Fingers moving up push the page up, like scrolling on a phone; for the Mac that's a positive wheel delta.
      out.push({ a: 'scroll', dx: -dx, dy: -dy, x: c.x, y: c.y });
      g.trail.push({ t, x: c.x, y: c.y });
      if (g.trail.length > 60) g.trail.shift();
    }
    if (g.mode !== 'pending') {
      g.c = c;
      g.d = d;
    }
    return out;
  }

  _reset() {
    this.state = this.touches.size ? 'rest' : 'idle';
    this.one = null;
    this.two = null;
    this.three = null;
    this.timerAt = null;
  }
}
