// The connect page asks for every script the sign-in needs at once (<link rel="modulepreload">), instead of finding
// them a layer of imports at a time: js/connect.js loads js/ui/app.js only after its frame check, and app.js's
// imports go three layers deep, so a page took six round trips before it could show anything (1.1 s on a network
// with a 150 ms round trip, as on a school Chromebook, every time: the files are checked for changes on each visit).
// A preloaded module is fetched but not run, so connect.js's check still runs first.
//
//   node core/preload.mjs           rewrite the list in both projects' connect.html (after changing an import)
//   node core/preload.mjs --check   CI: the lists are what the imports say
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PROJECTS = ['mac', 'windows'];
const START = '<!-- modulepreload: written by core/preload.mjs -->';
const END = '<!-- /modulepreload -->';
// Static imports only: `import x from './y.js'`, `export { x } from './y.js'`, `import './y.js'`.
const IMPORT = /(?:^|[;\n])\s*(?:import|export)\s[^'"`;]*?\bfrom\s*['"](\.[^'"]+)['"]|(?:^|[;\n])\s*import\s*['"](\.[^'"]+)['"]/g;

// Every module app.js loads before it runs, nearest first (so the most needed are asked for first).
export function moduleGraph(site, entry = 'js/ui/app.js') {
  const depth = new Map();
  const queue = [[resolve(site, entry), 0]];
  while (queue.length) {
    const [file, d] = queue.shift();
    if (depth.has(file)) continue;
    depth.set(file, d);
    for (const m of readFileSync(file, 'utf8').matchAll(IMPORT)) queue.push([resolve(dirname(file), m[1] ?? m[2]), d + 1]);
  }
  return [...depth].sort((a, b) => a[1] - b[1]).map(([f]) => relative(site, f).split('\\').join('/'));
}

export function preloadBlock(site, eol = '\n') {
  return [START, ...moduleGraph(site).map(f => `<link rel="modulepreload" href="${f}">`), END].join(eol);
}

// (A checkout on Windows may have \r\n line endings: the list is written with the page's own.)
function withBlock(html, site) {
  const eol = html.includes('\r\n') ? '\r\n' : '\n';
  const block = preloadBlock(site, eol);
  const at = html.indexOf(START);
  if (at >= 0) return html.slice(0, at) + block + html.slice(html.indexOf(END, at) + END.length);
  // First time: right after the connect script.
  const tag = '<script type="module" src="js/connect.js"></script>';
  if (!html.includes(tag)) throw new Error('connect.html has no connect.js script tag');
  return html.replace(tag, `${tag}${eol}${block}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  let stale = 0;
  for (const p of PROJECTS) {
    const site = join(ROOT, p, 'site');
    const file = join(site, 'connect.html');
    const html = readFileSync(file, 'utf8');
    const next = withBlock(html, site);
    if (next === html) continue;
    if (check) { console.error(`${p}/site/connect.html: its modulepreload list is out of date (node core/preload.mjs)`); stale++; }
    else { writeFileSync(file, next); console.log(`${p}/site/connect.html: modulepreload list written`); }
  }
  if (check && stale) process.exit(1);
  if (check) console.log('preload: both connect pages ask for every module app.js needs');
}
