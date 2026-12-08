// Scrape an Amazon product page: the title, prices, rating, availability, description, key features and the
// product's images, with the store's country and currency and your own tag on the link.
// The only network step is opening the product page itself (and a short link, which the link code already guards).

import { ValidationError } from './rules.js';
import { asinOf, classifyHost, findLinks, parseUrl, pickTag, resolveShortLink, ResolveError, STORES, withTag } from './amazon.js';

/** The currency each store's prices are in. */
export const CURRENCY = {
  'amazon.com': 'USD', 'amazon.ca': 'CAD', 'amazon.com.mx': 'MXN', 'amazon.com.br': 'BRL', 'amazon.co.uk': 'GBP',
  'amazon.ie': 'EUR', 'amazon.de': 'EUR', 'amazon.fr': 'EUR', 'amazon.it': 'EUR', 'amazon.es': 'EUR', 'amazon.nl': 'EUR',
  'amazon.se': 'SEK', 'amazon.pl': 'PLN', 'amazon.com.be': 'EUR', 'amazon.com.tr': 'TRY', 'amazon.ae': 'AED',
  'amazon.sa': 'SAR', 'amazon.eg': 'EGP', 'amazon.in': 'INR', 'amazon.co.jp': 'JPY', 'amazon.sg': 'SGD',
  'amazon.com.au': 'AUD', 'amazon.co.za': 'ZAR',
};

const PAGE_TIMEOUT_MS = 15_000;
const PAGE_MAX_CHARS = 3_000_000; // a product page is a couple of megabytes of HTML
const CACHE_TTL_MS = 10 * 60_000; // a scraped product is re-read only after this
const CACHE_MAX = 200;

// ---------------------------------------------------------------------------------------------------------------------
// reading the page
// ---------------------------------------------------------------------------------------------------------------------

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', laquo: '«', raquo: '»', larr: '←', rarr: '→', times: '×',
  copy: '©', reg: '®', trade: '™', deg: '°', sup2: '²',
};

/** HTML entities and numeric references, to the characters they stand for. */
export function decodeEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => safeCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, d) => safeCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
}

