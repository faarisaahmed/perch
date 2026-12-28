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
