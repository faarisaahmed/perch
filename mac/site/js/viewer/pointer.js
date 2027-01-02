// Mouse, pen and touch on the Mac's picture → pointer and input messages (docs/PROTOCOL.md, "Input and pointer
// channels"). The decisions are made by pure modules (coords.js, wheel.js, touch.js, clicks.js); this file only listens
// to the page and sends.
import { toDisplay, fromDisplay, zoomAround, panView, isZoomed, IDENTITY, FIT, followPan, shownScale, edgesFor } from './coords.js';
import { wheelPixels, WheelAccumulator } from './wheel.js';
import { TouchGestures, GLIDE_MS, GLIDE_END, glideDone, glideSpeed } from './touch.js';
import { ClickCounter } from './clicks.js';
import { SwipeDetector } from './shortcuts.js';
import { pressMessages, META } from './keys.js';

// Moves closer together than this are batched to one per screen refresh (a 1000 Hz mouse would send 1000 a second).
const MOVE_GAP_MS = 8;
// A glide after a flick (touch.js): scrolled on this often; px per ms above which a touch that stops it is no tap.
const GLIDE_EVERY_MS = 16, GLIDE_SEEN = 0.15;
const PAST_PX = 60; // and that then scrolled this far past its edge are scrolling: see _scrollTouch
const SEEN_PX = 24; // touchpad mode: the pointer stays this far inside the part of the picture that shows
const SLID_PX = 10; // two fingers that moved a "fill" picture this far were moving it: see _scrollTouch

// The last page pixels at each side of the picture are the Mac's very edge: 2, or more at a Chromebook's bottom (coords.js
// edgesFor).
import { MOUSE_SPEED, SCROLL_SPEED } from '../ui/prefs.js';

// A speed chosen in More (ui/prefs.js), kept to its range; 1 if it's not a number.
const speed = (v, [lo, hi]) => Math.min(hi, Math.max(lo, Number(v) || 1));

// A pinch on a touchpad is a pinch on the Mac's trackpad: the page or picture under the pointer zooms smoothly. Browsers
// make 100 px of wheel of each time it gets e times smaller; no event counts for more than PINCH_MOST of them. After
// PINCH_END_MS without one, the pinch is over (not sooner: Chrome on a Mac ignores the first half of each new pinch, up to
// 1.5 times, so fingers resting for a moment shouldn't begin another).
// A Mac whose Perch is older (no `pinch` in its caps) gets ⌘+ or ⌘− instead, for each PINCH_STEP px (about a quarter
// bigger or smaller); a pause of PINCH_GAP_MS starts a new pinch.
const PINCH_PX = 100, PINCH_MOST = 40, PINCH_END_MS = 500;
const PINCH_STEP = 25, PINCH_GAP_MS = 300;

// A game control's wheel button: one notch of a mouse wheel, in page pixels (what Chrome makes of one).
const WHEEL_NOTCH_PX = 100;

// Touchpad mode: the Mac's pointer moves this many times as far as the finger, across the picture.
const TOUCHPAD_SPEED = 1.6;

const BUTTON_BITS = [1, 4, 2, 8, 16]; // PointerEvent.buttons, by PointerEvent.button

