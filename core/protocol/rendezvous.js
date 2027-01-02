// Rendezvous: how a viewer and a computer find each other through public MQTT brokers before WebRTC takes over.
// Every message is sealed with AES-GCM (the topic is the additional data), published to every connected broker,
// and de-duplicated on arrival, so one broker going down changes nothing. Brokers only ever see ciphertext.
// See docs/PROTOCOL.md, "Rendezvous".
import { MqttClient } from './mqtt.js';
import { utf8, fromUtf8, toB64url, fromB64url, randomBytes } from './bytes.js';
import { sha256, hkdfAesKey, aesGcmEncrypt, aesGcmDecrypt } from './crypto.js';
import { BROKERS, ENVELOPE_MAX_BYTES, ENVELOPE_MAX_SKEW_MS, TOPIC_PREFIX } from './proto.js';

// --- names, topics and keys ---

// The names Perch and the project make up: adjective-animal-number, like amber-otter-4821.
export const MAC_NAME_RE = /^[a-z]{2,12}-[a-z]{2,12}-[0-9]{4}$/;
// A name the owner chose instead (not recommended: it is easier to guess). Letters and digits, single hyphens between
// them, 4 to 40 characters once normalized.
export const CUSTOM_MAC_NAME_RE = /^(?=.{4,40}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function normalizeMacName(s) {
  return String(s ?? '').trim().toLowerCase().replace(/[\s_]+/g, '-');
}

// Could this (normalized) be a computer's name, made up by Perch or the project or chosen by its owner?
export function isMacName(name) {
  return MAC_NAME_RE.test(name) || CUSTOM_MAC_NAME_RE.test(name);
}

const shortHash = async (label, bytes) => toB64url(await sha256(utf8(label), bytes)).slice(0, 22);

export async function hostTopic(hostId) {
  return `${TOPIC_PREFIX}h/${await shortHash('perch topic v1', hostId)}`;
}

export async function nameTopic(macName) {
  return `${TOPIC_PREFIX}n/${await shortHash('perch name v1', utf8(normalizeMacName(macName)))}`;
}

// A guest link has a meeting point of its own, made from the link's random id and secret alone: a guest learns
// nothing about the computer's usual address or key.
export async function guestTopic(guestId) {
  return `${TOPIC_PREFIX}g/${await shortHash('perch guest v1', guestId)}`;
}
export const guestEnvelopeKey = guestSecret => hkdfAesKey(guestSecret, 'perch env v1', 'guest');

export const replyTopic = (topic, sid) => `${topic}/${sid}`;

export const hostEnvelopeKey = sigKey => hkdfAesKey(sigKey, 'perch env v1', 'host');
export const nameEnvelopeKey = macName => hkdfAesKey(utf8(normalizeMacName(macName)), 'perch env v1', 'name');

// --- envelopes ---

export async function seal(key, topic, obj, now = Date.now()) {
  const iv = randomBytes(12);
  const ct = await aesGcmEncrypt(key, iv, utf8(JSON.stringify({ ...obj, ts: now })), utf8(topic));
  return JSON.stringify({ v: 1, i: toB64url(iv), c: toB64url(ct) });
}

// Resolves to {id, msg} or null for anything that isn't a fresh, authentic envelope for this topic.
export async function open(key, topic, payload, now = Date.now()) {
  if (payload.length > ENVELOPE_MAX_BYTES) return null;
  let env;
  try { env = JSON.parse(typeof payload === 'string' ? payload : fromUtf8(payload)); } catch { return null; }
  if (!env || env.v !== 1 || typeof env.i !== 'string' || typeof env.c !== 'string') return null;
  let iv, ct;
  try { iv = fromB64url(env.i); ct = fromB64url(env.c); } catch { return null; }
  if (iv.length !== 12) return null;
  const pt = await aesGcmDecrypt(key, iv, ct, utf8(topic));
  if (!pt) return null;
  let msg;
  try { msg = JSON.parse(fromUtf8(pt)); } catch { return null; }
  if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return null;
  if (typeof msg.ts !== 'number' || Math.abs(now - msg.ts) > ENVELOPE_MAX_SKEW_MS) return null;
  return { id: env.i, msg };
}

// A broker that wants a (public) login carries it in its URL, like wss://public:public@public.cloud.shiftr.io. The
// login goes in MQTT's CONNECT; the WebSocket gets the plain URL (browsers don't send URL credentials).
export function brokerLogin(url) {
  let u;
  try { u = new URL(url); } catch { return [url, {}]; }
  if (!u.username && !u.password) return [url, {}];
  const login = { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) };
  u.username = '';
  u.password = '';
  return [u.href, login];
}

const WAKE_CHECK_MS = 5000;
const WAKE_GAP_MS = 20000;
const EAGER_RETRY_MS = 1000; // (every 400 ms, Chrome held new connections back after a dozen refused ones, for seconds)

// --- the multi-broker client ---

