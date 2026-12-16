// A pinch, for real: the real roost.exe puts two fingers on this PC's screen, over a real Chrome window, whose page must
// zoom smoothly (the visual viewport's scale) and keep its percentage (devicePixelRatio). Windows only, and only where
// a window may be opened and touched: CI, or ROOST_PINCH=1. roost starts this same file as its host; that side sends
// the pinches.
//   (cd app && cargo build --release) && ROOST_PINCH=1 node --test tests/e2e/pinch.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launchChrome } from './cdp.mjs';

const SELF = fileURLToPath(import.meta.url);
const sleep = ms => new Promise(r => setTimeout(r, ms));
// --synthetic: the display is taken to be 1920 by 1080, so this is (480, 378), inside even a 1024 by 768 screen.
const AT = { x: 0.25, y: 0.35 };

async function asHost() {
  process.stdin.resume();
  const send = obj => {
    const body = Buffer.from(JSON.stringify(obj)), head = Buffer.alloc(5);
    head.writeUInt32BE(body.length + 1, 0);
    head[4] = 0x11;
    process.stdout.write(Buffer.concat([head, body]));
  };
  const pinch = async (dz, rest) => {
    for (let i = 0; i < 16; i++) { send({ t: 'z', dz, ...AT }); await sleep(i === 7 ? rest : 16); }
    send({ t: 'z', dz: 0, end: true, ...AT });
    await sleep(700);
  };
  await sleep(500);
  send({ t: 'm', ...AT });
  await pinch(0.05, 400); // fingers resting in the middle of it
  process.stderr.write('STEP in\n');
  await sleep(1500);
  await pinch(-0.06, 16);
  await pinch(-0.06, 16);
  process.stderr.write('STEP out\n');
  await sleep(1500);
}

if (process.env.ROOST_PINCH_HOST) await asHost();
else {
  test('a pinch zooms the page under the pointer, smoothly and without its percentage',
    { skip: process.platform !== 'win32' || !(process.env.CI || process.env.ROOST_PINCH) }, async t => {
    const home = mkdtempSync(join(tmpdir(), 'roost-pinch-'));
    const html = join(home, 'page.html');
    writeFileSync(html, `<!doctype html><meta name="viewport" content="width=device-width"><body style="height:3000px"><h1>Pinch</h1>
<script>window.seen = []; visualViewport.addEventListener('resize', () => seen.push(visualViewport.scale));
window.touches = { start: 0, cancel: 0, end: 0 };
for (const k in touches) addEventListener('touch' + k, () => touches[k]++, { passive: true });
</script>`);
    const chrome = await launchChrome({ headed: true, extraArgs: ['--kiosk', '--window-position=0,0'] });
    let roost, log = '';
    try {
      const page = await chrome.cdp.newPage(pathToFileURL(html).href);
      const look = () => page.eval(`({ scale: visualViewport.scale, ratio: devicePixelRatio, width: innerWidth, steps: seen.length, touches, left: visualViewport.offsetLeft })`);
      await sleep(1500);
      const before = await look();
      const exe = process.env.ROOST_EXE || resolve(dirname(SELF), '../../app/target/release/roost.exe');
      roost = spawn(exe, ['--synthetic', '--no-ui', '--node', process.execPath, '--host', SELF], {
        env: { ...process.env, ROOST_TEST: '1', ROOST_HOME: home, ROOST_PINCH_HOST: '1', NODE_TEST_CONTEXT: '' }, stdio: ['ignore', 'ignore', 'pipe'],
      });
      roost.stderr.on('data', d => { log += d; });
      const step = async name => {
        for (let i = 0; i < 200 && !log.includes(`STEP ${name}`); i++) await sleep(100);
        assert.ok(log.includes(`STEP ${name}`), `no ${name}:\n${log.slice(-2000)}`);
        return look();
      };
      const zoomed = await step('in'), back = await step('out');
      t.diagnostic(JSON.stringify({ before, zoomed, back }));
      assert.equal(before.scale, 1);
      assert.ok(zoomed.scale > 1.6, `zoomed in to ${zoomed.scale}\n${log.slice(-2000)}`);
      assert.ok(zoomed.steps >= 8, `${zoomed.steps} steps`);
      assert.equal(zoomed.touches.cancel, 0);
      assert.deepEqual([zoomed.ratio, back.ratio], [before.ratio, before.ratio], 'its percentage stays');
      assert.ok(back.scale < 1.1, `and back out to ${back.scale}`);
    } finally {
      if (roost && roost.exitCode === null) { const gone = new Promise(r => roost.once('exit', r)); roost.kill(); await gone; }
      await chrome.close();
      try { rmSync(home, { recursive: true, force: true, maxRetries: 5 }); } catch {}
    }
  });
}
