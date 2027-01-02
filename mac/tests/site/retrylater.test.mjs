// Reconnecting by itself (app.js retryLater): at once when the network is back, and a network that comes and goes doesn't use up the tries.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../../site/js/ui/app.js', import.meta.url), 'utf8');
const cut = (from, to) => src.slice(src.indexOf(from), src.indexOf(to, src.indexOf(from)));
const code = `const AUTO_RETRY_KINDS = new Set(['brokers']);${cut('const AUTO_RETRY_MS', '\n')}
${cut('function retryLater', '// Runs fn now')}${cut('function whenOnline', 'function retry(app')}return retryLater;`;

// (Node's own calls listeners added during an event as well; a browser doesn't.)
class Target {
  all = [];
  addEventListener(type, f, o) { this.all.push({ type, f, once: o?.once }); }
  removeEventListener(type, f) { this.all = this.all.filter(l => l.type !== type || l.f !== f); }
  tell(type) { for (const l of this.all.filter(l => l.type === type)) { if (l.once) this.removeEventListener(type, l.f); l.f(); } }
}

// A page whose tries all fail at once; `tries`: when each was made, and how many were left.
function page(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  const window = new Target(), document = new Target(), navigator = { onLine: true }, app = { ui: { progress() {} }, run: null }, tries = [];
  document.visibilityState = 'visible';
  const again = target => { if (!later(app, target, { kind: 'brokers' })) tries.push('given up'); };
  const retry = (a, target) => { a.run = {}; tries.push([now, target.autoRetries]); again(target); };
  const later = new Function('window', 'document', 'navigator', '$', 'closeCurrent', 'retry', code)(window, document, navigator, () => ({}), () => {}, retry);
  return {
    tries, start: () => again({ autoRetries: 3 }),
    pass(ms) { for (let i = 0; i < ms; i += 100) { now += 100; t.mock.timers.tick(100); } },
    online(on) { navigator.onLine = on; window.tell(on ? 'online' : 'offline'); },
    see(on) { document.visibilityState = on ? 'visible' : 'hidden'; document.tell('visibilitychange'); },
  };
}

test('a computer that is not there yet: three more tries, further apart', t => {
  const p = page(t);
  p.start();
  p.pass(30000);
  assert.deepEqual(p.tries, [[3000, 2], [11000, 1], [26000, 0], 'given up']);
});

test('the network comes back, or the page: tried at once, without counting it', t => {
  const p = page(t);
  p.online(false);
  p.start();
  p.pass(20000);
  assert.deepEqual(p.tries, []);
  p.online(true);
  assert.deepEqual(p.tries, [[20000, 3]]);
  for (let i = 0; i < 4; i++) { p.pass(500); p.online(false); p.pass(500); p.online(true); }
  assert.deepEqual(p.tries.slice(1), [[21000, 3], [22000, 3], [23000, 3], [24000, 3]], 'a network that comes and goes');
  p.see(false);
  p.online(true);
  p.pass(10000);
  assert.equal(p.tries.length, 5, 'not out of sight');
  p.see(true);
  assert.equal(p.tries.length, 6);
  assert.equal(p.tries[5][0], 34000);
});
