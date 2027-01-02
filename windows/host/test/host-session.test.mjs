// Whole sessions through the real host process: src/main.mjs runs as a child of test/fake-app.mjs (standing in for
// the Swift app, playing the committed fixtures) and test/soft-viewer.mjs plays the website, with werift as its
// WebRTC and a software passkey. Everything goes through the local test broker (tests/e2e/broker.mjs), never the
// public ones, and nothing touches the real screen, keyboard or saved secrets.
//
// What these check, above all: no picture, no sound and no input before a viewer has signed in over this exact
// connection, and every sign-in proof fails when an SDP was changed on the way.
import { fingerprintBytes, sdpFingerprint } from '../../site/js/shared/bind.js';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as opaque from '@serenity-kit/opaque';
import { startBroker } from '../../tests/e2e/broker.mjs';
import { fromB64url, randomBytes } from '../../site/js/shared/bytes.js';
import { startHost, TEST_ORIGIN, TEST_RP_ID, TEST_SITE } from './fake-app.mjs';
import { SoftViewer, Refused, parsePairLink } from './soft-viewer.mjs';
import { CLIP_PART_CHARS, Session } from '../src/session.mjs';
import { Controller } from '../src/controller.mjs';
import { RateLimiter, INPUT_RATE, POINTER_RATE } from '../src/input.mjs';
import { FpsGovernor, ResolutionGovernor } from '../src/media.mjs';
import { QUALITY } from '../../site/js/shared/proto.js';
import { SoftAuthenticator } from './soft-authenticator.mjs';
import { newEcdh, sessionKeys } from '../../site/js/shared/wsrelay.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));

let broker;
before(async () => { broker = await startBroker(); });
after(async () => { await broker?.close(); });

// --- helpers ---

// A host for one test, stopped (and its home removed) when the test ends.
async function host(t, opts = {}) {
  const app = await startHost({ broker: broker.url, ...opts });
  t.after(() => app.stop());
  return app;
}

function viewer(t, opts = {}) {
  const v = new SoftViewer({ brokers: [broker.url], ...opts });
  t.after(() => v.close());
  return v;
}

const authenticator = () => new SoftAuthenticator({ rpId: TEST_RP_ID, origin: TEST_ORIGIN });

// The Mac's address as a synced passkey carries it, read straight from the test home (file secrets in test mode).
function identity(app) {
  const cfg = JSON.parse(readFileSync(join(app.home, 'config.json'), 'utf8'));
  const sec = JSON.parse(readFileSync(join(app.home, 'secrets.json'), 'utf8'));
  return { hostId: fromB64url(cfg.hostId), sigKey: fromB64url(sec.sigKey), macName: cfg.macName, config: cfg };
}

// A code that is wrong for the host's current window (previous, current and next step).
function wrongCode(app) {
  const valid = new Set([-30_000, 0, 30_000].map(o => app.code(o)));
  for (let n = Number(app.code()) + 1; ; n += 7919) {
    const c = String(n % 1_000_000).padStart(6, '0');
    if (!valid.has(c)) return c;
  }
}

// Pairs a new soft viewer through a fresh pairing link, the way the website does. Returns the signed-in viewer.
async function pair(t, app, { authn = authenticator(), label = 'Soft viewer', beforeCode } = {}) {
  const { link } = await app.call('pairStart');
  const p = parsePairLink(link);
  const v = viewer(t, { authenticator: authn, label });
  await v.open({ route: 'pair', hostId: p.hostId, sigKey: p.sigKey, pairId: p.pairId });
  const end = await v.signInPair({ pairId: p.pairId, pairSecret: p.pairSecret, code: () => app.freshCode(), beforeCode });
  return { v, end, authn, link, p };
}

// A host with the authenticator app set up and one paired passkey; the pairing viewer has already left.
async function pairedHost(t, opts = {}) {
  const app = await host(t, opts);
  await app.setupTotp();
  const { v, end, authn } = await pair(t, app);
  assert.equal(end.t, 'ready', `pairing failed: ${JSON.stringify(end)}`);
  const credentialId = v.credentialId;
  v.send({ t: 'bye' });
  await app.waitFor(async () => (await app.call('state')).session === null, { what: 'the pairing viewer to leave' });
  await v.close();
  return { app, authn, credentialId, ...identity(app) };
}

// Opens a passkey session and signs in. Returns {v, end}.
async function passkey(t, ctx, { label = 'Passkey viewer', code, overrides, beforeCode, authn = ctx.authn, high = false, answerExtra, codeExtra } = {}) {
  const v = viewer(t, { authenticator: authn, label, high });
  v.codeExtra = codeExtra;
  await v.open({ route: 'passkey', hostId: ctx.hostId, sigKey: ctx.sigKey, answerExtra });
  const end = await v.signInPasskey({ credentialId: ctx.credentialId, code: code ?? (() => ctx.app.freshCode()), overrides, beforeCode });
  return { v, end };
}

async function setBackupPassword(app, password) {
  await opaque.ready;
  const { clientRegistrationState, registrationRequest } = opaque.client.startRegistration({ password });
  const { registrationResponse } = await app.call('backupRegisterStart', registrationRequest);
  const { registrationRecord } = opaque.client.finishRegistration({ clientRegistrationState, registrationResponse, password });
  return app.call('backupRegisterFinish', registrationRecord);
}

// The next control message of this type that satisfies `pred` (earlier ones, such as periodic status, are skipped).
async function nextWhere(v, type, pred, timeoutMs = 5000) {
  const t0 = Date.now();
  for (;;) {
    const m = await v.next([type], Math.max(1, timeoutMs - (Date.now() - t0)));
    if (pred(m)) return m;
  }
}

async function refusal(promise) {
  try {
    await promise;
  } catch (e) {
    if (e instanceof Refused) return e.msg;
    throw e;
  }
  assert.fail('expected the Mac to refuse');
}

// Every SDP change, however harmless, changes the binding. This one bumps the session id in the o= line.
const bumpOrigin = sdp => sdp.replace(/^o=(\S+) (\d+)/m, (_, user, id) => `o=${user} ${BigInt(id) + 1n}`);

const ALL_INPUTS = [
  { t: 'b', b: 0, d: true, x: 0.25, y: 0.5, n: 1 },
  { t: 'b', b: 0, d: false, x: 0.25, y: 0.5, n: 1 },
  { t: 'w', dx: 0, dy: -120, x: 0.5, y: 0.5 },
  { t: 'k', c: 'KeyA', k: 'a', d: true, m: 8 },
  { t: 'k', c: 'KeyA', k: 'a', d: false, m: 8 },
  { t: 'txt', s: 'héllo 👋' },
  { t: 'rel' },
];

// --- before setup ---

test('before setup every hello is refused, and an old viewer is told to reload', async (t) => {
  const app = await host(t);
  const id = identity(app);
  const st = await app.call('state');
  assert.equal(st.state, 'needs-setup');
  assert.equal(st.test, true);

  const old = await refusal(viewer(t).open({ route: 'passkey', hostId: id.hostId, sigKey: id.sigKey, pv: 0 }));
  assert.deepEqual({ reason: old.reason, pv: old.pv, minPv: old.minPv, hv: old.hv }, { reason: 'version', pv: 1, minPv: 1, hv: '1.2.3' });

  const r1 = await refusal(viewer(t).open({ route: 'passkey', hostId: id.hostId, sigKey: id.sigKey }));
  assert.equal(r1.reason, 'not-set-up');

  // An authenticator app alone is not enough for passkey sign-in: there is no passkey yet.
  await app.setupTotp();
  const r2 = await refusal(viewer(t).open({ route: 'passkey', hostId: id.hostId, sigKey: id.sigKey }));
  assert.equal(r2.reason, 'not-set-up');
  assert.equal((await app.call('state')).stateText, 'Finish setting up: pair a phone or computer');
});

test('with no broker reachable the Mac shows offline, and comes online when one appears', async (t) => {
  // A port that was just free: nothing listens there until the broker below starts on it.
  const probe = await startBroker();
  const port = Number(new URL(probe.url).port);
  await probe.close();
  const app = await startHost({ broker: `ws://127.0.0.1:${port}/mqtt`, online: false });
  t.after(() => app.stop());
  const st = await app.call('state');
  assert.equal(st.state, 'offline');
  assert.match(st.stateText, /^Offline/);
  await app.waitForCommand(c => c.c === 'status' && c.state === 'offline');

  const late = await startBroker({ port });
  t.after(() => late.close());
  await app.waitFor(async () => (await app.call('state')).state === 'needs-setup', { timeoutMs: 15000, what: 'reconnecting' });
  await app.waitForCommand(c => c.c === 'status' && c.state === 'needs-setup');
});

// --- pairing ---

test('pairing: nothing is sent and no input reaches the app until the code is right; then picture, sound and input', async (t) => {
  // The fake app streams the whole time, so frames are reaching the host long before anyone signs in.
  const app = await host(t, { streamAlways: true });
  const firstRun = await app.waitForCommand(c => c.c === 'open-url');
  assert.match(firstRun.url, /^http:\/\/127\.0\.0\.1:\d+\/\?k=/, 'Setup opens on the first run');
  assert.ok(await app.waitForCommand(c => c.c === 'keep-awake' && c.on === true), 'keep-awake applied after HELLO');
  assert.ok(app.commands.some(c => c.c === 'login-item' && c.on === true), 'login item applied after HELLO');

  await app.setupTotp();
  await assert.rejects(app.call('totpConfirm', '123456'), /Start setting up/);
  const { link, expiresAt } = await app.call('pairStart');
  assert.ok(link.startsWith(`${TEST_SITE}#pair=`));
  assert.ok(Math.abs(Date.parse(expiresAt) - (Date.now() + app.clockOffset) - 10 * 60_000) < 5000);
  assert.equal((await app.call('state')).pairing.link, link);

  const p = parsePairLink(link);
  const authn = authenticator();
  const v = viewer(t, { authenticator: authn, label: 'Safari on iPhone' });
  const hi = await v.open({ route: 'pair', hostId: p.hostId, sigKey: p.sigKey, pairId: p.pairId });
  assert.equal(hi.route, 'pair');
  assert.equal(hi.pv, 1);
  assert.equal(fromB64url(hi.nonce).length, 32);
  assert.equal(hi.name, identity(app).macName);

  let codeSentAt = 0;
  const end = await v.signInPair({
    pairId: p.pairId, pairSecret: p.pairSecret,
    code: async () => { const c = await app.freshCode(); codeSentAt = Date.now(); return c; },
    beforeCode: async () => {
      // Every check but the code has passed. Input on both channels, and some time for media to leak if it would.
      v.sendPointer({ t: 'm', x: 0.5, y: 0.5 });
      for (const ev of ALL_INPUTS) v.sendInput(ev);
      await sleep(600);
      assert.equal(v.media.video, 0, 'no video before sign-in');
      assert.equal(v.media.audio, 0, 'no audio before sign-in');
      assert.equal(app.inputs.length, 0, 'no input before sign-in');
      const dbg = await app.call('debug');
      assert.ok(dbg.sessions[0].stats.inputDroppedBeforeSignIn >= ALL_INPUTS.length);
    },
  });
  assert.equal(end.t, 'ready', JSON.stringify(end));

  // The pairing options followed the protocol and were made for this connection.
  const o = v.pairOptions;
  assert.equal(o.challenge, Buffer.from(v.bind).toString('base64url'));
  assert.deepEqual(o.rp, { id: TEST_RP_ID, name: 'Roost' });
  assert.equal(o.user.name, `Roost · ${hi.name}`);
  assert.equal(o.authenticatorSelection.userVerification, 'required');
  assert.equal(o.authenticatorSelection.residentKey, 'required');
  // hostId ‖ sigKey ‖ a 16-byte pin of the Mac's fixed DTLS certificate: the fingerprint in the Mac's offer.
  const handle = Buffer.from(o.user.id, 'base64url');
  assert.equal(handle.length, 64);
  assert.deepEqual([...handle.subarray(48)], [...fingerprintBytes(sdpFingerprint(v.offerSdp))]);

  assert.equal(v.paired.name, hi.name);
  assert.equal(v.paired.credentialId, v.credentialId);
  assert.equal(end.input, true);
  assert.equal(end.quality, 'balanced');
  assert.deepEqual(end.display, { id: 1, width: 1512, height: 982 });
  assert.equal(end.displays.length, 2);

  // Media now flows, starting with a keyframe that carries its parameter sets.
  const m = await v.waitForMedia(x => x.frames >= 10 && x.audio >= 20);
  assert.ok(m.firstVideoAt >= codeSentAt && m.firstAudioAt >= codeSentAt, 'media only after the code');
  assert.deepEqual(m.firstFrameNals.filter(n => n !== 6), [7, 8, 5], 'first frame is SPS, PPS, IDR');
  assert.ok(m.keyframesWithParams >= 1);

  // Input sent before sign-in was dropped, not queued; input now reaches the app, checked and unchanged.
  v.sendPointer({ t: 'm', x: 2, y: -1, extra: 'dropped' });
  for (const ev of ALL_INPUTS) v.sendInput(ev);
  v.sendInput({ t: 'k', c: 'Key A!', k: 'a', d: true });     // bad code: dropped
  v.sendInput({ t: 'eval', s: 'rm -rf /' });                  // unknown type: dropped
  v.sendInput('not json');
  await app.waitFor(() => app.inputs.length >= ALL_INPUTS.length + 1, { what: 'input at the app' });
  await sleep(200);
  const got = app.inputs.map(i => i.ev);
  // The two channels are independent, so only the order within each one is promised.
  assert.deepEqual(got.filter(e => e.t === 'm'), [{ t: 'm', x: 1, y: 0 }], 'pointer clamped and extra fields dropped');
  assert.deepEqual(got.filter(e => e.t !== 'm'), ALL_INPUTS);
  assert.deepEqual(await app.call('testInputEcho'), got, 'the app echoed exactly what it was given');

  // Session messages.
  v.send({ t: 'ping', n: 7, ts: 1234.5 });
  assert.deepEqual(await v.next(['pong']), { t: 'pong', n: 7, ts: 1234.5 });
  // The first status may come early (capture started) with nothing measured yet; the periodic one has rates.
  const early = await v.next(['status'], 5000);
  assert.equal(early.width, 640);
  const status = await nextWhere(v, 'status', m => m.kbps > 0);
  assert.equal(status.link, 'good');
  assert.equal(status.input, true);
  assert.equal(status.width, 640);
  assert.ok(status.kbps > 0 && status.fps > 0, JSON.stringify(status));

  const st = await app.call('state');
  assert.equal(st.state, 'connected');
  assert.equal(st.session.viewer, 'Safari on iPhone');
  assert.equal(st.session.route, 'pair');
  assert.equal(st.session.deviceId, v.credentialId);
  assert.equal(st.pairing, null, 'the link is used up');
  assert.deepEqual(st.devices.map(d => d.label), ['Safari on iPhone']);
  const kinds = st.activity.map(a => a.kind);
  for (const k of ['pairing', 'sign-in']) assert.ok(kinds.includes(k), `activity has ${k}`);
  const sessionCmd = app.commands.find(c => c.c === 'session' && c.active);
  assert.deepEqual({ viewer: sessionCmd.viewer, route: sessionCmd.route }, { viewer: 'Safari on iPhone', route: 'pair' });
  const cap = app.commands.find(c => c.c === 'capture' && c.on);
  assert.deepEqual(cap, { ...cap, display: 1, maxEdge: QUALITY.balanced.maxEdge, fps: 30, kbps: QUALITY.balanced.kbps, audio: true });

  // The same link can't pair anything else.
  const again = viewer(t, { authenticator: authenticator() });
  await again.open({ route: 'pair', hostId: p.hostId, sigKey: p.sigKey, pairId: p.pairId });
  const no = await again.signInPair({ pairId: p.pairId, pairSecret: p.pairSecret, code: () => app.freshCode() });
  assert.deepEqual([no.t, no.reason, no.final], ['denied', 'bad-link', true]);
  assert.equal((await app.call('state')).devices.length, 1);

  // The viewer leaving stops capture and the session light.
  const since = app.commands.length;
  v.send({ t: 'bye' });
  await app.waitForCommand(c => c.c === 'capture' && c.on === false, { since });
  await app.waitForCommand(c => c.c === 'session' && c.active === false, { since });
  await app.waitForCommand(c => c.c === 'status' && c.state === 'ready', { since });
});

test('pairing: three wrong proofs burn the link, and a cancelled link stops working', async (t) => {
  const app = await host(t);
  await app.setupTotp();
  const { link } = await app.call('pairStart');
  const p = parsePairLink(link);
  for (let i = 0; i < 3; i++) {
    const v = viewer(t, { authenticator: authenticator() });
    await v.open({ route: 'pair', hostId: p.hostId, sigKey: p.sigKey, pairId: p.pairId });
    const end = await v.signInPair({ pairId: p.pairId, pairSecret: new Uint8Array(32), code: '000000' });
    assert.equal(end.reason, 'bad-link');
  }
  assert.equal((await app.call('state')).pairing, null, 'burnt');
  const v = viewer(t, { authenticator: authenticator() });
  await v.open({ route: 'pair', hostId: p.hostId, sigKey: p.sigKey, pairId: p.pairId });
  assert.equal((await v.signInPair({ pairId: p.pairId, pairSecret: p.pairSecret, code: () => app.freshCode() })).reason, 'bad-link');

  const second = parsePairLink((await app.call('pairStart')).link);
  await app.call('pairCancel');
  const w = viewer(t, { authenticator: authenticator() });
  await w.open({ route: 'pair', hostId: second.hostId, sigKey: second.sigKey, pairId: second.pairId });
  assert.equal((await w.signInPair({ pairId: second.pairId, pairSecret: second.pairSecret, code: () => app.freshCode() })).reason, 'bad-link');
  assert.equal((await app.call('state')).devices.length, 0);
});

// --- passkey sign-in ---

