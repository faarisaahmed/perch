// Touch gestures, fed as exact finger sequences with made-up times.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TouchGestures, TOUCH } from '../../site/js/viewer/touch.js';

// Runs a script of [kind, id, x, y, t] steps (kind: down | move | up | tick | cancel); returns every action.
function play(g, steps) {
  const out = [];
  for (const [kind, id, x, y, t] of steps) {
    if (kind === 'tick') out.push(...g.tick(id));
    else if (kind === 'cancel') out.push(...g.cancel());
    else out.push(...g[kind](id, x, y, t));
  }
  return out;
}

test('tap → left click where the finger was', () => {
  const g = new TouchGestures();
  assert.deepEqual(play(g, [['down', 1, 100, 200, 0], ['up', 1, 101, 201, 80]]), [{ a: 'click', b: 0, n: 1, x: 100, y: 200 }]);
});

test('a small wobble is still a tap', () => {
  const g = new TouchGestures();
  const out = play(g, [['down', 1, 100, 200, 0], ['move', 1, 106, 205, 40], ['up', 1, 106, 205, 90]]);
  assert.deepEqual(out, [{ a: 'click', b: 0, n: 1, x: 100, y: 200 }]);
});

test('double tap → the second click carries count 2, at the first tap\'s spot', () => {
  const g = new TouchGestures();
  const out = play(g, [
    ['down', 1, 100, 200, 0], ['up', 1, 100, 200, 60],
    ['down', 2, 112, 210, 200], ['up', 2, 112, 210, 260],
  ]);
  assert.deepEqual(out, [{ a: 'click', b: 0, n: 1, x: 100, y: 200 }, { a: 'click', b: 0, n: 2, x: 100, y: 200 }]);
});

test('two taps far apart or too slow are two single clicks', () => {
  const g = new TouchGestures();
  const far = play(g, [['down', 1, 100, 200, 0], ['up', 1, 100, 200, 60], ['down', 2, 300, 200, 200], ['up', 2, 300, 200, 250]]);
  assert.deepEqual(far.map(a => a.n), [1, 1]);
  const g2 = new TouchGestures();
  const slow = play(g2, [['down', 1, 100, 200, 0], ['up', 1, 100, 200, 60], ['down', 2, 100, 200, 60 + TOUCH.DOUBLE_MS + 50], ['up', 2, 100, 200, 700]]);
  assert.deepEqual(slow.map(a => a.n), [1, 1]);
});

test('long press → right click while the finger is still down; lifting it then does nothing more', () => {
  const g = new TouchGestures();
  assert.deepEqual(play(g, [['down', 1, 50, 60, 1000]]), []);
  assert.equal(g.nextTimer(), 1000 + TOUCH.LONG_PRESS_MS);
  assert.deepEqual(play(g, [['tick', 1000 + TOUCH.LONG_PRESS_MS - 1]]), [], 'not yet');
  assert.deepEqual(play(g, [['tick', 1000 + TOUCH.LONG_PRESS_MS]]), [{ a: 'click', b: 2, n: 1, x: 50, y: 60, g: 'longPress' }]);
  assert.equal(g.nextTimer(), null);
  assert.deepEqual(play(g, [['move', 1, 200, 200, 1700], ['up', 1, 200, 200, 1800]]), []);
});

test('short hold then drag → left button down, drag moves, button up where the finger lifts', () => {
  const g = new TouchGestures();
  const out = play(g, [
    ['down', 1, 100, 100, 0],
    ['move', 1, 101, 100, 100],                 // still inside the slop
    ['move', 1, 140, 100, TOUCH.DRAG_HOLD_MS + 10],
    ['move', 1, 180, 120, TOUCH.DRAG_HOLD_MS + 40],
    ['up', 1, 180, 120, TOUCH.DRAG_HOLD_MS + 60],
  ]);
  assert.deepEqual(out, [
    { a: 'down', b: 0, x: 100, y: 100 },
    { a: 'drag', x: 140, y: 100 },
    { a: 'drag', x: 180, y: 120 },
    { a: 'up', b: 0, x: 180, y: 120 },
  ]);
});

