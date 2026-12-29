// Spare packets for the picture (FlexFEC, draft-ietf-payload-flexible-fec-scheme-03): one for each few of its packets, every byte of theirs
// XORed. The browser makes a lost one up from the others and the spare at once; asked for again it is there a round trip later, the
// picture standing still meanwhile. Browsers have this built in (WebRTC's own), nothing of it is in the page.
// They go in a stream of their own. The older way (RFC 5109, ULPFEC) numbers them among the picture's packets, and Chrome forgets those
// numbers after 100 more: a packet that came again later than that, 0.14 s at 6 Mbit/s, left the picture standing for good (29 December 2026).
const RTP_HEAD = 12, SPARE_HEAD = 20, SPARE_HEAD_LONG = 24;
export const SPARE_CODEC = { mimeType: 'video/flexfec-03', parameters: 'repair-window=10000000' };
export const MOST = 46; // packets in a row one spare can speak of

// The offer with that stream named, beside the picture's (`ssrc`).
export function offerSpares(sdp, ssrc, spareSsrc) {
  return sdp.replace(new RegExp(`a=ssrc:${ssrc} (cname:.*)\\r\\n`), (line, cname) =>
    `a=ssrc-group:FEC-FR ${ssrc} ${spareSsrc}\r\n${line}a=ssrc:${spareSsrc} ${cname}\r\n`);
}

// The payload type the viewer's answer agreed to for it, or 0: it doesn't take them.
export function spareType(sdp) {
  const video = sdp?.split(/\r?\nm=/).find(s => s.startsWith('video')) ?? '';
  return Number(video.match(/\na=rtpmap:(\d+) flexfec-03\/90000/i)?.[1]) || 0;
}

// A packet as the browser compares it: the time it was sent (header extension `sendTime`) blank.
export function plain(packet, sendTime = 0) {
  const at = RTP_HEAD + 4 * (packet[0] & 0x0f);
  if (!sendTime || !(packet[0] & 0x10) || packet.readUInt16BE(at) !== 0xbede) return packet;
  for (let i = at + 4, end = i + 4 * packet.readUInt16BE(at + 2); i < end;) {
    if (!packet[i]) { i++; continue; }
    const length = (packet[i] & 0x0f) + 1;
    if (packet[i] >> 4 === sendTime) packet.fill(0, i + 1, i + 1 + length);
    i += 1 + length;
  }
  return packet;
}

// The spare's payload for these packets (whole, as plain() gives them, all within MOST numbers of the first).
export function spareFor(packets) {
  const base = packets[0].readUInt16BE(2), places = packets.map(p => (p.readUInt16BE(2) - base) & 0xffff), long = places.at(-1) > 14;
  const from = long ? SPARE_HEAD_LONG : SPARE_HEAD, most = Math.max(...packets.map(p => p.length)) - RTP_HEAD;
  const out = Buffer.alloc(from + most);
  let length = 0;
  for (const p of packets) {
    out[0] ^= p[0]; out[1] ^= p[1];
    for (let i = 4; i < 8; i++) out[i] ^= p[i];
    length ^= p.length - RTP_HEAD;
    for (let i = RTP_HEAD, o = from; i < p.length; i++, o++) out[o] ^= p[i];
  }
  out[0] &= 0x3f;
  out.writeUInt16BE(length, 2);
  out[8] = 1; // one stream
  out.writeUInt32BE(packets[0].readUInt32BE(8), 12);
  out.writeUInt16BE(base, 16);
  // Which ones: 15 bits, and 31 more; the first bit of each part says that it is the last.
  let near = 0, far = 0;
  for (const n of places) { if (n < 15) near |= 1 << (14 - n); else far |= 1 << (45 - n); }
  out.writeUInt16BE((long ? 0 : 0x8000) | near, 18);
  if (long) out.writeUInt32BE((0x80000000 | far) >>> 0, 20);
  return out;
}

// Which packets of a picture each of its spares stands for: one for every `each`, taking turns, so that some lost in a row are each made
// up by another.
export function shares(packets, each) {
  const out = [];
  for (let from = 0; from < packets.length; from += MOST) {
    const part = packets.slice(from, from + MOST), n = Math.ceil(part.length / each);
    for (let k = 0; k < n; k++) out.push(part.filter((_, i) => i % n === k));
  }
  return out;
}
