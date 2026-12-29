// Spare packets: a lost packet made up from the others and the spare, as WebRTC's own receiver does it (FlexFEC-03).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { RtpHeader, RtpPacket } from 'werift';
import { MOST, offerSpares, plain, shares, spareFor, spareType } from '../src/fec.mjs';

const SSRC = 0x91223344;
const sent = (seq, size, { marker = false, ts = 0x90001234 } = {}) => {
  const header = new RtpHeader({ payloadType: 97, sequenceNumber: seq & 0xffff, timestamp: ts, marker, ssrc: SSRC, extension: true, extensionProfile: 0xbede });
  header.extensions = [{ id: 1, payload: Buffer.from('0') }, { id: 2, payload: randomBytes(3) }, { id: 3, payload: Buffer.from([0, 0, 0]) }];
  return new RtpPacket(header, randomBytes(size)).serialize();
};
// What a browser does with it: the packet that is missing among those the spare names.
function madeUp(spare, packets) {
  assert.deepEqual([spare[0] & 0xc0, spare[8]], [0, 1]);
  const base = spare.readUInt16BE(16), long = !(spare[18] & 0x80), from = long ? 24 : 20, named = [];
  for (let i = 0; i < 15; i++) if (spare.readUInt16BE(18) & (1 << (14 - i))) named.push((base + i) & 0xffff);
  if (long) { assert.ok(spare[20] & 0x80); for (let i = 0; i < 31; i++) if (spare.readUInt32BE(20) & (1 << (30 - i))) named.push((base + 15 + i) & 0xffff); }
  const have = new Map(packets.map(p => [p.readUInt16BE(2), p])), gone = named.filter(n => !have.has(n));
  if (gone.length !== 1) return null;
  const head = Buffer.from(spare.subarray(0, 8)), body = Buffer.from(spare.subarray(from));
  let length = head.readUInt16BE(2);
  for (const n of named) {
    const p = have.get(n);
    if (!p) continue;
    head[0] ^= p[0]; head[1] ^= p[1];
    for (let i = 4; i < 8; i++) head[i] ^= p[i];
    length ^= p.length - 12;
    for (let i = 12; i < p.length; i++) body[i - 12] ^= p[i];
  }
  const out = Buffer.alloc(12 + length);
  out[0] = (head[0] & 0x3f) | 0x80; out[1] = head[1]; out.writeUInt16BE(gone[0], 2); head.copy(out, 4, 4, 8); out.writeUInt32BE(spare.readUInt32BE(12), 8);
  body.copy(out, 12, 0, length);
  return out;
}

test('a spare packet makes up any one of its packets, whatever their sizes, also where the numbers start over', () => {
  for (const [n, first] of [[1, 500], [2, 65535], [12, 65530], [15, 7], [16, 7], [17, 65520], [MOST, 1000]]) {
    const all = Array.from({ length: n }, (_, i) => plain(sent(first + i, 1 + Math.floor(Math.random() * 1200), { marker: i === n - 1 }), 2));
    const spare = spareFor(all);
    assert.ok(spare.length <= Math.max(...all.map(p => p.length)) + 12, 'as long as the longest, and a few bytes');
    for (const p of all) assert.deepEqual(madeUp(spare, all.filter(x => x !== p)), p, `${n} from ${first}`);
    if (n > 2) assert.equal(madeUp(spare, all.slice(2)), null, 'two lost: not to be made up');
  }
});

test('the spares of a picture: each packet has one, those in a row different ones, and any four in a row lost are made up', () => {
  for (const n of [1, 12, 13, 46, 47, 130]) {
    const all = Array.from({ length: n }, (_, i) => i), of = shares(all, 12);
    assert.deepEqual(of.flat().sort((a, b) => a - b), all);
    assert.ok(of.every(g => g.length <= 12 && g.at(-1) - g[0] < MOST), `${n} packets, ${of.length} spares`);
  }
  const all = Array.from({ length: 40 }, (_, i) => sent(65500 + i, 900)), spares = shares(all, 12).map(spareFor);
  const left = all.filter((_, i) => i < 17 || i > 20);
  assert.deepEqual(spares.map(s => madeUp(s, left)), [17, 18, 19, 20].sort((a, b) => a % 4 - b % 4).map(i => all[i]));
});

test('a packet as the browser compares it: only the time it was sent is blank', () => {
  const p = sent(5, 100, { marker: true }), q = RtpPacket.deSerialize(plain(Buffer.from(p), 2)), was = RtpPacket.deSerialize(p);
  assert.deepEqual([q.header.payloadType, q.header.marker, q.header.sequenceNumber, q.payload], [97, true, 5, was.payload]);
  assert.deepEqual(q.header.extensions.map(e => [e.id, e.payload.toString('hex')]), [[1, '30'], [2, '000000'], [3, '000000']]);
});

test('the offer names their stream beside the picture\'s, and the answer says whether the viewer takes them', () => {
  const offer = 'v=0\r\nm=video 9 X 97 100\r\na=ssrc:5 cname:me\r\nm=audio 9 X 96\r\na=ssrc:55 cname:me\r\n';
  assert.equal(offerSpares(offer, 5, 77), 'v=0\r\nm=video 9 X 97 100\r\na=ssrc-group:FEC-FR 5 77\r\na=ssrc:5 cname:me\r\na=ssrc:77 cname:me\r\nm=audio 9 X 96\r\na=ssrc:55 cname:me\r\n');
  const answer = (...maps) => ['v=0', 'm=audio 9 X 63', 'a=rtpmap:63 opus/48000/2', 'm=video 9 X 97', ...maps.map(m => `a=rtpmap:${m}`), 'm=application 9 x', ''].join('\r\n');
  assert.equal(spareType(answer('97 H264/90000', '100 flexfec-03/90000')), 100);
  assert.equal(spareType(answer('97 H264/90000')), 0);
  assert.equal(spareType(null), 0);
});
