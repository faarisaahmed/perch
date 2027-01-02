// The Worker relay end to end: the real relay Worker (core/relay/, run by `wrangler dev`), the real Mac host (test mode,
// with the stand-in app's test video and sound) and the real website in headless Chrome, told to use the relay
// (?transport=relay stands in for a network that blocks WebRTC). Covers setting the relay up from Setup's API, pairing
// and signing in over it (the pinned Mac's signed relay offer), the picture and sound arriving, and input reaching the Mac.
// Also the relay as a rendezvous broker and as a host of the website: with the public brokers out of reach, a page
// served by the relay finds the Mac through the relay alone.
//   (cd relay && npm ci) && node --test tests/e2e/relay.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { startStack, openPage, sleep } from '../site/lib/browser.mjs';
import { startHost } from '../../host/node/test/fake-app.mjs';
import { MqttClient } from '../../site/js/shared/mqtt.js';
import { relayBroker } from '../../site/js/shared/wsrelay.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const RELAY = join(ROOT, '..', 'core', 'relay'); // the relay both projects share
const WRANGLER = join(RELAY, 'node_modules/.bin/wrangler');
// PERCH_E2E_RELAY=https://<a fresh, unclaimed deploy>.workers.dev runs these against a relay on Cloudflare itself.
const DEPLOYED = process.env.PERCH_E2E_RELAY || null;
// PERCH_E2E_RELAY_NODE=1 runs them against the plain Node.js relay (relay/node) instead of `wrangler dev`.
const NODE_RELAY = !!process.env.PERCH_E2E_RELAY_NODE;
const skip = DEPLOYED || (NODE_RELAY ? existsSync(join(RELAY, 'node/node_modules/ws')) : existsSync(WRANGLER)) ? false
  : `${NODE_RELAY ? 'core/relay/node' : 'core/relay'}/node_modules is missing: run \`npm ci\` there first`;

let stack, app, relay, relayUrl;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    s.on('error', reject);
  });
}

// `wrangler dev` with its own empty storage, so the relay starts unclaimed.
async function startRelay() {
  const port = await freePort();
  const state = mkdtempSync(join(tmpdir(), 'perch-relay-'));
  const proc = NODE_RELAY
    ? spawn(process.execPath, [join(RELAY, 'node/server.mjs')], { stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', RELAY_DATA: state, RELAY_SECRET: '' } })
    : spawn(WRANGLER, ['dev', '--port', String(port), '--ip', '127.0.0.1', '--persist-to', state, '--log-level', 'warn'],
    { cwd: RELAY, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' } });
  let output = '';
  proc.stdout.on('data', d => { output += d; });
  proc.stderr.on('data', d => { output += d; });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`${url}/v1/info`)).ok) return { url, proc, state, output: () => output }; } catch {}
    if (proc.exitCode !== null) break;
    await sleep(500);
  }
  proc.kill();
  throw new Error(`wrangler dev didn't start:\n${output.slice(-2000)}`);
}

test.before(async () => {
  if (skip) return;
  if (DEPLOYED) relayUrl = DEPLOYED.replace(/\/$/, '');
  else {
    relay = await startRelay();
    relayUrl = relay.url;
  }
  stack = await startStack();
  app = await startHost({
    broker: stack.broker.url,
    origin: `http://localhost:${stack.port}`,
    rpId: 'localhost',
    site: `${stack.base}connect.html`,
  });
  await app.setupTotp();
});
test.after(async () => {
  await app?.stop();
  await stack?.close();
  relay?.proc.kill();
  if (relay) rmSync(relay.state, { recursive: true, force: true });
});
test.afterEach(async (t) => {
  for (const p of stack?.pages ?? []) {
    try {
      const shown = await p.eval(`[document.getElementById('msgTitle')?.textContent, document.getElementById('msgBody')?.textContent,
        document.getElementById('passkeyError')?.textContent, document.getElementById('codeError')?.textContent].filter(Boolean).join(' | ')`);
      if (shown) t.diagnostic(`page ${p.name}: ${shown}`);
    } catch {}
  }
  await stack?.auth.credentials();
  await stack?.closePages();
});

const testParams = () => `test=1&transport=relay&brokers=${encodeURIComponent(stack.broker.url)}`;

async function enterCode(page) {
  await page.waitScreen('code', { timeoutMs: 20000 });
  const code = await app.freshCode();
  await page.click('#code');
  await page.type(code);
  await sleep(300);
  if ((await page.screen()) === 'code') await page.click('#btnCode').catch(() => {});
}