function safeCodePoint(code) {
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

/** Tags out, entities decoded, whitespace folded — the words a block of markup contains.
 * Script, style and noscript bodies are markup, not words: Amazon hides JSON state inside them. */
export function stripTags(s) {
  return decodeEntities(
    String(s)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<[^>]*>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The contents of the element with this id, however deep its same-named tags nest: the first `</tag>` that
 * balances the opening one ends it. Null when the page has no such element.
 * The id must sit in the opening tag itself — Amazon's pages carry bare `<div>`s in the chrome (a language
 * widget is `<div>EN</div>`), and those must never win.
 */
export function grabBlock(html, id, tag) {
  const open = new RegExp(`<${tag}(?=[\\s>])[^>]*\\bid=["']${id}["'][^>]*>`, 'i');
  const m = open.exec(String(html));
  if (!m) return null;
  const tagRe = new RegExp(`<${tag}(?=[\\s>])[^>]*>|</${tag}\\s*>`, 'gi');
  tagRe.lastIndex = m.index + m[0].length;
  let depth = 1;
  let mm;
  while ((mm = tagRe.exec(String(html)))) {
    if (mm[0].startsWith('</')) depth -= 1;
    else depth += 1;
    if (depth === 0) return String(html).slice(m.index + m[0].length, mm.index);
  }
  return String(html).slice(m.index + m[0].length);
}

const BULLET = /^\s*(?:[\-*•·▪◦●○►➤▶–—]|✅|✔|✓)\s*/;

function featuresIn(block) {
  if (!block) return [];
  // the newer pages wrap the list in a div with other sections after it: only the first list is the product's
  const ul = /<ul[^>]*>[\s\S]*?<\/ul>/.exec(block);
  const scope = ul ? ul[0] : block;
  const out = [];
  for (const m of scope.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)) {
    const line = stripTags(m[1]).replace(BULLET, '').trim();
    if (line && !out.includes(line)) out.push(line);
  }
  return out;
}

/** The struck-through price span, whole (its inner spans kept balanced), or null when there is none. */
function textPriceSpan(core) {
  const m = /<span[^>]*class="[^"]*a-text-price[^"]*"[^>]*>/.exec(core ?? '');
  if (!m) return null;
  const tagRe = /<span[^>]*>|<\/span>/g;
  tagRe.lastIndex = m.index + m[0].length;
  let depth = 1;
  let mm;
  while ((mm = tagRe.exec(core))) {
    if (mm[0].startsWith('</')) depth -= 1;
    else depth += 1;
    if (depth === 0) return { index: m.index, end: mm.index + mm[0].length, inner: core.slice(m.index + m[0].length, mm.index) };
  }
  return { index: m.index, end: core.length, inner: core.slice(m.index + m[0].length) };
}

/** The first non-empty screen-reader price text in a stretch of markup. */
function firstOffscreen(text) {
  for (const m of String(text).matchAll(/<span[^>]*class="[^"]*a-offscreen[^"]*"[^>]*>([\s\S]*?)<\/span>/g)) {
    const v = stripTags(m[1]);
    if (v) return v;
  }
  return '';
}

/** The prices in the buy box: the one you pay, and the struck-through one when there is one.
 * The current price is read from its hidden text when there is one, otherwise from the page's
 * screen-reader label ("₹750.00 with 40 percent savings"), and last from the visible parts. */
function pricesIn(core) {
  const clean = String(core ?? '').replace(/<script[\s\S]*?<\/script>/gi, ' ');
  const tp = textPriceSpan(clean);
  const rest = tp ? clean.slice(0, tp.index) + clean.slice(tp.end) : clean;

  let display = firstOffscreen(rest);
  if (!display) {
    const label = /apex-pricetopay-accessibility-label[^>]*>([\s\S]*?)<\/span>/.exec(rest);
    if (label) display = stripTags(label[1]).replace(/\s+with\s+\d+\s+percent\s+savings\s*$/i, '').trim();
  }
  if (!display) {
    const whole = /class="[^"]*a-price-whole[^"]*"[^>]*>([\s\S]*?)</.exec(rest);
    const frac = /class="[^"]*a-price-fraction[^"]*"[^>]*>([\s\S]*?)</.exec(rest);
    const symbol = /class="[^"]*a-price-symbol[^"]*"[^>]*>([\s\S]*?)</.exec(rest);
    if (whole) display = stripTags((symbol?.[1] ?? '') + whole[1] + (frac?.[1] ?? ''));
  }

  let was = '';
  const basis = /apex-basisprice-offscreen-label[^>]*>([\s\S]*?)<\/span>/.exec(rest);
  if (basis) was = stripTags(basis[1]).replace(/^\s*[Mm]\.?\s?R\.?\s?P\.?\s*[:\-]?\s*/, '').trim();
  if (!was && tp) was = firstOffscreen(tp.inner);
  return { display, was };
}

/** The biggest photo a `data-a-dynamic-image` JSON offers, or null. */
function largestDynamic(json) {
  try {
    const obj = JSON.parse(decodeEntities(String(json)));
    let best = null;
    let bestSize = 0;
    for (const [url, dims] of Object.entries(obj)) {
      const size = Array.isArray(dims) ? Math.max(...dims) : 0;
      if (size > bestSize) {
        bestSize = size;
        best = url;
      }
    }
    return best;
  } catch {
    return null;
  }
}

function imagesIn(html) {
  const out = [];
  const push = (u) => {
    const d = decodeEntities(String(u ?? '').trim());
    // only Amazon's own image host: it is what the page uses, and what the dashboard is allowed to show
    if (/^https:\/\/m\.media-amazon\.com\//.test(d) && !out.includes(d)) out.push(d);
  };
  // the gallery data lists every photo at full size
  for (const m of html.matchAll(/"hiRes":"(https:\/\/m\.media-amazon\.com[^"]+)"/g)) push(m[1]);
  if (out.length) return out.slice(0, 12);
  // the main photo: whichever way the page names it
  const dyn = /id="landingImage"[^>]*data-a-dynamic-image="([^"]+)"/.exec(html);
  if (dyn) push(largestDynamic(dyn[1]));
  const main = /id="landingImage"[^>]*data-old-hires=["']([^"']+)["']/.exec(html) ?? /id="landingImage"[^>]*src=["']([^"']+)["']/.exec(html);
  if (main) push(main[1]);
  const alt = grabBlock(html, 'altImages', 'div') ?? grabBlock(html, 'altImages', 'ul');
  if (alt) {
    // one photo per image: the full-size address when the page names it, the small one otherwise
    for (const m of alt.matchAll(/<img[^>]*>/gi)) {
      const hi = /data-old-hires=["']([^"']+)["']/.exec(m[0]);
      const lo = /src=["']([^"']+)["']/.exec(m[0]);
      push(hi?.[1] ?? lo?.[1]);
    }
  }
  return out.slice(0, 12);
}