test('moving straight away (no hold) only moves the pointer, no click', () => {
  const g = new TouchGestures();
  const out = play(g, [['down', 1, 100, 100, 0], ['move', 1, 130, 100, 50], ['move', 1, 160, 100, 80], ['up', 1, 160, 100, 120]]);
  assert.deepEqual(out, [{ a: 'move', x: 130, y: 100 }, { a: 'move', x: 160, y: 100 }]);
  assert.equal(g.nextTimer(), null);
});

test('two fingers moving together → scroll, page following the fingers', () => {
  const g = new TouchGestures();
  const out = play(g, [
    ['down', 1, 100, 300, 0], ['down', 2, 200, 300, 10],
    ['move', 1, 100, 280, 30], ['move', 2, 200, 280, 31],   // centre moved 20 px up: past the slop
    ['move', 1, 100, 250, 50], ['move', 2, 200, 250, 51],
    ['up', 1, 100, 250, 400], ['up', 2, 200, 250, 410],
  ]);
  const scrolls = out.filter(a => a.a === 'scroll');
  assert.ok(scrolls.length >= 2, JSON.stringify(out));
  const total = scrolls.reduce((s, a) => s + a.dy, 0);
  assert.equal(total, 50, 'fingers went up 50 px: the Mac scrolls by +50 (content moves up)');
  assert.ok(scrolls.every(a => a.dx === 0));
  assert.ok(!out.some(a => a.a === 'click'), 'no clicks from a scroll');
});

test('pinch → local zoom around the fingers, not a scroll', () => {
  const g = new TouchGestures();
  const out = play(g, [
    ['down', 1, 100, 300, 0], ['down', 2, 200, 300, 5],
    ['move', 1, 80, 300, 30], ['move', 2, 220, 300, 31],    // 100 → 140 apart
  ]);
  const zooms = out.filter(a => a.a === 'zoom');
  assert.ok(zooms.length >= 1, JSON.stringify(out));
  const factor = zooms.reduce((f, a) => f * a.factor, 1);
  assert.ok(Math.abs(factor - 140 / (100 + TOUCH.PINCH_PX)) < 1e-9, `zoomed by ${factor}: from where it was told apart, no jump`);
  assert.deepEqual([zooms.at(-1).cx, zooms.at(-1).cy], [150, 300]);
  assert.ok(!out.some(a => a.a === 'scroll'));
});

test('when zoomed in, two fingers move around the picture instead of scrolling the Mac', () => {
  const g = new TouchGestures({ isZoomed: () => true });
  const out = play(g, [
    ['down', 1, 100, 300, 0], ['down', 2, 200, 300, 5],
    ['move', 1, 130, 300, 30], ['move', 2, 230, 300, 31],
  ]);
  assert.ok(out.length > 0 && out.every(a => a.a === 'pan'), JSON.stringify(out));
  assert.equal(out.reduce((s, a) => s + a.dx, 0), 30);
});

test('two-finger tap, then double tap → back to the whole screen (each named, so Settings > Controls can change it)', () => {
  const g = new TouchGestures();
  const out = play(g, [
    ['down', 1, 100, 300, 0], ['down', 2, 200, 300, 5], ['up', 1, 100, 300, 90], ['up', 2, 200, 300, 95],
    ['down', 3, 100, 300, 200], ['down', 4, 200, 300, 205], ['up', 3, 100, 300, 280], ['up', 4, 200, 300, 285],
  ]);
  assert.deepEqual(out, [{ a: 'gesture', g: 'twoTap', x: 150, y: 300 }, { a: 'reset', g: 'twoDoubleTap', x: 150, y: 300 }]);
});

test('a second finger during a drag lets go of the button first', () => {
  const g = new TouchGestures();
  const out = play(g, [
    ['down', 1, 100, 100, 0], ['move', 1, 150, 100, TOUCH.DRAG_HOLD_MS + 20], ['down', 2, 300, 100, TOUCH.DRAG_HOLD_MS + 40],
  ]);
  assert.deepEqual(out.at(-1), { a: 'up', b: 0, x: 150, y: 100 });
});

