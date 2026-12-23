import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { raisePriority, priorityFiles } from '../src/priority.mjs';

const here = p => fileURLToPath(new URL(p, import.meta.url));

test('the host\'s thread runs ahead of other programs once the add-on is loaded', { skip: process.platform !== 'darwin' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-priority-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'perch-priority.node');
  execFileSync(here('../../scripts/build-priority.sh'), [file]);
  const script = `import { raisePriority } from ${JSON.stringify(new URL('../src/priority.mjs', import.meta.url).href)};
    import { execFileSync } from 'node:child_process';
    const pri = () => Number(execFileSync('ps', ['-o', 'pri=', '-p', String(process.pid)]));
    const before = pri(), raised = raisePriority({ files: [${JSON.stringify(file)}] });
    console.log(JSON.stringify({ before, raised, after: pri() }));`;
  const r = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script]).toString());
  assert.equal(r.raised, true);
  // Started under a cap (GitHub's runners are: 20, as `taskpolicy -c utility` gives), nothing a process does to itself
  // lifts it. Perch's host isn't under one: the app starts it at 31.
  if (r.before < 31) t.diagnostic(`this system holds the process at ${r.before}: the add-on loads, its effect can't be seen here`);
  else assert.equal(r.after, 63, `priority ${r.before} → ${r.after}`);
});

test('no add-on, a broken one, or another system: the host carries on', t => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-priority-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bad = join(dir, 'bad.node'), warned = [];
  writeFileSync(bad, 'not a library');
  assert.equal(raisePriority({ files: [join(dir, 'missing.node')], platform: 'darwin' }), false);
  assert.equal(raisePriority({ files: [bad], platform: 'darwin', log: { warn: m => warned.push(m) } }), false);
  assert.equal(warned.length, 1);
  assert.equal(raisePriority({ files: [bad], platform: 'linux' }), false);
  assert.equal(priorityFiles('/Applications/Perch.app/Contents/Helpers/node')[0], '/Applications/Perch.app/Contents/Helpers/perch-priority.node');
});
