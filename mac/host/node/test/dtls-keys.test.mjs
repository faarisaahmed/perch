// The key exchange done by OpenSSL instead of tweetnacl (dtls-keys.mjs): the same values, and tweetnacl's where it can't.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import nacl from 'tweetnacl';
import { multiply, makePair, patchDtlsKeys, EXAMPLE } from '../src/dtls-keys.mjs';

const plain = { scalarMult: nacl.scalarMult, keyPair: nacl.box.keyPair }; // before anything replaces them
const hex = b => Buffer.from(b).toString('hex');

test('the same shared secrets as tweetnacl, for the RFC\'s example and for random keys', () => {
  assert.equal(hex(plain.scalarMult(EXAMPLE.secretKey, EXAMPLE.publicKey)), hex(EXAMPLE.shared));
  assert.equal(hex(multiply(EXAMPLE.secretKey, EXAMPLE.publicKey)), hex(EXAMPLE.shared));
  for (let i = 0; i < 50; i++) {
    const secret = randomBytes(32), other = plain.keyPair();
    assert.equal(hex(multiply(secret, other.publicKey)), hex(plain.scalarMult(secret, other.publicKey)));
  }
});

test('a pair made by OpenSSL is a pair to tweetnacl too, each key alone in its buffer (werift takes the whole buffer)', () => {
  const mine = makePair(), theirs = plain.keyPair();
  assert.equal(hex(nacl.box.keyPair.fromSecretKey(mine.secretKey).publicKey), hex(mine.publicKey));
  assert.equal(hex(multiply(mine.secretKey, theirs.publicKey)), hex(plain.scalarMult(theirs.secretKey, mine.publicKey)));
  for (const k of [mine.publicKey, mine.secretKey]) assert.equal(k.buffer.byteLength, 32);
  assert.notEqual(hex(makePair().secretKey), hex(mine.secretKey));
});

test('werift gets it, once; what OpenSSL refuses goes to tweetnacl as before', () => {
  assert.equal(patchDtlsKeys(), true);
  const { scalarMult } = nacl, { keyPair } = nacl.box;
  assert.notEqual(scalarMult, plain.scalarMult);
  assert.notEqual(keyPair, plain.keyPair);
  assert.equal(patchDtlsKeys(), true);
  assert.equal(nacl.scalarMult, scalarMult);
  assert.equal(nacl.box.keyPair.fromSecretKey, plain.keyPair.fromSecretKey);
  // The very module werift uses, not a copy of its own.
  const werifts = createRequire(createRequire(import.meta.url).resolve('werift'))('tweetnacl');
  assert.equal(werifts.scalarMult, scalarMult);
  const zero = new Uint8Array(32);
  assert.throws(() => multiply(EXAMPLE.secretKey, zero));
  assert.equal(hex(nacl.scalarMult(EXAMPLE.secretKey, zero)), hex(plain.scalarMult(EXAMPLE.secretKey, zero)));
  assert.throws(() => nacl.scalarMult(EXAMPLE.secretKey, new Uint8Array(31)), /bad p size/);
});
