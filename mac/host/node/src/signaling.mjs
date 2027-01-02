// The Mac's side of rendezvous: answering viewers' hellos with a WebRTC offer (or a refusal) and taking their
// answers. See docs/PROTOCOL.md, "Rendezvous".
//
// The host topic (key from sigKey) is always listened to; the name topic (key from the Mac name) only while backup
// sign-in is on. Anyone can publish to a public broker, and the name key is guessable, so nothing here is trusted:
// hellos are rate limited, at most a few sign-ins may be in progress, and the real checks happen later, over the
// WebRTC connection itself (src/session.mjs).
import {
  hostTopic, nameTopic, guestTopic, replyTopic, hostEnvelopeKey, nameEnvelopeKey, guestEnvelopeKey,
} from '../../../site/js/shared/rendezvous.js';
import { PROTO, MIN_PEER_PROTO } from '../../../site/js/shared/proto.js';
import { familyWords, reachableFamilies } from '../../../site/js/shared/route.js';

export const HELLOS_PER_MINUTE = 20;
export const MAX_UNAUTHENTICATED = 3;
// The first message of a backup sign-in when it comes with the hello (OPAQUE's KE1 is 96 bytes; base64url and room).
const MAX_OPAQUE_TEXT = 512;
export const MAX_SDP_BYTES = 32 * 1024;
export const MAX_RELAY_TEXT = 8 * 1024;
const ID16_RE = /^[A-Za-z0-9_-]{22}$/;   // 16 random bytes in base64url
const MAX_OFFER_RESENDS = 3;
const FORGET_AFTER_MS = 5 * 60 * 1000;

export class Signaling {
  // hub: { hv, refusal(hello, kind) → null | {reason, retryAfter?}, unauthenticatedCount(kind), createSession(hello, kind) }
  constructor({ rendezvous, hub, log = null, now = () => Date.now() }) {
    this.rv = rendezvous;
    this.hub = hub;
    this.log = log;
    this.now = now;
    this.host = null;      // {topic, key}
    this.name = null;      // {topic, key, macName}
    this.guest = null;     // {topic, key} while a guest link is active
    this.recentByKind = {}; // kind ('host' | 'name') -> times of accepted hellos, for the per-minute limit
    this.lastRateReply = {}; // kind -> when we last answered 'rate'
    this.sids = new Map(); // sid -> {kind, topic, key, session?, offer?, resends, at}
    this.stats = { hellos: 0, offers: 0, refusals: {}, dropped: 0, answers: 0 };
  }

  // (Re)listen on the host topic for this hostId/sigKey (they change after a reset).
  async setHost(hostId, sigKey) {
    const topic = await hostTopic(hostId);
    if (this.host?.topic === topic) return;
    if (this.host) await this.rv.unlisten(this.host.topic);
    const key = await hostEnvelopeKey(sigKey);
    this.host = { topic, key };
    await this.rv.listen(topic, key, (msg, info) => this._receive('host', msg, info));
  }

  // Listen on the name topic while backup sign-in is on (macName), or stop (null).
  async setName(macName) {
    const topic = macName ? await nameTopic(macName) : null;
    if (this.name?.topic === topic) return;
    if (this.name) {
      const old = this.name.topic;
      this.name = null;
      await this.rv.unlisten(old);
    }
    if (!topic) return;
    const key = await nameEnvelopeKey(macName);
    this.name = { topic, key, macName };
    await this.rv.listen(topic, key, (msg, info) => this._receive('name', msg, info));
  }

  // Listen for guests of the active guest link ({id, secret}), or stop (null).
  async setGuest(link) {
    const topic = link ? await guestTopic(link.id) : null;
    if (this.guest?.topic === topic) return;
    if (this.guest) {
      const old = this.guest.topic;
      this.guest = null;
      await this.rv.unlisten(old);
    }
    if (!topic) return;
    const key = await guestEnvelopeKey(link.secret);
    this.guest = { topic, key };
    await this.rv.listen(topic, key, (msg, info) => this._receive('guest', msg, info));
  }

  get listening() {
    return { host: this.host?.topic ?? null, name: this.name?.topic ?? null, ...(this.guest ? { guest: this.guest.topic } : {}) };
  }

  async close() {
    if (this.host) await this.rv.unlisten(this.host.topic).catch(() => {});
    if (this.name) await this.rv.unlisten(this.name.topic).catch(() => {});
    if (this.guest) await this.rv.unlisten(this.guest.topic).catch(() => {});
    this.host = this.name = this.guest = null;
  }

  // --- internals ---

  _drop(why) {
    this.stats.dropped++;
    this.log?.debug(`rendezvous: dropped (${why})`);
  }

