// Posting to the owner's personal Facebook profile by driving a real browser.
//
// Facebook has no official API for a post to a personal timeline, and the web's own GraphQL composer needs an
// internal `doc_id` build number that Facebook rotates with every deploy and never publishes — a server replaying
// the request gets "the query provided was invalid". So instead of replaying requests, this drives an actual Chrome
// (puppeteer-core against the Chrome/Chromium already installed on the machine): sign in with the cookies the owner
// pasted, open the composer the way they would, type, and press Post. The UI is the stable contract here.
//
// It is slower than a single HTTP call and costs a browser process per post, which is the right trade for a
// personal bot that posts a few times a day. Everything fragile (which selector is the composer, which button is
// Post) lives in postViaBrowser below.

import fs from 'node:fs';
import { FacebookSession, cleanCookieJar } from './fbSession.js';
import { composePostText } from './facebook.js';
import { HttpError } from './errors.js';

// puppeteer-core is imported on first use, not at boot: it needs Node 22+ and a Chrome binary on the machine,
// and neither exists everywhere this runs (the Android build embeds Node 18 and has no browser at all). A
// missing driver then fails at post time with a plain message, instead of breaking startup of everything else.
let puppeteerPromise = null;
const loadPuppeteer = () => (puppeteerPromise ??= import('puppeteer-core').then((m) => m.default));

// Where to look for a browser, in order. FB_CHROME_PATH wins; the rest are the usual install locations.
const CHROME_CANDIDATES = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'];

/** The first installed Chrome/Chromium, or null. An explicit path (option or FB_CHROME_PATH) is tried first. */
export function findChrome(explicit = null) {
  for (const path of [explicit, process.env.FB_CHROME_PATH, ...CHROME_CANDIDATES].filter(Boolean)) {
    if (path && fs.existsSync(path)) return path;
  }
  return null;
}

/**
 * FB_CDP_URL points the browser at a Chrome that is running elsewhere — another machine on the tailnet with
 * `--remote-debugging-port`, or a ws:// endpoint. A device without a browser of its own (the Android app:
 * nothing to exec, no Chrome installed) still posts and captures by driving that one over CDP; the saved
 * cookie jar rides along either way, so the remote machine needs no Facebook login of its own.
 */
export const cdpEndpoint = () => String(process.env.FB_CDP_URL ?? '').trim();