test('cancel (a system gesture took the touches) during a drag lets go of the button', () => {
  const g = new TouchGestures();
  const out = play(g, [['down', 1, 100, 100, 0], ['move', 1, 150, 100, TOUCH.DRAG_HOLD_MS + 20], ['cancel']]);
  assert.deepEqual(out.at(-1), { a: 'up', b: 0, x: 150, y: 100 });
  assert.deepEqual(play(g, [['down', 1, 10, 10, 2000], ['up', 1, 10, 10, 2050]]), [{ a: 'click', b: 0, n: 1, x: 10, y: 10 }],
    'and the next tap works normally');
});

test('three fingers moved together are one swipe, then nothing until every finger is lifted', () => {
  const g = new TouchGestures();
  const out = play(g, [
    ['down', 1, 100, 300, 0], ['down', 2, 200, 300, 5], ['down', 3, 300, 300, 10],
    ['move', 1, 100, 200, 40], ['move', 2, 200, 200, 41], ['move', 3, 300, 200, 42],
    ['move', 1, 100, 100, 60], ['move', 2, 200, 100, 61], ['move', 3, 300, 100, 62],
    ['up', 1, 0, 0, 100], ['up', 2, 0, 0, 110], ['up', 3, 0, 0, 120],
  ]);
  assert.deepEqual(out, [{ a: 'swipe', dir: 'up', g: 'swipeUp', x: 200, y: 300 }]);
  assert.deepEqual(play(g, [['down', 1, 10, 10, 1000], ['up', 1, 10, 10, 1050]]).length, 1);
});

test('three fingers sideways: moving left is "next", like a Mac trackpad; right is "previous"', () => {
  const swipe = dx => play(new TouchGestures(), [
    ['down', 1, 300, 300, 0], ['down', 2, 300, 360, 5], ['down', 3, 300, 420, 10],
    ['move', 1, 300 + dx, 300, 40], ['move', 2, 300 + dx, 360, 41], ['move', 3, 300 + dx, 420, 42],
    ['up', 1, 0, 0, 100], ['up', 2, 0, 0, 110], ['up', 3, 0, 0, 120],
  ]);
  assert.deepEqual(swipe(-120), [{ a: 'swipe', dir: 1, g: 'swipeLeft', x: 300, y: 360 }]);
  assert.deepEqual(swipe(120), [{ a: 'swipe', dir: -1, g: 'swipeRight', x: 300, y: 360 }]);
  // Too short for a swipe, and quick: a three-finger tap.
  assert.deepEqual(swipe(-20), [{ a: 'gesture', g: 'threeTap', x: 300, y: 360 }]);
});

test('three fingers held a while without moving are not a tap', () => {
  const out = play(new TouchGestures(), [
    ['down', 1, 300, 300, 0], ['down', 2, 300, 360, 5], ['down', 3, 300, 420, 10], ['up', 1, 0, 0, 900], ['up', 2, 0, 0, 910], ['up', 3, 0, 0, 920],
  ]);
  assert.deepEqual(out, []);
});

test('a fourth finger is ignored until every finger is lifted', () => {
  const g = new TouchGestures();
  const out = play(g, [
    ['down', 1, 100, 300, 0], ['down', 2, 200, 300, 5], ['down', 3, 300, 300, 10], ['down', 4, 400, 300, 12],
    ['move', 1, 0, 300, 40], ['move', 2, 100, 300, 41], ['move', 3, 200, 300, 42], ['move', 4, 300, 300, 43],
    ['up', 1, 0, 0, 100], ['up', 2, 0, 0, 110], ['up', 3, 0, 0, 120], ['up', 4, 0, 0, 130],
  ]);
  assert.deepEqual(out, []);
});