test('passkey sign-in: a wrong code can be retried, each code works once, and a new sign-in takes over', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  const before = identity(app).config.devices[0];

  let used = null;
  const first = await passkey(t, ctx, {
    label: 'Chrome on Mac',
    code: [wrongCode(app), async () => (used = await app.freshCode())],
  });
  assert.equal(first.end.t, 'ready', JSON.stringify(first.end));
  assert.deepEqual(first.v.all.filter(m => m.t === 'denied').map(m => [m.reason, m.final]), [['wrong-code', false]]);
  await first.v.waitForMedia(m => m.keyframes >= 1);

  // The counter the passkey sent is saved, and the device shows when it was last used.
  const after = identity(app).config.devices[0];
  assert.ok(after.counter > before.counter, `counter ${before.counter} → ${after.counter}`);
  assert.ok(after.lastUsedAt);

  // The same code again (someone who watched it being typed) is refused.
  const replay = await passkey(t, ctx, { label: 'Replay', code: [used, used, used] });
  assert.deepEqual([replay.end.t, replay.end.reason], ['denied', 'code-used']);
  assert.deepEqual(replay.v.all.filter(m => m.t === 'denied').map(m => m.reason), ['code-used', 'code-used', 'code-used']);
  assert.ok(JSON.stringify((await app.call('state')).activity).includes('Used authenticator code typed again'), 'the owner can see it');
  assert.equal((await app.call('state')).session.viewer, 'Chrome on Mac', 'the first viewer is still the one');

  // A second device signing in takes over; the first is told why.
  const second = await passkey(t, ctx, { label: 'Firefox on Windows' });
  assert.equal(second.end.t, 'ready');
  const bye = await first.v.next(['bye']);
  assert.equal(bye.reason, 'signed-in-elsewhere');
  const before2 = second.v.media.frames;
  await second.v.waitForMedia(m => m.frames >= before2 + 5 && m.keyframesWithParams >= 1);
  const st = await app.call('state');
  assert.equal(st.session.viewer, 'Firefox on Windows');
  assert.equal(st.session.route, 'passkey');
  assert.equal(st.session.deviceId, ctx.credentialId);
});

test('bad passkeys never lock anyone out; five wrong codes lock the passkey route (not pairing) until the lock runs out', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;

  // A passkey this Mac never paired, and one made inside another page's frame: refused, and NOT counted. Anyone with
  // the rendezvous key (an old pairing link, a removed device) could otherwise lock the owner out with rubbish.
  const stranger = authenticator();
  stranger.create({ challenge: 'AAAA', rp: { id: TEST_RP_ID }, user: { id: Buffer.from(ctx.hostId).toString('base64url') } });
  for (let i = 0; i < 6; i++) {
    const u = viewer(t, { authenticator: stranger });
    await u.open({ route: 'passkey', hostId: ctx.hostId, sigKey: ctx.sigKey });
    assert.equal((await u.signInPasskey({ code: '000000' })).reason, 'unknown-device');
    await u.close();
  }
  const framed = await passkey(t, ctx, { overrides: { topOrigin: 'https://evil.example' }, code: '000000' });
  assert.deepEqual([framed.end.reason, framed.end.final], ['bad-passkey', true]);
  assert.deepEqual((await app.call('debug')).limits.passkey, { fails: 0, lockedUntil: 0 }, 'nothing counted');

  // A right passkey but wrong codes: these count. Three in one session (it then ends), two more in the next.
  const first = await passkey(t, ctx, { code: [wrongCode(app), wrongCode(app), wrongCode(app)] });
  assert.equal(first.end.reason, 'wrong-code');
  const second = await passkey(t, ctx, { code: [wrongCode(app), wrongCode(app)] });
  assert.equal(second.end.reason, 'locked-out');
  assert.equal(second.end.retryAfter, 60);
  assert.equal(second.end.final, true);

  // While locked, passkey hellos are refused before any WebRTC is set up; pairing has its own counter and still works.
  const locked = await refusal(viewer(t).open({ route: 'passkey', hostId: ctx.hostId, sigKey: ctx.sigKey }));
  assert.equal(locked.reason, 'locked-out');
  assert.ok(locked.retryAfter > 50 && locked.retryAfter <= 60);
  await app.call('pairStart');
  const pairer = viewer(t);
  await pairer.open({ route: 'pair', hostId: ctx.hostId, sigKey: ctx.sigKey, pairId: new Uint8Array(16) });
  await pairer.close();

  const st = await app.call('state');
  assert.ok(st.activity.some(a => a.kind === 'lockout' && /Passkey sign-in locked for 1 minute/.test(a.text)), JSON.stringify(st.activity));

  // A minute later it opens again, and a success clears the count.
  await app.advance(61_000);
  const ok = await passkey(t, ctx);
  assert.equal(ok.end.t, 'ready', JSON.stringify(ok.end));
  assert.deepEqual((await app.call('debug')).limits.passkey, { fails: 0, lockedUntil: 0 });
});

// --- backup sign-in ---

test('backup sign-in: wrong password, right password and code; its lockout leaves passkeys alone', async (t) => {
  const ctx = await pairedHost(t);
  const { app, macName } = ctx;
  const password = (await app.call('suggestPassword'));
  assert.match(password, /^[a-z]+(-[a-z]+){4}$/);

  // Off until a password is set; the name topic isn't even listened to.
  await assert.rejects(app.call('updateSettings', { backupOn: true }), /backup password first/);
  await assert.rejects(viewer(t).open({ route: 'backup', macName, timeoutMs: 1500 }), /no offer/);

  await setBackupPassword(app, password);
  let st = await app.call('state');
  assert.deepEqual([st.backup.set, st.backup.on, st.settings.backupOn], [true, true, true]);

  const right = viewer(t, { label: 'Library computer' });
  const hi = await right.open({ route: 'backup', macName: macName.toUpperCase() });
  assert.equal(hi.route, 'backup');
  const end = await right.signInBackup({ password, code: () => app.freshCode() });
  assert.equal(end.t, 'ready', JSON.stringify(end));
  await right.waitForMedia(m => m.keyframes >= 1 && m.audio > 5);
  st = await app.call('state');
  assert.equal(st.session.route, 'backup');
  assert.equal(st.session.deviceId, null);
  assert.ok(st.activity.some(a => a.kind === 'sign-in' && /backup password/.test(a.text)));
  right.send({ t: 'bye' });

  // Five wrong passwords lock backup sign-in; the owner's passkey still works.
  for (let i = 0; i < 5; i++) {
    const v = viewer(t);
    await v.open({ route: 'backup', macName });
    const r = await v.signInBackup({ password: 'not-the-password', code: '000000' });
    assert.deepEqual([r.reason, r.final], ['wrong-password', true]);
  }
  const locked = await refusal(viewer(t).open({ route: 'backup', macName }));
  assert.equal(locked.reason, 'locked-out');
  const owner = await passkey(t, ctx);
  assert.equal(owner.end.t, 'ready', 'passkeys are counted separately');
  owner.v.send({ t: 'bye' });

  // Turning backup sign-in off stops listening on the name topic; a new Mac name removes the password.
  await app.call('updateSettings', { backupOn: false });
  assert.equal((await app.call('debug')).signaling.listening.name, null);
  await app.call('updateSettings', { backupOn: true });
  assert.ok((await app.call('debug')).signaling.listening.name);
  const newName = await app.call('newMacName');
  assert.notEqual(newName, macName);
  st = await app.call('state');
  assert.deepEqual([st.macName, st.backup.set, st.backup.on], [newName, false, false]);
  assert.equal((await app.call('debug')).signaling.listening.name, null);
});

test('the right backup password is no failed try, even when no connection comes of it', async (t) => {
  const ctx = await pairedHost(t);
  const { app, macName } = ctx;
  const password = await app.call('suggestPassword');
  await setBackupPassword(app, password);
  const fruitless = async (fin) => {
    const v = viewer(t);
    await assert.rejects(v.open({ route: 'backup', macName, ...(await v.backupEarly(password)), timeoutMs: 1500, tamper: { answer: () => 'v=0\r\n', fin } }));
  };
  for (let i = 0; i < 6; i++) await fruitless();
  const right = viewer(t);
  await right.open({ route: 'backup', macName, ...(await right.backupEarly(password)) });
  assert.equal((await right.finishBackupEarly({ code: () => app.freshCode() })).t, 'ready');
  right.send({ t: 'bye' });
  // Whoever only says so, without the proof, is counted.
  for (let i = 0; i < 5; i++) await fruitless('AAAA');
  assert.equal((await refusal(viewer(t).open({ route: 'backup', macName }))).reason, 'locked-out');
});

test('backup sign-in checked at the meeting point: a wrong password is known before connecting, and still counts', async (t) => {
  const ctx = await pairedHost(t);
  const { app, macName } = ctx;
  const password = await app.call('suggestPassword');
  await setBackupPassword(app, password);

  // Wrong: the reply comes with the offer, the viewer cancels, nothing is connected. Quick, logged, and it doesn't
  // keep one of the three places for sessions still signing in.
  for (let i = 0; i < 4; i++) {
    const v = viewer(t);
    const t0 = Date.now();
    const result = await v.open({ route: 'backup', macName, ...(await v.backupEarly('not-the-password')) });
    assert.equal(result, null, 'cancelled before connecting');
    assert.equal(v.earlyReply, true, 'the Mac answered the password with its offer');
    assert.ok(Date.now() - t0 < 12_000, `${Date.now() - t0} ms`); // (waiting for a connection takes 15 s; a busy Mac has needed over 5)
  }
  let st;
  for (let i = 0; i < 30; i++) {
    st = await app.call('state');
    if (st.activity.filter(a => /Wrong backup password/.test(a.text)).length === 4) break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(st.activity.filter(a => /Wrong backup password/.test(a.text)).length, 4, 'four failures logged');

  // Right: connects, and only the proof is left to give (over the connection, bound to it).
  const right = viewer(t, { label: 'Library computer' });
  const hi = await right.open({ route: 'backup', macName, ...(await right.backupEarly(password)) });
  assert.equal(hi.route, 'backup');
  const end = await right.finishBackupEarly({ code: () => app.freshCode() });
  assert.equal(end.t, 'ready', JSON.stringify(end));
  st = await app.call('state');
  assert.equal(st.session.route, 'backup');
  right.send({ t: 'bye' });

  // The lockout counts tries made this way too (the sign-in above started the count again): five wrong, and the next
  // is refused at once.
  for (let i = 0; i < 5; i++) {
    const v = viewer(t);
    assert.equal(await v.open({ route: 'backup', macName, ...(await v.backupEarly('nope')) }), null, `try ${i + 1}`);
  }
  const locked = await refusal(viewer(t).open({ route: 'backup', macName }));
  assert.equal(locked.reason, 'locked-out');
});

test('a name the owner chose: checked, normalized, and backup sign-in works with it', async (t) => {
  const ctx = await pairedHost(t);
  const { app, macName } = ctx;
  for (const bad of ['abc', 'a'.repeat(41), 'my--mac', '-mymac', 'mymac-', 'my.mac', 'mäc-book', '']) {
    await assert.rejects(app.call('customMacName', bad), /4 to 40 letters or numbers/, JSON.stringify(bad));
  }
  await assert.rejects(app.call('customMacName', macName), /already this PC/);
  assert.equal(await app.call('customMacName', '  Jordan MacBook  '), 'jordan-macbook');
  const st = await app.call('state');
  assert.equal(st.macName, 'jordan-macbook');
  assert.equal(st.devices.length, 1, 'devices keep working');
  assert.ok(st.activity.some(a => /renamed to jordan-macbook/.test(a.text)));
  // The chosen name is the backup sign-in's username, as a made-up one is.
  await setBackupPassword(app, 'correct-horse-battery-staple');
  const v = viewer(t);
  await v.open({ route: 'backup', macName: 'Jordan-MacBook' });
  const end = await v.signInBackup({ password: 'correct-horse-battery-staple', code: () => app.freshCode() });
  assert.equal(end.t, 'ready', 'signed in with the backup password under the chosen name');
});

test('backup sign-in: a right password followed by a wrong code is one failure, not two', async (t) => {
  const ctx = await pairedHost(t);
  const { app, macName } = ctx;
  await setBackupPassword(app, 'correct-horse-battery-staple');
  const v = viewer(t);
  await v.open({ route: 'backup', macName });
  const end = await v.signInBackup({ password: 'correct-horse-battery-staple', code: [wrongCode(app)] });
  assert.deepEqual([end.t, end.reason, end.final], ['denied', 'wrong-code', false]);
  await sleep(100);
  assert.equal((await app.call('debug')).limits.backup.fails, 1);
});

test('a new backup password ends a sign-in begun with the old one', async (t) => {
  const ctx = await pairedHost(t);
  const { app, macName } = ctx;
  await setBackupPassword(app, 'correct-horse-battery-staple');
  const v = viewer(t);
  await v.open({ route: 'backup', macName });
  let changed = false;
  v.signInBackup({ password: 'correct-horse-battery-staple', code: [async () => {
    await setBackupPassword(app, 'another-horse-battery-staple');
    changed = true;
    return app.freshCode();
  }] }).catch(() => {}); // (it waits for an answer that no longer comes)
  const over = () => v.all.find(m => m.t === 'bye' || m.t === 'ready');
  for (let i = 0; i < 400 && !(changed && over()); i++) await sleep(20);
  assert.equal(over()?.t, 'bye');
  assert.equal(over().reason, 'removed');
  assert.equal((await app.call('state')).session, null);
});

test('by the relay, only a session already signed in waits for its viewer before it sends', async () => {
  const hub = { log: { child: () => null } };
  const s = { sid: 'S'.repeat(22), ws: { base: 'https://relay.example', room: 'R'.repeat(22), secret: new Uint8Array(32), offerText: '' } };
  const { privateKey, pub } = await newEcdh(), keys = await sessionKeys(privateKey, pub, '', '', 'mac');
  for (const signedIn of [false, true]) {
    assert.equal((await Controller.prototype.relayPeer.call(hub, { ...s, signedIn }, keys, '')).patient, signedIn);
  }
});

// --- someone in the middle ---

test('a changed SDP on the way makes every proof fail, and nothing is sent', async (t) => {
  const ctx = await pairedHost(t, { streamAlways: true });
  const { app } = ctx;
  await setBackupPassword(app, 'correct-horse-battery-staple');
  const devicesBefore = (await app.call('state')).devices.length;
  const capturesBefore = app.commands.filter(c => c.c === 'capture').length;

  const cases = [
    ['passkey', 'offer', 'bad-proof'], ['passkey', 'answer', 'bad-proof'],
    ['pair', 'offer', 'bad-link'], ['pair', 'answer', 'bad-link'],
    ['backup', 'offer', 'bad-proof'], ['backup', 'answer', 'bad-proof'],
  ];
  for (const [route, which, reason] of cases) {
    const v = viewer(t, { authenticator: ctx.authn });
    const tamper = { [which]: bumpOrigin };
    let end;
    if (route === 'pair') {
      const { link } = await app.call('pairStart');
      const p = parsePairLink(link);
      await v.open({ route, hostId: p.hostId, sigKey: p.sigKey, pairId: p.pairId, tamper });
      v.sendInput({ t: 'k', c: 'KeyA', k: 'a', d: true, m: 0 });
      end = await v.signInPair({ pairId: p.pairId, pairSecret: p.pairSecret, code: () => app.freshCode() });
    } else if (route === 'backup') {
      await v.open({ route, macName: ctx.macName, tamper });
      v.sendInput({ t: 'k', c: 'KeyA', k: 'a', d: true, m: 0 });
      end = await v.signInBackup({ password: 'correct-horse-battery-staple', code: () => app.freshCode() });
    } else {
      await v.open({ route, hostId: ctx.hostId, sigKey: ctx.sigKey, tamper });
      v.sendInput({ t: 'k', c: 'KeyA', k: 'a', d: true, m: 0 });
      end = await v.signInPasskey({ credentialId: ctx.credentialId, code: () => app.freshCode() });
    }
    assert.deepEqual([end.t, end.reason, end.final], ['denied', reason, true], `${route}, ${which} changed`);
    assert.ok(!v.all.some(m => m.t === 'totp' || m.t === 'ready'), `${route}: never got as far as the code`);
    await sleep(300);
    assert.equal(v.media.video + v.media.audio, 0, `${route}: no media`);
  }
  assert.equal(app.inputs.length, 0, 'no input reached the app');
  const dbg = await app.call('debug');
  assert.equal(dbg.captureOn, false, 'capture never started');
  assert.equal(app.commands.filter(c => c.c === 'capture').length, capturesBefore, 'only the pairing in pairedHost() captured');
  assert.equal((await app.call('state')).devices.length, devicesBefore, 'no device was added');
});

// --- during a session ---

test('microphone: packets reach the app only from the signed-in owner while it is switched on', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  const { v, end } = await passkey(t, ctx);
  assert.equal(end.t, 'ready');
  assert.ok(v.firstReply.caps.includes('mic'));

  // Off: whatever arrives on the sound line is dropped.
  await v.sendMicPackets(5, { startSeq: 65500 }); // numbered on from here, as a browser's are
  await sleep(200);
  assert.equal(app.mic.length, 0, 'nothing is passed on while the microphone is off');

  let since = app.commands.length;
  v.send({ t: 'mic', on: true });
  const on = await app.waitForCommand(c => c.c === 'mic', { since });
  assert.deepEqual([on.on, 'device' in on], [true, false], 'the Mac\'s own output unless Setup chose another');
  await v.sendMicPackets(20, { startSeq: 65530 });
  for (let i = 0; i < 40 && app.mic.length < 20; i++) await sleep(50);
  assert.deepEqual(app.mic.map(p => p.seq), Array.from({ length: 20 }, (_, i) => (65530 + i) & 0xffff), 'in order, sequence numbers kept');
  assert.ok(app.mic.every(p => p.bytes === 60));
  assert.match((await app.call('state')).activity[0].text, /Microphone on/);

  since = app.commands.length;
  v.send({ t: 'mic', on: false });
  assert.equal((await app.waitForCommand(c => c.c === 'mic', { since })).on, false);
  const before = app.mic.length;
  await v.sendMicPackets(5);
  await sleep(200);
  assert.equal(app.mic.length, before);

  // An output chosen in Setup is passed along; one that has gone switches the viewer's microphone off again.
  app.event({ e: 'audio-outputs', list: [{ uid: 'BuiltIn', name: 'MacBook Speakers', main: true }, { uid: 'gone', name: 'Old Headphones' }] });
  await sleep(100);
  assert.deepEqual((await app.call('state')).audioOutputs.map(d => d.uid), ['BuiltIn', 'gone']);
  await assert.rejects(app.call('updateSettings', { micOutput: 'nope' }), /sound outputs/);
  await app.call('updateSettings', { micOutput: 'gone' });
  since = app.commands.length;
  v.send({ t: 'mic', on: true });
  assert.equal((await app.waitForCommand(c => c.c === 'mic', { since })).device, 'gone');
  const off = await v.next(['mic']);
  assert.deepEqual([off.on, typeof off.error], [false, 'string']);

  // Ending the session stops playback on the Mac.
  await app.call('updateSettings', { micOutput: '' });
  since = app.commands.length;
  v.send({ t: 'mic', on: true });
  assert.equal((await app.waitForCommand(c => c.c === 'mic', { since })).on, true);
  since = app.commands.length;
  v.close();
  assert.equal((await app.waitForCommand(c => c.c === 'mic', { since })).on, false);
});

