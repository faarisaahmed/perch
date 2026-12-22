// A TCP proxy that makes what comes back from the server (to the browser, or the Mac) go no faster than `kbps`, after
// `delayMs`: a slow link in front of the Worker relay, which runs over TCP, where host/node/src/netem.mjs can't reach.
// What the client sends goes straight through. kbps 0: no limit, only the delay. `jitterMs`: up to that much more for
// any chunk, at random, order kept (as Wi-Fi or a phone's network delays: a late chunk holds up the ones behind it).
// `spikeMs`: about every `spikeEvery` ms the link holds everything for that long, then goes on: Wi-Fi's delay spikes.
// `dipKbps`: every `dipEvery` ms the link carries only that much for `dipMs`, as a busy Wi-Fi's does.
import { createServer, connect } from 'node:net';

export function startThrottle({ target, kbps = 0, delayMs = 0, jitterMs = 0, spikeMs = 0, spikeEvery = 8000, dipKbps = 0, dipMs = 0, dipEvery = 60000 }) {
  const sockets = new Set(), born = performance.now();
  const rate = now => (dipKbps && now - born >= dipEvery && (now - born) % dipEvery < dipMs ? dipKbps : kbps);
  const server = createServer(client => {
    const upstream = connect(target.port, target.host ?? '127.0.0.1');
    sockets.add(client).add(upstream);
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    client.on('data', d => upstream.write(d));
    // Downstream: one queue for the whole connection, drained at the link's rate, each chunk held back `delayMs`.
    const queue = [];
    let busyUntil = 0, timer = null, held = 0, lastAt = 0, spikeAt = performance.now() + spikeEvery;
    const pump = () => {
      timer = null;
      const now = performance.now();
      while (queue.length && queue[0].at <= now) {
        const c = queue.shift();
        held -= c.data.length;
        client.write(c.data);
      }
      if (queue.length) timer = setTimeout(pump, Math.max(0, queue[0].at - now));
    };
    upstream.on('data', d => {
      const now = performance.now();
      let start = Math.max(now, busyUntil);
      if (spikeMs && now >= spikeAt) { start += spikeMs; spikeAt = now + spikeMs + spikeEvery; }
      const speed = rate(now);
      busyUntil = speed ? start + d.length * 8 / speed : start; // kbit/s = bits per ms
      lastAt = Math.max(lastAt, busyUntil + delayMs + (jitterMs ? jitterMs * Math.random() : 0));
      queue.push({ at: lastAt, data: d });
      held += d.length;
      // Like a real link, the server only learns it's full from TCP: pause reading while a lot is waiting here.
      if (held > 256 * 1024) upstream.pause();
      if (!timer) timer = setTimeout(pump, Math.max(0, queue[0].at - now));
    });
    client.on('drain', () => {});
    const resume = setInterval(() => { if (held < 64 * 1024 && upstream.isPaused()) upstream.resume(); }, 5);
    const end = () => { clearInterval(resume); clearTimeout(timer); client.destroy(); upstream.destroy(); sockets.delete(client); sockets.delete(upstream); };
    client.on('close', end).on('error', end);
    upstream.on('close', end).on('error', end);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port,
    close: () => { for (const s of sockets) s.destroy(); server.close(); },
  })));
}
