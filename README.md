# Telegram Auto-Forward

Forward messages automatically between Telegram chats, using **your own accounts** (not a bot).
Log in with a **QR code** or a **phone-number code** — nothing else — and connect as many accounts as you like.
Accounts are saved, so they reconnect on every restart.

## Quick start (development)

```bash
npm install
npm run setup            # creates .env with fresh secrets (or: cp .env.example .env)
npm start
```

Open http://localhost:3000 and sign in with the user ID and password printed in the terminal
(the user is `admin`; the generated password is saved in `data/.dashboard-password`). The first time, the dashboard
offers a one-time Telegram setup — see below.
**Deploying for real? See [Production](#production).**

## No app ID / hash to paste

Telegram does not allow *any* user-account login (QR or phone code) without an application API ID + hash — it is how
Telegram identifies the app. Telegram Web has its own built in; every other app needs credentials issued to its owner.
So the app gets *your own* ones for you, once, with no copy-paste:

1. Open the dashboard. A **One-time Telegram setup** card appears.
2. Click **Set up automatically**, enter your phone number, and type the login password Telegram sends to your Telegram app.
3. The server signs in to `my.telegram.org` with it — exactly what you would do in a browser — and registers an app called
   “Telegram Auto-Forward” on your account (or reuses the one you already have). The credentials are saved **encrypted**
   in the data directory. The password is used once and never stored.

From then on everyone just logs in with a QR code or phone number — nobody is ever asked for an app ID or hash again.

- **It is not guaranteed to work.** It drives `my.telegram.org`'s web pages, which are not a documented API: Telegram can change
  them (it redesigned the apps page in 2026: the id and hash moved into `data-*` attributes, which the parser handles), or refuse
  servers/VPNs and new or flagged accounts when registering an app. Then you get a plain-language message, a **Details** line
  (which step, HTTP status, page title, a scrubbed snippet — never a secret) that makes the problem easy to report, and
  **Enter app ID and hash manually** (or use `.env`).
- **Using `.env` still works** (`TELEGRAM_API_ID` / `TELEGRAM_API_HASH`, set both) and always wins over the dashboard.
- It is only offered when no credentials come from `.env`, and never replaces credentials while accounts are connected.
- It deliberately does **not** use another app's public credentials (e.g. Telegram Desktop's): that breaks Telegram's API terms
  and gets the accounts you log in flagged.

## The dashboard

- **Status first.** The page opens with one plain sentence about the state of things ("Forwarding on 3 routes across 2 accounts", or "Carol needs to log in again", or "Alice is waiting out a Telegram limit") instead of a wall of numbers.
- **Routes as flows.** Each route shows its source chats, an arrow and its destination chats, with its filters beneath. When a message is really forwarded, a dot travels along the arrow once. That is the only ambient motion.
- **Activity as a chat.** Forwards appear as message bubbles with Telegram's double tick; waiting, dropped and failed messages say why.
- **Two tabs.** *Forwarding* is the page above; *Amazon links* is the affiliate-link converter (see below). Each has its own address (`#/` and `#/amazon`), so you can bookmark either.
- **Light, dark or system**, remembered per browser; keyboard friendly; works down to phone width; honours reduced-motion.
- **No CDN, no build step, nothing from outside.** Fonts and icons are served by the app itself, which is what the strict Content-Security-Policy requires.

## Logging in

| Method | Flow |
| --- | --- |
| **QR code** | *Add account* → scan the QR in Telegram: **Settings → Devices → Link Desktop Device**. The code refreshes automatically. |
| **Phone number** | Enter the number (international format) → enter the code Telegram sends (usually to your other Telegram app) → if the account has two-step verification, enter the cloud password. |

Phone numbers that aren't registered on Telegram are rejected — this app never creates accounts.
The session shows up in Telegram under **Settings → Devices** as *Telegram Auto-Forward*, where you can also revoke it.
*Remove* in the dashboard logs that session out of Telegram too.

## Rules

A rule = **account + source chats → destination chats**, with:

- **Forward** (shows "Forwarded from …") or **Copy** (same content, original sender hidden)
- keyword filters (*only if it contains* / *skip if it contains*, case-insensitive) and a content filter (everything / text only / media only)
- albums stay grouped; formatting and media are preserved (done server-side by Telegram, nothing is downloaded)

Rules apply instantly — no restart. Sources/destinations can be channels, groups, users, bots, or *Saved Messages*.

Limits worth knowing:

- Chats with **"Restrict saving content"** can't be forwarded; the failure is shown in *Recent activity*.
- Forwarding chains/cycles (A→B plus B→C, or A→B plus B→A) are rejected when you save the rule.
  Messages this app posts are never re-forwarded.
- You need permission to post in the destination (admin for channels). The picker marks likely read-only chats.
- Only messages that arrive **while the app is running** are forwarded (no back-fill).
- Forwarding between your own chats/channels is fine; bulk spamming gets accounts limited by Telegram whatever this app does.

### Copy to another account

A route normally reads and posts with the same account. In the route editor, **Post with** lets one account read the messages
and a *different* account post the copies, for example into a chat that only the second account can see (a bot you started from it,
a private channel it administers).