test('one window: the list, choosing it, reshaping it, and going back to the whole screen', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  const { v, end } = await passkey(t, ctx);
  assert.equal(end.t, 'ready');
  assert.ok(v.firstReply.caps.includes('window'));

  v.send({ t: 'windows' });
  const list = await v.next(['windows']);
  assert.deepEqual(list.list, [{ id: 7, app: 'Test App', title: 'Test Window', width: 800, height: 600 }]);

  // Nothing is reshaped while no window is chosen, and junk ids are ignored.
  let since = app.commands.length;
  v.send({ t: 'fit', w: 390, h: 844 });
  v.send({ t: 'window', id: 'seven' });
  v.send({ t: 'window', id: -1 });
  v.send({ t: 'window', id: 7 });
  const one = await app.waitForCommand(c => c.c === 'capture' && c.on, { since });
  assert.equal(one.window, 7);
  assert.equal(app.commands.slice(since).some(c => c.c === 'window-fit'), false);
  const statusWindow = async (want) => {
    for (let i = 0; i < 100; i++) {
      if (v.all.findLast(m => m.t === 'status')?.window === want) return;
      await sleep(50);
    }
    assert.fail(`no status with window ${want}`);
  };
  await statusWindow(7);

  since = app.commands.length;
  v.send({ t: 'fit', w: 390, h: 844 });
  const fit = await app.waitForCommand(c => c.c === 'window-fit', { since });
  assert.deepEqual([fit.window, fit.w, fit.h], [7, 390, 844]);
  assert.equal((await v.next(['fit'])).ok, true);

  // Back to the whole display.
  since = app.commands.length;
  v.send({ t: 'window', id: null });
  const whole = await app.waitForCommand(c => c.c === 'capture' && c.on, { since });
  assert.equal('window' in whole, false);
  await statusWindow(null);

  // A window that has gone: the app shows the whole display, and the host stops asking for that window.
  since = app.commands.length;
  v.send({ t: 'window', id: 99 });
  await app.waitForCommand(c => c.c === 'capture' && c.window === 99, { since });
  await sleep(150);
  since = app.commands.length;
  v.send({ t: 'quality', preset: 'sharp' });
  const after = await app.waitForCommand(c => c.c === 'capture' && c.on, { since });
  assert.equal('window' in after, false, 'the gone window is forgotten');

  // Switching display drops the chosen window.
  v.send({ t: 'window', id: 7 });
  await app.waitForCommand(c => c.c === 'capture' && c.window === 7, { since });
  since = app.commands.length;
  v.send({ t: 'display', id: 2 });
  const other = await app.waitForCommand(c => c.c === 'capture' && c.on, { since });
  assert.deepEqual([other.display, 'window' in other], [2, false]);
});

test('clipboard text both ways, for the signed-in owner only', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  const { v, end } = await passkey(t, ctx);
  assert.equal(end.t, 'ready');
  assert.ok(v.firstReply.caps.includes('clipboard'));
  v.send({ t: 'clip-set', text: 'from the phone \u{1F426}', paste: true });
  assert.deepEqual(await v.next(['clip-set']), { t: 'clip-set', ok: true });
  assert.deepEqual([app.clipboard, app.pasted], ['from the phone \u{1F426}', 1]);
  v.send({ t: 'clip-get' });
  assert.deepEqual(await v.next(['clip']), { t: 'clip', ok: true, text: 'from the phone \u{1F426}' });
  v.send({ t: 'clip-set', text: 'x'.repeat(30001) });
  assert.equal((await v.next(['clip-set'])).ok, false);
  assert.equal(app.clipboard, 'from the phone \u{1F426}', 'too long: nothing changed');
});

test('clipboard images both ways in pieces, and what is copied on the Mac comes over by itself', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  const { v, end } = await passkey(t, ctx);
  assert.equal(end.t, 'ready');
  assert.ok(v.firstReply.caps.includes('clipimg'));
  // A picture bigger than one piece, from the viewer.
  const png = Buffer.alloc(120 * 1024, 7).toString('base64');
  const parts = [];
  for (let i = 0; i < png.length; i += CLIP_PART_CHARS) parts.push(png.slice(i, i + CLIP_PART_CHARS));
  parts.forEach((data, i) => v.send({ t: 'clip-part', id: 'a1', i, n: parts.length, data }));
  v.send({ t: 'clip-set', img: { id: 'a1', mime: 'image/png' }, paste: true });
  assert.deepEqual(await v.next(['clip-set']), { t: 'clip-set', ok: true });
  assert.equal(app.clipboardImage, png);
  assert.equal(app.pasted, 1);
  // A missing piece: refused, nothing changed.
  v.send({ t: 'clip-part', id: 'b2', i: 0, n: 2, data: parts[0] });
  v.send({ t: 'clip-set', img: { id: 'b2', mime: 'image/png' } });
  assert.equal((await v.next(['clip-set'])).ok, false);
  assert.equal(app.clipboardImage, png);
  // Copied on the Mac: nothing comes until the viewer asks for it, then it comes by itself, pieces first.
  app.clipboard = 'copied on the Mac';
  app.event({ e: 'clipboard-changed' });
  await sleep(300); // (they come by different ways: on a busy machine the second was there first, and this copy counted)
  assert.equal(await v.next(['clip-part', 'clip'], 50).then(() => true, () => false), false);
  v.send({ t: 'clip-sync', on: true });
  await sleep(300);
  app.event({ e: 'clipboard-changed' });
  const got = [];
  let m;
  while ((m = await v.next(['clip-part', 'clip'])).t === 'clip-part') got.push(m);
  assert.equal(m.auto, true);
  assert.equal(m.text, 'copied on the Mac');
  assert.equal(m.img.id, got[0].id);
  assert.equal(got.map(p => p.data).join(''), png);
  assert.ok(got.length > parts.length && got.every((p, i) => p.i === i && p.n === got.length), `${got.length} small pieces, in order`);
  // The viewer's own Copy while one is on its way: the text at once, and the picture still comes, whole.
  const two = async () => { const all = []; let m; while (!(m = await v.next(['clip-part', 'clip'])).auto) all.push(m); return [all, m]; };
  await sleep(350);
  app.event({ e: 'clipboard-changed' });
  await v.next(['clip-part']);
  v.send({ t: 'clip-get' });
  const [all, last] = await two();
  const asked = all.findIndex(m => m.t === 'clip');
  assert.ok(asked >= 0 && asked < all.length - 1, 'the text in between');
  assert.equal(all.filter(m => m.t === 'clip-part').length, got.length - 1, 'and every other piece');
  assert.equal(last.img.id, all.at(-1).id);
  // Sharing turned off meanwhile: the rest stays here.
  app.event({ e: 'clipboard-changed' });
  await v.next(['clip-part']);
  v.send({ t: 'clip-sync', on: false });
  await sleep(300);
  let more = 0;
  while (await v.next(['clip'], 700).then(() => true, () => false)) more++;
  assert.equal(more, 0);
});

test('what waits to be written is written when the host goes', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  const { end } = await passkey(t, ctx);
  assert.equal(end.t, 'ready');
  assert.ok(!identity(app).config.log.some(l => l.text.startsWith('Signed in with a passkey')), 'not on the disk yet');
  app.child.stdin.end(); // (as when the app quits: a signal ends it at once on Windows)
  await app.exitPromise;
  const log = identity(app).config.log.map(l => l.text);
  assert.ok(log.some(l => l.startsWith('Signed in with a passkey')) && log.some(l => / disconnected \(/.test(l)), log.join('; '));
});

test('after a click, the viewer hears whether the Mac now waits for typing', async (t) => {
  const ctx = await pairedHost(t);
  const { v, end } = await passkey(t, ctx);
  assert.equal(end.t, 'ready');
  assert.ok(v.firstReply.caps.includes('textfocus'));
  v.sendInput({ t: 'b', b: 0, d: true, x: 0.3, y: 0.2, n: 1 });
  v.sendInput({ t: 'b', b: 0, d: false, x: 0.3, y: 0.2, n: 1 });
  assert.deepEqual(await v.next(['textfocus']), { t: 'textfocus', editable: true, secure: false });
  v.sendInput({ t: 'b', b: 0, d: true, x: 0.3, y: 0.8, n: 1 });
  v.sendInput({ t: 'b', b: 0, d: false, x: 0.3, y: 0.8, n: 1 });
  assert.equal((await v.next(['textfocus'])).editable, false);
  // A viewer that doesn't use the answer says so, and nothing is asked from then on; until it does again.
  const click = () => { v.sendInput({ t: 'b', b: 0, d: true, x: 0.3, y: 0.2, n: 1 }); v.sendInput({ t: 'b', b: 0, d: false, x: 0.3, y: 0.2, n: 1 }); };
  const told = () => ctx.app.commands.filter(c => c.c === 'text-focus').map(c => c.on);
  assert.deepEqual(told(), [], 'an older page: asked, as always');
  v.send({ t: 'view', edge: 1280, focus: false });
  await sleep(150);
  assert.deepEqual(told(), [false]);
  click();
  assert.equal(await v.next(['textfocus'], 400).then(() => true, () => false), false);
  v.send({ t: 'view', edge: 1290, focus: false });
  v.send({ t: 'view', edge: 1290, focus: true });
  await sleep(150);
  assert.deepEqual(told(), [false, true]);
  click();
  assert.equal((await v.next(['textfocus'])).editable, true);
  // A computer that says so with its sign-in: off from the start. And whoever takes over from it and doesn't (a phone): on again.
  const { end: pc } = await passkey(t, ctx, { codeExtra: { view: { edge: 1280, focus: false } } });
  assert.equal(pc.t, 'ready');
  assert.deepEqual(told(), [false, true, false]);
  const { v: phone } = await passkey(t, ctx);
  assert.deepEqual(told(), [false, true, false, true]);
  phone.sendInput({ t: 'b', b: 0, d: true, x: 0.3, y: 0.2, n: 1 });
  phone.sendInput({ t: 'b', b: 0, d: false, x: 0.3, y: 0.2, n: 1 });
  assert.equal((await phone.next(['textfocus'])).editable, true);
});

test('a viewer that draws the pointer itself gets a picture without it, and its shape and place; others get neither', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  const { v, end } = await passkey(t, ctx);
  assert.equal(end.t, 'ready');
  assert.ok(v.firstReply.caps.includes('pointer'));
  const shape = { n: 1, w: 23, h: 22, hx: 4, hy: 8, sw: 1280, sh: 832 };
  let since = app.commands.length;
  v.send({ t: 'view', edge: 1280 });
  assert.equal((await app.waitForCommand(c => c.c === 'capture' && c.on, { since })).pointer, undefined, 'in the picture unless asked');
  app.event({ e: 'pointer-shape', ...shape, png: 'AAAA' });
  // Handled before the viewer asks for the shapes: this answer comes behind it, from the app too. (The two ways are not in step:
  // on a slow machine the request got ahead, and the shape went out twice.)
  v.send({ t: 'windows' });
  await v.next(['windows']);
  since = app.commands.length;
  v.send({ t: 'view', edge: 1280, pointer: false });
  assert.equal((await app.waitForCommand(c => c.c === 'capture' && c.on, { since })).pointer, false);
  app.event({ e: 'pointer-shape', ...shape, png: 'AAAA' });
  assert.deepEqual(await v.next(['cur']), { t: 'cur', ...shape, png: 'AAAA' }, 'the first it hears: nothing came before it asked');
  app.event({ e: 'pointer-at', x: 0.25, y: 0.75 });
  assert.deepEqual(await v.next(['curat']), { t: 'curat', x: 0.25, y: 0.75 });
  app.event({ e: 'pointer-shape', n: 2, w: 'wide' }); // junk
  app.event({ e: 'pointer-shape', n: 0 });
  assert.deepEqual(await v.next(['cur']), { t: 'cur', n: 0 });
  since = app.commands.length;
  v.send({ t: 'view', edge: 1280, pointer: true });
  assert.equal((await app.waitForCommand(c => c.c === 'capture' && c.on, { since })).pointer, undefined, 'back in the picture');
  assert.deepEqual(await v.next(['cur']), { t: 'cur', n: null }, 'and told so, to stop drawing its own');
});

test('quality, display and keyframe requests reach the app; junk during sign-in ends it', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  const { v, end } = await passkey(t, ctx);
  assert.equal(end.t, 'ready');

  let since = app.commands.length;
  v.send({ t: 'quality', preset: 'sharp' });
  const sharp = await app.waitForCommand(c => c.c === 'capture' && c.on, { since });
  assert.deepEqual([sharp.maxEdge, sharp.kbps, sharp.display], [QUALITY.sharp.maxEdge, QUALITY.sharp.kbps, 1]);
  assert.deepEqual([sharp.fps, sharp.maxQp], [60, 30],
    'Sharp: 60 frames a second while its starting bitrate has room for them, and a cap on how coarse it gets');

  since = app.commands.length;
  v.send({ t: 'display', id: 99 });          // no such display: ignored
  v.send({ t: 'quality', preset: 'ultra' }); // no such preset: ignored
  v.send({ t: 'display', id: 2 });
  const second = await app.waitForCommand(c => c.c === 'capture' && c.on, { since });
  assert.equal(second.display, 2);
  await sleep(200);
  assert.equal(app.commands.slice(since).filter(c => c.c === 'capture').length, 1);

  await sleep(600); // past the keyframe throttle
  since = app.commands.length;
  v.send({ t: 'keyframe' });
  await app.waitForCommand(c => c.c === 'keyframe', { since });

  // A viewer that isn't signed in yet and sends session messages is cut off.
  const w = viewer(t, { authenticator: ctx.authn });
  await w.open({ route: 'passkey', hostId: ctx.hostId, sigKey: ctx.sigKey });
  w.send({ t: 'quality', preset: 'smooth' });
  const denied = await w.next(['denied']);
  assert.deepEqual([denied.reason, denied.final], ['protocol', true]);
  assert.equal((await app.call('state')).session.viewer, 'Passkey viewer', 'the signed-in viewer is untouched');
});

test('no input for the idle time ends the session', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  await app.call('updateSettings', { idleMinutes: 0.03 }); // test mode allows ~2 seconds
  const { v, end } = await passkey(t, ctx);
  assert.equal(end.t, 'ready');
  const t0 = Date.now();
  // Input keeps it alive...
  for (let i = 0; i < 6; i++) { v.sendInput({ t: 'k', c: 'ShiftLeft', k: 'Shift', d: i % 2 === 0, m: 0 }); await sleep(500); }
  assert.ok(!v.all.some(m => m.t === 'bye'), 'still connected while there is input');
  // ...and silence ends it.
  const bye = await v.next(['bye'], 6000);
  assert.equal(bye.reason, 'idle');
  assert.ok(Date.now() - t0 >= 3000);
  await app.waitFor(async () => (await app.call('state')).session === null, { what: 'the session to end' });
  assert.ok((await app.call('state')).activity.some(a => /no input for a while/.test(a.text)));
});

test('"Never" keeps a session however long there is no input', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  await assert.rejects(app.call('updateSettings', { idleMinutes: -1 }), /from 1 to 1440, or never/);
  await app.call('updateSettings', { idleMinutes: 0 });
  assert.equal((await app.call('state')).settings.idleMinutes, 0);
  const { v, end } = await passkey(t, ctx);
  assert.equal(end.t, 'ready');
  await sleep(3000); // longer than the ~2 s test idle time below, with no input at all
  assert.ok(!v.all.some(m => m.t === 'bye'), 'still connected with "Never"');
  assert.ok((await app.call('state')).session, 'the session is still there');
  v.send({ t: 'bye' });
});

test('pausing ends the session and refuses viewers until resumed; the menu works the same', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  const { v } = await passkey(t, ctx);
  await app.call('updateSettings', { paused: true });
  assert.equal((await v.next(['bye'])).reason, 'paused');
  const st = await app.call('state');
  assert.deepEqual([st.state, st.session], ['paused', null]);
  assert.equal((await refusal(viewer(t).open({ route: 'passkey', hostId: ctx.hostId, sigKey: ctx.sigKey }))).reason, 'paused');
  await app.waitForCommand(c => c.c === 'status' && c.state === 'paused' && c.settings.paused === true);

  // The menu bar's Resume and Disconnect.
  app.event({ e: 'menu', action: 'resume' });
  await app.waitFor(async () => (await app.call('state')).state === 'ready', { what: 'resume' });
  const second = await passkey(t, ctx);
  assert.equal(second.end.t, 'ready');
  app.event({ e: 'menu', action: 'disconnect' });
  assert.equal((await second.v.next(['bye'])).reason, 'disconnected');
  app.event({ e: 'menu', action: 'pause' });
  await app.waitFor(async () => (await app.call('state')).settings.paused === true, { what: 'pause from the menu' });
  app.event({ e: 'menu', action: 'keep-awake-off' });
  await app.waitForCommand(c => c.c === 'keep-awake' && c.on === false);
});

test('removing the device ends its session, and that passkey no longer gets in', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  const { v } = await passkey(t, ctx);
  const renamed = await app.call('deviceRename', ctx.credentialId, '  Work laptop\u0007 ');
  assert.equal(renamed.label, 'Work laptop');
  assert.equal(await app.call('deviceRemove', ctx.credentialId), true);
  assert.equal((await v.next(['bye'])).reason, 'removed');
  const st = await app.call('state');
  assert.deepEqual([st.devices.length, st.state], [0, 'needs-setup']);
  assert.equal((await refusal(viewer(t).open({ route: 'passkey', hostId: ctx.hostId, sigKey: ctx.sigKey }))).reason, 'not-set-up');
});

test('someone who only signs in the backup way has finished setting up, paired device or not', async (t) => {
  const app = await host(t);
  await app.setupTotp();
  assert.equal((await app.call('state')).state, 'needs-setup');
  await setBackupPassword(app, await app.call('suggestPassword'));
  let st = await app.call('state');
  assert.deepEqual([st.devices.length, st.backup.on, st.state], [0, true, 'ready']);
  // Backup sign-in off again, and no device: nobody can get in, so setting up isn't finished.
  await app.call('updateSettings', { backupOn: false });
  st = await app.call('state');
  assert.deepEqual([st.devices.length, st.backup.on, st.state], [0, false, 'needs-setup']);
});

test('without Accessibility the viewer can watch but not control, until it is allowed', async (t) => {
  const ctx = await pairedHost(t, { permissions: { screen: true, accessibility: false } });
  const { app } = ctx;
  const { v, end } = await passkey(t, ctx);
  assert.equal(end.input, false);
  await v.waitForMedia(m => m.keyframes >= 1);
  v.sendInput({ t: 'k', c: 'KeyQ', k: 'q', d: true, m: 8 });
  await sleep(300);
  assert.equal(app.inputs.length, 0, 'view only');

  app.setPermissions({ accessibility: true });
  const status = await nextWhere(v, 'status', m => m.input === true);
  assert.equal(status.input, true);
  v.sendInput({ t: 'k', c: 'KeyQ', k: 'q', d: true, m: 8 });
  await app.waitFor(() => app.inputs.length === 1, { what: 'input once allowed' });
});

