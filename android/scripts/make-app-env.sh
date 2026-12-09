#!/usr/bin/env bash
# Bundle the dashboard credentials into the APK's asset tree as app/.env.
#
# The server's config loads .env from its own root — on the phone that is the extracted app directory —
# so with these two lines present the phone's dashboard signs in with DASHBOARD_USER / DASHBOARD_PASSWORD
# instead of generating its own password on first run. The settings screen shows the same pair.
#
# Only the DASHBOARD_* lines are copied: the full .env also carries the Telegram token and friends, and
# a downloadable APK must not ship those. The asset lives under assets/app/, which is already gitignored,
# so the secret stays out of the repo — run this script after changing .env and before building an APK.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="$ROOT/.env"
DST="$ROOT/android/app/src/main/assets/app/dashboard-env" # dotless: APK asset packaging drops dotfiles

[ -f "$SRC" ] || { echo "no .env at $SRC — copy .env.example and set DASHBOARD_USER/DASHBOARD_PASSWORD" >&2; exit 1; }
grep -E '^DASHBOARD_(USER|PASSWORD)=' "$SRC" > "$DST.tmp" || { echo "no DASHBOARD_* lines in $SRC" >&2; rm -f "$DST.tmp"; exit 1; }
grep -q '^DASHBOARD_USER=' "$DST.tmp" && grep -q '^DASHBOARD_PASSWORD=' "$DST.tmp" \
  || { echo "both DASHBOARD_USER and DASHBOARD_PASSWORD are required" >&2; rm -f "$DST.tmp"; exit 1; }
# optional: a Chrome elsewhere on the tailnet for devices without a browser of their own
grep -E '^FB_CDP_URL=' "$SRC" >> "$DST.tmp" || true
mv "$DST.tmp" "$DST"
echo "wrote $DST ($(wc -l < "$DST") lines) — rebuild the APK to ship it"