import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { browserPosterFor, findChrome, postViaBrowser } from '../src/facebookBrowser.js';

const COOKIES = [{ name: 'c_user', value: '1000999' }, { name: 'xs', value: 'abc' }];
const EXE = process.execPath; // always present, so findChrome succeeds without touching the real browser

/** A stand-in for a puppeteer page that records what the poster asked it to do. */
function fakePage({ trigger = true, editor = true, privacyControl = true, privacyMenu = true, aiLabel = 'off', photoInput = true, reachable = true, postDisabled = false, postMissing = false, freshCookies = [], url = 'https://www.facebook.com/', navDestroyed = false } = {}) {
  const log = { goto: null, cookies: null, typed: null, posted: false, waitedForClose: false, closed: false, privacy: null, privacyClicked: false, privacyRowLabel: null, restored: 0, aiClicked: 0, aiState: aiLabel, photos: null };
  const element = { boundingBox: async () => ({ x: 10, y: 10, width: 100, height: 40 }), click: async () => {} };
  const privacyEl = { click: async () => { log.privacyClicked = true; }, boundingBox: async () => ({ x: 20, y: 20, width: 8, height: 8 }) };
  const aiEl = { click: async () => toggleAi(), evaluate: async () => {}, boundingBox: async () => ({ x: 40, y: 40, width: 8, height: 8 }) };
  const fileEl = { uploadFile: async (...paths) => { log.photos = paths; } };
  const toggleAi = () => {
    if (log.aiState === null) return false;
    log.aiClicked += 1;
    log.aiState = log.aiState === 'on' ? 'off' : 'on';
    return true;
  };
  const page = {
    url: () => url,
    setUserAgent: async (ua) => {
      log.userAgent = ua;
    },
    evaluateOnNewDocument: async (fn) => {
      log.initScript = fn;
    },
    setCookie: async (...cookies) => {
      log.cookies = cookies;
    },
    // the jar the browser ends the visit with: Facebook rotates some tokens along the way
    cookies: async () => freshCookies,
    goto: async (url) => {
      log.goto = url;
    },
    waitForSelector: async (sel) => {
      if (sel.includes('Create a post')) return trigger ? element : null;
      return editor ? element : null;
    },
    $: async (sel) => {
      if (sel.includes('Edit privacy')) return privacyControl ? privacyEl : null;
      if (sel.includes('AI label')) return aiLabel === null ? null : aiEl;
      if (sel.includes('file')) return photoInput ? fileEl : null;
      return null;
    },
    $$: async () => [element],
    // the photo input is found inside the composer's dialog, not by a bare page query — the feed has one of its own
    evaluateHandle: async () => ({ asElement: () => (photoInput ? fileEl : null) }),
    // clicking the audience row (6,6) is what makes the composer's own label change; the pill sits elsewhere
    mouse: { click: async (x, y) => { if (x === 6 && y === 6) log.privacy = log.privacyRowLabel; } },
    keyboard: { type: async (t) => { log.typed = t; } },
    // stands in for the page-side half of the composer options, by the op the poster sends
    evaluate: async (fn, arg) => {
      if (navDestroyed) throw new Error('Execution context was destroyed, most likely because of a navigation.');
      switch (arg?.op) {
        case 'privacyRow':
          log.privacyRowLabel = arg.label;
          return privacyMenu ? { cx: 6, cy: 6, label: arg.label, reachable } : null;
        case 'restorePeel':
          log.restored += 1;
          return true;
        case 'privacyLabel':
          return `Edit privacy. Sharing with ${log.privacy ?? 'Public'}. `;
        case 'fireRow':
          if (privacyMenu) log.privacy = arg.label;
          return privacyMenu;
        case 'aiLabel':
          return log.aiState;
        case 'fireAi':
          return toggleAi();
        case 'postState':
          return { exists: !postMissing, disabled: postDisabled };
        case 'post':
          log.posted = true;
          return true;
        default:
          return null;
      }
    },
    waitForFunction: async () => { log.waitedForClose = true; },
  };
  const browser = { newPage: async () => page, close: async () => { log.closed = true; } };
  return { log, launch: async (opts) => { log.launchOpts = opts; return browser; } };
}

describe('findChrome', () => {
  test('prefers an explicit path that exists', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbchrome-'));
    const fake = path.join(dir, 'chrome');
    fs.writeFileSync(fake, '');
    assert.equal(findChrome(fake), fake, 'an explicit path that exists wins');
    const missing = path.join(dir, 'nope');
    assert.notEqual(findChrome(missing), missing, 'a missing explicit path is never returned');
  });
});

