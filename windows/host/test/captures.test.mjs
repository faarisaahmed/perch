// What a real Controller and Session ask of the app: which captures, and no whole pictures made for nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Auth } from '../src/auth.mjs';
import { Controller } from '../src/controller.mjs';
import { Session } from '../src/session.mjs';

const tick = (ms = 5) => new Promise(r => setTimeout(r, ms));
const quiet = { info() {}, warn() {}, debug() {}, error() {}, child: () => quiet };
const events = () => ({ subscribe: () => ({ unSubscribe() {} }) });

async function rig(t) {
  const home = mkdtempSync(join(tmpdir(), 'captures-')), asked = [], sessions = [];
  const store = await Store.open({ home, secrets: 'file' });
  const config = { test: false, version: '1', origins: ['https://example.org'], rpId: 'example.org', site: 'https://example.org/connect.html' };
  const auth = new Auth({ store, config, log: null });
  const app = { command: (c, b) => { asked.push({ c, ...b }); return true; }, input: () => true, mic() {} };
  const hub = new Controller({ config, store, auth, rendezvous: { connectedCount: 1, status: () => [] }, app });
  hub.permissions = { screen: true, accessibility: true };
  hub.handleEvent({ e: 'displays', displays: [{ id: 1, name: 'A', width: 2560, height: 1600, main: true }] });
  t.after(() => { for (const s of sessions) s.end('quit'); rmSync(home, { recursive: true, force: true }); });
  const connect = (name, { guest = false, view = { edge: 1280, pointer: false }, profile = 'high' } = {}) => {
    const sent = [], channel = () => ({ readyState: 'open', bufferedAmount: 0, stateChanged: events(), onMessage: events(), send: m => sent.push(JSON.parse(m)) });
    const peer = { channels: { control: channel(), input: channel(), pointer: channel() }, onConnectionState: () => () => {}, videoProfile: profile, route: () => null,
      close() {}, nudge() {}, videoSender: { rtpCache: [], ssrc: 1, sendRtp: async () => {} }, audioSender: { sendRtp: async () => {} } };
    const s = new Session({ sid: name.padEnd(22, 'x'), route: guest ? 'guest' : 'passkey', label: name, peer, auth, store, hub, log: quiet });
    hub.sessions.add(s);
    sessions.push(s);
    Object.assign(s, { guest, viewSoon: !guest, state: 'auth', deviceId: null, sent, say: m => { s._onControl(JSON.stringify(m)); return tick(); } });
    if (!guest) s.earlyView = view;
    s._signedIn();
    return s;
  };
  // What was asked of the picture since the last look.
  const since = () => asked.splice(0).filter(x => x.c === 'capture' || x.c === 'keyframe');
  return { hub, asked, connect, since };
}

test('a second device takes over: the whole picture comes from its own capture only', async t => {
  const { connect, since } = await rig(t);
  connect('first');
  await tick();
  since();
  connect('second');
  await tick();
  assert.deepEqual(since().map(x => x.c), ['capture']);
});

test('back in sight: what the phone remembers of its link stays, unless it was cut', async t => {
  const { connect, since } = await rig(t);
  const s = connect('phone', { view: { edge: 2560, kbps: 1500, pointer: false } });
  await tick();
  since();
  const away = async () => { await s.say({ t: 'away', on: true }); s._rest(); since(); await s.say({ t: 'away', on: false }); return since(); };
  const size = s.captureEdge();
  assert.ok(size < 2560);
  const back = await away();
  assert.deepEqual(back.map(x => x.c), ['capture']);
  assert.equal(back[0].maxEdge, size);
  assert.ok(back[0].kbps <= 1500, `${back[0].kbps}`);
  s.media.bitrate.lastDecrease = Date.now();
  assert.equal((await away()).at(-1).maxEdge, 2560, 'cut: found out again');
});

