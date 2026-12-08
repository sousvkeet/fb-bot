# The Android app

Runs the whole server — Telegram forwarding, the dashboard, everything — **on the phone itself**, as one
installable APK. No computer, no hosting: the app embeds a Node.js runtime, starts the unmodified server
inside it on `127.0.0.1:3000`, and shows its dashboard in a WebView.

```
┌────────────────────────────── APK ──────────────────────────────┐
│  MainActivity (WebView → http://127.0.0.1:3000 dashboard)      │
│  NodeService (foreground service, survives the screen off)     │
│    └─ libnodeglue.so (JNI: node::Start, logs → logcat)         │
│         └─ libnode.so (embedded Node.js 18.20.4 runtime)       │
│              └─ assets/app = the server: src/ public/           │
│                 node_modules/ bootstrap.mjs  → extracted to     │
│                 /data/data/…/files/app on first launch          │
│  persistent state → /data/data/…/files/data (store.json,        │
│    .secret, sessions, activity, backups — never touched by      │
│    an app update)                                               │
└─────────────────────────────────────────────────────────────────┘
```

The Node runtime is [nodejs-mobile](https://github.com/nodejs-mobile/nodejs-mobile) v18.20.4 (the current
official Android build). Because that predates the server's Node 22 assumptions, three small compatibility
shims live in the server source — each is a no-op on desktop Node 22+:

| File | Shim | Why |
| --- | --- | --- |
| `src/db.js` | falls back to a JSON-file store (`JsonDb`) when `node:sqlite` is missing | `node:sqlite` needs Node 22.5+; the JSON fallback has the same crash-safe semantics for the two tiny tables |
| `src/config.js` | `process.loadEnvFile` polyfill | needs Node 20.12+ |
| `src/facebookBrowser.js` | `puppeteer-core` imported lazily, per post | it needs Node 22+ **and** a Chrome binary; a phone has neither, so Facebook *browser posting* reports a plain error instead of breaking startup |

`android/bootstrap.mjs` is the entry point: it points `DATA_DIR` at persistent storage, pins the server to
loopback, and boots `src/index.js` unchanged.

## Build

Prerequisites (all were present on the machine this was built with):