export class PointerInput {
  // surface: the element that gets the events (not transformed); video: for the picture size;
  // session: {sendInput, sendPointer}; view: {get(), set(view)} for local zoom; size(): fallback picture size.
  // touchpad(): true when a finger should move the Mac's pointer like a laptop's touchpad (from where the pointer
  // is, by how far the finger goes) instead of clicking right under the finger.
  // onSwipe(dir, from): a swipe sideways (two fingers on a touchpad, three on a touch screen; +1 next, -1 previous) or
  // up and down with three fingers ('up', 'down'); `from` is 'pad' or 'touch'. swipesOn(): whether a touchpad's
  // sideways swipe is one (or scrolls). ctrlHeld(): whether Control is down on this keyboard (a pinch on a touchpad
  // comes as the wheel with Ctrl, but no Ctrl key). pinches(): whether the Mac takes a pinch as one.
  // layout: {get(), pan(p)}: the picture's shape and where a "fill" picture has slid to (coords.js), and sliding it.
  // onEdge(pos, push, locked): every mouse or pen position (0..1), for the edge flip (displays.js); `push` is how far a
  // captured mouse tried to go past the picture's edge. It may answer a new position for a captured mouse (where it
  // comes in on the display beyond). Called with null when the pointer leaves the picture.
  // claimDown(e): true when a mouse button press is the viewer's own (it captures the mouse), so the Mac doesn't get
  // that click, nor its release.
  // onGesture(a): a gesture that Settings > Controls can change (touch.js names it in a.g). false: let it do what it
  // does; true: the viewer did something else instead; a list of actions: do those instead (a different click).
  // onButton(e): a mouse's middle, back or forward button pressed; true when the viewer took it (Settings > Controls).
  constructor({ surface, video, session, view, size, enabled = () => true, onActivity = () => {}, touchpad = () => false,
    onSwipe = () => {}, swipesOn = () => false, layout = { get: () => FIT, pan: () => {} }, mouseSpeed = () => 1, onEdge = () => null,
    claimDown = () => false, scrollSpeed = () => 1, ctrlHeld = () => false, pinches = () => false, onGesture = () => false, onButton = () => false, onMoved = () => {} }) {
    // onMoved({x, y}): this page moved the Mac's pointer there.
    // mouseSpeed(): how far a captured mouse moves the Mac's pointer, 1 = as far as on this screen.
    // scrollSpeed(): how far scrolling goes on the Mac, 1 = as far as it would on this screen.
    Object.assign(this, { surface, video, session, view, size, enabled, onActivity, touchpad, onSwipe, swipesOn, layout, mouseSpeed, onEdge,
      claimDown, scrollSpeed, ctrlHeld, pinches, onGesture, onButton, onMoved });
    this.edges = edgesFor(globalThis.navigator?.userAgent);
    this.taken = new Set(); // mouse buttons the viewer took on their way down: their release is the viewer's too
    this.pinch = { sum: 0, last: -Infinity };
    this.swipe = new SwipeDetector();
    this.clicks = new ClickCounter();
    this.wheel = new WheelAccumulator();
    this.slid = this.past = 0;
    // Two fingers on a "fill" picture slide it first, and scroll with what is left once it is at its edge (_scrollTouch).
    // Only sliding it, as a zoomed one, meant that a phone held sideways could not scroll at all.
    this.gestures = new TouchGestures({ isZoomed: () => isZoomed(this.view.get()) });
    this.pendingMove = null;
    this.gestureTimer = null;
    this.buttons = new Set();
    this.listeners = [];
    // A captured mouse (pointer lock): the page's own pointer is hidden and stays put, so the Mac's pointer is moved
    // by how far the mouse goes, from where it last was.
    this.locked = false;
    this.last = { x: 0.5, y: 0.5 };
  }

