/**
 * Client for https://my.telegram.org — the page where a Telegram account owner gets an "app api_id / api_hash".
 *
 * It does what the web form does, on behalf of the person running this server and for THEIR OWN account:
 *   1. POST /auth/send_password {phone}                          → {"random_hash": …}; Telegram messages a login code
 *   2. POST /auth/login {phone, random_hash, password, remember} → "true" + cookie `stel_token`
 *   3. GET  /apps                                                → the app's api_id / api_hash, or the
 *                                                                  <form id="app_create_form"> → POST /apps/create
 *                                                                  with ALL of the form's hidden fields + the app details
 * The flow follows public write-ups of the site and a maintained 2026 parser (the page was redesigned: the id sits in a
 * copy button's data-copy attribute, the hash in a "spoiler" element's data-value attribute). It is not a documented API.
 *
 * Notes
 *  - The site is not an API: if Telegram changes it, failures say which step failed and what came back
 *    (`PortalError.diag`, shown as "Details" in the dashboard) so it can be fixed.
 *  - The login code / cookies live only in memory for the duration of one attempt.
 *  - Diagnostics never contain a signed-in page's content (it holds the api_hash) and are scrubbed of hashes/tokens.
 */

const BASE = 'https://my.telegram.org';

/** kind: rate-limit | bad-phone | bad-code | blocked | network | refused | unexpected */
export class PortalError extends Error {
  constructor(message, kind = 'unexpected', diag = null) {
    super(message);
    this.name = 'PortalError';
    this.kind = kind;
    this.diag = diag; // { step, status, contentType, title, snippet?, markers? } — safe to show to the operator
  }
}

// ---- diagnostics -------------------------------------------------------------------------------------

const STEP_LABEL = { 'send-code': 'asking for the login code', login: 'signing in', apps: 'reading the apps page', create: 'registering the app', network: 'connecting' };

const pageTitle = (text) => {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text);
  return m ? m[1].replace(/\s+/g, ' ').trim().slice(0, 80) || null : null;
};

/** Why a fetch() failed, in a few words: the system error code when there is one (Node hides it in `cause`). */
function netReason(e) {
  const c = e?.cause;
  return String(c?.code ?? c?.errors?.[0]?.code ?? (c?.message ? String(c.message).slice(0, 60) : null) ?? e?.name ?? 'error');
}

/** Plain text of a body with anything token-like removed. */
function safeSnippet(text) {
  const plain = String(text)
    .replace(/<head[\s\S]*?<\/head>/gi, ' ') // the title is reported separately
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return plain
    .replace(/"random_hash"\s*:\s*"[^"]*"/gi, '"random_hash":"[redacted]"')
    .replace(/[0-9a-f]{32}/gi, '[hex]')
    .replace(/[A-Za-z0-9_-]{20,}/g, '[token]')
    .slice(0, 160);
}

