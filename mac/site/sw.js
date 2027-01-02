// The service worker: lets Perch be added to a phone's home screen and opened like an app (js/platform.js registers
// it), answers a page that can't be loaded at all with a short note instead of the browser's own error page, and
// keeps a copy of the connect pages' files. Written by core/preload.mjs from core/sw.template.js: edit that, not
// mac/site/sw.js. One worker for both websites: Roost's pages (windows/) register this one.
//
// The copy is never ahead of or behind the website, so an update is never held back. Each connect page is still
// fetched from the website on every visit, and says which version of its files it needs (<meta name="perch-build">,
// a hash of them all). Only when that is the version this worker was written for do that page's files come from the
// copy; otherwise everything comes from the website as before (and the browser fetches the new worker meanwhile). A
// file goes into the copy only if its hash is the one listed here.
//
// Without it, a repeat visit asked the website about each of the page's ~46 files before showing anything: 440 ms at
// a 150 ms round trip on a relay's site (which says to check every time), and the same on GitHub Pages once its
// 10-minute cache has run out, which for a page opened now and then it nearly always has (December 2026).
const PAGES = {
  'connect.html': {
    'version': '35ddd7a0b61831c9',
    'files': {
      'img/icon.svg': '14b1bcdbe68fe0be',
      'app.webmanifest': '5d92efbadc48abbe',
      'img/touch-v5-180.png': 'd6e92dc6aa807cfd',
      'img/touch-v5-167.png': '5efb8ebe8d47e1ff',
      'img/touch-v5-152.png': '217991f253ad4310',
      'img/touch-v5-120.png': '90b5318f37b8dae4',
      'js/connect.js': 'e2f485bdc26556f6',
      'js/ui/app.js': 'c2964abe0a81fb6a',
      'js/ui/env.js': '37da3d0532bac448',
      'js/ui/macs.js': '5ff595a68454730b',
      'js/ui/prefs.js': '1ff8c1a942cb4f1a',
      'js/ui/device.js': 'a12f18f9118a8f74',
      'js/ui/pairlink.js': '088cb3159ff28633',
      'js/ui/connection.js': '426975bb58d8bfd7',
      'js/ui/nearby.js': '5fe2dd63d3a473e1',
      'js/ui/signin.js': 'df6ec0fa0d182fa2',
      'js/ui/screens.js': '72df2b93f63866f8',
      'js/ui/passkey.js': 'fbf39933a3de959e',
      'js/ui/quick.js': '7c0c3918fa07a9b5',
      'js/ui/messages.js': 'a523f3cba7b415d7',
      'js/ui/icons.js': '3089f707a6cb8fa8',
      'js/blank.js': '5e5a8efe7b050cea',
      'js/shared/bytes.js': 'f0ce629981fbdbde',
      'js/shared/rendezvous.js': 'a711d73401cbb74a',
      'js/shared/wsrelay.js': '4b5a60bcc0971cab',
      'js/ui/fresh.js': '1d6c446e5cf64482',
      'js/ui/warm.js': '1221a28bc4400d9c',
      'js/ui/decoderwarm.js': '93b6ee5c2433ad72',
      'js/shared/cipher.js': 'fd8d8723d7950af1',
      'js/shared/proto.js': 'ab48d9418b706c62',
      'js/shared/renew.js': 'c08a8427edbc352e',
      'js/shared/relay.js': '96664e385e30aa91',
      'js/ui/relaymedia.js': 'e6c129ca6bf53220',
      'js/ui/rtcwarm.js': '7d61b63a93dfc8bc',
      'js/ui/deadpath.js': '4c45fba4c540aab6',
      'js/shared/route.js': 'c3be82b2747bf4e7',
      'js/shared/bind.js': '3fa2012930058b3f',
      'js/viewer/lastview.js': '8e694147068ee159',
      'js/shared/mqtt.js': 'eecdad36c0a7aa79',
      'js/shared/crypto.js': 'bdd38da62623e647',
      'js/shared/product.js': '31d36a0ec00a5e2d',
      'js/viewer/coords.js': 'ad41b64a2f67e619',
      'js/viewer/touchpad.js': 'c593b43db223220a',
      'css/perch.css': '81c355e7df336556',
      'css/connect.css': '06a1e444d3e4eb7e',
      'css/platform.css': 'a81024046cd583f3',
      'css/gamepad.css': '4c0570b5842be13c',
      'js/platform.js': 'c97f57c3ca7f4796',
      'js/viewer/viewer.js': 'ae057a39cc8988a8',
      'js/viewer/pointer.js': '1c0e41c53401c8d1',
      'js/viewer/keyboard.js': 'e68f5a170107e57a',
      'js/viewer/banners.js': '42f614e439e7d757',
      'js/viewer/actions.js': '0c61287ec64bbae3',
      'js/viewer/gamepad-ui.js': 'e6da22b5439d632f',
      'js/viewer/ring.js': '2e71ee9e1f01869b',
      'js/viewer/ring-editor.js': '0fabc4bf5c444c32',
      'js/viewer/bindings.js': '70146d10247752f6',
      'js/viewer/bar.js': '04e998ba4299c21e',
      'js/viewer/controls-editor.js': '5c00b011b1f8d0de',
      'js/viewer/help-ui.js': '30609b4e2df30bb3',
      'js/viewer/stats.js': '6c4931ee0ddb021a',
      'js/viewer/ownpointer.js': 'fd859c765ed1429a',
      'js/viewer/away.js': '8d2c131cfe335a47',
      'js/viewer/stall.js': '0b1b28b37f90b9f3',
      'js/viewer/displays.js': '0c81eed60cfe0cf3',
      'js/shared/clipup.js': 'fad0171230a15fd2',
      'js/viewer/keys.js': 'e2f982eb81f98841',
      'js/viewer/shortcuts.js': '923f8413f0b06210',
      'js/viewer/wheel.js': 'f07de8581b23a5d1',
      'js/viewer/touch.js': '3bf801b1ce4035d7',
      'js/viewer/clicks.js': 'fd48e60b52579f9b',
      'js/viewer/gamepad.js': '6c68d5a10df731e2',
      'js/viewer/help.js': '83100e4e87273a0a',
      'app.html': '5e7d56332110bdca'
    }
  },
  'windows/connect.html': {
    'version': '3de817b9f89fb9a6',
    'files': {
      'windows/img/icon.svg': '4b5e1119b2797e1a',
      'windows/app.webmanifest': '8d76459d144faf50',
      'windows/img/apple-touch-icon.png': '0b462695cbc92f58',
      'windows/js/connect.js': '2517c529398aedbf',
      'windows/js/ui/app.js': '6bf693d1acfff507',
      'windows/js/ui/env.js': 'e7a45207aba6d25e',
      'windows/js/ui/macs.js': '3ab1ed88509ae0f0',
      'windows/js/ui/prefs.js': '747ceada83286471',
      'windows/js/ui/device.js': 'a12f18f9118a8f74',
      'windows/js/ui/pairlink.js': '3e8827b03eb58e51',
      'windows/js/ui/connection.js': '4103ac745ec18be6',
      'windows/js/ui/nearby.js': '5fe2dd63d3a473e1',
      'windows/js/ui/signin.js': '43dc08de9c4738c5',
      'windows/js/ui/screens.js': 'a9d5043b1d9b393c',
      'windows/js/ui/passkey.js': '3686256740c84503',
      'windows/js/ui/quick.js': 'f3b3088c8bcfca8f',
      'windows/js/ui/messages.js': '080148d261dc8119',
      'windows/js/ui/icons.js': '0852ca49bc4184da',
      'windows/js/blank.js': 'd3315722cb82dee3',
      'windows/js/shared/bytes.js': 'f0ce629981fbdbde',
      'windows/js/shared/rendezvous.js': 'a711d73401cbb74a',
      'windows/js/shared/wsrelay.js': '4b5a60bcc0971cab',
      'windows/js/ui/fresh.js': '1d6c446e5cf64482',
      'windows/js/ui/warm.js': '1221a28bc4400d9c',
      'windows/js/ui/decoderwarm.js': '93b6ee5c2433ad72',
      'windows/js/shared/ember.js': 'c90f2286f3e05cfe',
      'windows/js/shared/proto.js': 'ab48d9418b706c62',
      'windows/js/viewer/dock.js': '9231e381e3eb153c',
      'windows/js/shared/renew.js': 'c08a8427edbc352e',
      'windows/js/shared/relay.js': '96664e385e30aa91',
      'windows/js/ui/relaymedia.js': '1b95316f0c8d15e5',
      'windows/js/ui/rtcwarm.js': '7d61b63a93dfc8bc',
      'windows/js/ui/deadpath.js': '4c45fba4c540aab6',
      'windows/js/shared/route.js': 'c3be82b2747bf4e7',
      'windows/js/shared/bind.js': '3fa2012930058b3f',
      'windows/js/viewer/lastview.js': '8e694147068ee159',
      'windows/js/shared/mqtt.js': 'eecdad36c0a7aa79',
      'windows/js/shared/crypto.js': 'bdd38da62623e647',
      'windows/js/shared/product.js': '32dbef616aaf25a2',
      'windows/js/viewer/coords.js': '8646f841a78e722b',
      'windows/js/viewer/touchpad.js': 'c593b43db223220a',
      'windows/css/roost.css': '09d71d1cef2a334a',
      'windows/css/connect.css': '81fd6054fa56d642',
      'windows/css/viewer.css': '4ffb197a0cccc5c6',
      'windows/css/platform.css': 'a81024046cd583f3',
      'windows/js/platform.js': 'c97f57c3ca7f4796',
      'windows/js/viewer/viewer.js': '17be0c938593452c',
      'windows/js/viewer/pointer.js': 'bff2c36803f4854c',
      'windows/js/viewer/keyboard.js': 'd170e27fb8d7548c',
      'windows/js/viewer/banners.js': 'df730be026f13468',
      'windows/js/viewer/palette.js': 'd9cf1982da2bfa6b',
      'windows/js/viewer/stats.js': 'a4af8e307f1ef1ac',
      'windows/js/viewer/ownpointer.js': 'fd859c765ed1429a',
      'windows/js/viewer/away.js': '8d2c131cfe335a47',
      'windows/js/viewer/stall.js': '0b1b28b37f90b9f3',
      'windows/js/viewer/displays.js': 'd6b25e22b768cd8b',
      'windows/js/shared/clipup.js': 'fad0171230a15fd2',
      'windows/js/viewer/keys.js': '7e5d34793d6207d3',
      'windows/js/viewer/shortcuts.js': 'cc7651ed61986c91',
      'windows/js/viewer/wheel.js': '88df93ff33de3a40',
      'windows/js/viewer/touch.js': '590ab05a2f7f9c92',
      'windows/js/viewer/clicks.js': '3b221945700ec628'
    }
  }
};