  attach() {
    const s = this.surface;
    const on = (el, type, fn, opts) => { el.addEventListener(type, fn, opts); this.listeners.push([el, type, fn, opts]); };
    this.bits = 0; // a mouse's or pen's `buttons` at its last event
    on(s, 'pointerdown', e => { if (e.pointerType !== 'touch') this.bits = e.buttons; this._down(e); });
    // A mouse or pen's moves as they happen (pointerrawupdate, Chrome and Edge), not lined up with the next screen
    // refresh as pointermove is: under a busy GPU (a game in another tab) refreshes come further apart, and a move
    // waited for one: 13-15 ms median, 36-69 p95 from the mouse to the Mac, against 6 and 8 with the GPU idle
    // (tests/e2e/latency.bench.mjs, December 2026). Touches stay on pointermove, where gestures are read.
    // (pointermove then only repeats what came already; it still counts where raw updates aren't coming.)
    this.rawAt = -Infinity;
    on(s, 'pointerrawupdate', e => { if (e.pointerType === 'touch') return; this.rawAt = e.timeStamp; this._move(e); });
    // Another button pressed or let go while one is held comes as a move that says which (`button`), not as pointerdown or
    // pointerup: held right to aim, a left click never got there. (Only where `buttons` changed: Safari may name one still held.)
    on(s, 'pointermove', e => {
      if (e.pointerType !== 'touch') {
        const bit = e.button >= 0 ? (e.buttons ^ this.bits) & BUTTON_BITS[e.button] : 0;
        this.bits = e.buttons;
        if (bit) { if (e.buttons & bit) this._down(e); else this._up(e); }
      }
      if (e.pointerType === 'touch' || e.timeStamp - this.rawAt > 1000) this._move(e);
    });
    on(s, 'pointerup', e => { if (e.pointerType !== 'touch') this.bits = e.buttons; this._up(e); });
    on(s, 'pointercancel', e => this._cancel(e));
    on(s, 'pointerleave', e => { if (e.pointerType !== 'touch' && !this.locked) this.onEdge(null, 0, false); });
    on(s, 'lostpointercapture', e => { if (e.pointerType !== 'touch') this._releaseButtons(e); });
    on(s, 'wheel', e => this._wheel(e), { passive: false });
    on(s, 'contextmenu', e => e.preventDefault());
    // Safari's own pinch-to-zoom of the whole page would fight the local zoom.
    on(s, 'gesturestart', e => { e.preventDefault(); this.safariScale = 1; });
    // On a laptop, Safari reports a touchpad's pinch only this way (on an iPhone or iPad these are fingers on the
    // screen, handled as touches).
    on(s, 'gesturechange', e => {
      e.preventDefault();
      if (navigator.maxTouchPoints > 0 || !this.enabled() || !this.pinches() || !(e.scale > 0)) return;
      this.onActivity(e);
      this._pinchBy(e.scale / (this.safariScale || 1) - 1, this.pos(e));
      this.safariScale = e.scale;
    });
    on(s, 'gestureend', e => { e.preventDefault(); this._pinchOver(); });
    on(s, 'dragstart', e => e.preventDefault());
    on(document, 'pointerlockchange', () => {
      this.locked = document.pointerLockElement === s;
      this.pendingMove = null;
    });
  }

  // Where an event is on the Mac's screen: under the page's pointer, or, with the mouse captured, wherever the
  // Mac's pointer has been moved to.
  pos(e) {
    if (this.locked) return { ...this.last };
    const p = this.map(e.clientX, e.clientY, true);
    this.last = { x: p.x, y: p.y };
    return p;
  }

  // How wide and tall the picture is on screen, in page pixels (zoom included).
  shownSize() {
    const box = this.surface.getBoundingClientRect();
    const [w, h] = this.pictureSize();
    const z = this.view.get().scale ?? 1;
    const [sx, sy] = shownScale(box.width, box.height, w, h, this.layout.get().shape);
    // Moving across the whole Mac takes one window's width at most, even when a "fill" picture is wider than that.
    return [Math.min(w * sx, box.width) * z, Math.min(h * sy, box.height) * z];
  }

  _fills() { return this.layout.get().shape === 'fill'; }

  // "fill": the picture slides after the Mac's pointer (moved by a captured mouse or a touchpad finger), so the part
  // of the Mac it's on is in view.
  // (`was`: where it was before. A finger's pointer takes the picture along by as much as it moved, from wherever two fingers left
  // it: set to the pointer's own place, the picture jumped at the first touch after every scroll.)
  _followLast(was = null) {
    if (this.touchpad() && was) {
      const { pan } = this.layout.get(), { x, y } = this.last;
      if (this._fills()) this.layout.pan({ x: pan.x + x - was.x, y: pan.y + y - was.y });
      this.showPointer();
    } else if (this._fills()) this.layout.pan({ x: this.last.x, y: this.last.y });
  }

  // How far (page pixels, each way) the pointer is outside the part of the picture that shows, or too near the side of
  // it where there is more to see; and where it is on the page.
  _pointerOut() {
    const box = this.surface.getBoundingClientRect(), [w, h] = this.pictureSize(), view = this.view.get(), layout = this.layout.get();
    const on = (x, y) => fromDisplay(x, y, box, w, h, view, layout);
    const at = on(this.last.x, this.last.y), from = on(0, 0), to = on(1, 1);
    const out = (v, a, b, lo, size) => {
      const hi = lo + size, room = Math.min(SEEN_PX, size / 4);
      if (a < lo - 0.5 && v < lo + room) return v - lo - room;
      return b > hi + 0.5 && v > hi - room ? v - hi + room : 0;
    };
    return { dx: out(at.x, from.x, to.x, box.left, box.width), dy: out(at.y, from.y, to.y, box.top, box.height), at, box, w, h, view, layout };
  }

