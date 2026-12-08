import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { convertText, MAX_TEXT, resolveShortLink, STORES } from './amazon.js';
import { AmazonSession, CONNECTED_PAGE, SIGNIN_URL, UA, classifyAmznHost, proxiedUrl, rewriteCss, rewriteHtml } from './amznSession.js';
import { createShortLink } from './amznLink.js';
import { FacebookSession, PRIVACY_VALUES, cookieValue as fbCookieValue, isLoginWallName, parseCookieInput, verifyFacebook } from './fbSession.js';
import { browserPosterFor } from './facebookBrowser.js';
import { httpPosterFor } from './fbHttp.js';
import { hostPostMedia, readMediaFile, renderMediaPage } from './fbMedia.js';
import { PRESETS } from './antiban.js';
import { apiConfigured } from './config.js';
import { ensureApiToken, getApiToken, regenerateApiToken } from './apitoken.js';
import { scrapeProduct } from './product.js';
import { safeEqual } from './crypto.js';
import { HttpError } from './errors.js';
import { ValidationError } from './rules.js';
import { pickTailnetAddress } from './tailnet.js';

const COOKIE = 'tgfwd';
const THIRTY_DAYS = 30 * 24 * 3600;

function getCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

/** The owner's email, when the Associates page carries it in JSON. Best effort — null is fine. */
function extractAmazonEmail(html) {
  const m = String(html).match(/"email"\s*:\s*"([a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+)"/i);
  if (!m) return null;
  return /@amazon\.[a-z.]+$/i.test(m[1]) ? null : m[1]; // the account's own address, not Amazon's support one
}

// Facebook photo/video posts: a handful of files, each within what the composer accepts.
const FB_PHOTO_MAX = 4;
const FB_PHOTO_MAX_BYTES = 8 * 1024 * 1024;
const FB_PHOTO_EXT = /\.(jpe?g|png|webp|gif|heic|heif|bmp|tiff?|mp4|mov|m4v|mkv|avi|wmv|flv|webm|3gp|3g2|mts|m2ts|vob|divx|f4v|ogv)$/i;

// Big videos (hundreds of megabytes) cannot ride in a JSON body as base64, so they are streamed straight to a
// staging directory and referred to by id when the post is made. Staged files are deleted once a post consumes
// them, and anything older than the stale window is swept away on the next upload.
const FB_MEDIA_MAX_BYTES = 500 * 1024 * 1024;
const FB_MEDIA_STALE_MS = 6 * 60 * 60 * 1000;
let mediaStageDir_ = null;

function mediaStageDir() {
  if (!mediaStageDir_ || !fs.existsSync(mediaStageDir_)) mediaStageDir_ = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-media-'));
  return mediaStageDir_;
}

/** Drop staged media older than the stale window — a post that never finished must not leak its file. */
function sweepMedia() {
  let dir;
  try {
    dir = mediaStageDir();
  } catch {
    return;
  }
  const cutoff = Date.now() - FB_MEDIA_STALE_MS;
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).mtimeMs < cutoff) fs.rmSync(file, { force: true });
    } catch {
      // already gone
    }
  }
  // Backstop for the same window: photo directories a post crashed before its cleanup could remove are swept here,
  // on the next upload, instead of sitting in the temp dir forever.
  const tmp = os.tmpdir();
  for (const name of fs.readdirSync(tmp)) {
    if (!name.startsWith('fb-post-')) continue;
    const stale = path.join(tmp, name);
    try {
      if (fs.statSync(stale).mtimeMs < cutoff) fs.rmSync(stale, { recursive: true, force: true });
    } catch {
      // already gone
    }
  }
}

/** Resolve uploaded media ids to their staged files; an id that is gone means the file was swept or never stored. */
function resolveMedia(ids) {
  if (ids == null) return null;
  if (!Array.isArray(ids)) throw new ValidationError('Media must be a list of uploaded file ids.');
  if (!ids.length) return null;
  const dir = mediaStageDir();
  const paths = [];
  for (const id of ids) {
    const safe = String(id).replace(/[^\w.-]+/g, '_');
    const found = fs.readdirSync(dir).filter((n) => n.startsWith(`${safe}.`)); // staged as "<id><extension>"
    if (!found.length) throw new ValidationError('One of the uploaded videos is no longer on the server. Upload it again and post.');
    paths.push(path.join(dir, found[0]));
  }
  return paths;
}

/**
 * Save the photos a post carries (as `{ name, base64 }` items) into one fresh temp directory and return their
 * absolute paths — what a browser file input can be handed. Null when there are none. The caller removes the
 * directory when it is done with it.
 */
