// How long a picture takes from the Mac to the viewer's screen, measured end to end on this Mac: the real app
// (--synthetic: VideoToolbox encodes a moving test picture that carries the wall-clock time it was made), the real
// host and the real website in Chrome. The page reads that time back from every frame it shows
// (requestVideoFrameCallback) and compares it with when the frame is shown.
//
// Not part of the test suite (it measures, it doesn't pass or fail). Build the app first, then:
//   swift build -c release --package-path host/app && node tests/e2e/latency.bench.mjs [seconds per preset] [presets…]
// Prints, for each quality preset, the delay (median, 95th percentile, worst), frames shown a second, the picture size,
// and where Chrome spent its time (jitter buffer, decode). PERCH_BENCH_JSON=path also writes the numbers as JSON.
// PERCH_TEST_NETEM puts a pretend link between the Mac and Chrome (host/node/src/netem.mjs), e.g.
//   PERCH_TEST_NETEM=rate=3000,delay=20,jitter=10 node tests/e2e/latency.bench.mjs 40 balanced
// and the run then also prints, each second, what arrived (kbit/s) and the picture's height, and the host's bitrate
// decisions. PERCH_SYNTHETIC_BUSY=1 makes the test picture as hard to compress as a scrolling page, so every frame is
// as big as the bitrate allows.
// PERCH_BENCH_RELAY=<kbit/s>[,<ms>[,<jitter ms>]] goes by the Worker relay instead (the real relay under `wrangler dev`; run `npm ci`
// in core/relay first), as on a network that blocks WebRTC, with a link that slow (0: unlimited) and that much delay
// (and jitter) between the relay and both ends (tests/e2e/throttle.mjs), e.g. PERCH_BENCH_RELAY=4000,30 or 0,20,30. A 4th and 5th number: hold everything for so
// many ms, every so many (Wi-Fi's delay spikes), e.g. 0,20,10,900,8000.
// A 6th to 8th: carry only so many kbit/s for so many ms, every so many (a dip), e.g. 9000,30,0,0,0,2500,6000,40000.
// PERCH_BENCH_START=1 also reports the session's first 8 seconds (or that many) (lost packets, freezes, frames), before any preset
// is chosen, and PERCH_BENCH_HINT=<kbit/s> makes the browser remember its link carrying that much last time;
// PERCH_BENCH_VIEW=<pixels> that it last told this Mac its picture was that big, from this same window.
// PERCH_BENCH_SCALE=2 makes the page's window a Retina one (1280x800 points, 2560x1600 pixels), so it asks for a picture
// up to 2560 wide, as a Mac's Chrome does.
// After the picture: mouse moves and wheel turns from the page to the Mac's echo of them (input, scroll).
// PERCH_BENCH_WHEELTRACE=1 also says when each wheel turn reached the page: Chrome lines wheel events up with its frames
// (there is no raw wheel event, as there is for the mouse), about 10 ms, or 26 on a page that runs something for every
// frame, as this bench's probe of the picture does (PERCH_BENCH_PROBEON=1 leaves it on) and the viewer does not.
// PERCH_BENCH_PAGECPU=1 also measures the viewer page's main thread while the picture plays, and what it runs.
// PERCH_BENCH_SOUND=<seconds> also counts the holes in the sound; with PERCH_BENCH_SOUND_EACH=1 also how long it waits, every 2 s.
// PERCH_BENCH_SOAK=<minutes> only plays (with some mouse moves), and once a minute says what a long session would slowly
// spoil: the page's memory after a garbage collection, the host's and the app's, their processor use, and the frame rate.
// PERCH_BENCH_NEWPATH=<seconds>: that long after the first picture the connection loses its path and gets a new one, and each of the 15
// seconds after it is printed. PERCH_BENCH_LINKS="<file> <link> <link>": the first is written to the file 6 s before, the second then,
// for something that makes the link what the file says: a phone leaving its Wi-Fi.
// PERCH_BENCH_SAMEPATH=1: no new path, the link only gets better again.
// PERCH_BENCH_BACK=1 also times coming back to the page after being away (another tab): 'back' to the first new picture.
// December 2026: 9-17 ms direct, 64-70 over the relay at 20 ms each way, 131-148 at 4 Mbit/s and 30 ms each way.
// PERCH_BENCH_LOG=<path> keeps the app's and host's whole log.
// PERCH_BENCH_HIGH=1, PERCH_BENCH_BASELINE=1 (with PERCH_BENCH_RELAY): a browser without HEVC, or without H.264's High
// profile either, to compare them.
// PERCH_BENCH_SHOTS=1 also reads the time off screenshots: "to the screen" is only Chrome's guess (it has no screen here).
// PERCH_BENCH_ARRIVALS=<path> (with PERCH_BENCH_RELAY) keeps when each picture came and was decoded, as JSON.
// PERCH_BENCH_UNEVEN=1 (with PERCH_BENCH_RELAY): the page shows pictures as they come, to compare.
// PERCH_BENCH_RELAYTRACE=1 (with PERCH_BENCH_RELAY): over the relay, the page's own share: a frame's arrival to the
// decoder's picture, that to its painting, and the gap between arrivals.
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { startStack, openPage, sleep } from '../site/lib/browser.mjs';
import { startThrottle } from './throttle.mjs';
import { fromBase32, totp } from '../../host/node/src/totp.mjs';

const SCALE = Number(process.env.PERCH_BENCH_SCALE) || 0;

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const APP = process.env.PERCH_E2E_APP ? join(process.env.PERCH_E2E_APP, 'Contents/MacOS/Perch') : join(ROOT, 'host/app/.build/release/Perch');
const HOST = join(ROOT, 'host/node/src/main.mjs');
const SECONDS = Number(process.argv[2]) || 10;
const PRESETS = process.argv.slice(3).length ? process.argv.slice(3) : ['smooth', 'balanced', 'sharp', 'fast'];
const RELAY = process.env.PERCH_BENCH_RELAY ? process.env.PERCH_BENCH_RELAY.split(',').map(Number) : null;
const WRANGLER = join(ROOT, '..', 'core', 'relay', 'node_modules/.bin/wrangler');

