// Facebook web session — for posting to the owner's personal profile.
//
// Facebook has no official API for posting to a personal timeline (Pages need an app and a token; a profile does not).
// So the only way to post as the owner is to act as their browser: keep the cookies Facebook gave them and send the
// same requests a logged-in visitor's browser would. The dashboard lets the owner paste those cookies once; this server
// stores them encrypted (a cookie is a bearer token — anyone holding it is logged in as them), checks they really are
// signed in, and then posts on their behalf.
//
// The cookies that matter are `c_user` (the numeric user id) and `xs` (the session token). `fb_dtsg`, when present, is
// the CSRF-like token posting needs; it is usually read from a page instead (see facebook.js), but a paste that already
// carries it is kept so posting can start without an extra page load.

import { HttpError } from './errors.js';

export const FB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

// The headers a real Chrome navigation carries. Facebook's edge answers a plainer request — just a user agent and the
// cookies — with a bare 400 error page and never the real page, so every request we make sends this identity or
// Facebook never answers at all (which looks, from the outside, like an expired login).
const BROWSER_IDENTITY = {
  'Accept-Language': 'en-US,en;q=0.9',
  'sec-ch-ua': '"Chromium";v="126", "Google Chrome";v="126"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Linux"',
  'upgrade-insecure-requests': '1',
};

const HOME = 'https://www.facebook.com/';
const ME_URL = 'https://www.facebook.com/me';

// A cookie value never contains these, so splitting on them is safe; names are trimmed and compared case-insensitively
// only for the few we look up by hand (Facebook's are lowercase).
const COOKIE_NAMES = ['c_user', 'xs', 'datr', 'sb', 'fr', 'wd', 'fb_dtsg'];

// The audiences a composer post can default to. Anything else is ignored.
export const PRIVACY_VALUES = new Set(['public', 'friends', 'only-me', 'everyone']);

/**
 * Read cookies from whatever the owner pasted: a `Cookie:` request header, a `document.cookie` string, a
 * `{ name: value }` object, or a list of `{ name, value }` / `"name=value"` items. Returns `[{ name, value }]`,
 * last one of a repeated name winning, in the order they were given.
 */
/** Set-Cookie attribute names that can masquerade as cookies when a header is split carelessly. */
const COOKIE_ATTR = /^(max-age|samesite|domain|expires|path|secure|httponly|partitioned)$/i;

/** Keep only real cookies: attribute names are header fragments, and a value carrying ';' is truncated to the
 * pair it started with — dropping the whole entry would throw away the real cookie it belongs to. */
export function cleanCookieJar(list) {
  return (Array.isArray(list) ? list : [])
    .map((c) => (c && typeof c.name === 'string' && typeof c.value === 'string' ? { name: c.name.trim(), value: c.value.split(';')[0].trim() } : null))
    .filter((c) => c && c.name && !COOKIE_ATTR.test(c.name) && c.value);
}

export function parseCookieInput(input) {
  const out = [];
  const seen = new Set();
  const put = (name, value) => {
    name = String(name ?? '').trim();
    if (!name || COOKIE_ATTR.test(name)) return;
    value = String(value ?? '').trim().split(';')[0].trim(); // a value carrying ';' means a jar was split mid-header
    if (!value) return;
    if (seen.has(name)) out.splice(out.findIndex((c) => c.name === name), 1);
    seen.add(name);
    out.push({ name, value });
  };

  if (typeof input === 'string') {
    // a pasted request header may carry the "Cookie:" label; drop it and any stray quotes
    const body = input.replace(/^\s*cookie\s*:\s*/i, '').replace(/^["']|["']$/g, '');
    for (const part of body.split(/[;\n\r]+/)) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      put(part.slice(0, eq), part.slice(eq + 1));
    }
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (item && typeof item === 'object') put(item.name, item.value);
      else if (typeof item === 'string') {
        const eq = item.indexOf('=');
        if (eq > 0) put(item.slice(0, eq), item.slice(eq + 1));
      }
    }
  } else if (input && typeof input === 'object') {
    for (const [name, value] of Object.entries(input)) put(name, value);
  }
  return out;
}

/** The value of one cookie, or '' when it isn't there. */
export function cookieValue(cookies, name) {
  const hit = (cookies ?? []).find((c) => c?.name === name);
  return hit && typeof hit.value === 'string' ? hit.value : '';
}

