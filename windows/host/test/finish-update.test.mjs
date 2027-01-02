// Finishing updates: an update that replaced Roost's files but couldn't restart it (the old Roost then keeps running
// an old version), automatic updates, and keeping a PC's own relay as a sign-in site.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { Auth } from '../src/auth.mjs';
import { Controller, IDLE_BEFORE_AUTO_MS, UPDATE_RUNNING_MS } from '../src/controller.mjs';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

async function rig({ autoUpdate = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'roost-finish-'));
  const store = await Store.open({ home, secrets: 'file' });
  if (autoUpdate) store.updateSettings({ autoUpdate: true });
  let t = 1_000_000_000;
  const now = () => t;
  const config = {
    test: false, version: '0.3.2', appVersion: '0.3.2', origins: ['https://just-rice.github.io'],
    rpId: 'just-rice.github.io', site: 'https://just-rice.github.io/perch/connect.html',
  };
  const auth = new Auth({ store, config, log: null, now });
  const commands = [];
  const disk = { version: '0.3.2' };
  const installDirs = [];
  const installs = [];
  const latest = { release: null, checks: 0 };
  const result = { line: null, cleared: 0 };
  const updater = {
    clearUpdateResult: () => { result.cleared++; result.line = null; },
    takeUpdateReady: () => { const r = result.ready; result.ready = false; return !!r; },
    takeUpdateResult: async () => { const l = result.line; result.line = null; return l; },
    installedVersion: async (dir) => { installDirs.push(dir); return disk.version; },
    checkForUpdate: async () => { latest.checks++; return latest.release; },
    checkLatest: async () => { latest.checks++; return latest.offline ? { answered: false, update: null } : { answered: true, update: latest.release }; },
    installUpdate: (opts) => { installs.push(t); installDirs.push(opts?.installDir); return { started: true }; },
  };
  const rendezvous = { connectedCount: 1, status: () => [] };
  const notes = [];
  const c = new Controller({ config, store, auth, rendezvous, updater, now,
    app: { command: (name, args) => { commands.push(name); if (name === 'notify') notes.push(args.body); } } });
  c.installDir = 'C:\\Users\\Ann\\AppData\\Local\\Programs\\Roost';
  const lastActivity = () => store.config.log.at(-1)?.text ?? '';
  return {
    c, store, auth, disk, commands, installs, installDirs, latest, lastActivity, result, notes,
    advance: (ms) => { t += ms; },
    done: () => rmSync(home, { recursive: true, force: true }),
  };
}

test('nothing to finish while the copy on disk is the one running', async () => {
  const r = await rig();
  r.advance(10 * MIN);
  assert.equal(await r.c.tick(), null);
  assert.equal(r.c.state().restart, null);
  assert.equal(r.c.statusCommand().restart, undefined);
  r.done();
});

test('a newer copy on disk: offered at once, done by itself only after two quiet minutes, never under a viewer', async () => {
  const r = await rig();
  r.disk.version = '0.3.3';
  assert.equal(await r.c.tick(), null, 'Roost only just started: not straight away');
  assert.ok(r.installDirs.every(d => d === r.c.installDir), 'the VERSION file of the installed copy is read');
  assert.deepEqual(r.c.state().restart, { version: '0.3.3', running: '0.3.2', sameSigner: true, autoAfterMs: IDLE_BEFORE_AUTO_MS });
  assert.deepEqual(r.c.statusCommand().restart, { version: '0.3.3' }, 'the tray gets it too');

  // Someone connected: left alone however long it takes.
  const viewer = {};
  r.c.sessions.add(viewer);
  r.advance(30 * MIN);
  assert.equal(await r.c.tick(), null);
  r.c.sessions.delete(viewer);
  r.advance(IDLE_BEFORE_AUTO_MS / 2);
  assert.equal(await r.c.tick(), null, 'they only just left');
  assert.ok(!r.commands.includes('relaunch'));

  r.advance(IDLE_BEFORE_AUTO_MS / 2);
  assert.equal(await r.c.tick(), 'restart');
  assert.deepEqual(r.commands.filter(x => x === 'relaunch'), ['relaunch']);
  assert.match(r.lastActivity(), /restarted by itself to finish updating to 0\.3\.3/);

  // The restart didn't take (still running 0.3.2): not tried again straight away, but still offered.
  r.advance(5 * MIN);
  assert.equal(await r.c.tick(), null);
  assert.equal(r.c.state().restart.version, '0.3.3');
  r.advance(30 * MIN);
  assert.equal(await r.c.tick(), 'restart', 'tried again half an hour later');
  r.done();
});