- It is always a **copy**. Telegram can't show "Forwarded from" for a message the other account never received.
- **Text keeps its formatting** (bold, links…). **Photos, videos, files, voice notes and albums** are downloaded by the reading account
  and uploaded again by the posting one, up to `CROSS_ACCOUNT_MAX_MB` (default 25). Polls, locations, contacts, dice and
  self-destructing media can't be copied: they show up as *Failed* in Recent activity, with that reason.
- **Media arrives as the same kind of message.** A video stays a playable video (same length, size and caption, and its preview
  picture), and GIFs, round videos, voice notes and music keep playing in Telegram. Only real files (PDF, zip…) are sent as files.
  A video that is bigger than `CROSS_ACCOUNT_MAX_MB` is refused with that reason; raise the limit if you forward long videos
  (each file is held in memory while it is copied).
- The **posting account's** anti-ban limits pace the sends; a rate limit while *downloading* slows the reading account instead.
- Both accounts must be connected. Removing either one deletes the routes that use it.
- A circle through shared chats (A posts into a channel that B reads and posts back into one that A reads) is refused when you save the route.

### Nothing is forwarded?

Each running account's card in the dashboard says what Telegram has actually delivered to it since the app started
(only chat names, never message text):

- **"No new messages received yet"**: nothing has arrived. Send a fresh message in a watched chat and look again.
  If it stays empty, press *Reconnect* in the account's menu. Remember the app only forwards messages that arrive while it runs.
- **"Last message … from X, which no route watches"**: messages do arrive, but from a chat that isn't a *source* of any route
  (a bot's chat and the channel it posts in are different chats). Edit the route and pick the right source.
- **A yellow box on the route: "X is writing to B, but this route reads on A"**: the most common mix-up with several accounts.
  A chat with a bot or a person exists *per account*, so the messages reach the account you talked to it from, not the one the
  route reads on. Two one-click fixes:
  **Read on B, post with A** keeps everything as it is and only changes where messages are read (A then posts a copy, see
  *Copy to another account*). **Move the whole route to B** also moves the posting; B must be able to see every destination
  chat, and a bot only exists for an account that has started it, so open it from B in Telegram and press *Start* if it refuses.
  Or simply message the bot from account A instead.
- **"Last message … from X"** and the route still shows *0 forwarded*: look at *Recent activity*. A failure there carries the reason
  (no permission to post, "restrict saving content", rate limit).
- Set `LOG_LEVEL=debug` to also log, per message, which chat it came from and whether a route matched (never the text).

## Amazon affiliate links

The dashboard has two tabs: **Forwarding** and **Amazon links**. The second one turns any Amazon link into one that carries *your*
Associates tag — and reads a whole product from a product link.

1. Open **Amazon links** and save your tag (the Store ID shown in Amazon Associates, like `yourname-21`). Pasting a whole
   affiliate link works too: the tag is picked out of it.
2. Paste a link, or a whole message with links in it, and press **Convert** (or `Ctrl + Enter`; pasting converts straight away).
   Every Amazon link in the text comes back with your tag, the words around it are left exactly as they were, and each link has a **Copy** button.

What it does to a link:

- **Products** become the short, clean form `https://www.amazon.in/dp/CODE?tag=yourname-21`, whatever shape the original had
  (`/gp/product/…`, `/Some-Title/dp/…/ref=…`, `m.amazon.in`, `amzn.com/CODE`…). Tracking parameters go.
- **Searches, categories, deal and store pages** keep their address and the query that matters (the search words) and get your tag.
- **Short links** (`amzn.to`, `a.co`, `amzn.in`, `amzn.eu`, `amzn.asia`, and `link.amazon`/`amzlinks.in` — the Link Share links, which
  first hop to `amzlinks.in`) are opened to see where they lead, then converted. You get the full Amazon link back: only Amazon
  itself can make short links.
- **Another affiliate's tag is replaced** with yours, and the result says which one was replaced.
- Account, cart and checkout pages can't earn commission and are left alone; so is everything that isn't Amazon.

**One tag per country.** A tag only earns in the store it belongs to. The *main tag* is used for every Amazon store; add a
*tag for a specific store* wherever yours differs (for example `-20` for amazon.com and `-21` for amazon.in). A link in a store that has no
tag, and no main tag to fall back on, is reported as *Needs a tag* and left unchanged.

Limits: 25 links and 20,000 characters at a time. Opening a short link is the only time the server contacts Amazon, and it only ever
contacts those short-link hosts (a redirect to any other address is refused). The tags are saved in `data/store.json` with the other settings.

### Convert Amazon links while forwarding

Any route can convert the Amazon links in the messages it moves. In **New route** / **Edit route**, switch on
**Convert Amazon links to my affiliate links** (the route card then shows *Amazon links → your tag*).

- It uses the tags saved in **Amazon links** and follows the same rules as above: links in the text *and* links behind words
  ("Buy here") are converted, `amzn.to`-style short links are opened first, another affiliate's tag is replaced with yours.
- **Formatting stays**: bold, italic, code and the rest keep covering the same words, even though a link got longer or shorter.
- **Tagged link or short link — you choose, per route.** *Tagged link* sends the full address with your tag
  (`https://www.amazon.in/dp/CODE?tag=yourname-21`). *Short link* sends Amazon's own short link for it (`https://amzn.to/…`).
  Short links are made with your Amazon account, so connect Amazon once on the **Amazon links** page first. Amazon is asked once per
  product (the short link is remembered), so sharing the same product again costs nothing. If a short link can't be made — Amazon
  isn't connected, the login expired, Amazon is slow — the message still goes out with the tagged link and *Recent activity* says why.
- **The route becomes a copy.** A forward can't carry a changed text, so a message that had a link to convert is posted again
  (without "Forwarded from"). Photos, videos and files are re-posted from the copy Telegram already has — no download, still playable —
  and albums stay albums. Messages **without** an Amazon link are sent exactly as before.
- **Nothing is held back.** A link that can't be converted (no tag for that store, a short link Amazon won't open) stays as it was and
  the message still goes out; *Recent activity* says how many links were converted and why any were left alone.
