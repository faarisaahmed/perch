#!/bin/bash
# Puts Perch.app in a disk image people can download and open: double-click the .dmg, drag Perch onto the
# Applications shortcut beside it, and open it from Applications.
#
#   host/scripts/make-dmg.sh <Perch.app> <out.dmg>
#
# The image is compressed (UDZO), read-only, and named "Perch" when mounted. The app inside keeps whatever signature
# it already has (Perch's own certificate in a release), so macOS keeps its Screen Recording and Accessibility
# permissions across updates whichever way Perch was installed. The image itself isn't signed or notarized: see
# docs/installers.md for what a downloaded copy shows the first time it opens, and what signing would change.
# Uses only tools every Mac has (hdiutil, ditto).
set -euo pipefail

APP="${1:?usage: make-dmg.sh <Perch.app> <out.dmg>}"
OUT="${2:?usage: make-dmg.sh <Perch.app> <out.dmg>}"
die() { printf 'make-dmg: %s\n' "$*" >&2; exit 1; }

[ -d "$APP/Contents/MacOS" ] || die "$APP isn't an app"
[ "$(basename "$APP")" = "Perch.app" ] || die "$APP should be called Perch.app"

STAGE="$(mktemp -d -t perch-dmg)"
trap 'rm -rf "$STAGE"' EXIT
ditto "$APP" "$STAGE/Perch.app"
ln -s /Applications "$STAGE/Applications"

mkdir -p "$(dirname "$OUT")"
rm -f "$OUT"
# hdiutil now and then fails with "Resource busy" on a busy machine (GitHub's Macs especially): try again.
for try in 1 2 3; do
  if hdiutil create -volname Perch -srcfolder "$STAGE" -fs HFS+ -format UDZO -imagekey zlib-level=9 -ov "$OUT" >/dev/null; then
    break
  fi
  [ "$try" = 3 ] && die "hdiutil couldn't make $OUT"
  sleep 5
done
hdiutil verify "$OUT" >/dev/null || die "$OUT doesn't verify"
printf 'make-dmg: %s (%s)\n' "$OUT" "$(du -h "$OUT" | cut -f1)"