/** The ws:// debugger endpoint behind an http:// host:port, with the host Chrome advertises fixed up. */
export async function resolveWsEndpoint(cdp) {
  if (/^wss?:\/\//i.test(cdp)) return cdp;
  const base = cdp.replace(/\/+$/, '');
  const r = await fetch(`${base}/json/version`);
  const j = await r.json().catch(() => null);
  const ws = j?.webSocketDebuggerUrl;
  if (!ws) throw new HttpError(502, `FB_CDP_URL (${base}) answered, but it is not a Chrome DevTools endpoint.`);
  const url = new URL(ws);
  const target = new URL(base);
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') url.hostname = target.hostname; // Chrome advertises its bind, not the address we reached
  return url.toString();
}

/** The composer trigger, the text editor and the Post button, as Facebook currently labels them. */
const SEL = {
  trigger: '[aria-label="Create a post"]',
  editor: '[contenteditable="true"], [role="textbox"]',
  privacy: '[aria-label^="Edit privacy"]',
  aiLabel: '[aria-label^="AI label"]',
};

// The audiences the privacy menu offers, keyed by the value the dashboard sends.
const PRIVACY_LABELS = { public: 'Public', friends: 'Friends', 'only-me': 'Only me', everyone: 'Everyone' };

// Videos get a much longer window than photos: a few-hundred-megabyte file keeps the composer's Post button
// disabled while Facebook takes the bytes, which can run for many minutes on a slow line.
const VIDEO_EXT = /\.(mp4|mov|m4v|mkv|avi|wmv|flv|webm|3gp|3g2|mts|m2ts|vob|divx|f4v|ogv)$/i;
const carriesVideo = (files) => (files ?? []).some((p) => VIDEO_EXT.test(String(p)));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The composer's options (audience, AI label) live in menus whose rows Facebook paints underneath the page content
// stack in the browser this bot drives: neither coordinate clicks nor dispatched events reach them there, and the
// rows answer to neither. So each option is attempted two ways — peel hit-testing off whatever covers a row, click
// it by coordinates, put the page back; or dispatch the events straight at the row — and the composer's own
// aria-label is then the truth about whether the choice took. A choice that did not take is reported to the owner
// (the post still goes out, with Facebook's own setting), never hidden and never a silent wrong audience.
//
// inPage runs one job inside Facebook's page. It is self-contained on purpose: page.evaluate serialises the
// function, so it cannot close over anything in this module.
function inPage(page, op, payload = {}) {
  return page.evaluate(
    ({ op, label, want }) => {
      const deepest = (text) => {
        const w = String(text).toLowerCase();
        const hits = [...document.querySelectorAll('*')].filter((el) => (el.textContent || '').trim().toLowerCase() === w && el.children.length <= 3);
        return hits[hits.length - 1] ?? null; // portals append late, so the last match is the live popover's row
      };
      const fire = (node) => {
        for (let n = node; n && n !== document.body; n = n.parentElement) {
          for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
            const E = type.startsWith('pointer') ? PointerEvent : MouseEvent;
            n.dispatchEvent(new E(type, { bubbles: true, cancelable: true, view: window }));
          }
        }
      };
      // The composer's own Post button: visible, and inside the dialog we are typing in. The document's first
      // "Post" is sometimes a hidden or dead widget elsewhere on the page — reading it never enables, and
      // clicking it never posts, while the composer beside it sits there perfectly clickable.
      const postButton = () => {
        const matches = [...document.querySelectorAll('div[role="button"], button')].filter(
          (b) => (b.textContent || '').trim() === 'Post' || b.getAttribute('aria-label') === 'Post',
        );
        if (!matches.length) return null;
        const dlg = [...document.querySelectorAll('[role="dialog"]')].find((d) =>
          [...d.querySelectorAll('[contenteditable="true"],[role="textbox"]')].some((e) => e.getBoundingClientRect().width),
        );
        return (
          matches.find((b) => dlg && dlg.contains(b) && b.getBoundingClientRect().width) ||
          matches.find((b) => b.getBoundingClientRect().width) ||
          matches[0]
        );
      };
      switch (op) {
        case 'privacyRow': {
          const row = deepest(label);
          if (!row) return null;
          const r = row.getBoundingClientRect();
          if (!r.width) return null;
          const cx = r.x + r.width / 2;
          const cy = r.y + r.height / 2;
          const touched = [];
          for (let i = 0; i < 12; i += 1) {
            const top = document.elementFromPoint(cx, cy);
            if (!top || top === row || row.contains(top)) break;
            touched.push(top);
            top.style.pointerEvents = 'none';
          }
          window.__fbPeel = touched;
          const top = document.elementFromPoint(cx, cy);
          return { cx, cy, label: String(label), reachable: Boolean(top) && (top === row || row.contains(top)) };
        }
        case 'restorePeel':
          for (const el of window.__fbPeel ?? []) el.style.pointerEvents = '';
          window.__fbPeel = [];
          return true;
        case 'privacyLabel':
          return document.querySelector('[aria-label^="Edit privacy"]')?.getAttribute('aria-label') ?? '';
        case 'fireRow': {
          const row = deepest(label);
          if (!row) return false;
          fire(row);
          return true;
        }
        case 'aiLabel': {
          const v = document.querySelector('[aria-label^="AI label"]')?.getAttribute('aria-label') ?? '';
          if (/on/i.test(v) && !/off/i.test(v)) return 'on';
          return /off/i.test(v) ? 'off' : null;
        }
        case 'fireAi': {
          const ctrl = document.querySelector('[aria-label^="AI label"]');
          if (ctrl) fire(ctrl);
          const item = deepest(want);
          if (item) fire(item);
          return Boolean(ctrl || item);
        }
        case 'postState': {
          const btn = postButton();
          return btn ? { exists: true, disabled: btn.getAttribute('aria-disabled') === 'true' || Boolean(btn.disabled) } : { exists: false, disabled: false };
        }
        case 'post': {
          const btn = postButton();
          if (!btn) return false;
          btn.click();
          return true;
        }
        default:
          return null;
      }
    },
    { op, ...payload },
  );
}

