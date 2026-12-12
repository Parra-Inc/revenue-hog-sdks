#!/usr/bin/env bash
# Fails unless every place that states the SDK version agrees. The three SDKs
# share one version number (see CHANGELOG.md), and each sends it to the
# server in the X-RevenueHog-SDK header, so a missed bump mislabels traffic.
set -euo pipefail
cd "$(dirname "$0")/.."

extract() { # file, sed -E expression that prints the version
  local value
  value=$(sed -nE "$2" "$1" | head -n 1)
  if [[ -z "$value" ]]; then
    echo "check-versions: no version found in $1" >&2
    exit 1
  fi
  printf '%s' "$value"
}

declare -a names values
add() { names+=("$1"); values+=("$2"); }

add "swift/Sources/RevenueHog/SDKContext.swift (RevenueHog.sdkVersion)" \
  "$(extract swift/Sources/RevenueHog/SDKContext.swift 's/.*static let sdkVersion = "([^"]+)".*/\1/p')"
add "kotlin/revenuehog-android/build.gradle.kts (version)" \
  "$(extract kotlin/revenuehog-android/build.gradle.kts 's/^version = "([^"]+)".*/\1/p')"
add "react-native/package.json (version)" \
  "$(extract react-native/package.json 's/^  "version": "([^"]+)".*/\1/p')"
add "react-native/package-lock.json (version)" \
  "$(extract react-native/package-lock.json 's/^  "version": "([^"]+)".*/\1/p')"
add "react-native/src/version.ts (SDK_VERSION)" \
  "$(extract react-native/src/version.ts "s/.*SDK_VERSION = '([^']+)'.*/\1/p")"
add "swift/README.md (install line)" \
  "$(extract swift/README.md 's/.*revenue-hog-sdks", from: "([^"]+)".*/\1/p')"
add "kotlin/README.md (install line)" \
  "$(extract kotlin/README.md 's/.*revenuehog-android:([0-9][^"]*)".*/\1/p')"

expected="${values[0]}"
status=0
for i in "${!names[@]}"; do
  if [[ "${values[$i]}" != "$expected" ]]; then
    echo "check-versions: ${names[$i]} is ${values[$i]}, expected $expected" >&2
    status=1
  fi
done
if [[ $status -eq 0 ]]; then
  echo "check-versions: all ${#names[@]} sources say $expected"
fi
exit $status
