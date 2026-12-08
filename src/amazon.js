// Amazon Associates links: turn any Amazon link into one that carries your own tag.
// Pure functions plus one network step (opening Amazon's short links such as amzn.to). Nothing here touches Telegram.

import { ValidationError } from './rules.js';

/**
 * Every Amazon store with its own Associates programme. A tag only earns commission in the store it was created for,
 * which is why a tag can be set per store as well as once for all of them.
 */
export const STORES = [
  { host: 'amazon.com', name: 'United States' },
  { host: 'amazon.ca', name: 'Canada' },
  { host: 'amazon.com.mx', name: 'Mexico' },
  { host: 'amazon.com.br', name: 'Brazil' },
  { host: 'amazon.co.uk', name: 'United Kingdom' },
  { host: 'amazon.ie', name: 'Ireland' },
  { host: 'amazon.de', name: 'Germany' },
  { host: 'amazon.fr', name: 'France' },
  { host: 'amazon.it', name: 'Italy' },
  { host: 'amazon.es', name: 'Spain' },
  { host: 'amazon.nl', name: 'Netherlands' },
  { host: 'amazon.se', name: 'Sweden' },
  { host: 'amazon.pl', name: 'Poland' },
  { host: 'amazon.com.be', name: 'Belgium' },
  { host: 'amazon.com.tr', name: 'Türkiye' },
  { host: 'amazon.ae', name: 'United Arab Emirates' },
  { host: 'amazon.sa', name: 'Saudi Arabia' },
  { host: 'amazon.eg', name: 'Egypt' },
  { host: 'amazon.in', name: 'India' },
  { host: 'amazon.co.jp', name: 'Japan' },
  { host: 'amazon.sg', name: 'Singapore' },
  { host: 'amazon.com.au', name: 'Australia' },
  { host: 'amazon.co.za', name: 'South Africa' },
];
const STORE_HOSTS = new Set(STORES.map((s) => s.host));

/**
 * Amazon's own link shorteners. These are the only hosts this server will ever contact, and a redirect that leads
 * anywhere else is refused, so a pasted link can't make the server fetch an address of someone else's choosing.
 * "link.amazon" is Amazon's Link Share frontend and first redirects to its "amzlinks.in" backend, then to the store.
 */
const SHORT_HOSTS = new Set(['amzn.to', 'a.co', 'amzn.in', 'amzn.eu', 'amzn.asia', 'link.amazon', 'amzlinks.in']);

export const MAX_LINKS = 25; // per request
export const MAX_TEXT = 20_000; // characters per request

// ---------------------------------------------------------------------------------------------------------------------
// settings
// ---------------------------------------------------------------------------------------------------------------------

export const defaultAmazonSettings = () => ({ tag: '', stores: {} });

const TAG = /^[A-Za-z0-9][A-Za-z0-9_-]{1,39}$/;

/**
 * An Associates tag ("yourname-21"), or '' for none. Pasting a whole affiliate link, or "tag=yourname-21", works too:
 * people copy it from there.
 */
