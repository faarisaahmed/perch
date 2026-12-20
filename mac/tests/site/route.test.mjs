// Naming a connection's route (site/js/shared/route.js) and finding it in a browser's stats (viewer/stats.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { routeOf, isPrivateAddress, ROUTE_WORDS, familyOf, candidatesOf, reachableFamilies, familyFits, familyWords } from '../../site/js/shared/route.js';
import { noFittingAddress } from '../../site/js/ui/connection.js';
import { selectedRoute, statsLines } from '../../site/js/viewer/stats.js';

test('private addresses', () => {
  for (const a of ['10.0.0.4', '192.168.1.23', '172.16.0.1', '172.31.255.1', '169.254.3.3', '127.0.0.1', 'fe80::1', 'fd12::3', '[fe80::2]']) {
    assert.equal(isPrivateAddress(a), true, a);
  }
  for (const a of ['8.8.8.8', '172.32.0.1', '2606:4700::1', 'abc.local', '', null]) assert.equal(isPrivateAddress(a), false, String(a));
});

test('the route from the chosen pair of candidates', () => {
  assert.equal(routeOf('host', 'host', '192.168.1.40'), 'lan');
  assert.equal(routeOf('host', 'host', '2606:4700::1'), 'lan', 'two host candidates share a network');
  assert.equal(routeOf('host', 'prflx', '192.168.1.40'), 'lan');
  assert.equal(routeOf('srflx', 'host', '192.168.1.23'), 'lan');
  assert.equal(routeOf('srflx', 'srflx', '203.0.113.9'), 'internet');
  assert.equal(routeOf('host', 'srflx', '203.0.113.9'), 'internet');
  assert.equal(routeOf('relay', 'host', '192.168.1.23'), 'turn');
  assert.equal(routeOf('host', 'relay', '104.30.0.1'), 'turn');
  assert.equal(routeOf(null, 'host', '1.2.3.4'), null);
  assert.equal(Object.keys(ROUTE_WORDS).length, 4);
});

test("the viewer reads its route from the browser's stats", () => {
  const report = new Map([
    ['T01', { id: 'T01', type: 'transport', selectedCandidatePairId: 'CP2' }],
    ['CP1', { id: 'CP1', type: 'candidate-pair', localCandidateId: 'L1', remoteCandidateId: 'R1', state: 'failed' }],
    ['CP2', { id: 'CP2', type: 'candidate-pair', localCandidateId: 'L2', remoteCandidateId: 'R2', state: 'succeeded', nominated: true }],
    ['L1', { id: 'L1', type: 'local-candidate', candidateType: 'relay' }],
    ['R1', { id: 'R1', type: 'remote-candidate', candidateType: 'host', address: '192.168.1.23' }],
    ['L2', { id: 'L2', type: 'local-candidate', candidateType: 'host' }],
    ['R2', { id: 'R2', type: 'remote-candidate', candidateType: 'host', address: '192.168.1.23' }],
  ]);
  assert.equal(selectedRoute(report), 'lan');
  // Without a transport entry (older browsers): the nominated, succeeded pair.
  report.delete('T01');
  assert.equal(selectedRoute(report), 'lan');
  report.get('L2').candidateType = 'relay';
  assert.equal(selectedRoute(report), 'turn');
  assert.equal(selectedRoute(new Map()), null, 'not chosen yet');
  assert.deepEqual(statsLines({}, { route: 'lan' })[0], ['Route', 'Direct, on your network']);
  assert.deepEqual(statsLines({}, {})[0], ['Route', '–']);
});

test('a viewer that goes by the relay says how many addresses of each kind it found', async () => {
  const { candidateCounts } = await import('../../site/js/ui/connection.js');
  const sdp = ['v=0', 'a=candidate:1 1 udp 2122260223 192.168.1.40 61233 typ host', 'a=candidate:2 1 udp 2122260223 abc.local 5000 typ host',
    'a=candidate:3 1 udp 1686052607 203.0.113.9 61233 typ srflx raddr 192.168.1.40 rport 61233'].join('\r\n');
  assert.deepEqual(candidateCounts(sdp), { host: 2, srflx: 1, relay: 0 });
  assert.deepEqual(candidateCounts(null), { host: 0, srflx: 0, relay: 0 });
});