test('a fast two-finger scroll with the fingers one above the other is still a scroll (one event per finger)', () => {
  // The first finger's move alone shrinks the gap by 30 px; only after the second finger's move is it clear that both
  // went up together.
  const g = new TouchGestures();
  const steps = [['down', 1, 200, 300, 0], ['down', 2, 200, 360, 5]];
  for (let i = 1, t = 20; i <= 4; i++, t += 16) {
    steps.push(['move', 1, 200, 300 - 30 * i, t], ['move', 2, 200, 360 - 30 * i, t + 1]);
  }
  const out = play(g, steps);
  assert.ok(out.length > 0 && out.every(a => a.a === 'scroll'), JSON.stringify(out));
  assert.equal(out.reduce((s, a) => s + a.dy, 0), 120);
});

test('a pinch with the thumb kept still is a pinch', () => {
  const g = new TouchGestures();
  const out = play(g, [
    ['down', 1, 100, 300, 0], ['down', 2, 160, 300, 5],
    ['move', 2, 180, 300, 20], ['move', 2, 200, 300, 36], ['move', 2, 220, 300, 52],
  ]);
  const zooms = out.filter(a => a.a === 'zoom');
  assert.ok(zooms.length >= 1 && !out.some(a => a.a === 'scroll'), JSON.stringify(out));
  assert.ok(Math.abs(zooms.reduce((f, a) => f * a.factor, 1) - 120 / (60 + TOUCH.PINCH_PX)) < 1e-9, 'gap 60 → 120 px');
});

// --- flicks ---

// Two fingers up the screen, a report from each every 8 ms: `speed` px per ms, then `rest` ms still before they lift.
function flick(speed, { rest = 0, ms = 160, apart = 10 } = {}) {
  const g = new TouchGestures(), out = [];
  let t = 1000;
  g.down(1, 100, 500, t); g.down(2, 200, 500, t + 5);
  for (let i = 8; i <= ms; i += 8) for (const [id, x] of [[1, 100], [2, 200]]) out.push(...g.move(id, x, 500 - speed * i, t + 5 + i));
  t += 5 + ms + rest;
  out.push(...g.up(1, 100, 500 - speed * ms, t), ...g.up(2, 200, 500 - speed * ms, t + apart));
  return { g, out, fling: out.find(a => a.a === 'fling'), t: t + apart };
}

test('two fingers flicked: the scroll goes on at their speed; slow, rested or put down one by one: it does not', () => {
  const { fling, out } = flick(2);
  assert.ok(fling && Math.abs(fling.vy - 2) < 0.2 && Math.abs(fling.vx) < 0.01, JSON.stringify(fling));
  assert.equal(out.filter(a => a.a === 'fling').length, 1);
  assert.ok(!out.some(a => a.a === 'click'));
  assert.equal(flick(0.1).fling, undefined, 'slow');
  assert.equal(flick(2, { rest: 80 }).fling, undefined, 'at rest before lifting');
  assert.equal(flick(2, { apart: 300 }).fling, undefined, 'one finger stayed');
  assert.ok(flick(40).fling.vy <= 6.001, 'no faster than FLICK_MOST');
});

test('a touch that stops a glide is not a tap, nor a long press; the next one is', () => {
  const g = new TouchGestures();
  g.down(1, 50, 50, 1000, true);
  assert.equal(g.nextTimer(), null);
  assert.deepEqual(g.up(1, 50, 50, 1080), []);
  g.down(1, 50, 50, 1300);
  assert.deepEqual(g.up(1, 50, 50, 1360).map(a => [a.a, a.n]), [['click', 1]]);
});