  async _receive(kind, msg, { topic }) {
    const where = kind === 'host' ? this.host : kind === 'guest' ? this.guest : this.name;
    if (!where || where.topic !== topic) return;
    this._forget();
    if (msg.t === 'hello') return this._hello(kind, where, msg);
    if (msg.t === 'answer') return this._answer(kind, where, msg);
    if (msg.t === 'cancel') return this._cancel(kind, where, msg);
    if (msg.t === 'renew' || msg.t === 'renew-answer') return this._renew(where, msg);
    // Our own offers and refusals go to reply topics, which we don't listen to; anything else is noise.
  }

  _reply(where, sid, obj) {
    return this.rv.send(replyTopic(where.topic, sid), where.key, { sid, ...obj }).catch(e => {
      this.log?.warn(`rendezvous: could not reply: ${e.message}`);
    });
  }

  _refuse(where, sid, reason, retryAfter) {
    this.stats.refusals[reason] = (this.stats.refusals[reason] ?? 0) + 1;
    this.log?.info(`rendezvous: refused a ${where === this.name ? 'backup' : where === this.guest ? 'guest' : 'host'} hello (${reason})`);
    return this._reply(where, sid, {
      t: 'refuse', reason, ...(retryAfter ? { retryAfter } : {}), pv: PROTO, minPv: MIN_PEER_PROTO, hv: this.hub.hv,
    });
  }

  async _hello(kind, where, msg) {
    const { sid, pv, route } = msg;
    if (typeof sid !== 'string' || !ID16_RE.test(sid)) return this._drop('bad sid');
    if (!Number.isInteger(pv) || pv < 0) return this._drop('bad pv');
    const routes = kind === 'host' ? ['passkey', 'pair'] : kind === 'guest' ? ['guest'] : ['backup'];
    if (!routes.includes(route)) return this._drop(`route ${route} on the ${kind} topic`);
    if (route === 'pair' && (typeof msg.pairId !== 'string' || !ID16_RE.test(msg.pairId))) return this._drop('bad pairId');

    // The same hello again (a viewer retrying, or one copy per broker after a reconnect): resend the offer.
    const known = this.sids.get(sid);
    if (known) {
      if (known.offer && known.session?.state === 'offered' && known.resends < MAX_OFFER_RESENDS && known.topic === where.topic) {
        known.resends++;
        await this._reply(where, sid, known.offer);
      } else this._drop('duplicate hello');
      return;
    }
    const t = this.now();
    // Each topic has its own budget: the name topic only needs the Mac's name, so a stranger flooding it must not use
    // up what the owner's passkey devices (host topic, which needs the rendezvous key) rely on.
    const recent = (this.recentByKind[kind] ??= []).filter(x => t - x < 60000);
    this.recentByKind[kind] = recent;
    if (recent.length >= HELLOS_PER_MINUTE) {
      // Answer at most once a second, so a flood of hellos can't make us flood the brokers in turn.
      if (t - (this.lastRateReply[kind] ?? 0) < 1000) return this._drop('rate');
      this.lastRateReply[kind] = t;
      return this._refuse(where, sid, 'rate', Math.max(1, Math.ceil((recent[0] + 60000 - t) / 1000)));
    }
    recent.push(t);
    this.stats.hellos++;
    const entry = { kind, topic: where.topic, key: where.key, session: null, offer: null, resends: 0, at: t };
    this.sids.set(sid, entry);

    if (pv < MIN_PEER_PROTO) return this._refuse(where, sid, 'version');
    const label = typeof msg.label === 'string' ? msg.label.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64) : '';
    const hello = { sid, pv, route, label: label || 'a browser', pairId: route === 'pair' ? msg.pairId : undefined };
    const no = this.hub.refusal(hello, kind);
    if (no) return this._refuse(where, sid, no.reason, no.retryAfter);
    if (this.hub.unauthenticatedCount(kind) >= MAX_UNAUTHENTICATED) return this._refuse(where, sid, 'busy', 10);