  // Touchpad mode: moves the picture just enough for the pointer to be in view (zoomed in, or filling a phone held sideways).
  showPointer() {
    if (!this.touchpad() || !this.enabled()) return;
    let { dx, dy, box, view } = this._pointerOut();
    if ((dx || dy) && isZoomed(view)) { this.view.set(panView(view, -dx, -dy, box)); ({ dx, dy } = this._pointerOut()); }
    if ((dx || dy) && this._fills()) this._slideFill(-dx / view.scale, -dy / view.scale);
  }

  // ... and the other way round, when it was the picture that two fingers moved: the pointer comes along at its side. Left where
  // it was, the next tap or scroll went to a place nobody saw.
  _bringPointer() {
    if (!this.touchpad() || !this.enabled()) return;
    const { dx, dy, at, box, w, h, view, layout } = this._pointerOut();
    if (!dx && !dy) return;
    const p = toDisplay(at.x - dx, at.y - dy, box, w, h, view, 0, layout);
    this.last = { x: dx ? p.x : this.last.x, y: dy ? p.y : this.last.y };
    this._queueMove(this.last.x, this.last.y);
  }

  // The computer moved its pointer itself.
  placed(p) {
    this.last = { x: p.x, y: p.y };
    // (Outside 0..1 it is on another display, or beside the one window shown.)
    if (this.gestures.state === 'idle' && !this.gliding && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1) this.showPointer();
  }

  detach() {
    this._stopGlide();
    for (const [el, type, fn, opts] of this.listeners) el.removeEventListener(type, fn, opts);
    this.listeners = [];
    clearTimeout(this.wheelTimer);
    clearTimeout(this.pinchTimer);
    clearTimeout(this.moveTimer);
    clearTimeout(this.gestureTimer);
  }

  // Page position → the Mac's display (0..1). `follow`: a mouse or pen; with "fill" the picture first slides so
  // that the pointer's place in the window is its place on the Mac (touches use the picture where it is).
  map(clientX, clientY, follow = false) {
    const box = this.surface.getBoundingClientRect();
    const [w, h] = this.pictureSize();
    let layout = this.layout.get();
    if (follow && layout.shape === 'fill') {
      const pan = followPan(clientX, clientY, box, this.view.get());
      this.layout.pan(pan);
      layout = { ...layout, pan };
    }
    return toDisplay(clientX, clientY, box, w, h, this.view.get(), this.edges, layout);
  }

  pictureSize() {
    const v = this.video;
    if (v.videoWidth > 0 && v.videoHeight > 0) return [v.videoWidth, v.videoHeight];
    return this.size();
  }

  // --- mouse and pen ---

  _down(e) {
    if (!this.enabled()) return;
    this.onActivity(e);
    if (e.pointerType === 'touch') return this._touch('down', e);
    // The middle, back and forward buttons may do something else (Settings > Controls); back and forward have no
    // button on the Mac to press, so they never go there as buttons.
    if (e.button === 1 || e.button > 2) {
      if (this.onButton(e)) { e.preventDefault(); this.taken.add(e.button); return; }
      if (e.button > 2) return;
    }
    e.preventDefault();
    this.surface.focus({ preventScroll: true });
    // (Its release finds no button held, so nothing goes to the Mac then either.)
    if (this.claimDown(e)) return;
    if (!this.locked) { try { this.surface.setPointerCapture(e.pointerId); } catch {} }
    const p = this.pos(e);
    // (A captured mouse's own place never changes: two clicks far apart on the Mac counted as a double one.)
    const [w, h] = this.locked ? this.shownSize() : [];
    const n = this.locked ? this.clicks.down(e.button, p.x * w, p.y * h, e.timeStamp) : this.clicks.down(e.button, e.clientX, e.clientY, e.timeStamp);
    this.buttons.add(e.button);
    this._flushMove();
    this.session.sendInput({ t: 'b', b: e.button, d: true, x: p.x, y: p.y, n });
  }