- Android SDK + NDK (built with platform 35, build-tools 35, NDK 28.2.13676358)
- Gradle 8.7 (or use `./gradlew` — the wrapper is committed)
- The nodejs-mobile Android release, extracted **outside** the repo:
  [v18.20.4 → `nodejs-mobile-v18.20.4-android.zip`](https://github.com/nodejs-mobile/nodejs-mobile/releases/tag/v18.20.4)
  (here: `C:\Users\Admin\Desktop\fb-android-deps\extracted`; override with `NODEJS_MOBILE_DIR`)
- `npm install` done once in the repo root (the bundler copies `node_modules`)

From this `android/` directory, in order:

```bash
bash scripts/setup-deps.sh    # one-time: headers + libnode.so + libc++_shared.so into the project
bash scripts/build-native.sh  # compiles app/src/main/cpp/node-glue.cpp → libnodeglue.so per ABI
bash scripts/build-tailscale.sh # (optional) the embedded tailnet sidecar: android/go-tailscale (Go,
                              # tailscale tsnet) → libtsnetgo.so per ABI + the JNI glue; needs Go
                              # (GO_DIR to point at it) and grows the APK by the library size
bash scripts/copy-assets.sh   # bundles src/ public/ node_modules/ bootstrap.mjs into assets/app, then
                              # patches path-to-regexp's \p{ID_Start} regexes — libnode's V8 cannot parse
                              # them (scripts/patch-bundle.cjs explains; idempotent, fails loudly if a
                              # dependency update changes the shape it matches)
bash scripts/build-apk.sh     # gradle assembleRelease → app/build/outputs/apk/release/*.apk
```

Output:

- `app-arm64-v8a-release.apk` — **for the phone** (every current Android phone is arm64)
- `app-x86_64-release.apk` — for emulators

Signing uses `android/keystore/release.keystore` (password in `gradle.properties`). **Back both up** — an
update signed with a different key is a different app as far as the phone is concerned.

## Install on the phone

1. Copy `app-arm64-v8a-release.apk` to the phone (USB, Drive, whatever) and open it.
2. Allow "install unknown apps" for the app that opened it (Android will ask).
3. First launch takes about a minute: the app extracts its bundled server into internal storage while the
   status screen shows progress. After that it starts like any app.

What happens on first launch:

- the server boots in development mode and **generates its own secrets**;
- a dialog shows the dashboard sign-in (`admin` + the generated password) — the dashboard then signs in
  **automatically**, so you normally never type it;
- Android is asked once to exempt the app from battery optimization — say yes, or the bot stalls when the
  screen is off and doze kicks in.

Afterwards: add your Telegram accounts (Social-style *Add account* flow — QR needs a second device to scan
with, or use phone-number login on the phone itself), and create rules exactly as on the desktop.

## Keeping the bot alive

- A persistent notification ("Auto-Forward bot — Running") is the source of truth; tap it to open the
  dashboard, and it carries **Stop** (and **Restart** once stopped) actions.
- The service is `START_STICKY`: if Android reclaims it, it comes back. If the server process crashes, it
  auto-restarts up to 3 times per 10 minutes, then parks with a Restart button instead of looping.
- "Stop" ends the app process (the embedded runtime has no other off switch) — start it again from the
  launcher; accounts and rules are all still there.

## What works on the phone / what doesn't

| Works | Doesn't |
| --- | --- |
| Telegram accounts, rules, forwarding, copy-between-accounts | **Posting to Facebook** — that drives a real Chrome via puppeteer, and a phone has no Chrome. The dashboard says so plainly instead of hanging. |
| Dashboard (all tabs), light/dark, live feed | Back-filling history (same as any install — only messages that arrive while running are forwarded) |
| Amazon link tab (fetch-based) | |
| Facebook cookie connect (Social tab) — logins are kept alive by the HTTP keep-alive | |
| QR + phone-code login | |

## The app's own settings

The phone shell is not just a WebView: a slim native status bar under the dashboard shows the bot's state
(green/red dot, uptime, "via relay" when the tunnel is connected) and a gear opens a native **Settings**
screen, built in the dashboard's visual language (same palette, cards, switches, buttons). It holds the
options a phone app is expected to have:

- **Bot** — live state, uptime, connected-account count, and Start / Restart / Stop (the service keeps
  running either way; Stop ends the process, which is the embedded runtime's only off switch)
- **Dashboard sign-in** — the generated credentials, show/hide and copy
- **External access** — the relay switch, host, port and token, plus whether the tunnel is connected;
  saving writes the same settings the dashboard's dialog writes (`/api/settings/tunnel`)
- **Device** — battery-optimization and notification state with the one-tap fixes
- **Server** — app/node versions, and a button that copies the last 300 server log lines (logcat tag NODEJS)

The screen talks to the server it is showing: state from the unauthenticated `/healthz`, relay settings
through the authenticated API (it signs itself in with the same generated credentials the dashboard uses).

## External access (relay)

By the app listens on its own loopback only — nothing outside the device can reach it, and that is deliberate.
When you *do* want the dashboard from another machine, without opening the whole device to the network, the
app carries a reverse tunnel:

```bash
bash android/scripts/setup-relay-vm.sh
```

That creates a small Multipass VM (`autorelay`, 1 CPU / 512 MB) running `android/scripts/relay.py` as a
systemd service that survives reboots, and prints everything needed to finish:

1. In the dashboard: **External access** (the globe button beside Protection) → enable, host = the printed
   VM IP, port = the tunnel port, token = the printed token. The app dials the relay and holds that one
   connection open; it reconnects by itself after network changes.
2. Browsers open `http://<VM-IP>:<public-port>` (default 8080). The relay pairs each of those connections
   with the open tunnel, so **only this app's dashboard is reachable through it** — no other port on the
   device moves. The relay checks the token, so the tunnel port is not an open door either.

The tunnel is off until you turn it on, and its settings live in the store (`settings.tunnel`) like every
other setting. The token is kept in `android/.relay-token` (git-ignored); delete it to rotate — the relay
and the app settings must then be updated together. If the VM is ever stopped, `multipass start autorelay`
brings the relay back and the app reconnects on its own.

## Tailscale (direct, no relay)

Two ways for a peer on your tailnet to reach the dashboard straight on the phone's own 100.x address. The
relay above stays for access from outside the tailnet; the two are independent of it and of each other.

### Embedded client: paste an auth key in the app (recommended)

The APK carries its own Tailscale client — `android/go-tailscale`, the tailscale `tsnet` package compiled
per ABI into `libtsnetgo.so` and reached through a JNI glue library (Android refuses to exec() binaries out
of app data, but dlopen of jniLibs is fine — the same shape as the Node runtime). In the app's settings
(Settings → Tailscale) paste a tailnet auth key (admin console → Keys → Add key) and the app joins the
tailnet **by itself** on every launch: no Tailscale app on the phone, no relay, no computer in the middle.
Peers open `http://<the phone's 100.x>:3000` straight to it.

- The sidecar listens on :3000 **inside tsnet's userspace network stack** and forwards every connection to
  the server on 127.0.0.1:3000. No TUN device, no root — and it never collides with the device-level mode
  below, which watches for a real interface and tsnet deliberately creates none.
- Node identity persists in `files/tailscale-state` (tsnet's FileStore), so the tailnet sees the same node
  across restarts. The auth key lives in `files/.tailscale-key` — same trust model as `.dashboard-password`.
  "Remove key" in settings stops the sidecar until a new key is saved.
- Built by `bash android/scripts/build-tailscale.sh` (needs Go; a newer toolchain than the one installed is
  downloaded automatically). **arm64 only** — Go has no library buildmode for android/x86_64, so the
  emulator APK omits the sidecar and its settings card says "not in this build" plainly instead of failing.
- **Device sandbox caveat, verified on a real phone (2026-12-08):** joining makes the Go client read the
  kernel netlink interface table, and some Android app sandboxes deny that (`netlinkrib: permission
  denied`) even though the identical probe succeeds as the shell user — no app-visible flag lifts it, and a
  VpnService does not change the SELinux domain. On such a device the settings card names the reason and
  points at the two working doors (device-level, relay); the embedded client keeps working wherever the
  sandbox allows it.
- The status bar appends "· tailnet" once the join lands; the card shows the address and a copy button.

### Device-level: let the Tailscale app sign the phone in

When the phone itself is on a tailnet — the Tailscale app signs the device in, once — the dashboard does not
need the relay to be reachable from the rest of the tailnet. In the app's settings (Settings → Tailscale)
turn on "Serve the dashboard on this device's Tailscale address": a second listener appears on the device's
own 100.x address and peers open `http://100.x:3000` directly. The loopback listener never moves, so adb
forwards, the WebView and everything local are unaffected, and when tailscale goes away the extra listener
goes away with it. (The embedded client above takes the screen while a key is set; the two never run at
once.)

- Implemented in `src/tailnet.js`: it watches the interfaces for an address in 100.64.0.0/10, adds and
  removes the listener as tailscale comes and goes, and the setting is re-read on that same watch — no
  restart needed either way.
- `/healthz` reports both facts: `tailnet` (does this device have a tailnet address) and `tailnetServing`
  (is the dashboard actually on it right now). The settings screen distinguishes serving / on-but-not-up /
  interface-present-but-off / nothing, and the status bar appends "· tailnet" only when really serving.
- Off by default, like the relay. The two are independent: the relay covers access from outside the
  tailnet, tailscale covers direct access from inside it.

## Data, secrets, backups

Everything persistent lives in the app's private storage: `files/data/` —

- `store.json` — accounts, rules, settings (sessions encrypted with `.secret`)
- `.secret` — **the key that encrypts saved Telegram sessions. Lose it and every account must log in again.**
- `.dashboard-password` — the generated dashboard sign-in
- `fwd.sqlite.json` — activity history + pending forward queues (the JSON fallback for `node:sqlite`)
- `backups/` — the server's own periodic backups of `store.json`

To copy your PC's `data/` over (or take the phone's off), pull/push it while the bot is stopped; without a
cable, the in-app export can be added later — the files are plain JSON except the encrypted blobs.

## Debugging

- Server logs (the pretty logger + `console.log`) go to logcat tag `NODEJS`:
  `adb logcat -s NODEJS` — plus `NodeService`, `AssetExtractor` for app-side events and `AppPoll` for
  why the readiness probe is (or isn't) seeing the server.
- WebView remote debugging is enabled: `chrome://inspect` in desktop Chrome sees the dashboard.
- The exact server stack was verified on desktop under **Node 18.20.4** (same major as the embedded
  runtime): full boot, dashboard, sign-in, state APIs, and the JSON storage fallback. It was then verified
  **on a device** — MuMu emulator, Android 12 x86_64: extraction, boot, `/healthz`, dashboard render,
  auto-filled sign-in (`POST /api/session` 200) and the credentials dialog all observed working.
- The Android layers (service/WebView/JNI) follow the same pattern nodejs-mobile's own React Native
  wrapper uses.

## Known caveats

- **APK size** (~75 MB) — the Node runtime is 60 MB of that. One APK per ABI keeps it that way.
- Devices with **16 KB memory pages** (a few 2025+ Android 15/16 devices) may refuse the prebuilt
  `libnode.so`, which is 4 KB-aligned; upstream's 16 KB fix branch has no released binaries yet. Most
  phones in the wild are 4 KB and unaffected.
- The bundle excludes the puppeteer chain (`puppeteer-core`, `chromium-bidi`, `devtools-protocol`, `zod`,
  `@puppeteer`) and `.bin` shims; `bufferutil`/`utf-8-validate` **are** kept — gramjs' websocket requires
  them, and they fall back to their bundled pure-JS implementations on Android automatically.
- **libnode's V8 rejects Unicode property escapes** (`\p{ID_Start}`) at parse time, unlike desktop Node 18
  with the same major version — regex literals compile when the module is parsed, so no try/catch can save
  a bad one. `copy-assets.sh` therefore rewrites the three identifier regexes in the bundled
  `path-to-regexp` to ASCII-identifier stand-ins (`scripts/patch-bundle.cjs`); the app's routes are all
  ASCII, so behaviour is identical. If a future dependency bumps path-to-regexp or adds another
  Unicode-property regex, the patch asserts on the expected shape and tells you instead of misbehaving.
- **A system-wide HTTP proxy breaks naive readiness probes**: MuMu ships one (`10.0.2.2:8888`), and
  `HttpURLConnection` happily sends loopback requests through it. The health probe connects with
  `Proxy.NO_PROXY`; the WebView is unaffected because Chromium bypasses proxies for localhost itself.
- Rebuilding after a server change = re-run `copy-assets.sh` + `build-apk.sh` (bump `versionCode` in
  `app/build.gradle` so the phone re-extracts the new bundle).