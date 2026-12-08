#!/usr/bin/env bash
# One-command external access: creates (or reuses) a small Multipass VM running android/scripts/relay.py,
# installs it as a service that survives reboots, and prints everything needed to finish in the app's
# dashboard (External access dialog, globe button next to Protection settings).
#
#   bash android/scripts/setup-relay-vm.sh
#
# Afterwards, in the dashboard: enable the relay, host = the printed VM IP, port = the tunnel port,
# token = the printed token. Browsers then open http://<VM-IP>:<public-port> and reach only this app.
#
# Environment overrides: MULTIPASS (binary), RELAY_VM (name), TUNNEL_PORT, PUBLIC_PORT.
set -euo pipefail
# git-bash rewrites POSIX-looking arguments (/tmp/x, and the path half of "instance:/path") into Windows
# paths before they ever reach multipass; on MSYS shells these two variables make arguments pass through
# verbatim. On Linux/mac they are inert.
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
MP="${MULTIPASS:-multipass}"
NAME="${RELAY_VM:-autorelay}"
TUNNEL_PORT="${TUNNEL_PORT:-2222}"
PUBLIC_PORT="${PUBLIC_PORT:-8080}"
TOKEN_FILE="$ROOT/.relay-token"

command -v "$MP" >/dev/null 2>&1 || { echo "multipass not found on PATH (override with MULTIPASS=/path/to/multipass)" >&2; exit 1; }

if ! "$MP" info "$NAME" >/dev/null 2>&1; then
  echo "launching VM '$NAME' (first time downloads an Ubuntu image — this takes a while)…"
  "$MP" launch 24.04 --name "$NAME" --cpus 1 --memory 512M --disk 4G
fi
"$MP" start "$NAME" >/dev/null 2>&1 || true

# The token is the app's credential on the tunnel port; generate it once and keep it here.
if [ ! -s "$TOKEN_FILE" ]; then
  head -c 16 /dev/urandom | od -An -v -tx1 | tr -d ' \n' > "$TOKEN_FILE"
  echo "generated a relay token (kept in $TOKEN_FILE)"
fi
TOKEN="$(tr -d '\r\n' < "$TOKEN_FILE")"

echo "installing relay.py into '$NAME' as a service…"
# Relative source on purpose: a converted absolute one arrives as "C:/…" and multipass reads "C:" as an
# instance name ("Cannot specify an instance name for both source and destination").
(cd "$HERE" && "$MP" transfer relay.py "$NAME:/tmp/relay.py")
"$MP" exec "$NAME" -- sudo install -D -m 0755 /tmp/relay.py /usr/local/lib/autorelay/relay.py
UNIT=$(cat <<UNIT
[Unit]
Description=Auto-Forward reverse tunnel relay
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/bin/python3 /usr/local/lib/autorelay/relay.py --tunnel-port $TUNNEL_PORT --public-port $PUBLIC_PORT --token $TOKEN
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT
)
# Single-line remote command on purpose: piping a multi-line heredoc into `multipass exec` leaves the
# remote command waiting on a stdin that never closes, and the script hangs there.
B64=$(printf '%s' "$UNIT" | base64 -w0)
"$MP" exec "$NAME" -- sudo bash -c "echo $B64 | base64 -d > /etc/systemd/system/autorelay.service && systemctl daemon-reload && systemctl enable --now autorelay >/dev/null 2>&1"

IP="$("$MP" exec "$NAME" -- hostname -I | awk '{print $1}')"
cat <<DONE

Relay is up in VM '$NAME'.

  Browsers open:   http://$IP:$PUBLIC_PORT
  App settings:    dashboard → External access (globe button beside Protection)
                     enable:  on
                     host:    $IP
                     port:    $TUNNEL_PORT
                     token:   $TOKEN

Only this app's dashboard travels the tunnel — no other port on the device opens.
The VM starts with the machine; if it is ever stopped, 'multipass start $NAME' brings the relay back.
DONE