  _move(e) {
    if (!this.enabled()) return;
    if (e.pointerType === 'touch') return this._touch('move', e);
    this.onActivity(e);
    if (this.locked) {
      const [sw, sh] = this.shownSize();
      if (!(sw > 0 && sh > 0) || (!e.movementX && !e.movementY)) return;
      const k = speed(this.mouseSpeed(), MOUSE_SPEED);
      const dx = e.movementX * k / sw, dy = e.movementY * k / sh;
      const clamp = v => Math.min(1, Math.max(0, v));
      const rx = this.last.x + dx, ry = this.last.y + dy;
      this.last = { x: clamp(rx), y: clamp(ry) };
      const across = this.onEdge({ ...this.last }, Math.max(0, rx - 1, -rx, ry - 1, -ry), true);
      if (across) this.last = { x: across.x, y: across.y };
      this._followLast();
      // Several moves within a few milliseconds go out as one: the newest position, and all the movement.
      const m = this.pendingMove?.dx !== undefined ? this.pendingMove : { dx: 0, dy: 0 };
      this.pendingMove = { t: 'm', x: this.last.x, y: this.last.y, dx: m.dx + dx, dy: m.dy + dy };
      this._sendSoon();
      return;
    }
    const p = this.pos(e);
    this.onEdge(p, 0, false);
    this._queueMove(p.x, p.y);
  }

  _up(e) {
    if (e.pointerType === 'touch') return this._touch('up', e);
    if (this.taken.delete(e.button)) { e.preventDefault(); return; }
    if (!this.buttons.has(e.button)) return;
    this.buttons.delete(e.button);
    const p = this.pos(e);
    this._flushMove();
    this.session.sendInput({ t: 'b', b: e.button, d: false, x: p.x, y: p.y, n: this.clicks.up(e.button) });
  }

  _cancel(e) {
    if (e.pointerType === 'touch') return this._run(this.gestures.cancel());
    this._releaseButtons(e);
  }

  _releaseButtons(e) {
    const p = this.pos(e);
    for (const b of this.buttons) this.session.sendInput({ t: 'b', b, d: false, x: p.x, y: p.y, n: 1 });
    this.buttons.clear();
  }

  _wheel(e) {
    this._stopGlide();
    if (!this.enabled()) return;
    e.preventDefault();
    this.onActivity(e);
    const { dx, dy } = wheelPixels(e, { pageWidth: this.surface.clientWidth, pageHeight: this.surface.clientHeight });
    if (e.ctrlKey && !this.ctrlHeld()) return this._pinch(dy, e);
    // Not a mouse wheel's notches (whole lines or pages) and not Shift+wheel: a touchpad, where sideways is a swipe.
    if (e.deltaMode === 0 && !e.shiftKey && this.swipesOn()) {
      const r = this.swipe.wheel(dx, dy, e.timeStamp);
      if (r.swipe) this.onSwipe(r.swipe, 'pad');
      if (!r.pass) return;
    }
    const p = this.pos(e);
    this._scroll(dx, dy, p);
  }

  _pinchBy(dz, at) {
    const by = Math.round(dz * 10000) / 10000;
    if (!by) return;
    this._flushMove();
    this.pinchAt = { x: at.x, y: at.y };
    this.session.sendInput({ t: 'z', dz: by, ...this.pinchAt });
    clearTimeout(this.pinchTimer);
    this.pinchTimer = setTimeout(() => this._pinchOver(), PINCH_END_MS);
  }

  _pinchOver() {
    clearTimeout(this.pinchTimer);
    if (!this.pinchAt) return;
    this.session.sendInput({ t: 'z', dz: 0, end: true, ...this.pinchAt });
    this.pinchAt = null;
  }

  // A pinch on a touchpad (fingers apart: dy below 0). For an older Perch: ⌘+ (⌘=) to zoom in, ⌘− to zoom out.
  _pinch(dy, e) {
    if (this.pinches()) {
      return this._pinchBy(Math.exp(-Math.min(PINCH_MOST, Math.max(-PINCH_MOST, dy)) / PINCH_PX) - 1, this.pos(e));
    }
    const p = this.pinch, t = e.timeStamp;
    if (t - p.last > PINCH_GAP_MS) p.sum = 0;
    p.last = t;
    p.sum -= dy;
    while (Math.abs(p.sum) >= PINCH_STEP) {
      const zoomIn = p.sum > 0;
      p.sum -= Math.sign(p.sum) * PINCH_STEP;
      this._flushMove();
      for (const m of pressMessages(zoomIn ? 'Equal' : 'Minus', zoomIn ? '=' : '-', META)) this.session.sendInput(m);
    }
  }