async function writeFbPhotos(list) {
  if (list == null) return null;
  if (!Array.isArray(list)) throw new ValidationError('Photos must be a list of files.');
  if (!list.length) return null;
  if (list.length > FB_PHOTO_MAX) throw new ValidationError(`Attach up to ${FB_PHOTO_MAX} photos or videos at a time.`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-post-'));
  const paths = [];
  try {
    for (const [i, item] of list.entries()) {
      const name = path.basename(String(item?.name ?? `photo-${i + 1}`)).replace(/[^\w.\-]+/g, '_') || `photo-${i + 1}`;
      if (!FB_PHOTO_EXT.test(name)) throw new ValidationError(`"${name}" is not a photo or video format Facebook accepts.`);
      const buf = Buffer.from(String(item?.base64 ?? item?.data ?? ''), 'base64');
      if (!buf.length) throw new ValidationError(`"${name}" is empty.`);
      if (buf.length > FB_PHOTO_MAX_BYTES) throw new ValidationError(`"${name}" is larger than ${Math.round(FB_PHOTO_MAX_BYTES / 1048576)}MB.`);
      const file = path.join(dir, name);
      fs.writeFileSync(file, buf);
      paths.push(file);
    }
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  return paths;
}

export function createApp({ config, store, manager, activity, apiSetup, tunnel = null, tailnet = null, resolveLink = resolveShortLink, fetchFn = fetch, fbPoster = httpPosterFor(store, browserPosterFor(store)), fbMediaMaxBytes = FB_MEDIA_MAX_BYTES, log = console }) {
  const mediaDir = path.join(config.dataDir, 'media');
  const app = express();
  app.disable('x-powered-by');
  // Behind a reverse proxy this makes req.ip / req.secure / req.host come from X-Forwarded-* (only from trusted hops).
  app.set('trust proxy', config.trustProxy ?? false);
  app.locals.shuttingDown = false;

  const allowedHosts = new Set((config.allowedOrigins ?? []).map((o) => new URL(o).host));
  // COOKIE_SECURE=true|false forces it; "auto" marks cookies Secure whenever the client really is on HTTPS.
  const secureCookies = (req) =>
    config.cookieSecure === true || ((config.cookieSecure ?? 'auto') === 'auto' && (req.secure || (config.publicUrl ?? '').startsWith('https:')));

  // The dashboard cookie is an HMAC derived from the sign-in credentials, never the credentials themselves —
  // and from those, not from the API token: regenerating the token must not sign dashboard users out.
  const cookieValue = crypto
    .createHmac('sha256', config.sessionSecret)
    .update(`admin-cookie:${config.dashboardUser}:${config.dashboardPassword}`)
    .digest('hex');
  const isAuthed = (req) => {
    const c = getCookie(req, COOKIE);
    if (Boolean(c) && safeEqual(c, cookieValue)) return true;
    // API use from other projects: "Authorization: Bearer <token>". A header, not a cookie, so it works
    // cross-origin and from non-browser clients. The token is the one the first sign-in created (apitoken.js);
    // until it exists, no bearer call can match and every API answer is a 401.
    const auth = String(req.headers.authorization ?? '');
    if (auth.startsWith('Bearer ')) {
      const token = getApiToken(config.dataDir);
      return Boolean(token) && safeEqual(auth.slice(7).trim(), token);
    }
    return false;
  };

  // Brute-force guard for the dashboard sign-in: 10 failures / 10 min / IP.
  const failures = new Map();

  // One structured line per API request (path only, never query string or body).
  app.use((req, res, next) => {
    const start = process.hrtime.bigint();
    // Read the path NOW: inside app.use('/api', …) Express trims the mount path from req.url, so by the time
    // a 401 from the auth middleware finishes, req.path would be "/state" instead of "/api/state".
    const urlPath = req.originalUrl.split('?')[0];
    res.on('finish', () => {
      if (urlPath === '/healthz' || urlPath === '/readyz') return;
      const isApi = urlPath.startsWith('/api');
      const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 && isApi ? 'warn' : isApi ? 'info' : 'debug';
      log[level]?.('request', { method: req.method, path: urlPath, status: res.statusCode, ms: Math.round(Number(process.hrtime.bigint() - start) / 1e6), ip: req.ip });
    });
    next();
  });

  app.use((req, res, next) => {
    const headers = {
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Content-Security-Policy':
        // product photos come from Amazon's own image host, wherever the product's store is
        "default-src 'self'; img-src 'self' data: https://m.media-amazon.com; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    };
    if (req.path.startsWith('/api') || req.path === '/healthz' || req.path === '/readyz') {
      headers['Cache-Control'] = 'no-store'; // static files may revalidate via ETag
      if (req.path.startsWith('/api')) headers.Vary = 'Authorization'; // the same path answers differently for cookie- and bearer-authenticated callers
    }
    if (req.secure) headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
    res.set(headers);
    next();
  });

  // Liveness / readiness for Docker, systemd watchdogs and load balancers. Unauthenticated, no account data.
  // Unauthenticated on purpose: the Android shell's status bar and settings screen poll this and have no
  // session of their own. Counts and state only — nothing secret.
  app.get('/healthz', (req, res) =>
    res.json({
      status: 'ok',
      uptime: Math.round(process.uptime()),
      node: process.version,
      tunnel: Boolean(tunnel?.connected),
      tailnet: pickTailnetAddress(), // does this device have a tailnet address at all
      tailnetServing: tailnet?.servedAddress?.() ?? null, // …and is the dashboard actually on it
      accounts: store.listAccounts().length,
    }),
  );
  // the link-card page for posted photos: public, because Facebook's crawler has to read it
  app.get('/m/:name', (req, res) => {
    const hit = readMediaFile(mediaDir, req.params.name);
    if (!hit) return res.status(404).send('Not found.');
    if (hit.html) return res.type('html').send(renderMediaPage({ publicUrl: config.publicUrl ?? '', media: hit, title: hit.title, productLink: hit.productLink }));
    res.type(hit.type).sendFile(hit.file);
  });
  app.get('/readyz', (req, res) => res.status(app.locals.shuttingDown ? 503 : 200).json({ ready: !app.locals.shuttingDown }));

  // The Facebook post route carries photos as base64 inside its JSON, so it gets its own, larger parser. It is
  // registered before the global one because body-parser skips a body that has already been parsed — and behind an
  // auth pre-check, so no unauthenticated caller can make the server parse megabytes of body before being told no.
  // The global parser stays up here: signing in reads its body, and signing in needs no token. Both names for the
  // post get the same treatment: the canonical one and the older alias.
  for (const postPath of ['/api/fb/posts', '/api/fb/test']) {
    app.use(postPath, (req, res, next) => (isAuthed(req) ? next() : res.status(401).json({ error: 'Not signed in.' })));
    app.use(postPath, express.json({ limit: '20mb' }));
  }
  app.use(express.json({ limit: '50kb' }));

  // CSRF defence in depth (cookie is already SameSite=Strict): reject cross-origin writes.
  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    // Bearer tokens are never sent by browsers automatically, so a cross-origin Bearer request cannot be a CSRF.
    if (String(req.headers.authorization ?? '').startsWith('Bearer ')) return next();
    const origin = req.headers.origin;
    if (origin) {
      let host = null;
      try {
        host = new URL(origin).host;
      } catch {
        /* invalid origin */
      }
      if (host !== req.host && !allowedHosts.has(host)) {
        // A literal "Origin: null" is what browsers send for opaque-origin documents — e.g. the proxy login
        // iframe after Amazon rewrites the document. It cannot forge the SameSite=Strict cookie (a cross-site
        // page gets null only when it is not same-site, and then the cookie is not sent), so allow it on the proxy.
        if (origin === 'null' && req.path === '/api/amzn/proxy') return next();
        log.warn('cross-origin write blocked', { origin, host: req.host, path: req.originalUrl.split('?')[0] });
        return res.status(403).json({ error: 'Cross-origin request blocked.' });
      }
    }
    next();
  });

  // ---- dashboard auth -------------------------------------------------------

  app.get('/api/session', (req, res) => res.json({ authed: isAuthed(req) }));

  app.post('/api/session', (req, res) => {
    const ip = req.ip;
    const f = failures.get(ip);
    if (f && f.count >= 10 && Date.now() < f.resetAt) {
      throw new HttpError(429, 'Too many attempts. Try again in a few minutes.');
    }
    // user ID and password, compared in constant time; one message for either being wrong, so a guess
    // learns nothing about which half matched
    const userId = String(req.body?.userId ?? '').trim();
    const password = String(req.body?.password ?? '');
    if (!userId || !password || !safeEqual(userId, config.dashboardUser) || !safeEqual(password, config.dashboardPassword)) {
      const cur = f && Date.now() < f.resetAt ? f : { count: 0, resetAt: Date.now() + 10 * 60_000 };
      cur.count += 1;
      failures.set(ip, cur);
      while (failures.size > 10_000) failures.delete(failures.keys().next().value); // bound memory (oldest IPs first)
      throw new HttpError(401, 'Wrong user ID or password.');
    }
    failures.delete(ip);
    ensureApiToken(config.dataDir); // the API token comes into being with the first sign-in — and never from .env
    const secure = secureCookies(req) ? '; Secure' : '';
    res.set('Set-Cookie', `${COOKIE}=${cookieValue}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${THIRTY_DAYS}${secure}`);
    res.json({ authed: true });
  });

  app.delete('/api/session', (req, res) => {
    res.set('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureCookies(req) ? '; Secure' : ''}`);
    res.json({ authed: false });
  });

  const requireAuth = (req, res, next) => (isAuthed(req) ? next() : res.status(401).json({ error: 'Not signed in.' }));
  app.use('/api', requireAuth);

  // ---- the API token ------------------------------------------------------------------
  // Signed-in dashboard callers see the token their other projects use, and can make a fresh one when it leaks.
  // Only reachable with a session (or a bearer call from someone who already has the token), so the token can
  // never be read by a caller that was not already trusted with the whole API.
  app.get('/api/token', (req, res) => res.json({ token: ensureApiToken(config.dataDir) }));
  app.post('/api/token/regenerate', (req, res) => res.json({ token: regenerateApiToken(config.dataDir) }));

  // ---- state ------------------------------------------------------------------

  app.get('/api/state', (req, res) => {
    const amazon = store.getAmazon();
    res.json({
      // routes that convert Amazon links can only do it once there is a tag; the dashboard says so when there is none
      amazon: { tagged: Boolean(amazon.tag) || Object.keys(amazon.stores ?? {}).length > 0, connected: amznSession.status.connected }, // connected = short links can be made
      facebook: {
        connected: fbAccounts().length > 0, // posts can go to a profile
        accounts: fbAccounts().map((a) => {
          const st = FacebookSession.load(a.state).status;
          return { id: a.id, name: fbName(st.name), userId: st.userId, label: st.label ?? null, expired: Boolean(st.expiredAt), refreshedAt: st.refreshedAt ?? null };
        }),
      },
      setup: { apiConfigured: apiConfigured(config), apiSource: config.apiSource ?? null },
      limits: { copyMaxMb: config.copyMaxBytes ? Math.round(config.copyMaxBytes / 1048576) : null },
      accounts: manager.listAccounts(),
      rules: store.listRules().map((r) => ({ ...r, stats: manager.ruleStats(r.id, r.accountId), hint: manager.ruleHint(r) })),
      antiban: { settings: store.getAntiban(), presets: PRESETS },
    });
  });

  // ---- live feed: what the forwarders are doing, as it happens (Server-Sent Events) ---------------------------

  app.get('/api/events', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    res.write('retry: 3000\n\n'); // how soon a browser reconnects after a drop
    const stop = activity.subscribe((event) => res.write(`data: ${JSON.stringify(event)}\n\n`));
    const beat = setInterval(() => res.write(': keep-alive\n\n'), 25_000); // keeps proxies from closing a quiet stream
    const end = () => {
      stop();
      clearInterval(beat);
    };
    req.on('close', end);
    res.on('error', end);
  });

  // ---- anti-ban settings (apply to every account immediately) -------------------

  app.get('/api/settings/antiban', (req, res) => res.json({ settings: store.getAntiban(), presets: PRESETS }));
  app.put('/api/settings/antiban', (req, res) => res.json({ settings: store.setAntiban(req.body ?? {}), presets: PRESETS }));

  // ---- Amazon affiliate links -----------------------------------------------------

  app.get('/api/settings/amazon', (req, res) => res.json({ settings: store.getAmazon(), stores: STORES }));
  app.put('/api/settings/amazon', (req, res) => res.json({ settings: store.setAmazon(req.body ?? {}), stores: STORES }));

  // ---- external access (relay tunnel) --------------------------------------------------
  app.get('/api/settings/tunnel', (req, res) => res.json({ settings: store.getTunnel() }));
  app.put('/api/settings/tunnel', (req, res) => {
    const settings = store.setTunnel(req.body ?? {});
    res.json({ settings });
    tunnel?.apply(); // bring the live tunnel in line with what was just saved: connect, move, or stop
  });

  // ---- tailnet (serve the dashboard on this device's own Tailscale address) ------------
  // No apply hook needed: the listener in tailnet.js re-reads the setting every few seconds.
  app.get('/api/settings/network', (req, res) => res.json({ settings: store.getNetwork() }));
  app.put('/api/settings/network', (req, res) => res.json({ settings: store.setNetwork(req.body ?? {}) }));

  app.post('/api/amazon/convert', async (req, res) => {
    const text = req.body?.text;
    if (typeof text !== 'string' || !text.trim()) throw new ValidationError('Paste an Amazon link, or a message with links in it.');
    if (text.length > MAX_TEXT) throw new ValidationError(`That text is too long. Convert up to ${MAX_TEXT.toLocaleString('en-US')} characters at a time.`);
    res.json(await convertText(text, store.getAmazon(), { resolve: resolveLink }));
  });

  app.post('/api/amazon/product', async (req, res) => {
    const link = req.body?.link;
    if (typeof link !== 'string' || !link.trim()) throw new ValidationError('Paste an Amazon product link.');
    res.json(await scrapeProduct(link, { settings: store.getAmazon(), resolve: resolveLink, fetchFn }));
  });

  // ---- Amazon session (for short links) ------------------------------------------
  // The owner logs into the Associates site through a same-origin proxy: this server fetches the pages with the
  // saved cookies, rewrites the HTML so everything stays on our origin, and keeps the cookies Amazon sets.

  const amznSession = AmazonSession.load(store.getAmznSession());
  const persistAmzn = () => store.setAmznSession(amznSession.serialize());

  // ---- Facebook (posting to a personal profile) ----------------------------------
  // The owner pastes the cookies from a browser that is signed in; this server checks they are a live login, keeps
  // them encrypted, and then posts to the profile on the owner's behalf (see facebookBrowser.js). The session is
  // re-read from the store on every use, so connecting or disconnecting here takes effect without a restart.

  // Facebook accounts live in the store as one encrypted blob each and are re-read on every use, so connecting or
  // disconnecting takes effect without a restart. A route names the account its posts go to; the Social page manages
  // the list and tests with whichever account is picked.
  const fbAccounts = () => store.getFacebookAccounts();
  // a "name" that is really the login wall's title shows as nothing, so the dashboard falls back to the user id
  const fbName = (name) => (isLoginWallName(name) ? null : name);
  // Tokens are secrets: the dashboard only ever sees the last four digits and the Page's name.
  const maskTokens = (t) =>
    t
      ? {
          userToken: t.userToken ? `•••${String(t.userToken).slice(-4)}` : null,
          pageToken: t.pageToken ? `•••${String(t.pageToken).slice(-4)}` : null,
          pageId: t.pageId ?? null,
          pageName: t.pageName ?? null,
        }
      : null;

  // Optional Graph tokens for an account: a user token posts profile photos natively, a Page token posts Page posts
  // natively. The cookie path cannot attach a photo from this machine — Facebook's upload endpoint answers empty here.
  const fbSetTokens = (req, res) => {
    const id = String(req.body?.id ?? '');
    const acc = store.getFacebookAccount(id);
    if (!acc) throw new ValidationError('Choose which Facebook account the tokens are for.');
    const next = { ...(store.getFacebookTokens(id) ?? {}) };
    for (const key of ['userToken', 'pageToken', 'pageId', 'pageName']) {
      const v = typeof req.body?.[key] === 'string' ? req.body[key].trim() : undefined;
      if (v === undefined) continue;
      if (v) next[key] = v;
      else delete next[key];
    }
    if (next.pageToken && !next.pageId) throw new ValidationError('A Page token needs the id of the Page it belongs to.');
    store.setFacebookTokens(id, Object.keys(next).length ? next : null);
    res.json({ id, tokens: maskTokens(store.getFacebookTokens(id)) });
  };

  const fbStatus = () => ({ accounts: fbAccounts().map((a) => { const st = FacebookSession.load(a.state).status; return { ...st, name: fbName(st.name), id: a.id, tokens: maskTokens(store.getFacebookTokens(a.id)) }; }) });

  const fbListAccounts = (req, res) => res.json(fbStatus());

  // How the owner wants posts to look by default (audience + AI label). Stored with the session, applied to every
  // automated post unless a caller overrides it.
  const fbSetDefaults = (req, res) => {
    const body = req.body ?? {};
    const acc = store.getFacebookAccount(String(body.id ?? ''));
    if (!acc) throw new ValidationError('Choose which Facebook account the defaults are for.');
    const privacy = body.privacy ?? null;
    if (privacy !== null && !PRIVACY_VALUES.has(privacy)) throw new ValidationError('That audience is not one Facebook offers here.');
    const aiLabel = body.aiLabel === undefined ? undefined : body.aiLabel === null ? null : Boolean(body.aiLabel);
    const session = FacebookSession.load(acc.state);
    session.setDefaults({ privacy, aiLabel });
    store.setFacebookAccount(acc.id, session.serialize());
    res.json({ ...session.status, id: acc.id });
  };

  const fbConnectAccount = async (req, res) => {
    const cookies = parseCookieInput(req.body?.cookie ?? req.body?.cookies);
    if (!cookies.length) throw new ValidationError('Paste your Facebook cookies — the "Cookie" header from a browser that is signed in.');
    if (!fbCookieValue(cookies, 'c_user')) throw new ValidationError("These cookies don't look like a Facebook login (there is no c_user). Copy them again from a signed-in browser.");
    // an optional name for the account, so several of them can be told apart; names stay unique across accounts.
    // Checked before the round trip to Facebook: a taken name is a local answer.
    const label = String(req.body?.label ?? '').trim().slice(0, 60);
    if (label && fbAccounts().some((a) => FacebookSession.load(a.state).status.label?.toLowerCase() === label.toLowerCase())) {
      throw new ValidationError('Another account already uses that name — pick a different one.');
    }
    // check the paste is a live login and read who it is, before saving anything
    const probe = FacebookSession.load({ cookies });
    let who;
    try {
      who = await verifyFacebook({ session: probe, fetchFn });
    } catch (e) {
      if (e?.status === 409) throw e; // Facebook says the login is gone: don't save cookies that don't work
      who = { userId: fbCookieValue(cookies, 'c_user'), name: null, note: e.message }; // a network blip keeps the paste
    }
    const id = crypto.randomUUID();
    const session = FacebookSession.load({ cookies });
    session.set(cookies, { userId: who.userId, name: who.name });
    session.mergeCookies(who.setCookies ?? []); // start from the tokens Facebook handed back with the confirmation
    session.markRefreshed();
    if (label) session.setLabel(label);
    store.setFacebookAccount(id, session.serialize());
    res.json({ ...session.status, id, note: who.note ?? null });
  };

  // Refresh one account's cookies in place — the fix for a login that came back expired. Same id, same label and
  // same defaults, so routes that name the account keep working; only the jar is replaced.
  const fbReplaceCookies = async (req, res) => {
    const acc = store.getFacebookAccount(String(req.body?.id ?? ''));
    if (!acc) throw new ValidationError('Choose which Facebook account to refresh.');
    const cookies = parseCookieInput(req.body?.cookie ?? req.body?.cookies);
    if (!cookies.length) throw new ValidationError('Paste the fresh Facebook cookies — the "Cookie" header from a browser that is signed in.');
    if (!fbCookieValue(cookies, 'c_user')) throw new ValidationError("These cookies don't look like a Facebook login (there is no c_user). Copy them again from a signed-in browser.");
    // check the paste is a live login and read who it is, before touching the stored account
    let who;
    try {
      who = await verifyFacebook({ session: FacebookSession.load({ cookies }), fetchFn });
    } catch (e) {
      if (e?.status === 409) throw e; // Facebook says the paste is not a login: the account is left exactly as it was
      who = { userId: fbCookieValue(cookies, 'c_user'), name: null, note: e.message }; // a network blip keeps the paste
    }
    const session = FacebookSession.load(acc.state);
    session.set(cookies, { userId: who.userId, name: who.name }); // the fresh jar; the expired mark goes with the old one
    session.mergeCookies(who.setCookies ?? []);
    session.markRefreshed();
    store.setFacebookAccount(acc.id, session.serialize());
    res.json({ ...session.status, id: acc.id, note: who.note ?? null });
  };

  const fbDisconnectAccount = (req, res) => {
    const id = String(req.body?.id ?? '');
    if (!id || !store.removeFacebookAccount(id)) throw new ValidationError('That Facebook account is not connected.');
    res.json(fbStatus());
  };

  // Ask Facebook right now whether a saved login still works, so the dashboard can say "expired" without burning a
  // post to find out. A gone login is marked on the account (the Social page then shows it and offers disconnect);
  // a good one clears any old mark and refreshes who the cookies belong to.
  const fbCheckLogin = async (req, res) => {
    const acc = store.getFacebookAccount(String(req.body?.id ?? ''));
    if (!acc) throw new ValidationError('Choose which Facebook account to check.');
    const session = FacebookSession.load(acc.state);
    if (!session.connected) throw new ValidationError('That Facebook account is not connected.');
    try {
      const who = await verifyFacebook({ session, fetchFn });
      session.set(session.serialize().cookies, { userId: who.userId, name: who.name }); // the same jar: only who it belongs to is refreshed
      session.mergeCookies(who.setCookies ?? []); // and the tokens Facebook rotated on the way, so the jar stays in step
      session.markRefreshed();
      store.setFacebookAccount(acc.id, session.serialize());
      res.json({ ...session.status, id: acc.id, note: who.note ?? null });
    } catch (e) {
      if (e?.status !== 409) throw e;
      session.markExpired();
      store.setFacebookAccount(acc.id, session.serialize());
      res.json({ ...session.status, id: acc.id });
    }
  };

  // Big media (a 200-500MB video) cannot ride in a JSON body as base64, so it arrives as a raw stream — one file
  // per request, its name in a header — and is staged on disk; the post then refers to it by id.
  app.post('/api/fb/media', async (req, res) => {
    const given = path.basename(String(req.get('x-fb-media-name') ?? '')).replace(/[^\w.\-]+/g, '_');
    if (!given || !FB_PHOTO_EXT.test(given)) throw new ValidationError('That is not a photo or video format Facebook accepts.');
    const ext = given.slice(given.lastIndexOf('.'));
    sweepMedia();
    const id = crypto.randomBytes(9).toString('base64url');
    const file = path.join(mediaStageDir(), `${id}${ext}`);
    const out = fs.createWriteStream(file);
    let size = 0;
    let overflow = false;
    try {
      await new Promise((resolve, reject) => {
        out.on('error', reject);
        out.on('finish', resolve);
        out.on('drain', () => req.resume());
        req.on('error', reject);
        req.on('close', () => {
          if (!req.readableEnded) reject(new HttpError(400, 'The upload did not finish — the connection dropped.'));
        });
        req.on('data', (chunk) => {
          size += chunk.length;
          if (size > fbMediaMaxBytes) overflow = true;
          // over the cap the rest is drained and thrown away, so the client still gets a legible 400
          if (!overflow && !out.write(chunk)) req.pause();
        });
        req.on('end', () => {
          if (overflow) resolve();
          else out.end();
        });
      });
    } catch (e) {
      out.destroy();
      fs.rmSync(file, { force: true });
      throw e;
    }
    if (overflow) {
      out.destroy();
      fs.rmSync(file, { force: true });
      throw new ValidationError(`"${given}" is larger than ${Math.round(fbMediaMaxBytes / 1048576)}MB.`);
    }
    if (!size) {
      out.destroy();
      fs.rmSync(file, { force: true });
      throw new ValidationError(`"${given}" is empty.`);
    }
    res.json({ id, name: given, bytes: size });
  });

  // Post a sample to the profile, so the owner can confirm posting works with their own account. Carries the same
  // composer options a real post would: audience, AI label, photos/videos as base64 files, and streamed media by id.
  const fbPostToProfile = async (req, res) => {
    const text = String(req.body?.text ?? '').trim() || 'Testing a post from Telegram Auto-Forward.';
    if (text.length > 5000) throw new ValidationError('That is too long for a test post.');
    const privacy = req.body?.privacy ?? null;
    if (privacy !== null && !PRIVACY_VALUES.has(privacy)) throw new ValidationError('That audience is not one Facebook offers here.');
    const aiLabel = typeof req.body?.aiLabel === 'boolean' ? req.body.aiLabel : null;
    const count = (req.body?.photos?.length ?? 0) + (req.body?.media?.length ?? 0);
    if (count > FB_PHOTO_MAX) throw new ValidationError(`Attach up to ${FB_PHOTO_MAX} photos or videos at a time.`);
    // Both staging steps are inside the try: a post refused for a stale media id must still remove the photo
    // directory writeFbPhotos already made — the finally below is the only cleanup there is.
    let upload = null;
    let media = null;
    try {
      upload = await writeFbPhotos(req.body?.photos);
      media = resolveMedia(req.body?.media);
      const files = [...(upload ?? []), ...(media ?? [])];
      // Facebook's upload endpoint answers empty from this machine, so a photo rides as a link card instead of an
      // attachment: the crawler builds the picture into the post and the click still goes to the product
      const card = files.length ? await hostPostMedia({ dir: mediaDir, text, files }) : null;
      const options = {
        ...(privacy ? { privacy } : {}),
        ...(aiLabel !== null ? { aiLabel } : {}),
        ...(card ? {} : files.length ? { photos: files } : {}),
        ...(req.body?.accountId ? { accountId: String(req.body.accountId) } : {}),
        ...(req.body?.destination === 'page' || req.body?.destination === 'profile' ? { destination: req.body.destination } : {}),
      };
      res.json(await fbPoster(text, card ? `${String(config.publicUrl ?? '').replace(/\/$/, '')}/m/${card.id}` : null, options));
    } finally {
      if (upload) fs.rmSync(path.dirname(upload[0]), { recursive: true, force: true });
      for (const f of media ?? []) fs.rmSync(f, { force: true });
    }
  };

  // Every answer above, also under a name that says what it does — with the account in the path where a body used
  // to carry it. The older paths stay exactly as they were, for apps already calling them; the dashboard, the
  // samples and the docs use these.
  const withIdInPath = (handler) => (req, res, next) => {
    req.body = { ...(req.body ?? {}), id: req.params.id };
    return handler(req, res, next);
  };
  app.get('/api/fb/status', fbListAccounts);
  app.get('/api/fb/accounts', fbListAccounts);
  app.post('/api/fb/accounts', fbConnectAccount);
  app.post('/api/fb/posts', fbPostToProfile);
  app.put('/api/fb/accounts/:id/defaults', withIdInPath(fbSetDefaults));
  app.post('/api/fb/accounts/:id/cookies', withIdInPath(fbReplaceCookies));
  app.put('/api/fb/accounts/:id/tokens', withIdInPath(fbSetTokens));
  app.post('/api/fb/accounts/:id/check', withIdInPath(fbCheckLogin));
  app.delete('/api/fb/accounts/:id', withIdInPath(fbDisconnectAccount));
  // the older paths keep working, unchanged — the id rides in the body instead of the path — for apps already calling them
  app.post('/api/fb/connect', fbConnectAccount);
  app.post('/api/fb/replace', fbReplaceCookies);
  app.put('/api/fb/defaults', fbSetDefaults);
  app.post('/api/fb/check', fbCheckLogin);
  app.post('/api/fb/disconnect', fbDisconnectAccount);
  app.post('/api/fb/test', fbPostToProfile);

  app.get('/api/amzn/status', (req, res) => res.json(amznSession.status));
  app.post('/api/amzn/login', (req, res) => {
    amznSession.clear(); // a new login starts from a clean jar
    persistAmzn();
    res.json({ url: proxiedUrl(SIGNIN_URL) });
  });
  app.post('/api/amzn/logout', (req, res) => {
    amznSession.clear();
    persistAmzn();
    res.json(amznSession.status);
  });

  app.post('/api/amzn/shortlink', async (req, res) => {
    const link = String(req.body?.link ?? '').trim();
    if (!link) throw new ValidationError('Paste an Amazon link to shorten.');
    res.json(await createShortLink(link, { session: amznSession, fetchFn }));
  });

  // One call, the whole result: every converted link, the short link Amazon makes for product links (when
  // connected), and the scraped product (title, brand, price, currency, country, images, features, description).
  // Same JSON the dashboard's "JSON" button copies.
  app.post('/api/amazon/result', async (req, res) => {
    const text = String(req.body?.text ?? '').trim();
    if (!text) throw new ValidationError('Paste an Amazon link, or a message with links in it.');
    if (text.length > MAX_TEXT) throw new ValidationError(`That text is too long. Convert up to ${MAX_TEXT.toLocaleString('en-US')} characters at a time.`);
    const r = await convertText(text, store.getAmazon(), { resolve: resolveLink });
    const products = new Map(); // asin → scraped product, read once per product even if it appears twice
    const connected = amznSession.status.connected;
    const links = [];
    for (const l of r.links) {
      const item = { original: l.original, status: l.status };
      if (l.status === 'ok') {
        item.url = l.url;
        if (l.asin) item.asin = l.asin;
        if (l.store) item.store = l.store;
        if (l.tag) item.tag = l.tag;
      } else if (l.note) {
        item.note = l.note;
      }
      // a product link can be shorted and scraped at the same time
      if (l.status === 'ok' && l.asin) {
        const jobs = [];
        if (connected) {
          jobs.push(
            createShortLink(l.url, { session: amznSession, fetchFn })
              .then((sh) => {
                item.shortUrl = sh.url;
                if (sh.via) item.shortVia = sh.via;
              })
              .catch((e) => {
                if (!(e instanceof HttpError && e.status === 409)) item.shortError = e.message; // not connected: the field is just absent
              }),
          );
        }
        if (!products.has(l.asin)) {
          jobs.push(
            scrapeProduct(l.url, { settings: store.getAmazon(), resolve: resolveLink, fetchFn })
              .then((raw) => {
                products.set(l.asin, {
                  asin: raw.asin ?? null,
                  title: raw.title ?? null,
                  brand: raw.brand ?? null,
                  rating: raw.rating ?? null,
                  reviews: raw.reviews ?? null,
                  availability: raw.availability ?? null,
                  price: { current: raw.price?.display || null, was: raw.price?.was || null, currency: raw.currency || null },
                  country: raw.country ?? null,
                  store: raw.store ?? null,
                  features: raw.features ?? [],
                  description: raw.description ?? null,
                  images: raw.images ?? [],
                  url: raw.url ?? null,
                  affiliateUrl: raw.affiliateUrl ?? null,
                });
              })
              .catch((e) => {
                if (!(e instanceof HttpError && (e.status === 400 || e.status === 409))) products.set(l.asin, { asin: l.asin, error: e.message });
                else products.set(l.asin, null); // not a product page / no login: nothing to attach
              }),
          );
        }
        await Promise.all(jobs);
        const p = products.get(l.asin);
        if (p) item.product = p;
      }
      links.push(item);
    }
    res.json({ source: text, converted: r.converted, links });
  });

  // The permissive CSP is for the proxied Amazon pages only (they use inline scripts and styles); every proxy
  // response sets it, and the browser applies a document's CSP to that document and its subresources.
  const amznProxyCsp =
    "default-src 'self' data: blob: https:; script-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob: https:; style-src 'self' 'unsafe-inline' https:; img-src 'self' data: blob: http: https:; connect-src 'self' data: blob: https:; frame-src 'self' https:; font-src 'self' data: https:; object-src 'none'; form-action 'self'; base-uri 'self'";

  const amznProxy = async (req, res) => {
    let target;
    try {
      target = new URL(String(req.query.u ?? ''));
    } catch {
      return res.status(400).json({ error: 'Bad address.' });
    }
    if (!/^https?:$/.test(target.protocol)) return res.status(400).json({ error: 'Amazon only opens https links here.' });
    const kind = classifyAmznHost(target.hostname, target.pathname);
    if (!kind) return res.status(400).json({ error: `Only Amazon's own pages go through here (got ${target.hostname}).` });

    const headers = {
      'user-agent': UA,
      accept: req.headers.accept ?? 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'en-IN,en;q=0.9,en-US;q=0.8',
    };
    const cookie = amznSession.cookieHeader(target.hostname, target.pathname);
    if (cookie) headers.cookie = cookie;
    const init = { method: req.method, redirect: 'manual', headers, signal: AbortSignal.timeout(20_000) };
    if (req.method === 'POST') {
      headers['content-type'] = req.headers['content-type'] ?? 'application/x-www-form-urlencoded';
      init.body = Buffer.isBuffer(req.body) ? req.body : typeof req.body === 'string' ? Buffer.from(req.body, 'utf8') : JSON.stringify(req.body ?? {});
    }

    let upstream;
    try {
      upstream = await fetchFn(target.href, init);
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') throw new HttpError(504, 'Amazon took too long to answer.');
      throw new HttpError(502, "Couldn't reach Amazon right now. Try again in a moment.");
    }
    // Whatever cookies this response sets are the owner's session: keep them for the next request.
    amznSession.absorbSetCookies(upstream.headers.getSetCookie?.() ?? [], target.hostname, target.pathname);
    persistAmzn();

    if (upstream.status >= 300 && upstream.status < 400) {
      const loc = upstream.headers.get('location');
      upstream.body?.cancel?.().catch?.(() => {});
      // A redirect has no body: in Express 5 the handler must end the response itself, so use res.redirect.
      res.set('X-Frame-Options', 'SAMEORIGIN');
      res.redirect(302, loc ? proxiedUrl(new URL(loc, target.href).href) : '/');
      return;
    }

    const type = upstream.headers.get('content-type') ?? 'application/octet-stream';
    const buf = Buffer.from(await upstream.arrayBuffer());

    // Reaching the Associates dashboard without being bounced to a sign-in form is what proves the login worked.
    if (kind === 'dashboard' && upstream.status === 200 && !/ap_login_form/i.test(buf.toString('utf8'))) {
      amznSession.markConnected(extractAmazonEmail(buf.toString('utf8')));
      persistAmzn();
      res.set({ 'X-Frame-Options': 'SAMEORIGIN', 'Content-Security-Policy': amznProxyCsp });
      return res.type('html').send(CONNECTED_PAGE);
    }

    res.set({ 'X-Frame-Options': 'SAMEORIGIN', 'Content-Security-Policy': amznProxyCsp });
    if (type.includes('text/html')) return res.type('html').send(rewriteHtml(buf.toString('utf8'), target.href));
    if (type.includes('css')) return res.type('css').send(rewriteCss(buf.toString('utf8'), target.href));
    res.type(type).send(buf);
  };
  app.all('/api/amzn/proxy', express.raw({ type: () => true, limit: '2mb' }), amznProxy);

  app.get('/api/activity', (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 200);
    res.json({ items: activity.list(limit) });
  });

  // ---- one-time Telegram app setup (replaces pasting an app id / hash) -----------------

  app.post('/api/setup/api/manual', (req, res) => res.json(apiSetup.setManual(req.body ?? {})));
  app.post('/api/setup/api', (req, res) => res.status(201).json(apiSetup.begin(req.body?.phone)));
  app.get('/api/setup/api/:id', (req, res) => res.json(apiSetup.getAttempt(req.params.id)));
  app.post('/api/setup/api/:id/code', (req, res) => res.json(apiSetup.submitCode(req.params.id, req.body?.code)));
  app.delete('/api/setup/api/:id', (req, res) => {
    apiSetup.cancel(req.params.id);
    res.json({ ok: true });
  });

  // ---- login (QR code or phone code only) ---------------------------------------

  app.post('/api/login/qr', (req, res) => res.status(201).json(manager.beginQr()));
  app.post('/api/login/phone', (req, res) => res.status(201).json(manager.beginPhone(req.body?.phone)));
  app.get('/api/login/:id', (req, res) => res.json(manager.getAttempt(req.params.id)));
  app.post('/api/login/:id/code', (req, res) => res.json(manager.submit(req.params.id, 'code', req.body?.code)));
  app.post('/api/login/:id/password', (req, res) => res.json(manager.submit(req.params.id, 'password', req.body?.password)));
  app.delete('/api/login/:id', (req, res) => {
    manager.cancel(req.params.id);
    res.json({ ok: true });
  });

  // ---- accounts ------------------------------------------------------------------

  const accountView = (id) => manager.listAccounts().find((a) => a.id === id);

  app.patch('/api/accounts/:id', async (req, res) => {
    const { id } = req.params;
    if (!store.getAccount(id)) throw new HttpError(404, 'Account not found.');
    const { label, enabled } = req.body ?? {};
    if (label !== undefined) store.updateAccount(id, { label });
    if (enabled !== undefined) await manager.setEnabled(id, Boolean(enabled));
    res.json(accountView(id));
  });

  app.post('/api/accounts/:id/reconnect', async (req, res) => {
    if (!store.getAccount(req.params.id)) throw new HttpError(404, 'Account not found.');
    await manager.reconnect(req.params.id);
    res.json(accountView(req.params.id));
  });

  app.delete('/api/accounts/:id', async (req, res) => {
    if (!(await manager.removeAccount(req.params.id))) throw new HttpError(404, 'Account not found.');
    res.json({ ok: true });
  });

  app.get('/api/accounts/:id/dialogs', async (req, res) => {
    if (!store.getAccount(req.params.id)) throw new HttpError(404, 'Account not found.');
    res.json({ items: await manager.dialogs(req.params.id, { refresh: req.query.refresh === '1' }) });
  });

  // ---- rules ---------------------------------------------------------------------

  app.get('/api/rules', (req, res) => res.json({ items: store.listRules() }));
  app.post('/api/rules', (req, res) => res.status(201).json(store.addRule(req.body ?? {})));
  app.patch('/api/rules/:id', (req, res) => {
    const rule = store.updateRule(req.params.id, req.body ?? {});
    if (!rule) throw new HttpError(404, 'Rule not found.');
    res.json(rule);
  });
  app.post('/api/rules/:id/move', async (req, res) => {
    res.json(await manager.moveRule(req.params.id, req.body?.accountId, { keepPosting: req.body?.keepPosting === true }));
  });
  app.delete('/api/rules/:id', (req, res) => {
    if (!store.removeRule(req.params.id)) throw new HttpError(404, 'Rule not found.');
    res.json({ ok: true });
  });

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

  // ---- static dashboard -------------------------------------------------------------

  app.use(express.static(config.publicDir, { index: 'index.html', etag: true }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    let status = 500;
    let message = 'Something went wrong.';
    if (err instanceof HttpError) {
      status = err.status;
      message = err.message;
    } else if (err instanceof ValidationError) {
      status = 400;
      message = err.message;
    } else if (err?.type === 'entity.parse.failed') {
      status = 400;
      message = 'Invalid JSON.';
    } else {
      log.error('Unhandled error:', err);
    }
    res.status(status).json({ error: message });
  });

  return app;
}

export function listen(app, { host, port }) {
  return new Promise((resolve, reject) => {
    // Express 5 passes a listen error (EADDRINUSE, EACCES…) to this callback instead of throwing.
    const server = app.listen(port, host, (err) => (err ? reject(err) : resolve(server)));
    // Slow-client protection (Node's defaults are 5 min / 60 s). keepAlive stays above common proxy idle timeouts (60 s).
    server.requestTimeout = 30_000;
    server.headersTimeout = 15_000;
    server.keepAliveTimeout = 65_000;
    server.once('error', reject);
  });
}
