// The STUN server's address kept at hand (src/stun.mjs), so an offer doesn't wait for a name lookup.
import test from 'node:test';
import assert from 'node:assert/strict';
import { StunAddress, STUN_KEEP_MS } from '../src/stun.mjs';
import { ICE_SERVERS } from '../../../site/js/shared/proto.js';

function setup(answers = ['192.0.2.1']) {
  const s = { t: 1000, asked: [] };
  s.stun = new StunAddress({ iceServers: ICE_SERVERS, now: () => s.t, lookup: async (name, opts) => {
    s.asked.push([name, opts.family]);
    const a = answers.length > 1 ? answers.shift() : answers[0];
    if (!a) throw new Error('offline');
    return { address: a, family: 4 };
  } });
  return s;
}
const first = list => [list[0].urls].flat()[0];

test('a new connection gets the address, not the name, once it is known; the names stay behind it', async () => {
  const s = setup();
  assert.equal(s.stun.iceServers(), ICE_SERVERS, 'by name until the first lookup is back');
  await s.stun.refresh();
  assert.deepEqual(s.asked, [['stun.l.google.com', 4]], 'one lookup at a time');
  assert.equal(first(s.stun.iceServers()), 'stun:192.0.2.1:19302');
  assert.deepEqual(s.stun.iceServers().slice(1), ICE_SERVERS);
});

test('offline the last address stays, for an hour; then the name again, looked up anew', async () => {
  const s = setup(['192.0.2.1', null, '192.0.2.2']);
  await s.stun.refresh();
  await s.stun.refresh();
  s.t += STUN_KEEP_MS - 1;
  assert.equal(first(s.stun.iceServers()), 'stun:192.0.2.1:19302');
  s.t += 1;
  assert.equal(s.stun.iceServers(), ICE_SERVERS);
  await s.stun.looking;
  assert.equal(first(s.stun.iceServers()), 'stun:192.0.2.2:19302');
});

test('an address that gave no answer is dropped, one that did is kept', async () => {
  const s = setup();
  await s.stun.refresh();
  s.stun.offered('a=candidate:1 1 udp 1 203.0.113.5 5000 typ srflx raddr 0.0.0.0 rport 0');
  assert.equal(first(s.stun.iceServers()), 'stun:192.0.2.1:19302');
  s.stun.offered('a=candidate:1 1 udp 1 192.0.2.9 5000 typ host');
  assert.equal(s.stun.iceServers(), ICE_SERVERS);
});

test('no STUN server, or one given by address: nothing is looked up', async () => {
  for (const iceServers of [[], [{ urls: 'stun:192.0.2.7:3478' }]]) {
    const stun = new StunAddress({ iceServers, lookup: () => assert.fail('no lookup expected') });
    stun.start();
    await stun.refresh();
    assert.equal(stun.timer, null);
    assert.equal(stun.iceServers(), iceServers);
  }
});