// Amazon's video modules repeat four boilerplate sentences over every clip; they are not the product's words.
const APLUS_NOISE = /The video (?:showcases the product in use|guides you through product setup|compares multiple products|shows the product being unpacked)\./gi;

/** The marketing block Amazon shows under "Product Description", when the page has one. */
function aplusDescription(html) {
  const block = grabBlock(html, 'aplus_feature_div', 'div');
  if (!block) return '';
  let t = stripTags(block).replace(APLUS_NOISE, ' ').replace(/aplus content video/gi, ' ').replace(/\s+/g, ' ').trim();
  const marker = /product description/i.exec(t);
  if (marker) t = t.slice(marker.index + marker[0].length).replace(/\s+/g, ' ').trim();
  return t.slice(0, 1500);
}

/** The stars for this product: the rating widget's own text, not any score buried in page data. */
function ratingOf(html) {
  const tag = /<(?:span|a|div)[^>]*\bid=["']acrPopover["'][^>]*>/.exec(html);
  if (tag) {
    const seg = html.slice(tag.index, tag.index + 800);
    const m = /title="([0-9][0-9.]*)\s*out of\s*5\s*stars"/.exec(seg) ?? /([0-9][0-9.]*)\s*out of\s*5\s*stars/.exec(seg);
    if (m) return Number.parseFloat(m[1]);
  }
  const m = /([0-9][0-9.]*)\s*out of\s*5\s*stars/i.exec(html);
  return m ? Number.parseFloat(m[1]) : null;
}

/** Everything a product page says about its product. No network here. */
export function parseProductPage(html) {
  const title = stripTags(grabBlock(html, 'productTitle', 'span') ?? '');
  const byline = stripTags(grabBlock(html, 'bylineInfo', 'a') ?? grabBlock(html, 'bylineInfo', 'span') ?? '');
  const brand = byline.replace(/^(?:visit the|from the brand:|brand:)\s*/i, '').replace(/\bstore$/i, '').trim();
  const reviewCount = stripTags(grabBlock(html, 'acrCustomerReviewText', 'span') ?? '').replace(/[^\d]/g, '');
  const availability = stripTags(grabBlock(html, 'availability', 'div') ?? '');

  let core = grabBlock(html, 'corePriceDisplay_desktop_feature_div', 'div');
  let price = core ? pricesIn(core) : { display: '', was: '' };
  if (!price.display) {
    for (const id of ['priceblock_ourprice', 'price_inside_buybox', 'corePrice_feature_div', 'apex_desktop']) {
      price = pricesIn(grabBlock(html, id, 'div') ?? '');
      if (price.display) break;
    }
  }

  let description = stripTags(grabBlock(html, 'productDescription', 'div') ?? '');
  if (!description) description = stripTags(grabBlock(html, 'prodDet_cats', 'ul') ?? '');
  if (!description) description = aplusDescription(html);

  return {
    title,
    brand,
    rating: ratingOf(html),
    reviews: reviewCount ? Number(reviewCount) : null,
    availability,
    price,
    features: featuresIn(grabBlock(html, 'feature-bullets', 'div') ?? grabBlock(html, 'feature-bullets', 'ul')),
    description,
    images: imagesIn(html),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// the scrape
// ---------------------------------------------------------------------------------------------------------------------

const cache = new Map(); // "store/asin" → { at, value }
const inflight = new Map(); // one page is read once, no matter how many people ask for it at the same moment

/** Test hook: forget everything that has been scraped. */
export function clearProductCache() {
  cache.clear();
  inflight.clear();
}

const storeName = (host) => STORES.find((s) => s.host === host)?.name ?? host;

/**
 * Read one Amazon product: `link` is a product page or a short link to one.
 * Returns { asin, store, country, currency, title, brand, rating, reviews, availability,
 *           price: { display, was }, features, description, images, url, affiliateUrl, tag, fromCache, fetchedAt }.
 * `affiliateUrl` is the same link with your tag on it (or null when there is no tag for that store).
 */
export async function scrapeProduct(link, { settings = {}, fetchFn = fetch, resolve = resolveShortLink } = {}) {
  const text = String(link ?? '').trim();
  if (!text) throw new ValidationError('Paste an Amazon product link.');
  if (text.length > 2000) throw new ValidationError('That link is too long.');
  const found = findLinks(text);
  if (!found.length) throw new ValidationError('Paste an Amazon product link — a product page, or a short link like amzn.to/…');

  let l = found[0];
  if (l.kind === 'short') {
    let target;
    try {
      target = await resolve(l.url.href);
    } catch (e) {
      throw new ValidationError(e instanceof ResolveError ? e.message : "Couldn't open this short link.");
    }
    const t = parseUrl(target);
    const k = t && classifyHost(t.hostname);
    if (k?.kind !== 'store') throw new ValidationError("This short link doesn't lead to an Amazon store page.");
    l = { ...l, url: t, store: k.store, direct: k.direct ?? false };
  }

  const asin = asinOf(l.url, l.direct);
  if (!asin) {
    throw new ValidationError('That link is not a product page. Paste a link that opens a single product, such as a dp/… link.');
  }

  const key = `${l.store}/${asin}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return finished({ ...hit.value, fromCache: true }, settings, l.store);
  const running = inflight.get(key);
  if (running) return running;

  const job = (async () => {
    const pageUrl = `https://www.${l.store}/dp/${asin}`;
    let res;
    try {
      res = await fetchFn(pageUrl, {
        headers: {
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'en-US,en;q=0.9',
        },
        signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
      });
    } catch (e) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new ValidationError('Amazon took too long to answer. Try again in a moment.');
      throw new ValidationError("Couldn't reach Amazon. Try again in a moment.");
    }
    if (res.status === 404) throw new ValidationError('Amazon does not know this product. The link may have changed.');
    if (res.status === 503 || res.status === 429) throw new ValidationError('Amazon is busy right now. Wait a minute and try again.');
    if (res.status < 200 || res.status >= 300) throw new ValidationError(`Amazon gave an unexpected answer (HTTP ${res.status}).`);

    let html;
    try {
      html = await res.text();
    } catch {
      throw new ValidationError("Couldn't read Amazon's answer. Try again in a moment.");
    }
    if (html.length > PAGE_MAX_CHARS) throw new ValidationError("That page is bigger than Amazon usually sends. Try again in a moment.");

    const parsed = parseProductPage(html);
    if (!parsed.title && !parsed.price.display) {
      // no product on the page: usually a bot check, or a page that is not a product after all
      throw new ValidationError(
        /robot check|captcha/i.test(html)
          ? 'Amazon is asking for a captcha. Wait a minute and try again.'
          : "The page doesn't look like a product page. Try again in a moment.",
      );
    }

    const value = {
      asin,
      store: l.store,
      country: storeName(l.store),
      currency: CURRENCY[l.store] ?? null,
      ...parsed,
      url: pageUrl,
      fetchedAt: Date.now(),
    };
    cache.set(key, { at: Date.now(), value });
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    return finished({ ...value, fromCache: false }, settings, l.store);
  })();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    inflight.delete(key);
  }
}

/** The scraped product plus your tag on the link, applied at read time so a tag change needs no re-scrape. */
function finished(value, settings, store) {
  const picked = pickTag(settings, store);
  const built = picked ? withTag(new URL(value.url), store, picked.tag) : null;
  return structuredClone({ ...value, tag: picked?.tag ?? null, affiliateUrl: built?.href ?? null });
}
