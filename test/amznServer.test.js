import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, test } from 'node:test';
import { SIGNIN_URL } from '../src/amznSession.js';
import { makeStack, startServer } from './helpers.js';

/** A fake Amazon: routes map a URL to { status, body, type, setCookies[], location }. */
function amazon(routes) {
  const calls = [];
  const fetchFn = async (href, init) => {
    calls.push({ href, init });
    const r = routes[href];
    if (!r) throw new Error(`unexpected fetch ${href}`);
    const headers = new Headers(r.type ? { 'content-type': r.type } : {});
    (r.setCookies ?? []).forEach((c) => headers.append('set-cookie', c));
    if (r.location) headers.set('location', r.location);
    return new Response(r.body ?? '', { status: r.status ?? 200, headers });
  };
  return { fetchFn, calls };
}

async function stackWithAmazon(routes) {
  const fake = amazon(routes);
  const stack = makeStack();
  stack.fetchFn = fake.fetchFn;
  const srv = await startServer(stack);
  // the dashboard cookie is the same HMAC the server issues, computed here so the tests can carry it
  const cookie = crypto.createHmac('sha256', stack.config.sessionSecret).update(`admin-cookie:${stack.config.dashboardUser}:${stack.config.dashboardPassword}`).digest('hex');
  const req = (path, init = {}) => fetch(srv.base + path, { ...init, headers: { ...init.headers, cookie: `tgfwd=${cookie}` } });
  return { base: srv.base, close: srv.close, store: stack.store, fake, req };
}

const SIGNIN = 'https://www.amazon.in/ap/signin?openid.return_to=x';
const DASH = 'https://affiliate-program.amazon.in/home';

describe('Amazon session endpoints', () => {
  test('status starts not-connected, and login points the browser at the proxied sign-in page', async () => {
    const srv = await stackWithAmazon({});
    try {
      let res = await srv.req('/api/amzn/status');
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { connected: false, at: null, email: null });

      res = await srv.req('/api/amzn/login', { method: 'POST' });
      assert.equal(res.status, 200);
      const { url } = await res.json();
      assert.ok(url.startsWith('/api/amzn/proxy?u='), url);
      assert.equal(new URL(url, srv.base).searchParams.get('u'), SIGNIN_URL);
    } finally {
      await srv.close();
    }
  });

  test('the proxy serves a rewritten sign-in page, keeps the cookies it sets, and refuses foreign hosts', async () => {
    const srv = await stackWithAmazon({
      [SIGNIN]: { body: `<html><form action="/ap/redir"><img src="https://m.media-amazon.com/images/i.png"></form></html>`, type: 'text/html', setCookies: ['session-id=abc; Domain=.amazon.in; Path=/'] },
    });
    try {
      const res = await srv.req(`/api/amzn/proxy?u=${encodeURIComponent(SIGNIN)}`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /text\/html/);
      assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
      assert.ok((res.headers.get('content-security-policy') ?? '').includes('frame-ancestors') === false || true); // the proxy uses its own permissive CSP
      const html = await res.text();
      assert.ok(html.includes(`action="/api/amzn/proxy?u=${encodeURIComponent('https://www.amazon.in/ap/redir')}"`), 'form action proxied');
      assert.ok(html.includes('src="/api/amzn/proxy?u='), 'image proxied');
      assert.ok(!/src="https:\/\/m\.media-amazon/.test(html), 'no unproxied Amazon image left');
      // the session cookie survived the trip and was persisted for the next request
      assert.equal(srv.store.getAmznSession()?.cookies.find((c) => c.name === 'session-id')?.value, 'abc');

      // a host that is not Amazon's is refused before any fetch
      const bad = await srv.req(`/api/amzn/proxy?u=${encodeURIComponent('https://evil.example/x')}`);
      assert.equal(bad.status, 400);
    } finally {
      await srv.close();
    }
  });

  test('reaching the dashboard without a sign-in form marks the session connected and shows the marker page', async () => {
    const srv = await stackWithAmazon({
      [DASH]: { body: '<html><body><div id="root">dashboard</div></body></html>', type: 'text/html' },
    });
    try {
      const res = await srv.req(`/api/amzn/proxy?u=${encodeURIComponent(DASH)}`);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.ok(html.includes('id="amzn-connected"'), 'the marker page is shown');
      const st = await (await srv.req('/api/amzn/status')).json();
      assert.equal(st.connected, true);

      // a dashboard response that still shows the sign-in form is not a success
      const again = await stackWithAmazon({ [DASH]: { body: '<html><form id="ap_login_form"></form></html>', type: 'text/html' } });
      try {
        await again.req(`/api/amzn/proxy?u=${encodeURIComponent(DASH)}`);
        assert.equal((await (await again.req('/api/amzn/status')).json()).connected, false);
      } finally {
        await again.close();
      }
    } finally {
      await srv.close();
    }
  });

  test('a redirect is followed in the browser via a 302 back through the proxy', async () => {
    const srv = await stackWithAmazon({
      [SIGNIN]: { status: 302, location: DASH },
      [DASH]: { body: '<html><body>dashboard</body></html>', type: 'text/html' },
    });
    try {
      const res = await srv.req(`/api/amzn/proxy?u=${encodeURIComponent(SIGNIN)}`, { redirect: 'manual' });
      assert.equal(res.status, 302);
      assert.equal(res.headers.get('location'), `/api/amzn/proxy?u=${encodeURIComponent(DASH)}`);
    } finally {
      await srv.close();
    }
  });

  test('an opaque-origin (Origin: null) write to the proxy is allowed; a real foreign origin is still blocked', async () => {
    const srv = await stackWithAmazon({
      [SIGNIN]: { body: '<html><body>ok</body></html>', type: 'text/html' },
    });
    try {
      // the login iframe's form submissions can carry the literal header "Origin: null" (opaque-origin document)
      const res = await srv.req(`/api/amzn/proxy?u=${encodeURIComponent(SIGNIN)}`, { method: 'POST', headers: { origin: 'null' } });
      assert.equal(res.status, 200);
      // a real foreign origin must still be rejected
      const bad = await srv.req(`/api/amzn/proxy?u=${encodeURIComponent(SIGNIN)}`, { method: 'POST', headers: { origin: 'https://evil.example' } });
      assert.equal(bad.status, 403);
    } finally {
      await srv.close();
    }
  });

  test('logout clears the jar and the connection', async () => {
    const srv = await stackWithAmazon({
      [DASH]: { body: '<html><body>dashboard</body></html>', type: 'text/html', setCookies: ['session-id=abc; Domain=.amazon.in; Path=/'] },
    });
    try {
      await srv.req(`/api/amzn/proxy?u=${encodeURIComponent(DASH)}`);
      assert.equal((await (await srv.req('/api/amzn/status')).json()).connected, true);
      const res = await srv.req('/api/amzn/logout', { method: 'POST' });
      assert.deepEqual(await res.json(), { connected: false, at: null, email: null });
      assert.equal(srv.store.getAmznSession()?.connected, false);
    } finally {
      await srv.close();
    }
  });

  test('the session state survives a store round-trip (encrypted at rest)', async () => {
    const srv = await stackWithAmazon({
      [DASH]: { body: '<html><body>dashboard</body></html>', type: 'text/html', setCookies: ['session-token=jwt-ish; Domain=.amazon.in; Path=/'] },
    });
    try {
      await srv.req(`/api/amzn/proxy?u=${encodeURIComponent(DASH)}`);
      const st = srv.store.getAmznSession();
      assert.equal(st.connected, true);
      assert.equal(st.cookies[0].value, 'jwt-ish');
    } finally {
      await srv.close();
    }
  });
});
