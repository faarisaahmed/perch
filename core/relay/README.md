# The Worker relay (Perch and Roost)

A tiny Cloudflare Worker for networks that block the direct connection Perch normally uses (school or office Wi-Fi).
The same relay code serves Perch and Roost alike: deploy one copy for each Mac or Windows PC.
You run it in **your own** free Cloudflare account: no payment details, and no monthly data allowance to use up
(Workers don't charge for bandwidth).

It passes bytes between your Mac and your browser, helps them find each other, and serves the website (Perch's at `/`, Roost's at `/windows/`). Everything it carries is end-to-end encrypted by Perch, so it
can't see your screen, your sound, what you type or how you sign in. See [docs/PROTOCOL.md](../../docs/PROTOCOL.md#worker-relay)
and [SECURITY.md](../../SECURITY.md).

## Set it up (about 5 minutes)

You need a free [Cloudflare account](https://dash.cloudflare.com/sign-up) and a free [GitHub account](https://github.com/signup).
Nothing to install.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Just-Rice/perch/tree/main/core/relay)

1. Press **Deploy to Cloudflare** (above, or in Perch's Setup or Roost's Control Center) and sign in to Cloudflare.
2. Connect your GitHub account when it asks: Cloudflare puts a copy of this folder in a new repository of yours and
   builds the relay from it. Give the project a name, such as `perch-relay` for a Mac or `roost-relay` for a PC.
3. Choose **Create and deploy** and wait for the build to finish (a minute or two). Cloudflare shows the relay's
   address, like `https://perch-relay.your-name.workers.dev`.
4. On your Mac, open Perch's **Setup**, go to **Connection › Worker relay, no card needed**, paste the address and
   choose **Connect**. On a Windows PC, the same in Roost's **Control Center**.

The copy downloads the Perch website from this repository's newest release when it builds (`build-site.mjs`): the
exact commit the release names, never whatever is on `main` at the time. If that download fails, the build stops and
Cloudflare keeps serving the relay's last working version. Pushing to your copy's repository (or **Retry build** in
Cloudflare) rebuilds it with the newest release.

### Or with Node.js

On any computer with [Node.js](https://nodejs.org):

```sh
git clone https://github.com/Just-Rice/perch
cd perch/core/relay
npx wrangler login
npx wrangler deploy                      # for a Mac
npx wrangler deploy --name roost-relay   # for a Windows PC
```

Wrangler prints the relay's address. Paste it into Setup as in step 4.

Each relay belongs to the first computer that saves it, so a Mac and a PC each need their own. Deploying twice under
the same name in one Cloudflare account replaces the first deploy, so give each one its own name, as above.

### Where only `*.workers.dev` gets through

The relay also helps the two ends find each other (it is a rendezvous broker, so the public ones can be blocked), and
it serves the Perch website from its own address. If the Perch website or the public brokers are blocked where you
are, use your relay's address instead:

1. Saving the relay in Setup already adds its address to **Sites that can sign in**, on that computer only.
2. In **Pair a device**, choose that site under **Pair it for**, make the link and open it on your device, once.
3. From then on, sign in at `https://perch-relay.your-name.workers.dev/connect.html`.

The first computer to save a relay becomes its owner, and only that computer can use it. For a second one, deploy another copy
under a different name: change `name` in `wrangler.toml` (or run `npx wrangler deploy --name perch-relay-2`).

## How much it can carry

On the Workers free plan, Durable Objects allow about 100,000 requests and 13,000 GB-seconds a day. Perch sends one
message per video frame plus a few for sound, and Cloudflare counts 20 incoming WebSocket messages as one request, so a
day's allowance is many hours of use (roughly 10 at 30 frames a second). The computer sends up to 60 frames a second
when the link has room, but only for about the first three hours of a day's use; then 30, so the allowance
lasts. Past it, the relay stops for the rest of the day (it resets at midnight UTC); nothing is ever charged.

## Starting over

To give a relay a new owner, delete it (`npx wrangler delete`) and deploy it again. Or set your own secret with
`npx wrangler secret put RELAY_SECRET` (64 hex characters); the relay then ignores claims.

## Developing

```sh
npm ci
npx wrangler dev          # http://localhost:8787
```

`mac/tests/e2e/relay.test.mjs` (and `windows/tests/e2e/relay.test.mjs`) run the real relay under `wrangler dev` with the real host and website. Set
`PERCH_E2E_RELAY=https://<a fresh deploy>.workers.dev` to run it against Cloudflare itself.