const freePort = () => new Promise(r => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

let stack, perch, home, relay, throttle;

// `wrangler dev` with its own empty storage, so the relay starts unclaimed.
async function startRelay() {
  const port = await freePort();
  const state = mkdtempSync(join(tmpdir(), 'perch-relay-'));
  const proc = spawn(WRANGLER, ['dev', '--port', String(port), '--ip', '127.0.0.1', '--persist-to', state, '--log-level', 'warn'],
    { cwd: join(ROOT, '..', 'core', 'relay'), stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' } });
  let output = '';
  proc.stdout.on('data', d => { output += d; });
  proc.stderr.on('data', d => { output += d; });
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/v1/info`)).ok) return { port, proc, state }; } catch {}
    if (proc.exitCode !== null) break;
    await sleep(500);
  }
  proc.kill();
  throw new Error(`wrangler dev didn't start:\n${output.slice(-2000)}`);
}
const setup = { port: await freePort(), key: randomBytes(32).toString('base64url') };
let secret, used = new Set();

async function api(action, body) {
  const res = await fetch(`http://127.0.0.1:${setup.port}/api/${action}`, body === undefined ? { headers: { 'X-Perch-Key': setup.key } } : {
    method: 'POST',
    headers: { 'X-Perch-Key': setup.key, 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${setup.port}` },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${action}: ${json.error}`);
  return json;
}

// What happens in the page, step by step (PERCH_BENCH_TRACE): sockets, data channel messages, its own log, the decoder.
const TRACE_JS = `(() => {
      const T = window.__trace = []; const now = () => performance.now();
      const mark = (what) => T.push([now(), what]);
      document.getElementById('code').addEventListener('input', () => mark('input'), true);
      const d = console.debug; console.debug = (...a) => { mark(a.map(x => String(x?.message ?? x)).join(' ').slice(0, 110)); d(...a); };
      const send = WebSocket.prototype.send; WebSocket.prototype.send = function (x) { mark('ws out ' + (typeof x === 'string' ? x.slice(0, 70) : 'bin ' + (x.byteLength ?? x.size))); return send.call(this, x); };
      const dsend = RTCDataChannel.prototype.send; RTCDataChannel.prototype.send = function (x) { mark('dc out ' + (typeof x === 'string' ? x.slice(0, 70) : 'bin ' + (x.byteLength ?? x.size))); return dsend.call(this, x); };
      const VD = window.VideoDecoder; let outs = 0, decs = 0;
      window.VideoDecoder = class extends VD { constructor(init) { mark('decoder made'); super({ ...init, output: fr => { if (outs++ < 2) mark('decoded ' + fr.codedWidth); init.output(fr); } }); }
        configure(c) { mark('decoder configure ' + c.codec); return super.configure(c); }
        decode(ch) { if (decs++ < 3) mark('decode ' + ch.type + ' ' + ch.byteLength); return super.decode(ch); } };
      let draws = 0; const di = CanvasRenderingContext2D.prototype.drawImage;
      CanvasRenderingContext2D.prototype.drawImage = function (...a) { if (draws++ < 2) mark('drawn'); return di.apply(this, a); };
      const poll = setInterval(async () => { const pc = window.__perch?.conn?.pc; if (!pc) return; const st = await pc.getStats();
        st.forEach(r => { if (r.type === 'inbound-rtp' && r.kind === 'video') {
          if (r.packetsReceived && !window.__p1) { window.__p1 = 1; mark('rtp: first packet ' + r.packetsReceived); }
          if (r.framesReceived && !window.__p2) { window.__p2 = 1; mark('rtp: first frame received'); }
          if (r.framesDecoded && !window.__p3) { window.__p3 = 1; mark('rtp: first frame decoded (' + (r.decoderImplementation || '?') + ', ' + (r.powerEfficientDecoder) + ')'); }
          if (r.framesDecoded > 1 && !window.__p4) { window.__p4 = 1; mark('rtp: second frame decoded'); clearInterval(poll); } } }); }, 4);
      const f = window.fetch; window.fetch = (u, o) => { mark('fetch ' + String(u).slice(-50)); return f(u, o).then(r => { mark('fetched ' + String(u).slice(-30)); return r; }); };
      const v = document.getElementById('video'); v.addEventListener('loadedmetadata', () => mark('video size'));
      let vf = 0; const cb = (n, m) => { mark('frame shown: received ' + (m.receiveTime != null ? (m.receiveTime - T.find(r => r[1] === 'input')[0]).toFixed(0) : '?') + ', decode ' + (m.processingDuration * 1000).toFixed(1) + ' ms, presented ' + (m.presentationTime - T.find(r => r[1] === 'input')[0]).toFixed(0) + ', display at ' + (m.expectedDisplayTime - T.find(r => r[1] === 'input')[0]).toFixed(0)); if (++vf < 3) v.requestVideoFrameCallback(cb); };
      v.requestVideoFrameCallback(cb);
      new MutationObserver(() => mark('screen ' + document.body.dataset.screen)).observe(document.body, { attributes: true, attributeFilter: ['data-screen'] });
    })()`;

async function freshCode() {
  for (;;) {
    const step = Math.floor(Date.now() / 30000);
    if (!used.has(step)) { used.add(step); return totp(secret, Date.now()); }
    await sleep(1000);
  }
}

// Runs in the page: reads the stamp off every frame Chrome shows. Row 24 holds the wall clock's milliseconds (low 32
// bits) when the app made the picture, as 32 blocks across (bit 0 on the left).
const PROBE = `(() => {
  const v = document.getElementById('video');
  const st = window.__bench = { samples: [], cb: [], recv: [], toPresent: [], toDisplay: [], frames: 0, missed: 0, last: null, sizes: {} };
  let canvas, ctx;
  const step = (now, meta) => {
    if (window.__benchStop) return; // measurePageCpu: this probe copies every frame, more work than the page's own
    const w = meta.width, h = meta.height;
    if (!canvas || canvas.width !== w) {
      canvas = new OffscreenCanvas(w, 32);
      ctx = canvas.getContext('2d', { willReadFrequently: true });
    }
    ctx.drawImage(v, 0, 0, w, 32, 0, 0, w, 32);
    const row = ctx.getImageData(0, 24, w, 1).data;
    const block = Math.max(Math.floor(w / 32), 1);
    let stamp = 0;
    for (let bit = 0; bit < 32; bit++) if (row[(bit * block + (block >> 1)) * 4] > 128) stamp += 2 ** bit;
    const shown = (performance.timeOrigin + meta.expectedDisplayTime) % 2 ** 32;
    const ms = (shown - stamp + 2 ** 32) % 2 ** 32;
    if (ms < 5000) st.samples.push(ms);
    // The same, to when this callback runs (in the frame that first paints the picture): one clock for every mode.
    const cbMs = ((performance.timeOrigin + now) % 2 ** 32 - stamp + 2 ** 32) % 2 ** 32;
    if (cbMs < 5000) st.cb.push(cbMs);
    // receiveTime: when the frame's last packet arrived. Before it is the Mac and the network; after it, the browser.
    if (meta.receiveTime) {
      const r = ((performance.timeOrigin + meta.receiveTime) % 2 ** 32 - stamp + 2 ** 32) % 2 ** 32;
      if (r < 5000) st.recv.push(r);
      st.toPresent.push(meta.presentationTime - meta.receiveTime);
    }
    st.toDisplay.push(meta.expectedDisplayTime - meta.presentationTime);
    if (st.last !== null && meta.presentedFrames > st.last + 1) st.missed += meta.presentedFrames - st.last - 1;
    st.last = meta.presentedFrames;
    st.frames++;
    st.sizes[w + 'x' + h] = (st.sizes[w + 'x' + h] ?? 0) + 1;
    v.requestVideoFrameCallback(step);
  };
  v.requestVideoFrameCallback(step);
  return true;
})()`;

const STATS = `(async () => {
  const out = {};
  const c = window.__perch.conn;
  if (!c.pc) {
    const m = c.media.stats;
    return { bytes: m.bytes, fdec: m.decoded, dropped: m.skipped, lost: 0, nacks: 0, plis: m.asked ?? 0, freezes: 0, freezeS: 0, kf: 0 };
  }
  (await c.pc.getStats()).forEach(r => {
    if (r.type === 'inbound-rtp' && r.kind === 'video') Object.assign(out, {
      jb: r.jitterBufferDelay, jbn: r.jitterBufferEmittedCount, dec: r.totalDecodeTime, decn: r.framesDecoded,
      proc: r.totalProcessingDelay, asm: r.totalAssemblyTime, asmn: r.framesAssembledFromMultiplePackets,
      bytes: r.bytesReceived, dropped: r.framesDropped, lost: r.packetsLost, nacks: r.nackCount, plis: r.pliCount,
      decoder: r.decoderImplementation, power: r.powerEfficientDecoder,
      fec: r.fecPacketsReceived, fecOut: r.fecPacketsDiscarded, freezes: r.freezeCount, freezeS: r.totalFreezesDuration, fdec: r.framesDecoded, kf: r.keyFramesDecoded,
      qpSum: r.qpSum,
    });
    if (r.type === 'candidate-pair' && r.nominated) out.rtt = r.currentRoundTripTime;
  });
  return out;
})()`;

const pct = (a, p) => a.length ? a[Math.min(a.length - 1, Math.floor(a.length * p))] : NaN;

// CPU seconds used so far by Perch's app and everything it started (the host), each separately: {app, host}.
function cpuSeconds() {
  const rows = execFileSync('/bin/ps', ['-A', '-o', 'pid=,ppid=,time=,comm=']).toString().trim().split('\n')
    .map(l => l.trim().split(/\s+/)).map(([pid, ppid, time, ...comm]) => ({ pid: +pid, ppid: +ppid, time, comm: comm.join(' ') }));
  const secs = t => t.split(':').reduce((a, x) => a * 60 + Number(x), 0);
  const out = { app: 0, host: 0 };
  const walk = (pid, depth) => {
    for (const r of rows) if (r.ppid === pid) { out.host += secs(r.time); walk(r.pid, depth + 1); }
  };
  const me = rows.find(r => r.pid === perch.pid);
  if (me) out.app = secs(me.time);
  walk(perch.pid, 0);
  return out;
}

async function soak(page, minutes) {
  await page.send('Performance.enable'); await page.send('HeapProfiler.enable');
  const hostPid = Number(execFileSync('/usr/bin/pgrep', ['-P', String(perch.pid)]).toString().trim().split('\n')[0]);
  const rss = pid => Number(execFileSync('/bin/ps', ['-o', 'rss=', '-p', String(pid)])) / 1024;
  const was = () => ({ cpu: cpuSeconds(), at: Date.now() });
  let a = was(), sa = await page.eval(STATS), task = null;
  console.log('soak  min   fps  kbit/s | page heap MB  nodes  listeners  cpu % | host MB  cpu % | app MB  cpu %');
  for (let i = 1; i <= minutes; i++) {
    const until = a.at + 60000;
    while (Date.now() < until) {
      for (let k = 0; k < 10; k++) await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 300 + 40 * k, y: 300 + (i * 7 + k) % 100 });
      await sleep(Math.min(2000, Math.max(0, until - Date.now())));
    }
    const sb = await page.eval(STATS);
    const b = was(), secs = (b.at - a.at) / 1000;
    await page.send('HeapProfiler.collectGarbage', {}, 60000);
    const m = Object.fromEntries((await page.send('Performance.getMetrics')).metrics.map(x => [x.name, x.value]));
    const load = task === null ? NaN : (m.TaskDuration - task) / secs * 100;
    task = m.TaskDuration;
    console.log(`soak ${String(i).padStart(4)}  ${((sb.fdec - sa.fdec) / secs).toFixed(1).padStart(4)}  ${((sb.bytes - sa.bytes) * 8 / 1000 / secs).toFixed(0).padStart(6)} | ` +
      `${(m.JSHeapUsedSize / 1048576).toFixed(2).padStart(12)}  ${String(m.Nodes).padStart(5)}  ${String(m.JSEventListeners).padStart(9)}  ${load.toFixed(1).padStart(5)} | ` +
      `${rss(hostPid).toFixed(0).padStart(7)}  ${((b.cpu.host - a.cpu.host) / secs * 100).toFixed(1).padStart(5)} | ${rss(perch.pid).toFixed(0).padStart(6)}  ${((b.cpu.app - a.cpu.app) / secs * 100).toFixed(1).padStart(5)}`);
    a = was(); sa = await page.eval(STATS);
  }
}

// How old the picture is in what Chrome has put together for the screen (a screenshot), to check the page's own word for
// it: expectedDisplayTime is only Chrome's guess, and headless Chrome has no screen. [when asked for, when done] in ms; below
// zero: made after the asking.
async function shotAges(page) {
  const out = [];
  for (let i = 0; i < 12; i++) {
    const r = await page.eval(`(() => { const r = document.getElementById('video').getBoundingClientRect(), v = document.getElementById('video');
      const k = Math.min(r.width / v.videoWidth, r.height / v.videoHeight), w = v.videoWidth * k, h = v.videoHeight * k;
      return { x: r.x + (r.width - w) / 2, y: r.y + (r.height - h) / 2, w, k, vw: v.videoWidth }; })()`);
    const asked = Date.now();
    const { data } = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: r.x, y: r.y, width: r.w, height: 32 * r.k, scale: 1 } });
    const got = Date.now();
    const stamp = await page.eval(`(async () => {
      const b = Uint8Array.from(atob('${data}'), c => c.charCodeAt(0));
      const im = await createImageBitmap(new Blob([b], { type: 'image/png' }));
      const c = new OffscreenCanvas(im.width, im.height), g = c.getContext('2d'); g.drawImage(im, 0, 0);
      const row = g.getImageData(0, Math.round(24.5 / 32 * im.height), im.width, 1).data;
      let s = 0; for (let bit = 0; bit < 32; bit++) if (row[Math.floor((bit + 0.5) * im.width / 32) * 4] > 128) s += 2 ** bit;
      return s; })()`);
    out.push([asked, got].map(t => (t - stamp) | 0));
    await sleep(150);
  }
  return out;
}

