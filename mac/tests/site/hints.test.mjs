// What a launcher or pairing link may say besides its secrets (#mac=, #relay=), and the "no answer" messages that say
// what the likely cause is from the message services the page reached.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHints, parsePairHash } from '../../site/js/ui/pairlink.js';
import { failureMessage, messageFor, timeoutMessage } from '../../site/js/ui/messages.js';
import { relayBase } from '../../site/js/shared/wsrelay.js';

const ok = url => relayBase(url) === url;
const RELAY = 'https://relay-one.jordan.workers.dev';

test('a launcher names the computer and its relay', () => {
  assert.deepEqual(parseHints(`#mac=Jordan-MacBook&relay=${encodeURIComponent(RELAY)}`, ok), { mac: 'jordan-macbook', relay: RELAY });
  assert.deepEqual(parseHints('', ok), { mac: null, relay: null });
  assert.deepEqual(parseHints('#pair=abc', ok), { mac: null, relay: null });
});

test('only usable hints are kept', () => {
  // Not a relay the website can use: wrong host, a path, plain http, or broken escapes.
  for (const bad of ['https://evil.example.com', `${RELAY}/x`, 'http://relay-one.jordan.workers.dev', '%E0%A4%A']) {
    assert.equal(parseHints(`#relay=${encodeURIComponent(bad)}`, ok).relay, null, bad);
  }
  assert.equal(parseHints('#relay=%E0%A4%A', ok).relay, null);
  // Not a computer's name.
  for (const bad of ['a', 'has spaces!', 'x'.repeat(41)]) assert.equal(parseHints(`#mac=${encodeURIComponent(bad)}`, ok).mac, null, bad);
  // Without a checker, no relay is trusted.
  assert.equal(parseHints(`#relay=${encodeURIComponent(RELAY)}`).relay, null);
});

test('a pairing link with a relay after it still pairs, and gives the relay', () => {
  const token = Buffer.alloc(96, 7).toString('base64url');
  const hash = `#pair=${token}&relay=${encodeURIComponent(RELAY)}`;
  assert.ok(parsePairHash(hash) && !parsePairHash(hash).error);
  assert.equal(parseHints(hash, ok).relay, RELAY);
});

test('no answer: the network is named first when it reached one service or none', () => {
  const brokers = [{ url: 'a', connected: false }, { url: 'b', connected: true }, { url: 'c', connected: false }];
  const m = failureMessage('timeout', { route: 'backup', brokers });
  assert.equal(m.title, 'No Mac answered to that name');
  assert.match(m.body, /^This network let .* reach only 1 of the 3 services/);
  assert.equal(m.action, 'password');
  assert.equal(m.test, true);
  const passkey = timeoutMessage('passkey', brokers.map(b => ({ ...b, connected: true })));
  assert.match(passkey.body, /most likely on the Mac's side/);
});

test('no answer, services unknown: the usual causes, most likely first', () => {
  const m = failureMessage('timeout', { route: 'backup' });
  assert.match(m.body, /^The likely reasons, most likely first: the Mac name is spelled differently/);
  assert.doesNotMatch(timeoutMessage('passkey').body, /reached the services/);
  // From an error object, as the page has it.
  assert.equal(messageFor({ kind: 'timeout', brokers: [{ url: 'a', connected: false }, { url: 'b', connected: false }] }, 'passkey').test, true);
});