test('a glide covers its whole way however late its timer comes, slows down, and stops when touched', async t => {
  const { PointerInput } = await import('../../site/js/viewer/pointer.js');
  globalThis.document ??= { hidden: false };
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  // Timers `every` ms apart, until `until`: how far the page went, by when.
  const run = (every, until) => {
    const sent = [];
    const p = new PointerInput({ surface: {}, video: {}, view: { get: () => ({ scale: 1, x: 0, y: 0 }) }, size: () => [1280, 800],
      session: { sendInput: m => sent.push(m), sendPointer() {} } });
    p.map = () => ({ x: 0.5, y: 0.5 });
    p._glide(0, 2, { x: 100, y: 100 });
    const from = now;
    while (now - from < until) { now += every; t.mock.timers.tick(every); }
    const way = sent.reduce((a, m) => a + m.dy, 0), n = sent.length, seen = p._stopGlide();
    now += 100;
    t.mock.timers.tick(100);
    return { way, seen, after: sent.length - n };
  };
  const smooth = run(16, 1600), late = run(48, 1600);
  assert.ok(smooth.way > 620 && smooth.way <= 650, `${smooth.way} px of 650`);
  assert.ok(Math.abs(late.way - smooth.way) < 10, `timers three times as far apart: ${late.way}`);
  assert.equal(smooth.seen, false, 'over by itself');
  assert.ok(run(16, 320).way > smooth.way * 0.6, 'most of it first');
  const cut = run(16, 160);
  assert.ok(cut.seen && cut.after === 0 && cut.way < smooth.way * 0.45, JSON.stringify(cut));
});

test('a picture that fills a phone held sideways: two fingers slide it to its edge, then scroll', async () => {
  const { PointerInput } = await import('../../site/js/viewer/pointer.js');
  let pan = { x: 0.5, y: 0.5 };
  const sent = [];
  // 1280 x 832 on 844 x 390: 548.6 tall, so 158.6 px of it are out of view.
  const p = new PointerInput({ surface: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 844, height: 390 }) },
    video: { videoWidth: 1280, videoHeight: 832 }, view: { get: () => ({ scale: 1, x: 0, y: 0 }) }, size: () => [1280, 832],
    layout: { get: () => ({ shape: 'fill', pan }), pan: q => { pan = q; } }, session: { sendInput: m => sent.push(m), sendPointer() {} } });
  p._schedule = () => { const m = p.wheel.take(); if (m) sent.push(m); };
  assert.equal(p.gestures.isZoomed(), false, 'its two fingers scroll');
  p.slid = 0;
  p._scrollTouch(0, 60, { x: 400, y: 200 });
  assert.equal(sent.length, 0, 'the picture slides first');
  assert.ok(Math.abs(pan.y - (0.5 + 60 / 158.6)) < 0.01, JSON.stringify(pan));
  p._scrollTouch(0, 60, { x: 400, y: 200 });
  assert.equal(pan.y, 1);
  assert.ok(Math.abs(sent[0].dy - (120 - 79.3)) < 0.5, 'the rest scrolls: ' + JSON.stringify(sent));
  p._scrollTouch(0, 50, { x: 400, y: 200 }, true);
  assert.equal(sent.length, 1, 'that gesture slid the picture: gliding on, it scrolls nothing');
  p.slid = 0;
  p._scrollTouch(0, 50, { x: 400, y: 200 });
  p._scrollTouch(0, 50, { x: 400, y: 200 }, true);
  assert.deepEqual(sent.slice(1).map(m => m.dy), [50, 50], 'from the edge on, all of it scrolls, the glide too');
});

// --- touchpad mode: a finger moves the computer's pointer ---

// One finger, `px` to the right in `ms`, starting and ending slowly, a report every 16 ms; first `held` ms at rest, rolling a little as it lands.
const gently = s => s * s * (3 - 2 * s), asHandsDo = s => s * s * s * (10 - 15 * s + 6 * s * s); // (the smoothest way there)
function slow(px, ms, held = 0, path = gently) {
  const g = new TouchGestures(), out = [...g.down(1, 100, 100, 0)], at = 1000;
  if (held) out.push(...g.move(1, 103, 102, 40), ...g.move(1, 104, 101, held));
  for (let t = 16; t <= ms; t += 16) {
    if (g.nextTimer() !== null && g.nextTimer() <= held + t) out.push(...g.tick(g.nextTimer()));
    const s = t / ms;
    out.push(...g.move(1, 100 + px * path(s), 100, held + t));
  }
  out.push(...g.up(1, 100 + px, 100, held + ms + at));
  return [...new Set(out.map(a => a.a + (a.b ?? '')))].join(' ');
}

