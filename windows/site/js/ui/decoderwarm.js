// The browser's video decoder, started while the sign-in screens are up. The first picture a page decodes waits for
// the decoder itself to start (about 60 ms on an M1 in Chrome, against 6 to 9 ms for every picture after), so a
// tiny picture is decoded once while the person is still typing, and the real first picture doesn't wait.
// Measured with the relay on this Mac: the code entered to the first picture 157-183 ms, and 110-115 ms warmed
// (mac/tests/e2e/latency.bench.mjs, PERCH_BENCH_TRACE).

// A black 64x64 H.264 keyframe, Constrained Baseline like every picture the computer sends (avc1.42c01f): an SPS,
// a PPS and one IDR slice, Annex B.
const KEYFRAME = 'AAAAAWdCwB/cQmwEQAAAAwBAAAADAIPGDOAAAAABaM4PLIAAAAFliIQEvJigADijJycnXXXXXXXXXXXXgA==';

let started = false;

// Once per page; never throws, and does nothing where there is no VideoDecoder. Resolves when done (true if a
// picture came out), for tests.
export function warmDecoder({ VideoDecoderImpl = globalThis.VideoDecoder, Chunk = globalThis.EncodedVideoChunk } = {}) {
  if (started || typeof VideoDecoderImpl !== 'function' || typeof Chunk !== 'function') return Promise.resolve(false);
  started = true;
  return new Promise(resolve => {
    let decoder;
    const done = ok => {
      try { if (decoder.state !== 'closed') decoder.close(); } catch {}
      resolve(ok);
    };
    try {
      decoder = new VideoDecoderImpl({ output: frame => { frame.close(); done(true); }, error: () => done(false) });
      decoder.configure({ codec: 'avc1.42c01f', optimizeForLatency: true });
      const data = Uint8Array.from(atob(KEYFRAME), c => c.charCodeAt(0));
      decoder.decode(new Chunk({ type: 'key', timestamp: 0, data }));
      decoder.flush().catch(() => done(false));
    } catch {
      resolve(false);
    }
  });
}