    let session, sdp, iceServers = [], ws = null, early = null;
    try {
      session = this.hub.createSession(hello, kind);
      entry.session = session;
      // Backup sign-in started right here (newer viewers): the password's first message came with the hello and its
      // reply goes back with the offer, so a wrong password is known in a second or two, before any connection is
      // built. It counts against the lockout just as it would over the connection.
      if (route === 'backup' && typeof msg.opaque1 === 'string' && msg.opaque1.length <= MAX_OPAQUE_TEXT) {
        early = session.earlyBackup(msg.opaque1);
        if (early.refuse) {
          session.end('denied', { sendBye: false });
          return this._refuse(where, sid, early.refuse, early.retryAfter);
        }
      }
      // The owner's relay logins, if any (relay.mjs), are fetched while the offer is being made; so is the Worker
      // relay offer (wsrelay.mjs), which a viewer whose network blocks WebRTC answers instead.
      const relay = this.hub.relayIceServers ? Promise.resolve(this.hub.relayIceServers()).catch(() => []) : [];
      // (relay: 1, from a viewer that expects to go by the relay: its side of the relay room is opened now too.)
      const worker = this.hub.relayOffer ? Promise.resolve(this.hub.relayOffer(session, { early: msg.relay === 1 })).catch(e => {
        this.log?.warn(`worker relay offer: ${e.message}`);
        return null;
      }) : null;
      [sdp, iceServers, ws] = await Promise.all([session.offer(), relay, worker]);
    } catch (e) {
      this.log?.error('could not make an offer:', e);
      session?.end('error', { sendBye: false });
      return this._refuse(where, sid, 'busy', 5);
    }
    if (session.state !== 'offered') return; // ended while gathering (paused, timed out...)
    // What the viewer can fall back on, for working out later why a session went the way it did.
    if (this.hub.relay?.active || ws) {
      this.log?.info(`offer ${sid.slice(0, 6)}: ${iceServers.length ? 'with TURN logins' : 'no TURN logins'}${ws ? ', with the Worker relay' : ''}`);
    }
    // caps: what this Mac can do beyond protocol 1 ("quick" = one-tap passkey sign-in, see bind.js).
    entry.offer = { t: 'offer', pv: PROTO, minPv: MIN_PEER_PROTO, hv: this.hub.hv, sdp, ...(this.hub.caps?.length ? { caps: this.hub.caps } : {}),
      ...(iceServers.length ? { iceServers } : {}), ...(ws ? { ws } : {}), ...(early?.res ? { opaque2: early.res } : {}) };
    this.stats.offers++;
    await this._reply(where, sid, entry.offer);
  }

  // The viewer gave up before connecting: with a backup sign-in started at the meeting point, because the password
  // turned out wrong; or after its answer, a direct attempt that heard nothing back (it goes on by the Worker relay as
  // a new sign-in). Ending it now frees its place among the sessions still signing in (MAX_UNAUTHENTICATED), which
  // such an attempt held for the whole 2 minutes the sign-in may take (host.log, December 2026).
  _cancel(kind, where, msg) {
    const entry = typeof msg.sid === 'string' ? this.sids.get(msg.sid) : null;
    const state = entry?.session?.state;
    if (!entry?.session || entry.topic !== where.topic || (state !== 'offered' && state !== 'connecting')) return this._drop('cancel for an unknown session');
    entry.session.cancelled(msg.reason === 'wrong-password' ? 'wrong-password' : 'cancelled');
  }

  async _answer(kind, where, msg) {
    const entry = typeof msg.sid === 'string' ? this.sids.get(msg.sid) : null;
    if (!entry || !entry.session || entry.topic !== where.topic) return this._drop('answer for an unknown session');
    // A viewer answers either the WebRTC offer (sdp) or, on a network that blocks WebRTC, the Worker relay offer (ws).
    const relay = typeof msg.ws === 'string' && !!entry.offer?.ws;
    if (relay) {
      if (msg.ws.length > MAX_RELAY_TEXT) return this._drop('bad relay answer');
    } else if (typeof msg.sdp !== 'string' || msg.sdp.length > MAX_SDP_BYTES || !msg.sdp.startsWith('v=0')) {
      return this._drop('bad answer');
    }
    if (entry.session.state !== 'offered') return this._drop('second answer');
    this.stats.answers++;
    if (msg.fin !== undefined) entry.session.passwordProven(msg.fin);
    if (relay) {
      // Why the viewer went this way (newer viewers say): its network looked blocked (no address from a STUN or TURN
      // server), or it was asked to after a direct connection failed. Plain words only, for the log.
      const w = msg.why && typeof msg.why === 'object' ? msg.why : {};
      const n = (k) => (Number.isInteger(w.cands?.[k]) ? Math.min(99, Math.max(0, w.cands[k])) : '?');
      const reason = w.reason === 'blocked' ? 'its network looked blocked' : w.reason === 'asked' ? 'a direct connection had failed or it was asked to'
        : w.reason === 'silent' ? 'a direct connection was hearing nothing'
        : w.reason === 'unmatched' ? 'its public addresses were all IPv4 or all IPv6, and this Mac can only be reached in the other' : 'no reason given';
      this.log?.info(`answer ${msg.sid.slice(0, 6)}: over the Worker relay (${reason}; viewer addresses: host ${n('host')}, ` +
        `STUN ${n('srflx')}, TURN ${n('relay')})`);
    }
    else if (entry.offer?.ws || this.hub.relay?.active) {
      // The direct answer too, beside the offer's line: what the viewer could be reached at, for a session that then
      // never connects (session.mjs says so).
      // Which families (IPv4, IPv6) the public ones are in, beside this Mac's: an iPhone's answers that held one public address
      // went nowhere, most likely an IPv6 one with the Mac on IPv4 only (shared/route.js). Never the addresses themselves.
      const n = (typ) => (msg.sdp.match(new RegExp(` typ ${typ}\\b`, 'g')) ?? []).length;
      const fams = familyWords(msg.sdp, 'srflx');
      const mine = [...(reachableFamilies(entry.offer?.sdp) ?? [])].sort().map(f => `IPv${f}`).join(' and ') || 'none';
      this.log?.info(`answer ${msg.sid.slice(0, 6)}: direct (viewer addresses: host ${n('host')}, STUN ${n('srflx')}${fams ? ` (${fams})` : ''}, ` +
        `TURN ${n('relay')}; this Mac can be reached by ${mine})`);
    }
    // A newer viewer reports its screen size as soon as it is signed in; only then does the first picture wait for it.
    entry.session.viewSoon = msg.view === 1;
    // Over the relay, a newer viewer takes sound inside the video messages (shared/wsrelay.js VIDEO bit 1).
    entry.session.soundWithVideo = msg.av === 1;
    // And decodes H.264's High profile (WebRTC agrees on that by itself, in the SDP).
    entry.session.relayHigh = !!relay && msg.high === 1;
    // And HEVC, which only the relay can carry to a browser (WebRTC's codecs here are H.264). Only beside High, which a
    // Mac that can't make HEVC sends instead.
    entry.session.relayHevc = entry.session.relayHigh && msg.hevc === 1;
    try {
      if (relay) await entry.session.answerRelay(msg.ws, (keys, text) => this.hub.relayPeer(entry.session, keys, text));
      else await entry.session.answer(msg.sdp);
    } catch (e) {
      this.log?.warn(`answer rejected: ${e.message}`);
      entry.session.end('disconnected', { sendBye: false });
    }
  }

  // A signed-in viewer whose path died asks for a new one, or answers with its side of it. The proof says it is that viewer.
  async _renew(where, msg) {
    const session = typeof msg.sid === 'string' ? this.sids.get(msg.sid)?.session : null;
    const ask = msg.t === 'renew';
    if (!session || session.state !== 'ready' || this.sids.get(msg.sid).topic !== where.topic) {
      // Over meanwhile (away too long, or this app started again): said at once, so the page signs in again without waiting.
      const t = this.now();
      if (!ask || typeof msg.sid !== 'string' || !ID16_RE.test(msg.sid) || t - (this.lastRenewNo ?? 0) < 1000) return this._drop('renewal of an unknown session');
      this.lastRenewNo = t;
      return this._reply(where, msg.sid, { t: 'renew-no' });
    }
    // By the Worker relay (`relay: 1` in the question, `ws` in the answer), or directly.
    const relay = ask ? msg.relay === 1 : typeof msg.ws === 'string';
    const text = ask ? '' : relay ? msg.ws : msg.sdp;
    if (!ask && (typeof text !== 'string' || text.length > (relay ? MAX_RELAY_TEXT : MAX_SDP_BYTES) || !relay && !text.startsWith('v=0'))) return this._drop('bad renewal');
    if (relay !== (session.transport === 'relay')) return this._drop('renewal by the other way');
    if (!await session.renewFits(ask ? 'ask' : 'answer', { n: msg.n, proof: msg.proof, sdp: text })) return this._drop('renewal without a proof that fits');
    try {
      if (ask) await this._reply(where, msg.sid, { t: 'renew-offer', n: msg.n, ...await (relay ? session.renewRelayOffer(msg.n) : session.renewOffer(msg.n)) });
      else if (relay) await session.renewRelayAnswer(msg.n, msg.ws);
      else await session.renewAnswer(msg.n, msg.sdp);
    } catch (e) {
      this.log?.warn(`no new path: ${e.message}`); // (it may ask again; if not, the session ends as any silent one)
    }
  }

  // Sessions that ended, and hellos long gone, needn't be remembered.
  _forget() {
    const t = this.now();
    for (const [sid, e] of this.sids) {
      if (t - e.at > FORGET_AFTER_MS && (!e.session || e.session.state === 'ended')) this.sids.delete(sid);
    }
  }
}
