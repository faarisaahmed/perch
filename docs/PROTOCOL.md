# Perch protocol

This is the contract between the three parts of Perch:

- **the website** (`mac/site/`, served from `https://just-rice.github.io/perch/`): the viewer;
- **the Mac app** (`mac/host/app/`, Swift): screen and sound capture, video encoding, input, menu bar, login item;
- **the Mac host** (`mac/host/node/`, Node.js, a child process of the app): rendezvous, WebRTC, sign-in, Setup page.

Protocol version: **1** (`PROTO` in `core/protocol/proto.js`). Shared code for both website and host lives in
`core/protocol/` (shared with Roost, and copied into `mac/site/js/shared/` by `core/sync.mjs`) and must stay plain ES
modules that run in browsers and in Node 22+.

## Identities and secrets (per Mac)

| Name | Size | Where it lives | Purpose |
|---|---|---|---|
| `hostId` | 16 random bytes | `config.json` | Which Mac. Hashed into the rendezvous topic. |
| `sigKey` | 32 random bytes | secrets | Seals rendezvous messages for passkey sign-ins and pairing. |
| `macName` | e.g. `amber-otter-4821` | `config.json` | Human name; the username for backup sign-in. Made up by Perch (`MAC_NAME_RE`), or chosen by the owner in Setup (`CUSTOM_MAC_NAME_RE`: 4–40 letters, digits and single hyphens; not recommended). |
| TOTP secret | 20 random bytes | secrets | Authenticator app codes (RFC 6238, SHA-1, 6 digits, 30 s). |
| OPAQUE server setup | library string | secrets | Backup sign-in server key. |
| OPAQUE registration record | library string | `config.json` | Backup password verifier (not the password). |
| Devices | per passkey | `config.json` | credential id, COSE public key, counter, transports, label, dates. |

`config.json` lives in `$PERCH_HOME` (default `~/Library/Application Support/Perch/`, mode 0600). Secrets live in the
login Keychain (generic password, service `io.github.just-rice.perch`, account `secrets`, a JSON object
`{sigKey, totpSecret, opaqueServerSetup}` with byte values in base64url) — or in `$PERCH_HOME/secrets.json` when
`PERCH_SECRETS=file` (tests).

Each Mac also has a fixed DTLS certificate (`secrets.dtls`, made once, replaced only by Start over); every WebRTC
connection uses it. Its **pin** is the first 16 bytes of its SHA-256 fingerprint.

Every passkey made for a Mac has **user handle = `hostId ‖ sigKey ‖ pin`** (64 bytes, WebAuthn's maximum; passkeys
made by Perch 0.1 have the 48-byte `hostId ‖ sigKey`, which is still accepted). A synced passkey therefore carries
everything a new device needs to find its Mac, and to recognise it: the viewer ignores any offer whose certificate
doesn't match the pin, so someone else holding `sigKey` (an old pairing link, a removed device) can't pose as the Mac.

## Rendezvous

Viewer and Mac meet through every broker in `BROKERS` (public MQTT 3.1.1 over secure WebSocket, QoS 0) at once.

Topics (`core/protocol/rendezvous.js`):

- host topic `perch/v1/h/<b64url(SHA-256("perch topic v1" ‖ hostId))[0..22]>` — passkey sign-ins and pairing;
- name topic `perch/v1/n/<b64url(SHA-256("perch name v1" ‖ utf8(normalized macName)))[0..22]>` — backup sign-in,
  subscribed only while backup sign-in is on;
- reply topic `<topic>/<sid>` — the viewer subscribes to it before saying hello; the Mac answers there.

