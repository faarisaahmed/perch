// A page left open takes up a newer version of the site while nothing is going on (js/ui/fresh.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fresh, keepTrying, reopened, buildOf, LOOK_EVERY_MS } from '../../site/js/ui/fresh.js';

const html = b => `<!doctype html><meta name="perch-build" content="${b}">`;
function setUp(over = {}) {
  const kept = new Map(), s = { t: 0, there: 'aaaa', idle: true, loads: 0, asked: 0 };
  const store = { getItem: k => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v) };
  const f = new Fresh({ build: 'aaaa', store, now: () => s.t, idle: () => s.idle, screen: () => 'backup', reload: () => { s.loads++; },
    page: async () => { s.asked++; if (s.there instanceof Error) throw s.there; return html(s.there); }, ...over });
  return { f, s, store };
}

test('a newer version is taken up once the last look is old enough, on the same screen', async () => {
  const { f, s, store } = setUp();
  s.there = 'bbbb';
  assert.equal(await f.look(), false, 'just loaded');
  assert.equal(s.asked, 0);
  s.t = LOOK_EVERY_MS;
  assert.equal(await f.look(), true);
  assert.equal(s.loads, 1);
  assert.equal(reopened(store), 'backup');
  assert.equal(reopened(store), null, 'once');
});

test('the same version, no answer, or a page without a stamp: nothing happens, and it is asked seldom', async () => {
  const { f, s } = setUp();
  s.t = LOOK_EVERY_MS;
  await f.look();
  await f.look();
  assert.equal(s.asked, 1);
  s.t *= 2; s.there = new Error('offline');
  assert.equal(await f.look(), false);
  s.t *= 2; s.there = '';
  assert.equal(await f.look(), false);
  assert.equal(s.loads, 0);
  assert.equal(buildOf('<p>a sign-in page of the Wi-Fi</p>'), null);
});

test('not while something is going on, before the answer or by the time it comes', async () => {
  const { f, s } = setUp();
  s.there = 'bbbb'; s.t = LOOK_EVERY_MS; s.idle = false;
  assert.equal(await f.look(), false);
  assert.equal(s.asked, 0);
  s.idle = true;
  const looking = f.look();
  s.idle = false; // someone started typing
  assert.equal(await looking, false);
  assert.equal(s.loads, 0);
});

test('a website that says a new version and serves the old one loads the page again once only', async () => {
  const { f, s, store } = setUp();
  s.there = 'bbbb'; s.t = LOOK_EVERY_MS;
  await f.look();
  const again = new Fresh({ build: 'aaaa', store, now: () => s.t, idle: () => true, screen: () => 'home', reload: () => { s.loads++; }, page: async () => html('bbbb') });
  s.t *= 3;
  assert.equal(await again.look(), false);
  assert.equal(s.loads, 1);
});

test('nowhere to remember it (some frames): never', async () => {
  const { f, s } = setUp({ store: null });
  s.there = 'bbbb'; s.t = LOOK_EVERY_MS;
  assert.equal(await f.look(), false);
});

test('a part of the page that does not load is asked for again, for about five seconds', async () => {
  const waited = [], wait = async ms => { waited.push(ms); };
  let n = 0;
  assert.equal(await keepTrying(async () => { if (++n < 3) throw new Error('dropped'); return 'viewer'; }, { wait }), 'viewer');
  assert.equal(n, 3);
  assert.equal(waited.length, 2);
  n = 0; waited.length = 0;
  await assert.rejects(keepTrying(async () => { n++; throw new Error('no network'); }, { wait }), /no network/);
  assert.equal(n, 5);
  assert.ok(waited.reduce((a, b) => a + b) > 4000);
});

test('a page that cannot get one of its files any more loads itself again: when idle, when the website answers, three times a minute', async () => {
  const { f, s, store } = setUp();
  s.idle = false;
  assert.equal(await f.again(), false, 'not under a sign-in');
  s.idle = true; s.there = new Error('offline');
  assert.equal(await f.again(), false, 'not without a network: the browser\u2019s own error page would take its place');
  s.there = 'aaaa';
  for (let i = 1; i <= 3; i++) {
    assert.equal(await f.again(), true);
    assert.equal(s.loads, i);
    assert.equal(reopened(store), 'backup', 'the same screen again');
  }
  assert.equal(await f.again(), false, 'and then no more');
  s.t += 61_000;
  assert.equal(await f.again(), true, 'until a minute later');
});