test('a finger that starts slowly moves the pointer: it neither drags nor right-clicks', () => {
  for (const [px, ms] of [[20, 400], [30, 800], [60, 900], [100, 1000], [150, 1500], [300, 2000], [60, 1400]]) assert.equal(slow(px, ms), 'move', `${px} px in ${ms} ms`);
  for (const [px, ms] of [[30, 800], [40, 900], [60, 1200], [100, 1300], [150, 1500]]) assert.equal(slow(px, ms, 0, asHandsDo), 'move', `${px} px in ${ms} ms, smoothly`);
  for (const path of [gently, asHandsDo]) for (const held of [260, 280, 350, 500]) assert.equal(slow(120, 400, held, path), 'down0 drag up0', `held ${held} ms first`);
});

// A phone held sideways (844 x 390) in touchpad mode, the picture 1280 x 832 filling it (548.6 tall) or zoomed.
async function phone({ last = { x: 0.5, y: 0.5 }, view = { scale: 1, x: 0, y: 0 }, pan = { x: 0.5, y: 0.5 }, shape = 'fill' } = {}) {
  const { PointerInput } = await import('../../site/js/viewer/pointer.js');
  const { fromDisplay } = await import('../../site/js/viewer/coords.js');
  globalThis.document ??= { hidden: false };
  const box = { left: 0, top: 0, width: 844, height: 390 }, s = { view, pan, sent: [], moved: [] }, clamp = v => Math.min(1, Math.max(0, v));
  const p = s.p = new PointerInput({ surface: { getBoundingClientRect: () => box, focus() {}, setPointerCapture() {} }, video: { videoWidth: 1280, videoHeight: 832 },
    view: { get: () => s.view, set: v => { s.view = v; } }, size: () => [1280, 832], touchpad: () => true,
    layout: { get: () => ({ shape, pan: s.pan }), pan: q => { s.pan = { x: clamp(q.x), y: clamp(q.y) }; } },
    session: { sendInput: m => s.sent.push(m), sendPointer: m => s.moved.push(m) } });
  p._schedule = () => { const m = p.wheel.take(); if (m) s.sent.push(m); };
  p.last = last;
  s.at = () => fromDisplay(p.last.x, p.last.y, box, 1280, 832, s.view, { shape, pan: s.pan });
  s.seen = () => { const a = s.at(); return a.x >= 0 && a.x <= 844 && a.y >= 0 && a.y <= 390; };
  s.touch = (kind, id, x, y, t) => p._touch(kind, { pointerId: id, clientX: x, clientY: y, timeStamp: t, preventDefault() {} });
  return s;
}

test('two fingers that slide the picture take the pointer along: a tap and a scroll go where it can be seen', async () => {
  const s = await phone({ last: { x: 0.5, y: 0.1 } });
  s.p._scrollTouch(0, 79, { x: 400, y: 200 });
  s.p._flushMove();
  assert.ok(s.seen() && s.p.last.x === 0.5, JSON.stringify([s.at(), s.p.last]));
  assert.deepEqual([s.moved.at(-1).x, s.moved.at(-1).y], [s.p.last.x, s.p.last.y], 'the computer knows');
  s.p._scrollTouch(0, 40, { x: 400, y: 200 });
  assert.equal(s.sent.at(-1).y, s.p.last.y);
  // The first touch after it: the picture moves with the pointer, without a jump.
  const before = s.pan.y;
  s.touch('down', 1, 300, 200, 5000); s.touch('move', 1, 300, 206, 5016); s.touch('move', 1, 300, 212, 5032);
  assert.ok(Math.abs(s.pan.y - before) < 0.03, `${before} -> ${s.pan.y}`);
  s.p.detach();
});

