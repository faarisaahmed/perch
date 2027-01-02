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
const PAGES = __PAGES__;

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
