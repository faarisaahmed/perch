// The real roost.exe on a busy PC: what its test picture and a viewer's mouse moves lose to other programs, at the
// ordinary priority, with only the host raised, and with roost.exe raised too, as they run (sys::raise_priority,
// host/src/priority.mjs). roost starts this same file as its host; that side asks for the picture, sends a mouse move
// every 50 ms and times roost's echo of it. Two busy programs for every core. Windows only.
// GitHub's windows-latest (Server 2025, 4 cores, OpenH264), December 2026, three rounds: ordinary 26-27 fps, frames
// 36-45 ms late (p95 81-85), mouse 85-87 ms there and back; host raised alone 15-16 fps (it must not be alone); both
// raised 27-28 fps, 1 ms late, mouse under 1 ms. Idle: 29.6 fps. Desktop Windows shares its time out in shorter turns.
//   (cd app && cargo build --release) && node tests/e2e/busy.bench.mjs [seconds per run]
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const { PRIORITY_NORMAL } = os.constants.priority;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pct = (a, q) => a.length ? a[Math.min(a.length - 1, Math.floor(q * a.length))].toFixed(0) : '-';

async function asHost() {
  if (process.env.ROOST_BENCH_RAISE !== 'none') (await import('../../host/src/priority.mjs')).raisePriority();
  const secs = Number(process.env.ROOST_BENCH_SECS);
  const send = (type, obj) => {
    const body = Buffer.from(JSON.stringify(obj)), head = Buffer.alloc(5);
    head.writeUInt32BE(body.length + 1, 0);
    head[4] = type;
    process.stdout.write(Buffer.concat([head, body]));
  };
  const waiting = [], echoes = [], late = [];
  let buf = Buffer.alloc(0), counting = false, frames = 0;
  process.stdin.on('data', d => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
      const len = buf.readUInt32BE(0), type = buf[4], p = buf.subarray(5, 4 + len);
      if (type === 2 && counting) { frames++; late.push(performance.now() - Number(p.readBigUInt64BE(1)) / 1000); }
      if (type === 4 && waiting.length && JSON.parse(p).e === 'input-echo') echoes.push(performance.now() - waiting.shift());
      buf = buf.subarray(4 + len);
    }
  });
  await sleep(500);
  send(0x10, { c: 'capture', on: true, display: 0, maxEdge: 1280, fps: 30, kbps: 4000, audio: true, speakers: true, stream: 1, profile: 'baseline' });
  await sleep(3000);
  counting = true;
  for (let i = 0; i < secs * 20; i++) {
    waiting.push(performance.now());
    send(0x11, { t: 'm', x: (i % 100) / 100, y: 0.5 });
    await sleep(50);
  }
  counting = false;
  await sleep(500);
  const first = Math.min(...late);
  late.forEach((v, i) => { late[i] = v - first; });
  for (const a of [late, echoes]) a.sort((x, y) => x - y);
  process.stderr.write(`RESULT picture ${(frames / secs).toFixed(1)} fps, later than its quickest frame by ${pct(late, 0.5)} ms median, ${pct(late, 0.95)} p95`
    + ` | mouse there and back ${pct(echoes, 0.5)} ms median, ${pct(echoes, 0.95)} p95, ${pct(echoes, 1)} worst (${echoes.length})\n`);
  await sleep(100);
  process.exit(0);
}

async function run(name, raise, secs) {
  const home = mkdtempSync(join(tmpdir(), 'roost-busy-'));
  const exe = process.env.ROOST_EXE || resolve(dirname(SELF), '../../app/target/release/roost.exe');
  const roost = spawn(exe, ['--synthetic', '--echo-input', '--no-ui', '--node', process.execPath, '--host', SELF], {
    env: { ...process.env, ROOST_TEST: '1', ROOST_HOME: home, ROOST_BENCH_HOST: '1', ROOST_BENCH_RAISE: raise, ROOST_BENCH_SECS: String(secs) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let log = '';
  const measured = new Promise(r => roost.stderr.on('data', d => { log += d; if (/RESULT .*\n/.test(log)) r(); }));
  await sleep(300);
  const own = os.getPriority(roost.pid);
  if (raise !== 'both') os.setPriority(roost.pid, PRIORITY_NORMAL);
  const ended = new Promise(r => roost.once('exit', r));
  await Promise.race([measured, ended, sleep((secs + 30) * 1000)]);
  if (roost.exitCode === null) { roost.kill(); await ended; }
  const result = /RESULT (.*)/.exec(log)?.[1];
  console.log(`${name}  ${result ?? `no result:\n${log.slice(-1500)}`}  [roost started at ${own}]`);
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}

if (process.env.ROOST_BENCH_HOST) await asHost();
else {
  const secs = Number(process.argv[2]) || 8;
  console.log(`${os.type()} ${os.release()}, ${os.cpus().length} cores`);
  os.setPriority(0, os.constants.priority.PRIORITY_HIGH); // so that this can start and stop things on time
  console.log('idle');
  await run('both raised', 'both', secs);
  const busy = Array.from({ length: os.cpus().length * 2 }, () => spawn(process.execPath, ['-e', 'for (;;);'], { stdio: 'ignore' }));
  for (const b of busy) os.setPriority(b.pid, PRIORITY_NORMAL);
  try {
    console.log(`${busy.length} busy programs`);
    for (let i = 0; i < 3; i++) {
      await run('ordinary   ', 'none', secs);
      await run('host raised', 'host', secs);
      await run('both raised', 'both', secs);
    }
  } finally { for (const b of busy) b.kill(); }
}
