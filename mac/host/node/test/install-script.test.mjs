// site/install.sh, run for real against a stand-in for GitHub's releases API that only records what it is asked:
// which release an install and an update go for. (The release it sends has no files, so the script stops there,
// before it downloads or touches anything.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../../site/install.sh', import.meta.url));
const onMac = process.platform === 'darwin';

async function run(args, env) {
  const asked = [];
  const server = http.createServer((req, res) => {
    asked.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ tag_name: 'v9.9.9', assets: [] }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const api = `http://127.0.0.1:${server.address().port}/releases`;
  try {
    const out = await new Promise((resolve) => {
      const env2 = { ...process.env, PERCH_RELEASES_API: api, ...env };
      for (const [k, v] of Object.entries(env2)) if (v === undefined) delete env2[k];
      const p = spawn('/bin/bash', [SCRIPT, ...args], { env: env2 });
      let text = '';
      p.stdout.on('data', d => { text += d; });
      p.stderr.on('data', d => { text += d; });
      p.on('close', code => resolve({ code, text }));
    });
    return { ...out, asked };
  } finally {
    server.close();
  }
}

test('an install that names a version asks for that version', { skip: !onMac && 'macOS only' }, async () => {
  const r = await run([], { PERCH_VERSION: '0.5.2' });
  assert.deepEqual(r.asked, ['/releases/tags/v0.5.2']);
  assert.notEqual(r.code, 0); // the stand-in's release has no files
});

test("Perch's Update always asks for the latest release, even when Perch was opened with PERCH_VERSION",
  { skip: !onMac && 'macOS only' }, async () => {
    const r = await run(['--update'], { PERCH_VERSION: '0.5.2' });
    assert.deepEqual(r.asked, ['/releases/latest']);
    assert.match(r.text, /doesn't have the files/);
  });

// The whole script, in a folder of its own: a made-up Perch 1 that is running, a release of Perch 2, and stand-ins for the
// commands that would reach this Mac's own Perch. `faulty`: shell for one of them, put before what it does otherwise.
// `named`: whether the folder is given (--dir), or to be found out.
async function update(t, faulty = {}, { named = true, home = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'perch-install-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const apps = join(dir, 'Apps'), bin = join(dir, 'bin'), said = join(dir, 'said'), running = join(dir, 'running');
  const app = (where, version) => {
    mkdirSync(join(where, 'Perch.app/Contents/Helpers'), { recursive: true });
    writeFileSync(join(where, 'Perch.app/Contents/Helpers/node'), '', { mode: 0o755 });
    writeFileSync(join(where, 'Perch.app/Contents/Info.plist'), `<?xml version="1.0"?><plist version="1.0"><dict>
      <key>CFBundleIdentifier</key><string>io.github.just-rice.perch</string><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`);
  };
  app(apps, '1'); app(join(dir, 'new'), '2'); app(join(dir, 'Other'), '1');
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', join(dir, 'new/Perch.app'), join(dir, 'Perch.zip')]);
  const zip = readFileSync(join(dir, 'Perch.zip'));
  writeFileSync(said, ''); writeFileSync(running, '');
  const log = join(dir, 'home/Library/Logs/Perch/host.log'); // (never this Mac's own)
  mkdirSync(dirname(log), { recursive: true }); writeFileSync(log, 'before\n');
  mkdirSync(bin);
  const version = `$(/usr/bin/defaults read "$APPS/Perch.app/Contents/Info" CFBundleShortVersionString 2>/dev/null || echo none)`;
  const commands = {
    codesign: 'exit 0', sleep: '/bin/sleep 0.01',
    pgrep: '[ -e "$RUNNING" ] && echo 77',
    ps: 'echo "$APPS/Perch.app/Contents/MacOS/Perch"', mdfind: 'echo "$OTHER/Perch.app"', pkill: 'rm -f "$RUNNING"',
    osascript: `echo "quit beside $(ls "$APPS" | sed 's/[.][0-9]*$//' | tr '\\n' ' ')" >> "$SAID"; rm -f "$RUNNING"`,
    open: `echo "open ${version}" >> "$SAID"; touch "$RUNNING"`,
    ditto: '/usr/bin/ditto "$@"', mv: '/bin/mv "$@"', rm: '/bin/rm "$@"',
  };
  for (const [name, body] of Object.entries(commands)) {
    writeFileSync(join(bin, name), `#!/bin/bash\n${faulty[name] ?? ''}\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const server = http.createServer((req, res) => {
    const at = `http://127.0.0.1:${server.address().port}`, files = ['', '-intel'].map(s => `Perch-2.0.0${s}.zip`);
    if (req.url.endsWith('.zip')) return res.end(zip);
    if (req.url.endsWith('.sha256')) return res.end(createHash('sha256').update(zip).digest('hex'));
    res.end(JSON.stringify({ tag_name: 'v2.0.0', assets: files.flatMap(f => [f, `${f}.sha256`]).map(f => ({ browser_download_url: `${at}/${f}` })) }, null, 1));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  // (Never this Mac's own /Applications, whatever the script decides.)
  const script = join(dir, 'install.sh');
  writeFileSync(script, readFileSync(SCRIPT, 'utf8').replaceAll('/Applications', join(dir, 'NotHere')));
  const code = await new Promise(resolve => {
    const p = spawn('/bin/bash', [script, '--update', ...(named ? ['--dir', apps] : [])], { stdio: 'ignore', env: { ...process.env, HOME: home ? join(dir, 'home') : undefined, PATH: `${bin}:${process.env.PATH}`, APPS: apps, OTHER: join(dir, 'Other'),
      SAID: said, RUNNING: running, PERCH_RELEASES_API: `http://127.0.0.1:${server.address().port}/releases` } });
    p.on('close', (c, sig) => resolve(sig ?? c));
  });
  update.logged = readFileSync(log, 'utf8').split('\n').slice(1, -1).map(l => l.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z /, ''));
  return { code, said: readFileSync(said, 'utf8').trim().split('\n').filter(Boolean), left: readdirSync(apps), running: existsSync(running),
    version: execFileSync('/usr/bin/defaults', ['read', join(apps, 'Perch.app/Contents/Info'), 'CFBundleShortVersionString'], { encoding: 'utf8' }).trim() };
}

test('an update: the new Perch is beside the old one before that is closed, and nothing else is left', { skip: !onMac && 'macOS only' }, async t => {
  assert.deepEqual(await update(t), { code: 0, said: ['quit beside Perch.app Perch.app.new ', 'open 2'], left: ['Perch.app'], running: true, version: '2' });
  assert.deepEqual(update.logged, []);
});

test('an update that fails or is stopped leaves a whole Perch, and it runs', { skip: !onMac && 'macOS only' }, async t => {
  const old = { left: ['Perch.app'], running: true, version: '1' };
  // The disk is full: part of it is copied. The old one was never closed.
  assert.deepEqual(await update(t, { ditto: 'case "${@: -1}" in "$APPS"*) mkdir -p "${@: -1}/Contents"; exit 1;; esac' }), { ...old, code: 1, said: [] });
  // The new one can't be put in its place.
  const failed = await update(t, { mv: 'case "$1" in *.new.*) exit 1;; esac' });
  assert.deepEqual(failed, { ...old, code: 1, said: [failed.said[0], 'open 1'] });
  assert.equal(update.logged.length, 1);
  // Nor the old one be moved out of it.
  const stuck = await update(t, { mv: 'case "$2" in *.old) exit 1;; esac' });
  assert.deepEqual(stuck, { ...old, code: 1, said: [stuck.said[0], 'open 1'] });
  assert.deepEqual(update.logged, ["[update] WARN  couldn't move the old Perch aside."]);
  // And its own clean-up fails as well (a disk so full that nothing can be removed).
  const both = await update(t, { mv: 'case "$1" in *.new.*) exit 1;; esac', rm: 'case "$2" in */perch-install.*) /bin/rm "$@"; exit 1;; esac' });
  assert.deepEqual(both, { ...old, code: both.code, said: [both.said[0], 'open 1'] });
  // Stopped between the two.
  const stopped = await update(t, { mv: 'case "$1" in *.new.*) kill -TERM $PPID; exit 1;; esac' });
  assert.deepEqual(stopped, { ...old, code: stopped.code, said: [stopped.said[0], 'open 1'] });
  assert.ok([143, 'SIGTERM', 1].includes(stopped.code), `${stopped.code}`);
});

test('an update that never comes up is undone: the Perch before it is back, and it runs', { skip: !onMac && 'macOS only' }, async t => {
  const v2 = '[ "$(/usr/bin/defaults read "$APPS/Perch.app/Contents/Info" CFBundleShortVersionString)" = 2 ]';
  const back = { code: 1, said: ['quit beside Perch.app Perch.app.new ', 'open 2', 'open 1'], left: ['Perch.app'], running: true, version: '1' };
  // It quits at once.
  assert.deepEqual(await update(t, { open: `if ${v2}; then echo "open 2" >> "$SAID"; exit 0; fi` }), back);
  assert.deepEqual(update.logged, ["[update] WARN  Perch 2.0.0 didn't start, so the one before it is back."], 'its log says so');
  // Without a home folder there is no log, and it is still a failure.
  assert.deepEqual(await update(t, { open: `if ${v2}; then echo "open 2" >> "$SAID"; exit 0; fi` }, { home: false }), back);
  // Its host can't start: another one each time it is looked at, or none.
  assert.deepEqual(await update(t, { pgrep: `case "$*" in *Helpers/node*) if ${v2}; then echo $RANDOM$RANDOM; exit 0; fi;; esac` }), back);
  assert.deepEqual(await update(t, { pgrep: `case "$*" in *Helpers/node*) if ${v2}; then exit 1; fi;; esac` }), back);
  // macOS won't open it at all.
  const refused = await update(t, { open: `if ${v2}; then exit 1; fi` });
  assert.deepEqual(refused, { ...back, said: [back.said[0], 'open 1'] });
  // Nor the old one the first time.
  assert.deepEqual(await update(t, { open: `if ${v2}; then echo "open 2" >> "$SAID"; exit 0; fi; if [ ! -e "$SAID.no" ]; then touch "$SAID.no"; exit 1; fi` }), back);
  // One that comes up slowly stays.
  const slow = await update(t, { pgrep: `case "$*" in *Helpers/node*) echo . >> "$RUNNING.asked"; [ $(wc -l < "$RUNNING.asked") -gt 150 ] || exit 1;; esac` });
  assert.deepEqual(slow, { ...back, code: 0, said: back.said.slice(0, 2), version: '2' });
});

test('an update from another signer is not installed: macOS would take its permissions away', { skip: !onMac && 'macOS only' }, async t => {
  const by = (was, is) => update(t, { codesign: `case "$*" in "-d -r- $APPS"*) echo 'designated => ${was}';; "-d -r- "*) echo 'designated => ${is}';; esac` });
  const kept = await by('identifier "perch" and certificate root = H"1"', 'cdhash H"2"');
  assert.deepEqual(kept, { code: 1, said: [], left: ['Perch.app'], running: true, version: '1' });
  assert.equal((await by('identifier "perch" and certificate root = H"1"', 'identifier "perch" and certificate root = H"1"')).version, '2');
  assert.equal((await by('cdhash H"1"', 'cdhash H"2"')).version, '2', 'one signed by nobody loses nothing');
});

test('an update goes to the Perch that runs, whichever copy Spotlight names first', { skip: !onMac && 'macOS only' }, async t => {
  assert.equal((await update(t, {}, { named: false })).version, '2');
});

test('the installer opens Perch without its own settings, so they never reach Perch or its updates', () => {
  const opens = readFileSync(SCRIPT, 'utf8').split('\n').filter(l => /^\s*[^#]*\bopen "\$app"/.test(l));
  assert.equal(opens.length, 1);
  assert.match(opens[0], /env -u PERCH_VERSION -u PERCH_RELEASES_API open "\$app"/);
});
