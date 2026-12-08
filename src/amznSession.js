// Amazon web session — for creating short links.
//
// Amazon only makes short links (amzn.to, link.amazon) from inside your own Associates session; there is no keyless API.
// So the dashboard lets the owner log into the Associates site through a same-origin proxy: every page, form and image
// is fetched by this server from Amazon with the saved cookies, the HTML is rewritten so it all stays on our origin,
// and the cookies Amazon sets are kept in the store. Once the login ends at the dashboard, short links can be created
// on the owner's behalf.
//
// Only Amazon's own hosts (plus the captcha service, when Amazon uses one) may be proxied — a login page can never
// make the server fetch somewhere else.

export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

// The store the owner works in: the Associates sign-in and dashboard are taken from there.
export const AMZN_STORE = 'amazon.in';
export const SIGNIN_URL =
  `https://www.${AMZN_STORE}/ap/signin?openid.pape.max_auth_age=3600` +
  `&openid.return_to=${encodeURIComponent(`https://affiliate-program.${AMZN_STORE}/home`)}` +
  `&openid.identity=http://specs.openid.net/auth/2.0/identifier_select` +
  `&openid.assoc_handle=amzn_associates_in&openid.mode=checkid_setup&language=en_IN` +
  `&openid.claimed_id=http://specs.openid.net/auth/2.0/identifier_select&openid.ns=http://specs.openid.net/auth/2.0`;

// The dashboard page the login redirects to when it succeeds: reaching it with 200 is what marks the session connected.
const DASHBOARD_PATH = '/home';

const TLDS = new Set(['com', 'co.uk', 'in', 'de', 'fr', 'it', 'es', 'com.au', 'ca', 'com.br', 'com.mx', 'co.jp', 'sg', 'nl', 'se', 'pl', 'com.be', 'com.tr', 'ae', 'sa', 'eg', 'co.za', 'ie']);

/**
 * "www.amazon.in" → "web"; "affiliate-program.amazon.in" → "dashboard"; "m.media-amazon.com" → "media";
 * Google's recaptcha paths → "captcha" (the only thing the login page loads from there); anything else, including
 * lookalikes, → null so it is refused.
 */
export function classifyAmznHost(hostname, pathname = '/') {
  const host = String(hostname).toLowerCase().replace(/\.$/, '');
  if (/^images-[a-z0-9-]{1,10}\.ssl-images-amazon\.com$/.test(host) || host === 'ssl-images-amazon.com') return 'media';
  if (host === 'm.media-amazon.com') return 'media';
  // Amazon's telemetry pixels, e.g. "fls-eu.amazon.in"
  for (const t of TLDS) {
    if (host === `fls.amazon.${t}` || /^fls-[a-z]{2,4}\.amazon\.[a-z.]+$/.test(host) && host.endsWith(`.amazon.${t}`)) return 'media';
  }
  if (host === 'www.google.com' || host === 'recaptcha.google.com' || host === 'www.gstatic.com') {
    return /^\/recaptcha\//.test(pathname) ? 'captcha' : null;
  }
  for (const t of TLDS) {
    const base = `amazon.${t}`;
    if (host === base) return 'web';
    if (host.endsWith(`.${base}`)) {
      const prefix = host.slice(0, -(base.length + 1)); // "www", "m", "affiliate-program"
      if (prefix === 'affiliate-program') return 'dashboard';
      if (prefix === 'www' || prefix === 'm' || prefix === 'smile') return 'web';
    }
  }
  return null;
}

/** The proxied address for an Amazon URL — the browser only ever sees our own origin. */
export function proxiedUrl(target) {
  return `/api/amzn/proxy?u=${encodeURIComponent(target)}`;
}

const SKIP = /^(?:data:|blob:|javascript:|mailto:|tel:|about:|#)/i;

// Amazon writes its attributes with HTML entities ("action="/ax/claim?a=1&amp;b=2""), and the URL parser
// keeps "&amp;" as literal text, corrupting every query string. Decode the entities a browser would decode.
// "&amp;" is decoded last so that "&amp;lt;" survives as the literal text "&lt;".
function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&(lt|gt|quot|apos|nbsp);/g, (m, n) => ({ lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' })[n])
    .replace(/&amp;/g, '&');
}

/** Rewrite every URL in a proxied HTML document back through the proxy. */
export function rewriteHtml(html, pageUrl) {
  const baseM = String(html).match(/<base\b[^>]*href\s*=\s*["']([^"']*)["']/i);
  const base = baseM ? (() => {
    try {
      return new URL(baseM[1], pageUrl).href;
    } catch {
      return pageUrl;
    }
  })() : pageUrl;

  const wrap = (raw) => {
    const t = decodeEntities(raw).trim();
    if (!t || SKIP.test(t)) return raw;
    let abs;
    try {
      abs = new URL(t, base);
    } catch {
      return raw;
    }
    if (!/^https?:$/.test(abs.protocol)) return raw;
    return proxiedUrl(abs.href);
  };

  let out = String(html);
  out = out.replace(/\b(href|src|action|formaction|data-src|data-lazy-src)\s*=\s*"([^"]*)"/gi, (m, attr, v) => `${attr}="${wrap(v)}"`);
  out = out.replace(/\b(href|src|action|formaction|data-src|data-lazy-src)\s*=\s*'([^']*)'/gi, (m, attr, v) => `${attr}='${wrap(v)}'`);
  out = out.replace(/\bsrcset\s*=\s*"([^"]*)"/gi, (m, v) => `srcset="${v.split(',').map((p) => { const [u, d] = p.trim().split(/\s+/); return (u ? wrap(u) : u ?? '') + (d ? ' ' + d : ''); }).join(', ')}"`);
  out = out.replace(/<meta\b[^>]*>/gi, (tag) => (/http-equiv\s*=\s*["']refresh["']/i.test(tag) ? tag.replace(/url\s*=\s*([^\s;"']+)/i, (m, u) => `url=${wrap(u)}`) : tag));
  return out;
}

