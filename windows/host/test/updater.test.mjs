// The updater: version comparison, reading GitHub's latest release (with a fake fetch, never the network) and
// starting the install script (with a fake spawn, never for real). Run: node --test test/updater.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tempDir } from './tmp.mjs';
import {
  checkForUpdate, checkLatest, installUpdate, installCommand, installedVersion, powershellPath, parseVersion, compareVersions,
  clearUpdateResult, takeUpdateResult, UPDATE_RESULT_FILE, takeUpdateReady, UPDATE_READY_FILE,
  RELEASES_API, INSTALL_SCRIPT_URL,
} from '../src/updater.mjs';

const release = (over = {}) => ({
  tag_name: 'windows-v0.2.0',
  html_url: 'https://github.com/Just-Rice/perch/releases/tag/windows-v0.2.0',
  draft: false,
  prerelease: false,
  body: 'Smoother video on slow networks.\r\n\r\nFixes a crash when a display is unplugged.',
  ...over,
});

// A fake fetch that records what it was asked and answers with `answer` (an object -> 200 JSON, a function, or an Error).
function fakeFetch(answer, status = 200) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    if (answer instanceof Error) throw answer;
    if (typeof answer === 'function') return answer(url, opts);
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => (typeof answer === 'string' ? JSON.parse(answer) : answer),
    };
  };
  fn.calls = calls;
  return fn;
}

const quiet = () => {};
// GitHub's answer: a list of releases, newest first (Perch's and Roost's mixed).
const one = (over) => [release(over)];

test('versions compare the SemVer way', () => {
  // The ordering example from semver.org §11, plus some of our own.
  const ordered = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11',
    '1.0.0-rc.1', '1.0.0', '1.0.1', '1.1.0', '1.9.0', '1.10.0', '2.0.0', '10.0.0'];
  for (let i = 0; i < ordered.length; i++) {
    for (let j = 0; j < ordered.length; j++) {
      const c = Math.sign(compareVersions(ordered[i], ordered[j]));
      assert.equal(c, Math.sign(i - j), `${ordered[i]} vs ${ordered[j]}`);
    }
  }
  assert.equal(compareVersions('v1.2.3', '1.2.3'), 0, 'a leading v is fine');
  assert.equal(compareVersions('1.2.3+build.7', '1.2.3+other'), 0, 'build metadata is ignored');
  assert.deepEqual(parseVersion('v1.2.3-beta.2+b5'), { major: 1, minor: 2, patch: 3, pre: ['beta', 2] });
  for (const bad of ['', '1', '1.2', '1.2.3.4', '01.2.3', '1.02.3', '1.2.3-01', '1.2.3-', 'latest', 'v', null, undefined, 42]) {
    assert.equal(parseVersion(bad), null, `not a version: ${bad}`);
  }
  assert.throws(() => compareVersions('1.0.0', 'nope'));
});

test('a newer release is offered, with its page and short notes', async () => {
  const f = fakeFetch(one());
  const u = await checkForUpdate('0.1.0', { fetchImpl: f, log: quiet });
  assert.deepEqual(u, {
    version: '0.2.0',
    url: 'https://github.com/Just-Rice/perch/releases/tag/windows-v0.2.0',
    notes: 'Smoother video on slow networks.\n\nFixes a crash when a display is unplugged.',
  });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, RELEASES_API);
  assert.equal(RELEASES_API, 'https://api.github.com/repos/Just-Rice/perch/releases?per_page=50');
  const headers = f.calls[0].opts.headers;
  assert.match(headers['User-Agent'], /^Roost\/0\.1\.0 /);
  assert.equal(headers.Accept, 'application/vnd.github+json');
  assert.ok(f.calls[0].opts.signal instanceof AbortSignal, 'has a timeout');
  // A release after a pre-release of the same version counts as newer.
  assert.equal((await checkForUpdate('0.2.0-beta.3', { fetchImpl: fakeFetch(one()), log: quiet }))?.version, '0.2.0');
  // Two-digit parts compare as numbers, not text.
  assert.equal((await checkForUpdate('0.9.0', { fetchImpl: fakeFetch(one({ tag_name: 'windows-v0.10.0' })), log: quiet }))?.version, '0.10.0');
  // A tag without the v, and with build metadata.
  assert.equal((await checkForUpdate('0.1.0', { fetchImpl: fakeFetch(one({ tag_name: 'windows-0.3.1+win' })), log: quiet }))?.version, '0.3.1');
});