async function assertPlaying(page) {
  await page.waitScreen('viewer', { timeoutMs: 20000 });
  await page.waitFor(`document.getElementById('video').videoWidth > 16`, { timeoutMs: 15000, what: 'video frames over the relay' });
  const t0 = await page.eval(`document.getElementById('video').currentTime`);
  await sleep(700);
  assert.ok(await page.eval(`document.getElementById('video').currentTime`) > t0, 'the picture is moving');
  assert.equal(await page.eval(`document.getElementById('video').srcObject.getAudioTracks().length`), 1, 'sound track');
  // The sound really arrives and is decoded, not just a silent track.
  const sound = n => page.waitFor(`window.__perch.conn?.media?.stats.audio > ${n}`, { timeoutMs: 10000, what: 'sound packets over the relay' }).catch(async e => {
    const how = await page.eval(`(() => { const m = window.__perch.conn?.media, a = m?.audio; return JSON.stringify({ stats: m?.stats, sound: !!a, decoder: a?.decoder?.state, opus: !!a?.opus, starting: a?.starting, context: a?.ac?.state }); })()`);
    throw new Error(`${e.message}: ${how}`);
  });
  await sound(20);
  // ... and goes on when the browser takes the decoder away.
  const had = await page.eval(`(() => { const m = window.__perch.conn.media; m.audio.decoder?.close(); return m.stats.audio; })()`);
  await sound(had + 20);
}

