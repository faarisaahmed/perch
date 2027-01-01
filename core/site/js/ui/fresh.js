// A page left open keeps the version it was loaded with, and signing in again from it uses that: fixes to the site didn't
// reach a tab open for days until someone happened to reload it. So on the sign-in screens, when the last look is
// LOOK_EVERY_MS old, the page asks its own website which version is there now (<meta name="perch-build">, core/preload.mjs)
// and loads itself again if it is another, as long as nobody has typed anything and nothing is connecting. Once for each version:
// a website that says one thing and serves another mustn't keep a page reloading.
export const LOOK_EVERY_MS = 10 * 60 * 1000;
const KEY = 'perch.fresh.v1'; // {build, screen, again}, for this tab
const AGAIN_MS = 60_000, AGAIN_MOST = 3; // (js/connect.js counts its own)

export const buildOf = html => /<meta name="perch-build" content="([0-9a-f]+)">/.exec(html)?.[1] ?? null;

function tabStorage() {
  try { return globalThis.sessionStorage ?? null; } catch { return null; }
}
function read(store) {
  try { return JSON.parse(store.getItem(KEY)) ?? {}; } catch { return {}; }
}

export class Fresh {
  // idle(): nothing typed, nothing going on; screen(): which screen is up, to show again (reopened, below).
  constructor({ build, idle, screen, everyMs = LOOK_EVERY_MS, store = tabStorage(), reload = () => location.reload(), now = () => Date.now(),
    page = () => fetch(location.pathname + location.search, { cache: 'no-cache', signal: AbortSignal.timeout(4000) }).then(r => (r.ok ? r.text() : '')) }) {
    Object.assign(this, { build, idle, screen, everyMs, store, reload, now, page });
    this.at = now(); // just loaded
  }

  async look() {
    if (!this.build || !this.store || this.now() - this.at < this.everyMs || !this.idle()) return false;
    this.at = this.now();
    let there = null;
    try { there = buildOf(await this.page()); } catch { /* offline: next time */ }
    if (!there || there === this.build || read(this.store).build === there || !this.idle()) return false;
    try { this.store.setItem(KEY, JSON.stringify({ build: there, screen: this.screen() })); } catch { return false; }
    this.reload();
    return true;
  }

  // For a page that can't get one of its own files any more: WebKit remembers a file that didn't load, when another asks for it or it was
  // preloaded, for as long as the page is open (January 2027). Loaded again, then, if nothing is going on and the website answers.
  async again() {
    if (!this.store || !this.idle()) return false;
    const kept = read(this.store), now = this.now(), n = now - (kept.again?.at ?? -Infinity) < AGAIN_MS ? kept.again.n : 0;
    if (n >= AGAIN_MOST) return false;
    let there = '';
    try { there = await this.page(); } catch { /* offline */ }
    if (!there || !this.idle()) return false;
    try { this.store.setItem(KEY, JSON.stringify({ ...kept, screen: this.screen(), again: { at: now, n: n + 1 } })); } catch { return false; }
    this.reload();
    return true;
  }
}

// The screen a page that has just loaded itself again was showing, once; null otherwise.
export function reopened(store = tabStorage()) {
  if (!store) return null;
  const { screen, ...rest } = read(store);
  if (!screen) return null;
  try { store.setItem(KEY, JSON.stringify(rest)); } catch { return null; }
  return screen;
}

// A part of the page fetched later (`load`, an import): a connection that drops it once mustn't end a sign-in that otherwise works.
// Chrome asks again when told to; WebKit does for the file itself, not for one that it imports: Fresh.again.
export async function keepTrying(load, { waits = [300, 700, 1500, 3000], wait = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  for (const ms of waits) {
    try { return await load(); } catch { await wait(ms); }
  }
  return load();
}