  // The keys bar's scroll buttons: scroll where the last touch or click was.
  scrollBy(dy) {
    if (!this.enabled()) return;
    this._scroll(0, dy, this.last);
  }

  // --- for the game controls (gamepad-ui.js) ---

  // Moves the Mac's pointer by (dx, dy) of this page's pixels, the way a captured mouse does: the movement goes with the
  // new position, so a game that keeps the pointer for itself (a first-person camera) turns by it.
  nudge(dx, dy) {
    if (!this.enabled()) return;
    const [sw, sh] = this.shownSize();
    if (!(sw > 0 && sh > 0)) return;
    const fx = dx / sw, fy = dy / sh;
    const clamp = v => Math.min(1, Math.max(0, v));
    const was = this.last;
    this.last = { x: clamp(was.x + fx), y: clamp(was.y + fy) };
    this._followLast(was);
    const m = this.pendingMove?.dx !== undefined ? this.pendingMove : { dx: 0, dy: 0 };
    this.pendingMove = { t: 'm', x: this.last.x, y: this.last.y, dx: m.dx + fx, dy: m.dy + fy };
    this._sendSoon();
  }

  // A mouse button pressed or let go where the Mac's pointer is now.
  pressButton(b, down) {
    if (down && !this.enabled()) return;
    this._flushMove();
    this.session.sendInput({ t: 'b', b, d: down, x: this.last.x, y: this.last.y, n: 1 });
  }

  // The wheel, one notch (+1 down, -1 up), where the Mac's pointer is.
  wheelNotch(n) {
    if (!this.enabled()) return;
    this._scroll(0, n * WHEEL_NOTCH_PX, this.last);
  }

  // Scrolling (wheel, touchpad or fingers), at the chosen speed. A swipe was told apart before this, at the real size.
  _scroll(dx, dy, p) {
    const k = speed(this.scrollSpeed(), SCROLL_SPEED);
    this.wheel.add(dx * k, dy * k, p.x, p.y);
    this._schedule();
  }

  // A move goes out at once unless one went out in the last few milliseconds; then the newest position goes when that
  // gap is up, replacing any not yet sent. Waiting for the screen refresh every time added up to 16 ms to every move
  // (7 ms median), and moves are what make the pointer feel attached to the hand. Not even the late one waits for a
  // refresh: with the GPU busy those come 30-50 ms apart, and a captured mouse's moves all waited for one.
  _queueMove(x, y) {
    this.pendingMove = { t: 'm', x, y };
    this._sendSoon();
  }

  _sendSoon() {
    this.onMoved(this.pendingMove);
    const wait = MOVE_GAP_MS - (performance.now() - (this.movedAt ?? -Infinity));
    if (wait <= 0) {
      clearTimeout(this.moveTimer);
      this.moveTimer = 0;
      this._flushMove();
      return;
    }
    if (!this.moveTimer) this.moveTimer = setTimeout(() => { this.moveTimer = 0; this._flushMove(); }, wait);
  }

  // Scrolling goes as moves do: at once, or when the gap since the last is up (the turns in between added together).
  // Waiting for the next screen refresh made a wheel turn take 35 ms to reach the Mac, against 2 for a move.
  _schedule() {
    const send = () => {
      this.wheelTimer = 0;
      this._flushMove();
      const w = this.wheel.take();
      if (!w) return;
      this.wheelAt = performance.now();
      this.session.sendInput(w);
    };
    const wait = MOVE_GAP_MS - (performance.now() - (this.wheelAt ?? -Infinity));
    if (wait <= 0) { clearTimeout(this.wheelTimer); send(); return; }
    if (!this.wheelTimer) this.wheelTimer = setTimeout(send, wait);
  }

  _flushMove() {
    if (!this.pendingMove) return;
    this.movedAt = performance.now();
    this.session.sendPointer(this.pendingMove);
    this.pendingMove = null;
  }

  // --- touch ---