/** Pick the audience from the composer's privacy menu. Returns whether the choice actually took. */
async function choosePrivacy(page, privacy) {
  const want = PRIVACY_LABELS[privacy];
  if (!want) return false;
  const took = async () => String(await inPage(page, 'privacyLabel')).toLowerCase().includes(want.toLowerCase());
  for (let open = 0; open < 2; open += 1) {
    const trigger = await page.$(SEL.privacy);
    if (!trigger) return false;
    const box = await trigger.boundingBox().catch(() => null);
    if (!box) return false;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await sleep(900);
    const spot = await inPage(page, 'privacyRow', { label: want });
    if (spot?.reachable) {
      await page.mouse.click(spot.cx, spot.cy);
      await inPage(page, 'restorePeel').catch(() => {});
      await sleep(900);
      if (await took()) return true;
    } else {
      await inPage(page, 'restorePeel').catch(() => {});
    }
    if (await inPage(page, 'fireRow', { label: want })) {
      await sleep(900);
      if (await took()) return true;
    }
  }
  return false;
}

/** Turn the composer's AI label on or off. Returns whether the wanted state is what the composer shows now. */
async function setAiLabel(page, on) {
  const read = async () => {
    const v = await inPage(page, 'aiLabel');
    return v === 'on' ? true : v === 'off' ? false : null;
  };
  if ((await read()) === Boolean(on)) return true;
  if (await inPage(page, 'fireAi', { want: on ? 'AI label on' : 'AI label off' })) {
    await sleep(800);
    if ((await read()) === Boolean(on)) return true;
  }
  const el = await page.$(SEL.aiLabel);
  if (el) {
    await el.evaluate((n) => n.scrollIntoView({ block: 'center', inline: 'center' })).catch(() => {});
    const box = await el.boundingBox().catch(() => null);
    if (box && box.x >= 0) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    else await el.click().catch(() => {});
    await sleep(800);
    if ((await read()) === Boolean(on)) return true;
  }
  return false;
}

/**
 * Click the composer's text box: Facebook's page carries more than one matching node and the first in the
 * document is not always the visible one, so we take the first match that is on screen and can take a click.
 */
async function clickEditor(page, timeoutMs) {
  const ready = await page.waitForSelector(SEL.editor, { timeout: timeoutMs }).catch(() => null);
  if (!ready) return false;
  for (const handle of await page.$$(SEL.editor)) {
    const box = await handle.boundingBox().catch(() => null);
    if (!box || !box.width || !box.height) continue;
    try {
      await handle.click();
      return true;
    } catch {
      // this match is not really clickable; try the next one
    }
  }
  return false;
}

// Facebook's way of asking a visit it does not trust to prove itself: once the URL lands on a checkpoint the
// composer is gone for the rest of the visit, so every step from here on has to stop and say so instead of
// dying three steps later as a mystery 502/504/524. The message deliberately avoids the words the expired-login
// 409 is recognised by: one checkpointed visit is not a dead login and must not mark the account so.
export const CHECKPOINT_PATH = /facebook\.com\/(checkpoint|recover|two_steps|two-step|login_identify|reset)\b/i;
// puppeteer's half of the same redirect: the page left underneath an in-flight evaluate or click
const NAVIGATED_AWAY = /Execution context was destroyed|Target closed|Session closed|Navigated frame was detached/i;
export const CHECKPOINT_MSG =
  'Facebook paused this visit for a security check, so the post could not finish. Open Facebook in a normal browser once and finish the check it asks for, then add fresh cookies on the Social tab.';
const checkpointHit = (page) => CHECKPOINT_PATH.test(String(page.url?.() ?? ''));

/**
 * Wait until the composer's Post button is enabled: an attached photo uploads before the post can go out, and the
 * button stays disabled (or the composer swaps underneath us) until it has. Returns 'enabled', 'disabled' or
 * 'missing' — the last two are why a post that never finished would say so.
 */
async function waitPostEnabled(page, ms) {
  const end = Date.now() + ms;
  for (;;) {
    if (checkpointHit(page)) throw new HttpError(409, CHECKPOINT_MSG);
    const st = await inPage(page, 'postState').catch(() => null);
    if (st?.exists && !st.disabled) return 'enabled';
    if (Date.now() > end) return st?.exists ? 'disabled' : 'missing';
    await sleep(1000);
  }
}

/**
 * The composer's own file input: the one inside the dialog that holds the text box being typed in. The feed behind
 * the modal has a photo input of its own (the "Photo/Video" button) and it comes first in the document — uploading
 * to that one makes Facebook open a second composer on top of the first, and the one being worked in keeps its Post
 * button disabled for good. So scope the search to the composer's dialog instead of taking the page's first input.
 */
