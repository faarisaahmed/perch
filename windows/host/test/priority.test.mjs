import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { raisePriority } from '../src/priority.mjs';

const { PRIORITY_ABOVE_NORMAL } = os.constants.priority;

test('the host runs above normal on Windows', { skip: process.platform !== 'win32' }, t => {
  const before = os.getPriority();
  t.after(() => os.setPriority(0, before));
  assert.equal(raisePriority(), true);
  assert.equal(os.getPriority(), PRIORITY_ABOVE_NORMAL);
});

test('it asks for above normal, only on Windows, and carries on if refused', () => {
  const asked = [], warned = [];
  assert.equal(raisePriority({ platform: 'win32', set: (...a) => asked.push(a) }), true);
  assert.deepEqual(asked, [[0, PRIORITY_ABOVE_NORMAL]]);
  assert.equal(raisePriority({ platform: 'darwin', set: () => assert.fail('not here') }), false);
  assert.equal(raisePriority({ platform: 'win32', set: () => { throw new Error('refused'); }, log: { warn: m => warned.push(m) } }), false);
  assert.equal(warned.length, 1);
});
