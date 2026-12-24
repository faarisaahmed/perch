// Roost copies only what Windows says has changed on the screen (app/src/sys/windows/capture.rs, `changed`). Here a real Chrome
// window covers a real Windows screen with a page that changes in several ways, and the ignored Rust test compares, byte for
// byte, the picture kept up to date that way with the whole screen copied at the same moment.
//   (cd app && cargo test --no-run) && node tests/e2e/parts.mjs <the test program>     build machines, or ROOST_BENCH_REAL=1
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchChrome } from './cdp.mjs';
import { clearTheFront } from './front.mjs';

if (process.platform !== 'win32' || !(process.env.CI || process.env.ROOST_BENCH_REAL)) { console.log('This takes over the screen of a Windows PC: only on a build machine, or with ROOST_BENCH_REAL=1.'); process.exit(0); }
const PAGE = `<!doctype html><style>body{margin:0;font:16px sans-serif;overflow:hidden}#list{position:absolute;left:60px;top:200px;width:420px;height:300px;overflow:hidden;border:1px solid}
#box{position:absolute;top:80px;left:0;width:90px;height:60px;background:#06c}#at{position:absolute;left:600px;top:240px}</style><div id=t></div><div id=list></div><div id=box></div><canvas id=at width=200 height=140></canvas><script>
const $ = id => document.getElementById(id); let n = 0; window.kind = '';
$('list').innerHTML = Array.from({ length: 400 }, (_, i) => '<div>line ' + i + ' ' + (i * 7919 % 46656).toString(36).repeat(4) + '</div>').join('');
const step = () => { n++;
  if (kind === 'typing' || kind === 'all') { const w = (n * 7919 % 46656).toString(36); $('t').textContent = ($('t').textContent + ' ' + w).slice(-80); }
  if (kind === 'scrolling' || kind === 'all') $('list').scrollTop = n * 7 % 6000;
  if (kind === 'moving' || kind === 'all') $('box').style.left = n * 9 % (innerWidth - 90) + 'px';
  if (kind === 'video' || kind === 'all') { const x = $('at').getContext('2d'); for (let i = 0; i < 30; i++) { x.fillStyle = 'hsl(' + (n * 11 + i * 40) % 360 + ' 70% 50%)'; x.fillRect((i * 53 + n * 3) % 200, i * 31 % 140, 40, 30); } }
  if (kind === 'jumping') { document.body.style.background = n % 40 < 20 ? '#fff' : '#eee'; }
  requestAnimationFrame(step); };
step();
</script>`;
const dir = mkdtempSync(join(tmpdir(), 'roost-parts-'));
writeFileSync(join(dir, 'page.html'), PAGE);
const desk = await launchChrome({ headed: true, extraArgs: ['--kiosk', '--window-position=0,0', '--disable-backgrounding-occluded-windows'] });
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
let failed = 0, some = 0, edge;
try {
  const page = await desk.cdp.newPage(pathToFileURL(join(dir, 'page.html')).href);
  await new Promise(r => setTimeout(r, 1500));
  await clearTheFront();
  for (const kind of ['typing', 'scrolling', 'moving', 'video', 'jumping', 'all', 'another window']) {
    // (Edge's welcome on a fresh PC: a window half see-through over the page. On GitHub's ARM machines Windows gives strips of
    // the page without it, which is Windows' own; what Roost keeps must still be what Windows gave.)
    if (kind === 'another window') { if (!process.env.CI || !existsSync(EDGE)) continue; edge = spawn(EDGE, ['--start-maximized'], { stdio: 'ignore' }); await new Promise(r => setTimeout(r, 5000)); }
    await page.eval(`window.kind = '${kind === 'another window' ? 'all' : kind}'`);
    const r = spawnSync(process.argv[2], ['the_changed_parts_make_the_whole_screen', '--ignored', '--nocapture'], { encoding: 'utf8', timeout: 60000 });
    const said = (r.stdout + r.stderr).split(/\r?\n/).filter(l => /PARTS|panicked|isn't what/.test(l));
    some += Number(/: (\d+) of changed parts/.exec(said[0] || '')?.[1] || 0);
    console.log(`${r.status === 0 ? 'ok' : 'FAILED'}  ${kind}\n   ${said.join('\n   ')}`);
    if (r.status !== 0) failed++;
  }
} finally { if (edge) spawnSync('taskkill', ['/T', '/F', '/PID', String(edge.pid)]); await desk.close(); try { rmSync(dir, { recursive: true, force: true }); } catch {} }
if (!some) { console.log('FAILED  no picture was made of changed parts'); failed++; }
process.exit(failed ? 1 : 0);