test('without Screen Recording the viewer is told so', async (t) => {
  const ctx = await pairedHost(t, { permissions: { screen: false, accessibility: true } });
  const { v, end } = await passkey(t, ctx);
  assert.equal(end.t, 'ready');
  const err = await v.next(['error']);
  assert.equal(err.code, 'no-screen-permission');
  ctx.app.event({ e: 'capture-error', code: 'capture-failed', message: 'The display went away.' });
  assert.deepEqual(await v.next(['error']), { t: 'error', code: 'capture-failed', message: 'The display went away.' });
});

// --- limits on sessions that haven't signed in ---

test('at most three sign-ins at once, and each must finish in time', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  await app.call('setAuthTimeout', 2500);
  const waiting = [];
  for (let i = 0; i < 3; i++) {
    const v = viewer(t, { authenticator: ctx.authn });
    await v.open({ route: 'passkey', hostId: ctx.hostId, sigKey: ctx.sigKey });
    waiting.push(v);
  }
  const busy = await refusal(viewer(t).open({ route: 'passkey', hostId: ctx.hostId, sigKey: ctx.sigKey }));
  assert.equal(busy.reason, 'busy');
  for (const v of waiting) {
    const d = await v.next(['denied'], 6000);
    assert.deepEqual([d.reason, d.final], ['timeout', true]);
  }
  await app.waitFor(async () => (await app.call('debug')).sessions.length === 0, { what: 'timed-out sessions to go' });
  const ok = await passkey(t, ctx);
  assert.equal(ok.end.t, 'ready', 'room again once they timed out');
});

// --- the app and the menu bar ---

test('the menu bar status follows the state; quitting says goodbye to the viewer; a second run does not open Setup', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'roost-host-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const app = await host(t, { home });
  await app.waitForCommand(c => c.c === 'status' && c.state === 'needs-setup');
  const status = app.commands.findLast(c => c.c === 'status');
  assert.equal(status.macName, identity(app).macName);
  assert.match(status.setupUrl, /^http:\/\/127\.0\.0\.1:\d+\/\?k=/);
  assert.equal(status.text, 'Finish setting up: add Roost to your authenticator app');

  await app.setupTotp();
  const { v } = await pair(t, app);
  await app.waitForCommand(c => c.c === 'status' && c.state === 'connected' && /is connected$/.test(c.text));

  // The app closing our stdin is how it quits us: the viewer hears why, and the host exits cleanly.
  const exit = await app.stop();
  assert.deepEqual(exit, { code: 0, signal: null });
  assert.equal((await v.next(['bye'], 3000)).reason, 'quit');

  const again = await host(t, { home });
  await again.waitForCommand(c => c.c === 'status' && c.state === 'ready');
  assert.ok(!again.commands.some(c => c.c === 'open-url'), 'Setup opens by itself only on the first run');
  assert.equal((await again.call('state')).devices.length, 1, 'remembered across restarts');
});

test('reset forgets everything: old passkeys and addresses stop working', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  const { v } = await passkey(t, ctx);
  await app.call('reset');
  assert.equal((await v.next(['bye'])).reason, 'removed');
  const after = identity(app);
  assert.notDeepEqual(after.hostId, ctx.hostId);
  assert.notEqual(after.macName, ctx.macName);
  const st = await app.call('state');
  assert.deepEqual([st.devices.length, st.totp.set, st.backup.set], [0, false, false]);
  // Nobody listens at the old address any more.
  await assert.rejects(viewer(t).open({ route: 'passkey', hostId: ctx.hostId, sigKey: ctx.sigKey, timeoutMs: 1500 }), /no offer/);
  const r = await refusal(viewer(t).open({ route: 'passkey', hostId: after.hostId, sigKey: after.sigKey }));
  assert.equal(r.reason, 'not-set-up');
  // The new identity has its own connection certificate at once: pairing links carry its pin and one-tap sign-in
  // is offered, without waiting for a restart.
  await app.setupTotp();
  const { link } = await app.call('pairStart');
  assert.equal(Buffer.from(new URL(link).hash.replace('#pair=', ''), 'base64url').length, 16 + 32 + 16 + 32 + 16, 'link with a pin');
  const again = await pair(t, app);
  assert.equal(again.end.t, 'ready');
  assert.ok(again.v.firstReply.caps.includes('quick'));
});

test('one-tap sign-in: the passkey signs the viewer\'s own certificate up front; replays, old times and other certificates are refused', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  // A good one: the Mac offers "quick", and a passkey over (r, ts, this viewer's fingerprint) is accepted.
  const v = viewer(t, { authenticator: ctx.authn, label: 'One-tap viewer' });
  await v.open({ route: 'passkey', hostId: ctx.hostId, sigKey: ctx.sigKey });
  assert.ok(v.firstReply.caps.includes('quick'));
  const r = randomBytes(16);
  const end = await v.signInQuick({ credentialId: ctx.credentialId, code: () => app.freshCode(), r });
  assert.equal(end.t, 'ready', JSON.stringify(end));
  v.send({ t: 'bye' });
  await app.waitFor(async () => (await app.call('state')).session === null, { what: 'the session to end' });
  await v.close();

  const refusedWith = async (opts, what) => {
    const w = viewer(t, { authenticator: ctx.authn, label: what });
    await w.open({ route: 'passkey', hostId: ctx.hostId, sigKey: ctx.sigKey });
    const res = await w.signInQuick({ credentialId: ctx.credentialId, code: () => app.freshCode(), ...opts });
    await w.close();
    return res;
  };
  // The same r again (a replayed assertion), a time from 10 minutes ago, and a passkey that signed some other
  // certificate (made for a different connection) all fail at factor one.
  for (const [opts, what] of [
    [{ r }, 'replayed r'],
    [{ ts: Date.now() - 10 * 60_000 }, 'stale time'],
    [{ fingerprint: `sha-256 ${Array(32).fill('AB').join(':')}` }, 'another certificate'],
  ]) {
    const res = await refusedWith(opts, what);
    assert.equal(res.t, 'denied', `${what}: ${JSON.stringify(res)}`);
    assert.equal(res.reason, 'bad-proof', what);
  }
});

test('everything on the screen begins to move: a smaller picture at once if the link needs it, but not in Sharp', async (t) => {
  // (Not in a whole session: how fast its first pictures got through says how large the picture is by then.)
  const film = (kbps, quality = 'balanced', guest = false) => {
    const changed = [], s = standIn(quality);
    Object.assign(s, { guest, viewEdge: 1920, media: { bitrate: { target: kbps } }, hub: { captureChanged: () => changed.push(s.captureEdge()) } });
    for (let i = 0; i < 2; i++) Session.prototype.film.call(s);
    return changed;
  };
  assert.deepEqual(film(2500), [960], 'once');
  assert.deepEqual(film(6000), [], 'room for all of it');
  assert.deepEqual(film(2500, 'sharp'), [], 'Sharp keeps its size');
  assert.deepEqual(film(2500, 'balanced', true), []);
  assert.deepEqual(film(undefined), []);
  // The app's event reaches the session (and one that says it is over does nothing).
  const ctx = await pairedHost(t);
  const { app } = ctx;
  const signIn = app.commands.length;
  const { end } = await passkey(t, ctx);
  assert.equal(end.t, 'ready');
  await app.waitForCommand(c => c.c === 'capture' && c.on, { since: signIn });
  app.event({ e: 'film', on: false });
  app.event({ e: 'film', on: true });
  await app.waitForCommand(c => c.c === 'capture' && c.on && c.maxEdge <= 1920, { since: signIn });
});

test('passkeys made before one-tap sign-in (48-byte user handle) still sign in', async (t) => {
  const ctx = await pairedHost(t);
  const legacy = Buffer.from([...ctx.hostId, ...ctx.sigKey]).toString('base64url');
  const { end } = await passkey(t, ctx, { overrides: { userHandle: legacy } });
  assert.equal(end.t, 'ready', JSON.stringify(end));
});

test('the picture is no bigger than the viewer\'s screen, and capture keeps the bitrate the link is carrying', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  const signIn = app.commands.length;
  const { v, end } = await passkey(t, ctx);
  assert.equal(end.t, 'ready');
  // This viewer never said it would report its screen size (an older page), so the picture starts at full size at once.
  const first = await app.waitForCommand(c => c.c === 'capture' && c.on, { since: signIn });
  assert.deepEqual([first.maxEdge, first.fps, first.kbps], [QUALITY.balanced.maxEdge, 30, QUALITY.balanced.kbps]);
  assert.equal(first.maxQp, undefined, 'only Sharp caps the encoder');
  // A phone held upright shows the Mac's picture about 1170 pixels wide.
  let since = app.commands.length;
  v.send({ t: 'view', edge: 1170 });
  const phone = await app.waitForCommand(c => c.c === 'capture' && c.on, { since });
  assert.equal(phone.maxEdge, 1280);
  // Junk and repeats change nothing.
  since = app.commands.length;
  v.send({ t: 'view', edge: 'big' });
  v.send({ t: 'view', edge: 1200 });
  v.send({ t: 'quality', preset: 'fast' });
  const fast = await app.waitForCommand(c => c.c === 'bitrate' && c.maxQp, { since });
  assert.deepEqual([phone.fps, fast.kbps, fast.maxQp], [60, QUALITY.smooth.kbps, 51], 'Smooth\'s old name still works: the same size and frames a second');
  assert.equal(app.commands.slice(since).filter(c => c.c === 'capture').length, 0);
  assert.ok(v.firstReply.caps.includes('fps60') && v.firstReply.caps.includes('view'));
});

test('a larger picture is asked for with room for it on the link, a smaller one as before', () => {
  const room = [], s = Object.assign(Object.create(Session.prototype), {
    quality: 'balanced', viewEdge: 1280, governor: Object.assign(new ResolutionGovernor(), { cap: 960 }), qpLift: 0, qpLiftFor: null,
    media: { bitrate: { makeRoom: least => room.push(least) } }, lastSample: { kbps: 60, fps: 30 },
  });
  let n = 0;
  while (!s._fitSize(1900)) assert.ok(++n < 10, 'grows on a link with room');
  assert.equal(s.captureEdge(), 1280);
  assert.deepEqual(room, [1400], 'down to what 1280 wide needs, no further');
  while (!s._fitSize(900)) assert.ok(++n < 20, 'shrinks on a slow one');
  assert.ok(s.captureEdge() < 1280);
  assert.equal(room.length, 1);
});

test('another quality at the same size goes to the running encoder, with no whole picture; at another size it is a new capture', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  const { v, end } = await passkey(t, ctx, { answerExtra: { view: 1 }, codeExtra: { view: { edge: 1170 } } });
  assert.equal(end.t, 'ready');
  const captures = since => app.commands.slice(since).filter(c => ['capture', 'keyframe'].includes(c.c)).length;
  await app.waitForCommand(c => c.c === 'capture' && c.on);
  await sleep(600); // past the first picture
  let since = app.commands.length;
  v.send({ t: 'quality', preset: 'sharp' });
  const sharp = await app.waitForCommand(c => c.c === 'bitrate' && c.maxQp, { since });
  assert.deepEqual([sharp.kbps, sharp.maxQp], [QUALITY.sharp.kbps, 30]);
  await sleep(200);
  assert.equal(captures(since), 0);
  since = app.commands.length;
  v.send({ t: 'quality', preset: 'balanced' });
  assert.equal((await app.waitForCommand(c => c.c === 'bitrate' && c.maxQp, { since })).maxQp, 51, 'and the cap goes with Sharp');
  assert.equal(captures(since), 0);
  // A screen large enough to show the difference in size.
  v.send({ t: 'view', edge: 3000 });
  await app.waitForCommand(c => c.c === 'capture' && c.maxEdge === QUALITY.balanced.maxEdge, { since });
  since = app.commands.length;
  v.send({ t: 'quality', preset: 'sharp' });
  const big = await app.waitForCommand(c => c.c === 'capture' && c.on, { since });
  assert.deepEqual([big.maxEdge, big.maxQp], [QUALITY.sharp.maxEdge, 30]);
});

test('a viewer that says it reports its screen size at once gets its first picture at that size', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  const signIn = app.commands.length;
  const { v, end } = await passkey(t, ctx, { answerExtra: { view: 1 } });
  assert.equal(end.t, 'ready');
  v.send({ t: 'view', edge: 1170 });
  const first = await app.waitForCommand(c => c.c === 'capture' && c.on, { since: signIn });
  assert.equal(first.maxEdge, 1280, 'no full-size picture first');
  assert.equal(first.fps, 60, 'and at that size Balanced\'s start has room for 60 frames a second at once');
  await sleep(500);
  assert.equal(app.commands.slice(signIn).filter(c => c.c === 'capture' && c.on).length, 1, 'and no second start');
});

test('a phone turned on a slow link keeps its picture size: the larger one waits until the link has room', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  const signIn = app.commands.length;
  const { v, end } = await passkey(t, ctx, { answerExtra: { view: 1 }, codeExtra: { view: { edge: 1170, kbps: 2000 } } });
  assert.equal(end.t, 'ready');
  const first = await app.waitForCommand(c => c.c === 'capture' && c.on, { since: signIn });
  assert.equal(first.maxEdge, 1280);
  v.send({ t: 'view', edge: 1900 });
  await sleep(500);
  assert.ok(app.commands.slice(signIn).filter(c => c.c === 'capture' && c.on).every(c => c.maxEdge <= 1280), 'not 1920 for two readings and back');
});

test('a screen size sent with the sign-in (as last time) starts the picture the moment it completes, at that size and link', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  const signIn = app.commands.length;
  const { v, end } = await passkey(t, ctx, { answerExtra: { view: 1 }, codeExtra: { view: { edge: 1170, kbps: 2000 } } });
  assert.equal(end.t, 'ready');
  // No waiting for the viewer's own 'view' (it would come a round trip later).
  const first = await app.waitForCommand(c => c.c === 'capture' && c.on, { since: signIn, timeoutMs: 300 });
  assert.equal(first.maxEdge, 1280, 'at the size it gave');
  assert.equal(first.kbps, 1700, 'and below the link it remembers');
  // The viewer's own first 'view', the same: nothing restarts.
  v.send({ t: 'view', edge: 1170, kbps: 2000 });
  await sleep(300);
  assert.equal(app.commands.slice(signIn).filter(c => c.c === 'capture' && c.on).length, 1, 'no second start');
  // Junk in that field is ignored (the PC waits for the real 'view' as before).
  const ctx2 = await pairedHost(t);
  const since2 = ctx2.app.commands.length;
  const { end: end2 } = await passkey(t, ctx2, { answerExtra: { view: 1 }, codeExtra: { view: { edge: 'huge' } } });
  assert.equal(end2.t, 'ready');
  await sleep(150);
  assert.equal(ctx2.app.commands.slice(since2).filter(c => c.c === 'capture' && c.on).length, 0, 'still waiting for the real one');
});

test('a slow link remembered from last time: its first picture has the size that link carries, and only that one', async (t) => {
  for (const [kbps, edge] of [[1000, 960], [600, 960], [400, 640], [1200, 960], [1800, 1280]]) {
    const ctx = await pairedHost(t), since = ctx.app.commands.length;
    const { v, end } = await passkey(t, ctx, { answerExtra: { view: 1 }, codeExtra: { view: { edge: 1170, kbps } } });
    assert.equal(end.t, 'ready');
    const first = await ctx.app.waitForCommand(c => c.c === 'capture' && c.on, { since, timeoutMs: 300 });
    assert.equal(first.maxEdge, edge, `${kbps} kbit/s`);
    v.send({ t: 'view', edge: 1170, kbps });
    await sleep(200);
    assert.equal(ctx.app.commands.slice(since).filter(c => c.c === 'capture' && c.on).length, 1, 'one start');
  }
});

test('a phone that draws the pointer itself and says so with the sign-in: one start, without the pointer', async (t) => {
  // host.log, 26 December 2026: said only after the sign-in, the capture was stopped and started again 0.12 s in.
  const starts = (app, since) => app.commands.slice(since).filter(c => c.c === 'capture' && c.on).map(c => c.pointer);
  for (const [early, want] of [[{ edge: 1170, pointer: false }, [false]], [{ edge: 1170 }, [undefined, false]]]) {
    const ctx = await pairedHost(t), since = ctx.app.commands.length;
    const { v, end } = await passkey(t, ctx, { answerExtra: { view: 1 }, codeExtra: { view: early } });
    assert.equal(end.t, 'ready');
    v.send({ t: 'view', edge: 1170, pointer: false }); // the viewer's own, right after
    await sleep(300);
    assert.deepEqual(starts(ctx.app, since), want, JSON.stringify(early));
  }
});

test('a viewer with a quality of its own: one start, at its size and quality, however the two arrive', async (t) => {
  // host.log, December 2026: a Chromebook on Smooth. Its quality came right after the sign-in, just before its screen
  // size: the picture started 1920 pixels wide, and again at 1280 some 30 ms later, both full pictures on their way.
  const starts = (app, since) => app.commands.slice(since).filter(c => c.c === 'capture' && c.on).map(c => [c.maxEdge, c.kbps]);
  const smooth = QUALITY.smooth.kbps;
  const ctx = await pairedHost(t);
  let since = ctx.app.commands.length;
  const { v, end } = await passkey(t, ctx, { answerExtra: { view: 1 } });
  assert.equal(end.quality, 'balanced');
  v.send({ t: 'quality', preset: 'smooth' });
  await sleep(100);
  assert.deepEqual(starts(ctx.app, since), [], 'still waiting for the size');
  v.send({ t: 'view', edge: 1170 });
  await sleep(600);
  t.diagnostic(`quality, then size: ${JSON.stringify(starts(ctx.app, since))}`);
  assert.deepEqual(starts(ctx.app, since), [[1280, smooth]]);
  // With the sign-in, as a newer viewer says both: one start, and 'ready' says the quality is the viewer's already.
  const ctx2 = await pairedHost(t);
  since = ctx2.app.commands.length;
  const two = await passkey(t, ctx2, { answerExtra: { view: 1 }, codeExtra: { view: { edge: 1170, quality: 'smooth' } } });
  assert.equal(two.end.quality, 'smooth');
  await sleep(600);
  assert.deepEqual(starts(ctx2.app, since), [[1280, smooth]]);
  // The quality alone (a window not seen before), and one that doesn't exist.
  const ctx3 = await pairedHost(t);
  since = ctx3.app.commands.length;
  const three = await passkey(t, ctx3, { answerExtra: { view: 1 }, codeExtra: { view: { quality: 'smooth' } } });
  assert.equal(three.end.quality, 'smooth');
  three.v.send({ t: 'view', edge: 1170 });
  await sleep(600);
  assert.deepEqual(starts(ctx3.app, since), [[1280, smooth]]);
  const ctx4 = await pairedHost(t);
  assert.equal((await passkey(t, ctx4, { codeExtra: { view: { edge: 1170, quality: 'toString' } } })).end.quality, 'balanced');
});