async function composerPhotoInput(page, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const handle = await page.evaluateHandle(() => {
      for (const dialog of document.querySelectorAll('[role="dialog"]')) {
        const typed = [...dialog.querySelectorAll('[contenteditable="true"], [role="textbox"]')].some((e) => e.getBoundingClientRect().width);
        if (typed) {
          const input = dialog.querySelector('input[type="file"]');
          if (input) return input;
        }
      }
      return null;
    });
    const input = handle.asElement();
    if (input) return input;
    if (Date.now() > end) return null;
    await sleep(500); // the modal takes a moment to appear after the trigger is clicked
  }
}

/**
 * Attach photos/videos through the composer's hidden file input and wait for the upload to finish. One retry: an
 * upload that stalls once very often stalls forever, and a second attempt is cheap next to a failed post.
 */
async function attachPhotos(page, photos, timeoutMs) {
  let reason = 'disabled';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const input = await composerPhotoInput(page, Math.min(timeoutMs, 30_000)); // re-found per attempt: the modal re-renders while it uploads
    if (!input) throw new HttpError(502, 'Facebook’s composer had no photo upload on this page. Try again.');
    await input.uploadFile(...photos); // puppeteer takes the paths as arguments, not an array
    reason = await waitPostEnabled(page, Math.min(timeoutMs, carriesVideo(photos) ? 600_000 : 60_000));
    if (reason === 'enabled') return true;
    if (attempt === 0) await sleep(2000); // let the stalled attempt die before trying again
  }
  return reason;
}

/**
 * Record the write calls the composer makes — graphql mutations and uploads — with their bodies and answers: the
 * ids, field names and document ids inside them are only visible from the inside of a real composer run.
 */
function attachCapture(page, collector) {
  collector.requests = collector.requests ?? [];
  page.on('request', (req) => {
    const url = req.url();
    if (!/api\/graphql|async_loader|upload|photo/i.test(url)) return;
    // only Facebook's own hosts: the contract is replayed with the session cookie on it, and a recorded url
    // that somehow points elsewhere must never carry it
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch {
      return;
    }
    if (host !== 'facebook.com' && !host.endsWith('.facebook.com')) return;
    collector.requests.push({
      url,
      method: req.method(),
      headers: { 'content-type': req.headers()['content-type'] ?? null },
      postData: req.postData() ?? null,
      response: null,
    });
  });
  page.on('response', async (res) => {
    const rec = [...collector.requests].reverse().find((r) => r.url === res.url() && r.response === null);
    if (!rec) return;
    try {
      rec.response = { status: res.status(), body: (await res.text()).slice(0, 20000) };
    } catch {
      rec.response = { status: res.status(), body: null };
    }
  });
}

/** The desktop Chrome UA the visit presents: the headless binary's own UA string is one of the tells Facebook's
 * risk engine walls on, and a walled visit never reaches the composer at all. */
export const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * Post `text` (with `link` appended when useful) to the owner's profile through a headless browser. Returns
 * `{ id, url, text, applied }`; `id`/`url` are null because the UI does not hand them back, and `applied` says
 * whether the audience / AI label the caller asked for is what Facebook ended up with. Throws HttpError with a
 * plain message when it can't: 409 for a missing/expired login or a security check mid-visit, 422 for an empty
 * post, 502 for a missing browser, a launch failure, or a visit Facebook navigated away mid-post, 504 for a post
 * that never finished.
 */