describe('postViaBrowser', () => {
  test('opens the composer, types the post, presses Post, and closes the browser', async () => {
    const { log, launch } = fakePage();
    const r = await postViaBrowser({ text: 'Deal', link: 'https://x.test/p', cookies: COOKIES, executablePath: EXE, launch });
    assert.equal(log.goto, 'https://www.facebook.com/');
    assert.equal(log.cookies.length, 2, 'the saved cookies are handed to the browser');
    assert.equal(log.typed, 'Deal\n\nhttps://x.test/p', 'the link is appended to the post');
    assert.equal(log.posted, true);
    assert.equal(log.waitedForClose, true, 'it waits for the composer to accept the post');
    assert.equal(log.closed, true, 'and shuts the browser down');
    assert.equal(r.text, 'Deal\n\nhttps://x.test/p');
  });

  test('the visit dresses as a desktop Chrome instead of the headless bot Facebook walls', async () => {
    const { log, launch } = fakePage();
    await postViaBrowser({ text: 'hi', cookies: COOKIES, executablePath: EXE, launch });
    assert.ok(log.launchOpts.args.includes('--disable-blink-features=AutomationControlled'), 'automation is not advertised');
    const uaArg = log.launchOpts.args.find((a) => a.startsWith('--user-agent='));
    assert.ok(uaArg && !/Headless/i.test(uaArg), 'the binary is launched with a desktop UA');
    assert.equal(log.userAgent, uaArg.slice('--user-agent='.length), 'and the page presents the same one');
    assert.equal(typeof log.initScript, 'function', 'navigator.webdriver and friends are hidden in every new document');
  });

  test('a feed with no composer means the login is gone (409), not a crash', async () => {
    const { log, launch } = fakePage({ trigger: false });
    await assert.rejects(postViaBrowser({ text: 'hi', cookies: COOKIES, executablePath: EXE, launch }), (e) => e.status === 409 && /logged-in feed|cookies again/i.test(e.message));
    assert.equal(log.closed, true, 'the browser is still shut down');
  });

  test('a composer that opens but has no Post button is a 502', async () => {
    const { launch } = fakePage();
    // editor present but evaluate finds no button: emulate by making evaluate return false
    const broken = { newPage: async () => ({ ...editorPage(), evaluate: async () => false }), close: async () => {} };
    await assert.rejects(postViaBrowser({ text: 'hi', cookies: COOKIES, executablePath: EXE, launch: async () => broken }), (e) => e.status === 502);
  });

  test('a cookie jar that is a string header rather than a list is refused, not crashed', async () => {
    await assert.rejects(postViaBrowser({ text: 'hi', cookies: 'c_user=1000999;xs=abc', executablePath: EXE, launch: async () => fakePage().launch() }), (e) => e.status === 409);
  });

  test('no cookies and an empty message are refused before any browser starts', async () => {
    await assert.rejects(postViaBrowser({ text: 'hi', cookies: [] }), (e) => e.status === 409);
    await assert.rejects(postViaBrowser({ text: '   ', cookies: COOKIES, executablePath: EXE, launch: async () => fakePage().launch() }), (e) => e.status === 422);
  });

  test('a visit Facebook sends to a security check stops with a plain message, not a mystery later', async () => {
    const { launch } = fakePage({ url: 'https://www.facebook.com/checkpoint/828281030927956/?next=https%3A%2F%2Fwww.facebook.com%2F' });
    await assert.rejects(
      postViaBrowser({ text: 'hi', cookies: COOKIES, executablePath: EXE, launch }),
      (e) => e.status === 409 && /security check/i.test(e.message) && !/asked for a check/i.test(e.message),
    );
  });

  test('a page that navigates away mid-evaluate is reported as a redirect, not a 500', async () => {
    const { launch } = fakePage({ navDestroyed: true });
    await assert.rejects(
      postViaBrowser({ text: 'hi', cookies: COOKIES, executablePath: EXE, launch }),
      (e) => e.status === 502 && /navigated this visit away/i.test(e.message),
    );
  });

  test('applies the audience, AI label and photos the caller asked for', async () => {
    const { log, launch } = fakePage();
    const r = await postViaBrowser({ text: 'Deal', cookies: COOKIES, executablePath: EXE, launch, options: { privacy: 'friends', aiLabel: true, photos: ['/tmp/a.jpg'] } });
    assert.equal(log.privacy, 'Friends', 'the wanted audience was picked from the menu');
    assert.ok(log.restored >= 1, 'the peeled layers are put back afterwards');
    assert.equal(log.aiState, 'on', 'the AI label was switched on');
    assert.deepEqual(log.photos, ['/tmp/a.jpg'], 'the photos went to the hidden file input');
    assert.equal(log.typed, 'Deal', 'the text still went in');
    assert.equal(log.posted, true);
    assert.deepEqual(r.applied, { privacy: true, aiLabel: true }, 'the result says both options took');
  });

  test('a photo still uploading when Post runs out of time is a legible 504, not a hang', async () => {
    const { launch } = fakePage({ postDisabled: true });
    await assert.rejects(
      postViaBrowser({ text: 'hi', cookies: COOKIES, executablePath: EXE, launch, options: { photos: ['/tmp/a.jpg'] }, timeoutMs: 1500 }),
      (e) => e.status === 504 && /uploading/i.test(e.message),
    );
  });

  test('a composer that loses its Post button mid-upload says so, not the uploading message', async () => {
    const { launch } = fakePage({ postMissing: true });
    await assert.rejects(
      postViaBrowser({ text: 'hi', cookies: COOKIES, executablePath: EXE, launch, options: { photos: ['/tmp/a.jpg'] }, timeoutMs: 1500 }),
      (e) => e.status === 504 && /lost its Post button/i.test(e.message),
    );
  });

  test('an audience Facebook will not take is reported in the result, not fatal', async () => {
    const { log, launch } = fakePage({ privacyMenu: false });
    const r = await postViaBrowser({ text: 'hi', cookies: COOKIES, executablePath: EXE, launch, options: { privacy: 'friends' } });
    assert.equal(r.applied.privacy, false, 'the result says the audience did not take');
    assert.equal(log.posted, true, 'the post still goes out');
  });

  test('a composer without the privacy or AI controls is posted as Facebook leaves it', async () => {
    const { log, launch } = fakePage({ privacyControl: false, aiLabel: null });
    const r = await postViaBrowser({ text: 'hi', cookies: COOKIES, executablePath: EXE, launch, options: { privacy: 'friends', aiLabel: true } });
    assert.equal(log.privacyClicked, false);
    assert.equal(log.aiClicked, 0);
    assert.equal(log.posted, true);
    assert.deepEqual(r.applied, { privacy: false, aiLabel: false });
  });
});