  _touch(kind, e) {
    e.preventDefault();
    if (kind === 'down') {
      // While the phone keyboard is up, leave focus in its text box: moving it to the picture would close the
      // keyboard on every tap (tap a text field on the Mac, and the keyboard you were about to type with is gone).
      if (!document.activeElement?.classList?.contains('softkbd')) this.surface.focus({ preventScroll: true });
      try { this.surface.setPointerCapture(e.pointerId); } catch {}
    }
    const g = this.gestures;
    const t = e.timeStamp;
    // Touchpad mode: each new gesture starts from where this finger lands.
    if (kind === 'down' && g.state === 'idle') this.finger = { x: e.clientX, y: e.clientY };
    // (A finger that lands stops a glide there and then: what of it still waits to go is dropped.)
    if (kind === 'down' && this.gliding) { clearTimeout(this.wheelTimer); this.wheelTimer = 0; this.wheel.reset(); }
    const quiet = kind === 'down' && this._stopGlide();
    if (kind === 'down' && g.state === 'idle') this.slid = this.past = 0;
    const actions = kind === 'down' ? g.down(e.pointerId, e.clientX, e.clientY, t, quiet)
      : kind === 'move' ? g.move(e.pointerId, e.clientX, e.clientY, t)
        : g.up(e.pointerId, e.clientX, e.clientY, t);
    // (A finger that only now counts as moving moves the pointer from here on: with all the way so far at once, its first step was wider
    // than a window's close button.)
    if (g.state === 'one' && !actions.length && this.finger) this.finger = { x: e.clientX, y: e.clientY };
    this._run(actions);
    this._armTimer();
  }

  // Slides a "fill" picture by (dx, dy) page pixels, as far as it goes: the hidden part comes into view as the fingers drag
  // it in. Returns what is left of the way.
  _slideFill(dx, dy) {
    const box = this.surface.getBoundingClientRect();
    const [w, h] = this.pictureSize();
    const [sx, sy] = shownScale(box.width, box.height, w, h, 'fill');
    const spareX = w * sx - box.width, spareY = h * sy - box.height;
    const pan = this.layout.get().pan, clamp = v => Math.min(1, Math.max(0, v));
    const x = spareX > 0.5 ? clamp(pan.x - dx / spareX) : 0.5, y = spareY > 0.5 ? clamp(pan.y - dy / spareY) : 0.5;
    this.layout.pan({ x, y });
    return [spareX > 0.5 ? dx - (pan.x - x) * spareX : dx, spareY > 0.5 ? dy - (pan.y - y) * spareY : dy];
  }

  // Two fingers' scroll, at page position `at`. A gesture that slid the picture glides on as a slide only: a flick to see
  // the bottom of the screen shouldn't also scroll what is on it.
  _scrollTouch(dx, dy, at, gliding = false) {
    if (this._fills() && !isZoomed(this.view.get()) && (!gliding || this.slid > SLID_PX)) {
      const [x, y] = this._slideFill(-dx, -dy);
      const left = Math.hypot(x, y), gone = Math.hypot(dx + x, dy + y);
      this._bringPointer();
      this.slid += gone;
      if (gliding) return;
      // (At its edge and scrolling for a while: a flick now is a scroll's. It stopped dead on lifting, the first one each way.)
      this.past = left > gone ? this.past + left : 0;
      if (this.past > PAST_PX) this.slid = 0;
      dx = -x;
      dy = -y;
    }
    if (dx || dy) this._scroll(dx, dy, this.touchpad() ? this.last : this.map(at.x, at.y));
  }

  // A flicked page glides on (touch.js GLIDE_MS): what is due by now each time, so a late timer loses nothing of the way.
  _glide(vx, vy, at) {
    this._stopGlide();
    const from = performance.now(), v = Math.hypot(vx, vy);
    let done = 0;
    this.gliding = { v, from, timer: setInterval(() => {
      const ms = performance.now() - from, part = glideDone(ms) - done;
      if (!this.enabled() || document.hidden || v * glideSpeed(ms) < GLIDE_END) return void this._stopGlide();
      done += part;
      this._scrollTouch(vx * GLIDE_MS * part, vy * GLIDE_MS * part, at, true);
    }, GLIDE_EVERY_MS) };
  }

  // True when a page was still moving fast enough to see, so that the touch that stopped it isn't a tap as well.
  _stopGlide() {
    const g = this.gliding;
    if (!g) return false;
    clearInterval(g.timer);
    this.gliding = null;
    return g.v * glideSpeed(performance.now() - g.from) > GLIDE_SEEN;
  }