test('Restart to Finish Updating in the tray restarts, and says why in the activity log', async () => {
  const r = await rig();
  r.disk.version = '0.3.3';
  await r.c.refreshInstalled();
  await r.c._menu('restart');
  assert.deepEqual(r.commands, ['relaunch']);
  assert.equal(r.lastActivity(), 'Roost restarted from the tray to finish updating to 0.3.3');
  r.done();
});

test('a development run (no install folder) never looks for a copy on disk', async () => {
  const r = await rig();
  r.c.installDir = null;
  r.disk.version = '0.3.3';
  r.advance(10 * MIN);
  assert.equal(await r.c.tick(), null);
  assert.equal(r.c.state().restart, null);
  assert.equal(r.installDirs.length, 0);
  r.done();
});

test('the copy on disk unreadable mid-install changes nothing', async () => {
  const r = await rig();
  r.disk.version = '0.3.3';
  await r.c.refreshInstalled();
  r.disk.version = null;
  await r.c.refreshInstalled();
  assert.equal(r.c.state().restart.version, '0.3.3');
  r.disk.version = '0.3.2';
  await r.c.refreshInstalled();
  assert.equal(r.c.state().restart, null, 'back to the running version: nothing to finish');
  r.done();
});

test('automatic updates: off by default, then only when idle, and once per version', async () => {
  const r = await rig();
  assert.equal(r.store.settings.autoUpdate, false);
  r.c.update = { version: '0.3.3', url: 'https://github.com/Just-Rice/perch/releases/tag/v0.3.3', notes: '' };
  r.advance(10 * MIN);
  assert.equal(await r.c.tick(), null, 'off: only offered');
  assert.equal(r.installs.length, 0);

  await assert.rejects(() => r.c.updateSettings({ autoUpdate: 'yes' }), /true or false/);
  await r.c.updateSettings({ autoUpdate: true });
  assert.match(r.lastActivity(), /Automatic updates turned on/);
  r.c.guests.add({});
  assert.equal(await r.c.tick(), null, 'a guest is watching');
  r.c.guests.clear();
  r.advance(IDLE_BEFORE_AUTO_MS);
  assert.equal(await r.c.tick(), 'update');
  assert.equal(r.installs.length, 1);
  assert.match(r.lastActivity(), /Updating by itself to Roost 0\.3\.3/);
  assert.equal(r.installDirs.at(-1), r.c.installDir, 'the install script is looked for in the install folder');
  r.advance(10 * MIN);
  assert.equal(await r.c.tick(), null, 'not again for the same version straight away');
  assert.equal(r.installs.length, 1);
  r.done();
});

test('a version that keeps being undone is tried every six hours at first, then every three days; a newer one at once', async () => {
  const r = await rig({ autoUpdate: true });
  r.latest.release = { version: '0.3.3', url: '', notes: '' };
  await r.c.checkForUpdates();
  const tries = async hours => { const n = r.installs.length; for (let i = 0; i < hours * 2; i++) { r.advance(30 * MIN); await r.c.tick(); } return r.installs.length - n; };
  assert.equal(await tries(13), 3);
  assert.equal(await tries(65), 0);
  assert.equal(await tries(12), 1);
  r.latest.release = { version: '0.3.4', url: '', notes: '' };
  await r.c.checkForUpdates();
  assert.equal(await tries(1), 1);
  r.done();
});

test('a check that got no answer forgets nothing, and is made again in twenty minutes', async () => {
  const r = await rig();
  r.latest.release = { version: '0.3.3', url: '', notes: '' };
  await r.c.checkForUpdates();
  r.latest.offline = true;
  r.advance(24 * HOUR); await r.c.tick();
  assert.deepEqual([r.latest.checks, r.c.update?.version], [2, '0.3.3'], 'still offered');
  r.advance(19 * MIN); await r.c.tick();
  assert.equal(r.latest.checks, 2);
  r.latest.offline = false; r.latest.release = null;
  r.advance(MIN); await r.c.tick();
  assert.deepEqual([r.latest.checks, r.c.update], [3, null], 'an answer counts');
  r.advance(HOUR); await r.c.tick();
  assert.equal(r.latest.checks, 3);
  r.done();
});

