#!/usr/bin/env bash
# Builds the signed APKs (one per ABI) with the Gradle on this machine.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)" # android/
GRADLE="${GRADLE_BIN:-/c/gradle-8.7/bin/gradle}"

if [ ! -x "$GRADLE" ]; then
  echo "gradle not found at: $GRADLE — set GRADLE_BIN, or use ./gradlew from android/" >&2
  exit 1
fi

cd "$HERE"
"$GRADLE" assembleRelease "$@"

echo
echo "APKs:"
ls -la "$HERE/app/build/outputs/apk/release/" | grep -E "\.apk$" || true