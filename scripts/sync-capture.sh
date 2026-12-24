#!/usr/bin/env bash
# The React Native module ships copies of the code that watches the system for
# automatic events. The originals are in the Swift and Kotlin SDKs and are the
# only place to change it: run this after each change there.
#
#   scripts/sync-capture.sh            copies the originals over the copies
#   scripts/sync-capture.sh --check    changes nothing, fails unless they agree
#
# With --from DIR the originals come from another checkout of this repo.
set -euo pipefail

usage() {
  echo "usage: scripts/sync-capture.sh [--check] [--from DIR]" >&2
  exit 2
}

check=false
root="$(cd "$(dirname "$0")/.." && pwd)"
from="$root"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) check=true ;;
    --from)
      [[ $# -ge 2 ]] || usage
      from="$(cd "$2" && pwd)"
      shift
      ;;
    *) usage ;;
  esac
  shift
done
cd "$root"

fresh="$(mktemp -d)"
trap 'rm -rf "$fresh"' EXIT
mkdir "$fresh/ios" "$fresh/android"
cp "$from"/swift/Sources/RevenueHog/Capture/*.swift "$fresh/ios/"
for file in "$from"/kotlin/revenuehog-android/src/main/kotlin/com/revenuehog/android/capture/*.kt; do
  # The package is the one line that has to differ.
  sed 's/^package com\.revenuehog\.android\.capture$/package dev.revenuehog.reactnative.capture/' \
    "$file" > "$fresh/android/$(basename "$file")"
done

status=0
sync() { # fresh copies, their place in the React Native SDK
  if $check; then
    # Also finds files that are missing or that nobody has any more.
    diff -r -x .DS_Store "$1" "$2" >&2 || status=1
  else
    rm -rf "$2"
    mkdir -p "$2"
    cp "$1"/* "$2/"
  fi
}
sync "$fresh/ios" react-native/ios/Capture
sync "$fresh/android" react-native/android/src/main/java/dev/revenuehog/reactnative/capture

if [[ $status -ne 0 ]]; then
  echo "sync-capture: the copies differ, run scripts/sync-capture.sh" >&2
elif $check; then
  echo "sync-capture: the copies agree"
else
  echo "sync-capture: copied"
fi
exit $status
