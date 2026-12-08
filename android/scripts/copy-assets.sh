#!/usr/bin/env bash
# Assembles the server bundle that ships inside the APK (app/src/main/assets/app): the unmodified server
# source, the dashboard, its dependencies and bootstrap.mjs.
#
# Excluded from node_modules on purpose:
#   - the puppeteer-core chain (puppeteer-core, chromium-bidi, devtools-protocol, zod, @puppeteer): it
#     drives a desktop Chrome and needs Node 22+; a phone has neither. src/facebookBrowser.js imports it
#     lazily and reports a plain-language error if it is absent, so everything else is unaffected.
#   - .bin: CLI shims for desktops; nothing on the phone executes them.
# Kept even though they are native addons: bufferutil / utf-8-validate (gramjs' websocket requires them
# unguarded). They ship pure-JS fallbacks that node-gyp-build selects automatically when no prebuild
# matches the platform — which is exactly what happens on Android.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)" # android/
ROOT="$(cd "$HERE/.." && pwd)"                          # repo root
ASSETS="$HERE/app/src/main/assets/app"

[ -d "$ROOT/node_modules" ] || { echo "run npm install in the repo root first" >&2; exit 1; }

rm -rf "$ASSETS"
mkdir -p "$ASSETS/node_modules"
cp "$ROOT/package.json" "$ASSETS/"
cp -r "$ROOT/src" "$ASSETS/src"
cp -r "$ROOT/public" "$ASSETS/public"
cp "$HERE/bootstrap.mjs" "$ASSETS/bootstrap.mjs"
cp -r "$ROOT/node_modules/." "$ASSETS/node_modules/"

cd "$ASSETS/node_modules"
rm -rf .bin puppeteer-core chromium-bidi devtools-protocol zod @puppeteer

# path-to-regexp's \p{ID_Start} regexes do not parse on the embedded libnode's V8 — swap them for
# ASCII-identifier stand-ins (scripts/patch-bundle.js explains; the patch is idempotent).
node "$HERE/scripts/patch-bundle.cjs"

echo "assets ready: $(du -sm "$ASSETS" | cut -f1) MB in $ASSETS"