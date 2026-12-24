// Roost's real screen capture on a real Windows desktop, measured end to end on one PC: a Chrome window covers the
// screen with a moving page that carries the time it was drawn, roost.exe captures and encodes the screen, and a
// second (headless) Chrome signs in, shows the picture and reads that time back off every frame. It measures, it
// doesn't pass or fail. It takes over the screen, so build machines only (or ROOST_BENCH_REAL=1).
//   (cd app && cargo build --release) && node tests/e2e/real.bench.mjs [seconds per screen] [busy scroll wheel pages small]
// Prints for each kind of screen: the pictures the page drew a second, those the viewer showed, the delay from drawing
// to showing (median, 95th percentile), the longest gaps, and what roost.exe and its host took of one CPU core.
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { startStack, openPage, sleep } from '../site/lib/browser.mjs';
import { launchChrome } from './cdp.mjs';
import { fromBase32, totp } from '../../host/src/totp.mjs';

if (process.platform !== 'win32' || !(process.env.CI || process.env.ROOST_BENCH_REAL)) {
  console.log('This takes over the screen of a Windows PC: only on a build machine, or with ROOST_BENCH_REAL=1.');
  process.exit(0);
}
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const APP = process.env.ROOST_EXE || join(ROOT, 'app/target/release/roost.exe');
const SECONDS = Number(process.argv[2]) || 10;
const KINDS = process.argv.slice(3).length ? process.argv.slice(3) : ['small', 'scroll', 'busy'];
const freePort = () => new Promise(r => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

// The page on the PC's screen. Along its top, 32 blocks (bit 0 on the left) hold the wall clock's milliseconds.
const SOURCE = `<!doctype html><style>html,body{margin:0;overflow:hidden;background:#fff}canvas{display:block}</style><canvas id=c></canvas><script>
const c = document.getElementById('c'), x = c.getContext('2d', { alpha: false });
c.width = innerWidth; c.height = innerHeight; const W = c.width, H = c.height, B = Math.floor(W / 32);
const text = document.createElement('canvas'); text.width = W; text.height = H * 2; const t = text.getContext('2d');
t.fillStyle = '#fff'; t.fillRect(0, 0, W, H * 2); t.font = '15px sans-serif';
for (let y = 0; y < H * 2; y += 20) { t.fillStyle = y % 100 ? '#222' : '#06c';
  t.fillText(Array.from({ length: 40 }, (_, i) => ((y * 31 + i * 7919) % 46656).toString(36)).join(' '), 8, y + 15); }
const noise = document.createElement('canvas'); noise.width = W + 256; noise.height = H + 256; const n = noise.getContext('2d');
for (let i = 0; i < 6000; i++) { n.fillStyle = 'hsl(' + (i * 137 % 360) + ' 70% ' + (20 + i % 60) + '%)'; n.fillRect(i * 7907 % noise.width, i * 6101 % noise.height, 8 + i % 60, 8 + i % 43); }
window.kind = 'small'; window.drawn = 0; let f = 0;
// (A turn of the wheel every 400 ms, 100 pixels in 150 ms: five down the page, five up again.)
// ('pages': another page every second and a half, nothing moving in between.)
const wheel = t => { const n = Math.floor(t / 400), at = k => { k %= 10; return 100 * (k < 5 ? k : 10 - k); }; return Math.round(at(n) + (at(n + 1) - at(n)) * (1 - (1 - Math.min(1, t % 400 / 150)) ** 2)); };
const draw = () => { f++; window.drawn++;
  if (kind === 'busy') x.drawImage(noise, -(f * 11 % 256), -(f * 7 % 256));
  else { x.drawImage(text, 0, kind === 'scroll' ? -(f * 9 % H) : kind === 'wheel' ? -wheel(performance.now()) : kind === 'pages' ? -(Math.floor(performance.now() / 1500) * 733 % H) : 0); if (kind === 'small') { x.fillStyle = 'hsl(' + f % 360 + ' 80% 50%)'; x.fillRect(200 + f * 5 % 300, 300, 120, 90); } }
  const now = Date.now() % 2 ** 32;
  for (let b = 0; b < 32; b++) { x.fillStyle = Math.floor(now / 2 ** b) % 2 ? '#fff' : '#000'; x.fillRect(b * B, 0, B, 40); }
  requestAnimationFrame(draw); };
draw();
</script>`;

const PROBE = `(() => { const v = document.getElementById('video'); const st = window.__b = { on: false, d: [], t: [], size: '' }; let cv, cx;
  const step = now => { const w = v.videoWidth, h = v.videoHeight, sw = window.__sw;
    if (st.on && w) { if (!cv || cv.width !== w) { cv = new OffscreenCanvas(w, 8); cx = cv.getContext('2d', { willReadFrequently: true }); }
      cx.drawImage(v, 0, Math.round(16 * h / window.__sh), w, 8, 0, 0, w, 8); const row = cx.getImageData(0, 4, w, 1).data, B = Math.floor(sw / 32) * w / sw; let s = 0;
      for (let b = 0; b < 32; b++) if (row[Math.floor((b + .5) * B) * 4] > 128) s += 2 ** b;
      const ms = ((performance.timeOrigin + now) % 2 ** 32 - s + 2 ** 32) % 2 ** 32; st.size = w + 'x' + h; st.t.push(now); st.d.push(ms); }
    v.requestVideoFrameCallback(step); };
  v.requestVideoFrameCallback(step); return true; })()`;

const STATS = `(async () => { let o = null; const pc = (window.__roost?.conn)?.pc; (await pc.getStats()).forEach(r => { if (r.type === 'inbound-rtp' && r.kind === 'video') o = [r.framesReceived, r.framesDecoded, r.framesDropped, r.bytesReceived, r.packetsLost]; }); return o; })()`;
const cpu = pids => execFileSync('powershell', ['-NoProfile', '-Command', pids.map(p => `(Get-Process -Id ${p}).TotalProcessorTime.TotalMilliseconds`).join(';')], { encoding: 'utf8' }).trim().split(/\s+/).map(Number);
// What stands in front, by Windows: [process id, name, title]. Whatever covers the page is what Roost shows: on GitHub's ARM
// machines that was Windows' own "Microsoft account" window, a still screen, and read as Roost stuck at 1 fps.
const IN_FRONT = `Add-Type 'using System; using System.Text; using System.Runtime.InteropServices; public class F { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p); [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n); }'
$h = [F]::GetForegroundWindow(); $p = 0; [void][F]::GetWindowThreadProcessId($h, [ref]$p); $t = New-Object Text.StringBuilder 200; [void][F]::GetWindowText($h, $t, 200); "$p|$((Get-Process -Id $p).ProcessName)|$t"`;
const inFront = () => { try { return execFileSync('powershell', ['-NoProfile', '-EncodedCommand', Buffer.from(IN_FRONT, 'utf16le').toString('base64')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('|'); } catch { return ['', 'unknown', '']; } };
const q = (a, p) => a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(p * a.length))] : NaN;

const home = mkdtempSync(join(tmpdir(), 'roost-real-'));
const setup = { port: await freePort(), key: randomBytes(32).toString('base64url') };
const api = async (action, body) => {
  const r = await fetch(`http://127.0.0.1:${setup.port}/api/${action}`, body === undefined ? { headers: { 'X-Roost-Key': setup.key } } : {
    method: 'POST', headers: { 'X-Roost-Key': setup.key, 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${setup.port}` }, body: JSON.stringify(body) });
  const j = await r.json(); if (!r.ok) throw new Error(`${action}: ${j.error}`); return j;
};
let secret; const used = new Set();
const freshCode = async () => { for (;;) { const s = Math.floor(Date.now() / 30000); if (!used.has(s)) { used.add(s); return totp(secret, Date.now()); } await sleep(1000); } };

writeFileSync(join(home, 'page.html'), SOURCE);
const stack = await startStack();
const desk = await launchChrome({ headed: true, extraArgs: ['--kiosk', '--window-position=0,0', '--disable-backgrounding-occluded-windows'] });
let roost, log = '';
try {
  const src = await desk.cdp.newPage(pathToFileURL(join(home, 'page.html')).href);
  await sleep(1500);
  const [sw, sh] = await src.eval('[innerWidth, innerHeight]');
  for (let i = 0; i < 4; i++) {
    const [pid, name, title] = inFront();
    if (/^chrome$/i.test(name)) break;
    console.log(`in front of the page: ${name} "${title}"`);
    if (process.env.CI && Number(pid)) { try { process.kill(Number(pid)); } catch (e) { console.log(`(not closed: ${e.message})`); } }
    await sleep(1500);
  }
  roost = spawn(APP, ['--allow-system-changes', '--echo-input', '--node', process.execPath, '--host', join(ROOT, 'host/src/main.mjs')], {
    env: { ...process.env, ROOST_TEST: '1', ROOST_HOME: home, ROOST_SECRETS: 'file', ROOST_BROKERS: stack.broker.url, ROOST_ICE: 'none',
      ROOST_TEST_ORIGIN: `http://localhost:${stack.port}`, ROOST_RP_ID: 'localhost', ROOST_SITE: `${stack.base}connect.html`,
      ROOST_SETUP_PORT: String(setup.port), ROOST_SETUP_KEY: setup.key }, stdio: ['ignore', 'pipe', 'pipe'] });
  roost.stdout.on('data', d => { log += d; }); roost.stderr.on('data', d => { log += d; });
  for (let i = 0; ; i++) { try { if ((await api('state')).rendezvous?.some(b => b.connected)) break; } catch {} if (i > 150) throw new Error('Roost did not come up'); await sleep(200); }
  secret = fromBase32((await api('totpStart', {})).result.secret);
  await api('totpConfirm', { code: await freshCode() });
  const { result: pairing } = await api('pairStart', {});
  const page = await openPage(stack, pairing.link.replace('connect.html#', `connect.html?test=1&brokers=${encodeURIComponent(stack.broker.url)}#`), { name: 'real', view: { width: 1920, height: 1080, mobile: false } });
  await page.waitScreen('pair', { timeoutMs: 20000 }); await page.click('#btnCreate');
  await page.waitScreen('code', { timeoutMs: 20000 }); await page.click('#code'); await page.type(await freshCode());
  await page.waitScreen('viewer', { timeoutMs: 20000 });
  await page.waitFor(`document.getElementById('video').videoWidth > 0`, { timeoutMs: 20000, what: 'the picture' });
  await page.eval(`window.__sw = ${sw}; window.__sh = ${sh}; ${PROBE}`);
  await sleep(6000); // the size and the bitrate settle
  const host = Number(/host started: .*\(pid (\d+)\)/.exec(log)?.[1]);
  console.log(`screen ${sw}x${sh}, ${process.env.NUMBER_OF_PROCESSORS} cores`);
  for (const kind of KINDS) {
    await src.eval(`window.kind = '${kind}'`); await sleep(4000);
    const c0 = cpu([roost.pid, host]), d0 = await src.eval('window.drawn'), s0 = await page.eval(STATS), t0 = Date.now();
    await page.eval('Object.assign(window.__b, { on: true, d: [], t: [] }), 1'); await sleep(SECONDS * 1000);
    const b = await page.eval('(window.__b.on = false, window.__b)'), secs = (Date.now() - t0) / 1000, d1 = await src.eval('window.drawn'), s1 = await page.eval(STATS), c1 = cpu([roost.pid, host]);
    if (s1[0] - s0[0] < 3 * secs) console.log(`hardly a picture; in front: ${inFront().slice(1).join(' ')}`);
    const took = (Date.now() - t0) / 100, gaps = b.t.slice(1).map((t, i) => t - b.t[i]), ok = b.d.filter(d => d < 5000);
    console.log(`BENCH ${kind.padEnd(6)} ${b.size} · drawn ${((d1 - d0) / secs).toFixed(1)} fps · arrived ${((s1[0] - s0[0]) / secs).toFixed(1)}, decoded ${((s1[1] - s0[1]) / secs).toFixed(1)}, shown ${(b.t.length / secs).toFixed(1)} fps · ${((s1[3] - s0[3]) / 125 / secs).toFixed(0)} kbit/s · delay ${q(ok, .5)?.toFixed(0)} ms, p95 ${q(ok, .95)?.toFixed(0)} (${ok.length} of ${b.d.length} read) · gaps p95 ${q(gaps, .95)?.toFixed(0)} ms, worst ${Math.max(...gaps).toFixed(0)} · roost.exe ${((c1[0] - c0[0]) / took).toFixed(0)}% of a core, host ${((c1[1] - c0[1]) / took).toFixed(0)}%`);
  }
  await page.close(); await sleep(1500); // Roost says what the session's pictures cost
  console.log(log.split('\n').filter(l => /capture (started|changed)|GDI|sound started|pictures:|detail cap|bitrate|picture at most|as a film|a screen again/.test(l)).map(l => l.slice(14)).join('\n'));
} catch (e) { console.log(`${e.stack}\n${log.slice(-3000)}`); process.exitCode = 1; } finally {
  roost?.kill(); await stack.close(); await desk.close();
  await sleep(1000); try { rmSync(home, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  process.exit();
}