async function assertInputReachesMac(page) {
  const before = app.inputs.length;
  const box = await page.eval(`(() => { const r = document.getElementById('surface').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await page.mouse('mouseMoved', box.x, box.y);
  await page.click(null, box);
  await app.waitFor(() => app.inputs.slice(before).filter(i => i.ev.t === 'b').length >= 2, { what: 'clicks at the Mac' });
  const down = app.inputs.slice(before).map(i => i.ev).find(e => e.t === 'b' && e.d);
  assert.ok(Math.abs(down.x - 0.5) < 0.02 && Math.abs(down.y - 0.5) < 0.02, `click in the middle (${down.x}, ${down.y})`);
}

test('setting up the relay: Perch claims a new relay, and refuses an address that isn’t one', { skip }, async () => {
  await assert.rejects(app.call('workerRelaySet', 'https://example.com'), /doesn’t look right/);
  await app.call('workerRelaySet', relayUrl);
  const st = (await app.call('state')).workerRelay;
  assert.equal(st.set, true);
  assert.equal(st.url, relayUrl);
  assert.equal((await (await fetch(`${relayUrl}/v1/info`)).json()).claimed, true, 'the relay now has an owner');
  // Saving the same relay again is fine: this Mac already owns it.
  await app.call('workerRelaySet', relayUrl);
  // Anyone else trying to become its owner is refused.
  const other = await fetch(`${relayUrl}/v1/claim`, { method: 'POST', body: JSON.stringify({ secret: 'ab'.repeat(32) }) });
  assert.equal(other.status, 409);
  // ...and can't open a room as the Mac.
  assert.equal(await upgradeStatus(`${relayUrl}/v1/room/${'A'.repeat(22)}?role=mac&auth=${'00'.repeat(32)}`), 403);
});

// The status a WebSocket upgrade request gets (fetch won't send an Upgrade header).
function upgradeStatus(url) {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('https:') ? httpsRequest : httpRequest)(url, { headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==' } });
    req.on('response', res => { res.resume(); resolve(res.statusCode); });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(101); });
    req.on('error', reject);
    req.end();
  });
}

test('pairing over the relay: the Mac on screen with sound, and input reaching the Mac', { skip }, async () => {
  // Through a room opened, timed and left ahead of time, as a computer left alone for a minute has (rooms.mjs).
  assert.equal(await app.call('makeRooms'), 3);
  // For the test page (a Mac with its own relay would otherwise make the link for the relay's own site).
  const { link } = await app.call('pairStart', new URL(stack.base).origin);
  const page = await openPage(stack, link.replace('connect.html#', `connect.html?${testParams()}#`), { name: 'pair-relay' });
  await page.waitScreen('pair', { timeoutMs: 20000 });
  await page.click('#btnCreate');
  await enterCode(page);
  await assertPlaying(page);
  assert.equal(await page.eval(`window.__perch.conn.via`), 'relay', 'the viewer used the relay');
  // A browser that wants a tap before sound pauses the relay's audio context (this test browser is told not to, so
  // pause it as one would): the sound waits, and the first click starts it.
  await page.eval(`window.__perch.conn.media.audio.ac.suspend()`);
  assert.equal(await page.eval(`window.__perch.conn.media.soundPaused`), true);
  await assertInputReachesMac(page);
  await page.waitFor(`window.__perch.conn.media.audio.ac.state === 'running'`, { what: 'the sound started by the click' });
  // The relay connection drops: a new room, the same session, no signing in. Then one that goes silent without closing.
  for (const [what, how] of [['closed', 'relaySocket.close()'], ['silent', 'relaySocket.onmessage = null; c.relaySocket.send = () => {}']]) {
    // As it happens on a phone: out of sight, and what is said on coming back (in sight, another quality) goes down with the old
    // connection, while a finger keeps moving.
    const preset = what === 'closed' ? 'smooth' : 'sharp', since = app.commands.length;
    await page.eval(`window.__perch.conn.send({ t: 'away', on: true })`);
    await new Promise(r => setTimeout(r, 300));
    await page.eval(`(() => { const c = window.__conn = window.__perch.conn; c.renewMs = 0; window.__at = performance.now(); c.${how};
      c.send({ t: 'away', on: false }); c.send({ t: 'quality', preset: '${preset}' });
      window.__moves = setInterval(() => c.sendPointer({ t: 'm', x: .5, y: .5 }), 15); })()`);
    await page.waitFor('window.__conn.renewMs > 0', { what: `a new path (${what})`, timeoutMs: 12000 });
    console.log(`# relay ${what}: a new room ${await page.eval('Math.round(performance.now() - window.__at)')} ms later, ${await page.eval('window.__conn.renewMs')} ms after it was noticed`);
    await page.eval('clearInterval(window.__moves)');
    await assertPlaying(page);
    await app.waitFor(() => app.log.split('new path after').length > (what === 'closed' ? 1 : 2), { what: 'the new path in the log' });
    const shown = await page.eval(`window.__perch.conn.media.stats.decoded`);
    await page.waitFor(`window.__perch.conn.media.stats.decoded > ${shown + 3}`, { what: 'pictures, back in sight' });
    if (what === 'closed') await app.waitFor(() => app.commands.slice(since).some(c => c.kbps <= 4000), { what: 'the quality chosen meanwhile' });
    assert.equal(await page.eval(`window.__conn === window.__perch.conn && !window.__conn.closed`), true, 'the same session');
    await assertInputReachesMac(page);
  }
  assert.equal((app.log.match(/new path after [\d.]+ s \(worker\)/g) ?? []).length, 2,
    `two new paths:\n${app.log.split('\n').filter(l => /path|relay connection|heard nothing/.test(l)).slice(-16).join('\n')}`);
  const st = await app.call('state');
  assert.equal(st.session?.route, 'pair');
  assert.equal(st.session?.transport, 'relay', 'the Mac used the relay');
  assert.equal((await stack.auth.credentials()).length, 1, 'one passkey made');
  await page.click('#tbBye');
  assert.match(app.log, /a room \d+ ms away, made ahead of time/);
  await app.waitFor(async () => !(await app.call('state')).session, { what: 'session over' });
  assert.deepEqual(page.problems(), []);
});

