import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FacebookSession } from './fbSession.js';
import { composePostText } from './facebook.js';
import { HttpError } from './errors.js';
import { BROWSER_UA, CHECKPOINT_MSG, CHECKPOINT_PATH, cdpEndpoint, findChrome, postViaBrowser } from './facebookBrowser.js';
import { bridgeAvailable, captureViaBridge } from './fbCaptureBridge.js';
import { postViaGraph } from './fbGraph.js';

/**
 * Posting to Facebook over plain HTTP with the saved cookies — no browser in the normal path.
 *
 * Facebook's desktop web is a React app: there is no form to POST to any more, the write happens in an internal
 * GraphQL mutation whose document id lives in a lazy JS chunk. So the contract (document id, the variable shape,
 * and the shape of a photo upload) is captured once by watching a real composer run — `captureContract` below —
 * and then replayed with fetch: `postViaHttp`. When the contract is missing, or Facebook has rotated the document
 * out from under it, the app captures again (one browser run, which posts a throwaway line) and retries; if that
 * fails too, the caller's browser poster is still there as the last resort.
 */

/** The headers Facebook's edge insists on: without them the desktop web answers 400 to any fetch client. */
export const WWW_HEADERS = {
  'user-agent': BROWSER_UA,
  'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-user': '?1',
  'sec-fetch-site': 'none',
  'upgrade-insecure-requests': '1',
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
};

export const TEXT_SENTINEL = 'CAPTURE_TEXT_SENTINEL';
export const PHOTO_SENTINEL = 'CAPTURE_PHOTOS_SENTINEL';

/** The composer's confirmation token out of the Relay preload module in the desktop web's HTML. */
export function extractDtsg(html) {
  const src = String(html ?? '');
  return (
    (src.match(/DTSGInitData[^{]*\{\s*"token":"([^"]+)"/) ?? [])[1] ??
    (src.match(/name="fb_dtsg"[^>]*value="([^"]+)"/) ?? [])[1] ??
    null
  );
}

/** One fetch of the desktop web with the given jar: the token when logged in, or which wall it hit. */
export async function fetchWwwSession(cookieHeader, fetchImpl = fetch) {
  const r = await fetchImpl('https://www.facebook.com/', { redirect: 'manual', headers: { ...WWW_HEADERS, cookie: cookieHeader } });
  const loc = String(r.headers.get?.('location') ?? '');
  if (r.status >= 300 && r.status < 400) {
    if (CHECKPOINT_PATH.test(loc)) return { dtsg: null, checkpoint: true };
    return { dtsg: null, checkpoint: false, status: r.status };
  }
  const html = await r.text();
  const dtsg = extractDtsg(html);
  if (!dtsg) return { dtsg: null, checkpoint: false, status: r.status };
  return { dtsg, checkpoint: false };
}

const isPlain = (v) => v !== null && typeof v === 'object';

/** Deep clone with one string value swapped out everywhere — how the captured message becomes a placeholder. */
function swapDeep(value, from, to) {
  if (typeof value === 'string') return value === from ? to : value;
  if (Array.isArray(value)) return value.map((v) => swapDeep(v, from, to));
  if (isPlain(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, swapDeep(v, from, to)]));
  return value;
}

function deepGet(value, trail) {
  let cur = value;
  for (const key of trail ?? []) {
    if (!isPlain(cur) && !Array.isArray(cur)) return undefined;
    cur = cur[key];
  }
  return cur;
}

/** Every string leaf in a captured payload, so an upload's answer can be matched against the id the create call carries. */
function stringLeaves(value, trail = [], out = []) {
  if (typeof value === 'string' && value.length >= 8) out.push({ trail, value });
  else if (Array.isArray(value)) value.forEach((v, i) => stringLeaves(v, [...trail, i], out));
  else if (isPlain(value)) Object.entries(value).forEach(([k, v]) => stringLeaves(v, [...trail, k], out));
  return out;
}

/** Multipart body out of a recorded request: the plain fields to replay and the file part's name. */
function parseMultipart(postData) {
  const fields = {};
  let fileField = null;
  for (const part of String(postData ?? '').split(/--[\w-]+/)) {
    const head = part.match(/name="([^"]+)"(; filename="[^"]*")?/);
    if (!head) continue;
    const [, name, isFile] = head;
    const value = part.slice(part.indexOf('\r\n\r\n') >= 0 ? part.indexOf('\r\n\r\n') + 4 : 0).replace(/\r\n$/, '');
    if (isFile) fileField = name;
    else fields[name] = value;
  }
  return { fields, fileField };
}

/**
 * Turn what a recorded composer run sent into a replayable contract: the document id, the variable shape with the
 * message swapped for a placeholder, and each upload's url, fields, file part and the pointer to the id it answers
 * with. Null when nothing usable was recorded (a walled or failed capture).
 */
