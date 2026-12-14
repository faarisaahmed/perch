import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SrtpSession, RtpHeader } from 'werift';
import { rocFor, patchSrtpRollover } from '../src/srtp-roc.mjs';
import '../src/rtc.mjs'; // installs the patch, as the host does

test('srtp: the turn of each packet, retransmissions near the wrap included', () => {
  const s = {};
  assert.equal(rocFor(s, 65530), 0);
  assert.equal(rocFor(s, 65535), 0);
  assert.equal(rocFor(s, 0), 1);               // the wrap
  for (let n = 1; n <= 150; n++) rocFor(s, n);
  assert.equal(rocFor(s, 0), 1, 'packet 0 sent again 150 packets later is still turn 1');
  assert.equal(rocFor(s, 65534), 0, 'one from before the wrap sent again is turn 0');
  assert.equal(rocFor(s, 151), 1, '... and the next new packet is turn 1 still');
  assert.deepEqual(s, { high: 151, roc: 1 });
  // A resend from Perch's own longer history (up to 2048 back) is still a resend.
  for (let n = 152; n <= 2100; n++) rocFor(s, n);
  assert.equal(rocFor(s, 65500), 0, 'from before the wrap, 2136 packets back');
  assert.equal(rocFor(s, 2101), 1);
  // A jump forward (not something a sender does) is new packets, not late ones.
  assert.equal(rocFor(s, 40000), 1);
  assert.equal(rocFor(s, 65530), 1);
  assert.equal(rocFor(s, 2), 2);
});

test('srtp: the patch is in place, and only once', () => {
  assert.equal(SrtpSession.prototype.encrypt.perchRoc, true);
  assert.equal(patchSrtpRollover(SrtpSession), false);
});

// Our sender and a receiver that works each packet's turn out as libsrtp (the browser's) does, RFC 3711 appendix A:
// from the newest number it has authenticated, a number more than half the range away being the turn before or after.
// (werift's own receiver guesses as its sender did, so it can't stand in for the browser here.)
function pair() {
  const profile = 1; // SRTP_AES128_CM_HMAC_SHA1_80
  const a = { key: Buffer.alloc(16, 7), salt: Buffer.alloc(14, 9) }, b = { key: Buffer.alloc(16, 1), salt: Buffer.alloc(14, 2) };
  const tx = new SrtpSession({ keys: { localMasterKey: a.key, localMasterSalt: a.salt, remoteMasterKey: b.key, remoteMasterSalt: b.salt }, profile });
  const rx = new SrtpSession({ keys: { localMasterKey: b.key, localMasterSalt: b.salt, remoteMasterKey: a.key, remoteMasterSalt: a.salt }, profile });
  let high, roc = 0;
  const receive = buf => {
    const seq = buf.readUInt16BE(2);
    let v = roc;
    if (high !== undefined) {
      if (high < 0x8000) { if (seq - high > 0x8000) v = roc - 1; }
      else if (high - 0x8000 > seq) v = roc + 1;
    }
    try {
      const [plain] = rx.remoteContext.cipher.decryptRtp(buf, v);
      if (high === undefined || v > roc || (v === roc && seq > high)) { high = seq; roc = v; }
      return plain.subarray(12).toString();
    } catch { return null; }
  };
  return { tx, receive };
}
const packet = seq => [Buffer.from(`frame ${seq}`), new RtpHeader({ payloadType: 96, sequenceNumber: seq, timestamp: seq * 1500, ssrc: 1234 })];

// Packets 65400-65535, then 1-140 (0 lost), then `again` sent again, then 141-400.
function wrapWithLateRetransmissions(send, receive, again = [0]) {
  const got = seq => receive(send(seq));
  const out = [];
  for (let seq = 65400; seq <= 65535; seq++) out.push([seq, got(seq)]);
  send(0); // lost on the way
  for (let seq = 1; seq <= 140; seq++) out.push([seq, got(seq)]);
  for (const seq of again) out.push([seq, got(seq)]);
  for (let seq = 141; seq <= 400; seq++) out.push([seq, got(seq)]);
  return out.filter(([seq, text]) => text !== `frame ${seq}`).map(([seq]) => seq);
}

test('srtp: packet 0 sent again well after the wrap does not freeze what follows', () => {
  const { tx, receive } = pair();
  assert.deepEqual(wrapWithLateRetransmissions(seq => tx.encrypt(...packet(seq)), receive), []);
  const two = pair();
  assert.deepEqual(wrapWithLateRetransmissions(seq => two.tx.encrypt(...packet(seq)), two.receive, [0, 65500, 3]), []);
});

test('srtp: (what werift does unpatched: everything after that retransmission is thrown away)', () => {
  const { tx, receive } = pair();
  const lost = wrapWithLateRetransmissions(seq => tx.localContext.encryptRtp(...packet(seq)), receive);
  assert.ok(lost.includes(400) && lost.length > 250, `${lost.length} packets thrown away, the last of them ${lost.at(-1)}`);
});
