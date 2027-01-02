// What the browser remembers of its screen and link for the next sign-in (site/js/viewer/lastview.js), kept in the
// real prefs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { earlyView, knowsKeyboard, signInView, wantsFocusTold, rememberView, linkHint, viewGeometry, LINK_HINT_MS } from '../../site/js/viewer/lastview.js';
import { Prefs, PREFS_KEY } from '../../site/js/ui/prefs.js';

function memStorage() {
  const m = new Map();
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) };
}

test('the size told last time goes with the next sign-in, only to the same computer from the same window', () => {
  Object.assign(globalThis, { innerWidth: 1440, innerHeight: 900, devicePixelRatio: 2 });
  const storage = memStorage();
  let prefs = new Prefs({ storage });
  assert.equal(earlyView(prefs, 'studio', 'webrtc'), null, 'nothing yet');
  rememberView(prefs, 'studio', 2880);
  prefs = new Prefs({ storage }); // a new visit: read back from storage
  assert.deepEqual(earlyView(prefs, 'studio', 'webrtc'), { edge: 2880 });
  assert.equal(earlyView(prefs, 'laptop', 'webrtc'), null, 'another computer');
  globalThis.innerWidth = 1200;
  assert.equal(earlyView(prefs, 'studio', 'webrtc'), null, 'a different window');
  globalThis.innerWidth = 1440;
  prefs.set('shape', 'fill');
  assert.equal(earlyView(prefs, 'studio', 'webrtc'), null, 'a different way of fitting the picture');
  prefs.set('shape', 'fit');
  // With the link as it was by the same way, lately.
  prefs.set('linkRoom', { kbps: 2400, via: 'relay', at: Date.now() });
  assert.deepEqual(earlyView(prefs, 'studio', 'relay'), { edge: 2880, kbps: 2400 });
  assert.deepEqual(earlyView(prefs, 'studio', 'webrtc'), { edge: 2880 });
  prefs.set('linkRoom', { kbps: 2400, via: 'relay', at: Date.now() - LINK_HINT_MS - 1 });
  assert.equal(linkHint(prefs, 'relay'), null, 'too long ago');
  // Junk in storage is dropped.
  storage.setItem(PREFS_KEY, JSON.stringify({ lastView: { name: 'studio', geo: viewGeometry(prefs), edge: 'big' } }));
  assert.equal(earlyView(new Prefs({ storage }), 'studio', 'webrtc'), null);
});

test('the quality chosen here goes with the sign-in, with or without a size', () => {
  Object.assign(globalThis, { innerWidth: 1440, innerHeight: 900, devicePixelRatio: 2 });
  const prefs = new Prefs({ storage: memStorage() });
  assert.deepEqual(signInView(prefs, 'studio', 'relay'), { quality: 'balanced' });
  prefs.set('quality', 'fast'); // Smooth's old name
  rememberView(prefs, 'studio', 1200);
  assert.deepEqual(signInView(prefs, 'studio', 'relay'), { edge: 1200, quality: 'smooth' });
});

test('a page that draws the pointer itself says so with the sign-in, as the viewer does right after', () => {
  Object.assign(globalThis, { innerWidth: 390, innerHeight: 700, devicePixelRatio: 3, screen: { width: 390, height: 844 } });
  const prefs = new Prefs({ storage: memStorage() }), touch = { touchFirst: true };
  try {
    assert.deepEqual(signInView(prefs, 'studio', 'relay', touch), { quality: 'balanced' }, 'without a size the computer waits for the viewer');
    rememberView(prefs, 'studio', 1170);
    assert.deepEqual(signInView(prefs, 'studio', 'relay', touch), { edge: 1170, pointer: false, quality: 'balanced' }, 'a phone');
    assert.deepEqual(signInView(prefs, 'studio', 'relay', { touchFirst: false }), { edge: 1170, quality: 'balanced' }, 'a mouse');
    assert.deepEqual(signInView(prefs, 'studio', 'relay'), { edge: 1170, quality: 'balanced' }, 'a computer that can\'t leave it out');
    prefs.set('touchpad', false);
    assert.deepEqual(signInView(prefs, 'studio', 'relay', touch), { edge: 1170, quality: 'balanced' }, 'turned off');
    prefs.set('touchpad', true);
    globalThis.screen = { width: 1024, height: 1366 };
    assert.deepEqual(signInView(prefs, 'studio', 'relay', touch), { edge: 1170, pointer: false, quality: 'balanced' }, 'a tablet, turned on');
  } finally { delete globalThis.screen; }
});