Envelope: every MQTT payload is `{"v":1,"i":<b64url 12-byte IV>,"c":<b64url AES-GCM ciphertext>}` where the AAD is the
UTF-8 topic and the plaintext is a JSON message with `ts` (sender's clock, ms). Receivers drop envelopes over 64 KB,
with `|now − ts| > 5 min`, that fail to decrypt, or whose IV was already seen. Keys: host topic and its reply topics
use `HKDF(sigKey, salt "perch env v1", info "host")`; name topic and its reply topics use
`HKDF(utf8(normalized macName), "perch env v1", "name")`. (The name key only hides traffic from casual observers;
security never depends on it — see Binding.)

Messages (all carry `sid`, a random 16-byte base64url session id chosen by the viewer):

1. viewer → topic: `{t:"hello", sid, pv, route, label, pairId?, opaque1?}` — `pv` = viewer's `PROTO`; `route` is
   `"passkey"`, `"backup"` or `"pair"`; `label` is a short device description such as `"Safari on iPhone"`.
   `opaque1` (backup only, from 0.3.5's website on): OPAQUE's first login message, so the password is checked here
   rather than after connecting. The Mac counts it against the backup lockout at once, as it would `opaque1` over
   the connection, and puts its reply in the offer as `opaque2`; the viewer checks the password from that reply and,
   if it is wrong, sends `{t:"cancel", sid, reason:"wrong-password"}` instead of an answer (the Mac logs the failure
   and frees the session's place). A right one connects and gives only `opaque3` (bound to the connection). Its answer
   carries `fin`, OPAQUE's last login message, and the Mac takes the count back then: a connection that never comes about is
   no wrong password. (Nobody is signed in by it: that takes `opaque3`'s proof.)
2. Mac → reply topic: `{t:"offer", sid, pv, minPv, hv, sdp, iceServers?, ws?, opaque2?}` — `hv` is the app version; `sdp` the
   complete offer (ICE gathering finished, no trickle); `iceServers` the owner's relay logins, if a relay is set up
   (see Relay). Or `{t:"refuse", sid, reason, retryAfter?, pv, minPv, hv}` where reason is
   `version | busy | paused | locked-out | backup-off | not-set-up | rate`.
3. viewer → topic: `{t:"answer", sid, sdp, view?, fin?}` — the answer, sent when ICE gathering finishes, 50 ms after the
   first STUN (or, on the relay, TURN) address, or after 3 s. `view: 1`: this viewer sends `{t:"view", edge}` as soon
   as it is signed in, so the first picture waits for it (up to 400 ms); an older viewer's starts at once.
   The message that completes the sign-in may carry it already, as `view: {edge?, kbps?, pointer?, focus?, quality?}`: the size and the
   link as last time, whether the pointer should be in the picture, and the quality chosen there (then `ready` says that quality).

The viewer refuses a Mac whose `pv < MIN_PEER_PROTO` ("Update Perch on your Mac"); the Mac refuses a viewer whose
`pv < minPv` ("version"), and the page then tells the user to reload. The Mac rate-limits hellos (20 a minute) and
keeps at most 3 unauthenticated sessions, each per topic (see Limits); each must answer within 15 s and finish
signing in within `AUTH_TIMEOUT_MS` (2 minutes).

Brokers that want a (public) login carry it in their URL (`wss://public:public@public.cloud.shiftr.io/`); the login
goes in MQTT's CONNECT and the WebSocket uses the plain URL. That broker listens on port 443, so viewers on networks
that only allow ordinary web traffic can still reach the Mac.

## Relay

TURN logins come only from the owner's own Cloudflare TURN key, set in Setup (there is no shared relay: everyone
brings their own, or uses their own Worker relay, below). Logins are handed out while at least half their life
remains, and refreshed in the background after a quarter.

With the owner's own key (Turn Token ID and API token, kept with the secrets), the Mac obtains short-lived (24 h) TURN
logins from
`POST https://rtc.live.cloudflare.com/v1/turn/keys/<id>/credentials/generate-ice-servers` (cached until 12 h remain)
and puts the TURN entries in the offer's `iceServers`. Both sides pass relay settings through
`core/protocol/relay.js` `cleanIceServers` (stun/turn/turns URLs only, no port 53, TURN entries need a login). The
viewer adds them to its own STUN servers, so on a network that blocks direct connections its browser reaches the Mac
through `turns:turn.cloudflare.com:443`. The Mac itself does not use the relay. If Cloudflare can't be reached the
offer simply has no relay. The logins travel inside the sealed envelope; anyone able to open it (a holder of the
rendezvous key, or of the Mac's name on the backup route) could use them until they expire, which would only cost the
owner relay traffic.

## Worker relay

Optional, per Mac, and needing no payment details: the owner's own Cloudflare Worker (`core/relay/`, deployed with
`wrangler deploy`; Durable Objects on the Workers free plan). When WebRTC can't get through, the two ends talk over
WebSockets to it instead, and it passes bytes between them. Shared code: `core/protocol/wsrelay.js`; Mac side
`mac/host/node/src/wsrelay.mjs`; viewer side `mac/site/js/ui/connection.js` and `mac/site/js/ui/relaymedia.js`.

**Setting it up.** Setup saves the Worker's address (`https://<name>.workers.dev` only: the website's CSP allows
`wss://*.workers.dev` and nothing else). The Mac reads `GET /v1/info` (`{perch: "relay", v: 1, claimed}`); if the
relay is unclaimed it claims it with `POST /v1/claim {secret}` (32 random bytes, hex), and the first claim wins (or
the Worker's `RELAY_SECRET`, if its owner set one). It then proves it holds the secret with
`GET /v1/check?auth=HMAC-SHA256(secret, "perch relay check v1")` and keeps `{url, secret}` with the secrets.

**Offer and answer.** With a relay set up, every offer also carries `ws`, the relay offer text:
`{"v":1, sid, url, room, eph, cert?, sig?}` — `room` 16 random bytes (base64url), `eph` the Mac's fresh ECDH P-256 key
(65-byte uncompressed point), `cert` the Mac's DTLS certificate (DER) and `sig` its ECDSA P-256 signature (IEEE P1363)
over `SHA-256("perch ws offer v1" ‖ sid ‖ "\n" ‖ url ‖ "\n" ‖ room ‖ eph)`. A viewer with the Mac's pin requires
`cert` and `sig`, the first 16 bytes of `SHA-256(cert)` = pin, and a valid signature; without a pin (backup sign-in)
the binding protects it, as below. A viewer that uses the relay answers `{t:"answer", sid, ws}` instead of `sdp`, with
`ws` = `{"v":1, sid, eph}` (its own fresh key). `high: 1` beside it: this browser decodes H.264's High profile, in hardware
if it does Baseline there. `hevc: 1` beside that: and HEVC (Main, 8-bit) in hardware.

The viewer uses the relay when the Mac offers one and its browser has WebCodecs `VideoDecoder`, and either its answer
has no `srflx` or `relay` candidate although STUN servers were asked (UDP is blocked: WebRTC can't work), or a WebRTC
attempt failed before `hi` (it then connects again, over the relay). While a WebRTC attempt has heard nothing
yet, the viewer may make that second connection ready beside it, with a `sid` of its own, as far as `hi`; the one it does
not go on with ends with a `cancel` or `bye`. On the relay the viewer leaves out the `quick`
and `mic` caps: one-tap sign-in is tied to a WebRTC certificate, and there is no microphone line.

**Keys.** `shared = ECDH(eph_mac, eph_viewer)`; `salt = SHA-256("perch ws salt v1" ‖ SHA-256(offerText) ‖
SHA-256(answerText))`; two AES-256-GCM keys `HKDF-SHA256(shared, salt, "perch ws mac to viewer v1" | "perch ws viewer
to mac v1")`. **Binding**: `offerSdp` and `answerSdp` in the binding (see Binding) are the relay offer and answer texts,
exactly as sent and received, so a party that swapped either key makes every sign-in proof fail.

**Rooms.** The Mac opens `wss://…/v1/room/<room>?role=mac&auth=HMAC-SHA256(secret, "perch relay room v1" ‖ room)`
once the answer arrives; the viewer opens `…?role=viewer` once it has sent it. A room holds one of each; each gets the
text `peer` when the other is there (within 30 s, or both are closed), and only then are the channels open. Binary
messages go across unchanged; `ping` is answered `pong`; either side leaving closes the other.
While nobody is connected, the Mac opens a few rooms as a viewer would, times `ping`s in them and leaves; its next
offers name the nearest. Each name is still random, kept only in memory and offered once.

**Messages.** Every binary message is `[u64 BE counter][AES-GCM(key, iv = 0⁴ ‖ counter, aad "perch ws v1",
u8 flags ‖ u8 type ‖ payload)]`. Counters start at 0 in each direction and must go up by exactly one (anything else
ends the connection). Payloads over 256 KB are split; flag bit 0 means more pieces follow. Types: `1` control, `2`
input, `3` pointer (UTF-8 JSON, exactly as on the WebRTC data channels of those names); `16` video: `u8 flags` (bit 0
keyframe) · `u64 BE pts µs` · the H.264 Annex-B access unit; `17` audio: `u8 count` · count × (`u64 BE pts µs` ·
`u16 BE length` · one Opus packet), up to three packets per message.

**Rendezvous through the relay.** The relay is also a broker: `wss://…/v1/mqtt` speaks the MQTT subset Perch's
client uses (CONNECT, QoS 0 PUBLISH and SUBSCRIBE, UNSUBSCRIBE, PINGREQ, DISCONNECT), for exact topics under
`perch/v1/` only (no wildcards; at most 8 per connection; a publish is at most 70 KB and limited to a burst of 60 and
2 a second per connection). Everything published there is the same sealed envelope as on the public brokers. The Mac
adds it to its brokers while a relay is set up, and names the relay to signed-in viewers in `ready` (`relay`, its
https address), which remember it with the Mac (`perch.macs.v1`, `relay`) and add its broker the next time.

**The website from the relay.** The relay Worker also serves `mac/site/` (Workers static assets) from its own address. A
page whose origin is a `workers.dev` relay (`GET /v1/info` answers `{perch: "relay"}`) puts that relay's broker first,
so it can find the Mac even on a first visit where only `*.workers.dev` gets through. Passkeys belong to that address,
so it is one of the Mac's sites (Setup, "Sites that can sign in"), and devices pair there once.

**Media.** There are no receiver reports: the Mac drops video frames while more than about half a second of the
target bitrate is waiting in its WebSocket (asking for a keyframe, since what follows can't be decoded), and feeds the
share of dropped frames to the same bitrate controller as WebRTC's loss. The viewer decodes with WebCodecs
(`VideoDecoder`, codec from the SPS; `AudioDecoder` for Opus when the browser has it) onto a canvas and an
AudioContext, and hands the viewer an ordinary MediaStream from `canvas.captureStream()` and a
`MediaStreamAudioDestinationNode`. A viewer that falls behind skips to the next keyframe (`{t:"keyframe"}`).

## WebRTC

The Mac is the offerer. Its offer has:

- a video transceiver, `sendonly`, **H.264 only**, three codecs in this order: Constrained High
  (`profile-level-id=640c1f`), the same as High (`64001f`, which Chrome lists), and Constrained Baseline (`42e01f`),
  each `packetization-mode=1;level-asymmetry-allowed=1` with nack, nack pli and goog-remb. The Mac encodes whichever
  the viewer agreed to; one picture goes to every viewer, so High only while all of them agreed to it (a guest
  without it switches everyone to Baseline). Over the Worker relay there is no SDP: the viewer's answer
  says `high: 1`, or it gets Baseline; with `hevc: 1` too it gets HEVC, also as Annex B with its parameter sets before
  every keyframe, while every viewer takes it (a host that can't make it sends High, and the page reads the codec from the
  picture itself). A browser that then can't decode it says `{t:"no-hevc"}` and gets H.264.
- an audio transceiver, `sendrecv`, Opus 48 kHz stereo (`minptime=10;useinbandfec=1`): the Mac's sound out, and
  the viewer's microphone back when they turn it on (see `mic` below);
- three data channels it creates, all JSON text: `control` (ordered, reliable), `input` (ordered, reliable: buttons,
  keys, scrolling, text) and `pointer` (unordered, `maxRetransmits: 0`: pointer moves only, so a lost or late move
  never holds up anything and is simply superseded by the next one).

ICE servers: `ICE_SERVERS` (public STUN), passed explicitly (werift otherwise falls back to Google's STUN server even
when given none). No TURN relay in version 1. No media is sent, and no input is accepted, until the session is
signed in.

Video: the Mac encodes Constrained Baseline H.264 with VideoToolbox's low-latency rate control (it meets the target
bitrate by dropping frames rather than overshooting), from video-range NV12 (`420v`). The low-latency encoder never
makes keyframes on its own, so the Mac makes one when the session starts, on every PLI from the browser and on
`{t:"keyframe"}`. ScreenCaptureKit sends nothing while the screen is still, so the Mac re-encodes the last frame about
once a second when no new one arrived. werift has no H.264 packetizer; the host has its own (RFC 6184 single NAL,
STAP-A, FU-A at 1200-byte payloads). RTCP sender reports are werift's. Packets a NACK
names are sent again by the Mac itself: each at most once a round trip, within a share of the bitrate.

Picture size and bitrate (`mac/host/node/src/media.mjs`). The bitrate target follows the browser's receiver reports
(loss) and its bandwidth estimate (REMB); a low estimate is ignored while little is being sent (a still screen),
because the estimate can't exceed about 1.5 times what the browser receives. The picture's longest edge is the
smallest of: the preset's `maxEdge`, the viewer's screen (`view`), and what the link carries at full frame rate
(`EDGE_LADDER` / `EDGE_NEEDS_KBPS`: step down after two low readings, up one step after five good ones). The frame
rate is the preset's `fps` (30), raised to its `maxFps` (60) after four readings with room for the picture at 60
(1.5 times its 30-frame needs, at least 1.5 Mbit/s, plus 30%), and back after two short ones. A size or frame-rate
change on the same display updates the running stream and swaps the encoder (no restart, no gap in the sound); `capture` commands carry
the current bitrate target. After the last new picture the Mac repeats it several times a second for 1.5 s so the
encoder can sharpen it, and a picture dropped by rate control is tried again within 40 ms.

Audio: ScreenCaptureKit delivers 20 ms of 48 kHz Float32 stereo per buffer; the Mac encodes each buffer as one Opus
packet with AudioToolbox (64 kbit/s) and the host sends it with RTP timestamp steps of 960.

**A new path** (`core/protocol/renew.js`). A signed-in WebRTC session whose path has died (a phone froze the page, or went from Wi-Fi
to mobile data) goes on over a new one, by an ICE restart; the DTLS keys, and so who is signed in, stay. `ready` carries `renew`, a
secret of 32 random bytes (base64url) for this session only; a page that can use it says `{t:"renews"}`, and the Mac then waits up to 3
minutes for it when it falls silent (30 s otherwise), sending nothing meanwhile. Messages, over the meeting point the session was made
through: the page's `{t:"renew", sid, n, proof}`, the Mac's `{t:"renew-offer", sid, n, sdp, proof}`, the page's `{t:"renew-answer", sid, n,
sdp, proof}`, and once the path carries `{t:"renewed", n}` on `control`. `n` goes up with every attempt; `proof` =
HMAC-SHA256(secret, "perch renew v1 " ‖ (`ask` | `offer` | `answer`) ‖ " " ‖ sid ‖ " " ‖ n ‖ "\n" ‖ sdp), and a message whose proof doesn't
fit is dropped. A session that is over is answered `{t:"renew-no", sid}` (at most one a second), and the page signs in again. The binding
stays that of the first offer and answer. The page asks when the browser says the path failed, 3 s after it says
"disconnected", or when it has heard nothing for about 3 s (no message and no byte; the Mac says something at least every 2 s). It goes
on trying for a minute while there is no network, and stays on the old path if that carries again before it has asked.
Over the Worker relay it is a new room with new keys: `renew` has `relay: 1`, `renew-offer` and `renew-answer` carry `ws` (a relay offer and
answer, as at the start) in place of `sdp`, and the proofs cover those texts, so the keys can only be those of the two ends that signed in.
A session goes on by the way it began (direct or relay); the other is dropped.

## Binding

After the `control` channel opens, the Mac sends `hi` with a fresh 32-byte `nonce`. Both sides compute

```
bind = SHA-256("perch bind v1" ‖ nonce ‖ SHA-256(offerSdpText) ‖ SHA-256(answerSdpText))
```

over the SDP texts **exactly as each side sent or received them** (`core/protocol/bind.js`). The SDPs carry the DTLS
certificate fingerprints WebRTC verifies in its handshake, so a party that substituted either SDP to sit in the middle
makes the two sides compute different values. Every sign-in proof is made over `bind`:

- passkey: the WebAuthn challenge **is** `bind`;
- pairing: `HMAC-SHA256(pairSecret, "perch pair v1" ‖ bind)`;
- backup: `HMAC-SHA256(opaqueSessionKey, "perch backup v1" ‖ bind)`.

werift checks that the certificate each viewer presents hashes to the fingerprint in the answer SDP
(`werift/lib/webrtc/src/transport/dtls.js`, `verifyRemoteCertificateFingerprint`; a tampered fingerprint fails the
connection). It does **not** check the DTLS handshake signatures, so it doesn't prove the viewer holds that
certificate's private key. That doesn't weaken Perch's sign-in, for three reasons. Browsers do fully verify the
certificate the Mac announces and its signature, and with a pin (see Identities) the browser only accepts the Mac's
own certificate. Every proof answers the nonce the Mac sent inside one specific DTLS session, and must come back
inside that same session; a one-tap passkey instead signs the viewer's own certificate, which the viewer only ever
uses with the pinned Mac, and its `r` works once — so a copy is useless elsewhere. And the Mac sends nothing sensitive
before sign-in. Someone who completes a DTLS handshake with the Mac by replaying a viewer's public certificate gets a
session of their own, and the real viewer will never sign that session's nonce. SECURITY.md records this as a known
limitation.

## Control channel: signing in

Mac → viewer first: `{t:"hi", pv, hv, nonce, name, route}`.

**Passkey** (`route:"passkey"`):

1. viewer: `navigator.credentials.get({publicKey: {challenge: bind, rpId, allowCredentials: [known credential] or [],
   userVerification: "required"}})` → `{t:"assert", response, asked?}` (`asked: {n, ms}`, for the Mac's log
   only: how often the page asked, and how long the last request was up; `response` = `PublicKeyCredential.toJSON()` shape:
   `{id, rawId, type, response: {clientDataJSON, authenticatorData, signature, userHandle}, clientExtensionResults}`).
2. Mac verifies: the credential is one of its devices; `id` = `rawId`; signature; `type` `webauthn.get`; challenge =
   `bind`; origin is `APP_ORIGIN` (or the test origin); `crossOrigin` false/absent and no `topOrigin`; rpIdHash =
   SHA-256(`RP_ID`); user present and **user verified**; counter not going backwards (0/0 allowed for synced
   passkeys; the new counter is saved after every sign-in); user handle, if sent, = `hostId ‖ sigKey`. The
   `crossOrigin`/`topOrigin` check is Perch's own: `@simplewebauthn/server` only checks it for sign-in, never for
   registration, and Perch applies it to both.
3. Mac → `{t:"totp"}`; viewer → `{t:"code", code:"123456"}`; Mac → `{t:"ready", ...}` or
   `{t:"denied", reason, retryAfter?, final}`.

**Backup** (`route:"backup"`, OPAQUE, `@serenity-kit/opaque`, userIdentifier = normalized macName):

1. viewer: `client.startLogin({password})` → `{t:"opaque1", req}`; the Mac counts this as an attempt.
2. Mac: `server.startLogin(...)` → `{t:"opaque2", res}`.
3. viewer: `client.finishLogin(...)`; if it returns nothing the password was wrong: `{t:"opaque-fail"}` and stop.
   Otherwise `{t:"opaque3", fin, proof}` with `proof` = backup HMAC above.
4. Mac: `server.finishLogin(...)`, checks `proof`, then `{t:"totp"}` → `{t:"code"}` → `ready` / `denied`.

**Pairing** (`route:"pair"`, from a pairing link):

1. viewer → `{t:"pair1", pairId, proof}` (pairing HMAC above).
2. Mac checks the link is unexpired and unused → `{t:"pair-options", options}` where `options` is
   `PublicKeyCredentialCreationOptionsJSON`: challenge = `bind`, `rp {id: RP_ID, name: "Perch"}`,
   `user {id: hostId‖sigKey, name: "Perch · <macName>", displayName: "Perch on <macName>"}`, ES256/EdDSA/RS256,
   `residentKey: "required"`, `userVerification: "required"`, `attestation: "none"`, `excludeCredentials` = devices.
3. viewer: `navigator.credentials.create()` (after a tap, so Safari allows it) → `{t:"pair-cred", response, label}`.
4. Mac verifies the registration over `bind`, then `{t:"totp"}` → `{t:"code"}`; on success it saves the device and
   sends `{t:"paired", name, credentialId}` followed by `ready`. A pairing link works once; three bad proofs burn it.

**One-tap sign-in** (`caps: ["quick"]` in the offer; `core/protocol/bind.js`). When a browser doesn't know which Mac
a passkey is for, asking for it twice (once to read the user handle, once to sign the nonce) is avoided: the browser
makes its WebRTC certificate first and the passkey signs `SHA-256("perch quick v1" ‖ r ‖ ts ‖ fingerprint)` with a fresh
16-byte `r`, the time `ts` (ms) and the browser's own certificate fingerprint. The user handle names the Mac and its
pin; the browser connects with that certificate, refuses offers that don't match the pin, and on `hi` sends
`{t:"assert", response, quick: {r, ts}}`. The Mac requires that the answer SDP announces exactly one sha-256
fingerprint, recomputes the challenge with it, and accepts each `r` once and `ts` within 3 minutes. Then the code, as
usual.
A browser that does know the Mac does the same when its last sign-in went straight to it: the passkey is asked for at
the tap, for that Mac's credential only, and the connection is made meanwhile. Over a relay, with no pin, or after a
Mac refused such a proof (`bad-proof`: clocks minutes apart), the passkey signs the connection's binding, as usual.

**Guest link** (`route:"guest"`). The owner can make a link that lets someone watch, never control:
`connect.html#guest=<b64url(guestId ‖ guestSecret ‖ pin)>`, valid for a chosen time (1 minute to 24 hours), one at a
time. It has a meeting point of its own, `perch/v1/g/<hash(guestId)>` sealed with `HKDF(guestSecret, …, "guest")`, so
it reveals nothing about the Mac's usual address or key. After `hi` the guest sends
`{t:"guest1", proof: HMAC-SHA256(guestSecret, "perch guest v1" ‖ bind)}` and gets `ready` with `guest: true,
input: false` (no passkey, no code: the link is the pass). Up to 3 guests at once receive the same picture and sound
as the owner's viewer (or the main display when the owner isn't connected); their input and every control message
except `ping` and `keyframe` are ignored. Stopping the link or its running out ends them with `bye removed`.

**Sites.** A Mac accepts passkey sign-ins and pairings only from its list of sites: `https://just-rice.github.io`
always, its own Worker relay's address once that relay is saved (the relay serves the site too), plus any the owner
added in Setup (`config.sites`: `{origin, url}`, https and a domain name only). A passkey
belongs to one site's domain (its RP ID, the origin's hostname), so each device is paired once per site: `pair1`
carries the viewer's `origin`, the Mac answers with creation options for that site's RP ID (or `denied origin`), and
every registration and assertion is verified against the origin in its signed client data and that site's RP ID.
Devices remember their RP ID; removing a site removes the devices paired there. Pairing links are made for a chosen
site (`pairStart(site)`), by default the Mac's own relay's site when it has one, otherwise the official site; devices
paired before sites had their own RP IDs stay on
`just-rice.github.io`. The backup route has no origin check (the Mac can't see where a password was typed).

**Codes are the owner's choice.** Settings `codeWithPasskey`, `codeWithBackup` and `codeWithPairing` (all on by
default) say whether the 6-digit code follows a passkey, the backup password and a pairing passkey. With one off, the
Mac sends `ready` (pairing: `paired`, then `ready`) straight after the step before, with no `totp`; viewers accept
either. Switching one on needs the authenticator app set up; with all three off the app is optional.

**Limits.** Five wrong 6-digit codes on a route lock that route for 1 minute, doubling per further failure up to 1
hour; a success resets it. A failed passkey step never counts (a signature can't be guessed, and counting it would
let anyone with `sigKey` lock the owner out); backup sign-in counts each password attempt. Passkey, pairing and backup
have separate counters, so a stranger guessing at the backup route or someone with a pairing link can't lock the
owner's passkeys. Hellos are limited per topic (host topic: passkey and pairing; name topic: backup), 20 a minute and
3 sessions signing in at once each, and a session whose viewer hasn't answered the offer within 15 s is dropped. TOTP codes are accepted for the previous, current and
next 30-second step, and each step only once.

`ready`: `{t:"ready", name, hv, display: {id, width, height}, displays: [{id, name, x?, y?, width, height, main}],
quality, audio, input, locked}` — `input` false means Accessibility permission is missing (view only). Sizes and
positions are in points; `x`, `y` (from 0.3.3) are each display's top-left corner in the Mac's arrangement, which the
viewer's display map and edge flip use (without them it takes the displays to sit side by side in the order listed).

## Control channel: during a session

viewer → Mac (owner only): `{t:"levels", speakers?, stream?}` — sound while connected: the Mac's own speakers (0–1;
below 1 the Mac's sound is taken with a Core Audio tap that keeps it off the speakers, and Perch plays its own copy at
that level) and what is sent (0–1.5, soft-limited). Saved as the `macSpeakers` / `streamVolume` settings; `ready` and
`status` carry `levels: {speakers, stream, speakersAvailable}` (`speakersAvailable`: the Mac has the tap, macOS
14.2+), and Macs that understand it list `levels` in the offer's `caps`.