test('the same or an older release is no update', async () => {
  assert.equal(await checkForUpdate('0.2.0', { fetchImpl: fakeFetch(one()), log: quiet }), null);
  assert.equal(await checkForUpdate('v0.2.0', { fetchImpl: fakeFetch(one()), log: quiet }), null);
  assert.equal(await checkForUpdate('0.3.0', { fetchImpl: fakeFetch(one()), log: quiet }), null);
  assert.equal(await checkForUpdate('1.0.0', { fetchImpl: fakeFetch(one({ tag_name: 'windows-v0.10.0' })), log: quiet }), null);
});

test('checkLatest tells "this is the newest" apart from "couldn\'t find out"', async () => {
  assert.deepEqual(await checkLatest('0.2.0', { fetchImpl: fakeFetch(one()), log: quiet }), { answered: true, update: null });
  const newer = await checkLatest('0.1.0', { fetchImpl: fakeFetch(one()), log: quiet });
  assert.deepEqual([newer.answered, newer.update.version], [true, '0.2.0']);
  assert.deepEqual(await checkLatest('0.2.0', { fetchImpl: async () => { throw new TypeError('fetch failed'); }, log: quiet }), { answered: false, update: null });
});

test('Perch\'s releases are passed over for the newest of Roost\'s own', async () => {
  const mixed = [release({ tag_name: 'v0.6.0', html_url: 'https://github.com/Just-Rice/perch/releases/tag/v0.6.0' }),
    release({ tag_name: 'windows-v0.4.0-beta.1', prerelease: true }), release({ tag_name: 'windows-v0.3.0' }), release()];
  assert.equal((await checkForUpdate('0.1.0', { fetchImpl: fakeFetch(mixed), log: quiet }))?.version, '0.3.0');
  assert.equal(await checkForUpdate('0.1.0', { fetchImpl: fakeFetch([release({ tag_name: 'v0.6.0' })]), log: quiet }), null);
  assert.equal(await checkForUpdate('0.1.0', { fetchImpl: fakeFetch([]), log: quiet }), null);
});

test('the newest is the highest version, not the first in GitHub\'s list', async () => {
  // As GitHub listed them on 27 December 2026: nobody was offered 0.2.100.
  const listed = ['v0.5.37', 'v0.5.36', 'windows-v0.2.99', 'windows-v0.2.100', 'windows-nightly', 'v0.5.35', 'windows-v0.2.98']
    .map(tag_name => release({ tag_name, html_url: `https://github.com/Just-Rice/perch/releases/tag/${tag_name}` }));
  const found = await checkForUpdate('0.2.99', { fetchImpl: fakeFetch(listed), log: quiet });
  assert.equal(found?.version, '0.2.100');
  assert.equal(found.url, 'https://github.com/Just-Rice/perch/releases/tag/windows-v0.2.100');
  assert.equal(await checkForUpdate('0.2.100', { fetchImpl: fakeFetch(listed), log: quiet }), null);
});

test('drafts and pre-releases are ignored', async () => {
  assert.equal(await checkForUpdate('0.1.0', { fetchImpl: fakeFetch(one({ prerelease: true })), log: quiet }), null);
  assert.equal(await checkForUpdate('0.1.0', { fetchImpl: fakeFetch(one({ draft: true })), log: quiet }), null);
});