- Polls, locations and other messages that can't be posted again are sent as they are, with a note.
- Works across accounts too (*Post with* another account): the posting account sends the converted copy.

## Post to your Facebook profile

Any route can also put the text of what it forwards on a personal Facebook profile. In **New route** / **Edit route**, choose which
account **Also post to Facebook** posts to (the route card then shows *→ Facebook*). Several Facebook accounts can be connected and
each route names the one it posts to — like choosing which Telegram account a route reads on. It is an extra stop on the way: the
message still reaches its Telegram chats exactly as before, and if the Facebook post fails the send is not lost — *Recent activity*
says why. It works with or without the Amazon converter on the same route.

Facebook has no official API for a post to a personal timeline (Pages need an app and a token; a profile does not), so — the way the
Amazon short links use your Associates login — this posts as *you*, using the cookies Facebook gave your browser:

1. Open the **Social** tab and paste the cookies from a browser that is signed in to Facebook. To get them: sign in at facebook.com,
   open the developer tools (F12), the **Network** tab, refresh the page, click the first request, and copy the whole value of the
   *Cookie* request header — it starts with `c_user=` and `xs=`. Repeat **Connect another account** for more profiles (each browser's
   signed-in session pasted once); the Social page lists every connected account. When you connect one you can also give it a name of
   your own (**Name this account**, optional) so several profiles can be told apart — names must be different from every other
   account's. Each row shows the account's unique identifiers: the Facebook user id, and the id this connection itself got. A store
   from before accounts existed migrates itself: the one connected account simply becomes the first in the list, and routes that had
   Facebook on now name it.
2. The cookies are checked against Facebook and then stored **encrypted** on this server. A cookie is a bearer token, so treat it like
   a password: it is used only to post as you, and is removed when you disconnect that account.
3. The post box on the same page puts something on the picked account's profile straight away, so you can check it works before
   turning it on any route. It can also attach photos or videos to that one post, through the composer's own upload. Big videos do not
   ride in the one JSON message (a 300MB file is unrepresentable as base64 in a few kilobytes of JSON), so they stream to the server
   as raw bytes first and the post then refers to them by id — up to 500MB each.
4. The same page chooses how posts look **for the picked account**: the **audience** (Public / Friends / Only me) and whether posts
   carry Facebook's **AI label**. Those two are saved as that account's defaults and used for every forwarded post to it; the test
   post uses them too.
5. Expired logins show themselves. When a post comes back saying the login is gone — or when you press **Check login** beside an
   account to ask Facebook right now — the account is marked and the Social page says *Login expired* next to it, with an
   **Add fresh cookies** button that puts a new jar on that same account — its id, name and defaults stay, so routes naming it
   keep working — while its **Disconnect** stays there, warns over the post box, and the route editor says the same when a
   route names that account. Fresh cookies, or a check that comes back good, clear the mark.
6. Logins are kept alive, not left to rot. Facebook drops a session that sits idle and rotates some of its tokens on
   ordinary visits, so a jar that is never visited drifts behind the session it belongs to — that is most of what "my cookies
   expired" actually is. So the server visits facebook.com with each connected account's cookies on a schedule
   (`FB_KEEPALIVE_HOURS`, 6 by default), folds whatever cookies Facebook hands back on the way into the stored jar, and marks a
   login that comes back gone exactly like a failed post does. Every post — including one that fails after Facebook answered — and every good check does the same folding. The Social
   page shows the proof: a *kept alive, last seen good …* note on the status line, and the same moment in each account's tooltip.
   While the page is open it asks Facebook itself whether each login still works — when the page loads and at most
   every five minutes after — so the cards show Facebook's live answer, not only what the last visit recorded.

Route posts are text only — the message's text, with any link in it left as it is. There is no official API for a post to a personal
profile, and Facebook's own web composer answers a replayed request with "the query provided was invalid" because it wants an
internal build number it rotates with every deploy. So posting **drives a real browser**: a headless Chrome — one installed on this
machine, or the one `FB_CHROME_PATH` points at — signs in with your cookies, opens the composer the way you would, sets the audience and
AI label, attaches what you gave it, types and presses **Post**. That is slower than a single HTTP call and rides on Facebook's page
staying broadly the same, so a post that fails says so in *Recent activity* and on the Social page; re-adding cookies fixes an expired
login. Nothing else about forwarding depends on it.

