// The connect page: home screen, the ways in (a known PC, passkey discovery, backup, pairing link, guest link), and
// handing a signed-in connection to the viewer. Loaded by js/connect.js only after its frame check passed.
import { pageEnv } from './env.js';
import { MacStore, lastUsedText } from './macs.js';
import { Prefs } from './prefs.js';
import { deviceLabel, isAppleDevice, isTouchFirst, passkeyFriendly, platformAuthenticatorAvailable } from './device.js';
import { parsePairHash, parseGuestHash, parseUserHandle, parseHints } from './pairlink.js';
import { Connection, RoostError } from './connection.js';
import { publicAddress } from './nearby.js';
import { signIn, loadOpaque, backupEarly } from './signin.js';
import { Screens } from './screens.js';
import { getAssertion, webauthnAvailable, webauthnErrorKind } from './passkey.js';
import { prepareQuick, quickRequest } from './quick.js';
import { failureMessage, messageFor, updatingMessage } from './messages.js';
import { fillIcons, icon } from './icons.js';
import { openInBlankTab } from '../blank.js';
import { toB64url, fromB64url, randomBytes } from '../shared/bytes.js';
import { normalizeMacName, isMacName } from '../shared/rendezvous.js';
import { relayBase, relayBroker } from '../shared/wsrelay.js';
import { Fresh, keepTrying, reopened } from './fresh.js';
import { WarmRendezvous } from './warm.js';
import { Rendezvous } from '../shared/rendezvous.js';
import { warmDecoder } from './decoderwarm.js';
import { startEmbers } from '../shared/ember.js';

// A network found blocking direct connections is remembered this long (connection.js NO_PUBLIC_ADDRESS_AGAIN_MS).
const NET_BLOCKED_MS = 7 * 24 * 3600 * 1000;
// A direct attempt that heard nothing back is remembered this long (connection.js deadBefore): a phone away from home
// is often on the same network for the evening.
const DIRECT_DEAD_MS = 24 * 3600 * 1000;

const loadViewer = waits => keepTrying(() => import('../viewer/viewer.js'), { waits });

// The viewer didn't load with the page: asked for until it does, or the page is loaded again (ui/fresh.js again()).
async function getViewer(app) {
  for (;;) {
    await new Promise(r => setTimeout(r, 1000));
    try { app.viewerCode = Promise.resolve(await loadViewer([])); return; } catch { if (await app.fresh.again()) return; }
  }
}

const $ = id => document.getElementById(id);