test('signing in again over the relay: the pinned Mac’s signed offer, passkey, then code', { skip }, async () => {
  const page = await openPage(stack, `${stack.base}connect.html?${testParams()}`, { name: 'signin-relay' });
  await page.waitScreen('home');
  await page.waitFor(`document.querySelectorAll('#macList button').length > 0`, { what: 'the remembered Mac' });
  // The remembered Mac carries its certificate pin, so the relay offer had to be signed by that certificate.
  assert.ok(await page.eval(`!!JSON.parse(localStorage.getItem('perch.macs.v1'))[0].pin`), 'the Mac is pinned');
  await page.click('#macList button');
  await page.waitScreen(['code', 'passkey'], { timeoutMs: 20000 });
  if ((await page.screen()) === 'passkey') await page.click('#btnPasskeyGo');
  await enterCode(page);
  await assertPlaying(page);
  assert.equal(await page.eval(`window.__perch.conn.via`), 'relay');
  assert.equal((await app.call('state')).session?.transport, 'relay');
  // Chrome said it decodes H.264's High profile (and HEVC, where it has it in hardware), so that is what the Mac was asked to make.
  const profile = () => app.commands.findLast(c => c.c === 'capture' && c.on)?.profile;
  const hevc = await page.eval(`VideoDecoder.isConfigSupported({ codec: 'hev1.1.6.L150.B0', codedWidth: 1920, codedHeight: 1080, optimizeForLatency: true, hardwareAcceleration: 'prefer-hardware' }).then(r => r.supported === true, () => false)`);
  assert.equal(profile(), hevc ? 'hevc' : 'high');
  // Had it then failed on HEVC, it would get High.
  await page.eval(`window.__perch.conn.media.onNoHevc()`);
  await app.waitFor(() => profile() === 'high', { what: 'High instead of HEVC' });
  // Changing the quality goes over the relay's control channel and reaches the Mac.
  await page.eval(`window.__perch.conn.send({ t: 'quality', preset: 'smooth' })`);
  await app.waitFor(() => app.commands.some(c => c.c === 'capture' && c.kbps <= 4000), { what: 'smooth quality at the Mac' });
  await page.click('#tbBye');
  await app.waitFor(async () => !(await app.call('state')).session, { what: 'session over' });
  // Swiped back and forward again in the middle of a session: the browser brings the page back as it was, its connection closed.
  await page.eval(`window.__old = true; window.__perch.viewer = {}; dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))`);
  await page.waitFor(`!window.__old && window.__perch?.ui?.current === 'home'`, { what: 'a fresh page instead of a dead viewer' });
  assert.deepEqual(page.problems(), []);
});

// An iPhone away from home (host.log, 20 to 22 December 2026): its passkey, and a direct path where nothing gets through.
test('signing in with a passkey where nothing gets through directly: by the relay made ready beside it', { skip: skip || !!DEPLOYED }, async (t) => {
  const page = await openPage(stack, null, { name: 'signin-silent' });
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: NOTHING_GETS_THROUGH });
  await page.goto(`${stack.base}connect.html?${testParams().replace(/&?transport=relay/, '')}`);
  await page.waitScreen('home');
  await page.waitFor(`document.querySelectorAll('#macList button').length > 0`, { what: 'the remembered Mac' });
  const t0 = Date.now();
  await page.click('#macList button');
  await page.waitScreen(['code', 'passkey'], { timeoutMs: 20000 });
  t.diagnostic(`silent path, passkey: ${Date.now() - t0} ms to the passkey or the code`);
  if ((await page.screen()) === 'passkey') await page.click('#btnPasskeyGo');
  await enterCode(page);
  await assertPlaying(page);
  assert.equal(await page.eval(`window.__perch.conn.via`), 'relay');
  assert.equal(await page.eval(`window.__perch.conn.isSpare`), true, 'the one made beside the direct attempt');
  assert.equal(await page.eval(`starts`), 1, 'one start on the screen');
  await page.click('#tbBye');
  await app.waitFor(async () => !(await app.call('state')).session, { what: 'session over' });
  assert.deepEqual(page.problems(), []);
});

test('a browser with no Opus decoder of its own (an iPhone’s): the page decodes the relay’s sound itself', { skip }, async () => {
  // Safari has no WebCodecs AudioDecoder for Opus, so over the relay an iPhone heard nothing (December 2026).
  const page = await openPage(stack, null, { name: 'relay-no-audiodecoder' });
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: 'delete globalThis.AudioDecoder;' });
  await page.goto(`${stack.base}connect.html?${testParams()}`);
  assert.equal(await page.eval(`typeof AudioDecoder`), 'undefined');
  await page.waitScreen('home');
  await page.click('#macList button');
  await page.waitScreen(['code', 'passkey'], { timeoutMs: 20000 });
  if ((await page.screen()) === 'passkey') await page.click('#btnPasskeyGo');
  await enterCode(page);
  await assertPlaying(page);
  assert.equal(await page.eval(`window.__perch.conn.via`), 'relay');
  assert.equal(await page.eval(`!!window.__perch.conn.media.audio.opus`), true, 'the page’s own decoder');
  // Decoded sound is queued to play, not only counted.
  await page.waitFor(`(a => a.waiting.length > 0 && a.playAt > a.ac.currentTime)(window.__perch.conn.media.audio)`,
    { what: 'decoded sound queued to play' });
  // The stand-in Mac's test sound, as decoded here: not silence.
  const heard = await page.eval(`(async () => {
    const m = window.__perch.conn.media, play = m._playPlanes.bind(m); let peak = 0;
    m._playPlanes = (planes, rate) => { for (const p of planes) for (const v of p) peak = Math.max(peak, Math.abs(v)); return play(planes, rate); };
    await new Promise(r => setTimeout(r, 1000));
    m._playPlanes = play;
    return peak;
  })()`);
  assert.ok(heard > 0.01, `the decoded sound isn’t silent (peak ${heard})`);
  await page.click('#tbBye');
  await app.waitFor(async () => !(await app.call('state')).session, { what: 'session over' });
  assert.deepEqual(page.problems(), []);
});

