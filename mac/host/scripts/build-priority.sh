#!/bin/bash
# Builds host/node/native/priority.c, for Apple silicon and Intel in one file.
# Usage: build-priority.sh [output]   (default: host/node/native/build/perch-priority.node, where a host run from
# source looks for it)
set -euo pipefail
NATIVE="$(cd "$(dirname "$0")/../node/native" && pwd)"
OUT="${1:-$NATIVE/build/perch-priority.node}"
mkdir -p "$(dirname "$OUT")"
clang -O2 -Wall -Werror -arch arm64 -arch x86_64 -mmacosx-version-min=13.0 -bundle -o "$OUT" "$NATIVE/priority.c"
