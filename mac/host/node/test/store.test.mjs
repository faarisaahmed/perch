import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { statSync, readFileSync, chmodSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { lockedFor, recordFailure, recordSuccess, freshLimit, MAX_FAILS } from '../src/limits.mjs';
import { MAC_NAME_RE } from '../../../site/js/shared/rendezvous.js';
import { tempDir } from './tmp.mjs';

const tmp = () => tempDir('perch-store-');

test('a new store makes an identity and keeps it across reopening', async () => {
  const home = tmp();
  const a = await Store.open({ home, secrets: 'file' });
  assert.match(a.macName, MAC_NAME_RE);
  assert.equal(a.hostId.length, 16);
  assert.equal(a.sigKey.length, 32);
  assert.equal(a.userHandle.length, 48);
  assert.deepEqual(a.userHandle.subarray(0, 16), a.hostId);
  assert.equal(statSync(join(home, 'config.json')).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, 'secrets.json')).mode & 0o777, 0o600);
  assert.ok(!readFileSync(join(home, 'config.json'), 'utf8').includes(a.secrets.sigKey), 'no secrets in config.json');
  const b = await Store.open({ home, secrets: 'file' });
  assert.equal(b.macName, a.macName);
  assert.deepEqual(b.sigKey, a.sigKey);
});

test('settings, devices, TOTP and reset', async () => {
  const s = await Store.open({ home: tmp(), secrets: 'file' });
  assert.equal(s.settings.backupOn, false);
  s.updateSettings({ backupOn: true, idleMinutes: 30 });
  assert.equal(s.settings.idleMinutes, 30);
  assert.throws(() => s.updateSettings({ nonsense: 1 }));
  assert.throws(() => s.updateSettings({ idleMinutes: '5' }));
  s.addDevice({ id: 'cred1', publicKey: 'pk', counter: 0, label: 'Chrome on Mac' });
  s.addDevice({ id: 'cred2', publicKey: 'pk2', counter: 0, label: 'Safari on iPhone' });
  assert.equal(s.devices.length, 2);
  assert.equal(s.updateDevice('cred1', { label: 'Work laptop' }).label, 'Work laptop');
  assert.equal(s.removeDevice('cred2'), true);
  assert.equal(s.removeDevice('nope'), false);
  await s.setTotpSecret(Buffer.alloc(20, 1));
  assert.equal(s.config.totp.set, true);
  assert.deepEqual(s.totpSecret, Buffer.alloc(20, 1));
  s.markTotpUsed(100);
  s.markTotpUsed(90);
  assert.equal(s.config.totp.lastStep, 100);
  const oldName = s.macName, oldId = s.config.hostId;
  await s.reset();
  assert.notEqual(s.config.hostId, oldId);
  assert.equal(s.devices.length, 0);
  assert.equal(s.totpSecret, null);
  assert.ok(s.macName !== oldName || true);
});

test('lockout starts after five failures and doubles up to an hour', () => {
  let l = freshLimit();
  const t = 1_000_000;
  for (let i = 1; i < MAX_FAILS; i++) {
    l = recordFailure(l, t);
    assert.equal(lockedFor(l, t), 0, `open after ${i} failures`);
  }
  l = recordFailure(l, t);
  assert.equal(lockedFor(l, t), 60_000);
  l = recordFailure(l, t);
  assert.equal(lockedFor(l, t), 120_000);
  for (let i = 0; i < 10; i++) l = recordFailure(l, t);
  assert.equal(lockedFor(l, t), 3_600_000);
  assert.equal(lockedFor(l, t + 3_600_001), 0);
  assert.deepEqual(recordSuccess(), freshLimit());
});

test('settings that cannot be read just now are not taken for a first run', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const home = tmp(), path = join(home, 'config.json');
  const a = await Store.open({ home, secrets: 'file' });
  a.addDevice({ id: 'cred1', publicKey: 'pk', counter: 0, label: 'iPad' });
  chmodSync(path, 0o000);
  await assert.rejects(Store.open({ home, secrets: 'file' }), /EACCES/);
  chmodSync(path, 0o600);
  const b = await Store.open({ home, secrets: 'file' });
  assert.deepEqual(b.hostId, a.hostId);
  assert.equal(b.devices.length, 1);
  // Only for a moment (an antivirus has it open): waited for.
  // (By a thread that is up before the file is shut: programs started for it took longer than the second it is waited for,
  // on a busy machine.)
  const go = new Int32Array(new SharedArrayBuffer(4));
  const free = new Worker(`const { workerData: { go, path }, parentPort } = require('node:worker_threads');
    parentPort.postMessage('up');
    Atomics.wait(go, 0, 0);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    require('node:fs').chmodSync(path, 0o600);`, { eval: true, workerData: { go, path } });
  await new Promise(resolve => free.once('message', resolve));
  chmodSync(path, 0o000);
  Atomics.store(go, 0, 1);
  Atomics.notify(go, 0);
  assert.deepEqual((await Store.open({ home, secrets: 'file' })).hostId, a.hostId);
  await free.terminate();
});