test('the relay is a rendezvous broker: Perch’s own MQTT client meets there, on Perch’s topics only', { skip }, async () => {
  const url = relayBroker(relayUrl);
  const a = new MqttClient(url), b = new MqttClient(url);
  await a.connect();
  await b.connect();
  const got = [];
  b.onmessage = (topic, payload) => got.push([topic, new TextDecoder().decode(payload)]);
  await b.subscribe('perch/v1/h/test-topic');
  a.publish('perch/v1/h/test-topic', 'sealed');
  a.publish('perch/v1/h/other-topic', 'not for b');
  for (let i = 0; i < 50 && !got.length; i++) await sleep(100);
  assert.deepEqual(got, [['perch/v1/h/test-topic', 'sealed']]);
  // No wildcards (nobody can listen to everything) and nothing outside Perch's topics.
  const c = new MqttClient(url);
  await c.connect();
  const sniffed = [];
  c.onmessage = (topic) => sniffed.push(topic);
  c.subscribe('#').catch(() => {});
  c.subscribe('perch/v1/#').catch(() => {});
  await sleep(300);
  a.publish('perch/v1/h/test-topic', 'sealed again');
  a.publish('other/topic', 'x');
  await sleep(700);
  assert.deepEqual(sniffed, [], 'a wildcard subscriber hears nothing');
  assert.equal(got.length, 2, 'b got the second message and nothing outside perch/v1/');
  c.close();
  a.close();
  b.close();
});

test('where only the relay gets through: a page it serves pairs and signs in, finding the Mac through it alone', { skip }, async () => {
  // Its pages are served as named, without a redirect (each cost a round trip), and the old addresses still work.
  for (const [path, status] of [['/connect.html', 200], ['/connect', 200], ['/windows/connect.html', 200], ['/windows/connect', 200],
    ['/', 200], ['/windows/', 200], ['/windows', 307], ['/nope', 404]]) {
    assert.equal((await fetch(`${relayUrl}${path}`, { redirect: 'manual' })).status, status, path);
  }
  // The Mac listens on the relay's broker as soon as the relay is set up (it was, in the first test).
  await app.waitFor(async () => (await app.call('state')).rendezvous.some(r => r.url.endsWith('/v1/mqtt') && r.connected),
    { what: 'the Mac on the relay’s broker' });
  // The website as the relay serves it, from the relay's own address (localhost: passkeys need a name, not an IP).
  const origin = DEPLOYED ? relayUrl : relayUrl.replace('127.0.0.1', 'localhost');
  const page0 = await fetch(`${origin}/connect.html`);
  assert.equal(page0.status, 200);
  assert.match(await page0.text(), /Perch/);
  // Locally both sites are on localhost, so the passkey from the tests above would count as this site's too ("already
  // paired"). On the real thing they are different addresses; forget the earlier device to model that.
  if (!DEPLOYED) await app.call('devicesRemoveAll');
  await app.call('siteAdd', `${origin}/`);
  const { link } = await app.call('pairStart', origin);
  assert.ok(link.startsWith(`${origin}/connect.html#pair=`), link);
  // Locally, the only public broker the page may use is a dead one: it can only find the Mac through the relay.
  const local = DEPLOYED ? '' : `test=1&relaysite=1&transport=relay&brokers=${encodeURIComponent('ws://127.0.0.1:9/')}`;
  const page = await openPage(stack, local ? link.replace('connect.html#', `connect.html?${local}#`) : link, { name: 'relay-site' });
  await page.waitScreen('pair', { timeoutMs: 20000 });
  await page.click('#btnCreate');
  await enterCode(page);
  await page.waitScreen('viewer', { timeoutMs: 20000 });
  await page.waitFor(`document.getElementById('video').videoWidth > 16`, { timeoutMs: 15000, what: 'video' });
  await assertInputReachesMac(page);
  // The Mac named its relay, and the page remembers it for next time.
  assert.equal(await page.eval(`JSON.parse(localStorage.getItem('perch.macs.v1'))[0].relay`), DEPLOYED ? relayUrl : relayUrl);
  await page.click('#tbBye');
  await app.waitFor(async () => !(await app.call('state')).session, { what: 'session over' });
});