export function parseCapture(requests, text) {
  const list = requests ?? [];
  const create = list.find((r) => {
    if (!/api\/graphql/.test(r.url) || typeof r.postData !== 'string') return false;
    // the message rides inside url-encoded form data, so match it both raw and decoded
    return r.postData.includes(text) || (r.postData.includes('%') && (new URLSearchParams(r.postData).get('variables') ?? '').includes(text));
  });
  if (!create) return null;
  const form = new URLSearchParams(create.postData);
  const docId = form.get('doc_id') || null;
  const friendlyName = form.get('fb_api_req_friendly_name') || null;
  let variables;
  try {
    variables = JSON.parse(form.get('variables') ?? 'null');
  } catch {
    variables = null;
  }
  if (!docId || !isPlain(variables)) return null;
  let template = swapDeep(variables, text, TEXT_SENTINEL);
  const uploads = [];
  const wanted = new Set(stringLeaves(variables).map((l) => l.value));
  for (const r of list) {
    if (/api\/graphql/.test(r.url) || typeof r.postData !== 'string' || !/multipart\/form-data/i.test(r.headers?.['content-type'] ?? '')) continue;
    if (!isFacebookUrl(r.url)) continue;
    const { fields, fileField } = parseMultipart(r.postData);
    if (!fileField) continue;
    let answer = null;
    try {
      answer = JSON.parse(r.response?.body ?? 'null');
    } catch {
      answer = null;
    }
    const hit = answer ? stringLeaves(answer).find((l) => wanted.has(l.value)) : null;
    uploads.push({ url: r.url, fields, fileField, idPointer: hit?.trail ?? null, idPointerFrom: hit?.value ?? null });
    // the id this upload answered with is the placeholder a later post swaps its own photo id into
    if (hit?.value) template = swapDeep(template, hit.value, PHOTO_SENTINEL);
  }
  // a text-only run yields a contract with no uploads: that is still the mutation contract, and the photo upload
  // leg of the composer stalls on Facebook's side, so captures are taken without photos on purpose
  return { docId, friendlyName, variablesTemplate: template, uploads, capturedAt: new Date().toISOString() };
}

