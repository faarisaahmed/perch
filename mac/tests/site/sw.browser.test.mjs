// The service worker's copy of the connect page's files (site/sw.js, written by core/preload.mjs): later visits take
// them from the copy, and a new version of the website is used at once, never held back by the copy. On a copy of
// the website that this test changes as a release would. Headless Chrome; ?sw=1 because this is http://127.0.0.1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startStack, openPage, sleep } from './lib/browser.mjs';
import { SITE } from './lib/server.mjs';
import { build, withStamp, serviceWorker } from '../../../core/preload.mjs';

const site = mkdtempSync(path.join(tmpdir(), 'perch-sw-site-'));
cpSync(SITE, site, { recursive: true });
let stack;
test.before(async () => { stack = await startStack({ site }); });
test.after(async () => { await stack?.close(); rmSync(site, { recursive: true, force: true }); });

// This computer's own message service: the public ones may refuse a connection, and tests have no business there.
const local = () => `&brokers=${encodeURIComponent(stack.broker.url)}`;

const HOME = `(() => { const h = document.getElementById('s-home'); return !!h && !h.hidden && !!document.querySelector('#s-home button'); })()`;

// Opens the connect page; resolves to the website requests it made (not counting those the copy answered).
async function visit(page) {
  const from = stack.server.requests.length;
  await page.goto(`${stack.base}connect.html?sw=1${local()}`);
  await page.waitFor(HOME, { what: 'the home screen' });
  await sleep(1500); // the worker settles: a new one installs, fills its copy
  return stack.server.requests.slice(from).filter(r => r.startsWith('GET '));
}

// Resolves to true once the worker's copy of this version is whole.
const copyOf = (page, b) => page.waitFor(`caches.keys().then(async ks => {
    const k = ks.find(k => k.endsWith('-${b.version}'));
    return !!k && (await (await caches.open(k)).keys()).length >= ${Object.keys(b.files).length - 1};
  })`, { timeoutMs: 20000, what: 'the version copied' }).catch(() => false);

test('later visits come from the copy; a new version of the website is used at once, then copied', async () => {
  const page = await openPage(stack, 'about:blank', { name: 'sw' });
  const first = await visit(page);
  assert.ok(first.some(r => r.endsWith('/js/ui/app.js')), 'the first visit fetches the files');
  assert.equal(await page.eval(`String(!!navigator.serviceWorker.controller)`), 'true', 'the worker took over');

  // (However long that takes on a busy computer.)
  assert.ok(await copyOf(page, build(site)), 'the version is copied');

  const again = await visit(page);
  assert.ok(again.includes('GET /connect.html'), 'the page itself still comes from the website');
  const scripts = again.filter(r => r.endsWith('.js') && !r.endsWith('/sw.js'));
  assert.deepEqual(scripts, [], 'its scripts come from the copy');

  // A new version: one module changes, and the page's stamp and the worker with it (node core/preload.mjs).
  appendFileSync(path.join(site, 'js/ui/messages.js'), '\nexport const RELEASED = 2;\n');
  const b = build(site);
  writeFileSync(path.join(site, 'connect.html'), withStamp(readFileSync(path.join(site, 'connect.html'), 'utf8'), b.version));
  writeFileSync(path.join(site, 'sw.js'), serviceWorker({ mac: b }));
  const update = await visit(page);
  assert.ok(update.includes('GET /js/ui/messages.js'), 'the changed module comes from the website at once');
  assert.ok(update.includes('GET /js/ui/app.js'), 'and so does the rest: never a mix of versions');
  assert.equal(await page.eval(`import('./js/ui/messages.js').then(m => String(m.RELEASED))`), '2', 'the new version runs');

  // Meanwhile the new worker came (asked for by the old one when it saw the new page), and copied the new version.
  const copied = await copyOf(page, b);
  assert.ok(copied, 'the new version is copied without waiting for another visit');
  const after = await visit(page);
  assert.deepEqual(after.filter(r => r.endsWith('.js') && !r.endsWith('/sw.js')), [], 'then the new version comes from the copy');
  assert.equal(await page.eval(`import('./js/ui/messages.js').then(m => String(m.RELEASED))`), '2');
  assert.deepEqual(page.problems(), []);
});