test('a new capture leaves the spare packets their part, and keeps to what an unanswering link gets', async t => {
  const { connect, since } = await rig(t);
  const s = connect('phone', { view: { edge: 1280, kbps: 3000, pointer: false } }), m = s.media;
  await tick();
  since();
  Object.assign(m, { sparing: true, spareShare: 0.2 });
  await s.say({ t: 'view', edge: 640 });
  assert.equal(since().at(-1).kbps, Math.round(m.bitrate.target * 0.8));
  Object.assign(m, { sparing: false, spareShare: 0 });
  m.watch.eased = { t: Date.now(), kbps: 150 };
  await s.say({ t: 'view', edge: 1280 });
  assert.equal(since().at(-1).kbps, 150);
  m.watch.eased = null;
});

test('what was there only for a guest goes with it', async t => {
  const { connect, since } = await rig(t);
  const owner = connect('owner');
  await tick();
  assert.equal(since().at(-1).profile, 'high');
  const guest = connect('guest', { guest: true, profile: 'baseline' });
  const shared = since().find(x => x.c === 'capture');
  assert.deepEqual([shared.profile, shared.pointer], ['baseline', undefined]);
  guest.end('bye');
  const own = since().at(-1);
  assert.deepEqual([own.profile, own.pointer], ['high', false]);
  const other = connect('other', { guest: true });
  await owner.say({ t: 'away', on: true });
  owner._rest();
  since();
  other.end('bye');
  assert.equal(since().at(-1)?.fps, 1, 'nobody looks any more');
});

test('a guest who changes nothing asks for one whole picture, and sound levels for no new capture', async t => {
  const { hub, connect, since } = await rig(t);
  const owner = connect('owner', { view: { edge: 1280 } });
  await tick();
  since();
  connect('guest', { guest: true });
  assert.deepEqual(since().map(x => x.c), ['keyframe']);
  hub.store.settings.streamVolume = 0.5;
  owner.quality = 'smooth';
  hub.qualityChanged(owner);
  hub.store.settings.streamVolume = 0.7;
  since();
  hub.qualityChanged(owner);
  assert.deepEqual(since(), []);
});

test('a new path over the relay is told what was said while there was none', async t => {
  const { hub, connect } = await rig(t);
  const s = connect('phone');
  await tick();
  s.transport = 'relay';
  s.sent.length = 0;
  hub.hide = null;
  s._pathBack(1);
  const status = s.sent.find(m => m.t === 'status');
  assert.ok(Array.isArray(status.displays) && 'hide' in status && status.levels, JSON.stringify(status));
  assert.equal(status.display, s.display);
  hub.handleEvent({ e: 'displays', displays: [{ id: 1, name: 'A', width: 2560, height: 1600, main: true }, { id: 2, name: 'B', width: 1920, height: 1080 }] });
  s.sent.length = 0;
  await s.say({ t: 'display', id: 2 }); // (chosen while there was no path)
  assert.equal(s.sent.find(m => m.t === 'status' && m.displays)?.display, 2);
  s.sent.length = 0;
  await s.say({ t: 'display', id: 1 });
  assert.ok(!s.sent.some(m => m.t === 'status' && m.displays), 'later ones are the page\'s own business');
});

test('another quality keeps 60 frames a second where the size the link gets has room for them', async t => {
  const { connect } = await rig(t);
  const s = connect('phone', { view: { edge: 2560, kbps: 3500, pointer: false } });
  await tick();
  assert.equal(s.captureFps(), 60);
  await s.say({ t: 'quality', preset: 'smooth' });
  await s.say({ t: 'quality', preset: 'balanced' });
  assert.ok(s.captureEdge() < 2560);
  assert.equal(s.captureFps(), 60);
});

test('an owner gone again at once doesn’t keep whole pictures from a guest', async t => {
  const { hub, connect, since } = await rig(t);
  const guest = connect('guest', { guest: true });
  const owner = connect('owner', { view: null });
  await tick();
  owner.end('bye');
  since();
  hub.keyframe(guest);
  assert.deepEqual(since().map(x => x.c), ['keyframe']);
});
