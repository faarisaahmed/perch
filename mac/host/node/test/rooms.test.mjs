// Relay rooms made ahead of time (src/rooms.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NearRooms, KEEP_ROOMS, timeRoom, watchNetwork } from '../src/rooms.mjs';

const BASE = 'https://relay.someone.workers.dev';
// times: what each room made in turn measures (null: the relay couldn't be reached).
function setup(times) {
  const s = { t: 0, net: '192.168.1.5', timed: [], times: [...times] };
  s.rooms = new NearRooms({ now: () => s.t, net: () => s.net,
    time: async (base, room) => { s.timed.push(room); return s.times.length ? s.times.shift() : 20; } });
  return s;
}

test('the nearest rooms are kept, each is handed out once, and used ones are replaced', async () => {
  const s = setup([30, 16, 50, 18, 25, 17]);
  assert.equal(s.rooms.take(BASE), null, 'none yet: the caller makes one up as before');
  await s.rooms.keep(BASE);
  assert.equal(s.timed.length, 6);
  assert.equal(s.rooms.keep(BASE), null, 'enough: nothing more to do');
  const a = s.rooms.take(BASE), b = s.rooms.take(BASE);
  assert.deepEqual([a.ms, b.ms], [16, 17]);
  assert.match(a.room, /^[A-Za-z0-9_-]{22}$/);
  s.times.push(40, 15, 41, 42);
  await s.rooms.keep(BASE);
  assert.equal(s.timed.length, 10);
  const rest = [s.rooms.take(BASE), s.rooms.take(BASE), s.rooms.take(BASE)];
  assert.deepEqual(rest.map(r => r.ms), [15, 18, 40], 'the one left over stays in the running');
  assert.equal(new Set([a, b, ...rest].map(r => r.room)).size, 5, 'no name twice');
  assert.equal(s.rooms.take(BASE), null);
});

test('rooms timed on another network, for another relay or long ago are not kept', async () => {
  const s = setup([]);
  await s.rooms.keep(BASE);
  assert.equal(s.rooms.take('https://backup.example.com'), null);
  s.net = '10.0.0.7';
  assert.equal(s.rooms.take(BASE), null, 'moved: how near they are now is unknown');
  await s.rooms.keep(BASE);
  assert.equal(s.timed.length, 12);
  assert.ok(s.rooms.take(BASE));
  await s.rooms.keep(BASE);
  s.t += 7 * 3600 * 1000;
  const before = new Set(s.timed);
  await s.rooms.keep(BASE);
  for (let i = 0; i < KEEP_ROOMS; i++) assert.ok(!before.has(s.rooms.take(BASE).room), 'all made again');
  s.net = '';
  assert.equal(s.rooms.keep(BASE), null, 'offline: not tried');
});

test('a relay that cannot be reached is left alone for a while', async () => {
  const s = setup([null]);
  await s.rooms.keep(BASE);
  assert.equal(s.timed.length, 1, 'stopped at the first failure');
  assert.equal(s.rooms.take(BASE), null);
  s.t += 60_000;
  assert.equal(s.rooms.keep(BASE), null);
  s.t += 10 * 60_000;
  await s.rooms.keep(BASE);
  assert.ok(s.rooms.take(BASE));
});

test('a relay removed while rooms are being made leaves none behind', async () => {
  const s = setup([]);
  const making = s.rooms.keep(BASE);
  assert.equal(s.rooms.keep(BASE), making, 'only one batch at a time');
  s.rooms.clear();
  await making;
  assert.equal(s.rooms.take(BASE), null);
});

test('timing a room: the median of its round trips, once the relay has closed this side too', async () => {
  const seen = { pings: 0 };
  class Socket {
    constructor(url) { seen.url = url; setTimeout(() => this.onopen(), 1); }
    send(m) { assert.equal(m, 'ping'); seen.pings++; setTimeout(() => this.onmessage({ data: 'pong' }), 5); }
    close() { seen.closedAt ??= performance.now(); setTimeout(() => this.onclose?.(), 20); }
  }
  const ms = await timeRoom(BASE, 'r'.repeat(22), Socket, { gapMs: 0 });
  assert.ok(ms >= 4 && ms < 60, `${ms}`);
  assert.ok(performance.now() - seen.closedAt >= 15, 'waited for the close');
  assert.equal(seen.pings, 10);
  assert.equal(seen.url, `wss://relay.someone.workers.dev/v1/room/${'r'.repeat(22)}?role=viewer`);
  class Silent { close() {} send() {} }
  assert.equal(await timeRoom(BASE, 'r'.repeat(22), Silent, { timeoutMs: 20 }), null);
});

test('another network is told of once it is there, and the same one after none', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let net = '192.168.1.5', told = 0;
  const stop = watchNetwork(() => told++, { net: () => net, everyMs: 5000 });
  const after = n => { net = n; t.mock.timers.tick(5000); return told; };
  assert.deepEqual([after('192.168.1.5'), after(''), after(''), after('10.0.0.7'), after('10.0.0.7'), after(''), after('10.0.0.7')], [0, 0, 0, 1, 1, 1, 2]);
  stop();
  assert.equal(after('172.20.10.2'), 2);
});
