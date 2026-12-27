// The key exchange of each connection's encryption (x25519, which every browser asks for first), done by Node's own OpenSSL.
//
// werift does it in plain JavaScript (tweetnacl), twice per connection, with the browser waiting: about 2.5 ms on a fast Mac,
// 11-38 ms for the first connection after a start (December 2026), more on a slow PC. OpenSSL takes under 1 ms. werift
// calls tweetnacl's functions on the module itself, so they are replaced there; the values are the same (RFC 7748).
//
// Checked once against the RFC's own example, which also gets the first use (loading it all) over with before anyone
// connects. Not as expected, or an error later on: tweetnacl does it, as before.
import nacl from 'tweetnacl';
import { createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync } from 'node:crypto';

// A raw 32-byte key, as the DER that Node takes and gives (RFC 8410): always these bytes, then the key.
const PRIVATE = Buffer.from('302e020100300506032b656e04220420', 'hex');
const PUBLIC = Buffer.from('302a300506032b656e032100', 'hex');
const BYTES = 32;

export function multiply(secretKey, publicKey) {
  if (secretKey.length !== BYTES || publicKey.length !== BYTES) throw new Error('an x25519 key is 32 bytes');
  return new Uint8Array(diffieHellman({
    privateKey: createPrivateKey({ key: Buffer.concat([PRIVATE, secretKey]), format: 'der', type: 'pkcs8' }),
    publicKey: createPublicKey({ key: Buffer.concat([PUBLIC, publicKey]), format: 'der', type: 'spki' }),
  }));
}

export function makePair() {
  const pair = generateKeyPairSync('x25519');
  // (Each copied into memory of its own: werift takes the whole of the buffer behind the array.)
  const raw = (key, type, head) => {
    const der = key.export({ format: 'der', type });
    if (der.length !== head.length + BYTES || !der.subarray(0, head.length).equals(head)) throw new Error('not the DER expected');
    return new Uint8Array(der.subarray(head.length));
  };
  return { publicKey: raw(pair.publicKey, 'spki', PUBLIC), secretKey: raw(pair.privateKey, 'pkcs8', PRIVATE) };
}

// RFC 7748, 6.1: Alice's secret key and Bob's public one, and what both arrive at.
export const EXAMPLE = {
  secretKey: Buffer.from('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a', 'hex'),
  publicKey: Buffer.from('de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f', 'hex'),
  shared: Buffer.from('4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742', 'hex'),
};
function works() {
  try {
    const { publicKey, secretKey } = makePair();
    return publicKey.length === BYTES && secretKey.length === BYTES && EXAMPLE.shared.equals(multiply(EXAMPLE.secretKey, EXAMPLE.publicKey));
  } catch { return false; }
}
const orElse = (first, second) => function (...args) { try { return first(...args); } catch { return second.apply(this, args); } };

let patched = null;
export function patchDtlsKeys() {
  if (patched !== null) return patched;
  if (typeof nacl?.scalarMult !== 'function' || typeof nacl.box?.keyPair !== 'function' || !works()) return patched = false;
  const { scalarMult } = nacl, { keyPair } = nacl.box;
  nacl.scalarMult = Object.assign(orElse(multiply, scalarMult), scalarMult);
  nacl.box.keyPair = Object.assign(orElse(makePair, keyPair), keyPair);
  return patched = true;
}