// What school and office networks do (and why most real sessions go by the relay, host.log, December 2026): a STUN
// server that never answers (one at a documentation address, 203.0.113.1, where nothing does), so no public address,
// and public brokers whose connections hang (dropped, not refused).
// The page has to see that quickly and go by the relay, not wait for things that will never come.
test('a network that blocks WebRTC: signing in goes by the relay without waiting for what never comes', { skip: skip || !!DEPLOYED }, async (t) => {
  const hang = createServer(() => {}); // accepts, never answers
  await new Promise(r => hang.listen(0, '127.0.0.1', r));
  try {
    const origin = relayUrl.replace('127.0.0.1', 'localhost');
    const q = `test=1&relaysite=1&stun=203.0.113.1:3478&brokers=${encodeURIComponent(`ws://127.0.0.1:${hang.address().port}/mqtt`)}`;
    // The backup sign-in (Mac name and password), as on a school Chromebook, without the 6-digit code: what is
    // measured is the connection alone.
    const opaque = await import('../../site/js/vendor/opaque/index.js');
    await opaque.ready;
    const password = 'amber-otter-quietly-sings-loud';
    const { clientRegistrationState, registrationRequest } = opaque.client.startRegistration({ password });
    const { registrationResponse } = await app.call('backupRegisterStart', registrationRequest);
    const { registrationRecord } = opaque.client.finishRegistration({ clientRegistrationState, registrationResponse, password });
    await app.call('backupRegisterFinish', registrationRecord);
    await app.call('updateSettings', { codeWithBackup: false });
    const { macName } = await app.call('state');
    // Twice: the first sign-in learns the relay the Mac names; from the second on the page knows the Mac is there.
    const times = [];
    for (let i = 0; i < 2; i++) {
      const page = await openPage(stack, `${origin}/connect.html?${q}`, { name: `blocked-${i}` });
      await page.waitScreen('home');
      await page.click('#btnBackup');
      await page.waitScreen('backup');
      await page.eval(`document.getElementById('macName').value = ''`);
      await page.click('#macName');
      await page.type(macName);
      await page.click('#password');
      await page.type(password);
      await sleep(500); // the page has looked for its own relay
      const t0 = Date.now();
      await page.click('#btnBackupGo');
      await page.waitScreen('viewer', { timeoutMs: 20000 });
      await page.waitFor(`document.getElementById('video').videoWidth > 16`, { timeoutMs: 15000, what: 'the picture' });
      times.push(Date.now() - t0);
      assert.equal(await page.eval(`window.__perch.conn.via`), 'relay', 'the viewer went by the relay');
      assert.equal(await page.eval(`window.__perch.conn.relayWhy?.reason`), 'blocked', 'because the network looked blocked');
      assert.ok(await page.eval(`Date.now() - window.__perch.prefs.get('netBlocked') < 60000`), 'and remembers it for the next sign-in');
      await page.click('#tbBye');
      await app.waitFor(async () => !(await app.call('state')).session, { what: 'session over' });
    }
    t.diagnostic(`blocked network: ${times.join(' ms, then ')} ms from the password to the picture`);
    assert.ok(times[1] < 2000, `${times[1]} ms to the picture the second time`);
    await app.call('updateSettings', { codeWithBackup: true });
  } finally {
    hang.close();
  }
});

test('saving the relay made its address one of this Mac\u2019s sign-in sites, and the default for new pairing links', { skip }, async () => {
  const st = await app.call('state');
  const own = st.sites.find(x => x.origin === relayUrl);
  assert.ok(own && !own.builtIn && own.primary, JSON.stringify(st.sites));
  const { link } = await app.call('pairStart');
  assert.ok(link.startsWith(`${relayUrl}/connect#pair=`), link);
  await app.call('pairCancel');
});

