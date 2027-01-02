// The whole system end to end: the real website (site/, in headless Chrome with a virtual passkey) and the real Mac
// host (host/node/src/main.mjs in test mode, with the stand-in app that plays test video and sound and echoes input),
// meeting through the local test broker. Covers pairing, passkey sign-in, backup sign-in and an about:blank tab.
//   node --test tests/e2e/full.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { startStack, openPage, Page, targetMatching, evalInFrame, sleep } from '../site/lib/browser.mjs';
import { startHost } from '../../host/node/test/fake-app.mjs';

let stack, app;

test.before(async () => {
  stack = await startStack();
  app = await startHost({
    broker: stack.broker.url,
    origin: `http://localhost:${stack.port}`,
    rpId: 'localhost',
    site: `${stack.base}connect.html`,
  });
  await app.setupTotp();
}, { timeout: 120000 });
test.after(async () => {
  await app?.stop();
  await stack?.close();
}, { timeout: 30000 });
test.afterEach(async (t) => {
  // When a test fails, say what the page was showing and what the host last logged.
  for (const p of stack?.pages ?? []) {
    try {
      const shown = await p.eval(`[document.getElementById('msgTitle')?.textContent, document.getElementById('msgBody')?.textContent,
        document.getElementById('passkeyError')?.textContent, document.getElementById('codeError')?.textContent].filter(Boolean).join(' | ')`);
      if (shown) t.diagnostic(`page ${p.name}: ${shown}`);
    } catch {}
  }
  // Each sign-in moves the passkey's counter on; pick up the newest counter before its tab (and authenticator) goes,
  // so the next tab's copy isn't refused as an old clone.
  await stack?.auth.credentials();
  await stack?.closePages();
});

const testParams = () => `test=1&brokers=${encodeURIComponent(stack.broker.url)}`;

// Types a fresh 6-digit code into the code screen.
async function enterCode(page) {
  await page.waitScreen('code', { timeoutMs: 20000 });
  const code = await app.freshCode();
  await page.click('#code');
  await page.type(code);
  // The form submits by itself at six digits; press the button too in case it doesn't.
  await sleep(300);
  if ((await page.screen()) === 'code') await page.click('#btnCode').catch(() => {});
}

// The viewer is showing a moving picture from the Mac, with sound attached.
async function assertPlaying(page) {
  await page.waitScreen('viewer', { timeoutMs: 20000 });
  await page.waitFor(`document.getElementById('video').videoWidth > 0`, { timeoutMs: 15000, what: 'video frames' });
  const t0 = await page.eval(`document.getElementById('video').currentTime`);
  await sleep(700);
  assert.ok(await page.eval(`document.getElementById('video').currentTime`) > t0, 'the picture is moving');
  assert.equal(await page.eval(`document.getElementById('video').srcObject.getAudioTracks().length`), 1, 'sound track');
}

// A click in the middle of the picture reaches the app as a pointer move plus button down and up.
async function assertInputReachesMac(page) {
  const before = app.inputs.length;
  const box = await page.eval(`(() => { const r = document.getElementById('surface').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await page.mouse('mouseMoved', box.x, box.y);
  await page.click(null, box);
  await app.waitFor(() => app.inputs.slice(before).filter(i => i.ev.t === 'b').length >= 2, { what: 'clicks at the Mac' });
  const got = app.inputs.slice(before).map(i => i.ev);
  const down = got.find(e => e.t === 'b' && e.d);
  assert.ok(Math.abs(down.x - 0.5) < 0.02 && Math.abs(down.y - 0.5) < 0.02, `click in the middle (${down.x}, ${down.y})`);
}

test('pairing a new device, then the Mac on screen with sound, and input reaching the Mac', async () => {
  const { link } = await app.call('pairStart');
  assert.match(link, /connect\.html#pair=[A-Za-z0-9_-]+$/);
  // The pairing link goes to the real site; in this test it must also say "use the local broker".
  const page = await openPage(stack, link.replace('connect.html#', `connect.html?${testParams()}#`), { name: 'pair' });
  await page.waitScreen('pair', { timeoutMs: 20000 });
  assert.equal(await page.eval('location.hash'), '', 'the secret was cleared from the address bar');
  await page.click('#btnCreate');
  await enterCode(page);
  await assertPlaying(page);
  await assertInputReachesMac(page);
  const st = await app.call('state');
  assert.equal(st.devices.length, 1, 'one paired device');
  assert.equal(st.session?.route, 'pair');
  assert.equal(JSON.parse(await page.eval(`localStorage.getItem('perch.macs.v1')`)).length, 1, 'the Mac is remembered');
  // Keep the new passkey for later tabs, as a synced passkey would be: the virtual authenticator goes with this tab.
  assert.equal((await stack.auth.credentials()).length, 1, 'one passkey made');
  await page.click('#tbBye');
  await app.waitFor(async () => !(await app.call('state')).session, { what: 'session over' });
  assert.deepEqual(page.problems(), []);
});