test('an added site: pairing and signing in there work; removing the site removes its devices', async (t) => {
  const app = await host(t);
  await app.setupTotp();
  const MINE = 'https://perch.example.org';
  // Not accepted yet: pairing from that site is refused.
  const { link } = await app.call('pairStart');
  const p0 = parsePairLink(link);
  const mine = new SoftAuthenticator({ rpId: 'perch.example.org', origin: MINE });
  const v0 = viewer(t, { authenticator: mine });
  await v0.open({ route: 'pair', hostId: p0.hostId, sigKey: p0.sigKey, pairId: p0.pairId });
  const refused = await v0.signInPair({ pairId: p0.pairId, pairSecret: p0.pairSecret, code: () => app.freshCode(), origin: MINE });
  assert.deepEqual([refused.t, refused.reason], ['denied', 'origin']);
  await v0.close();

  await assert.rejects(app.call('siteAdd', 'https://10.0.0.1/x'), /domain name/);
  assert.deepEqual(await app.call('siteAdd', `${MINE}/perch/`), { origin: MINE, url: `${MINE}/perch/connect.html` });
  const made = await app.call('pairStart', MINE);
  assert.ok(made.link.startsWith(`${MINE}/perch/connect.html#pair=`));
  const p = parsePairLink(made.link);
  const v = viewer(t, { authenticator: mine, label: 'My own site' });
  await v.open({ route: 'pair', hostId: p.hostId, sigKey: p.sigKey, pairId: p.pairId });
  const end = await v.signInPair({ pairId: p.pairId, pairSecret: p.pairSecret, code: () => app.freshCode(), origin: MINE });
  assert.equal(end.t, 'ready', JSON.stringify(end));
  const st = await app.call('state');
  assert.deepEqual(st.devices.map(d => [d.label, d.site]), [['My own site', 'perch.example.org']]);
  // Removing the site ends the session and removes the device paired there.
  assert.deepEqual(await app.call('siteRemove', MINE), { removedDevices: 1 });
  assert.equal((await v.next(['bye'])).reason, 'removed');
  assert.equal((await app.call('state')).devices.length, 0);
  await assert.rejects(app.call('siteRemove', TEST_ORIGIN), /can’t be removed/);
});

test('lock on disconnect and the privacy curtain: the app is told when the owner switched them on', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  // Off by default: a session starts without the curtain, and ending it locks nothing.
  let first = await passkey(t, ctx);
  assert.equal(app.commands.filter(c => c.c === 'session' && c.active).at(-1).curtain, false);
  first.v.send({ t: 'bye' });
  await app.waitFor(async () => (await app.call('state')).session === null, { what: 'session over' });
  assert.equal(app.commands.some(c => c.c === 'lock'), false);

  await app.call('updateSettings', { lockOnDisconnect: true, curtain: true });
  const { v } = await passkey(t, ctx);
  assert.equal(app.commands.filter(c => c.c === 'session' && c.active).at(-1).curtain, true);
  // Switching the curtain off mid-session lowers it at once.
  let since = app.commands.length;
  await app.call('updateSettings', { curtain: false });
  assert.equal((await app.waitForCommand(c => c.c === 'session' && c.active, { since })).curtain, false);
  // Another of the owner's devices taking over doesn't lock the Mac; the last one leaving does.
  since = app.commands.length;
  const second = await passkey(t, ctx, { label: 'Second device' });
  assert.equal((await v.next(['bye'])).reason, 'signed-in-elsewhere');
  for (let i = 0; i < 50 && !app.inputs.some(i => i.ev.t === 'rel'); i++) await new Promise(r => setTimeout(r, 20));
  assert.ok(app.inputs.some(i => i.ev.t === 'rel'), 'what the first held down is let go');
  assert.equal(app.commands.slice(since).some(c => c.c === 'lock'), false);
  second.v.send({ t: 'bye' });
  await app.waitForCommand(c => c.c === 'lock', { since });
  const tail = app.commands.slice(since).map(c => c.c);
  assert.ok(tail.lastIndexOf('lock') > tail.lastIndexOf('session'), 'locked after the session ended');
  assert.deepEqual(app.commands.slice(since).filter(c => c.c === 'session' && !c.active).map(c => c.lock), [true], 'and the app told so: a hidden screen stays black until then');

  // With a guest watching it is locked behind the last guest, unless the owner is back by then.
  const b = Buffer.from(new URL((await app.call('guestStart', 30)).link).hash.replace('#guest=', ''), 'base64url');
  const g = { guestId: new Uint8Array(b.subarray(0, 16)), guestSecret: new Uint8Array(b.subarray(16, 48)) };
  const guest = viewer(t, { label: 'Guest' });
  await guest.open({ route: 'guest', ...g });
  assert.equal((await guest.signInGuest({ guestSecret: g.guestSecret })).t, 'ready');
  const owner = await passkey(t, ctx);
  since = app.commands.length;
  owner.v.send({ t: 'bye' });
  await app.waitForCommand(c => c.c === 'session' && c.route === 'guest', { since });
  assert.equal(app.commands.slice(since).some(c => c.c === 'lock'), false, 'not while the guest watches');
  guest.send({ t: 'bye' });
  await app.waitForCommand(c => c.c === 'lock', { since });
});

test('hide the PC: one button, off until pressed, for this session; back after a drop, undone at the PC', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  const { v, end } = await passkey(t, ctx);
  assert.equal(end.hide.on, false, 'nothing is hidden unless asked');
  const cmd = (c, since) => app.waitForCommand(x => x.c === c, { since });
  const status = async (who, ok) => { for (;;) { const m = await who.next(['status']); if (m.hide && ok(m.hide)) return; } };
  let since = app.commands.length;
  v.send({ t: 'hide', on: true });
  assert.equal((await cmd('session', since)).curtain, true);
  assert.equal((await cmd('audio-levels', since)).speakers, 0);
  await status(v, h => h.on);
  const s = (await app.call('state')).settings;
  assert.equal(s.curtain, false, 'the setting is left alone');
  assert.equal(s.macSpeakers, 1);
  // A slider moved meanwhile doesn't bring the speakers back.
  since = app.commands.length;
  v.send({ t: 'levels', stream: 1.2, speakers: 0.5 });
  assert.equal((await cmd('audio-levels', since)).speakers, 0);
  // Gone and straight back: still hidden, as they believe it is.
  v.send({ t: 'bye' });
  await app.waitFor(async () => (await app.call('state')).session === null, { what: 'session over' });
  since = app.commands.length;
  const again = await passkey(t, ctx);
  assert.equal(again.end.hide.on, true);
  assert.equal(app.commands.slice(since).filter(c => c.c === 'session' && c.active).at(-1).curtain, true);
  // Esc three times at the PC: the screen is back already; the sound comes back with it, and the viewer is told.
  since = app.commands.length;
  app.event({ e: 'curtain', up: false, lifted: true });
  assert.equal((await cmd('audio-levels', since)).speakers, 0.5);
  await status(again.v, h => !h.on);
  // Junk is ignored.
  since = app.commands.length;
  again.v.send({ t: 'hide', on: 'yes' });
  again.v.send({ t: 'hide', on: true });
  await cmd('session', since);
  // A screen that could not be blacked out is never called hidden without saying so.
  app.event({ e: 'curtain', up: false, requested: true });
  await status(again.v, h => h.on && h.failed);
});

test('stay black: a hidden PC stays black and silent after its session, until Esc at the PC or a viewer shows it', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  const started = since => app.commands.slice(since).filter(c => c.c === 'session' && c.active).at(-1);
  const over = () => app.waitFor(async () => (await app.call('state')).session === null, { what: 'session over' });
  // Off: the app is told that nothing stays.
  let since = app.commands.length;
  let s = await passkey(t, ctx);
  assert.equal(started(since).stay, false);
  s.v.send({ t: 'hide', on: true });
  await app.waitForCommand(c => c.c === 'session' && c.curtain === true && c.stay === false, { since });
  // On, in the middle of a session: the app knows before anything can drop.
  await app.call('updateSettings', { hideStay: true });
  const told = await app.waitForCommand(c => c.c === 'session' && c.stay === true, { since });
  assert.equal(told.curtain, true);
  if ('speakers' in told) assert.equal(told.speakers, 0, 'silent before anything else');
  s.v.send({ t: 'bye' });
  await over();
  // Much later: still hidden, for the viewer too, who can show it.
  app.hub && (app.hub.hideLeftAt -= 60 * 60_000);
  since = app.commands.length;
  s = await passkey(t, ctx);
  assert.equal(s.end.hide.on, true);
  assert.deepEqual([started(since).curtain, started(since).stay], [true, true]);
  since = app.commands.length;
  s.v.send({ t: 'hide', on: false });
  await app.waitForCommand(c => c.c === 'session' && c.curtain === false && c.stay === false, { since });
  s.v.send({ t: 'hide', on: true });
  await app.waitForCommand(c => c.c === 'session' && c.stay === true, { since });
  s.v.send({ t: 'bye' });
  await over();
  // Esc three times at the PC with nobody connected: shown, and the next session isn't hidden.
  app.event({ e: 'curtain', up: false, lifted: true });
  await new Promise(r => setTimeout(r, 100));
  since = app.commands.length;
  s = await passkey(t, ctx);
  assert.equal(s.end.hide.on, false);
  assert.equal(started(since).curtain, false);
  await assert.rejects(app.call('updateSettings', { hideStay: 'yes' }), /true or false/);
});

test('guest link: watch only, alongside the owner or alone; ends when stopped or when it runs out', async (t) => {
  const ctx = await pairedHost(t, { streamAlways: true });
  const { app } = ctx;
  const parse = link => {
    const b = Buffer.from(new URL(link).hash.replace('#guest=', ''), 'base64url');
    return { guestId: new Uint8Array(b.subarray(0, 16)), guestSecret: new Uint8Array(b.subarray(16, 48)), pin: b.subarray(48) };
  };
  // No link yet: nobody is listening for guests.
  const made = await app.call('guestStart', 30);
  const g = parse(made.link);
  assert.equal(g.pin.length, 16, 'the link carries the Mac\'s certificate pin, and nothing else about the Mac');
  assert.equal((await app.call('state')).guest.watching, 0);

  // A wrong secret is refused; the right one gets a view-only session with picture and sound.
  const bad = viewer(t, { label: 'Wrong link' });
  await bad.open({ route: 'guest', guestId: g.guestId, guestSecret: g.guestSecret });
  const refused = await bad.signInGuest({ guestSecret: new Uint8Array(32) });
  assert.deepEqual([refused.t, refused.reason], ['denied', 'bad-link']);
  await bad.close();

  const guest = viewer(t, { label: 'Guest' });
  await guest.open({ route: 'guest', guestId: g.guestId, guestSecret: g.guestSecret });
  const ready = await guest.signInGuest({ guestSecret: g.guestSecret });
  assert.deepEqual([ready.t, ready.guest, ready.input], ['ready', true, false]);
  await app.waitFor(() => guest.media.video > 20 && guest.media.audio > 5, { what: 'picture and sound for the guest' });
  assert.equal((await app.call('state')).guest.watching, 1);
  assert.equal((await app.call('state')).session, null, 'a guest is not the owner\'s session');

  // Nothing a guest sends can touch the Mac.
  const before = app.inputs.length, cmds = app.commands.length;
  guest.sendInput({ t: 'k', c: 'KeyA', k: 'a', d: true, m: 0 });
  guest.sendInput({ t: 'b', b: 0, d: true, x: 0.5, y: 0.5, n: 1 });
  guest.send({ t: 'quality', preset: 'sharp' });
  guest.send({ t: 'display', id: 2 });
  await new Promise(r => setTimeout(r, 400));
  assert.equal(app.inputs.length, before, 'no input from a guest');
  assert.equal(app.commands.slice(cmds).some(c => c.c === 'capture'), false, 'a guest can\'t change what is shown');

  // The owner signs in too: both get the picture, only the owner controls, and the guest stays when the owner leaves.
  const owner = await passkey(t, ctx);
  assert.equal(owner.end.t, 'ready');
  const v0 = guest.media.video;
  await app.waitFor(() => owner.v.media.video > 20 && guest.media.video > v0 + 20, { what: 'picture for both' });
  owner.v.sendInput({ t: 'k', c: 'KeyB', k: 'b', d: true, m: 0 });
  await app.waitFor(() => app.inputs.some(i => i.ev.c === 'KeyB'), { what: 'the owner\'s key' });
  // The owner shows one window on the second display, then leaves: the guest keeps seeing just that window.
  owner.v.send({ t: 'display', id: 2 });
  await app.waitForCommand(c => c.c === 'capture' && c.display === 2);
  owner.v.send({ t: 'window', id: 7 });
  await app.waitForCommand(c => c.c === 'capture' && c.window === 7);
  const beforeBye = app.commands.length;
  owner.v.send({ t: 'bye' });
  await app.waitFor(async () => (await app.call('state')).session === null, { what: 'the owner to leave' });
  const v1 = guest.media.video;
  await app.waitFor(() => guest.media.video > v1 + 20, { what: 'the guest still watching' });
  const kept = app.commands.slice(beforeBye).filter(c => c.c === 'capture').at(-1);
  assert.deepEqual([kept?.on, kept?.display, kept?.window], [true, 2, 7], 'the guest sees no more than the owner was showing');

  // Stopping the link disconnects the guest and stops the picture; the link no longer works.
  await app.call('guestStop');
  assert.equal((await guest.next(['bye'])).reason, 'removed');
  await app.waitForCommand(c => c.c === 'capture' && c.on === false);
  await assert.rejects(viewer(t).open({ route: 'guest', guestId: g.guestId, guestSecret: g.guestSecret, timeoutMs: 1500 }), /no offer/);

  // A link that runs out does the same by itself.
  const short = parse((await app.call('guestStart', 1)).link);
  const late = viewer(t, { label: 'Late guest' });
  await late.open({ route: 'guest', guestId: short.guestId, guestSecret: short.guestSecret });
  assert.equal((await late.signInGuest({ guestSecret: short.guestSecret })).t, 'ready');
  await app.advance(61_000);
  assert.equal((await app.call('state')).guest, null);
});

test('another resolution in mid-session: captured anew, once', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  const s = await passkey(t, ctx);
  assert.equal(s.end.t, 'ready');
  await app.waitForCommand(c => c.c === 'capture' && c.on);
  const list = (await app.call('state')).displays ?? app.hello?.displays;
  const own = app.commands.filter(c => c.c === 'capture').at(-1).display;
  const base = (list ?? [{ id: own, name: 'One', main: true, x: 0, y: 0, width: 1470, height: 956 }]).map(d => ({ ...d }));
  app.event({ e: 'displays', displays: base });
  await new Promise(r => setTimeout(r, 100));
  const n = app.commands.length, asked = () => app.commands.slice(n).filter(c => c.c === 'capture').length;
  app.event({ e: 'displays', displays: base });
  await new Promise(r => setTimeout(r, 200));
  assert.equal(asked(), 0, 'the same displays: nothing');
  app.event({ e: 'displays', displays: base.map(d => d.id === own ? { ...d, width: 1280, height: 720 } : d) });
  await app.waitFor(() => asked() === 1, { what: 'a capture of the new size' });
});

test('guests left with the one window the owner showed see that and no more: back after a drop, joining later, or once it is closed', async (t) => {
  const ctx = await pairedHost(t, { streamAlways: true });
  const { app } = ctx;
  const b = Buffer.from(new URL((await app.call('guestStart', 30)).link).hash.replace('#guest=', ''), 'base64url');
  const g = { guestId: new Uint8Array(b.subarray(0, 16)), guestSecret: new Uint8Array(b.subarray(16, 48)) };
  const join = async label => {
    const v = viewer(t, { label });
    await v.open({ route: 'guest', ...g });
    assert.equal((await v.signInGuest({ guestSecret: g.guestSecret })).t, 'ready');
    return v;
  };
  const shown = from => { const c = app.commands.slice(from).filter(c => c.c === 'capture' && c.on).at(-1); return [c?.display, c?.window, c?.only]; };
  const first = await join('First');
  const owner = await passkey(t, ctx);
  owner.v.send({ t: 'window', id: 7 });
  await app.waitForCommand(c => c.c === 'capture' && c.window === 7);
  assert.equal(shown(0)[2], true, 'with a link out, that window or nothing');
  let n = app.commands.length;
  owner.v.send({ t: 'bye' });
  await app.waitFor(() => shown(n)[1], { what: 'the picture for the guest' });
  assert.deepEqual(shown(n), [1, 7, true]);

  // The only guest drops out and is back, alone.
  await first.close();
  await app.waitForCommand(c => c.c === 'capture' && c.on === false);
  n = app.commands.length;
  const again = await join('Back again');
  await app.waitFor(() => shown(n)[0], { what: 'the picture again' });
  assert.deepEqual(shown(n), [1, 7, true], 'not the whole screen');
  // Another joins, and is the only one left.
  const second = await join('Second');
  n = app.commands.length;
  await again.close();
  await app.waitFor(() => shown(n)[0], { what: 'the picture for the second' });
  assert.deepEqual(shown(n), [1, 7, true]);

  // The owner is back (another device, or after a drop): still the one window, as nobody chose the whole screen. Then
  // the guest goes just before the owner does, and comes back: still no more.
  n = app.commands.length;
  const back = await passkey(t, ctx);
  await app.waitFor(() => shown(n)[0], { what: 'the picture for the owner' });
  assert.deepEqual(shown(n), [1, 7, true]);
  await second.close();
  await app.waitFor(async () => (await app.call('state')).guest.watching === 0, { what: 'no guest' });
  back.v.send({ t: 'bye' });
  await app.waitFor(async () => (await app.call('state')).session === null, { what: 'the owner to leave' });
  n = app.commands.length;
  const last = await join('Last');
  await app.waitFor(() => shown(n)[0], { what: 'the picture for the last' });
  assert.deepEqual(shown(n), [1, 7, true]);
  // A new link doesn't show more to who is still watching.
  await app.call('guestStart', 30);
  app.event({ e: 'permissions', screen: true, accessibility: true });
  assert.ok(app.commands.slice(n).filter(c => c.c === 'capture' && c.on).every(c => c.window === 7 && c.only));

  // No display at all for a moment (the lid closed), then again: their window again.
  const { displays } = await app.call('state');
  app.event({ e: 'displays', displays: [] });
  n = app.commands.length;
  app.event({ e: 'displays', displays });
  await app.waitFor(() => shown(n)[0], { what: 'the window again' });
  assert.deepEqual(shown(n), [1, 7, true]);

  // The window is closed: that was it, for the link too.
  n = app.commands.length;
  app.event({ e: 'window-gone', window: 7 });
  assert.equal((await last.next(['bye'])).reason, 'removed');
  assert.equal(shown(n)[0], undefined, 'nothing is asked for again on the way out');
  await app.waitFor(async () => !(await app.call('state')).guest, { what: 'the link to stop' });
  assert.match((await app.call('state')).activity.map(a => a.text).join('\n'), /the window it showed was closed/);
});