  // A long press fires while the finger is still: ask the gesture machine again when its timer is due.
  _armTimer() {
    clearTimeout(this.gestureTimer);
    const at = this.gestures.nextTimer();
    if (at === null) return;
    const delay = Math.max(0, at - performance.now());
    this.gestureTimer = setTimeout(() => {
      this._run(this.gestures.tick(performance.now()));
      this._armTimer();
    }, delay);
  }

  // Touchpad mode: moving the finger moves the Mac's pointer by as much (a little more, so one swipe crosses the
  // screen), and taps, presses and scrolls happen where the Mac's pointer is, not under the finger.
  _touchpadAction(a) {
    if (a.a === 'move' || a.a === 'drag') {
      const from = this.finger ?? { x: a.x, y: a.y };
      this.finger = { x: a.x, y: a.y };
      const [sw, sh] = this.shownSize();
      if (!(sw > 0 && sh > 0)) return;
      const clamp = v => Math.min(1, Math.max(0, v));
      const was = this.last;
      this.last = { x: clamp(was.x + (a.x - from.x) * TOUCHPAD_SPEED / sw), y: clamp(was.y + (a.y - from.y) * TOUCHPAD_SPEED / sh) };
      this._followLast(was);
      this._queueMove(this.last.x, this.last.y);
      return;
    }
    const p = this.last;
    if (a.a === 'click') {
      this._flushMove();
      this.session.sendInput({ t: 'b', b: a.b, d: true, x: p.x, y: p.y, n: a.n });
      this.session.sendInput({ t: 'b', b: a.b, d: false, x: p.x, y: p.y, n: a.n });
      if (a.b === 2) navigator.vibrate?.(15);
    } else if (a.a === 'down' || a.a === 'up') {
      this._flushMove();
      this.session.sendInput({ t: 'b', b: a.b, d: a.a === 'down', x: p.x, y: p.y, n: 1 });
    }
  }

  _run(actions) {
    for (const a of actions) {
      if (a.g) {
        const instead = this.onGesture(a);
        if (instead === true) continue;
        if (Array.isArray(instead)) { this._run(instead); continue; }
      }
      if (a.a === 'gesture') continue; // a two- or three-finger tap that does nothing of its own
      if (a.a === 'pan' && !isZoomed(this.view.get()) && this._fills()) {
        // Two fingers move a "fill" picture: the hidden part comes into view as the fingers drag it in.
        this._slideFill(a.dx, a.dy);
        this._bringPointer();
        continue;
      }
      if (a.a === 'zoom' || a.a === 'pan' || a.a === 'reset') {
        const box = this.surface.getBoundingClientRect();
        const v = this.view.get();
        this.view.set(a.a === 'zoom' ? zoomAround(v, a.factor, a.cx, a.cy, box)
          : a.a === 'pan' ? panView(v, a.dx, a.dy, box) : IDENTITY);
        this._bringPointer();
        continue;
      }
      if (a.a === 'swipe') {
        this.onSwipe(a.dir, 'touch');
        continue;
      }
      if (a.a === 'scroll') { this._scrollTouch(a.dx, a.dy, a); continue; }
      if (a.a === 'fling') { this._glide(a.vx, a.vy, a); continue; }
      if (this.touchpad()) {
        this._touchpadAction(a);
        continue;
      }
      const p = this.map(a.x, a.y);
      this.last = { x: p.x, y: p.y };
      this.onMoved(this.last);
      if (a.a === 'move' || a.a === 'drag') {
        this._queueMove(p.x, p.y);
      } else if (a.a === 'click') {
        this._flushMove();
        this.session.sendInput({ t: 'b', b: a.b, d: true, x: p.x, y: p.y, n: a.n });
        this.session.sendInput({ t: 'b', b: a.b, d: false, x: p.x, y: p.y, n: a.n });
        if (a.b === 2) navigator.vibrate?.(15); // a little buzz says "that was a right click"
      } else if (a.a === 'down' || a.a === 'up') {
        this._flushMove();
        this.session.sendInput({ t: 'b', b: a.b, d: a.a === 'down', x: p.x, y: p.y, n: 1 });
      }
    }
  }
}
