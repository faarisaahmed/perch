import test from 'node:test';
import assert from 'node:assert/strict';
import { ClipSender, PIECE_CHARS } from '../src/clipsend.mjs';
import { WsMediaSender } from '../src/wsrelay.mjs';
import { T } from '../../../site/js/shared/wsrelay.js';

// A clock of its own: run(ms) goes on by so much, a millisecond at a time.
function sender(opts = {}) {
  const s = { t: 0, job: null, sent: [], ok: true };
  s.clip = new ClipSender({ send: m => s.ok && !!s.sent.push({ ...m, at: s.t }), rate: () => 1000, maxParts: 570, partChars: 48 * 1024,
    now: () => s.t, later: (fn, ms) => (s.job = { fn, at: s.t + ms }), cancel: () => { s.job = null; }, ...opts });
  s.run = ms => { for (const end = s.t + ms; s.t < end; s.t++) if (s.job && s.t >= s.job.at) { const { fn } = s.job; s.job = null; fn(); } };
  return s;
}
const joined = (sent, id) => sent.filter(m => m.t === 'clip-part' && m.id === id).map(m => m.data).join('');
const png = n => Array.from({ length: n }, (_, i) => 'ABCDEFGHIJ'[(i * 7 + (i >> 9)) % 10]).join('');

test('a copied picture goes out over time, whole and in order, then what names it', () => {
  const s = sender(), image = png(100_000), then = { t: 'clip', ok: true, img: { id: 'a' } };
  s.clip.start('a', image, then);
  s.run(400);
  assert.ok(s.sent.length <= 6, `${s.sent.length} pieces in 0.4 s at 1000 kbit/s`);
  s.run(600);
  assert.equal(joined(s.sent, 'a'), image);
  assert.deepEqual(s.sent.map(m => m.i).slice(0, -1), s.sent.slice(0, -1).map((_, i) => i));
  assert.equal(s.sent.at(-1).t, 'clip');
  const n = s.sent.length;
  s.run(2000);
  assert.equal(s.sent.length, n, 'and nothing more');
});

test('a newer picture takes the place of one on its way, and the end stops it', () => {
  const s = sender();
  s.clip.start('a', png(100_000), { t: 'clip', of: 'a' });
  s.run(200);
  s.clip.start('b', png(50_000), { t: 'clip', of: 'b' });
  s.run(3000);
  assert.deepEqual(s.sent.filter(m => m.t === 'clip').map(m => m.of), ['b']);
  assert.equal(joined(s.sent, 'b'), png(50_000));
  s.clip.start('c', png(100_000), { t: 'clip', of: 'c' });
  s.clip.stop();
  const n = s.sent.length;
  s.run(3000);
  assert.equal(s.sent.length, n);
});

test('it waits while there is no way to the viewer, and starts again on a new one', () => {
  const s = sender(), image = png(100_000);
  s.clip.start('a', image, { t: 'clip' });
  s.run(300);
  s.ok = false;
  s.run(2000);
  s.ok = true;
  s.sent.length = 0;
  s.clip.again();
  s.run(2000);
  assert.equal(s.sent[0].i, 0);
  assert.equal(joined(s.sent, 'a'), image);
  assert.equal(s.sent.at(-1).t, 'clip');
});

test('pictures that are late go first, but it gets there; the largest makes no more pieces than the page takes', () => {
  const s = sender({ late: () => true });
  s.clip.start('a', png(5 * PIECE_CHARS), { t: 'clip' });
  s.run(1000);
  assert.equal(s.sent.length, 2, 'one every half second');
  s.run(1600);
  assert.equal(s.sent.at(-1).t, 'clip');
  const most = Math.ceil(20 * 1024 * 1024 / 3) * 4, big = sender({ rate: () => 1e9 });
  big.clip.start('a', 'A'.repeat(most), { t: 'clip' });
  big.run(3000);
  assert.equal(big.sent.at(-1).t, 'clip');
  assert.ok(big.sent[0].n <= 570 && big.sent[0].data.length <= 48 * 1024, `${big.sent[0].n} of ${big.sent[0].data.length}`);
});

// One queue over a link of `kbps`, 20 ms long, and the relay's real sender with 30 pictures a second on it: the longest time
// without a new one from when a 900 kB screenshot is copied.
function longestWithout(kbps, video, atOnce) {
  let t = 0, queued = 0, key = false, job = null, shown = 0, worst = 0, acked = -1, last = -1, got = false;
  const line = [], acks = [], sizes = new Map();
  const put = (bytes, done) => { line.push({ left: bytes, done }); queued += bytes; };
  const peer = { get bufferedAmount() { return queued; }, _send: (type, p) => {
    const at = t;
    put(p.length ?? p.byteLength, type === T.VIDEO ? () => { if (from <= t) worst = Math.max(worst, t - shown); shown = t; last = sizes.get(at); } : null);
  } };
  const m = new WsMediaSender({ peer, now: () => t, onKeyframe: () => { key = true; }, onBitrate: () => {} });
  m.start();
  clearInterval(m.tick);
  m.acks = true;
  const from = 15_000, size = Math.ceil(900_000 * 4 / 3);
  const clip = new ClipSender({ send: msg => { put(JSON.stringify(msg).length, msg.t === 'clip' ? () => { got = true; } : null); return true; },
    rate: () => { const b = m.bitrate.target; return Math.min(b / 2, Math.max(b / 4, b * 0.8 - Math.min(video, b))); },
    late: () => m.late, maxParts: 570, partChars: 48 * 1024,
    now: () => t, later: (fn, ms) => (job = { fn, at: t + ms }), cancel: () => { job = null; } });
  for (; t < 30_000; t++) {
    if (m.keyframeTimer && t - m.lastKeyframeAsk >= 500) { clearTimeout(m.keyframeTimer); m.keyframeTimer = null; m._keyframeNow('later'); }
    if (t % 33 === 0) {
      const k = key;
      key = false;
      sizes.set(t, t * 1000);
      m.pushVideo({ keyframe: k, ptsUs: t * 1000, data: new Uint8Array(Math.round(Math.min(m.bitrate.target, video) * 1000 / 8 / 30) * (k ? 4 : 1)) });
    }
    if (t === from) { if (atOnce) put(size, () => { got = true; }); else clip.start('a', 'A'.repeat(size), { t: 'clip' }); }
    if (job && t >= job.at) { const { fn } = job; job = null; fn(); }
    for (let room = kbps / 8; room > 0 && line.length;) {
      const x = line[0], n = Math.min(room, x.left);
      x.left -= n; room -= n; queued -= n;
      if (x.left <= 1e-6) { line.shift(); x.done?.(); }
    }
    if (t % 200 === 0 && last > acked) { acked = last; acks.push([t + 40, last, t - shown]); }
    while (acks.length && acks[0][0] <= t) { const [, p, held] = acks.shift(); m.onAck(p, held); }
    if (t % 500 === 250) m._judge();
  }
  m.stop();
  return { worst, got };
}

test('over the relay a copied screenshot no longer stops the picture', () => {
  for (const [kbps, video] of [[4000, 2500], [4000, 200], [2500, 200], [10_000, 2500]]) {
    const before = longestWithout(kbps, video, true), now = longestWithout(kbps, video, false);
    assert.ok(before.worst > 800, `all at once it did: ${before.worst} ms at ${kbps} kbit/s`);
    assert.ok(now.worst < 150 && now.got, `${now.worst} ms at ${kbps} kbit/s, there: ${now.got}`);
  }
});