// A Mac with its own relay, whose every packet goes through a pretend link (PERCH_TEST_NETEM): the backup sign-in
// (as on a Chromebook, without the 6-digit code), timed from the password to the picture, and the way it went.
// `script` runs in the page before its own.
async function signInThrough(netem, name, script = '', { again = false } = {}) {
  const ownRelay = await startRelay();
  const mac = await startHost({
    broker: stack.broker.url, origin: `http://localhost:${stack.port}`, rpId: 'localhost', site: `${stack.base}connect.html`,
    env: { PERCH_TEST_NETEM: netem },
  });
  try {
    await mac.setupTotp();
    await mac.call('workerRelaySet', ownRelay.url);
    const opaque = await import('../../site/js/vendor/opaque/index.js');
    await opaque.ready;
    const password = 'amber-otter-quietly-sings-loud';
    const { clientRegistrationState, registrationRequest } = opaque.client.startRegistration({ password });
    const { registrationResponse } = await mac.call('backupRegisterStart', registrationRequest);
    const { registrationRecord } = opaque.client.finishRegistration({ clientRegistrationState, registrationResponse, password });
    await mac.call('backupRegisterFinish', registrationRecord);
    await mac.call('updateSettings', { codeWithBackup: false });
    const { macName } = await mac.call('state');
    const page = await openPage(stack, null, { name });
    script = `for (const k of Object.keys(localStorage)) if (/prefs/.test(k)) localStorage.removeItem(k);
${again ? `localStorage.setItem('perch.prefs.v1', JSON.stringify({ directDead: Date.now() }));` : ''}
${script}`;
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: script });
    await page.goto(`${stack.base}connect.html?test=1&brokers=${encodeURIComponent(stack.broker.url)}`);
    await page.waitScreen('home');
    await page.click('#btnBackup');
    await page.waitScreen('backup');
    await page.eval(`document.getElementById('macName').value = ''`);
    await page.click('#macName');
    await page.type(macName);
    await page.click('#password');
    await page.type(password);
    const t0 = Date.now();
    await page.click('#btnBackupGo');
    await page.waitScreen('viewer', { timeoutMs: 30000 });
    await page.waitFor(`document.getElementById('video').videoWidth > 16`, { timeoutMs: 15000, what: 'the picture' });
    const ms = Date.now() - t0;
    const via = await page.eval(`window.__perch.conn.via`);
    const linkMs = await page.eval(`window.__perch.conn.linkMs ?? null`);
    const starts = await page.eval(`globalThis.starts ?? null`);
    const transport = (await mac.call('state')).session?.transport;
    // A direct attempt given up before the relay: how the Mac ended it, and how long after its hello.
    const m = /never connected directly \((\w+), ([\d.]+) s after the hello\)/.exec(mac.log);
    const gaveUp = m ? { reason: m[1], s: Number(m[2]) } : null;
    await page.click('#tbBye');
    await mac.waitFor(async () => !(await mac.call('state')).session, { what: 'session over' });
    return { ms, via, transport, gaveUp, linkMs, starts, offers: (mac.log.match(/offer \S{6}:/g) ?? []).length };
  } finally {
    await mac.stop();
    ownRelay.proc.kill();
    rmSync(ownRelay.state, { recursive: true, force: true });
  }
}

// A direct path that hears nothing back (a Chromebook's reconnect after its Wi-Fi blinked, host.log, 12 December 2026:
// two direct attempts, 18 s and 16 s each, before the relay). Here everything the Mac sends over the connection is lost
// on the way but the answers to the browser's checks (PERCH_TEST_NETEM loss=1 doesn't reach those): the browser calls
// it connected, and nothing more ever comes, while the relay works. The page should give up on direct 5 s after its
// answer (deadpath.js) and go by the relay, not wait the 20 s for the hi it took before.
test('a direct path that hears nothing back: by the relay in about 5 s, not 20', { skip: skip || !!DEPLOYED }, async (t) => {
  const r = await signInThrough('loss=1', 'deadpath');
  t.diagnostic(`dead direct path: ${r.ms} ms from the password to the picture, by the ${r.via}`);
  assert.equal(r.via, 'relay', 'the viewer went by the relay');
  assert.equal(r.transport, 'relay');
  assert.ok(r.ms < 10000, `${r.ms} ms to the picture (before: 20.7 s, the hi's 20 s wait, then the relay)`);
  // The page told the Mac it gave up on the direct attempt, which then stopped holding a place among the sign-ins it
  // lets wait (before: until the sign-in's 2 minutes ran out, host.log December 2026).
  t.diagnostic(`the direct attempt ended: ${JSON.stringify(r.gaveUp)}`);
  assert.equal(r.gaveUp?.reason, 'cancelled', 'ended because the page said so');
  assert.ok(r.gaveUp.s < 10, `${r.gaveUp.s} s after its hello`);
});