// --- address families: a public address only helps in a family the far side has (shared/route.js) ---
const V4_ONLY_OFFER = 'v=0\r\na=candidate:1 1 udp 2122260223 192.168.1.40 50000 typ host generation 0\r\n'
  + 'a=candidate:2 1 udp 2122262783 fde5:1234::5 50001 typ host generation 0\r\n'
  + 'a=candidate:3 1 udp 1686052607 203.0.113.9 50000 typ srflx raddr 192.168.1.40 rport 50000 generation 0\r\n';
const PHONE_V6_ONLY = 'v=0\r\na=candidate:1 1 udp 2113937151 0a1b2c3d.local 60000 typ host\r\n'
  + 'a=candidate:2 1 udp 1677729535 2607:fb90:1:2::3 60001 typ srflx raddr 0.0.0.0 rport 0\r\n';
const PHONE_BOTH = PHONE_V6_ONLY + 'a=candidate:3 1 udp 1677729535 172.58.1.2 61000 typ srflx raddr 0.0.0.0 rport 0\r\n';

test('the family of an address', () => {
  assert.equal(familyOf('203.0.113.9'), '4');
  assert.equal(familyOf('2607:fb90::3'), '6');
  assert.equal(familyOf('[fe80::1]'), '6');
  assert.equal(familyOf('0a1b2c3d-aaaa.local'), null);
  assert.equal(familyOf(''), null);
  assert.equal(familyOf(undefined), null);
});

test('candidates from an SDP or a single candidate line', () => {
  assert.deepEqual(candidatesOf(PHONE_BOTH).map(c => `${c.type}/${c.family}`), ['host/null', 'srflx/6', 'srflx/4']);
  assert.deepEqual(candidatesOf('candidate:9 1 udp 1 172.58.1.2 61000 typ srflx raddr 0.0.0.0 rport 0'), [{ type: 'srflx', address: '172.58.1.2', family: '4' }]);
  assert.deepEqual(candidatesOf(null), []);
});

test('the families a computer can be reached in from the internet', () => {
  // Private and unique-local host addresses don't count; its public IPv4 (srflx) does.
  assert.deepEqual([...reachableFamilies(V4_ONLY_OFFER)], ['4']);
  // A public IPv6 host address counts; a carrier's 100.64/10 doesn't.
  const v6 = 'a=candidate:1 1 udp 1 2001:db8::7 5 typ host\r\na=candidate:2 1 udp 1 100.70.1.1 5 typ host\r\n';
  assert.deepEqual([...reachableFamilies(v6)], ['6']);
  assert.equal(reachableFamilies('v=0\r\na=candidate:1 1 udp 1 192.168.1.40 5 typ host\r\n'), null, 'no public address: nothing ruled out');
  assert.equal(familyFits('6', new Set(['4'])), false);
  assert.equal(familyFits('4', new Set(['4'])), true);
  assert.equal(familyFits(null, new Set(['4'])), true);
  assert.equal(familyFits('6', null), true);
});

test('family words for the log, never the addresses', () => {
  assert.equal(familyWords(PHONE_V6_ONLY, 'srflx'), 'IPv6');
  assert.equal(familyWords(PHONE_BOTH, 'srflx'), 'IPv4 and IPv6');
  assert.equal(familyWords(PHONE_BOTH, 'host'), 'hidden');
  assert.equal(familyWords(PHONE_BOTH, 'relay'), '');
  assert.ok(!familyWords(PHONE_BOTH, 'srflx').includes('172.58'));
});

test('an answer whose only public address is in the wrong family goes by the relay at once', () => {
  assert.equal(noFittingAddress(PHONE_V6_ONLY, V4_ONLY_OFFER), true);
  assert.equal(noFittingAddress(PHONE_BOTH, V4_ONLY_OFFER), false);
  assert.equal(noFittingAddress(PHONE_V6_ONLY, 'v=0\r\n'), false, 'an offer with no public address rules nothing out');
  assert.equal(noFittingAddress('v=0\r\na=candidate:1 1 udp 1 abc.local 5 typ host\r\n', V4_ONLY_OFFER), false, 'no public address at all is looksBlocked\'s case');
});