viewer → Mac (owner only): `{t:"hide", on}` — the Mac's own screens black (the privacy curtain) and its speakers off, or
back, for this session only: the settings stay as they are. `ready` and `status` carry `hide: {on, sound, failed?}`
(`sound`: the speakers can be turned off there; `failed`: the screens could not be). Kept if the owner is back within
five minutes, as after a dropped connection; Esc three times at the Mac ends it. Offered as `hide` in `caps`.

viewer → Mac: `{t:"quality", preset}` (`smooth | balanced | sharp`; `fast`, the old name of `smooth`, is still accepted), `{t:"display", id}`, `{t:"keyframe"}`, `{t:"view", edge}` (the longest edge
of the picture on the viewer's screen in device pixels, for Macs with `view` in `caps`: the Mac never sends a bigger
picture than that; with `pointer: false`, for Macs with `pointer` in `caps`, the picture comes without the mouse pointer, which the
viewer draws itself: a phone, whose finger it then follows at once; with `focus: false` the viewer has no use for `textfocus` and the app stops looking, see `text-focus`), `{t:"ping", n, ts}`, `{t:"bye"}`
(with `why`, a few plain words for the log, from a page that gave up on the connection).

Mac → viewer, while the picture is without the pointer: `{t:"cur", n, w, h, hx, hy, sw, sh, png?}`, its shape: `n` names it, `png` (base64)
comes the first time, `w`, `h` and the hot spot `hx`, `hy` are points (Roost: pixels) on a shown part of the screen `sw` × `sh` large; `n: 0` is
hidden, `n: null` in the picture again (a guest is watching it too, or the viewer asked). `{t:"curat", x, y}`: where it is, 0–1,
whenever that changed; the viewer heeds it once its own moves have had time to arrive.