export function cleanTag(value) {
  let tag = String(value ?? '').trim();
  const looksLikeLink = /^(?:https?:\/\/|www\.)/i.test(tag) || tag.includes('?');
  const inLink = (looksLikeLink ? tag.match(/[?&]tag=([^&#\s]+)/i) : null) ?? tag.match(/^tag=([^&#\s]+)/i);
  if (inLink) {
    try {
      tag = decodeURIComponent(inLink[1]);
    } catch {
      tag = inLink[1];
    }
  }
  if (!tag) return '';
  if (!TAG.test(tag)) {
    throw new ValidationError(`“${tag.slice(0, 40)}” isn't an Amazon tag. A tag looks like yourname-21: letters, numbers and dashes, with no spaces.`);
  }
  return tag;
}

/** "https://www.Amazon.IN/x" → "amazon.in". Returns null when it isn't one of the stores. */
export function storeHost(value) {
  const host = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[/?#].*$/, '')
    .replace(/^(?:www|m|smile)\./, '');
  return STORE_HOSTS.has(host) ? host : null;
}

/** Partial update, like the anti-ban settings: what is left out stays as it was. Throws ValidationError on bad values. */
export function normalizeAmazonSettings(input, previous = defaultAmazonSettings()) {
  if (input == null) input = {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new ValidationError('Amazon settings must be an object.');
  const out = { tag: previous.tag ?? '', stores: { ...(previous.stores ?? {}) } };
  if (input.tag !== undefined) out.tag = cleanTag(input.tag);
  if (input.stores !== undefined) {
    if (input.stores === null || typeof input.stores !== 'object' || Array.isArray(input.stores)) throw new ValidationError('Store tags must be a list of store and tag pairs.');
    out.stores = {};
    for (const [key, value] of Object.entries(input.stores)) {
      const host = storeHost(key);
      if (!host) throw new ValidationError(`“${String(key).slice(0, 40)}” isn't an Amazon store this app knows.`);
      const tag = cleanTag(value);
      if (tag) out.stores[host] = tag; // an empty tag just means "no special tag for this store"
    }
  }
  return out;
}

/** Which tag a link in this store gets: the store's own, else the main one, else none. */
export function pickTag(settings, store) {
  const own = settings?.stores?.[store];
  if (own) return { tag: own, from: 'store' };
  if (settings?.tag) return { tag: settings.tag, from: 'main' };
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// finding and understanding links
// ---------------------------------------------------------------------------------------------------------------------

/** "www.amazon.in" → store; "amzn.to" → short link; anything else (aws.amazon.com, amazon.in.evil.example…) → null. */
export function classifyHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/\.$/, '').replace(/^(?:www|m|smile)\./, '');
  if (STORE_HOSTS.has(host)) return { kind: 'store', store: host };
  if (host === 'amzn.com') return { kind: 'store', store: 'amazon.com', direct: true };
  if (SHORT_HOSTS.has(host)) return { kind: 'short' };
  return null;
}

/** A URL object, or null when it isn't a plain web link (credentials or a port in an Amazon link mean something is off). */
export function parseUrl(raw) {
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port) return null;
  return url;
}

const CANDIDATE = /(?<![\w@./-])(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d{1,5})?(?:[/?#][^\s<>"“”‘’]*)?/gi;
const count = (s, ch) => s.split(ch).length - 1;

/** Cut sentence punctuation, markdown marks and unbalanced closing brackets off the end of a link found in prose. */
function trimTail(s) {
  let end = s.length;
  for (;;) {
    const c = s[end - 1];
    const head = s.slice(0, end);
    if (c !== undefined && '.,;:!?\'*_~…»'.includes(c)) end -= 1;
    else if (c === ')' && count(head, ')') > count(head, '(')) end -= 1;
    else if (c === ']' && count(head, ']') > count(head, '[')) end -= 1;
    else if (c === '}' && count(head, '}') > count(head, '{')) end -= 1;
    else return s.slice(0, end);
  }
}

/** Every Amazon link in the text, in order: { start, end, raw, url, kind, store?, direct? }. */
export function findLinks(text) {
  const found = [];
  const input = String(text);
  for (const m of input.matchAll(CANDIDATE)) {
    // "https://amazon.in@evil.example/…" is a link to evil.example: the part before the "@" is only a login name
    if (input[m.index + m[0].length] === '@') continue;
    const raw = trimTail(m[0]);
    const url = parseUrl(raw);
    const kind = url && classifyHost(url.hostname);
    if (!kind) continue;
    // "amazon.in" in a sentence isn't a link; "amazon.in/dp/…" is
    if (!/^https?:\/\//i.test(raw) && !/[/?#]/.test(raw)) continue;
    found.push({ start: m.index, end: m.index + raw.length, raw, url, ...kind });
  }
  return found;
}

// Most ASINs are ten characters, but Amazon also issues nine (older products), so both are accepted.
const PRODUCT = /\/(?:dp|product|gp\/product|gp\/aw\/d|gp\/offer-listing|exec\/obidos\/(?:ASIN|tg\/detail\/-)|o\/ASIN)\/([A-Z0-9]{9,10})(?=[/?#]|$)/i;
const BARE_ASIN = /^\/([A-Z0-9]{9,10})\/?$/i; // amzn.com/B0C1234567
const LEAVE_ALONE = /^\/(?:ap\/|gp\/(?:css|cart|buy|your-account|yourstore|help|aw\/(?:ya|c))\b|cart\b)/i;
const TRACKING = /^(?:tag|ref_?|linkCode|linkId|ascsubtag|creative(?:ASIN)?|camp|pd_rd_\w+|pf_rd_\w+|content-id|qid|sr|crid|sprefix|dib(?:_tag)?|th|psc|_encoding|social_share|utm_\w+|fbclid|gclid)$/i;

/** The product code (ASIN) a link points at, or null for a search, a deal page, a storefront… */
export function asinOf(url, direct = false) {
  const m = url.pathname.match(PRODUCT) ?? (direct ? url.pathname.match(BARE_ASIN) : null);
  return m ? m[1].toUpperCase() : null;
}

/**
 * The same page with your tag on it and nothing else of anyone else's. A product becomes the short canonical
 * form (…/dp/ASIN?tag=…); any other page keeps its path and the query that matters (the search words) minus tracking.
 * Returns { href, asin, replaced } where `replaced` is a different tag the link used to carry.
 */
export function withTag(url, store, tag, direct = false) {
  const previous = url.searchParams.get('tag');
  const replaced = previous && previous !== tag ? previous : null;
  const asin = asinOf(url, direct);
  if (asin) return { href: `https://www.${store}/dp/${asin}?tag=${tag}`, asin, replaced };

  const out = new URL(url.href);
  out.protocol = 'https:';
  out.host = `www.${store}`;
  out.hash = '';
  out.pathname = out.pathname.replace(/\/ref=[^/]*$/i, '') || '/';
  for (const key of [...out.searchParams.keys()]) if (TRACKING.test(key)) out.searchParams.delete(key);
  out.searchParams.set('tag', tag);
  return { href: out.href, asin: null, replaced };
}

// ---------------------------------------------------------------------------------------------------------------------
// short links (amzn.to, a.co…): the only network step
// ---------------------------------------------------------------------------------------------------------------------

export class ResolveError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ResolveError';
  }
}

/**
 * Follow an Amazon short link to the store page it stands for, without downloading anything. Only the short-link hosts
 * are ever requested; the first redirect that lands on an Amazon store (or anywhere else) ends the walk.
 * Returns the store URL as text.
 */
export async function resolveShortLink(href, { fetchFn = fetch, hopTimeoutMs = 5000, maxHops = 4, deadline = Infinity } = {}) {
  let current = parseUrl(href);
  for (let hop = 0; hop <= maxHops; hop += 1) {
    const kind = current && classifyHost(current.hostname);
    if (!kind) throw new ResolveError('This short link leads outside Amazon, so it was left alone.');
    if (kind.kind === 'store') return current.href;

    const left = deadline - Date.now();
    if (left <= 0) throw new ResolveError('Amazon took too long to answer. Try again in a moment.');
    let res;
    try {
      current.protocol = 'https:';
      res = await fetchFn(current.href, {
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.min(hopTimeoutMs, left)),
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; AffiliateLinkConverter/1.0)', accept: 'text/html,*/*' },
      });
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') throw new ResolveError('Amazon took too long to answer. Try again in a moment.');
      throw new ResolveError("Couldn't reach Amazon to open this short link.");
    }
    res.body?.cancel?.().catch?.(() => {}); // the redirect is in the headers; don't download the page
    if (res.status >= 300 && res.status < 400) {
      const where = res.headers.get('location');
      current = where ? parseUrl(new URL(where, current).href) : null;
      if (!current) throw new ResolveError("Amazon's short link didn't say where it leads.");
      continue;
    }
    if (res.status === 404 || res.status === 410) throw new ResolveError("Amazon doesn't know this short link. It may have expired or been mistyped.");
    throw new ResolveError(`Amazon's short link gave an unexpected answer (HTTP ${res.status}).`);
  }
  throw new ResolveError('This short link redirects too many times.');
}

// ---------------------------------------------------------------------------------------------------------------------
// converting a text
// ---------------------------------------------------------------------------------------------------------------------

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

/** `promise`, or a rejection with `message` if it has not finished within `ms`. */
function within(promise, ms, message) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), Math.max(1, ms));
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * Replace every Amazon link in `text` with the same link carrying your tag.
 *
 * Returns { text, parts, links, converted }:
 *  - `text`: the whole text with the links swapped in, everything around them untouched
 *  - `parts`: that text in order, as [{ text } | { link: index }], so a screen can show the links apart from the words
 *  - `links[i]`: { original, status, url?, store?, tag?, tagFrom?, asin?, replaced?, viaShort?, note? }
 *    status is "ok" (converted), "needs_tag" (no tag for that store), "skipped" (a page that can't earn commission)
 *    or "failed" (a short link that couldn't be opened). Links that aren't "ok" stay exactly as they were.
 */
export async function convertText(input, settings, { resolve = resolveShortLink, maxLinks = MAX_LINKS, timeoutMs = 20_000 } = {}) {
  const text = String(input ?? '');
  const found = findLinks(text);
  if (found.length > maxLinks) throw new ValidationError(`That text has ${found.length} Amazon links. Convert up to ${maxLinks} at a time.`);

  const links = await convertFound(found, settings, { resolve, timeoutMs });

  const parts = [];
  let out = '';
  let at = 0;
  const push = (s) => {
    if (s) parts.push({ text: s });
    out += s;
  };
  found.forEach((link, i) => {
    push(text.slice(at, link.start));
    parts.push({ link: i });
    out += links[i].status === 'ok' ? links[i].url : link.raw;
    at = link.end;
  });
  push(text.slice(at));

  return { text: out, parts, links, converted: links.filter((l) => l.status === 'ok').length };
}

/** Convert links `findLinks` found, four at a time; the result at index i is for `found[i]` (see `convertText`). */
async function convertFound(found, settings, { resolve, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  const opened = new Map(); // one short link pasted twice is opened once
  const open = (href) => {
    if (!opened.has(href)) opened.set(href, resolve(href, { deadline }).then((v) => ({ v }), (e) => ({ e })));
    return opened.get(href);
  };

  const convertOne = async (link) => {
    const base = { original: link.raw };
    let { url, store, direct } = link;
    let viaShort = null;

    if (link.kind === 'short') {
      const res = await open(url.href);
      if (res.e) return { ...base, status: 'failed', note: res.e instanceof ResolveError ? res.e.message : "Couldn't open this short link." };
      const target = parseUrl(res.v);
      const kind = target && classifyHost(target.hostname);
      if (kind?.kind !== 'store') return { ...base, status: 'failed', note: "This short link doesn't lead to an Amazon store page." };
      if (target.pathname === '/' && !target.search) return { ...base, status: 'failed', note: "This short link doesn't point to a page. It may have expired." };
      viaShort = url.hostname.replace(/^www\./, '');
      ({ store, direct } = kind);
      url = target;
    }

    if (LEAVE_ALONE.test(url.pathname)) {
      return { ...base, status: 'skipped', store, note: "Account, cart and checkout pages don't earn commission, so this link was left as it is." };
    }
    const picked = pickTag(settings, store);
    if (!picked) return { ...base, status: 'needs_tag', store, note: `There's no tag for ${store} yet. Add one for that store, or a main tag that covers every store.` };

    const built = withTag(url, store, picked.tag, direct);
    return { ...base, status: 'ok', url: built.href, store, tag: picked.tag, tagFrom: picked.from, asin: built.asin, replaced: built.replaced, viaShort };
  };

  return mapLimit(found, 4, convertOne);
}

// ---------------------------------------------------------------------------------------------------------------------
// converting a Telegram message
// ---------------------------------------------------------------------------------------------------------------------

/** The same entity (keeping its Telegram class) with some fields changed. */
const reshape = (entity, changes) => Object.assign(Object.create(Object.getPrototypeOf(entity)), entity, changes);

/**
 * Convert the Amazon links of a Telegram message, keeping its formatting.
 *
 * Telegram describes bold, italic, links and so on as "entities" that point into the text by position. Swapping a link
 * for a longer one moves everything after it, so every entity is moved with the text, and one that covers a swapped link
 * grows or shrinks with it. A link hidden behind words ("Buy here") is an entity of its own with the address inside it;
 * that address is converted too and the words stay as they are.
 *
 * With `shorten` (an async function from a tagged link to Amazon's short link for it) each converted link goes out as its
 * short link. One that can't be made keeps its tagged link and is reported, so a message is never held back for it.
 *
 * Returns { text, entities, converted, shortened, problems }. `problems` are the links that were left as they were or
 * sent in a plainer form, and why ("needs_tag", "failed", "short_failed"); account and cart pages are left alone
 * without being a problem.
 */
export async function convertMessage(input, entities, settings, { resolve = resolveShortLink, timeoutMs = 10_000, shorten = null, shortenTimeoutMs = 15_000 } = {}) {
  const text = String(input ?? '');
  const list = Array.isArray(entities) ? entities : [];

  const written = findLinks(text);
  const hidden = []; // { at: index in `list`, link }
  list.forEach((e, at) => {
    if (e?.className !== 'MessageEntityTextUrl' || typeof e.url !== 'string') return;
    const only = findLinks(e.url);
    if (only.length === 1 && only[0].start === 0 && only[0].end === e.url.length) hidden.push({ at, link: only[0] });
  });
  if (written.length + hidden.length === 0) return { text, entities: list, converted: 0, shortened: 0, problems: [] };

  const results = await convertFound([...written, ...hidden.map((h) => h.link)], settings, { resolve, timeoutMs });
  const writtenResults = results.slice(0, written.length);

  const seen = new Set();
  const problems = results
    .filter((r) => r.status === 'needs_tag' || r.status === 'failed')
    .map((r) => ({ original: r.original, status: r.status, note: r.note }))
    .filter((p) => (seen.has(p.note) ? false : seen.add(p.note)));
  const converted = results.filter((r) => r.status === 'ok').length;
  if (converted === 0) return { text, entities: list, converted, shortened: 0, problems }; // every link stays as it was, so does the formatting

  let shortened = 0;
  if (shorten) {
    const deadline = Date.now() + shortenTimeoutMs;
    const made = new Map(); // one tagged link, one request, however many times it is in the message
    const shortOf = (href) => {
      if (!made.has(href)) made.set(href, within(Promise.resolve().then(() => shorten(href)), deadline - Date.now(), 'Amazon took too long to make the short link.').then((v) => ({ v }), (e) => ({ e })));
      return made.get(href);
    };
    await mapLimit(results.filter((r) => r.status === 'ok'), 2, async (r) => {
      const got = await shortOf(r.url);
      if (typeof got.v === 'string' && got.v) {
        r.longUrl = r.url;
        r.url = got.v;
        shortened += 1;
        return;
      }
      const why = String(got.e?.message ?? "Couldn't make the short link.").trim();
      problems.push({ original: r.original, status: 'short_failed', note: `${/[.!?]$/.test(why) ? why : `${why}.`} The tagged link was used instead.` });
    });
    const unique = new Set();
    problems.splice(0, problems.length, ...problems.filter((p) => (unique.has(p.note) ? false : unique.add(p.note))));
  }

  // read after the short links were made: a link behind words gets the address the others got
  const newUrl = new Map(hidden.map((h, i) => [h.at, results[written.length + i]]).filter(([, r]) => r.status === 'ok').map(([at, r]) => [at, r.url]));

  const swaps = written.map((l, i) => ({ start: l.start, end: l.end, to: writtenResults[i].status === 'ok' ? writtenResults[i].url : null })).filter((s) => s.to !== null);

  let out = '';
  let at = 0;
  for (const s of swaps) {
    out += text.slice(at, s.start) + s.to;
    at = s.end;
  }
  out += text.slice(at);

  // Where a position of the old text is in the new one. A position inside a swapped link has no exact place: an entity
  // that starts there starts with the new link, and one that ends there ends with it.
  const moved = (pos, isEnd) => {
    let shift = 0;
    for (const s of swaps) {
      if (pos >= s.end) shift += s.to.length - (s.end - s.start);
      else if (pos > s.start) return s.start + shift + (isEnd ? s.to.length : 0);
      else break;
    }
    return pos + shift;
  };

  const moreEntities = [];
  list.forEach((e, i) => {
    if (!Number.isInteger(e?.offset) || !Number.isInteger(e?.length)) return moreEntities.push(e);
    const offset = moved(e.offset, false);
    const length = moved(e.offset + e.length, true) - offset;
    if (length <= 0) return; // nothing of it is left
    const url = newUrl.get(i);
    moreEntities.push(offset === e.offset && length === e.length && !url ? e : reshape(e, { offset, length, ...(url ? { url } : {}) }));
  });

  return { text: out, entities: moreEntities, converted, shortened, problems };
}
