// The viewer's half of the way over the relay, for the computer's log (connection.js relayLegs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Connection } from '../../site/js/ui/connection.js';

const wait = ms => new Promise(r => setTimeout(r, ms));
// A relay room `ms` away that answers "ping"; opened: the addresses asked for.
function room(ms, opened) {
  return class {
    constructor(url) { opened.push(url); setTimeout(() => this.onopen?.(), ms); }
    send(m) { if (m === 'ping') setTimeout(() => this.onmessage?.({ data: 'pong' }), ms); }
    close() { this.closed = true; }
  };
}

test('relayLegs: the room in use and one opened by this browser are timed apart, and only over the relay', async () => {
  const opened = [];
  const c = Object.create(Connection.prototype);
  const inUse = { send() { setTimeout(() => c.onpong?.(), 200); } };
  Object.assign(c, { via: 'relay', closed: false, relaySocket: inUse, relayUrl: 'wss://relay.example/v1/room/THEROOM?role=viewer', WebSocketImpl: room(10, opened) });
  const legs = await c.relayLegs(3, 1);
  assert.ok(legs.leg >= 190 && legs.leg < 400, `in use: ${legs.leg}`);
  assert.ok(legs.near >= 8 && legs.near < 150, `its own: ${legs.near}`);
  assert.equal(opened.length, 1);
  assert.match(opened[0], /^wss:\/\/relay\.example\/v1\/room\/[\w-]{22}\?role=viewer$/);
  assert.equal(c.onpong, null);
  c.WebSocketImpl = class { constructor() { throw new Error('no'); } };
  assert.equal((await c.relayLegs(3, 1)).near, null, 'what could not be measured is not made up');
  c.via = 'webrtc';
  assert.equal(await c.relayLegs(3, 1), null);
  await wait(1);
});