export function start() {
  // The embers behind the sign-in screens, calm behind their text, and off while the viewer shows the PC's screen
  // (there they would only cost the device's power).
  startEmbers(document.getElementById('embers'), {
    calm: () => document.querySelector('#main > .screen:not([hidden]) .panel, #main > .panel:not([hidden]), .home-head'),
    paused: () => document.body.classList.contains('viewing'),
  });
  const env = pageEnv();
  const ua = navigator.userAgent;
  const touchOpts = { maxTouchPoints: navigator.maxTouchPoints || 0, coarsePointer: matchMedia('(pointer: coarse)').matches };
  const app = {
    env,
    apple: isAppleDevice(ua, touchOpts),
    touchFirst: isTouchFirst(ua, touchOpts),
    label: deviceLabel(ua, touchOpts),
    macs: new MacStore(),
    ui: new Screens(document),
    conn: null,
    viewer: null,
    log: env.test || env.demo ? (...a) => console.debug('[roost]', ...a) : () => {},
  };
  app.prefs = new Prefs({ apple: app.apple });
  // Passkey or backup sign-in, by device. Tests on this computer can say which (?device=chromebook|passkey).
  const forced = env.test ? env.params.get('device') : null;
  app.passkeyFriendly = forced === 'chromebook' ? Promise.resolve(false) : forced === 'passkey' ? Promise.resolve(true)
    : platformAuthenticatorAvailable().then(platformAuthenticator => passkeyFriendly(ua, { platformAuthenticator }));
  // Asked once, straight away: is this copy of the site served by a PC owner's own relay (core/relay/)?
  app.ownBroker = ownRelayBroker(env);
  app.warm = new WarmRendezvous({ log: app.log });
  // A newer version of the site, taken up by a page left open (ui/fresh.js).
  app.fresh = new Fresh({
    build: document.querySelector('meta[name="perch-build"]')?.content, screen: () => app.ui.current,
    ...(env.test && env.params.get('fresh') ? { everyMs: Number(env.params.get('fresh')) } : {}),
    idle: () => !env.demo && !app.conn && !app.viewer && !app.run && !app.asking && ['home', 'backup'].includes(app.ui.current) && !$('password').value
      && $('macName').value === (app.ui.current === 'backup' ? app.prefs.get('backupName') ?? '' : $('macName').value)
      && !$('backupError').textContent && !$('homeStatus').textContent
      // (A relay only the address named, which went with it, and this browser hasn't kept: a new load wouldn't have it.)
      && !(app.hints?.relay && app.hints.relay !== app.prefs.get('backupRelay')?.relay),
  });
  document.addEventListener('visibilitychange', () => app.fresh.look());
  // The picture's decoder, started now so the first picture doesn't wait for it (ui/decoderwarm.js).
  if (!env.demo) setTimeout(() => warmDecoder(), 0);
  // The viewer (a third of the page's scripts) is only needed once signed in: fetched now, after the first screen is
  // up, rather than before it. On a phone's slow first visit that was 0.4-0.5 s of the first screen's 2 s
  // (tests/e2e/pageload.bench.mjs, 300 ms latency at 1.5 Mbit/s, December 2026); signing in takes longer than this.
  app.viewerCode = loadViewer([300, 700]);
  app.viewerCode.catch(() => getViewer(app));
  // Tests and the demo look inside through this; the real site never sets it.
  if (env.test || env.demo) window.__roost = app;

  fillIcons(document);
  wireHome(app);
  app.ui.onCancel = () => cancel(app);
  addEventListener('pagehide', () => { app.conn?.close({ bye: true }); app.warm.close(); });
  // Swiped back and forward again, the browser can bring this page back as it was: with its connection closed (above), so a last
  // picture that answers nothing.
  addEventListener('pageshow', e => {
    if (!e.persisted) return;
    if (app.viewer || app.conn || app.run) location.reload(); else warmUp(app);
  });

  // A pairing link carries secrets in the address: take it out of the address bar (and history) straight away.
  const pair = parsePairHash(location.hash);
  const guest = parseGuestHash(location.hash);
  // A launcher made in Setup (or a pairing link) can also say the computer's name and its relay: kept for this page,
  // since a launcher's frame may keep nothing between visits (pairlink.js parseHints).
  app.hints = parseHints(location.hash, url => relayBase(url, { allowLocal: env.allowLocalRelay }) === url);
  if (app.hints.mac) app.prefs.set('backupName', app.hints.mac);
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);

  $('boot').hidden = true;
  if (env.demo) {
    import('./demo.js').then(m => m.startDemo(app));
    return;
  }
  $('app').hidden = false;
  if (pair?.error) return showMessage(app, failureMessage('bad-link'), null);
  if (pair) return app.passkeyFriendly.then(ok => runSession(app, { route: 'pair', pair, offerBackup: !ok }));
  if (guest?.error) return showMessage(app, failureMessage('bad-link'), null);
  if (guest) return runSession(app, { route: 'guest', guest });
  app.passkeyFriendly.then(ok => {
    // A device that can't easily keep a passkey goes straight to the backup sign-in, unless it already knows a PC by
    // its passkey. The home page (Back) still offers a passkey.
    const was = reopened();
    if (was ? was === 'backup' : (!ok || app.hints.mac) && app.macs.list().length === 0) showBackup(app);
    else showHome(app);
  });
}

// A copy of this site served by the owner's own relay Worker (relay/ deploys it alongside the relay): that relay is
// then also a rendezvous broker, and it is reachable wherever this page itself loaded, even on networks that block
// the public brokers. Resolves to its broker address, or null (the official site, or anything else).
async function ownRelayBroker(env) {
  try {
    const origin = location.origin;
    // Only a workers.dev address can be a relay (tests on this computer say so with ?relaysite=1).
    const local = env.allowLocalRelay && env.params.get('relaysite') === '1';
    if (!relayBase(origin, { allowLocal: local })) return null;
    const r = await fetch(new URL('/v1/info', origin), { cache: 'no-store', signal: AbortSignal.timeout(2500) });
    const info = r.ok ? await r.json() : null;
    return info?.roost === 'relay' ? relayBroker(relayBase(origin, { allowLocal: local })) : null;
  } catch {
    return null;
  }
}

// --- home ---

function wireHome(app) {
  const { env } = app;
  $('btnDiscover').addEventListener('click', () => discover(app));
  $('btnBackup').addEventListener('click', () => showBackup(app));
  $('btnBlank').addEventListener('click', () => {
    // A local test copy keeps its test switches (local brokers) in the new tab; the real site has none to keep.
    const r = openInBlankTab(new URL(`connect.html${env.local ? location.search : ''}`, location.href).href);
    $('blankStatus').textContent = r.ok ? 'Opened Roost in a new about:blank tab.'
      : r.reason === 'blocked' ? 'Your browser blocked the new tab. Allow pop-ups for this page and try again.'
        : `Couldn't open the tab (${r.reason}).`;
  });
  $('backupForm').addEventListener('submit', e => {
    e.preventDefault();
    submitBackup(app);
  });
  for (const b of document.querySelectorAll('[data-home]')) b.addEventListener('click', () => showHome(app));
  $('storageNote').hidden = app.macs.persistent;
  // In an about:blank tab nobody can see the address, so the password form says so.
  let framed = false;
  try { framed = window.top !== window || location.protocol === 'blob:'; } catch { framed = true; }
  $('blankWarning').hidden = !framed;
  if (env.test) $('h-home').dataset.test = '1';
}

