// The service worker (core/sw.template.js) by itself, with a pretend browser around it.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { SITE } from './lib/server.mjs';

test('a new version of the website is noticed at once, but its worker is only asked for once the page has gone quiet', async () => {
  // One that took over while the page still loaded left Chrome with requests that never ended.
  const on = {}, updates = [], kept = [], asked = [];
  const self = { location: new URL('https://x.test/sw.js'), addEventListener: (t, f) => { on[t] = f; }, registration: { scope: 'https://x.test/', update: async () => { updates.push(Date.now()); } } };
  const page = '<meta name="perch-build" content="0123456789abcdef">';
  vm.runInNewContext(readFileSync(`${SITE}/sw.js`, 'utf8'), { self, URL, Response, Date, Math, setTimeout, console, Request, caches: {}, fetch: async r => { asked.push(r.cache); return new Response(page); } });
  let answer;
  const visit = Object.defineProperty(new Request('https://x.test/connect.html'), 'mode', { value: 'navigate' }); // (only a browser makes one)
  on.fetch({ request: visit, resultingClientId: 'a', respondWith: p => { answer = p; }, waitUntil: p => kept.push(p) });
  assert.equal(await (await answer).text(), page, 'the page is not kept waiting');
  let last;
  for (let i = 0; i < 10; i++) { // two seconds of loading
    on.fetch({ request: new Request(`https://x.test/js/${i}.js`), clientId: 'a', respondWith: p => p });
    last = Date.now();
    await new Promise(r => setTimeout(r, 200));
  }
  assert.equal(updates.length, 0, 'not while it loads');
  assert.deepEqual(asked, Array(11).fill('no-cache'), 'the page and its files are checked with the website: none of them from before the new version');
  assert.equal(kept.length, 1, 'the browser is told there is something left to do');
  await kept[0];
  assert.equal(updates.length, 1);
  assert.ok(updates[0] - last >= 1400 && updates[0] - last < 6000, `${updates[0] - last} ms after the last request`);
});

test('the home-screen app\'s first page: its policy lets its own short script run, and nothing else written in it', () => {
  const html = readFileSync(`${SITE}/app.html`, 'utf8').replace(/\r\n/g, '\n');
  const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`);
  assert.equal(inline.length, 1);
  assert.match(html, new RegExp(`script-src 'self' ${inline[0].replace(/[+/]/g, '\\$&')};`));
});