test('in a window of another size, the size is worked out from the picture and the room it had', () => {
  const window = (w, h, dpr = 1) => Object.assign(globalThis, { innerWidth: w, innerHeight: h, devicePixelRatio: dpr });
  const storage = memStorage();
  let prefs = new Prefs({ storage });
  // A laptop, a 40-pixel bar over the picture: 1920x1200 in 1440x860 is 1376 across.
  window(1440, 900);
  rememberView(prefs, 'studio', 1376, [1920, 1200], [1440, 860]);
  prefs = new Prefs({ storage });
  assert.deepEqual(earlyView(prefs, 'studio', 'relay'), { edge: 1376 }, 'the same window: as it was');
  window(1100, 900);
  assert.deepEqual(earlyView(prefs, 'studio', 'relay'), { edge: 1100 }, 'narrower: the width decides');
  window(1440, 700);
  assert.deepEqual(earlyView(prefs, 'studio', 'relay'), { edge: 1056 }, 'lower: the height does, less the bar');
  window(1290, 900);
  assert.equal(earlyView(prefs, 'studio', 'relay'), null, 'too near 1280, where the computer picks another size');
  // A phone turned round.
  window(390, 760, 3);
  rememberView(prefs, 'studio', 1170, [1920, 1200], [390, 760]);
  window(844, 370, 3);
  assert.deepEqual(earlyView(prefs, 'studio', 'relay'), { edge: 1776 });
  // Known to be a phone held sideways: the picture fills it (Prefs.shapeNow).
  globalThis.matchMedia = () => ({ matches: true });
  window(800, 360, 3);
  assert.deepEqual(earlyView(prefs, 'studio', 'relay'), { edge: 2400 });
  delete globalThis.matchMedia;
  // ... and one with its keyboard up: no telling, where the height decides.
  globalThis.document = { activeElement: { tagName: 'INPUT' } };
  globalThis.matchMedia = q => ({ matches: q === '(pointer: coarse)' });
  try {
    window(844, 180, 3);
    assert.equal(earlyView(prefs, 'studio', 'relay'), null);
    window(390, 420, 3);
    assert.deepEqual(earlyView(prefs, 'studio', 'relay'), { edge: 1170 }, 'upright it takes nothing from the picture');
  } finally { delete globalThis.document; delete globalThis.matchMedia; }
  // Remembered by an older page, or junk: not guessed.
  rememberView(prefs, 'studio', 1170);
  window(500, 700);
  assert.equal(earlyView(prefs, 'studio', 'relay'), null);
  prefs.set('lastView', { name: 'studio', geo: 'x', edge: 900, pic: [0, 'a'], less: [1e9, 0] });
  assert.equal(earlyView(prefs, 'studio', 'relay'), null);
});

test('who hears that the Mac waits for typing: only a page that does something with it', () => {
  const iphone = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_2 like Mac OS X) AppleWebKit/605.1.15', maxTouchPoints: 5 };
  const ipad = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', maxTouchPoints: 5 };
  const android = { userAgent: 'Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 Chrome/148.0 Mobile', maxTouchPoints: 5 };
  const mac = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/148.0', maxTouchPoints: 0 };
  // [the first time, once the keyboard button is known]
  const told = (nav, touchFirst) => [false, true].map(known => wantsFocusTold(touchFirst, known, nav));
  assert.deepEqual(told(iphone, true), [true, false]);
  assert.deepEqual(told(ipad, true), [true, false]);
  assert.deepEqual(told(android, true), [true, true], 'its keyboard comes up by itself, every time');
  assert.deepEqual(told(mac, false), [false, false]);
  const prefs = new Prefs({ storage: memStorage() });
  assert.equal(knowsKeyboard(prefs), false);
  prefs.set('kbdNoted', true);
  assert.equal(knowsKeyboard(prefs), true);
});
