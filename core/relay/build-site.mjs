// Puts the two websites together for the relay to serve from its own address, the same way GitHub Pages has them:
// Perch's (mac/site/) at /, Roost's (windows/site/) at /windows/. Wrangler runs this before `wrangler dev` and
// `wrangler deploy` (wrangler.toml, [build]); the result, .site/, isn't kept in git.
//
// In the repository, the websites are two folders up. A copy made by the "Deploy to Cloudflare" button holds this
// folder alone (Cloudflare treats it as the root of a new repository), so there the websites are downloaded from
// GitHub instead: from the project's newest release, never from whatever is on main at the time, and only from the
// exact commit that release names (the archive's own header must name it too). Unpacked here in Node, with no tar
// program needed. If the download fails, the build fails: Cloudflare then keeps serving the relay's last working
// version rather than a relay whose website went missing.
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '.site');
const REPO = 'Just-Rice/perch';
const API = `https://api.github.com/repos/${REPO}`;
const WANTED = ['mac/site/', 'windows/site/'];

async function getJson(url) {
  const res = await fetch(url, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'perch-relay-build' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

// The newest release's tag and the commit it names.
async function newestRelease() {
  const { tag_name: tag } = await getJson(`${API}/releases/latest`);
  if (!/^(windows-)?v\d+\.\d+\.\d+$/.test(String(tag))) throw new Error(`unexpected release tag ${JSON.stringify(tag)}`);
  const { sha } = await getJson(`${API}/commits/${encodeURIComponent(tag)}`);
  if (!/^[0-9a-f]{40}$/.test(String(sha))) throw new Error(`no commit for ${tag}`);
  return { tag, sha };
}

// A tar archive's entries: { name, type, data }. Handles the ustar prefix field and pax headers ('x' for the next
// entry, 'g' for the whole archive), which is all GitHub's archives use.
export function* tarEntries(buf) {
  let pax = {};
  for (let off = 0; off + 512 <= buf.length;) {
    const h = buf.subarray(off, off + 512);
    if (h.every(b => b === 0)) return;
    const str = (a, b) => h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(str(124, 136).trim() || '0', 8);
    const type = str(156, 157) || '0';
    const prefix = str(345, 500);
    let name = prefix ? `${prefix}/${str(0, 100)}` : str(0, 100);
    const data = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x' || type === 'g') {
      const fields = parsePax(data);
      if (type === 'g') yield { name: '', type: 'g', data, fields };
      else pax = fields;
      continue;
    }
    if (pax.path) name = pax.path;
    pax = {};
    yield { name, type, data };
  }
}

function parsePax(data) {
  const fields = {};
  for (let i = 0; i < data.length;) {
    const sp = data.indexOf(0x20, i);
    if (sp < 0) break;
    const len = parseInt(data.subarray(i, sp).toString(), 10);
    if (!(len > 0)) break;
    const rec = data.subarray(sp + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq > 0) fields[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return fields;
}

// Writes the websites out of GitHub's archive of `sha` into dir; checks the archive is of that commit.
export function unpackSites(tarGz, sha, dir) {
  let commit = null, files = 0;
  for (const e of tarEntries(gunzipSync(tarGz))) {
    if (e.type === 'g') { commit = e.fields.comment ?? commit; continue; }
    if (e.type !== '0' && e.type !== '5') continue; // only plain files and folders: no links
    const rel = e.name.split('/').slice(1).join('/'); // drop the archive's one top folder (perch-<sha>/)
    if (!WANTED.some(w => rel.startsWith(w))) continue;
    const target = normalize(join(dir, rel));
    if (!target.startsWith(dir + sep) || rel.split('/').includes('..')) throw new Error(`unsafe path in archive: ${e.name}`);
    if (e.type === '5') { mkdirSync(target, { recursive: true }); continue; }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, e.data);
    files++;
  }
  if (commit !== sha) throw new Error(`the archive is of commit ${commit}, not ${sha}`);
  if (!existsSync(join(dir, 'mac', 'site', 'connect.html')) || !existsSync(join(dir, 'windows', 'site', 'connect.html'))) {
    throw new Error('the archive has no websites in it');
  }
  return files;
}

// The folder holding mac/site and windows/site: the repository this file is in, or a download of the newest release.
async function siteRoot() {
  const root = join(here, '..', '..');
  if (existsSync(join(root, 'mac', 'site', 'connect.html')) && existsSync(join(root, 'windows', 'site', 'connect.html'))) {
    return root;
  }
  const { tag, sha } = await newestRelease();
  console.log(`build-site: the websites aren't next to this folder; downloading them from release ${tag} (commit ${sha})`);
  const res = await fetch(`https://codeload.github.com/${REPO}/tar.gz/${sha}`, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const dir = mkdtempSync(join(tmpdir(), 'perch-site-'));
  const files = unpackSites(Buffer.from(await res.arrayBuffer()), sha, dir);
  console.log(`build-site: ${files} files from ${tag}`);
  return dir;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  rmSync(out, { recursive: true, force: true });
  try {
    const root = await siteRoot();
    cpSync(join(root, 'mac', 'site'), out, { recursive: true });
    cpSync(join(root, 'windows', 'site'), join(out, 'windows'), { recursive: true });
  } catch (e) {
    console.error(`build-site: ${e.message}`);
    console.error('build-site: the website could not be added, so this build stops here. Cloudflare keeps the relay\u2019s '
      + 'last working version; retry the build later. (A first build that stops here deploys nothing yet.)');
    process.exit(1);
  }
}
