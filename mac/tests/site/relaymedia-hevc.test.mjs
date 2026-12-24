// HEVC over the relay: asked for only where the hardware decodes it, and given up when it then doesn't (ui/relaymedia.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { hevcSupported, RelayMedia } from '../../site/js/ui/relaymedia.js';

const store = new Map();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) } });
const decoder = can => ({ isConfigSupported: async c => ({ supported: can(c) }) });

test('HEVC only in hardware, and not where it failed this month', async () => {
  assert.equal(await hevcSupported(decoder(c => c.codec.startsWith('hev1') && c.hardwareAcceleration === 'prefer-hardware')), true);
  assert.equal(await hevcSupported(decoder(c => c.hardwareAcceleration !== 'prefer-hardware')), false);
  assert.equal(await hevcSupported({ isConfigSupported: async () => { throw new TypeError('no'); } }), false);
  assert.equal(await hevcSupported(undefined), false);
  store.set('perch.nohevc', String(Date.now() - 86400000));
  assert.equal(await hevcSupported(decoder(() => true)), false);
  store.set('perch.nohevc', String(Date.now() - 40 * 86400000));
  assert.equal(await hevcSupported(decoder(() => true)), true);
  store.clear();
});

const media = (codec, live = true) => {
  let made;
  globalThis.VideoDecoder = class { constructor(on) { made = this; this.on = on; this.state = 'configured'; this.decodeQueueSize = 0; } configure() {} decode() {} close() { this.state = 'closed'; } };
  globalThis.EncodedVideoChunk = class {};
  const told = [];
  const m = Object.assign(Object.create(RelayMedia.prototype), { log() {}, stats: { frames: 0, bytes: 0, skipped: 0, decoded: 0 },
    onKeyframeNeeded() {}, onNoHevc: () => { if (!live) return false; told.push(1); } });
  m._configure(codec);
  return { m, told, fail: name => made.on.error(Object.assign(new Error('x'), { name })) };
};

test('a browser that fails on HEVC says so once, and remembers', () => {
  store.clear();
  const { m, told, fail } = media('hev1.1.6.L120.B0');
  fail('EncodingError');
  assert.equal(told.length, 1);
  assert.ok(store.has('perch.nohevc'));
  m._configure('hev1.1.6.L120.B0');
  fail('EncodingError');
  assert.equal(told.length, 1);
});

test('a hiccup after pictures were shown, a decoder taken back, and H.264 errors change nothing', () => {
  store.clear();
  const a = media('hev1.1.6.L120.B0'); a.m.stats.decoded = 5; a.fail('EncodingError');
  const b = media('hev1.1.6.L120.B0'); b.fail('QuotaExceededError');
  const c = media('avc1.640c1f'); c.fail('EncodingError');
  assert.deepEqual([a.told.length, b.told.length, c.told.length, store.size], [0, 0, 0, 0]);
  const d = media('hev1.1.6.L120.B0', false); d.fail('EncodingError');
  assert.equal(d.m.noHevc, false, 'not connected yet: said the next time');
});

test('HEVC taken in silence with nothing shown is given up after 2 s, for this session only', () => {
  store.clear();
  const { m, told } = media('hev1.1.6.L120.B0');
  const feed = n => { for (let i = 0; i < n; i++) m.video({ keyframe: false, ptsUs: i, data: new Uint8Array(4) }); };
  feed(40);
  assert.equal(told.length, 0, 'not in a burst');
  m.hevcSince -= 3000;
  feed(1);
  assert.deepEqual([told.length, store.size], [1, 0]);
});