test('strange answers and network trouble are "no update", never an error', async () => {
  const logs = [];
  const log = (m) => logs.push(m);
  const cases = {
    'no tag': one({ tag_name: undefined }),
    'tag not a version': one({ tag_name: 'windows-nightly' }),
    'tag a number': one({ tag_name: 3 }),
    'one release, not a list': release(),
    'null': null,
    'a string': 'windows-v0.2.0',
  };
  for (const [what, answer] of Object.entries(cases)) {
    assert.equal(await checkForUpdate('0.1.0', { fetchImpl: fakeFetch(answer), log }), null, what);
  }
  // Bad JSON.
  const badJson = fakeFetch(() => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } }));
  assert.equal(await checkForUpdate('0.1.0', { fetchImpl: badJson, log }), null);
  // HTTP errors: no releases yet (404), rate limited (403), GitHub down (502).
  for (const status of [404, 403, 429, 502]) {
    assert.equal(await checkForUpdate('0.1.0', { fetchImpl: fakeFetch({ message: 'x' }, status), log }), null, `HTTP ${status}`);
  }
  // No network.
  assert.equal(await checkForUpdate('0.1.0', { fetchImpl: fakeFetch(new TypeError('fetch failed')), log }), null);
  // fetch itself missing or throwing synchronously.
  assert.equal(await checkForUpdate('0.1.0', { fetchImpl: () => { throw new Error('boom'); }, log }), null);
  // Our own version unreadable: don't even ask.
  const f = fakeFetch(one());
  assert.equal(await checkForUpdate('dev', { fetchImpl: f, log }), null);
  assert.equal(f.calls.length, 0);
  assert.ok(logs.length >= 10, 'each problem was logged');
  assert.ok(logs.every(m => m.startsWith('updater: ')));
});

test('a slow GitHub times out instead of hanging', async () => {
  // A fetch that only ends when its signal aborts, like a real one would.
  const hanging = (url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  });
  const logs = [];
  const started = Date.now();
  // AbortSignal.timeout's timer doesn't hold the process open, and nothing else here does, so without this the test
  // runner sees an empty event loop and cancels the test before the timeout can fire.
  const keepAlive = setTimeout(() => {}, 5000);
  try {
    assert.equal(await checkForUpdate('0.1.0', { fetchImpl: hanging, log: (m) => logs.push(m), timeoutMs: 150 }), null);
  } finally {
    clearTimeout(keepAlive);
  }
  assert.ok(Date.now() - started < 2000);
  assert.match(logs[0], /timed out/);
});

test('notes are cut to about 500 characters and links stay on our release pages', async () => {
  const words = Array.from({ length: 300 }, (_, i) => `word${i}`).join(' ');
  const u = await checkForUpdate('0.1.0', { fetchImpl: fakeFetch(one({ body: words })), log: quiet });
  assert.ok(u.notes.length <= 501, `${u.notes.length} characters`);
  assert.ok(u.notes.length > 300);
  assert.ok(u.notes.endsWith('…'));
  assert.match(u.notes, /word\d+…$/, 'cut between words');
  const empty = await checkForUpdate('0.1.0', { fetchImpl: fakeFetch(one({ body: null })), log: quiet });
  assert.equal(empty.notes, '');
  for (const html_url of ['https://evil.example/roost', 'javascript:alert(1)', 'https://github.com/Someone-Else/perch/releases/tag/windows-v0.2.0', undefined]) {
    const r = await checkForUpdate('0.1.0', { fetchImpl: fakeFetch(one({ html_url })), log: quiet });
    assert.equal(r.url, 'https://github.com/Just-Rice/perch/releases/tag/windows-v0.2.0', String(html_url));
  }
});

const WIN_ENV = { SystemRoot: 'C:\\Windows', TEMP: 'C:\\Users\\Ann\\AppData\\Local\\Temp' };
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

test('Windows PowerShell is started by its full path when Windows says where it is', () => {
  assert.equal(powershellPath(WIN_ENV), POWERSHELL);
  assert.equal(powershellPath({ windir: 'D:\\Win' }), 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(powershellPath({}), 'powershell.exe');
});

test('the install script: install.ps1 from the installed copy, or else from the website', () => {
  const dir = tempDir('roost-install-');
  const local = join(dir, 'install.ps1');
  const withIt = installCommand({ installDir: dir, env: WIN_ENV, exists: p => p === local });
  assert.deepEqual(withIt, {
    cmd: POWERSHELL,
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', local, '-Update'],
  });
  for (const opts of [{ installDir: dir, exists: () => false }, { installDir: null, exists: () => true }]) {
    const { cmd, args } = installCommand({ ...opts, env: WIN_ENV });
    assert.equal(cmd, POWERSHELL);
    assert.deepEqual(args.slice(0, 5), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command']);
    assert.equal(args.length, 6);
    assert.match(args[5], /Tls12/);
    assert.ok(args[5].includes(`DownloadString('${INSTALL_SCRIPT_URL}')`));
    assert.match(args[5], /\) -Update$/, 'run with -Update');
  }
  assert.equal(INSTALL_SCRIPT_URL, 'https://just-rice.github.io/perch/windows/install.ps1');
});

test('installUpdate starts the install script detached and lets go of it', () => {
  const spawned = [];
  let unrefs = 0;
  const spawnImpl = (cmd, args, opts) => {
    spawned.push({ cmd, args, opts });
    return { unref: () => { unrefs++; }, on: () => {} };
  };
  const installDir = 'C:\\Users\\Ann\\AppData\\Local\\Programs\\Roost';
  assert.deepEqual(installUpdate({ spawnImpl, log: quiet, installDir, env: WIN_ENV, exists: () => true }), { started: true });
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, POWERSHELL);
  assert.deepEqual(spawned[0].args, installCommand({ installDir, env: WIN_ENV, exists: () => true }).args);
  assert.ok(spawned[0].args.includes('-Update'));
  assert.equal(spawned[0].opts.detached, true);
  assert.equal(spawned[0].opts.stdio, 'ignore');
  assert.equal(spawned[0].opts.windowsHide, true);
  assert.equal(unrefs, 1);
});