const OFFLINE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Perch: offline</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif;
background:#0d1015;color:#e8ebf0;text-align:center;padding:24px;box-sizing:border-box}a{color:#2dd4bf}</style></head>
<body><main><h1>You're offline</h1><p>Perch needs the internet to reach your computer.</p>
<p><a href="" onclick="location.reload(); return false">Try again</a></p></main></body></html>`;

const base = new URL('./', self.location.href);
const relative = url => (url.pathname.startsWith(base.pathname) ? url.pathname.slice(base.pathname.length) : null);
// A Worker relay's site serves connect.html at /connect (and Roost's at /windows/connect).
const pageOf = path => (path === null ? null : PAGES[path] ? path : PAGES[`${path}.html`] ? `${path}.html` : null);
const cacheName = page => `copy-${page}-${PAGES[page].version}`;
const QUIET_MS = 1500;
let asked = 0; // when a page last asked for something
const viewing = new Map(); // client id -> the page whose copy its files come from
const other = new Set();   // client ids of pages of another version than this worker's

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil((async () => {
  const keep = new Set(Object.keys(PAGES).map(cacheName));
  for (const k of await caches.keys()) if (k.startsWith('copy-') && !keep.has(k)) await caches.delete(k);
  await self.clients.claim();
  // A connect page open right now came from the website: copy its files meanwhile (mostly from the HTTP cache it has
  // just filled), so that the very next visit is quick, not only the one after. Not waited for.
  for (const c of await self.clients.matchAll({ type: 'window' })) {
    const page = pageOf(relative(new URL(c.url)));
    if (!page) continue;
    if (!viewing.has(c.id)) other.add(c.id); // (of which version isn't known here)
    fill(page).catch(() => {});
  }
})()));

self.addEventListener('fetch', e => {
  asked = Date.now();
  const req = e.request;
  if (req.mode === 'navigate') return e.respondWith(navigate(e));
  if (req.method !== 'GET') return;
  const page = viewing.get(e.clientId);
  const url = new URL(req.url);
  // Just after a new version: each file checked with the website. GitHub Pages lets a browser keep them for ten minutes, and a new page
  // with an old file among its own didn't start at all.
  if (!page && other.has(e.clientId) && url.origin === self.location.origin) return e.respondWith(fetch(checked(req)));
  if (!page) return;
  const path = url.origin === self.location.origin ? relative(url) : null;
  const hash = path !== null && Object.hasOwn(PAGES[page].files, path) ? PAGES[page].files[path] : null;
  if (hash) e.respondWith(fromCopy(e, page, path, hash));
});

// The same request, asking the website whether the browser's own copy still holds.
function checked(req) { try { return new Request(req, { cache: 'no-cache' }); } catch { return req; } }

async function navigate(e) {
  let res;
  const path = relative(new URL(e.request.url));
  // The home-screen app's first page only sends on to a connect page: from the copy, or it cost a round trip before that one.
  if (path === 'app.html' && PAGES['connect.html']) {
    const hit = await caches.open(cacheName('connect.html')).then(c => c.match(new URL(path, base))).catch(() => null);
    if (hit) return hit;
  }
  const page = pageOf(path);
  // (No network just now, as on a phone that has just woken: the browser's own copy, if it still has one, rather than the note below.)
  try { res = await (page ? fetch(checked(e.request)).catch(() => fetch(e.request)) : fetch(e.request)); } catch {
    return new Response(OFFLINE, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }
  if (page && res.ok && e.resultingClientId) {
    const build = /<meta name="perch-build" content="([0-9a-f]+)">/.exec(await res.clone().text())?.[1];
    if (build === PAGES[page].version) viewing.set(e.resultingClientId, page);
    // A newer website than this worker: fetch the new worker (the browser's own check came a visit later).
    else if (build) { other.add(e.resultingClientId); e.waitUntil(updateOnceQuiet()); }
    // (Tabs long gone are forgotten by number, not looked up: asking about the tab being navigated away from waited
    // for that navigation, which waited for this.)
    for (const known of [viewing, other]) if (known.size > 50) known.delete(known.keys().next().value);
  }
  return res;
}

// Once the page has asked for nothing for a moment, that is. A new worker that took over while the page was still loading left
// Chrome with requests it gave to neither: all the page asked for next, and the next visit, hung for over 45 s, after about
// one new version in five (tests/site/sw.browser.test.mjs, December 2026).
async function updateOnceQuiet() {
  for (const from = Date.now(); Date.now() - Math.max(asked, from) < QUIET_MS && Date.now() - from < 20000;) await new Promise(r => setTimeout(r, 250));
  await self.registration.update().catch(() => {});
}

async function fromCopy(e, page, path, hash) {
  const cache = await caches.open(cacheName(page));
  const url = new URL(path, base);
  const hit = await cache.match(url);
  if (hit) return hit;
  // Not in the copy yet: from the website, checked for changes (not an HTTP cache that may hold another version's),
  // and kept if it is this version's.
  const res = await fetch(url, { cache: 'no-cache' });
  if (res.ok && !res.redirected) e.waitUntil(keep(cache, url, res.clone(), hash).catch(() => {}));
  return res;
}

async function fill(page) {
  const cache = await caches.open(cacheName(page));
  await Promise.all(Object.entries(PAGES[page].files).map(async ([path, hash]) => {
    const url = new URL(path, base);
    if (await cache.match(url)) return;
    const res = await fetch(url).catch(() => null);
    if (res?.ok && !res.redirected) await keep(cache, url, res, hash);
  }));
}

// Into the copy only if it is the file this version lists: anything else (an older one from an HTTP cache, a newer
// one from the website) is left out.
async function keep(cache, url, res, hash) {
  const bytes = await res.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const got = [...digest.slice(0, 8)].map(b => b.toString(16).padStart(2, '0')).join('');
  if (got !== hash) return;
  const type = res.headers.get('Content-Type');
  await cache.put(url, new Response(bytes, { status: 200, headers: type ? { 'Content-Type': type } : {} }));
}
