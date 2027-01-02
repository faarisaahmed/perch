import test from 'node:test';
import assert from 'node:assert/strict';
import { Connection } from '../../site/js/ui/connection.js';

// The way to the computer's first answer (connection.js _open), with a meeting point that says what was asked of it.
test('the hello waits for nobody, and is said again until the computer answers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const said = [];
  let hear;
  const rendezvous = {
    start: async () => {}, status: () => [], forgetLate() {}, close() {}, unlisten: async () => {},
    listen: (topic, key, handler) => { hear = handler; said.push('listen'); return new Promise(() => {}); }, // (a broker gone quiet)
    send: async (topic, key, m) => { said.push(m.t); if (m.t === 'hello') throw new Error('no rendezvous server is connected'); return 1; },
    sendAgain: async (topic, key, m, { since }) => { said.push(`again ${m.t} ${m.sid === c.sid} ${typeof since}`); },
  };
  const c = new Connection({ route: 'passkey', hostId: new Uint8Array(16), sigKey: new Uint8Array(32), label: 'Test', brokers: [], iceServers: [], rendezvous });
  const over = c.open().then(() => 'open', e => `${e.name} ${e.kind} ${e.reason}`);
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
  // (Its keys are made on other threads first: on a busy machine that takes more than any number of turns.)
  const until = async n => { for (const t0 = performance.now(); said.length < n && performance.now() - t0 < 5000;) await settle(); };
  await until(2);
  assert.deepEqual(said, ['listen', 'hello'], 'at once, and none connected just then is no reason to stop');
  for (let i = 0; i < 2; i++) { t.mock.timers.tick(3000); await until(3 + i); }
  await settle();
  assert.deepEqual(said.slice(2), ['again hello true number', 'again hello true number']);
  hear({ t: 'refuse', sid: c.sid, reason: 'paused' });
  assert.equal(await over, 'RoostError refuse paused');
  t.mock.timers.tick(9000);
  await settle();
  assert.equal(said.filter(s => s.startsWith('again')).length, 2, 'not once it has answered');
});
