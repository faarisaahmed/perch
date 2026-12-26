// The service worker (core/sw.template.js) by itself, with a pretend browser around it.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { SITE } from './lib/server.mjs';

test('a new version of the website is noticed at once, but its worker is only asked for once the page has gone quiet', async () => {
  // One that took over while the page still loaded left Chrome with requests that never ended.
  const on = {}, updates = [], kept = [];
  const self = { location: new URL('https://x.test/sw.js'), addEventListener: (t, f) => { on[t] = f; }, registration: { scope: 'https://x.test/', update: async () => { updates.push(Date.now()); } } };
  const page = '<meta name="perch-build" content="0123456789abcdef">';
  vm.runInNewContext(readFileSync(`${SITE}/sw.js`, 'utf8'), { self, URL, Response, Date, Math, setTimeout, console, caches: {}, fetch: async () => new Response(page) });
  let answer;
  on.fetch({ request: { mode: 'navigate', method: 'GET', url: 'https://x.test/connect.html' }, resultingClientId: 'a', respondWith: p => { answer = p; }, waitUntil: p => kept.push(p) });
  assert.equal(await (await answer).text(), page, 'the page is not kept waiting');
  let last;
  for (let i = 0; i < 10; i++) { // two seconds of loading
    on.fetch({ request: { mode: 'cors', method: 'GET', url: `https://x.test/js/${i}.js` }, clientId: 'a', respondWith() { assert.fail('not its version'); } });
    last = Date.now();
    await new Promise(r => setTimeout(r, 200));
  }
  assert.equal(updates.length, 0, 'not while it loads');
  assert.equal(kept.length, 1, 'the browser is told there is something left to do');
  await kept[0];
  assert.equal(updates.length, 1);
  assert.ok(updates[0] - last >= 1400 && updates[0] - last < 6000, `${updates[0] - last} ms after the last request`);
});