test('the one window shown is closed with a guest link out: the link is over, the owner gets the whole display', async (t) => {
  const ctx = await pairedHost(t, { streamAlways: true });
  const { app } = ctx;
  const owner = await passkey(t, ctx);
  owner.v.send({ t: 'window', id: 7 });
  const c = await app.waitForCommand(c => c.c === 'capture' && c.window === 7);
  assert.equal(c?.only, undefined, 'no link: the app shows the whole display by itself');
  let n = app.commands.length;
  const captures = () => app.commands.slice(n).filter(c => c.c === 'capture' && c.on);
  const b = Buffer.from(new URL((await app.call('guestStart', 30)).link).hash.replace('#guest=', ''), 'base64url');
  await app.waitFor(() => captures().some(c => c.window === 7 && c.only), { what: 'that window or nothing' });
  const guest = viewer(t, { label: 'Guest' });
  const guestSecret = new Uint8Array(b.subarray(16, 48));
  await guest.open({ route: 'guest', guestId: new Uint8Array(b.subarray(0, 16)), guestSecret });
  assert.equal((await guest.signInGuest({ guestSecret })).t, 'ready');
  n = app.commands.length;
  app.event({ e: 'window-gone', window: 7 });
  assert.equal((await guest.next(['bye'])).reason, 'removed');
  await app.waitFor(() => captures().length > 0, { what: 'the picture for the owner' });
  assert.deepEqual(captures().map(c => [c.window, c.only]), [[undefined, undefined]]);
  assert.equal((await app.call('state')).guest, null);
  assert.ok((await app.call('state')).session, 'the owner stays');
});

test('guests left with the second display see no other once it is unplugged', async (t) => {
  const ctx = await pairedHost(t, { streamAlways: true });
  const { app } = ctx;
  const b = Buffer.from(new URL((await app.call('guestStart', 30)).link).hash.replace('#guest=', ''), 'base64url');
  const g = { guestId: new Uint8Array(b.subarray(0, 16)), guestSecret: new Uint8Array(b.subarray(16, 48)) };
  const guest = viewer(t, { label: 'Guest' });
  await guest.open({ route: 'guest', ...g });
  assert.equal((await guest.signInGuest({ guestSecret: g.guestSecret })).t, 'ready');
  const owner = await passkey(t, ctx);
  owner.v.send({ t: 'display', id: 2 });
  await app.waitForCommand(c => c.c === 'capture' && c.display === 2);
  owner.v.send({ t: 'bye' });
  await app.waitForCommand(c => c.c === 'capture' && c.display === 2 && c.only);
  const n = app.commands.length;
  const one = { id: 1, name: 'One', main: true, x: 0, y: 0, width: 1470, height: 956 };
  // Asleep for a moment: theirs again once it is back.
  app.event({ e: 'displays', displays: [one] });
  app.event({ e: 'displays', displays: [one, { ...one, id: 2, main: false, x: 1470 }] });
  await app.waitFor(() => app.commands.slice(n).some(c => c.c === 'capture'), { what: 'the display that is back' });
  assert.ok(app.commands.slice(n).filter(c => c.c === 'capture').every(c => c.display === 2 && c.only && c.raise === false));
  assert.ok((await app.call('state')).guest, 'the link goes on');
  const asked = () => app.commands.slice(n).filter(c => c.c === 'capture').length;
  assert.equal(asked(), 1, 'once');
  // Gone and back before the app could say so: asked for again.
  app.event({ e: 'display-gone', display: 2 });
  await app.waitFor(() => asked() === 2, { what: 'the display to be asked for again' });
  app.event({ e: 'displays', displays: [one] });
  assert.equal((await guest.next(['bye'], 20_000)).reason, 'removed');
  assert.ok(!app.commands.slice(n).some(c => c.c === 'capture' && c.on && c.display !== 2), 'never the other display');
  assert.equal((await app.call('state')).guest, null);
});

test('sign-in security switches: a passkey, the backup password or a pairing link alone, when the owner says so', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  // With the code on (the default), a passkey is followed by the code step.
  let s = await passkey(t, ctx);
  assert.equal(s.end.t, 'ready');
  assert.ok(s.v.all.some(m => m.t === 'totp'), 'asked for the code');
  s.v.send({ t: 'bye' });
  await app.waitFor(async () => !(await app.call('state')).session, { what: 'session over' });
  // Off: the passkey alone signs in, with no code step.
  await app.call('updateSettings', { codeWithPasskey: false });
  s = await passkey(t, ctx, { code: '000000' });
  assert.equal(s.end.t, 'ready');
  assert.ok(!s.v.all.some(m => m.t === 'totp'), 'no code step');
  assert.match((await app.call('state')).activity.map(a => a.text).join('\n'), /No 6-digit code after a passkey/);
  s.v.send({ t: 'bye' });
  await app.waitFor(async () => !(await app.call('state')).session, { what: 'session over' });

  // The backup password alone.
  await setBackupPassword(app, 'correct horse battery staple');
  await app.call('updateSettings', { backupOn: true, codeWithBackup: false });
  const b = viewer(t, { label: 'Backup viewer' });
  await b.open({ route: 'backup', macName: (await app.call('state')).macName });
  const bEnd = await b.signInBackup({ password: 'correct horse battery staple', code: '000000' });
  assert.equal(bEnd.t, 'ready');
  assert.ok(!b.all.some(m => m.t === 'totp'));
  b.send({ t: 'bye' });
  await app.waitFor(async () => !(await app.call('state')).session, { what: 'session over' });

  // A pairing link alone: the new device is saved without a code.
  await app.call('updateSettings', { codeWithPairing: false });
  const before = (await app.call('state')).devices.length;
  const made = await pair(t, app, { label: 'New device' });
  const p = made.v, pEnd = made.end;
  assert.equal(pEnd.t, 'ready');
  assert.ok(p.paired, 'paired');
  assert.equal((await app.call('state')).devices.length, before + 1);

  // Codes back on need the authenticator app; switching them all off makes the app optional.
  await app.call('updateSettings', { codeWithPasskey: true, codeWithBackup: true, codeWithPairing: true });
  assert.equal((await app.call('state')).settings.codeWithPasskey, true);
});

test('H.264 profile: Constrained High when the viewer agrees to it, Baseline otherwise (and for everyone once a guest needs it)', async (t) => {
  const ctx = await pairedHost(t);
  const { app } = ctx;
  // This test viewer only decodes Constrained Baseline (soft-viewer.mjs), so it gets Baseline.
  const signIn = app.commands.length;
  let s = await passkey(t, ctx);
  assert.equal(s.end.t, 'ready');
  assert.equal((await app.waitForCommand(c => c.c === 'capture' && c.on, { since: signIn })).profile, 'baseline');
  s.v.send({ t: 'bye' });
  await app.waitFor(async () => !(await app.call('state')).session, { what: 'session over' });
  // One that offers High too gets High.
  const again = app.commands.length;
  s = await passkey(t, ctx, { label: 'High viewer', high: true });
  assert.equal(s.end.t, 'ready');
  assert.equal((await app.waitForCommand(c => c.c === 'capture' && c.on, { since: again })).profile, 'high');
  await app.waitFor(() => s.v.media.video > 10, { what: 'video for the High viewer' });
  // A guest whose browser only has Baseline joins: the one shared picture goes back to Baseline.
  const g = (await app.call('guestStart', 30)).link;
  const b = Buffer.from(new URL(g).hash.replace('#guest=', ''), 'base64url');
  const guest = viewer(t, { label: 'Baseline guest' });
  await guest.open({ route: 'guest', guestId: new Uint8Array(b.subarray(0, 16)), guestSecret: new Uint8Array(b.subarray(16, 48)) });
  const since = app.commands.length;
  assert.equal((await guest.signInGuest({ guestSecret: new Uint8Array(b.subarray(16, 48)) })).t, 'ready');
  const back = await app.waitForCommand(c => c.c === 'capture' && c.on, { since });
  assert.equal(back.profile, 'baseline');
});

test('Sharp keeps its picture size on a slow link; the other presets step down', () => {
  // The size logic alone, on a stand-in for a session: a link carrying 400 kbit/s, read twice (two status periods).
  const sizeFor = (quality) => {
    const s = standIn(quality);
    for (let i = 0; i < 2; i++) if (!s._holdsSize()) s.governor.update(400, s.wantedEdge());
    return [s.captureEdge(), s.captureMaxQp()];
  };
  assert.deepEqual(sizeFor('balanced'), [640, undefined], 'Balanced gets a smaller picture');
  assert.deepEqual(sizeFor('sharp'), [QUALITY.sharp.maxEdge, 30], 'Sharp keeps every pixel and caps the blur');
});

// A stand-in for a session with the picture-sizing methods only.
function standIn(quality) {
  const s = { quality, viewEdge: null, governor: new ResolutionGovernor(), qpLift: 0, qpLiftFor: null };
  for (const name of ['wantedEdge', 'captureEdge', 'captureMaxQp', '_preset', '_holdsSize', '_adjustQp', '_carriesFull', '_fitSharp', '_followLink']) s[name] = Session.prototype[name].bind(s);
  return s;
}

test('Sharp on a link too slow for its detail: the cap gives way, then the size; both come back when frames flow', () => {
  const s = standIn('sharp');
  const period = (fps, kbps, target) => s._adjustQp({ fps, kbps, target });
  // A still screen sends few frames but never fills the link: full detail stays.
  assert.equal(period(1, 200, 1000), false);
  assert.equal(s.captureMaxQp(), 30);
  // A busy screen on a full 1 Mbit/s link, 3 frames a second: the cap gives way a step each period, the size held.
  const caps = [];
  for (let i = 0; i < 3; i++) { assert.equal(period(3, 950, 1000), true); caps.push(s.captureMaxQp()); }
  assert.deepEqual(caps, [37, 44, undefined]);
  assert.equal(s._holdsSize(), false, 'with no cap left, the size may follow the link');
  assert.equal(period(3, 950, 1000), false, 'nothing further to give');
  // A smaller picture: frames flow, but the cap stays off until the full size is back.
  s.governor.update(500, s.wantedEdge());
  s.governor.update(500, s.wantedEdge());
  assert.ok(s.captureEdge() < QUALITY.sharp.maxEdge);
  assert.equal(period(28, 480, 500), false);
  // The link recovers and the size with it: the detail comes back a step at a time.
  s.governor.cap = null;
  const back = [];
  for (let i = 0; i < 8 && s.captureMaxQp() !== 30; i++) { period(30, 4000, 8000); back.push(s.captureMaxQp()); }
  assert.deepEqual(back, [48, 45, 42, 39, 36, 33, 30]);
  assert.equal(s._holdsSize(), true);
  // Balanced and Smooth have no cap to move.
  const b = standIn('balanced');
  assert.equal(b._adjustQp({ fps: 2, kbps: 950, target: 1000 }), false);
  assert.equal(b.captureMaxQp(), undefined);
});

test('Sharp chosen on a link known to be too slow for it: no cap and the size that fits, at once, and all of it back once the link carries it', () => {
  const at = kbps => { const s = standIn('sharp'); s.viewEdge = 1280; s.media = { bitrate: { target: kbps } }; s._fitSharp(); return s; };
  const s = at(540);
  assert.deepEqual([s.captureEdge(), s.captureMaxQp()], [960, undefined]);
  // Small pictures flow: that is no reason for the full size and detail.
  for (let i = 0; i < 5; i++) s._adjustQp({ fps: 30, kbps: 400, target: 540 });
  assert.deepEqual([s.captureEdge(), s.captureMaxQp()], [960, undefined]);
  // The link is well again, the size first: the detail with it, not a step every two seconds.
  s.media.bitrate.target = 6000;
  s._adjustQp({ fps: 30, kbps: 400, target: 6000 });
  assert.equal(s.captureMaxQp(), undefined, 'not before the size');
  s.governor.cap = null;
  assert.equal(s._adjustQp({ fps: 12, kbps: 400, target: 6000 }), true);
  assert.deepEqual([s.captureEdge(), s.captureMaxQp()], [1280, 30]);
  // Too much for it after all: a step at a time from there, both ways.
  s._adjustQp({ fps: 3, kbps: 5900, target: 6000 });
  s._adjustQp({ fps: 3, kbps: 5900, target: 6000 });
  s._adjustQp({ fps: 30, kbps: 900, target: 6000 });
  assert.equal(s.captureMaxQp(), 41);
  // Fast enough, or Balanced: as ever.
  assert.deepEqual([at(6000).captureEdge(), at(6000).captureMaxQp()], [1280, 30]);
  const b = standIn('balanced'); b.media = { bitrate: { target: 540 } }; b._fitSharp();
  assert.equal(b.governor.cap, null);
});

test('another quality chosen on a slow link begins at the size it carries, and at full size on a fast one', () => {
  const chosen = (from, to, kbps) => {
    const s = standIn(from); s.viewEdge = 1280; s.media = { bitrate: { target: kbps }, setQuality() {} }; s.hub = { qualityChanged() {} }; s._presetRates = s._quiet = () => {}; s.now = () => 0;
    Session.prototype._handleReady.call(s, { t: 'quality', preset: to });
    assert.equal(s.quality, to);
    return s.captureEdge();
  };
  for (const [from, to] of [['balanced', 'smooth'], ['sharp', 'balanced'], ['sharp', 'smooth']]) {
    assert.deepEqual([chosen(from, to, 1200), chosen(from, to, 300), chosen(from, to, 6000)], [960, 640, 1280], `${from} to ${to}`);
  }
});

test('Sharp on a link that carries its size but not its detail while a page scrolls: no cap, until there is room for it', () => {
  const s = standIn('sharp'); s.viewEdge = 1280; s.media = { bitrate: { target: 6000 } };
  const period = (target, fps = 30) => { s.media.bitrate.target = target; return [s._followLink({ fps, kbps: 400, target }), s.captureEdge(), s.captureMaxQp()]; };
  assert.deepEqual(period(6000), [null, 1280, 30]);
  assert.deepEqual(period(2800), ['qp', 1280, undefined], 'a link of 3 Mbit/s: the size stays');
  assert.deepEqual(period(3200), [null, 1280, undefined], 'a little more is no reason');
  assert.deepEqual(period(4500), ['qp', 1280, 30], 'all of it at once');
  assert.deepEqual(period(1000), ['size', 960, undefined], 'slower still: the size as well');
  assert.deepEqual(period(1000), [null, 960, undefined], 'said once');
  // The largest sizes ask for no more than a share of what Sharp starts with: a fast link is never short of it.
  const big = standIn('sharp'); big.viewEdge = 2560; big.media = { bitrate: { target: QUALITY.sharp.kbps } };
  assert.equal(big._followLink({ fps: 30, kbps: 400, target: QUALITY.sharp.kbps }), null);
  assert.equal(big.captureMaxQp(), 30);
});

test('what the viewer showed goes in the log as one line, at most every 10 s, and nonsense is left out', async () => {
  const { Session } = await import('../src/session.mjs');
  const lines = [];
  const s = { now: () => 0, log: { info: m => lines.push(m) } };
  const seen = msg => Session.prototype._seen.call(s, { t: 'seen', ...msg });
  seen({ s: 20, fps: 59.5, kbps: 4100, w: 1280, h: 800, loss: 0, fz: 1, fzMs: 400, jb: 14, dec: 2.1, ping: 38 });
  seen({ fps: 1, kbps: 1 }); // too soon
  s.now = () => 20000;
  seen({ fps: 'x', kbps: 1 }); // not a number
  s.now = () => 40000;
  seen({ s: 20, fps: 30, kbps: 900, w: 640, h: 400, loss: 0, jb: -5 });
  assert.deepEqual(lines, [
    'viewer showed (20 s): 59.5 fps at 1280x800, 4100 kbit/s, loss 0%, 1 freeze (0.4 s), jitter buffer 14 ms, decode 2.1 ms, ping 38 ms',
    'viewer showed (20 s): 30 fps at 640x400, 900 kbit/s, loss 0%',
  ]);
});

test('over the relay, the line says whether the viewer hears the sound', async () => {
  const { Session } = await import('../src/session.mjs');
  const lines = [];
  const s = { now: () => 0, log: { info: m => lines.push(m) } };
  const seen = (at, msg) => { s.now = () => at; Session.prototype._seen.call(s, { t: 'seen', s: 20, fps: 30, kbps: 900, ...msg }); };
  seen(0, { snd: 'on', sndN: 1000 });
  seen(20000, { snd: 'paused' });
  seen(40000, { snd: 'none' });
  seen(60000, { snd: 'muted' });
  seen(80000, { snd: '<b>loud</b>', sndN: -1 });
  seen(100000, { snd: 'on', sndN: 50, sndW: true });
  seen(120000, { snd: 'on', sndN: 50, sndW: 'yes' });
  seen(140000, { snd: 'on', sndN: 50, sndG: 2, sndC: 7, sndH: 120 });
  seen(160000, { snd: 'on', sndN: 50, sndG: 'x', sndC: -1 });
  seen(180000, { snd: 'muted', page: 'e6f0fedc86502498' });
  seen(200000, { snd: 'muted', page: '<b>x</b>' });
  assert.deepEqual(lines.map(l => l.replace('viewer showed (20 s): 30 fps, 900 kbit/s', '')), [
    ', sound playing (1000 packets)',
    ', sound paused by the browser until a tap',
    ', no sound: this browser can\'t decode it',
    ', sound muted in the viewer',
    '',
    ', sound playing (50 packets, decoded by the page)',
    ', sound playing (50 packets)',
    ', sound playing (50 packets, ran out 2×, 7 shortened, 120 ms kept waiting)',
    ', sound playing (50 packets)',
    ', sound muted in the viewer, page e6f0fedc',
    ', sound muted in the viewer',
  ]);
});