function showHome(app, { status } = {}) {
  closeCurrent(app);
  prepareQuick(); // make the certificate now, so "Sign in with a passkey" needs only one passkey request
  const list = app.macs.list();
  const ul = $('macList');
  ul.replaceChildren();
  for (const mac of list) ul.append(macItem(app, mac));
  $('macsBlock').hidden = list.length === 0;
  // With a PC in the list, its own card is the main way in; the passkey and backup buttons step back to a strip.
  const has = list.length > 0;
  $('s-home').classList.toggle('has-pcs', has);
  $('h-home').textContent = has ? 'Your PCs' : 'Connect to your PC';
  $('btnDiscover').classList.toggle('primary', !has);
  $('btnDiscover').textContent = has ? 'Use another passkey' : 'Sign in with a passkey';
  $('btnBackup').textContent = has ? 'Another way' : 'Sign in another way';
  $('waysTitle').textContent = has ? 'Another PC?' : 'Sign in with a passkey';
  $('waysBody').textContent = has ? 'Sign in with its passkey, or with its name and backup password.'
    : 'Face ID, Windows Hello, your fingerprint or your screen lock. Roost finds your PC from the passkey.';
  fillIcons($('s-home'));
  $('homeLead').hidden = has;
  app.ui.showError('homeStatus', status || '');
  app.ui.show('home');
  warmUp(app);
  app.fresh.look();
}

function macItem(app, mac) {
  const li = document.createElement('li');
  li.className = 'pc';
  const name = mac.label || mac.name || 'Your PC';
  li.style.setProperty('--hue', String(hueOf(mac.hostId || name)));
  const go = document.createElement('button');
  go.type = 'button';
  go.className = 'pc-go';
  const mono = document.createElement('span');
  mono.className = 'mono';
  mono.setAttribute('aria-hidden', 'true');
  mono.textContent = monogram(name);
  const n = document.createElement('span');
  n.className = 'pc-name';
  n.textContent = name;
  const when = document.createElement('span');
  when.className = 'pc-when';
  when.textContent = lastUsedText(mac.lastUsed);
  const cta = document.createElement('span');
  cta.className = 'pc-cta';
  cta.setAttribute('aria-hidden', 'true');
  cta.append('Connect', icon('chevron', { size: 18 }));
  go.append(mono, n, when, cta);
  go.setAttribute('aria-label', `Connect to ${name}, ${when.textContent.toLowerCase()}`);
  go.addEventListener('click', () => connectTo(app, mac));

  const forget = document.createElement('button');
  forget.type = 'button';
  forget.className = 'pc-forget';
  forget.textContent = 'Forget';
  forget.setAttribute('aria-label', `Forget ${name}`);
  let armed = null;
  forget.addEventListener('click', () => {
    if (!armed) {
      // Two taps, so a slip of the finger doesn't lose the PC.
      forget.textContent = 'Tap again to forget';
      forget.classList.add('armed');
      armed = setTimeout(() => { armed = null; forget.textContent = 'Forget'; forget.classList.remove('armed'); }, 4000);
      return;
    }
    clearTimeout(armed);
    app.macs.forget(mac.hostId);
    showHome(app, {});
    $('homeStatus').hidden = true;
  });
  li.append(go, forget);
  return li;
}

// Two letters for a PC's card: the first letters of the first two parts of its name ("amber-otter-4821" → "AO").
export function monogram(name) {
  const parts = String(name || '').split(/[-\s_.]+/).filter(p => /^[\p{L}]/u.test(p));
  const letters = (parts.length > 1 ? parts[0][0] + parts[1][0] : (parts[0] || 'PC').slice(0, 2));
  return letters.toUpperCase();
}

