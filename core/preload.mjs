// The connect page asks for every script the sign-in needs at once (<link rel="modulepreload">), instead of finding
// them a layer of imports at a time: js/connect.js loads js/ui/app.js only after its frame check, and app.js's
// imports go three layers deep, so a page took six round trips before it could show anything (1.1 s on a network
// with a 150 ms round trip, as on a school Chromebook, every time: the files are checked for changes on each visit).
// A preloaded module is fetched but not run, so connect.js's check still runs first.
//
// It also writes each project's service worker (site/sw.js, from core/sw.template.js): the list of the connect page's
// files, and a version made from their contents, so that a visit is answered from the browser's own copy and any
// change to any of them is a new version, fetched whole.
//
//   node core/preload.mjs           rewrite the list in both projects' connect.html, and their sw.js (after any change
//                                   to the connect page's files)
//   node core/preload.mjs --check   CI: they are up to date
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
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

// Modules app.js loads itself once the first screen is up (import()): not asked for before it, but kept by the service
// worker and part of its version like the rest, so a visit never mixes an old viewer with a new page.
export const LATER = ['js/viewer/viewer.js'];

// Everything the connect page loads by itself: the page, what its tags name, every module app.js needs, and LATER's.
export function pageFiles(site) {
  const html = readFileSync(join(site, 'connect.html'), 'utf8');
  const tags = [...html.matchAll(/<(?:link|script)\b[^>]*?\b(?:href|src)="([^"#:]+)"/g)].map(m => m[1]);
  const later = LATER.filter(f => existsSync(join(site, f))).flatMap(f => moduleGraph(site, f));
  // (app.html: the home-screen app's first page, which only sends on to this one.)
  return [...new Set(['connect.html', ...tags, ...moduleGraph(site), ...later, 'app.html'])].filter(f => existsSync(join(site, f)));
}

const BUILD = /(<meta name="perch-build" content=")[0-9a-f]*(">)/;
// The same on every checkout: text with \r\n line endings (a Windows checkout) hashes as with \n (as the website
// serves it). The page's own build stamp is left out of its hash.
const TEXT = /\.(html|js|mjs|css|svg|json|webmanifest|txt)$/;
function contents(site, f) {
  const b = readFileSync(join(site, f));
  if (!TEXT.test(f)) return b;
  let t = b.toString('utf8').replace(/\r\n/g, '\n');
  if (f === 'connect.html') t = t.replace(BUILD, '$1$2');
  return Buffer.from(t);
}
const short = data => createHash('sha256').update(data).digest('hex').slice(0, 16);

// {version, files: {path: hash}} for one connect page: the version covers the page and every file it loads.
export function build(site) {
  const files = Object.fromEntries(pageFiles(site).map(f => [f, short(contents(site, f))]));
  const version = short(Object.entries(files).map(([f, h]) => `${f} ${h}`).join('\n'));
  return { version, files };
}

export function withStamp(html, version) {
  if (BUILD.test(html)) return html.replace(BUILD, `$1${version}$2`);
  const eol = html.includes('\r\n') ? '\r\n' : '\n';
  const charset = /<meta charset="utf-8">\r?\n/i.exec(html);
  if (!charset) throw new Error('connect.html has no <meta charset="utf-8"> line');
  const at = charset.index + charset[0].length;
  return `${html.slice(0, at)}<meta name="perch-build" content="${version}">${eol}${html.slice(at)}`;
}

// The worker (mac/site/sw.js, for both websites: Roost's are under windows/).
export function serviceWorker(builds) {
  const template = readFileSync(join(ROOT, 'core', 'sw.template.js'), 'utf8').replace(/\r\n/g, '\n');
  const pages = {};
  for (const [p, b] of Object.entries(builds)) {
    const prefix = p === 'mac' ? '' : `${p}/`;
    const files = Object.entries(b.files).filter(([f]) => f !== 'connect.html');
    pages[`${prefix}connect.html`] = { version: b.version, files: Object.fromEntries(files.map(([f, h]) => [prefix + f, h])) };
  }
  return template.replace('__PAGES__', JSON.stringify(pages, null, 2).replace(/"/g, "'"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  let stale = 0;
  const write = (rel, was, next, what) => {
    if (was === next) return;
    if (check) { console.error(`${rel}: ${what} out of date (node core/preload.mjs)`); stale++; }
    else { writeFileSync(join(ROOT, rel), next); console.log(`${rel}: ${what} written`); }
  };
  const builds = {};
  for (const p of PROJECTS) {
    const site = join(ROOT, p, 'site');
    const file = join(site, 'connect.html');
    const html = readFileSync(file, 'utf8');
    const listed = withBlock(html, site);
    write(`${p}/site/connect.html`, html, listed, 'its modulepreload list');
    if (!check) {
      builds[p] = build(site);
      write(`${p}/site/connect.html`, listed, withStamp(listed, builds[p].version), 'its build stamp');
    } else {
      builds[p] = build(site);
      const stamp = BUILD.exec(html);
      if (!stamp || !html.includes(`content="${builds[p].version}"`)) { console.error(`${p}/site/connect.html: its build stamp is out of date (node core/preload.mjs)`); stale++; }
    }
  }
  const swFile = join(ROOT, 'mac', 'site', 'sw.js');
  write('mac/site/sw.js', readFileSync(swFile, 'utf8').replace(/\r\n/g, '\n'), serviceWorker(builds), 'the service worker');
  if (check && stale) process.exit(1);
  if (check) console.log('preload: both connect pages ask for every module app.js needs; their build stamps and the service worker are up to date');
}