test('the line about what the viewer showed says how many frames were sent in the same stretch', async () => {
  const { Session } = await import('../src/session.mjs');
  const lines = [];
  const s = { now: () => 0, log: { info: m => lines.push(m) }, media: { totals: { videoFrames: 100 } } };
  const seen = (t, frames, fps) => { s.now = () => t; s.media.totals.videoFrames = frames; Session.prototype._seen.call(s, { t: 'seen', s: 20, fps, kbps: 900 }); };
  seen(0, 100, 30);      // nothing to compare with yet
  seen(20000, 1300, 41); // 1200 in 20 s
  seen(45000, 1800, 20); // 500 in 25 s
  assert.deepEqual(lines, [
    'viewer showed (20 s): 30 fps, 900 kbit/s',
    'viewer showed (20 s): 41 fps, 900 kbit/s, 60.0 sent a second',
    'viewer showed (20 s): 20 fps, 900 kbit/s, 20.0 sent a second',
  ]);
});

test('the line about what the viewer showed says the worst round trip too, not only the last', async () => {
  const { Session } = await import('../src/session.mjs');
  const lines = [], worst = [587.4, 40];
  const s = { log: { info: m => lines.push(m) }, media: { takeSlowest: () => worst.shift() } };
  for (const t of [0, 20000]) Session.prototype._seen.call(Object.assign(s, { now: () => t }), { t: 'seen', s: 20, fps: 50, kbps: 900, ping: 52 });
  assert.deepEqual(lines.map(l => l.split('kbit/s, ')[1]), ['ping 52 ms, at worst 587', 'ping 52 ms']);
});

test('the line about what the viewer showed says how long the relay was held up, and how much of it was on this side', async () => {
  const { Session } = await import('../src/session.mjs');
  const lines = [], waits = [{ all: 90, near: 20 }, { all: 1240.4, near: 35.2 }, { all: 900, near: 860 }];
  let t = 0;
  const s = { now: () => t, log: { info: m => lines.push(m) }, media: { takeWorst: () => waits.shift() } };
  for (; t <= 40000; t += 20000) Session.prototype._seen.call(s, { t: 'seen', s: 20, fps: 30, kbps: 900 });
  assert.deepEqual(lines, [
    'viewer showed (20 s): 30 fps, 900 kbit/s',
    "viewer showed (20 s): 30 fps, 900 kbit/s, held up for up to 1240 ms (this PC's own way to the relay: 35 ms)",
    "viewer showed (20 s): 30 fps, 900 kbit/s, held up for up to 900 ms (this PC's own way to the relay: 860 ms)",
  ]);
});

test('the line about what the viewer showed says how many frames the encoder gave, when some were not sent', async () => {
  const { Session } = await import('../src/session.mjs');
  const lines = [];
  const s = { now: () => 0, log: { info: m => lines.push(m) }, media: { totals: { videoFrames: 0, encoded: 0 } } };
  const seen = (t, frames, encoded, fps) => {
    s.now = () => t; s.media.totals.videoFrames = frames; s.media.totals.encoded = encoded;
    Session.prototype._seen.call(s, { t: 'seen', s: 20, fps, kbps: 900 });
  };
  seen(0, 0, 0, 30);
  seen(20000, 660, 1200, 33);  // 540 dropped on this side
  seen(40000, 1320, 1865, 33); // 5 not sent in 20 s: under one every two seconds, not worth a word
  assert.deepEqual(lines, [
    'viewer showed (20 s): 30 fps, 900 kbit/s',
    'viewer showed (20 s): 33 fps, 900 kbit/s, 33.0 sent a second of 60.0 encoded',
    'viewer showed (20 s): 33 fps, 900 kbit/s, 33.0 sent a second',
  ]);
});

test('pauses in the screen itself are told apart from freezes', async () => {
  const { Session } = await import('../src/session.mjs');
  const { Gaps, ScreenPauses } = await import('../src/media.mjs');
  const p = new ScreenPauses();
  let t = 5e6;
  const run = (n, ms) => { for (let i = 0; i < n; i++) p.frame(t += ms * 1000); };
  run(40, 17);
  run(1, 120); // a little late: no freeze by the browser's rule
  run(40, 17);
  run(1, 400);
  run(40, 17);
  p.skip(); // out of sight for a minute
  t += 60e6;
  run(40, 17);
  const lines = [];
  Session.prototype._seen.call({ now: () => 0, log: { info: m => lines.push(m) }, pauses: p }, { t: 'seen', s: 20, fps: 50, kbps: 400, fz: 1, fzMs: 400 });
  assert.deepEqual(lines, ['viewer showed (20 s): 50 fps, 400 kbit/s, 1 freeze (0.4 s), the screen itself paused 1 time (0.4 s)']);
  assert.deepEqual(p.take(), { count: 0, ms: 0 }, 'counted once');
  // When each freeze was, and what was missing here then.
  const came = new Gaps(), left = new Gaps();
  for (const x of [0, 17, 34, 254, 271, 9000, 9017]) came.note(x);
  for (const x of [0, 20, 37, 262, 275, 291, 9020]) left.note(x);
  assert.deepEqual([came.longest(0, 1000), left.longest(0, 1000), came.longest(300, 1000)], [220, 225, 0]);
  const media = { gapsAround: ago => ({ came: came.longest(10000 - ago - 1500, 10000 - ago + 100), left: left.longest(10000 - ago - 1500, 10000 - ago + 100) }) };
  Session.prototype._seen.call({ now: () => 50000, signedInAt: 38000, log: { info: m => lines.push(m) }, media }, { t: 'seen', s: 20, fps: 50, kbps: 400, fz: 2, fzMs: 400, fzAgo: [9200, 5000, 'x', -1] });
  assert.equal(lines[1], 'viewer showed (20 s): 50 fps, 400 kbit/s, 2 freezes (0.4 s), frozen 3 s in, 220 ms without one from the screen, 225 without one leaving; 7 s in, none missing here');
  const beside = echo => { Session.prototype._seen.call({ now: () => 50000, signedInAt: 38000, log: { info: m => lines.push(m) }, media: { gapsAround: () => ({ came: 0, left: 0, echo, usual: 11 }) } }, { t: 'seen', s: 20, fps: 50, kbps: 400, fz: 1, fzMs: 200, fzAgo: [9200] }); return lines.at(-1).split('frozen ')[1]; };
  assert.equal(beside(236), '3 s in, none missing here, an echo took 236 ms (usually 11)');
  assert.equal(beside(null), '3 s in, none missing here, no echo back then');
});

test('a viewer out of sight gets no picture, only sound; back, the picture starts again from a keyframe', async (t) => {
  const ctx = await pairedHost(t);
  const { v } = await passkey(t, ctx);
  await v.waitForMedia(m => m.keyframes >= 1 && m.frames >= 5);
  await sleep(600); // past the keyframe throttle
  v.send({ t: 'away', on: true });
  await sleep(200);
  const f0 = v.media.frames, a0 = v.media.audio;
  await sleep(1000);
  assert.equal(v.media.frames, f0, 'no picture while away');
  assert.ok(v.media.audio - a0 >= 20, `sound goes on (${v.media.audio - a0} packets)`);
  v.send({ t: 'away', on: false });
  await v.waitForMedia(m => m.frames >= f0 + 5);
  assert.equal(v.media.kinds[f0], 'K', 'the first frame back is a keyframe');
});

test('nothing piles up for a page out of sight, and its first word back is answered first', async (t) => {
  // Status messages did, one every 2 s, and the answer an iPhone waited for came behind them (host.log, 25 December 2026).
  const ctx = await pairedHost(t);
  const { v } = await passkey(t, ctx);
  await v.waitForMedia(m => m.keyframes >= 1 && m.frames >= 5);
  v.send({ t: 'ping', n: 1, ts: 1 });
  v.send({ t: 'away', on: true });
  await sleep(300);
  const from = v.all.length;
  await sleep(7600);
  // (One is news: the capture slowed down, REST_AFTER_MS in. The one every 2 s made four.)
  const sent = v.all.slice(from).filter(m => m.t === 'status').length;
  assert.ok(sent <= 1, `${sent} while away`);
  const back = v.all.length;
  v.send({ t: 'away', on: false });
  v.send({ t: 'ping', n: 2, ts: 2 });
  await sleep(500);
  const after = v.all.slice(back).filter(m => m.t === 'status' || m.t === 'pong').map(m => m.t);
  assert.deepEqual(after.slice(0, 2), ['pong', 'status'], 'the answer, then how things are');
});

test('a page out of sight that answers "still there?" keeps its session, and has the picture back when it returns', async (t) => {
  // The answer has no number, and was taken for the answer to a measurement that wasn't running: an error, and the session
  // over, for a phone that had looked at another app for ten seconds (host.log, 25 December 2026).
  const ctx = await pairedHost(t);
  const { v } = await passkey(t, ctx);
  await v.waitForMedia(m => m.keyframes >= 1 && m.frames >= 5);
  await sleep(600);
  v.send({ t: 'away', on: true });
  for (const n of [undefined, null, 'x', 1e12]) v.send({ t: 'echo', n });
  await sleep(300);
  const f0 = v.media.frames;
  v.send({ t: 'away', on: false });
  await v.waitForMedia(m => m.frames >= f0 + 5);
});

test('a connection that ends before anyone signs in says so in the log', async (t) => {
  const ctx = await pairedHost(t);
  const v = viewer(t, { authenticator: ctx.authn });
  await v.open({ route: 'passkey', hostId: ctx.hostId, sigKey: ctx.sigKey });
  v.send({ t: 'bye' });
  await ctx.app.waitForLog(/ended before sign-in, though connected directly \([\w-]+, [\d.]+ s after the hello\)/);
  assert.ok(!/never connected/.test(ctx.app.log));
});

test('a new path, or back in sight after a rest: the speed and the size are found out again; at once only for one in sight', () => {
  const make = over => {
    const done = [], hub = { restChanged: () => false, captureChanged: () => done.push('capture'), fpsChanged: () => done.push('fps') };
    const s = { state: 'ready', now: () => 0, renewFrom: 0, quality: 'balanced', transport: 'direct', viewEdge: 1280, away: false, resting: false, otherPath: false,
      governor: Object.assign(new ResolutionGovernor(), { cap: 640 }), fpsGovernor: new FpsGovernor(), hub, peer: {}, _send() {}, sendStatus() {},
      media: { bitrate: { target: 6000, unspent: false, lastDecrease: 1 }, startAgain: why => { done.push(why); Object.assign(s.media.bitrate, { unspent: true, lastDecrease: 0 }); }, askKeyframe: () => done.push('key') }, ...over };
    Object.setPrototypeOf(s, Session.prototype);
    return { s, done };
  };
  const seen = make();
  seen.s._pathBack(1);
  assert.deepEqual([seen.done, seen.s.captureEdge()], [['new path', 'capture'], 1280], 'in sight: the full size at once, with its own whole picture');
  const same = make({ governor: new ResolutionGovernor() });
  same.s._pathBack(1);
  assert.deepEqual(same.done.filter(x => x !== 'fps'), ['new path', 'key'], 'the size it had: a whole picture is asked for');
  const away = make({ away: true });
  away.s._pathBack(1);
  assert.deepEqual(away.done, [], 'out of sight: not yet');
  away.s._handleReady({ t: 'away', on: false });
  assert.deepEqual(away.done, ['viewer back', 'capture'], 'but once it is back');
  const rested = make({ away: true, resting: true });
  rested.s._handleReady({ t: 'away', on: false });
  assert.equal(rested.done[0], 'viewer back', 'its link had been cut');
  assert.equal(rested.s.captureEdge(), 1280);
  const glance = make({ away: true });
  glance.s._handleReady({ t: 'away', on: false });
  assert.deepEqual(glance.done, ['key'], 'a glance elsewhere changes nothing');
  const fine = make({ away: true, resting: true });
  fine.s.media.bitrate.lastDecrease = 0; // (its phone remembers what it carried: not unspent)
  fine.s._handleReady({ t: 'away', on: false });
  assert.deepEqual(fine.done, ['key'], 'nor does a rest, on a link that never ran out');
});

// Over the relay each new path has a sender of its own, told what the link carried: where it last ran out, or the most so far.
test('a relay path renewed again and again starts as fast as the first time', async () => {
  const { BitrateController } = await import('../src/media.mjs'), { QUALITY } = await import('../../site/js/shared/proto.js');
  let now = 0;
  let again = 0;
  const s = Object.assign(Object.create(Session.prototype), { state: 'ready', pathless: true, renewN: 1, _pathBack() {}, clipOut: { again() { again++; } },
    _startMedia() { s.media = { bitrate: new BitrateController({ preset: QUALITY.balanced, now: () => now, startAt: 3000 }), get known() { return this.bitrate.known; } }; } });
  s._startMedia();
  const first = s.media.bitrate.target, starts = [];
  s.media.bitrate._set(QUALITY.balanced.kbps * 0.9);
  for (let i = 0; i < 12; i++) { now += 15000; s.pathless = true; await s._onControlOpen(); starts.push(s.media.bitrate.target); }
  assert.equal(again, 12, 'a copied picture on its way starts again each time');
  assert.ok(Math.min(...starts) >= starts[0], `${first}: ${starts}`);
  const after = async (known, lastDecrease = known.cut ?? 0) => { s.media = { known: { room: 0, byMemory: false, cut: 0, ...known }, bitrate: { lastDecrease } }; s.pathless = true; await s._onControlOpen(); return s.media.bitrate.target; };
  assert.ok(await after({ room: 1000, target: 900, cut: 5 }) <= 1000, 'ran out: as it is, lower than before');
  s.linkWas = 20000;
  assert.ok(await after({ target: 1305, cut: 5 }) <= 1305, 'cut, and where is forgotten by now: not at the speed from before the cut');
  s.linkWas = 3300;
  assert.equal(await after({ room: 3300, target: 14000, byMemory: true }), QUALITY.balanced.kbps, 'better than it was remembered');
  for (let i = 0; i < 12; i++) assert.equal(await after({ target: 6000 }, 7), 3000, 'cut in the silence before it: carefully,');
  assert.equal(s.media.bitrate.ceilingHinted, false, 'and free to find out that the link is good');
  s.media = { bitrate: { lastDecrease: 7, known: { target: 300, room: 0, byMemory: false, cut: 7 } } };
  s.pathless = true;
  await s._onControlOpen();
  assert.equal(s.linkWas, 14000, 'what the link carried stays known, also after one that never got a picture through');
  assert.ok(await after({ target: 1000, cut: 5 }, 7) <= 1000, 'less than that is known: that');
});

test('a signed-in viewer whose path died gets a new one, and stays signed in', async (t) => {
  const ctx = await pairedHost(t);
  const { v, end } = await passkey(t, ctx);
  assert.match(end.renew, /^[\w-]{43}$/, 'a secret for it, after the sign-in');
  await v.waitForMedia(m => m.keyframes >= 1 && m.frames >= 5);
  v.send({ t: 'renews' });
  const ufrag = sdp => /a=ice-ufrag:(\S+)/.exec(sdp)[1], print = sdp => /a=fingerprint:(.+)/.exec(sdp)[1];
  const m = await v.renew();
  assert.equal(m?.t, 'renew-offer');
  assert.notEqual(ufrag(m.sdp), ufrag(v.offerSdp), 'a new path');
  assert.equal(print(m.sdp), print(v.offerSdp), 'the same encryption');
  await ctx.app.waitForLog(/new path after [\d.]+ s/);
  const f0 = v.media.frames, k0 = v.media.keyframes;
  await v.waitForMedia(x => x.frames >= f0 + 5 && x.keyframes > k0);
  v.send({ t: 'ping', n: 77, ts: 1 });
  await sleep(300);
  assert.ok(v.all.some(x => x.t === 'pong' && x.n === 77), 'messages both ways');
  assert.equal((await v.renew({ n: 2 }))?.t, 'renew-offer', 'and again, should it die again');
  await ctx.app.waitForLog(/new path after [\d.]+ s[\s\S]*new path after/);
  assert.ok(!ctx.app.log.includes(`[session ${v.sid.slice(0, 6)}] session ended`), 'still the same session');
});

test('a new path is only for the viewer that is signed in: wrong proofs, old ones and other sessions get nowhere', async (t) => {
  const ctx = await pairedHost(t);
  const { v } = await passkey(t, ctx);
  await v.waitForMedia(m => m.keyframes >= 1 && m.frames >= 5);
  const wrong = 'A'.repeat(43);
  assert.equal(await v.renew({ secret: wrong, waitMs: 700 }), null, 'another secret');
  assert.equal(await v.renew({ n: 0, waitMs: 700 }), null, 'not after the last attempt');
  assert.equal(await v.renew({ n: '1', waitMs: 700 }), null, 'not a number');
  assert.equal(await v.renew({ relay: true, waitMs: 700 }), null, 'by the relay, for a direct connection');
  assert.equal((await v.renew({ sid: 'B'.repeat(22), waitMs: 2000 }))?.t, 'renew-no', 'no such session: said at once');
  assert.doesNotMatch(ctx.app.log, /making a new one/);
  const f0 = v.media.frames;
  await v.waitForMedia(m => m.frames >= f0 + 5);
  assert.equal((await v.renew({ n: 1 }))?.t, 'renew-offer');
  await ctx.app.waitForLog(/new path after/);
  assert.equal(await v.renew({ n: 1, waitMs: 700 }), null, 'the same one played again');
  assert.ok(!ctx.app.log.includes(`[session ${v.sid.slice(0, 6)}] session ended`), 'still the same session');
});

test('a silent viewer is waited for only if it can renew its path, and not for ever', async () => {
  const { applyWeriftPatches } = await import('../src/rtc.mjs');
  const { Connection } = await import('werift');
  applyWeriftPatches();
  const told = [], make = ms => ({ state: 'connected', nominated: { responsesReceived: 3 }, consentFresh: true, asked: 0,
    __waitMs: ms === null ? undefined : () => ms, queryConsent() { this.asked++; this.consentFresh = true; }, stateChanged: { execute: s => told.push(s) } });
  const fail = c => Connection.prototype.setState.call(c, 'failed');
  const old = make(null); fail(old);
  assert.deepEqual([old.state, told.length], ['failed', 1], 'as before');
  const c = make(60); fail(c);
  assert.deepEqual([c.state, c.consentFresh, c.asked, told.length], ['connected', false, 1, 1], 'asked on, nothing else sent');
  await sleep(80); fail(c);
  assert.deepEqual([c.state, told.length], ['failed', 2], 'long enough');
  const back = make(60); fail(back); await sleep(80); back.nominated.responsesReceived++; fail(back);
  assert.equal(back.state, 'connected', 'it had answered meanwhile');
});