Mac → viewer: `{t:"echo", n}`, sent over WebRTC right behind a big picture while the session goes by a poor link the
viewer remembers; the viewer sends it straight back (a viewer that doesn't know it ignores it). The time it takes says how
fast the picture got through. With nothing remembered, one goes at the start (`n` 0) and one behind each of the first
pictures (`n` below 0): when they come back later and later, the time between them says how fast the link is.

For Macs with `window` in `caps` (never for guests): `{t:"windows"}` asks which windows are on screen (answered with
`{t:"windows", list: [{id, app, title, width, height}]}`, front to back, sizes in points);
`{t:"window", id}` shows only that window, `id: null` the whole display again; `{t:"fit", w, h}` reshapes the window
being shown to the shape `w:h` (the viewer's own screen), as large as the Mac's display allows, answered with
`{t:"fit", ok}`. "Shows only that window" means the picture is the part of the display the window covers, and it
follows the window as it moves or changes size; whatever is in front of it there is in the picture too, so what the
viewer sees is always what their clicks reach. Pointer positions stay 0..1 across the picture. The window is brought
to the front when chosen. When it closes, is minimised or leaves the desktop, the Mac goes back to the whole display
(`status.window` becomes `null`). Choosing another display forgets the window.

For Macs with `clipboard` in `caps` (never for guests): `{t:"clip-set", text, paste?}` puts the text (at most 30,000
UTF-16 units) on the Mac's clipboard and, with `paste: true`, presses ⌘V there; answered `{t:"clip-set", ok}`.
`{t:"clip-get"}` asks for the Mac's clipboard text (cut to 30,000 units); answered `{t:"clip", ok, text}`.

With `clipimg` in `caps` as well, pictures go both ways, at most 20 MB. A picture travels as base64 in pieces of at most
49,152 characters, `{t:"clip-part", id, i, n, data}` for `i` = 0…n−1 in order, followed by the message that names it:
`{t:"clip-set", text?, img: {id, mime}, paste?}` from the viewer (text is optional when there is a picture), or
`{t:"clip", ok, text, img: {id, mime: "image/png"}}` from the Mac (`clip-get` with `images: true`). Pieces have their own
rate allowance. `{t:"clip-sync", on}` asks the Mac to send whatever is copied there from now on, unasked, as
`{t:"clip", ..., auto: true}` (with the picture, if any). The viewer uses these for ⌘V (Ctrl+V with the keys swapped):
it holds the key back, takes the browser's paste event, sends this device's clipboard with `paste: false`, and presses ⌘V
once the Mac answers `ok`.

For Macs with `textfocus` in `caps`: after a left click the Mac sends `{t:"textfocus", editable, secure}` (whether its
focused element now takes typing, and whether it is a password box), so a phone can bring up its keyboard by itself.

For Macs with `mic` in `caps` (never for guests): the sound line of the offer is `sendrecv`, and a viewer that
answers `sendrecv` may send its microphone back on it as Opus. `{t:"mic", on}` says the viewer has turned it on or
off; only while it is on does the Mac pass the packets to the app, which plays them on the sound output chosen in
Setup (`settings.micOutput`, a device UID, or `""` for the Mac's current output). `{t:"mic", on: false, error?}`
from the Mac means it could not play it (the output is gone) and the viewer should stop sending. What Perch plays is
left out of the sound it sends, so the viewer doesn't hear themselves.

Mac → viewer: `{t:"pong", n, ts}`, `{t:"status", locked, link: "good"|"slow", kbps, fps, width, height, input, window}`
(`window`: the id of the one window being shown, or `null`; plus `displays` and `display` when the Mac's displays
change),
`{t:"error", code, message}` (codes: `no-screen-permission`, `capture-failed`), `{t:"bye", reason}`
(`signed-in-elsewhere | paused | quit | idle | removed | disconnected`).

Only one viewer is signed in at a time: a newly signed-in viewer takes over and the old one gets
`bye signed-in-elsewhere`. A session with no input for `idleMinutes` (default 60; 0 = never) ends with `bye idle`.

## Input and pointer channels

viewer → Mac, JSON, coordinates normalized to the shown display (`0..1`, origin top-left). `m` goes on the `pointer`
channel; everything else on `input`. Buttons and scrolls carry their own coordinates, so they never depend on a move
having arrived:

To a Mac with `twice` in `caps`, everything on `input` is numbered (`q`: 1, 2, 3 …) and sent again, the same, on `pointer` about
10 ms later. The first copy to arrive counts, in the order of the numbers; what `input` itself brings never waits for an
earlier number. So a lost packet doesn't hold up typing until it is sent again (160–450 ms).

Until signed in, the viewer's `control` messages do the same with `cq` (always the first field): the copy on `pointer` counts only
as the very next number, and never once signed in. Longer than 8 KB: numbered, but sent once.

| Message | Meaning |
|---|---|
| `{t:"sys", k}` (input) | one of the Mac's special keys, pressed and let go: `brightnessUp`, `brightnessDown`, `keyboardLightUp`, `keyboardLightDown` (no volume, mute or media keys: a viewer never makes the Mac itself play sound). The app posts them as system-defined events (NX key types), as a Mac keyboard does |
| `{t:"m", x, y, dx?, dy?}` | pointer moved; with the viewer's mouse captured (pointer lock), `dx`/`dy` say how far it moved in fractions of the picture (−1..1), passed on as the event's movement even where the position is pinned at the screen's edge. Every move carries its movement in the Quartz event (`mouseEventDeltaX/Y`), which games and 3D apps read |
| `{t:"b", b, d, x, y, n}` | button `b` (0 left, 1 middle, 2 right) down (`d:true`) or up, `n` = click count |
| `{t:"w", dx, dy, x, y}` | scroll, DOM `WheelEvent` deltas in CSS pixels (positive `dy` = page moves up) |
| `{t:"z", dz, x, y, end?}` | a pinch on the viewer's touchpad, for Macs with `pinch` in `caps`: `dz` is how much bigger since the last one (0.02 = 2%, −0.5..1). The first begins the gesture, `end:true` ends it. The app posts it as a trackpad's pinch (AppKit's `.magnify`), so a web page zooms smoothly around the pointer. Older Macs get ⌘+ and ⌘−. Roost puts two fingers on the PC's screen (synthetic touch), with the pointer between them; a Roost without `pinch` gets a scroll |
| `{t:"k", c, k, d, m, l?}` | key: DOM `code` (`"KeyA"`), DOM `key`, down/up, modifiers bitmask (1 shift, 2 ctrl, 4 alt, 8 meta); `l: 1`: a shortcut that means the letter `k` (a to z), so the key that has it in the computer's keyboard layout, `c` if none has |
| `{t:"txt", s}` | typed text (phone keyboards, emoji, IME), at most 256 characters |
| `{t:"rel"}` | release every held key and button (viewer lost focus) |

The Mac maps `code` to macOS virtual key codes (US layout positions) and posts events with Quartz Event Services.

## App ⇄ host process (IPC)

The Swift app starts the Node host as a child process and talks to it over the child's stdin (app → host) and
stdout (host → app). stderr is the host's log. Every frame is `[u32 big-endian length of the rest][u8 type][payload]`.

| Type | Direction | Payload |
|---|---|---|
| `0x01` HELLO | app → host | JSON `{app, version, ipc: 1, macos, synthetic, soundTap, permissions: {screen, accessibility}, displays, loginItem}` (`soundTap`: it can keep the Mac's sound off its speakers, macOS 14.2+) |
| `0x02` VIDEO | app → host | `u8 flags` (bit 0 keyframe) · `u64 BE pts µs` · H.264 Annex-B access unit (SPS/PPS before every keyframe) |
| `0x03` AUDIO | app → host | `u64 BE pts µs` · one Opus packet (20 ms, 48 kHz stereo) |
| `0x04` EVENT | app → host | JSON event (below) |
| `0x10` COMMAND | host → app | JSON command (below) |
| `0x11` INPUT | host → app | JSON input message from the table above, already validated |
| `0x12` MIC | host → app | `u16 BE sequence number` · one Opus packet of the viewer's microphone |

Events (`e`): `clipboard-changed {}` (while a viewer is connected, something other than Perch changed the clipboard), `text-focus {editable, secure}` (a moment after each left click: whether the focused element now takes
typing, from Accessibility; test runs pretend the top half of the screen is a text box), `permissions {screen, accessibility}`, `displays {displays}`, `capture-started {display, width, height, fps, window?, pointer?}`,
`pointer-shape {n, w, h, hx, hy, sw, sh, png?}` and `pointer-at {x, y}` (while the picture is without the pointer),
`audio-outputs {list: [{uid, name, main}]}` (after HELLO and whenever the Mac's sound outputs change),
`mic {on, ok, error?}`, `mic-level {packets, frames, late, rms}` (test runs only, which decode but never play),
`windows {list}`, `window-gone {window}` (the window being shown left the screen; the app is already showing the
whole display), `window-fit {window, ok, error?}`,
`capture-stopped {reason}`, `capture-forgotten` (macOS lost track of the app's captures: restart it when nobody is connected), `capture-error {code, message}`, `lock {locked}`, `login-item {on, status, error?}`,
`menu {action}` (`pause | resume | disconnect | backup-on | backup-off | keep-awake-on | keep-awake-off |
login-item-on | login-item-off | check-updates | update | restart | quit`), `input-echo {ev}` (only with `--echo-input`),
`log {level, message}`.

Commands (`c`): `capture {on, display?, maxEdge, fps, kbps, audio, window?, profile?, maxQp?, pointer?, speakers?, stream?}` (`pointer: false`: leave the
mouse pointer out and report it instead; `window`: show only
the part of the display that window covers, following it; `maxQp`: the coarsest H.264 quantiser the encoder may use,
18–51, so on a slow link it drops frames instead of blurring; the Sharp preset sends it), `windows {}` (asks for a `windows` event), `window-fit {window, w, h}`
(reshape it to `w:h` through Accessibility; never done in test runs), `clipboard-get {images?, auto?}` (answered with a `clipboard {ok, text, image?, mime?, auto?}` event; `image` is base64 PNG), `clipboard-set {text?, image?, paste?}` (answered with
`clipboard-set {ok}`; test runs use a pretend clipboard), `mic {on, device?}` (start or stop playing
MIC frames; only during a session), `keyframe {}`, `bitrate {kbps}`,
`session {active, viewer?, route?, curtain?, lock?}` (`lock: true` with `active: false`: a `lock` follows, and a curtain stays until the screen is locked; menu light, notification, keeps the display awake while active;
`curtain: true` blacks out the Mac's own displays with windows left out of the capture, lifted by three Esc presses
at the Mac), `lock {}` (lock the screen; sent when a session ends and the owner chose "lock when a session ends"),
`status {state, text, macName, setupUrl, settings, update?, restart?}` (menu bar contents; `restart: {version}` when
the Perch.app on disk is a different version from the one running, so the menu offers "Restart to Finish Updating"), `notify {title, body}`,
`permissions {}` (asks for a `permissions` event), `request-permission {which}` (`screen | accessibility`), `reset-permission {which}` (forgets what macOS remembers
about that permission for Perch, with `tccutil reset`, then asks again; answered with `permission-reset {which, ok}`),
`audio-levels {speakers?, stream?}` (sound levels mid-session, as in `capture`; the first time speakers go below 1
the app starts its sound tap, which then runs until capture stops), `relaunch {}` (Perch quits and opens again once the old process has gone; neither of these two runs in test runs),
`open-url {url}`, `login-item {on}`, `keep-awake {on}`, `text-focus {on}` (whether the app looks after each click if something waits for
typing and sends `text-focus`; on until told otherwise, off for a viewer whose `view` says `focus: false`: it has a keyboard, or
is an iPhone that knows the keyboard button, and has no use for the answer, and the first look makes a browser do its work for screen readers from then on), `uninstall {}`, `quit {}`.

`state` is one of `starting | ready | needs-setup | offline | paused | connected | error`.

## Setup page (local only)

The host serves Setup on `http://127.0.0.1:<random port>/` and only answers requests that carry its random key
(`?k=` on the first load, then the `X-Perch-Key` header), whose `Host` is `127.0.0.1:<port>` or `localhost:<port>`,
and — for POSTs — whose `Origin` matches. The app's "Open Setup…" menu item opens that URL. The API is under `/api/`;
see `mac/host/node/src/setup-server.mjs`.

**Updates.** The host asks GitHub for the latest release a minute after starting, then daily (every six hours with
the `autoUpdate` setting on). Installing runs `mac/site/install.sh --update`, which quits Perch (`pgrep`/`pkill -a`: the
script runs from inside Perch, and without `-a` they skip their own ancestors), replaces the app only once it has
exited, and opens it again. Every half minute the host also reads the version of the Perch.app on disk: a different
one from the version running means an update that couldn't restart Perch, so Setup and the menu bar offer "Restart
to finish updating", and once nobody has been connected, signing in, pairing or holding a guest link for two minutes
the host restarts Perch itself, only into a copy signed like the running one (it keeps Screen Recording and
Accessibility). With `autoUpdate` on, a new release is installed the same way, while idle. Neither is tried again
for the same version for 30 minutes (restart) or 6 hours (update).

Pairing links look like `https://just-rice.github.io/perch/connect.html#pair=<b64url(hostId ‖ sigKey ‖ pairId ‖ pairSecret ‖ pin)>`
(the pin is missing from links made by Perch 0.1) and expire after 10 minutes. A Mac with a Worker relay adds
`&relay=<url-encoded relay address>` after the pairing part, unless the link opens the relay's own copy of the site, so
the new device can find the Mac through the relay from its first sign-in.

A launcher file made in Setup (Backup sign-in › Download a launcher) opens
`connect.html#mac=<the Mac's name>&relay=<relay address>` in an about:blank tab. Neither part is a secret: the page
uses the name only to fill in the backup sign-in form and the relay only as one more meeting point (it must pass
`relayBase`, like any relay), and takes both out of the address straight away, with the rest of the fragment.

A relay named in a link is trusted no more than a public broker, since anyone can make a link: it only carries sealed
envelopes, the Mac still has to prove itself (its keys and certificate pin, or for the backup sign-in the OPAQUE
session key in the binding, which only the real Mac's password record gives), the page never saves it (only a relay the Mac
itself names in `ready`, after sign-in, is remembered), and media goes through a relay only when the Mac's own offer
names one. A link naming a stranger's relay can at most fail to pass messages on, and the other brokers still do.

## Test mode

With `PERCH_TEST=1` the host also honours `PERCH_HOME`, `PERCH_SECRETS=file`, `PERCH_BROKERS` (comma list),
`PERCH_TEST_ORIGIN` (an extra accepted origin such as `http://localhost:8765`), `PERCH_RP_ID`, `PERCH_SITE` (base for
pairing links), `PERCH_SETUP_PORT`, `PERCH_SETUP_KEY` and `PERCH_ICE` (`none` = host candidates only), and exposes
`GET /api/test/state` and `GET /api/test/input-echo`. The website accepts `?brokers=` and `?test=1` only when served
from `localhost` or `127.0.0.1`. The app accepts `--synthetic` (moving test pattern and a test tone instead of the
real screen and sound), `--echo-input` (report input instead of performing it), `--no-ui` (no menu bar item),
`--node <path>` and `--host <path>` (development).
