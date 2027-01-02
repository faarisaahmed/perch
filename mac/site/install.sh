#!/bin/bash
# Perch installer.
#
#   curl -fsSL https://just-rice.github.io/perch/install.sh | bash
#
# What it does, in order:
#   1. checks this Mac runs macOS 13.5 or later, and whether it has Apple silicon or an Intel chip;
#   2. asks GitHub for the latest Perch release (or the version in $PERCH_VERSION);
#   3. downloads Perch.zip and its checksum, and stops unless they match;
#   4. checks the app's code signature is intact;
#   5. quits Perch if it's running, puts the new copy in /Applications (or ~/Applications if you can't write to
#      /Applications), and opens it. Perch then opens its Setup page in your browser.
#
# Files fetched by curl aren't marked "downloaded from the internet", which is why macOS opens Perch without the
# "Apple cannot check it" block even though Perch isn't registered with Apple's paid developer programme.
# Uses only tools every Mac has (curl, shasum, ditto, codesign, osascript). Never asks for your password.
#
# Options: --update (quiet; used by Perch's own "Update" menu item), --no-open, --dir <folder>.
set -euo pipefail

REPO="Just-Rice/perch"
BUNDLE_ID="io.github.just-rice.perch"
UPDATE=0
OPEN=1
DEST_DIR=""

while [ $# -gt 0 ]; do
  case "$1" in
    --update) UPDATE=1 ;;
    --no-open) OPEN=0 ;;
    --dir) DEST_DIR="${2:?--dir needs a folder}"; shift ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

# An update always goes to the newest release. PERCH_VERSION (a version asked for by name, as for a test build) must
# not carry over: `open` hands its environment to the app, so a Perch opened by an install that named a version
# kept PERCH_VERSION, and its own Update then installed that same version again, every time (fixed December 2026).
[ "$UPDATE" = 1 ] && unset PERCH_VERSION

say() { [ "$UPDATE" = 1 ] || printf '%s\n' "$*"; }
fail() {
  printf 'Perch install failed: %s\n' "$*" >&2
  # An update runs unseen: with Perch closed for it, its log is the one place that can tell why it didn't happen.
  local log="${HOME:-}/Library/Logs/Perch/host.log"
  if [ "$UPDATE" = 1 ] && [ "${CLOSED:-0}" = 1 ] && [ -f "$log" ]; then
    printf '%s [update] WARN  %s\n' "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$*" >> "$log" || true
  fi
  exit 1
}

# 1. This Mac.
[ "$(uname -s)" = "Darwin" ] || fail "Perch runs on macOS only."
# Apple silicon or Intel? (Asked of the hardware, not the shell: a Terminal running under Rosetta would say Intel.)
if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = "1" ]; then SUFFIX=""; else SUFFIX="-intel"; fi
# macOS 13.5 Ventura or later: the Node.js inside Perch.app needs 13.5.
MACOS_VERSION="$(sw_vers -productVersion)"
MACOS_MAJOR="$(echo "$MACOS_VERSION" | cut -d. -f1)"
MACOS_MINOR="$(echo "$MACOS_VERSION" | cut -s -d. -f2)"
{ [ "$MACOS_MAJOR" -gt 13 ] || { [ "$MACOS_MAJOR" -eq 13 ] && [ "${MACOS_MINOR:-0}" -ge 5 ]; }; } 2>/dev/null ||
  fail "Perch needs macOS 13.5 Ventura or later (this Mac has $MACOS_VERSION). Ventura 13.5 and later are free updates in System Settings › General › Software Update."

# 2. Which release.
# PERCH_RELEASES_API lets tests point the installer at a local copy of the releases API.
API="${PERCH_RELEASES_API:-https://api.github.com/repos/$REPO/releases}"
if [ -n "${PERCH_VERSION:-}" ]; then
  RELEASE_JSON="$(curl -fsSL --retry 3 -H 'Accept: application/vnd.github+json' "$API/tags/v${PERCH_VERSION#v}")" ||
    fail "couldn't find Perch version ${PERCH_VERSION}."
else
  RELEASE_JSON="$(curl -fsSL --retry 3 -H 'Accept: application/vnd.github+json' "$API/latest")" ||
    fail "couldn't reach GitHub to find the latest Perch. Check your internet connection and try again."
fi
# The release JSON is parsed with plain grep/sed so nothing extra is needed.
# Downloads must come over https; only a test pointing PERCH_RELEASES_API at a local server may use plain http.
URL_RE='https:'
[ -n "${PERCH_RELEASES_API:-}" ] && URL_RE='https?:'
# `|| true`: a release missing a file must reach the friendly message below, not end the script silently.
asset_url() {
  { printf '%s' "$RELEASE_JSON" | grep -o '"browser_download_url": *"[^"]*"' | sed 's/.*"\([^"]*\)"$/\1/' |
    grep -E "^${URL_RE}//[^ ]*/$1\$" | head -n 1; } || true
}
TAG="$( { printf '%s' "$RELEASE_JSON" | grep -o '"tag_name": *"[^"]*"' | head -n 1 | sed 's/.*"\([^"]*\)"$/\1/'; } || true)"
# x.y.z, or x.y.z-alpha.N (beta, rc) for a test build asked for by PERCH_VERSION. Spelled out so the Intel file
# (Perch-x.y.z-intel.zip) can never pass for a test build of the other chip's.
VER_RE='[0-9]+\.[0-9]+\.[0-9]+(-(alpha|beta|rc)\.[0-9]+)?'
ZIP_URL="$(asset_url "Perch-${VER_RE}${SUFFIX}\\.zip")"
SUM_URL="$(asset_url "Perch-${VER_RE}${SUFFIX}\\.zip\\.sha256")"
if [ -n "$TAG" ] && [ -z "$ZIP_URL" ] && [ -n "$SUFFIX" ]; then
  fail "Perch ${TAG#v} has no version for Intel Macs. Intel support starts with Perch 0.3."
