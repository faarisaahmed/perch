# The installers: Perch.dmg and Roost-Setup.exe

Perch (Mac) and Roost (Windows) can be installed two ways: by downloading an installer from the website, or with the
one-line Terminal or PowerShell command. Both install the same app in the same place, and updates afterwards are the
same for both (the app's own Update runs `install.sh` or `install.ps1`).

## What gets built

| File | Built by | What it is |
| --- | --- | --- |
| `Perch.dmg`, `Perch-Intel.dmg` | `.github/workflows/release.yml`, with `mac/host/scripts/make-dmg.sh` | A disk image with Perch.app and a shortcut to Applications. The app inside is signed with Perch's own certificate, as the zip's is. |
| `Roost-Setup.exe` | `.github/workflows/windows-release.yml`, with `windows/scripts/make-installer.ps1` and `windows/installer/roost.iss` (Inno Setup 6.3+) | One installer for x64 and ARM64. Per user, in `%LOCALAPPDATA%\Programs\Roost`, no administrator rights. Adds a Start menu entry and a Settings › Apps entry. |

Each comes with a `.sha256`. The names don't change between releases, so the website's buttons can point at them
directly: `https://github.com/Just-Rice/perch/releases/latest/download/Perch.dmg` always gets the newest Mac version.
Roost's releases are never GitHub's "latest" (that stays Perch's), so the Pages workflow looks up Roost's newest
release after each release and points the Windows button at its `Roost-Setup.exe`. Until a release has the
installers, the buttons open the releases page.

CI builds both on every pull request that touches them and keeps them with the run for 14 days (`Perch-dmg-unsigned`,
`Roost-Setup-unsigned`): the Mac job opens the disk image and runs the app's self-test from it; the Windows job
installs Roost-Setup.exe silently, checks what it put in place, and uninstalls it.

## What people see while they aren't signed

Neither installer is signed by Apple or Microsoft yet, so a copy downloaded in a browser is stopped once:

- **Mac (macOS 15 Sequoia and later):** opening Perch shows "Perch Not Opened: Apple could not verify Perch is free of
  malware". The person clicks **Done**, opens **System Settings › Privacy & Security**, scrolls down, clicks **Open
  Anyway** next to the message about Perch, then **Open Anyway** again (and may be asked for their Mac password).
  Since Sequoia, Control-click › Open no longer gets past it. macOS 13 and 14 show a similar message.
- **Windows:** SmartScreen shows a blue "Windows protected your PC" screen. The person clicks **More info**, then
  **Run anyway**. Browsers may also warn that the file "isn't commonly downloaded".

After that one time, updates don't ask again: they are fetched by `install.sh` or `install.ps1`, which aren't marked
as downloaded. The one-line commands skip the warning altogether, which is why the website still offers them.

## Turning signing on (needs a decision, and money)

### Mac: Developer ID and notarization

- **Needs:** the Apple Developer Program, $99 a year. It is enrolled by an adult (the legal age of majority where they
  live), and an individual's legal name is shown as the developer.
- **Then:** a "Developer ID Application" certificate signs Perch.app (and the Node.js inside it) with the hardened
  runtime and a secure timestamp; the disk image is sent to Apple's notary service (`xcrun notarytool submit --wait`)
  and the ticket stapled to it (`xcrun stapler staple Perch.dmg`). The release workflow would read the certificate and
  an app-specific password from repository secrets, the way it reads `PERCH_SIGNING_P12` today.
- **Effect:** the disk image opens with a single "Perch is an app downloaded from the internet. Open?" prompt.
- **One-time cost to existing users:** macOS ties the Screen Recording and Accessibility permissions to the
  certificate. Moving from Perch's own certificate to a Developer ID one means everyone allows those two permissions
  once more after the update that makes the switch.

### Windows: code signing

Prices as published on Microsoft's code-signing options page (checked Dec 16, 2026):

- **Azure Artifact Signing:** about $9.99 a month; individuals in the USA and Canada only.
- **SignPath Foundation:** free for open-source projects that qualify (Roost's eligibility hasn't been checked).
- **OV certificate** from a certificate authority: about $150 to $300 a year. **EV:** $400 or more a year, and since
  2024 it no longer gets past SmartScreen straight away either.
- **Effect:** the publisher's name shows instead of "Unknown publisher". SmartScreen may still warn for new files until
  enough people have downloaded them; that reputation builds up over time with any of these.
- **The Microsoft Store** (free for individual developers since September 2025) is another way to ship without
  SmartScreen warnings, with its own review.
