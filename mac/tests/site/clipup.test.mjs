// A picture pasted from this device, on its way to the computer (core/protocol/clipup.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { ClipUp } from '../../site/js/shared/clipup.js';

globalThis.document ??= { addEventListener() {}, removeEventListener() {}, createElement: () => ({}) };
const { Viewer } = await import('../../site/js/viewer/viewer.js');

// A line of `rate` kbit/s, 20 ms each way, and the computer at its end. `cutAt`: after so many pieces everything on its way is lost,
// and 50 ms later there is another connection.
function line(rate, { cutAt = Infinity, answers = true } = {}) {
  const s = { free: 0, path: 0, got: [], most: 0, ahead: 0, pieces: 0 };
  s.up = new ClipUp({ path: () => s.path, send: m => {
    const path = s.path, size = m.data?.length ?? 60;
    if (path === null) return;
    if (m.t === 'clip-part' && ++s.pieces === cutAt) { s.path = null; s.ahead = 0; setTimeout(() => { s.path = path + 1; }, 50); return; }
    s.most = Math.max(s.most, s.ahead += size);
    const now = performance.now();
    s.free = Math.max(s.free, now) + size * 8 / rate;
    setTimeout(() => {
      if (s.path !== path) return;
      s.ahead -= size;
      if (m.t !== 'ping') s.got.push(m);
      setTimeout(() => { if (s.path !== path) return; if (m.t === 'ping') s.up.pong(m.n); else if (m.t === 'clip-set' && answers) s.up.done(); }, 20);
    }, s.free - now + 20);
  } });
  return s;
}
const picture = n => Array.from({ length: n }, (_, i) => 'ABCDEFGHIJ'[(i * 7 + (i >> 9)) % 10]).join('');
const whole = (got, id) => got.filter(m => m.t === 'clip-part' && m.id === id).map(m => m.data).join('');

test('a pasted picture never has much of itself on a slow line, so a key pressed meanwhile gets through', async () => {
  const s = line(4000), image = picture(600_000);
  assert.equal(await s.up.run(image, id => ({ t: 'clip-set', img: { id } })), true);
  const last = s.got.at(-1);
  assert.equal(last.t, 'clip-set');
  assert.equal(whole(s.got, last.img.id), image);
  assert.deepEqual(s.got.slice(0, -1).map(m => m.i), s.got.slice(0, -1).map((_, i) => i), 'in order');
  assert.ok(s.most < 160_000, `${s.most} characters on their way at once (${Math.round(s.most * 8 / 4000)} ms of the line)`);
});

test('a connection lost in the middle: the picture begins again on the new one, and counts once', async () => {
  const s = line(8000, { cutAt: 12 }), image = picture(300_000);
  assert.equal(await s.up.run(image, id => ({ t: 'clip-set', img: { id } })), true);
  const sets = s.got.filter(m => m.t === 'clip-set');
  assert.equal(sets.length, 1);
  assert.equal(whole(s.got, sets[0].img.id), image);
  assert.equal(new Set(s.got.filter(m => m.t === 'clip-part').map(m => m.id)).size, 2);
});

test('an answer to something else doesn\u2019t count, and a newer picture stops it', async () => {
  const s = line(4000, { answers: false });
  const over = s.up.run(picture(200_000), id => ({ t: 'clip-set', img: { id } }));
  s.up.done(); // (a text sent from the box just before)
  setTimeout(() => s.up.stop(), 150);
  assert.equal(await over, false);
  assert.ok(!s.got.some(m => m.t === 'clip-set'));
  assert.equal(s.up.pong(5), false, 'the page\u2019s own pings are left to it');
});

test('an answer held up until the connection was given up still counts: the picture isn\u2019t pasted a second time', async () => {
  const sent = [];
  let path = 0;
  const up = new ClipUp({ path: () => path, send: m => { sent.push(m); if (m.t === 'ping') setTimeout(() => up.pong(m.n), 5); } });
  const over = up.run(picture(30_000), id => ({ t: 'clip-set', img: { id } }));
  while (!sent.some(m => m.t === 'clip-set')) await new Promise(r => setTimeout(r, 5));
  path = null; // (nothing heard for 3 s)
  await new Promise(r => setTimeout(r, 120));
  up.done();   // then it came after all
  path = 0;
  assert.equal(await over, true);
  assert.equal(sent.filter(m => m.t === 'clip-set').length, 1);
});

test('a late answer to one picture\u2019s question isn\u2019t taken for the next one\u2019s', async () => {
  const asked = [], make = () => new ClipUp({ send: m => { if (m.t === 'ping') asked.push(m.n); } });
  const first = make(), second = make();
  first.run(picture(1000), () => ({}));
  second.run(picture(1000), () => ({}));
  second.pong(asked[0]);
  assert.equal(second.best, Infinity);
  second.pong(asked[1]);
  assert.ok(second.best < Infinity);
  first.stop(); second.stop();
});

test('two pictures one right after the other: the newer one is pasted, though the older took longer to read', async t => {
  const own = globalThis.FileReader;
  t.after(() => { globalThis.FileReader = own; });
  globalThis.FileReader = class { readAsDataURL(f) { setTimeout(() => { this.result = `data:image/png;base64,${f.b64}`; this.onload?.({ target: this }); this.onloadend?.(); }, f.takes); } };
  const sent = [], page = { gone: false, keys: { pasteKey() {}, pasteOver() {} }, _clipNote() {}, session: { send: m => {
    sent.push(m);
    if (m.t === 'ping') setTimeout(() => page.clipUp?.pong(m.n), 2);
    if (m.t === 'clip-set') setTimeout(() => page.clipUp?.done(), 2);
  } } };
  const paste = (b64, takes) => Viewer.prototype._pasteHere.call(page, '', { size: 1000, type: 'image/png', b64, takes });
  await Promise.all([paste('OLD0'.repeat(200), 80), new Promise(r => setTimeout(r, 20)).then(() => paste('NEW0'.repeat(200), 5))]);
  const sets = sent.filter(m => m.t === 'clip-set');
  assert.equal(sets.length, 1);
  assert.equal(whole(sent, sets[0].img.id), 'NEW0'.repeat(200));
});
