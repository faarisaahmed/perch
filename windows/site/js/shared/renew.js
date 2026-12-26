// A signed-in connection whose path has died (a phone froze the page for over half a minute, or went from Wi-Fi to mobile data)
// gets a new path, under the same encryption: an ICE restart, arranged through the meeting point as the connection itself was.
// Nothing about who is signed in changes: the DTLS keys stay, so only the two ends that had them can go on.
//
// Every message carries a proof made with a secret the computer gave this one session after its sign-in, over the encrypted
// connection: others who can seal messages for the meeting point (a removed device, an old pairing link) can't disturb it.
// `part`: 'ask' (page), 'offer' (computer), 'answer' (page). `n` goes up with every attempt, so none can be played again.
import { hmacSha256 } from './crypto.js';
import { utf8, toB64url, fromB64url } from './bytes.js';

export async function renewProof(secret, part, sid, n, sdp = '') {
  return toB64url(await hmacSha256(fromB64url(secret), utf8(`perch renew v1 ${part} ${sid} ${n}\n${sdp}`)));
}

export async function renewProofFits(proof, secret, part, sid, n, sdp = '') {
  const want = await renewProof(secret, part, sid, n, sdp);
  if (typeof proof !== 'string' || proof.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ proof.charCodeAt(i);
  return diff === 0;
}
