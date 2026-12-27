import test from 'node:test';
import assert from 'node:assert/strict';
import { sameNetwork, ipv6Groups, publicAddress } from '../../site/js/ui/nearby.js';
import { Connection } from '../../site/js/ui/connection.js';

// The Mac's offer as its host makes it (werift): a private IPv4 host address, its IPv6 addresses, its public IPv4.
const OFFER = [
  'v=0',
  'a=candidate:c66e0f20 1 udp 2116026367 192.168.1.20 56878 typ host generation 0 ufrag 248a',
  'a=candidate:d1947556 1 udp 2116026367 2001:db8:a311:ed00:1c45:6d7a:d414:e387 60432 typ host generation 0 ufrag 248a',
  'a=candidate:9e1b0c33 1 udp 1694498815 203.0.113.9 56878 typ srflx raddr 192.168.1.20 rport 56878 generation 0',
  '',
].join('\r\n');

test('same network: the Mac\'s public IPv4 address, or its IPv6 network\'s /64', () => {
  assert.equal(sameNetwork('203.0.113.9', OFFER), true, 'behind the same router');
  assert.equal(sameNetwork('203.0.113.10', OFFER), false, 'somewhere else');
  assert.equal(sameNetwork('192.168.1.20', OFFER), false, 'a private address is never what the relay sees, nor proof');
  assert.equal(sameNetwork('2001:db8:a311:ed00::5', OFFER), true, 'a phone on the same Wi-Fi, IPv6');
  assert.equal(sameNetwork('2001:0DB8:A311:ED00:aaaa:bbbb:cccc:dddd', OFFER), true, 'written out in full, capitals');
  assert.equal(sameNetwork('2001:db8:a311:ed01::5', OFFER), false, 'the next network over');
  assert.equal(sameNetwork('fe80::1', OFFER), false, 'not a global address');
  assert.equal(sameNetwork(null, OFFER), false);
  assert.equal(sameNetwork('203.0.113.9', 'v=0\r\n'), false, 'an offer with no public address says nothing');
  assert.deepEqual(ipv6Groups('2001:db8::1'), [0x2001, 0xdb8, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(ipv6Groups('::1'), [0, 0, 0, 0, 0, 0, 0, 1]);
  assert.equal(ipv6Groups('1::2::3'), null);
  assert.equal(ipv6Groups('::ffff:1.2.3.4'), null);
});

test('public address: as the relay\'s /v1/info says, or null from an older relay or none in time', async () => {
  const fetchImpl = body => async url => { assert.equal(String(url), 'https://r.example.workers.dev/v1/info'); return { ok: true, json: async () => body }; };
  assert.equal(await publicAddress('https://r.example.workers.dev', { fetchImpl: fetchImpl({ perch: 'relay', ip: '203.0.113.9' }) }), '203.0.113.9');
  assert.equal(await publicAddress('https://r.example.workers.dev', { fetchImpl: fetchImpl({ perch: 'relay' }) }), null);
  assert.equal(await publicAddress('https://r.example.workers.dev', { fetchImpl: async () => { throw new Error('offline'); } }), null);
});

// A stand-in RTCPeerConnection whose gathering never completes, offering the candidates it is given at those times.
function gatheringPc(cands) {
  return class extends EventTarget {
    constructor() { super(); this.iceGatheringState = 'new'; this.localDescription = null; }
    async setRemoteDescription() {}
    getTransceivers() { return []; }
    async createAnswer() { return { type: 'answer', sdp: 'v=0\r\n' }; }
    async setLocalDescription(d) {
      this.localDescription = { ...d };
      this.iceGatheringState = 'gathering';
      for (const [ms, line] of cands) setTimeout(() => {
        this.localDescription.sdp += `a=${line}\r\n`;
        this.dispatchEvent(Object.assign(new Event('icecandidate'), { candidate: { candidate: line } }));
      }, ms);
    }
    close() {}
  };
}

test('no public address at home: a phone on the Mac\'s own network goes direct, not by the relay', async () => {
  // Real sign-ins (host.log, December 2026): an iPhone on the home Wi-Fi whose STUN answer was slow went "over the
  // Worker relay (its network looked blocked; viewer addresses: host 1, STUN 0)", seven times in two evenings.
  const host = 'candidate:1 1 udp 2122260223 abcd.local 54321 typ host generation 0';
  const run = async publicAddress => {
    const logs = [];
    const conn = new Connection({ route: 'backup', brokers: [], iceServers: [{ urls: 'stun:stun.example.com' }],
      PeerConnection: gatheringPc([[5, host]]), blockedBefore: true, publicAddress, log: m => logs.push(m) });
    conn.relayOffer = 'offer';
    conn.offerSdp = OFFER;
    await conn._answer();
    conn.pc.close();
    const t0 = Date.now();
    const near = await conn._nearby();
    return { near, ms: Date.now() - t0, logs, flag: !!conn.near };
  };
  let r = await run(Promise.resolve('2001:db8:a311:ed00::77'));
  assert.equal(r.near, true);
  assert.equal(r.flag, true, 'and the hi is given 5 s, not 20, before the relay is tried');
  assert.match(r.logs.join('\n'), /own network: connecting directly/);
  assert.equal((await run(Promise.resolve('203.0.113.9'))).near, true, 'IPv4 behind the same router');
  assert.equal((await run(Promise.resolve('198.51.100.4'))).near, false, 'away from home: by the relay, as before');
  assert.equal((await run(null)).near, false, 'no relay to ask');
  r = await run(new Promise(() => {}));
  assert.equal(r.near, false, 'no answer from the relay');
  assert.ok(r.ms >= 380 && r.ms < 700, `waited ${r.ms} ms, not longer`);
});

test('at home the answer goes once this device\'s own addresses are in, not after waiting a second for a public one', async () => {
  const host = 'candidate:1 1 udp 2122260223 abcd.local 54321 typ host generation 0';
  const srflx = 'candidate:2 1 udp 1686052607 203.0.113.9 54321 typ srflx raddr 192.168.1.5 rport 54321';
  const answer = async (cands, publicAddress) => {
    const conn = new Connection({ route: 'backup', brokers: [], iceServers: [{ urls: 'stun:stun.example.com' }],
      PeerConnection: gatheringPc(cands), publicAddress, log: () => {} });
    conn.relayOffer = 'offer';
    conn.offerSdp = OFFER;
    const t0 = Date.now();
    await conn._answer();
    const ms = Date.now() - t0;
    conn.pc.close();
    return { ms, near: await conn._nearby() };
  };
  // Before: a second (no public address from a slow STUN server), then direct anyway on the Mac's network.
  let r = await answer([[5, host]], Promise.resolve('198.51.100.4'));
  assert.ok(r.ms >= 950, `away from home it still waits for a public address: ${r.ms} ms`);
  assert.equal(r.near, false);
  r = await answer([[5, host]], Promise.resolve('2001:db8:a311:ed00::77'));
  assert.ok(r.ms < 200, `at home: ${r.ms} ms, not a second`);
  assert.equal(r.near, true);
  // The relay's answer coming after the device's addresses: the answer goes then.
  r = await answer([[5, host]], new Promise(res => setTimeout(res, 300, '203.0.113.9')));
  assert.ok(r.ms >= 290 && r.ms < 500, `${r.ms} ms`);
  // A public address that comes in time is still put in the answer as before.
  r = await answer([[5, host], [20, srflx]], Promise.resolve('198.51.100.4'));
  assert.ok(r.ms < 200, `${r.ms} ms`);
});

test('at home the answer doesn\'t wait on after a public address either', async () => {
  const host = 'candidate:1 1 udp 2122260223 abcd.local 54321 typ host generation 0';
  const srflx = n => `candidate:${n} 1 udp 1686052607 203.0.113.9 5432${n} typ srflx raddr 192.168.1.5 rport 5432${n}`;
  const answer = async publicAddress => {
    const conn = new Connection({ route: 'backup', brokers: [], iceServers: [{ urls: 'stun:stun.example.com' }],
      PeerConnection: gatheringPc([[2, host], [4, srflx(2)], [38, srflx(3)]]), publicAddress, log: () => {} });
    conn.offerSdp = OFFER;
    await conn._answer();
    const sdp = conn.answerSdp;
    conn.pc.close();
    return [host, srflx(2), srflx(3)].map(c => sdp.includes(c));
  };
  // What is in the answer says how long it waited, whatever the test machine's load.
  assert.deepEqual(await answer(Promise.resolve('203.0.113.9')), [true, true, false], 'at home: gone before the late one');
  assert.deepEqual(await answer(new Promise(res => setTimeout(res, 9, '203.0.113.9'))), [true, true, false], 'also when the relay says so after the public address');
  assert.deepEqual(await answer(Promise.resolve('198.51.100.4')), [true, true, true], 'elsewhere: 50 ms on, as before');
});
