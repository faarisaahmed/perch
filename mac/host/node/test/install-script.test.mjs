// site/install.sh, run for real against a stand-in for GitHub's releases API that only records what it is asked:
// which release an install and an update go for. (The release it sends has no files, so the script stops there,
// before it downloads or touches anything.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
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

test('the installer opens Perch without its own settings, so they never reach Perch or its updates', () => {
  const opens = readFileSync(SCRIPT, 'utf8').split('\n').filter(l => /^\s*[^#]*\bopen "\$DEST"/.test(l));
  assert.equal(opens.length, 1);
  assert.match(opens[0], /env -u PERCH_VERSION -u PERCH_RELEASES_API open "\$DEST"/);
});