test('signing in again with the remembered Mac: passkey, then code; then talking through the Mac', async () => {
  // tonemic: a generated tone stands in for the microphone (nobody is here to answer a microphone prompt).
  const page = await openPage(stack, `${stack.base}connect.html?${testParams()}&tonemic=1`, { name: 'signin' });
  await page.waitScreen('home');
  await page.waitFor(`document.querySelectorAll('#macList button').length > 0`, { what: 'the remembered Mac' });
  // The first session's link, remembered (fake: as if it had run out at 2 Mbit/s): the picture starts below that.
  const remembered = JSON.parse(await page.eval(`localStorage.getItem('perch.prefs.v1')`) || '{}');
  assert.ok(remembered.linkRoom?.kbps > 0, 'the link of the first session is remembered');
  await page.eval(`localStorage.setItem('perch.prefs.v1', JSON.stringify({ ...JSON.parse(localStorage.getItem('perch.prefs.v1')), linkRoom: { kbps: 2000, via: 'webrtc', at: Date.now() } }))`);
  await page.goto(`${stack.base}connect.html?${testParams()}&tonemic=1`);
  await page.waitFor(`document.querySelectorAll('#macList button').length > 0`, { what: 'the remembered Mac' });
  const before = app.commands.length;
  await page.click('#macList button');
  // Either the browser accepted the passkey request straight away, or it asks for one more tap.
  await page.waitScreen(['code', 'passkey'], { timeoutMs: 20000 });
  if ((await page.screen()) === 'passkey') await page.click('#btnPasskeyGo');
  await enterCode(page);
  await assertPlaying(page);
  const first = app.commands.slice(before).find(c => c.c === 'capture' && c.on);
  assert.ok(first && first.kbps <= 1700, `the picture started below the remembered link (${first?.kbps} kbit/s)`);
  assert.equal((await app.call('state')).session?.route, 'passkey');

  // Talk through the Mac: the browser's microphone (a generated tone here) reaches the app as Opus packets, only
  // while it is switched on.
  assert.equal(app.mic.length, 0);
  await page.eval(`window.__perch.viewer._showToolbar()`);
  await page.click('#tbMore');
  assert.equal(await page.eval(`document.getElementById('optMic').hidden`), false, 'the microphone is offered');
  let since = app.commands.length;
  await page.click('#optMic');
  await page.waitFor(`!!document.querySelector('#banners [data-id="mic"]') && document.getElementById('optMic').getAttribute('aria-pressed') === 'true'`,
    { timeoutMs: 10000, what: 'the microphone-on note' });
  assert.equal((await app.waitForCommand(c => c.c === 'mic', { since })).on, true);
  await app.waitFor(() => app.mic.length >= 40, { what: 'microphone packets at the Mac', timeoutMs: 10000 });
  const seqs = app.mic.slice(0, 40).map(p => p.seq);
  assert.ok(seqs.every((q, i) => i === 0 || ((q - seqs[i - 1]) & 0xffff) === 1), 'packets arrive in order');
  assert.ok(app.mic.every(p => p.bytes > 0 && p.bytes < 1500));
  since = app.commands.length;
  await page.click('#banners [data-id="mic"] button');   // "Turn off" on the note
  assert.equal((await app.waitForCommand(c => c.c === 'mic', { since })).on, false);
  await sleep(300);
  const settled = app.mic.length;
  await sleep(500);
  assert.equal(app.mic.length, settled, 'nothing more once it is off');
  assert.equal(await page.eval(`!!document.querySelector('#banners [data-id="mic"]')`), false);
  assert.deepEqual(page.problems(), []);
});