// GitHub Pages: a browser may keep each file for ten minutes, counted from when its CDN fetched it. Here the page and app.js have just
// run out and the rest hasn't.
test('minutes after a visit, a new version starts whole, though the browser may still keep old files of it', async () => {
  const page = await openPage(stack, 'about:blank', { name: 'sw-aged' });
  stack.server.how.cached = p => (p === '/connect.html' || p === '/js/ui/app.js' ? 599 : 1);
  try {
    await page.eval(`caches.keys().then(ks => Promise.all(ks.map(k => caches.delete(k))))`).catch(() => {});
    await visit(page);
    appendFileSync(path.join(site, 'js/ui/messages.js'), '\nexport const ALSO = 3;\n');
    const app = path.join(site, 'js/ui/app.js'), was = readFileSync(app, 'utf8');
    assert.equal(was.split('import { failureMessage, ').length, 2);
    writeFileSync(app, was.replace('import { failureMessage, ', 'import { ALSO, failureMessage, '));
    const b = build(site);
    writeFileSync(path.join(site, 'connect.html'), withStamp(readFileSync(path.join(site, 'connect.html'), 'utf8'), b.version));
    writeFileSync(path.join(site, 'sw.js'), serviceWorker({ mac: b }));
    await sleep(1200); // (the two have run out)
    await visit(page);
    assert.equal(await page.eval(`import('./js/ui/messages.js').then(m => String(m.ALSO))`), '3');
    assert.deepEqual(page.problems(), []);
  } finally { stack.server.how.cached = null; }
});

test('the home-screen app starts at the connect page without asking the website for its first page; offline, "Try again" keeps the link', async () => {
  const page = await openPage(stack, 'about:blank', { name: 'sw-home' });
  await visit(page);
  assert.ok(await copyOf(page, build(site)));
  await page.eval(`localStorage.setItem('perch.platform.v1', 'mac')`);
  const from = stack.server.requests.length;
  await page.goto(`${stack.base}app.html`);
  await page.waitFor(`location.pathname.endsWith('/connect.html')`, { what: 'the connect page' });
  const asked = stack.server.requests.slice(from);
  assert.deepEqual(asked.filter(r => /app\.html|\/js\/app\.js/.test(r)), []);
  stack.server.how.down = true;
  try {
    await page.goto('about:blank');
    await page.goto(`${stack.base}connect.html?sw=1${local()}#kept=1`);
    await page.waitFor(`document.title.includes('offline')`, { what: 'the offline note' });
  } finally { stack.server.how.down = false; }
  await page.eval(`document.querySelector('a').click()`);
  await page.waitFor(`!document.title.includes('offline') && !!document.getElementById('s-home')`, { what: 'the page again' });
  assert.equal(await page.eval(`performance.getEntriesByType('navigation')[0].name.split('#')[1]`), 'kept=1');
  // A copy the browser may still keep opens without a network, as on a phone that has just woken.
  stack.server.how.cached = () => 1;
  try {
    await visit(page);
    stack.server.how.down = true;
    await page.goto('about:blank');
    await page.goto(`${stack.base}connect.html?sw=1${local()}`);
    await page.waitFor(HOME, { what: 'the home screen, without a network' });
  } finally { stack.server.how.down = false; stack.server.how.cached = null; }
});

// A tab left open on the sign-in screens while the website changes (js/ui/fresh.js); ?fresh=0: at every look.
test('a page left open on a sign-in screen takes up a new version, on the same screen, but not under a half-typed password', async () => {
  const page = await openPage(stack, null, { name: 'fresh' });
  await page.goto(`${stack.base}connect.html?test=1&sw=1&fresh=1${local()}`);
  await page.waitFor(HOME, { what: 'the home screen' });
  await page.click('#btnBackup');
  await page.waitScreen('backup');
  await page.eval(`window.__old = 1`);
  const release = n => {
    appendFileSync(path.join(site, 'js/ui/messages.js'), `\nexport const LATER${n} = ${n};\n`);
    const b = build(site);
    writeFileSync(path.join(site, 'connect.html'), withStamp(readFileSync(path.join(site, 'connect.html'), 'utf8'), b.version));
    writeFileSync(path.join(site, 'sw.js'), serviceWorker({ mac: b }));
    return b.version;
  };
  const seen = () => page.eval(`document.dispatchEvent(new Event('visibilitychange'))`);
  const v = release(1);
  await page.click('#password');
  await page.type('half');
  await seen();
  await sleep(700);
  assert.equal(await page.eval(`String(window.__old)`), '1', 'left alone while a password is being typed');
  await page.eval(`document.getElementById('password').value = ''`);
  await seen();
  await page.waitFor(`window.__old === undefined && document.querySelector('meta[name="perch-build"]').content === '${v}' && !!window.__perch`, { what: 'the new version' });
  await page.waitScreen('backup');
  assert.equal(await page.eval(`import('./js/ui/messages.js').then(m => String(m.LATER1))`), '1');
  // Nothing newer: it stays.
  await page.eval(`window.__old = 2`);
  await seen();
  await sleep(700);
  assert.equal(await page.eval(`String(window.__old)`), '2');
  assert.deepEqual(page.problems(), []);
});