Facebook's composer menus do not always answer a browser that is not a person's hand — they answer the composer's own label as the
truth, so every option is checked against that label afterwards. A post that went out with Facebook's own setting instead of yours says
so plainly, on the Social page and in *Recent activity*, rather than pretending it did not happen.

A composer that will not open is usually a moment, not a state: Facebook serves degraded variants now and then, and a machine that
posts from cannot tell a bad minute from a broken login. So a post that meets one gets a single fresh go at the whole interaction, and
a second failure leaves a screenshot of what the page was actually showing in `<data dir>/fb-failures/`, with the path named in the
error — the next failure explains itself instead of saying only "try again". On the machine that posts, `node scripts/fb-diagnose.js`
replays the same walk — same launch args, same click — and prints every step's outcome with a screenshot; it is read-only and never
posts.

## Product info (scrape)

One paste box does both jobs. When the link you paste is a product page, the same action that converts it to carry your tag also reads
the whole product from Amazon — there is no separate product box.

1. Paste a product link — `https://www.amazon.in/dp/CODE`, any `/Some-Title/dp/CODE` shape, or a short link like `amzn.to/…` or
   `link.amazon/CODE` — and press
   **Convert** (or `Ctrl + Enter`; pasting runs it straight away). The link comes back with your tag, and the product appears in the
   **Product details** section below.
2. The product comes back as a card: the photos (click a thumbnail to switch the big one), the title, the brand, the rating and the
   number of ratings, the availability, the price **and** the struck-through one with the percentage off, the country, the currency
   and the ASIN (click it to copy), the key features and the description.
3. Below the card is **the Telegram post for that product**: the title in bold, the price with the cut, the first five features, and a
   *Buy now* line whose link already carries *your* tag for that store. **Copy post** / **Copy link** put it on the clipboard.
   A note says whether the text fits under a photo (a caption), a plain message, or needs splitting.

(Only product links read a product: a `dp/CODE` link, or a lone short link. A paste of search/category/deal links, or several links
with no product among them, just converts as before and leaves Product details empty.)

What it does:

- The server opens **the product page itself** on the store the link points to (a short link is opened first, the same guarded way the
  converter opens it) and reads the page's own title, prices, rating, availability, features, description and photos. There is no
  third-party service: the only network step is the page, from your own server, with your own tag applied at the end.
- Prices are read the way the page carries them — the price you pay and, when there is one, the struck-through one (M.R.P.). Photos are
  the full-size ones from the product's gallery; only Amazon's own image host is shown.
- The product is cached for **10 minutes** per store + ASIN: scraping the same product again, or changing your tag in *Amazon links*,
  costs no new request. Two scrapes of the same product at the same moment become one request.
- Amazon's own problems come back in words: *busy right now* (wait a minute), *does not know this product* (the link may have
  changed), *asking for a captcha* (try again later), *took too long* (retry) — never a 500.

The page keeps what it has scraped across the dashboard's background refreshes and tab switches, and forgets it when the dashboard is
locked. The parser reads the page structure Amazon serves as of today (checked against live pages on amazon.in); if Amazon changes a
page, the section says *doesn't look like a product page* and a retry usually helps.

## Anti-ban protection

Telegram does **not** publish sending limits for user accounts (the only documented figure is roughly
1 message/second per chat and ~20/minute per group). So the numbers below are cautious heuristics, not guarantees —
what this layer really does is keep behaviour calm and **do what Telegram tells it to do**.
Everything is under **Anti-ban protection → Settings** in the dashboard and applies to all accounts immediately.

**Pacing (you can tune or switch off)**

- **Human-like spacing** — a random delay between sends instead of a burst.
- **Rate caps per account** — per minute, per hour and per day, plus a per-minute cap for any single chat. Albums count as their size.
- **Presets** — *Safe* (default: 2–6 s apart, 10/min, 200/h, 1000/day), *Balanced*, *Fast* (higher risk), or *Custom*.
- **Warm-up** — a fresh login starts at a low daily cap (50 on day 1 for *Safe*) that doubles each day up to your limit. A re-login starts the ramp again.
- **Quiet hours** — optionally hold sending during a daily window in any time zone. Messages that arrive meanwhile wait and go out afterwards.
- **Bounded queue** — bursts queue up; if the queue is full the *oldest* messages are dropped, and anything that waited longer than your max age (default 30 min) is dropped rather than sent stale. Every drop is shown in *Recent activity*.

**Reactive (always on, even with pacing off)**

- **Flood waits** — GramJS is configured *not* to sleep through them silently. The account pauses for longer than Telegram asked, retries the message, and the pause grows if it happens again (up to 6 h). Afterwards all pacing is slowed ×2 per recent flood (max ×8) for 6 hours.
- **`PEER_FLOOD`** — Telegram considers the account too spammy: pause for 1 h, doubling on repeats (max 24 h).
- **Slow mode** — only that chat waits; other destinations keep going.
- **Chats that reject us** (banned, no permission, restricted) — after 3 rejections in a row the chat is paused for 1 h, then 2 h, … instead of being retried forever.
- **Cooldowns survive restarts** — a restart can't be used (by accident) to skip a pause.
- **Gentle on Telegram's expensive calls** — the chat list is cached, a forced refresh is limited to once per 10 s, chats Telegram can't resolve are remembered for 10 min, and accounts reconnect staggered at startup instead of all at once.
- The same message is sent to the same chat only once even if several rules match.