test('a wrong code is refused and nothing is shown; the right one then works', async () => {
  const page = await openPage(stack, `${stack.base}connect.html?${testParams()}`, { name: 'wrongcode' });
  await page.waitScreen('home');
  await page.click('#macList button');
  await page.waitScreen(['code', 'passkey'], { timeoutMs: 20000 });
  if ((await page.screen()) === 'passkey') await page.click('#btnPasskeyGo');
  await page.waitScreen('code', { timeoutMs: 20000 });
  const right = await app.freshCode();
  const wrong = String((Number(right) + 1) % 1e6).padStart(6, '0');
  await page.click('#code');
  await page.type(wrong);
  await page.waitFor(`document.getElementById('codeError').textContent.trim().length > 0`, { what: 'wrong code message' });
  assert.equal(await page.eval(`document.getElementById('viewer').hidden`), true, 'no picture after a wrong code');
  await page.eval(`(() => { const c = document.getElementById('code'); c.value = ''; c.focus(); })()`);
  await page.type(right);
  await assertPlaying(page);
});

test('backup sign-in: Mac name and password (checked by OPAQUE), then the code', async () => {
  const opaque = await import('../../site/js/vendor/opaque/index.js');
  await opaque.ready;
  const password = 'amber-otter-quietly-sings-loud';
  const { clientRegistrationState, registrationRequest } = opaque.client.startRegistration({ password });
  const { registrationResponse } = await app.call('backupRegisterStart', registrationRequest);
  const { registrationRecord } = opaque.client.finishRegistration({ clientRegistrationState, registrationResponse, password });
  await app.call('backupRegisterFinish', registrationRecord);
  const { macName, backup } = await app.call('state');
  assert.equal(backup.on, true);

  const page = await openPage(stack, `${stack.base}connect.html?${testParams()}`, { name: 'backup' });
  await page.waitScreen('home');
  await page.click('#btnBackup');
  await page.waitScreen('backup');
  // A wrong password first: found out at the meeting point, from the Mac's reply to the password's first message, so
  // the viewer never answers the offer (nothing is connected). Still a failed try in the Mac's log.
  const answersBefore = (await app.call('debug')).signaling.answers;
  await page.click('#macName');
  await page.type(macName);
  await page.click('#password');
  await page.type('not the password');
  const t0 = Date.now();
  await page.click('#btnBackupGo');
  // ("Something went wrong" is the message screen's text before anything is shown, so wait for the real one.)
  // (It comes back to the password form with the reason under it; "Something went wrong" is only the message screen's
  // text before anything is shown, so it can't be what's waited for.)
  await page.waitFor(`document.getElementById('backupError').textContent.trim().length > 0 || !document.getElementById('s-message').hidden`,
    { timeoutMs: 20000, what: 'wrong password message' });
  assert.equal(await page.eval(`document.getElementById('viewer').hidden`), true);
  console.log(`wrong password reported after ${Date.now() - t0} ms`);
  assert.equal((await app.call('debug')).signaling.answers, answersBefore, 'no connection was even started');
  await sleep(300);
  assert.ok((await app.call('state')).activity.some(a => /Wrong backup password/.test(a.text)), 'counted and logged');
  // Then the right one.
  await page.goto(`${stack.base}connect.html?${testParams()}`);
  await page.waitScreen('home');
  await page.click('#btnBackup');
  await page.waitScreen('backup');
  await page.eval(`document.getElementById('macName').value = ''`);
  await page.click('#macName');
  await page.type(macName);
  await page.click('#password');
  await page.type(password);
  await page.click('#btnBackupGo');
  await enterCode(page);
  await assertPlaying(page);
  assert.equal((await app.call('state')).session?.route, 'backup');
});

