// How long the connect page takes to show its first screen, on an emulated slow network: a first visit (empty cache),
// then later visits (the service worker's copy). Times are the page's own, from the navigation's start to the first
// screen being shown, plus what it fetched.
//
//   node tests/e2e/pageload.bench.mjs <url> [latency ms, default 150] [kbit/s down, default 10000]
//
// e.g. the Worker relay's copy of the site: node tests/e2e/pageload.bench.mjs https://<relay>.workers.dev/connect
import { launchChrome } from './cdp.mjs';

const URL_ = process.argv[2];
const LATENCY = Number(process.argv[3] ?? 150);
const KBPS = Number(process.argv[4] ?? 10000);
if (!URL_) { console.error('usage: node tests/e2e/pageload.bench.mjs <url> [latency ms] [kbit/s]'); process.exit(2); }

const RECORD = `document.addEventListener('DOMContentLoaded', () => {
  const seen = () => { if (window.__firstScreen) return; const s = [...document.querySelectorAll('#main > .screen')].find(x => !x.hidden);
    if (s) window.__firstScreen = { id: s.id.slice(2), at: performance.now() }; };
  seen(); new MutationObserver(seen).observe(document.getElementById('main') ?? document.body, { attributes: true, subtree: true, attributeFilter: ['hidden'] });
});`;

const chrome = await launchChrome();
try {
  const { targetId } = await chrome.cdp.send('Target.createTarget', { url: 'about:blank' });
  const s = await chrome.cdp.attach(targetId);
  await s.send('Page.enable');
  await s.send('Network.enable');
  await s.send('Network.emulateNetworkConditions', {
    offline: false, latency: LATENCY, downloadThroughput: KBPS * 1000 / 8, uploadThroughput: KBPS * 1000 / 8,
  });
  await s.send('Page.addScriptToEvaluateOnNewDocument', { source: RECORD });
  let requests = 0, fromSw = 0, t0 = null;
  const fall = [];
  s.on(m => {
    if (m.method === 'Network.requestWillBeSent') { t0 ??= m.params.timestamp; fall.push([m.params.requestId, (m.params.timestamp - t0) * 1000, m.params.request.url, null]); }
    if (m.method === 'Network.loadingFinished') { const r = fall.find(x => x[0] === m.params.requestId); if (r) r[3] = (m.params.timestamp - t0) * 1000; }
    if (m.method === 'Network.responseReceived') { requests++; if (m.params.response.fromServiceWorker) fromSw++; }
  });
  const visit = async (label) => {
    requests = 0; fromSw = 0; t0 = null; fall.length = 0;
    await s.send('Page.navigate', { url: URL_ });
    let r = null;
    for (let i = 0; i < 300 && !r; i++) {
      await new Promise(res => setTimeout(res, 50));
      try { r = (await s.send('Runtime.evaluate', { expression: 'window.__firstScreen && JSON.stringify(window.__firstScreen)', returnByValue: true })).result.value; } catch {}
    }
    const f = r ? JSON.parse(r) : null;
    console.log(`${label.padEnd(12)} first screen (${f?.id ?? '?'}) at ${f ? f.at.toFixed(0) : '?'} ms · ${requests} responses, ${fromSw} from the service worker`);
    if (process.env.WATERFALL && label === 'first visit') for (const [, a, u, b] of fall) console.log(`  ${a.toFixed(0).padStart(5)} → ${b === null ? '  ?' : b.toFixed(0).padStart(5)}  ${u.replace(/^https?:\/\/[^/]+/, '').slice(0, 70)}`);
    await new Promise(res => setTimeout(res, 1500)); // let the service worker settle in before the next visit
  };
  console.log(`${URL_} · ${LATENCY} ms latency, ${KBPS} kbit/s`);
  await visit('first visit');
  for (let i = 1; i <= 3; i++) await visit(`later ${i}`);
} finally {
  await chrome.close();
}