test('new releases are looked for daily, or every six hours with automatic updates on', async () => {
  const r = await rig();
  r.c.lastUpdateCheckAt = 0; // as if main.mjs's first check had run
  r.advance(0);
  const checksAfter = async (ms) => { r.advance(ms); await r.c.tick(); return r.latest.checks; };
  r.c.lastUpdateCheckAt = r.c.now();
  assert.equal(await checksAfter(7 * HOUR), 0);
  assert.equal(await checksAfter(17 * HOUR), 1, 'a day on');
  await r.c.updateSettings({ autoUpdate: true });
  r.latest.release = { version: '0.3.3', url: '', notes: '' };
  assert.equal(await checksAfter(6 * HOUR), 2, 'six hours on');
  assert.equal(r.c.update.version, '0.3.3');
  r.done();
});

test('a PC whose own relay was set up before 0.3.2 keeps accepting sign-ins there, once', async () => {
  const r = await rig();
  const base = 'https://perch-relay.someone.workers.dev';
  await r.store.setWorkerRelay({ url: base, secret: 'x'.repeat(43) });
  assert.equal(r.auth.siteFor(base), null, 'saved before Roost made it a sign-in site');
  r.c._keepOwnRelaySite();
  assert.equal(r.auth.siteFor(base)?.origin, base);
  assert.equal(r.auth.siteFor(base).builtIn, false, 'this PC only, and removable');
  assert.match(r.lastActivity(), /still accepted from https:\/\/perch-relay\.someone\.workers\.dev/);
  // Removed by the owner later: it stays removed.
  r.store.removeSite(base);
  r.c._keepOwnRelaySite();
  assert.equal(r.auth.siteFor(base), null);
  r.done();
});

test('without a relay of its own a PC gets no extra sign-in site', async () => {
  const r = await rig();
  r.c._keepOwnRelaySite();
  assert.deepEqual(r.auth.sites().map(x => x.origin), ['https://just-rice.github.io']);
  r.done();
});

test('the owner\'s viewer is offered the update, and may start it from afar', async () => {
  const r = await rig();
  assert.equal(r.c.updateOffer(), null, 'nothing newer: nothing offered');
  r.latest.release = { version: '0.3.3', url: 'https://github.com/Just-Rice/perch/releases/tag/roost-v0.3.3', notes: '' };
  await r.c.checkForUpdates();
  assert.deepEqual(r.c.updateOffer(), { version: '0.3.3' });
  assert.deepEqual(await r.c.updateFromViewer({ label: 'Chrome on Chromebook' }), { version: '0.3.3' });
  assert.equal(r.installs.length, 1, 'the install script was started');
  assert.match(r.lastActivity(), /Updating to Roost 0\.3\.3 \(asked for by Chrome on Chromebook\)/);
  r.done();
});

test('a newer copy already on disk: the viewer is offered a restart', async () => {
  const r = await rig();
  r.disk.version = '0.3.3';
  await r.c.refreshInstalled();
  assert.deepEqual(r.c.updateOffer(), { version: '0.3.3', restart: true });
  await r.c.updateFromViewer({ label: 'Safari on iPhone' });
  assert.deepEqual(r.commands, ['relaunch']);
  assert.equal(r.installs.length, 0);
  r.done();
});

test('Update clicked again while the install script runs starts no second one, and says it is updating', async () => {
  const r = await rig();
  await r.c._menu('update');
  assert.equal(r.installs.length, 1);
  assert.equal(r.result.cleared, 1, 'the last result is cleared first, so what is read later is this one');
  assert.match(r.notes.at(-1), /Updating Roost: it closes and opens again by itself/);
  for (let i = 0; i < 9; i++) { r.advance(5_000); await r.c._menu('update'); }
  assert.equal(r.installs.length, 1, 'ten clicks in under a minute: one install');
  assert.match(r.notes.at(-1), /already updating/);
  // Still on the old version long after: it can be tried again.
  r.advance(UPDATE_RUNNING_MS);
  await r.c._menu('update');
  assert.equal(r.installs.length, 2);
  r.done();
});