async function measure(page, preset) {
  await page.eval(`window.__perch.conn.send({ t: 'quality', preset: '${preset}' })`);
  await sleep(4000); // the new capture settles (a new encoder, a keyframe)
  await page.eval(PROBE);
  if (process.env.PERCH_BENCH_RELAYTRACE) await page.eval(`(() => {
    const m = window.__perch.conn.media; if (!m) return;
    const T = window.__rt = { arr: new Map(), dec: [], paint: [], gap: [] , lastOut: 0, lastArr: 0};
    const video = m.video.bind(m), draw = m._draw.bind(m);
    m.video = u => { const t = performance.now(); if (T.lastArr) T.gap.push(t - T.lastArr); T.lastArr = t; T.arr.set(u.ptsUs, t); return video(u); };
    m._draw = f => { const t = performance.now(), a = T.arr.get(f.timestamp); if (a !== undefined) { T.dec.push(t - a); T.arr.delete(f.timestamp); } T.lastOut = t; return draw(f); };
    const v = document.getElementById('video');
    const step = (now) => { if (T.lastOut) T.paint.push(now - T.lastOut); v.requestVideoFrameCallback(step); };
    v.requestVideoFrameCallback(step);
  })()`);
  // PERCH_BENCH_UNEVEN=1: over the relay, pictures up as they come, not evenly (ui/relaymedia.js EVEN_MS).
  if (process.env.PERCH_BENCH_UNEVEN) await page.eval(`(() => { const m = window.__perch.conn.media; if (m) m.evenMs = -1e9; })()`);
  // Over the relay: when each frame arrives and is drawn, with its capture time, to tell bunching on the way from
  // bunching at the source.
  await page.eval(`(() => { const m = window.__perch.conn.media; if (!m || window.__perch.conn.pc || m.__wrapped) return;
    m.__wrapped = true; const v = m.video.bind(m), d = m._draw.bind(m); window.__arr = [];
    m.video = f => { window.__arr?.push({ t: performance.now(), pts: f.ptsUs / 1000, k: 'in' }); v(f); };
    m._draw = fr => { window.__arr?.push({ t: performance.now(), pts: fr.timestamp / 1000, k: 'draw' }); d(fr); }; })()`);
  await page.eval(`window.__arr && (window.__arr.length = 0)`);
  const s0 = await page.eval(STATS);
  const t0 = Date.now();
  const series = [];
  let prev = s0;
  for (let i = 0; i < SECONDS; i++) {
    // PERCH_BENCH_KEYFRAMES=1: a fresh keyframe every second (what a lost packet or a new viewer costs), so the worst
    // delay shows how long the biggest frames take to get through.
    if (process.env.PERCH_BENCH_KEYFRAMES) await page.eval(`window.__perch.conn.send({ t: 'keyframe' })`);
    await sleep(1000);
    const now = await page.eval(STATS + `.then(o => Object.assign(o, { h: document.getElementById('video').videoHeight }))`);
    series.push(`${Math.round((now.bytes - prev.bytes) * 8 / 1000)}@${now.h}/${now.fdec - prev.fdec}f`);
    prev = now;
  }
  const shots = process.env.PERCH_BENCH_SHOTS ? await shotAges(page) : null;
  const st = await page.eval(`(() => { const s = window.__bench; window.__bench = null; return s; })()`);
  const arr = await page.eval(`(() => { const a = window.__arr; window.__arr = null; return a; })()`);
  if (arr?.length) {
    const gaps = (k, f) => { const xs = arr.filter(e => e.k === k).map(f); return xs.slice(1).map((x, i) => x - xs[i]).sort((a, b) => a - b); };
    const show = g => `p10 ${pct(g, 0.1).toFixed(1)} p50 ${pct(g, 0.5).toFixed(1)} p90 ${pct(g, 0.9).toFixed(1)}, under 4 ms ${g.filter(x => x < 4).length}/${g.length}`;
    const draws = gaps('draw', e => e.t);
    const stalls = draws.filter(g => g > 200);
    if (process.env.PERCH_BENCH_ARRIVALS) writeFileSync(process.env.PERCH_BENCH_ARRIVALS, JSON.stringify(arr));
    console.log(`          relay gaps (ms): capture times ${show(gaps('in', e => e.pts))}; arrivals ${show(gaps('in', e => e.t))}; draws ${show(draws)}`);
    console.log(`          relay stalls (no new picture for over 200 ms): ${stalls.length}, ${(stalls.reduce((a, b) => a + b, 0) / 1000).toFixed(1)} s in all${stalls.length ? `, longest ${Math.round(stalls.at(-1))} ms` : ''}`);
  }
  const s1 = await page.eval(STATS);
  const secs = (Date.now() - t0) / 1000;
  const a = st.samples.slice().sort((x, y) => x - y);
  const rv = st.recv.slice().sort((x, y) => x - y);
  const d = k => s1[k] - s0[k];
  return {
    preset, shots,
    p50: pct(a, 0.5), p95: pct(a, 0.95), max: a.at(-1), mean: a.reduce((x, y) => x + y, 0) / (a.length || 1),
    recv50: pct(rv, 0.5), recv95: pct(rv, 0.95),
    cb50: pct(st.cb.slice().sort((x, y) => x - y), 0.5), cb95: pct(st.cb.slice().sort((x, y) => x - y), 0.95),
    toPresent: pct(st.toPresent.slice().sort((x, y) => x - y), 0.5),
    toDisplay: pct(st.toDisplay.slice().sort((x, y) => x - y), 0.5),
    fps: st.frames / secs, missed: st.missed, sizes: st.sizes,
    kbps: d('bytes') * 8 / secs / 1000,
    jitterMs: d('jbn') ? d('jb') / d('jbn') * 1000 : NaN,
    decodeMs: d('decn') ? d('dec') / d('decn') * 1000 : NaN,
    procMs: d('jbn') ? d('proc') / d('jbn') * 1000 : NaN,
    dropped: d('dropped'), lost: d('lost'), nacks: d('nacks'), plis: d('plis'),
    freezes: d('freezes'), freezeS: d('freezeS'), decodedFps: d('fdec') / secs, keyframes: d('kf'),
    qp: d('fdec') ? d('qpSum') / d('fdec') : NaN,
    decoder: s1.decoder, rttMs: (s1.rtt ?? NaN) * 1000, series,
  };
}