test('zoomed in: the pointer stays in view, whichever of the two moves', async () => {
  const s = await phone({ shape: 'fit', last: { x: 0.1, y: 0.2 } });
  s.p._run([{ a: 'zoom', factor: 2.5, cx: 700, cy: 300 }]);
  assert.ok(s.seen(), 'after the zoom ' + JSON.stringify(s.at()));
  const x = s.view.x;
  s.p._run([{ a: 'pan', dx: 300, dy: 0 }, { a: 'pan', dx: -500, dy: -100 }]);
  assert.ok(s.seen() && s.view.x !== x, 'after moving the picture');
  s.p.finger = { x: 0, y: 0 };
  for (let i = 1; i <= 40; i++) { s.p._run([{ a: 'move', x: i * 20, y: 0 }]); assert.ok(s.seen(), `move ${i}: ${JSON.stringify(s.at())}`); }
  assert.ok(s.p.last.x > 0.9, 'and gets everywhere');
  s.p.last = { x: 0.02, y: 0.02 };
  s.p.placed({ x: 0.02, y: 0.02 });
  assert.ok(s.seen(), 'moved by the computer itself');
  s.p.detach();
});

test('the pointer reaches every edge of the screen, and is left alone at one that shows', async () => {
  const s = await phone({ last: { x: 0.5, y: 0 }, pan: { x: 0.5, y: 0 } });
  s.p._run([{ a: 'pan', dx: 0, dy: 5 }]);
  assert.equal(s.p.last.y, 0, 'the menu bar');
  s.p.finger = { x: 0, y: 0 };
  s.p._run([{ a: 'move', x: 0, y: 900 }]);
  assert.deepEqual([s.p.last.y, s.pan.y], [1, 1]);
  s.p.detach();
});

test('the pointer starts from where the finger began to count as moving: no first jump', async () => {
  const s = await phone();
  s.touch('down', 1, 300, 200, 1000);
  for (let i = 1; i <= 12; i++) s.touch('move', 1, 300 + i, 200, 1000 + i * 16);
  assert.ok(s.p.last.x > 0.5 && (s.p.last.x - 0.5) * 844 < 4, `${(s.p.last.x - 0.5) * 844} px`);
  s.p.detach();
});

test('a flick that slid the picture to its edge and went on scrolling glides; one that only got there does not', async () => {
  for (const [far, glides] of [[200, true], [100, false]]) {
    const s = await phone();
    for (let i = 0; i < far; i += 10) s.p._scrollTouch(0, 10, { x: 400, y: 200 });
    const n = s.sent.length;
    s.p._scrollTouch(0, 50, { x: 400, y: 200 }, true);
    assert.equal(s.sent.length > n, glides, `${far} px, the edge after 79`);
    s.p.detach();
  }
});

test('the computer\'s late word on places the pointer passed does not move the picture back', async t => {
  const { OwnPointer } = await import('../../site/js/viewer/ownpointer.js');
  let now = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = await phone({ last: { x: 0.5, y: 0.1 }, pan: { x: 0.5, y: 0 } }), came = [];
  const own = new OwnPointer({ parent: {}, picture: () => ({}), ping: () => 60, now: () => now, onPlace: q => s.p.placed(q) });
  s.p.onMoved = m => { own.moved(m.x, m.y); came.push([now + 400, { t: 'curat', x: m.x, y: m.y }]); }; // (a round trip of 400 ms, not of 60)
  for (let i = 0; i < 12; i++) { s.p._scrollTouch(0, 12, { x: 400, y: 200 }); now += 16; t.mock.timers.tick(16); }
  const pan = s.pan.y;
  for (let i = 0; i < 100; i++) {
    while (came.length && came[0][0] <= now) own.message(came.shift()[1]);
    now += 16; t.mock.timers.tick(16);
    assert.equal(s.pan.y, pan, `${i * 16} ms after the slide`);
  }
  own.message({ t: 'curat', x: 1.4, y: -0.3 });
  assert.equal(s.pan.y, pan, 'on another display: the picture stays');
  now += 2000;
  own.message({ t: 'curat', x: 0.5, y: 0.1 });
  assert.ok(s.seen(), 'moved at the computer: shown at once');
  s.p.detach();
});
