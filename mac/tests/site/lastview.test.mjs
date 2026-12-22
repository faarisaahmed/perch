// What the browser remembers of its screen and link for the next sign-in (site/js/viewer/lastview.js), kept in the
// real prefs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { earlyView, signInView, rememberView, linkHint, viewGeometry, LINK_HINT_MS } from '../../site/js/viewer/lastview.js';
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