// Mouse moves from Chrome (as a real mouse would make them) to the app, which with --echo-input reports each one
// with the time it would have moved the Mac's pointer. Returns the delays in ms, or null without Accessibility.
// The same for scrolling: a wheel turn in the page to the Mac's echo of it.
async function measureScroll(page, n = 20) {
  const box = await page.eval(`(() => { const r = document.getElementById('surface').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await page.mouse('mouseMoved', box.x, box.y);
  if (process.env.PERCH_BENCH_WHEELTRACE) await page.eval(`(() => { window.__wheelAt = []; addEventListener('wheel', () => window.__wheelAt.push(Date.now()), { capture: true, passive: true }); })()`);
  await sleep(200);
  const from = Date.now();
  const sent = [];
  for (let i = 0; i < n; i++) {
    sent.push(Date.now());
    await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: box.x, y: box.y, deltaX: 0, deltaY: 40 });
    await sleep(100);
  }
  await sleep(300);
  if (process.env.PERCH_BENCH_WHEELTRACE) {
    const got = await page.eval('window.__wheelAt || []');
    console.log('wheel in page after (ms): ' + got.slice(-n).map((t, i) => t - sent[i]).join(' '));
  }
  const r = await api('test/input-echo');
  const echoes = (r.result ?? r).filter(e => e.t === 'w' && e.at >= from);
  if (!echoes.length) return null;
  return echoes.slice(-n).map((e, i, a) => e.at - sent[sent.length - a.length + i]).sort((x, y) => x - y);
}

// Back on the page after being away (another tab): the viewer says 'away', then 'back', as visibilitychange does; the
// time from 'back' to the first new picture (decoded over the relay, shown over WebRTC).
async function measureBack(page, n = 5, awayMs = 1500) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const ms = await page.eval(`(async () => {
      const c = window.__perch.conn, v = document.querySelector('video');
      c.send({ t: 'away', on: true });
      await new Promise(r => setTimeout(r, ${awayMs}));
      const relay = !!c.media && !c.pc, before = relay ? c.media.stats.decoded : 0;
      const t0 = performance.now();
      c.send({ t: 'away', on: false });
      return await new Promise(res => {
        setTimeout(() => res(-1), 5000);
        if (!relay) v.requestVideoFrameCallback(() => res(performance.now() - t0));
        else { const tick = () => c.media.stats.decoded > before ? res(performance.now() - t0) : requestAnimationFrame(tick); tick(); }
      });
    })()`);
    out.push(Math.round(ms));
    await sleep(500);
  }
  return out;
}

// The viewer page's own work while the picture plays: its main thread's share of one core, and the functions its
// scripts spend it in.
async function measurePageCpu(page, secs = 10) {
  await page.eval('window.__benchStop = true');
  await page.send('Performance.enable');
  await page.send('Profiler.enable');
  await page.send('Profiler.setSamplingInterval', { interval: 200 });
  const metrics = async () => Object.fromEntries((await page.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
  const a = await metrics();
  await page.send('Profiler.start');
  await sleep(secs * 1000);
  const { profile } = await page.send('Profiler.stop');
  const b = await metrics();
  const share = k => ((b[k] - a[k]) / (b.Timestamp - a.Timestamp) * 100).toFixed(1);
  const nodes = new Map(profile.nodes.map(n => [n.id, n]));
  const self = new Map();
  let total = 0;
  profile.samples.forEach((id, i) => {
    const f = nodes.get(id).callFrame, dt = profile.timeDeltas[i] || 0;
    total += dt;
    if (/^\((idle|root)\)$/.test(f.functionName)) return;
    const k = `${f.functionName || '(anon)'} ${f.url.split('/').pop()}:${f.lineNumber + 1}`;
    self.set(k, (self.get(k) || 0) + dt);
  });
  return { task: share('TaskDuration'), script: share('ScriptDuration'), layout: share('LayoutDuration'), style: share('RecalcStyleDuration'),
    top: [...self].sort((x, y) => y[1] - x[1]).slice(0, 12).map(([k, v]) => `${(v / total * 100).toFixed(2)}% ${k}`) };
}

// PERCH_BENCH_KEYS=<n>: so many keys typed, one each 130 ms and down for 50, and after each tenth a rest of a second: from the page's
// key event to the Mac. With PERCH_TEST_NETEM back=0.02: what a lost packet does to typing.
async function measureKeys(page, n) {
  await page.eval(`(() => { window.__keyAt = []; for (const k of ['keydown', 'keyup']) addEventListener(k, () => window.__keyAt.push(Date.now()), { capture: true }); })()`);
  const from = Date.now(), key = { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 };
  for (let i = 0; i < n; i++) {
    await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
    await sleep(50);
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
    await sleep(i % 10 === 9 ? 1000 : 80);
  }
  await sleep(2500);
  const r = await api('test/input-echo'), echoes = (r.result ?? r).filter(e => e.t === 'k' && e.at >= from), at = await page.eval('window.__keyAt');
  if (echoes.length !== at.length) return console.log(`keys      ${at.length} in the page, ${echoes.length} at the Mac`);
  const ms = echoes.map((e, i) => e.at - at[i]), up = [...ms].sort((x, y) => x - y);
  console.log(`keys      page to the Mac, median/p90/p95/p99 ${[0.5, 0.9, 0.95, 0.99].map(p => pct(up, p)).join('/')} ms, worst ${up.at(-1)}, over 100 ms ${ms.filter(x => x > 100).length} of ${ms.length}: ${JSON.stringify(ms.map((x, i) => [i, x]).filter(x => x[1] > 100))}`);
}

// PERCH_BENCH_MOVES=<n>: so many moves (default 40), and how long each took to reach the page (Chrome's own share).
async function measureInput(page, n = Number(process.env.PERCH_BENCH_MOVES) || 40) {
  const box = await page.eval(`(() => { const r = document.getElementById('surface').getBoundingClientRect(); return { x: r.left + r.width / 4, y: r.top + r.height / 2 }; })()`);
  await page.eval(`(() => { window.__moveAt = []; addEventListener('pointermove', () => window.__moveAt.push(Date.now()), { capture: true, passive: true }); })()`);
  const from = Date.now();
  const sent = [];
  for (let i = 0; i < n; i++) {
    sent.push(Date.now());
    await page.mouse('mouseMoved', box.x + (i % 60) * 7, box.y);
    await sleep(60);
  }
  await sleep(300);
  const r = await api('test/input-echo');
  const echoes = (r.result ?? r).filter(e => e.t === 'm' && e.at >= from);
  if (!echoes.length) return null;
  if (process.env.PERCH_BENCH_MOVES) {
    const inPage = await page.eval('window.__moveAt'), q = a => { const s = [...a].sort((x, y) => x - y); return [0.5, 0.9, 0.95, 0.99].map(p => pct(s, p)).join('/') + ` worst ${s.at(-1)}`; };
    if (inPage.length === n && echoes.length === n) {
      const late = echoes.map((e, i) => [Math.round(e.at - from), e.at - inPage[i]]).filter(x => x[1] > 60);
      console.log(`moves     (median/p90/p95/p99) to the page ${q(inPage.map((t, i) => t - sent[i]))} ms; page to the Mac ${q(echoes.map((e, i) => e.at - inPage[i]))} ms; over 60 ms, [at, ms]: ${JSON.stringify(late)}`);
    } else console.log(`moves     ${n} made, ${inPage.length} in the page, ${echoes.length} at the Mac`);
  }
  return echoes.slice(-n).map((e, i, a) => e.at - sent[sent.length - a.length + i]).sort((x, y) => x - y);
}

try {
  stack = await startStack();
  home = mkdtempSync(join(tmpdir(), 'perch-bench-'));
  const node = execFileSync('/bin/sh', ['-c', 'command -v node']).toString().trim();
  // PERCH_BENCH_SCREEN=1: this Mac's real screen (and sound) instead of the synthetic one: needs Screen Recording
  // permission for whatever started this (the terminal).
  perch = spawn(APP, [...(process.env.PERCH_BENCH_SCREEN ? [] : ['--synthetic']), '--echo-input', '--no-ui', ...(process.env.PERCH_E2E_APP ? [] : ['--node', node, '--host', HOST])], {
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
      PERCH_TEST: '1', PERCH_HOME: home, PERCH_SECRETS: 'file', PERCH_BROKERS: stack.broker.url, PERCH_ICE: 'none',
      PERCH_TEST_ORIGIN: `http://localhost:${stack.port}`, PERCH_RP_ID: 'localhost', PERCH_SITE: `${stack.base}connect.html`,
      PERCH_SETUP_PORT: String(setup.port), PERCH_SETUP_KEY: setup.key,
      ...(process.env.PERCH_TEST_NETEM ? { PERCH_TEST_NETEM: process.env.PERCH_TEST_NETEM } : {}),
      ...(process.env.PERCH_SYNTHETIC_PAGES ? { PERCH_SYNTHETIC_PAGES: process.env.PERCH_SYNTHETIC_PAGES } : {}),
      ...(process.env.PERCH_SYNTHETIC_READING ? { PERCH_SYNTHETIC_READING: process.env.PERCH_SYNTHETIC_READING } : {}),
      ...(process.env.PERCH_SYNTHETIC_BUSY ? { PERCH_SYNTHETIC_BUSY: process.env.PERCH_SYNTHETIC_BUSY } : {}),
      ...(process.env.PERCH_SYNTHETIC_TEXT ? { PERCH_SYNTHETIC_TEXT: process.env.PERCH_SYNTHETIC_TEXT } : {}),
      ...(process.env.PERCH_SYNTHETIC_STILL ? { PERCH_SYNTHETIC_STILL: process.env.PERCH_SYNTHETIC_STILL } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  perch.log = '';
  perch.stdout.on('data', d => { perch.log += d; });
  perch.stderr.on('data', d => { perch.log += d; });
  for (let i = 0; ; i++) {
    try { if ((await api('state')).rendezvous?.some(b => b.connected)) break; } catch {}
    if (i > 150) throw new Error(`Perch didn't come up:\n${perch.log.slice(-3000)}`);
    await sleep(200);
  }
  if (RELAY) {
    relay = await startRelay();
    throttle = await startThrottle({ target: { port: relay.port }, kbps: RELAY[0] || 0, delayMs: RELAY[1] || 0, jitterMs: RELAY[2] || 0, spikeMs: RELAY[3] || 0, spikeEvery: RELAY[4] || 8000,
      dipKbps: RELAY[5] || 0, dipMs: RELAY[6] || 0, dipEvery: RELAY[7] || 60000 });
    await api('workerRelaySet', { url: `http://127.0.0.1:${throttle.port}` });
  }
  const { result: t } = await api('totpStart', {});
  secret = fromBase32(t.secret);
  await api('totpConfirm', { code: await freshCode() });
  const { result: pairing } = await api('pairStart', RELAY ? { site: new URL(stack.base).origin } : {});
  if (process.env.PERCH_BENCH_HINT || process.env.PERCH_BENCH_VIEW) {
    // Remembered from "last time": set on the site's own origin before the connect page loads.
    const pre = await openPage(stack, `${stack.base}privacy.html`, { name: 'hint' });
    const st = await api('state');
    const prefs = {
      ...(process.env.PERCH_BENCH_HINT ? { linkRoom: { kbps: Number(process.env.PERCH_BENCH_HINT), via: RELAY ? 'relay' : 'webrtc', at: Date.now() } } : {}),
      ...(process.env.PERCH_BENCH_VIEW ? { lastView: { name: st.macName, geo: '@GEO@', edge: Number(process.env.PERCH_BENCH_VIEW) } } : {}),
    };
    await pre.eval(`localStorage.setItem('perch.prefs.v1', JSON.stringify(${JSON.stringify(prefs)}).replace('@GEO@', \`\${innerWidth}x\${innerHeight}@\${devicePixelRatio || 1}/fit\`))`);
    await pre.close();
  }
  // The tab first, with a note of when each screen shows (in the page's own time, from the navigation's start), then
  // the pairing link: the time to the pairing screen, measured in the page, not by polling for it.
  const page = await openPage(stack, `${stack.base}privacy.html`, { name: 'bench', ...(SCALE ? { view: { width: 1280, height: 800, scale: SCALE } } : {}) });
  const without = process.env.PERCH_BENCH_BASELINE ? ['avc1.64', 'hev1'] : process.env.PERCH_BENCH_HIGH ? ['hev1'] : null;
  if (without) await page.s.send('Page.addScriptToEvaluateOnNewDocument', { source: `if (globalThis.VideoDecoder) {
    const can = VideoDecoder.isConfigSupported.bind(VideoDecoder); VideoDecoder.isConfigSupported = async c => ${JSON.stringify(without)}.some(x => c.codec.startsWith(x)) ? { supported: false } : can(c); }` });
  await page.s.send('Page.addScriptToEvaluateOnNewDocument', { source: `document.addEventListener('DOMContentLoaded', () => {
    window.__screens = {}; const main = document.getElementById('main'); new MutationObserver(() => {
      const s = [...main.querySelectorAll(':scope > .screen')].find(x => !x.hidden); if (s) window.__screens[s.id.slice(2)] ??= performance.now(); })
      .observe(main, { attributes: true, subtree: true, attributeFilter: ['hidden'] }); })` });
  const opened = Date.now();
  await page.goto(pairing.link.replace('connect.html#', `connect.html?test=1${RELAY ? '&transport=relay' : ''}&brokers=${encodeURIComponent(stack.broker.url)}#`));
  await page.waitScreen('pair', { timeoutMs: 20000 });
  console.log(`connect   page opened to connected (the pairing screen): ${Date.now() - opened} ms; in the page ${Number(await page.eval('window.__screens.pair')).toFixed(0)} ms`);
  await page.click('#btnCreate');
  await page.waitScreen('code', { timeoutMs: 20000 });
  await page.click('#code');
  const code = await freshCode();
  if (process.env.PERCH_BENCH_TRACE) {
    // What happens between the code and the first picture, in the page: sockets opened, sent and received.
    await page.eval(TRACE_JS);
  }
  // Timed in the page too, from the code going in to the picture having a size: waitFor's polling (every 100 ms)
  // can't see a difference smaller than that.
  await page.eval(`(() => { const v = document.getElementById('video');
    document.getElementById('code').addEventListener('input', () => { window.__codeAt ??= performance.now(); }, true);
    const seen = () => { if (v.videoWidth > 0 && window.__codeAt != null && window.__picAt == null) window.__picAt = performance.now(); };
    v.addEventListener('loadedmetadata', seen); v.addEventListener('resize', seen); })()`);
  const typed = Date.now();
  await page.type(code);
  await page.waitScreen('viewer', { timeoutMs: 20000 });
  await page.waitFor(`document.getElementById('video').videoWidth > 0`, { timeoutMs: 20000, what: 'video from the app' });
  console.log(`start     code typed to the first picture: ${Date.now() - typed} ms (no STUN here: this Mac's own network only); ` +
    `in the page ${Number(await page.eval('window.__picAt - window.__codeAt')).toFixed(0)} ms`);
  if (process.env.PERCH_BENCH_TRACE) {
    const t = await page.eval('JSON.stringify(window.__trace)');
    const rows = JSON.parse(t); const first = rows.find(r => r[1] === 'input')?.[0] ?? rows[0]?.[0];
    let last = null;
    for (const [at, what] of rows) { last = at; console.log(`  +${(at - first).toFixed(0).padStart(4)} ms  ${what}`); }
  }
  if (process.env.PERCH_BENCH_START) {
    await page.eval(`(() => { const v = document.getElementById('video'), g = window.__gaps = []; let last = 0; const on = t => { if (last) g.push(t - last); last = t; v.requestVideoFrameCallback(on); }; v.requestVideoFrameCallback(on); })()`);
    // Reading, then scrolling (PERCH_SYNTHETIC_READING): how old each picture is when it is shown, from the time in it, and
    // whether it is of the scrolling: the white box is in the corner only while the screen is still, and the page of type (=text)
    // is another than in the picture before.
    if (process.env.PERCH_SYNTHETIC_READING) await page.eval(`(() => {
      const v = document.getElementById('video'), c = new OffscreenCanvas(32, 2), g = c.getContext('2d', { willReadFrequently: true }), out = window.__ages = [];
      const text = ${process.env.PERCH_SYNTHETIC_READING === 'text'}, strip = new OffscreenCanvas(16, 90).getContext('2d', { willReadFrequently: true }); let was = null;
      const moved = (w, h) => {
        strip.drawImage(v, w * 0.2, h * 0.1, w * 0.1, h * 0.8, 0, 0, 16, 90);
        const now = strip.getImageData(0, 0, 16, 90).data; let d = 0;
        if (was) for (let i = 0; i < now.length; i += 4) d += Math.abs(now[i] - was[i]);
        was = now; return d / 1440 > 4;
      };
      const on = () => {
        const w = v.videoWidth, h = v.videoHeight;
        g.drawImage(v, 0, 24, w, 1, 0, 0, 32, 1); g.drawImage(v, 8, 36, 4, 4, 0, 1, 1, 1);
        const px = g.getImageData(0, 0, 32, 2).data; let made = 0;
        for (let b = 0; b < 32; b++) if (px[b * 4] > 128) made += 2 ** b;
        out.push([performance.now(), (Date.now() - made) | 0, text ? +moved(w, h) : px[128] > 200 ? 0 : 1]);
        v.requestVideoFrameCallback(on);
      };
      v.requestVideoFrameCallback(on); })()`);
    const a = await page.eval(STATS);
    const per = [];
    let prev = a;
    const secs = Math.max(8, Number(process.env.PERCH_BENCH_START));
    for (let i = 0; i < secs; i++) {
      await sleep(1000);
      const b = await page.eval(STATS);
      per.push(`${Math.round((b.bytes - prev.bytes) * 8 / 1000)}/${b.fdec - prev.fdec}f@${await page.eval(`document.getElementById('video').videoWidth`)}${b.freezeS - prev.freezeS > 0.05 ? `!${(b.freezeS - prev.freezeS).toFixed(1)}` : ''}`);
      prev = b;
    }
    const gaps = await page.eval('window.__gaps'), over = ms => gaps.filter(g => g > ms);
    console.log(`pauses    over 60 ms ${over(60).length}, 100 ms ${over(100).length}, 150 ms ${over(150).length}; ${Math.round(over(60).reduce((n, g) => n + g, 0))} ms in all · spare packets ${prev.fec - a.fec}, of no use ${prev.fecOut - a.fecOut}`);
    if (process.env.PERCH_SYNTHETIC_READING) {
      const all = await page.eval('window.__ages'), runs = [];
      for (const r of all) {
        if (!r[2]) continue;
        const run = runs.at(-1);
        if (run && r[0] - run.at(-1)[0] < 2000) run.push(r); else runs.push([r]);
      }
      for (const run of runs) {
        const t0 = run[0][0], say = part => {
          const ages = part.map(r => r[1]).sort((x, y) => x - y), gap = Math.max(0, ...part.map(r => r[0] - (all[all.indexOf(r) - 1] ?? r)[0]));
          return `${part.length} pictures, ${ages[ages.length >> 1] ?? '-'} ms old (worst ${ages.at(-1) ?? '-'}), longest pause ${Math.round(gap)}`;
        };
        console.log(`scroll    first second: ${say(run.filter(r => r[0] - t0 < 1000))}; the rest: ${say(run.filter(r => r[0] - t0 >= 1000))}`);
      }
    }
    console.log(`first ${secs} s  lost ${prev.lost - a.lost}, nacks ${prev.nacks - a.nacks}, freezes ${prev.freezes - a.freezes} (${(prev.freezeS - a.freezeS).toFixed(1)} s), ` +
      `${((prev.fdec - a.fdec) / secs).toFixed(1)} fps · each second (kbit/s/frames@width!seconds frozen): ${per.join(' ')}`);
  }

  if (process.env.PERCH_BENCH_NEWPATH) {
    const [file, dying, then] = (process.env.PERCH_BENCH_LINKS ?? '').split(' ');
    await sleep(Number(process.env.PERCH_BENCH_NEWPATH) * 1000);
    if (file) { writeFileSync(file, dying); await sleep(6000); writeFileSync(file, then); }
    const same = !!process.env.PERCH_BENCH_SAMEPATH;
    await page.eval(`(() => { const c = window.__perch.conn; if (${same}) return; c.renewMs = 0; c._linkState('failed'); })()`);
    if (!same) await page.waitFor('window.__perch.conn.renewMs > 0', { what: 'a new path', timeoutMs: 10000 });
    const size = () => page.eval(`document.getElementById('video').videoWidth`), per = [];
    let a = await page.eval(STATS);
    const lost = a.lost, freezeS = a.freezeS;
    for (let i = 0; i < (same ? 25 : 15); i++) {
      await sleep(1000);
      const b = await page.eval(STATS);
      per.push(`${Math.round((b.bytes - a.bytes) * 8 / 1000)}/${b.fdec - a.fdec}f@${await size()}${b.freezeS - a.freezeS > 0.05 ? `!${(b.freezeS - a.freezeS).toFixed(1)}` : ''}`);
      a = b;
    }
    console.log(`new path  after ${same ? '-' : await page.eval('Math.round(window.__perch.conn.renewMs)')} ms; then lost ${a.lost - lost}, frozen ${(a.freezeS - freezeS).toFixed(1)} s · each second (kbit/s/frames@width!seconds frozen): ${per.join(' ')}`);
  }

  if (process.env.PERCH_BENCH_SOAK) await soak(page, Number(process.env.PERCH_BENCH_SOAK));

  const results = [];
  for (const preset of process.env.PERCH_BENCH_SOAK || process.env.PERCH_SYNTHETIC_READING ? [] : PRESETS) {
    const c0 = cpuSeconds(), w0 = Date.now();
    const r = await measure(page, preset);
    const c1 = cpuSeconds(), w = (Date.now() - w0) / 1000;
    r.cpu = { app: (c1.app - c0.app) / w * 100, host: (c1.host - c0.host) / w * 100 };
    results.push(r);
    const size = Object.entries(r.sizes).sort((x, y) => y[1] - x[1])[0]?.[0] ?? '?';
    console.log(`${preset.padEnd(9)} delay ${r.p50.toFixed(0).padStart(3)} ms median, ${r.p95.toFixed(0).padStart(3)} p95, ${String(r.max).padStart(3)} worst · ` +
      `painted ${r.cb50.toFixed(0)} ms (p95 ${r.cb95.toFixed(0)}) · received after ${r.recv50.toFixed(0)} ms (p95 ${r.recv95.toFixed(0)}), then ${r.toPresent.toFixed(0)} ms to the compositor and ` +
      `${r.toDisplay.toFixed(0)} ms to the screen · ` +
      `${r.fps.toFixed(1)} fps shown (${r.missed} skipped) · ${size} · ${r.kbps.toFixed(0)} kbit/s · ` +
      `jitter buffer ${r.jitterMs.toFixed(1)} ms, decode ${r.decodeMs.toFixed(1)} ms, receive→decoded ${r.procMs.toFixed(1)} ms · ` +
      `dropped ${r.dropped}, lost ${r.lost}, nacks ${r.nacks}, plis ${r.plis} · ` +
      `decoded ${r.decodedFps.toFixed(1)} fps, ${r.freezes} freezes (${r.freezeS.toFixed(1)} s), ${r.keyframes} keyframes, QP ${r.qp.toFixed(1)}`);
    if (process.env.PERCH_BENCH_RELAYTRACE) {
      const rt = await page.eval(`(() => { const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor((s.length - 1) * p)].toFixed(1) : '-'; };
        const T = window.__rt; return T ? ['dec', 'paint', 'gap'].map(k => k + ' ' + q(T[k], 0.5) + '/' + q(T[k], 0.95)).join(' · ') : 'none'; })()`);
      console.log(`          relay in the page (median/p95 ms): ${rt}`);
    }
    if (r.shots) console.log(`          age of the picture in 12 screenshots (when asked for..when done, ms): ${r.shots.map(x => x.map(Math.round).join('..')).join('  ')}`);
    if (RELAY) console.log(`          codec: ${await page.eval('window.__perch.conn.media?.codec')}`);
    console.log(`          CPU while measuring: app ${r.cpu.app.toFixed(0)}%, host ${r.cpu.host.toFixed(0)}% (of one core)`);
    if (process.env.PERCH_TEST_NETEM || process.env.PERCH_BENCH_SERIES) console.log(`          each second (kbit/s@height): ${r.series.join(' ')}`);
    if (process.env.PERCH_TEST_NETEM || process.env.PERCH_BENCH_SERIES || RELAY) {
      // What the host itself sent, to tell a picture the Mac stopped sending from one the browser stopped showing.
      const st = await api('test/state').catch(() => null);
      const m = (st?.result ?? st)?.debug?.sessions?.find(x => x.media)?.media;
      if (m && RELAY) console.log(`          host sent: ${m.videoFrames} frames, ${m.dropped} dropped, ${m.keyframes} keyframes; sound ${m.audioPackets} packets, ${m.audioDropped ?? 0} dropped as too late`);
      else if (m) console.log(`          host sent: ${m.videoFrames} frames (${m.videoPackets} packets), ${m.keyframes} keyframes, ${m.plis} PLIs, ${m.resent ?? 0} resent from Perch's own history`);
    }
  }
  if (process.env.PERCH_TEST_NETEM || process.env.PERCH_BENCH_SERIES) {
    for (const line of perch.log.split('\n')) if (/ bitrate \d+ kbit\/s| capture changed|pretend link/.test(line)) console.log('  host: ' + line.replace(/^.*?(INFO|DEBUG)\s+/, '').slice(0, 160));
  }
  if (process.env.PERCH_BENCH_LOG) writeFileSync(process.env.PERCH_BENCH_LOG, perch.log);
  if (process.env.PERCH_BENCH_KEYS) await measureKeys(page, Number(process.env.PERCH_BENCH_KEYS));
  if (!process.env.PERCH_BENCH_NO_INPUT) {
    const d = await measureInput(page);
    console.log(d ? `input     mouse move to the Mac: ${pct(d, 0.5)} ms median, ${pct(d, 0.95)} p95, ${d.at(-1)} worst (${d.length} moves)`
      : 'input     not measured (this terminal has no Accessibility permission, so the session is view only)');
    // The picture's probe (a callback for every frame) would hold each wheel turn back a whole frame more (16 ms, below).
    if (!process.env.PERCH_BENCH_PROBEON) await page.eval('window.__benchStop = true');
    await sleep(100);
    const w = await measureScroll(page);
    if (w) console.log(`scroll    wheel to the Mac: ${pct(w, 0.5)} ms median, ${pct(w, 0.95)} p95, ${w.at(-1)} worst (${w.length} turns)`);
  }
  if (process.env.PERCH_BENCH_PAGECPU) {
    const c = await measurePageCpu(page);
    console.log(`page CPU  main thread ${c.task}% of one core: scripts ${c.script}%, layout ${c.layout}%, style ${c.style}%`);
    for (const l of c.top) console.log('          ' + l);
  }
  if (process.env.PERCH_BENCH_SOUND && RELAY) {
    // The relay's sound as the page played it, for that many seconds: gaps, packets shortened, and how much is kept waiting.
    const sound = () => page.eval(`(() => { const a = window.__perch.conn.media.audio; return { gaps: a.gaps ?? 0, cuts: a.cuts ?? 0, hold: a.hold ?? 0, ahead: a.playAt - a.ac.currentTime }; })()`);
    const secs = Number(process.env.PERCH_BENCH_SOUND), was = await sound();
    let ahead = 0, n = 0;
    for (const end = Date.now() + secs * 1000; Date.now() < end; n++) { await sleep(250); ahead += (await sound()).ahead; }
    const is = await sound(), per = k => ((is[k] - was[k]) * 20 / secs).toFixed(1);
    console.log(`sound     per 20 s: ran out ${per('gaps')}, shortened ${per('cuts')}; kept waiting ${Math.round(is.hold * 1000)} ms; ${Math.round(ahead / n * 1000)} ms waiting on average`);
  }
  if (process.env.PERCH_BENCH_SOUND && !RELAY) {
    // What Chrome had to make up of the sound (concealed), and how much it keeps waiting.
    const sound = () => page.eval(`(async () => { for (const r of (await window.__perch.conn.getStats()).values()) if (r.type === 'inbound-rtp' && r.kind === 'audio') return { ...r }; })()`);
    const secs = Number(process.env.PERCH_BENCH_SOUND), was = await sound();
    // PERCH_BENCH_SOUND_EACH=1: every 2 s, how long sound waits, how long Chrome means it to, and the least it was told to.
    let last = was;
    for (let i = 0; process.env.PERCH_BENCH_SOUND_EACH && i < secs / 2; i++) {
      await sleep(2000);
      const x = await sound(), per = k => Math.round((x[k] - last[k]) / Math.max(1, x.jitterBufferEmittedCount - last.jitterBufferEmittedCount) * 1000);
      console.log(`sound at ${(i + 1) * 2} s: waits ${per('jitterBufferDelay')} ms, wanted ${per('jitterBufferTargetDelay')}, least ${per('jitterBufferMinimumDelay')}; sped up ${x.removedSamplesForAcceleration - last.removedSamplesForAcceleration}, slowed ${x.insertedSamplesForDeceleration - last.insertedSamplesForDeceleration}, came ${x.packetsReceived - last.packetsReceived}, made up ${x.concealedSamples - last.concealedSamples}`);
      last = x;
    }
    if (!process.env.PERCH_BENCH_SOUND_EACH) await sleep(secs * 1000);
    const is = await sound(), d = k => (is?.[k] ?? 0) - (was?.[k] ?? 0);
    console.log(is ? `sound     made up ${Math.round(d('concealedSamples') / 48)} ms of ${Math.round(d('totalSamplesReceived') / 48)}, in ${d('concealmentEvents')} places (${Math.round(d('silentConcealedSamples') / 48)} ms silent); packets lost ${d('packetsLost')} of ${d('packetsReceived') + d('packetsLost')}, thrown away ${d('packetsDiscarded')}; ${Math.round(d('jitterBufferDelay') / Math.max(1, d('jitterBufferEmittedCount')) * 1000)} ms waiting` : 'sound     none');
  }
  if (process.env.PERCH_BENCH_BACK) {
    const b = await measureBack(page);
    console.log(`back      'back' to the first new picture: ${b.join(', ')} ms`);
    // The same after longer away, when the capture has slowed down (session.mjs REST_AFTER_MS), and what being away costs.
    const long = await measureBack(page, 3, 8000);
    await page.eval(`window.__perch.conn.send({ t: 'away', on: true })`);
    await sleep(7000);
    const c0 = cpuSeconds(), w0 = Date.now();
    await sleep(10000);
    const c1 = cpuSeconds(), w = (Date.now() - w0) / 1000;
    await page.eval(`window.__perch.conn.send({ t: 'away', on: false })`);
    console.log(`          after 8 s away: ${long.join(', ')} ms; CPU while away: app ${((c1.app - c0.app) / w * 100).toFixed(1)}%, host ${((c1.host - c0.host) / w * 100).toFixed(1)}%`);
  }
  if (process.env.PERCH_BENCH_AGAIN) {
    // Signing in again from the home screen (a remembered Mac), as people mostly do, with the meeting point that far
    // away (ms each way): how long from the tap to the next screen, after looking at the home screen for 1.5 s.
    const bt = await startThrottle({ target: { port: Number(new URL(stack.broker.url).port) }, kbps: 0, delayMs: Number(process.env.PERCH_BENCH_AGAIN) });
    await page.click('#tbBye');
    for (let i = 0; i < 100 && (await api('state')).result?.session; i++) await sleep(50);
    const again = await openPage(stack, `${stack.base}connect.html?test=1${RELAY ? '&transport=relay' : ''}&brokers=${encodeURIComponent(stack.broker.url.replace(/:\d+/, `:${bt.port}`))}`, { name: 'again' });
    // PERCH_BENCH_AGAIN_SIZE=<w>x<h>: in a window of another size than the first time.
    const size = process.env.PERCH_BENCH_AGAIN_SIZE?.split('x').map(Number);
    if (size) await again.send('Emulation.setDeviceMetricsOverride', { width: size[0], height: size[1], deviceScaleFactor: 1, mobile: false });
    await again.waitScreen('home');
    await again.waitFor(`document.querySelectorAll('#macList button').length > 0`, { what: 'the remembered Mac' });
    await sleep(1500);
    // Timed in the page: the tap, each screen as it comes, the code going in, the picture's size.
    await again.eval(`(() => { const T = window.__t = {}; const now = () => performance.now();
      document.addEventListener('click', e => { if (e.target.closest('#macList button')) T.tap ??= now(); }, true);
      new MutationObserver(() => { const s = [...document.querySelectorAll('#main > .screen')].find(x => !x.hidden); if (s) T[s.id.slice(2)] ??= now(); })
        .observe(document.getElementById('main'), { attributes: true, subtree: true, attributeFilter: ['hidden'] });
      document.getElementById('code').addEventListener('input', () => { T.typed ??= now(); }, true);
      const v = document.getElementById('video'); const seen = () => { if (v.videoWidth > 0) T.picture ??= now(); };
      v.addEventListener('loadedmetadata', seen); v.addEventListener('resize', seen); })()`);
    if (process.env.PERCH_BENCH_TRACE) await again.eval(TRACE_JS);
    const t0 = Date.now();
    await again.click('#macList button');
    await again.waitScreen(['code', 'passkey'], { timeoutMs: 20000 });
    console.log(`again     signing in again from the home screen, tap to the next screen: ${Date.now() - t0} ms`);
    if ((await again.screen()) === 'passkey') await again.click('#btnPasskeyGo');
    await again.waitScreen('code', { timeoutMs: 20000 });
    await again.click('#code');
    await again.type(await freshCode());
    await again.waitFor(`document.getElementById('video').videoWidth > 0`, { timeoutMs: 20000, what: 'video, signing in again' });
    const T = JSON.parse(await again.eval('JSON.stringify(window.__t)'));
    const ms = (a, b) => (T[a] != null && T[b] != null ? `${(T[b] - T[a]).toFixed(0)} ms` : '?');
    console.log(`again     in the page: tap to the code screen ${ms('tap', 'code')} (screens: ${Object.entries(T).sort((x, y) => x[1] - y[1]).map(([k, v]) => `${k} +${(v - T.tap).toFixed(0)}`).join(', ')}); ` +
      `code entered to the first picture ${ms('typed', 'picture')}`);
    if (process.env.PERCH_BENCH_TRACE) {
      const rows = JSON.parse(await again.eval('JSON.stringify(window.__trace)'));
      for (const [at, what] of rows) if (at - T.tap < 2000) console.log(`  +${(at - T.tap).toFixed(0).padStart(4)} ms  ${what}`);
    }
    bt.close();
  }
  if (process.env.PERCH_BENCH_JSON) writeFileSync(process.env.PERCH_BENCH_JSON, JSON.stringify(results, null, 2));
  if (process.env.PERCH_BENCH_LOG) writeFileSync(process.env.PERCH_BENCH_LOG, perch.log);
} catch (e) {
  console.error(e);
  if (perch?.log) console.error(perch.log.slice(-2000));
  process.exitCode = 1;
} finally {
  await stack?.closePages().catch(() => {});
  if (perch && perch.exitCode === null) {
    perch.kill('SIGTERM');
    await Promise.race([new Promise(r => perch.once('exit', r)), sleep(5000)]);
    if (perch.exitCode === null) perch.kill('SIGKILL');
  }
  await stack?.close().catch(() => {});
  throttle?.close();
  if (relay) { relay.proc.kill(); rmSync(relay.state, { recursive: true, force: true }); }
  if (home) rmSync(home, { recursive: true, force: true });
  process.exit(process.exitCode ?? 0);
}