test('a Chromebook: a pairing link offers the backup sign-in, with the Mac\u2019s name filled in; opening Perch goes straight there', async () => {
  // (The backup password was set by the test before.) ?device=chromebook stands in for the browser saying it has no
  // easy passkey of its own.
  const password = 'amber-otter-quietly-sings-loud';
  const { macName } = await app.call('state');
  const { link } = await app.call('pairStart');
  const page = await openPage(stack, link.replace('connect.html#', `connect.html?${testParams()}&device=chromebook#`), { name: 'chromebook' });
  await page.waitScreen('message', { timeoutMs: 20000 });
  assert.match(await page.text('#msgTitle'), /backup sign-in/);
  assert.equal(await page.text('#msgSecondary'), 'Make a passkey anyway');
  assert.equal((await app.call('state')).pairing !== null, true, 'the pairing link is left unused');
  await page.click('#msgPrimary');
  await page.waitScreen('backup');
  assert.equal(await page.eval(`document.getElementById('macName').value`), macName, 'the Mac\u2019s name is filled in');
  // The owner switched the 6-digit code off for the backup sign-in (Setup, Settings, Sign-in): name and password alone.
  // (This also keeps the Mac's clock where it is: every fresh code moves it on 30 seconds.)
  await app.call('updateSettings', { codeWithBackup: false });
  await page.click('#password');
  await page.type(password);
  await page.click('#btnBackupGo');
  await assertPlaying(page);
  assert.equal((await app.call('state')).session?.route, 'backup');
  await app.call('updateSettings', { codeWithBackup: true });
  await page.click('#tbBye');
  await app.waitFor(async () => !(await app.call('state')).session, { what: 'session over' });
  // Next time: straight to the backup sign-in, name remembered (on a device that knows no Mac by passkey, as a
  // Chromebook won't; this test browser remembers the earlier tests' Mac, so forget it here).
  const macsBefore = await page.eval(`localStorage.getItem('perch.macs.v1')`);
  await page.eval(`localStorage.removeItem('perch.macs.v1')`);
  await page.goto(`${stack.base}connect.html?${testParams()}&device=chromebook`);
  await page.waitScreen('backup');
  assert.equal(await page.eval(`document.getElementById('macName').value`), macName);
  if (macsBefore) await page.eval(`localStorage.setItem('perch.macs.v1', ${JSON.stringify(macsBefore)})`);
  await app.call('pairCancel');
  assert.deepEqual(page.problems(), []);
});