/**
 * The cookies a response hands back in its `Set-Cookie` headers, as `[{ name, value }]` with the attributes
 * (Path, Expires, HttpOnly…) dropped. This is how a jar stays in step with the tokens Facebook rotates on ordinary
 * visits; see FacebookSession.mergeCookies for what they are folded into.
 */
export function parseSetCookies(res) {
  const lines = typeof res?.headers?.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const out = [];
  for (const line of lines) {
    const [pair] = String(line).split(';');
    const eq = pair.indexOf('=');
    if (eq > 0) out.push({ name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim() });
  }
  return out;
}

/**
 * An Facebook cookie jar plus who it belongs to. Only facebook.com is ever contacted, so cookies are kept as a flat
 * name/value list rather than a domain/path jar.
 */
export class FacebookSession {
  #cookies = [];
  #connectedAt = null;
  #userId = null;
  #name = null;
  // how the owner wants their posts to look by default: audience ('public'|'friends'|'only-me'|'everyone'|null)
  // and whether posts get Facebook's AI label (true/false/null). Applied to every automated post unless the
  // caller overrides it.
  #defaults = { privacy: null, aiLabel: null };
  // when Facebook last told us the login is gone (a post or a check came back saying so), or null while it looks fine.
  // Kept on the session so it survives the round trip through the store and is cleared by fresh cookies or a good check.
  #expiredAt = null;
  // the owner's own name for this account ("Main profile", "Shop page"…), set when it is connected. Facebook's name
  // can repeat or be unreadable; this is what the dashboard shows instead when it is set.
  #label = null;
  // when Facebook last answered this jar as a live login — a good post, a good check, or a keep-alive ping. The
  // dashboard shows it: it is how the owner sees the login being kept alive rather than left to rot.
  #refreshedAt = null;