describe('browserPosterFor', () => {
  const stateOf = (userId, privacy) => ({ cookies: [{ name: 'c_user', value: userId }, { name: 'xs', value: 'abc' }], at: '2026-01-01T00:00:00.000Z', userId, defaults: { privacy, aiLabel: false } });
  const storeWith = (...pairs) => {
    const list = pairs.map(([id, state]) => ({ id, state }));
    return { getFacebookAccounts: () => list, getFacebookAccount: (id) => list.find((a) => a.id === id) ?? null };
  };

  test('the one account is used: its stored defaults apply, and a call can override them', async () => {
    const store = storeWith(['fb1', stateOf('1000999', 'only-me')]);
    const { log, launch } = fakePage();
    const post = browserPosterFor(store, { executablePath: EXE, launch });
    await post('hi');
    assert.equal(log.privacy, 'Only me', 'the stored audience is applied');
    assert.equal(log.aiClicked, 0, 'the AI label already matches, so it is left alone');
    await post('hi', null, { privacy: 'public' });
    assert.equal(log.privacy, 'Public', 'a caller can override the stored default');
  });

  test('with several accounts the call names which one posts, and each keeps its own defaults', async () => {
    const store = storeWith(['fb1', stateOf('111', 'only-me')], ['fb2', stateOf('222', 'friends')]);
    const { log, launch } = fakePage();
    const post = browserPosterFor(store, { executablePath: EXE, launch });
    await post('hi', null, { accountId: 'fb2' });
    assert.equal(log.privacy, 'Friends', 'the picked account’s defaults are the ones applied');
    await post('hi', null, { accountId: 'fb1' });
    assert.equal(log.privacy, 'Only me', 'and the other account keeps its own');
  });

  test('a post that comes back with the login gone marks the account expired, and a good post clears it', async () => {
    let cur = { id: 'fb1', state: stateOf('111', 'public') };
    const store = {
      getFacebookAccounts: () => [cur],
      getFacebookAccount: (id) => (cur.id === id ? cur : null),
      setFacebookAccount: (id, state) => {
        cur = { id, state };
      },
    };
    const gone = fakePage({ trigger: false }); // a feed with no composer trigger is how a gone login shows up
    await assert.rejects(browserPosterFor(store, { executablePath: EXE, launch: gone.launch })('hi'), (e) => e.status === 409);
    assert.match(cur.state.expiredAt, /^\d{4}-\d{2}-\d{2}T/, 'the account is marked, so the dashboard can say "expired"');
    const good = fakePage();
    await browserPosterFor(store, { executablePath: EXE, launch: good.launch })('hi');
    assert.equal(cur.state.expiredAt, null, 'a post that works clears the mark');
  });

  test('a post that works folds the cookies Facebook rotated during the visit back into the stored jar', async () => {
    let cur = { id: 'fb1', state: stateOf('111', 'public') };
    const store = {
      getFacebookAccounts: () => [cur],
      getFacebookAccount: (id) => (cur.id === id ? cur : null),
      setFacebookAccount: (id, state) => {
        cur = { id, state };
      },
    };
    const { launch } = fakePage({ freshCookies: [{ name: 'xs', value: 'fresh' }, { name: 'datr', value: 'new' }] });
    await browserPosterFor(store, { executablePath: EXE, launch })('hi');
    const cookies = Object.fromEntries(cur.state.cookies.map((c) => [c.name, c.value]));
    assert.equal(cookies.xs, 'fresh', 'the rotated token replaces the one that was stored');
    assert.equal(cookies.datr, 'new', 'and a name the jar did not have is added');
    assert.equal(cookies.c_user, '111', 'what the visit did not touch is kept');
    assert.match(cur.state.refreshedAt, /^\d{4}-\d{2}-\d{2}T/, 'a post that went through is Facebook answering this jar as good');
  });

  test('a post that fails after Facebook answered still folds the rotated cookies in — the login is not the failure', async () => {
    let cur = { id: 'fb1', state: stateOf('111', 'public') };
    const store = {
      getFacebookAccounts: () => [cur],
      getFacebookAccount: (id) => (cur.id === id ? cur : null),
      setFacebookAccount: (id, state) => {
        cur = { id, state };
      },
    };
    // the feed was shown but the composer never opened a text box: the visit happened, the login was there, the
    // post did not — and the failure is not about the login
    const { launch } = fakePage({ editor: false, freshCookies: [{ name: 'xs', value: 'even-on-failure' }] });
    await assert.rejects(browserPosterFor(store, { executablePath: EXE, launch })('hi'));
    const cookies = Object.fromEntries(cur.state.cookies.map((c) => [c.name, c.value]));
    assert.equal(cookies.xs, 'even-on-failure', 'the jar re-syncs with the tokens the failed visit rotated');
    assert.equal(cookies.c_user, '111', 'and keeps the login it had');
    assert.match(cur.state.refreshedAt, /^\d{4}-\d{2}-\d{2}T/, 'Facebook answering the feed is proof the login is good');
    assert.equal(cur.state.expiredAt ?? null, null, 'a failure that is not about the login does not mark it expired');
  });

  test('several accounts with no pick — or a pick that is gone — say so instead of guessing', async () => {
    const store = storeWith(['fb1', stateOf('111', 'only-me')], ['fb2', stateOf('222', 'friends')]);
    const { launch } = fakePage();
    const post = browserPosterFor(store, { executablePath: EXE, launch });
    await assert.rejects(post('hi'), (e) => e.status === 409 && /Choose which Facebook account/.test(e.message));
    await assert.rejects(post('hi', null, { accountId: 'fb9' }), (e) => e.status === 409 && /no longer connected/.test(e.message));
  });
});

// a page whose composer opens and types, used by the "no Post button" case
function editorPage() {
  const element = { boundingBox: async () => ({ x: 0, y: 0, width: 10, height: 10 }), click: async () => {} };
  return {
    setUserAgent: async () => {},
    evaluateOnNewDocument: async () => {},
    setCookie: async () => {},
    goto: async () => {},
    waitForSelector: async () => element,
    $$: async () => [element],
    mouse: { click: async () => {} },
    keyboard: { type: async () => {} },
    waitForFunction: async () => {},
  };
}