test('a page that gives up on the connection leaves its reason in the log', async (t) => {
  const ctx = await pairedHost(t);
  const { v } = await passkey(t, ctx);
  v.send({ t: 'bye', why: 'no answer' });
  await ctx.app.waitForLog(/the viewer gave up: no answer/);
  await ctx.app.waitForLog(/session ended \(bye\)/);
});

test('no message a viewer sends, however odd, ends its session or makes an error', async (t) => {
    const ctx = await pairedHost(t);
  const { v } = await passkey(t, ctx);
  await v.waitForMedia(m => m.keyframes >= 1 && m.frames >= 5);
  // (Each field by itself, with 17 values, was tried once with the limit on messages a second lifted: 25 December 2026.)
  const odd = [undefined, null, -1, 1e12, '__proto__', { id: null }];
  const fields = { ping: ['n', 'ts'], echo: ['n'], quality: ['preset'], hide: ['on'], levels: ['speakers', 'stream'], view: ['edge', 'kbps'], display: ['id'], windows: ['x'],
    window: ['id'], 'clip-get': ['images'], 'clip-part': ['id', 'i', 'n', 'data'], 'clip-set': ['text', 'img', 'paste'], 'clip-sync': ['on'], mic: ['on'], fit: ['w', 'h'],
    seen: ['s', 'fps', 'w', 'h', 'kbps', 'loss', 'fz', 'fzMs', 'fzAgo', 'jb', 'dec', 'ping', 'leg', 'near', 'snd', 'sndN', 'sndG', 'page'], keyframe: ['x'], 'no-hevc': ['x'], away: ['on'], nonsense: ['x'],
    constructor: ['x'], assert: ['response'], code: ['code'], hi: ['x'] };
  for (const [type, names] of Object.entries(fields)) for (const value of odd) { v.send({ t: type, ...Object.fromEntries(names.map(k => [k, value])) }); await sleep(50); }
  for (const t of ['m', 'b', 'w', 'k', 'txt', 'rel', 'p', 'x']) for (const value of odd) {
    v.sendInput({ t, ...Object.fromEntries(['x', 'y', 'b', 'd', 'n', 'c', 'k', 'm', 's', 'dx', 'dy'].map(k => [k, value])) }); v.sendPointer({ t, x: value, y: value }); }
  for (const raw of ['', '{', 'null', '[]', '1', '"x"', '{}', '{"t":null}', '{"t":{}}', '{"t":"away","on":']) { v.sendRaw(raw); v.sendInput(raw); }
  await sleep(500);
  v.send({ t: 'away', on: false });
  v.send({ t: 'quality', preset: 'smooth' });
  const f0 = v.media.frames;
  await v.waitForMedia(m => m.frames >= f0 + 5);
  const log = ctx.app.log;
  assert.match(log, /signed in/, 'the log is read');
  assert.deepEqual(log.split('\n').filter(l => / ERROR /.test(l)), []);
  assert.ok(!/session ended \((?!bye)/.test(log.slice(log.lastIndexOf('signed in'))), 'still the same session');
});

test('an error over one message ends a sign-in, not a session that is running', async () => {
  const { Session } = await import('../src/session.mjs');
  const run = async state => {
    const denied = [], errors = [];
    const s = { state, chain: Promise.resolve(), controlRate: { take: () => true }, clipPartRate: { take: () => true }, log: { error: (...a) => errors.push(a) },
      async _handle() { this.state = 'ready'; throw new TypeError('oops'); }, _deny: why => denied.push(why) };
    Session.prototype._onControl.call(s, '{"t":"x"}');
    await s.chain;
    assert.equal(errors.length, 1);
    return denied;
  };
  assert.deepEqual(await run('ready'), []);
  assert.deepEqual(await run('auth'), ['error']);
});

test('out of sight for a while: the screen is captured once a second, and at full speed again the moment the viewer is back', async (t) => {
  const { REST_AFTER_MS } = await import('../src/session.mjs');
  const ctx = await pairedHost(t);
  const { v } = await passkey(t, ctx);
  await v.waitForMedia(m => m.keyframes >= 1 && m.frames >= 5);
  await sleep(600);
  const captures = () => ctx.app.commands.filter(c => c.c === 'capture' && c.on);
  const n = captures().length, full = captures().at(-1).fps;
  assert.ok(full >= 30);
  // A glance at another tab changes nothing.
  v.send({ t: 'away', on: true });
  await sleep(500);
  v.send({ t: 'away', on: false });
  await sleep(REST_AFTER_MS + 500);
  assert.equal(captures().filter(c => c.fps === 1).length, 0, 'a glance');
  v.send({ t: 'away', on: true });
  await sleep(REST_AFTER_MS + 500);
  assert.equal(captures().at(-1).fps, 1);
  const f0 = v.media.frames;
  v.send({ t: 'away', on: false });
  await v.waitForMedia(m => m.frames >= f0 + 5);
  assert.ok(captures().at(-1).fps >= 30, `back at ${captures().at(-1).fps}`);
  assert.equal(v.media.kinds[f0], 'K');
  assert.ok(n >= 1);
});

test('the capture slows down only when every viewer is out of sight, and speeds up for the first one back', async () => {
  const { Controller } = await import('../src/controller.mjs');
  const P = Controller.prototype, sent = [];
  const owner = { resting: false }, guest = { resting: false };
  const hub = { captureOn: true, active: owner, guests: new Set([guest]), leader: owner, slowed: false, _allResting: P._allResting,
    _sendCapture() { this.slowed = this._allResting(); sent.push(this.slowed); } };
  const set = (s, on) => { s.resting = on; P.restChanged.call(hub); };
  set(owner, true);
  assert.deepEqual(sent, [], 'a guest still watches');
  set(guest, true);
  set(guest, false);
  set(owner, false);
  assert.deepEqual(sent, [true, false]);
  hub.captureOn = false;
  set(owner, true); set(guest, true);
  assert.deepEqual(sent, [true, false], 'nothing is captured');
});

test('a relay connection that closed before the first ping: waited for three minutes, not for ever', () => {
  const ended = [];
  const s = { state: 'ready', renews: true, pathless: true, pinged: false, heard: true, silent: 0, now: () => 0, hub: { input() {} }, _rest() {}, _send() {}, end: why => ended.push(why) };
  for (let i = 0; i < 18; i++) Session.prototype._checkSilent.call(s);
  assert.deepEqual(ended, []);
  Session.prototype._checkSilent.call(s);
  assert.deepEqual(ended, ['disconnected']);
});

test('a viewer silent for a minute is taken as gone; not one out of sight, nor one that never pinged', async () => {
  const { Session, SILENT_CHECKS, AWAY_SILENT_CHECKS } = await import('../src/session.mjs');
  const make = over => ({ state: 'ready', away: false, pinged: true, heard: false, silent: 0, ended: null, sent: [], hub: { input() {} }, _send(m) { this.sent.push(m.t); },
    end(reason) { this.state = 'ended'; this.ended = reason; }, ...over });
  const checks = (s, n) => { for (let i = 0; i < n; i++) Session.prototype._checkSilent.call(s); return s; };
  assert.equal(checks(make(), SILENT_CHECKS - 1).ended, null);
  assert.equal(checks(make(), SILENT_CHECKS).ended, 'disconnected');
  // Out of sight it gets longer, and is asked for a word each time: a page that answers stays.
  const away = checks(make({ away: true }), AWAY_SILENT_CHECKS - 1);
  assert.deepEqual([away.ended, away.sent.length, away.sent[0]], [null, AWAY_SILENT_CHECKS - 1, 'echo']);
  assert.equal(checks(away, 1).ended, 'disconnected');
  const there = make({ away: true });
  for (let i = 0; i < 3 * AWAY_SILENT_CHECKS; i++) { there.heard = true; checks(there, 1); }
  assert.equal(there.ended, null, 'out of sight, and answering');
  assert.deepEqual(checks(make(), 3).sent, [], 'in sight its own pings say it');
  assert.equal(checks(make({ pinged: false }), 100).ended, null, 'an older viewer');
  // A word from it in between, and the count starts again.
  const s = checks(make(), SILENT_CHECKS - 1);
  s.heard = true;
  assert.equal(checks(s, SILENT_CHECKS).ended, null);
  assert.equal(checks(s, 1).ended, 'disconnected');
});

test('a ping or any input is a word from the viewer', async () => {
  const { Session } = await import('../src/session.mjs');
  const sent = [];
  const s = { state: 'ready', pinged: false, heard: false, heardAt: 0, _quiet: Session.prototype._quiet, _send: m => sent.push(m.t), now: () => 0, hub: { input: () => true } };
  Session.prototype._handleReady.call(s, { t: 'keyframe-unknown' });
  assert.deepEqual([s.heard, s.pinged], [true, false]);
  s.heard = false;
  Session.prototype._handleReady.call(s, { t: 'ping', n: 1, ts: 5 });
  assert.deepEqual([s.heard, s.pinged, sent], [true, true, ['pong']]);
  s.heard = false;
  try { Session.prototype._onInput.call(s, '{}', 'input'); } catch { /* the rest of a session isn't here */ }
  assert.equal(s.heard, true);
});

test('a viewer asking for an update with none to install is told so, and the session goes on', async (t) => {
  const ctx = await pairedHost(t);
  const { v, end } = await passkey(t, ctx);
  assert.equal(end.t, 'ready');
  assert.equal(end.update, undefined, 'nothing newer known (tests never ask GitHub): nothing offered');
  v.send({ t: 'update' });
  const m = await v.next(['update'], 5000);
  assert.equal(m.ok, false);
  assert.match(m.message, /no update/);
  assert.equal((await ctx.app.call('state')).session !== null, true, 'still connected');
});

test('more pointer moves at once than are let through: the pointer ends where the last one went, and a click comes after them', tm => {
  tm.mock.timers.enable({ apis: ['setTimeout'] });
  const took = [];
  let t = 0;
  const s = Object.assign(Object.create(Session.prototype), { state: 'ready', guest: false, now: () => t, inputDone: 0, inputEarly: new Map(), timers: new Set(),
    inputRate: new RateLimiter({ ...INPUT_RATE, now: () => t }), pointerRate: new RateLimiter({ ...POINTER_RATE, now: () => t }),
    stats: { inputRejected: 0, inputForwarded: 0 }, hub: { input: (_, m) => { took.push(m); return true; } } });
  const moves = (n, o = {}) => { for (let i = 1; i <= n; i++) s._onInput(JSON.stringify({ t: 'm', x: i / 1000, y: 0.5, ...o }), 'pointer'); };
  moves(125);
  assert.ok(took.length <= 61);
  t += 20; tm.mock.timers.tick(20);
  assert.equal(took.at(-1).x, 0.125, 'the last one');
  t += 1000; took.length = 0;
  moves(125, { dx: 0.001, dy: 0 });
  s._onInput(JSON.stringify({ t: 'b', b: 0, d: true, x: 0.9, y: 0.5, n: 1 }), 'input');
  assert.deepEqual(took.slice(-2).map(m => [m.t, m.x]), [['m', 0.125], ['b', 0.9]]);
  assert.ok(Math.abs(took.reduce((n, m) => n + (m.dx ?? 0), 0) - 0.125) < 1e-9, 'a captured mouse: all of the way');
  took.length = 0; t += 20; tm.mock.timers.tick(20);
  assert.deepEqual(took, [], 'once');
  // Nothing else gets round the limit.
  t += 1000;
  moves(70); const before = took.length;
  s._onInput(JSON.stringify({ t: 'txt', s: 'x' }), 'pointer');
  assert.deepEqual([took.length, s.stats.inputRejected], [before, 1]);
  tm.mock.timers.reset();
});

test('scrolling held up on the way and come at once takes no click or key with it', () => {
  const took = [], t = 0, limit = new RateLimiter({ ...INPUT_RATE, now: () => t });
  const s = Object.assign(Object.create(Session.prototype), { state: 'ready', guest: false, now: () => t, inputDone: 0, inputEarly: new Map(), timers: new Set(),
    inputRate: limit, pressRate: new RateLimiter({ ...INPUT_RATE, now: () => t }), pointerRate: new RateLimiter({ ...POINTER_RATE, now: () => t }),
    stats: { inputRejected: 0, inputForwarded: 0 }, hub: { input: (_, m) => { took.push(m.t); return true; } } });
  const put = m => s._onInput(JSON.stringify(m), 'input');
  for (let i = 0; i < 360; i++) put({ t: 'w', x: 0.5, y: 0.5, dx: 0, dy: 3 });
  assert.equal(took.length, INPUT_RATE.burst);
  took.length = 0;
  put({ t: 'b', b: 0, d: true, x: 0.5, y: 0.5, n: 1 }); put({ t: 'b', b: 0, d: false, x: 0.5, y: 0.5, n: 1 });
  put({ t: 'k', c: 'KeyA', k: 'a', d: true, m: 0 }); put({ t: 'k', c: 'KeyA', k: 'a', d: false, m: 0 }); put({ t: 'rel' });
  put({ t: 'txt', s: '"t":"b"' });
  assert.deepEqual(took, ['b', 'b', 'k', 'k', 'rel']);
  for (let i = 0; i < 400; i++) put({ t: 'k', c: 'KeyA', k: 'a', d: true, m: 0 });
  assert.equal(took.length, INPUT_RATE.burst, 'an allowance of their own, not none at all');
});

test('a viewer silent for ten seconds, or out of sight, holds nothing down; one whose relay connection just closed still does', async () => {
  const took = [], s = Object.assign(Object.create(Session.prototype), { state: 'ready', resting: false, renews: true, pinged: true, heard: true, silent: 0, away: false, now: () => 0,
    controlRate: { take: () => true }, clipPartRate: { take: () => true }, stats: {}, hub: { input: (_, m) => took.push(m), restChanged() {} }, media: { stop() {} }, chain: Promise.resolve(), _send() {} });
  s._pathGone(); s._checkSilent();
  assert.deepEqual(took, [], 'it may be back in a second');
  s._checkSilent(); s._checkSilent();
  assert.deepEqual(took, [{ t: 'rel' }], 'once');
  took.length = 0;
  s._onControl(JSON.stringify({ t: 'away', on: true }));
  await s.chain;
  clearTimeout(s.restTimer);
  assert.deepEqual(took, [{ t: 'rel' }]);
});

test('input that comes twice: the first copy counts, always in order, and nothing waits for what an old path lost', () => {
  const took = [];
  const s = Object.assign(Object.create(Session.prototype), { state: 'ready', guest: false, now: () => 0, inputDone: 0, inputEarly: new Map(),
    inputRate: { take: () => true }, pointerRate: { take: () => true }, stats: { inputRejected: 0, inputForwarded: 0 }, hub: { input: (_, m) => { took.push(m.s ?? m.t); return true; } } });
  const send = (channel, q, m = { t: 'txt', s: String(q) }) => s._onInput(JSON.stringify({ ...m, q }), channel);
  const taken = () => took.splice(0);
  send('input', 1); send('pointer', 1);
  assert.deepEqual(taken(), ['1'], 'once');
  send('pointer', 2); send('input', 2);
  assert.deepEqual(taken(), ['2'], 'the copy first: at once');
  send('pointer', 4); send('pointer', 5); send('pointer', 4);
  assert.deepEqual(taken(), [], 'one before them is missing');
  send('pointer', 3);
  assert.deepEqual(taken(), ['3', '4', '5'], 'then all in order');
  send('input', 3); send('input', 4); send('input', 5);
  assert.deepEqual(taken(), []);
  // A new path: 6 went down with the old one, 7 came as a copy, 9 on the new one's ordered channel.
  send('pointer', 7); send('input', 9); send('input', 10);
  assert.deepEqual(taken(), ['7', '9', '10']);
  assert.equal(s.inputEarly.size, 0);
  // Checked as ever, and no way around the checks.
  send('pointer', 11, { t: 'eval', s: 'x' }); send('input', 11, { t: 'txt', s: 'late' });
  assert.deepEqual([taken(), s.stats.inputRejected], [[], 1]);
  s._onInput(JSON.stringify({ t: 'txt', s: 'x' }), 'pointer');
  s._onInput(JSON.stringify({ t: 'txt', s: 'x', q: -1 }), 'pointer');
  assert.deepEqual([taken(), s.stats.inputRejected], [[], 3], 'unnumbered, only moves come that way');
  for (let q = 100; q < 300; q++) send('pointer', q);
  assert.equal(s.inputEarly.size, 64, 'no more than so many are kept');
  s.guest = true; send('input', 400);
  assert.deepEqual(taken(), [], 'someone who only watches types nothing');
});

test('steps of signing in that come twice: each once, in order, and none by the side door once signed in', async () => {
  const did = [], ended = [];
  const s = Object.assign(Object.create(Session.prototype), { state: 'hi', guest: false, controlDone: 0, inputDone: 0, inputEarly: new Map(), chain: Promise.resolve(),
    controlRate: { take: () => true }, clipPartRate: { take: () => true }, inputRate: { take: () => true }, pointerRate: { take: () => true },
    stats: { inputRejected: 0, inputForwarded: 0, inputDroppedBeforeSignIn: 0 }, now: () => 0, hub: { input: () => { throw new Error('input'); } },
    _handle: async m => { did.push(m.n); }, _protocol: why => { ended.push(why); } });
  const text = (cq, n = cq) => JSON.stringify({ cq, t: 'code', n });
  const copy = (...a) => s._onInput(text(...a), 'pointer'), real = (...a) => s._onControl(text(...a));
  const done = async () => { await s.chain; return did.splice(0); };
  copy(1); real(1); copy(1);
  assert.deepEqual(await done(), [1], 'the copy first: once');
  real(2); copy(2);
  assert.deepEqual(await done(), [2], 'the copy last: once (a wrong code never counts twice)');
  copy(4); copy(5);
  assert.deepEqual(await done(), [], 'one before them is missing: left to the control channel');
  copy(3); real(3); real(4); real(5);
  assert.deepEqual(await done(), [3, 4, 5]);
  s._onControl(JSON.stringify({ t: 'code', n: 'plain' }));
  assert.deepEqual(await done(), ['plain'], 'not numbered, as from older pages: as ever');
  for (const cq of ['6', 6.5, null, -1]) copy(cq, 'odd');
  assert.deepEqual(await done(), []);
  s._onInput(JSON.stringify({ t: 'code', cq: 6, n: 'x' }), 'pointer');
  assert.deepEqual([await done(), s.stats.inputDroppedBeforeSignIn], [[], 1], 'input before signing in: dropped');
  for (const state of ['ready', 'ended']) { s.state = state; copy(6); assert.deepEqual(await done(), [], state); }
  assert.deepEqual(ended, []);
});