Each account card shows its live picture: today's usage against its cap, queue length, and pills for *Paused*, *Slowed*, *Warm-up*, *Quiet hours* and paused chats.

**What it cannot protect you from**

- Telegram acting on **content or reports** (spam complaints, scams, mass-forwarding to people who didn't ask for it).
- **New or just-restored accounts** and **logging in from an unusual place**: run the server from a stable IP, ideally the network the account normally uses.
- Anything beyond what Telegram signals — if an account is limited, the pause is the app's best effort, not a cure. Use the official [@SpamBot](https://t.me/SpamBot) to check an account's status.

## Production

Everything is configured through `.env` (or real environment variables, which win over the file).
`NODE_ENV=production` switches on the strict profile: the app **refuses to start** with a weak or missing secret,
generates nothing, prints no secrets, and logs JSON.

### 1. Docker (recommended)

```bash
npm run setup -- --production                                        # writes .env (mode 600) with fresh secrets
npm run check                                                        # validates everything, starts nothing
docker compose up -d --build
```

`npm run setup` prints the dashboard sign-in once (it is also in `.env` as `DASHBOARD_USER`/`DASHBOARD_PASSWORD`)
and never overwrites an existing `.env`. There is no API token in `.env`: the first sign-in to the dashboard
creates it, and the dashboard shows it from then on.
**Back up `SESSION_SECRET`** — without it the saved accounts cannot be opened again.

The container runs as a non-root user with a read-only filesystem and no capabilities; data lives in the `tgfwd-data` volume.
The port is published on `127.0.0.1` only — put an HTTPS reverse proxy in front ([deploy/Caddyfile.example](deploy/Caddyfile.example),
[deploy/nginx.conf.example](deploy/nginx.conf.example)) and add to `.env`:

```
PUBLIC_URL=https://tg.example.com
TRUST_PROXY=1          # Docker + proxy on the host. (Without Docker: TRUST_PROXY=loopback)
```

`TRUST_PROXY` matters: it is how the app learns the *real* client IP and that the request was HTTPS. Without it every
visitor shares one login brute-force bucket and cookies are not marked `Secure`. With Docker use `1`, not `loopback`:
the container sees the Docker gateway (e.g. `172.17.0.1`) as the client. Only trust headers from a proxy that is *always* there.

### 2. systemd (no Docker)

See [deploy/telegram-auto-fwd.service](deploy/telegram-auto-fwd.service) — a hardened unit with the setup steps in its header.
It does not restart after exit code 78 (a configuration problem that restarting cannot fix).

### Configuration reference

| Variable | Default | Meaning |
| --- | --- | --- |
| `NODE_ENV` | – | `production` = strict profile (see above) |
| `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` | – | Optional. Telegram app credentials; set both or neither. If empty, the dashboard's one-time setup fills them in (kept encrypted in `DATA_DIR`). Values here win |
| `ENV_FILE` | `./.env` | Path to the env file (set in the real environment), e.g. `/etc/telegram-auto-fwd/env` |
| `DASHBOARD_USER`, `DASHBOARD_PASSWORD` | `admin` / generated | The user ID and password the dashboard signs in with. **Production: both required, password 8+ chars and not a known weak value.** Dev falls back to `admin` with a generated password |
| `SESSION_SECRET` | – | Encrypts saved sessions (AES-256-GCM). **Production: 32+ chars.** Dev: auto-generated into `data/.secret` |
| `*_FILE` | – | Read any of the secrets above from a file instead (`SESSION_SECRET_FILE=/run/secrets/secret`, `DASHBOARD_PASSWORD_FILE=…`): Docker/Kubernetes secrets |
| `HOST` / `PORT` | `127.0.0.1` / `3000` | Bind address. `PORT=0` picks a free port. In a container use `0.0.0.0` (compose sets it) |
| `TRUST_PROXY` | off | `loopback`, a hop count like `1`, `true`, or a list of IPs/CIDRs. See above |
| `PUBLIC_URL` | – | e.g. `https://tg.example.com`: allowed origin for the API, and marks cookies `Secure` |
| `ALLOWED_ORIGINS` | – | Extra allowed origins, comma separated |
| `COOKIE_SECURE` | `auto` | `auto` = Secure when the client is on HTTPS; `true` / `false` to force |
| `DATA_DIR` | `data` | Accounts, rules, settings, lock, backups. **One instance per directory** |
| `BACKUP_KEEP` / `BACKUP_INTERVAL_HOURS` | `7` / `24` | Copies of `store.json` kept in `DATA_DIR/backups` (`0` = off) |
| `FB_KEEPALIVE_HOURS` | `6` | How often the server visits facebook.com with each connected account's cookies so the login stays alive (1–336) |
| `CROSS_ACCOUNT_MAX_MB` | `25` | Largest photo/file copied between two accounts (it is held in memory meanwhile) |
| `LOG_LEVEL` / `LOG_FORMAT` | `info` / `json` in production | `debug\|info\|warn\|error\|silent`, `json\|pretty` |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | Time allowed to save sessions on stop before the process is forced to exit |

Every value is validated at start; all problems are listed at once, e.g. `PORT must be a whole number between 0 and 65535`.
Run `npm run check` any time (it is safe while the app runs) to see the same report plus: data directory, lock, store,
whether `SESSION_SECRET` actually opens the saved accounts, backups and port.

### Operating it

- **Health:** `GET /healthz` (liveness) and `GET /readyz` (readiness; `503` while shutting down). No login, no account data. The Docker image has a `HEALTHCHECK`.
- **Logs:** one JSON object per line on stdout — `{"ts","level","msg",…}`. API requests are logged (method, path, status, ms, IP; never query strings, bodies or secrets). Field names that look sensitive are redacted.
- **One instance only.** Two processes using the same Telegram sessions make Telegram revoke them. A lock in `DATA_DIR/.lock` refuses a second instance (exit 75) and is taken over automatically after a crash.
  `node src/index.js --force-unlock` overrides it if you are sure nothing else is running.
- **Exit codes:** `0` clean stop · `78` bad configuration / corrupt store / wrong `SESSION_SECRET` (restarting will not help) · `75` lock or port busy (retry may work) · `1` crash.
- **Graceful stop:** on `SIGTERM`/`SIGINT` it stops accepting work, saves every session and anti-ban state, then exits.
- **Backups:** `store.json` is copied to `DATA_DIR/backups/store-YYYYMMDD-HHMMSS.json` at start and every `BACKUP_INTERVAL_HOURS`. Saves are crash-safe (fsync + atomic rename). A corrupt `store.json` stops the app instead of starting empty.
  **Restore:** stop the app, copy the newest backup over `data/store.json`, start it (needs the same `SESSION_SECRET`).
- **What survives a restart:** the activity history and each account's pending forward queue live in a small SQLite
  database (`DATA_DIR/fwd.sqlite`, built into Node — nothing to install). Forwards that were waiting on a rate limit,
  quiet hours or a retry go out again when the account starts; a forward that was mid-send when the power went out can
  go out twice (at-least-once on purpose — a duplicate post is easier to notice than a missed one). Items another
  account relays are not saved (they belong to a live session), and only the message id and text of each saved forward
  are kept — enough to forward it again. The file is recent-state cache, not configuration: it is not part of the
  `store.json` backups, and deleting it only forgets history and anything still waiting.
- **Upgrade:** pull, `npm ci --omit=dev` (or `docker compose up -d --build`), restart. Data files from older versions load fine (settings added later get their defaults). Take a backup first if you want a guaranteed way back.
- **Rotating secrets:** a new `DASHBOARD_PASSWORD` just needs a restart (browsers are signed out); the API token is
  rotated from the dashboard itself (Social page → API → “New token”) — it does not touch the sign-in, only the
  projects calling the API must adopt the new one. Changing `SESSION_SECRET` makes saved
  accounts unreadable — the app will refuse to start rather than look logged out, so keep the old value.

### Checklist

- [ ] `NODE_ENV=production`, `npm run check` is green
- [ ] HTTPS reverse proxy in front, `PUBLIC_URL` and `TRUST_PROXY` set, app bound to `127.0.0.1`
- [ ] `.env` is `chmod 600`, not in git; `SESSION_SECRET` backed up somewhere else
- [ ] `data/` (or the Docker volume) is on persistent storage and included in your backups, together with `SESSION_SECRET`
- [ ] Exactly one instance per data directory

## Security

Saved sessions are full access to those Telegram accounts. So:

- Session strings are **AES-256-GCM encrypted** in `data/store.json` (mode 600). The key is `SESSION_SECRET`
  or, if unset, a random one in `data/.secret` — set `SESSION_SECRET` in the environment to keep the key off the disk.
- The Facebook cookies you paste on the **Social** page are encrypted with the same key — a cookie is a bearer token for your profile.
- The dashboard binds to **127.0.0.1** and requires sign-in (user ID + password, answered with an HMAC cookie —
  `HttpOnly`, `SameSite=Strict`, brute-force rate limit, cross-origin writes rejected, strict CSP). Don't expose it without HTTPS in front.
- The API token lives in `data/.admin-token` (mode 600): created by the first dashboard sign-in, rotated from the
  Social page. It is a bearer secret for the whole API — treat it like the rest of this list.
- Login codes and passwords are passed straight to Telegram and never stored or logged.
- Don't commit `data/` or `.env` (both are in `.gitignore`).

## Configuration

See the [reference table](#configuration-reference) above and [.env.example](.env.example).

## Development

```bash
npm test      # 540 tests: rules, encrypted store, forwarding engine, anti-ban governor, login flows, HTTP API,
              # production config/lock/backup/logging, restart durability (SQLite history + saved queues), the my.telegram.org client against a local fake, the Social page run under a DOM shim, dashboard guards (imports, contrast, theme parity, CSP/XSS rules) and the real entrypoint run as a child process
npm run dev   # restart on change
npm run check # validate .env / data directory / secrets without starting the app
```

Layout: `src/index.js` (startup, lock, shutdown), `src/config.js` (`.env` parsing + validation), `src/accounts.js` (login + per-account clients),
`src/forwarder.js` (queue + send loop), `src/antiban.js` (settings, rate limits, flood handling), `src/rules.js` (validation/filters),
`src/devportal.js` + `src/apisetup.js` (one-time Telegram app setup), `src/store.js` (persistence), `src/db.js` (SQLite: activity history + saved queues), `src/server.js` (API, health, headers), `src/lock.js` / `src/backup.js` / `src/logger.js` (operations),
`scripts/` (`setup`, `check`), `deploy/` (systemd, Caddy, nginx), `public/` (the dashboard, no build step: `app.js` screens, `dialogs.js` flows,
`ui.js` helpers/icons/dialogs, `core.js` API and polling, `style.css`, and two self-hosted fonts in `public/fonts/` under the SIL Open Font License).
Built on [GramJS](https://github.com/gram-js/gramjs).

## Facebook posting API (for other apps)

Everything the Social page does, this server also answers over plain HTTP — so another app on the same machine (or any
client that can reach the host) can read the connected Facebook accounts and put posts on a profile without touching
the dashboard. Nothing new to install, no second login: the same accounts, the same cookies, the same keep-alive.

### Calling it

Every call carries the API token as a Bearer header. The token is not in `.env`: **sign in to the dashboard and the
Social page's API section shows it** (with a copy button and a “New token” replacement), saved in
`DATA_DIR/.admin-token`. The samples on that page already carry it:

```bash
TOKEN=…   # the token the Social page shows (DATA_DIR/.admin-token)
BASE=http://127.0.0.1:3000   # HOST / PORT from .env
curl -s -H "Authorization: Bearer $TOKEN" $BASE/api/fb/accounts
```

- Missing or wrong token → `401 {"error":"Not signed in."}`.
- Every failure is `{"error":"a sentence that says what to do"}` with a fitting status: `400` validation, `409` the
  login is gone or the account is not connected, `422` nothing to post, `502` Facebook or the composer failed,
  `504` a photo upload stalled.
- Bearer requests are for non-browser clients, so they skip the cookie/CSRF machinery the dashboard uses; nothing
  else about them changes. The dashboard's full state (rules, Telegram accounts, anti-ban) is readable too, at
  `GET /api/state` with the same header.
- Posts go out through a real browser on this machine (see [Post to your Facebook profile](#post-to-your-facebook-profile)),
  so a post takes seconds, not milliseconds — and only works where a Chrome/Chromium is installed.

### Multiple accounts

One token covers **all** connected accounts — there is no per-account key. Which profile a call touches is picked by
the account's `id`, which `GET /api/fb/accounts` lists (connect more from the Social page, or `POST /api/fb/accounts`):

```bash
curl -s -H "Authorization: Bearer $TOKEN" $BASE/api/fb/accounts
# → {"accounts":[{"id":"a1b2…","label":"Main profile","name":"Jane Doe",…},
#                {"id":"c3d4…","label":"Shop page","name":"Shop",…}]}
```

From there every call names its account — the per-account calls carry the `id` **in the path**, a post carries it as
`accountId` in the body:

```bash
# a standing default for one account: the audience and AI label every post to it gets
curl -s -X PUT -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
     -d '{"privacy":"friends","aiLabel":false}' $BASE/api/fb/accounts/a1b2…/defaults

# stage a video once — a staged file belongs to no account; its id can go to any
# connected account, and it is kept for 6 hours to be reused
curl -s -H "Authorization: Bearer $TOKEN" -H "content-type: application/octet-stream" \
     -H "x-fb-media-name: clip.mp4" --data-binary @clip.mp4 $BASE/api/fb/media
# → {"id":"m5e6…","name":"clip.mp4","bytes":123456}

# post to THE PICKED account: text, a small photo, staged media — one call
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
     -d '{"text":"Look at this","accountId":"a1b2…","media":["m5e6…"],
          "photos":[{"name":"pic.jpg","base64":"…"}]}' $BASE/api/fb/posts

# per-account housekeeping takes the same id, in the path
curl -s -X POST -H "Authorization: Bearer $TOKEN" $BASE/api/fb/accounts/c3d4…/check       # is this login still alive?
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
     -d '{"cookie":"c_user=…; xs=…"}' $BASE/api/fb/accounts/c3d4…/cookies  # refresh expired cookies
curl -s -X DELETE -H "Authorization: Bearer $TOKEN" $BASE/api/fb/accounts/c3d4…  # remove the account
```

With several accounts connected, a post that leaves out `accountId` is a `409` that says to choose — nothing is
guessed. The Social page's API panel does the picking for you: every sample already carries the picked account's id
(in the path or the body, as the call takes it), picking a different account card makes them follow, and a button per
account copies its id for the calls you write by hand.

### The endpoints

Every name says what it does, and a call about one account carries that account's `id` in the path. (The older verb
paths — `GET /api/fb/status`, `POST /api/fb/connect`, `/replace`, `/defaults`, `/check`, `/disconnect`, `/test` —
keep working exactly as they did, the id in the body instead of the path, for apps already calling them.)

`GET /api/fb/accounts` — every connected account, as the Social page sees it:

```json
{"accounts":[{"id":"…","connected":true,"userId":"1000…","name":"Jane Doe","label":"Main profile",
  "at":"…","defaults":{"privacy":"friends","aiLabel":false},"expiredAt":null,"refreshedAt":"…"}]}
```

Each `id` is what the other calls take — in the path for the per-account calls, as a post's `accountId`. A set
`expiredAt` means Facebook last answered a post with the login gone (the account still answers a `check` and can be
removed); `refreshedAt` is when Facebook last confirmed the jar as good — the keep-alive stamps it.

`POST /api/fb/accounts` `{ "cookie": "<the Cookie header from a signed-in browser>", "label": "Shop page" }` —
verifies the paste against Facebook, stores it encrypted, and answers the new account's status **plus its `id`**
(and a `note` when Facebook could not be reached but the paste was kept anyway). `label` is optional, unique per
server (case-insensitive), and a taken name is a `400` before any round trip. A paste with no `c_user` is a `400`;
one Facebook has already refused is a `409` and is not stored.

`POST /api/fb/accounts/:id/cookies` `{ "cookie": "…" }` — refreshes that account's cookies in place, the way an
expired login is fixed: the account keeps its `id`, label and defaults, so posts naming it keep working; the paste
is verified against Facebook before it is stored, and the answer is the account's status with the expired mark
cleared. A paste Facebook refuses is a `409` and leaves the account exactly as it was.

`PUT /api/fb/accounts/:id/defaults` `{ "privacy": "friends", "aiLabel": true }` — how posts *to that account* look
by default; forwarded route posts and posts through the API both use them. `privacy` is one of `public`, `friends`,
`only-me`, `everyone`, or `null` for not set; `aiLabel` is `true`/`false`, or left out to keep whatever it was.
Answers the account's status.

`POST /api/fb/accounts/:id/check` — no body; the id is in the path. Asks Facebook right now whether that login
still works, without burning a post to find out. Answers the account's status: a good check clears any old expired
mark and stamps `refreshedAt`; a gone one sets `expiredAt`.

`DELETE /api/fb/accounts/:id` — removes that account and its cookies; answers `{"accounts":[…]}`, the same shape as
the list.

`POST /api/fb/media` — stages a big file (up to 500MB) that is too large for base64 inside JSON. The file is the raw
request body, one per request, its name in a header:

```bash
curl -s -H "Authorization: Bearer $TOKEN" -H "content-type: application/octet-stream" \
     -H "x-fb-media-name: clip.mp4" --data-binary @clip.mp4 $BASE/api/fb/media
# → {"id":"…","name":"clip.mp4","bytes":123456}
```

The answer's `id` is what a post then carries in `media`. Staged files are kept for 6 hours; the extension must be
one Facebook's composer accepts (`.jpg .png .webp .gif .heic …`, `.mp4 .mov .webm .mkv …`).

`POST /api/fb/posts` — the post itself. It goes **to the profile for real**, not to a sandbox:

```bash
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
     -d '{"text":"Look at this","accountId":"…","privacy":"friends","aiLabel":false,
          "photos":[{"name":"pic.jpg","base64":"…"}],"media":["…"]}' \
     $BASE/api/fb/posts
# → {"id":null,"url":null,"text":"Look at this","applied":{"privacy":true,"aiLabel":true}}
```

- `text` (up to 5000 characters) is what lands on the profile, links and all; omitting it posts a placeholder line.
- `accountId` names the profile. With exactly one account connected it may be left out; with several, leaving it out
  is a `409` that says to choose — nothing is guessed.
- `privacy`/`aiLabel` override that account's defaults **for this post only**; omit them to use the stored defaults.
- `photos` are small files as base64 (up to 8MB each); `media` are staged ids from `/api/fb/media`. Together at most
  4 attachments per post.
- `applied` reports what the composer actually took: `{"privacy":false}` means the post went out with Facebook's own
  audience setting instead of yours — the same honesty the Social page shows.
- The answer may carry extra internal fields (the refreshed cookie jar); callers can ignore them.
- A post that comes back with the login gone marks the account expired and answers `409` — the fix is fresh cookies
  through the account's `/cookies` call, and a good `check` clears the mark. A post that fails for any other reason still keeps the
  jar in step with the tokens Facebook rotated on the way, so the next post does not send a drifting one.

## Android app

The whole server — bot and dashboard — can run **on the phone itself**, as one installable APK: an embedded
Node.js runtime (nodejs-mobile), a foreground service, and the dashboard in a WebView. See
[`android/README.md`](android/README.md) for the architecture, the three small Node-18 compatibility shims in
`src/` (all no-ops on desktop), and build/install instructions. The built APK for phones is
`android/app/build/outputs/apk/release/app-arm64-v8a-release.apk`. Reaching the phone's dashboard from
another machine goes through a reverse-tunnel relay (a small Multipass VM) so that only this app is ever
exposed, never the device — see the "External access (relay)" section of the same README. From inside a
tailnet, peers reach it directly instead: the APK can carry its own Tailscale client (paste an auth key in
the app's settings and it joins by itself, arm64), or the phone's own Tailscale app can sign the device in
— see the "Tailscale (direct, no relay)" section of the same README.