/** Post through the captured contract: replay the upload for each photo, swap in the new ids and the new text. */
export async function postViaHttp({ text, link = null, cookies, photos = [], privacy = null, aiLabel = null, contract, fetchImpl = fetch }) {
  if (!contract?.docId) throw new HttpError(502, 'Facebook posting has no captured composer contract yet. Try again in a moment.');
  const body = composePostText(text, link);
  if (!body) throw new HttpError(422, 'This message has nothing to post to Facebook.');
  const session = await fetchWwwSession(cookies, fetchImpl);
  if (session.checkpoint) throw new HttpError(409, CHECKPOINT_MSG);
  if (!session.dtsg) throw new HttpError(502, `Facebook would not hand out a token for this login (HTTP ${session.status ?? '?'}).`);
  const H = { ...WWW_HEADERS, cookie: cookies, origin: 'https://www.facebook.com', referer: 'https://www.facebook.com/', accept: '*/*' };

  const variables = structuredClone(contract.variablesTemplate);
  const photoTrails = sentinelTrails(variables, PHOTO_SENTINEL);
  const textTrails = sentinelTrails(variables, TEXT_SENTINEL);
  if (photos.length) {
    const up = contract.uploads?.[0];
    if (!up) throw new HttpError(502, 'The captured composer contract has no photo upload to replay. Re-capture it from the Social tab.');
    if (photoTrails.length !== photos.length)
      throw new HttpError(502, `This captured composer holds ${photoTrails.length} photo slot(s) and the post carries ${photos.length}. Re-capture it, or post a matching count.`);
    if (!isFacebookUrl(up.url)) throw new HttpError(502, 'The captured composer contract points its photo upload at a non-Facebook address. Re-capture it from the Social tab.');
    for (const [i, file] of photos.entries()) {
      const buf = fs.readFileSync(file);
      const fd = new FormData();
      for (const [k, v] of Object.entries(up.fields ?? {})) fd.append(k, v);
      const ext = path.extname(file).toLowerCase();
      const type = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.mp4' ? 'video/mp4' : 'image/jpeg';
      fd.append(up.fileField, new Blob([buf], { type }), path.basename(file));
      const r = await fetchImpl(up.url, { method: 'POST', redirect: 'manual', headers: H, body: fd });
      let answer = null;
      try {
        answer = await r.json();
      } catch {
        answer = null;
      }
      const id = up.idPointer ? deepGet(answer, up.idPointer) : null;
      if (!id || typeof id !== 'string') throw new HttpError(502, `Facebook took the photo but did not say where the id lives (HTTP ${r.status}). Re-capture the composer contract.`);
      setAt(variables, photoTrails[i], id);
    }
  } else {
    // the captured run carried a photo and this post does not: take the slots back out rather than post a hole
    for (const trail of [...photoTrails].reverse()) removeAt(variables, trail);
  }
  for (const trail of textTrails) setAt(variables, trail, body);

  // Facebook dedupes a mutation by its idempotence token: replaying the captured one answers success and
  // publishes nothing, so every post carries a fresh one (and a fresh composer session to go with it)
  const input = variables?.input;
  if (input && typeof input === 'object') {
    if ('idempotence_token' in input) input.idempotence_token = `${crypto.randomUUID()}_FEED`;
    if (input.logging && typeof input.logging === 'object' && 'composer_session_id' in input.logging) input.logging.composer_session_id = crypto.randomUUID();
  }

  const form = new URLSearchParams({
    fb_dtsg: session.dtsg,
    variables: JSON.stringify(variables),
    doc_id: contract.docId,
    fb_api_caller_class: 'RelayModern',
    ...(contract.friendlyName ? { fb_api_req_friendly_name: contract.friendlyName } : {}),
  });
  const r = await fetchImpl('https://www.facebook.com/api/graphql/', {
    method: 'POST',
    redirect: 'manual',
    headers: { ...H, 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  const loc = String(r.headers.get?.('location') ?? '');
  if (r.status >= 300 && r.status < 400 && CHECKPOINT_PATH.test(loc)) throw new HttpError(409, CHECKPOINT_MSG);
  let answer = null;
  try {
    answer = await r.json();
  } catch {
    answer = null;
  }
  // a Set-Cookie entry carries its attributes after the first ';': only the pair before it is a cookie
  const cookiesOut = (r.headers.getSetCookie?.() ?? [])
    .map((c) => {
      const pair = String(c).split(';')[0];
      const eq = pair.indexOf('=');
      return eq > 0 ? { name: pair.slice(0, eq), value: pair.slice(eq + 1) } : null;
    })
    .filter(Boolean);
  if (answer?.errors?.length) {
    const msg = String(answer.errors[0].message ?? 'Facebook refused the post.');
    const miss = new HttpError(502, `Facebook answered: ${msg}`);
    if (/document with ID/i.test(msg)) miss.code = 'DOC_MISS';
    throw miss;
  }
  if (!answer) throw new HttpError(502, `Facebook answered the post with nothing (HTTP ${r.status}).`);
  return { id: null, url: null, text: body, applied: { privacy: privacy ? false : null, aiLabel: aiLabel === true ? false : null }, cookies: cookiesOut };
}

function sentinelTrails(root, sentinel) {
  return stringLeaves(root)
    .filter((l) => l.value === sentinel)
    .map((l) => l.trail);
}

function setAt(root, trail, value) {
  if (!trail.length) return;
  let cur = root;
  for (const key of trail.slice(0, -1)) cur = cur[key];
  cur[trail[trail.length - 1]] = value;
}

function removeAt(root, trail) {
  if (!trail.length) return;
  const parent = trail.slice(0, -1).reduce((cur, key) => cur[key], root);
  if (Array.isArray(parent)) parent.splice(trail[trail.length - 1], 1);
  else parent[trail[trail.length - 1]] = null;
}

/** The contract's urls are replayed with the session cookie on them: only Facebook's own hosts may carry it. */
function isFacebookUrl(url) {
  try {
    const host = new URL(String(url)).hostname;
    return host === 'facebook.com' || host.endsWith('.facebook.com');
  } catch {
    return false;
  }
}

/** One browser run of the composer, watching the wire: what it sends becomes the replayable contract. */
export async function captureContract({ cookies, executablePath = null, launch, withPhotos = false, photoFile = null, text = 'post capture — safe to delete', timeoutMs = 240_000 }) {
  const collector = { requests: [] };
  await postViaBrowser({
    text,
    link: null,
    cookies,
    options: withPhotos && photoFile ? { photos: [photoFile] } : {},
    executablePath,
    ...(launch ? { launch } : {}),
    timeoutMs,
    collector,
  });
  const contract = parseCapture(collector.requests, text);
  if (!contract) throw new HttpError(502, 'The composer run went out but the wire was not captured (a wall, or Facebook changed the call).');
  return contract;
}

/**
 * The poster the routes use: cookie-only posting when a contract exists, one capture-then-retry when it does not
 * or Facebook has rotated the document out, and the caller's browser poster underneath everything as last resort.
 */
export function httpPosterFor(store, browserPoster, { executablePath = null, launch, fetchImpl = fetch } = {}) {
  return async (text, link = null, options = {}) => {
    const accounts = store.getFacebookAccounts();
    const picked = options.accountId ? accounts.find((a) => a.id === options.accountId) : accounts.length === 1 ? accounts[0] : null;
    if (!picked)
      throw new HttpError(
        409,
        options.accountId
          ? 'That Facebook account is no longer connected. Pick another one on the Social tab.'
          : accounts.length > 1
            ? 'Choose which Facebook account to post with on the Social tab.'
            : 'Connect Facebook first (the Social tab) before posts can go out.',
      );
    const session = FacebookSession.load(picked.state);
    if (!session.connected) throw new HttpError(409, 'Connect Facebook first (the Social tab) before posts can go out.');
    const merged = { ...session.defaults, ...Object.fromEntries(Object.entries(options ?? {}).filter(([, v]) => v !== null && v !== undefined)) };
    const cookieHeader = session.cookieHeader();
    const getContract = () => (typeof store.getFbCapture === 'function' ? store.getFbCapture() : null);
    const backIntoStore = (cookiesOut) => {
      if (typeof store.setFacebookAccount !== 'function') return;
      session.mergeCookies(cookiesOut ?? []);
      if (session.expiredAt) session.clearExpired();
      session.markRefreshed();
      store.setFacebookAccount(picked.id, session.serialize());
    };
    const attempt = async (contract) => {
      const r = await postViaHttp({ text, link, cookies: cookieHeader, fetchImpl, photos: merged.photos ?? [], privacy: merged.privacy ?? null, aiLabel: merged.aiLabel ?? null, contract });
      backIntoStore(r.cookies);
      return r;
    };
    // native photos (and Page posts) go through Graph with the account's own token: the composer's upload endpoint
    // answers empty from this machine, so cookies alone cannot attach a photo here
    const tokens = typeof store.getFacebookTokens === 'function' ? store.getFacebookTokens(picked.id) : null;
    const destination = options.destination === 'page' || options.destination === 'profile' ? options.destination : tokens?.userToken ? 'profile' : tokens?.pageToken ? 'page' : null;
    const graphToken = destination === 'page' ? tokens?.pageToken : tokens?.userToken;
    if (graphToken && destination) {
      // Profile posts go through Graph whenever the account carries a user token: it is the path that
      // needs no composer contract and no browser — which is everything on a device like the Android app.
      try {
        return await postViaGraph({ token: graphToken, destination, pageId: tokens?.pageId ?? null, text, link, photos: merged.photos ?? [], privacy: merged.privacy ?? null, aiLabel: merged.aiLabel ?? null, fetchImpl });
      } catch (e) {
        // A token missing a permission (or one Facebook has since restricted) is the account's to fix,
        // not the post's: fall through to the cookie paths below instead of failing outright.
        if (!(e instanceof HttpError) || (e.status !== 400 && e.status !== 403)) throw e;
      }
    }
    const contract = getContract();
    if (contract) {
      try {
        return await attempt(contract);
      } catch (e) {
        if (e.status === 409) throw e; // a wall is a wall for the browser too
        // the composer's own photo upload stalls on Facebook's side, so a browser run would stall the same way:
        // say what is missing instead of burning two minutes on it
        if (merged.photos?.length && e.status === 502 && /photo upload|photo slot/.test(e.message)) throw e;
        if (e.code !== 'DOC_MISS') return browserPoster(text, link, options); // the http path is broken some other way
      }
    }
    // No contract, or the document was rotated out. On the Android app the phone's own WebView is the
    // browser: ask it for one composer run and parse its recording with the same extractor a puppeteer
    // capture feeds. Where the bridge is not listening, the puppeteer capture below remains the way.
    if (await bridgeAvailable(fetchImpl)) {
      try {
        const rec = await captureViaBridge({ cookieHeader, fetchImpl });
        const contract = parseCapture(rec.requests, rec.text);
        if (contract) {
          if (typeof store.setFbCapture === 'function') store.setFbCapture(contract);
          return await attempt(contract);
        }
      } catch (e) {
        if (e.status === 409) throw e; // the wall is the wall: a puppeteer capture would meet it too
        // Where a browser exists, a puppeteer capture is the more specific next try; on a device with none
        // this is the last word, so carry its reason out instead of a generic browser-missing error.
        if (!findChrome(null) && !cdpEndpoint()) throw new HttpError(502, e.message);
      }
    }
    // Capture once from a text-only composer run (it posts a throwaway line and carries the mutation
    // contract), then retry without a browser. Where no browser exists at all, postViaBrowser's own error
    // names the browser-free way out: a Graph token.
    try {
      const captured = await captureContract({ cookies: session.serialize().cookies, executablePath, launch });
      if (typeof store.setFbCapture === 'function') store.setFbCapture(captured);
      return await attempt(captured);
    } catch (e) {
      if (e.status === 409) throw e; // the capture hit the wall: the browser would too
      // capture or the retry failed: fall through to the browser poster, which needs no contract
    }
    return browserPoster(text, link, options);
  };
}