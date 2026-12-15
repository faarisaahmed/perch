import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KeyObject } from 'node:crypto';
import { SrtpSession, RtpHeader } from 'werift';
import { patchSrtpKeys, prepareKeys } from '../src/srtp-keys.mjs';
import '../src/rtc.mjs'; // installs the patch, as the host does

const a = { key: Buffer.alloc(16, 7), salt: Buffer.alloc(14, 9) }, b = { key: Buffer.alloc(16, 1), salt: Buffer.alloc(14, 2) };
const session = (me, them, profile) => new SrtpSession({ keys: { localMasterKey: me.key, localMasterSalt: me.salt,
  remoteMasterKey: them.key, remoteMasterSalt: them.salt }, profile });

test('the session keys werift encrypts with are imported once, for SRTP and SRTCP, in both directions', () => {
  assert.equal(Object.getPrototypeOf(SrtpSession.prototype).start.perchKeys, true);
  assert.equal(patchSrtpKeys(SrtpSession), false, 'installed once');
  const s = session(a, b, 7);
  for (const ctx of [s.localContext, s.remoteContext]) {
    assert.ok(ctx.cipher.srtpSessionKey instanceof KeyObject);
    assert.ok(ctx.cipher.srtcpSessionKey instanceof KeyObject);
  }
  assert.equal(prepareKeys(s.localContext.cipher), 0, 'nothing left to import');
});

for (const [profile, name] of [[7, 'AES-128-GCM'], [1, 'AES-128-CM with HMAC-SHA1']]) {
  test(`${name}: packets come out byte for byte as with the raw key, and the other side reads them`, () => {
    const tx = session(a, b, profile), rx = session(b, a, profile), raw = session(a, b, profile);
    for (const k of ['srtpSessionKey', 'srtcpSessionKey']) raw.localContext.cipher[k] = raw.localContext.cipher[k].export();
    assert.ok(Buffer.isBuffer(raw.localContext.cipher.srtpSessionKey));
    for (let i = 0; i < 20; i++) {
      const payload = Buffer.alloc(100 + i * 50, i);
      const header = () => new RtpHeader({ payloadType: 96, sequenceNumber: 1000 + i, timestamp: 90 * i, marker: i % 3 === 0, ssrc: 1234 });
      const enc = tx.encrypt(payload, header());
      assert.deepEqual(enc, raw.encrypt(payload, header()));
      assert.deepEqual(rx.decrypt(enc).subarray(12), payload);
    }
    const rtcp = Buffer.from('80c80006000004d2' + '00'.repeat(20), 'hex');
    const sealed = tx.localContext.cipher.encryptRTCP(rtcp, 5);
    assert.deepEqual(sealed, raw.localContext.cipher.encryptRTCP(rtcp, 5));
    assert.deepEqual(rx.remoteContext.cipher.decryptRTCP(sealed)[0], rtcp);
  });
}