// The commoner one (host.log, 22 December 2026, a new network: 5 s of silence, then the relay): not even the checks get
// through, either way. Here each side is given a wrong port for the other (a high one: Chrome never tries those under
// 1024). The relay is made ready beside it meanwhile and taken after HANDOVER_MS, 1.5 s from the answer, with no memory of
// an earlier silent one (that has HANDOVER_AGAIN_MS, 1 s); 2.5 s and the relay's own start after that before.
const NOTHING_GETS_THROUGH = `{
  // How often the progress screen started from the top (its title set).
  addEventListener('DOMContentLoaded', () => {
    globalThis.starts = 0;
    new MutationObserver(() => { starts++; }).observe(document.getElementById('h-progress'), { childList: true });
  });
  const wrong = sdp => sdp.replace(/^(a=candidate:\\S+ \\d+ \\S+ \\d+ \\S+) \\d+/gm, '$1 64999');
  const Real = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = class extends Real {
    setRemoteDescription(d) { return super.setRemoteDescription({ type: d.type, sdp: wrong(d.sdp) }); }
    get localDescription() { const d = super.localDescription; return d && { type: d.type, sdp: wrong(d.sdp) }; }
  };
}`;
test('a direct path where nothing at all gets through: by the relay made ready beside it, in about 1.5 s', { skip: skip || !!DEPLOYED }, async (t) => {
  const r = await signInThrough('', 'silentpath', NOTHING_GETS_THROUGH);
  t.diagnostic(`silent direct path: ${r.ms} ms from the password to the picture, by the ${r.via}; the direct attempt ended: ${JSON.stringify(r.gaveUp)}`);
  assert.equal(r.via, 'relay');
  assert.equal(r.gaveUp?.reason, 'cancelled');
  assert.equal(r.starts, 1, 'one start on the screen: the relay goes on where the direct attempt was');
  assert.ok(r.gaveUp.s >= 1.4 && r.gaveUp.s < 3.5, `${r.gaveUp.s} s after its hello`);
});

// ...but a slow direct path that works stays direct: 150 ms each way and jitter, the Mac's relay there all the same.
test('a slow direct path that works stays direct, though the Mac has a relay', { skip: skip || !!DEPLOYED }, async (t) => {
  const r = await signInThrough('delay=150,jitter=60', 'slowpath');
  t.diagnostic(`slow direct path: ${r.ms} ms from the password to the picture, ${r.via}; link up ${r.linkMs} ms after the answer`);
  assert.equal(r.via, 'webrtc', 'direct');
  // Well inside the 2 s a direct attempt gets where the last one from here heard nothing back (deadpath.js).
  assert.ok(r.linkMs < 1000, `link up ${r.linkMs} ms after the answer`);
  assert.equal(r.transport, 'webrtc');
});

// The same two where the last direct attempt from this browser was silent too (an iPhone away from home, most of its
// sign-ins): the relay is started sooner beside it...
test('nothing gets through, as last time: by the relay in about a second', { skip: skip || !!DEPLOYED }, async (t) => {
  const r = await signInThrough('', 'silentagain', NOTHING_GETS_THROUGH, { again: true });
  t.diagnostic(`silent again: ${r.ms} ms from the password to the picture, by the ${r.via}; the direct attempt ended: ${JSON.stringify(r.gaveUp)}`);
  assert.equal(r.via, 'relay');
  assert.equal(r.starts, 1);
  assert.ok(r.gaveUp.s >= 0.9 && r.gaveUp.s < 2.5, `${r.gaveUp.s} s after its hello`);
});

// ...and a direct path that turns out to work wins, with the relay's own attempt let go.
test('a slow direct path that works, after a silent one: direct, and the relay beside it let go', { skip: skip || !!DEPLOYED }, async (t) => {
  const r = await signInThrough('delay=400,jitter=20', 'slowagain', '', { again: true });
  t.diagnostic(`slow, after a silent one: ${r.ms} ms to the picture, ${r.via}; ${r.offers} offers made; ended: ${JSON.stringify(r.gaveUp)}`);
  assert.equal(r.via, 'webrtc', 'direct');
  assert.equal(r.transport, 'webrtc');
  assert.equal(r.offers, 2, 'the relay was being made ready');
});