/** What came back, described without secrets. Bodies before sign-in are quoted; signed-in pages only as structure. */
export function diagnose(step, res) {
  const d = { step, status: res.status, contentType: String(res.contentType ?? '').split(';')[0].trim() || null, title: pageTitle(res.text) };
  if (step === 'send-code' || step === 'login' || (step === 'create' && res.text.length <= 200)) d.snippet = safeSnippet(res.text);
  if (step === 'apps' || step === 'create') {
    d.markers = {
      appIdLabel: ID_ANCHOR.test(res.text),
      createForm: /id\s*=\s*["']app_create_form["']/i.test(res.text) || /name\s*=\s*["']hash["']/i.test(res.text),
      dataValues: (res.text.match(/data-(?:copy|value)\s*=/gi) ?? []).length,
      signInForm: /auth\/send_password|name\s*=\s*["']phone["']/i.test(res.text),
    };
  }
  return d;
}

/** One line for the dashboard / logs. */
export function describeDiag(d) {
  if (!d) return null;
  const parts = [`while ${STEP_LABEL[d.step] ?? d.step}`];
  if (d.status) parts.push(`HTTP ${d.status}`);
  if (d.contentType) parts.push(d.contentType);
  if (d.title) parts.push(`page “${d.title}”`);
  if (d.snippet) parts.push(`it said “${d.snippet}”`);
  if (d.markers) {
    const m = d.markers;
    parts.push(`page has: ${[m.appIdLabel && 'app id label', m.createForm && 'create form', m.dataValues && `${m.dataValues} data-value/copy fields`, m.signInForm && 'sign-in form'].filter(Boolean).join(', ') || 'none of the expected parts'}`);
  }
  return parts.join(' · ');
}

// ---- reading the /apps page ----------------------------------------------------------------------------

const WINDOW = 3000; // how far after a label to look for its value
// "App api_id" / "App api_hash" (the 2026 page) or for="app_id" / for="app_hash" (the older page). A bare "api_id" is
// not an anchor: the page's intro text mentions it too.
const ID_ANCHOR = /(?:\bapp\s+api_|for\s*=\s*["']app_)id\b/i;
const HASH_ANCHOR = /(?:\bapp\s+api_|for\s*=\s*["']app_)hash\b/i;

const unescapeHtml = (v) => v.replace(/&quot;/g, '"').replace(/&#0?39;|&#x27;/gi, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const attr = (tag, name) => {
  const m = new RegExp(`(?<![\\w-])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag);
  return m ? (m[1] ?? m[2]) : null;
};
const windowAfter = (text, anchor) => {
  const m = anchor.exec(text);
  return m ? text.slice(m.index, m.index + WINDOW) : null;
};

/** The hidden fields of the "create application" form, which must all be sent back. */
function parseCreateForm(text) {
  const body = /<form\b[^>]*\bid\s*=\s*["']app_create_form["'][^>]*>([\s\S]*?)<\/form>/i.exec(text)?.[1];
  const fields = {};
  if (body) {
    for (const [tag] of body.matchAll(/<input\b[^>]*>/gi)) {
      if (attr(tag, 'type')?.toLowerCase() !== 'hidden') continue;
      const name = attr(tag, 'name');
      if (name) fields[name] = unescapeHtml(attr(tag, 'value') ?? '');
    }
  }
  if (Object.keys(fields).length) return fields;
  // the older page: a lone hidden "hash" input
  const legacy = /<input\b[^>]*(?<![\w-])name\s*=\s*["']hash["'][^>]*>/i.exec(text)?.[0];
  const value = legacy && attr(legacy, 'value');
  return value ? { hash: unescapeHtml(value) } : null;
}

/**
 * Returns
 *   { kind: 'credentials', apiId, apiHash }  an app exists
 *   { kind: 'create', fields }               no app yet; the create form's hidden fields
 *   null                                     not a page we understand (e.g. not signed in)
 *
 * It is anchored on the field LABELS and the SHAPE of the values (digits; 32 hex), not on exact markup, so cosmetic
 * redesigns don't break it and a wrong match can't pass as credentials. The id is read from a copy button's
 * data-copy / data-value attribute (or as text), the hash from the first standalone 32-hex string after its label
 * (the current page keeps it in a data-value attribute behind a "spoiler").
 */
export function parseAppsPage(html) {
  const text = String(html ?? '');

  const idWin = windowAfter(text, ID_ANCHOR);
  const hashWin = windowAfter(text, HASH_ANCHOR);
  const spans = [...text.matchAll(/<span\b[^>]*\binput-xlarge\b[^>]*>([\s\S]*?)<\/span>/gi)].map((m) => m[1].replace(/<[^>]+>/g, '').trim());

  const id =
    (idWin && (/data-(?:copy|value)\s*=\s*["'](\d{3,12})["']/i.exec(idWin)?.[1] ?? />\s*(\d{3,12})\s*</.exec(idWin)?.[1])) ||
    spans.find((v) => /^\d{3,12}$/.test(v));
  const hash =
    (hashWin && /(?<![0-9a-f])([0-9a-f]{32})(?![0-9a-f])/i.exec(hashWin)?.[1]) ||
    spans.find((v) => /^[0-9a-f]{32}$/i.test(v));
  if (id && hash) return { kind: 'credentials', apiId: Number(id), apiHash: hash.toLowerCase() };

  const fields = parseCreateForm(text);
  return fields ? { kind: 'create', fields } : null;
}

const looksLikeHtml = (t) => /<\s*(html|body|!doctype)/i.test(t);

// ---- the client ------------------------------------------------------------------------------------------

export class DevPortal {
  #fetch;
  #base;
  #ua;
  #timeoutMs;
  #jar = new Map();
  #phone = null;
  #randomHash = null;

  constructor({ fetchImpl = globalThis.fetch, baseUrl = BASE, userAgent = 'Mozilla/5.0 (compatible; TelegramAutoForward/1.0)', timeoutMs = 20_000 } = {}) {
    this.#fetch = fetchImpl;
    this.#base = baseUrl;
    this.#ua = userAgent;
    this.#timeoutMs = timeoutMs;
  }

  #remember(res) {
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const [pair, ...attrs] = line.split(';');
      const eq = pair.indexOf('=');
      if (eq < 1) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = value === '' || attrs.some((a) => /^\s*max-age\s*=\s*0\s*$/i.test(a));
      if (expired) this.#jar.delete(name);
      else this.#jar.set(name, value);
    }
  }

  async #request(method, pathname, { form } = {}) {
    let url = new URL(pathname, this.#base);
    let verb = method;
    let body = form ? new URLSearchParams(form).toString() : undefined;

    for (let hop = 0; hop < 5; hop++) {
      const headers = {
        'User-Agent': this.#ua,
        Accept: '*/*',
        ...(this.#jar.size ? { Cookie: [...this.#jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      };
      let res;
      try {
        res = await this.#fetch(url, { method: verb, headers, body, redirect: 'manual', signal: AbortSignal.timeout(this.#timeoutMs) });
      } catch (e) {
        throw new PortalError(`Could not reach my.telegram.org (${netReason(e)})`, 'network', { step: 'network', status: null, contentType: null, title: null, snippet: netReason(e) });
      }
      this.#remember(res); // cookies on redirects count too
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        url = new URL(location, url);
        verb = 'GET';
        body = undefined;
        continue;
      }
      return { status: res.status, text: await res.text(), contentType: res.headers.get('content-type') };
    }
    throw new PortalError('my.telegram.org redirected too many times', 'unexpected', { step: 'network', status: null, contentType: null, title: null, snippet: 'redirect loop' });
  }

  #failure(res, step, whenCodeWrong = false) {
    const t = res.text;
    const diag = diagnose(step, res);
    if (res.status === 429 || /too many (tries|attempts)|try again later|flood/i.test(t)) return new PortalError('Telegram asked for a pause', 'rate-limit', diag);
    if (res.status === 403 || res.status === 503) return new PortalError(`my.telegram.org refused the request (HTTP ${res.status})`, 'blocked', diag);
    if (!whenCodeWrong && /phone/i.test(t) && /invalid|incorrect|not (valid|registered)|unknown/i.test(t) && !looksLikeHtml(t)) return new PortalError('Telegram did not accept the phone number', 'bad-phone', diag);
    if (whenCodeWrong && !looksLikeHtml(t) && res.status < 500) return new PortalError('The login code was not accepted', 'bad-code', diag);
    return new PortalError(`Unexpected answer from my.telegram.org (HTTP ${res.status})`, 'unexpected', diag);
  }

  /** Step 1: Telegram sends a login code to this account's Telegram app. */
  async sendCode(phone) {
    const res = await this.#request('POST', '/auth/send_password', { form: { phone } });
    let data = null;
    try {
      data = JSON.parse(res.text);
    } catch {
      /* not JSON */
    }
    if (res.status === 200 && typeof data?.random_hash === 'string' && data.random_hash) {
      this.#phone = phone;
      this.#randomHash = data.random_hash;
      return;
    }
    throw this.#failure(res, 'send-code');
  }

  /** Step 2: the code Telegram sent (letters and digits). */
  async verify(code) {
    if (!this.#randomHash) throw new PortalError('sendCode() must come first', 'unexpected', { step: 'login', status: null, contentType: null, title: null, snippet: 'internal: no code was requested' });
    const res = await this.#request('POST', '/auth/login', { form: { phone: this.#phone, random_hash: this.#randomHash, password: code, remember: '0' } });
    if (res.status === 200 && res.text.trim() === 'true' && this.#jar.has('stel_token')) return;
    throw this.#failure(res, 'login', true);
  }

  /** Step 3: the existing app's credentials, or register one and read it back. */
  async credentials({ title, shortName, description = '' }) {
    const read = async () => {
      const res = await this.#request('GET', '/apps');
      if (res.status !== 200) throw this.#failure(res, 'apps');
      return { res, page: parseAppsPage(res.text) };
    };

    let { res, page } = await read();
    if (page?.kind === 'credentials') return { apiId: page.apiId, apiHash: page.apiHash, created: false };

    if (page?.kind === 'create') {
      const made = await this.#request('POST', '/apps/create', {
        form: { ...page.fields, app_title: title, app_shortname: shortName, app_url: '', app_platform: 'other', app_desc: description },
      });
      if (made.status >= 400 || /^\s*error/i.test(made.text)) throw new PortalError('my.telegram.org refused to register the app', 'refused', diagnose('create', made));
      ({ res, page } = await read());
      if (page?.kind === 'credentials') return { apiId: page.apiId, apiHash: page.apiHash, created: true };
    }
    throw new PortalError('The my.telegram.org apps page was not in the expected format', 'unexpected', diagnose('apps', res));
  }
}
