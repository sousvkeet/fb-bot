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
# Bundle the server tree first, every time: builds 19-23 shipped stale src because this step was manual
# and got skipped, and the versionCode stamp then happily marked stale code as current.
bash "$HERE/scripts/copy-assets.sh"
# The bundled dashboard credentials live inside assets/app — which copy-assets.sh rebuilds from scratch —
# so regenerate them here: no build can ship without them, and no bundling can silently lose them.
if [ -f "$HERE/../.env" ]; then bash "$HERE/scripts/make-app-env.sh"; else echo "no .env at the repo root — this APK will generate its own dashboard password" >&2; fi
"$GRADLE" assembleRelease "$@"

echo
echo "APKs:"
ls -la "$HERE/app/build/outputs/apk/release/" | grep -E "\.apk$" || true