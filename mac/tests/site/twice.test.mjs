import test from 'node:test';
import assert from 'node:assert/strict';
import { Connection } from '../../site/js/ui/connection.js';

const channel = () => ({ readyState: 'open', bufferedAmount: 0, sent: [], send(s) { this.sent.push(JSON.parse(s)); } });
const linked = o => Object.assign(Object.create(Connection.prototype), { pc: {}, caps: ['twice'], channels: { input: channel(), pointer: channel() }, ...o });

test('keys and clicks go twice, numbered: at once in order, and a moment later on the channel that waits for nothing', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const c = linked(), { input, pointer } = c.channels;
  c.sendInput({ t: 'k', c: 'KeyA', d: true });
  c.sendInput({ t: 'k', c: 'KeyA', d: false });
  assert.deepEqual([input.sent, pointer.sent], [[{ t: 'k', c: 'KeyA', d: true, q: 1 }, { t: 'k', c: 'KeyA', d: false, q: 2 }], []]);
  t.mock.timers.tick(20);
  assert.deepEqual(pointer.sent, input.sent);
  c.sendInput({ t: 'rel' });
  pointer.readyState = 'closed';
  t.mock.timers.tick(20);
  assert.equal(pointer.sent.length, 2, 'a channel closed meanwhile is left alone');
});

test('... only once to a computer that does not know that, and by the relay, which loses nothing', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const o of [{ caps: [] }, { caps: undefined }, { pc: null }]) {
    const c = linked(o);
    c.sendInput({ t: 'rel' });
    t.mock.timers.tick(20);
    assert.deepEqual([c.channels.input.sent, c.channels.pointer.sent], [[{ t: 'rel' }], []]);
  }
});

test('the steps of signing in go twice too, numbered; once signed in, or when long, once', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const c = linked({ live: false }), { pointer } = c.channels, control = c.channels.control = channel();
  c.send({ t: 'pair1' }); c.send({ t: 'code', code: '1' });
  assert.deepEqual([control.sent, pointer.sent], [[{ cq: 1, t: 'pair1' }, { cq: 2, t: 'code', code: '1' }], []]);
  t.mock.timers.tick(20);
  assert.deepEqual(pointer.sent, control.sent);
  assert.ok(JSON.stringify(pointer.sent[0]).startsWith('{"cq":'), 'how the host tells it from input');
  c.send({ t: 'x', s: 'y'.repeat(9000) }); t.mock.timers.tick(20);
  assert.deepEqual([control.sent.at(-1).cq, pointer.sent.length], [3, 2], 'long: numbered, once');
  c.live = true; c.send({ t: 'keyframe' }); t.mock.timers.tick(20);
  assert.deepEqual([control.sent.at(-1), pointer.sent.length], [{ t: 'keyframe' }, 2]);
  for (const o of [{ caps: [] }, { pc: null }]) {
    const old = linked({ live: false, ...o }); old.channels.control = channel();
    old.send({ t: 'pair1' }); t.mock.timers.tick(20);
    assert.deepEqual([old.channels.control.sent, old.channels.pointer.sent], [[{ t: 'pair1' }], []]);
  }
});