export class Rendezvous {
  constructor({ brokers = BROKERS, WebSocketImpl = globalThis.WebSocket, log = () => {}, now = () => Date.now() } = {}) {
    this.brokers = brokers;
    this.WS = WebSocketImpl;
    this.log = log;
    this.now = now;
    this.clients = new Map(); // url -> {client, retry, timer}
    this.subs = new Map();    // topic -> {key, handler}
    this.seen = new Map();    // envelope id -> expiry
    this.late = [];           // {topic, env, until, took}: sent, and still to go to brokers that connect (send lateMs)
    this.closed = false;
    this.waiters = new Set();    // start() called again before any broker was connected
    this.onstatus = () => {};
  }

  get connectedCount() {
    let n = 0;
    for (const c of this.clients.values()) if (c.client?.connected) n++;
    return n;
  }


  status() {
    return this.brokers.map(url => ({ url: brokerLogin(url)[0], connected: !!this.clients.get(url)?.client?.connected }));
  }

  // Resolves once at least one broker is connected; keeps (re)connecting to the rest in the background. Started
  // already (connections made ahead of a sign-in, ui/warm.js): resolves as soon as one is connected.
  // Fails once every broker has failed, but not within `patienceMs`: a phone's network may only be coming up (just woken, out of a
  // lift), and every connection is refused at once until it has. They are tried again sooner for that long.
  start(timeoutMs = 10000, { patienceMs = 0 } = {}) {
    if (this.started) {
      if (this.connectedCount) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { this.waiters.delete(done); reject(new Error('could not reach any rendezvous server')); }, timeoutMs);
        const done = () => { clearTimeout(timer); resolve(); };
        this.waiters.add(done);
      });
    }
    this.started = true;
    this.eagerUntil = this.now() + patienceMs;
    this._watchForSleep();
    return new Promise((resolve, reject) => {
      let failures = 0;
      const timer = setTimeout(() => { this.waiters.delete(done); reject(new Error('could not reach any rendezvous server')); }, timeoutMs);
      const done = () => { clearTimeout(timer); resolve(); };
      this.waiters.add(done);
      for (const url of this.brokers) {
        this.clients.set(url, { client: null, retry: 0, timer: null });
        this._dial(url, () => {
          if (++failures !== this.brokers.length) return;
          const giveUp = () => {
            if (this.connectedCount) return;
            clearTimeout(timer);
            this.waiters.delete(done);
            reject(new Error('could not reach any rendezvous server'));
          };
          const left = this.eagerUntil - this.now();
          if (left > 0) setTimeout(giveUp, left); else giveUp();
        });
      }
    });
  }

  async listen(topic, key, handler) {
    this.subs.set(topic, { key, handler });
    await Promise.allSettled([...this.clients.values()]
      .filter(c => c.client?.connected)
      .map(async c => c.client.subscribe(topic))); // (async: one that is just closing doesn't keep it from the others)
  }

  async unlisten(topic) {
    if (!this.subs.delete(topic)) return;
    await Promise.allSettled([...this.clients.values()]
      .filter(c => c.client?.connected)
      .map(c => c.client.unsubscribe(topic)));
  }

  // Publishes one sealed message to every connected broker. Resolves to how many took it. `lateMs`: a broker that
  // connects within that long gets it too, once its subscriptions are in (the same envelope: whoever already has it
  // ignores it). So a hello need not wait for the slow brokers, nor for one that never answers (test.mosquitto.org
  // didn't, all of December 2026, and every sign-in waited two and a half seconds for it).
  async send(topic, key, obj, { lateMs = 0 } = {}) {
    const env = await seal(key, topic, obj, this.now());
    let n = 0;
    const took = new Set();
    for (const [url, c] of this.clients) {
      if (!c.client?.connected) continue;
      try { c.client.publish(topic, env); n++; took.add(url); } catch {}
    }
    if (lateMs > 0) {
      const now = this.now();
      this.late = this.late.filter(l => l.until > now);
      this.late.push({ topic, env, until: now + lateMs, took });
    }
    if (n === 0) throw new Error('no rendezvous server is connected');
    return n;
  }

  // The same said again, as no answer came. A broker that hasn't said a word since `since` (it was asked to listen then, and
  // answers that) is a dead connection that nobody has noticed yet, as after a phone went from Wi-Fi to mobile data: a new
  // one is made to it. A new envelope, as the other side takes each only once.
  async sendAgain(topic, key, obj, { since, lateMs = 0 }) {
    for (const [url, slot] of this.clients) {
      if (slot.client?.connected && slot.client.lastHeard < since) {
        this.log(`rendezvous: nothing from ${url}; connecting to it anew`);
        this._redial(url, slot);
      }
    }
    this.forgetLate(topic);
    return this.send(topic, key, obj, { lateMs });
  }

  // Stops giving late brokers what was sent on `topic` (the answer came).
  forgetLate(topic) { this.late = this.late.filter(l => l.topic !== topic); }

  // After the computer has slept (or changed network) the broker connections are dead, but nothing says so until a
  // ping goes unanswered half a minute later. A timer that fires much later than it should means we were asleep:
  // reconnect everything at once, so a computer that has just woken up can be reached within a couple of seconds.
  _watchForSleep() {
    clearInterval(this.sleepTimer);
    let last = this.now();
    this.sleepTimer = setInterval(() => {
      const t = this.now();
      if (t - last > WAKE_GAP_MS) {
        this.log(`rendezvous: the clock jumped ${Math.round((t - last) / 1000)} s (sleep?); reconnecting`);
        this.reconnectAll();
      }
      last = t;
    }, WAKE_CHECK_MS);
    this.sleepTimer.unref?.();
  }

  // A broker added or taken away while running (the owner's own relay, shared/wsrelay.js). Topics already
  // listened to are subscribed on it as soon as it connects.
  addBroker(url) {
    if (this.closed || this.brokers.includes(url)) return;
    this.brokers = [...this.brokers, url];
    if (!this.started) return; // start() dials every broker in the list
    this.clients.set(url, { client: null, retry: 0, timer: null });
    this._dial(url);
    this.onstatus(this.status());
  }

  removeBroker(url) {
    this.brokers = this.brokers.filter(u => u !== url);
    const slot = this.clients.get(url);
    if (!slot) return;
    clearTimeout(slot.timer);
    if (slot.client) { slot.client.onclose = () => {}; slot.client.close(); }
    this.clients.delete(url);
    this.onstatus(this.status());
  }

  reconnectAll() {
    if (this.closed) return;
    for (const [url, slot] of this.clients) this._redial(url, slot);
    this.onstatus(this.status());
  }

  close() {
    this.closed = true;
    clearInterval(this.sleepTimer);
    for (const c of this.clients.values()) {
      clearTimeout(c.timer);
      if (c.client) c.client.onclose = () => {};
      c.client?.close();
    }
    this.clients.clear();
    this.subs.clear();
  }

  // --- internals ---

  _redial(url, slot) {
    clearTimeout(slot.timer);
    slot.retry = 0;
    if (slot.client) {
      slot.client.onclose = () => {};
      slot.client.close();
    }
    this._dial(url);
  }

  _dial(url, onFirstFail) {
    if (this.closed) return;
    const slot = this.clients.get(url);
    if (!slot) return;
    const [plainUrl, login] = brokerLogin(url);
    const client = new MqttClient(plainUrl, { WebSocketImpl: this.WS, ...login });
    slot.client = client;
    client.onmessage = (topic, payload) => this._receive(url, topic, payload);
    // Another was dialled in its place meanwhile (_redial), or the broker was taken away: this one counts for nothing. (Its failure,
    // seconds later, dialled once more over a connection that was fine, which then stayed open for good.)
    const stale = () => this.clients.get(url)?.client !== client;
    client.onclose = (reason) => {
      if (stale()) return;
      this.log(`rendezvous: lost ${url} (${reason})`);
      this.onstatus(this.status());
      this._retry(url);
    };
    client.connect().then(async () => {
      if (stale()) return client.close();
      slot.retry = 0;
      this.log(`rendezvous: connected to ${url}`);
      const listening = Promise.allSettled([...this.subs.keys()].map(async t => client.subscribe(t)));
      const now = this.now(); // (What is late goes right behind: a broker takes what one connection says in order.)
      for (const l of this.late) {
        if (l.until <= now || l.took.has(url) || !client.connected) continue;
        try { client.publish(l.topic, l.env); l.took.add(url); } catch {}
      }
      await listening;
      if (stale()) return;
      this.onstatus(this.status());
      for (const w of [...this.waiters]) { this.waiters.delete(w); w(); }
    }, (err) => {
      if (stale()) return;
      this.log(`rendezvous: ${err.message}`);
      onFirstFail?.();
      this._retry(url);
    });
  }

  _retry(url) {
    const slot = this.clients.get(url);
    if (this.closed || !slot) return;
    clearTimeout(slot.timer);
    const eager = this.now() < this.eagerUntil && !this.connectedCount;
    const delay = eager ? EAGER_RETRY_MS : Math.min(30000, 1000 * 2 ** slot.retry++) * (0.75 + Math.random() / 2);
    slot.timer = setTimeout(() => this._dial(url), delay);
    slot.timer.unref?.();
  }

  async _receive(url, topic, payload) {
    const sub = this.subs.get(topic);
    if (!sub) return;
    const now = this.now();
    const opened = await open(sub.key, topic, payload, now);
    if (!opened || this.seen.has(opened.id)) return;
    this.seen.set(opened.id, now + 2 * ENVELOPE_MAX_SKEW_MS);
    if (this.seen.size > 2000) for (const [id, exp] of this.seen) if (exp < now) this.seen.delete(id);
    try { await sub.handler(opened.msg, { topic, broker: url }); } catch (e) { this.log(`rendezvous handler: ${e.message}`); }
  }
}