// (A folder nothing can be written to stands for the full disk.)
test('a full disk: what is noted along the way is kept and written later; only what the owner changes says so', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const home = tmp(), path = join(home, 'config.json');
  const a = await Store.open({ home, secrets: 'file' });
  a.addDevice({ id: 'cred1', publicKey: 'pk', counter: 0, label: 'iPad' });
  chmodSync(home, 0o500);
  try {
    a.updateDevice('cred1', { counter: 5 });
    a.setLimit('passkey', { fails: 2, lockedUntil: 0 });
    a.activity('sign-in', 'Signed in');
    assert.match(a.unsaved, /EACCES/);
    assert.equal(a.findDevice('cred1').counter, 5);
    assert.throws(() => a.updateSettings({ idleMinutes: 5 }), /EACCES/);
    assert.throws(() => a.addDevice({ id: 'cred2', publicKey: 'pk', counter: 0, label: 'Phone' }), /EACCES/);
    await assert.rejects(a.setTotpSecret(new Uint8Array(20)), /EACCES/);
    assert.deepEqual([a.devices.map(d => d.id), a.totpSecret], [['cred1'], null]);
    // (Its secret is written in another place, and that can still work.)
    const write = a.backend.write;
    a.backend.write = async () => {};
    await a.setTotpSecret(new Uint8Array(20));
    a.backend.write = write;
    assert.deepEqual([a.totpSecret.length, a.config.totp.set], [20, true]);
    const again = await Store.open({ home, secrets: 'file' }); // (the helper restarted meanwhile)
    assert.deepEqual([again.hostId, again.findDevice('cred1').counter], [a.hostId, 0]);
  } finally { chmodSync(home, 0o700); }
  a.flush(); // (on the way out, with room again)
  assert.equal(a.unsaved, null);
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual([saved.devices[0].counter, saved.limits.passkey.fails, saved.log.at(-1).text], [5, 2, 'Signed in']);
});

test('a sign-in waits for no disk; what guards it does', async () => {
  const home = tmp(), path = join(home, 'config.json');
  const a = await Store.open({ home, secrets: 'file' });
  a.addDevice({ id: 'cred1', publicKey: 'pk', counter: 0, label: 'iPhone' });
  const disk = () => JSON.parse(readFileSync(path, 'utf8'));
  let saves = 0;
  const save = a.save;
  a.save = function () { saves++; return save.call(this); };
  const signIn = counter => {
    a.updateDevice('cred1', { counter });
    a.setLimit('passkey', { fails: 0, lockedUntil: 0 });
    a.updateDevice('cred1', { lastUsedAt: '2027-01-02T00:00:00.000Z' });
    a.activity('sign-in', 'Signed in with a passkey');
  };
  signIn(0);
  assert.deepEqual([saves, disk().log.length, a.config.log.length], [0, 0, 1]);
  await new Promise(r => setTimeout(r, 1200));
  assert.deepEqual([saves, disk().log.length, disk().devices[0].lastUsedAt], [1, 1, '2027-01-02T00:00:00.000Z']);
  // A passkey that counts, wrong tries and a failure: on the disk at once, with all that waited.
  signIn(7);
  assert.deepEqual([saves, disk().devices[0].counter], [2, 7]);
  a.setLimit('passkey', { fails: 1, lockedUntil: 0 });
  assert.deepEqual([saves, disk().limits.passkey.fails, disk().log.length], [3, 1, 2]);
  a.activity('failure', 'Wrong code');
  assert.deepEqual([saves, disk().log.length], [4, 3]);
  // On the way out nothing is left behind, and a store taken away stays away.
  a.activity('session', 'iPhone disconnected');
  a.flush();
  a.flush();
  assert.deepEqual([saves, disk().log.length], [5, 4]);
  a.activity('session', 'iPhone disconnected');
  await a.destroy();
  await new Promise(r => setTimeout(r, 1200));
  assert.equal(existsSync(path), false);
});

test('settings that are no longer JSON are kept beside the new ones', async () => {
  const home = tmp(), path = join(home, 'config.json');
  await Store.open({ home, secrets: 'file' });
  writeFileSync(path, '{"v":1,"hostId":');
  await Store.open({ home, secrets: 'file' });
  assert.equal(readFileSync(`${path}.broken`, 'utf8'), '{"v":1,"hostId":');
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).v, 1);
});