test('what the install script reports is logged once; a failure says why and lets Update be tried again at once', async () => {
  const r = await rig();
  const logged = [];
  r.c.log = { child: () => ({ info: m => logged.push(['info', m]), warn: m => logged.push(['warn', m]) }), info() {}, warn() {}, debug() {} };
  await r.c.installUpdate();
  r.result.line = "failed: couldn't unpack the download into C:\\Users\\Ann\\AppData\\Local\\Programs.";
  assert.match(await r.c.takeUpdateResult(), /^failed/);
  assert.deepEqual(logged.at(-1), ['warn', "updater: the update didn't finish: couldn't unpack the download into C:\\Users\\Ann\\AppData\\Local\\Programs."]);
  assert.match(r.notes.at(-1), /^The update didn't finish: couldn't unpack/);
  assert.equal(await r.c.takeUpdateResult(), null, 'reported once');
  await r.c.installUpdate();
  assert.equal(r.installs.length, 2, 'after a failure Update works again straight away');

  r.result.line = 'installed 0.3.3';
  await r.c.takeUpdateResult();
  assert.deepEqual(logged.at(-1), ['info', 'updater: the install script says: installed 0.3.3']);
  r.done();
});

test('Roost closes itself once the install script has the new version ready, and for nothing left by an older one', async (t) => {
  const r = await rig();
  let quits = 0;
  r.c.onQuit = () => { quits++; };
  const later = ms => new Promise(f => setTimeout(f, ms));
  try {
    r.result.ready = true; // (an update cut short yesterday)
    await r.c.installUpdate();
    await later(700);
    assert.equal(quits, 0);
    r.result.ready = true;
    for (let i = 0; i < 40 && !quits; i++) await later(50);
    await later(700);
    assert.equal(quits, 1);
  } finally { clearInterval(r.c.readyTimer); r.done(); }
});

test('a full disk: a removed device and a pause end the sessions all the same, and are written down later', async () => {
  const r = await rig();
  const ended = [];
  const session = (deviceId) => ({ deviceId, label: deviceId, end(reason) { ended.push([deviceId, reason]); r.c.sessions.delete(this); } });
  const full = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  let fails = true;
  const save = r.store.save;
  // (As save() does when the file can't be written.)
  r.store.save = function () { if (fails) { this.unsaved = full.message; throw full; } save.call(this); };
  try {
    fails = false;
    for (const id of ['lost', 'mine']) r.store.addDevice({ id, publicKey: 'pk', counter: 0, label: id });
    fails = true;
    for (const id of ['lost', 'mine']) r.c.sessions.add(session(id));
    assert.throws(() => r.c.deviceRemove('lost'), /ENOSPC/);
    assert.deepEqual(ended, [['lost', 'removed']]);
    await assert.rejects(r.c.updateSettings({ paused: true }), /ENOSPC/);
    assert.deepEqual(ended.at(-1), ['mine', 'paused']);
    r.c.sessions.add({ ...session('spare'), route: 'backup' });
    await assert.rejects(r.c.backupRemove(), /ENOSPC/);
    assert.deepEqual(ended.at(-1), ['spare', 'removed']);
    await assert.rejects(r.c.updateSettings({ nonsense: 1 }), /no setting/);
    fails = false;
    await r.c.tick();
    const saved = JSON.parse(readFileSync(r.store.path, 'utf8'));
    assert.deepEqual([saved.devices.map(d => d.id), saved.settings.paused], [['mine'], true]);
  } finally { r.done(); }
});

test("a check's answer: the newer release, null for the newest, false when GitHub gave no answer", async () => {
  const r = await rig();
  r.latest.release = null;
  assert.equal(await r.c.checkForUpdates(), null);
  r.latest.offline = true;
  assert.equal(await r.c.checkForUpdates(), false, 'nobody knows');
  r.latest.offline = false; r.latest.release = { version: '9.9.9', url: '', notes: '' };
  assert.equal((await r.c.checkForUpdates()).version, '9.9.9');
  r.latest.offline = true;
  assert.equal((await r.c.checkForUpdates()).version, '9.9.9', 'what was known still holds');
  r.done();
});