// A steady colour for each PC (a hue, from its id), so the same PC always looks the same.
export function hueOf(key) {
  let h = 0;
  for (const ch of String(key)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  // Warm and cool hues alike, but never the muddy greens and yellows that look like warnings.
  const HUES = [8, 22, 28, 198, 212, 228, 262, 284, 312, 336, 168];
  return HUES[h % HUES.length];
}

// "Sign in with a passkey" with no PC in mind: any Roost passkey's user handle says which PC it is for.
// One request does it all when it can (one-tap sign-in, quick.js): the passkey signs this browser's certificate,
// prepared in advance, and its user handle carries the PC's address and certificate pin. Older passkeys (no pin)
// still work, but the PC then asks for the passkey a second time, over the live connection.
async function discover(app) {
  app.ui.showError('homeStatus', '');
  if (!webauthnAvailable()) return showMessage(app, failureMessage('no-webauthn'), null);
  // Already prepared when the home screen opened, so this resolves at once and the request stays inside the tap
  // (Safari only allows passkey requests straight from one).
  const q = await prepareQuick();
  const request = q ? await quickRequest(q) : { challenge: randomBytes(32), proof: null };
  app.asking = true; // a passkey: nothing may load the page again under it (fresh.js)
  getAssertion({ challenge: request.challenge, rpId: app.env.rpId }).finally(() => { app.asking = false; }).then(cred => {
    const ids = parseUserHandle(cred.userHandle);
    if (!ids) return showMessage(app, failureMessage('not-roost-passkey'), null);
    const mac = app.macs.save({
      hostId: toB64url(ids.hostId), sigKey: toB64url(ids.sigKey), credentialId: cred.id, lastUsed: Date.now(),
      ...(ids.pin ? { pin: toB64url(ids.pin) } : {}),
    });
    const quick = q && ids.pin && request.proof ? { cert: q.cert, response: cred.json, proof: request.proof } : null;
    runSession(app, { route: 'passkey', mac, quick });
  }, e => {
    const kind = webauthnErrorKind(e);
    app.ui.showError('homeStatus', kind === 'cancelled'
      ? 'No passkey was used. If this device has no Roost passkey yet, pair it from the Control Center on your PC first.'
      : kind === 'wrong-site' ? "Passkeys can't be used from this address." : `The passkey didn't work (${e.name}).`);
  });
}

// --- backup sign-in ---

function showBackup(app, { error, name } = {}) {
  closeCurrent(app);
  const field = $('macName');
  field.value = name ?? app.prefs.get('backupName') ?? '';
  $('password').value = '';
  app.ui.showError('backupError', error || '');
  app.ui.show('backup', { focus: field.value ? 'password' : 'macName' });
  loadOpaque().catch(() => {}); // fetch the password library while they type
  warmUp(app);
  app.fresh.look();
}

function submitBackup(app) {
  const name = normalizeMacName($('macName').value);
  const password = $('password').value;
  if (!isMacName(name)) {
    app.ui.showError('backupError', "That doesn't look like a PC name. It's shown in Roost's Control Center, like amber-otter-4821.");
    $('macName').focus();
    return;
  }
  if (!password) {
    app.ui.showError('backupError', 'Type the backup password you chose in the Control Center.');
    $('password').focus();
    return;
  }
  app.prefs.set('backupName', name);
  $('password').value = '';
  runSession(app, { route: 'backup', macName: name, password });
}

// --- connecting and signing in ---

// The brokers a sign-in from here would use (runSession): this page's own relay, the relays the remembered computers
// and the last backup sign-in named, and the public ones. Connected now, while the sign-in screens are up (warm.js).
async function warmUp(app) {
  const { env } = app;
  const own = await app.ownBroker;
  const relay = url => (url && relayBase(url, { allowLocal: env.allowLocalRelay }) === url ? relayBroker(url) : null);
  const named = [...app.macs.list().map(m => m.relay), app.prefs.get('backupRelay')?.relay, app.hints?.relay];
  app.warm.warm([...new Set([own, ...named.map(relay), ...env.brokers].filter(Boolean))]);
}

// The same list, for "Test from this device".
async function signInBrokers(app) {
  const { env } = app;
  const own = await app.ownBroker;
  const relay = url => (url && relayBase(url, { allowLocal: env.allowLocalRelay }) === url ? relayBroker(url) : null);
  const named = [...app.macs.list().map(m => m.relay), app.prefs.get('backupRelay')?.relay, app.hints?.relay];
  return [...new Set([own, ...named.map(relay), ...env.brokers].filter(Boolean))];
}

// A tap on a PC this browser knows. The passkey is asked for at once and the connection made behind it, as in one-tap
// sign-in (quick.js): asked for once connected, it came 0.3-0.5 s after the tap at home and 0.9 on a phone's network, and a
// browser that no longer counted the tap by then wanted another one. Only with a PC the last sign-in went straight to: over
// a relay one-tap sign-in can't be used, and the passkey would be asked for twice.
async function connectTo(app, mac) {
  const target = { route: 'passkey', mac }, { env, prefs } = app;
  const likely = mac.direct && !mac.late && mac.pin && mac.credentialId && env.transport !== 'relay' && env.params.get('tap') !== '1'
    && Date.now() - prefs.get('netBlocked') >= NET_BLOCKED_MS && Date.now() - prefs.get('directDead') >= DIRECT_DEAD_MS;
  const q = likely && webauthnAvailable() ? await prepareQuick() : null; // (made with the home screen: at once, still inside the tap)
  if (!q) return runSession(app, target);
  const request = await quickRequest(q), ac = new AbortController(), stop = () => ac.abort();
  app.asking = true;
  const asked = getAssertion({ challenge: request.challenge, rpId: env.rpId, credentialIds: [mac.credentialId], signal: ac.signal })
    .finally(() => { app.asking = false; });
  asked.catch(() => {}); // (signin.js hears of it)
  const done = runSession(app, { ...target, quick: { cert: q.cert, proof: request.proof, asked, stop } });
  app.stopAsking = stop;
  return done;
}

async function runSession(app, { spare: ready = null, ...target }) {
  // ready: the connection by the relay made beside a direct attempt that heard nothing (connection.js _raceRelay).
  closeCurrent(app);
  const { env, ui } = app;
  const { route, mac, pair } = target;
  const shownName = mac?.label || mac?.name || target.macName || '';
  ui.setMacName(shownName || 'your PC');
  // (With one ready it is the same sign-in going on, not a new start on the screen.)
  if (!ready) ui.progress(route === 'pair' ? 'Pairing with your PC' : route === 'guest' ? 'Joining as a guest'
    : shownName ? `Connecting to ${shownName}` : 'Connecting to your PC');

  const ids = route === 'pair' ? { hostId: pair.hostId, sigKey: pair.sigKey }
    : route === 'passkey' ? { hostId: fromB64url(mac.hostId), sigKey: fromB64url(mac.sigKey) } : {};
  // The PC's certificate pin, from its passkey, a remembered PC or the pairing link: only that PC is trusted.
  const pin = route === 'pair' ? pair.pin ?? null : route === 'guest' ? target.guest.pin ?? null
    : route === 'passkey' && mac?.pin ? fromB64url(mac.pin) : null;
  // Where to look for the PC: this page's own relay (when the owner's relay serves this copy of the site), the
  // relay the PC named last time, then the public brokers.
  const run = app.run = {};
  const own = await app.ownBroker;
  if (app.run !== run) { ready?.close(); return; } // cancelled, or another session started, while we waited
  // (For the backup sign-in, the relay the PC of that name named last time.)
  const lastBackup = route === 'backup' ? app.prefs.get('backupRelay') : null;
  const named = mac?.relay ?? (lastBackup && lastBackup.name === target.macName ? lastBackup.relay : null);
  const known = named && relayBase(named, { allowLocal: env.allowLocalRelay }) === named ? relayBroker(named) : null;
  // And the relay a launcher or pairing link named (pairlink.js parseHints), checked there already.
  const hinted = app.hints?.relay ? relayBroker(app.hints.relay) : null;
  const brokers = [...new Set([own, known, hinted, ...env.brokers].filter(Boolean))];
  const rendezvous = ready ? null : app.warm.take(brokers);
  // This browser's public address, as the relay serving this page sees it, asked for now: a sign-in that finds no
  // public address can still go direct on the PC's own network (nearby.js), and by the time the answer is made this
  // is in. (Only this page's own relay: the page may fetch from its own address alone.)
  const publicAddr = own && !ready ? publicAddress(location.origin) : null;
  // Backup sign-in: the password is checked at the meeting point, before connecting (signin.js backupEarly). If the
  // password library can't be had right now, it is checked over the connection instead, as before.
  const earlyCheck = async () => (route === 'backup' && target.password
    ? backupEarly(target.password).catch(e => { app.log(`early password check unavailable: ${e?.message}`); return null; })
    : null);
  const early = ready ? null : await earlyCheck();
  if (app.run !== run) { ready?.close(); rendezvous?.close(); return; }
  const options = {
    route, ...ids, macName: target.macName, pairId: pair?.pairId, label: app.label, pin,
    guestId: target.guest?.guestId, guestSecret: target.guest?.guestSecret,
    brokers, iceServers: env.iceServers, log: app.log,
    allowLocalRelay: env.allowLocalRelay,
    blockedBefore: Date.now() - app.prefs.get('netBlocked') < NET_BLOCKED_MS, publicAddress: publicAddr,
    onNetwork: blocked => app.prefs.set('netBlocked', blocked ? Date.now() : 0),
    deadBefore: Date.now() - app.prefs.get('directDead') < DIRECT_DEAD_MS,
    onDirect: dead => app.prefs.set('directDead', dead ? Date.now() : 0),
  };
  // The same sign-in by the relay, beside a direct attempt that hears nothing (connection.js _raceRelay). A password
  // is checked afresh for it: each check belongs to one hello.
  const makeSpare = async () => new Connection({ ...options, transport: 'relay', isSpare: true, early: await earlyCheck() });
  const conn = ready ?? new Connection({
    ...options, onStage: s => ui.stage(s), certificate: target.quick?.cert ?? null, transport: target.transport ?? env.transport,
    early, rendezvous, makeSpare,
  });
  app.conn = conn;
  // The picture's player is made once the Mac has said hi (see primeVideo), or as the picture's track comes after that.
  conn.onstream = stream => { if (conn.primeOk) whenIdle(() => { if (app.conn === conn) primeVideo(stream); }); };
  // Tests on this computer can't answer a microphone prompt, so they may ask for a generated tone instead.
  if (env.test && env.params.get('tonemic') === '1') conn.micSource = toneMicrophone;
  let saved = mac || null;
  const ctx = {
    route, rpId: env.rpId, label: app.label, credentialId: mac?.credentialId, password: target.password, pair, early: conn.early, prefs: app.prefs,
    touchFirst: app.touchFirst,
    guest: target.guest ?? null,
    quick: target.quick ?? null,
    alwaysTap: env.params.get('tap') === '1',
    offerBackup: !!target.offerBackup,
    onHi: hi => {
      ui.setMacName(hi.name);
      // Once the next screen (or the first sign-in message) is out and the page is idle: see primeVideo.
      conn.primeOk = true;
      whenIdle(() => { if (app.conn === conn) primeVideo(conn.stream); });
    },
    onPaired: m => {
      saved = app.macs.save({
        hostId: toB64url(pair.hostId), sigKey: toB64url(pair.sigKey), credentialId: m.credentialId,
        name: m.name || '', lastUsed: Date.now(), ...(pair.pin ? { pin: toB64url(pair.pin) } : {}),
      });
    },
  };
  try {
    const { hi, ready } = await signIn(conn, ctx, ui);
    if (app.conn !== conn) return;
    const name = ready.name || hi.name || shownName;
    // The PC names its Worker relay (if it has one) once signed in: remembered, so next time the PC can be found
    // through it even where the public brokers are blocked. A PC without one any more clears it.
    const relay = typeof ready.relay === 'string' && relayBase(ready.relay, { allowLocal: env.allowLocalRelay }) === ready.relay
      ? ready.relay : undefined;
    if (saved) saved = app.macs.update(saved.hostId, { name, lastUsed: Date.now(), relay, direct: conn.via !== 'relay' }) || saved;
    if (route === 'backup') app.prefs.set('backupRelay', relay ? { name: target.macName, relay } : null);
    // What "Reconnect" does later: a paired or known PC signs in with its passkey; backup asks for the password again.
    const again = route === 'guest' ? { route: 'guest', guest: target.guest }
      : saved ? { route: 'passkey', mac: saved } : { route: 'backup-form', macName: target.macName };
    const { Viewer } = await app.viewerCode.catch(() => loadViewer()) // (given up while there was no network: there is one now)
      .catch(() => { throw new RoostError('incomplete'); });
    if (app.conn !== conn) return;
    if (conn.closed) throw conn._closedError; // (meanwhile: a black viewer, and nobody told)
    startViewer(app, conn, hi, ready, again, Viewer);
  } catch (e) {
    const spare = conn.takeSpare();
    target.quick?.stop?.();
    if (app.conn !== conn) { spare?.close(); return; }
    app.conn = null;
    conn.close({ bye: true });
    if (e?.kind !== 'webrtc') spare?.close();
    if (!(e instanceof RoostError)) {
      app.log(e);
      return showFailure(app, new RoostError('unexpected', { message: e.message }), target);
    }
    // The direct connection couldn't get through, but the PC offered its Worker relay: try once more over that.
    // (One-tap sign-in is tied to the direct connection, so the passkey is asked for again over the relay.)
    if (e.kind === 'webrtc' && conn.relayOffer && conn.via !== 'relay' && target.transport !== 'relay') {
      app.log('the direct connection failed: trying the PC’s Worker relay');
      return runSession(app, { ...target, transport: 'relay', quick: null, spare });
    }
    // Signed over a time the PC doesn't agree with: the usual way then, over its own challenge, and so from now on.
    if (e.kind === 'denied' && e.reason === 'bad-proof' && target.quick?.asked) {
      app.log('the passkey asked for first was refused: asking again, connected');
      return runSession(app, { route, mac: app.macs.update(mac.hostId, { late: true }) || mac });
    }
    // Nothing to fall back on: say so, and that a relay serving this page isn't this computer's for it (messages.js).
    if (e.kind === 'webrtc' && conn.noRelay && route !== 'guest') { e.noRelay = true; e.othersRelay = !!own; }
    if (e.kind === 'cancelled') return showHome(app);
    if (e.kind === 'use-backup') return showPairChoice(app, target, e.name);
    if (retryLater(app, target, e)) return;
    showFailure(app, e, target);
  }
}

// A pairing link opened on a device that can't easily keep a passkey (a Chromebook): sign in with the PC's name and
// backup password instead, or make a passkey anyway. The link is left unused, so either works.
function showPairChoice(app, target, name) {
  app.ui.message({
    title: 'Use the backup sign-in on this device?',
    body: `This device can't easily keep a passkey of its own, so it's quicker to sign in to ${name || 'your PC'} with ` +
      'the PC\u2019s name and the backup password you chose in Roost\u2019s Control Center on the PC (turn on Backup sign-in ' +
      'there first if you haven\u2019t).',
  }, {
    primary: { label: 'Use the backup sign-in', onClick: () => {
      if (name) app.prefs.set('backupName', name);
      showBackup(app, { name });
    } },
    secondary: { label: 'Make a passkey anyway', onClick: () => runSession(app, { ...target, offerBackup: false }) },
  });
}

// The picture's stream, given to the (still hidden) video element while the code or passkey is still being asked for:
// attaching it sets up the browser's video player, about 110 ms, and done at the start of the viewer that came before
// the first picture (and over WebRTC the browser decodes nothing until it is attached). The viewer finds it attached
// and only plays it. The code entered to the first picture, WebRTC on this Mac: 141-163 ms → 69-71, and 161 → 109 with
// 20 ms each way (mac/tests/e2e/latency.bench.mjs). Not before the Mac's hi, though: the track comes with the offer,
// and the 100 ms the player takes on the page's one thread then held up the answer (opening a pairing link to the
// pairing screen ~330 ms). After hi, once the next screen is up, the page is waiting on the person or the Mac anyway.
function primeVideo(stream) {
  const v = $('video');
  if (!stream || !v || v.srcObject === stream) return;
  v.muted = true;
  v.srcObject = stream;
  v.play().catch(() => {});
}

function whenIdle(fn) {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(fn, { timeout: 250 });
  else setTimeout(fn, 50);
}

function unprimeVideo() {
  const v = $('video');
  if (v?.srcObject) { v.pause(); v.srcObject = null; }
}

function cancel(app) {
  app.stopAsking?.();
  app.stopAsking = null;
  unprimeVideo();
  const conn = app.conn;
  app.conn = null;
  conn?.close({ bye: true });
  showHome(app);
}

function closeCurrent(app) {
  app.stopAsking?.();
  app.stopAsking = null;
  app.run = null;
  if (app.viewer) { app.viewer.destroy(); app.viewer = null; }
  if (app.conn) { const c = app.conn; app.conn = null; c.close({ bye: true }); }
  unprimeVideo();
  $('viewer').hidden = true;
  $('app').hidden = false;
}

function showFailure(app, err, target) {
  const m = messageFor(err, target.route);
  // A wrong password goes back to the form, with the reason. Nobody answering stays on its own screen instead, which
  // offers "Test from this device" (its Try again opens the form again).
  if (m.action === 'password' && target.route === 'backup' && !m.test) {
    return showBackup(app, { error: `${m.title}. ${m.body}`, name: target.macName });
  }
  showMessage(app, m, target);
}

function showMessage(app, m, target) {
  closeCurrent(app);
  const home = { label: 'Back to start', onClick: () => showHome(app) };
  let primary = home, secondary = null;
  if (m.action === 'reload') {
    primary = { label: 'Reload the page', onClick: () => location.reload() };
    secondary = home;
  } else if ((m.action === 'retry' || m.action === 'code' || m.action === 'password') && target) {
    primary = { label: 'Try again', onClick: () => retry(app, target) };
    secondary = home;
  }
  app.ui.message(m, { primary, secondary, test: () => testDevice(app) });
}

// "Test from this device", under a message about not reaching the PC: connects afresh to every message service a sign-in
// from here would use (warmUp's list), waits up to 10 seconds, and says in plain words which ones answered and what
// that points to. Nothing is sent: it only checks this device can reach them.
async function testDevice(app) {
  const brokers = await signInBrokers(app);
  const rdv = new Rendezvous({ brokers, log: app.log });
  try {
    const done = rdv.start(10000).catch(() => {});
    // Every one answered, or 10 seconds passed.
    const until = Date.now() + 10000;
    await done;
    while (Date.now() < until && rdv.connectedCount < brokers.length) await new Promise(r => setTimeout(r, 250));
    return describeTest(rdv.status(), brokers);
  } finally {
    rdv.close();
  }
}

function describeTest(status, brokers) {
  const relays = new Set(brokers.filter(b => b.endsWith('/v1/mqtt')));
  const name = url => { try { return new URL(url).hostname; } catch { return url; } };
  const pub = status.filter((s, i) => !relays.has(brokers[i]));
  const own = status.filter((s, i) => relays.has(brokers[i]));
  const pubSeen = pub.filter(s => s.connected).length;
  const ownSeen = own.filter(s => s.connected);
  const lines = [`Public message services: ${pubSeen} of ${pub.length} reached` +
    (pub.length ? ` (${pub.map(s => `${name(s.url)} ${s.connected ? 'yes' : 'no'}`).join(', ')}).` : '.')];
  if (own.length) lines.push(`Relay: ${own.map(s => `${name(s.url)} ${s.connected ? 'reached' : 'not reached'}`).join(', ')}.`);
  if (!pubSeen && !ownSeen.length) {
    lines.push('This device reached none of them. Check it is online. If it is, this network blocks them: try another ' +
      'network, such as a phone\'s hotspot.');
  } else if (!pubSeen && ownSeen.length) {
    lines.push('This network blocks the public services, but the relay gets through, so the PC can still be found if it ' +
      'is on and uses this relay.');
  } else if (!pubSeen || pubSeen < pub.length / 2) {
    lines.push(own.length ? 'This network blocks some services. The PC can still be found if it reaches the same ones.'
      : 'This network blocks most of them. Setting up the Worker relay in Roost on the PC gets around that.');
  } else {
    lines.push('This device\'s connection looks fine, so the problem is most likely on the PC\'s side: check it is on, ' +
      'awake and running Roost (and, for the backup sign-in, the PC name and that backup sign-in is on).');
  }
  return lines.join(' ');
}

// Reconnecting by itself after the connection dropped: the PC may not be reachable yet (this device's network just
// came back, the PC's is still waking up), so a few more tries, further apart, before saying so.
const AUTO_RETRY_KINDS = new Set(['timeout', 'brokers', 'webrtc', 'lost']);
const AUTO_RETRY_MS = [3000, 8000, 15000];

function retryLater(app, target, e) {
  const left = target.autoRetries ?? 0;
  if (!(left > 0) || !AUTO_RETRY_KINDS.has(e.kind)) return false;
  closeCurrent(app);
  const run = app.run = {};
  const wait = AUTO_RETRY_MS[Math.max(0, AUTO_RETRY_MS.length - left)];
  app.ui.progress(`Reconnecting to ${target.mac?.label || target.mac?.name || 'your PC'}`);
  $('progressNote').textContent = `It didn't answer yet. Trying again in ${Math.round(wait / 1000)} seconds…`;
  const go = autoRetries => { if (app.run === run) retry(app, { ...target, autoRetries }); };
  // (The wait is for a computer that isn't there yet. With no network here, or the page out of sight, that was the reason: at once then,
  // and it isn't counted, or a network that comes and goes used up all three within seconds.)
  const back = () => whenOnline(() => go(left));
  if (navigator.onLine === false || document.visibilityState !== 'visible') back();
  else {
    setTimeout(() => whenOnline(() => go(left - 1)), wait);
    window.addEventListener('online', back, { once: true });
  }
  return true;
}

// Runs fn now if this device is online and the page is in view, otherwise as soon as both are true.
function whenOnline(fn) {
  const ready = () => navigator.onLine !== false && document.visibilityState === 'visible';
  if (ready()) return fn();
  const check = () => {
    if (!ready()) return;
    window.removeEventListener('online', check);
    document.removeEventListener('visibilitychange', check);
    fn();
  };
  window.addEventListener('online', check);
  document.addEventListener('visibilitychange', check);
}

function retry(app, target) {
  if (target.route === 'backup' || target.route === 'backup-form') return showBackup(app, { name: target.macName });
  if (target.route === 'passkey') {
    // Use the freshest copy (the name may have arrived since).
    const mac = app.macs.get(target.mac.hostId) || target.mac;
    // (A passkey asked for at a tap is used up, or was for that connection alone.)
    return runSession(app, { ...target, mac, quick: target.quick?.asked ? null : target.quick });
  }
  runSession(app, target);
}

// --- the viewer ---

function startViewer(app, conn, hi, ready, again, Viewer) {
  $('app').hidden = true;
  const viewer = new Viewer({
    root: $('viewer'),
    session: conn,
    hi,
    ready,
    prefs: app.prefs,
    env: app.env,
    apple: app.apple,
    touchFirst: app.touchFirst,
    log: app.log,
    onLeave: () => {
      app.viewer = null;
      viewer.destroy();
      cancel(app);
    },
    onReconnect: () => (again.route === 'passkey' ? connectTo(app, app.macs.get(again.mac.hostId) || again.mac) : retry(app, again)),
    onHome: () => showHome(app),
  });
  app.viewer = viewer;
  conn.onclose = (err) => {
    if (app.conn === conn) app.conn = null;
    if (err.kind === 'bye' && err.reason === 'removed' && again.mac) app.macs.forget(again.mac.hostId);
    // (Roost quitting to update, as asked from this viewer: said as that.)
    const updating = viewer.updating && (err.kind === 'lost' || (err.kind === 'bye' && err.reason === 'quit'));
    const m = updating ? updatingMessage(viewer.updating) : messageFor(err, again.route);
    const canReconnect = m.action !== 'home' && !(err.kind === 'bye' && err.reason === 'removed');
    // Only a dropped connection comes back by itself: not one the PC ended on purpose, and not a backup sign-in,
    // which needs the password typed again.
    const auto = canReconnect && (err.kind === 'lost' || updating) && again.route !== 'backup-form' && app.prefs.get('autoReconnect');
    viewer.ended(m, { canReconnect, auto, onAuto: () => retry(app, { ...again, autoRetries: AUTO_RETRY_MS.length }) });
  };
  viewer.mount();
  conn.goLive();
}

// A steady tone in place of a real microphone (tests only: see where it is used).
async function toneMicrophone() {
  const ctx = new AudioContext();
  const osc = ctx.createOscillator();
  const out = ctx.createMediaStreamDestination();
  osc.frequency.value = 440;
  osc.connect(out);
  osc.start();
  return out.stream;
}