test('installUpdate copes with whatever the caller hands it', () => {
  // The controller may pass {log, installDir}, the update it found, or nothing; none of that may stop it starting
  // (only the spawn is faked here, by replacing it on the options object that carries the test hook).
  const logs = [];
  const spawnImpl = () => ({ unref() {}, on() {} });
  assert.deepEqual(installUpdate({ spawnImpl, log: (m) => logs.push(m), exists: () => false }), { started: true });
  assert.deepEqual(logs, ['updater: update started (install.ps1 from the website)']);
  assert.deepEqual(installUpdate({ spawnImpl, log: quiet, version: '0.2.0', url: 'x', notes: '' }), { started: true });
  // A failure to start is logged, not thrown (spawn reports it later, as an 'error' event).
  const errors = [];
  let onError;
  installUpdate({ spawnImpl: () => ({ unref() {}, on(ev, fn) { if (ev === 'error') onError = fn; } }), log: (m) => errors.push(m) });
  onError(new Error('spawn powershell.exe ENOENT'));
  assert.match(errors.at(-1), /couldn't start the update \(spawn powershell\.exe ENOENT\)/);
});

test('the version on disk comes from the install folder\'s VERSION file', async () => {
  const dir = tempDir('roost-version-');
  assert.equal(await installedVersion(dir), null, 'no VERSION file (yet)');
  writeFileSync(join(dir, 'VERSION'), '0.2.1\r\n');
  assert.equal(await installedVersion(dir), '0.2.1');
  writeFileSync(join(dir, 'VERSION'), '\uFEFF0.3.0-beta.1');
  assert.equal(await installedVersion(dir), '0.3.0-beta.1', 'a byte-order mark (PowerShell writes one) is fine');
  for (const junk of ['', 'latest', '0.3', '<script>']) {
    writeFileSync(join(dir, 'VERSION'), junk);
    assert.equal(await installedVersion(dir), null, JSON.stringify(junk));
  }
  assert.equal(await installedVersion(null), null, 'a development run has no install folder');
});

test('the install script\'s result: read once (BOM and all), then gone; cleared before an update', async () => {
  const { mkdtempSync, writeFileSync, existsSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const home = mkdtempSync(join(tmpdir(), 'roost-result-'));
  assert.equal(await takeUpdateResult(home), null, 'no update finished');
  assert.equal(takeUpdateReady(home), false);
  writeFileSync(join(home, UPDATE_READY_FILE), '0.3.30');
  assert.deepEqual([takeUpdateReady(home), takeUpdateReady(home), takeUpdateReady(null)], [true, false, false], 'once');
  writeFileSync(join(home, UPDATE_RESULT_FILE), '\uFEFFfailed: the download didn\'t finish. Try again.\r\n');
  assert.equal(await takeUpdateResult(home), "failed: the download didn't finish. Try again.");
  assert.equal(existsSync(join(home, UPDATE_RESULT_FILE)), false);
  assert.equal(await takeUpdateResult(home), null);
  writeFileSync(join(home, UPDATE_RESULT_FILE), 'installed 0.2.64');
  clearUpdateResult(home);
  assert.equal(await takeUpdateResult(home), null, 'an old result never passes for the next update\'s');
  clearUpdateResult(home); clearUpdateResult(null); assert.equal(await takeUpdateResult(null), null);
  rmSync(home, { recursive: true, force: true });
});
