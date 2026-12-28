// A pretend network between this Mac and the viewer, for tests only (PERCH_TEST=1 with PERCH_TEST_NETEM): what the
// Mac sends goes through a link of a given speed, delay, jitter and loss before it reaches the socket, so bitrate
// control can be tried against a slow link, jittery Wi-Fi or a lossy one on a single Mac (tests/e2e/latency.bench.mjs).
//
// The spec is comma-separated key=value pairs, all optional:
//   rate=3000    the link's speed in kbit/s (0: unlimited). Packets wait their turn behind each other, as on a real
//                link, and the wait shows up as growing delay, which is what bandwidth estimators listen for.
//   queue=250    how many milliseconds of packets the link's buffer holds before it drops new ones (a router's buffer).
//   delay=20     one-way delay in ms, added to every packet.
//   jitter=15    up to this many ms more for any packet, at random. Order is kept (like Wi-Fi, which delays in
//                bursts rather than reordering): a late packet holds up the ones behind it.
//   loss=0.01    the share of packets lost at random (0..1).
//   wander=0     every so often (about every `wanderEvery` ms) all packets take up to this many ms longer, until the next
//                time: a phone network, whose delay comes and goes whatever is sent.
//   wanderEvery=2000
//   stall=0      every so often (about every `stallEvery` ms) the link stops for up to this many ms, then delivers
//                everything at once: what a phone's Wi-Fi does when it naps between beacons.
//   stallEvery=400
//   blink=0      once, `blinkAt` ms after the first packet, the link loses everything for this many ms (then every
//                `blinkEvery` ms again, if that is set): Wi-Fi dropping for a moment, to see how the picture recovers.
//   blinkAt=10000
//   blinkEvery=0
//   dip=0        for `dipFor` ms, every `dipEvery` ms from `dipAt` ms after the first packet on, the link carries only this many kbit/s: a phone
//                network whose cell got busy. Give `queue` too: such a network holds a second or more, it doesn't drop.
//   dipFor=4000
//   dipEvery=15000
//   dipAt=15000
//   blinkLoss=1  the share of packets lost during a blink (0..1): 0.2 every few seconds is Wi-Fi's bursts of loss.
//   back=0.02    the share of packets from the viewer lost at random (keys, clicks, what it reports), and
//   backDelay=20 their one-way delay in ms. (All the rest is for what goes to the viewer.)
export function parseNetem(spec) {
  if (!spec) return null;
  const o = { rate: 0, queue: 250, delay: 0, jitter: 0, loss: 0, wander: 0, wanderEvery: 2000, stall: 0, stallEvery: 400, blink: 0, blinkAt: 10000, blinkEvery: 0, blinkLoss: 1, dip: 0, dipFor: 4000, dipEvery: 15000, dipAt: 15000, back: 0, backDelay: 0 };
  for (const part of String(spec).split(',')) {
    const [k, v] = part.split('=').map(s => s.trim());
    if (!k) continue;
    if (!Object.hasOwn(o, k) || !Number.isFinite(Number(v)) || Number(v) < 0) throw new Error(`PERCH_TEST_NETEM: bad ${part}`);
    o[k] = Number(v);
  }
  return Object.freeze(o);
}

// Wraps `send(data)` (one datagram) in the pretend link. `random` and `now` are for tests.
export function netemSend(send, o, { random = Math.random, now = () => performance.now() } = {}) {
  let free = 0;          // when the link has finished sending what it already has (ms)
  let lastArrival = 0;   // arrivals keep their order
  let stallUntil = 0, nextStall = now() + o.stallEvery * random();
  let extra = 0, nextWander = now();
  const stats = { sent: 0, dropped: 0, lost: 0, blinked: 0 };
  let first = null;
  const blinking = t => {
    if (!o.blink) return false;
    first ??= t;
    const since = t - first - o.blinkAt;
    if (since < 0) return false;
    return (o.blinkEvery > 0 ? since % o.blinkEvery : since) < o.blink;
  };
  const rateAt = t => {
    if (!o.dip) return o.rate;
    first ??= t;
    const since = t - first - o.dipAt;
    return since >= 0 && since % o.dipEvery < o.dipFor ? o.dip : o.rate;
  };
  // One timer for the packet at the front, not one each: timers of different lengths fire out of turn within a few ms,
  // and a third of the packets on a jittery link overtook each other, which the browser takes for loss (December 2026).
  const waiting = [];
  const deliver = () => {
    const t = now();
    while (waiting.length && waiting[0].arrive <= t + 0.5) {
      const { data } = waiting.shift();
      try { send(data)?.catch?.(() => {}); } catch {}
    }
    if (waiting.length) setTimeout(deliver, Math.max(1, waiting[0].arrive - now()));
  };
  const wrapped = data => {
    const t = now();
    stats.sent++;
    if (blinking(t) && (o.blinkLoss >= 1 || random() < o.blinkLoss)) { stats.blinked++; return Promise.resolve(); }
    if (o.loss && random() < o.loss) { stats.lost++; return Promise.resolve(); }
    let leave = t;
    const rate = rateAt(Math.max(free, t));
    if (rate > 0) {
      const start = Math.max(free, t);
      if (start - t > o.queue) { stats.dropped++; return Promise.resolve(); }
      free = start + data.length * 8 / rate; // kbit/s = bits per ms
      leave = free;
    }
    if (o.stall && t >= nextStall) {
      stallUntil = t + o.stall * random();
      nextStall = t + o.stallEvery * (0.5 + random());
    }
    if (o.wander && t >= nextWander) {
      extra = random() < 0.4 ? 0 : o.wander * random();
      nextWander = t + o.wanderEvery * (0.5 + random());
    }
    let arrive = Math.max(leave, stallUntil) + o.delay + extra + (o.jitter ? o.jitter * random() : 0);
    arrive = Math.max(arrive, lastArrival);
    lastArrival = arrive;
    const wait = arrive - t;
    if (wait < 0.5 && !waiting.length) return send(data);
    waiting.push({ arrive, data });
    if (waiting.length === 1) setTimeout(deliver, wait);
    return Promise.resolve();
  };
  wrapped.stats = stats;
  return wrapped;
}
