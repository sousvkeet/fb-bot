// Creating short links on the owner's behalf.
//
// Amazon only issues short links (amzn.to, link.amazon) from inside a logged-in Associates session — there is no
// keyless API. The Associates dashboard's own link widgets call its internal service for this, so we do the same:
//
//   1. GET  /home                      — the dashboard page carries the security token (csrf-token), the store id
//                                        (auth-store-id) and the numeric marketplace id; all rotate, so they are
//                                        read fresh on every call
//   2. GET  /tools/services/getShortUrl?longUrl=…&marketplaceId=…
//                                        — with those headers, Amazon answers {"ok":true,"shortUrl":"https://amzn.to/…"}
//
// Only the Associates dashboard host is ever contacted, and only with the cookies the owner's browser left in the
// store (see amznSession.js).

import { AMZN_STORE, AmazonSession, UA } from './amznSession.js';
import { HttpError } from './errors.js';

const dashboardUrl = () => `https://affiliate-program.${AMZN_STORE}/home`;

/**
 * Make a short link for an Amazon URL (it must already carry the owner's tag — that is what gets shared).
 * Returns { url, via } where `via` is the host that issued it.
 */
export async function createShortLink(link, { session, fetchFn = fetch, timeoutMs = 20_000 } = {}) {
  if (!session?.status.connected) throw new HttpError(409, 'Connect Amazon first (the Amazon links page, side panel) to get short links.');

  const target = new URL(String(link).trim());
  if (!/^https?:$/.test(target.protocol)) throw new HttpError(400, 'That is not a web link.');
  target.protocol = 'https:';

  const dash = new URL(dashboardUrl());
  const cookie = session.cookieHeader(dash.hostname, '/');
  const headers = {
    'user-agent': UA,
    accept: 'application/json, text/plain, */*',
    'accept-language': 'en-IN,en;q=0.9,en-US;q=0.8',
    'content-type': 'application/json',
    referer: dash.href,
    origin: dash.origin,
    cookie,
  };

  // The dashboard page carries the three per-session values the service expects.
  const metaRes = await fetchFn(dash.href, { headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
  const metaText = await metaRes.text();
  if (metaRes.status >= 300 && metaRes.status < 400) throw new HttpError(409, 'Amazon asked to sign in again. Connect Amazon once more on the Amazon links page.');
  if (metaRes.status !== 200) throw new HttpError(502, 'Could not open the Associates dashboard. Try again.');
  const csrf = (metaText.match(/<meta name="csrf-token" content="([^"]*)"/) || [])[1];
  const storeId = (metaText.match(/<meta name="auth-store-id" content="([^"]*)"/) || [])[1];
  const marketplaceId = (metaText.match(/"unencrypted_marketplace_id"\s*:\s*"?(\d+)"?/) || [])[1];
  if (!csrf) throw new HttpError(502, 'The Associates page did not carry its security token. Try again.');

  const shareUrl = new URL(`${dash.origin}/tools/services/getShortUrl`);
  shareUrl.searchParams.set('longUrl', target.href);
  if (marketplaceId) shareUrl.searchParams.set('marketplaceId', marketplaceId);
  const res = await fetchFn(shareUrl.href, {
    headers: { ...headers, 'x-csrf-token': csrf, ...(storeId ? { store_id: storeId } : {}) },
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (res.status >= 300 && res.status < 400) throw new HttpError(409, 'Amazon asked to sign in again. Connect Amazon once more on the Amazon links page.');
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  if (res.status < 200 || res.status >= 300) {
    throw new HttpError(res.status === 429 ? 429 : 502, amazonErrorMessage(data) ?? `Amazon gave an unexpected answer (HTTP ${res.status}).`);
  }
  // The known shape is { ok, shortUrl, isOk }; the walker below keeps this working if Amazon renames anything.
  const url = (data && typeof data.shortUrl === 'string' && data.shortUrl) || pickShortUrl(data);
  if (url) return { url, via: new URL(url).hostname };
  throw new HttpError(502, amazonErrorMessage(data) ?? 'Amazon answered but did not return a short link. Try again.');
}

/**
 * A function that makes the short link for a tagged Amazon URL, using the Amazon login the dashboard saved. The saved login
 * is read on every call, so connecting or disconnecting Amazon takes effect at once, with nothing else to keep in step.
 * It is what a route uses when it is set to send short links.
 */
export function shortLinkFor(store, { fetchFn = fetch } = {}) {
  return async (url) => (await createShortLink(url, { session: AmazonSession.load(store.getAmznSession()), fetchFn })).url;
}

/** Dig a short-link URL out of whatever shape the API answered in. */
function pickShortUrl(data) {
  const strings = [];
  const walk = (v) => {
    if (typeof v === 'string') strings.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(data);
  const shortHosts = /(amzn\.to|amzlinks\.in|link\.amazon|amzn\.(in|eu|asia|run))\//i;
  const full = strings.map((s) => s.match(/https?:\/\/[^\s"']+/)?.[0]).filter(Boolean);
  return full.find((s) => shortHosts.test(s)) ?? null;
}

/** Amazon's JSON error bodies carry a user-facing sentence; use it instead of an HTTP code. */
function amazonErrorMessage(data) {
  let j = data;
  if (typeof j === 'string') {
    try {
      j = JSON.parse(j);
    } catch {
      return null;
    }
  }
  if (!j || typeof j !== 'object') return null;
  const m = j.message ?? j.Message ?? j.errorMessage;
  return typeof m === 'string' && m.trim() ? m.trim().slice(0, 300) : null;
}