test('inside an about:blank tab: same sign-in, same picture', async () => {
  const page = await openPage(stack, `${stack.base}connect.html?${testParams()}`, { name: 'opener' });
  await page.waitScreen('home');
  await page.click('#btnBlank');
  const tabSession = await targetMatching(stack, info => info.type === 'page' && info.url === 'about:blank' && info.openerId);
  const tab = new Page(stack, tabSession, [], 'blank-tab');
  stack.pages.add(tab);
  const inFrame = expr => evalInFrame(tab, u => u.includes('connect.html'), expr);
  for (let i = 0; i < 100; i++) {
    const n = await inFrame(`document.querySelectorAll('#macList button').length`);
    if (n > 0) break;
    await sleep(100);
  }
  assert.equal(await tab.eval('location.href'), 'about:blank', 'the tab really is about:blank');
  // Tap the remembered Mac inside the frame (the frame fills the tab, so its coordinates are the tab's).
  const at = await inFrame(`(() => { const r = document.querySelector('#macList button').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await tab.click(null, at);
  const screenIn = () => inFrame(`(() => { if (!document.getElementById('viewer').hidden) return 'viewer';
    const s = [...document.querySelectorAll('#main > .screen')].find(x => !x.hidden); return s && s.id.slice(2); })()`);
  let s;
  for (let i = 0; i < 200 && !['code', 'passkey'].includes(s = await screenIn()); i++) await sleep(100);
  if (s === 'passkey') {
    const b = await inFrame(`(() => { const r = document.getElementById('btnPasskeyGo').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await tab.click(null, b);
    for (let i = 0; i < 200 && (s = await screenIn()) !== 'code'; i++) await sleep(100);
  }
  assert.equal(s, 'code');
  const code = await app.freshCode();
  const c = await inFrame(`(() => { const r = document.getElementById('code').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await tab.click(null, c);
  await tab.type(code);
  for (let i = 0; i < 200 && (s = await screenIn()) !== 'viewer'; i++) await sleep(100);
  assert.equal(s, 'viewer');
  for (let i = 0; i < 150 && !(await inFrame(`document.getElementById('video').videoWidth > 0`)); i++) await sleep(100);
  assert.equal(await inFrame(`document.getElementById('video').videoWidth > 0`), true, 'video in the about:blank tab');
  assert.equal((await app.call('state')).session?.route, 'passkey');
});

test('"Sign in with a passkey" on a browser that doesn\'t remember the Mac asks for the passkey only once', async () => {
  let asked = 0;
  const off = stack.cdp.on(m => { if (m.method === 'WebAuthn.credentialAsserted') asked++; });
  try {
    const page = await openPage(stack, `${stack.base}connect.html?${testParams()}`, { name: 'one-tap' });
    await page.eval(`localStorage.removeItem('perch.macs.v1')`);
    await page.goto(`${stack.base}connect.html?${testParams()}`);
    await page.waitScreen('home');
    assert.equal(await page.eval(`document.querySelectorAll('#macList button').length`), 0, 'no remembered Mac');
    await page.click('#btnDiscover');
    await enterCode(page);
    await assertPlaying(page);
    assert.equal((await app.call('state')).session?.route, 'passkey');
    assert.equal(asked, 1, `passkey requests: ${asked}`);
    const macs = JSON.parse(await page.eval(`localStorage.getItem('perch.macs.v1')`));
    assert.equal(macs.length, 1);
    assert.match(macs[0].pin ?? '', /^[A-Za-z0-9_-]{22}$/, 'the Mac is remembered with its certificate pin');
    assert.deepEqual(page.problems(), []);
  } finally {
    off();
  }
});

test('a tap on a known computer asks for the passkey at once and connects behind it; a wrong clock or a closed request goes the usual way', async () => {
  const page = await openPage(stack, `${stack.base}connect.html?${testParams()}`, { name: 'tap-first' });
  // A person takes a while over it: 1.2 s here. `how`: what is different this time.
  const go = async ({ how = '', forget = false } = {}) => {
    await page.goto(`${stack.base}connect.html?${testParams()}`);
    if (forget) {
      await page.eval(`localStorage.setItem('perch.macs.v1', JSON.stringify(JSON.parse(localStorage.getItem('perch.macs.v1')).map(m => ({ ...m, direct: undefined }))))`);
      await page.goto(`${stack.base}connect.html?${testParams()}`);
    }
    await page.waitFor(`document.querySelectorAll('#macList button').length > 0`, { what: 'the remembered computer' });
    await page.eval(`(() => {
      const c = navigator.credentials, get = c.get.bind(c); window.__asks = []; window.__codeAt = 0;
      c.get = async o => { const n = window.__asks.push(Math.round(performance.now() - window.__tap)); ${how}; await new Promise(r => setTimeout(r, 1200)); return get(o); };
      addEventListener('click', () => { window.__tap ??= performance.now(); }, true);
      new MutationObserver(() => { if (!window.__codeAt && document.getElementById('codeForm')?.closest('.screen')?.hidden === false) window.__codeAt = Math.round(performance.now() - window.__tap); }).observe(document.body, { subtree: true, attributes: true });
    })()`);
    // Each fresh code moved the helper's clock on 30 s, and a passkey asked for first is good for 3 minutes: its time (quick.js)
    // follows, and only that, as messages at the meeting point go by the real one.
    await page.eval(`(() => { const now = Date.now; Date.now = () => now() + (/quick\\.js/.test(new Error().stack) ? ${app.clockOffset} : 0); })()`);
    await page.click('#macList button');
    await page.waitScreen(['code', 'passkey'], { timeoutMs: 20000 });
    const again = (await page.screen()) === 'passkey';
    if (again) await page.click('#btnPasskeyGo');
    await enterCode(page);
    await assertPlaying(page);
    const r = { again, asks: await page.eval('window.__asks'), code: await page.eval('window.__codeAt'), mac: JSON.parse(await page.eval(`localStorage.getItem('perch.macs.v1')`))[0] };
    await page.click('#tbBye');
    await app.waitFor(async () => !(await app.call('state')).session, { what: 'session over' });
    return r;
  };
  const usual = await go({ forget: true }), first = await go();
  console.log(`# tap to the passkey ${usual.asks[0]} -> ${first.asks[0]} ms, to the code screen (passkey taking 1200 ms) ${usual.code} -> ${first.code} ms`);
  assert.equal(usual.mac.direct, true, 'a direct sign-in is remembered');
  assert.deepEqual([usual.asks.length, first.asks.length, first.again], [1, 1, false]);
  assert.ok(first.asks[0] < 100 && first.asks[0] < usual.asks[0], `asked for after ${first.asks[0]} ms`);
  const closed = await go({ how: "if (n === 1) throw new DOMException('closed', 'NotAllowedError')" });
  assert.deepEqual([closed.again, closed.asks.length], [true, 2], 'closed: the button asks again');
  const clock = await go({ how: "if (n === 1) { await new Promise(r => setTimeout(r, 1000)); const k = window.__perch.conn, send = k.send; k.send = m => send.call(k, m.quick ? { ...m, quick: { ...m.quick, ts: m.quick.ts - 600000 } } : m); }" });
  assert.deepEqual([clock.asks.length, clock.mac.late], [2, true], 'refused, asked again over the connection, and remembered');
  assert.match(app.log, /one-tap sign-in: too old/);
  const later = await go();
  assert.equal(later.asks.length, 1, 'from then on once, when connected');
  assert.match(app.log, /signed in \(passkey\), proven \d+\.\d s after the hi \(passkey asked for (at the tap|once connected), \d+\.\d s with the person\), the code \d+\.\d s later/);
  await page.eval(`localStorage.setItem('perch.macs.v1', JSON.stringify(JSON.parse(localStorage.getItem('perch.macs.v1')).map(m => ({ ...m, late: undefined }))))`);
});

test('a dropped connection reconnects by itself (a guest link: no sign-in to wait on)', async () => {
  const { link } = await app.call('guestStart', 30);
  const page = await openPage(stack, link.replace('connect.html#', `connect.html?${testParams()}#`), { name: 'guest-drop' });
  await assertPlaying(page);
  // The network goes: the connection is lost, as when the Wi-Fi drops.
  await page.eval(`window.__perch.conn._shutdown({ kind: 'lost' })`);
  await page.waitFor(`!document.getElementById('ended').hidden`, { what: 'the ended card' });
  assert.match(await page.text('#endedAutoText'), /Reconnecting by itself/);
  await page.waitFor(`!document.getElementById('viewer').hidden && document.getElementById('ended').hidden`,
    { what: 'connected again', timeoutMs: 20000 });
  await assertPlaying(page);
  await app.call('guestStop');
  await page.waitFor(`!document.getElementById('ended').hidden`, { what: 'the ended card' });
  assert.equal(await page.eval(`document.getElementById('endedAuto').hidden`), true, 'ended on purpose: no countdown');
  assert.deepEqual(page.problems(), []);
});

test('out of sight, the computer sends no picture (sound goes on); back, the picture comes straight back', async () => {
  const { link } = await app.call('guestStart', 30);
  const page = await openPage(stack, link.replace('connect.html#', `connect.html?${testParams()}#`), { name: 'guest-hidden' });
  await assertPlaying(page);
  const bytes = `(async () => { let v = 0, a = 0; (await window.__perch.conn.pc.getStats()).forEach(r => { if (r.type === 'inbound-rtp') { if (r.kind === 'video') v = r.bytesReceived; else a = r.bytesReceived; } }); return { v, a }; })()`;
  await page.eval(`(() => {
    window.__vis = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__vis });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__vis === 'hidden' });
  })()`);
  const v0 = await page.eval(bytes);
  await sleep(2000);
  const v1 = await page.eval(bytes);
  await page.eval(`window.__vis = 'hidden'; document.dispatchEvent(new Event('visibilitychange'))`);
  await sleep(500);
  const h0 = await page.eval(bytes);
  await sleep(2000);
  const h1 = await page.eval(bytes);
  await page.eval(`window.__backAt = performance.now(); window.__vis = 'visible'; document.dispatchEvent(new Event('visibilitychange'))`);
  await page.eval(`new Promise(r => { const v = document.getElementById('video'); v.requestVideoFrameCallback(() => { window.__frameAt = performance.now(); r(); }); })`);
  const back = Math.round(await page.eval('window.__frameAt - window.__backAt'));
  const kbps = (a, b, k) => Math.round((b[k] - a[k]) * 8 / 2000);
  console.log(`# in view: video ${kbps(v0, v1, 'v')} kbit/s, sound ${kbps(v0, v1, 'a')}; out of sight: video ${kbps(h0, h1, 'v')} kbit/s, sound ${kbps(h0, h1, 'a')}; back: a new frame after ${back} ms`);
  assert.equal(h1.v - h0.v, 0, 'no picture out of sight');
  assert.ok(h1.a > h0.a, 'sound goes on');
  assert.ok(back < 1000, `picture back after ${back} ms`);
  await app.call('guestStop');
  assert.deepEqual(page.problems(), []);
});

// `oneWay`: nothing sent from the page arrives, but the Mac's sound still does. That looks alive, so it is given longer
// (PROBE_MOST_MS), still within what counts as just back.
for (const oneWay of [false, true]) test(`back on the page after a while away with the connection dead${oneWay ? ' one way' : ''}: found in moments, and back with no countdown`, async () => {
  const { link } = await app.call('guestStart', 30);
  const page = await openPage(stack, link.replace('connect.html#', `connect.html?${testParams()}#`), { name: 'guest-away' });
  await assertPlaying(page);
  // Away (another app on a phone): the page is hidden. Meanwhile the connection dies without the browser knowing:
  // nothing sent from here arrives, so the Mac can't answer, and nothing more comes in.
  await page.eval(`(() => {
    window.__vis = 'hidden';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__vis });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__vis === 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    window.__perch.conn.renewKey = null; // (with a Mac that can't give it a new path)
    window.__perch.conn.send = () => {};
    if (!${oneWay}) { const last = window.__perch.conn.getStats(); window.__perch.conn.getStats = () => last; }
    window.__countdown = false;
    const text = document.getElementById('endedAutoText');
    new MutationObserver(() => { if (/in [0-9]/.test(text.textContent)) window.__countdown = true; })
      .observe(text, { childList: true, characterData: true, subtree: true });
    // (The card may show and go in one task: reconnecting at once hides it again.)
    const v = window.__perch.viewer, was = v.ended.bind(v);
    v.ended = (...a) => { window.__endedAt ??= performance.now(); window.__auto = a[1]?.auto; return was(...a); };
  })()`);
  await sleep(5200);
  await page.eval(`window.__backAt = performance.now(); window.__vis = 'visible'; document.dispatchEvent(new Event('visibilitychange'))`);
  await page.waitFor(`window.__endedAt !== undefined`, { what: 'the connection found lost', timeoutMs: 12000 });
  await page.waitFor(`document.getElementById('ended').hidden && !document.getElementById('viewer').hidden`,
    { what: 'connected again', timeoutMs: 15000 });
  await assertPlaying(page);
  const found = Math.round(await page.eval('window.__endedAt - window.__backAt'));
  const again = Math.round(await page.eval('performance.now() - window.__backAt'));
  console.log(`# back on the page: lost found after ${found} ms, playing again by ${again} ms`);
  assert.ok(found < (oneWay ? 10000 : 6500), `found after ${found} ms`);
  assert.equal(await page.eval('window.__countdown'), false, 'no countdown');
  assert.equal(await page.eval('window.__auto'), true, 'lost: reconnects by itself');
  await app.call('guestStop');
  assert.deepEqual(page.problems(), []);
});

test('the path dies: a new one in moments, still signed in; with the session over on the Mac, connected afresh at once', async () => {
  const { link } = await app.call('guestStart', 30);
  const page = await openPage(stack, link.replace('connect.html#', `connect.html?${testParams()}#`), { name: 'renew' });
  await assertPlaying(page);
  await page.eval(`(() => { window.__conn = window.__perch.conn; window.__endedShown = false; const v = window.__perch.viewer, was = v.ended.bind(v);
    v.ended = (...a) => { window.__endedShown = true; return was(...a); }; window.__conn._linkState('failed'); })()`);
  await page.waitFor('window.__conn.renewMs > 0', { what: 'a new path', timeoutMs: 6000 });
  await assertPlaying(page);
  assert.deepEqual(await page.eval(`[window.__conn === window.__perch.conn, window.__conn.closed, window.__endedShown]`), [true, false, false], 'the same connection');
  console.log(`# a new path after ${await page.eval('window.__conn.renewMs')} ms`);
  // The Mac knows no such session (it ended there meanwhile).
  await page.eval(`(() => { window.__at = performance.now(); window.__conn.sid = 'B'.repeat(22); window.__conn._linkState('failed'); })()`);
  await page.waitFor(`window.__conn.closed && window.__perch.conn !== window.__conn && window.__perch.conn?.live`, { what: 'connected afresh', timeoutMs: 15000 });
  await assertPlaying(page);
  await app.call('guestStop');
});

test('nothing comes in any more: noticed in about 3 s, and a new path as soon as there is a network; a slow link is left alone', async () => {
  const { link } = await app.call('guestStart', 30);
  const page = await openPage(stack, link.replace('connect.html#', `connect.html?${testParams()}#`), { name: 'silence' });
  await assertPlaying(page);
  // No word from the computer, though bytes still trickle in: slow, not dead.
  await page.eval(`(() => { const c = window.__conn = window.__perch.conn, d = c._dispatch.bind(c), W = window.WebSocket; let n = 0; window.__deaf = true; window.__flat = false;
    c._dispatch = m => { if (!window.__deaf || m.t === 'renewed') d(m); };
    const real = c.getStats.bind(c); c.getStats = async () => window.__deaf ? new Map([['T', { type: 'transport', bytesReceived: window.__flat ? n : ++n }]]) : real();
    const r = c._renew.bind(c); c._renew = w => { if (!c._renewing) window.__renewAt ??= performance.now(); return r(w); };
    window.WebSocket = class extends W { constructor(u, p) { super(window.__down ? 'ws://127.0.0.1:9/' : u, p); } }; })()`);
  await sleep(4500);
  assert.equal(await page.eval('window.__renewAt'), undefined, 'slow: left alone');
  await page.eval('window.__flat = true; window.__down = true; window.__at = performance.now()');
  await page.waitFor('window.__renewAt !== undefined', { what: 'the silence noticed', timeoutMs: 5000 });
  await sleep(1200); // no network: it goes on trying
  assert.deepEqual(await page.eval('[window.__conn._renewing, window.__conn.closed]'), [true, false]);
  await page.eval(`window.__down = false; window.dispatchEvent(new Event('online'))`);
  await page.waitFor('window.__conn.renewMs > 0', { what: 'a new path', timeoutMs: 8000 });
  await page.eval('window.__deaf = false');
  await assertPlaying(page);
  assert.equal(await page.eval(`window.__conn === window.__perch.conn && !window.__conn.closed`), true, 'the same session');
  assert.ok(await page.eval('window.__renewAt - window.__at') >= 2000, 'not at a cut of a second or two');
  await app.call('guestStop');
});

test('the viewer\u2019s script does not load at first: asked for again, and the picture comes', async () => {
  const { link } = await app.call('guestStart', 30);
  const page = await openPage(stack, 'about:blank', { name: 'script-late' });
  await page.send('Network.enable');
  await page.send('Network.setBlockedURLs', { urls: ['*/viewer/viewer.js'] });
  await page.goto(link.replace('connect.html#', `connect.html?${testParams()}#`));
  await sleep(1500);
  await page.send('Network.setBlockedURLs', { urls: [] });
  await assertPlaying(page);
  await app.call('guestStop');
  await page.waitFor(`!document.getElementById('ended').hidden`, { what: 'the ended card' });
});

test('... and when it never does, the message offers to load the page again, not the same sign-in once more', async () => {
  const { link } = await app.call('guestStart', 30);
  const page = await openPage(stack, 'about:blank', { name: 'script-never' });
  await page.send('Network.enable');
  await page.send('Network.setBlockedURLs', { urls: ['*/viewer/viewer.js'] });
  await page.goto(link.replace('connect.html#', `connect.html?${testParams()}#`));
  await page.waitFor(`/Part of this page didn't load/.test(document.body.innerText) && /Reload the page/.test(document.body.innerText)`, { what: 'the message', timeoutMs: 20000 });
  await app.call('guestStop');
  await page.close();
});

test('a guest link: the page watches with no sign-in, shows it is view only, and can control nothing', async () => {
  const { link } = await app.call('guestStart', 30);
  assert.match(link, /connect\.html#guest=[A-Za-z0-9_-]+$/);
  const page = await openPage(stack, link.replace('connect.html#', `connect.html?${testParams()}#`), { name: 'guest' });
  await assertPlaying(page);
  assert.equal(await page.eval('location.hash'), '', 'the link was cleared from the address bar');
  await page.waitFor(`!!document.querySelector('#banners [data-id="guest"]')`, { what: 'the guest note' });
  assert.match(await page.text('#banners'), /watching as a guest/);
  assert.equal(await page.eval(`document.getElementById('tbKeys').hidden && document.getElementById('tbMore').hidden`), true);
  const st = await app.call('state');
  assert.equal(st.guest.watching, 1);
  assert.equal(st.session, null);
  // Clicking and typing on the picture send nothing to the Mac.
  const before = app.inputs.length;
  const box = await page.eval(`(() => { const r = document.getElementById('surface').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await page.click(null, box);
  await page.key('a', 'KeyA', { text: 'a' });
  await sleep(500);
  assert.equal(app.inputs.length, before, 'nothing from a guest reaches the Mac');
  // Stopping the link ends the watching, with a plain explanation.
  await app.call('guestStop');
  await page.waitFor(`!document.getElementById('ended').hidden`, { what: 'the ended card' });
  assert.match(await page.text('#endedTitle'), /guest link has stopped working/);
  assert.deepEqual(page.problems(), []);
});