fi
[ -n "$TAG" ] && [ -n "$ZIP_URL" ] && [ -n "$SUM_URL" ] || fail "the latest release doesn't have the files this installer expects."
say "Installing Perch ${TAG#v}…"
say "By installing Perch you agree to its terms of use: https://just-rice.github.io/perch/terms.html"

# 3. Download and check.
WORK="$(mktemp -d -t perch-install)"
CLOSED=0 # 1: this script has closed Perch and not opened it again
NEW=""
WAS="" # the Perch that was running, which can be another than $DEST
# However this ends (a full disk, a stopped script), a Perch that was running is opened again: nobody may be at this Mac, and
# without it nobody can reach it.
finish() {
  trap '' TERM HUP INT # (stopped in here, Perch would stay closed)
  rm -rf "$WORK" || true # (each step on its own: a failing one would end this before Perch is opened)
  [ -z "$NEW" ] || rm -rf "$NEW" || true
  if [ "$CLOSED" = 1 ] && [ "$OPEN" = 1 ]; then
    if [ ! -d "$DEST" ] && [ -d "$DEST.old" ]; then mv "$DEST.old" "$DEST" || true; fi
    # (macOS sometimes refuses for a moment after the last one has quit)
    for _ in 1 2 3 4 5; do open_perch && break; sleep 2; done
  fi
}
# Without this installer's own settings: `open` would pass them on to Perch, and to every update it runs.
open_perch() {
  local app="$DEST"
  if [ ! -d "$app" ] && [ -d "$WAS" ]; then app="$WAS"; fi
  env -u PERCH_VERSION -u PERCH_RELEASES_API open "$app"
}
trap finish EXIT
trap 'exit 143' TERM HUP
trap 'exit 130' INT
curl -fL --retry 3 --progress-bar -o "$WORK/Perch.zip" "$ZIP_URL" 2>/dev/null || curl -fsSL --retry 3 -o "$WORK/Perch.zip" "$ZIP_URL" ||
  fail "the download didn't finish. Try again."
curl -fsSL --retry 3 -o "$WORK/Perch.zip.sha256" "$SUM_URL" || fail "couldn't download the checksum."
EXPECTED="$(awk '{print $1; exit}' "$WORK/Perch.zip.sha256")"
ACTUAL="$(shasum -a 256 "$WORK/Perch.zip" | awk '{print $1}')"
[ -n "$EXPECTED" ] && [ "$EXPECTED" = "$ACTUAL" ] ||
  fail "the download doesn't match its checksum, so it was not installed. Try again later."

# 4. Unpack and check the signature.
ditto -x -k "$WORK/Perch.zip" "$WORK/unpacked"
NEW_APP="$WORK/unpacked/Perch.app"
[ -d "$NEW_APP" ] || fail "the download doesn't contain Perch.app."
codesign --verify --deep --strict "$NEW_APP" 2>/dev/null || fail "Perch's code signature is broken, so it was not installed."
[ "$(defaults read "$NEW_APP/Contents/Info" CFBundleIdentifier 2>/dev/null)" = "$BUNDLE_ID" ] || fail "that isn't Perch."