  static load(state) {
    const s = new FacebookSession();
    if (state && typeof state === 'object') {
      s.#cookies = cleanCookieJar(state.cookies);
      s.#connectedAt = typeof state.at === 'string' ? state.at : null;
      s.#userId = typeof state.userId === 'string' ? state.userId : null;
      s.#name = typeof state.name === 'string' ? state.name : null;
      s.#expiredAt = typeof state.expiredAt === 'string' ? state.expiredAt : null;
      s.#label = typeof state.label === 'string' && state.label.trim() ? state.label.trim().slice(0, 60) : null;
      s.#refreshedAt = typeof state.refreshedAt === 'string' ? state.refreshedAt : null;
      const d = state.defaults && typeof state.defaults === 'object' ? state.defaults : {};
      if (PRIVACY_VALUES.has(d.privacy)) s.#defaults.privacy = d.privacy;
      if (typeof d.aiLabel === 'boolean') s.#defaults.aiLabel = d.aiLabel;
      if (!cookieValue(s.#cookies, 'c_user')) s.#connectedAt = null; // a jar without a user id is not a login
    }
    return s;
  }

  serialize() {
    return { connected: Boolean(this.#connectedAt), at: this.#connectedAt, userId: this.#userId, name: this.#name, defaults: { ...this.#defaults }, cookies: this.#cookies, expiredAt: this.#expiredAt, label: this.#label, refreshedAt: this.#refreshedAt };
  }

  get status() {
    return { connected: Boolean(this.#connectedAt), userId: this.#userId, name: this.#name, at: this.#connectedAt, defaults: { ...this.#defaults }, expiredAt: this.#expiredAt, label: this.#label, refreshedAt: this.#refreshedAt };
  }

  /** Remember that Facebook answered this jar as a live login just now — the login is being kept alive, not left idle. */
  markRefreshed() {
    this.#refreshedAt = new Date().toISOString();
    return this.#refreshedAt;
  }

  get refreshedAt() {
    return this.#refreshedAt;
  }

  /**
   * Fold cookies Facebook handed back into the stored jar: known names take the new value, new names are added,
   * nothing is dropped. Facebook rotates some of its tokens (datr, xs, wd…) on ordinary visits, and a jar that keeps
   * sending the old ones drifts behind the session it belongs to — one of the ways a login "expires" early while the
   * owner's own browser is still signed in. Returns how many values changed.
   */
  mergeCookies(cookies) {
    let changed = 0;
    for (const { name, value } of parseCookieInput(cookies)) {
      const i = this.#cookies.findIndex((c) => c.name === name);
      if (i === -1) {
        this.#cookies.push({ name, value });
        changed += 1;
      } else if (this.#cookies[i].value !== value) {
        this.#cookies[i] = { name, value };
        changed += 1;
      }
    }
    return changed;
  }

  /** The owner's own name for the account, or null. Blank means none; long names are cut to what fits. */
  setLabel(label) {
    const t = String(label ?? '').trim().slice(0, 60);
    this.#label = t || null;
    return this.#label;
  }

  get label() {
    return this.#label;
  }

  /** Remember that Facebook answered a post (or a check) saying the login is gone, and when. */
  markExpired() {
    this.#expiredAt = new Date().toISOString();
    return this.#expiredAt;
  }

  clearExpired() {
    this.#expiredAt = null;
  }

  get expiredAt() {
    return this.#expiredAt;
  }

  get defaults() {
    return { ...this.#defaults };
  }

  /** Remember how the owner wants their posts to look (audience and AI label). Unknown values are ignored. */
  setDefaults({ privacy = undefined, aiLabel = undefined } = {}) {
    if (PRIVACY_VALUES.has(privacy)) this.#defaults.privacy = privacy;
    if (privacy === null) this.#defaults.privacy = null;
    if (typeof aiLabel === 'boolean' || aiLabel === null) this.#defaults.aiLabel = aiLabel;
    return this.defaults;
  }

  get connected() {
    return Boolean(this.#connectedAt);
  }

  /** Replace the jar. Keeps the owner's id/name unless the new cookies carry a different `c_user`. */
  set(cookies, { userId = null, name = null } = {}) {
    this.#cookies = parseCookieInput(cookies);
    const id = cookieValue(this.#cookies, 'c_user');
    if (id) this.#userId = id;
    else if (userId) this.#userId = String(userId);
    this.#name = name || this.#name;
    this.#connectedAt = cookieValue(this.#cookies, 'c_user') ? new Date().toISOString() : null;
    this.#expiredAt = null; // fresh cookies are a fresh login, whatever was said about the old ones
    return this.status;
  }

  clear() {
    this.#cookies = [];
    this.#connectedAt = null;
    this.#userId = null;
    this.#name = null;
    this.#expiredAt = null;
    this.#label = null;
    this.#refreshedAt = null;
  }

  /** The Cookie header value for facebook.com, or '' when the jar is empty. */
  cookieHeader() {
    return this.#cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  }

  /** The cookies, as the browser would send them, plus the headers every request to facebook.com carries. */
  headers(extra = {}) {
    const cookie = this.cookieHeader();
    return { 'User-Agent': FB_UA, ...(cookie ? { Cookie: cookie } : {}), ...BROWSER_IDENTITY, ...extra };
  }

  /**
   * Headers for fetching an HTML page the way a browser's address bar would: the navigation headers a real page load
   * sends on top of the identity. Facebook's edge only serves the real page (and the token on it) to those.
   */
  pageHeaders(extra = {}) {
    return this.headers({
      Accept: 'text/html',
      'sec-fetch-dest': 'document',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-site': 'none',
      'sec-fetch-user': '?1',
      ...extra,
    });
  }
}

// The pages that mean "not signed in": a redirect to any of these is Facebook telling us the cookies are gone.
const LOGGED_OUT = /\/(login|checkpoint|recover|two_steps|two-step|reset|regulations|legal|policy)\b/i;
// A page whose title is the login wall, not a person: "Facebook – log in or sign up", "Log into Facebook", …
const LOGIN_WALL_TITLE = /log ?in|sign ?up/i;

const EXPIRED_MESSAGE = 'Facebook did not accept these cookies — the login looks expired. Copy them again from a browser that is still signed in.';

/** A stored "name" that is really the login wall's title: show nothing instead of it. */
export const isLoginWallName = (name) => typeof name === 'string' && LOGIN_WALL_TITLE.test(name);
const PROFILE_ID = /profile\.php\?id=(\d{5,})/;
const PROFILE_PATH = /facebook\.com\/(\d{6,})(?:[/?#]|$)/;
const USERNAME_PATH = /facebook\.com\/(?!posts|photos|settings|friends|events|groups|pages|watch|marketplace|messages|notifications|me|login|logout|checkpoint|reset|recover|help|legal|policy|privacy|terms|watch|gaming|fundraisers|saved|recent|bookmarks|events)([A-Za-z0-9.\-_]{3,})(?:[?#/]|$)/;

/**
 * Check that the jar really is signed in, and read who it belongs to. Best-effort: a network blip must not reject a
 * valid paste, so only a clear "redirected to the login page" is a failure. Returns `{ connected, userId, name }`, or
 * throws an Error with a 409 `status` when Facebook says the session is gone.
 */
export async function verifyFacebook({ session, fetchFn = fetch, timeoutMs = 15_000 } = {}) {
  if (!session?.cookieHeader()) throw new HttpError(409, 'Add your Facebook cookies first.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    // /me answers a logged-in browser with a redirect to their timeline, and a visitor with the login page.
    res = await fetchFn(ME_URL, { method: 'GET', redirect: 'manual', signal: controller.signal, headers: session.pageHeaders() });
  } catch (e) {
    // network problem: keep whatever we have (the paste itself proved c_user is present) rather than reject it
    return { connected: true, userId: session.status.userId || cookieValue(session.serialize().cookies, 'c_user') || null, name: session.status.name || null, verified: false, note: 'Facebook could not be reached to confirm the login, so it was saved as it is.', setCookies: [] };
  } finally {
    clearTimeout(timer);
  }

  // the tokens Facebook hands back with its answer: folding them into the stored jar is what keeps the jar in step
  // with the session instead of drifting behind it
  const setCookies = parseSetCookies(res);
  const location = res.headers?.get?.('location') ?? '';
  const status = res.status ?? 0;
  // 3xx to the login / checkpoint, a 200 that is a login wall, or a hard 401/403 means the cookies are not signed in
  if ((status >= 300 && status < 400 && LOGGED_OUT.test(location)) || (status === 200 && /login/i.test(location)) || status === 401 || status === 403) {
    throw new HttpError(409, EXPIRED_MESSAGE);
  }

  // logged in: pull the user id out of wherever /me sent us, and try to read the display name from the timeline
  let userId = session.status.userId || cookieValue(session.serialize().cookies, 'c_user') || null;
  let name = session.status.name || null;
  if (status >= 300 && status < 400 && location) {
    // /me sends a signed-in browser to its own timeline. A send anywhere else — the bare homepage, say — is
    // Facebook answering like a visitor, not confirmation of a login.
    const m = location.match(PROFILE_ID) ?? location.match(PROFILE_PATH);
    if (!m && !USERNAME_PATH.test(location)) throw new HttpError(409, EXPIRED_MESSAGE);
    if (m?.[1]) userId = m[1];
    const page = await fetchProfileName(location, { session, fetchFn, timeoutMs }).catch(() => null);
    if (page) {
      name = page.name || name;
      // the timeline visit rotates tokens too; those come back with the same fold-in
      setCookies.push(...(page.setCookies ?? []));
    }
  } else if (status === 200) {
    const body = await res.text().catch(() => '');
    name = readTitle(body) || null;
  }
  // a title that is the login wall, from any branch, is not a person's name
  if (name && LOGIN_WALL_TITLE.test(name)) throw new HttpError(409, EXPIRED_MESSAGE);
  // a logged-in browser is answered with a 2xx, or sent (3xx) to its timeline; anything else is not confirmation
  return { connected: true, userId, name, verified: status >= 200 && status < 400, setCookies };
}

/** Fetch a profile page: a best-effort display name plus whatever tokens the visit handed back. Never throws. */
async function fetchProfileName(url, { session, fetchFn, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { redirect: 'follow', signal: controller.signal, headers: session.pageHeaders() });
    if (!res.ok) return null;
    return { name: readTitle(await res.text()), setCookies: parseSetCookies(res) };
  } finally {
    clearTimeout(timer);
  }
}

function readTitle(html) {
  const m = String(html).match(/<title[^>]*>([^<]{1,120})<\/title>/i);
  if (!m) return null;
  // Facebook titles look like "Name | Facebook" or "Name on Facebook"
  const t = m[1].replace(/\s*[|\-–]\s*Facebook\s*$/i, '').replace(/\bon Facebook\s*$/i, '').trim();
  return t || null;
}

/** The page shown where a paste happens is not needed (posting is same-origin), but this marks a connected jar. */
export const FB_COOKIE_FIELDS = COOKIE_NAMES;
export { HOME as FB_HOME, ME_URL as FB_ME_URL };