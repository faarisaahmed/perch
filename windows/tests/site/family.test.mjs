// A public address only helps in a family (IPv4, IPv6) the computer has too (shared/route.js). Real sign-ins (Perch
// host.log, 19 December 2026): an iPhone on mobile data, four direct attempts over the internet. The two whose answer
// held two public addresses connected; the two that held one heard nothing back, and went by the relay 5.4 s later.
// The answer went 50 ms after the first public address (GATHER_ENOUGH_GRACE_MS), so a phone's public IPv6 address,
// found first, could send it off before its public IPv4 one, the only kind a computer on IPv4 alone can use.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Connection, noFittingAddress } from '../../site/js/ui/connection.js';

const V4_ONLY = [ // a computer on IPv4 alone: a private address, a unique-local IPv6 one, its public IPv4
  'v=0',
  'a=candidate:1 1 udp 2116026367 192.168.1.20 56878 typ host generation 0',
  'a=candidate:2 1 udp 2116026367 fde5:1234::20 56879 typ host generation 0',
  'a=candidate:3 1 udp 1694498815 203.0.113.9 56878 typ srflx raddr 192.168.1.20 rport 56878 generation 0',
  '',
].join('\r\n');
const WITH_V6 = V4_ONLY + 'a=candidate:4 1 udp 2116026367 2001:db8:a311:ed00::20 60432 typ host generation 0\r\n';

const HOST = 'candidate:1 1 udp 2122260223 abcd.local 54321 typ host generation 0';
const PUBLIC_V6 = 'candidate:2 1 udp 1686052607 2607:fb90:1:2::3 54322 typ srflx raddr :: rport 0';
const PUBLIC_V4 = 'candidate:3 1 udp 1686052351 172.58.1.2 61000 typ srflx raddr 0.0.0.0 rport 0';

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
        if (!this.localDescription) return;
        this.localDescription.sdp += `a=${line}\r\n`;
        this.dispatchEvent(Object.assign(new Event('icecandidate'), { candidate: { candidate: line } }));
      }, ms);
    }
    close() {}
  };
}

async function answer(cands, offerSdp) {
  const conn = new Connection({ route: 'backup', brokers: [], iceServers: [{ urls: 'stun:stun.example.com' }],
    PeerConnection: gatheringPc(cands), log: () => {} });
  conn.relayOffer = 'offer';
  conn.transport = 'auto';
  conn.offerSdp = offerSdp;
  const t0 = Date.now();
  await conn._answer();
  const ms = Date.now() - t0;
  const sdp = conn.answerSdp;
  conn.pc.close();
  return { ms, sdp, v4: sdp.includes('172.58.1.2'), v6: sdp.includes('2607:fb90'), relay: noFittingAddress(sdp, offerSdp) };
}

test('a phone\'s public IPv6 address first, its IPv4 one 300 ms later: the answer waits for the one an IPv4 computer can use', async (t) => {
  const r = await answer([[5, HOST], [20, PUBLIC_V6], [300, PUBLIC_V4]], V4_ONLY);
  t.diagnostic(`answer after ${r.ms} ms, public IPv4 in it: ${r.v4} (before: 70 ms without it, then 5.4 s of silence and the relay)`);
  assert.equal(r.v4, true, 'the public IPv4 address is in the answer');
  assert.equal(r.v6, true);
  assert.equal(r.relay, false, 'so it goes direct');
  assert.ok(r.ms >= 300 && r.ms < 500, `${r.ms} ms`);
});

test('a computer that has IPv6 too: the phone\'s public IPv6 address is enough, no waiting', async () => {
  const r = await answer([[5, HOST], [20, PUBLIC_V6], [300, PUBLIC_V4]], WITH_V6);
  assert.equal(r.v6, true);
  assert.equal(r.v4, false, 'sent before the IPv4 one came, as before');
  assert.ok(r.ms < 300, `${r.ms} ms`);
  assert.equal(r.relay, false);
});

test('a phone with a public IPv6 address only, an IPv4 computer: by the relay after a second, not 5 s of silence', async (t) => {
  const r = await answer([[5, HOST], [20, PUBLIC_V6]], V4_ONLY);
  t.diagnostic(`relay chosen ${r.ms} ms after the offer (before: direct at 70 ms, then the relay 5.4 s later)`);
  assert.equal(r.relay, true, 'no public address the computer can reach: the relay at once');
  assert.ok(r.ms >= 950 && r.ms < 1300, `${r.ms} ms`);
});

test('the IPv4 address first, as most networks give it: no change', async () => {
  const r = await answer([[5, HOST], [20, PUBLIC_V4], [300, PUBLIC_V6]], V4_ONLY);
  assert.equal(r.v4, true);
  // (Sent before the other one came, 300 ms in: that is what counts, not how busy the machine is.)
  assert.equal(r.v6, false);
  assert.ok(r.ms < 300, `${r.ms} ms`);
  assert.equal(r.relay, false);
});
