// The relay made ready beside a direct attempt that hears nothing (js/ui/connection.js _raceRelay).
import test from 'node:test';
import assert from 'node:assert/strict';
import { QUIET_AGAIN_MS, HANDOVER_AGAIN_MS } from '../../site/js/ui/deadpath.js';
import { Connection } from '../../site/js/ui/connection.js';

const SILENT = { type: 'candidate-pair', state: 'in-progress', requestsSent: 40, responsesReceived: 0, requestsReceived: 0 };
const ANSWERED = { ...SILENT, state: 'succeeded', responsesReceived: 3 };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// A direct attempt just after its answer, and a spare whose open() ends as `opens` says after `openMs`.
function attempt({ stats = [SILENT], openMs = 50, opens = 'hi', deadBefore = true } = {}) {
  const dead = [];
  const made = [];
  const conn = new Connection({
    route: 'backup', brokers: [], deadBefore, onDirect: d => dead.push(d),
    makeSpare: async () => {
      const spare = { closed: false, close() { this.closed = true; }, async open() { await sleep(openMs); if (opens !== 'hi') throw opens; return { t: 'hi' }; } };
      made.push(spare);
      return spare;
    },
  });
  const now = { stats };
  conn.pc = { getStats: async () => new Map(now.stats.map((s, i) => [String(i), s])), close() {} };
  conn._answeredAt = Date.now();
  const t0 = Date.now();
  const ended = conn.failed.catch(e => ({ kind: e.kind, ms: Date.now() - t0 }));
  conn._raceRelay();
  return { conn, made, dead, now, ended };
}

test('still silent with the relay ready: the direct attempt ends, and the relay is there to go on with', async () => {
  const a = attempt();
  const { kind, ms } = await a.ended;
  assert.equal(kind, 'webrtc');
  assert.ok(ms >= HANDOVER_AGAIN_MS - 20 && ms < HANDOVER_AGAIN_MS + 700, `after ${ms} ms`);
  assert.deepEqual(a.dead, [true], 'remembered for the next attempt');
  assert.equal(a.made.length, 1);
  assert.equal(a.conn.takeSpare(), a.made[0]);
  assert.equal(a.made[0].closed, false);
  assert.equal(a.conn.takeSpare(), null, 'once');
});

test('not taken before the relay is ready, however long that is', async () => {
  const a = attempt({ openMs: 1300 });
  const { ms } = await a.ended;
  assert.ok(ms >= QUIET_AGAIN_MS + 1280, `after ${ms} ms`);
});

test('a direct path that answers by then is kept', async () => {
  const a = attempt();
  await sleep(QUIET_AGAIN_MS + 200);
  assert.equal(a.made.length, 1);
  a.now.stats = [ANSWERED];
  await sleep(HANDOVER_AGAIN_MS + 300 - QUIET_AGAIN_MS);
  assert.equal(a.conn.closed, false);
  a.conn.close();
});

test('one that has answered already: no relay is made', async () => {
  const a = attempt({ stats: [ANSWERED] });
  await sleep(QUIET_AGAIN_MS + 200);
  assert.equal(a.made.length, 0);
  a.conn.close();
});

test('given up by the person: the relay beside it is let go too', async () => {
  const a = attempt({ openMs: 5000 });
  await sleep(QUIET_AGAIN_MS + 100);
  assert.equal(a.made[0].closed, false);
  a.conn.close();
  await sleep(100);
  assert.equal(a.made[0].closed, true);
});

test('the relay beside it refused (busy): the direct attempt goes on as if it had not been tried', async () => {
  const a = attempt({ opens: { kind: 'refuse' } });
  await sleep(HANDOVER_AGAIN_MS + 300);
  assert.equal(a.conn.closed, false);
  assert.equal(a.conn.takeSpare(), null);
  assert.deepEqual(a.dead, []);
  a.conn.close();
});

test('a relay that died while it waited is not taken', async () => {
  const a = attempt();
  await sleep(QUIET_AGAIN_MS + 200);
  a.made[0].closed = true;
  await sleep(HANDOVER_AGAIN_MS + 100 - QUIET_AGAIN_MS);
  assert.equal(a.conn.closed, false, 'the usual waits decide');
  assert.equal(a.conn.takeSpare(), null);
  a.conn.close();
});