/** Rewrite url(…) and @import in a proxied stylesheet. */
export function rewriteCss(css, pageUrl) {
  const wrap = (raw) => {
    const t = raw.trim();
    if (!t || SKIP.test(t)) return raw;
    try {
      const abs = new URL(t, pageUrl);
      return /^https?:$/.test(abs.protocol) ? proxiedUrl(abs.href) : raw;
    } catch {
      return raw;
    }
  };
  return String(css)
    .replace(/@import\s+"([^"]+)"/g, (m, u) => `@import "${wrap(u)}"`)
    .replace(/@import\s+url\(\s*(['"]?)([^)'"]+)\1\s*\)/g, (m, q, u) => `@import url(${q}${wrap(u)}${q})`)
    .replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/g, (m, q, u) => (SKIP.test(u.trim()) ? m : `url(${q}${wrap(u)}${q})`));
}

// ---------------------------------------------------------------------------------------------------------------------
// the cookie jar
// ---------------------------------------------------------------------------------------------------------------------

/**
 * An Amazon cookie jar plus the connection state. Cookies are kept per name+domain+path (the usual merge rules),
 * expired ones are dropped, and what is sent is the standard "domain is a suffix, path is a prefix" match.
 */
export class AmazonSession {
  #cookies = [];
  #connectedAt = null;
  #email = null;

  static load(state) {
    const s = new AmazonSession();
    if (state && typeof state === 'object') {
      if (Array.isArray(state.cookies)) s.#cookies = state.cookies.filter((c) => c && typeof c.name === 'string' && typeof c.value === 'string' && typeof c.domain === 'string');
      s.#connectedAt = typeof state.at === 'string' ? state.at : null;
      s.#email = typeof state.email === 'string' ? state.email : null;
      if (s.#cookies.length === 0) s.#connectedAt = null; // a connection without cookies is not a connection
    }
    return s;
  }

  serialize() {
    return { connected: Boolean(this.#connectedAt), at: this.#connectedAt, email: this.#email, cookies: this.#cookies };
  }

  get status() {
    return { connected: Boolean(this.#connectedAt), at: this.#connectedAt, email: this.#email };
  }

  clear() {
    this.#cookies = [];
    this.#connectedAt = null;
    this.#email = null;
  }

  markConnected(email = null) {
    this.#connectedAt = new Date().toISOString();
    if (email) this.#email = email;
  }

  #domainMatches(domain, host) {
    return host === domain || host.endsWith(`.${domain}`);
  }

  #pathMatches(path, reqPath) {
    if (path === '/' || path === '') return true;
    if (!reqPath.startsWith(path)) return false;
    return path.endsWith('/') || reqPath[path.length] === '/';
  }

  /** Absorb the Set-Cookie headers of one response, keeping the usual merge and expiry rules. */
  absorbSetCookies(setCookies, host, path) {
    for (const raw of setCookies ?? []) {
      const parts = String(raw).split(';').map((s) => s.trim());
      const eq = parts[0]?.indexOf('=');
      if (eq === undefined || eq <= 0) continue;
      const name = parts[0].slice(0, eq);
      const value = parts[0].slice(eq + 1);
      let domain = host;
      let p = '/';
      let expires = null;
      let secure = false;
      let httpOnly = false;
      for (const attr of parts.slice(1)) {
        const i = attr.indexOf('=');
        const key = (i < 0 ? attr : attr.slice(0, i)).toLowerCase();
        const v = i < 0 ? '' : attr.slice(i + 1);
        if (key === 'domain') domain = v.replace(/^\./, '').toLowerCase();
        else if (key === 'path') p = v || '/';
        else if (key === 'expires') {
          const t = Date.parse(v);
          if (Number.isFinite(t)) expires = t;
        } else if (key === 'max-age') {
          const t = Date.now() + Number(v) * 1000;
          if (Number.isFinite(t)) expires = t;
        } else if (key === 'secure') secure = true;
        else if (key === 'httponly') httpOnly = true;
      }
      const gone = !value || (expires !== null && expires <= Date.now());
      this.#cookies = this.#cookies.filter((c) => !(c.name === name && c.domain === domain && c.path === p));
      if (!gone) this.#cookies.push({ name, value, domain, path: p, expires, secure, httpOnly });
    }
  }

  /** The Cookie header value for a request to host/path, or '' when nothing applies. */
  cookieHeader(host, path) {
    const h = host.toLowerCase();
    return this.#cookies
      .filter((c) => this.#domainMatches(c.domain, h) && this.#pathMatches(c.path, path))
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
  }
}

/** The little page shown in place of the dashboard once the login has succeeded. */
export const CONNECTED_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Amazon connected</title></head>
<body style="font-family:system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0;background:#f6f8fa;color:#1f2933">
<div id="amzn-connected" style="text-align:center">
  <div style="font-size:44px;line-height:1;margin-bottom:12px">&#10003;</div>
  <h2 style="margin:0 0 8px">Amazon connected</h2>
  <p style="margin:0;color:#52606d">Short links can now be created. You can close this window.</p>
</div>
</body></html>`;
