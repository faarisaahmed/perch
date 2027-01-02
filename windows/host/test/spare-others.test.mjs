// What a guest and a relay that is down may cost the others (controller.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Controller } from '../src/controller.mjs';

test('a guest who keeps falling behind asks for whole pictures now and then, the owner whenever', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let whole = 0;
  const owner = {}, guest = {}, other = {}, c = Object.assign(Object.create(Controller.prototype), { active: owner, guests: new Set([guest, other]), app: { command: n => { if (n === 'keyframe') whole++; } } });
  c.keyframe(guest);
  c.keyframe(other);
  assert.equal(whole, 2, 'the first of each at once');
  for (let i = 0; i < 5; i++) c.keyframe(guest);
  assert.equal(whole, 2);
  c.keyframe(owner);
  assert.equal(whole, 3);
  t.mock.timers.tick(2600);
  assert.equal(whole, 4, 'one for all the guest asked for meanwhile');
  c.active = null;
  c.keyframe(guest);
  c.keyframe(guest);
  assert.equal(whole, 6, 'nobody else to spare');
  c.keyframe({});
  assert.equal(whole, 6, 'a stranger has no say');
});

test('a relay whose room fails is looked at again before the next offer', async () => {
  let looked = 0;
  const log = { info() {}, warn() {}, debug() {}, error() {}, child: () => log };
  const c = Object.assign(Object.create(Controller.prototype), { log, workerRelay: { pickFailed: () => looked++ } });
  const session = { sid: 'abcdefgh', state: 'ready', signedIn: true, ws: { base: 'https://r.example.workers.dev', room: 'r'.repeat(22), secret: 's'.repeat(43), offerText: 'o' } };
  const made = async () => c.relayPeer(session, { send: null, recv: null }, 'a');
  (await made())._down('failed');
  assert.equal(looked, 1);
  const up = await made();
  up._state('connected');
  up._down('closed');
  assert.equal(looked, 2, 'gone under a session that goes on');
  const dropped = await made();
  dropped._state('connected');
  dropped.closeCode = 1000; // ('the other side left': the relay itself is well)
  dropped._down('closed');
  const own = await made();
  own._state('connected');
  await own.close();
  assert.equal(looked, 2, 'not when somebody left the room');
  session.state = 'ended';
  const left = await made();
  left._state('connected');
  left._down('closed');
  assert.equal(looked, 2, 'not when the viewer left');
});
