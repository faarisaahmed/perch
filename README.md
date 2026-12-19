# Perch

**Your Mac, from any browser.** See and use your Mac from your phone, a tablet or another computer: the screen, the
sound, the mouse and keyboard. Free and open source, with no account and no servers in between.

**[just-rice.github.io/perch](https://just-rice.github.io/perch/)** · [Connect](https://just-rice.github.io/perch/connect.html) ·
[Privacy](https://just-rice.github.io/perch/privacy.html) · [Terms](https://just-rice.github.io/perch/terms.html) · [Security](SECURITY.md)

- **Phones, tablets and computers:** touch, mouse, keyboard and sound, with a keyboard button for typing on a phone.
- **Two-step sign-in checked by your Mac:** a passkey, then a 6-digit code. One tap after the first time.
- **Private:** black out the Mac's own screen while you're connected, and lock it when you leave.
- **One window at a time:** show a single window instead of the whole desktop, reshaped to fit your phone.
- **Talk through your Mac:** your microphone, played on the Mac's speakers or (with a loopback device) into a call.
- **Guest links:** let someone watch your screen for a while, without being able to touch anything.
- **Strict Wi-Fi:** an optional relay in a free Cloudflare account of your own, for school and office networks: either
  Cloudflare's TURN service, or a small Worker you deploy ([core/relay/](core/relay/README.md)) that needs no payment details.
- **Apple silicon and Intel Macs.**
- **On your home screen:** add the website to a phone's or tablet's home screen (Android: Install; iPhone and iPad:
  Share › Add to Home Screen) and it opens full screen, like an app.

**Have a Windows PC?** [Roost](windows/README.md), in [windows/](windows/), is Perch for Windows: the same website
(at [just-rice.github.io/perch/windows](https://just-rice.github.io/perch/windows/)), the same sign-in and protocol,
with a native Windows app. The switch at the top of every page goes between the two.

The repository: [`mac/`](mac/) is Perch, [`windows/`](windows/) is Roost, and [`core/`](core/README.md) is what they
share (the protocol, the relay and the parts of the website that are the same), written once.

> Perch is a **beta**, so far tested on one Mac. Please [report problems](https://github.com/Just-Rice/perch/issues).

## Install on a Mac

Download **[Perch.dmg](https://github.com/Just-Rice/perch/releases/latest/download/Perch.dmg)** (for an Intel Mac,
[Perch-Intel.dmg](https://github.com/Just-Rice/perch/releases/latest/download/Perch-Intel.dmg)), open it, drag Perch
onto Applications and open it from there. The first time only, macOS stops it ("Perch Not Opened") because Perch
isn't registered with Apple's paid developer programme yet: click **Done**, go to **System Settings › Privacy &
Security**, scroll down and click **Open Anyway**, then **Open Anyway** again. Updates install from inside Perch and
don't ask again.

Or skip that step: open **Terminal** (Applications › Utilities), paste this line and press Return. Files fetched by
Terminal aren't marked as downloaded, so Perch simply opens:

```
curl -fsSL https://just-rice.github.io/perch/install.sh | bash
```

It downloads the latest release from this repository, checks it against its published checksum, puts Perch in your
Applications folder and opens it.

Either way, Perch lives in the menu bar and opens its **Setup** page in your browser, which walks you through the rest:

1. **Two macOS permissions.** Screen & System Audio Recording (called Screen Recording before macOS 15) shows your screen and plays its sound. Accessibility
   lets Perch click and type for you.
2. **Your authenticator app** (Apple Passwords, Google Authenticator, 1Password, …) for the 6-digit codes.
3. **Pairing your first device.** Scan the code Setup shows. Your device makes a passkey (Face ID or Touch ID), then
   asks for a 6-digit code.

After that, open [the website](https://just-rice.github.io/perch/connect.html) on that device to sign in and use your
Mac. It also works inside an `about:blank` tab.

How the installers are built, and what signing them would change: [docs/installers.md](docs/installers.md).

**Needs:**

- **The Mac:** macOS 13.5 Ventura or later, on Apple silicon (M1 or later) or Intel. The Intel version is new and has
  only been tested in emulation so far.
- **The viewing device:** a recent Safari, Chrome, Edge or Firefox.
- **While you use it**, the Mac must be on, awake and logged in.

**Uninstall:** use Setup's **Uninstall Perch** button, or run
`curl -fsSL https://just-rice.github.io/perch/uninstall.sh | bash`.

## How it works

```
 your browser                       public message services                 your Mac
 (just-rice.github.io/perch)        (MQTT, scrambled notes only)            (Perch menu bar app)
        │   "here's how to reach me"  ──────────────►  ◄────────────────────────  │
        │                                                                        │
        └──────────── direct, encrypted WebRTC connection (screen, sound, input) ┘
```

- **The website** is the screen and the remote: plain HTML and JavaScript on GitHub Pages (`mac/site/`).
- **The Mac app** (`mac/host/app/`, Swift, Command Line Tools only) records the screen and sound with ScreenCaptureKit,
  compresses them with the Mac's hardware (VideoToolbox H.264, AudioToolbox Opus) and performs clicks and keys with
  Quartz events. It runs the host as a child process with a bundled Node.js.
- **The relay** (`core/relay/`, optional) is a Cloudflare Worker the owner deploys for networks that block WebRTC: it passes
  the end-to-end encrypted connection along over WebSockets.
- **The host** (`mac/host/node/`) finds viewers through public MQTT brokers, connects with WebRTC
  ([werift](https://github.com/shinyoshiaki/werift-webrtc)), checks every sign-in, and serves the local Setup page.
- **Signing in** takes a passkey plus a 6-digit code, both checked by the Mac. Every proof is tied to that exact
  connection. An optional backup sign-in uses the Mac's name, a password (checked with OPAQUE, so the password
  itself is never sent) and the code.

[docs/PROTOCOL.md](docs/PROTOCOL.md) is the full contract between the three parts; [SECURITY.md](SECURITY.md) explains
what Perch protects against and its known limitations.

## Building from source

You need a Mac with Apple silicon, Xcode's Command Line Tools (`xcode-select --install`), Node.js 22 or later and,
for the tests, Google Chrome and ffmpeg.

```
git clone https://github.com/Just-Rice/perch && cd perch/mac
(cd host/node && npm ci && node scripts/bundle.mjs)
NODE_BIN="$(host/app/test/fetch-node.sh .build/node v24.22.0)"     # the official Node.js, checksum-checked
host/scripts/make-app.sh --host-bundle host/node/dist --node "$NODE_BIN"   # -> build/Perch.app
open build/Perch.app
```

A build of your own is signed ad hoc, so macOS asks for its two permissions again after every rebuild.
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) covers running the parts separately, the test suites and releases.

## Licence

Apache 2.0 ([LICENSE](LICENSE)). Third-party code and credits: [THIRD_PARTY.md](THIRD_PARTY.md).
Using Perch or Roost means agreeing to the [terms of use](https://just-rice.github.io/perch/terms.html): use them only
on computers you're allowed to, they come with no warranty, and their creators aren't responsible for what happens
through them.