export async function postViaBrowser({ text, link = null, cookies, options = {}, executablePath = null, launch = null, timeoutMs = 180_000, collector = null } = {}) {
  // a jar is a list of { name, value }; a string header here would crash mid-visit, so refuse it up front
  if (!Array.isArray(cookies) || !cookies.length) throw new HttpError(409, 'Connect Facebook first (the Social tab) before posts can go out.');
  const body = composePostText(text, link);
  if (!body) throw new HttpError(422, 'This message has nothing to post to Facebook.');
  const cdp = cdpEndpoint();
  const exe = cdp ? null : findChrome(executablePath);
  if (!exe && !cdp)
    throw new HttpError(
      502,
      'Facebook posts go through a real browser and none was found on this machine. Install Chrome/Chromium, point FB_CHROME_PATH at it, or — on a device that has no browser of its own — point FB_CDP_URL at a Chrome running with --remote-debugging-port somewhere on your tailnet. With no browser anywhere, paste a Graph API token on the Social tab (an account card’s “Graph API token” panel): profile posts then go straight through Facebook’s own API, the one posting path that needs neither a browser nor a captured contract.',
    );
  let launcher = launch;
  if (!launcher) {
    let puppeteer;
    try {
      puppeteer = await loadPuppeteer();
    } catch {
      throw new HttpError(502, "Facebook posts go through a real browser, and the browser driver (puppeteer-core) is not installed on this machine. Run npm install, or post from a machine that has both Chrome and the dependencies.");
    }
    launcher = cdp
      ? async (o) => puppeteer.connect({ browserWSEndpoint: await resolveWsEndpoint(cdp), defaultViewport: null, ...o })
      : puppeteer.launch;
  }

  let browser;
  let page = null;
  let fresh = []; // the jar the browser ends the visit with: Facebook rotates tokens along the way, and a jar that
  // keeps sending the old ones drifts behind the session it belongs to — one of the ways a login "expires" early.
  const flat = (list) => (Array.isArray(list) ? list : []).map(({ name, value }) => ({ name, value }));
  const readPageCookies = async () => {
    try {
      return flat(await page?.cookies());
    } catch {
      return []; // a page that cannot report its cookies is not a failed post
    }
  };
  try {
    browser = await launcher({ executablePath: exe, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-notifications', '--window-size=1280,900', '--disable-blink-features=AutomationControlled', `--user-agent=${BROWSER_UA}`] });
  } catch (e) {
    throw new HttpError(502, `Couldn't start the browser to post to Facebook (${e?.message ?? 'launch failed'}).`);
  }

  try {
    page = await browser.newPage();
    if (collector) attachCapture(page, collector);
    // the same disguise the UA flag starts: the document-level tells (webdriver, plugins, languages) are hidden
    // before any of Facebook's own scripts run
    await page.setUserAgent(BROWSER_UA);
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined, configurable: true });
      Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5], configurable: true });
      Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'], configurable: true });
    });
    await page.setCookie(...cleanCookieJar(cookies).map((c) => ({ name: c.name, value: c.value, domain: '.facebook.com', path: '/' })));
    // A video attachment can take many minutes to reach Facebook, so the whole post runs on a budget matched to
    // what is being attached; photos stay inside the ordinary window.
    const budget = carriesVideo(options.photos) ? Math.max(timeoutMs, 900_000) : timeoutMs;

    await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: budget });
    if (checkpointHit(page)) throw new HttpError(409, CHECKPOINT_MSG);

    // the composer trigger only exists on a logged-in feed; its absence is how we learn the login is gone
    const trigger = await page
      .waitForSelector(SEL.trigger, { timeout: budget })
      .catch(() => null);
    if (!trigger) throw new HttpError(409, 'Facebook did not show a logged-in feed — the saved login may have expired, or it asked for a check. Add your cookies again on the Social tab.');

    const box = await trigger.boundingBox();
    if (!box) throw new HttpError(502, 'Facebook’s composer could not be located on the page. Try again.');
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    if (checkpointHit(page)) throw new HttpError(409, CHECKPOINT_MSG);

    // composer options first (audience, AI label, photos), then the text, then Post — so nothing re-lays the
    // modal out from under the typing. `applied` records which of them Facebook actually honoured.
    const applied = { privacy: null, aiLabel: null };
    // the AI label first: the privacy menu's popover covers the composer's footer, and a control that is not on
    // screen cannot be read — let alone set — while it is open
    if (typeof options.aiLabel === 'boolean') applied.aiLabel = await setAiLabel(page, options.aiLabel);
    if (options.privacy) applied.privacy = await choosePrivacy(page, options.privacy);

    // the photo goes on before the text: it uploads to Facebook's servers, and until it has, the Post button
    // stays disabled — a click then does nothing and the composer just sits there
    if (options.photos?.length) {
      const ok = await attachPhotos(page, options.photos, budget);
      if (ok !== true)
        throw new HttpError(
          504,
          ok === 'missing'
            ? 'Facebook’s composer lost its Post button while the photo was uploading. Try again.'
            : 'The photo was still uploading when the post ran out of time. Try again in a little while.',
        );
    }

    // the text box is clicked after the options: Facebook re-renders the modal while they run, and a handle
    // taken before them can go stale underneath us
    if (!(await clickEditor(page, budget))) throw new HttpError(502, 'Facebook’s composer did not open a text box you can type in. Try again.');
    await page.keyboard.type(body);

    if (!(await inPage(page, 'post'))) throw new HttpError(502, 'Facebook’s composer opened but had no Post button. Try again.');

    // the modal (and its editor) goes away once the post is accepted; the published notice is a second signal
    await page
      .waitForFunction(
        () => !document.querySelector('[contenteditable="true"]') || [...document.querySelectorAll('[role="alert"]')].some((a) => /published/i.test(a.textContent || '')),
        { timeout: budget },
      )
      .catch(() => {
        throw new HttpError(504, 'Facebook started the post but never finished. It may have been a temporary slowdown — try again.');
      });
    // the browser's jar at the end of the visit; the caller folds it back into the stored jar
    fresh = await readPageCookies();
    return { id: null, url: null, text: body, applied, cookies: fresh };
  } catch (e) {
    // a post that died after Facebook answered still left rotated tokens behind: hand them to the caller so the jar
    // re-syncs even when the post failed for a reason that is not the login (a 409 about the login is the caller's)
    fresh = await readPageCookies();
    if (e && typeof e === 'object') e.fbCookies = fresh;
    // the same redirect seen from puppeteer's side instead of from the URL bar: say so in plain words, not a 500
    if (!(e instanceof HttpError) && NAVIGATED_AWAY.test(String(e?.message ?? ''))) {
      const navigated = new HttpError(502, `Facebook navigated this visit away mid-post — usually the security check. ${CHECKPOINT_MSG}`);
      navigated.fbCookies = fresh;
      throw navigated;
    }
    throw e;
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * A poster bound to the store: reads the current Facebook cookies at the moment it is asked, so connecting or
 * disconnecting on the dashboard takes effect without a restart. This is what routes and the test post call.
 * `options.accountId` names the connected account the post goes to; with no name it falls back to the one account
 * when there is exactly one, and complains otherwise — several profiles need an explicit choice.
 */
export function browserPosterFor(store, { executablePath = null, launch } = {}) {
  return async (text, link = null, options = {}) => {
    const { accountId, ...rest } = options ?? {};
    const accounts = store.getFacebookAccounts();
    const picked = accountId ? accounts.find((a) => a.id === accountId) : accounts.length === 1 ? accounts[0] : null;
    if (!picked)
      throw new HttpError(
        409,
        accountId
          ? 'That Facebook account is no longer connected. Pick another one on the Social tab.'
          : accounts.length > 1
            ? 'Choose which Facebook account to post with on the Social tab.'
            : 'Connect Facebook first (the Social tab) before posts can go out.',
      );
    const session = FacebookSession.load(picked.state);
    if (!session.connected) throw new HttpError(409, 'Connect Facebook first (the Social tab) before posts can go out.');
    // the owner's saved audience/AI-label defaults apply unless a caller (the test post) overrides them
    const merged = { ...session.defaults, ...stripNulls(rest) };
    // A post that comes back saying the login is gone marks the account, so the dashboard can show "expired" and the
    // owner knows to add the cookies again; a post that works clears the mark. Only the clear-login 409s count —
    // "pick another account" and friends are about the list, not the login.
    try {
      const r = await postViaBrowser({ text, link, options: merged, cookies: session.serialize().cookies, executablePath, ...(launch ? { launch } : {}) });
      if (typeof store.setFacebookAccount === 'function') {
        session.mergeCookies(r.cookies ?? []); // send the tokens Facebook ended the visit with, not the ones it started with
        if (session.expiredAt) session.clearExpired();
        session.markRefreshed(); // a post that went through is Facebook answering this jar as a live login
        store.setFacebookAccount(picked.id, session.serialize());
      }
      return r;
    } catch (e) {
      if (e?.status === 409 && EXPIRED_LOGIN.test(String(e?.message ?? '')) && typeof store.setFacebookAccount === 'function') {
        session.markExpired();
        store.setFacebookAccount(picked.id, session.serialize());
      } else if (e?.fbCookies?.length && typeof store.setFacebookAccount === 'function') {
        // the post died for some other reason but Facebook answered and rotated tokens on the way: keep the jar in
        // step with them, and stamp the visit, so the next post does not send a drifting jar
        session.mergeCookies(e.fbCookies);
        session.markRefreshed();
        store.setFacebookAccount(picked.id, session.serialize());
      }
      throw e;
    }
  };
}

// The 409s that mean "these cookies are no longer a login", as opposed to one about which account to use.
const EXPIRED_LOGIN = /logged-in feed|login looks expired|asked for a check/i;

/** Drop keys whose value is null/undefined so an explicit "no preference" doesn't erase a stored default. */
function stripNulls(obj) {
  return Object.fromEntries(Object.entries(obj ?? {}).filter(([, v]) => v !== null && v !== undefined));
}