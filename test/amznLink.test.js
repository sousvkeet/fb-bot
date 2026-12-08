import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { AmazonSession } from '../src/amznSession.js';
import { HttpError } from '../src/errors.js';
import { createShortLink, shortLinkFor } from '../src/amznLink.js';
import { makeConfig, makeStore } from './helpers.js';

const HOME = 'https://affiliate-program.amazon.in/home';

function connectedSession() {
  const s = new AmazonSession();
  s.absorbSetCookies(['session-id=abc; Domain=.amazon.in; Path=/'], 'www.amazon.in', '/');
  s.markConnected('owner@example.com');
  return s;
}

function homeHtml() {
  return `<html><head>
    <meta name="csrf-token" content="tok123">
    <meta name="auth-store-id" content="tag-21">
    <script>var configs = {"marketplace_id":"A21TJRUUN4KGV","unencrypted_marketplace_id":44571};</script>
    </head><body>home</body></html>`;
}

/** A fake Associates site: routes url → Response (or { status, body, location }). */
function fakeAmazon(routes) {
  const calls = [];
  const fetchFn = async (href, init) => {
    calls.push({ href: String(href), init });
    const r = routes[String(href)] ?? routes[String(href).split('?')[0]];
    if (!r) throw new Error(`unexpected fetch ${href}`);
    const headers = r.location ? { location: r.location } : { 'content-type': 'application/json' };
    return new Response(r.body, { status: r.status ?? 200, headers });
  };
  return { fetchFn, calls };
}

describe('createShortLink', () => {
  test('reads the token, store id and marketplace id from the dashboard, then shortens', async () => {
    const short = 'https://amzn.to/4Adtkbf';
    const fake = fakeAmazon({
      [HOME]: { body: homeHtml() },
      'https://affiliate-program.amazon.in/tools/services/getShortUrl': { body: JSON.stringify({ ok: true, isOk: true, shortUrl: short }) },
    });
    const res = await createShortLink('https://www.amazon.in/dp/B0DQPPZ1T7?tag=me-21', { session: connectedSession(), fetchFn: fake.fetchFn });
    assert.equal(res.url, short);
    assert.equal(res.via, 'amzn.to');
    // the shortening call carried the dashboard's own values
    const share = fake.calls.find((c) => c.href.includes('/tools/services/getShortUrl'));
    assert.ok(share, 'the shortening endpoint was called');
    const u = new URL(share.href);
    assert.equal(u.searchParams.get('longUrl'), 'https://www.amazon.in/dp/B0DQPPZ1T7?tag=me-21');
    assert.equal(u.searchParams.get('marketplaceId'), '44571');
    assert.equal(share.init.headers['x-csrf-token'], 'tok123');
    assert.equal(share.init.headers['store_id'], 'tag-21');
    assert.match(share.init.headers.cookie, /session-id=abc/);
  });

  test('an expired session surfaces as a 409 asking to connect again', async () => {
    const fake = fakeAmazon({ [HOME]: { status: 302, location: 'https://www.amazon.in/ap/signin', body: '' } });
    await assert.rejects(
      createShortLink('https://www.amazon.in/dp/X', { session: connectedSession(), fetchFn: fake.fetchFn }),
      (e) => e instanceof HttpError && e.status === 409,
    );
  });

  test('a not-connected session is refused before any fetch', async () => {
    let called = 0;
    await assert.rejects(
      createShortLink('https://www.amazon.in/dp/X', { session: new AmazonSession(), fetchFn: async () => { called++; return new Response('x'); } }),
      (e) => e instanceof HttpError && e.status === 409,
    );
    assert.equal(called, 0);
  });

  test('an Amazon error sentence is passed through', async () => {
    const fake = fakeAmazon({
      [HOME]: { body: homeHtml() },
      'https://affiliate-program.amazon.in/tools/services/getShortUrl': { status: 400, body: JSON.stringify({ ok: false, isOk: false, message: 'Link not in your store.' }) },
    });
    await assert.rejects(
      createShortLink('https://www.amazon.in/dp/X', { session: connectedSession(), fetchFn: fake.fetchFn }),
      (e) => e instanceof HttpError && e.status === 502 && e.message.includes('Link not in your store.'),
    );
  });

  test('a 200 without a short link becomes a clear 502', async () => {
    const fake = fakeAmazon({
      [HOME]: { body: homeHtml() },
      'https://affiliate-program.amazon.in/tools/services/getShortUrl': { body: JSON.stringify({ ok: true, isOk: true }) },
    });
    await assert.rejects(
      createShortLink('https://www.amazon.in/dp/X', { session: connectedSession(), fetchFn: fake.fetchFn }),
      (e) => e instanceof HttpError && e.status === 502 && e.message.includes('did not return a short link'),
    );
  });
});

describe('shortLinkFor', () => {
  const routes = {
    [HOME]: { body: homeHtml() },
    'https://affiliate-program.amazon.in/tools/services/getShortUrl': { body: JSON.stringify({ ok: true, isOk: true, shortUrl: 'https://amzn.to/abc123' }) },
  };

  test('uses the Amazon login the dashboard saved, read at the moment it is needed', async () => {
    const store = makeStore(makeConfig());
    const fake = fakeAmazon(routes);
    const shorten = shortLinkFor(store, { fetchFn: fake.fetchFn });
    const link = 'https://www.amazon.in/dp/B0DQPPZ1T7?tag=me-21';

    await assert.rejects(shorten(link), (e) => e instanceof HttpError && e.status === 409, 'nothing saved yet: Amazon is not connected');
    assert.equal(fake.calls.length, 0, 'and Amazon was not contacted');

    store.setAmznSession(connectedSession().serialize()); // the owner connects Amazon on the dashboard…
    assert.equal(await shorten(link), 'https://amzn.to/abc123', '…and the same function works, with nothing restarted');

    store.setAmznSession(null); // …and disconnects again
    await assert.rejects(shorten(link), (e) => e instanceof HttpError && e.status === 409);
  });
});