# 5. Install.
# -a matters: pgrep and pkill leave out their own ancestors unless asked, and Perch's "Update" runs this script from
# inside Perch, so without it Perch was never found, never quit, and kept running on files deleted from under it (no
# picture until it was restarted by hand).
perch_running() { pgrep -a -x Perch >/dev/null 2>&1; }
wait_for_exit() { # seconds
  local i=0
  while perch_running && [ "$i" -lt "$(($1 * 4))" ]; do sleep 0.25; i=$((i + 1)); done
  ! perch_running
}
# The Perch.app that is running, or nothing.
running_app() {
  local app
  app="$(ps -o comm= -p "$(pgrep -a -x Perch | head -n 1)" 2>/dev/null || true)"
  printf '%s' "${app%/Contents/MacOS/Perch}"
}
close_perch() { # asked to first, unless $1 is "now"
  # In the background: if macOS stops to ask whether this may control Perch, the steps below carry on regardless.
  if [ "${1:-}" != now ]; then
    osascript -e "tell application id \"$BUNDLE_ID\" to quit" >/dev/null 2>&1 &
    wait_for_exit 8 && return 0
  fi
  pkill -a -x Perch >/dev/null 2>&1 || true
  wait_for_exit 5 && return 0
  pkill -9 -a -x Perch >/dev/null 2>&1 || true
  wait_for_exit 3
}
# What a viewer reaches is the host inside Perch: the same one for ten seconds means this version starts. (One that can't
# is started again every 30 s.)
starts_well() {
  local i=0 same=0 pid last=""
  while [ "$i" -lt 180 ]; do
    pid="$(pgrep -a -f '/Perch\.app/Contents/Helpers/node ' | head -n 1 || true)"
    if [ -n "$pid" ] && [ "$pid" = "$last" ] && perch_running; then same=$((same + 1)); else same=0; fi
    [ "$same" -lt 10 ] || return 0
    last="$pid"; sleep 1; i=$((i + 1))
  done
  return 1
}
# An update goes where the running Perch is: with a second copy on this Mac, Spotlight may name that one first.
if [ -z "$DEST_DIR" ] && [ "$UPDATE" = 1 ] && perch_running; then
  RUNS="$(running_app)"
  if [ "${RUNS##*/}" = Perch.app ] && [ -d "$RUNS" ] && [ -w "$(dirname "$RUNS")" ]; then DEST_DIR="$(dirname "$RUNS")"; fi
fi
if [ -z "$DEST_DIR" ]; then
  EXISTING="$(mdfind "kMDItemCFBundleIdentifier == '$BUNDLE_ID'" 2>/dev/null | grep -E '/Perch\.app$' | grep -v "^$WORK" | head -n 1 || true)"
  if [ -n "$EXISTING" ] && [ -w "$(dirname "$EXISTING")" ]; then
    DEST_DIR="$(dirname "$EXISTING")"
  elif [ -w /Applications ]; then
    DEST_DIR="/Applications"
  else
    DEST_DIR="$HOME/Applications"
  fi
fi
mkdir -p "$DEST_DIR"
DEST="$DEST_DIR/Perch.app"

# macOS ties Screen Recording and Accessibility to who signed Perch. From another signer the update would have neither, and
# nobody away from this Mac could give them back.
signer() { codesign -d -r- "$1" 2>/dev/null | sed -n 's/^.*designated => //p' || true; }
if [ "$UPDATE" = 1 ] && [ -d "$DEST" ]; then
  SIGNER="$(signer "$DEST")"
  case "$SIGNER" in
    "" | cdhash*) ;; # (unsigned, or signed for that one copy only: nothing to keep)
    *) [ "$SIGNER" = "$(signer "$NEW_APP")" ] || fail "this Perch is signed by someone else than the one installed, so it was not installed." ;;
  esac
fi

# Copied beside the old one while that still runs: the copying is the part that takes time and can fail, and a Mac whose update
# was cut short in it was left without Perch (December 2026). What follows is two renames.
find "$DEST_DIR" -maxdepth 1 -name 'Perch.app.new.*' -cmin +60 -exec rm -rf {} + 2>/dev/null || true # (left by one cut short)
NEW="$DEST.new.$$"
ditto "$NEW_APP" "$NEW" || fail "couldn't copy Perch into $DEST_DIR. Is the disk full?"
# Belt and braces: make sure nothing marked the copy as downloaded.
xattr -dr com.apple.quarantine "$NEW" 2>/dev/null || true

if perch_running; then
  say "Closing the running Perch…"
  WAS="$(running_app)"
  CLOSED=1
  close_perch || fail "couldn't close the running Perch. Quit it from its menu bar icon, then try again."
fi

# Replace in place at the same path, so macOS keeps Perch's login item.
if [ -d "$DEST" ]; then rm -rf "$DEST.old"; mv "$DEST" "$DEST.old" || fail "couldn't move the old Perch aside."; fi
if ! mv "$NEW" "$DEST"; then
  if [ -d "$DEST.old" ]; then mv "$DEST.old" "$DEST"; fi
  fail "couldn't put Perch into $DEST_DIR."
fi
# An update keeps the old one until the new one is seen to run: nobody may be at this Mac.
WATCH=0
if [ "$UPDATE" = 1 ] && [ "$OPEN" = 1 ] && [ "$CLOSED" = 1 ] && [ -d "$DEST.old" ] && [ -x "$DEST/Contents/Helpers/node" ]; then WATCH=1; fi
[ "$WATCH" = 1 ] || rm -rf "$DEST.old"

say "Perch ${TAG#v} is installed in $DEST_DIR."
if [ "$OPEN" = 1 ]; then
  open_perch || { sleep 2; open_perch; } || [ "$WATCH" = 1 ] # (macOS sometimes refuses for a moment after the old one has quit)
  if [ "$WATCH" = 1 ] && ! starts_well; then
    close_perch now || true
    mv "$DEST" "$NEW" # (finish removes it, and opens the one before)
    mv "$DEST.old" "$DEST"
    fail "Perch ${TAG#v} didn't start, so the one before it is back."
  fi
  CLOSED=0
  rm -rf "$DEST.old"
  say "Perch is starting: look for its icon in the menu bar. Setup opens in your browser the first time."
fi
